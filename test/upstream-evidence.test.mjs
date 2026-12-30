import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'

import { suggestionForCandidate } from '../lib/adoption.js'
import { upstreamMatchesRoute } from '../lib/catalog/model-metadata.js'
import { Controller } from '../lib/controller.js'
import { listModels, readListing } from '../lib/discovery.js'

const baseURL = 'https://example.invalid/v1'
const api = 'openai-completions'
const flash = { id: 'flash', name: 'Flash', max_tokens: 9999 }

/** No file writes. The only HTTP fixture is the loopback DeepSeek parser test. */
function harness(list, deepseek = false) {
  const provider = deepseek ? 'deepseek-official' : 'example'
  const ns = deepseek ? 'llm-deepseek' : 'llm-pi-ai'
  const settingsPath = deepseek ? [] : ['providers', provider]
  const row = { baseURL, apiKeyEnv: 'FAKE_TEST_KEY', models: [{ id: flash.id }], ...(!deepseek ? { api } : {}) }
  const state = { revision: 0, probes: 0, saves: [] }
  const services = {
    profileContext: { home: '/in-memory' },
    credentials: { resolve: async () => 'fake-test-key' },
    llm: {
      listConfigurableProviders: () => [{ provider, settingsNs: ns, settingsPath }],
      listModels: async () => structuredClone(row.models),
    },
    settings: {
      describe: () => [{ ns, revision: state.revision, value: structuredClone(deepseek ? row : { providers: { [provider]: row } }) }],
      async mutate(section, [op], revision) {
        assert.equal(section, ns)
        assert.deepEqual(op.path, [...settingsPath, 'models'])
        assert.equal(revision, state.revision)
        row.models = structuredClone(op.value)
        state.revision++
      },
    },
  }
  const controller = new Controller({ get: (name) => services[name] }, {
    dir: '/in-memory/test', list, nativeCatalog: async () => [],
    probeChat: async () => { state.probes++ },
  })
  controller.store.snapshot = async () => {}
  controller.store.save = async () => { state.saves.push(JSON.stringify(controller.store.data)) }
  return { controller, provider, state, row }
}

function fromListing(...data) {
  return harness(async () => ({ api, models: readListing({ data }), complete: true }))
}

for (const method of ['applyUpstream', 'runScheduledCheck']) {
  test(`${method} requires a matching protocol and address in the same declaration`, async () => {
    const anthropic = { base_url: baseURL }
    for (const hints of [
      { anthropic, google: { base_url: baseURL } },
      { anthropic, openai: { base_url: baseURL + '/different' } },
      { unknown: { base_url: baseURL } },
    ]) {
      const { controller, row, state } = fromListing({ ...flash, api: hints })
      const { sync } = await controller[method]()
      assert.equal(sync.skipped, 2)
      assert.equal(sync.updated, 0)
      assert.deepEqual(row.models, [{ id: flash.id }])
      assert.equal(state.revision, 0)
    }
  })

  test(`${method} accepts an exact match even when the protocol is listed second`, async () => {
    const mixed = { anthropic: { base_url: baseURL + '/messages' }, openai: { baseURL: baseURL + '/' } }
    const { controller, row } = fromListing({ ...flash, api: mixed })
    const { sync } = await controller[method]()
    assert.equal(sync.updated, 2)
    assert.deepEqual(row.models, [{ id: flash.id, name: 'Flash', maxTokens: 9999 }])
    const [model] = controller.store.data.checks.example.catalog
    assert.equal(model.baseURL, undefined)
    assert.equal(model.connectionKeys.length, 2)
    const target = { api, provider: 'example', configuredBaseURL: baseURL, baseURL }
    assert.equal(upstreamMatchesRoute(model, { ...target, api: 'anthropic-messages' }), false)
    assert.equal(upstreamMatchesRoute(model, { ...target, api: 'anthropic-messages', configuredBaseURL: baseURL + '/messages' }), true)
    const suggestion = suggestionForCandidate({ target, model, nativeModels: [] })
    assert.equal(suggestion.api, api)
    assert.equal(suggestion.baseURL, baseURL)
  })
}

