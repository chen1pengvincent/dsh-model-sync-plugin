import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm, writeFile, access } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { gzipSync } from 'node:zlib'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { installChatRouting, loadChatTransport } from '../lib/egress/chat.js'

const upstream = 'https://chat.fixture.test/v1/chat/completions'
const wire = Buffer.from('data: {"text":"初"}\r\n\r\ndata: [DONE]\n\n')

async function listening(t, server) {
  const sockets = new Set()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  })
  return server.address().port
}

function mount(t, options, original = fetch) {
  let hook
  const host = { fetch: original }
  const dispose = installChatRouting(
    {
      on(event, fn) {
        assert.equal(event, 'llm/stream')
        hook = fn
      },
    },
    { enabled: () => true, fetchHost: host, ...options },
  )
  t.after(dispose)
  async function invoke(fn, provider = 'test') {
    const result = []
    for await (const part of hook({ provider, model: 'test' }, () =>
      (async function* () {
        yield await fn(host.fetch)
      })(),
    ))
      result.push(part)
    return result[0]
  }
  return { host, invoke, dispose }
}

const profileDir = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', 'desktop')
const fixtureEntry = fileURLToPath(new URL('../test-fixtures/chat-egress-host.mjs', import.meta.url))

function launchHost(t, dir, options, runtime = process.execPath) {
  const env = {
    HOME: dir,
    TMPDIR: dir,
    XDG_CONFIG_HOME: dir,
    XDG_STATE_HOME: dir,
    XDG_DATA_HOME: dir,
    PATH: process.env.PATH,
    ELECTRON_RUN_AS_NODE: options.sdk || options.sdkDefault ? '1' : process.env.ELECTRON_RUN_AS_NODE,
    BILI_RECLAIM_FETCH_PATCH: options.reclaim ?? '1',
  }
  const child = spawn(runtime, [fixtureEntry, JSON.stringify({ ...options, profileDir })], {
    env,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
  })
  let diagnostic = ''
  child.stderr.on('data', (chunk) => {
    diagnostic = (diagnostic + chunk).slice(-1800)
  })
  const message = new Promise((resolve, reject) => {
    child.once('message', resolve)
    child.once('error', reject)
    child.once('exit', (code) => reject(new Error('fixture exited ' + code + ' ' + diagnostic)))
  })
  t.after(() => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
  })
  return { child, message }
}

function transport() {
  return loadChatTransport(profileDir)
}

async function certificate(t) {
  const dir = await mkdtemp(join(tmpdir(), 'chat-proxy-cert-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const keyFile = join(dir, 'key.pem'),
    certFile = join(dir, 'cert.pem'),
    conf = join(dir, 'openssl.cnf')
  await writeFile(
    conf,
    '[req]\ndistinguished_name=dn\nx509_extensions=ex\nprompt=no\n[dn]\nCN=chat.fixture.test\n[ex]\nsubjectAltName=DNS:chat.fixture.test\nbasicConstraints=CA:TRUE\n',
  )
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-config',
      conf,
      '-out',
      certFile,
      '-keyout',
      keyFile,
    ],
    { stdio: 'ignore' },
  )
  const tls = { key: await readFile(keyFile), cert: await readFile(certFile) }
  return { dir, certFile, tls }
}

async function tunnel(t, selectPort, server = http.createServer()) {
  server.on('connect', (req, downstream, head) => {
    const endPort = selectPort(req)
    const target = net.connect(endPort, '127.0.0.1', () => {
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) target.write(head)
      downstream.pipe(target).pipe(downstream)
    })
    for (const [a, b] of [
      [target, downstream],
      [downstream, target],
    ]) {
      a.on('error', () => b.destroy())
      a.on('close', () => b.destroy())
    }
  })
  return 'http://127.0.0.1:' + (await listening(t, server))
}

function trustingTransport(ca) {
  const api = transport()
  return {
    ...api,
    ProxyAgent: class extends api.ProxyAgent {
      constructor(opts) {
        super({ ...opts, requestTls: { ...opts.requestTls, ca } })
      }
    },
  }
}

