/**
 * Egress transport: public `undici` API, host-dispatcher isolation, CONNECT
 * matrix across undici majors, and the safe-degradation contract.
 *
 * The chat transport is the one place this plugin reaches into `node_modules`
 * directly, so the tests pin the two things that can silently rot:
 *
 *  1. the loader may only touch the *public* package root — a private
 *     `undici/lib/**` import is exactly what this refactor removed;
 *  2. loading it must not replace the host's global dispatcher (Node or a
 *     shipped SDK owns that; the host fixture asserts it stays the same).
 *
 * CONNECT is exercised through the local TLS fixture shape used by
 * `chat-egress.test.mjs`, for undici 7 and undici 8, because `ProxyAgent` and
 * the `clientFactory` CONNECT pool are the parts whose public surface changed.
 */

import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile, access } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  ANCHOR_ENV,
  DISPATCHER_SYMBOL,
  NEWER_DISPATCHER_SYMBOL,
  ensureHostDispatcher,
  loadChatTransport,
} from '../lib/egress/transport.js'
import { installChatRouting } from '../lib/egress/chat.js'
import { asarAvailable, asarModules } from '../scripts/asar.mjs'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const EGRESS = join(ROOT, 'lib', 'egress')
const PROFILE_DIR = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', 'desktop')
const PROFILE_UNDICI_ANCHOR = join(PROFILE_DIR, 'package.json')
const ASAR_UNDICI_ANCHOR = join(asarModules(), '..', 'package.json')
const electron = typeof process.versions.electron === 'string'

async function exists(path) {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/** @param {http.Server} server */
async function listening(t, server) {
  const sockets = new Set()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((done) => server.listen(0, '127.0.0.1', done))
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise((done) => server.close(done))
  })
  return server.address().port
}

