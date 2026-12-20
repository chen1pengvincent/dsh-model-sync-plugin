import assert from 'node:assert/strict'
import test from 'node:test'

import { configuredProxyHosts, configuredTargets } from '../lib/targets.js'

function harness() {
  const providers = {
    custom: { baseURL: 'https://custom.example/v1' },
    local: { baseURL: 'http://localhost:7999' },
    broken: {},
    empty: {},
    env: {},
    opencode: {},
    duplicate: {},
    invalid: { baseURL: 'bad-address' },
  }
  const listed = []
  const credentials = []
  const services = {
    settings: { describe: () => [{ ns: 'adapter', value: { providers }, revision: 7 }] },
    llm: {
      listConfigurableProviders: () => [...Object.keys(providers), 'unconfigured'].map((provider) => ({
        provider, settingsNs: 'adapter', settingsPath: ['providers', provider],
        nativeAuth: { env: [provider] },
        defaultBaseURL: provider === 'opencode' ? undefined : 'https://retry.example',
        baseURLEnv: provider === 'env' ? ['DSH_MODEL_SYNC_TEST_TARGET_URL'] : undefined,
      })),
      async listModels(provider) {
        listed.push(provider)
        if (provider === 'broken') throw new Error('unavailable')
        if (provider === 'empty') return []
        return [{ id: provider }]
      },
    },
    credentials: { resolve(key) {
      credentials.push(key)
      return 'fixture'
    } },
  }
  return { ctx: { get: (name) => services[name] }, listed, credentials, providers }
}

test('scoped enumeration matches the full target with no unrelated model or credential reads', async () => {
  const { ctx, listed, credentials } = harness()
  const full = await configuredTargets(ctx)
  assert.deepEqual(full.problems.map((row) => row.provider), ['broken'])
  listed.length = credentials.length = 0
  const scoped = await configuredTargets(ctx, 'custom')
  assert.deepEqual(scoped, { targets: full.targets.filter((row) => row.provider === 'custom'), problems: [] })
  assert.deepEqual(await configuredTargets(ctx, 'unconfigured'), { targets: [], problems: [] })
  assert.deepEqual(listed, ['custom'])
  assert.deepEqual(credentials, ['custom'])
})

test('user-layer model lists win over materialized schema defaults', async () => {
  const defaults = [{ id: 'deepseek-flash' }, { id: 'deepseek-v4-pro' }]
  const descriptors = [
    { ns: 'deepseek', revision: 1, value: { models: defaults }, user: {} },
    {
      ns: 'pi',
      revision: 1,
      value: { providers: {
        custom: { baseURL: 'https://custom.example', models: [{ id: 'effective' }, { id: 'row' }] },
        overlay: { baseURL: 'https://overlay.example', models: [{ id: 'row-model' }] },
      } },
      user: { providers: { custom: { baseURL: 'https://custom.example', models: [{ id: 'usr' }] } } },
    },
  ]
  const entries = [
    { provider: 'deepseek-official', settingsNs: 'deepseek', settingsPath: [] },
    { provider: 'custom', settingsNs: 'pi', settingsPath: ['providers', 'custom'] },
    { provider: 'overlay', settingsNs: 'pi', settingsPath: ['providers', 'overlay'] },
  ]
  const ctx = {
    get(name) {
      if (name === 'settings') return { describe: () => structuredClone(descriptors) }
      if (name === 'llm') return { listConfigurableProviders: () => entries, listModels: async (p) => [{ id: p }] }
      return undefined
    },
  }
  const { targets } = await configuredTargets(ctx)
  const deepseek = targets.find((row) => row.provider === 'deepseek-official')
  assert.equal(deepseek.explicitModels, false)
  assert.equal(deepseek.modelEntries, undefined)
  assert.deepEqual(targets.find((row) => row.provider === 'custom').modelEntries, [{ id: 'usr' }])
  assert.deepEqual(targets.find((row) => row.provider === 'overlay').modelEntries, [{ id: 'row-model' }])
})

