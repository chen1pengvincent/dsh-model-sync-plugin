/**
 * Adversarial-review regression tests for the discovery budget (N-05) and
 * incomplete-pagination visibility (N-06).
 *
 * `timeoutMs` is the total budget for a protocol ladder / a concurrent route
 * probe; a blocked network must no longer multiply it by protocols × retries.
 *
 * Run: node --test
 */

import assert from 'node:assert/strict'
import http from 'node:http'
import test from 'node:test'

import { listAll, listModels } from '../lib/discovery.js'

async function withServer(handler, run) {
  const sockets = new Set()
  const server = http.createServer(handler)
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  try {
    return await run(`http://127.0.0.1:${port}`)
  } finally {
    for (const socket of sockets) socket.destroy()
    await new Promise((resolve) => server.close(resolve))
  }
}

/** Accept requests and never answer: what a dead proxy looks like to discovery. */
const hang = () => {}

test('a hanging ladder stops at the shared budget instead of multiplying it (N-05)', async () => {
  await withServer(hang, async (base) => {
    const started = Date.now()
    await assert.rejects(() => listModels({
      baseURL: `${base}/v1`,
      candidates: ['openai-completions', 'anthropic-messages', 'google-generative-ai', 'openai-responses'],
      timeoutMs: 400,
    }), /no protocol answered/)
    const elapsed = Date.now() - started
    // The old code spent up to 4 protocols × 2 attempts × 400ms ≈ 3.2s here.
    assert.ok(elapsed < 1800, `ladder should stay near its 400ms budget, took ${elapsed}ms`)
  })
})

test('one hanging protocol is bounded by its slice, not two full timeouts (N-05)', async () => {
  await withServer(hang, async (base) => {
    const started = Date.now()
    await assert.rejects(() => listModels({
      baseURL: `${base}/v1`,
      candidates: ['openai-completions'],
      timeoutMs: 300,
    }), /no protocol answered/)
    const elapsed = Date.now() - started
    assert.ok(elapsed < 550, `single hanging protocol took ${elapsed}ms for a 300ms budget`)
  })
})

test('a fast 404 still leaves time for the next protocol (N-05)', async () => {
  await withServer((request, response) => {
    if (request.url?.startsWith('/v1/models') && request.headers['x-api-key'] !== undefined) {
      // Anthropic listing answers immediately; the completions endpoint hangs.
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: [{ id: 'claude-x' }] }))
      return
    }
    // Hang the first protocol.
  }, async (base) => {
    const started = Date.now()
    const result = await listModels({
      baseURL: `${base}/v1`,
      candidates: ['openai-completions', 'anthropic-messages'],
      apiKey: 'sk-test',
      timeoutMs: 600,
    })
    const elapsed = Date.now() - started
    assert.equal(result.api, 'anthropic-messages')
    assert.deepEqual(result.models.map(({ id }) => id), ['claude-x'])
    assert.ok(elapsed < 1000, `fast failure should release its slice, took ${elapsed}ms`)
  })
})

test('listAll runs under one shared budget (N-05)', async () => {
  await withServer(hang, async (base) => {
    const started = Date.now()
    await assert.rejects(() => listAll({
      baseURL: `${base}/v1`,
      candidates: ['openai-completions', 'anthropic-messages'],
      timeoutMs: 400,
    }), /no protocol answered/)
    const elapsed = Date.now() - started
    // Concurrent probes used to allow 2 attempts × the full timeout each.
    assert.ok(elapsed < 800, `listAll should stay near its 400ms budget, took ${elapsed}ms`)
  })
})

test('listAll keeps whether pagination finished and flags a partial listing (N-06)', async () => {
  await withServer((request, response) => {
    const url = new URL(request.url, 'http://localhost')
    if (url.searchParams.get('after_id') === 'second-page') {
      // Page two stalls past the shared deadline.
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ data: [{ id: 'first' }], has_more: true, last_id: 'second-page' }))
  }, async (base) => {
    const result = await listAll({
      baseURL: `${base}/v1`,
      candidates: ['anthropic-messages'],
      timeoutMs: 150,
    })
    assert.equal(result.listings.length, 1)
    assert.equal(result.listings[0].complete, false, 'a partial listing must say so')
    assert.deepEqual(result.listings[0].models.map(({ id }) => id), ['first'])
    const attempt = result.attempts.find((row) => row.api === 'anthropic-messages')
    assert.equal(attempt.ok, true)
    assert.equal(attempt.complete, false, 'the attempt carries the incomplete signal')
    assert.equal(result.attribution.has('second-page'), false)
  })
})

test('a complete listing reports complete and leaves the old attempt shape alone (N-06)', async () => {
  await withServer((request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ data: [{ id: 'alpha' }] }))
  }, async (base) => {
    const result = await listAll({ baseURL: `${base}/v1`, candidates: ['openai-completions'], timeoutMs: 1500 })
    assert.equal(result.listings[0].complete, true)
    assert.deepEqual(result.attempts.find((row) => row.api === 'openai-completions'), { api: 'openai-completions', ok: true, count: 1 })
  })
})
