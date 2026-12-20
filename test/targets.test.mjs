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

test('route defaults and user-layer model lists are exposed without materializing schema defaults', async () => {
  const { configuredTargets } = await import('../lib/targets.js')
  const deepseekDefaults = [{ id: 'deepseek-flash', name: 'Flash' }, { id: 'deepseek-v4-pro', name: 'Pro' }]
  const effectivePi = [{ id: 'eff', name: 'Eff', input: [], compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} } }]
  const descriptors = [
    { ns: 'llm-deepseek', revision: 1, value: { models: deepseekDefaults, maxTokens: 1_000, defaultContextWindow: 5_000 }, user: {} },
    {
      ns: 'llm-pi-ai', revision: 2,
      value: {
        providers: {
          custom: {
            api: 'openai-completions', baseURL: 'https://gw.example/v1',
            defaultContextWindow: 200_000, defaultMaxTokens: 8_000,
            compat: { maxTokensField: 'max_tokens', forceAdaptiveThinking: true },
            reasoning: 'high',
            models: effectivePi,
          },
          'override-only': {
            api: 'openai-completions', baseURL: 'https://override.example/v1',
            modelOverrides: { installed: { maxTokens: 99 } },
          },
        },
      },
      user: { providers: { custom: { api: 'openai-completions', baseURL: 'https://gw.example/v1', models: [{ id: 'usr', name: 'Usr' }] } } },
    },
    { ns: 'overlay', revision: 1, value: { providers: { row: { api: 'openai-completions', baseURL: 'https://row.example/v1', models: [{ id: 'row-model' }] } } }, user: {} },
  ]
  const entries = [
    { provider: 'deepseek-official', settingsNs: 'llm-deepseek', settingsPath: [], displayName: 'DeepSeek' },
    { provider: 'custom', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'custom'], displayName: 'Custom' },
    { provider: 'override-only', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'override-only'], displayName: 'Override' },
    { provider: 'row', settingsNs: 'overlay', settingsPath: ['providers', 'row'], displayName: 'Row' },
  ]
  const ctx = {
    get(name) {
      if (name === 'settings') return { describe: () => structuredClone(descriptors) }
      if (name === 'llm') return {
        listConfigurableProviders: () => entries,
        listModels: async (provider) => [{ id: `${provider}-served` }],
      }
      if (name === 'credentials') return { resolve: async () => 'fixture' }
      return undefined
    },
  }
  const { targets } = await configuredTargets(ctx)
  const deepseek = targets.find((row) => row.provider === 'deepseek-official')
  assert.equal(deepseek.explicitModels, false, 'schema defaults are inherited, not user-stated')
  assert.equal(deepseek.modelEntries, undefined)
  assert.equal(deepseek.defaultContextWindow, 5_000)
  assert.equal(deepseek.defaultMaxTokens, 1_000)

  const custom = targets.find((row) => row.provider === 'custom')
  assert.equal(custom.explicitModels, true)
  assert.deepEqual(custom.modelEntries, [{ id: 'usr', name: 'Usr' }], 'the user layer wins over effective defaults')
  assert.equal(custom.defaultContextWindow, 200_000)
  assert.equal(custom.defaultMaxTokens, 8_000)
  assert.deepEqual(custom.compat, { maxTokensField: 'max_tokens', forceAdaptiveThinking: true })
  assert.equal(custom.reasoning, 'high')
  assert.equal(deepseek.compat, undefined)
  assert.equal(deepseek.reasoning, undefined)

  const row = targets.find((row) => row.provider === 'row')
  assert.equal(row.explicitModels, true, 'pi-ai models coming from a provider row/overlay are still stated')
  assert.deepEqual(row.modelEntries, [{ id: 'row-model' }])

  const override = targets.find((row) => row.provider === 'override-only')
  assert.equal(override.explicitModels, false)
  assert.equal(override.modelEntries, undefined)
  assert.deepEqual(override.modelOverrides, { installed: { maxTokens: 99 } })
})

test('foreign legacy keys are only read from LLM adapter namespaces', async () => {
  const { foreignProviderKeys, llmProviderNamespaces } = await import('../lib/targets.js')
  const descriptors = [
    { ns: 'adapter', revision: 1, value: { providers: { google: { baseURL: 'https://g.example' }, 'legacy-chat': { baseURL: 'https://old.example' } } } },
    { ns: 'other-plugin', revision: 1, value: { providers: { unrelated: { endpoint: 'https://x.example' }, 'unrelated-chat': {} } } },
  ]
  const ctx = {
    get(name) {
      if (name === 'settings') return { describe: () => descriptors }
      if (name === 'llm') return {
        listConfigurableProviders: () => [{ provider: 'google', settingsNs: 'adapter', settingsPath: ['providers', 'google'] }],
      }
      return undefined
    },
  }
  assert.deepEqual([...llmProviderNamespaces(ctx)], ['adapter'])
  assert.deepEqual(foreignProviderKeys(ctx), ['legacy-chat'], 'another plugin\'s providers table is not ours')
})

test('an empty schema-default models array is inherited, not an explicit list', async () => {
  const descriptors = [{
    ns: 'llm-pi-ai', revision: 1,
    value: { providers: { 'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY', models: [], modelOverrides: {} } } },
    user: { providers: { 'opencode-go': { apiKeyEnv: 'OPENCODE_GO_API_KEY' } } },
  }]
  const ctx = {
    get(name) {
      if (name === 'settings') return { describe: () => structuredClone(descriptors) }
      if (name === 'llm') return {
        listConfigurableProviders: () => [{ provider: 'opencode-go', settingsNs: 'llm-pi-ai', settingsPath: ['providers', 'opencode-go'], displayName: 'OpenCode Go' }],
        listModels: async () => [{ id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash 1017' }],
      }
      if (name === 'credentials') return { resolve: async () => 'fixture' }
      return undefined
    },
  }
  const { targets } = await configuredTargets(ctx)
  const target = targets.find((row) => row.provider === 'opencode-go')
  assert.equal(target.explicitModels, false)
  assert.equal(target.modelEntries, undefined)
  assert.equal(target.hasModelOverrides, false)
  assert.deepEqual(target.modelOverrides, {})
})
