/**
 * Adversarial-review regression tests for gateway hardening (N-08/N-10/N-11)
 * and the target-model metadata wiring (N-02/N-07).
 *
 * Run: node --test
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'

import {
  assertUpstreamUrl,
  createGateway,
  upstreamRequestUrl,
  validateUpstreamTail,
} from '../lib/gateway/server.js'
import { maskUrl, redactSecrets } from '../lib/http.js'
import { listModels } from '../lib/discovery.js'

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
const close = (server) => new Promise((resolve) => {
  server.closeAllConnections?.()
  server.close(() => resolve(undefined))
})

function call(port, path, body, extra = {}) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body))
    const req = http.request({
      host: '127.0.0.1', port, method: 'POST', path,
      headers: { 'content-type': 'application/json', 'content-length': String(payload.length), ...extra },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject)
    req.end(payload)
  })
}

test('validateUpstreamTail rejects dot segments, encoded separators and backslashes (N-08)', () => {
  for (const bad of [
    '../../secret/chat/completions',
    '%2e%2e/secret/chat/completions',
    '..%2f..%2fsecret/chat/completions',
    '%2e%2e%2fsecret/chat/completions',
    'a/./b/chat/completions',
    'a\\..\\secret/chat/completions',
    '%252e%252e/secret',
    'a/%zz/chat/completions',
  ]) assert.throws(() => validateUpstreamTail(bad), /traversal|backslash|malformed/, bad)
  for (const good of [
    'chat/completions',
    'v1/messages',
    'models/gemini-3-pro:streamGenerateContent?alt=sse',
    'v1/responses?api-version=1',
  ]) assert.equal(validateUpstreamTail(good), good.split('?')[0])
})

test('assertUpstreamUrl keeps the configured origin and base path (N-08)', () => {
  assert.equal(assertUpstreamUrl('https://up.example/v1', 'https://up.example/v1/chat/completions'), 'https://up.example/v1/chat/completions')
  assert.equal(assertUpstreamUrl('https://up.example', 'https://up.example/v1/messages'), 'https://up.example/v1/messages')
  assert.throws(() => assertUpstreamUrl('https://up.example/base', 'https://up.example/secret/chat/completions'), /left the configured base path/)
  assert.throws(() => assertUpstreamUrl('https://up.example/base', 'https://evil.example/base/chat/completions'), /left its origin/)
  // A protocol-relative tail must stay on the route's origin, not become a new host.
  assert.equal(upstreamRequestUrl('https://up.example/base', '//evil.example/chat/completions'), 'https://up.example/base/evil.example/chat/completions')
})

test('the gateway rejects a traversal tail before contacting the upstream (N-08)', async (t) => {
  const seen = []
  const upstream = http.createServer((request, response) => {
    seen.push(request.url)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: ok\n\n')
  })
  const upstreamPort = await listen(upstream)
  t.after(() => close(upstream))
  const gateway = createGateway({
    routes: () => new Map([['r', {
      tap: 'openai-completions',
      upstreamBaseURL: `http://127.0.0.1:${upstreamPort}/base`,
      models: new Map([['m', 'openai-completions']]),
    }]]),
  })
  const port = await gateway.start()
  t.after(() => gateway.stop())

  for (const path of [
    '/g/r/../../secret/chat/completions',
    '/g/r/%2e%2e/%2e%2e/secret/chat/completions',
    '/g/r/..%2f..%2fsecret/chat/completions',
  ]) {
    const reply = await call(port, path, { model: 'm' })
    assert.equal(reply.status, 400, path)
    assert.match(reply.text, /invalid gateway path/)
  }
  assert.deepEqual(seen, [], 'no upstream request may be made for a rejected tail')

  // The normal path still forwards under the configured base prefix.
  const ok = await call(port, '/g/r/chat/completions', { model: 'm' })
  assert.equal(ok.status, 200)
  assert.deepEqual(seen, ['/base/chat/completions'])
})

test('a failed bind clears the gateway state so a retry can listen (N-10)', async (t) => {
  const blocker = http.createServer((request, response) => response.end('busy'))
  const occupied = await listen(blocker)
  t.after(() => close(blocker))
  const gateway = createGateway({
    routes: () => new Map([['r', { tap: 'openai-completions', upstreamBaseURL: 'http://127.0.0.1:9/base', models: new Map() }]]),
  })
  await assert.rejects(() => gateway.start(occupied), (error) => error.code === 'EADDRINUSE')
  assert.equal(gateway.port, 0)
  const retry = await gateway.start(0)
  assert.ok(Number.isInteger(retry) && retry > 0, 'retry binds a real port')
  assert.equal(gateway.port, retry)
  const health = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: retry, path: '/health' }, (response) => {
      response.resume()
      response.on('end', () => resolve(response.statusCode))
    }).on('error', reject)
  })
  assert.equal(health, 200)
  await gateway.stop()
})

test('error text masks URL userinfo, Google keys and header-shaped secrets (N-11)', () => {
  assert.equal(maskUrl('https://alice:s3cret@gw.example/v1/models?key=abc'), 'https://***@gw.example/v1/models?key=***')
  assert.equal(maskUrl('https://user@host/v1/models'), 'https://***@host/v1/models')
  assert.equal(maskUrl('https://gw.example/v1/models?key=abc'), 'https://gw.example/v1/models?key=***')

  const cases = [
    ['Invalid API key: AIzaSyD-1234567890abcdefghijklmnop', /AIzaSyD-1234567890/],
    ['upstream echoed: x-api-key: AIzaSyD-1234567890abcdef', /AIzaSyD-1234567890/],
    ['{"api_key":"plain-secret-token-123"}', /plain-secret-token-123/],
    ['Authorization: Bearer abcdef123456', /abcdef123456/],
    ['see https://alice:s3cret@gw.example/v1', /s3cret/],
    ['error for key gsk_abcdefghijklmnop', /gsk_abcdefghijklmnop/],
  ]
  for (const [input, leaked] of cases) {
    assert.equal(leaked.test(redactSecrets(input)), false, input)
  }
  assert.match(redactSecrets('upstream said: bad key sk-live-DEADBEEF'), /sk-\*\*\*/)
  assert.match(redactSecrets('Authorization: Bearer abcdef123456'), /Bearer \*\*\*/)
})

