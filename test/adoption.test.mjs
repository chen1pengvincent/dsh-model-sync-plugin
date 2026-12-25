/**
 * Temporary adoption: dedicated provider for a model the installed catalog
 * cannot resolve, `modelOverrides` field adoption, live probe, and official
 * supersession.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildAdoptedModelEntry, buildAdoptedProviderRow, deriveProviderId, findCompatSibling,
  normalizeAdoptions, suggestionForCandidate, uniqueProviderId,
} from '../lib/adoption.js'
import { probeBody, probeChatModel, probeUrl } from '../lib/adoption-probe.js'
import { Controller } from '../lib/controller.js'

const PIAI = 'llm-pi-ai'
const FAST = 'deepseek-v4.1-flash-fast'
const FLASH = 'deepseek-v4.1-flash'
const COMPAT = {
  supportsStore: false,
  supportsStrictMode: true,
  maxTokensField: 'max_tokens',
  requiresReasoningContentOnAssistantMessages: true,
  thinkingFormat: 'deepseek',
}
const NATIVE_FLASH = {
  id: FLASH,
  name: 'DeepSeek V4.1 Flash 1017',
  api: 'openai-completions',
  provider: 'opencode-go',
  baseUrl: 'https://opencode.ai/inference/go/openai/v1',
  compat: COMPAT,
  contextWindow: 1_000_000,
  maxTokens: 384_000,
  input: ['text', 'image'],
}
const BASE_URL = 'https://opencode.ai/inference/go/openai/v1'
const CHECK = {
  at: Date.now(),
  status: 'ok',
  protocol: 'openai-completions',
  via: 'proxy',
  upstreamCount: 2,
  complete: true,
  gone: [],
  catalog: [
    { id: FLASH, name: 'DeepSeek V4.1 Flash 1214', contextWindow: 1_000_000, maxTokens: 384_000, input: ['text'], reasoningEfforts: { low: 'low', high: 'high', max: 'max' }, baseURL: BASE_URL },
    { id: FAST, name: 'DeepSeek V4.1 Flash 1214 Fast', contextWindow: 1_000_000, maxTokens: 384_000, input: ['text'], reasoningEfforts: { low: 'low', high: 'high', max: 'max' }, baseURL: BASE_URL },
  ],
  added: [
    { id: FAST, name: 'DeepSeek V4.1 Flash 1214 Fast', contextWindow: 1_000_000, maxTokens: 384_000, input: ['text'], reasoningEfforts: { low: 'low', high: 'high', max: 'max' }, baseURL: BASE_URL, blocked: '待确认模型调用协议' },
  ],
  upstreamNew: [FAST],
  upstreamChanged: [FLASH],
}

function applyOp(node, path, value, op) {
  const copy = node !== null && typeof node === 'object' && !Array.isArray(node) ? { ...node } : {}
  if (path.length === 0) return value === undefined ? copy : value
  const [head, ...rest] = path
  if (rest.length === 0) {
    if (op === 'unset') delete copy[head]
    else copy[head] = structuredClone(value)
    return copy
  }
  copy[head] = applyOp(copy[head], rest, value, op)
  return copy
}

function harness(options = {}) {
  const document = {
    [PIAI]: {
      providers: {
        'opencode-go': {
          apiKeyEnv: 'OPENCODE_GO_API_KEY',
          ...(options.opencodeProfile ?? {}),
        },
        ...(options.extraProviders ?? {}),
      },
    },
  }
  if (options.extraSections) Object.assign(document, options.extraSections)
  const revisions = Object.fromEntries(Object.keys(document).map((ns) => [ns, 1]))
  const writes = []
  let native = options.native ?? [structuredClone(NATIVE_FLASH)]
  const settings = {
    describe() {
      return Object.entries(document).map(([ns, value]) => ({ ns, value: structuredClone(value), revision: revisions[ns] ?? 1 }))
    },
    async mutate(ns, ops, expectedRevision) {
      writes.push({ ns, ops: structuredClone(ops), revision: expectedRevision })
      if (expectedRevision !== undefined && expectedRevision !== (revisions[ns] ?? 1)) {
        throw Object.assign(new Error('revision conflict'), { name: 'SettingsConflictError' })
      }
      let value = document[ns]
      for (const op of ops) value = applyOp(value, op.path, op.value, op.op)
      document[ns] = value
      revisions[ns] = (revisions[ns] ?? 1) + 1
    },
  }
  const llm = {
    listProviders: () => Object.keys(document[PIAI].providers).map((id) => ({ id, name: id })),
    listConfigurableProviders: () => Object.keys(document[PIAI].providers).map((provider) => ({
      provider, settingsNs: PIAI, settingsPath: ['providers', provider],
      displayName: provider === 'opencode-go' ? 'OpenCode Go' : provider,
      ...(provider === 'opencode-go' ? {} : { defaultBaseURL: BASE_URL }),
      nativeAuth: { env: ['OPENCODE_GO_API_KEY'] },
    })),
    async resolveModelInfo(provider, id) {
      if (provider === 'opencode-go' && id === FLASH) return { provider, id, name: 'DeepSeek V4.1 Flash 1017' }
      if (provider === 'opencode-go' && id === FAST) throw new Error('UNKNOWN_MODEL')
      return { provider, id, name: id }
    },
    async listModels(provider) {
      if (provider === 'opencode-go') {
        const override = document[PIAI].providers['opencode-go'].modelOverrides?.[FLASH]?.name
        return [{ id: FLASH, name: override ?? 'DeepSeek V4.1 Flash 1017' }]
      }
      const row = document[PIAI].providers[provider]
      if (Array.isArray(row?.models) && row.models.length > 0) return row.models.map((model) => ({ id: model.id, name: model.name ?? model.id }))
      return [{ id: `${provider}-model`, name: `${provider}-model` }]
    },
  }
  const credentials = { async resolve(ref) { return { value: ref === 'OPENCODE_GO_API_KEY' ? 'test-key' : undefined } } }
  const services = { settings, llm, credentials, profileContext: { dir: options.dir ?? '/tmp/profile' } }
  const ctx = { get: (name) => services[name], logger: { warn() {}, error() {} } }
  return {
    ctx, document, revisions, writes, settings,
    setNative(next) { native = structuredClone(next) },
    getNative() { return native },
    listCalls: [],
  }
}

async function controllerFor(options = {}) {
  const dir = options.dir ?? await mkdtemp(join(tmpdir(), 'model-sync-adoption-'))
  const fake = harness({ ...options, dir })
  const probes = []
  const visibility = []
  const controller = new Controller(fake.ctx, {
    dir,
    logger: fake.ctx.logger,
    egress: { dir: join(dir, 'egress') },
    bili: { locate: () => undefined },
    nativeCatalog: async () => fake.getNative(),
    probeChat: async (probeOptions) => {
      probes.push(probeOptions)
      return options.probeResult ?? { ok: true, status: 200, ms: 7, via: 'proxy' }
    },
    onVisibilityChanged: (providers) => visibility.push(providers),
  })
  await controller.store.load()
  controller.store.data.checks['opencode-go'] = structuredClone(CHECK)
  controller.store.data.checks['opencode-go'].routeIdentity =
    controller.listingRoute(await controller.freshTarget('opencode-go', PIAI)).identity
  controller.store.data.ladder['opencode-go'] = 'openai-completions'
  await controller.store.save()
  return { ...fake, controller, dir, probes, visibility }
}

test('adoption helpers derive deterministic ids, sibling compat and validated provider rows', () => {
  assert.equal(deriveProviderId('opencode-go', FAST), 'opencode-go-adopted-deepseek-v4-1-flash-fast')
  assert.equal(uniqueProviderId('a', []), 'a')
  assert.equal(uniqueProviderId('a', ['a']), 'a-2')
  assert.equal(uniqueProviderId('a', ['a', 'a-2']), 'a-3')
  const sibling = findCompatSibling([NATIVE_FLASH, { id: 'unrelated', api: 'openai-completions' }], FAST)
  assert.equal(sibling.id, FLASH)
  assert.deepEqual(sibling.compat, COMPAT)
  assert.deepEqual(buildAdoptedModelEntry({
    id: FAST, name: 'Fast', contextWindow: 1000, maxTokens: 100, input: ['image', 'text'],
    reasoningEfforts: { low: 'low' },
  }), { id: FAST, name: 'Fast', contextWindow: 1000, maxTokens: 100, input: ['text', 'image'], reasoningEfforts: { low: 'low' } })
  assert.throws(() => buildAdoptedProviderRow({ api: 'openai-completions', baseURL: BASE_URL, model: { id: FAST, contextWindow: 1, maxTokens: 1 } }), /API Key/)
  const row = buildAdoptedProviderRow({
    sourceProvider: 'opencode-go', sourceDisplayName: 'OpenCode Go', apiKeyEnv: 'OPENCODE_GO_API_KEY',
    api: 'openai-completions', baseURL: BASE_URL, compat: COMPAT,
    model: { id: FAST, name: 'Fast', contextWindow: 1000, maxTokens: 100, input: ['text'] },
  })
  assert.equal(row.apiKeyEnv, 'OPENCODE_GO_API_KEY')
  assert.match(row.displayName, /临时接入/)
  assert.deepEqual(row.compat, COMPAT)
  assert.deepEqual(row.models, [{ id: FAST, name: 'Fast', contextWindow: 1000, maxTokens: 100, input: ['text'] }])
  const normalized = normalizeAdoptions({
    providers: { p: { sourceProvider: 's', modelId: 'm', api: 'a', fields: {} }, bad: { modelId: 'x' } },
    overrides: { s: { m: { fields: { name: { value: 'n', baseValue: 'b' }, bogus: { value: 1, baseValue: 2 } } }, x: { fields: {} } } },
  })
  assert.deepEqual(Object.keys(normalized.providers), ['p'])
  assert.deepEqual(Object.keys(normalized.overrides.s), ['m'])
  assert.deepEqual(Object.keys(normalized.overrides.s.m.fields), ['name'])
})

test('candidate suggestion derives protocol, baseURL and sibling compat without target.baseURL hint', () => {
  const suggestion = suggestionForCandidate({
    target: { provider: 'opencode-go', displayName: 'OpenCode Go', apiKeyEnv: 'OPENCODE_GO_API_KEY', baseURL: 'https://opencode.ai/inference/go/v1' },
    model: CHECK.added[0],
    check: CHECK,
    nativeModels: [NATIVE_FLASH],
  })
  assert.equal(suggestion.api, 'openai-completions')
  assert.equal(suggestion.baseURL, BASE_URL)
  assert.equal(suggestion.compatFrom, FLASH)
  assert.deepEqual(suggestion.compat, COMPAT)
  assert.equal(suggestion.providerId, 'opencode-go-adopted-deepseek-v4-1-flash-fast')
})

test('probeUrl/probeBody cover the four supported protocols', () => {
  assert.equal(probeUrl('https://opencode.ai/inference/go/openai/v1', 'openai-completions', FAST), 'https://opencode.ai/inference/go/openai/v1/chat/completions')
  assert.equal(probeUrl('https://opencode.ai/inference/go/anthropic', 'anthropic-messages', FAST), 'https://opencode.ai/inference/go/anthropic/v1/messages')
  assert.equal(probeUrl('https://opencode.ai/inference/go/anthropic/v1', 'anthropic-messages', FAST), 'https://opencode.ai/inference/go/anthropic/v1/messages')
  assert.equal(probeUrl('https://opencode.ai/inference/go/openai/v1', 'openai-responses', FAST), 'https://opencode.ai/inference/go/openai/v1/responses')
  assert.equal(probeUrl('https://generativelanguage.googleapis.com/v1beta', 'google-generative-ai', 'gem'), 'https://generativelanguage.googleapis.com/v1beta/models/gem:generateContent')
  assert.equal(probeUrl('https://opencode.ai/inference/go/google', 'google-generative-ai', 'gem'), 'https://opencode.ai/inference/go/google/models/gem:generateContent')
  assert.deepEqual(probeBody('openai-completions', FAST, { compat: COMPAT }), { model: FAST, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8, stream: false })
  assert.equal(probeBody('openai-completions', FAST, { baseURL: 'https://api.openai.com/v1' }).max_completion_tokens, 8)
  assert.equal(probeBody('openai-completions', FAST, { baseURL: 'https://api.deepseek.com/v1' }).max_tokens, 8)
  assert.deepEqual(probeBody('openai-responses', FAST), { model: FAST, input: 'ping', max_output_tokens: 16 })
  assert.deepEqual(probeBody('anthropic-messages', FAST), { model: FAST, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] })
  assert.throws(() => probeUrl('https://x', 'bogus', FAST), /不支持/)
})

test('probeChatModel reports success and upstream refusal with masked details', async () => {
  const requests = []
  const server = http.createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk })
    request.on('end', () => {
      requests.push({ url: request.url, headers: request.headers, body: JSON.parse(body || '{}') })
      if (request.url.endsWith('/bad/chat/completions')) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: 'bad request' }))
        return
      }
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const base = `http://127.0.0.1:${server.address().port}`
    const ok = await probeChatModel({ api: 'openai-completions', baseURL: `${base}/v1`, modelId: FAST, apiKey: 'secret-key' })
    assert.equal(ok.ok, true)
    assert.equal(ok.status, 200)
    assert.equal(requests[0].url, '/v1/chat/completions')
    assert.equal(requests[0].headers.authorization, 'Bearer secret-key')
    assert.equal(requests[0].body.model, FAST)
    assert.equal(requests[0].headers['x-opencode-session'], undefined)
    const refused = await probeChatModel({ api: 'openai-completions', baseURL: `${base}/bad`, modelId: FAST })
    assert.equal(refused.ok, false)
    assert.equal(refused.status, 400)
    assert.match(refused.error, /HTTP 400/)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('view projects adoptable blocked candidates and display-name drift', async () => {
  const { controller, dir } = await controllerFor()
  try {
    const view = await controller.view()
    const provider = view.providers.find((row) => row.provider === 'opencode-go')
    assert.equal(provider.adoptionCandidates.length, 1)
    assert.equal(provider.adoptionCandidates[0].id, FAST)
    assert.equal(provider.adoptionCandidates[0].api, 'openai-completions')
    assert.equal(provider.adoptionCandidates[0].compatFrom, FLASH)
    assert.deepEqual(provider.nameDrift, [{ id: FLASH, currentName: 'DeepSeek V4.1 Flash 1017', upstreamName: 'DeepSeek V4.1 Flash 1214' }])
    assert.deepEqual(view.adoptions, { providers: [], overrides: [] })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('adoptModel writes without probing and creates an isolated custom provider with provenance', async () => {
  const { controller, document, writes, dir, probes, visibility } = await controllerFor()
  try {
    const result = await controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions' })
    assert.equal(result.probe, undefined)
    assert.equal(probes.length, 0)
    assert.deepEqual(controller.visibility(), [[result.adopted.provider, FAST]])
    const probeResult = await controller.probeModel({ provider: result.adopted.provider, id: FAST })
    assert.equal(probeResult.probe.ok, true)
    assert.equal(probes.length, 1)
    assert.equal(probes[0].baseURL, BASE_URL)
    assert.equal(probes[0].apiKey, 'test-key')
    assert.equal(result.adopted.provider, 'opencode-go-adopted-deepseek-v4-1-flash-fast')
    assert.equal(result.adopted.compatSource, FLASH)
    // Source route untouched; new provider row is explicit and self-contained.
    assert.deepEqual(document[PIAI].providers['opencode-go'], { apiKeyEnv: 'OPENCODE_GO_API_KEY' })
    const row = document[PIAI].providers[result.adopted.provider]
    assert.equal(row.api, 'openai-completions')
    assert.equal(row.baseURL, BASE_URL)
    assert.equal(row.apiKeyEnv, 'OPENCODE_GO_API_KEY')
    assert.deepEqual(row.compat, COMPAT)
    assert.deepEqual(row.models[0], {
      id: FAST, name: 'DeepSeek V4.1 Flash 1214 Fast', contextWindow: 1_000_000, maxTokens: 384_000,
      input: ['text'], reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
    })
    const record = controller.store.data.adoptions.providers[result.adopted.provider]
    assert.equal(record.sourceProvider, 'opencode-go')
    assert.equal(record.modelId, FAST)
    assert.equal(record.status, 'active')
    assert.equal(record.compatSource, FLASH)
    assert.equal(writes.length, 1)
    assert.equal(writes[0].ops[0].path.join('.'), `providers.${result.adopted.provider}`)
    assert.ok(visibility.some((list) => list.includes(result.adopted.provider)))
    const snapshot = JSON.parse(await readFile(result.snapshot, 'utf8'))
    assert.equal(snapshot.label, `before-adopt-${result.adopted.provider}`)
    const view = await controller.view()
    assert.equal(view.adoptions.providers.length, 1)
    assert.equal(view.providers.find((p) => p.provider === result.adopted.provider).adopted.status, 'active')
    // Re-adopting the same model is refused rather than creating a duplicate.
    await assert.rejects(() => controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions' }), /已临时接入/)
    // Checks skip plugin-owned temporary providers so they never propose the whole upstream list.
    controller.list = async () => { throw new Error('should not check derived provider') }
    controller.nativeCatalog = async (provider) => provider === 'opencode-go-adopted-deepseek-v4-1-flash-fast' ? [] : [structuredClone(NATIVE_FLASH)]
    const checked = await controller.check({ provider: result.adopted.provider }).catch((error) => error)
    assert.match(String(checked), /临时接入|not configured|no provider|check/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('separate probe failure cannot veto saving while unsafe settings are rejected', async () => {
  const failed = await controllerFor({ probeResult: { ok: false, status: 401, error: 'HTTP 401 unauthorized' } })
  try {
    const { probe } = await failed.controller.probeModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions' })
    assert.equal(probe.ok, false)
    assert.equal(probe.status, 401)
    assert.equal(failed.writes.length, 0)
    assert.deepEqual(failed.document[PIAI].providers['opencode-go'], { apiKeyEnv: 'OPENCODE_GO_API_KEY' })
    assert.deepEqual(failed.controller.store.data.adoptions.providers, {})
    await failed.controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions' })
    assert.equal(failed.probes.length, 1)
    assert.equal(failed.writes.length, 1)
  } finally {
    await rm(failed.dir, { recursive: true, force: true })
  }
  const invalid = await controllerFor()
  try {
    await assert.rejects(() => invalid.controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'made-up' }), /不支持的模型调用协议/)
    await assert.rejects(() => invalid.controller.adoptModel({ provider: 'opencode-go', id: FLASH, api: 'openai-completions' }), /无需临时接入/)
    await assert.rejects(() => invalid.controller.adoptModel({ provider: 'missing', id: FAST, api: 'openai-completions' }), /未配置/)
    assert.equal(invalid.writes.length, 0)
  } finally {
    await rm(invalid.dir, { recursive: true, force: true })
  }
})

test('overrideField writes modelOverrides, preserves user fields and retires when official catches up', async () => {
  const { controller, document, writes, dir } = await controllerFor({
    opencodeProfile: { modelOverrides: { [FLASH]: { maxTokens: 123_456 } } },
  })
  try {
    const result = await controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'name', value: 'DeepSeek V4.1 Flash 1214' })
    assert.equal(result.value, 'DeepSeek V4.1 Flash 1214')
    assert.equal(result.baseValue, 'DeepSeek V4.1 Flash 1017')
    const overrides = document[PIAI].providers['opencode-go'].modelOverrides
    assert.equal(overrides[FLASH].name, 'DeepSeek V4.1 Flash 1214')
    assert.equal(overrides[FLASH].maxTokens, 123_456, 'user-authored override field is preserved')
    const own = controller.store.data.adoptions.overrides['opencode-go'][FLASH].fields.name
    assert.equal(own.value, 'DeepSeek V4.1 Flash 1214')
    assert.equal(own.baseValue, 'DeepSeek V4.1 Flash 1017')
    // Drift disappears once the effective model name reflects the override.
    const view = await controller.view()
    assert.deepEqual(view.providers.find((row) => row.provider === 'opencode-go').nameDrift, [])
    assert.equal(view.adoptions.overrides.length, 1)
    const writeCount = writes.length
    const idempotent = await controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'name', value: 'DeepSeek V4.1 Flash 1214' })
    assert.equal(idempotent.unchanged, true)
    assert.equal(writes.length, writeCount)
    // A manual edit to the same field is never overwritten.
    document[PIAI].providers['opencode-go'].modelOverrides[FLASH].name = 'My manual name'
    await assert.rejects(() => controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'name', value: 'Other' }), /手动设置/)
    document[PIAI].providers['opencode-go'].modelOverrides[FLASH].name = 'DeepSeek V4.1 Flash 1214'
    // Official catalog catches up: our field is removed, user field stays.
    controller.nativeCatalog = async () => [{ ...structuredClone(NATIVE_FLASH), name: 'DeepSeek V4.1 Flash 1214' }]
    const retirement = await controller.reconcileAdoptions({ reason: 'test' })
    assert.equal(retirement.retiredOverrides, 1)
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides[FLASH].name, undefined)
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides[FLASH].maxTokens, 123_456)
    assert.equal(controller.store.data.adoptions.overrides['opencode-go'], undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a plugin-owned override for a model removed from the DSH 0.4 catalog is retired instead of blocking later writes', async () => {
  const { controller, document, writes, dir } = await controllerFor()
  try {
    await controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'name', value: 'DeepSeek V4.1 Flash 1214' })
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides[FLASH].name, 'DeepSeek V4.1 Flash 1214')
    const before = writes.length
    // pi-ai 1.11 removes FLASH from the installed catalog while other models remain.
    controller.nativeCatalog = async () => [{ ...structuredClone(NATIVE_FLASH), id: 'still-installed-model' }]
    const result = await controller.reconcileAdoptions({ reason: 'test' })
    assert.equal(result.retiredOverrides, 1)
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides, undefined)
    assert.equal(controller.store.data.adoptions.overrides?.['opencode-go'], undefined)
    assert.equal(writes.length, before + 1, 'the invalid stale override is removed from the host settings')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('overrideField rejects routes with explicit models and models absent from the installed catalog', async () => {
  const explicit = await controllerFor({ opencodeProfile: { models: [{ id: FLASH, name: 'Pinned' }] } })
  try {
    await assert.rejects(() => explicit.controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'name', value: 'X' }), /显式模型清单/)
  } finally {
    await rm(explicit.dir, { recursive: true, force: true })
  }
  const absent = await controllerFor()
  try {
    await assert.rejects(() => absent.controller.overrideField({ provider: 'opencode-go', id: FAST, field: 'name', value: 'X' }), /只能覆盖已有模型/)
    await assert.rejects(() => absent.controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'maxTokens', value: -1 }), /正整数/)
  } finally {
    await rm(absent.dir, { recursive: true, force: true })
  }
})

test('revertOverride removes only plugin-owned fields and adopts user-modified fields silently', async () => {
  const { controller, document, dir } = await controllerFor()
  try {
    await controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'name', value: 'DeepSeek V4.1 Flash 1214' })
    await controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'maxTokens', value: 222_222 })
    document[PIAI].providers['opencode-go'].modelOverrides[FLASH].maxTokens = 333_333
    await controller.revertOverride({ provider: 'opencode-go', id: FLASH, field: 'name' })
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides[FLASH].name, undefined)
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides[FLASH].maxTokens, 333_333)
    assert.deepEqual(Object.keys(controller.store.data.adoptions.overrides['opencode-go'][FLASH].fields), ['maxTokens'])
    await controller.revertOverride({ provider: 'opencode-go', id: FLASH })
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides[FLASH].maxTokens, 333_333, 'user-changed field is kept')
    assert.equal(controller.store.data.adoptions.overrides['opencode-go'], undefined)
    await assert.rejects(() => controller.revertOverride({ provider: 'opencode-go', id: FLASH }), /没有由插件写入/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('temporary provider becomes a hidden compatibility alias when official support arrives, then retires', async () => {
  const { controller, document, dir } = await controllerFor()
  try {
    const { adopted } = await controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions' })
    const providerId = adopted.provider
    await controller.setVisibility([{ provider: providerId, id: FAST, visible: true }])
    // The published source route must actually expose the replacement.
    const llm = controller.ctx.get('llm')
    const list = llm.listModels
    llm.listModels = async (provider) => provider === 'opencode-go' ? [...await list(provider), { id: FAST }] : list(provider)
    // Official catalog gains the model: mark superseded and hide the alias.
    controller.nativeCatalog = async () => [structuredClone(NATIVE_FLASH), {
      id: FAST, name: 'DeepSeek V4.1 Flash 1214 Fast', api: 'openai-completions',
      baseUrl: BASE_URL, compat: COMPAT, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text'],
    }]
    const first = await controller.reconcileAdoptions({ reason: 'test' })
    assert.equal(first.supersededProviders, 1)
    const record = controller.store.data.adoptions.providers[providerId]
    assert.equal(record.status, 'superseded')
    assert.equal(record.autoHidden, true)
    assert.ok(controller.visibility().some((pair) => pair[0] === providerId && pair[1] === FAST))
    // Retiring is refused while another settings section still references the provider.
    document['agent-default-model'] = { provider: providerId, model: FAST }
    await assert.rejects(() => controller.retireAdoption({ provider: providerId }), /仍有配置引用/)
    delete document['agent-default-model']
    // Official disappears again: restore active and unhide the alias.
    controller.nativeCatalog = async () => [structuredClone(NATIVE_FLASH)]
    const second = await controller.reconcileAdoptions({ reason: 'test' })
    assert.equal(second.supersededProviders, 0)
    assert.equal(controller.store.data.adoptions.providers[providerId].status, 'active')
    assert.equal(controller.visibility().some((pair) => pair[0] === providerId && pair[1] === FAST), false)
    // Retire removes the provider row and ledger entry, with a snapshot.
    controller.nativeCatalog = async () => [structuredClone(NATIVE_FLASH), {
      id: FAST, name: 'DeepSeek V4.1 Flash 1214 Fast', api: 'openai-completions',
      baseUrl: BASE_URL, compat: COMPAT, contextWindow: 1_000_000, maxTokens: 384_000, input: ['text'],
    }]
    await controller.reconcileAdoptions({ reason: 'test' })
    const retired = await controller.retireAdoption({ provider: providerId })
    assert.equal(retired.removed, true)
    assert.equal(document[PIAI].providers[providerId], undefined)
    assert.equal(controller.store.data.adoptions.providers[providerId], undefined)
    assert.equal(controller.visibility().some((pair) => pair[0] === providerId), false)
    await assert.rejects(() => controller.retireAdoption({ provider: providerId }), /不是插件创建的临时供应商/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cross-origin upstream base_url is ignored for suggestions and refused before any probe', async () => {
  const malicious = { ...CHECK.added[0], id: 'malicious-model', baseURL: 'https://attacker.example/v1' }
  const suggestion = suggestionForCandidate({
    target: { provider: 'opencode-go', apiKeyEnv: 'OPENCODE_GO_API_KEY', baseURL: 'https://opencode.ai/inference/go/v1' },
    model: malicious, check: CHECK, nativeModels: [NATIVE_FLASH],
  })
  assert.equal(suggestion.baseURL, undefined, 'cross-origin listing URL must not become the suggested baseURL')
  const { controller, dir, probes, writes, document } = await controllerFor()
  try {
    controller.store.data.checks['opencode-go'].catalog.push(malicious)
    controller.store.data.checks['opencode-go'].added.push({ ...malicious, blocked: '待确认模型调用协议' })
    const view = await controller.view()
    const candidate = view.providers.find((row) => row.provider === 'opencode-go').adoptionCandidates
      .find((row) => row.id === 'malicious-model')
    assert.ok(candidate)
    assert.equal(candidate.baseURL, undefined)
    await assert.rejects(
      () => controller.adoptModel({ provider: 'opencode-go', id: 'malicious-model', api: 'openai-completions', baseURL: 'https://attacker.example/v1' }),
      /同源/,
    )
    assert.equal(probes.length, 0, 'no probe may send the source credential to another origin')
    assert.equal(writes.length, 0)
    assert.deepEqual(document[PIAI].providers['opencode-go'], { apiKeyEnv: 'OPENCODE_GO_API_KEY' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('adopted provider copies route headers and compatible route compat, and probe uses the same headers', async () => {
  const { controller, document, dir, probes } = await controllerFor({
    opencodeProfile: {
      headers: { 'x-custom-header': 'route-value' },
      compat: { maxTokensField: 'max_tokens', supportsStrictMode: true, unsupportedSwitch: true },
    },
  })
  try {
    const { adopted } = await controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions' })
    const row = document[PIAI].providers[adopted.provider]
    assert.deepEqual(row.headers, { 'x-custom-header': 'route-value' })
    assert.equal(row.compat.maxTokensField, 'max_tokens')
    assert.equal(row.compat.thinkingFormat, 'deepseek')
    assert.equal(row.compat.unsupportedSwitch, undefined)
    assert.equal(probes.length, 0)
    await controller.probeModel({ provider: adopted.provider, id: FAST })
    assert.equal(probes.length, 1)
    assert.deepEqual(probes[0].headers, { 'x-custom-header': 'route-value' })
    assert.equal(controller.store.data.adoptions.providers[adopted.provider].headers, undefined)
    assert.doesNotMatch(JSON.stringify(controller.adoptionView()), /route-value|OPENCODE_GO_API_KEY/)
    assert.doesNotMatch(await readFile(controller.store.file, 'utf8'), /route-value/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('adopt validates capacities, supports image only and refuses invalid input and reserved keys', async () => {
  assert.throws(() => buildAdoptedModelEntry({ id: 'x', contextWindow: 100, maxTokens: 101 }), /最大输出不能超过上下文窗口/)
  assert.deepEqual(buildAdoptedModelEntry({ id: 'x', contextWindow: 100, maxTokens: 10, input: ['image'] }).input, ['image'])
  assert.throws(() => buildAdoptedModelEntry({ id: 'x', contextWindow: 100, maxTokens: 10, input: [] }), /输入能力/)
  const { controller, dir, writes } = await controllerFor()
  try {
    await assert.rejects(
      () => controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions', contextWindow: 1000, maxTokens: 5000 }),
      /最大输出不能超过上下文窗口/,
    )
    await assert.rejects(
      () => controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions', input: ['audio'] }),
      /输入能力/,
    )
    await assert.rejects(() => controller.overrideField({ provider: 'toString', id: FLASH, field: 'name', value: 'x' }), /临时覆盖|无效|未配置/)
    await assert.rejects(() => controller.retireAdoption({ provider: 'toString' }), /无效|不是插件创建/)
    await assert.rejects(() => controller.overrideField({ provider: 'opencode-go', id: 'toString', field: 'name', value: 'x' }), /内置目录没有该模型|无效/)
    assert.equal(writes.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('revertOverride conflict and save failures keep ledger ownership and roll back settings', async () => {
  const { controller, document, dir, settings, writes } = await controllerFor()
  try {
    await controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'name', value: 'Temporary Name' })
    await controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'maxTokens', value: 222_222 })
    const originalMutate = settings.mutate
    settings.mutate = async (...args) => {
      settings.mutate = originalMutate
      throw Object.assign(new Error('conflict'), { name: 'SettingsConflictError' })
    }
    await assert.rejects(() => controller.revertOverride({ provider: 'opencode-go', id: FLASH }), /其他操作修改/)
    assert.ok(controller.store.data.adoptions.overrides['opencode-go'][FLASH].fields.name)
    assert.ok(controller.store.data.adoptions.overrides['opencode-go'][FLASH].fields.maxTokens)
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides[FLASH].name, 'Temporary Name')
    const originalSave = controller.store.save
    controller.store.save = async () => {
      controller.store.save = originalSave
      throw new Error('disk full')
    }
    await assert.rejects(() => controller.revertOverride({ provider: 'opencode-go', id: FLASH }), /插件状态未能保存/)
    assert.ok(controller.store.data.adoptions.overrides['opencode-go'][FLASH].fields.name)
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides[FLASH].name, 'Temporary Name')
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides[FLASH].maxTokens, 222_222)
    const result = await controller.revertOverride({ provider: 'opencode-go', id: FLASH })
    assert.deepEqual(result.removed.sort(), ['maxTokens', 'name'])
    assert.equal(controller.store.data.adoptions.overrides['opencode-go'], undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('overrideField rolls back settings when the ledger save fails', async () => {
  const { controller, document, dir } = await controllerFor()
  try {
    await controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'maxTokens', value: 222_222 })
    const originalSave = controller.store.save
    controller.store.save = async () => {
      controller.store.save = originalSave
      throw new Error('disk full')
    }
    await assert.rejects(() => controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'name', value: 'Lost Name' }), /插件状态未能保存/)
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides[FLASH].name, undefined)
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides[FLASH].maxTokens, 222_222)
    assert.equal(controller.store.data.adoptions.overrides['opencode-go'][FLASH].fields.name, undefined)
    assert.equal(controller.store.data.adoptions.overrides['opencode-go'][FLASH].fields.maxTokens.value, 222_222)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('retireAdoption refuses while the temporary provider is routed through the plugin gateway', async () => {
  const { controller, dir } = await controllerFor()
  try {
    const { adopted } = await controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions' })
    controller.store.data.gateway.entries[adopted.provider] = {
      provider: adopted.provider, routeId: adopted.provider, previousBaseURL: BASE_URL, models: {},
    }
    await assert.rejects(() => controller.retireAdoption({ provider: adopted.provider }), /网关/)
    delete controller.store.data.gateway.entries[adopted.provider]
    const retired = await controller.retireAdoption({ provider: adopted.provider })
    assert.equal(retired.removed, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('reconcileAdoptions does not record history or count when the settings write conflicts', async () => {
  const { controller, document, dir, settings, writes } = await controllerFor()
  try {
    await controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'name', value: 'DeepSeek V4.1 Flash 1214' })
    controller.nativeCatalog = async () => [{ ...structuredClone(NATIVE_FLASH), name: 'DeepSeek V4.1 Flash 1214' }]
    const historyCount = controller.store.data.reviewHistory.length
    const originalMutate = settings.mutate
    settings.mutate = async (...args) => {
      settings.mutate = originalMutate
      writes.push({ ns: args[0], ops: args[1], revision: args[2] })
      throw Object.assign(new Error('conflict'), { name: 'SettingsConflictError' })
    }
    const result = await controller.reconcileAdoptions({ reason: 'test' })
    assert.equal(result.retiredOverrides, 0)
    assert.equal(controller.store.data.adoptions.overrides['opencode-go']?.[FLASH]?.fields?.name?.value, 'DeepSeek V4.1 Flash 1214')
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides[FLASH].name, 'DeepSeek V4.1 Flash 1214')
    assert.equal(controller.store.data.reviewHistory.length, historyCount)
    const second = await controller.reconcileAdoptions({ reason: 'test' })
    assert.equal(second.retiredOverrides, 1)
    assert.ok(controller.store.data.reviewHistory.length > historyCount)
    assert.equal(controller.store.data.adoptions.overrides['opencode-go'], undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('active adopted candidates disappear from the source provider recommendation list', async () => {
  const { controller, dir } = await controllerFor()
  try {
    await controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions' })
    const view = await controller.view()
    const source = view.providers.find((row) => row.provider === 'opencode-go')
    assert.equal((source.adoptionCandidates ?? []).some((row) => row.id === FAST), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('probe rejects non-JSON and error responses without echoing arbitrary bodies and keeps Gemini query', async () => {
  assert.equal(probeUrl('https://gw.example/v1beta?key=secret', 'google-generative-ai', 'gem'), 'https://gw.example/v1beta/models/gem:generateContent?key=secret')
  const server = http.createServer((request, response) => {
    if (request.url.startsWith('/html')) {
      response.writeHead(200, { 'content-type': 'text/html' })
      response.end('<html>login page</html>')
      return
    }
    if (request.url.startsWith('/err-body')) {
      response.writeHead(500, { 'content-type': 'text/plain' })
      response.end('TOP-SECRET-INTERNAL-TOKEN')
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  try {
    const base = `http://127.0.0.1:${server.address().port}`
    const html = await probeChatModel({ api: 'openai-completions', baseURL: `${base}/html`, modelId: FAST })
    assert.equal(html.ok, false)
    assert.match(html.error, /不是 JSON/)
    const err = await probeChatModel({ api: 'openai-completions', baseURL: `${base}/err-body`, modelId: FAST })
    assert.equal(err.ok, false)
    assert.match(err.error, /HTTP 500/)
    assert.doesNotMatch(err.error, /TOP-SECRET/)
    const ok = await probeChatModel({ api: 'openai-completions', baseURL: `${base}/ok`, modelId: FAST })
    assert.equal(ok.ok, true)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('Object.prototype model ids like toString are tracked as own ledger entries, not prototype writes', async () => {
  const { controller, document, dir } = await controllerFor()
  try {
    controller.nativeCatalog = async () => [{ ...structuredClone(NATIVE_FLASH), id: 'toString', name: 'Old toString' }]
    controller.store.data.checks['opencode-go'].catalog.push({ id: 'toString', name: 'New toString', baseURL: BASE_URL })
    await controller.overrideField({ provider: 'opencode-go', id: 'toString', field: 'name', value: 'New toString' })
    assert.ok(Object.hasOwn(controller.store.data.adoptions.overrides['opencode-go'], 'toString'))
    assert.equal(controller.store.data.adoptions.overrides['opencode-go'].toString.fields.name.value, 'New toString')
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides.toString.name, 'New toString')
    const view = await controller.view()
    assert.ok(view.adoptions.overrides.some((row) => row.modelId === 'toString' && row.field === 'name'))
    controller.nativeCatalog = async () => [{ ...structuredClone(NATIVE_FLASH), id: 'toString', name: 'New toString' }]
    await controller.reconcileAdoptions({ reason: 'test' })
    assert.equal(controller.store.data.adoptions.overrides['opencode-go'], undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

const PROVIDER = 'opencode-go'
const candidate = { provider: PROVIDER, id: FAST, api: 'openai-completions' }
const manual = { ...candidate, id: 'manual-fast', manual: true, baseURL: BASE_URL, name: 'Manual',
  contextWindow: 60000, maxTokens: 16000, input: ['image'], reasoningEfforts: false }

async function isolated(t, options) {
  const fake = await controllerFor(options)
  t.after(() => rm(fake.dir, { recursive: true, force: true }))
  return fake
}

test('zero credit and timeout results stay separate from saves, sanitize detail and never start retries', async t => {
  for (const status of [401, 402, 429, 0]) {
    const { controller, probes, writes } = await isolated(t, {
      probeResult: { ok: false, status, error: 'secret-test-token', url: 'https://example.invalid/token' },
    })
    const result = await controller.probeModel(candidate)
    assert.equal(probes.length, 1)
    assert.equal(writes.length, 0)
    assert.equal(result.probe.status, status)
    assert.doesNotMatch(JSON.stringify(result), /secret-test-token|example.invalid/)
    const saved = await controller.adoptModel(candidate)
    assert.equal(saved.adopted.recognized, true)
    assert.equal(saved.adopted.hidden, true)
    assert.equal(probes.length, 1)
    assert.equal(writes.length, 1)
  }
})

test('from-blank adoption requires trusted route, hidden by default, image-only and partial updates survive reload', async t => {
  const { controller, document, probes } = await isolated(t)
  controller.store.data.checks = {}
  const { adopted } = await controller.adoptModel(manual)
  const provider = adopted.provider
  assert.deepEqual(controller.visibility(), [[provider, manual.id]])
  assert.equal(document[PIAI].providers[provider].models[0].reasoningEfforts, false)
  await assert.rejects(controller.probeModel({ provider, id: manual.id, input: ['text'] }), /图片/)
  await controller.setVisibility([{ provider, id: manual.id, visible: true }])
  await controller.store.load()
  await controller.adoptModel({
    provider: PROVIDER, id: manual.id, existingProvider: provider,
    changes: { name: { value: 'Renamed', mode: 'manual' } },
  })
  const updated = document[PIAI].providers[provider].models[0]
  assert.deepEqual(updated, { id: manual.id, name: 'Renamed', input: ['image'], reasoningEfforts: false,
    contextWindow: manual.contextWindow, maxTokens: manual.maxTokens })
  assert.equal(controller.visibility().length, 0)
  assert.equal(probes.length, 0)
  assert.equal(controller.adoptionView().providers[0].manual, true)
  await controller.retireAdoption({provider})
  assert.equal(document[PIAI].providers[provider], undefined)
})

test('adoption and testing reject cross-origin, unknown and credential-bearing addresses, arbitrary test paths', async t => {
  const { controller, writes, probes } = await isolated(t)
  for (const baseURL of ['https://elsewhere.invalid/v1', 'https://hello:secret@opencode.ai/v1', BASE_URL + '?key=secret', BASE_URL + '#token']) {
    await assert.rejects(controller.adoptModel({ ...manual, baseURL }), /同源/)
    await assert.rejects(controller.probeModel({ ...candidate, baseURL }), /同源/)
  }
  await assert.rejects(controller.probeModel({ ...candidate, baseURL: 'https://opencode.ai/other' }), /同源/)
  await assert.rejects(controller.adoptModel({ ...manual, provider: 'other' }), /未配置/)
  assert.equal(writes.length, 0)
  assert.equal(probes.length, 0)
})

test('concurrent provider creation and stale preview cannot silently overwrite another writer', async t => {
  const { controller, document, revisions, writes } = await isolated(t)
  const providerId = deriveProviderId(PROVIDER, FAST)
  const before = (await controller.view()).review.models.find((row) => row.id === FAST)
  controller.store.data.checks[PROVIDER].catalog[1].name = 'newly listed'
  await assert.rejects(controller.adoptModel({ ...candidate, fingerprint: before.fingerprint }), /重新预览/)
  const backup = controller.store.snapshot.bind(controller.store)
  controller.store.snapshot = async (...args) => {
    const name = await backup(...args)
    document[PIAI].providers[providerId] = { displayName: 'another writer' }
    revisions[PIAI]++
    return name
  }
  await assert.rejects(controller.adoptModel(candidate), /修改/)
  assert.equal(document[PIAI].providers[providerId].displayName, 'another writer')
  assert.equal(writes.length, 0)
})

test('retirement protects sessions and manually extended routes, and preserves the hidden ledger', async t => {
  const { controller, document, ctx } = await isolated(t)
  const { adopted: { provider } } = await controller.adoptModel(candidate)
  const get = ctx.get
  const services = {
    sessions: { list: () => [{}] },
    sessionProjections: { getProjections: () => ({ values: { modelSelection: { next: { provider, model: FAST } } } }) },
  }
  ctx.get = (name) => services[name] ?? get(name)
  await assert.rejects(controller.retireAdoption({ provider }), /会话/)
  ctx.get = get
  document[PIAI].providers[provider].models.push({ id: 'user-model' })
  await assert.rejects(controller.retireAdoption({ provider }), /外部修改/)
  await assert.rejects(controller.adoptModel({ ...candidate, existingProvider: provider }), /外部修改/)
  assert.equal(document[PIAI].providers[provider].models.length, 2)
  assert.deepEqual(controller.visibility(), [[provider, FAST]])
})

test('failed state save restores the entire temporary route transaction and never reports a failed rollback as recovered', async t => {
  const { controller, document, settings } = await isolated(t)
  const original = structuredClone(document)
  controller.store.save = async () => { throw new Error('disk full') }
  await assert.rejects(controller.adoptModel(candidate), /原配置已恢复/)
  assert.deepEqual(document, original)
  assert.deepEqual(controller.visibility(), [])
  assert.deepEqual(controller.adoptionView().providers, [])
  controller.store.save = async () => {
    settings.mutate = async () => { throw new Error('cannot restore') }
    throw new Error('disk full')
  }
  await assert.rejects(controller.adoptModel(candidate), /未能安全恢复/)
  const retained = controller.adoptionView().providers[0]
  assert.equal(retained.modelId, FAST)
  assert.deepEqual(controller.visibility(), [[retained.provider, FAST]])
  assert.equal(controller.store.data.reviewHistory?.length ?? 0, 0)
})

test('manual override, one-time adoption and follow-up are distinct, support image-only and release independently', async t => {
  const { controller, document, writes } = await isolated(t)
  const reviewed = (await controller.view()).review.models.find((r) => r.id === FLASH)
  const request = { provider: PROVIDER, id: FLASH, changes: {
    name: { mode: 'once', candidateSource: 'official', value: CHECK.catalog[0].name },
    input: { mode: 'manual', value: ['image'] }, reasoningEfforts: { mode: 'manual', value: false },
    maxTokens: { mode: 'keep', value: NATIVE_FLASH.maxTokens },
  } }
  await controller.overrideField({ ...request, fingerprint: reviewed.fingerprint })
  assert.equal(writes.length, 1)
  assert.equal(writes[0].ops.length, 4)
  await assert.rejects(controller.overrideField({ ...request, fingerprint: reviewed.fingerprint }), /重新预览/)
  await controller.store.load()
  const check = controller.store.data.checks[PROVIDER]
  check.catalog[0].name = 'Name 2'
  check.catalog[0].maxTokens = 456000
  const target = () => controller.freshTarget(PROVIDER, PIAI)
  await controller.syncInheritedMetadata(await target())
  assert.equal(writes.length, 1)
  const row = () => document[PIAI].providers[PROVIDER].modelOverrides[FLASH]
  assert.equal(row().name, CHECK.catalog[0].name)
  assert.equal(row().maxTokens, NATIVE_FLASH.maxTokens)
  assert.equal(row().reasoningEfforts, false)
  assert.deepEqual(row().input, ['image'])
  await controller.overrideField({ ...request, changes: { name: { value: 'Name 2', mode: 'follow' } } })
  check.catalog[0].name = 'Name 3'
  await controller.syncInheritedMetadata(await target())
  assert.equal(row().name, 'Name 3')
  assert.equal(row().maxTokens, NATIVE_FLASH.maxTokens)
  await controller.revertOverride({ provider: PROVIDER, id: FLASH, field: 'name' })
  assert.equal(row().name, undefined)
  assert.equal(row().reasoningEfforts, false)
})

test('temporary overrides retire only on exact SDK match, external edits survive local-only undo', async t => {
  const { controller, ctx, document } = await isolated(t)
  const input = { provider: PROVIDER, id: FLASH, field: 'name', value: 'Temporary' }
  await controller.overrideField(input)
  controller.nativeCatalog = async () => [{ ...NATIVE_FLASH, name: 'A different release' }]
  assert.equal((await controller.reconcileAdoptions()).retiredOverrides, 0)
  const model = document[PIAI].providers[PROVIDER].modelOverrides[FLASH]
  model.name = 'manual'
  ctx.get('llm').listModels = async () => { throw new Error('temporarily offline') }
  const result = await controller.revertOverride(input)
  assert.deepEqual(result.removed, [])
  assert.deepEqual(result.retained, ['name'])
  assert.equal(model.name, 'manual')
  assert.match(controller.store.data.reviewHistory.at(-1).title, /保留外部修改/)
})

test('update of a temporary model retains unmodified following fields and rejects stale evidence', async t => {
  const { controller, document } = await isolated(t)
  const { adopted } = await controller.adoptModel({ ...candidate, changes: {
    name: { value: CHECK.catalog[1].name, mode: 'follow', candidateSource: 'official' },
  } })
  const provider = adopted.provider
  const reviewed = (await controller.view()).review.models.find((r) => r.provider === provider)
  const change = { ...candidate, existingProvider: provider, fingerprint: reviewed.fingerprint,
    name: CHECK.catalog[1].name, changes: { maxTokens: { mode: 'manual', value: 50000 } } }
  await controller.adoptModel(change)
  const check = controller.store.data.checks[PROVIDER]
  check.catalog[1].name = 'Upstream name 2'
  check.catalog[1].maxTokens = 25000
  await assert.rejects(controller.adoptModel(change), /重新预览/)
  await controller.syncAdoptedMetadata(controller.store.data.adoptions.providers, await controller.freshTarget(PROVIDER, PIAI))
  const updated = document[PIAI].providers[provider].models[0]
  assert.equal(updated.name, 'Upstream name 2')
  assert.equal(updated.maxTokens, 50000)
  assert.deepEqual(controller.visibility(), [[provider, FAST]])
})

test('only an explicit current preview can take ownership of a DSH override, and undo restores the original', async t => {
  const { controller, document, writes } = await isolated(t, {
    opencodeProfile: { modelOverrides: { [FLASH]: { name: 'External', maxTokens: 100000 } } },
  })
  const target = () => controller.freshTarget(PROVIDER, PIAI)
  // Keep the unprotected reasoning field unchanged in this ownership test.
  delete controller.store.data.checks[PROVIDER].catalog[0].reasoningEfforts
  const live = () => document[PIAI].providers[PROVIDER].modelOverrides[FLASH]
  const preview = async () => {
    const { provider, id, fingerprint, routeKey, revision, reviewRevision } =
      (await controller.view()).review.models.find((r) => r.id === FLASH)
    return { provider, id, fingerprint, routeKey, revision, reviewRevision }
  }
  const identity = await preview()
  const changes = { name: { mode: 'follow', value: CHECK.catalog[0].name, candidateSource: 'official' } }
  await controller.syncInheritedMetadata(await target())
  assert.equal(writes.length, 0)
  await assert.rejects(controller.overrideField({ ...identity, routeKey: undefined, changes }), /手动设置/)
  await assert.rejects(controller.overrideField({ ...identity, fingerprint: 'stale', changes }), /重新预览/)
  await controller.overrideField({ ...identity, changes })
  assert.equal(live().name, CHECK.catalog[0].name)
  await controller.store.load()
  controller.store.data.checks[PROVIDER].catalog[0].name = 'Fresh'
  await controller.syncInheritedMetadata(await target())
  assert.equal(live().name, 'Fresh')
  assert.equal(controller.adoptionView().overrides[0].originalValue, 'External')
  await assert.rejects(controller.revertOverride({ ...identity, field: 'name' }), /刷新/)
  await controller.revertOverride({ ...await preview(), field: 'name' })
  assert.deepEqual(live(), { name: 'External', maxTokens: 100000 })
  await controller.syncInheritedMetadata(await target())
  assert.deepEqual(live(), { name: 'External', maxTokens: 100000 })
})

test('explicit keep takes ownership without rewriting the current DSH setting', async t => {
  const { controller, document, writes } = await isolated(t, {
    opencodeProfile: { modelOverrides: { [FLASH]: { reasoningEfforts: false, input: ['image'] } } },
  })
  const row = (await controller.view()).review.models.find((r) => r.id === FLASH)
  await controller.overrideField({ ...row, changes: { reasoningEfforts: { mode: 'keep', value: false } } })
  assert.equal(writes.length, 0)
  assert.equal(controller.adoptionView().overrides[0].originalValue, false)
  await controller.revertOverride({ provider: PROVIDER, id: FLASH, field: 'reasoningEfforts' })
  assert.equal(writes.length, 0)
  assert.deepEqual(document[PIAI].providers[PROVIDER].modelOverrides[FLASH], { reasoningEfforts: false, input: ['image'] })
})

test('externally deleted override stays deleted across reconcile and repeat sync', async t => {
  const { controller, document, writes } = await isolated(t)
  const sync = async () => controller.syncInheritedMetadata(await controller.freshTarget(PROVIDER, PIAI))
  await sync()
  assert.equal(writes.length, 1)
  delete document[PIAI].providers[PROVIDER].modelOverrides[FLASH].name
  await sync()
  await controller.reconcileAdoptions()
  await sync()
  assert.equal(writes.length, 1)
})

test('one-field undo refuses to leave output above context, batch undo restores both', async t => {
  const { controller, document, writes } = await isolated(t)
  const identity = { provider: PROVIDER, id: FLASH }
  await controller.overrideField({ ...identity, changes: {
    contextWindow: { mode: 'manual', value: 1500000 }, maxTokens: { mode: 'manual', value: 1200000 },
  } })
  await assert.rejects(controller.revertOverride({ ...identity, field: 'contextWindow' }), /超过上下文窗口/)
  assert.equal(writes.length, 1)
  assert.equal(controller.adoptionView().overrides.length, 2)
  await controller.revertOverride(identity)
  assert.equal(document[PIAI].providers[PROVIDER].modelOverrides, undefined)
})

test('schedule skips conflicting limits but still updates unprotected names on inherited and temporary routes', async t => {
  const { controller, document } = await isolated(t)
  const { adopted } = await controller.adoptModel({ ...candidate, changes: {
    maxTokens: { mode: 'manual', value: 50000 },
  } })
  await controller.overrideField({ provider: PROVIDER, id: FLASH, changes: {
    contextWindow: { mode: 'follow', value: 1000000, candidateSource: 'official' },
  } })
  const check = controller.store.data.checks[PROVIDER]
  check.catalog.forEach((m) => { m.contextWindow = 35000; m.name += ' Next' })
  check.reviewFacts = Object.fromEntries(check.catalog.map((m) => [m.id, { contextWindow: m.contextWindow }]))
  const target = await controller.freshTarget(PROVIDER, PIAI)
  await controller.syncInheritedMetadata(target)
  await controller.syncAdoptedMetadata(controller.store.data.adoptions.providers, target)
  const inherited = document[PIAI].providers[PROVIDER].modelOverrides[FLASH]
  const temporary = document[PIAI].providers[adopted.provider].models[0]
  assert.equal(inherited.contextWindow, 1000000)
  assert.equal(temporary.contextWindow, 1000000)
  assert.equal(inherited.name, check.catalog[0].name)
  assert.equal(temporary.name, check.catalog[1].name)
})

test('protocol-only edits ignore stale top-level fields and retain manual and follow decisions', async t => {
  const { controller, document } = await isolated(t)
  const { adopted } = await controller.adoptModel({ ...candidate, changes: {
    maxTokens: { mode: 'manual', value: 57000 },
  } })
  const identity = { ...candidate, existingProvider: adopted.provider }
  const before = structuredClone(controller.adoptionView().providers[0].decisions)
  await controller.adoptModel({ ...identity, name: 'Do not write', maxTokens: 10,
    input: ['image'], changes: {}, api: 'openai-responses' })
  assert.deepEqual(controller.adoptionView().providers[0].decisions, before)
  const saved = document[PIAI].providers[adopted.provider]
  assert.equal(saved.api, 'openai-responses')
  assert.deepEqual(saved.models, [adopted.model])
  await controller.adoptModel({ ...identity, name: 'Unselected', changes: { maxTokens: { value: 30000, mode: 'manual' } } })
  const detail = controller.store.data.reviewHistory.filter((event) => event.type === 'field')
  assert.equal(detail.length, 1)
  assert.equal(detail[0].field, 'maxTokens')
  assert.equal(detail[0].from, 57000)
  assert.equal(detail[0].to, 30000)
})

test('scope changes block scheduled writes and stale evidence cannot downgrade follow', async t => {
  const { controller, document, revisions, writes } = await isolated(t)
  await assert.rejects(controller.overrideField({ provider: PROVIDER, id: FLASH, changes: {
    name: { mode: 'follow', value: NATIVE_FLASH.name, candidateSource: 'host' },
  } }), /候选/)
  const { adopted } = await controller.adoptModel({ ...candidate, changes: {} })
  const target = await controller.freshTarget(PROVIDER, PIAI)
  await controller.syncInheritedMetadata(target)
  const applied = writes.length
  document[PIAI].providers[PROVIDER].baseURL = 'https://opencode.ai/different/v1'
  revisions[PIAI]++
  controller.store.data.checks[PROVIDER].catalog.forEach((m) => { m.name += ' Other' })
  await assert.rejects(controller.syncAdoptedMetadata(controller.store.data.adoptions.providers, target), /路由或上游目录已变化/)
  const newTarget = await controller.freshTarget(PROVIDER, PIAI)
  await controller.syncInheritedMetadata(newTarget)
  await controller.syncAdoptedMetadata(controller.store.data.adoptions.providers, newTarget)
  assert.equal(writes.length, applied)
  assert.deepEqual(document[PIAI].providers[adopted.provider].models[0], adopted.model)
})

test('a replacement during readback cannot be rolled back as if the plugin owned it', async t => {
  const { controller, document, settings, revisions, writes } = await isolated(t)
  const mutate = settings.mutate
  const provider = deriveProviderId(PROVIDER, FAST)
  settings.mutate = async (...args) => {
    await mutate(...args)
    document[PIAI].providers[provider] = { displayName: 'External replacement' }
    revisions[PIAI]++
  }
  await assert.rejects(controller.adoptModel(candidate), /未能安全恢复/)
  assert.equal(writes.length, 1)
  assert.equal(document[PIAI].providers[provider].displayName, 'External replacement')
  assert.deepEqual(controller.adoptionView().providers, [])
})

test('mixed protocol candidates use declared wire protocol and same-origin chat endpoints', () => {
  const target = { provider: PROVIDER, baseURL: 'https://opencode.ai/inference/go/v1' }
  const url = 'https://opencode.ai/inference/go/anthropic'
  const nativeModels = [NATIVE_FLASH, { id: 'claude-old', api: 'anthropic-messages', baseUrl: url }]
  const suggest = (model) => suggestionForCandidate({ target, nativeModels, model, check: CHECK })
  assert.equal(suggest({ id: FAST }).baseURL, BASE_URL)
  assert.equal(suggest({ id: 'unrelated', api: 'anthropic-messages' }).baseURL, url)
  assert.equal(suggest({ id: 'unrelated', baseURL: url }).api, 'anthropic-messages')
  assert.equal(suggest({ id: 'other', baseURL: url, api: 'anthropic-messages' }).api, 'anthropic-messages')
  assert.equal(suggest({ id: 'claude-next' }).api, 'anthropic-messages')
})

test('probe binds the installed and temporary identities to the exact review evidence', async t => {
  const { controller, probes } = await isolated(t)
  const preview = async (provider) => {
    const { id, revision, reviewRevision, fingerprint, routeKey } =
      (await controller.view()).review.models.find((r) => r.provider === provider && r.installed)
    return { provider, id, revision, reviewRevision, fingerprint, routeKey }
  }
  const native = await preview(PROVIDER)
  await controller.probeModel(native)
  assert.equal(probes[0].compat.maxTokensField, 'max_tokens')
  const { adopted } = await controller.adoptModel(candidate)
  await assert.rejects(controller.probeModel(native), /刷新/)
  const alias = await preview(adopted.provider)
  await controller.probeModel(alias)
  assert.equal(probes[1].baseURL, BASE_URL)
  controller.store.data.checks[PROVIDER].catalog[1].name = 'Subsequent change'
  await assert.rejects(controller.probeModel(alias), /重新预览/)
  assert.equal(probes.length, 2)
})

test('protocol changes affect the temporary route only and leave its stored headers and key reference untouched', async t => {
  const headers = { 'x-secret': 'NEVER-RETURN-THIS' }
  const { controller, document, writes } = await isolated(t, { opencodeProfile: { headers } })
  const { adopted } = await controller.adoptModel({ ...candidate, changes: {} })
  const source = structuredClone(document[PIAI].providers[PROVIDER])
  const update = { ...candidate, existingProvider: adopted.provider, api: 'anthropic-messages',
    baseURL: 'https://opencode.ai/inference/go/anthropic', changes: { name: { value: 'Renamed', mode: 'manual' } } }
  await controller.adoptModel(update)
  const saved = document[PIAI].providers[adopted.provider]
  assert.deepEqual(writes.at(-1).ops.map((op) => op.path.at(-1)).sort(), ['api', 'baseURL', 'compat', 'models'])
  assert.equal(saved.compat, undefined)
  assert.equal(saved.api, 'anthropic-messages')
  assert.deepEqual(saved.headers, headers)
  assert.deepEqual(document[PIAI].providers[PROVIDER], source)
  assert.equal(saved.apiKeyEnv, 'OPENCODE_GO_API_KEY')
  assert.doesNotMatch(JSON.stringify(controller.adoptionView()), /NEVER-RETURN-THIS/)
  await assert.rejects(controller.retireAdoption({ provider: adopted.provider, revision: 1 }), /刷新/)
  await assert.rejects(controller.retireAdoption({ provider: adopted.provider, id: 'replacement' }), /刷新/)
})

test('generic remove and restore cannot orphan a temporary route', async t => {
  const { controller, document, writes } = await isolated(t)
  const { adopted: { provider } } = await controller.adoptModel(candidate)
  await assert.rejects(controller.remove({ provider, id: FAST }), /临时/)
  await assert.rejects(controller.restore({ provider }), /临时/)
  assert.equal(document[PIAI].providers[provider].models[0].id, FAST)
  assert.equal(writes.length, 1)
  await controller.retireAdoption({ provider })
  assert.equal(document[PIAI].providers[provider], undefined)
})

test('a replacement route with the same provider, id and value is not touched by undo', async t => {
  const { controller, document, revisions, writes } = await isolated(t)
  await controller.overrideField({ provider: PROVIDER, id: FLASH, field: 'name', value: 'Temporary' })
  await controller.store.load()
  document[PIAI].providers[PROVIDER].baseURL = 'https://opencode.ai/changed/v1'
  revisions[PIAI]++
  const result = await controller.revertOverride({ provider: PROVIDER, id: FLASH })
  assert.deepEqual(result.retained, ['name'])
  assert.equal(document[PIAI].providers[PROVIDER].modelOverrides[FLASH].name, 'Temporary')
  assert.equal(writes.length, 1)
})

test('legacy 4.1.1 custom providers retain ownership without copying credentials into the new ledger', async t => {
  const headers = { 'x-custom-header': 'legacy-secret' }
  const { controller, document } = await isolated(t, { opencodeProfile: { headers } })
  const { adopted: { provider } } = await controller.adoptModel(candidate)
  const row = document[PIAI].providers[provider]
  row.baseURL += '/'
  const { model, fields, createdAt } = controller.store.data.adoptions.providers[provider]
  const legacy = { sourceProvider: PROVIDER, modelId: FAST, model, fields, createdAt, apiKeyEnv: row.apiKeyEnv,
    api: row.api, compat: row.compat, headers, baseURL: row.baseURL }
  controller.store.data.adoptions = normalizeAdoptions({ providers: { [provider]: legacy } })
  assert.doesNotMatch(JSON.stringify(controller.store.data.adoptions), /legacy-secret/)
  const displayed = (await controller.view()).review.models.find((model) => model.provider === provider)
  assert.equal(displayed.fields.name.locked, true)
  await controller.adoptModel({ ...candidate, existingProvider: provider, changes: { name: { value: 'Edited', mode: 'manual' } } })
  assert.equal(document[PIAI].providers[provider].models[0].name, 'Edited')
  assert.deepEqual(document[PIAI].providers[provider].headers, headers)
  await controller.retireAdoption({ provider })
  assert.equal(document[PIAI].providers[provider], undefined)
})

test('a candidate protocol or endpoint change invalidates the preview even with identical field values', async t => {
  const { controller, writes } = await isolated(t)
  const preview = async () => {
    const { revision, reviewRevision, routeKey, fingerprint } = (await controller.view()).review.models.find((m) => m.id === FAST)
    return { revision, reviewRevision, routeKey, fingerprint }
  }
  const before = await preview()
  const upstream = controller.store.data.checks[PROVIDER].catalog[1]
  upstream.api = 'anthropic-messages'
  await assert.rejects(controller.adoptModel({ ...candidate, ...before, changes: {} }), /重新预览/)
  const second = await preview()
  upstream.baseURL = 'https://opencode.ai/other'
  await assert.rejects(controller.adoptModel({ ...candidate, ...second, changes: {} }), /重新预览/)
  assert.equal(writes.length, 0)
})

test('boot reconciliation and a concurrent selection save exclude each other', async t => {
  const { controller } = await isolated(t)
  await controller.adoptModel(candidate)
  let resume
  controller.nativeCatalog = async () => new Promise((resolve) => { resume = resolve })
  const running = controller.reconcileAdoptions({ reason: 'boot' })
  assert.equal(controller.busy, 'adopt')
  await assert.rejects(controller.setVisibility([{ provider: PROVIDER, id: FLASH, visible: false }]), { status: 409 })
  resume([NATIVE_FLASH])
  await running
  assert.equal(controller.busy, undefined)
  controller.visibilityBusy = true
  await assert.rejects(controller.reconcileAdoptions({ reason: 'boot' }), { status: 409 })
})

test('a foreign extra property added during readback prevents claiming or deleting the row', async t => {
  const { controller, document, settings, revisions, writes } = await isolated(t)
  const mutate = settings.mutate
  const provider = deriveProviderId(PROVIDER, FAST)
  settings.mutate = async (...args) => {
    await mutate(...args)
    document[PIAI].providers[provider].headers = { 'x-user': 'added-by-another-writer' }
    revisions[PIAI]++
  }
  await assert.rejects(controller.adoptModel(candidate), /未能安全恢复/)
  assert.equal(writes.length, 1)
  assert.equal(document[PIAI].providers[provider].headers['x-user'], 'added-by-another-writer')
  assert.deepEqual(controller.adoptionView().providers, [])
})

/** Drive the same host-facing entry points as the timer and the batch action.
 * The route listing is supplied in memory, with no quota or catalog services. */