test('without bili, a live SSE remains on TLS upstream A while both the same and a new proxy endpoint reach B', async (t) => {
  const { tls } = await certificate(t)
  const authorization = 'Bearer synthetic-chat-auth'
  const releaseA = Promise.withResolvers()
  const firstChunk = Promise.withResolvers()
  const received = []
  const tunnels = []
  const policyReads = []
  const servers = []

  function chunks(label, id) {
    const start = { choices: [{ delta: { reasoning_content: label + '-' + id + '-first' } }] }
    const end = {
      choices: [{ delta: { content: label + '-' + id + '-last' } }],
      usage: {
        prompt_tokens: 15,
        completion_tokens: 6,
        prompt_cache_hit_tokens: 4,
        prompt_tokens_details: { cached_tokens: 4 },
      },
    }
    return [
      Buffer.from('data: ' + JSON.stringify(start) + '\r\n\r\n'),
      Buffer.from('data: ' + JSON.stringify(end) + '\n\ndata: [DONE]\n\n'),
    ]
  }

  async function upstreamServer(label) {
    const server = https.createServer(tls, async (req, res) => {
      const parts = []
      for await (const part of req) parts.push(part)
      const id = Buffer.concat(parts).toString()
      received.push({ label, id, authorization: req.headers.authorization, host: req.headers.host, path: req.url })
      if (id === 'reset') return req.socket.destroy()
      const [first, last] = chunks(label, id)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.write(first)
      if (id === 'cancel') return
      if (id === 'held') await releaseA.promise
      res.end(last)
    })
    servers.push(server)
    return listening(t, server)
  }

  async function proxyServer(label, select) {
    const server = http.createServer()
    servers.push(server)
    return tunnel(
      t,
      (req) => {
        const destination = select()
        tunnels.push([label, destination, req.url])
        return destination
      },
      server,
    )
  }

  // Test the live connections before t.after teardown can destroy any socket.
  async function awaitNoConnections(phase) {
    const deadline = Date.now() + 3000
    let counts
    do {
      counts = await Promise.all(
        servers.map(
          (server) =>
            new Promise((resolve, reject) => {
              server.getConnections((error, count) => (error ? reject(error) : resolve(count)))
            }),
        ),
      )
      if (counts.every((count) => count === 0)) return
      await delay(15)
    } while (Date.now() < deadline)
    assert.deepEqual(counts, [0, 0, 0, 0], phase + ' left an upstream or proxy connection open')
  }

  const a = await upstreamServer('A')
  const b = await upstreamServer('B')
  assert.notEqual(a, b)
  let destination = a
  const primary = await proxyServer('primary', () => destination)
  const replacement = await proxyServer('replacement', () => b)
  assert.notEqual(primary, replacement)
  let proxy = primary
  const { invoke } = mount(t, {
    transport: trustingTransport(tls.cert),
    routeFor: (url) => {
      policyReads.push(url)
      return { kind: 'proxy', url: proxy }
    },
  })
  const post = (f, id, signal) => f(upstream, { method: 'POST', body: id, signal, headers: { authorization } })
  const held = invoke(async (f) => {
    const response = await post(f, 'held', AbortSignal.timeout(8000))
    const body = []
    let total = 0
    const expected = chunks('A', 'held')[0]
    for await (const part of response.body) {
      body.push(part)
      total += part.length
      if (total === expected.length) {
        assert.deepEqual(Buffer.concat(body), expected)
        firstChunk.resolve()
      }
    }
    return Buffer.concat(body)
  })
  try {
    await Promise.race([firstChunk.promise, held.then(() => assert.fail('A closed before its first SSE event'))])
    destination = b
    async function verifyB(id) {
      const actual = await invoke(async (f) => Buffer.from(await (await post(f, id)).arrayBuffer()))
      assert.deepEqual(actual, Buffer.concat(chunks('B', id)))
    }
    await verifyB('same-endpoint')
    proxy = replacement
    destination = a
    await verifyB('new-endpoint')
  } finally {
    releaseA.resolve()
  }
  assert.deepEqual(await held, Buffer.concat(chunks('A', 'held')))
  await awaitNoConnections('successful SSE')

  await invoke(async (f) => {
    const abort = new AbortController()
    const reader = (await post(f, 'cancel', abort.signal)).body.getReader()
    assert.equal((await reader.read()).done, false)
    abort.abort()
    await assert.rejects(reader.read(), { name: 'AbortError' })
  })
  await awaitNoConnections('aborted SSE')
  await assert.rejects(invoke((f) => post(f, 'reset')))
  await awaitNoConnections('upstream reset')

  assert.deepEqual(
    received,
    [
      ['A', 'held'],
      ['B', 'same-endpoint'],
      ['B', 'new-endpoint'],
      ['B', 'cancel'],
      ['B', 'reset'],
    ].map(([label, id]) => ({
      label,
      id,
      authorization,
      host: 'chat.fixture.test',
      path: '/v1/chat/completions',
    })),
  )
  assert.deepEqual(
    tunnels,
    [
      ['primary', a],
      ['primary', b],
      ['replacement', b],
      ['replacement', b],
      ['replacement', b],
    ].map(([entry, port]) => [entry, port, 'chat.fixture.test:443']),
  )
  assert.deepEqual(policyReads, Array(5).fill(upstream))
})

