/**
 * MS-5: upstream listing shapes beyond the original OpenAI/OpenRouter subset.
 *
 * Gateways now publish richer metadata: input modalities under
 * `modalities.input`, reasoning levels under `capabilities.reasoning.effort`,
 * per-model addresses under `api.<protocol>.base_url`, and non-chat rows on the
 * same endpoint. All of it must be readable, and nothing that cannot hold a
 * conversation may become a candidate.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { createServer } from 'node:http'

import { listModels, readListing } from '../lib/discovery.js'

test('modalities.input and capabilities.reasoning.effort are parsed', () => {
  const [model] = readListing({
    data: [{
      id: 'reasoner',
      name: 'Reasoner',
      limit: { context: 200_000, output: 32_000 },
      modalities: { input: ['text', 'image'], output: ['text'] },
      capabilities: { reasoning: { effort: ['low', 'high', 'max', 'bogus'] } },
    }],
  })
  assert.deepEqual(model.input, ['text', 'image'])
  assert.deepEqual(model.reasoningEfforts, { low: 'low', high: 'high', max: 'max' })
})

test('capabilities.reasoning.efforts and a single effort string both work', () => {
  const [single] = readListing({ data: [{ id: 'a', capabilities: { reasoning: { effort: 'high' } } }] })
  assert.deepEqual(single.reasoningEfforts, { high: 'high' })
  const [many] = readListing({ data: [{ id: 'b', capabilities: { reasoning: { efforts: ['low', 'medium'] } } }] })
  assert.deepEqual(many.reasoningEfforts, { low: 'low', medium: 'medium' })
})

test('a per-model api.<protocol>.base_url is carried beside the id', () => {
  const [model] = readListing({
    data: [{ id: 'routed', api: { openai: { base_url: 'https://gateway.example/openai/v1' } }, context_window: 8192 }],
  })
  assert.equal(model.baseURL, 'https://gateway.example/openai/v1')
  assert.equal(model.contextWindow, 8192)
})

test('non-chat rows are filtered by type and capabilities', () => {
  const models = readListing({
    data: [
      { id: 'chat-model', type: 'chat' },
      { id: 'embed-model', type: 'embedding' },
      { id: 'rerank-model', capabilities: { rerank: true } },
      { id: 'no-chat', capabilities: { chat: false } },
      { id: 'image-model', type: 'image' },
      { id: 'undeclared-type' },
    ],
  })
  assert.deepEqual(models.map((row) => row.id), ['chat-model', 'undeclared-type'])
})

test('a modalities.output without text is not a chat model', () => {
  const models = readListing({ data: [{ id: 'img', modalities: { input: ['text'], output: ['image'] } }] })
  assert.deepEqual(models, [])
})


test('Anthropic listModels end-to-end: type:"model" rows survive discovery (B1)', async (t) => {
  // Anthropic's Models API always answers `type:"model"`; the old whitelist
  // treated that as non-chat and reported every anthropic-messages route as a
  // failed check. This runs the real HTTP path against a local server.
  const bodies = []
  const server = createServer((request, response) => {
    bodies.push({ url: request.url, headers: request.headers })
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({
      data: [
        { type: 'model', id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5', created_at: '2026-09-29T00:00:00Z' },
        { type: 'model', id: 'claude-opus-5', display_name: 'Claude Opus 5' },
      ],
      has_more: false,
    }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const baseURL = `http://127.0.0.1:${server.address().port}`
  const result = await listModels({ baseURL, candidates: ['anthropic-messages'], apiKey: 'fixture-key' })
  assert.deepEqual(result.models.map((model) => model.id), ['claude-sonnet-4-5', 'claude-opus-5'])
  assert.equal(result.api, 'anthropic-messages')
  assert.equal(bodies[0].url, '/v1/models?limit=1000')
  assert.equal(bodies[0].headers['x-api-key'], 'fixture-key')
})