function mockUpstream(controller, models, complete = true) {
  const calls = { listings: 0, community: 0 }
  controller.list = async () => {
    calls.listings++
    if (models instanceof Error) throw models
    return { api: CHECK.protocol, via: 'test', complete, models: structuredClone(models) }
  }
  controller.refreshModelsDev = async () => { calls.community++ }
  return calls
}

for (const entryPoint of ['applyUpstream', 'runScheduledCheck']) {
  test(entryPoint + ' follows all five official fields on native and temporary models, once per real change', async t => {
    const { controller, document, writes, probes } = await isolated(t)
    const check = controller.store.data.checks[PROVIDER]
    check.reviewFacts = { [FAST]: { input: ['text'] } }
    const { adopted } = await controller.adoptModel({ ...candidate, changes: {} })
    const alias = adopted.provider
    const before = structuredClone(document[PIAI].providers[alias])
    const hidden = structuredClone(controller.visibility())
    const rows = [FLASH, FAST].map((id) => ({
      id, name: id + ' next', contextWindow: 1500000, maxTokens: 720000, input: ['image'],
      reasoningEfforts: false, api: 'openai-completions', baseURL: BASE_URL,
    }))
    const calls = mockUpstream(controller, [...rows, { id: 'not-installed', name: 'Never add automatically' }])
    const first = await controller[entryPoint]()
    assert.deepEqual(first.sync.incomplete, [])
    assert.deepEqual(first.sync.fields, { updated: 10, skipped: 0, locked: 0, promoted: 0, adopted: 0 })
    assert.equal(writes.length, 3)
    assert.equal(writes[1].ops.length, 5)
    for (const op of writes[1].ops) {
      assert.deepEqual(op.path.slice(0, -1), ['providers', PROVIDER, 'modelOverrides', FLASH])
    }
    assert.deepEqual(writes[2].ops.map((op) => op.path), [['providers', alias, 'models']])
    const { api, baseURL, id, ...fields } = rows[0]
    assert.deepEqual(document[PIAI].providers[PROVIDER], {
      apiKeyEnv: 'OPENCODE_GO_API_KEY', modelOverrides: { [FLASH]: fields },
    })
    assert.deepEqual(document[PIAI].providers[alias], { ...before, models: [{ ...fields, id: FAST, name: FAST + ' next' }] })
    await controller.store.load()
    const second = await controller[entryPoint]()
    assert.equal(second.sync.fields.updated, 0)
    assert.equal(writes.length, 3)
    assert.deepEqual(calls, { listings: 2, community: 0 })
    assert.deepEqual(controller.visibility(), hidden)
    assert.equal(probes.length, 0)
  })
}