test('two real CONNECT exits follow each generation and preserve TLS, body, headers and SSE bytes', async (t) => {
  const { dir, certFile, tls } = await certificate(t)
  const backendRequests = [],
    connects = [],
    proxyAuth = []
  let resetResponse = false,
    holdResponse = false,
    compressed = false,
    redirect,
    redirectStatus
  const backend = https.createServer(tls, async (req, res) => {
    const body = []
    for await (const chunk of req) body.push(chunk)
    assert.equal(req.headers['proxy-authorization'], undefined)
    backendRequests.push({ body: Buffer.concat(body).toString(), token: req.headers['x-test'], path: req.url })
    if (resetResponse) return req.socket.destroy()
    if (redirect) {
      res.writeHead(redirectStatus, { location: redirect })
      res.end()
      return
    }
    if (compressed) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'content-encoding': 'gzip' })
      return res.end(gzipSync(wire))
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (req.url.startsWith('/sdk/openai/')) {
      res.end('data: {"choices":[{"delta":{"content":"sdk-ok"}}]}\n\ndata: [DONE]\n\n')
      return
    }
    if (req.url.startsWith('/sdk/responses/')) {
      res.end(
        'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"sdk-ok"}\n\n',
      )
      return
    }
    if (req.url.startsWith('/sdk/anthropic/')) {
      res.end(
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"sdk-ok"}}\n\n',
      )
      return
    }
    if (req.url.includes(':streamGenerateContent')) {
      res.end(
        'data: {"candidates":[{"content":{"role":"model","parts":[{"text":"sdk-ok"}]},"finishReason":"STOP"}]}\n\n',
      )
      return
    }
    res.write(wire.subarray(0, 10))
    if (!holdResponse) res.end(wire.subarray(10))
  })
  const endPort = await listening(t, backend)
  function exit(label) {
    return tunnel(t, (req) => {
      connects.push([label, req.url])
      proxyAuth.push(req.headers['proxy-authorization'])
      return endPort
    })
  }
  const first = await exit('A'),
    second = await exit('B')
  let proxy = first
  const policyReads = []
  const options = {
    transport: trustingTransport(tls.cert),
    routeFor: async (target) => {
      policyReads.push(target)
      return { kind: 'proxy', url: proxy }
    },
  }
  const { invoke } = mount(t, options)
  const post = (f, signal) =>
    f(new Request(upstream, { method: 'POST', headers: { 'x-test': 'original' }, body: 'probe' }), { signal })
  const read = (r) => r.arrayBuffer().then((b) => Buffer.from(b))
  assert.deepEqual(await invoke(async (f) => read(await post(f))), wire)
  proxy = second.replace('http://', 'http://a%40b:s%3Aecret@')
  assert.deepEqual(await invoke(async (f) => read(await post(f))), wire)
  assert.deepEqual(connects, [
    ['A', 'chat.fixture.test:443'],
    ['B', 'chat.fixture.test:443'],
  ])
  assert.deepEqual(
    backendRequests,
    Array(2).fill({ body: 'probe', token: 'original', path: '/v1/chat/completions' }),
  )

  // Losing the upstream after it read the entire POST must surface the error without redelivery.
  resetResponse = true
  await assert.rejects(invoke(async (f) => read(await post(f))))
  assert.equal(backendRequests.length, 3)
  assert.deepEqual(proxyAuth, [
    undefined,
    ...Array(2).fill('Basic ' + Buffer.from('a@b:s:ecret').toString('base64')),
  ])
  resetResponse = false
  holdResponse = true
  await invoke(async (f) => {
    const abort = new AbortController()
    const res = await post(f, abort.signal),
      reader = res.body.getReader()
    const got = await reader.read()
    assert.equal(got.done, false)
    abort.abort()
    await assert.rejects(reader.read(), { name: 'AbortError' })
  })
  holdResponse = false
  assert.equal(backendRequests.length, 4)

  // A redirect onto loopback is a fresh connection and cannot be CONNECTed through B.
  let localCalls = 0
  redirect =
    'http://127.0.0.1:' +
    (await listening(
      t,
      http.createServer(async (req, res) => {
        for await (const _ of req) {
          /* drain */
        }
        localCalls++
        res.end('redirect complete')
      }),
    )) +
    '/redirected'
  for (const status of [307, 308]) {
    redirectStatus = status
    await assert.rejects(invoke(async (f) => (await post(f)).text()))
  }
  assert.equal(localCalls, 0)
  redirectStatus = 303
  assert.equal(await invoke(async (f) => (await post(f)).text()), 'redirect complete')
  assert.equal(localCalls, 1)
  assert.equal(connects.length, 7)
  assert.equal(policyReads.length, 7)

  // Kill the proxy process mid-stream. The partial request must fail, and the next independent
  // generation must pick the replacement listener without reloading the application.
  redirect = undefined
  holdResponse = true
  const child = spawn(
    process.execPath,
    [
      '-e',
      `
    const http = require('node:http'), net = require('node:net')
    const server = http.createServer()
    server.on('connect', (req, client) => {
      const target = net.connect(Number(process.argv[1]), '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection Established\\r\\n\\r\\n')
        target.pipe(client).pipe(target)
      })
      target.on('error', () => client.destroy())
      client.on('error', () => target.destroy())
    })
    server.listen(0, '127.0.0.1', () => process.send(server.address().port))
  `,
      String(endPort),
    ],
    { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] },
  )
  t.after(() => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
  })
  const [childPort] = await once(child, 'message')
  proxy = 'http://127.0.0.1:' + childPort
  const beforeKill = backendRequests.length
  await invoke(async (f) => {
    const reader = (await post(f)).body.getReader()
    assert.equal((await reader.read()).done, false)
    const exit = once(child, 'exit')
    child.kill('SIGKILL')
    await exit
    await assert.rejects(reader.read())
  })
  assert.equal(backendRequests.length, beforeKill + 1)
  holdResponse = false
  await assert.rejects(invoke(async (f) => read(await post(f))))
  assert.equal(backendRequests.length, beforeKill + 1)
  proxy = second
  assert.deepEqual(await invoke(async (f) => read(await post(f))), wire)
  assert.equal(backendRequests.length, beforeKill + 2)

  // Kill the plugin host itself without running any disposers, then boot another host using the
  // same on-disk provider settings. Neither instance may persist its temporary network selection.
  const settings = join(dir, 'provider.json')
  const originalSettings = JSON.stringify({ google: { baseURL: 'https://chat.fixture.test' } }, null, 2) + '\n'
  await writeFile(settings, originalSettings)
  holdResponse = true
  const running = launchHost(t, dir, { settings, certFile, proxy: first, hold: true })
  assert.deepEqual(await running.message, { state: 'streaming' })
  const exited = once(running.child, 'exit')
  running.child.kill('SIGKILL')
  await exited
  assert.equal(await readFile(settings, 'utf8'), originalSettings)
  holdResponse = false
  const restarted = launchHost(t, dir, { settings, certFile, proxy: second })
  assert.deepEqual(await restarted.message, { state: 'finished', body: wire.toString() })
  assert.equal(connects.at(-1)[0], 'B')
  assert.equal(await readFile(settings, 'utf8'), originalSettings)

  compressed = true
  await invoke(async (f) => {
    const response = await post(f)
    assert.equal(response.headers.get('content-encoding'), 'gzip')
    assert.deepEqual(await read(response), wire)
  })
  compressed = false

  await t.test(
    'installed Electron SDKs stream Google, OpenAI Chat, OpenAI Responses and Anthropic over CONNECT',
    async (st) => {
      const executable =
        process.env.DSH_ELECTRON_BINARY ||
        (process.versions.electron
          ? process.execPath
          : process.platform === 'darwin'
            ? '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
            : undefined)
      if (!executable) return st.skip('set DSH_ELECTRON_BINARY to a DSH Electron executable')
      try {
        await access(executable)
      } catch (error) {
        if (process.env.DSH_ELECTRON_BINARY) throw error
        return st.skip('set DSH_ELECTRON_BINARY to a DSH Electron executable')
      }
      const count = connects.length
      const host = launchHost(st, dir, { sdk: true, settings, certFile, proxy: second }, executable)
      assert.deepEqual(await host.message, {
        state: 'finished',
        protocols: ['google', 'openai', 'responses', 'anthropic'],
      })
      assert.deepEqual(connects.slice(count), Array(4).fill(['B', 'chat.fixture.test:443']))
      assert.match(backendRequests.at(-4).path, /models\/fixture:streamGenerateContent/)
      assert.deepEqual(
        backendRequests.slice(-3).map((item) => item.path),
        ['/sdk/openai/chat/completions', '/sdk/responses/responses', '/sdk/anthropic/v1/messages'],
      )
    },
  )

  // The SDK-default Google client is the one pattern the plugin deliberately does not route:
  // @google/genai injects its own per-request dispatcher, and a caller-provided dispatcher means
  // "the caller owns the transport" (docs/architecture.md). Reported as `delegated`, with no
  // managed CONNECT and no routing-policy read. Shipped pi-ai passes an explicit fetch, which is
  // the pattern the previous subtest covers.
  await t.test('the SDK-default Google client is reported as a delegated external transport', async (st) => {
    const executable =
      process.env.DSH_ELECTRON_BINARY ||
      (process.versions.electron
        ? process.execPath
        : process.platform === 'darwin'
          ? '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness'
          : undefined)
    if (!executable) return st.skip('set DSH_ELECTRON_BINARY to a DSH Electron executable')
    try {
      await access(executable)
    } catch (error) {
      if (process.env.DSH_ELECTRON_BINARY) throw error
      return st.skip('set DSH_ELECTRON_BINARY to a DSH Electron executable')
    }
    const count = connects.length
    const host = launchHost(st, dir, { sdkDefault: true, settings, certFile, proxy: second }, executable)
    const message = await host.message
    assert.equal(message.state, 'finished')
    assert.deepEqual(message.protocols, ['google'])
    assert.deepEqual(message.statuses, [{ kind: 'delegated' }])
    assert.equal(message.externalRoutes, 0, 'delegation must not consult the routing policy')
    assert.equal(connects.length, count, 'a delegated send creates no managed CONNECT')
  })
})

