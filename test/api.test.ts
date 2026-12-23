/** Needs `docker compose up`. Uses a separate database and Redis index, never the development ones. */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { type AddressInfo, createServer, type Socket } from 'node:net'
import { after, before, beforeEach, test } from 'node:test'
import { runner } from 'node-pg-migrate'
import { buildApp } from '../src/app.ts'
import type { CheckResult } from '../src/check/check.ts'
import { createProcessor } from '../src/jobs.ts'
import { createQueue, createRedis } from '../src/queue.ts'
import { createStore } from '../src/store.ts'

const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgres://pulsecheck:local-dev-only@127.0.0.1:55432/pulsecheck_test'
const redisUrl = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:56379/1'
if (!new URL(databaseUrl).pathname.endsWith('_test')) throw new Error('Refusing to run: these tests delete all data.')

const store = createStore(databaseUrl)
const redis = createRedis(redisUrl)
const queue = createQueue(redis)
const fakeCheck = async (url: string): Promise<CheckResult> =>
  ({ url, status: 'blocked', code: 403, message: 'm', reason: '403 Forbidden', totalMs: 42, steps: [], at: Date.now() })
let app: Awaited<ReturnType<typeof buildApp>>

before(async () => {
  await runner({ databaseUrl, dir: 'migrations', direction: 'up', migrationsTable: 'pgmigrations', log: () => {} })
  await queue.waitUntilReady()
})
beforeEach(async () => {
  await store.pool.query('TRUNCATE monitors CASCADE')
  await redis.flushdb()
  app = await buildApp({ store, redis, queue, check: fakeCheck })
})
after(async () => { await app.close(); await queue.close(); await redis.quit(); await store.close() })

const instantCheck = async (target: typeof app, remoteAddress: string, forwardedFor?: string) => (await target.inject({
  method: 'POST', url: '/api/checks', payload: { url: 'example.com' }, remoteAddress,
  headers: forwardedFor ? { 'x-forwarded-for': forwardedFor } : {},
})).statusCode
const add = (url: string) => app.inject({ method: 'POST', url: '/api/monitors', payload: { url } })