/** Self-signed certificate for the CONNECT backend. */
async function certificate(t) {
  const dir = await mkdtemp(join(tmpdir(), 'transport-cert-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const keyFile = join(dir, 'key.pem')
  const certFile = join(dir, 'cert.pem')
  const conf = join(dir, 'openssl.cnf')
  await writeFile(
    conf,
    '[req]\ndistinguished_name=dn\nx509_extensions=ex\nprompt=no\n[dn]\nCN=chat.fixture.test\n[ex]\nsubjectAltName=DNS:chat.fixture.test\nbasicConstraints=CA:TRUE\n',
  )
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', conf, '-out', certFile, '-keyout', keyFile], { stdio: 'ignore' })
  return { certFile, tls: { key: await readFile(keyFile), cert: await readFile(certFile) } }
}

/** An HTTP CONNECT proxy that tunnels to a fixed local port. */
async function tunnel(t, selectPort) {
  const server = http.createServer()
  server.on('connect', (request, downstream, head) => {
    const target = net.connect(selectPort(request), '127.0.0.1', () => {
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) target.write(head)
      downstream.pipe(target).pipe(downstream)
    })
    for (const [a, b] of [[target, downstream], [downstream, target]]) {
      a.on('error', () => b.destroy())
      a.on('close', () => b.destroy())
    }
  })
  return { url: 'http://127.0.0.1:' + (await listening(t, server)) }
}

/* ─────────────────────── loader: public API only ─────────────────────── */

test('the loader reaches undici only through the public package root', async () => {
  const names = (await readdir(EGRESS)).filter((name) => name.endsWith('.js'))
  assert.ok(names.includes('transport.js'))
  for (const name of names) {
    const source = await readFile(join(EGRESS, name), 'utf8')
    assert.doesNotMatch(source, /(?:require\(|from\s+)['"]undici\/lib\//, `${name} must not import private undici modules`)
    assert.doesNotMatch(source, /pool\.connect\s*=/i, `${name} must not patch the CONNECT method`)
  }
  const transport = await readFile(join(EGRESS, 'transport.js'), 'utf8')
  assert.match(transport, /require\('undici'\)/)
  assert.match(transport, /Dispatcher1Wrapper\.wrapHandler/)
  // chat.js keeps its public seam for scripts that imported it from there.
  const chat = await readFile(join(EGRESS, 'chat.js'), 'utf8')
  assert.match(chat, /export \{ loadChatTransport \}/)
})

test('each available undici copy loads through its root exports', { skip: electron ? false : 'needs Electron-as-node for the app.asar copy' }, async () => {
  const anchors = []
  if (await exists(PROFILE_UNDICI_ANCHOR)) anchors.push(['7', PROFILE_UNDICI_ANCHOR])
  const asarAnchor = join(asarModules(), 'undici', 'package.json')
  if (JSON.parse(await readFile(asarAnchor, 'utf8').catch(() => '{}')).version?.startsWith('8.')) {
    anchors.push(['8', ASAR_UNDICI_ANCHOR])
  }
  assert.ok(anchors.length > 0, 'no undici copy was found to test')
  for (const [expectedMajor, anchor] of anchors) {
    const transport = loadChatTransport(undefined, { anchors: [anchor] })
    assert.equal(String(transport.major), expectedMajor)
    for (const name of ['Agent', 'ProxyAgent', 'Pool']) assert.equal(typeof transport[name], 'function', `${name} is a root export`)
    assert.equal(typeof transport.clientFactory, 'function')
    if (expectedMajor === '8') assert.equal(typeof transport.wrapHandler, 'function', '8.x adapts legacy handlers publicly')
    else assert.equal(transport.wrapHandler, undefined, '7.x accepts the host handler natively')
  }
})

test('the test anchor override forces one copy', { skip: electron ? false : 'needs the bundled undici copies' }, async () => {
  const previous = process.env[ANCHOR_ENV]
  try {
    process.env[ANCHOR_ENV] = PROFILE_UNDICI_ANCHOR
    const transport = loadChatTransport(undefined)
    assert.equal(transport.major, 7)
  } finally {
    if (previous === undefined) delete process.env[ANCHOR_ENV]
    else process.env[ANCHOR_ENV] = previous
  }
})

test('loading the transport leaves the host dispatcher symbols untouched', { skip: electron ? false : 'needs a real host process' }, async () => {
  // Pretend the host (or an SDK) already installed its dispatcher, as the
  // shipped app has by plugin-mount time.
  ensureHostDispatcher()
  const before = [globalThis[DISPATCHER_SYMBOL], globalThis[NEWER_DISPATCHER_SYMBOL]]
  assert.notEqual(before[0] ?? before[1], undefined, 'the host owns a dispatcher before the plugin loads')
  loadChatTransport(undefined, { anchors: [PROFILE_UNDICI_ANCHOR] })
  assert.deepEqual([globalThis[DISPATCHER_SYMBOL], globalThis[NEWER_DISPATCHER_SYMBOL]], before)
})

test('a cold host process gets Node\'s own dispatcher and a working host fetch', { skip: electron ? false : 'needs a real host process' }, async (t) => {
  const previous = process.env[ANCHOR_ENV]
  let child
  try {
    process.env[ANCHOR_ENV] = PROFILE_UNDICI_ANCHOR
    const server = http.createServer((request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' })
      response.end('host-fetch-ok')
    })
    const port = await listening(t, server)
    const script = join(ROOT, '.tmp-cold-boot.mjs')
    await writeFile(script, `
      const { ensureHostDispatcher, loadChatTransport, DISPATCHER_SYMBOL } = await import(${JSON.stringify(new URL('../lib/egress/transport.js', import.meta.url).href)})
      ensureHostDispatcher()
      const transport = loadChatTransport(undefined)
      const dispatcher = globalThis[DISPATCHER_SYMBOL]
      const name = dispatcher?.constructor?.name ?? 'undefined'
      const response = await fetch(process.argv[2])
      process.stdout.write(JSON.stringify({ major: transport.major, dispatcher: name, body: await response.text(), status: response.status }))
    `)
    t.after(() => rm(script, { force: true }))
    const output = await new Promise((resolve, reject) => {
      child = spawn(process.execPath, [script, `http://127.0.0.1:${port}/`], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      let out = ''
      let err = ''
      child.stdout.on('data', (chunk) => { out += chunk })
      child.stderr.on('data', (chunk) => { err += chunk })
      child.once('error', reject)
      child.once('exit', (code) => code === 0 ? resolve(out) : reject(new Error(`cold boot exited ${code}: ${err}`)))
    })
    const result = JSON.parse(output)
    assert.equal(result.major, 7)
    assert.equal(result.dispatcher, 'Agent', 'the dispatcher is Node\'s own Agent, not the package copy')
    assert.equal(result.status, 200)
    assert.equal(result.body, 'host-fetch-ok')
  } finally {
    if (child?.exitCode === null) child.kill('SIGKILL')
    if (previous === undefined) delete process.env[ANCHOR_ENV]
    else process.env[ANCHOR_ENV] = previous
  }
})

/* ─────────────────────── CONNECT across undici majors ─────────────────────── */

for (const major of ['7', '8']) {
  test(`CONNECT proxy + TLS + CONNECT pool works on undici ${major}`, { skip: electron ? false : 'needs the bundled undici copies' }, async (t) => {
    const anchor = major === '7' ? PROFILE_UNDICI_ANCHOR : ASAR_UNDICI_ANCHOR
    if (!(await exists(anchor))) return t.skip(`no undici ${major} copy available`)
    const transport = loadChatTransport(undefined, { anchors: [anchor] })
    const { tls } = await certificate(t)
    const body = Buffer.from('data: {"connect":"ok"}\r\n\r\n')
    const backend = https.createServer(tls, (request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.end(body)
    })
    const backendPort = await listening(t, backend)
    const proxy = await tunnel(t, () => backendPort)
    const ProxyAgent = class extends transport.ProxyAgent {
      constructor(options) {
        super({ ...options, requestTls: { ...options.requestTls, ca: tls.cert } })
      }
    }
    const agent = new ProxyAgent({
      uri: proxy.url, clientFactory: transport.clientFactory,
      connectTimeout: 5000, proxyTls: { timeout: 5000 }, requestTls: { timeout: 5000, ca: tls.cert },
    })
    try {
      const response = await fetch('https://chat.fixture.test/v1/chat/completions', {
        method: 'POST',
        body: 'fixture',
        dispatcher: {
          dispatch(options, handler) {
            agent.dispatch(options, transport.wrapHandler ? transport.wrapHandler(handler) : handler)
            return false
          },
        },
      })
      assert.equal(response.status, 200)
      assert.equal(Buffer.from(await response.arrayBuffer()).toString(), body.toString())
    } finally {
      await agent.close().catch(() => {})
    }
  })
}

/* ─────────────────────── safe degradation (§7.4) ─────────────────────── */

/** Mount the real routing with a transport that will fail to load. */
function mountWithBrokenTransport(t, options) {
  let hook
  const host = { fetch: options.fetchHost ?? globalThis.fetch }
  const dispose = installChatRouting(
    {
      on(event, fn) {
        assert.equal(event, 'llm/stream')
        hook = fn
      },
    },
    { enabled: () => true, fetchHost: host, routeFor: options.routeFor, onStatus: options.onStatus },
  )
  t.after(dispose)
  return async (run) => {
    const out = []
    for await (const part of hook({ provider: 'test', model: 'test' }, () =>
      (async function* () {
        yield await run(host.fetch)
      })(),
    )) out.push(part)
    return out[0]
  }
}

test('a direct send survives a missing transport by delegating to the host dispatcher', async (t) => {
  const previous = process.env[ANCHOR_ENV]
  process.env[ANCHOR_ENV] = '/nonexistent/anchor/package.json'
  t.after(() => {
    if (previous === undefined) delete process.env[ANCHOR_ENV]
    else process.env[ANCHOR_ENV] = previous
  })
  const status = []
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/plain' })
    response.end('degraded-direct')
  })
  const port = await listening(t, server)
  const invoke = mountWithBrokenTransport(t, {
    routeFor: async () => { throw new Error('a loopback target must never consult the proxy policy') },
    onStatus: (row) => status.push(row),
  })
  const response = await invoke((fetch) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', body: 'fixture' }))
  assert.equal(await response.text(), 'degraded-direct')
  assert.deepEqual(status.at(-1), { kind: 'delegated' })
})

test('a proxy-policy send never falls back direct when the transport is missing', async (t) => {
  const previous = process.env[ANCHOR_ENV]
  process.env[ANCHOR_ENV] = '/nonexistent/anchor/package.json'
  t.after(() => {
    if (previous === undefined) delete process.env[ANCHOR_ENV]
    else process.env[ANCHOR_ENV] = previous
  })
  let contacts = 0
  const proxy = http.createServer()
  proxy.on('connect', (_request, socket) => {
    contacts++
    socket.destroy()
  })
  const proxyPort = await listening(t, proxy)
  const status = []
  const invoke = mountWithBrokenTransport(t, {
    routeFor: async () => ({ kind: 'proxy', url: `http://127.0.0.1:${proxyPort}` }),
    onStatus: (row) => status.push(row),
  })
  await assert.rejects(invoke((fetch) => fetch('https://chat.fixture.test/v1/chat/completions', { method: 'POST', body: 'fixture' })))
  assert.deepEqual(status.at(-1), { kind: 'blocked', reason: 'transport-unavailable' })
  assert.equal(contacts, 0, 'no direct or proxy connection may be attempted')
})

test('a newer consumer handler without an 8.x adapter is refused before dispatch', async (t) => {
  const status = []
  let seen
  /** A fake host fetch that drives our dispatcher with a v2 handler, like a future Node fetch. */
  const host = {
    fetch: async (input, init) => {
      const handler = {
        onRequestStart() {},
        onRequestUpgrade() {},
        onResponseStarted() {},
        onResponseData() {},
        onResponseEnd() {},
        onResponseError(_controller, error) { seen = error },
        onError(error) { seen = error },
      }
      init.dispatcher.dispatch({ origin: 'https://chat.fixture.test', path: '/v1/chat/completions', method: 'POST', headers: {} }, handler)
      return new Response('stub')
    },
  }
  let hook
  const dispose = installChatRouting(
    { on(event, fn) { assert.equal(event, 'llm/stream'); hook = fn } },
    {
      enabled: () => true,
      fetchHost: host,
      // A 7.x-shaped transport: it has no public legacy-handler adapter.
      transport: { major: 7, Agent: class {}, ProxyAgent: class {}, clientFactory: () => ({}) },
      routeFor: async () => ({ kind: 'direct' }),
      onStatus: (row) => status.push(row),
    },
  )
  t.after(dispose)
  const out = []
  for await (const part of hook({ provider: 'test', model: 'test' }, () =>
    (async function* () {
      yield await host.fetch('https://chat.fixture.test/v1/chat/completions', { method: 'POST', body: 'fixture' })
    })(),
  )) out.push(part)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(out.length, 1)
  assert.match(String(seen?.message ?? ''), /transport-incompatible/)
  assert.deepEqual(status.at(-1), { kind: 'blocked', reason: 'transport-incompatible' })
})