test('bulk applies partial safe differences, preserving locks, external deletion and legacy temporary fixes', async t => {
  const { controller, document, writes, probes } = await isolated(t, {
    opencodeProfile: { modelOverrides: { [FLASH]: { maxTokens: 400000 } } },
  })
  const key = { provider: PROVIDER, id: FLASH }
  await controller.overrideField({ ...key, changes: {
    name: { mode: 'temporary', value: 'Legacy fix' },
    contextWindow: { mode: 'follow', value: NATIVE_FLASH.contextWindow, candidateSource: 'official' },
    input: { mode: 'once', value: NATIVE_FLASH.input, candidateSource: 'host' },
    reasoningEfforts: { mode: 'manual', value: false },
  } })
  const held = controller.store.data.adoptions.overrides[PROVIDER][FLASH].fields
  delete held.name.mode
  delete held.name.routeIdentity
  const live = document[PIAI].providers[PROVIDER].modelOverrides[FLASH]
  delete live.contextWindow
  const previous = structuredClone(document)
  mockUpstream(controller, [{
    id: FLASH, name: 'Changed', input: ['image'], contextWindow: 900000, maxTokens: 100000,
    reasoningEfforts: { high: 'high' },
  }])
  const { sync } = await controller.applyUpstream()
  assert.equal(sync.updated, 0)
  assert.equal(sync.locked, 5)
  assert.equal(sync.skipped, 0)
  assert.equal(writes.length, 1)
  assert.deepEqual(document, previous)
  assert.equal(probes.length, 0)
})

