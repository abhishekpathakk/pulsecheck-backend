import { Worker } from 'bullmq'
import pino from 'pino'
import { config } from './config.ts'
import { createProcessor } from './jobs.ts'
import { createBlockingRedis, createQueue, type JobData, QUEUE_NAME } from './queue.ts'
import { onShutdown } from './shutdown.ts'
import { createStore } from './store.ts'

const log = pino({ base: { service: 'worker' } })
const store = createStore(config.databaseUrl)
const redis = createBlockingRedis(config.redisUrl)
redis.on('error', (error) => log.error(error, 'redis error'))
const queue = createQueue(redis)
await queue.waitUntilReady()

// Schedules live in Redis under a fixed id, so starting more workers does not duplicate them.
async function registerSchedules() {
  await queue.upsertJobScheduler('every-minute', { pattern: '* * * * *' }, { name: 'schedule' })
  await queue.upsertJobScheduler('every-hour', { pattern: '0 * * * *' }, { name: 'cleanup' })
}
await registerSchedules()
// A replaced Redis starts empty. Without this, monitoring would stop until the worker restarts.
redis.on('ready', () => registerSchedules().catch((error) => log.error(error, 'schedules not registered')))

const worker = new Worker<JobData>(QUEUE_NAME, createProcessor(store, queue), {
  connection: redis,
  concurrency: 10,
})
worker.on('completed', (job, result) => log.info({ job: job.name, ...result }, 'job done'))
worker.on('failed', (job, error) => log.error({ job: job?.name, err: error }, 'job failed'))
worker.on('error', (error) => log.error(error, 'worker error'))
queue.on('error', (error) => log.error(error, 'queue error'))
store.pool.on('error', (error) => log.error(error, 'database connection lost'))

onShutdown(async () => {
  await worker.close()
  await queue.close()
  await Promise.all([redis.quit(), store.close()])
})
log.info('worker started')