test('abort and a blocked/broken proxy cannot fall back to the network', async (t) => {
  let contacts = 0,
    policyReads = 0
  const port = await listening(t, http.createServer())
  const proxy = 'http://127.0.0.1:' + port
  let decision = { kind: 'blocked', reason: 'automatic-proxy' }
  const status = []
  const { invoke } = mount(t, {
    routeFor: async () => {
      policyReads++
      return decision
    },
    transport: transport(),
    onStatus: (s) => status.push(s),
  })
  const run = () => invoke((f) => f(upstream, { method: 'POST', body: 'probe', signal: AbortSignal.timeout(500) }))
  await assert.rejects(run())
  assert.deepEqual(status.at(-1), { kind: 'blocked', reason: 'automatic-proxy' })
  const bad = http.createServer()
  bad.on('connect', (_req, socket) => {
    contacts++
    socket.end('HTTP/1.1 502 no upstream\r\nConnection: close\r\n\r\n')
  })
  const badPort = await listening(t, bad)
  decision = { kind: 'proxy', url: 'http://127.0.0.1:' + badPort }
  await assert.rejects(run())
  assert.equal(contacts, 1)
  assert.deepEqual(status.at(-1), { kind: 'blocked', reason: 'proxy-connect-502' })
  const unbound = net.createServer()
  await new Promise((resolve) => unbound.listen(0, '127.0.0.1', resolve))
  const refused = unbound.address().port
  await new Promise((resolve) => unbound.close(resolve))
  decision = { kind: 'proxy', url: 'http://fake:secret@127.0.0.1:' + refused }
  await assert.rejects(run())
  assert.deepEqual(status.at(-1), { kind: 'blocked', reason: 'ECONNREFUSED' })
  const signal = AbortSignal.abort()
  decision = { kind: 'proxy', url: proxy }
  await assert.rejects(invoke((f) => f(upstream, { method: 'POST', signal })))
  assert.equal(policyReads, 3)
})

