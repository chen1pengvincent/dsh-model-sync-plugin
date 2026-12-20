import assert from 'node:assert/strict'
import test from 'node:test'

import { Controller } from '../lib/controller.js'

const ns = 'llm-pi-ai'
const provider = 'example'
const id = 'flash'
const override = { provider, id, field: 'name', value: 'New' }

/** No profile reads or writes. RC4 adds defaults to effective values only. */
function harness({ legacy = false } = {}) {
  const user = { providers: { [provider]: { apiKeyEnv: 'EXAMPLE_API_KEY' } } }
  const state = { revision: 1, user, writes: [] }
  const settings = {
    describe() {
      const value = structuredClone(user)
      state.overlay?.(value)
      if (!legacy) for (const row of Object.values(value.providers)) {
        for (const entry of row.models ?? Object.values(row.modelOverrides ?? {})) {
          entry.input ??= []
          entry.compat ??= { chatTemplateKwargs: {}, chatTemplateArgs: {} }
        }
      }
      return [{ ns, revision: state.revision, value, ...(legacy ? {} : { user: structuredClone(user) }) }]
    },
    async mutate(namespace, ops, revision) {
      assert.equal(namespace, ns)
      assert.equal(revision, state.revision)
      state.writes.push(structuredClone(ops))
      for (const { path, op, value } of ops) {
        let parent = user
        for (const key of path.slice(0, -1)) parent = parent[key] ??= {}
        if (op === 'unset') delete parent[path.at(-1)]
        else parent[path.at(-1)] = structuredClone(value)
      }
      state.revision++
      state.onWrite?.()
    },
  }
  const native = [{ id, name: 'Original', contextWindow: 1_000_000, maxTokens: 384_000 }]
  const services = {
    settings,
    llm: {
      listConfigurableProviders: () => [{
        provider, settingsNs: ns, settingsPath: ['providers', provider], defaultBaseURL: 'https://example.test/v1',
      }],
      listModels: async () => native,
    },
  }
  const controller = new Controller({ get: (name) => services[name] }, {
    dir: '/in-memory/model-sync', nativeCatalog: async () => native,
  })
  controller.store.snapshot = async () => {}
  controller.store.save = async () => {}
  return { controller, state, row: user.providers[provider] }
}

const failSave = async () => { throw new Error('disk full') }

for (const legacy of [false, true]) {
  test('a failed override cannot lose a sibling inserted during readback (' + (legacy ? 'legacy' : 'RC4') + ')', async () => {
    for (const advancesRevision of [true, false]) {
      const { controller, state, row } = harness({ legacy })
      state.onWrite = () => {
        state.onWrite = undefined
        row.modelOverrides[id].maxTokens = 200_000
        if (advancesRevision) state.revision++
      }
      controller.store.save = failSave
      await assert.rejects(controller.overrideField(override), /未能安全恢复/)
      assert.equal(row.modelOverrides[id].maxTokens, 200_000)
      assert.equal(state.writes.length, 1)
      assert.equal(controller.adoptionView().overrides.length, 0)
    }
  })
}

test('releasing one override cannot roll back a concurrent sibling edit', async () => {
  const { controller, state, row } = harness()
  row.modelOverrides = { [id]: { maxTokens: 150_000 } }
  await controller.overrideField(override)
  state.onWrite = () => {
    state.onWrite = undefined
    row.modelOverrides[id].maxTokens = 200_000
  }
  controller.store.save = failSave
  await assert.rejects(controller.revertOverride(override), /未能安全恢复/)
  assert.deepEqual(row.modelOverrides[id], { maxTokens: 200_000 })
  assert.equal(state.writes.length, 2)
})

test('a second revision before readback blocks rollback even when the provider still matches', async () => {
  const { controller, state } = harness()
  state.onWrite = () => { state.revision++ }
  controller.store.save = failSave
  await assert.rejects(controller.overrideField(override), /未能安全恢复/)
  assert.equal(state.writes.length, 1)
})

test('RC4 override rollback restores the original user fields without copying schema defaults', async () => {
  const { controller, state, row } = harness()
  row.modelOverrides = { [id]: { maxTokens: 200_000 } }
  const before = structuredClone(state.user)
  controller.store.save = failSave
  await assert.rejects(controller.overrideField(override), /原配置已恢复/)
  assert.deepEqual(state.user, before)
  assert.equal(state.writes.length, 2)
  assert.deepEqual(state.writes[1], [{ op: 'set', path: ['providers', provider, 'modelOverrides'],
    value: { [id]: { maxTokens: 200_000 } } }])
})

test('a changed user layer cannot be hidden by an unchanged effective overlay during snapshot', async () => {
  const { controller, row, state } = harness()
  state.overlay = (value) => { value.providers[provider].displayName = 'Overlay' }
  controller.store.snapshot = async () => { row.displayName = 'New local value' }
  await assert.rejects(controller.overrideField(override), /其他操作修改/)
  assert.equal(state.writes.length, 0)
  assert.equal(row.displayName, 'New local value')
})

test('a failed override of an inherited route does not materialize that route in the user layer', async () => {
  const { controller, state } = harness()
  delete state.user.providers[provider]
  state.overlay = (value) => {
    value.providers[provider] = { apiKeyEnv: 'EXAMPLE_API_KEY', ...value.providers[provider] }
  }
  controller.store.save = failSave
  await assert.rejects(controller.overrideField(override), /原配置已恢复/)
  assert.deepEqual(state.user.providers, {})
  assert.deepEqual(state.writes[1], [{ op: 'unset', path: ['providers', provider] }])
})

test('failed RC4 temporary model edits and retirement restore the exact authored provider', async () => {
  const { controller, state } = harness()
  const candidate = {
    provider, id: 'new-model', manual: true, api: 'openai-completions',
    contextWindow: 100_000, maxTokens: 10_000, input: ['text'],
  }
  const { adopted } = await controller.adoptModel(candidate)
  const before = structuredClone(state.user)
  controller.store.save = failSave
  await assert.rejects(controller.adoptModel({
    ...candidate, existingProvider: adopted.provider, changes: { name: { mode: 'manual', value: 'Edited' } },
  }), /原配置已恢复/)
  assert.deepEqual(state.user, before)
  await assert.rejects(controller.retireAdoption({ provider: adopted.provider }), /原配置已恢复/)
  assert.deepEqual(state.user, before)
  assert.equal(state.writes.length, 5)
})