test('a discovery failure with credentialed baseURL or echoed key keeps the secret out of the error (N-11)', async (t) => {
  const server = http.createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<html>Invalid API key: AIzaSyD-1234567890abcdefghijklmnop</html>')
  })
  const port = await listen(server)
  t.after(() => close(server))
  await assert.rejects(
    () => listModels({
      baseURL: `http://alice:s3cret@127.0.0.1:${port}/v1`,
      candidates: ['openai-completions'],
      apiKey: 'AIzaSyD-1234567890abcdefghijklmnop',
      timeoutMs: 1500,
    }),
    (error) => {
      const text = String(error)
      assert.equal(/s3cret/.test(text), false, 'URL userinfo must be masked')
      assert.equal(/AIzaSyD-1234567890/.test(text), false, 'the echoed Google key must be redacted')
      return true
    },
  )
})

test('gateway routes pass target-model metadata to the Anthropic encoder (N-02/N-07 wiring)', async (t) => {
  const seen = []
  const upstream = http.createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    seen.push({ url: request.url, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('event: message_start\ndata: {"type":"message_start","message":{"id":"m","type":"message","role":"assistant","usage":{"input_tokens":1,"output_tokens":0}}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n')
  })
  const upstreamPort = await listen(upstream)
  t.after(() => close(upstream))
  const gateway = createGateway({
    routes: () => new Map([['mixed', {
      tap: 'openai-completions',
      upstreamBaseURL: `http://127.0.0.1:${upstreamPort}/v1`,
      models: new Map([['claude-fable-5', 'anthropic-messages']]),
      authHeaders: { 'x-api-key': 'route-key', 'anthropic-version': '2023-06-01' },
      targetInfo: (model) => model === 'claude-fable-5'
        ? { maxTokens: 128000, reasoning: true, compat: { forceAdaptiveThinking: true }, thinkingLevelMap: { xhigh: 'xhigh', max: 'max' } }
        : undefined,
    }]]),
  })
  const port = await gateway.start()
  t.after(() => gateway.stop())
  const reply = await call(port, '/g/mixed/chat/completions', {
    model: 'claude-fable-5',
    messages: [{ role: 'user', content: 'hi' }],
    max_completion_tokens: 128000,
    reasoning_effort: 'high',
    stream: true,
  }, { authorization: 'Bearer inbound' })
  assert.equal(reply.status, 200)
  const sent = seen[0]
  assert.equal(sent.url, '/v1/messages')
  assert.deepEqual(sent.body.thinking, { type: 'adaptive', display: 'summarized' })
  assert.deepEqual(sent.body.output_config, { effort: 'high' })
  assert.equal(sent.body.max_tokens, 128000)
  assert.equal(sent.body.messages[0].content[0].text, 'hi')
})