test('schema-default empty models array is treated as inherited rather than explicit', async () => {
  const settings = { describe: () => [{ ns: 'adapter', value: { providers: { emptyList: { baseURL: 'https://empty.example', models: [] }, explicit: { baseURL: 'https://explicit.example', models: [{ id: 'm' }] } } }, revision: 1 }] }
  const llm = {
    listConfigurableProviders: () => [
      { provider: 'emptyList', settingsNs: 'adapter', settingsPath: ['providers', 'emptyList'] },
      { provider: 'explicit', settingsNs: 'adapter', settingsPath: ['providers', 'explicit'] },
    ],
    async listModels(provider) { return provider === 'explicit' ? [{ id: 'm' }] : [{ id: 'default' }] },
  }
  const ctx = { get: (name) => name === 'settings' ? settings : name === 'llm' ? llm : undefined }
  const { targets } = await configuredTargets(ctx)
  const empty = targets.find((row) => row.provider === 'emptyList')
  const explicit = targets.find((row) => row.provider === 'explicit')
  assert.equal(empty.explicitModels, false)
  assert.equal(empty.modelEntries, undefined)
  assert.equal(explicit.explicitModels, true)
  assert.deepEqual(explicit.modelEntries, [{ id: 'm' }])
})

test('empty or schema-default modelOverrides shells do not count as effective overrides', async () => {
  const schemaDefaults = { input: [], compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} } }
  const settings = {
    describe: () => [{
      ns: 'adapter',
      value: {
        providers: {
          shell: { baseURL: 'https://shell.example', modelOverrides: { m: {} } },
          schemaDefaults: { baseURL: 'https://schema.example', modelOverrides: { m: schemaDefaults } },
          effective: { baseURL: 'https://effective.example', modelOverrides: { m: {}, n: { name: 'Renamed' } } },
          userWins: { baseURL: 'https://user.example', modelOverrides: { m: { maxTokens: 99 } } },
        },
      },
      revision: 1,
      user: {
        providers: {
          shell: { modelOverrides: { m: {} } },
          schemaDefaults: { modelOverrides: { m: schemaDefaults } },
          userWins: { modelOverrides: { m: {} } },
        },
      },
    }],
  }
  const llm = {
    listConfigurableProviders: () => ['shell', 'schemaDefaults', 'effective', 'userWins'].map((provider) => ({
      provider, settingsNs: 'adapter', settingsPath: ['providers', provider],
    })),
    async listModels() { return [{ id: 'm' }] },
  }
  const ctx = { get: (name) => name === 'settings' ? settings : name === 'llm' ? llm : undefined }
  const { targets } = await configuredTargets(ctx)
  assert.equal(targets.find((row) => row.provider === 'shell').hasModelOverrides, false)
  assert.equal(targets.find((row) => row.provider === 'schemaDefaults').hasModelOverrides, false)
  assert.equal(targets.find((row) => row.provider === 'effective').hasModelOverrides, true)
  assert.equal(targets.find((row) => row.provider === 'userWins').hasModelOverrides, false)
  assert.deepEqual(targets.find((row) => row.provider === 'effective').modelOverrides, { m: {}, n: { name: 'Renamed' } })
})

test('egress checks only eligible managed routes, preserves host order and never resolves credentials', async (t) => {
  const { ctx, listed, credentials, providers } = harness()
  const saved = process.env.DSH_MODEL_SYNC_TEST_TARGET_URL
  t.after(() => {
    if (saved === undefined) delete process.env.DSH_MODEL_SYNC_TEST_TARGET_URL
    else process.env.DSH_MODEL_SYNC_TEST_TARGET_URL = saved
  })
  process.env.DSH_MODEL_SYNC_TEST_TARGET_URL = 'https://env.example'
  const hosts = ['OpenCode.ai', 'absent.example', 'env.example', 'retry.example', 'custom.example']
  assert.deepEqual(await configuredProxyHosts(ctx, hosts), ['OpenCode.ai', 'env.example', 'retry.example', 'custom.example'])
  assert.deepEqual(listed, ['custom', 'broken', 'empty', 'env', 'opencode', 'duplicate'])
  assert.deepEqual(credentials, [])
  delete providers.duplicate
  listed.length = 0
  assert.deepEqual(await configuredProxyHosts(ctx, ['retry.example']), [])
  assert.deepEqual(listed, ['broken', 'empty'])
})
