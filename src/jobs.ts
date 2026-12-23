import type { Job, Queue } from 'bullmq'
import { checkUrl } from './check/check.ts'
import { checkJob, type JobData } from './queue.ts'
import type { Store } from './store.ts'

export function createProcessor(store: Store, queue: Queue<JobData>, check = checkUrl) {
  return async (job: Pick<Job<JobData>, 'name' | 'data'>) => {
    switch (job.name) {
      case 'schedule': {
        const ids = await store.monitorIds()
        await queue.addBulk(ids.map((id) => checkJob(id)))
        return { queued: ids.length }
      }
      case 'check': {
        const id = job.data.monitorId!
        const url = await store.getUrl(id)
        if (!url) return { skipped: 'monitor removed' }
        const result = await check(url)
        await store.saveCheck(id, result)
        return { url, status: result.status, ms: result.totalMs, reason: result.reason }
      }
      case 'cleanup':
        return { deleted: await store.deleteOldChecks() }
      default:
        throw new Error(`Unknown job ${job.name}`)
    }
  }
}
