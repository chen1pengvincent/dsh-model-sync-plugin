/**
 * T1 — pure catalog projection tests (design D1a).
 *
 * The projection is the only code path that can change what the chat model menu
 * sees, so its failure direction must be provable: invalid input returns
 * `undefined` (the caller returns the raw catalog), and a valid one loses only
 * hidden rows, never a field the wire schema documents.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import {
  LEDGER_WAIT_MS,
  describeVisibilityState,
  filterCatalog,
  inspectCatalogFilter,
  installCatalogVisibility,
  isCatalogShape,
  probeCatalogService,
} from '../lib/catalog-visibility.js'

/** A representative `ModelCatalog` value. */
function catalog(overrides = {}) {
  return {
    default: { provider: 'alpha', model: 'a-1', reasoningEffort: 'high' },
    routableProviders: ['alpha', 'beta'],
    groups: [
      {
        id: 'alpha',
        name: 'Alpha',
        models: [
          { id: 'a-1', name: 'A1', reasoning: { efforts: [{ id: 'high', name: 'High' }] } },
          { id: 'a-2', name: 'A2', badge: 'new' },
        ],
      },
      { id: 'beta', name: 'Beta', models: [{ id: 'b-1', name: 'B1' }] },
    ],
    failures: [{ id: 'gamma', name: 'Gamma', message: 'boom' }],
    ...overrides,
  }
}

/**
 * The real service keeps `catalog` on its prototype (the decoration exists to
 * shadow it), so the tests must too: an own method would be a conflict.
 */
function serviceWith(implementation) {
  return Object.create({
    catalog: implementation,
    typertRemote: { namespace: 'models', serviceKey: 'modelController' },
  })
}

test('hidden rows are removed and empty groups are dropped', () => {
  const input = catalog()
  const shown = filterCatalog(input, [['alpha', 'a-2'], ['beta', 'b-1']])
  assert.deepEqual(shown.groups.map((group) => group.id), ['alpha'])
  assert.deepEqual(shown.groups[0].models.map((model) => model.id), ['a-1'])
  assert.deepEqual(shown.routableProviders, ['alpha'])
})

test('default and failures are preserved verbatim, including a hidden default', () => {
  const input = catalog()
  // Hiding the model the deployment default names is allowed: the schema does
  // not require the default to be listed, and the selector has a defined
  // fallback for "current selection absent from the catalog".
  const shown = filterCatalog(input, [['alpha', 'a-1'], ['alpha', 'a-2']])
  assert.deepEqual(shown.default, input.default)
  assert.deepEqual(shown.failures, input.failures)
  assert.deepEqual(shown.groups.map((group) => group.id), ['beta'])
})

test('auxiliary metadata is preserved verbatim when Automatic names a hidden model', () => {
  const slots = [
    {
      id: 'session-title',
      label: 'Session title',
      defaultModel: { provider: 'alpha', model: 'a-1' },
      defaultEffort: 'medium',
    },
  ]
  // DSH 0.4 resolves auxiliary work from the unfiltered registry and the
  // adapter listing. Rewriting the preview here would make the settings page
  // disagree with what Automatic actually runs.
  for (const automatic of [{ provider: 'alpha', model: 'a-1' }, 'primary', null]) {
    const input = catalog({ auxiliarySlots: slots, auxiliaryAutomatic: automatic })
    const shown = filterCatalog(input, [['alpha', 'a-1'], ['alpha', 'a-2']])
    assert.deepEqual(shown.groups.map((group) => group.id), ['beta'])
    assert.equal(shown.auxiliarySlots, slots)
    assert.equal(shown.auxiliaryAutomatic, automatic)
  }
})

test('unknown hidden pairs are ignored', () => {
  const shown = filterCatalog(catalog(), [['nope', 'missing'], ['alpha', 'not-listed']])
  assert.equal(shown.groups.length, 2)
  assert.equal(shown.groups[0].models.length, 2)
})

test('invalid pairs and invalid catalogs are tolerated', () => {
  const input = catalog()
  assert.equal(filterCatalog(input, undefined), input)
  assert.equal(filterCatalog(input, [[1, 2], 'x', ['only-one']]), input)
  assert.equal(filterCatalog({ groups: 'nope' }, [['a', 'b']]), undefined)
  assert.equal(filterCatalog(null, []), undefined)
  assert.equal(isCatalogShape(input), true)
  assert.equal(isCatalogShape({ groups: [] }), false)
})

test('the input catalog is never mutated', () => {
  const input = catalog()
  const before = structuredClone(input)
  filterCatalog(input, [['alpha', 'a-1']])
  assert.deepEqual(input, before)
})

test('the projection is identity when every pair is already visible', () => {
  const input = catalog()
  // Returning the very same object is observable by the host: it means "no
  // change", which leaves caching and identity comparisons untouched.
  assert.equal(filterCatalog(input, []), input)
  assert.equal(filterCatalog(input, [['alpha', 'ghost']]), input)
})

test('probe rejects anything that is not the models namespace service', () => {
  assert.deepEqual(probeCatalogService(undefined), { ok: false, reason: 'service-shape' })
  assert.deepEqual(probeCatalogService({ catalog() {} }), { ok: false, reason: 'binding' })
  const service = {
    catalog() {},
    typertRemote: { namespace: 'models', serviceKey: 'modelController' },
  }
  assert.deepEqual(probeCatalogService(service), { ok: true })
  assert.deepEqual(probeCatalogService({
    catalog() {}, typertRemote: { namespace: 'models', serviceKey: 'other' },
  }), { ok: false, reason: 'binding' })
})

