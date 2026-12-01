import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

import * as bili from '../lib/bili.js'
import { EgressSupervisor } from '../lib/egress/supervise.js'
import { installChatRouting } from '../lib/egress/chat.js'

const host = '127.0.0.1'
const domain = 'bili-model.test'

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, host, resolve)
  })
  return server.address().port
}

async function freePort() {
  const server = net.createServer()
  const port = await listen(server)
  await new Promise(resolve => server.close(resolve))
  return port
}

async function waitFor(child, ready) {
  for (let i = 0; i < 100 && child.exitCode === null && !child.signalCode; ++i) {
    try { if (await ready()) return } catch { /* Startup has not bound its endpoint yet. */ }
    await delay(60)
  }
  throw new Error('child failed to become ready')
}

async function checkGeneration(biliCli, dir, tls) {
  const servers = [], sockets = new Set(), children = []
  const modelRequests = [], modelTunnels = new Set()
  let releaseStream, holdNext, rejectNext
  const gate = new Promise(resolve => { releaseStream = resolve })
  const portOf = async server => {
    servers.push(server)
    server.on('connection', client => {
      sockets.add(client)
      client.on('error', () => {})
      client.on('close', () => sockets.delete(client))
    })
    return listen(server)
  }
  async function exitNode(label) {
    const endpoint = https.createServer(tls, async (req, res) => {
      for await (const _chunk of req) { /* Drain the entire generated request. */ }
      assert.equal(req.method, 'POST')
      modelRequests.push(label)
      modelTunnels.add(req.socket)
      if (rejectNext) {
        rejectNext = false
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 403, message: 'fixture denied', status: 'PERMISSION_DENIED' } }))
        return
      }
      const hold = holdNext
      holdNext = false
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      const event = (part, stop) => 'data: ' + JSON.stringify({
        candidates: [{ content: { role: 'model', parts: [{ text: label + part }] }, ...(stop ? { finishReason: 'STOP' } : {}) }],
      }) + '\n\n'
      res.write(event('-start'))
      if (hold) await gate
      res.end(event('-end', true))
    })
    endpoint.keepAliveTimeout = 60_000
    return portOf(endpoint)
  }
  // Keep a tunnel attached to the exit selected when CONNECT was accepted.
  const exits = { HK: await exitNode('HK'), SG: await exitNode('SG') }
  const directPort = await exitNode('DIRECT')
  const provider = 'https://' + domain + ':' + directPort
  let rejectedConnects = 0, refuse = false
  let selected = 'HK'
  const forward = http.createServer()
  forward.on('connect', (req, client, head) => {
    if (req.url !== domain + ':' + directPort) return client.destroy()
    if (refuse) { rejectedConnects++; return client.end('HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n') }
    const upstream = net.connect(exits[selected], host, () => {
      client.write('HTTP/1.1 200 Connection established\r\n\r\n')
      if (head.length) upstream.write(head)
      client.pipe(upstream).pipe(client)
    })
    for (const [a, b] of [[client, upstream], [upstream, client]]) {
      a.on('error', () => b.destroy())
      a.on('close', () => b.destroy())
    }
  })
  const env = {
    HOME: dir, PATH: process.env.PATH, ELECTRON_RUN_AS_NODE: process.env.ELECTRON_RUN_AS_NODE,
    TMPDIR: dir, ACP_AUTO_UPDATE: '0', BILI_ADVISORY_CHECK: '0',
    XDG_CONFIG_HOME: join(dir, 'config'), XDG_STATE_HOME: join(dir, 'state'),
    XDG_DATA_HOME: join(dir, 'data'), XDG_CACHE_HOME: join(dir, 'cache'),
    BILI_CONFIG_FILE: join(dir, 'bili.json'), BILI_CA_FILE: tls.caFile, NODE_EXTRA_CA_CERTS: tls.caFile,
    BILI_LAUNCHER_LANE: 'dsh', BILI_PARENT_PID: String(process.pid),
    HTTP_PROXY: 'http://127.0.0.1:9', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: host,
  }
  const launch = (binary, argv) => {
    const child = spawn(binary, argv, { cwd: dir, env, stdio: ['ignore', 'ignore', 'pipe'] })
    child.stderr.resume()
    children.push(child)
    return child
  }
  const observers = [], disposers = []
  try {
    const proxy = 'http://' + host + ':' + await portOf(forward)
    const port = await freePort(), origin = 'http://' + host + ':' + port
    await writeFile(env.BILI_CONFIG_FILE, JSON.stringify({ providers: { [provider]: { proxy } } }))
    // Make direct fallback observable at a separate, reachable HTTPS origin and isolate child DNS.
    const dnsGuard = join(dir, 'loopback-dns.cjs')
    await writeFile(dnsGuard, `const dns = require('node:dns')
const lookup = dns.lookup.bind(dns)
const originalAsync = dns.promises.lookup.bind(dns.promises)
dns.promises.lookup = (name, options) => {
  if (name === '${domain}' || name === 'localhost') return originalAsync('127.0.0.1', options)
  if (name === '127.0.0.1' || name === '::1') return originalAsync(name, options)
  return Promise.reject(Object.assign(new Error('fixture DNS'), { code: 'ENOTFOUND' }))
}
dns.lookup = (name, options, cb) => {
  if (name === '${domain}' || name === 'localhost') return lookup('127.0.0.1', options, cb)
  if (name === '127.0.0.1' || name === '::1') return lookup(name, options, cb)
  const done = typeof options === 'function' ? options : cb
  queueMicrotask(() => done(Object.assign(new Error('fixture DNS'), { code: 'ENOTFOUND' })))
}
require('node:module').syncBuiltinESMExports()
`)
    const lane = launch(process.execPath, ['--require', dnsGuard, biliCli, 'start', '--host', host, '--port', String(port)])
    await waitFor(lane, async () => (await bili.getHealth(origin))?.pid === lane.pid)
    const locate = () => bili.locate({ env })
    assert.equal(locate()?.origin, origin)
    const profile = 'integration-profile'
    const shared = 'integration-profile-two'
    const claims = Object.fromEntries([profile, shared].map(owner =>
      [owner, { at: Date.now(), hosts: [domain], pid: process.pid, proxy }]))
    const ledger = { entries: { [provider]: { key: provider, owner: profile, written: { proxy } } },
      claims, failures: {}, suppressed: {}, migrated: [profile, shared] }
    await writeFile(join(dir,'egress.json'), JSON.stringify({ version: 1, lanes: { ['lane:'+env.BILI_CONFIG_FILE]: ledger } }))
    const store = { dir, data: { proxy: { enabled: true }, bili: { enabled: true, supervisor: true } }, save: async () => {} }
    let reloads = 0
    let decision = { kind: 'proxy', url: proxy }
    function observer(name) {
      const result = new EgressSupervisor({
        dir, profile: name, store, hosts: async () => [domain], proxy: async () => ({ available: true, url: proxy }),
        routeFor: async () => decision,
        bili: { locate, getConfig: bili.getConfig, getHealth: bili.getHealth, putProviders: bili.putProviders, backup: bili.backupConfig,
          reload: async (...args) => { reloads++; return bili.reloadConfig(...args) } },
      })
      observers.push(result)
      return result
    }
    const watchers = [observer(profile), observer(shared)]
    const before = (watch = watchers[0], decision = {kind:'proxy',url:proxy}) => watch.beforeBili(provider+'/v1beta/models/gemini-fixture:streamGenerateContent',origin,decision)
    const verifiedStatuses = []
    function mount(service) {
      let hook
      const fetchHost = { fetch }
      const profileDir = dirname(dirname(dirname(dirname(biliCli))))
      const ctx = { on(_event, listener) { hook = listener }, get() { return { dir: profileDir } } }
      disposers.push(installChatRouting(ctx, {
        fetchHost, enabled: () => true,
        routeFor: () => decision,
        beforeBili: (target, { origin }) => service.beforeBili(target, origin, decision),
        onStatus: status => verifiedStatuses.push(status.kind),
      }))
      return async () => {
        const stream = hook({ provider: 'google', model: 'gemini-fixture' }, () => (async function* () {
          yield await generate(fetchHost.fetch)
        })())
        for await (const response of stream) return response
      }
    }
    const managed = watchers.map(mount)
    async function generate(send = fetch) {
      return send(origin + '/bili/google/' + provider + '/v1beta/models/gemini-fixture:streamGenerateContent?alt=sse', {
        method: 'POST', headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(12000),
        body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'fixture' }] }] }),
      })
    }
    async function complete(expected, send = generate) {
      const res = await send()
      const sse = await res.text()
      assert.equal(res.status, 200, sse)
      assert.ok(sse.includes(expected + '-start') && sse.includes(expected + '-end'))
    }
    holdNext = true
    const openStream = await managed[0]()
    assert.equal(reloads, 1)
    const reader = openStream.body.getReader(), decode = new TextDecoder()
    const first = decode.decode((await reader.read()).value)
    assert.ok(first.includes('HK-start') && !first.includes('HK-end'))
    await complete('HK')
    await delay(30)
    const oldCount = modelTunnels.size
    selected = 'SG'
    await complete('HK')
    assert.equal(modelTunnels.size, oldCount, 'stale request reused pre-switch tunnel')
    await complete('SG', managed[1])
    assert.equal(reloads, 2)
    assert.equal(modelTunnels.size, oldCount + 1)
    releaseStream()
    let rest = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      rest += decode.decode(value)
    }
    assert.ok(rest.includes('HK-end'))
    rejectNext = true
    const failed = await managed[0]()
    assert.equal(reloads, 3)
    assert.deepEqual(verifiedStatuses, ['bili', 'bili', 'bili'])
    assert.equal(failed.status,403)
    await failed.text()
    await assert.rejects(before(watchers[0],{kind:'blocked'}))
    assert.deepEqual(modelRequests,['HK','HK','HK','SG','SG'], 'each submitted generation reached exactly one simulated upstream')
    refuse = true
    const broken = await managed[0]()
    assert.ok(broken.status >= 400)
    await broken.arrayBuffer()
    assert.ok(rejectedConnects >= 1)
    assert.equal(modelRequests.length, 5, 'failed CONNECT must never reach the direct origin')
    assert.equal(reloads, 4)
    decision = { kind: 'proxy', url: 'http://' + host + ':' + await freePort() }
    await assert.rejects(managed[0](), { routingReason: 'bili-peer-pending' })
    assert.equal(modelRequests.length, 5)
    await watchers[1].run('timer')
    const refused = await managed[0]()
    assert.ok(refused.status >= 400)
    await refused.arrayBuffer()
    assert.equal(modelRequests.length, 5, 'refused proxy port must never reach the direct origin')
    assert.equal(reloads, 4, 'the changed provider PUT already retires the pool')
    decision = { kind: 'direct', reason: 'no-proxy' }
    await watchers[1].run('timer')
    await complete('DIRECT', managed[0])
    assert.equal(JSON.parse((await bili.getConfig(origin)).text).providers[provider].proxy, '')
    refuse = false
    decision = { kind: 'proxy', url: proxy }
    await watchers[1].run('timer')
    await complete('SG', managed[0])
    assert.equal(JSON.parse((await bili.getConfig(origin)).text).providers[provider].proxy, proxy)
    assert.equal(reloads, 4)
    store.data.bili.enabled = false
    assert.equal(await before(), undefined)
    assert.equal(reloads, 4)
  } finally {
    releaseStream()
    for (const dispose of disposers) dispose()
    await Promise.all(observers.map(w => w.stop()))
    await Promise.all(children.map(async child => {
      if (child.exitCode !== null || child.signalCode) return
      const exited = once(child,'exit')
      child.kill()
      const forced = setTimeout(() => child.kill('SIGKILL'), 2000)
      try { await exited } finally { clearTimeout(forced) }
    }))
    for (const socket of sockets) socket.destroy()
    await Promise.all(servers.map(s => new Promise(ok => s.close(ok))))
  }
}

export async function verifyNativeBili(biliCli) {
  const dir = await mkdtemp(join(tmpdir(), 'native-bili-egress-'))
  try {
    const cert = join(dir, 'local-cert.pem'), key = join(dir, 'local-key.pem')
    const config = join(dir, 'openssl.cnf')
    await writeFile(config, '[req]\ndistinguished_name=dn\nx509_extensions=ex\nprompt=no\n[dn]\nCN=' + domain +
      '\n[ex]\nsubjectAltName=DNS:' + domain + '\nbasicConstraints=CA:TRUE\n')
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', config,
      '-out', cert, '-keyout', key], { stdio: 'ignore' })
    await checkGeneration(biliCli, dir, { cert: await readFile(cert), key: await readFile(key), caFile: cert })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}
