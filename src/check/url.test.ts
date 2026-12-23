import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isPublicAddress, parseUrl } from './url.ts'

test('parseUrl adds https and drops the fragment', () => {
  const parsed = parseUrl(' example.com/a?b=1#c ')
  assert.ok(parsed.ok)
  assert.equal(parsed.url.href, 'https://example.com/a?b=1')
})

for (const input of [
  '', 'hello', 'not a url', 'ftp://example.com', 'file:///etc/passwd', 'example.com:8080', 'https://u:p@example.com',
  'localhost', 'a.localhost', 'localhost.', 'db.internal', 'http://127.0.0.1', 'http://2130706433', 'http://0x7f.1',
  'http://169.254.169.254/latest/meta-data', '10.0.0.1', 'http://[::1]', 'http://[::ffff:127.0.0.1]',
]) test(`parseUrl rejects ${JSON.stringify(input)}`, () => assert.equal(parseUrl(input).ok, false))

test('isPublicAddress blocks private, reserved and wrapped addresses', () => {
  for (const ip of [
    '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.31.255.255', '192.168.0.1', '224.0.0.1',
    '255.255.255.255', '::', '::1', 'fe80::1', 'fd00:ec2::254', '::ffff:10.0.0.1', '64:ff9b::a00:1', '2002:a00:1::', 'junk',
  ]) assert.equal(isPublicAddress(ip), false, ip)
  for (const ip of ['1.1.1.1', '172.32.0.1', '2606:4700:4700::1111']) assert.equal(isPublicAddress(ip), true, ip)
})