test('a proxy which accepts TCP but never answers CONNECT fails before the caller deadline', async (t) => {
  let attempts = 0
  let lastStatus
  const silent = http.createServer()
  silent.on('connect', () => {
    attempts++
  })
  const port = await listening(t, silent)
  const { invoke } = mount(t, {
    transport: transport(),
    routeFor: () => ({ kind: 'proxy', url: 'http://127.0.0.1:' + port }),
    onStatus: (status) => {
      lastStatus = status
    },
  })
  const deadline = AbortSignal.timeout(9000)
  await assert.rejects(invoke((f) => f(upstream, { method: 'POST', body: 'probe', signal: deadline })))
  assert.equal(deadline.aborted, false, 'the transport must terminate a stalled CONNECT')
  assert.equal(attempts, 1)
  assert.deepEqual(lastStatus, { kind: 'blocked', reason: 'UND_ERR_HEADERS_TIMEOUT' })
})

test('cancellation while waiting for settings or bili reconciliation releases the caller and sends no POST', async (t) => {
  for (const phase of ['enabled', 'beforeBili']) {
    const pending = Promise.withResolvers()
    const entered = Promise.withResolvers()
    const abort = new AbortController()
    let transmitted = 0
    const wait = () => {
      entered.resolve()
      return pending.promise
    }
    const { invoke } = mount(
      t,
      {
        enabled: phase === 'enabled' ? wait : () => true,
        beforeBili: phase === 'beforeBili' ? wait : undefined,
        routeFor: () => assert.fail('an aborted request reached routing'),
      },
      async () => {
        transmitted++
      },
    )
    const url = phase === 'beforeBili' ? 'http://127.0.0.1:1234/bili/' + upstream : upstream
    const result = invoke((f) => f(url, { method: 'POST', signal: abort.signal }))
    await entered.promise
    abort.abort()
    try {
      await assert.rejects(result, { name: 'AbortError' })
    } finally {
      pending.resolve(true)
    }
    assert.equal(transmitted, 0)
  }
})