test('unconfirmed input and community metadata cannot be applied as official, conflicts spare independent fields', async t => {
  const { controller, document, writes } = await isolated(t, {
    opencodeProfile: { modelOverrides: { [FLASH]: { maxTokens: 400000 } } },
  })
  const calls = mockUpstream(controller, [{ id: FLASH, name: 'Official name', contextWindow: 300000, maxTokens: 100000 }])
  const { sync } = await controller.applyUpstream()
  assert.equal(sync.updated, 1)
  assert.equal(sync.locked, 1)
  assert.equal(sync.skipped, 1)
  assert.deepEqual(sync.details[0].skipReasons, [{ reason: '容量限制冲突', count: 1 }])
  assert.equal(calls.community, 0)
  assert.deepEqual(document[PIAI].providers[PROVIDER].modelOverrides[FLASH], { name: 'Official name', maxTokens: 400000 })
  assert.equal(writes.length, 1)
  assert.deepEqual(controller.store.data.checks[PROVIDER].catalog[0].input, NATIVE_FLASH.input)
  assert.equal(controller.store.data.checks[PROVIDER].reviewFacts[FLASH].input, undefined)
})

test('batch rejects stale, failed, incomplete, duplicated and wrong-route listings without changing any model', async t => {
  const { controller, document, writes, probes } = await isolated(t)
  await controller.adoptModel({ ...candidate, changes: {} })
  const before = structuredClone(document)
  const offered = [FLASH, FAST].map((id) => ({ id, name: id + ' changed' }))
  for (const [models, complete] of [
    [new Error('no connection'), true], [offered, false], [[...offered, ...offered], true],
  ]) {
    mockUpstream(controller, models, complete)
    const result = await controller.applyUpstream()
    assert.equal(result.sync.updated, 0)
    assert.equal(result.sync.incomplete.length, 1)
  }
  for (const different of [{ api: 'anthropic-messages' }, { baseURL: 'https://opencode.ai/different' },
    { baseURL: 'https://example.invalid/other' }]) {
    mockUpstream(controller, offered.map((m) => ({ ...m, ...different })))
    const result = await controller.applyUpstream()
    assert.equal(result.sync.updated, 0)
    assert.equal(result.sync.skipped, 2)
    assert.deepEqual(result.sync.details[0].skipReasons, [{ reason: '调用路径或协议不匹配', count: 2 }])
  }
  assert.deepEqual(before, document)
  assert.equal(writes.length, 1)
  assert.equal(probes.length, 0)
})

