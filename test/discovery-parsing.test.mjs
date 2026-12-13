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

import { readListing } from '../lib/discovery.js'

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
