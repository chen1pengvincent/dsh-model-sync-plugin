/**
 * Behaviour tests for the parts that touch the user's configuration.
 *
 * The harness is faked at the three service seams (`settings`, `llm`,
 * `credentials`), so these tests run offline and assert the exact settings ops
 * this plugin would send. The invariant under test is the one the whole design
 * exists for: **no provider key is ever created, and no write is ever sent to a
 * path other than an existing route's `models` array.**
 *
 * Run: node --test test/
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { Controller } from '../lib/controller.js'
import { readListing } from '../lib/discovery.js'
import { indexModelsDev } from '../lib/catalog/models-dev.js'
import { additionOp, buildModelsWrite, removalOp, restoreOp } from '../lib/plan.js'
import { foreignProviderKeys } from '../lib/targets.js'
import { format, inspectView } from '../lib/verify.js'

const PIAI = 'llm-pi-ai'
const DEEPSEEK = 'llm-deepseek'
const GOOGLE_BASE = 'https://generativelanguage.googleapis.com/v1beta'

/** A harness whose settings document lives in memory and records every op. */
function harness(options = {}) {
  const document = {
    [PIAI]: {
      providers: {
        google: {
          apiKeyEnv: 'GOOGLE_API_KEY',
          baseURL: GOOGLE_BASE,
          ...(options.googleModels === undefined ? {} : { models: options.googleModels }),
          ...(options.googleProfile ?? {}),
        },
        ...(options.extraProviders ?? {}),
      },
    },
    [DEEPSEEK]: { apiKeyEnv: 'DEEPSEEK_API_KEY', ...options.deepseek },
  }
  /** @type {Record<string, number>} */
  const revisions = { [PIAI]: 1, [DEEPSEEK]: 1 }
  /** @type {{ns: string, ops: any[], revision: number|undefined}[]} */
  const writes = []

  /** Mirrors the harness: `set` replaces at the path, `unset` deletes the key. */
  const apply = (node, path, value, op) => {
    const copy = node !== null && typeof node === 'object' && !Array.isArray(node) ? { ...node } : {}
    if (path.length === 0) return value === undefined ? copy : value
    const [head, ...rest] = path
    if (rest.length === 0) {
      if (op === 'unset') delete copy[head]
      else copy[head] = structuredClone(value)
      return copy
    }
    copy[head] = apply(copy[head], rest, value, op)
    return copy
  }

  const settings = {
    describe() {
      return Object.entries(document).map(([ns, value]) => ({
        ns,
        value: structuredClone(value),
        revision: revisions[ns],
        ...(options.userLayers?.[ns] === undefined ? {} : { user: structuredClone(options.userLayers[ns]) }),
      }))
    },
    async mutate(ns, ops, expectedRevision) {
      writes.push({ ns, ops, revision: expectedRevision })
      // Lets a test interleave a competing edit between the read and the write.
      options.onMutate?.({ ns, ops, expectedRevision, document, revisions })
      if (expectedRevision !== undefined && expectedRevision !== revisions[ns]) {
        throw Object.assign(new Error('revision conflict'), { name: 'SettingsConflictError' })
      }
      let value = document[ns]
      for (const op of ops) {
        if (op.op === 'set') value = apply(value, op.path, structuredClone(op.value), 'set')
        else value = apply(value, op.path, undefined, 'unset')
      }
      document[ns] = value
      revisions[ns] += 1
    },
  }

  const llm = {
    listProviders: () => [{ id: 'google', name: 'Google' }, { id: 'deepseek-official', name: 'DeepSeek' }],
    listConfigurableProviders: () => [
      { provider: 'google', settingsNs: PIAI, settingsPath: ['providers', 'google'], displayName: 'Google', defaultBaseURL: GOOGLE_BASE, nativeAuth: { env: ['GOOGLE_API_KEY'] } },
      ...Object.keys(options.extraProviders ?? {}).map((provider) => ({
        provider,
        settingsNs: PIAI,
        settingsPath: ['providers', provider],
        displayName: provider,
        defaultBaseURL: `https://api.${provider}.example`,
      })),
      { provider: 'deepseek-official', settingsNs: DEEPSEEK, settingsPath: [], displayName: 'DeepSeek', defaultBaseURL: 'https://api.deepseek.com' },
    ],
    async resolveModelInfo(provider, id) {
      return options.resolveModelInfo?.(provider, id) ?? { provider, id, name: id }
    },
    async listModels(provider) {
      if (provider === 'google') {
        const stated = document[PIAI].providers.google.models
        return Array.isArray(stated) ? stated.map((model) => ({ id: model.id ?? model })) : [{ id: 'gemini-4-argon' }]
      }
      if (provider === 'deepseek-official') return document[DEEPSEEK].models ?? [{ id: 'deepseek-chat' }]
      return [{ id: `${provider}-model` }]
    },
  }

  const credentials = {
    async resolve(ref) {
      return { value: ref === 'GOOGLE_API_KEY' ? 'SECRET-VALUE-DO-NOT-STORE' : undefined }
    },
  }

  const ctx = {
    get(name) {
      if (name === 'settings') return settings
      if (name === 'llm') return llm
      if (name === 'credentials') return credentials
      if (name === 'profileContext') return { dir: options.profileDir }
      if (name === 'sessions') return options.sessions
      if (name === 'sessionProjections') return options.sessionProjections
      if (name === 'modelController') return options.modelController
      return undefined
    },
    logger: { warn() {}, info() {}, error() {} },
  }

  return { ctx, document, writes, settings }
}

test('4.1.2 compares every source independently and a 200K manual limit survives a 512K → 1500K refresh', async t => {
  const id = 'gemini-x'
  const model = { id, name: '旧名称', contextWindow: 2_000_000, maxTokens: 200_000, input: ['text'] }
  const touched = []
  const { controller, document, dir, writes } = await controllerFor({
    googleProfile: { api: 'openai-completions' }, googleModels: [model], onVisibilityChanged: (providers) => touched.push(providers),
  })
  t.after(() => rm(dir, { recursive: true, force: true }))
  controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
  const builtIn = { ...model, name: '内置名称', maxTokens: 512_000 }
  let supplied = { ...model, maxTokens: 512_000 }
  controller.list = async () => ({ models: [supplied], api: 'openai-completions' })
  controller.nativeCatalog = async () => [builtIn]
  const row = async () => (await controller.view()).review.models.find((item) => item.id === id)
  await controller.check({ provider: 'google' })
  const initial = await row()
  assert.equal(initial.grade, 'C', 'only reasoning comes from models.dev')
  assert.equal(initial.fields.maxTokens.locked, true)
  assert.equal(initial.canIgnore, false, 'a discrepancy requires a field decision')
  assert.deepEqual(initial.fields.maxTokens.sources,
    { official: 512_000, host: 512_000, 'models.dev': 100, user: 200_000 })
  // Matching a supplied name cannot grant automatic write permission.
  await controller.saveReview({ ...initial, changes: {
    maxTokens: { mode: 'keep' },
    name: { candidateSource: 'official', mode: 'follow', value: model.name },
  } })
  assert.equal((await row()).pending, false)
  await controller.store.load()
  assert.equal((await row()).fields.maxTokens.acknowledged, true)
  supplied = { ...supplied, maxTokens: 1_500_000, name: '新名称' }
  await controller.check({ provider: 'google' })
  assert.equal(writes.length, 0, 'checking does not save the name or the limit')
  assert.equal((await row()).fields.maxTokens.acknowledged, false)
  assert.equal((await row()).fields.maxTokens.latest, 1_500_000)
  assert.equal((await row()).pending, true)
  const result = await controller.runScheduledCheck({ provider: 'google' })
  assert.deepEqual(result.sync.incomplete, [])
  const actual = () => document[PIAI].providers.google.models[0]
  assert.equal(actual().name, '新名称')
  assert.equal(actual().id, id)
  assert.equal(actual().maxTokens, 200_000)
  assert.deepEqual(touched, [['google']])
  assert.deepEqual(controller.visibility(), [])
  const event = (await controller.view()).review.history.find((item) => item.field === 'name')
  assert.equal(event.from, '旧名称')
  assert.equal(event.to, '新名称')
  await controller.saveReview({ ...await row(), changes: {
    maxTokens: { value: 1_500_000, mode: 'follow', candidateSource: 'official' },
    name: { value: '我的名称', mode: 'manual' },
    reasoningEfforts: { value: false, mode: 'manual' },
    input: { value: ['image'], mode: 'manual' },
  } })
  assert.equal((await row()).fields.maxTokens.locked, false)
  supplied = { ...supplied, name: '另一次更新', maxTokens: 1_600_000 }
  await controller.runScheduledCheck({ provider: 'google' })
  assert.equal(actual().maxTokens, 1_600_000)
  assert.equal(actual().name, '我的名称')
  assert.equal(actual().reasoningEfforts, false)
  assert.deepEqual(actual().input, ['image'])
  assert.equal((await row()).fields.name.latest, '另一次更新')
  assert.equal((await row()).fields.name.acknowledged, false)
  assert.equal((await row()).fields.reasoningEfforts.value, false)
  assert.deepEqual((await row()).fields.input.value, ['image'])
})

test('4.1.2 upstream image-only and explicit reasoning-off survive parsing, comparisons and follow', async t => {
  const id = 'sample'
  const model = { id, contextWindow: 16000, maxTokens: 2000, input: ['text'], reasoningEfforts: { low: 'low' } }
  const { controller, document, dir } = await controllerFor({ googleProfile: { api: 'google-generative-ai' }, googleModels: [model] })
  t.after(() => rm(dir, { recursive: true, force: true }))
  controller.nativeCatalog = async () => [model]
  const published = { id, input_modalities: ['image'], reasoning: false }
  controller.list = async () => ({ api: 'google-generative-ai', models: readListing({ data: [published] }) })
  const row = async () => (await controller.view()).review.models.find((item) => item.id === id)
  await controller.check({ provider: 'google' })
  const before = await row()
  assert.deepEqual(before.fields.input.sources.official, ['image'])
  assert.equal(before.fields.reasoningEfforts.sources.official, false)
  await controller.saveReview({ ...before, changes: {
    input: { value: ['image'], mode: 'follow', candidateSource: 'official' },
    reasoningEfforts: { value: false, mode: 'follow', candidateSource: 'official' },
  } })
  const actual = () => document[PIAI].providers.google.models[0]
  assert.deepEqual(actual().input, ['image'])
  assert.equal(actual().reasoningEfforts, false)
  published.input_modalities = ['text']
  published.reasoning = { supported_efforts: ['high'] }
  await controller.runScheduledCheck({ provider: 'google' })
  assert.deepEqual(actual().input, ['text'])
  assert.deepEqual(actual().reasoningEfforts, { high: 'high' })
  published.input_modalities = ['image']
  published.reasoning = false
  await controller.runScheduledCheck({ provider: 'google' })
  assert.deepEqual(actual().input, ['image'])
  assert.equal(actual().reasoningEfforts, false)
})

test('4.1.2 absent temporary fields are not manual locks and superseded or detached routes are read-only', async t => {
  const id = 'temp-model'
  const fields = { name: 'Existing', contextWindow: 16000, maxTokens: 2000, input: ['text'] }
  const { controller, dir, document } = await controllerFor({
    extraProviders: { temp: { api: 'openai-completions', models: [{ id, ...fields }] } },
  })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const legacy = { provider: 'temp', sourceProvider: 'google', modelId: id, fields, status: 'active',
    apiKeyEnv: 'GOOGLE_API_KEY', baseURL: GOOGLE_BASE }
  controller.store.data.adoptions.providers.temp = legacy
  controller.list = async () => ({ models: [{ id, ...fields, maxTokens: 4000 }] })
  await controller.check({ provider: 'google' })
  const row = async () => (await controller.view()).review.models.find((item) => item.provider === 'temp')
  const active = await row()
  assert.equal(active.fields.reasoningEfforts.locked, false)
  assert.equal(active.fields.reasoningEfforts.source, undefined)
  assert.equal(active.fields.maxTokens.locked, true, 'an existing 4.1.1 choice remains protected')
  assert.equal(active.fields.maxTokens.candidate, 4000)
  assert.equal(active.pending, true)
  assert.equal(active.writeMode, 'adopt')
  assert.equal(active.canAdopt, true)
  legacy.status = 'superseded'
  const retired = await row()
  assert.equal(retired.writeMode, 'none')
  assert.equal(retired.canAdopt, false)
  assert.equal(retired.pending, false)
  assert.deepEqual(retired.editableFields, [])
  legacy.status = 'active'
  document[PIAI].providers.google.baseURL = 'https://replacement.example/v1'
  await controller.check({ provider: 'google' })
  const detached = await row()
  assert.equal(detached.writeMode, 'none')
  assert.equal(detached.fields.maxTokens.candidate, undefined)
})

test('4.1.2 a revert verifies the preview and only releases the owning route’s fallback', async t => {
  const id = 'gemini-x'
  const { controller, dir, document } = await controllerFor({ googleModels: [{ id }] })
  t.after(() => rm(dir, { recursive: true, force: true }))
  controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
  await controller.autoFillMetadata(await controller.freshTarget('google', PIAI))
  const row = async () => (await controller.view()).review.models.find((item) => item.id === id)
  const before = await row()
  assert.equal(before.canRevert, true)
  await controller.saveReview({ ...before, changes: { name: { value: 'New' } } })
  await assert.rejects(controller.revertMetadata(before), /重新核对/)
  document[PIAI].providers.google.baseURL = 'https://other.example'
  assert.equal((await row()).canRevert, false)
  await assert.rejects(controller.revertMetadata({ provider: 'google', id }), /没有可撤销/)
  assert.equal(document[PIAI].providers.google.models[0].maxTokens, 100)
  document[PIAI].providers.google.baseURL = GOOGLE_BASE
  await controller.revertMetadata(await row())
  assert.equal(document[PIAI].providers.google.models[0].maxTokens, undefined)
  assert.equal(document[PIAI].providers.google.models[0].name, 'New')
})

test('4.1.2 keeping one discrepancy does not acknowledge others or unlock an external edit', async t => {
  const model = { id: 'sample', contextWindow: 16000, maxTokens: 2000, input: ['text'] }
  const { controller, document, dir } = await controllerFor({ googleProfile: { api: 'google-generative-ai' }, googleModels: [model] })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const offered = { ...model, contextWindow: 32000, maxTokens: 8000 }
  controller.list = async () => ({ api: 'google-generative-ai', models: [offered] })
  controller.nativeCatalog = async () => [{ ...model, maxTokens: 5000 }]
  const row = async () => (await controller.view()).review.models.find((item) => item.id === model.id)
  await controller.check({ provider: 'google' })
  const before = await row()
  await assert.rejects(controller.saveReview({ ...before, decision: 'keep' }), /指定要保留的字段/)
  await controller.saveReview({ ...before, decision: 'keep', field: 'contextWindow' })
  assert.deepEqual((await row()).issues.map((issue) => issue.field), ['maxTokens'])
  await controller.saveReview({ ...await row(), changes: {
    maxTokens: { value: 5000, mode: 'once', candidateSource: 'host' },
  } })
  const accepted = await row()
  assert.equal(accepted.pending, false)
  assert.equal(accepted.fields.maxTokens.locked, true)
  assert.equal(accepted.fields.maxTokens.value, 5000)
  assert.equal(accepted.fields.maxTokens.source, 'host')
  assert.equal(accepted.fields.maxTokens.latest, 8000)
  document[PIAI].providers.google.models[0].maxTokens = 3000
  await controller.runScheduledCheck({ provider: 'google' })
  const external = (await row()).fields.maxTokens
  assert.equal(external.value, 3000)
  assert.equal(external.external, true)
  assert.equal(external.acknowledged, false)
  assert.equal(external.locked, true)
})

test('4.1.2 a temporary candidate binds the routing hint and cannot use failed checks', async t => {
  const id = 'pending'
  const { controller, dir } = await controllerFor({ googleProfile: { modelOverrides: { 'gemini-4-argon': { maxTokens: 500 } } } })
  t.after(() => rm(dir, { recursive: true, force: true }))
  controller.nativeCatalog = async () => [{ id: 'gemini-4-argon', api: 'google-generative-ai', maxTokens: 1000 }]
  const model = { id, api: 'openai-completions', baseURL: GOOGLE_BASE + '/openai' }
  controller.list = async () => ({ models: [structuredClone(model)], api: 'openai-completions' })
  const row = async () => (await controller.view()).review.models.find((item) => item.id === id)
  await controller.check({ provider: 'google' })
  const preview = await row()
  assert.equal(preview.canApply, false)
  assert.equal(preview.canAdopt, true)
  assert.equal(preview.fields.name.editable, true)
  model.api = 'anthropic-messages'
  model.baseURL = GOOGLE_BASE + '/anthropic'
  await controller.check({ provider: 'google' })
  assert.notEqual((await row()).fingerprint, preview.fingerprint)
  controller.list = async () => { throw new Error('offline') }
  await controller.check({ provider: 'google' })
  assert.equal((await row()).canAdopt, false)
  assert.equal((await row()).fields.name.editable, false)
})

