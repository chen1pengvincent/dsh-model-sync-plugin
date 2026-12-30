/**
 * T2 — decoration mechanism against the host's own Cordis (design D1a).
 *
 * The unit tests in `catalog-visibility.test.mjs` prove the filter. This file
 * proves the part that cannot be proven with a plain object: that
 * `Object.defineProperty` on the service proxy really lands on the registered
 * service instance, that the decorated method is what a caller context sees,
 * that the captured `bind(service)` keeps the provider context's injects, and
 * that `delete` restores the prototype method exactly.
 *
 * It imports the *installed* `@deepseek-ai/cordis` from the shipped `app.asar`
 * and skips on a checkout without that payload — a machine without DSH is
 * still a valid development machine.
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

import { asarModules } from '../scripts/asar.mjs'
import { filterCatalog, installCatalogVisibility } from '../lib/catalog-visibility.js'

const MODULES = asarModules()
const CORDIS = join(MODULES, '@deepseek-ai', 'cordis', 'lib', 'index.js')
const skip = existsSync(CORDIS) ? false : 'the shipped app.asar payload is not available here'

/** A two-model catalog; `alpha/a2` is the hidden row. */
function catalogValue() {
  return {
    default: { provider: 'alpha', model: 'a1' },
    routableProviders: ['alpha'],
    groups: [{ id: 'alpha', name: 'Alpha', models: [{ id: 'a1', name: 'A1' }, { id: 'a2', name: 'A2' }] }],
    failures: [],
    auxiliarySlots: [
      {
        id: 'session-title',
        label: 'Session title',
        defaultModel: { provider: 'alpha', model: 'a2' },
        defaultEffort: 'medium',
      },
    ],
    auxiliaryAutomatic: { provider: 'alpha', model: 'a2' },
  }
}

/**
 * Build a real Cordis app with a `modelController` service whose method reads a
 * service only its own fiber injects — the property `buildModelCatalog`
 * depends on (`this.ctx.llm`).
 */
async function buildApp() {
  const { Context, Service } = await import(pathToFileURL(CORDIS).href)
  class FakeLlm extends Service {
    static inject = []
    constructor(ctx) {
      super(ctx, 'llm')
      this.label = 'fake-llm'
    }
  }
  class ModelController extends Service {
    static inject = ['llm']
    constructor(ctx) {
      super(ctx, 'modelController')
      this.typertRemote = { namespace: 'models', serviceKey: 'modelController' }
    }
    async catalog() {
      if (this.ctx.llm?.label !== 'fake-llm') throw new Error('the provider context lost its injects')
      return catalogValue()
    }
  }
  const root = new Context()
  root.plugin(FakeLlm)
  await new Promise((resolve) => setTimeout(resolve, 5))
  root.plugin(ModelController)
  await new Promise((resolve) => setTimeout(resolve, 10))
  return {
    root,
    service: root.get('modelController'),
    // The Typert gateway reads the method off a caller-derived context; this
    // reproduces that access shape without a gateway.
    caller: () => root.extend({ invocation: { id: 1 } }).get('modelController'),
  }
}

test('the decoration filters what a gateway-shaped caller receives', { skip }, async () => {
  const { service, caller } = await buildApp()
  assert.deepEqual(await caller().catalog().then((value) => value.groups[0].models.length), 2)
  const handle = installCatalogVisibility({
    service,
    whenLedgerReady: async () => undefined,
    hiddenPairs: () => [['alpha', 'a2']],
    onDiagnostic() {},
  })
  try {
    assert.equal(handle.state.reason, 'active')
    const shown = await caller().catalog()
    assert.deepEqual(shown.groups[0].models.map((model) => model.id), ['a1'])
    assert.deepEqual(shown, filterCatalog(catalogValue(), [['alpha', 'a2']]))
    // The bound original still answers the unfiltered catalog.
    assert.equal((await handle.raw()).groups[0].models.length, 2)
  } finally {
    handle.dispose()
  }
})

test('dispose restores the prototype method exactly', { skip }, async () => {
  const { service, caller } = await buildApp()
  const before = await caller().catalog()
  const handle = installCatalogVisibility({
    service,
    whenLedgerReady: async () => undefined,
    hiddenPairs: () => [['alpha', 'a2']],
    onDiagnostic() {},
  })
  assert.equal(typeof Object.getOwnPropertyDescriptor(service, 'catalog')?.value, 'function', 'our wrapper owns the method')
  handle.dispose()
  assert.equal(Object.getOwnPropertyDescriptor(service, 'catalog'), undefined, 'only our own descriptor is removed')
  assert.deepEqual(await caller().catalog(), before)
  assert.equal(typeof Object.getPrototypeOf(service).catalog, 'function')
})

test('a second install on the same service reports the conflict', { skip }, async () => {
  const { service } = await buildApp()
  const first = installCatalogVisibility({ service, whenLedgerReady: async () => undefined, hiddenPairs: () => [] })
  try {
    const second = installCatalogVisibility({ service, whenLedgerReady: async () => undefined, hiddenPairs: () => [] })
    assert.equal(second.state.reason, 'already-decorated')
    second.dispose()
    assert.notEqual(Object.getOwnPropertyDescriptor(service, 'catalog'), undefined, 'the first decoration survived')
  } finally {
    first.dispose()
  }
})

test('the caller still gets every catalog field after the projection', { skip }, async () => {
  const { service, caller } = await buildApp()
  const handle = installCatalogVisibility({
    service,
    whenLedgerReady: async () => undefined,
    hiddenPairs: () => [['alpha', 'a2']],
  })
  try {
    const shown = await caller().catalog()
    assert.deepEqual(Object.keys(shown).sort(), [
      'auxiliaryAutomatic',
      'auxiliarySlots',
      'default',
      'failures',
      'groups',
      'routableProviders',
    ])
    assert.deepEqual(shown.routableProviders, ['alpha'])
    assert.deepEqual(shown.auxiliaryAutomatic, { provider: 'alpha', model: 'a2' })
    assert.deepEqual(shown.auxiliarySlots, catalogValue().auxiliarySlots)
  } finally {
    handle.dispose()
  }
})

test('a replaced model-controller service gets a fresh decoration (M3)', { skip }, async () => {
  const first = await buildApp()
  const one = installCatalogVisibility({ service: first.service, whenLedgerReady: async () => undefined, hiddenPairs: () => [['alpha', 'a2']] })
  assert.equal(one.state.reason, 'active')
  one.dispose()
  // Cordis replaces the whole service instance on reload; the new one must
  // decorate, filter and restore independently of the old handle.
  const second = await buildApp()
  const two = installCatalogVisibility({ service: second.service, whenLedgerReady: async () => undefined, hiddenPairs: () => [['alpha', 'a2']] })
  try {
    assert.equal(two.state.reason, 'active')
    const shown = await second.caller().catalog()
    assert.deepEqual(shown.groups[0].models.map((model) => model.id), ['a1'])
  } finally {
    two.dispose()
  }
  assert.equal(Object.getOwnPropertyDescriptor(second.service, 'catalog'), undefined)
})