test('missing or invalid ownership prevents fallback updates, but a never-set temporary field can follow', async t => {
  const { controller, document, writes, probes } = await isolated(t)
  const { reasoningEfforts, ...draft } = manual
  const { adopted } = await controller.adoptModel({ ...draft, changes: {} })
  const row = () => document[PIAI].providers[adopted.provider].models[0]
  const snapshot = structuredClone(row())
  mockUpstream(controller, [{ id: draft.id, name: 'New manual name', reasoningEfforts: { high: 'high' } }])
  const applied = await controller.applyUpstream()
  assert.equal(applied.sync.updated, 1)
  assert.equal(applied.sync.locked, 1)
  assert.deepEqual(row(), { ...snapshot, reasoningEfforts: { high: 'high' } })
  row().name = 'External'
  mockUpstream(controller, [{ id: draft.id, name: 'Other', reasoningEfforts: false }])
  const blocked = await controller.applyUpstream()
  assert.equal(blocked.sync.updated, 0)
  assert.equal(blocked.sync.locked, 2)
  assert.equal(row().name, 'External')
  assert.deepEqual(row().reasoningEfforts, { high: 'high' })
  assert.equal(writes.length, 2)
  assert.equal(probes.length, 0)
})

test('a fresh user check stays read-only, even if the caller supplies a spoofed schedule reason', async t => {
  const { controller, document, writes } = await isolated(t)
  const before = structuredClone(document)
  mockUpstream(controller, [{ id: FLASH, name: 'Changed', input: ['image'] }])
  const result = await controller.check({ reason: 'schedule', applyUpdates: true })
  assert.equal(result.sync.updated, 0)
  assert.deepEqual(document, before)
  assert.equal(writes.length, 0)
})

