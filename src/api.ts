import { buildApp } from './app.ts'
import { config } from './config.ts'
import { createQueue, createRedis } from './queue.ts'
import { onShutdown } from './shutdown.ts'
import { createStore } from './store.ts'

const store = createStore(config.databaseUrl)
const redis = createRedis(config.redisUrl)
const queue = createQueue(redis)
const app = await buildApp({
  store, redis, queue, trustProxy: config.trustProxy, logger: { level: 'info' },
})

// Without listeners, a dropped connection would crash the process. /readyz reports the outage.
store.pool.on('error', (error) => app.log.error(error, 'database connection lost'))
redis.on('error', (error) => app.log.error(error, 'redis error'))
queue.on('error', (error) => app.log.error(error, 'queue error'))

onShutdown(async () => {
  await app.close()
  await queue.close()
  await Promise.all([redis.quit(), store.close()])
})
await app.listen({ host: config.host, port: config.port })
