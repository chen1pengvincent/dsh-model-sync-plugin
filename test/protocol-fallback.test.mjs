import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'

import { readListing } from '../lib/discovery.js'
import { sharedCatalogApi, upstreamMatchesRoute } from '../lib/catalog/model-metadata.js'
import { Controller } from '../lib/controller.js'

const provider = 'example'
const api = 'openai-completions'
const id = 'shared-id'
const ns = 'llm-pi-ai'
const settingsPath = ['providers', provider]

/** Exercise the real protocol ladder, including the first 404. The check
 * should still find the model, independently of whether it may update it. */
async function exercise(t, method, { fallback, declared = false }) {
  const requests = []
  const server = createServer((request, response) => {
    requests.push([request.method, request.url])
    const hit = request.url === (fallback ? '/v1/models?limit=1000' : '/v1/models')
    response.writeHead(hit ? 200 : 404, { 'content-type': 'application/json' })
    response.end(JSON.stringify(hit ? { data: [{
      id, name: 'Catalog model', max_tokens: 8192,
      ...(declared ? { api: { openai: { base_url: baseURL } } } : {}),
    }] } : { error: 'No listing' }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const baseURL = 'http://127.0.0.1:' + server.address().port + '/v1'
  const route = { api, baseURL, apiKeyEnv: 'TEST_KEY', models: [{ id }] }
  const native = { api, baseUrl: baseURL, id, name: 'Installed model', contextWindow: 65536, maxTokens: 4096 }
  const writes = []
  const services = {
    profileContext: { home: '/in-memory' },
    credentials: { resolve: async () => 'fake-key' },
    llm: {
      listConfigurableProviders: () => [{ provider, settingsNs: ns, settingsPath }],
      listModels: async () => [{ ...native, ...route.models[0] }],
    },
    settings: {
      describe: () => [{ ns, revision: writes.length, value: { providers: { [provider]: structuredClone(route) } } }],
      async mutate(section, [op], revision) {
        writes.push(op)
        assert.equal(section, ns)
        assert.equal(revision, writes.length - 1)
        assert.deepEqual(op.path, [...settingsPath, 'models'])
        route.models = structuredClone(op.value)
      },
    },
  }
  const controller = new Controller({ get: (key) => services[key] }, {
    dir: '/in-memory/test', nativeCatalog: async () => [native],
  })
  controller.transportProxy = async () => undefined
  controller.store.snapshot = async () => {}
  controller.store.save = async () => {}
  const { sync } = await controller[method]()
  const check = controller.store.data.checks[provider]
  assert.deepEqual(requests, [['GET', '/v1/models'], ...(fallback ? [['GET', '/v1/models?limit=1000']] : [])])
  assert.equal(check.status, 'ok')
  assert.equal(check.protocol, fallback ? 'anthropic-messages' : api)
  assert.equal(check.catalog[0].id, id)
  return { writes, sync, route }
}

for (const method of ['applyUpstream', 'runScheduledCheck']) {
  test(`${method} cannot use an Anthropic fallback listing to edit a same-ID OpenAI model`, async (t) => {
    const { writes, sync, route } = await exercise(t, method, { fallback: true })
    assert.deepEqual(writes, [])
    assert.equal(sync.updated, 0)
    assert.deepEqual(route.models, [{ id }])
  })

  test(`${method} allows updates from the configured protocol without per-model routing hints`, async (t) => {
    const { writes, sync, route } = await exercise(t, method, { fallback: false })
    assert.equal(writes.length, 1)
    assert.equal(sync.updated, 2)
    assert.deepEqual(route.models, [{ id, name: 'Catalog model', maxTokens: 8192 }])
  })

  test(`${method} accepts a fallback row explicitly declaring the installed protocol and address`, async (t) => {
    const { writes, sync, route } = await exercise(t, method, { fallback: true, declared: true })
    assert.equal(writes.length, 1)
    assert.equal(sync.updated, 2)
    assert.deepEqual(route.models, [{ id, name: 'Catalog model', maxTokens: 8192 }])
  })
}

test('directory fallback requires local protocol evidence and distinguishes explicit model declarations', () => {
  const baseURL = 'https://example.invalid/v1'
  const target = { api, baseURL }
  const matches = (model, listingProtocol, route = target) => upstreamMatchesRoute(model, route, { listingProtocol })
  assert.equal(matches({ id }, undefined), false)
  assert.equal(matches({ id }, api, {}), false)
  assert.equal(matches({ id, baseURL }, 'anthropic-messages'), false)
  assert.equal(matches({ id }, 'openai-responses'), true, 'both use the OpenAI model listing')
  assert.equal(matches({ id, api: 'openai-responses' }, api), false, 'an explicit declaration takes priority')
  for (const declaration of ['anthropic-messages', { anthropic: {} }]) {
    const [model] = readListing({ data: [{ id, api: declaration }] })
    assert.equal(matches(model, api), false)
  }
  const deepseek = { adapter: 'deepseek', messagesBaseURL: baseURL }
  assert.equal(matches({ id }, 'deepseek-models', deepseek), true)
  assert.equal(matches({ id, blocked: 'Messages unavailable' }, 'deepseek-models', deepseek), false)
  assert.equal(matches({ id, api: 'anthropic-messages', baseURL }, 'deepseek-models', deepseek), true)
  assert.equal(matches({ id, api }, 'deepseek-models', deepseek), false)
})

test('an extra ID may inherit the protocol only from a unanimous native catalog', () => {
  const local = { id: 'native', api }
  const check = (rows) => upstreamMatchesRoute({ id }, {}, {
    sharedApi: sharedCatalogApi(rows), listingProtocol: api,
  })
  assert.equal(check([local, { ...local, id: 'another' }]), true)
  assert.equal(check([local, { id: 'another' }]), false)
  assert.equal(check([local, { id: 'another', api: 'anthropic-messages' }]), false)
  assert.equal(check([]), false)
})
