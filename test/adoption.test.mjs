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
  hasMeaningfulValue, meaningfulFields, normalizeAdoptions, suggestionForCandidate, uniqueProviderId,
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
  })
  await controller.store.load()
  controller.store.data.checks['opencode-go'] = structuredClone(CHECK)
  controller.store.data.ladder['opencode-go'] = 'openai-completions'
  await controller.store.save()
  return { ...fake, controller, dir, probes }
}

test('adoption helpers derive deterministic ids, sibling compat and validated provider rows', () => {
  assert.equal(hasMeaningfulValue(undefined), false)
  assert.equal(hasMeaningfulValue(null), false)
  assert.equal(hasMeaningfulValue(''), false)
  assert.equal(hasMeaningfulValue([]), false)
  assert.equal(hasMeaningfulValue({ chatTemplateKwargs: {}, chatTemplateArgs: {} }), false)
  assert.equal(hasMeaningfulValue({ name: 'X' }), true)
  assert.equal(hasMeaningfulValue(['text']), true)
  assert.equal(hasMeaningfulValue(0), true)
  assert.deepEqual(meaningfulFields({
    name: 'X', input: [], compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} }, maxTokens: 10,
  }), { name: 'X', maxTokens: 10 })
  assert.equal(deriveProviderId('opencode-go', FAST), 'opencode-go-adopted-deepseek-v4-1-flash-fast')
  assert.equal(uniqueProviderId('a', []), 'a')
  assert.equal(uniqueProviderId('a', ['a']), 'a-2')
  assert.equal(uniqueProviderId('a', ['a', 'a-2']), 'a-3')
  const sibling = findCompatSibling([NATIVE_FLASH, { id: 'unrelated', api: 'openai-completions' }], FAST)
  assert.equal(sibling.id, FLASH)
  assert.deepEqual(sibling.compat, COMPAT)
  assert.deepEqual(buildAdoptedModelEntry({
    id: FAST, name: 'Fast', contextWindow: 1000, maxTokens: 100, input: ['text', 'audio', 'image'],
    reasoningEfforts: { low: 'low', bogus: 'x' },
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
  assert.deepEqual(probeBody('openai-completions', FAST), { model: FAST, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8, stream: false })
  assert.deepEqual(probeBody('openai-responses', FAST), { model: FAST, input: 'ping', max_output_tokens: 8 })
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
      response.end(JSON.stringify({ ok: true }))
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

test('adoptModel probes first and writes an isolated custom provider with provenance', async () => {
  const { controller, document, writes, dir, probes } = await controllerFor()
  try {
    controller.store.data.hiddenModels = [['opencode-go-adopted-deepseek-v4-1-flash-fast', FAST]]
    const result = await controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions' })
    assert.equal(result.probe.ok, true)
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
    assert.equal(controller.visibility().some((pair) => pair[0] === result.adopted.provider && pair[1] === FAST), false)
    const snapshot = JSON.parse(await readFile(result.snapshot, 'utf8'))
    assert.equal(snapshot.label, `before-adopt-${result.adopted.provider}`)
    const view = await controller.view()
    assert.equal(view.adoptions.providers.length, 1)
    assert.equal(view.providers.find((p) => p.provider === result.adopted.provider).adopted.status, 'active')
    assert.equal(view.hidden.some((pair) => pair[0] === result.adopted.provider && pair[1] === FAST), false)
    // Re-adopting the same model is refused rather than creating a duplicate.
    await assert.rejects(() => controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions' }), /已临时接入/)
    // Checks skip plugin-owned temporary providers so they never propose the whole upstream list.
    controller.list = async () => { throw new Error('should not check derived provider') }
    controller.nativeCatalog = async (provider) => provider === 'opencode-go-adopted-deepseek-v4-1-flash-fast' ? [] : [structuredClone(NATIVE_FLASH)]
    const checked = await controller.check({ provider: result.adopted.provider }).catch((error) => error)
    assert.match(String(checked), /not configured|no provider|check/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('adoptModel refuses on failed probe or unsafe inputs without writing settings', async () => {
  const failed = await controllerFor({ probeResult: { ok: false, status: 401, error: 'HTTP 401 unauthorized' } })
  try {
    await assert.rejects(() => failed.controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions' }), /探活失败/)
    assert.equal(failed.writes.length, 0)
    assert.deepEqual(failed.document[PIAI].providers['opencode-go'], { apiKeyEnv: 'OPENCODE_GO_API_KEY' })
    assert.deepEqual(failed.controller.store.data.adoptions.providers, {})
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
    assert.deepEqual(writes.at(-1).ops, [{ op: 'unset', path: ['providers', 'opencode-go', 'modelOverrides', FLASH, 'name'] }])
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

test('schema-default empty override values do not block writes or cleanup', async () => {
  const { controller, document, writes, dir } = await controllerFor({
    opencodeProfile: {
      modelOverrides: {
        [FLASH]: {
          name: '',
          input: [],
          compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} },
        },
      },
    },
  })
  try {
    const result = await controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'name', value: 'DeepSeek V4.1 Flash 1214' })
    assert.equal(result.value, 'DeepSeek V4.1 Flash 1214')
    document[PIAI].providers['opencode-go'].modelOverrides[FLASH].input = []
    document[PIAI].providers['opencode-go'].modelOverrides[FLASH].compat = { chatTemplateKwargs: {}, chatTemplateArgs: {} }
    const before = writes.length
    await controller.revertOverride({ provider: 'opencode-go', id: FLASH })
    assert.equal(writes.length, before + 1)
    assert.deepEqual(writes.at(-1).ops, [{ op: 'unset', path: ['providers', 'opencode-go', 'modelOverrides'] }])
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('overrideField treats a schema-default empty models array as inherited', async () => {
  const { controller, document, dir } = await controllerFor({ opencodeProfile: { models: [] } })
  try {
    const result = await controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'name', value: 'DeepSeek V4.1 Flash 1214' })
    assert.equal(result.value, 'DeepSeek V4.1 Flash 1214')
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides[FLASH].name, 'DeepSeek V4.1 Flash 1214')
    assert.deepEqual(document[PIAI].providers['opencode-go'].models, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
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

test('revertOverride unsets the highest emptied override layer and keeps other overrides', async () => {
  const { controller, document, writes, dir } = await controllerFor()
  try {
    await controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'name', value: 'DeepSeek V4.1 Flash 1214' })
    const before = writes.length
    await controller.revertOverride({ provider: 'opencode-go', id: FLASH })
    assert.equal(writes.length, before + 1)
    assert.deepEqual(writes.at(-1).ops, [{ op: 'unset', path: ['providers', 'opencode-go', 'modelOverrides'] }])
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides, undefined)
    // With another model's override remaining, only the emptied model id is unset.
    await controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'name', value: 'DeepSeek V4.1 Flash 1214' })
    document[PIAI].providers['opencode-go'].modelOverrides.other = { name: 'Other' }
    const another = writes.length
    await controller.revertOverride({ provider: 'opencode-go', id: FLASH, field: 'name' })
    assert.equal(writes.length, another + 1)
    assert.deepEqual(writes.at(-1).ops, [{ op: 'unset', path: ['providers', 'opencode-go', 'modelOverrides', FLASH] }])
    assert.deepEqual(document[PIAI].providers['opencode-go'].modelOverrides, { other: { name: 'Other' } })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('temporary provider becomes a hidden compatibility alias when official support arrives, then retires', async () => {
  const { controller, document, dir } = await controllerFor()
  try {
    const { adopted } = await controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions' })
    const providerId = adopted.provider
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

test('override reconciliation restores the provider ledger slice when settings conflict', async () => {
  const { controller, document, settings, dir } = await controllerFor()
  try {
    await controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'name', value: 'DeepSeek V4.1 Flash 1214' })
    controller.nativeCatalog = async () => [{ ...structuredClone(NATIVE_FLASH), name: 'DeepSeek V4.1 Flash 1214' }]
    const original = settings.mutate
    let failed = false
    settings.mutate = async (ns, ops, revision) => {
      if (!failed && ops.some((op) => op.path.includes('modelOverrides'))) {
        failed = true
        throw Object.assign(new Error('conflict'), { name: 'SettingsConflictError' })
      }
      return original(ns, ops, revision)
    }
    await controller.reconcileAdoptions({ reason: 'test' })
    assert.equal(failed, true)
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides[FLASH].name, 'DeepSeek V4.1 Flash 1214')
    const own = controller.store.data.adoptions.overrides['opencode-go'][FLASH].fields.name
    assert.equal(own.value, 'DeepSeek V4.1 Flash 1214')
    assert.equal(own.baseValue, 'DeepSeek V4.1 Flash 1017')
    // A later reconcile retries once the conflict clears.
    settings.mutate = original
    const retried = await controller.reconcileAdoptions({ reason: 'test' })
    assert.equal(retried.retiredOverrides, 1)
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides, undefined)
    assert.equal(controller.store.data.adoptions.overrides['opencode-go'], undefined)
    assert.deepEqual(controller.store.data.adoptions.overrides, {})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('reconcile clears the ledger and hidden pair when the temporary provider row disappeared', async () => {
  const { controller, document, dir } = await controllerFor()
  try {
    const { adopted } = await controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions' })
    const providerId = adopted.provider
    controller.store.data.hiddenModels = [[providerId, FAST]]
    delete document[PIAI].providers[providerId]
    await controller.reconcileAdoptions({ reason: 'test' })
    assert.equal(controller.store.data.adoptions.providers[providerId], undefined)
    assert.equal(controller.visibility().some((pair) => pair[0] === providerId), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('boot reconciles stale temporary overrides before the self-check', async () => {
  const { controller, document, dir } = await controllerFor()
  try {
    await controller.overrideField({ provider: 'opencode-go', id: FLASH, field: 'name', value: 'DeepSeek V4.1 Flash 1214' })
    controller.nativeCatalog = async () => [{ ...structuredClone(NATIVE_FLASH), name: 'DeepSeek V4.1 Flash 1214' }]
    await controller.start()
    assert.equal(document[PIAI].providers['opencode-go'].modelOverrides, undefined)
    assert.equal(controller.store.data.adoptions.overrides['opencode-go'], undefined)
    assert.equal(typeof controller.store.data.selfCheck, 'object')
  } finally {
    await controller.dispose().catch(() => {})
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
    assert.equal(probes.length, 1)
    assert.deepEqual(probes[0].headers, { 'x-custom-header': 'route-value' })
    assert.equal(controller.store.data.adoptions.providers[adopted.provider].headers?.['x-custom-header'], 'route-value')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('adopt input validation rejects capacities, non-text input and prototype keys', async () => {
  assert.throws(() => buildAdoptedModelEntry({ id: 'x', contextWindow: 100, maxTokens: 101 }), /最大输出不能超过上下文窗口/)
  assert.throws(() => buildAdoptedModelEntry({ id: 'x', contextWindow: 100, maxTokens: 10, input: ['image'] }), /必须包含 text/)
  const { controller, dir, writes } = await controllerFor()
  try {
    await assert.rejects(
      () => controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions', contextWindow: 1000, maxTokens: 5000 }),
      /最大输出不能超过上下文窗口/,
    )
    await assert.rejects(
      () => controller.adoptModel({ provider: 'opencode-go', id: FAST, api: 'openai-completions', input: ['image'] }),
      /必须包含 text/,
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
    response.end(JSON.stringify({ choices: [] }))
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
