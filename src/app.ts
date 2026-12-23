import rateLimit from '@fastify/rate-limit'
import type { Queue } from 'bullmq'
import Fastify, { type FastifyServerOptions } from 'fastify'
import type { Redis } from 'ioredis'
import { checkUrl } from './check/check.ts'
import { parseUrl } from './check/url.ts'
import { checkJob, type JobData } from './queue.ts'
import type { Store } from './store.ts'

interface Deps {
  store: Store
  redis: Redis
  queue: Queue<JobData>
  check?: typeof checkUrl
  logger?: FastifyServerOptions['logger']
  trustProxy?: string | false
}

const urlBody = {
  body: {
    type: 'object',
    required: ['url'],
    properties: { url: { type: 'string', maxLength: 2048 } },
  },
}
const idParams = {
  params: { type: 'object', properties: { id: { type: 'string', format: 'uuid' } } },
}

export async function buildApp({ store, redis, queue, check = checkUrl, logger = false, trustProxy = false }: Deps) {
  const app = Fastify({ logger, trustProxy, bodyLimit: 16 * 1024 })
  // Counted in Redis, so the limit holds across all API pods.
  await app.register(rateLimit, { global: false, redis })
  app.addHook('onRequest', async (_request, reply) => void reply.header('x-content-type-options', 'nosniff'))

  app.setErrorHandler((error: { statusCode?: number; message: string }, request, reply) => {
    const status = error.statusCode ?? 500
    if (status >= 500) {
      request.log.error(error)
      return reply.code(status).send({ error: 'Something went wrong. Try again.' })
    }
    const message = status === 429 ? 'Too many checks. Wait a minute and try again.' : error.message
    return reply.code(status).send({ error: message })
  })

  // Live: the process responds. Ready: it can also reach Postgres. Redis is left out on purpose:
  // without it the monitor list still works, and taking every pod out of service would not help.
  app.get('/healthz', async () => ({ status: 'ok' }))
  app.get('/readyz', async (request, reply) => {
    try {
      await store.ping()
      return { status: 'ok' }
    } catch (error) {
      request.log.warn(error)
      return reply.code(503).send({ status: 'unavailable' })
    }
  })

  app.post<{ Body: { url: string } }>('/api/checks', {
    schema: urlBody,
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (request, reply) => {
    const parsed = parseUrl(request.body.url)
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error })
    return check(parsed.url.href)
  })

  app.get('/api/monitors', () => store.listMonitors())

  app.post<{ Body: { url: string } }>('/api/monitors', { schema: urlBody }, async (request, reply) => {
    const parsed = parseUrl(request.body.url)
    if (!parsed.ok) return reply.code(400).send({ error: parsed.error })
    const monitor = await store.addMonitor(parsed.url.href)
    if (monitor === 'duplicate') return reply.code(409).send({ error: 'This site is already being monitored.' })
    if (monitor === 'full') return reply.code(409).send({ error: 'The monitor limit has been reached. Remove one first.' })

    // The monitor is already saved. If Redis is down, the next scheduled run picks it up.
    // BullMQ waits for a first connection without a time limit, so ask only when there is one.
    if (redis.status === 'ready') {
      const job = checkJob(monitor.id)
      await queue.add(job.name, job.data, job.opts).catch((error) => request.log.warn(error, 'first check not queued'))
    } else request.log.warn('first check not queued: no Redis connection')
    return reply.code(201).send(monitor)
  })

  app.delete<{ Params: { id: string } }>('/api/monitors/:id', { schema: idParams }, async (request, reply) => {
    const removed = await store.removeMonitor(request.params.id)
    return removed ? reply.code(204).send() : reply.code(404).send({ error: 'That monitor no longer exists.' })
  })

  return app
}
