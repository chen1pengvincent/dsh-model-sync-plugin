import assert from 'node:assert/strict'
import test from 'node:test'
import { ProxyWatcher, resolveProxyRoute } from '../lib/proxy.js'

const target = 'https://models.example.net/v1/responses'
const env = { HTTPS_PROXY: 'http://stale.example:9999' }
const mac = (lines, url = target) => resolveProxyRoute(url, {
  platform: 'darwin', env, system: '<dictionary> {\n' + lines + '\n}',
})
const windows = (root, flags, url = target) => resolveProxyRoute(url, {
  platform: 'win32', env, system: 'HKEY_CURRENT_USER\\Internet Settings\n' + root,
  windowsConnections: flags && '  DefaultConnectionSettings    REG_BINARY    4600000005000000' + flags + '000000',
})
const manual = '  HTTPEnable : 1\n  HTTPProxy : 127.0.0.1\n  HTTPPort : 7080\n' +
  '  HTTPSEnable : 1\n  HTTPSProxy : ::1\n  HTTPSPort : 7443'

test('macOS selects the target scheme and treats a valid disabled setting as direct despite stale environment', () => {
  assert.equal(mac(manual).url, 'http://[::1]:7443')
  assert.equal(mac(manual, 'wss://models.example.net/socket').url, 'http://[::1]:7443')
  assert.equal(mac(manual, 'http://models.example.net').url, 'http://127.0.0.1:7080')
  assert.equal(mac('  HTTPSEnable : 0').kind, 'direct')
  assert.equal(mac('  HTTPSEnable : 1').kind, 'blocked')
  assert.equal(mac('  HTTPSEnable : 1\n  HTTPSProxy : invalid@other\n  HTTPSPort : 7897').kind, 'blocked')
})

test('PAC, auto-discovery, scoped policies and SOCKS-only configurations never silently dial direct', () => {
  for (const root of [
    manual + '\n  ProxyAutoConfigEnable : 1',
    '  ProxyAutoDiscoveryEnable : 1',
    '  SOCKSEnable : 1',
    '  SOCKSEnable : garbage',
    '  __SCOPED__ : <dictionary> {\n    en0 : <dictionary> {\n      HTTPSEnable : 1\n    }\n  }',
  ]) assert.equal(mac(root).kind, 'blocked')
  const bypass = '  ExceptionsList : <array> {\n    0 : *.example.net\n  }\n  ProxyAutoConfigEnable : 1'
  assert.equal(mac(bypass).reason, 'bypass')
})

test('external IP literals, CIDR exceptions and exact host/port wildcards are distinguished', () => {
  const os = manual + '\n  ExceptionsList : <array> {\n    0 : 198.51.100.0/25\n    1 : *.internal.example:8443\n  }'
  assert.equal(mac(os, 'https://198.51.100.96').kind, 'direct')
  assert.equal(mac(os, 'https://198.51.100.128').kind, 'proxy')
  assert.equal(mac(os, 'https://api.internal.example:8443').kind, 'direct')
  assert.equal(mac(os, 'https://api.internal.example').kind, 'proxy')
  assert.equal(mac(os, 'https://api.internal.example.evil:8443').kind, 'proxy')
})

test('local targets bypass without consulting DNS or a platform command', async () => {
  const watcher = new ProxyWatcher({ platform: 'darwin', exec: () => assert.fail('system read for local connection') })
  for (const host of ['localhost.', 'localhost', 'one.localhost', 'a.local', 'intranet', '127.42.0.1', '10.0.23.2',
    '172.16.0.1', '172.31.255.255', '192.168.100.24', '169.254.10.1', '[::1]', '[fc00::ab]', '[fdff::1]',
    '[fe80::1]', '[::ffff:10.22.22.4]']) assert.deepEqual(await watcher.routeFor('https://' + host), { kind: 'direct', reason: 'local' })
  for (const host of ['172.32.0.1', '[fec0::1]', 'a.local.evil']) assert.equal(mac(manual, 'https://' + host).kind, 'proxy')
})

test('Windows selects HTTPS rather than the first scheme and honors bypass, PAC and connection flags', () => {
  const root = '    ProxyEnable    REG_DWORD    0x1\n' +
    '    ProxyServer    REG_SZ    http=proxy.test:8080;https=proxy.test:4443\n' +
    '    ProxyOverride    REG_SZ    *.bypass.test;<local>\n'
  assert.equal(windows(root, '03').url, 'http://proxy.test:4443')
  assert.equal(windows(root, '03', 'http://models.example.net').url, 'http://proxy.test:8080')
  assert.equal(windows(root, '03', 'https://x.bypass.test').kind, 'direct')
  assert.equal(windows(root, '0b').kind, 'blocked')
  assert.equal(windows(root, '05').kind, 'blocked')
  assert.equal(windows('    ProxyEnable    REG_DWORD    0x0', '01').kind, 'direct')
  assert.equal(windows(root, undefined).kind, 'blocked')
  assert.equal(windows(root.replace('0x1', '0x0'), '03').kind, 'blocked', 'mixed OS snapshots cannot select the prior port')
  assert.equal(windows(root.replace('https=proxy.test:4443', 'socks=proxy.test:1080'), '03').kind, 'blocked')
})