test('interleaved scopes retain the original stream and leave ordinary fetches alone', async (t) => {
  let captures = 0
  let go
  const gate = new Promise((resolve) => {
    go = resolve
  })
  const original = async (_input, init) => {
    if (init?.dispatcher) captures++
    return init?.dispatcher ? 'scoped' : 'original'
  }
  const { invoke, host, dispose } = mount(t, { routeFor: () => ({ kind: 'blocked' }) }, original)
  const a = invoke(async (f) => {
    await gate
    return f(upstream, { method: 'POST' })
  })
  const b = invoke(async (f) => {
    await Promise.resolve()
    return f('https://chat.fixture.test/upload', { method: 'POST' })
  })
  assert.equal(await host.fetch(upstream, { method: 'POST' }), 'original')
  assert.equal(await b, 'original')
  go()
  assert.equal(await a, 'scoped')
  assert.equal(captures, 1)
  dispose()
  assert.equal(host.fetch, original)
})

test('bili loopback rewriting is checked before POST in both wrapper orders', async (t) => {
  let requests = 0
  const origin =
    'http://127.0.0.1:' +
    (await listening(
      t,
      http.createServer(async (req, res) => {
        for await (const _ of req) {
          /* drain */
        }
        requests++
        res.end('bili reply')
      }),
    ))
  const hop = origin + '/bili/openai/' + upstream
  for (const rewriteInside of [false, true]) {
    let allow = true,
      checks = 0
    const { invoke } = mount(
      t,
      {
        routeFor: async () => assert.fail('loopback must not reach a proxy'),
        beforeBili: async (url, meta) => {
          checks++
          assert.equal(url, upstream)
          assert.equal(meta.origin, origin)
          if (!allow) throw Error('unavailable')
          return true
        },
        transport: transport(),
      },
      rewriteInside ? (_url, init) => fetch(hop, init) : fetch,
    )
    const run = () =>
      invoke(async (f) => (await f(rewriteInside ? upstream : hop, { method: 'POST', body: 'probe' })).text())
    assert.equal(await run(), 'bili reply')
    assert.equal(checks, 1)
    allow = false
    await assert.rejects(run())
    assert.equal(checks, 2)
  }
  assert.equal(requests, 2)
})