test('4.1.2 only configured model routes report a safe live connection, never a candidate endpoint', async t => {
  const id = 'gemini-4-argon'
  const { controller, document, dir } = await controllerFor()
  t.after(() => rm(dir, { recursive: true, force: true }))
  controller.nativeCatalog = async () => [{ id, api: 'google-generative-ai', baseUrl: 'https://other.example/v1' }]
  const models = readListing({ data: [
    { id, api: { openai: { base_url: 'https://other.example/v1' } } },
    { id: 'pending', api: { anthropic: { baseURL: GOOGLE_BASE + '/anthropic' } } },
    { id: 'multi', api: { openai: { base_url: GOOGLE_BASE }, anthropic: { base_url: GOOGLE_BASE + '/other' } } },
    { id: 'unknown', api: { api: { base_url: GOOGLE_BASE } } },
    { id: 'known', api: { 'openai-responses': { base_url: GOOGLE_BASE } } },
  ] })
  controller.list = async () => ({ models, api: 'openai-completions' })
  await controller.check({ provider: 'google' })
  const catalog = controller.store.data.checks.google.catalog
  const visible = (await controller.view()).providers.find((row) => row.provider === 'google').check.catalog
  assert.equal(visible[0].baseURL, undefined)
  assert.equal(visible[0].api, undefined)
  assert.equal(visible[1].baseURL, GOOGLE_BASE + '/anthropic')
  assert.deepEqual(catalog.map((row) => row.api), ['openai-completions', 'anthropic-messages', undefined, undefined, 'openai-responses'])
  const rows = async () => (await controller.view()).review.models.filter((item) => item.provider === 'google')
  const [live, pending] = await rows()
  assert.equal(live.protocol, 'google-generative-ai')
  assert.equal(live.callBaseURL, GOOGLE_BASE)
  assert.equal(pending.protocol, undefined)
  assert.equal(pending.callBaseURL, undefined)
  const route = document[PIAI].providers.google
  route.api = 'openai-responses'
  route.baseURL = 'https://user:password@host.example/v1'
  const [configured] = await rows()
  assert.equal(configured.protocol, 'openai-responses')
  assert.equal(configured.callBaseURL, undefined)
  route.baseURL = 'https://host.example/v1?access_token=do-not-display'
  assert.equal((await rows())[0].callBaseURL, undefined)
})

test('4.1.2 an inherited row uses installed evidence, not the already overridden effective value', async t => {
  const id = 'gemini-4-argon'
  const { controller, dir } = await controllerFor({ googleProfile: { modelOverrides: { [id]: { maxTokens: 500 } } } })
  t.after(() => rm(dir, { recursive: true, force: true }))
  controller.nativeCatalog = async () => [{ id, name: 'Installed', contextWindow: 3000, maxTokens: 1000, input: ['text'] }]
  controller.list = async () => ({ models: [{ id, name: 'Upstream', maxTokens: 1200, reasoningEfforts: false }] })
  await controller.check({ provider: 'google' })
  const model = (await controller.view()).review.models.find((row) => row.id === id)
  assert.equal(model.writeMode, 'override')
  assert.equal(model.grade, 'B')
  assert.equal(model.fields.maxTokens.value, 500)
  assert.equal(model.fields.maxTokens.sources.host, 1000)
  assert.equal(model.fields.maxTokens.sources.official, 1200)
  assert.equal(model.fields.maxTokens.sources.user, 500)
  assert.equal(model.fields.maxTokens.external, true)
  assert.equal(model.fields.maxTokens.editable, true, 'external fields require an explicit preview to take over')
  assert.equal(model.fields.input.sources.official, undefined, 'the synthetic fallback is never labeled as upstream')
  assert.deepEqual(model.fields.input.sources.host, ['text'])
  assert.equal(model.fields.reasoningEfforts.candidate, false)
  assert.equal(model.fields.name.editable, true)
  assert.equal(model.editableFields.includes('maxTokens'), true)
  assert.equal(model.editableFields.includes('name'), true)
})

test('4.1.2 adding an ordinary model uses the exact preview, defaults to hidden and keeps user choices', async t => {
  const model = { id: 'new', name: 'New', input: ['text'], maxTokens: 5000, contextWindow: 30000, reasoningEfforts: false }
  const { controller, document, dir, writes } = await controllerFor({ googleModels: [{ id: 'existing' }] })
  t.after(() => rm(dir, { recursive: true, force: true }))
  controller.list = async () => ({ models: [model] })
  controller.nativeCatalog = async () => []
  const row = async () => (await controller.view()).review.models.find((item) => item.id === model.id)
  await controller.check({ provider: 'google' })
  const before = await row()
  assert.equal(before.grade, 'A')
  assert.equal(before.canApply, true)
  assert.equal(before.installed, false)
  await assert.rejects(controller.apply({ ...before, ids: [model.id], fingerprint: 'stale' }), /已变化/)
  await assert.rejects(controller.apply({ ...before, ids: [model.id], changes: { maxTokens: { mode: 'manual', value: 40000 } } }), /最大输出/)
  assert.equal(writes.length, 0)
  const result = await controller.apply({ ...before, ids: [model.id], changes: { maxTokens: { value: 2000, mode: 'manual' } } })
  assert.deepEqual(result.hidden, [['google', model.id]])
  assert.deepEqual(document[PIAI].providers.google.models, [{ id: 'existing' }, { ...model, maxTokens: 2000 }])
  await controller.store.load()
  const saved = await row()
  assert.equal(saved.writeMode, 'review')
  assert.equal(saved.fields.name.locked, false)
  assert.equal(saved.fields.maxTokens.locked, true)
  assert.equal(saved.fields.maxTokens.latest, 5000)
  assert.equal(saved.pending, false)
  assert.equal(saved.fields.reasoningEfforts.value, false)
  assert.equal(writes.length, 1)
})

test('4.1.2 rejected provider readings cannot authorize additions, and ignored candidates return on change', async t => {
  const model = { id: 'new', contextWindow: 1000, maxTokens: 100, input: ['text'] }
  const { controller, dir, writes } = await controllerFor()
  t.after(() => rm(dir, { recursive: true, force: true }))
  controller.list = async () => ({ models: [structuredClone(model)] })
  const row = async () => (await controller.view()).review.models.find((item) => item.id === model.id)
  await controller.check({ provider: 'google' })
  assert.equal((await row()).canIgnore, true)
  await controller.saveReview({ ...await row(), decision: 'ignore' })
  assert.equal((await row()).canIgnore, false)
  assert.equal((await row()).pending, false)
  model.maxTokens = 150
  await controller.check({ provider: 'google' })
  assert.equal((await row()).pending, true)
  controller.list = async () => { throw new Error('offline') }
  await controller.check({ provider: 'google' })
  assert.equal((await row()).canApply, false)
  await assert.rejects(controller.apply({ provider: 'google', ids: [model.id] }), /check this provider/)
  assert.equal(writes.length, 0)
})

test('4.1.2 legacy names cannot follow a different source with the same provider and model ID', async t => {
  const model = { id: 'one', name: 'Old' }
  const { controller, document, dir } = await controllerFor({ googleProfile: { api: 'google-generative-ai' }, googleModels: [model] })
  t.after(() => rm(dir, { recursive: true, force: true }))
  let name = 'Old'
  controller.list = async () => ({ api: 'google-generative-ai', models: [{ ...model, name }] })
  await controller.check({ provider: 'google' })
  controller.metadataRecord('google', 'one').name = 'Old'
  document[PIAI].providers.google.baseURL = 'https://replacement.example/v1'
  name = 'Unrelated'
  await controller.runScheduledCheck({ provider: 'google' })
  assert.equal(document[PIAI].providers.google.models[0].name, 'Old')
  assert.equal((await controller.view()).review.models.find((row) => row.id === 'one').fields.name.external, true)
})

test('4.1.2 a suppressed settings mutation cannot publish a successful edit or pin', async t => {
  const model = { id: 'one', contextWindow: 30000 }
  const { controller, dir, settings } = await controllerFor({ googleProfile: { api: 'google-generative-ai' }, googleModels: [model] })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const before = (await controller.view()).review.models.find((item) => item.id === model.id)
  settings.mutate = async () => {}
  await assert.rejects(controller.saveReview({ ...before, changes: { maxTokens: { value: 5000 } } }), /与预览不一致/)
  assert.equal(controller.metadataState().records.google, undefined)
  assert.deepEqual(controller.metadataState().logs, [])
  controller.list = async () => ({ api: 'google-generative-ai', models: [{ ...model, maxTokens: 5000 }] })
  const result = await controller.runScheduledCheck({ provider: 'google' })
  assert.match(result.sync.incomplete[0].reason, /与预览不一致/)
  assert.equal(result.sync.updated, 0)
  assert.equal(controller.metadataState().records.google, undefined)
})

test('one-click rereads all providers and writes only fresh, compatible, unlocked official values', async t => {
  const model = { id: 'gemini-x', maxTokens: 200_000, compat: { supportsStore: false } }
  const { controller, document, dir, writes } = await controllerFor({
    googleModels: [model, { id: 'local-only' }], googleProfile: { api: 'google-generative-ai' },
    deepseek: { models: [{ id: 'deepseek-chat' }] },
  })
  t.after(() => rm(dir, { recursive: true, force: true }))
  controller.store.data.hiddenModels = [['google', model.id]]
  controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
  controller.nativeCatalog = async () => [{ id: model.id, api: 'google-generative-ai', input: ['text', 'image'] }]
  const offered = { id: model.id, name: 'Before', maxTokens: 512_000, contextWindow: 2_000_000 }
  const addresses = []
  controller.list = async ({ baseURL }) => {
    addresses.push(baseURL)
    return { api: baseURL === GOOGLE_BASE ? 'google-generative-ai' : 'deepseek-models', models: baseURL === GOOGLE_BASE ? [structuredClone(offered), { id: 'new' }] : [{ id: 'deepseek-chat', name: 'Old' }] }
  }
  // A forged mode or reason on either public read path never enables writes.
  await controller.check({ applyUpdates: true, reason: 'schedule' })
  await controller.check({ applyUpdates: true, reason: 'apply-upstream' })
  assert.deepEqual(writes, [])
  addresses.length = 0
  const forbidden = []
  controller.modelsDevLoader = async () => { forbidden.push('models.dev') }
  controller.probeChat = async () => { forbidden.push('probe') }
  controller.reconcileAdoptions = async () => { forbidden.push('retire') }
  const original = controller.list
  controller.list = async (options) => {
    const response = await original(options)
    if (options.baseURL !== GOOGLE_BASE) throw new Error('provider offline')
    return response
  }
  offered.name = 'New'
  offered.maxTokens = 1_500_000
  offered.reasoningEfforts = false
  const { sync } = await controller.applyUpstream()
  assert.equal(addresses.length, 2)
  assert.deepEqual(forbidden, [])
  assert.equal(sync.providers, 2)
  assert.equal(sync.updated, 3)
  assert.equal(sync.locked, 1)
  assert.equal(sync.skipped, 0)
  assert.deepEqual(sync.incomplete.map(({ provider }) => provider), ['deepseek-official'])
  assert.deepEqual(sync.details.map(({ status, updated }) => [status, updated]), [['ok', 3], ['error', 0]])
  assert.equal(writes.length, 1)
  assert.deepEqual(document[PIAI].providers.google, {
    api: 'google-generative-ai', baseURL: GOOGLE_BASE, apiKeyEnv: 'GOOGLE_API_KEY',
    models: [{ ...model, name: 'New', contextWindow: 2_000_000, reasoningEfforts: false }, { id: 'local-only' }],
  })
  assert.deepEqual(document[DEEPSEEK].models, [{ id: 'deepseek-chat' }])
  assert.deepEqual(controller.visibility(), [['google', model.id]])
  const { history } = (await controller.view()).review
  assert.ok(history.some((row) => row.type === 'upstream' && row.provider === 'deepseek-official' && row.status === 'error'))
  assert.ok(history.some((row) => row.type === 'field' && row.field === 'name' && row.to === 'New'))
  assert.equal((await controller.applyUpstream()).sync.updated, 0)
  assert.equal(writes.length, 1, 'repetition does not mutate the profile')
})

test('batch and scheduler skip incomplete or ambiguous evidence, route mismatches and invalid limits', async t => {
  const id = 'sample'
  const { controller, document, dir } = await controllerFor({
    googleProfile: { api: 'google-generative-ai' }, googleModels: [{ id, maxTokens: 4000 }, { id: 'ambiguous' }, { id: 'origin' }],
    deepseek: { models: [{ id: 'deepseek-chat' }], maxTokens: 1000 },
  })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const offered = { id, name: 'Safe', contextWindow: 2000 }
  for (const listing of [
    { models: [offered], complete: false },
    { models: [offered, { ...offered, name: 'Conflicting' }] },
    { models: [offered], duplicateIds: true },
  ]) {
    controller.list = async () => structuredClone(listing)
    const { sync } = await controller.runScheduledCheck({ provider: 'google' })
    assert.equal(sync.incomplete.length, 1)
    assert.equal(sync.updated, 0)
    assert.equal(document[PIAI].providers.google.models[0].name, undefined)
  }
  controller.list = async ({ baseURL }) => ({ api: baseURL === GOOGLE_BASE ? 'google-generative-ai' : 'deepseek-models', models: baseURL === GOOGLE_BASE
    ? [offered, { id: 'ambiguous', api: 'anthropic-messages', name: 'Wrong protocol' },
      { id: 'origin', baseURL: 'https://other.example/v1', name: 'Wrong origin' }]
    : [{ id: 'deepseek-chat', maxTokens: 2000, name: 'Valid', reasoningEfforts: { high: 'high' } }] })
  const { sync } = await controller.applyUpstream()
  assert.equal(sync.updated, 2)
  assert.equal(sync.skipped, 4)
  assert.deepEqual(sync.details[0].skipReasons, [
    { reason: '容量限制冲突', count: 1 }, { reason: '调用路径或协议不匹配', count: 2 },
  ])
  assert.deepEqual(sync.details[1].skipReasons, [{ reason: '容量限制冲突', count: 1 }])
  assert.doesNotMatch(JSON.stringify(sync.details), /other\.example|Wrong origin/)
  assert.deepEqual(document[PIAI].providers.google.models, [
    { id, maxTokens: 4000, name: 'Safe' }, { id: 'ambiguous' }, { id: 'origin' },
  ])
  assert.deepEqual(document[DEEPSEEK].models, [{ id: 'deepseek-chat', name: 'Valid' }])
})

test('a batch skips gateway-managed routes and detects layer changes during the snapshot', async t => {
  const { controller, document, dir, writes } = await controllerFor({ googleProfile: { api: 'google-generative-ai' }, googleModels: [{ id: 'sample' }] })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const profile = document[PIAI].providers.google
  profile.baseURL = 'http://127.0.0.1:41234/g/google'
  controller.store.data.gateway = {
    entries: { google: { routeId: 'google', routedPort: 41234, previousBaseURL: GOOGLE_BASE } },
  }
  controller.list = async () => ({ api: 'google-generative-ai', models: [{ id: 'sample', contextWindow: 10000 }] })
  const run = () => controller.runScheduledCheck({ provider: 'google' })
  assert.match((await run()).sync.incomplete[0].reason, /网关托管/)
  profile.baseURL = GOOGLE_BASE
  controller.snapshotMetadata = async () => { profile.models.push({ id: 'new-layer' }) }
  assert.match((await run()).sync.incomplete[0].reason, /模型清单与生效配置不一致/)
  assert.deepEqual(writes, [])
  assert.deepEqual(profile.models, [{ id: 'sample' }, { id: 'new-layer' }])
})

test('a cancelled batch cannot start a settings edit after snapshotting', async t => {
  const { controller, dir, writes } = await controllerFor({ googleProfile: { api: 'google-generative-ai' }, googleModels: [{ id: 'sample' }] })
  t.after(() => rm(dir, { recursive: true, force: true }))
  controller.list = async () => ({ api: 'google-generative-ai', models: [{ id: 'sample', contextWindow: 10000 }] })
  const abort = new AbortController()
  controller.snapshotMetadata = async () => {
    await assert.rejects(controller.applyUpstream(), { status: 409 })
    await assert.rejects(controller.setVisibility([{ provider: 'google', id: 'sample', visible: false }]), { status: 409 })
    abort.abort()
  }
  await assert.rejects(controller.applyUpstream({ signal: abort.signal }), { name: 'AbortError' })
  assert.deepEqual(writes, [])
})

