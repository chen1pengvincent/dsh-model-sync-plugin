import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { installChatRouting, loadChatTransport } from '../lib/egress/chat.js'

const options = JSON.parse(process.argv[2])
let hook,
  enabled = true,
  denied = false,
  aligned = 0
const settings = JSON.parse(await readFile(options.settings, 'utf8'))
const transport = loadChatTransport(options.profileDir)
if (options.certFile) {
  const ca = await readFile(options.certFile)
  transport.ProxyAgent = class extends transport.ProxyAgent {
    constructor(args) {
      super({ ...args, requestTls: { ca } })
    }
  }
}

let captured
let dispose
let externalRoutes = 0
let lastStatus
function installPlugin() {
  dispose = installChatRouting(
    {
      on(event, fn) {
        assert.equal(event, 'llm/stream')
        hook = fn
      },
    },
    {
      transport,
      enabled: () => enabled,
      routeFor: async () => {
        externalRoutes++
        assert.ok(options.proxy, 'no external connection is allowed in this fixture')
        return { kind: 'proxy', url: options.proxy }
      },
      beforeBili: async (upstream, { origin }) => {
        assert.equal(origin, options.origin)
        assert.equal(upstream, settings.google.baseURL + '/v1/chat/completions')
        aligned++
        if (denied) throw new TypeError('simulated management failure')
        return true
      },
      onStatus: (status) => { lastStatus = status },
    },
  )
}

async function generate(fetchImpl, hold, body = 'fixture') {
  const stream = hook({ provider: 'google', model: 'fixture' }, () =>
    (async function* () {
      const res = await fetchImpl(settings.google.baseURL + '/v1/chat/completions', { method: 'POST', body })
      if (hold) {
        const reader = res.body.getReader()
        await reader.read()
        process.send({ state: 'streaming' })
        await reader.read()
      } else {
        yield Buffer.from(await res.arrayBuffer()).toString()
      }
    })(),
  )
  let text = ''
  for await (const part of stream) text += part
  return text
}