test('is ready when Postgres answers', async () => {
  assert.equal((await app.inject('/readyz')).statusCode, 200)
})
test('keeps serving monitors, and does not hang, when Redis is frozen', async () => {
  // A server that accepts connections but never answers, like a frozen Redis.
  const sockets = new Set<Socket>()
  const frozen = createServer((socket) => void sockets.add(socket)).listen(0, '127.0.0.1')
  await once(frozen, 'listening')
  const stuck = createRedis(`redis://127.0.0.1:${(frozen.address() as AddressInfo).port}`)
  stuck.on('error', () => {})
  const isolated = await buildApp({ store, redis: stuck, queue, check: fakeCheck })
  const started = Date.now()
  assert.equal((await isolated.inject('/readyz')).statusCode, 200)
  assert.equal((await isolated.inject('/api/monitors')).statusCode, 200)
  // The limit cannot be counted, so instant checks are refused, not left unlimited.
  assert.equal(await instantCheck(isolated, '203.0.113.1'), 500)
  assert.ok(Date.now() - started < 3000)
  assert.equal((await isolated.inject('/healthz')).statusCode, 200)
  stuck.disconnect()
  sockets.forEach((socket) => socket.destroy())
  frozen.close()
  await isolated.close()
})
test('adds a monitor without hanging when Redis was never reachable', async () => {
  const closed = createServer().listen(0, '127.0.0.1')
  await once(closed, 'listening')
  const { port } = closed.address() as AddressInfo
  await new Promise((resolve) => closed.close(resolve))
  const unreachable = createRedis(`redis://127.0.0.1:${port}`)
  unreachable.on('error', () => {})
  const ownQueue = createQueue(unreachable)
  ownQueue.on('error', () => {})
  const isolated = await buildApp({ store, redis: unreachable, queue: ownQueue, check: fakeCheck })
  const started = Date.now()
  const created = await isolated.inject({ method: 'POST', url: '/api/monitors', payload: { url: 'example.com' } })
  assert.equal(created.statusCode, 201)
  assert.ok(Date.now() - started < 3000)
  unreachable.disconnect()
  await isolated.close()
})
test('adds, checks, lists and removes a monitor', async () => {
  const created = await add('example.com')
  assert.equal(created.statusCode, 201)
  const { id } = created.json()
  assert.equal(await queue.getWaitingCount(), 1)

  await createProcessor(store, queue, fakeCheck)({ name: 'check', data: { monitorId: id } })
  const [monitor] = (await app.inject('/api/monitors')).json()
  assert.equal(monitor.url, 'https://example.com/')
  assert.equal(monitor.checks.length, 1)
  assert.deepEqual({ ...monitor.checks[0], at: 0 }, { at: 0, status: 'blocked', ms: 42, reason: '403 Forbidden' })
  assert.ok(Math.abs(monitor.checks[0].at - Date.now()) < 5000)

  assert.equal((await app.inject({ method: 'DELETE', url: `/api/monitors/${id}` })).statusCode, 204)
  assert.equal((await app.inject({ method: 'DELETE', url: `/api/monitors/${id}` })).statusCode, 404)
  assert.deepEqual((await app.inject('/api/monitors')).json(), [])
})
test('returns only the latest 60 checks, oldest first', async () => {
  const { id } = (await add('example.com')).json()
  await store.pool.query(`INSERT INTO checks (monitor_id, at, status, ms)
    SELECT $1, now() - make_interval(mins => n), 'online', n FROM generate_series(1, 70) n`, [id])
  const { checks } = (await app.inject('/api/monitors')).json()[0]
  assert.equal(checks.length, 60)
  assert.deepEqual([checks[0].ms, checks.at(-1).ms], [60, 1])
})
test('rejects duplicates, private addresses and bad input', async () => {
  await add('example.com')
  assert.equal((await add('https://example.com/')).statusCode, 409)
  for (const path of ['/api/monitors', '/api/checks'])
    for (const url of ['http://169.254.169.254/', 'http://localhost'])
      assert.equal((await app.inject({ method: 'POST', url: path, payload: { url } })).statusCode, 400)
  assert.equal((await app.inject({ method: 'POST', url: '/api/checks', payload: {} })).statusCode, 400)
  assert.equal((await app.inject({ method: 'DELETE', url: '/api/monitors/1' })).statusCode, 400)
})
test('queues each site once a minute even when two workers schedule', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  await Promise.all(['a.com', 'b.com'].map((url) => store.addMonitor(`https://${url}/`)))
  const process = createProcessor(store, queue, fakeCheck)
  await Promise.all([process({ name: 'schedule', data: {} }), process({ name: 'schedule', data: {} })])
  assert.equal(await queue.getWaitingCount(), 2)
})
test('ignores a check whose monitor was removed meanwhile', async () => {
  await store.saveCheck('00000000-0000-4000-8000-000000000000', await fakeCheck('https://gone.com/'))
})
test('cleanup deletes only history older than 30 days', async () => {
  const { id } = (await add('example.com')).json()
  await store.pool.query(`INSERT INTO checks (monitor_id, at, status, ms)
    VALUES ($1, now() - interval '31 days', 'online', 1), ($1, now() - interval '29 days', 'online', 1)`, [id])
  assert.equal(await store.deleteOldChecks(), 1)
})
test('limits instant checks to 20 a minute', async () => {
  const codes = []
  for (let i = 0; i < 21; i++) codes.push(await instantCheck(app, '203.0.113.1'))
  assert.deepEqual([codes[19], codes[20]], [200, 429])
})
test('shares the limit between API pods', async () => {
  const secondPod = await buildApp({ store, redis, queue, check: fakeCheck })
  for (let i = 0; i < 20; i++) await instantCheck(i % 2 ? app : secondPod, '203.0.113.1')
  assert.equal(await instantCheck(app, '203.0.113.1'), 429)
  assert.equal(await instantCheck(secondPod, '203.0.113.1'), 429)
  await secondPod.close()
})
test('limits each client separately behind a trusted load balancer', async () => {
  const behindProxy = await buildApp({ store, redis, queue, check: fakeCheck, trustProxy: '10.0.0.0/16' })
  for (let i = 0; i < 20; i++) await instantCheck(behindProxy, '10.0.0.5', '203.0.113.1')
  assert.equal(await instantCheck(behindProxy, '10.0.0.5', '203.0.113.1'), 429)
  assert.equal(await instantCheck(behindProxy, '10.0.0.5', '203.0.113.2'), 200)
  // The load balancer appends the real address, so an invented one in front does not help.
  assert.equal(await instantCheck(behindProxy, '10.0.0.5', '198.51.100.9, 203.0.113.1'), 429)
  await behindProxy.close()
})
test('ignores a client address stated by an untrusted sender', async () => {
  const behindProxy = await buildApp({ store, redis, queue, check: fakeCheck, trustProxy: '10.0.0.0/16' })
  for (let i = 0; i < 20; i++) await instantCheck(behindProxy, '203.0.113.7', `198.51.100.${i}`)
  assert.equal(await instantCheck(behindProxy, '203.0.113.7', '198.51.100.99'), 429)
  await behindProxy.close()
})