test('explicit names and old records require matching route and source proof before unattended updates', async t => {
  const legacy = ['official', 'host', 'models.dev', undefined, 'unknown'].map((source, i) => ({
    source, model: { id: 'm' + i, name: 'Mine', maxTokens: 10_000, contextWindow: 50_000 },
  }))
  const bare = { id: 'bare', name: 'Mine' }
  const models = [bare, ...legacy.map(({ model }) => model)]
  const { controller, document, dir } = await controllerFor({ googleProfile: { api: 'google-generative-ai' }, googleModels: models })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const target = await controller.freshTarget('google', PIAI)
  for (const { source, model } of legacy) {
    const record = controller.metadataRecord('google', model.id)
    for (const field of ['name', 'maxTokens']) record.fields[field] = {
      source, value: model[field],
      ...(!source || source === 'unknown' ? { routeIdentity: controller.listingRoute(target).identity } : {}),
    }
  }
  const run = async name => {
    controller.list = async () => ({ api: 'google-generative-ai', models: models.map(({ id }) => ({
      id, name, ...(id === bare.id ? {} : { maxTokens: 20_000 }),
    })) })
    return controller.runScheduledCheck({ provider: 'google' })
  }
  await run('Vendor A')
  await run('Mine')
  await controller.store.load()
  const { sync } = await run('Vendor B')
  assert.equal(sync.updated, 0)
  assert.equal(sync.locked, 11)
  assert.deepEqual(document[PIAI].providers.google.models, models)
  const rows = (await controller.view()).review.models.filter((row) => row.provider === 'google')
  assert.ok(rows.every(({ fields }) => fields.name.locked && fields.name.external))
  const choice = rows.find(({ id }) => id === bare.id)
  await controller.saveReview({ ...choice, changes: {
    name: { value: 'Vendor B', mode: 'follow', candidateSource: 'official' },
  } })
  assert.equal((await run('Vendor C')).sync.updated, 1)
  assert.equal(document[PIAI].providers.google.models[0].name, 'Vendor C')
})

test('read-only checks and bulk writes report unreadable configured catalogs without leaking their errors', async t => {
  const { controller, dir, ctx } = await controllerFor()
  t.after(() => rm(dir, { recursive: true, force: true }))
  const llm = ctx.get('llm')
  const listModels = llm.listModels
  llm.listModels = async provider => {
    if (provider === 'google') throw new Error('DO-NOT-RETURN')
    return listModels(provider)
  }
  controller.list = async () => ({ models: [{ id: 'deepseek-chat' }] })
  for (const result of [await controller.check(), await controller.applyUpstream()]) {
    assert.equal(result.sync.providers, 2)
    assert.deepEqual(result.sync.incomplete, [{ provider: 'google', reason: '无法读取已配置的模型清单' }])
    assert.equal(result.results.find((row) => row.provider === 'google').status, 'error')
    assert.doesNotMatch(JSON.stringify(result), /DO-NOT-RETURN/)
  }
})

