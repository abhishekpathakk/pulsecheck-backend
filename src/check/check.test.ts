import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { checkUrl, type Policy } from './check.ts'

let base = ''
let lastHeaders: Record<string, unknown> = {}
const server = createServer((req, res) => {
  lastHeaders = req.headers
  const path = req.url ?? '/'
  const code = Number(path.slice(1))
  if (path === '/slow') return void setTimeout(() => res.end('late'), 1050)
  if (path === '/hang') return
  if (path === '/drop') return void req.socket.destroy()
  if (path === '/hop') return void res.writeHead(302, { Location: '/200' }).end()
  if (path === '/loop') return void res.writeHead(302, { Location: '/loop' }).end()
  if (path === '/to-private') return void res.writeHead(302, { Location: 'http://private.test/' }).end()
  if (path === '/endless') {
    res.writeHead(200)
    const timer = setInterval(() => res.write('x'.repeat(1000)), 5)
    return void res.on('close', () => clearInterval(timer))
  }
  res.writeHead(code || 200).end('ok')
})
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  base = `http://site.test:${(server.address() as AddressInfo).port}`
})
after(() => { server.closeAllConnections(); server.close() })

// site.test stands in for a public site on a local port. private.test must stay blocked.
const local: Partial<Policy> = {
  parse: (input) => ({ ok: true, url: new URL(input) }),
  resolve: async (host) => [{ address: host === 'private.test' ? '10.0.0.1' : '127.0.0.1', family: 4 }],
  isAllowed: (ip) => ip === '127.0.0.1',
}
const run = (path: string, extra: Partial<Policy> = {}) => checkUrl(base + path, { ...local, ...extra })

test('2xx is online, with a time for each step', async () => {
  const result = await run('/200')
  assert.equal(result.status, 'online')
  assert.equal(result.code, 200)
  assert.deepEqual(result.steps.map((s) => [s.name, s.ok]), [['DNS', true], ['TCP', true], ['HTTP', true]])
})
test('sends browser-style headers and names itself', async () => {
  await run('/200')
  assert.match(String(lastHeaders['user-agent']), /^Mozilla\/5\.0 .*PulseCheck/)
  assert.match(String(lastHeaders.accept), /text\/html/)
  assert.match(String(lastHeaders.host), /^site\.test/)
})
test('one second or longer is slow', async () => assert.equal((await run('/slow')).status, 'slow'))
for (const code of [401, 403, 429])
  test(`${code} is blocked, not down`, async () => assert.equal((await run(`/${code}`)).status, 'blocked'))
for (const code of [404, 500, 503])
  test(`${code} is down but keeps its code`, async () => {
    const result = await run(`/${code}`)
    assert.equal(result.status, 'down')
    assert.equal(result.code, code)
    assert.ok(result.steps.every((s) => s.ok))
  })
test('follows redirects', async () => assert.equal((await run('/hop')).code, 200))
test('stops a redirect loop', async () => assert.equal((await run('/loop')).reason, 'Too many redirects'))
test('refuses a redirect to a private address', async () => {
  const result = await run('/to-private')
  assert.equal(result.status, 'down')
  assert.match(result.reason ?? '', /private address/)
})
test('refuses a public name with any private address', async () => {
  const result = await checkUrl('https://rebind.example.com', {
    resolve: async () => [{ address: '1.1.1.1', family: 4 }, { address: '127.0.0.1', family: 4 }],
  })
  assert.match(result.reason ?? '', /private address/)
})
test('does not wait for an endless body', async () => assert.equal((await run('/endless', { timeoutMs: 800 })).code, 200))
test('times out on the HTTP step', async () => {
  const result = await run('/hang', { timeoutMs: 200 })
  assert.equal(result.reason, 'Timed out')
  assert.deepEqual(result.steps.filter((s) => !s.ok).map((s) => s.name), ['HTTP'])
})
test('times out on a stuck DNS lookup', async () => {
  const result = await run('/200', { timeoutMs: 100, resolve: () => new Promise(() => {}) })
  assert.equal(result.reason, 'Timed out')
})
test('reports a missing domain as a DNS failure', async () => {
  const result = await run('/200', { resolve: () => Promise.reject(Object.assign(new Error(), { code: 'ENOTFOUND' })) })
  assert.equal(result.reason, 'Domain not found')
  assert.deepEqual(result.steps.map((s) => [s.name, s.ok]), [['DNS', false]])
})
test('reports a dropped connection', async () => assert.match((await run('/drop')).reason ?? '', /closed before/))
test('reports a refused connection on the TCP step', async () => {
  const result = await checkUrl('http://site.test:1/', local)
  assert.equal(result.reason, 'Connection refused')
  assert.equal(result.steps.at(-1)?.name, 'TCP')
})