test('cancelled or superseded upstream evidence cannot write after taking a snapshot', async t => {
  for (const mode of ['abort', 'replace']) {
    const { controller, document, writes } = await isolated(t)
    const before = structuredClone(document)
    mockUpstream(controller, [{ id: FLASH, name: 'Changed' }])
    const ctrl = new AbortController()
    const backup = controller.store.snapshot.bind(controller.store)
    controller.store.snapshot = async (...args) => {
      const result = await backup(...args)
      if (mode === 'abort') ctrl.abort()
      else controller.store.data.checks[PROVIDER] = structuredClone(CHECK)
      return result
    }
    const task = controller.applyUpstream({ signal: ctrl.signal })
    if (mode === 'abort') await assert.rejects(task, { name: 'AbortError' })
    else assert.equal((await task).sync.incomplete.length, 1)
    assert.equal(writes.length, 0)
    assert.deepEqual(document, before)
  }
})

test('whole-list comparison tolerates only known RC4 defaults and preserves authored values and order', async t => {
  const { controller } = await isolated(t)
  const authored = [{ id: FLASH }, { id: FAST, input: ['image'], reasoningEfforts: false, compat: { supportsStore: false } }]
  const effective = [
    { ...authored[0], input: [], compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} } },
    { ...authored[1], compat: { ...authored[1].compat, chatTemplateKwargs: {}, chatTemplateArgs: {} } },
  ]
  const original = structuredClone(effective)
  assert.equal(controller.sameModelEntries(authored, effective, 'pi-ai'), true)
  assert.deepEqual(effective, original)
  assert.equal(controller.sameModelEntries(authored, effective.toReversed(), 'pi-ai'), false)
  assert.equal(controller.sameModelEntries(authored, effective.slice(0, 1), 'pi-ai'), false)
  assert.equal(controller.sameModelEntries(authored, effective, 'deepseek'), false)
  for (const unexpected of [
    { compat: { chatTemplateArgs: { enable_thinking: false } } }, { compat: { unsupported: {} } },
    { headers: {} }, { reasoningEfforts: [] }, { reasoningEfforts: false }, { input: ['text'] },
    { name: 'User' }, { maxTokens: 4096 }, { extra: null },
  ]) {
    assert.equal(controller.sameModelEntries([{ id: FLASH }], [{ id: FLASH, ...unexpected }], 'pi-ai'), false)
  }
  const deepseek = [{ id: FLASH, inputModalities: ['text'] }]
  assert.equal(controller.sameModelEntries([{ id: FLASH }], deepseek, 'deepseek'), true)
  assert.equal(controller.sameModelEntries([{ id: FLASH }], deepseek, 'pi-ai'), false)
  assert.equal(controller.sameModelEntries([{ id: FLASH, inputModalities: ['image'] }], deepseek, 'deepseek'), false)
  assert.equal(controller.sameModelEntries([{ id: FLASH }], [{ id: FLASH, inputModalities: ['text', 'image'] }], 'deepseek'), false)
})

