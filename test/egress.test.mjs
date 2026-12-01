import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer as createProxy } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { execFile, spawn } from 'node:child_process'
import { once } from 'node:events'
import fs, { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { syncBuiltinESMExports } from 'node:module'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'

import { backupConfig, getConfig, putProviders } from '../lib/bili.js'
import { parseScutilProxy } from '../lib/proxy.js'
import { parseProxy } from '../lib/http.js'
import { Store } from '../lib/state.js'
import { withLock } from '../lib/egress/lock.js'
import { EgressSupervisor } from '../lib/egress/supervise.js'

const GOOGLE = 'generativelanguage.googleapis.com'
const HTTPS = `https://${GOOGLE}`
const MITM = `mitm://${GOOGLE}`
const OTHER = 'https://unrelated.example'
const OLD = 'http://127.0.0.1:7897'
const NEW = 'http://127.0.0.1:7890'
const AUTH = { ok: false, reachable: true, reason: 'auth' }
const BLOCKED = { ok: false, reachable: true, reason: 'blocked' }
const ALIVE = { ok: true, reachable: true, reason: 'ok' }
const DEAD = { ok: false, reachable: false, reason: 'refused' }

async function temporary(t) {
  const dir = await mkdtemp(join(tmpdir(), 'model-sync-egress-test-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

function laneFixture(providers = {}) {
  const lane = {
    origin: 'http://127.0.0.1:18787',
    config: { providers: structuredClone(providers), compress: { keep: true } },
    puts: [],
    backups: [],
    locate() { return { origin: lane.origin, pid: 1, configPath: '/fake/bili.json' } },
    async getConfig() { return { status: 200, text: JSON.stringify(lane.config) } },
    async backup(dir, config) {
      lane.backups.push(structuredClone(config))
      return backupConfig(dir, config)
    },
    async putProviders(_origin, table) {
      lane.puts.push(table)
      lane.config.providers = structuredClone(table)
      return { status: 200 }
    },
  }
  return lane
}

async function supervisorFixture(t, lane = laneFixture()) {
  const root = await temporary(t)
  const shared = join(root, 'shared')
  const time = { now: 1_000_000 }
  const profile = async (id, options = {}) => {
    const store = new Store(join(root, id))
    await store.load()
    const proxy = { url: Object.hasOwn(options, 'url') ? options.url : OLD }
    const observations = []
    const responses = new Map([[OLD, ALIVE], [NEW, ALIVE]])
    const service = new EgressSupervisor({
      dir: shared, profile: id, bili: lane, store,
      proxy: async () => ({ available: proxy.url !== undefined, url: proxy.url }),
      hosts: async () => options.hosts ?? [GOOGLE],
      now: () => time.now,
      foreignProbe: options.foreignProbe,
      probe: options.probe ?? (async (url, { cacheBust }) => {
        assert.equal(cacheBust, true)
        observations.push(url)
        return responses.get(url) ?? DEAD
      }),
    })
    t.after(() => service.stop())
    return { service, store, proxy, responses, observations }
  }
  const journal = async () => JSON.parse(await readFile(join(shared, 'egress.json'), 'utf8')).lanes['lane:/fake/bili.json']
  return { lane, time, profile, journal }
}

test('system IPv6 literals produce a usable proxy authority', () => {
  const url = parseScutilProxy('HTTPSEnable : 1\nHTTPSProxy : ::1\nHTTPSPort : 7897')
  assert.equal(url, 'http://[::1]:7897')
  assert.equal(parseProxy(url).host, '::1')
})

test('background reconciliation preserves unowned declarations and never contacts a target', async (t) => {
  const original = { [HTTPS]: { proxy: OLD }, [MITM]: { proxy: OLD }, [OTHER]: { proxy: NEW } }
  const { profile } = await supervisorFixture(t, laneFixture(original))
  const { service, observations } = await profile('desktop', { url: undefined,
    foreignProbe: async () => assert.fail('foreign proxy contacted') })
  await service.run('boot')
  await service.run('timer')
  assert.deepEqual(service.bili.config.providers, original)
  assert.deepEqual(observations, [])
  assert.equal(service.bili.puts.length, 0)
})

test('missing system proxy or failed connectivity never withdraws an owned declaration', async (t) => {
  const { lane, profile } = await supervisorFixture(t)
  const { service, proxy, observations } = await profile('desktop')
  await service.run('manual')
  assert.deepEqual(lane.config.providers[HTTPS], { proxy: OLD })
  proxy.url = undefined
  await service.run('timer')
  assert.deepEqual(lane.config.providers[HTTPS], { proxy: OLD })
  assert.deepEqual(observations, [])
})

test('an explicitly configured foreign proxy is left to its owner without diagnostic traffic', async (t) => {
  const foreign = { proxy: 'https://fixture:password@example.invalid:8443', models: { keep: true } }
  const { lane, profile } = await supervisorFixture(t, laneFixture({ [HTTPS]: foreign }))
  const { service, store } = await profile('desktop', { url: NEW, foreignProbe: async () => assert.fail('foreign proxy contacted') })
  assert.equal((await service.run('manual')).phase, 'foreign')
  assert.equal((await service.run('timer')).phase, 'foreign')
  assert.deepEqual(lane.config.providers, { [HTTPS]: foreign })
  assert.equal(lane.puts.length, 0)
  assert.doesNotMatch(await readFile(store.file, 'utf8'), /fixture:password/)
})

test('407, 502 and externally changed entries remain in place', async (t) => {
  const { lane, profile, time } = await supervisorFixture(t)
  const { service, responses } = await profile('desktop')
  await service.run('manual')
  for (const result of [DEAD, AUTH, DEAD, BLOCKED, DEAD]) {
    responses.set(OLD, result)
    time.now += 20_000
    await service.run('timer')
  }
  assert.equal(lane.puts.length, 1)
  lane.config.providers[HTTPS] = { proxy: OLD, models: { pinned: true } }
  time.now += 20_000
  await service.run('timer')
  assert.equal((await service.run('revoke')).status, 'nothing-to-revoke')
  assert.equal(lane.puts.length, 1)
  assert.deepEqual(lane.config.providers[HTTPS].models, { pinned: true })
})

test('migration restores the original declarations exactly, regardless of their reachability', async (t) => {
  const openai = 'https://api.openai.com'
  const lane = laneFixture({ [HTTPS]: { proxy: NEW }, [MITM]: { proxy: NEW }, [openai]: { proxy: NEW } })
  const { profile } = await supervisorFixture(t, lane)
  const { service, store, responses } = await profile('desktop')
  store.data.bili.written = [
    { key: HTTPS, created: false, written: { proxy: NEW }, previous: { proxy: OLD } },
    { key: MITM, created: false, written: { proxy: NEW }, previous: { proxy: 'http://127.0.0.1:7', models: { keep: true } } },
    { key: openai, created: false, written: { proxy: NEW }, previous: { proxy: 'http://127.0.0.1:8' } },
  ]
  responses.set(OLD, AUTH)
  responses.set('http://127.0.0.1:8', { ok: false, reachable: true, reason: 'error' })
  assert.equal((await service.run('revoke')).status, 'revoked')
  assert.deepEqual(lane.config.providers, { [HTTPS]: { proxy: OLD }, [MITM]: { proxy: 'http://127.0.0.1:7', models: { keep: true } }, [openai]: { proxy: 'http://127.0.0.1:8' } })
})

test('desktop and web serialize writes, transfer claims on disable and respect manual revoke', async (t) => {
  const { lane, profile, time } = await supervisorFixture(t)
  const desktop = await profile('desktop')
  const web = await profile('web')
  await Promise.all([desktop.service.run('manual'), web.service.run('manual')])
  assert.equal(lane.puts.length, 1)
  const [owner, peer] = desktop.store.data.bili.written.length ? [desktop, web] : [web, desktop]
  owner.store.data.bili.enabled = false
  await owner.service.run('settings')
  assert.equal(lane.puts.length, 1)
  time.now += 20_000
  await peer.service.run('timer')
  assert.equal(peer.store.data.bili.written.length, 1)
  assert.equal((await peer.service.run('revoke')).status, 'revoked')
  owner.store.data.bili.enabled = true
  await owner.service.run('timer')
  await peer.service.run('timer')
  assert.deepEqual(lane.config.providers, {})
  assert.equal((await owner.service.run('manual')).status, 'applied')
})

test('an explicit revoke still reports revoked when the switch is already off', async (t) => {
  const { lane, profile } = await supervisorFixture(t)
  const { service, store } = await profile('desktop')
  await service.run('manual')
  store.data.bili.enabled = false
  const revoked = await service.run('revoke')
  assert.equal(revoked.status, 'revoked')
  assert.equal(revoked.phase, 'revoked')
  assert.deepEqual(lane.config.providers, {})
})

test('paused background performs no lane operations while manual sync stays gated', async (t) => {
  const { lane, profile } = await supervisorFixture(t)
  const { service, store, responses, observations } = await profile('desktop')
  store.data.bili.supervisor = false
  lane.config.providers[HTTPS] = { proxy: OLD }
  responses.set(OLD, DEAD)
  await service.run('boot')
  await service.run('timer')
  assert.equal(observations.length, 0)
  assert.equal(lane.puts.length, 0)
  assert.equal((await service.run('manual')).phase, 'foreign')
  assert.equal(lane.puts.length, 0)
})

test('backup failure, a 409, and a same-key external edit never overwrite providers', async (t) => {
  const lane = laneFixture({ [OTHER]: { models: { v1: true } } })
  const { profile, journal, time } = await supervisorFixture(t, lane)
  const { service } = await profile('desktop')
  const backup = lane.backup
  lane.backup = async () => { throw new Error('backup unavailable') }
  assert.equal((await service.run('manual')).status, 'error')
  assert.equal(lane.puts.length, 0)

  lane.backup = async (...args) => {
    lane.config.providers[OTHER].models = { v2: true }
    return backup(...args)
  }
  assert.equal((await service.run('manual')).phase, 'conflict')
  assert.equal(lane.puts.length, 0)
  assert.equal((await journal()).pending, undefined)

  lane.backup = backup
  lane.putProviders = async () => { lane.puts.push('rejected'); return { status: 409 } }
  assert.equal((await service.run('manual')).status, 'rejected')
  assert.equal(lane.puts.length, 1)
  const state = await journal()
  assert.equal(state.pending, undefined)
  assert.deepEqual(state.entries, {})
})

test('a dropped PUT response is reconciled from the real table before the next action', async (t) => {
  const { lane, profile, journal } = await supervisorFixture(t)
  const { service, store } = await profile('desktop')
  const put = lane.putProviders
  lane.putProviders = async (...args) => {
    await put(...args)
    throw new Error('reply lost')
  }
  assert.equal((await service.run('manual')).status, 'applied-unverified')
  assert.equal((await journal()).pending.length, 1)
  lane.putProviders = put
  await service.run('timer')
  assert.equal(lane.puts.length, 1)
  assert.equal(store.data.bili.written.length, 1)
  assert.equal((await journal()).pending, undefined)
})

test('a 500 after a successful file write does not lose ownership or present it as verified', async (t) => {
  const { lane, profile, journal } = await supervisorFixture(t)
  const { service, store } = await profile('desktop')
  const put = lane.putProviders
  lane.putProviders = async (...args) => {
    await put(...args)
    return { status: 500 }
  }
  assert.equal((await service.run('manual')).status, 'applied-unverified')
  assert.equal((await journal()).pending.length, 1)
  lane.putProviders = put
  assert.equal((await service.run('timer')).status, 'applied')
  assert.equal(store.data.bili.written.length, 1)
  assert.equal((await journal()).pending, undefined)
  assert.equal(lane.puts.length, 1)
})

test('whole-table readback detects a change to an unrelated value after PUT', async (t) => {
  const lane = laneFixture({ [OTHER]: { note: 'original' } })
  const { profile } = await supervisorFixture(t, lane)
  const { service, store } = await profile('desktop')
  const write = lane.putProviders
  lane.putProviders = async (...args) => {
    const reply = await write(...args)
    lane.config.providers[OTHER] = { note: 'changed' }
    return reply
  }
  assert.equal((await service.run('manual')).status, 'applied-unverified')
  assert.equal(store.data.bili.written.length, 1)
  assert.deepEqual(lane.config.providers[OTHER], { note: 'changed' })
  assert.equal(lane.puts.length, 1)
})

test('real child-process lock ownership survives contention and a dead process can be reaped', async (t) => {
  const dir = await temporary(t)
  const lock = join(dir, 'egress.lock')
  const module = new URL('../lib/egress/lock.js', import.meta.url).href
  const script = `import { withLock } from ${JSON.stringify(module)}
    await withLock(process.argv[1], async () => {
      console.log('entered')
      await new Promise((resolve) => process.stdin.once('end', resolve).resume())
    }, 500)`
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, lock], { stdio: ['pipe', 'pipe', 'pipe'] })
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill() })
  const [line] = await once(child.stdout, 'data')
  assert.match(line.toString(), /entered/)
  const contender = `import { withLock } from ${JSON.stringify(module)}
    try { await withLock(process.argv[1], () => console.log('entered'), 200) }
    catch (error) { console.log(error.code) }`
  const out = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', contender, lock])
  assert.equal(out.stdout.trim(), 'LOCK_TIMEOUT')
  const exited = once(child, 'exit')
  child.kill('SIGKILL')
  await exited
  await assert.rejects(withLock(lock, async () => { throw new Error('failed action') }), /failed action/)
  assert.equal(await withLock(lock, async () => 'released'), 'released')
})