test('environment routing matches scheme, suffix, IPv6 and port and rejects unsupported proxy protocols', () => {
  const settings = { ...env, HTTP_PROXY: 'http://proxy.test:80', ALL_PROXY: 'http://default.test',
    NO_PROXY: '.example.org:443,[2001:0DB8:0:0:0:0:0:2]:8080' }
  const route = (url, overrides = {}) => resolveProxyRoute(url, { platform: 'linux', env: { ...settings, ...overrides } })
  assert.equal(route(target).url, env.HTTPS_PROXY)
  assert.equal(route('ws://models.example.net').url, settings.HTTP_PROXY)
  assert.equal(route('https://MODEL.Example.org./').kind, 'direct')
  assert.equal(route('https://example.org:8443/').kind, 'proxy')
  assert.equal(route('https://notexample.org').kind, 'proxy')
  assert.equal(route('http://[2001:db8::2]:8080').kind, 'direct')
  assert.equal(route(target, { HTTPS_PROXY: '', ALL_PROXY: settings.ALL_PROXY }).url, settings.ALL_PROXY)
  assert.equal(route(target, { HTTPS_PROXY: 'socks5://invalid.test:1080' }).kind, 'blocked')
  assert.equal(route(target, { HTTPS_PROXY: 'http://user:%q@invalid.test:8080' }).kind, 'blocked')
  assert.equal(route('file:///etc/hosts').kind, 'blocked')
})

test('only concurrent policy reads share a snapshot; later requests see a switched or disabled system proxy', async () => {
  let calls = 0
  let system = manual
  const watcher = new ProxyWatcher({ platform: 'darwin', env, exec: async () => { calls++; return system } })
  const results = await Promise.all([watcher.routeFor(target), watcher.routeFor('http://models.example.net')])
  assert.equal(calls, 1)
  assert.deepEqual(results.map(r => r.url), ['http://[::1]:7443', 'http://127.0.0.1:7080'])
  system = manual.replace('7443', '8111')
  assert.equal((await watcher.routeFor(target)).url, 'http://[::1]:8111')
  system = '<dictionary> {\n}'
  assert.equal((await watcher.routeFor(target)).kind, 'direct')
  assert.equal(calls, 3)
})

test('incomplete OS snapshots and failed commands refuse the request; display details redact userinfo', async () => {
  for (const exec of [() => { throw new Error('bad command') }, async () => undefined,
    async () => '<dictionary> {\n HTTPSEnable : 0', async () => 'unparseable']) {
    const watcher = new ProxyWatcher({ platform: 'darwin', env, exec })
    assert.equal((await watcher.routeFor(target)).kind, 'blocked')
  }
  const raw = 'http://alice:secret@proxy.test:7897'
  const w = new ProxyWatcher({ platform: 'linux', env: { HTTPS_PROXY: raw } })
  assert.equal((await w.routeFor(target)).url, raw)
  const legacy = await w.current()
  assert.equal(legacy.url, raw)
  assert.doesNotMatch(legacy.detail, /alice|secret/)
})


test('successive panel and supervisor reads reflect an immediate port change or disable', async () => {
  const env = { HTTPS_PROXY: 'http://proxy.test:7897' }
  const w = new ProxyWatcher({ platform: 'linux', env })
  assert.equal((await w.current()).url, env.HTTPS_PROXY)
  env.HTTPS_PROXY = 'http://proxy.test:7899'
  assert.equal((await w.current()).url, env.HTTPS_PROXY)
  delete env.HTTPS_PROXY
  assert.equal((await w.current()).url, undefined)
})

test('the default HTTPS summary cannot advertise a stale environment proxy over an explicit OS mode', async () => {
  const env = { HTTPS_PROXY: 'http://user:password@env.test:8080' }
  for (const [platform, exec] of [
    ['darwin', async () => '<dictionary> {\n HTTPSEnable : 0\n}'],
    ['win32', async (_file, args) => args.includes('/v')
      ? '    DefaultConnectionSettings    REG_BINARY    460000000100000001000000'
      : '    ProxyEnable    REG_DWORD    0x0'],
  ]) {
    const w = new ProxyWatcher({ platform, exec, env })
    assert.equal((await w.routeFor(target)).kind, 'direct')
    const summary = await w.current()
    assert.equal(summary.url, undefined)
    assert.doesNotMatch(summary.detail, /user|password|env\.test/)
    w.options.exec = async () => undefined
    assert.equal((await w.routeFor(target)).kind, 'blocked')
    assert.equal((await w.current()).reason, 'system-unavailable')
  }
})

test('an explicit NO_PROXY bypass applies before OS routing and does not relax other hosts', async () => {
  const env = { HTTPS_PROXY: 'http://env.test', NO_PROXY: 'models.example.net:443' }
  const w = new ProxyWatcher({ platform: 'darwin', env, exec: async () => { throw new Error('read failed') } })
  assert.deepEqual(await w.routeFor(target), { kind: 'direct', reason: 'bypass' })
  assert.equal((await w.routeFor('https://models.example.net:8443')).kind, 'blocked')
})

test('malformed and unsupported destinations are rejected before OS lookup', async () => {
  const w = new ProxyWatcher({ platform: 'darwin', exec: () => assert.fail('no OS lookup expected') })
  for (const value of [null, {}, '/relative', 'foo:bar', 'file:///etc/hosts', 'https://.', 'https://foo..bar', 'http://localhost:0']) {
    assert.deepEqual(await w.routeFor(value), { kind: 'blocked', reason: 'invalid-target' })
  }
})