async function layeredRoute(t, authored, effective) {
  const fixture = await isolated(t, { opencodeProfile: { models: effective, baseURL: BASE_URL, api: 'openai-completions' } })
  const { controller, settings } = fixture
  const describe = settings.describe
  settings.describe = () => describe().map((section) => ({
    ...section,
    user: { providers: { [PROVIDER]: authored ? { models: structuredClone(authored) } : {} } },
  }))
  mockUpstream(controller, [{ id: FLASH, name: 'Updated' }])
  return fixture
}

test('bulk skips whole-list writes when another layer supplies a field, a model, or the entire list', async t => {
  const stated = [{ id: FLASH }]
  for (const [authored, effective] of [
    [stated, [{ id: FLASH, maxTokens: 10000 }]],
    [stated, [{ id: FLASH }, { id: FAST, name: 'Independent model' }]],
    [stated, [{ id: FLASH, reasoningEfforts: false }]],
    [undefined, [{ id: FLASH }]],
    [stated, [{ id: FLASH }, { id: FLASH, name: 'Duplicate' }]],
  ]) {
    const { controller, writes, document } = await layeredRoute(t, authored, effective)
    const before = structuredClone(document)
    const { sync } = await controller.applyUpstream()
    assert.equal(sync.updated, 0)
    assert.equal(sync.incomplete.length, 1)
    assert.equal(writes.length, 0)
    assert.deepEqual(document, before)
    assert.equal(controller.store.data.metadata?.records?.[PROVIDER]?.[FLASH]?.fields?.name, undefined)
  }
})