test('real loopback HTTP contract, boot lifecycle, and restored port without touching host settings', async (t) => {
  let actualProviders = {}
  const sent = []
  const server = createHttpServer(async (request, response) => {
    if (request.url !== '/__bili/config') return response.writeHead(404).end()
    if (request.method === 'PUT') {
      let body = ''
      for await (const chunk of request) body += chunk
      const payload = JSON.parse(body)
      sent.push(payload)
      actualProviders = payload.providers
      return response.writeHead(200, { 'content-type': 'application/json' }).end('{}')
    }
    const raw = JSON.stringify({ providers: actualProviders, keep: true })
    response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ path: '/fake/bili.json', providers: actualProviders, raw, upstreamProxyMode: 'direct' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))

  const proxyServer = createProxy((socket) => socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\n\r\n')))
  await new Promise((resolve) => proxyServer.listen(0, '127.0.0.1', resolve))
  const port = proxyServer.address().port
  const proxyUrl = `http://127.0.0.1:${port}`
  t.after(() => { if (proxyServer.listening) proxyServer.close() })

  const origin = `http://127.0.0.1:${server.address().port}`
  const lane = { locate: () => ({ origin }), getConfig, putProviders, backup: backupConfig }
  const { profile, time } = await supervisorFixture(t, lane)
  const desktop = await profile('desktop', { url: proxyUrl })
  await desktop.service.run('boot')
  assert.equal(sent.length, 0)
  await desktop.service.run('manual')
  assert.deepEqual(sent[0], { providers: { [HTTPS]: { proxy: proxyUrl } } })
  await new Promise((resolve) => proxyServer.close(resolve))
  time.now += 20_000
  assert.equal((await desktop.service.run('timer')).fallback, 'lane')
  assert.deepEqual(actualProviders, { [HTTPS]: { proxy: proxyUrl } })
  assert.equal(sent.length, 1)
  await desktop.service.stop()
  assert.equal((await desktop.service.run('timer')).status, 'disposed')
})

test('foreground waits behind reconciliation and periodic ticks skip overlapping work', async (t) => {
  const { profile, lane } = await supervisorFixture(t)
  let release
  let reached
  const observing = new Promise((resolve) => { reached = resolve })
  const pending = new Promise((resolve) => { release = resolve })
  const { service } = await profile('desktop')
  const read = lane.getConfig.bind(lane)
  lane.getConfig = async () => { reached(); await pending; return read() }
  const boot = service.run('manual')
  await observing
  assert.equal((await service.run('timer')).status, 'busy')
  const manual = service.run('revoke')
  release()
  await boot
  assert.equal((await manual).status, 'revoked')
  assert.deepEqual(lane.config.providers, {})
})

test('start arms both timers once and stop disarms them before they can run', async (t) => {
  const { profile, lane } = await supervisorFixture(t)
  const { service } = await profile('desktop')
  const calls = []
  const timeouts = []
  const intervals = []
  t.mock.method(globalThis, 'setTimeout', (fn, delay) => {
    const timer = { fn, delay, unref() { this.referenced = false } }
    timeouts.push(timer)
    return timer
  })
  t.mock.method(globalThis, 'setInterval', (fn, delay) => {
    const timer = { fn, delay, unref() { this.referenced = false } }
    intervals.push(timer)
    return timer
  })
  t.mock.method(globalThis, 'clearTimeout', (timer) => calls.push(timer))
  t.mock.method(globalThis, 'clearInterval', (timer) => calls.push(timer))
  service.start()
  service.start()
  assert.deepEqual(timeouts.map(({ delay, referenced }) => [delay, referenced]), [[5_000, false]])
  assert.deepEqual(intervals.map(({ delay, referenced }) => [delay, referenced]), [[20_000, false]])
  await service.stop()
  assert.deepEqual(calls, [timeouts[0], intervals[0]])
  assert.equal(lane.puts.length, 0)
})

test('legacy revoke survives another config and the same port serving a different table', async (t) => {
  const { lane, profile } = await supervisorFixture(t)
  const { service, store } = await profile('desktop')
  const original = lane.origin
  const record = { key: HTTPS, created: true, written: { proxy: OLD } }
  Object.assign(store.data.bili, { enabled: true, origin: original, written: [record] })
  lane.origin = 'http://127.0.0.1:18788'
  assert.equal((await service.run('timer')).status, 'conflict')
  assert.deepEqual(store.data.bili.written, [record])
  store.data.bili.enabled = false
  assert.equal((await service.run('timer')).status, 'revoke-pending')
  assert.deepEqual(store.data.bili.written, [record])
  assert.equal(store.data.bili.origin, original)
  lane.origin = original
  assert.equal((await service.run('timer')).status, 'revoke-pending')
  assert.equal(lane.puts.length, 0)
  lane.config.providers[HTTPS] = record.written
  assert.equal((await service.run('timer')).status, 'disabled')
  assert.equal(lane.puts.length, 1)
  assert.deepEqual(lane.config.providers, {})
})

test('a lost PUT survives an offline revoke and a fresh supervisor before safe removal', async (t) => {
  const { lane, profile, journal } = await supervisorFixture(t)
  const desktop = await profile('desktop')
  const put = lane.putProviders.bind(lane)
  lane.putProviders = async (...args) => { await put(...args); throw new Error('reply lost') }
  assert.equal((await desktop.service.run('manual')).status, 'applied-unverified')
  assert.equal(desktop.store.data.bili.written.length, 0)
  const get = lane.getConfig.bind(lane)
  lane.getConfig = async () => { throw new Error('control went offline') }
  assert.equal((await desktop.service.run('timer')).status, 'applied-unverified')
  assert.equal((await desktop.service.run('revoke')).status, 'revoke-pending')
  assert.equal((await journal()).pending.length, 1)
  assert.equal(lane.puts.length, 1)
  await desktop.service.stop()
  const fresh = await profile('desktop')
  lane.getConfig = get
  lane.putProviders = put
  assert.equal((await fresh.service.run('timer')).status, 'revoked')
  assert.equal(lane.puts.length, 2)
  assert.equal((await journal()).pending, undefined)
  assert.deepEqual(lane.config.providers, {})
  await fresh.service.run('timer')
  assert.equal(lane.puts.length, 2)
})

test('a failed last GET before dispatch leaves no pending PUT or rejection', async (t) => {
  const { lane, profile, journal } = await supervisorFixture(t)
  const { service } = await profile('desktop')
  const get = lane.getConfig.bind(lane)
  let reads = 0
  lane.getConfig = async () => { if (++reads === 2) throw new Error('lane stopped'); return get() }
  assert.equal((await service.run('manual')).status, 'waiting-bili')
  assert.equal((await journal()).pending, undefined)
  assert.equal(lane.puts.length, 0)
})

test('disabling a non-owner releases its claim before the owner disables', async (t) => {
  const { lane, profile } = await supervisorFixture(t)
  const owner = await profile('desktop')
  await owner.service.run('manual')
  const peer = await profile('web')
  await peer.service.run('manual')
  assert.equal(peer.store.data.bili.written.length, 0)
  peer.store.data.bili.enabled = false
  await peer.service.run('settings')
  owner.store.data.bili.enabled = false
  await owner.service.run('settings')
  assert.deepEqual(lane.config.providers, {})
})

test('an authoritative shared ledger releases unchanged keys despite a neighbouring external edit', async (t) => {
  const openai = 'api.openai.com'
  const key = 'https://' + openai
  const { lane, profile } = await supervisorFixture(t)
  const { service, store } = await profile('desktop', { hosts: [GOOGLE, openai] })
  await service.run('manual')
  delete store.data.bili.configIdentity
  store.data.bili.enabled = false
  lane.config.providers[HTTPS] = { proxy: OLD, note: 'user edit' }
  assert.equal((await service.run('timer')).status, 'disabled')
  assert.equal(lane.config.providers[key], undefined)
  assert.deepEqual(lane.config.providers[HTTPS], { proxy: OLD, note: 'user edit' })
})

async function requestFixture(t, initial = {}) {
  const lane = laneFixture(initial)
  const where = { ...lane.locate(), lane: 'dsh', source: 'instance', instanceId: 'instance', pid: process.pid }
  lane.locate = () => where
  lane.getHealth = async () => ({ ok: true, version: '0.1.218', watchdog: { parentPid: process.pid }, pid: process.pid, instanceId: where.instanceId })
  lane.reloads = 0
  lane.reload = async () => { lane.reloads++; return true }
  const { profile, journal, time } = await supervisorFixture(t, lane)
  const { service, store } = await profile('desktop')
  const upstream = HTTPS + '/v1beta/models/model:streamGenerateContent'
  const prepare = (decision = { kind: 'proxy', url: OLD }, url = upstream) =>
    service.beforeBili(url, where.origin, decision)
  return { lane, where, service, prepare, store, journal, upstream, profile, time }
}

test('actual generation aligns the verified lane exactly once and preserves explicit bypass', async t => {
  const { lane, service, prepare } = await requestFixture(t)
  await service.run('boot')
  assert.equal(lane.puts.length, 0)
  assert.equal(await prepare(), true)
  assert.equal(lane.puts.length, 1)
  assert.equal(lane.reloads, 0, 'a provider PUT already retires proxy pools')
  assert.equal(await prepare(), true)
  assert.equal(lane.reloads, 1)
  assert.equal(await prepare({ kind: 'direct', reason: 'no-proxy' }), true)
  assert.equal(lane.config.providers[HTTPS].proxy, '')
  await service.run('timer')
  assert.equal(lane.config.providers[HTTPS].proxy, '')
  assert.equal(await prepare({ kind: 'direct', reason: 'no-proxy' }), true)
  assert.equal(lane.puts.length, 2)
  assert.equal(lane.reloads, 1)
  await assert.rejects(prepare({ kind: 'blocked' }), /代理不可用/)
  await assert.rejects(prepare({ kind: 'proxy', url: 'socks5://localhost' }), /代理不可用/)
  assert.equal(lane.config.providers[HTTPS].proxy, '')
  assert.equal(await prepare(), true)
  lane.reload = async () => false
  await assert.rejects(prepare(), /刷新未经确认/)
  assert.equal(lane.config.providers[HTTPS].proxy, OLD)
})

test('a foreign exact route, longer prefix or bound alias is delegated without mutation', async t => {
  for (const extra of [
    { [HTTPS]: { proxy: NEW } },
    { [HTTPS + '/v1beta/']: { models: {} } },
    { alias: { bind: HTTPS + '/v1beta', proxy: NEW } },
    { [HTTPS + '/v1beta']: { bind: OTHER, proxy: NEW } },
  ]) {
    const { prepare, lane } = await requestFixture(t, extra)
    assert.equal(await prepare(), undefined)
    assert.equal(lane.reloads, 0)
    assert.equal(lane.puts.length, 0)
    assert.deepEqual(lane.config.providers, extra)
  }
})

test('a new third-party model origin with a custom port is managed and revoked on demand', async t => {
  const { prepare, service, lane } = await requestFixture(t)
  const origin = 'https://model.example.invalid:9443'
  const target = origin + '/v1/responses'
  assert.equal(await prepare({ kind: 'proxy', url: OLD }, target), true)
  assert.deepEqual(lane.config.providers[origin], { proxy: OLD })
  await service.run('timer')
  assert.equal(await prepare({ kind: 'proxy', url: NEW }, target), true)
  assert.deepEqual(lane.config.providers[origin], { proxy: NEW })
  assert.equal(lane.puts.length, 2)
  await service.run('revoke')
  assert.equal(lane.config.providers[origin], undefined)
  assert.equal(await prepare({ kind: 'proxy', url: OLD }, target), undefined)
  await service.run('settings')
  assert.equal(await prepare({ kind: 'direct' }, target), true)
  assert.deepEqual(lane.config.providers[origin], { proxy: '' })
  service.store.data.bili.enabled = false
  assert.equal(await prepare({ kind: 'proxy', url: OLD }, target), undefined)
  await service.run('settings')
  assert.equal(lane.config.providers[origin], undefined)
})

test('a simulated middleware holds its old stream and opens the next request on the selected exit', async t => {
  const { prepare, lane } = await requestFixture(t)
  let selected = 'HK', pooled, requests = 0
  lane.reload = async () => { pooled = undefined; return true }
  const open = () => {
    requests++
    const exit = pooled ??= selected
    return { lastChunk: () => exit }
  }
  assert.equal(await prepare(), true)
  const stream = open()
  selected = 'SG'
  assert.equal(open().lastChunk(), 'HK')
  assert.equal(await prepare(), true)
  assert.equal(open().lastChunk(), 'SG')
  assert.equal(stream.lastChunk(), 'HK')
  assert.equal(requests, 3)
})

test('changed instance, unconfirmed write, and external mutation during reload stop managed generation', async t => {
  const { lane, prepare, where } = await requestFixture(t)
  assert.equal(await prepare(), true)
  lane.reload = async () => { lane.config.providers[HTTPS] = { proxy: NEW }; return true }
  await assert.rejects(prepare(), /刷新期间改变/)
  assert.equal(await prepare(),undefined, 'external edits are never reverted')
  lane.config.providers[HTTPS] = {proxy:OLD}
  lane.getHealth = async () => ({ ok: true, pid: process.pid, version: '0.1.218', watchdog: { parentPid: process.pid }, instanceId: 'other' })
  await assert.rejects(prepare(), /实例已改变/)
  lane.getHealth = async () => ({ ok: true, pid: process.pid, version: '0.1.218', watchdog: { parentPid: process.pid }, instanceId: where.instanceId })
  lane.putProviders = async () => { throw new Error('unknown PUT result') }
  await assert.rejects(prepare({kind:'proxy', url:NEW}), /写入未经回读确认/)
  assert.equal(lane.config.providers[HTTPS].proxy,OLD)
})

test('uninstall hands declarations to an active peer and the final unload restores only owned rows', async t => {
  const initial = { [OTHER]: { proxy: NEW } }
  const { lane, profile, journal } = await supervisorFixture(t, laneFixture(initial))
  const desktop = await profile('desktop'), web = await profile('web')
  await desktop.service.run('manual')
  await web.service.run('manual')
  await desktop.service.stop()
  assert.equal((await journal()).entries[HTTPS].owner, 'web')
  assert.equal(lane.puts.length, 1)
  await web.service.stop()
  assert.deepEqual(lane.config.providers, initial)
  assert.equal(lane.puts.length, 2)
})

test('an unrelated spawning environment is delegated and a restarted native instance needs new proof', async t => {
  const { prepare, service, lane, where } = await requestFixture(t)
  const parent = process.ppid
  lane.getHealth = async () => ({ ok: true, pid: where.pid, instanceId: where.instanceId,
    version: '0.1.218', watchdog: { parentPid: parent } })
  assert.equal(await prepare(), undefined)
  assert.equal(lane.puts.length, 0)
  lane.getHealth = async () => ({ ok: true, pid: where.pid, instanceId: where.instanceId,
    version: '0.1.218', watchdog: { parentPid: process.pid } })
  assert.equal(await prepare(), true)
  const ledger = JSON.parse(await readFile(service.file, 'utf8'))
  const row = ledger.lanes['lane:' + where.configPath]
  assert.equal(row.native.id, where.instanceId)
  row.native.parent = parent
  await writeFile(service.file, JSON.stringify(ledger))
  lane.getHealth = async () => ({ ok: true, pid: where.pid, instanceId: where.instanceId,
    version: '0.1.218', watchdog: { parentPid: parent } })
  assert.equal(await prepare(), true, 'a second profile can rely on the same instance proof')
  where.instanceId = 'new-process'
  assert.equal(await prepare(), undefined)
})

test('offline unload and expired leases restore only plugin-owned records on the next live reconciliation', async t => {
  const { lane, time, profile, journal } = await supervisorFixture(t)
  const desktop = await profile('desktop'), peer = await profile('web', { url: undefined })
  await desktop.service.run('manual')
  const get = lane.getConfig.bind(lane)
  lane.getConfig = async () => { throw new Error('offline') }
  await desktop.service.stop()
  assert.deepEqual((await journal()).departed, ['desktop'])
  lane.getConfig = get
  await peer.service.run('timer')
  assert.deepEqual(lane.config.providers, {})

  const fresh = await profile('desktop')
  await fresh.service.run('manual')
  const ledger = JSON.parse(await readFile(fresh.service.file, 'utf8'))
  const record = ledger.lanes['lane:/fake/bili.json']
  record.claims.desktop.pid = 2147483647
  await writeFile(fresh.service.file, JSON.stringify(ledger))
  await peer.service.run('timer')
  assert.equal(lane.config.providers[HTTPS].proxy, OLD)
  time.now += 61000
  await peer.service.run('timer')
  assert.deepEqual(lane.config.providers, {})
})

test('a first generation whose PUT reply is lost can be released without any prior timer tick', async t => {
  const { lane, prepare, service, journal } = await requestFixture(t)
  const put = lane.putProviders.bind(lane)
  let duringPut
  lane.putProviders = async (...args) => {
    duringPut = await journal()
    await put(...args)
    throw new Error('reply lost after applying')
  }
  await assert.rejects(prepare(), /写入未经回读确认/)
  assert.equal(lane.config.providers[HTTPS].proxy, OLD)
  lane.putProviders = put
  await service.stop()
  assert.deepEqual(lane.config.providers, {}, 'unload must restore the accepted, unacknowledged write')
  assert.equal(duringPut.claims.desktop.pid, process.pid)
  assert.equal(duringPut.claims.desktop.session, service.session)
  assert.equal(duringPut.pending[0].key, HTTPS)
})

test('a peer reclaims a first generation after a crash between PUT and readback', async t => {
  const { lane, prepare, service, profile, time } = await requestFixture(t)
  const custom = 'https://custom.example:9443'
  const put = lane.putProviders.bind(lane)
  lane.putProviders = async (...args) => { await put(...args); throw new Error('reply lost') }
  await assert.rejects(prepare({ kind: 'proxy', url: OLD }, custom + '/v1/responses'))
  lane.putProviders = put
  const journal = JSON.parse(await readFile(service.file, 'utf8'))
  const record = journal.lanes['lane:/fake/bili.json']
  // Turn the fixture's still-running PID into a dead one without performing normal disposal.
  if (record.claims.desktop) record.claims.desktop.pid = 2147483647
  await writeFile(service.file, JSON.stringify(journal))
  time.now += 61_000
  const peer = await profile('web', { url: undefined })
  await peer.service.run('timer')
  assert.equal(lane.config.providers[custom], undefined)
})

test('a profile returning to an older journal without a request lease recovers its confirmed custom entry', async t => {
  const { lane, where, service, profile } = await requestFixture(t)
  const key = 'https://custom.example:9443'
  const change = { key, after: { proxy: OLD }, record: { key, created: true, owner: 'desktop', written: { proxy: OLD } } }
  lane.config.providers[key] = change.after
  await mkdir(dirname(service.file), { recursive: true })
  await writeFile(service.file, JSON.stringify({ version: 1, lanes: {
    ['lane:' + where.configPath]: { entries: {}, claims: {}, migrated: [], suppressed: {}, pending: [change] },
  } }))
  const peer = await profile('web', {url: undefined})
  await peer.service.run('timer')
  assert.deepEqual(lane.config.providers[key], change.after, 'an unrelated profile cannot infer an old owner is dead')
  await service.run('boot')
  await service.stop()
  assert.equal(lane.config.providers[key], undefined)
})

test('recover dead and empty directory locks on systems which cannot rename over a directory', async t => {
  const dir = await temporary(t)
  const lock = join(dir, 'egress.lock')
  const rename = fs.rename
  // libuv on Windows uses MoveFileExW, which refuses existing directories, including empty ones.
  const mock = t.mock.method(fs, 'rename', async (from, to) => {
    if (to === lock && await fs.stat(to).then(stat => stat.isDirectory(), () => false)) {
      throw Object.assign(new Error('existing directory'), { code: 'EPERM' })
    }
    return rename(from, to)
  })
  syncBuiltinESMExports()
  try {
    for (const marker of ['owner-2147483647-123-dead', undefined]) {
      await mkdir(lock)
      if (marker) await writeFile(join(lock, marker), '')
      assert.equal(await withLock(lock, () => 'acquired', 500), 'acquired')
    }
  } finally {
    mock.mock.restore()
    syncBuiltinESMExports()
  }
})

test('two live profiles converge on a changed target policy when the non-owner sends next', async t => {
  const { service, profile, prepare, lane, where, upstream, time } = await requestFixture(t)
  const web = await profile('web')
  const read = url => {
    assert.equal(url, HTTPS)
    return Promise.resolve({ kind: 'proxy', url: NEW })
  }
  service.routeFor = web.service.routeFor = read
  const browserRequest = url => web.service.beforeBili(upstream, where.origin, {kind: 'proxy', url})
  assert.equal(await prepare(), true)
  assert.equal(await browserRequest(OLD), true)
  const writes = lane.puts.length
  time.now += 20_000
  await service.run('timer')
  await web.service.run('timer')
  assert.equal(lane.puts.length, writes, 'heartbeat reads local policy without rewriting the native provider')
  assert.equal(await browserRequest(NEW), true)
  assert.equal(lane.config.providers[HTTPS].proxy, NEW)
})

test('a shared native route cannot overwrite a different live profile policy', async t => {
  const { service, profile, prepare, lane, where, upstream, time } = await requestFixture(t)
  const web = await profile('web')
  let webRoute = OLD
  service.routeFor = async () => ({kind: 'proxy', url: NEW})
  web.service.routeFor = async () => ({kind: 'proxy', url: webRoute})
  await prepare()
  await web.service.beforeBili(upstream, where.origin, {kind:'proxy', url:OLD})
  const original = lane.config.providers[HTTPS]
  await assert.rejects(prepare({kind:'proxy',url:NEW}), /等待/)
  time.now += 20_000
  await web.service.run('timer')
  await assert.rejects(prepare({kind:'proxy',url:NEW}), /不同/)
  assert.strictEqual(lane.config.providers[HTTPS], original)
  assert.equal(lane.puts.length, 1)
  webRoute = NEW
  time.now += 20_000
  await web.service.run('timer')
  assert.equal(await prepare({kind:'proxy',url:NEW}), true)
  assert.equal(lane.config.providers[HTTPS].proxy, NEW)
})