test('a direct SSE cancel keeps the observed route and a real upstream disconnect is reported', async t => {
  const closed = []
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/reset/')) return req.socket.destroy()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: first\n\n')
  })
  server.on('connection', socket => closed.push(new Promise(resolve => socket.once('close', resolve))))
  const base = 'http://127.0.0.1:' + await listening(t, server)
  const statuses = []
  const { invoke } = mount(t, {
    transport: transport(), routeFor: () => ({ kind: 'direct' }), onStatus: status => statuses.push(status),
  })
  for (const cancelSignal of [true, false]) {
    const abort = new AbortController()
    await invoke(async fetch => {
      const reply = await fetch(base + '/messages', { method: 'POST', signal: abort.signal })
      const reader = reply.body.getReader()
      assert.equal((await reader.read()).done, false)
      if (cancelSignal) {
        abort.abort()
        await assert.rejects(reader.read(), { name: 'AbortError' })
      } else await reader.cancel()
    })
    await closed.at(-1)
    assert.deepEqual(statuses.at(-1), { kind: 'direct' })
  }
  await assert.rejects(invoke(fetch => fetch(base + '/reset/messages', { method: 'POST' })))
  assert.equal(statuses.at(-1).kind, 'blocked')
})

test('current fetch stays managed across interleaved extension and profile unloads', async () => {
  const current = await import('../lib/egress/chat.js?hot-reload')
  for (const removeExternalFirst of [true, false]) {
    let posts = 0
    const original = async (_url, init) => {
      posts++
      assert.ok(init.dispatcher, 'fresh calls must retain the scoped transport')
    }
    const host = { fetch: original }
    function profile(install) {
      let hook
      const dispose = install({ on(_, fn) { hook = fn } }, {
        fetchHost: host, enabled: () => true, routeFor: async () => ({ kind: 'blocked' }),
      })
      return { dispose, async generate() {
        const stream = hook({}, () => (async function* () { yield await host.fetch(upstream, { method: 'POST' }) })())
        const before = posts
        for await (const _ of stream) { /* consume this generation */ }
        assert.equal(posts, before + 1)
      } }
    }
    const first = profile(installChatRouting)
    const own = host.fetch
    // The foreign plugin owns this accessor, retains our bridge and observed the native
    // function at its own startup. Its teardown restores that original data property.
    const foreign = (...args) => own(...args)
    Object.defineProperty(host, 'fetch', {
      configurable: true, get: () => foreign, set() { assert.fail('overwrote the external fetch chain') },
    })
    const second = profile(current.installChatRouting)
    await first.generate()
    await second.generate()
    first.dispose()
    await second.generate()
    function removeExternal() {
      Object.defineProperty(host, 'fetch', { configurable: true, writable: true, value: original })
    }
    if (removeExternalFirst) {
      removeExternal()
      await second.generate()
      second.dispose()
    } else {
      second.dispose()
      const reloaded = profile(current.installChatRouting)
      await reloaded.generate()
      reloaded.dispose()
      removeExternal()
    }
    const final = profile(current.installChatRouting)
    await final.generate()
    final.dispose()
    assert.equal(host.fetch, original)
  }
})