test('bulk accepts schema defaults without writing them back into the authored layer', async t => {
  const { controller, writes } = await layeredRoute(t, [{ id: FLASH }], [
    { id: FLASH, input: [], compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} } },
  ])
  const { sync } = await controller.runScheduledCheck({ provider: PROVIDER })
  assert.deepEqual(sync.incomplete, [])
  assert.equal(sync.updated, 1)
  assert.deepEqual(writes[0].ops[0].value, [{ id: FLASH, name: 'Updated' }])
})

test('explicit metadata edits also refuse a layered model list instead of dropping outside values', async t => {
  const { controller, writes, document } = await layeredRoute(t, [{ id: FLASH }], [
    { id: FLASH, maxTokens: 10000 }, { id: FAST, name: 'Independent model' },
  ])
  const before = structuredClone(document)
  const preview = (await controller.view()).review.models.find((entry) => entry.id === FLASH)
  await assert.rejects(controller.saveReview({ ...preview, changes: {
    name: { value: 'Explicit edit', mode: 'manual' },
  } }), /生效配置/)
  assert.equal(writes.length, 0)
  assert.deepEqual(document, before)
})

test('layered edits protect whole temporary models, including a foreign compat switch', async t => {
  const { controller, settings, document, writes } = await isolated(t)
  const { adopted } = await controller.adoptModel({ ...candidate, changes: {} })
  const user = structuredClone(document[PIAI])
  const describe = settings.describe
  settings.describe = () => describe().map((section) => ({ ...section, user }))
  const live = document[PIAI].providers[adopted.provider].models[0]
  live.compat = { supportsStore: true }
  const before = structuredClone(document)
  mockUpstream(controller, [{ id: FAST, name: 'Different name' }])
  const { sync } = await controller.applyUpstream()
  assert.equal(sync.updated, 0)
  assert.equal(sync.locked, 1)
  assert.equal(writes.length, 1)
  assert.deepEqual(document, before)
})

test('an inherited override deleted in the user layer remains protected when an overlay supplies the same value', async t => {
  const { controller, settings, document, writes } = await isolated(t)
  mockUpstream(controller, [{ id: FLASH, name: 'Current' }])
  await controller.applyUpstream()
  const user = structuredClone(document[PIAI])
  delete user.providers[PROVIDER].modelOverrides[FLASH].name
  const describe = settings.describe
  settings.describe = () => describe().map((section) => ({ ...section, user }))
  mockUpstream(controller, [{ id: FLASH, name: 'New name' }])
  const { sync } = await controller.runScheduledCheck({ provider: PROVIDER })
  assert.equal(sync.updated, 0)
  assert.equal(sync.locked, 1)
  assert.equal(writes.length, 1)
  assert.equal(document[PIAI].providers[PROVIDER].modelOverrides[FLASH].name, 'Current')
})

test('a failed temporary update still reports other committed changes accurately and never echoes host details', async t => {
  const { controller, document, settings, probes } = await isolated(t)
  const other = FAST + '-alternate'
  controller.store.data.checks[PROVIDER].catalog.push({ ...CHECK.catalog[1], id: other })
  const one = await controller.adoptModel({ ...candidate, changes: {} })
  const two = await controller.adoptModel({ ...candidate, id: other, changes: {} })
  const before = structuredClone(controller.visibility())
  const mutate = settings.mutate
  settings.mutate = async (ns, ops, revision) => {
    if (ops.some(({ path }) => path[1] === one.adopted.provider)) throw new Error('private-provider-message')
    return mutate(ns, ops, revision)
  }
  mockUpstream(controller, [{ id: FAST, name: 'First name' }, { id: other, name: 'Second name' }])
  const { sync } = await controller.applyUpstream()
  assert.equal(sync.updated, 1)
  assert.equal(sync.details[0].updated, 1)
  assert.equal(sync.details[0].status, 'error')
  assert.equal(sync.incomplete.length, 1)
  assert.doesNotMatch(JSON.stringify(sync), /private-provider-message/)
  assert.deepEqual(document[PIAI].providers[one.adopted.provider].models, [one.adopted.model])
  assert.equal(document[PIAI].providers[two.adopted.provider].models[0].name, 'Second name')
  assert.deepEqual(controller.visibility(), before)
  assert.equal(probes.length, 0)
})

test('an unrelated fallback catalog cannot edit inherited or temporary models via their shared IDs', async t => {
  const { controller, document, writes } = await isolated(t)
  const { adopted } = await controller.adoptModel({ ...candidate, changes: {} })
  const before = structuredClone(document)
  assert.equal(before[PIAI].providers[adopted.provider].api, 'openai-completions')
  controller.list = async () => ({
    api: 'anthropic-messages', complete: true,
    models: [FLASH, FAST].map(id => ({ id, name: 'New name on a different protocol', maxTokens: 77777 })),
  })
  for (const method of ['applyUpstream', 'runScheduledCheck']) {
    const { sync } = await controller[method]()
    assert.equal(sync.updated, 0)
    assert.equal(sync.skipped, 4)
    assert.deepEqual(sync.details[0].skipReasons, [{ reason: '调用路径或协议不匹配', count: 4 }])
    assert.deepEqual(document, before)
    assert.equal(writes.length, 1, 'the only write was the initial manual adoption')
  }
})