test('rejected addresses are absent from both catalog and ledger and cannot trigger a fallback route', async () => {
  for (const url of [
    baseURL + '?token=SYNTH_PRIVATE', baseURL + '#SYNTH_PRIVATE', 'https://user:SYNTH_PRIVATE@example.invalid/v1',
  ]) {
    const hints = { openai: { base_url: url }, anthropic: { base_url: baseURL } }
    const { controller, provider, state } = fromListing({ ...flash, api: hints }, { ...flash, id: 'new', api: hints })
    const result = await controller.check()
    assert.ok(!JSON.stringify(result).includes('SYNTH_PRIVATE'))
    assert.equal((await controller.applyUpstream()).sync.updated, 0)
    assert.equal((await controller.runScheduledCheck()).sync.updated, 0)
    assert.ok(state.saves.every((save) => !save.includes('SYNTH_PRIVATE')))
    const model = controller.store.data.checks[provider].added[0]
    assert.equal(model.connectionRejected, true)
    assert.equal(suggestionForCandidate({ target: { provider, api, baseURL }, model }), undefined)
    await assert.rejects(controller.apply({ provider, ids: ['new'] }), /无法核对/)
    await assert.rejects(controller.adoptModel({ provider, id: 'new' }), /无法核对/)
    await assert.rejects(controller.probeModel({ provider, id: 'new' }), /无法核对/)
    assert.equal(state.probes, 0)
    assert.equal(state.revision, 0)
  }
})

test('endpoint-family API names from OpenCode resolve to supported protocols', () => {
  const [openai, gemini, claude, responses, unsupported] = readListing({ data: [
    { id: 'chat', type: 'chat', api: { 'chat-completions': { base_url: 'https://opencode.ai/inference/v1' } } },
    { id: 'gemini', type: 'chat', api: { 'generate-content': { base_url: 'https://opencode.ai/inference/google/v1beta' } } },
    { id: 'claude', type: 'chat', api: { messages: { base_url: 'https://opencode.ai/inference/anthropic/v1' } } },
    { id: 'responses', type: 'chat', api: { responses: { base_url: 'https://opencode.ai/inference/openai/v1' } } },
    { id: 'interactions-only', type: 'chat', api: { interactions: { base_url: 'https://opencode.ai/inference/v1' } } },
  ] })
  assert.equal(openai.connectionRejected, undefined)
  assert.equal(openai.api, 'openai-completions')
  assert.equal(openai.baseURL, 'https://opencode.ai/inference/v1')
  assert.equal(gemini.connectionRejected, undefined)
  assert.equal(gemini.api, 'google-generative-ai')
  assert.equal(claude.connectionRejected, undefined)
  assert.equal(claude.api, 'anthropic-messages')
  assert.equal(claude.baseURL, 'https://opencode.ai/inference/anthropic')
  assert.equal(responses.connectionRejected, undefined)
  assert.equal(responses.api, 'openai-responses')
  assert.equal(unsupported.connectionRejected, true)
  const claudeTarget = {
    provider: 'opencode', api: 'anthropic-messages',
    configuredBaseURL: 'https://opencode.ai/inference/anthropic',
    baseURL: 'https://opencode.ai/inference/anthropic',
  }
  assert.equal(upstreamMatchesRoute(claude, claudeTarget), true)
  const suggestion = suggestionForCandidate({ target: claudeTarget, model: claude, nativeModels: [] })
  assert.equal(suggestion.api, 'anthropic-messages')
  assert.equal(suggestion.baseURL, 'https://opencode.ai/inference/anthropic')
})

test('non-chat realtime and decision entries are never offered as chat models', () => {
  const models = readListing({ data: [
    { id: 'realtime-model', type: 'realtime', api: { responses: { base_url: 'https://gateway.example/v1' } } },
    { id: 'decision-model', type: 'decision', capabilities: { chat: true }, api: { 'chat-completions': { base_url: 'https://gateway.example/v1' } } },
    { id: 'chat-model', type: 'chat', api: { 'chat-completions': { base_url: 'https://gateway.example/v1' } } },
  ] })
  assert.deepEqual(models.map((model) => model.id), ['chat-model'])
})

test('DeepSeek reports duplicate IDs and never treats the text default as a listing declaration', async (t) => {
  const entry = { ...flash, api_capabilities: { anthropic_messages: {} } }
  let data = [entry, { ...entry, max_tokens: 7777 }]
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ data }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const address = 'http://127.0.0.1:' + server.address().port
  const { controller, row, state, provider } = harness(({ candidates }) =>
    listModels({ candidates, baseURL: address, timeoutMs: 3000 }), true)
  const duplicate = await controller.applyUpstream()
  assert.match(duplicate.sync.incomplete[0].reason, /重复/)
  assert.equal(state.revision, 0)
  data = [entry]
  assert.equal((await controller.runScheduledCheck()).sync.updated, 2)
  assert.deepEqual(row.models, [{ id: flash.id, name: flash.name, maxTokens: 9999 }])
  const check = controller.store.data.checks[provider]
  assert.deepEqual(check.catalog[0].inputModalities, ['text'])
  assert.equal(check.reviewFacts[flash.id].input, undefined)
  data = [{ ...entry, input_modalities: ['image'] }]
  assert.equal((await controller.applyUpstream()).sync.updated, 1)
  assert.deepEqual(row.models[0].inputModalities, ['image'])
})