test('describeVisibilityState always yields readable text', () => {
  assert.equal(describeVisibilityState({ installed: true, reason: 'active' }), '已生效')
  assert.match(describeVisibilityState({ installed: false, reason: 'binding' }), /契约/)
  assert.equal(describeVisibilityState({ installed: false, reason: 'not-a-reason' }), '未启用')
})

test('inspectCatalogFilter proves hidden pairs are absent from the shown catalog', () => {
  const raw = catalog()
  const shown = filterCatalog(raw, [['alpha', 'a-2']])
  const check = inspectCatalogFilter({ raw, shown, hidden: [['alpha', 'a-2']], state: { installed: true } })
  assert.equal(check.ok, true)
  const broken = inspectCatalogFilter({ raw, shown: raw, hidden: [['alpha', 'a-2']], state: { installed: true } })
  assert.equal(broken.ok, false)
  assert.match(broken.failures[0], /仍在/)
  const inactive = inspectCatalogFilter({ raw, shown: raw, hidden: [['alpha', 'a-2']], state: { installed: false, reason: 'binding' } })
  assert.equal(inactive.ok, false)
  assert.ok(inactive.failures.some((row) => row.includes('未生效')))
})

test('install wraps the service, filters and restores on dispose', async () => {
  const service = serviceWith(async () => catalog())
  const hidden = [['alpha', 'a-2']]
  const handle = installCatalogVisibility({
    service,
    whenLedgerReady: async () => undefined,
    hiddenPairs: () => [['alpha', 'a-2'], ['beta', 'b-1']],
    onDiagnostic() {},
  })
  try {
    assert.equal(handle.state.reason, 'active')
    const value = await service.catalog()
    assert.deepEqual(value.groups.map((group) => group.id), ['alpha'])
    assert.deepEqual(value.routableProviders, ['alpha'])
    // The captured original still answers the unfiltered catalog.
    assert.equal((await handle.raw()).groups.length, 2)
  } finally {
    handle.dispose()
  }
  assert.equal(Object.getOwnPropertyDescriptor(service, 'catalog'), undefined)
  assert.equal((await service.catalog()).groups.length, 2)
  assert.equal(handle.state.reason, 'disposed')
})

test('a second install reports the conflict and never overwrites', async () => {
  const service = serviceWith(async () => catalog())
  const first = installCatalogVisibility({ service, hiddenPairs: () => [], whenLedgerReady: async () => undefined })
  try {
    const second = installCatalogVisibility({ service, hiddenPairs: () => [], whenLedgerReady: async () => undefined })
    assert.equal(second.state.reason, 'already-decorated')
    second.dispose()
    // Disposing the second handle did not remove the first wrapper.
    const value = await service.catalog()
    assert.equal(value.groups.length, 2)
  } finally {
    first.dispose()
  }
})

test('a ledger failure degrades to the raw catalog and reports once', async () => {
  const service = serviceWith(async () => catalog())
  const diagnostics = []
  const handle = installCatalogVisibility({
    service,
    whenLedgerReady: async () => { throw new Error('ledger gone') },
    hiddenPairs: () => [['alpha', 'a-1']],
    onDiagnostic: (row) => diagnostics.push(row),
  })
  try {
    const value = await service.catalog()
    assert.equal(value.groups.length, 2, 'the raw catalog is returned unchanged')
    const again = await service.catalog()
    assert.equal(again.groups.length, 2)
    assert.equal(diagnostics.length, 1, 'the same failure is reported once')
    assert.equal(diagnostics[0].reason, 'ledger')
    assert.equal(handle.state.installed, false)
  } finally {
    handle.dispose()
  }
})

test('a broken catalog shape is returned raw, never thrown', async () => {
  const service = serviceWith(async () => ({ surprise: true }))
  const handle = installCatalogVisibility({ service, whenLedgerReady: async () => undefined, hiddenPairs: () => [['a', 'b']] })
  try {
    assert.deepEqual(await service.catalog(), { surprise: true })
    assert.equal(handle.state.reason, 'filter')
  } finally {
    handle.dispose()
  }
})

test('the original rejection is passed through unchanged', async () => {
  const failure = new Error('provider exploded')
  const service = serviceWith(async () => { throw failure })
  const handle = installCatalogVisibility({ service, whenLedgerReady: async () => undefined, hiddenPairs: () => [] })
  try {
    await assert.rejects(() => service.catalog(), (error) => error === failure)
  } finally {
    handle.dispose()
  }
})

test('a missing or renamed method yields a diagnostic and no throw', () => {
  const diagnostics = []
  const handle = installCatalogVisibility({
    service: { renmaed: () => {} },
    hiddenPairs: () => [],
    onDiagnostic: (row) => diagnostics.push(row),
  })
  assert.equal(handle.state.reason, 'service-shape')
  assert.equal(diagnostics[0].reason, 'service-shape')
  assert.doesNotThrow(() => handle.dispose())
  assert.equal(LEDGER_WAIT_MS, 2_000)
})

test('N-08: an inactive filter is not a failure when every hidden pair is already gone from the catalog', () => {
  const raw = catalog()
  const check = inspectCatalogFilter({
    raw, shown: raw, hidden: [['alpha', 'long-gone']], state: { installed: false, reason: 'binding' },
  })
  assert.equal(check.ok, true)
  assert.ok(check.notes.some((row) => row.includes('已不在当前目录')))
})
