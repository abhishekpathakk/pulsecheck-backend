import { Queue } from 'bullmq'
import { Redis } from 'ioredis'

export const QUEUE_NAME = 'checks'
export type JobData = { monitorId?: string }

/** For the API: fail quickly while Redis is down or frozen, so requests do not hang. */
export function createRedis(url: string) {
  return new Redis(url, { enableOfflineQueue: false, maxRetriesPerRequest: 1, commandTimeout: 2000 })
}

/** For the worker, which waits for jobs on this connection and must keep retrying. */
export function createBlockingRedis(url: string) {
  return new Redis(url, { maxRetriesPerRequest: null })
}

export function createQueue(connection: Redis) {
  return new Queue<JobData>(QUEUE_NAME, {
    connection,
    defaultJobOptions: { removeOnComplete: { age: 600 }, removeOnFail: { age: 86_400 } },
  })
}

/** The minute is part of the job id, so a site is queued at most once a minute however many workers run. */
export function checkJob(monitorId: string, now = Date.now()) {
  return {
    name: 'check',
    data: { monitorId },
    opts: { jobId: `${monitorId}-${Math.floor(now / 60_000)}`, attempts: 2 },
  }
}
