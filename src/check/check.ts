import { lookup } from 'node:dns/promises'
import http, { type IncomingMessage, STATUS_CODES } from 'node:http'
import https from 'node:https'
import { isIP } from 'node:net'
import { isPublicAddress, parseUrl, type ParsedUrl } from './url.ts'

export type Status = 'online' | 'slow' | 'blocked' | 'down'
export type StepName = 'DNS' | 'TCP' | 'TLS' | 'HTTP'

export interface CheckResult {
  url: string
  status: Status
  code?: number
  message: string
  /** Short cause, set for every status except online. */
  reason?: string
  totalMs: number
  steps: { name: StepName; ms: number; ok: boolean }[]
  at: number
}

/** The rules that keep checks on the public internet. Tests replace them to reach a local server. */
export interface Policy {
  parse: (input: string) => ParsedUrl
  resolve: (hostname: string) => Promise<{ address: string; family: number }[]>
  isAllowed: (ip: string) => boolean
  timeoutMs: number
}

const defaultPolicy: Policy = {
  parse: parseUrl,
  resolve: (hostname) => lookup(hostname, { all: true }),
  isAllowed: isPublicAddress,
  timeoutMs: 10_000,
}

const SLOW_MS = 1000
const MAX_REDIRECTS = 5
const STEP_ORDER: StepName[] = ['DNS', 'TCP', 'TLS', 'HTTP']
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (compatible; PulseCheck/1.0)',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Accept-Encoding': 'gzip, deflate, br',
}

class RefusedError extends Error {}

/** Measures the four steps. Times add up when redirects cause several requests. */
class Timer {
  readonly times = new Map<StepName, number>()
  step: StepName = 'DNS'
  #since = performance.now()

  next(step: StepName) {
    this.stop()
    this.step = step
  }
  stop() {
    const now = performance.now()
    this.times.set(this.step, (this.times.get(this.step) ?? 0) + now - this.#since)
    this.#since = now
  }
}

export async function checkUrl(input: string, overrides: Partial<Policy> = {}): Promise<CheckResult> {
  const policy = { ...defaultPolicy, ...overrides }
  const at = Date.now()
  const signal = AbortSignal.timeout(policy.timeoutMs)
  const timer = new Timer()

  const finish = (status: Status, message: string, reason?: string, code?: number): CheckResult => {
    const steps = STEP_ORDER.filter((name) => timer.times.has(name)).map((name) => ({
      name,
      ms: Math.round(timer.times.get(name)!),
      ok: code !== undefined || name !== timer.step,
    }))
    return { url: input, status, code, message, reason, steps, totalMs: steps.reduce((sum, s) => sum + s.ms, 0), at }
  }

  try {
    let target = input
    for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
      // Every hop goes through the same rules, so a public site cannot redirect us to a private one.
      const parsed = policy.parse(target)
      if (!parsed.ok) throw new RefusedError(redirects ? 'Redirected to an address that can’t be checked' : parsed.error)
      if (redirects) timer.next('DNS')
      const { statusCode: code = 0, headers } = await request(parsed.url, policy, signal, timer)

      if ([301, 302, 303, 307, 308].includes(code) && headers.location) {
        target = new URL(headers.location, parsed.url).href
        continue
      }
      return classify(code, finish, timer)
    }
    throw new RefusedError('Too many redirects')
  } catch (error) {
    timer.stop()
    const reason = explain(error, timer.step, signal)
    return finish('down', `${reason}.`, reason)
  }
}

type Finish = (status: Status, message: string, reason?: string, code?: number) => CheckResult

function classify(code: number, finish: Finish, timer: Timer): CheckResult {
  const label = `${code} ${STATUS_CODES[code] ?? ''}`.trim()
  if (code >= 200 && code < 300) {
    const total = [...timer.times.values()].reduce((sum, ms) => sum + ms, 0)
    return total < SLOW_MS
      ? finish('online', 'The site answered normally.', undefined, code)
      : finish('slow', 'The site works, but took one second or longer to answer.', 'Slow response', code)
  }
  if (code === 401 || code === 403 || code === 429)
    return finish('blocked', 'The site answered but refused this request. It may still work for visitors.', label, code)
  return finish('down', `The server answered with ${label}.`, label, code)
}

async function request(url: URL, policy: Policy, signal: AbortSignal, timer: Timer): Promise<IncomingMessage> {
  const addresses = await untilAborted(policy.resolve(url.hostname), signal)
  if (!addresses.length || !addresses.every((a) => policy.isAllowed(a.address)))
    throw new RefusedError('The domain points to a private address, which can’t be checked')
  const target = addresses.find((a) => a.family === 4) ?? addresses[0]!
  timer.next('TCP')

  const secure = url.protocol === 'https:'
  return new Promise((resolve, reject) => {
    const req = (secure ? https : http).request({
      // Connect to the address tested above. A second lookup could return a different one (DNS rebinding).
      host: target.address,
      family: target.family,
      port: url.port || (secure ? 443 : 80),
      path: url.pathname + url.search,
      servername: secure && !isIP(url.hostname) ? url.hostname : undefined,
      headers: { Host: url.host, ...HEADERS },
      agent: false,
      maxHeaderSize: 64 * 1024,
      signal,
    })
    req.on('socket', (socket) => {
      socket.once('connect', () => timer.next(secure ? 'TLS' : 'HTTP'))
      if (secure) socket.once('secureConnect', () => timer.next('HTTP'))
    })
    req.on('response', (response) => {
      timer.stop()
      resolve(response)
      // The status line and headers are all we need, so the body is never downloaded.
      response.on('error', () => {})
      response.destroy()
    })
    req.on('error', reject)
    req.end()
  })
}

/** DNS lookups cannot be cancelled, so stop waiting for them instead. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function explain(error: unknown, step: StepName, signal: AbortSignal): string {
  if (error instanceof RefusedError) return error.message.replace(/\.$/, '')
  if (signal.aborted) return 'Timed out'
  const code = (error as NodeJS.ErrnoException).code ?? ''
  if (step === 'DNS') return code === 'ENOTFOUND' ? 'Domain not found' : 'Domain lookup failed'
  if (code === 'CERT_HAS_EXPIRED') return 'Certificate has expired'
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return 'Certificate is for a different domain'
  if (/SELF_SIGNED|UNABLE_TO_/.test(code)) return 'Certificate is not trusted'
  if (step === 'TLS') return 'Secure connection failed'
  if (code === 'ECONNREFUSED') return 'Connection refused'
  if (code === 'ETIMEDOUT') return 'Timed out'
  return step === 'TCP' ? 'Could not connect to the server' : 'Connection closed before a response'
}
