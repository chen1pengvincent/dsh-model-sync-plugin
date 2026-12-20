import assert from 'node:assert/strict'
import test from 'node:test'

import { Controller } from '../lib/controller.js'

const previous = [{ id: 'flash' }, { id: 'second', name: 'Local', maxTokens: 1024 }]
const written = [{ id: 'flash', name: 'Edited' }, previous[1]]

/** Mirror the two layers observed in redacted RC4 settings snapshots. */
function harness(adapter = 'pi-ai') {
  const deepseek = adapter === 'deepseek'
  const provider = deepseek ? 'deepseek-official' : 'example'
  const ns = deepseek ? 'llm-deepseek' : 'llm-pi-ai'
  const settingsPath = deepseek ? [] : ['providers', provider]
  const target = { adapter, settingsNs: ns, settingsPath: [...settingsPath, 'models'] }
  const wrap = (models) => deepseek ? { models } : { providers: { [provider]: { models } } }
  const defaults = deepseek ? { inputModalities: ['text'] }
    : { input: [], compat: { chatTemplateKwargs: {}, chatTemplateArgs: {} } }
  const state = { revision: 0, writes: [] }
  function load(models) {
    state.user = structuredClone(models)
    state.effective = models.map((row) => structuredClone({ ...defaults, ...row }))
  }
  load(previous)
  const settings = {
    describe({ redactSecrets }) {
      assert.equal(redactSecrets, true)
      return [{ ns, revision: state.revision, value: wrap(state.effective),
        ...(state.legacy ? {} : { user: wrap(state.user) }) }]
    },
    async mutate(namespace, [op], revision) {
      assert.equal(namespace, ns)
      assert.deepEqual(op.path, target.settingsPath)
      assert.equal(op.op, 'set')
      if (revision !== state.revision) throw new Error('revision conflict')
      state.writes.push({ revision, models: structuredClone(op.value) })
      load(op.value)
      state.revision++
    },
  }
  const dir = '/in-memory/model-sync'
  const services = {
    profileContext: { home: dir }, settings,
    credentials: { resolve: async () => undefined },
    launchEnvironment: { get: () => undefined },
    llm: {
      listConfigurableProviders: () => [{ provider, settingsNs: ns, settingsPath }],
      listModels: async () => state.effective,
    },
  }
  const controller = new Controller({ get: (name) => services[name] }, { dir, nativeCatalog: async () => [] })
  controller.store.snapshot = async () => {}
  controller.store.save = async () => { throw new Error('disk full') }
  return { controller, provider, target, state, load }
}

for (const adapter of ['pi-ai', 'deepseek']) {
  test(`failed metadata save restores the exact ${adapter} user list despite RC4 defaults`, async () => {
    const { controller, provider, state } = harness(adapter)
    await assert.rejects(controller.updateMetadata({
      provider, id: 'flash', field: 'name', value: 'Edited',
    }), /disk full/)
    assert.deepEqual(state.writes, [{ revision: 0, models: written }, { revision: 1, models: previous }])
    assert.deepEqual(state.user, previous)
    assert.equal(controller.store.data.metadata.records[provider], undefined)
  })
}

test('a metadata rollback needs the exact authored list, a matching effective list and the same revision', async () => {
  for (const change of [
    (state) => { state.revision++ },
    (state) => { state.user = undefined },
    (state) => { state.user[1].name = 'Changed elsewhere' },
    (state) => { state.user[0].input = [] },
    (state) => { state.effective[1].maxTokens = 4096 },
    (state) => { state.effective[0].input = ['image'] },
    (state) => { state.effective[0].compat.chatTemplateArgs = { enabled: false } },
    (state) => { state.effective.reverse() },
    (state) => { state.legacy = true },
  ]) {
    const { controller, target, state, load } = harness()
    load(written)
    change(state)
    await assert.rejects(controller.rollbackMetadataWrite(target, previous, written, 0),
      { status: 409 }, change.toString())
    assert.deepEqual(state.writes, [])
  }
})

test('a legacy host without a user layer can roll back only an exact effective match', async () => {
  const { controller, target, state } = harness()
  state.legacy = true
  state.effective = structuredClone(written)
  await controller.rollbackMetadataWrite(target, previous, written, 0)
  assert.deepEqual(state.writes, [{ revision: 0, models: previous }])
})

test('a second revision before read-back prevents rollback even when the entire model list still matches', async () => {
  const { controller, target, state, load } = harness()
  load(written)
  state.revision = 2
  await assert.rejects(controller.rollbackMetadataWrite({ ...target, revision: 0 }, previous, written, 2),
    { status: 409 })
  assert.deepEqual(state.writes, [])
})

test('reverting a DeepSeek input fallback verifies the deletion without materializing the effective text default', async () => {
  const { controller, provider, state, load } = harness('deepseek')
  load([{ id: 'flash', inputModalities: ['text', 'image'] }])
  const record = controller.metadataRecord(provider, 'flash')
  record.fields.input = { source: 'models.dev', value: ['text', 'image'] }
  let saved = 0
  controller.store.save = async () => { saved++ }
  controller.view = async () => ({})
  await controller.revertMetadata({ provider, id: 'flash' })
  assert.equal(saved, 1)
  assert.deepEqual(state.user, [{ id: 'flash' }])
  assert.deepEqual(state.effective, [{ id: 'flash', inputModalities: ['text'] }])
  assert.equal(record.fields.input, undefined)
  assert.ok(record.rejected.input)
})

test('the DeepSeek text default cannot conceal a retained setting or a changed sibling', () => {
  for (const change of [
    (state) => { state.user[0].inputModalities = ['text'] },
    (state) => { state.user = undefined },
    (state) => { state.effective[0].inputModalities = ['image'] },
    (state) => { state.effective[1].name = 'Changed elsewhere' },
  ]) {
    const { controller, target, state } = harness('deepseek')
    const before = [{ id: 'flash', inputModalities: ['text', 'image'] }, previous[1]]
    change(state)
    assert.throws(() => controller.metadataCommitRevision(target, before, previous), { status: 409 }, change.toString())
  }
})