if (options.sdkDefault) {
  // The SDK-default Google client uses no explicit `fetch`, so @google/genai injects its own
  // per-request dispatcher. That is a caller-provided dispatcher: the documented contract is
  // "the caller owns the transport", so the plugin reports `delegated` and does not route it.
  // The base URL is directly reachable here on purpose: the assertion is about the transport
  // decision, not about DNS or TLS. Shipped pi-ai passes an explicit fetch (see the `sdk` branch),
  // which suppresses the injection and keeps the managed path.
  const require = createRequire(join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'))
  const { GoogleGenAI } = require('@google/genai')
  const http = await import('node:http')
  let served = 0
  const server = http.createServer((request, response) => {
    served++
    request.resume()
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: {"candidates":[{"content":{"parts":[{"text":"sdk-ok"}],"role":"model"}}]}\r\n\r\n')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  installPlugin()
  const google = new GoogleGenAI({ apiKey: 'local-fixture', httpOptions: { baseUrl: base, apiVersion: 'v1beta' } })
  try {
    const statuses = []
    const stream = hook({ provider: 'google', model: 'fixture' }, () =>
      (async function* () {
        yield* await google.models.generateContentStream({ model: 'fixture', contents: 'local fixture' })
      })(),
    )
    let text = ''
    for await (const part of stream) text += JSON.stringify(part)
    assert.match(text, /sdk-ok/)
    assert.equal(lastStatus?.kind, 'delegated')
    assert.equal(externalRoutes, 0, 'a delegated send must not consult the routing policy')
    assert.equal(served, 1)
    statuses.push(lastStatus)
    process.send({ state: 'finished', protocols: ['google'], statuses, externalRoutes })
  } finally {
    dispose()
    await new Promise((resolve) => server.close(resolve))
  }
} else if (options.sdk) {
  const require = createRequire(join(process.resourcesPath, 'app.asar', 'dsh', 'package.json'))
  const { GoogleGenAI } = require('@google/genai')
  const { OpenAI } = require('openai')
  const { Anthropic } = require('@anthropic-ai/sdk')
  const credentials = { apiKey: 'local-fixture', maxRetries: 0 }
  const base = settings.google.baseURL
  const messages = [{ role: 'user', content: 'local fixture' }]
  // The shipped pi-ai Google adapter constructs its client with an explicit fetch
  // (`{ fetch: fetch ?? globalThis.fetch }`), which is what suppresses @google/genai's injected
  // per-request dispatcher. Reproduce that production pattern here; the SDK-default pattern is
  // covered by the delegated subtest above.
  const google = new GoogleGenAI({
    apiKey: credentials.apiKey,
    httpOptions: { baseUrl: base, apiVersion: 'v1beta', fetch: (...args) => globalThis.fetch(...args) },
  })
  const runs = [
    ['google', () => google.models.generateContentStream({ model: 'fixture', contents: 'local fixture' })],
    [
      'openai',
      () =>
        new OpenAI({ ...credentials, baseURL: base + '/sdk/openai' }).chat.completions.create({
          model: 'fixture',
          messages,
          stream: true,
        }),
    ],
    [
      'responses',
      () =>
        new OpenAI({ ...credentials, baseURL: base + '/sdk/responses' }).responses.create({
          model: 'fixture',
          input: 'local fixture',
          stream: true,
        }),
    ],
    [
      'anthropic',
      () =>
        new Anthropic({ ...credentials, baseURL: base + '/sdk/anthropic' }).messages.create({
          model: 'fixture',
          messages,
          max_tokens: 32,
          stream: true,
        }),
    ],
  ]
  const original = globalThis.fetch
  const defaultDispatcher = globalThis[Symbol.for('undici.globalDispatcher.1')]
  const protocols = []
  installPlugin()
  try {
    for (const [provider, generate] of runs) {
      const stream = hook({ provider, model: 'fixture' }, () =>
        (async function* () {
          yield* await generate()
        })(),
      )
      const chunks = []
      for await (const event of stream) chunks.push(event)
      assert.match(JSON.stringify(chunks), /sdk-ok/)
      protocols.push(provider)
    }
    assert.equal(globalThis[Symbol.for('undici.globalDispatcher.1')], defaultDispatcher)
  } finally {
    dispose()
    assert.equal(globalThis.fetch, original)
  }
  process.send({ state: 'finished', protocols })
} else if (options.bili) {
  // Install the shipped intercept in its own process and isolate any package diagnostics under
  // the test's HOME. A network guard makes an unintended direct call fail before a socket opens.
  const nativeFetch = globalThis.fetch
  let unsupervisedAttempts = 0
  globalThis.fetch = function (input, init) {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.origin !== options.origin && !init?.dispatcher) {
      unsupervisedAttempts++
      throw new Error('unexpected external network destination')
    }
    return nativeFetch(input, init)
  }
  const { installDshIntercepts } = await import(pathToFileURL(options.bili))
  const mountBili = () => installDshIntercepts({ origin: options.origin })
  if (options.order === 'bili-first') {
    mountBili()
    captured = globalThis.fetch
    installPlugin()
  } else {
    installPlugin()
    captured = globalThis.fetch
    mountBili()
  }
  assert.equal(await generate(globalThis.fetch), 'local bili')
  assert.equal(aligned, 1)
  enabled = false
  assert.equal(await generate(globalThis.fetch), 'local bili')
  assert.equal(aligned, 1)
  enabled = true
  denied = true
  await assert.rejects(generate(globalThis.fetch))
  assert.equal(aligned, 2)
  denied = false
  await assert.rejects(generate(globalThis.fetch, false, 'disconnect'))
  assert.equal(aligned, 3)
  assert.equal(unsupervisedAttempts, 0, 'a managed local POST that lost its reply must never fall back direct')
  assert.equal(externalRoutes, 0, 'a replay must be rejected before another public route is evaluated')
  let capture
  if (options.order === 'bili-first') {
    // A client holding the *old* bili function can bypass a later fetch assignment.
    const previous = aligned
    assert.equal(await generate(captured), 'local bili')
    capture = aligned === previous ? 'unobserved' : 'aligned'
  }
  dispose()
  process.send({ state: 'finished', capture })
} else {
  installPlugin()
  const body = await generate(globalThis.fetch, options.hold)
  dispose()
  process.send({ state: 'finished', body })
}
