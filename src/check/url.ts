import { BlockList, isIP } from 'node:net'

export type ParsedUrl = { ok: true; url: URL } | { ok: false; error: string }

const privateV4 = new BlockList()
for (const [network, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
] as const) privateV4.addSubnet(network, prefix, 'ipv4')

// IPv6 uses an allow list: only global unicast, minus ranges that can wrap an IPv4 address.
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const excludedV6 = new BlockList()
for (const [network, prefix] of [['2001::', 32], ['2001:db8::', 32], ['2002::', 16]] as const)
  excludedV6.addSubnet(network, prefix, 'ipv6')

export function isPublicAddress(ip: string): boolean {
  switch (isIP(ip)) {
    case 4: return !privateV4.check(ip, 'ipv4')
    case 6: return globalV6.check(ip, 'ipv6') && !excludedV6.check(ip, 'ipv6')
    default: return false
  }
}

/**
 * Checks the text of a URL. This is not enough on its own: a public name can
 * resolve to a private address, so check.ts also tests the resolved address.
 */
export function parseUrl(input: string): ParsedUrl {
  const text = input.trim()
  if (!text) return { ok: false, error: 'Enter a website address, such as example.com.' }

  let url: URL
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(text) ? text : `https://${text}`)
  } catch {
    return { ok: false, error: 'That address isn’t valid. Try something like example.com.' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return { ok: false, error: 'Only http and https addresses can be checked.' }
  if (url.username || url.password)
    return { ok: false, error: 'Remove the username and password from the address.' }
  if (url.port && url.port !== '80' && url.port !== '443')
    return { ok: false, error: 'Only ports 80 and 443 can be checked.' }

  const host = url.hostname.replace(/\.$/, '')
  if (host.startsWith('[') || /(^|\.)localhost$|\.(local|internal)$/.test(host) || (isIP(host) && !isPublicAddress(host)))
    return { ok: false, error: 'Private and local addresses can’t be checked. Use a public website.' }
  if (!host.includes('.'))
    return { ok: false, error: 'Add the full domain, such as example.com.' }

  url.hash = ''
  return { ok: true, url }
}