test('two mounted profiles share one wrapper and honor pending settings, disable and disposal', async (t) => {
  const original = async (input, init) => (init?.dispatcher ? 'intercepted' : 'original')
  const host = { fetch: original }
  const callbacks = []
  let resolveSettings
  const pending = new Promise((resolve) => {
    resolveSettings = resolve
  })
  function register(enabled) {
    const dispose = installChatRouting(
      {
        on(_event, hook) {
          callbacks.push(hook)
        },
      },
      { fetchHost: host, enabled, routeFor: async () => ({ kind: 'direct' }) },
    )
    t.after(dispose)
    return dispose
  }
  const disposeA = register(() => pending)
  const wrapper = host.fetch
  const disposeB = register(() => false)
  assert.equal(host.fetch, wrapper)
  const generate = async (index) => {
    const stream = callbacks[index]({}, () =>
      (async function* () {
        yield await host.fetch(upstream, { method: 'POST' })
      })(),
    )
    for await (const item of stream) return item
  }
  const a = generate(0)
  assert.equal(await generate(1), 'original')
  resolveSettings(true)
  assert.equal(await a, 'intercepted')
  disposeA()
  assert.equal(host.fetch, wrapper)
  assert.equal(await generate(0), 'original')
  disposeB()
  assert.equal(host.fetch, original)
})

test('installed bili intercept keeps ownership across mounting order, enable, disable and failure', async (t) => {
  const bili =
    process.env.BILI_NATIVE_MODULE ||
    join(profileDir, 'node_modules', 'billion-context', 'dist', 'agent', 'dsh-native.js')
  try {
    await access(bili)
  } catch {
    t.skip('provide BILI_NATIVE_MODULE to test an installed bili package')
    return
  }
  const dir = await mkdtemp(join(tmpdir(), 'chat-bili-coexist-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const settings = join(dir, 'provider.json')
  await writeFile(settings, JSON.stringify({ google: { baseURL: 'https://chat.fixture.test' } }))
  let posts = 0
  const port = await listening(
    t,
    http.createServer(async (req, res) => {
      assert.equal(req.url, '/bili/https://chat.fixture.test/v1/chat/completions')
      const body = []
      for await (const chunk of req) body.push(chunk)
      posts++
      if (Buffer.concat(body).toString() === 'disconnect') return req.socket.destroy()
      res.end('local bili')
    }),
  )
  for (const order of ['bili-first', 'routing-first']) {
    for (const reclaim of ['1', '0']) {
      await t.test(order + ' reclaim=' + reclaim, async (st) => {
        const previous = posts
        const host = launchHost(st, dir, { settings, bili, order, reclaim, origin: 'http://127.0.0.1:' + port })
        const result = await host.message
        assert.equal(result.state, 'finished')
        assert.equal(posts - previous, order === 'bili-first' ? 4 : 3)
        if (order === 'bili-first') assert.equal(result.capture, 'unobserved')
      })
    }
  }
})