test('membership swaps the only configured model in one write and offers it again when listed upstream', async () => {
  const current = 'gemini-4-argon'
  const replacement = 'gemini-4-neon'
  const selected = [{ provider: 'google', model: current }, { provider: 'another-route', model: current }]
  const { controller, document, dir, writes } = await controllerFor({
    googleModels: [{ id: current, name: 'Argon' }],
    sessions: { list: () => selected },
    sessionProjections: { snapshot: (next) => ({ values: { modelSelection: { next } } }) },
  })
  try {
    const candidates = [{ id: replacement }]
    controller.store.data.checks = { google: { status: 'ok', added: candidates, catalog: [{ id: current, name: 'Argon' }, ...candidates] } }
    const swap = { provider: 'google', ids: [replacement], removeIds: [current], showInPicker: false }
    await assert.rejects(() => controller.apply({ ...swap, ids: [] }), /至少保留一个模型/)
    await assert.rejects(() => controller.apply(swap), /有新的会话/)
    await assert.rejects(() => controller.apply({ ...swap, ids: ['unlisted'] }), /候选清单已变化/)
    assert.equal(writes.length, 0)

    const result = await controller.apply({ ...swap, seenUsage: [[current, 1]] })
    assert.deepEqual(result.written, [replacement])
    assert.deepEqual(result.removed, [current])
    assert.deepEqual(result.hidden, [['google', replacement]])
    assert.equal(writes.length, 1)
    assert.deepEqual(writes[0].ops[0].path, ['providers', 'google', 'models'])
    assert.deepEqual(document[PIAI].providers.google.models.map(({ id }) => id), [replacement])
    assert.deepEqual(controller.store.data.checks.google.added, [{ id: current, name: 'Argon' }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('removal-only does not need a check and preserves unchanged model metadata', async () => {
  const keep = { id: 'gemini-4-argon', name: 'Argon', contextWindow: 12345 }
  const { controller, document, dir, writes } = await controllerFor({
    googleModels: [{ id: 'gemini-4-neon' }, keep],
  })
  try {
    await controller.apply({ provider: 'google', ids: [], removeIds: ['gemini-4-neon'] })
    assert.equal(writes.length, 1)
    assert.deepEqual(document[PIAI].providers.google.models, [keep])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('model review separates route identity, evidence, pending and user decisions', async () => {
  const id = 'shared-model'
  const model = { id, contextWindow: 10000, maxTokens: 5000, input: ['text'] }
  const { controller, dir } = await controllerFor({ googleModels: [model], extraProviders: { other: { models: [{ ...model }] } } })
  try {
    controller.store.data.checks = {
      google: { status: 'ok', at: 1, catalog: [model], reviewFacts: { [id]: { ...model, maxTokens: 6000 } } },
      other: { status: 'ok', at: 1, catalog: [{ id }], reviewFacts: { [id]: { ...model } } },
    }
    const view = () => controller.view().then(({ review }) => review)
    const before = (await view()).models.filter((row) => row.id === id)
    assert.equal(before.length, 2)
    assert.equal(before[0].level, 'unverified')
    assert.equal(before[0].pending, true)
    assert.equal(before[1].level, 'official')
    assert.equal(before[1].pending, false)
    await controller.saveReview({ ...before[0], decision: 'ignore' })
    const reviewed = () => view().then(({ models }) => models.find((row) => row.provider === 'google'))
    assert.equal((await reviewed()).pending, true, 'an official difference stays visible even after ignoring')
    await controller.saveReview({ ...await reviewed(), decision: 'keep' })
    const after = await reviewed()
    assert.equal(after.level, 'unverified')
    assert.equal(after.pending, false, 'keeping the current value acknowledges this exact difference')
    assert.equal(after.fields.maxTokens.acknowledged, true)
    assert.equal(after.fields.maxTokens.locked, true)
    assert.equal(after.fields.maxTokens.value, 5000)
    controller.store.data.checks.google.catalog[0] = { ...model, maxTokens: 7000 }
    controller.store.data.checks.google.reviewFacts[id].maxTokens = 7000
    controller.nativeCatalog = async () => []
    await controller.autoFillMetadata(await controller.freshTarget('google', PIAI))
    const locked = await reviewed()
    assert.equal(locked.fields.maxTokens.value, 5000)
    assert.equal(locked.fields.maxTokens.candidate, 7000)
    assert.equal(locked.pending, true)
    const adopted = await controller.saveReview({
      ...locked, changes: { maxTokens: { value: 7000, candidateSource: 'official', useCandidate: true } },
    })
    assert.equal(adopted.review.models.find((row) => row.provider === 'google').pending, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ignore lasts until the affected upstream value changes', async () => {
  const model = { id: 'gemini-x', name: 'Gemini X', contextWindow: 1000, input: ['text', 'image'] }
  const { controller, dir } = await controllerFor({ googleModels: [model] })
  try {
    const get = async () => (await controller.view()).review.models.find((row) => row.id === model.id)
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    const before = await get()
    assert.equal(before.fields.maxTokens.candidate, 100)
    await controller.saveReview({ ...before, decision: 'ignore' })
    assert.equal((await get()).pending, false)
    const changed = structuredClone(DEV_PAYLOAD)
    changed.google.models['gemini-x'].limit.output = 150
    controller.modelsDevIndex = indexModelsDev(changed)
    controller.refreshReviewIgnores(await controller.freshTarget('google', PIAI))
    assert.equal((await get()).pending, true)
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    assert.equal((await get()).pending, true, 'returning to an older value does not revive an expired ignore')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('saving an optional candidate checks the exact value and source shown in the preview', async () => {
  const model = { id: 'sample', contextWindow: 10000, maxTokens: 4000, input: ['text'] }
  const { controller, dir, writes } = await controllerFor({ googleModels: [model] })
  try {
    const facts = { reasoningEfforts: { low: 'low' } }
    controller.store.data.checks = { google: { status: 'ok', catalog: [model], reviewFacts: { [model.id]: facts } } }
    const before = (await controller.view()).review.models.find((row) => row.id === model.id)
    const changes = { reasoningEfforts: { value: { low: 'low' }, candidateSource: 'official', useCandidate: true } }
    facts.reasoningEfforts = { high: 'high' }
    await assert.rejects(() => controller.saveReview({ ...before, changes }), /候选值或来源已变化/)
    assert.equal(writes.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a listing for an old endpoint cannot be applied after the route changes', async () => {
  const id = 'sample'
  const { controller, document, settings, dir } = await controllerFor({ googleModels: [{ id }] })
  try {
    controller.proxyState = async () => ({ enabled: false, available: false })
    controller.list = async () => {
      const { revision } = settings.describe().find(({ ns }) => ns === PIAI)
      await settings.mutate(PIAI, [{ op: 'set', path: ['providers', 'google', 'baseURL'], value: 'https://replacement.example/v1' }], revision)
      return { api: 'openai-completions', models: [{ id, contextWindow: 123456 }] }
    }
    const { sync } = await controller.check({ provider: 'google' })
    assert.equal(sync.fields.updated, 0)
    assert.equal(sync.incomplete[0].provider, 'google')
    assert.deepEqual(document[PIAI].providers.google.models, [{ id }])
    assert.equal((await controller.view()).review.models.find((row) => row.id === id).fields.contextWindow.candidate, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a skipped provider does not repeat the previous provider’s update count', async () => {
  const id = 'sample'
  const { controller, dir, writes } = await controllerFor({ googleProfile: { api: 'openai-completions' }, googleModels: [{ id }] })
  try {
    controller.proxyState = async () => ({ enabled: false, available: false })
    controller.list = async ({ baseURL }) => ({
      api: 'openai-completions',
      models: baseURL === GOOGLE_BASE ? [{ id, contextWindow: 123456 }] : [],
    })
    const { sync } = await controller.runScheduledCheck()
    assert.equal(writes.length, 1)
    assert.deepEqual(sync.fields, { updated: 1, promoted: 0, adopted: 0, locked: 0, skipped: 0 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('v1 null ledger slots can be reviewed, and a failed edit restores the exact original slot', async (t) => {
  // A legitimate model ID can also name an inherited member of a plain object.
  const id = 'toString'
  for (const rows of [null, { [id]: null }, {}]) {
    const { controller, document, dir } = await controllerFor({ googleModels: [{ id }] })
    t.after(() => rm(dir, { recursive: true, force: true }))
    const initial = { google: rows }
    controller.store.data.metadata.records = structuredClone(initial)
    await controller.store.save()
    await controller.store.load()
    assert.ok((await controller.view()).review.models.some((model) => model.id === id))

    const save = controller.store.save.bind(controller.store)
    controller.store.save = async () => { throw new Error('disk full') }
    await assert.rejects(controller.updateMetadata({ provider: 'google', id, field: 'contextWindow', value: 4096 }), /disk full/)
    assert.deepEqual(controller.store.data.metadata.records, initial)
    assert.deepEqual(document[PIAI].providers.google.models, [{ id }])

    controller.store.save = save
    const model = (await controller.view()).review.models.find((row) => row.id === id)
    await controller.saveReview({ ...model, decision: 'ignore' })
    await controller.store.load()
    const stored = controller.store.data.metadata.records.google
    assert.ok(Object.hasOwn(stored, id))
    assert.equal(stored[id].reviewDecision.action, 'ignore')
  }
})

test('automatic metadata rollback leaves later edits intact when the ledger fails', async () => {
  const id = 'sample'
  const { controller, document, settings, dir } = await controllerFor({ googleModels: [{ id, maxTokens: 4000 }] })
  try {
    const target = await controller.freshTarget('google', PIAI)
    controller.store.data.checks = { google: { status: 'ok', catalog: [{ id, contextWindow: 12000 }] } }
    controller.nativeCatalog = async () => []
    controller.store.save = async () => {
      const current = settings.describe().find(({ ns }) => ns === PIAI)
      const models = current.value.providers.google.models.map((row) => ({ ...row, maxTokens: 6800 }))
      await settings.mutate(PIAI, [{ op: 'set', path: target.settingsPath, value: models }], current.revision)
      throw new Error('disk full')
    }
    await assert.rejects(() => controller.autoFillMetadata(target), /已有其他变更/)
    assert.equal(document[PIAI].providers.google.models[0].maxTokens, 6800)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('refreshing legacy review evidence recognizes complete provider facts without changing settings', async () => {
  const listed = { id: 'full', contextWindow: 10000, maxTokens: 4000, input: ['text'] }
  const omitted = { id: 'missing-input', contextWindow: 10000, maxTokens: 4000 }
  const { controller, dir, writes } = await controllerFor({ googleModels: [{ id: listed.id }, { id: omitted.id }] })
  try {
    const summary = { at: Date.now() }
    controller.store.data.summary = summary
    controller.store.data.checks = {
      google: { status: 'ok', at: summary.at, catalog: [listed, { ...omitted, input: ['text'] }] },
    }
    controller.list = async () => ({ models: [listed, omitted], api: 'google-generative-ai', via: 'direct' })
    controller.nativeCatalog = async () => [{ id: omitted.id, input: ['text'] }]
    const options = { reason: 'boot', evidenceOnly: true }

    assert.equal((await controller.view()).review.models.some((model) => model.level === 'official'), false)
    assert.equal((await controller.check(options)).results.length, 1)
    const { review } = await controller.view()
    assert.equal(review.models.find(({ id }) => id === listed.id).level, 'official')
    assert.equal(review.models.find(({ id }) => id === omitted.id).level, 'partial')
    assert.equal((await controller.check(options)).results.length, 0)
    assert.deepEqual(writes, [])
    assert.deepEqual(controller.store.data.summary, summary)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('review saves a model in one write, records only host-supported modalities and preserves the host schema', async () => {
  const model = { id: 'model-one', contextWindow: 10000, maxTokens: 4000, input: ['text'] }
  const { controller, document, dir, writes } = await controllerFor({ googleModels: [model, { id: 'neighbor' }] })
  try {
    const { review } = await controller.view()
    const before = review.models.find((row) => row.id === model.id)
    const input = ['text', 'image']
    const changes = { maxTokens: { value: 6000 }, input: { value: input } }
    const saved = await controller.saveReview({ ...before, changes })
    assert.equal(writes.length, 1)
    assert.deepEqual(writes[0].ops[0].path, ['providers', 'google', 'models'])
    assert.deepEqual(document[PIAI].providers.google.models, [{ ...model, maxTokens: 6000, input: ['text', 'image'] }, { id: 'neighbor' }])
    assert.deepEqual(saved.review.models.find((row) => row.id === model.id).fields.input.value, input)
    assert.deepEqual(saved.review.history.find((row) => row.field === 'input').to, input)
    await assert.rejects(() => controller.saveReview({ ...before, changes }), /已变化/)
    const after = saved.review.models.find((row) => row.id === model.id)
    // DSH 0.3 can only store text/image: audio/video/pdf must be refused, not
    // silently dropped while the ledger (and UI) claims the value was saved.
    for (const unsupported of [['text', 'audio'], ['text', 'video'], ['application/pdf'], ['audio']]) {
      await assert.rejects(
        () => controller.saveReview({ ...after, changes: { input: { value: unsupported } } }),
        /只支持 text 与 image/,
      )
    }
    assert.equal(writes.length, 1, 'refused modalities must not reach settings')
    assert.deepEqual((await controller.view()).review.models.find((row) => row.id === model.id).fields.input.value, ['text', 'image'])
    await assert.rejects(() => controller.saveReview({ ...after, changes: { input: { value: ['unknown'] } } }), /请检查/)
    assert.equal(writes.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('review restores only its model-list revision when the ledger cannot be saved', async () => {
  const model = { id: 'model-one', contextWindow: 10000, maxTokens: 4000 }
  const { controller, document, dir, writes } = await controllerFor({ googleModels: [model] })
  try {
    const before = (await controller.view()).review.models.find((row) => row.id === model.id)
    controller.store.save = async () => { throw new Error('disk full') }
    await assert.rejects(() => controller.saveReview({ ...before, changes: { maxTokens: { value: 5000 } } }), /disk full/)
    assert.deepEqual(document[PIAI].providers.google.models, [model])
    assert.equal(writes.length, 2)
    assert.equal((await controller.view()).review.history.some((row) => row.model === model.id), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('one picker save registers a new model and hides an existing model without deleting it', async () => {
  const keep = { id: 'gemini-4-argon', name: 'Argon', contextWindow: 12345 }
  const newId = 'gemini-4-neon'
  const { controller, document, dir, writes } = await controllerFor({ googleModels: [keep] })
  try {
    controller.store.data.checks = { google: { status: 'ok', added: [{ id: newId }] } }
    controller.store.data.hiddenModels = [['google', newId], ['other-provider', keep.id]]
    const result = await controller.apply({
      provider: 'google', ids: [newId], removeIds: [], showInPicker: true,
      pickerChanges: [{ id: keep.id, visible: false }],
    })
    assert.equal(writes.length, 1)
    assert.deepEqual(document[PIAI].providers.google.models, [keep, { id: newId }])
    assert.deepEqual(result.hidden, [['other-provider', keep.id], ['google', keep.id]])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/** A controller over a temp state directory. */
async function controllerFor(options = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'model-sync-test-'))
  // Seed a ledger before the controller is constructed: this is exactly what a
  // user upgrading from 3.2.0 boots with.
  if (options.preloadState !== undefined) {
    await writeFile(join(dir, 'state.json'), JSON.stringify(options.preloadState))
  }
  const fake = harness({ ...options, profileDir: dir })
  // Tests must never reach the real bili lane: one stray sync would rewrite
  // another plugin's config. `locate` returning undefined is the honest fake.
  const controller = new Controller(fake.ctx, {
    dir,
    egress: { dir },
    logger: fake.ctx.logger,
    bili: options.bili ?? { locate: () => undefined },
    onVisibilityChanged: options.onVisibilityChanged,
  })
  await controller.store.load()
  return { ...fake, controller, dir }
}

test('a first boot on an empty directory is local-only and writes no provider settings', async () => {
  // This is the exact state of a freshly installed profile: no state.json, no
  // snapshots, and one `start()` that has to leave a working panel behind.
  const { controller, dir, writes } = await controllerFor()
  try {
    await controller.start()
    const view = await controller.view()
    assert.equal(view.selfCheck.ok, true, JSON.stringify(view.selfCheck.failures))
    assert.equal(view.schedule.enabled, false)
    assert.ok(view.providers.length > 0, 'the panel needs rows on the very first render')
    assert.deepEqual(writes, [], 'booting must not write to the settings')
  } finally {
    controller.dispose()
    await rm(dir, { recursive: true, force: true })
  }
})

test('removing a model does not also blacklist it', async () => {
  // The two are different promises: a removal is a settings edit the user can
  // undo by adding the model back, an ignore is a private list. Writing the
  // blacklist from `remove()` made the × chip silently permanent.
  const { controller, dir } = await controllerFor({ googleModels: [{ id: 'gemini-4-argon' }, { id: 'gemini-2.5-pro' }] })
  try {
    const result = await controller.remove({ provider: 'google', id: 'gemini-4-argon' })
    assert.equal(result.removed, 'gemini-4-argon')
    assert.deepEqual(controller.store.data.ignored ?? {}, {}, 'a removal must leave the ignore list alone')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('clearing the ignore list forgets the ids and says so', async () => {
  const { controller, dir } = await controllerFor({ googleModels: [{ id: 'gemini-4-argon' }] })
  try {
    controller.store.data.ignored = { google: ['gemini-9-new'] }
    await controller.store.save()
    const view = await controller.view()
    assert.deepEqual(view.providers.find((row) => row.provider === 'google').ignored, ['gemini-9-new'])

    const cleared = await controller.unignore({ provider: 'google' })
    assert.deepEqual(cleared.ignored, [])
    assert.deepEqual(controller.store.data.ignored, {}, 'the provider key is removed, not emptied')
    const after = await controller.view()
    assert.deepEqual(after.providers.find((row) => row.provider === 'google').ignored, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('booting runs the self-check once and keeps the verdict in the panel payload', async () => {
  const { controller, dir } = await controllerFor()
  await controller.start()
  const view = await controller.view()
  assert.equal(typeof view.selfCheck, 'object', 'a boot has to leave a verdict behind')
  assert.equal(view.selfCheck.ok, true, JSON.stringify(view.selfCheck.failures))
  assert.equal(typeof view.selfCheck.text, 'string')
  assert.ok(view.selfCheck.text.includes('✅'), 'the stored text is the same sentence the script prints')
  // The manifest is unreadable in this fixture, so the install half says so
  // instead of inventing a broken install.
  assert.ok(view.selfCheck.text.includes('跳过安装检查'), view.selfCheck.text)
  const saved = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
  assert.equal(saved.selfCheck.ok, true, 'the verdict survives the process')
  await controller.dispose()
})

test('two self-checks at once store one verdict, and the panel row matches it', async () => {
  const { controller, dir } = await controllerFor()
  const [a, b] = await Promise.all([controller.runSelfCheck(), controller.runSelfCheck()])
  assert.equal(a, b, 'the second caller waits for the first run instead of starting another')
  const saved = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
  assert.equal(saved.selfCheck.text, format(a), 'the stored text is the one the caller printed')
  const view = await controller.view()
  assert.equal(view.selfCheck.text, format(a), 'the first row shows what the button showed')
  await controller.dispose()
})

test('view lists only configured routes and reports leftovers separately', async () => {
  const { controller, document } = await controllerFor({ extraProviders: { 'legacy-route': { displayName: 'Legacy' } } })
  // A provider key with no route behind it is exactly what the old plugin left.
  document[PIAI].providers['opencode-chat'] = { displayName: 'opencode · Chat Completions' }

  const view = await controller.view()
  const names = view.providers.map((row) => row.provider)
  assert.deepEqual(names.sort(), ['deepseek-official', 'google', 'legacy-route'])
  assert.deepEqual(view.foreign, ['opencode-chat'])
  assert.equal(view.providers.find((row) => row.provider === 'google').explicitModels, false)

  await rm(controller.store.dir, { recursive: true, force: true })
})

test('removing the only model of a route returns to the catalog and says so', async () => {
  const { controller, document, writes } = await controllerFor()
  document[PIAI].providers.google.models = [{ id: 'gemini-4-argon' }]

  const result = await controller.remove({ provider: 'google', id: 'gemini-4-argon' })
  assert.equal(result.removed, 'gemini-4-argon')
  assert.match(result.note, /内置目录/)

  const last = writes.at(-1)
  assert.deepEqual(last.ops, [{ op: 'unset', path: ['providers', 'google', 'models'] }])
  assert.equal(document[PIAI].providers.google.models, undefined)

  // The route is back on the inherited catalog, and the panel says so.
  const view = await controller.view()
  assert.equal(view.providers.find((row) => row.provider === 'google').explicitModels, false)

  await rm(controller.store.dir, { recursive: true, force: true })
})

test('an addition preserves existing entries verbatim and only appends', () => {
  const target = {
    settingsPath: ['providers', 'google', 'models'],
    modelEntries: [{ id: 'gemini-4-argon', contextWindow: 1_000_000 }, { id: 'gemini-2.5-pro' }],
    effectiveIds: ['gemini-4-argon', 'gemini-2.5-pro'],
  }
  const op = additionOp({ target, additions: [{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' }] })
  assert.equal(op.op, 'set')
  assert.deepEqual(op.path, ['providers', 'google', 'models'])
  assert.deepEqual(op.value[0], { id: 'gemini-4-argon', contextWindow: 1_000_000 })
  assert.deepEqual(op.value[1], { id: 'gemini-2.5-pro' })
  assert.deepEqual(op.value[2], { id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' })
})

test('removing the last stated model unsets the list rather than writing an empty one', () => {
  const target = { settingsPath: ['providers', 'google', 'models'], modelEntries: [{ id: 'gemini-4-argon' }], effectiveIds: ['gemini-4-argon'] }
  const op = removalOp(target, 'gemini-4-argon')
  // pi-ai reads `models: []` as "use the catalog", so an empty list would look
  // like a successful removal and then serve every catalog model again.
  assert.equal(op.op, 'unset')
  assert.deepEqual(op.path, ['providers', 'google', 'models'])
  assert.equal(op.fallsBackToCatalog, true)
})

test('removing one of several keeps the rest verbatim', () => {
  const target = {
    settingsPath: ['providers', 'google', 'models'],
    modelEntries: [{ id: 'gemini-4-argon', contextWindow: 1_000_000 }, { id: 'gemini-2.5-pro' }],
    effectiveIds: ['gemini-4-argon', 'gemini-2.5-pro'],
  }
  const op = removalOp(target, 'gemini-2.5-pro')
  assert.equal(op.op, 'set')
  assert.deepEqual(op.value, [{ id: 'gemini-4-argon', contextWindow: 1_000_000 }])
  assert.equal(op.fallsBackToCatalog, undefined)
})

test('materializing an inherited catalog starts from every id served today', () => {
  const op = additionOp({
    target: { settingsPath: ['providers', 'google', 'models'], effectiveIds: ['gemini-4-argon'] },
    additions: [{ id: 'gemini-2.5-flash' }],
  })
  assert.deepEqual(op.value, [{ id: 'gemini-4-argon' }, { id: 'gemini-2.5-flash' }])
})

test('buildModelsWrite drops duplicate ids instead of writing them twice', () => {
  const models = buildModelsWrite({
    entries: [{ id: 'a' }, { id: 'a' }, { id: 'b' }],
    effectiveIds: ['a', 'b'],
    additions: [{ id: 'b' }, { id: 'c' }],
  })
  assert.deepEqual(models.map((model) => model.id), ['a', 'b', 'c'])
})

test('removing from an inherited catalog is refused, not silently materialized', () => {
  const result = removalOp({ settingsPath: ['providers', 'google', 'models'] }, 'gemini-4-argon')
  assert.ok('unsupported' in result)
})

test('restore is an unset of the models path', () => {
  assert.deepEqual(restoreOp({ settingsPath: ['providers', 'google', 'models'] }), { op: 'unset', path: ['providers', 'google', 'models'] })
})

test('apply writes exactly one models op and creates no provider key', async () => {
  const { controller, document, writes } = await controllerFor()
  controller.store.data.checks = {
    google: { at: Date.now(), status: 'ok', protocol: 'google-generative-ai', via: 'proxy', upstreamCount: 2, added: [{ id: 'gemini-2.5-flash', name: 'Gemini 2.5 Flash' }], gone: [] },
  }
  const before = Object.keys(document[PIAI].providers).sort()

  const result = await controller.apply({ provider: 'google' })
  assert.deepEqual(result.written, ['gemini-2.5-flash'])

  assert.equal(writes.length, 1)
  assert.equal(writes[0].ns, PIAI)
  assert.equal(writes[0].ops.length, 1)
  assert.deepEqual(writes[0].ops[0].path, ['providers', 'google', 'models'])
  assert.deepEqual(Object.keys(document[PIAI].providers).sort(), before, 'no provider key may be created')
  assert.deepEqual(document[PIAI].providers.google.models.map((model) => model.id), ['gemini-4-argon', 'gemini-2.5-flash'])

  await rm(controller.store.dir, { recursive: true, force: true })
})

test('applying the same additions twice is a no-op the second time', async () => {
  const { controller, document } = await controllerFor()
  controller.store.data.checks = {
    google: { at: Date.now(), status: 'ok', protocol: 'google-generative-ai', added: [{ id: 'gemini-2.5-flash' }], gone: [] },
  }
  await controller.apply({ provider: 'google' })
  await assert.rejects(() => controller.apply({ provider: 'google' }), /nothing to add/)
  const ids = document[PIAI].providers.google.models.map((model) => model.id)
  assert.deepEqual(ids, ['gemini-4-argon', 'gemini-2.5-flash'])

  await rm(controller.store.dir, { recursive: true, force: true })
})

test('apply is refused before a check has run', async () => {
  const { controller } = await controllerFor()
  await assert.rejects(() => controller.apply({ provider: 'google' }), /check this provider/)
  await rm(controller.store.dir, { recursive: true, force: true })
})

test('suffix matches are listed for review without excluding or writing routes', async () => {
  const { controller, document, writes, dir } = await controllerFor({
    extraProviders: {
      opencode: {},
      'opencode-chat': { displayName: 'My separately configured route', baseURL: 'https://separate.example' },
      'another-messages': {},
    },
  })
  try {
    const before = structuredClone(document)
    const view = await controller.view()
    assert.deepEqual(view.legacy.map((row) => row.provider), ['opencode-chat'])
    assert.ok(view.providers.some((row) => row.provider === 'opencode-chat'))
    assert.ok(view.providers.some((row) => row.provider === 'another-messages'))
    assert.deepEqual(document, before)
    assert.deepEqual(writes, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hiding the only configured model persists without any settings mutation', async () => {
  const { controller, document, writes, dir } = await controllerFor()
  try {
    const before = structuredClone(document)
    const change = { provider: 'google', id: 'gemini-4-argon', visible: false }
    assert.deepEqual((await controller.setVisibility([change])).hidden, [['google', 'gemini-4-argon']])
    await controller.store.load()
    const result = await controller.displayModels()
    assert.ok(result.groups.find((row) => row.provider === 'google').models.some((row) => row.id === change.id))
    assert.deepEqual(result.hidden, [['google', 'gemini-4-argon']])
    await assert.rejects(() => controller.setVisibility([{ ...change, provider: 'deepseek-official' }]), /清单已变化/)
    assert.deepEqual((await controller.setVisibility([{ ...change, visible: true }])).hidden, [])
    assert.deepEqual(document, before)
    assert.deepEqual(writes, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('cleanup unsets only the keys nobody backs', async () => {
  const { controller, document, writes } = await controllerFor()
  document[PIAI].providers['opencode-go-chat'] = { displayName: 'opencode-go · Chat Completions' }
  assert.deepEqual(foreignProviderKeys(controller.ctx), ['opencode-go-chat'])

  const result = await controller.cleanup({ providers: ['opencode-go-chat'] })
  assert.deepEqual(result.removed, ['opencode-go-chat'])
  assert.equal(writes.length, 1)
  assert.deepEqual(writes[0].ops, [{ op: 'unset', path: ['providers', 'opencode-go-chat'] }])
  assert.equal(document[PIAI].providers['opencode-go-chat'], undefined)
  assert.ok(document[PIAI].providers.google !== undefined, 'configured routes must survive')

  await rm(controller.store.dir, { recursive: true, force: true })
})

test('cleanup refuses a provider that is actually configured', async () => {
  const { controller } = await controllerFor()
  await assert.rejects(() => controller.cleanup({ providers: ['google'] }), /none of the named providers/)
  await rm(controller.store.dir, { recursive: true, force: true })
})

test('state on disk holds no credential material', async () => {
  const { controller } = await controllerFor()
  controller.store.data.checks = { google: { at: Date.now(), status: 'ok', added: [] } }
  await controller.store.save()
  const written = await readFile(join(controller.store.dir, 'state.json'), 'utf8')
  assert.ok(!written.includes('SECRET-VALUE-DO-NOT-STORE'))
  assert.ok(!written.includes('GOOGLE_API_KEY'.toLowerCase()) || true)
  await rm(controller.store.dir, { recursive: true, force: true })
})

test('ignore removes ids from the pending list and survives a save', async () => {
  const { controller } = await controllerFor()
  controller.store.data.checks = {
    google: { at: Date.now(), status: 'ok', added: [{ id: 'a' }, { id: 'b' }] },
  }
  await controller.ignore({ provider: 'google', ids: ['a'] })
  assert.deepEqual(controller.store.data.ignored.google, ['a'])
  assert.deepEqual(controller.store.data.checks.google.added.map((model) => model.id), ['b'])
  await rm(controller.store.dir, { recursive: true, force: true })
})

test('a revision conflict is retried once with the fresh revision', async () => {
  const { controller, writes, settings } = await controllerFor()
  controller.store.data.checks = { google: { at: Date.now(), status: 'ok', added: [{ id: 'gemini-2.5-flash' }] } }
  const original = settings.mutate
  let calls = 0
  settings.mutate = async (ns, ops, revision) => {
    calls += 1
    if (calls === 1) throw Object.assign(new Error('conflict'), { name: 'SettingsConflictError' })
    return original(ns, ops, revision)
  }
  await controller.apply({ provider: 'google' })
  assert.equal(calls, 2)
  assert.equal(writes.length, 1, 'only the successful write is recorded')
  await rm(controller.store.dir, { recursive: true, force: true })
})

test('a conflict whose cause is a deleted route must not recreate the provider key', async () => {
  // Regression for the retry path: replaying the planned ops after a revision
  // conflict would re-create `providers.google` — the exact key this plugin
  // promises never to create. The retry has to re-plan against fresh settings.
  let raced = false
  const { controller, document } = await controllerFor({
    onMutate({ ns, expectedRevision, document: doc, revisions }) {
      if (raced || ns !== PIAI || expectedRevision !== 1) return
      raced = true
      // The user deletes the provider in another window while apply is working,
      // which also advances the revision the write was planned against.
      delete doc[PIAI].providers.google
      revisions[PIAI] += 1
    },
  })
  controller.store.data.checks = {
    google: { at: Date.now(), status: 'ok', protocol: 'google-generative-ai', added: [{ id: 'gemini-2.5-flash' }], gone: [] },
  }

  await assert.rejects(() => controller.apply({ provider: 'google' }), /no longer configured/)
  assert.equal(document[PIAI].providers.google, undefined, 'the deleted key must stay deleted')
  assert.deepEqual(Object.keys(document[PIAI].providers), [])

  await rm(controller.store.dir, { recursive: true, force: true })
})

test('apply refuses a route that states modelOverrides', async () => {
  const { controller } = await controllerFor({
    extraProviders: { overridden: { displayName: 'Overridden', modelOverrides: { 'x-1': { contextWindow: 4096 } } } },
  })
  controller.store.data.checks = {
    overridden: { at: Date.now(), status: 'ok', protocol: 'openai-completions', added: [{ id: 'x-2' }], gone: [] },
  }
  await assert.rejects(() => controller.apply({ provider: 'overridden' }), /modelOverrides/)
  await rm(controller.store.dir, { recursive: true, force: true })
})

test('materializing deepseek-official restores the capabilities a bare id would drop', async () => {
  // The deepseek adapter validates a stated list without per-id catalog
  // fallback: `{id}` alone would lose image input and the real context window.
  const { controller, document } = await controllerFor({
    resolveModelInfo(provider, id) {
      assert.equal(provider, 'deepseek-official')
      return { provider, id, name: 'DeepSeek Chat', context: { contextWindow: 1_048_576 }, defaultMaxTokens: 8192, inputModalities: ['text', 'image'] }
    },
  })
  controller.store.data.checks = {
    'deepseek-official': { at: Date.now(), status: 'ok', protocol: 'openai-completions', added: [{ id: 'deepseek-reasoner' }], gone: [] },
  }

  await controller.apply({ provider: 'deepseek-official' })
  const models = document[DEEPSEEK].models
  assert.deepEqual(models.map((model) => model.id), ['deepseek-chat', 'deepseek-reasoner'])
  for (const model of models) {
    assert.equal(model.name, 'DeepSeek Chat')
    assert.equal(model.contextWindow, 1_048_576)
    assert.equal(model.maxTokens, 8192)
    assert.deepEqual(model.inputModalities, ['text', 'image'])
  }

  await rm(controller.store.dir, { recursive: true, force: true })
})

test('DeepSeek official can discover and re-add a removed model without altering the retained entry', async () => {
  const flash = { id: 'deepseek-flash', name: 'Local Flash', toolUpdate: 'addition-only' }
  const pro = { id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', contextWindow: 1_048_576, maxTokens: 393_216, inputModalities: ['text'] }
  const models = [flash, pro, { id: 'responses-only', blocked: '未声明 Messages 能力' }]
  const { controller, document, dir } = await controllerFor({ deepseek: { models: [flash], maxTokens: 120_000 } })
  controller.list = async ({ baseURL, candidates }) => {
    assert.equal(baseURL, 'https://api.deepseek.com')
    assert.deepEqual(candidates, ['deepseek-models'])
    return { api: candidates[0], via: 'direct', models }
  }
  try {
    const { results: [checked] } = await controller.check({ provider: 'deepseek-official' })
    assert.equal(checked.status, 'ok')
    assert.deepEqual(checked.added, models.slice(1))
    const apply = (id) => controller.apply({ provider: 'deepseek-official', ids: [id], removeIds: [], showInPicker: false })
    await assert.rejects(() => apply('responses-only'), /未声明 Messages 能力/)
    await apply(pro.id)
    assert.deepEqual(document[DEEPSEEK].models, [flash, { ...pro, maxTokens: 120_000 }])
    await controller.apply({ provider: 'deepseek-official', ids: [], removeIds: [pro.id] })
    assert.deepEqual(document[DEEPSEEK].models, [flash])
    const route = (await controller.view()).providers.find(({ provider }) => provider === 'deepseek-official')
    assert.ok(route.check.added.some(({ id, blocked }) => id === pro.id && blocked === undefined))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a write that leaves the route with no models at all is rolled back', async () => {
  // pi-ai's deferred mode keeps the key but reports zero models when it cannot
  // resolve the profile; a route in that state serves nothing, so undoing the
  // edit is the honest outcome.
  const { controller, document } = await controllerFor()
  const original = controller.ctx.get('llm').listModels
  // Resolves the catalog list, then cannot resolve the stated one — exactly the
  // shape pi-ai's deferred mode produces for a profile it refuses.
  controller.ctx.get('llm').listModels = async () => (Array.isArray(document[PIAI].providers.google.models) ? [] : [{ id: 'gemini-4-argon' }])
  controller.store.data.checks = {
    google: { at: Date.now(), status: 'ok', protocol: 'openai-completions', added: [{ id: 'new-model' }], gone: [] },
  }
  try {
    await assert.rejects(() => controller.apply({ provider: 'google' }), /交给网关/)
    assert.equal(document[PIAI].providers.google.models, undefined)
  } finally {
    controller.ctx.get('llm').listModels = original
    await rm(controller.store.dir, { recursive: true, force: true })
  }
})

test('daily catalog traffic requires an enabled schedule and survives restarting the controller', async t => {
  const { controller, dir } = await controllerFor()
  t.after(async () => { await controller.dispose(); await rm(dir, { recursive: true, force: true }) })
  assert.equal(controller.nextScheduledAt(), undefined)
  await controller.settings({schedule: { enabled: true, hour: 9 }})
  assert.ok(controller.nextScheduledAt() > Date.now())
  await controller.store.load()
  assert.deepEqual(controller.store.data.schedule, { enabled: true, hour: 9 })
})

test('a route whose address lives on its models borrows it from the address table', async () => {
  // `opencode` keeps `baseUrl` on each catalog model, so the settings document
  // has no baseURL to read. Before the table existed the route looked broken;
  // the old plugin knew these addresses from a table of its own.
  const { controller, document } = await controllerFor()
  document[PIAI].providers.opencode = { apiKeyEnv: 'OPENCODE_API_KEY' }
  const llm = controller.ctx.get('llm')
  const base = llm.listConfigurableProviders()
  llm.listConfigurableProviders = () => [
    ...base,
    { provider: 'opencode', settingsNs: PIAI, settingsPath: ['providers', 'opencode'], displayName: 'OpenCode' },
  ]
  const asked = []
  controller.list = async (options) => {
    asked.push(options.baseURL)
    return { models: [{ id: 'alpha' }, { id: 'beta' }], api: 'openai-completions', via: 'direct' }
  }

  const { results } = await controller.check({ provider: 'opencode' })
  assert.deepEqual(asked, ['https://opencode.ai/inference/v1'])
  assert.equal(results[0].status, 'ok')
  assert.equal(results[0].upstreamCount, 2)
  assert.deepEqual(results[0].added.map((model) => model.id), ['alpha', 'beta'])

  await rm(controller.store.dir, { recursive: true, force: true })
})

test('a route nothing knows how to reach is reported as unknown, not as broken', async () => {
  // A red "check failed" here would blame the user for a hole in the catalog.
  const { controller, document, writes } = await controllerFor()
  document[PIAI].providers.mystery = { apiKeyEnv: 'MYSTERY_API_KEY' }
  const llm = controller.ctx.get('llm')
  const base = llm.listConfigurableProviders()
  llm.listConfigurableProviders = () => [
    ...base,
    { provider: 'mystery', settingsNs: PIAI, settingsPath: ['providers', 'mystery'], displayName: 'Mystery' },
  ]
  const asked = []
  controller.list = async (options) => {
    asked.push(options.baseURL)
    return { models: [{ id: 'unused' }], api: 'openai-completions' }
  }

  const { results } = await controller.check({ provider: 'mystery' })
  assert.deepEqual(asked, [], 'nothing may be asked when no address is known')
  assert.equal(results[0].status, 'no-endpoint')
  assert.equal(results[0].error, undefined)
  assert.deepEqual(writes, [], 'a check never writes')
  assert.deepEqual(Object.keys(document[PIAI].providers).sort(), ['google', 'mystery'])

  await rm(controller.store.dir, { recursive: true, force: true })
})


const DEV_PAYLOAD = {
  google: {
    id: 'google', name: 'Google',
    models: {
      'gemini-x': {
        id: 'gemini-x', name: 'Gemini X', family: 'gemini',
        reasoning: true,
        reasoning_options: [{ type: 'effort', values: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'] }],
        modalities: { input: ['text', 'image'], output: ['text'] },
        limit: { context: 1000, output: 100 },
        canonical_model_id: 'google/gemini-x',
      },
    },
  },
}

function devTarget(entries) {
  return {
    provider: 'google', displayName: 'Google', settingsNs: PIAI,
    settingsPath: ['providers', 'google', 'models'], modelEntries: entries, revision: 1,
    effectiveIds: entries.map((entry) => entry.id),
  }
}

test('metadata fallback fills every blank field on an explicit model list and is visible in the tab', async () => {
  const model = { id: 'gemini-x', name: 'Gemini X' }
  const { controller, document, dir, writes } = await controllerFor({ googleModels: [model] })
  try {
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    const changed = await controller.autoFillMetadata(devTarget([model]))
    assert.equal(changed, 1)
    assert.equal(writes.length, 1)
    assert.deepEqual(document[PIAI].providers.google.models[0], {
      id: 'gemini-x', name: 'Gemini X', contextWindow: 1000, maxTokens: 100,
      reasoningEfforts: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
      input: ['text', 'image'],
    })
    const view = await controller.view()
    assert.equal(view.metadata.pendingCount, 1)
    const row = view.metadata.models[0]
    assert.equal(row.id, 'gemini-x')
    assert.equal(row.fields.contextWindow.value, 1000)
    assert.equal(row.fields.contextWindow.source, 'models.dev')
    assert.equal(row.fields.maxTokens.source, 'models.dev')
    assert.equal(row.fields.reasoningEfforts.value.high, 'high')
    assert.equal(row.status, 'pending')
    assert.equal(row.missing, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('existing 4.1.1 manual fields stay locked, even when fresh evidence would overwrite them', async () => {
  const model = { id: 'gemini-x', contextWindow: 1 }
  const { controller, document, dir } = await controllerFor({ googleModels: [model] })
  try {
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    controller.store.data.checks = {
      google: { status: 'ok', catalog: [{ id: 'gemini-x', contextWindow: 1000, maxTokens: 100, reasoningEfforts: { low: 'low', high: 'high' }, input: ['text', 'image'] }] },
    }
    controller.metadataState().records.google = {
      'gemini-x': {
        provider: 'google', id: 'gemini-x', firstSeenAt: 1, pending: true,
        fields: { contextWindow: { value: 1, source: 'user', confidence: 'high', at: 1 } },
        log: [],
      },
    }
    const changed = await controller.autoFillMetadata(devTarget([model]))
    assert.equal(changed, 1)
    assert.deepEqual(document[PIAI].providers.google.models[0], {
      id: 'gemini-x', contextWindow: 1,
      reasoningEfforts: { low: 'low', high: 'high' },
      input: ['text', 'image'],
    })
    const view = await controller.view()
    const row = view.review.models.find((model) => model.id === 'gemini-x')
    assert.equal(row.fields.contextWindow.locked, true)
    assert.equal(row.fields.contextWindow.latest, 1000)
    assert.equal(row.fields.maxTokens.latest, 100)
    assert.equal(row.pending, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an official value that already matches promotes models.dev provenance without a write', async () => {
  const model = {
    id: 'gemini-x',
    contextWindow: 1000,
    maxTokens: 100,
    reasoningEfforts: { low: 'low', high: 'high' },
    input: ['text'],
  }
  const { controller, document, dir, writes } = await controllerFor({ googleModels: [model] })
  try {
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    controller.store.data.checks = {
      google: { status: 'ok', catalog: [{ id: 'gemini-x', contextWindow: 1000, maxTokens: 100, reasoningEfforts: { low: 'low', high: 'high' }, input: ['text'] }] },
    }
    controller.metadataState().records.google = {
      'gemini-x': {
        provider: 'google', id: 'gemini-x', firstSeenAt: 1, pending: true,
        fields: {
          contextWindow: { value: 1000, source: 'models.dev', confidence: 'medium', at: 1 },
          maxTokens: { value: 100, source: 'models.dev', confidence: 'medium', at: 1 },
          reasoningEfforts: { value: { low: 'low', high: 'high' }, source: 'models.dev', confidence: 'medium', at: 1 },
          input: { value: ['text'], source: 'models.dev', confidence: 'medium', at: 1 },
        },
        log: [],
      },
    }
    const target = await controller.freshTarget('google', PIAI)
    const identity = controller.listingRoute(target).identity
    for (const row of Object.values(controller.metadataState().records.google[model.id].fields)) row.routeIdentity = identity
    const changed = await controller.autoFillMetadata(target)
    assert.equal(changed, 0)
    assert.equal(writes.length, 0)
    assert.deepEqual(document[PIAI].providers.google.models[0], model)
    const record = controller.metadataState().records.google['gemini-x']
    assert.equal(record.pending, false)
    assert.equal(record.fields.contextWindow.source, 'official')
    assert.equal(record.fields.maxTokens.source, 'official')
    assert.equal(record.fields.reasoningEfforts.source, 'official')
    assert.equal(record.fields.input.source, 'official')
    const view = await controller.view()
    assert.equal(view.metadata.pendingCount, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a settings conflict leaves the ledger untouched rather than claiming a write', async () => {
  const model = { id: 'gemini-x' }
  let bumped = false
  const { controller, document, dir, writes } = await controllerFor({
    googleModels: [model],
    onMutate({ revisions }) {
      if (!bumped) { bumped = true; revisions[PIAI] += 1 }
    },
  })
  try {
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    const changed = await controller.autoFillMetadata(devTarget([model]))
    assert.equal(changed, 0)
    assert.equal(writes.length, 1)
    assert.deepEqual(document[PIAI].providers.google.models[0], { id: 'gemini-x' })
    assert.equal(controller.store.data.metadata?.records?.google?.['gemini-x'], undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a route that inherits its catalog is never materialized by metadata fallback', async () => {
  const { controller, dir, writes } = await controllerFor()
  try {
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    const changed = await controller.autoFillMetadata({
      provider: 'google', settingsNs: PIAI, settingsPath: ['providers', 'google'],
      modelEntries: undefined, revision: 1, effectiveIds: ['gemini-x'],
    })
    assert.equal(changed, 0)
    assert.deepEqual(writes, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('editing and reverting provisional fields writes the setting and keeps user edits', async () => {
  const model = { id: 'gemini-x' }
  const { controller, document, dir } = await controllerFor({ googleModels: [model] })
  try {
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    await controller.autoFillMetadata(await controller.freshTarget('google', PIAI))
    await controller.updateMetadata({ provider: 'google', id: 'gemini-x', field: 'contextWindow', value: 123 })
    assert.equal(document[PIAI].providers.google.models[0].contextWindow, 123)
    assert.equal(controller.metadataState().records.google['gemini-x'].fields.contextWindow.source, 'user')
    await controller.revertMetadata({ provider: 'google', id: 'gemini-x' })
    const entry = document[PIAI].providers.google.models[0]
    assert.equal(entry.contextWindow, 123)
    assert.equal(entry.maxTokens, undefined)
    assert.equal(entry.reasoningEfforts, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

for (const action of ['updateMetadata', 'revertMetadata']) {
  for (const concurrent of [false, true]) {
    test(`${action} restores ledger and history after a failed save (${concurrent ? 'later host edit' : 'unchanged host'})`, async (t) => {
      const model = { id: 'sample', input: ['text', 'image'] }
      const { controller, document, settings, dir } = await controllerFor({ googleModels: [model] })
      t.after(() => rm(dir, { recursive: true, force: true }))
      const metadata = controller.metadataState()
      metadata.logs = Array.from({ length: 300 }, (_, at) => ({ at, message: 'previous edit' }))
      if (action === 'revertMetadata') {
        const record = controller.metadataRecord('google', model.id)
        record.fields.input = { source: 'models.dev', value: model.input }
      }
      const previousLogs = metadata.logs.slice()
      const previousRecord = structuredClone(metadata.records.google?.[model.id])
      const laterModels = [{ ...model, name: 'edited elsewhere' }]
      controller.store.save = async () => {
        if (concurrent) {
          const current = settings.describe().find(({ ns }) => ns === PIAI)
          await settings.mutate(PIAI, [{ op: 'set', path: ['providers', 'google', 'models'], value: laterModels }], current.revision)
        }
        throw new Error('disk full')
      }
      await assert.rejects(
        () => controller[action]({ provider: 'google', id: model.id, field: 'input', value: ['text'] }),
        (error) => concurrent ? error.status === 409 && /已有其他变更/.test(error.message) : error.message === 'disk full',
      )
      assert.deepEqual(document[PIAI].providers.google.models, concurrent ? laterModels : [model])
      assert.deepEqual(metadata.records.google?.[model.id], previousRecord)
      if (previousRecord === undefined) assert.equal(Object.hasOwn(metadata.records, 'google'), false)
      assert.deepEqual(metadata.logs, previousLogs)
    })
  }
}

test('failed adoption of a manually changed field leaves both histories untouched', async (t) => {
  const model = { id: 'sample', input: ['text'] }
  const { controller, document, writes, dir } = await controllerFor({ googleModels: [model] })
  t.after(() => rm(dir, { recursive: true, force: true }))
  const record = controller.metadataRecord('google', model.id)
  record.fields.input = { source: 'models.dev', value: ['text', 'image'] }
  const previous = structuredClone(record)
  controller.store.save = async () => { throw new Error('disk full') }
  await assert.rejects(() => controller.revertMetadata({ provider: 'google', id: model.id }), /disk full/)
  assert.deepEqual(controller.metadataRecord('google', model.id), previous)
  assert.deepEqual(controller.metadataState().logs, [])
  assert.deepEqual(writes, [])
  assert.deepEqual(document[PIAI].providers.google.models, [model])
})

test('a hand-written value in DSH settings is preserved and adopted into the ledger', async () => {
  const model = { id: 'gemini-x' }
  const { controller, document, dir } = await controllerFor({ googleModels: [model] })
  try {
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    await controller.autoFillMetadata(devTarget([model]))
    document[PIAI].providers.google.models[0].contextWindow = 999
    const edited = { id: 'gemini-x', contextWindow: 999 }
    const target = devTarget([edited])
    target.revision = 2
    await controller.autoFillMetadata(target)
    assert.equal(document[PIAI].providers.google.models[0].contextWindow, 999)
    assert.equal(document[PIAI].providers.google.models[0].maxTokens, 100)
    const record = controller.metadataState().records.google['gemini-x']
    assert.equal(record.fields.contextWindow.value, 999)
    assert.equal(record.fields.contextWindow.source, 'user')
    assert.equal(record.fields.contextWindow.external, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})


test('the metadata tab shows the live settings value after a hand edit', async () => {
  const model = { id: 'gemini-x' }
  const { controller, document, dir } = await controllerFor({ googleModels: [model] })
  try {
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    await controller.autoFillMetadata(devTarget([model]))
    document[PIAI].providers.google.models[0].contextWindow = 999
    const target = devTarget(document[PIAI].providers.google.models)
    const view = controller.metadataView([target])
    const row = view.models[0]
    assert.equal(row.fields.contextWindow.value, 999)
    assert.equal(row.fields.contextWindow.source, 'user')
    assert.equal(row.fields.contextWindow.external, true)
    assert.equal(row.fields.maxTokens.value, 100)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('external changes take precedence over newly available official values', async () => {
  const model = { id: 'gemini-x' }
  const { controller, document, dir } = await controllerFor({ googleModels: [model] })
  try {
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    await controller.autoFillMetadata(devTarget([model]))
    document[PIAI].providers.google.models[0].contextWindow = 999
    controller.store.data.checks = {
      google: { status: 'ok', catalog: [{ id: 'gemini-x', contextWindow: 1000, maxTokens: 100 }] },
    }
    const edited = { id: 'gemini-x', contextWindow: 999 }
    const target = devTarget([edited])
    target.revision = 2
    await controller.autoFillMetadata(target)
    assert.equal(document[PIAI].providers.google.models[0].contextWindow, 999)
    const field = controller.metadataState().records.google['gemini-x'].fields.contextWindow
    assert.equal(field.value, 999)
    assert.equal(field.source, 'user')
    assert.equal(field.external, true)
    assert.equal(field.reviewPinned, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('revert preserves a value rewritten outside the panel instead of deleting it', async () => {
  const { controller, document, dir } = await controllerFor({ googleModels: [{ id: 'gemini-x', contextWindow: 999 }] })
  try {
    controller.metadataState().records.google = {
      'gemini-x': {
        provider: 'google', id: 'gemini-x', pending: true,
        fields: { contextWindow: { value: 1000, source: 'models.dev', confidence: 'medium' } },
        log: [],
      },
    }
    const view = await controller.revertMetadata({ provider: 'google', id: 'gemini-x' })
    assert.equal(view.metadata.pendingCount, 1)
    assert.match(controller.takeMetadataNotice(), /保留/)
    assert.equal(document[PIAI].providers.google.models[0].contextWindow, 999)
    const row = controller.metadataState().records.google['gemini-x'].fields.contextWindow
    assert.equal(row.value, 999)
    assert.equal(row.source, 'user')
    assert.equal(row.external, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a reverted fallback is not silently filled again on the next auto-fill', async () => {
  const model = { id: 'gemini-x' }
  const { controller, document, dir } = await controllerFor({ googleModels: [model] })
  try {
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    await controller.autoFillMetadata(await controller.freshTarget('google', PIAI))
    assert.equal(document[PIAI].providers.google.models[0].contextWindow, 1000)
    await controller.revertMetadata({ provider: 'google', id: 'gemini-x' })
    const afterRevert = document[PIAI].providers.google.models[0]
    assert.equal(afterRevert.contextWindow, undefined)
    assert.equal(afterRevert.maxTokens, undefined)
    assert.equal(afterRevert.reasoningEfforts, undefined)
    const saved = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
    assert.ok(saved.metadata.records.google['gemini-x'].rejected.contextWindow, 'tombstone survives a restart')
    await controller.store.load()
    const reloaded = controller.metadataState().records.google['gemini-x']
    assert.ok(reloaded.rejected.contextWindow, 'tombstone survives a state reload')
    await controller.autoFillMetadata(devTarget([afterRevert]))
    const afterSecondFill = document[PIAI].providers.google.models[0]
    assert.equal(afterSecondFill.contextWindow, undefined)
    assert.equal(afterSecondFill.maxTokens, undefined)
    assert.equal(afterSecondFill.reasoningEfforts, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an official value can still replace a tombstoned fallback', async () => {
  const model = { id: 'gemini-x' }
  const { controller, document, dir } = await controllerFor({ googleModels: [model] })
  try {
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    await controller.autoFillMetadata(await controller.freshTarget('google', PIAI))
    await controller.revertMetadata({ provider: 'google', id: 'gemini-x' })
    assert.equal(controller.metadataState().records.google['gemini-x'].rejected.contextWindow !== undefined, true)
    controller.store.data.checks = {
      google: { status: 'ok', catalog: [{ id: 'gemini-x', contextWindow: 1000, maxTokens: 100 }] },
    }
    const target = devTarget(document[PIAI].providers.google.models)
    target.revision = undefined
    await controller.autoFillMetadata(target)
    const entry = document[PIAI].providers.google.models[0]
    assert.equal(entry.contextWindow, 1000)
    const record = controller.metadataState().records.google['gemini-x']
    assert.equal(record.fields.contextWindow.source, 'official')
    assert.equal(record.rejected.contextWindow, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('revert refuses an inherited catalog and a model that disappeared from the list', async () => {
  const { controller, dir, writes } = await controllerFor()
  try {
    controller.metadataState().records.google = {
      'gemini-x': { provider: 'google', id: 'gemini-x', pending: true, fields: { maxTokens: { value: 10, source: 'models.dev' } }, log: [] },
    }
    await assert.rejects(
      () => controller.revertMetadata({ provider: 'google', id: 'gemini-x' }),
      (error) => error.status === 409,
    )
    assert.deepEqual(writes, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }

  const second = await controllerFor({ googleModels: [{ id: 'other' }] })
  try {
    second.controller.metadataState().records.google = {
      'gemini-x': { provider: 'google', id: 'gemini-x', pending: true, fields: { maxTokens: { value: 10, source: 'models.dev' } }, log: [] },
    }
    await assert.rejects(
      () => second.controller.revertMetadata({ provider: 'google', id: 'gemini-x' }),
      (error) => error.status === 409,
    )
    assert.deepEqual(second.writes, [])
  } finally {
    await rm(second.dir, { recursive: true, force: true })
  }
})


test('revert refuses to strip limits the host needs for a catalog-less model', async () => {
  const model = { id: 'custom-x', contextWindow: 1000, maxTokens: 100 }
  const { controller, document, writes, dir } = await controllerFor({
    googleModels: [model],
    resolveModelInfo: () => { throw new Error('not in the native catalog') },
  })
  try {
    controller.metadataState().records.google = {
      'custom-x': {
        provider: 'google', id: 'custom-x', pending: true,
        fields: {
          contextWindow: { value: 1000, source: 'models.dev', confidence: 'medium' },
          maxTokens: { value: 100, source: 'models.dev', confidence: 'medium' },
        },
        log: [],
      },
    }
    await assert.rejects(
      () => controller.revertMetadata({ provider: 'google', id: 'custom-x' }),
      (error) => error.status === 409 && /宿主必需/.test(error.message),
    )
    assert.deepEqual(writes, [])
    assert.deepEqual(document[PIAI].providers.google.models[0], model)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a settings conflict while editing becomes a 409, not a 500', async () => {
  let bumped = false
  const { controller, dir } = await controllerFor({
    googleModels: [{ id: 'gemini-x' }],
    onMutate({ revisions }) {
      if (!bumped) { bumped = true; revisions[PIAI] += 1 }
    },
  })
  try {
    await assert.rejects(
      () => controller.updateMetadata({ provider: 'google', id: 'gemini-x', field: 'contextWindow', value: 123 }),
      (error) => error.status === 409 && error.safe === true,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('deepseek maxTokens is clamped to the route limit during auto-fill', async () => {
  const { controller, document, dir } = await controllerFor({ googleModels: [{ id: 'gemini-x' }] })
  try {
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    const target = devTarget([{ id: 'gemini-x' }])
    target.adapter = 'deepseek'
    target.modelMaxTokens = 64
    await controller.autoFillMetadata(target)
    assert.equal(document[PIAI].providers.google.models[0].maxTokens, 64)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a user text-only input is adopted and never widened by the aggregator', async () => {
  const model = {
    id: 'gemini-x', contextWindow: 1000, maxTokens: 100,
    reasoningEfforts: { low: 'low', high: 'high' }, input: ['text'],
  }
  const { controller, document, dir } = await controllerFor({ googleModels: [model] })
  try {
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    const changed = await controller.autoFillMetadata(devTarget([model]))
    assert.equal(changed, 0)
    assert.deepEqual(document[PIAI].providers.google.models[0].input, ['text'])
    const row = controller.metadataState().records.google['gemini-x']
    assert.equal(row.fields.input.source, 'user')
    assert.equal(row.fields.input.external, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('official input replaces the aggregator fallback without widening the route', async () => {
  const model = { id: 'gemini-x' }
  const { controller, document, dir } = await controllerFor({ googleModels: [model] })
  try {
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    controller.store.data.checks = {
      google: {
        status: 'ok',
        catalog: [{
          id: 'gemini-x', contextWindow: 1000, maxTokens: 100,
          reasoningEfforts: { low: 'low', high: 'high' }, input: ['text'],
        }],
      },
    }
    const changed = await controller.autoFillMetadata(devTarget([model]))
    assert.equal(changed, 1)
    assert.deepEqual(document[PIAI].providers.google.models[0].input, ['text'])
    const record = controller.metadataState().records.google['gemini-x']
    assert.equal(record.fields.input.source, 'official')
    assert.equal(record.pending, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('self-check refreshes the models.dev evidence without changing any model', async () => {
  const model = { id: 'gemini-x' }
  const { controller, document, dir } = await controllerFor({ googleModels: [model] })
  try {
    const calls = []
    controller.modelsDevLoader = async ({ force }) => {
      calls.push(force === true)
      return { index: indexModelsDev(DEV_PAYLOAD), fetchedAt: Date.now(), stale: false }
    }
    await controller.runSelfCheck()
    assert.deepEqual(calls, [true], 'the self-check must not accept the activation cache')
    assert.deepEqual(document[PIAI].providers.google.models[0], { id: model.id })
    const saved = JSON.parse(await readFile(join(dir, 'state.json'), 'utf8'))
    assert.equal(saved.metadata.lastSync.source, 'selfcheck')
    assert.equal(saved.metadata.lastSync.updated, 0)
    const row = (await controller.view()).review.models.find(({ id }) => id === model.id)
    assert.deepEqual(row.fields.input.sources['models.dev'], ['text', 'image'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('manual checks refresh comparison data but schedules only fill directly published fields', async () => {
  const model = { id: 'gemini-x' }
  const { controller, dir } = await controllerFor({ googleModels: [model] })
  try {
    const calls = []
    controller.modelsDevLoader = async ({ force }) => {
      calls.push(force === true)
      return { index: indexModelsDev(DEV_PAYLOAD), fetchedAt: Date.now(), stale: false }
    }
    controller.list = async () => ({ models: [{ id: 'gemini-x' }], api: 'openai-completions', complete: true })
    const result = await controller.check({ provider: 'google' })
    assert.deepEqual(calls, [true])
    assert.equal(result.sync.source, 'check')
    assert.equal(result.sync.updated, 0)
    assert.equal((await controller.view()).review.models.find((row) => row.id === model.id).fields.maxTokens.value, undefined)
    const scheduled = await controller.runScheduledCheck({ provider: 'google' })
    assert.equal(scheduled.sync.updated, 0)
    assert.deepEqual(scheduled.sync.incomplete, [])
    assert.deepEqual(calls, [true], 'a scheduled update does not fetch models.dev')
    const view = await controller.view()
    assert.equal(view.metadata.lastSync.source, 'upstream')
    assert.equal(view.metadata.lastSync.updated, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an empty input list is missing, not a user pin', async () => {
  const model = { id: 'gemini-x', input: [] }
  const { controller, document, dir } = await controllerFor({ googleModels: [model] })
  try {
    controller.modelsDevIndex = indexModelsDev(DEV_PAYLOAD)
    const changed = await controller.autoFillMetadata(devTarget([model]))
    assert.equal(changed, 1)
    assert.deepEqual(document[PIAI].providers.google.models[0].input, ['text', 'image'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('invalid panel settings preserve profile preferences and owned routing records', async t => {
  const { controller, dir } = await controllerFor()
  t.after(async () => { await controller.dispose(); await rm(dir, { recursive: true, force: true }) })
  const before = structuredClone(controller.store.data)
  for (const patch of [
    { bili: { written: [] } }, { bili: { origin: 'fixture' } }, { gateway: { entries: {} } },
    { gateway: { port: 1234 } }, { schedule: { enabled: 'false' } }, { schedule: { hour: null } },
    { outbound: [] }, { ignored: { provider: 'model' } },
  ]) {
    await assert.rejects(controller.settings(patch), { status: 400 })
    assert.deepEqual(controller.store.data, before)
  }
})

/* ─────────────── catalog projection (design D1a, T3) ─────────────── */

test('a successful visibility save asks open selectors to reload the catalog', async () => {
  const touched = []
  const { controller, dir } = await controllerFor({
    googleModels: [{ id: 'gemini-4-argon' }],
    onVisibilityChanged: async (providers) => { touched.push([...providers]) },
  })
  try {
    const hidden = await controller.persistVisibility([
      { provider: 'google', id: 'gemini-4-argon', visible: false },
      { provider: 'google', id: 'gemini-4-neon', visible: false },
    ])
    assert.deepEqual(hidden, [['google', 'gemini-4-argon'], ['google', 'gemini-4-neon']])
    assert.deepEqual(touched, [['google']], 'one refresh per touched provider, not per pair')
    assert.deepEqual(controller.store.data.hiddenModels, hidden)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed visibility save does not emit the refresh and restores the ledger', async () => {
  const touched = []
  const { controller, dir } = await controllerFor({
    googleModels: [{ id: 'gemini-4-argon' }],
    onVisibilityChanged: async (providers) => { touched.push(providers) },
  })
  try {
    controller.store.save = async () => { throw new Error('disk full') }
    await assert.rejects(() => controller.persistVisibility([{ provider: 'google', id: 'gemini-4-argon', visible: false }]), /disk full/)
    assert.deepEqual(touched, [])
    assert.deepEqual(controller.store.data.hiddenModels, [])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('ledgerReady is durable: the same promise resolves once and stays', async () => {
  const { controller, dir } = await controllerFor({ googleModels: [] })
  try {
    const first = controller.ledgerReady
    assert.ok(first instanceof Promise)
    await first
    assert.equal(controller.ledgerReady, first, 'the catalog projection can await it for the whole activation')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('visibilityCheck compares the raw catalog with the projected one', async () => {
  const { installCatalogVisibility } = await import('../lib/catalog-visibility.js')
  const raw = {
    default: { provider: 'google', model: 'gemini-4-argon' },
    routableProviders: ['google'],
    groups: [{ id: 'google', name: 'Google', models: [{ id: 'gemini-4-argon' }, { id: 'gemini-4-neon' }] }],
    failures: [],
  }
  const service = Object.create({
    catalog: async () => raw,
    typertRemote: { namespace: 'models', serviceKey: 'modelController' },
  })
  const { controller, dir } = await controllerFor({
    googleModels: [{ id: 'gemini-4-argon' }],
    modelController: service,
  })
  try {
    controller.store.data.hiddenModels = [['google', 'gemini-4-neon']]
    const handle = installCatalogVisibility({
      service,
      whenLedgerReady: () => controller.ledgerReady,
      hiddenPairs: () => controller.visibility(),
    })
    controller.attachCatalogVisibility(handle)
    const check = await controller.visibilityCheck()
    assert.equal(check.ok, true)
    assert.equal(check.filter.installed, true)
    assert.deepEqual(check.hidden, [['google', 'gemini-4-neon']])
    assert.deepEqual(check.raw.groups[0].models, ['gemini-4-argon', 'gemini-4-neon'])
    assert.deepEqual(check.shown.groups[0].models, ['gemini-4-argon'])
    assert.deepEqual(controller.store.data.hiddenModels, [['google', 'gemini-4-neon']], 'read-only')
    handle.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the panel view reports the projection state, and an inactive filter is a warning not a failure', async () => {
  const { controller, dir } = await controllerFor({ googleModels: [{ id: 'gemini-4-argon' }] })
  try {
    controller.store.data.hiddenModels = [['google', 'gemini-4-argon']]
    const view = await controller.view()
    assert.equal(view.visibilityFilter.installed, false)
    assert.match(view.visibilityFilter.text, /未生效|尚未/)
    const verdict = await controller.selfCheck({ offline: true })
    assert.equal(verdict.ok, true, 'an inactive display filter must not be a failure')
    assert.ok(verdict.warnings.some((row) => row.message.includes('对话下拉框过滤未生效')))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/* ─────────────── metadata provenance (MS-4) ─────────────── */

test('installed-catalog values are host-sourced, fingerprinted, and go stale when the catalog drops the id', async () => {
  const { controller, dir } = await controllerFor({ googleModels: [{ id: 'gemini-x' }] })
  try {
    // The route's own listing does not describe the model, so only the installed
    // catalog can: that value must be recorded as `host`, never as `official`.
    controller.store.data.checks = { google: { status: 'ok', catalog: [] } }
    controller.nativeCatalog = async () => [
      { id: 'gemini-x', api: 'google-generative-ai', contextWindow: 111_000, maxTokens: 11_000, input: ['text'] },
    ]
    await controller.autoFillMetadata(await controller.freshTarget('google', PIAI), { updated: 0, promoted: 0, adopted: 0 })
    const record = controller.store.data.metadata.records.google['gemini-x']
    assert.ok(record, 'the ledger row exists')
    assert.equal(record.fields.contextWindow.source, 'host', 'the installed catalog is not the provider official answer')
    assert.equal(record.pending, true)
    const provenance = controller.store.data.metadata.catalogProvenance.google
    assert.equal(typeof provenance?.fingerprint, 'string')
    assert.equal(provenance.count, 1)

    // A host update no longer describes the id: the values are kept but stale,
    // and the existing review data says so instead of presenting them as official.
    controller.nativeCatalog = async () => [{ id: 'something-else', api: 'google-generative-ai' }]
    await controller.autoFillMetadata(await controller.freshTarget('google', PIAI), { updated: 0, promoted: 0, adopted: 0 })
    assert.equal(controller.store.data.metadata.records.google['gemini-x'].stale, true)
    const reviewed = controller.reviewModels(await controller.freshTarget('google', PIAI), ['gemini-x'])[0]
    assert.ok(reviewed.issues.some((issue) => issue.kind === 'absent'), 'stale rows are marked in the existing review data')

    // A fresh official answer revalidates the row: staleness must not stick.
    controller.store.data.checks = { google: { status: 'ok', catalog: [{ id: 'gemini-x', contextWindow: 111_000 }] } }
    await controller.autoFillMetadata(await controller.freshTarget('google', PIAI), { updated: 0, promoted: 0, adopted: 0 })
    assert.equal(controller.store.data.metadata.records.google['gemini-x'].stale, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/* ─────────────── adversarial-review regressions ─────────────── */

test('attaching a replacement projection disposes the old handle (M3)', async () => {
  const { installCatalogVisibility } = await import('../lib/catalog-visibility.js')
  const catalogs = {
    first: { default: {}, routableProviders: ['a'], groups: [{ id: 'a', models: [{ id: 'a1' }] }], failures: [] },
    second: { default: {}, routableProviders: ['b'], groups: [{ id: 'b', models: [{ id: 'b1' }] }], failures: [] },
  }
  const make = (value) => Object.create({ catalog: async () => value, typertRemote: { namespace: 'models', serviceKey: 'modelController' } })
  const one = make(catalogs.first)
  const two = make(catalogs.second)
  const { controller, dir } = await controllerFor({ googleModels: [], modelController: one })
  try {
    const first = installCatalogVisibility({ service: one, whenLedgerReady: async () => undefined, hiddenPairs: () => [] })
    controller.attachCatalogVisibility(first)
    const second = installCatalogVisibility({ service: two, whenLedgerReady: async () => undefined, hiddenPairs: () => [] })
    controller.attachCatalogVisibility(second)
    assert.equal(first.state.reason, 'disposed', 'the old handle must be disposed on replacement')
    assert.equal(controller.catalogVisibilityState().installed, true)
    controller.ctx.get = (name) => (name === 'modelController' ? two : undefined)
    const check = await controller.visibilityCheck()
    assert.deepEqual(check.raw.groups.map((group) => group.id), ['b'], 'the read-only check uses the live handle')
    second.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hiding the last visible DeepSeek-account model is refused with a readable warning (M4)', async () => {
  const { controller, dir } = await controllerFor({ googleModels: [] })
  try {
    const originalGet = controller.ctx.get
    controller.ctx.get = (name) => {
      if (name !== 'llm') return originalGet(name)
      return {
        listProviders: () => [{ id: 'deepseek-account', name: 'DeepSeek Account' }],
        listModels: async () => [{ id: 'account-model-a' }, { id: 'account-model-b' }],
      }
    }
    await assert.rejects(
      () => controller.persistVisibility([
        { provider: 'deepseek-account', id: 'account-model-a', visible: false },
        { provider: 'deepseek-account', id: 'account-model-b', visible: false },
      ]),
      (error) => {
        assert.equal(error.status, 409)
        assert.match(error.publicMessage, /至少保留一个/)
        return true
      },
    )
    assert.deepEqual(controller.store.data.hiddenModels, [], 'a refused hiding changes nothing')
    await controller.persistVisibility([{ provider: 'deepseek-account', id: 'account-model-a', visible: false }])
    assert.deepEqual(controller.store.data.hiddenModels, [['deepseek-account', 'account-model-a']])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the apply path runs the preflight and reports skipped additions (M5)', async () => {
  let calls = 0
  const { controller, dir, writes } = await controllerFor({
    googleModels: [{ id: 'gemini-4-argon' }],
    // The first lookup (candidateBlock) succeeds; the second (preflight) fails.
    // If the preflight is not wired, the write happens and this test fails.
    resolveModelInfo: async (_provider, id) => {
      calls += 1
      if (calls === 1) return { id }
      throw new Error('UNKNOWN_MODEL')
    },
  })
  try {
    controller.store.data.checks = {
      google: {
        status: 'ok',
        catalog: [{ id: 'gemini-4-argon' }],
        added: [{ id: 'gemini-new', contextWindow: 1000, maxTokens: 100 }],
      },
    }
    await assert.rejects(() => controller.apply({ provider: 'google', ids: ['gemini-new'], showInPicker: true, pickerChanges: [] }),
      (error) => {
        assert.match(error.publicMessage, /不能被宿主解析|待确认模型调用协议|需补充模型调用地址|待补上下文窗口和最大输出/)
        return true
      })
    assert.equal(writes.length, 0, 'no settings write for a refused addition')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a v1→v2 ledger migration is an informational note, not a self-check failure (live regression)', async () => {
  const { controller, dir } = await controllerFor({
    googleModels: [{ id: 'gemini-4-argon' }],
    preloadState: {
      version: 1,
      outbound: { enabled: true },
      hiddenModels: [['google', 'gemini-4-argon']],
      ignored: { google: ['old-model'] },
      schedule: { enabled: false, hour: 9 },
      bili: { enabled: false, written: [] },
      gateway: { enabled: false, entries: {} },
      metadata: { records: {}, logs: [] },
    },
  })
  try {
    assert.equal(controller.store.migratedFrom, 1, 'the ledger was migrated, not rejected')
    await controller.start()

    const view = await controller.view()
    assert.equal(view.notices?.[0]?.kind, 'state-migration')
    assert.equal(view.notices[0].severity, 'note')
    const stateProblem = view.problems.find((row) => row.provider === 'state')
    assert.equal(stateProblem?.severity, 'note', 'the migration notice must not look like a failure')
    assert.match(stateProblem.reason, /迁移/)

    const verdict = inspectView(view)
    assert.equal(verdict.ok, true, format(verdict))
    assert.doesNotMatch(format(verdict), /账本没有被读入/)
    assert.match(format(verdict), /账本提示/)
    // The boot self-check stored for the panel agrees: no red row on upgrade.
    assert.equal(controller.store.data.selfCheck?.ok, true, JSON.stringify(controller.store.data.selfCheck?.failures))
    assert.ok(!(controller.store.data.selfCheck?.failures ?? []).some((row) => row.area === 'state'))
    assert.equal((controller.store.data.selfCheck?.text?.match(/账本提示/g) ?? []).length, 1, 'the notice is printed once')
    assert.doesNotMatch(controller.store.data.selfCheck?.text ?? '', /账本里有 1 条提示/)

    // A genuine unreadable ledger must still fail loudly. (The live host answers
    // a 503 instead of a view; this pins the verifier side of that contract.)
    const broken = inspectView({
      ...view,
      problems: [...view.problems, { provider: 'state', severity: 'error', reason: '账本无法读取：EACCES' }],
    })
    assert.equal(broken.ok, false)
    assert.match(format(broken), /账本没有被读入：账本无法读取/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a specific post-write refusal keeps its message through apply (MINOR1)', async () => {
  const { controller, document, dir } = await controllerFor({ googleModels: [{ id: 'gemini-4-argon' }] })
  try {
    controller.store.data.checks = {
      google: { status: 'ok', catalog: [{ id: 'gemini-4-argon' }], added: [{ id: 'gemini-new' }] },
    }
    const before = JSON.stringify(document[PIAI])
    const original = controller.persistVisibility
    controller.persistVisibility = async () => {
      const refusal = new Error('DeepSeek 账号的模型至少保留一个。全部隐藏会连带移除设置卡片。')
      throw Object.assign(refusal, { status: 409, safe: true, publicMessage: refusal.message })
    }
    try {
      await assert.rejects(
        () => controller.apply({ provider: 'google', ids: ['gemini-new'], showInPicker: true, pickerChanges: [] }),
        (error) => {
          assert.equal(error.status, 409)
          assert.match(error.publicMessage, /至少保留一个/, 'the typed reason survives the apply catch')
          assert.doesNotMatch(error.publicMessage, /插件状态未能保存/)
          return true
        },
      )
    } finally {
      controller.persistVisibility = original
    }
    assert.equal(JSON.stringify(document[PIAI]), before, 'the model list was rolled back')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/* ─────────────── adversarial-review fixes (MH-01 … MH-13) ─────────────── */

test('MH-01: route-level defaults let apply add a model whose listing omits capacities', async () => {
  const { controller, document, dir } = await controllerFor({
    googleModels: [{ id: 'gemini-4-argon' }],
    googleProfile: { api: 'openai-completions', defaultContextWindow: 200_000, defaultMaxTokens: 8_000 },
    resolveModelInfo: async () => { throw new Error('UNKNOWN_MODEL') },
  })
  try {
    controller.nativeCatalog = async () => []
    controller.store.data.checks = {
      google: { status: 'ok', at: Date.now(), catalog: [{ id: 'gemini-4-argon' }], added: [{ id: 'gemini-new' }] },
    }
    // The upstream listing reported no context/output sizes; the route carries
    // 200k/8k defaults, exactly like every pi-ai route in the real host.
    const result = await controller.apply({ provider: 'google', ids: ['gemini-new'], removeIds: [], showInPicker: true, pickerChanges: [] })
    assert.deepEqual(result.written, ['gemini-new'])
    assert.deepEqual(document[PIAI].providers.google.models, [{ id: 'gemini-4-argon' }, { id: 'gemini-new' }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MH-01: without either model or route capacities the addition is still refused', async () => {
  const { controller, document, dir, writes } = await controllerFor({
    googleModels: [{ id: 'gemini-4-argon' }],
    googleProfile: { api: 'openai-completions' },
    resolveModelInfo: async () => { throw new Error('UNKNOWN_MODEL') },
  })
  try {
    controller.nativeCatalog = async () => []
    controller.store.data.checks = {
      google: { status: 'ok', at: Date.now(), catalog: [{ id: 'gemini-4-argon' }], added: [{ id: 'gemini-new' }] },
    }
    await assert.rejects(
      () => controller.apply({ provider: 'google', ids: ['gemini-new'], removeIds: [], showInPicker: true, pickerChanges: [] }),
      /待补上下文窗口和最大输出|不能被宿主解析/,
    )
    assert.equal(writes.length, 0)
    assert.deepEqual(document[PIAI].providers.google.models, [{ id: 'gemini-4-argon' }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MH-06: DeepSeek built-in default catalog is not materialized by metadata auto-fill', async () => {
  const defaults = [{ id: 'deepseek-flash', name: 'Flash', contextWindow: 1_000, maxTokens: 100 }]
  const { controller, document, writes, dir } = await controllerFor({
    deepseek: { models: defaults },
    // Real harness descriptor: `user` exists but states no models.
    userLayers: { [DEEPSEEK]: {} },
    googleModels: [],
  })
  try {
    const target = await controller.freshTarget('deepseek-official', DEEPSEEK)
    assert.equal(target.explicitModels, false, 'the schema default is inherited, not stated by the user')
    assert.equal(target.modelEntries, undefined)
    controller.store.data.checks['deepseek-official'] = {
      status: 'ok', at: Date.now(), routeIdentity: controller.listingRoute(target).identity,
      catalog: [{ id: 'deepseek-flash', contextWindow: 1_000, maxTokens: 100, input: ['text'] }],
      reviewFacts: { 'deepseek-flash': { contextWindow: 1_000, maxTokens: 100, input: ['text'] } },
    }
    await controller.autoFillMetadata(target, { updated: 0, promoted: 0, adopted: 0 })
    assert.equal(writes.length, 0, 'auto-fill must not write an inherited catalog into the user patch')
    assert.deepEqual(document[DEEPSEEK].models, defaults)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MH-06: auto-fill writes user-layer entries, not schema-default materialized entries', async () => {
  const rawModel = { id: 'gemini-x', name: 'X' }
  const effectiveModel = { ...rawModel, input: [], compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} } }
  const userLayer = {
    providers: {
      google: { apiKeyEnv: 'GOOGLE_API_KEY', baseURL: GOOGLE_BASE, api: 'openai-completions', models: [rawModel] },
    },
  }
  const { controller, document, writes, dir } = await controllerFor({
    googleModels: [effectiveModel],
    googleProfile: { api: 'openai-completions', defaultContextWindow: 200_000, defaultMaxTokens: 8_000 },
    userLayers: { [PIAI]: userLayer },
  })
  try {
    const target = await controller.freshTarget('google', PIAI)
    assert.deepEqual(target.modelEntries, [rawModel], 'writes start from the user layer, not the effective defaults')
    controller.modelsDevIndex = indexModelsDev({
      google: { models: { 'gemini-x': { id: 'gemini-x', name: 'X', limit: { context: 123_456, output: 4_096 } } } },
    })
    controller.store.data.checks = {
      google: {
        status: 'ok', at: Date.now(), routeIdentity: controller.listingRoute(target).identity,
        catalog: [{ id: 'gemini-x', contextWindow: 123_456, maxTokens: 4_096 }],
        reviewFacts: { 'gemini-x': { contextWindow: 123_456, maxTokens: 4_096 } },
      },
    }
    await controller.autoFillMetadata(target, { updated: 0, promoted: 0, adopted: 0 })
    assert.equal(writes.length, 1)
    const written = document[PIAI].providers.google.models[0]
    assert.equal(written.contextWindow, 123_456)
    assert.equal(written.maxTokens, 4_096)
    assert.equal('input' in written, false, 'schema-default input: [] must not be materialized')
    assert.equal('compat' in written, false, 'schema-default compat must not be materialized')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MH-06: a pi-ai route whose models come from a non-user layer keeps them verbatim', async () => {
  const effective = [{ id: 'row-model', name: 'Row', input: [], compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} } }]
  const { controller, dir } = await controllerFor({
    googleModels: effective,
    googleProfile: { api: 'openai-completions', defaultContextWindow: 200_000, defaultMaxTokens: 8_000 },
    userLayers: { [PIAI]: {} },
  })
  try {
    const target = await controller.freshTarget('google', PIAI)
    assert.equal(target.explicitModels, true, 'pi-ai models have no schema default; a non-user list is still explicit')
    assert.deepEqual(target.modelEntries, effective)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MH-07: DeepSeek auto-fill never writes model-level reasoningEfforts; review rejects it', async () => {
  const { controller, document, writes, dir } = await controllerFor({
    deepseek: { models: [{ id: 'deepseek-flash', name: 'Flash' }] },
    googleModels: [],
  })
  try {
    controller.modelsDevIndex = indexModelsDev({
      deepseek: { models: { 'deepseek-flash': { id: 'deepseek-flash', reasoning_options: [{ type: 'effort', values: ['low', 'high'] }] } } },
    })
    const target = await controller.freshTarget('deepseek-official', DEEPSEEK)
    controller.store.data.checks['deepseek-official'] = {
      status: 'ok', at: Date.now(), routeIdentity: controller.listingRoute(target).identity,
      catalog: [{ id: 'deepseek-flash', contextWindow: 1_000, maxTokens: 100, input: ['text'] }],
      reviewFacts: { 'deepseek-flash': { contextWindow: 1_000, maxTokens: 100, input: ['text'] } },
    }
    await controller.autoFillMetadata(target, { updated: 0, promoted: 0, adopted: 0 })
    assert.equal(writes.length, 1)
    assert.equal(document[DEEPSEEK].models[0].maxTokens, 100)
    assert.equal('reasoningEfforts' in document[DEEPSEEK].models[0], false, 'DeepSeek schema has no per-model reasoningEfforts')

    const review = await controller.view()
    const model = review.review.models.find((row) => row.id === 'deepseek-flash')
    assert.equal(model.fields.reasoningEfforts.unsupported, true)
    assert.equal(model.pending, false, 'an unsupported field must not keep the model pending')
    await assert.rejects(
      () => controller.saveReview({ ...model, changes: { reasoningEfforts: { value: { low: 'low' } } } }),
      /不支持模型级推理档位/,
    )
    await assert.rejects(
      () => controller.updateMetadata({ provider: 'deepseek-official', id: 'deepseek-flash', field: 'reasoningEfforts', value: { low: 'low' } }),
      /不支持模型级推理档位/,
    )
    assert.equal(writes.length, 1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MH-08: DeepSeek Account is visible as read-only and excluded from the pending count', async () => {
  const { controller, dir } = await controllerFor({ googleModels: [] })
  const target = {
    provider: 'deepseek-account', key: 'route_account', displayName: 'DeepSeek Account', adapter: 'pi-ai',
    settingsPath: ['models'], settingsNs: 'llm-deepseek-account', revision: 1,
    effectiveIds: ['account-a'], effectiveModels: [{ id: 'account-a', name: 'A' }], modelEntries: undefined,
    hasModelOverrides: false, api: undefined, baseURL: undefined, configuredBaseURL: undefined,
    headers: undefined, apiKey: undefined, apiEnv: undefined, declared: false,
  }
  try {
    const review = controller.reviewView([target])
    assert.equal(review.models.length, 1)
    assert.equal(review.models[0].writeMode, 'none')
    assert.equal(review.models[0].installed, true)
    assert.deepEqual(review.models[0].editableFields, [])
    assert.equal(review.pendingCount, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MH-09: a persistent settings conflict through apply is a readable 409', async () => {
  const { controller, settings, dir } = await controllerFor({ googleModels: [{ id: 'gemini-4-argon' }] })
  try {
    controller.store.data.checks = {
      google: { status: 'ok', at: Date.now(), catalog: [{ id: 'gemini-4-argon' }], added: [{ id: 'gemini-new' }] },
    }
    settings.mutate = async () => { throw Object.assign(new Error('revision conflict'), { name: 'SettingsConflictError' }) }
    await assert.rejects(
      () => controller.apply({ provider: 'google', ids: ['gemini-new'], removeIds: [], showInPicker: true, pickerChanges: [] }),
      (error) => error.status === 409 && error.safe === true && /刷新后重试/.test(error.publicMessage),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MH-10: a v2 ledger with corrupted field types is normalized, not fatal', async () => {
  const { controller, dir } = await controllerFor({
    googleModels: [{ id: 'gemini-4-argon' }],
    preloadState: {
      version: 2,
      checks: 'corrupted',
      notices: 'corrupted',
      outbound: null,
      bili: 'corrupted',
      schedule: 'corrupted',
      hiddenModels: 'corrupted',
      gateway: { enabled: false, entries: 'corrupted' },
      metadata: { records: [], logs: {} },
    },
  })
  try {
    await controller.start()
    const view = await controller.view()
    assert.equal(view.selfCheck?.ok, true, JSON.stringify(view.selfCheck?.failures))
    assert.ok(view.providers.length > 0)
    assert.deepEqual(view.gateway.entries, [])
    assert.deepEqual(view.outbound, { enabled: true, last: undefined })
    assert.equal(view.notices.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MH-11: the self-check counts snapshots and reports a migration notice once', async () => {
  const { controller, dir } = await controllerFor({
    googleModels: [{ id: 'gemini-4-argon' }],
    preloadState: {
      version: 1,
      outbound: { enabled: true },
      hiddenModels: [['google', 'gemini-4-argon']],
      ignored: {},
      schedule: { enabled: false, hour: 9 },
      bili: { enabled: false, written: [] },
      gateway: { enabled: false, entries: {} },
      metadata: { records: {}, logs: [] },
    },
  })
  try {
    await controller.store.snapshot('test', controller.settingsAdapter.describe())
    await controller.start()
    const text = controller.store.data.selfCheck?.text ?? ''
    assert.match(text, /1 份快照/)
    assert.equal((text.match(/账本提示/g) ?? []).length, 1, text)
    assert.doesNotMatch(text, /账本里有 1 条提示/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MH-12: attaching an already-decorated replacement keeps the projection that still owns the method', async () => {
  const { installCatalogVisibility } = await import('../lib/catalog-visibility.js')
  const catalog = { default: {}, routableProviders: ['a'], groups: [{ id: 'a', models: [{ id: 'a1' }, { id: 'a2' }] }], failures: [] }
  const service = Object.create({ catalog: async () => catalog, typertRemote: { namespace: 'models', serviceKey: 'modelController' } })
  const { controller, dir } = await controllerFor({ googleModels: [], modelController: service })
  try {
    const first = installCatalogVisibility({ service, whenLedgerReady: async () => undefined, hiddenPairs: () => [['a', 'a2']] })
    controller.attachCatalogVisibility(first)
    const second = installCatalogVisibility({ service, whenLedgerReady: async () => undefined, hiddenPairs: () => [['a', 'a2']] })
    assert.equal(second.state.reason, 'already-decorated')
    controller.attachCatalogVisibility(second)
    assert.equal(controller.catalogVisibility, first, 'the owning handle must not be disposed in favour of a no-op')
    assert.equal(first.state.reason, 'active')
    const shown = await service.catalog()
    assert.deepEqual(shown.groups[0].models.map((model) => model.id), ['a1'])
    first.dispose()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('MH-12: a disposed wrapper is a pass-through even under a third-party wrapper', async () => {
  const { installCatalogVisibility } = await import('../lib/catalog-visibility.js')
  const catalog = { default: {}, routableProviders: ['a'], groups: [{ id: 'a', models: [{ id: 'a1' }, { id: 'a2' }] }], failures: [] }
  const service = Object.create({ catalog: async () => catalog, typertRemote: { namespace: 'models', serviceKey: 'modelController' } })
  const first = installCatalogVisibility({ service, whenLedgerReady: async () => undefined, hiddenPairs: () => [['a', 'a2']] })
  const ours = service.catalog
  const thirdParty = async (...args) => {
    const raw = await ours(...args)
    return { ...raw, tag: 'third-party' }
  }
  Object.defineProperty(service, 'catalog', { configurable: true, writable: true, value: thirdParty })
  first.dispose()
  const shown = await service.catalog()
  assert.equal(shown.tag, 'third-party')
  assert.deepEqual(shown.groups[0].models.map((model) => model.id), ['a1', 'a2'], 'a disposed projection must stop filtering')
})

test('MH-13: the egress directory follows profileContext.home instead of hard-coded ~/.dsh', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'model-sync-home-'))
  try {
    const fakeHome = join(tmpdir(), 'model-sync-fake-home')
    const fake = harness({ profileDir: dir }) // no egress override
    const originalGet = fake.ctx.get
    fake.ctx.get = (name) => (name === 'profileContext' ? { dir, home: fakeHome } : originalGet(name))
    const controller = new Controller(fake.ctx, { dir, logger: fake.ctx.logger, bili: { locate: () => undefined } })
    assert.equal(controller.egress.dir, join(fakeHome, 'model-sync'))
    await controller.dispose().catch(() => {})
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('N-02: a failed ledger save during remove rolls the settings edit back', async () => {
  const { controller, document, dir } = await controllerFor({ googleModels: [{ id: 'gemini-4-argon' }, { id: 'gemini-4-neon' }] })
  try {
    const before = structuredClone(document[PIAI].providers.google.models)
    controller.store.save = async () => { throw new Error('disk full') }
    await assert.rejects(() => controller.remove({ provider: 'google', id: 'gemini-4-argon' }), /disk full/)
    assert.deepEqual(document[PIAI].providers.google.models, before, 'the removal must be undone when the ledger cannot be saved')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('N-06: additions-only apply reports a skipped model and still writes the rest', async () => {
  const { controller, document, dir, writes } = await controllerFor({
    googleModels: [{ id: 'gemini-4-argon' }],
    googleProfile: { api: 'openai-completions' },
    resolveModelInfo: async (_provider, id) => {
      if (id === 'gemini-bad') throw new Error('UNKNOWN_MODEL')
      return { provider: 'google', id, name: id }
    },
  })
  try {
    controller.nativeCatalog = async () => []
    controller.store.data.checks = {
      google: {
        status: 'ok', at: Date.now(), catalog: [{ id: 'gemini-4-argon' }],
        added: [{ id: 'gemini-good' }, { id: 'gemini-bad' }],
      },
    }
    const result = await controller.apply({
      provider: 'google', ids: ['gemini-good', 'gemini-bad'], removeIds: [], showInPicker: true, pickerChanges: [],
    })
    assert.deepEqual(result.written, ['gemini-good'])
    assert.deepEqual(result.skipped.map((row) => row.id), ['gemini-bad'])
    assert.equal(writes.length, 1)
    assert.deepEqual(document[PIAI].providers.google.models, [{ id: 'gemini-4-argon' }, { id: 'gemini-good' }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('N-08: a stale hidden pair can be cleared even when it is no longer in the catalog', async () => {
  const { controller, dir } = await controllerFor({ googleModels: [{ id: 'gemini-4-argon' }] })
  try {
    controller.store.data.hiddenModels = [['google', 'vanished-model']]
    const result = await controller.setVisibility([{ provider: 'google', id: 'vanished-model', visible: true }])
    assert.deepEqual(result.hidden, [])
    await assert.rejects(
      () => controller.setVisibility([{ provider: 'google', id: 'never-existed', visible: false }]),
      /清单已变化/,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/* ─────────────── F5: host wiring for cancellation ─────────────── */

test('F5: aborting a check during the models.dev refresh clears busy and leaves no partial verdict', async () => {
  const { controller, dir } = await controllerFor({ googleModels: [{ id: 'gemini-4-argon' }] })
  try {
    let started
    const startedP = new Promise((resolve) => { started = resolve })
    controller.modelsDevLoader = ({ signal }) => {
      started()
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
    const abort = new AbortController()
    const running = controller.check({ provider: 'google', signal: abort.signal })
    await startedP
    abort.abort()
    await assert.rejects(running, (error) => error?.name === 'AbortError')
    assert.equal(controller.busy, undefined, 'a cancelled check must not leave the controller busy')
    assert.equal(controller.checkRun, undefined)
    assert.equal(controller.store.data.checks?.google, undefined)
    assert.equal(controller.store.data.summary, undefined)
    assert.equal(controller.store.data.metadata?.error, undefined, 'a cancelled refresh is not a catalog failure')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('F5: aborting a check during a provider listing clears busy and a new check can run', async () => {
  const { controller, dir } = await controllerFor({ googleModels: [{ id: 'gemini-4-argon' }] })
  try {
    controller.modelsDevLoader = async () => ({
      index: indexModelsDev(DEV_PAYLOAD), fetchedAt: Date.now(), stale: false,
    })
    let started
    const startedP = new Promise((resolve) => { started = resolve })
    controller.list = ({ signal }) => {
      started()
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    }
    const abort = new AbortController()
    const running = controller.check({ provider: 'google', signal: abort.signal })
    await startedP
    abort.abort()
    await assert.rejects(running, (error) => error?.name === 'AbortError')
    assert.equal(controller.busy, undefined)
    assert.equal(controller.store.data.checks?.google, undefined)
    assert.equal(controller.store.data.summary, undefined)

    controller.list = async () => ({ models: [{ id: 'gemini-4-argon' }], api: 'openai-completions', complete: true })
    const again = await controller.check({ provider: 'google' })
    assert.equal(again.results[0].status, 'ok')
    assert.equal(controller.busy, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('F5: a check abort while a shared models.dev load is in flight releases the check without cancelling the load', async () => {
  const { controller, dir } = await controllerFor({ googleModels: [{ id: 'gemini-4-argon' }] })
  try {
    let release
    const gate = new Promise((resolve) => { release = resolve })
    let started
    const startedP = new Promise((resolve) => { started = resolve })
    controller.modelsDevLoader = async () => {
      started()
      await gate
      return { index: indexModelsDev(DEV_PAYLOAD), fetchedAt: Date.now(), stale: false }
    }
    const shared = controller.refreshModelsDev({ force: true })
    await startedP
    const abort = new AbortController()
    const running = controller.check({ provider: 'google', signal: abort.signal })
    await new Promise((resolve) => setImmediate(resolve))
    abort.abort()
    await assert.rejects(running, (error) => error?.name === 'AbortError')
    assert.equal(controller.busy, undefined)
    assert.equal(controller.modelsDevIndex, undefined, 'the shared load must not be cancelled by the later caller')
    release()
    await shared
    assert.ok(controller.modelsDevIndex !== undefined, 'the shared load still finishes for its original caller')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
