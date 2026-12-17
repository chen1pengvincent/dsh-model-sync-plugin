/**
 * The state file is the one thing that survives a restart, so it is also the one
 * thing an upgrade can hand the plugin in a shape it does not understand.
 *
 * 0.12.x wrote `{version: 3, catalogs, siblings, ownedModels, ...}` into the same
 * path. Reading half of that would invent a ledger this plugin never wrote, and
 * silently ignoring it would look like "the ledger is empty" with no explanation.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { DEFAULT_SCHEDULE, Store, emptyState } from '../lib/state.js'

async function dir() {
  return await mkdtemp(join(tmpdir(), 'model-sync-state-'))
}

test('schedule defaults have one immutable source and each ledger owns its copy', () => {
  const first = emptyState()
  const second = emptyState()
  assert.deepEqual(first.schedule, DEFAULT_SCHEDULE)
  assert.equal(Object.isFrozen(DEFAULT_SCHEDULE), true)
  assert.notEqual(first.schedule, DEFAULT_SCHEDULE)
  assert.notEqual(first.schedule, second.schedule)
  first.schedule.hour = 23
  assert.equal(second.schedule.hour, 9)
  assert.equal(DEFAULT_SCHEDULE.hour, 9)
})

test('a fresh directory loads as an empty ledger', async () => {
  const path = await dir()
  try {
    const store = new Store(path)
    const data = await store.load()
    assert.equal(data.version, 2)
    assert.deepEqual(data.checks, {})
    assert.equal(store.rejected, undefined)
    // A missing file is a first run. Reporting it as a rejected state file put
    // a red problem row in front of every new install.
    assert.equal(data.notices, undefined)
  } finally {
    await rm(path, { recursive: true, force: true })
  }
})

test("this version's own file round-trips", async () => {
  const path = await dir()
  try {
    const first = new Store(path)
    await first.load()
    first.data.schedule = { enabled: false, hour: 21 }
    await first.save()

    const second = new Store(path)
    const data = await second.load()
    assert.deepEqual(data.schedule, { enabled: false, hour: 21 })
    assert.equal(second.rejected, undefined)
  } finally {
    await rm(path, { recursive: true, force: true })
  }
})

test('a state file from another version is archived, not half-read', async () => {
  const path = await dir()
  try {
    const legacy = {
      version: 3,
      catalogs: { cfg_abc: { ids: ['x'], models: {} } },
      siblings: { opencode: ['opencode-chat'] },
      ownedModels: { google: ['gemini-4-carbon'] },
      proxyEnabled: true,
    }
    await writeFile(join(path, 'state.json'), JSON.stringify(legacy), 'utf8')

    const store = new Store(path)
    const data = await store.load()

    // Nothing of the old ledger leaks in.
    assert.deepEqual(data.checks, {})
    assert.deepEqual(data.ownedModels ?? {}, {})
    assert.equal(store.rejected?.endsWith('.rejected-'), false)
    assert.match(String(store.rejected), /state\.json\.rejected-.*\.json$/)

    // The old bytes are still on disk, and the panel is told where they went.
    const archived = JSON.parse(await readFile(String(store.rejected), 'utf8'))
    assert.equal(archived.version, 3)
    assert.equal(data.notices?.[0]?.kind, 'state-version')
    assert.match(String(data.notices?.[0]?.detail), /archived as/)

    // state.json itself is gone until the next save writes a fresh one.
    const names = await readdir(path)
    assert.equal(names.includes('state.json'), false)
  } finally {
    await rm(path, { recursive: true, force: true })
  }
})

test('a corrupt state file is archived rather than silently overwritten', async () => {
  const path = await dir()
  try {
    const corrupt = '{ this is not json'
    await writeFile(join(path, 'state.json'), corrupt, 'utf8')
    const store = new Store(path)
    const data = await store.load()
    assert.equal(data.version, 2)
    assert.deepEqual(data.checks, {})
    // Unreadable bytes are still bytes someone might want back, so they are moved
    // aside like a foreign version instead of being replaced by the next save.
    assert.match(String(store.rejected), /state\.json\.rejected-.*\.json$/)
    assert.equal(await readFile(String(store.rejected), 'utf8'), corrupt)
  } finally {
    await rm(path, { recursive: true, force: true })
  }
})

test('outbound migrates the old visible switch and the canonical switch wins on subsequent loads', async t => {
  const path = await dir()
  t.after(() => rm(path, {recursive: true, force: true}))
  for (const [legacy, expected] of [
    [{ bili: {enabled: false}, proxy: {enabled: true} }, false],
    [{ bili: {enabled: true}, proxy: {enabled: false} }, true],
    [{ bili: {enabled: false}, outbound: {enabled: true} }, true],
    [{ bili: {enabled: false}, outbound: {enabled: 'false'} }, false],
  ]) {
    await writeFile(join(path, 'state.json'), JSON.stringify({version: 1, ...legacy}))
    const state = await new Store(path).load()
    assert.equal(state.outbound.enabled, expected)
    assert.equal(state.bili.enabled, expected)
  }
})

test('parallel snapshots keep distinct files and mask headers in deeply nested host settings', async t => {
  const path = await dir()
  t.after(() => rm(path, { recursive: true, force: true }))
  const store = new Store(path)
  let sections = { headers: { authorization: 'fixture-private' } }
  for (let i = 0; i < 12; i++) sections = { child: sections }
  const files = await Promise.all([1, 2].map(() => store.snapshot('before-edit-org/model', sections)))
  assert.notEqual(files[0], files[1])
  for (const file of files) {
    const raw = await readFile(file, 'utf8')
    assert.equal(JSON.parse(raw).label, 'before-edit-org/model')
    assert.match(raw, /"authorization": "\*\*\*"/)
    assert.doesNotMatch(raw, /fixture-private/)
  }
})

test('snapshots mask credentials embedded in baseURL query strings and userinfo', async t => {
  const path = await dir()
  t.after(() => rm(path, { recursive: true, force: true }))
  const store = new Store(path)
  const sections = [{
    ns: 'llm-pi-ai', revision: 1,
    value: {
      providers: {
        gateway: { baseURL: 'https://user:fixture-secret@gw.example/v1?key=fixture-key&mode=fast' },
        other: { baseURL: 'https://api.example/v1?token=fixture-token#access_token=fixture-fragment' },
      },
    },
  }]
  const file = await store.snapshot('before-gateway-route', sections)
  const raw = await readFile(file, 'utf8')
  for (const secret of ['fixture-secret', 'fixture-key', 'fixture-token', 'fixture-fragment']) {
    assert.doesNotMatch(raw, new RegExp(secret))
  }
  const stored = JSON.parse(raw)
  assert.match(stored.sections[0].value.providers.gateway.baseURL, /\*\*\*@/)
  assert.match(stored.sections[0].value.providers.gateway.baseURL, /\?key=\*\*\*&mode=\*\*\*/)
  assert.equal(stored.sections[0].value.providers.other.baseURL, 'https://api.example/v1?token=***#***')
})

test('a v2 ledger with corrupted field types is normalized instead of crashing start/view', async t => {
  for (const [name, patch] of [
    ['checks', { checks: 'corrupted' }],
    ['notices', { notices: 'corrupted' }],
    ['outbound', { outbound: null }],
    ['bili', { bili: 'corrupted' }],
    ['gateway', { gateway: { enabled: false, entries: 'corrupted' } }],
    ['metadata', { metadata: { records: [], logs: {} } }],
    ['timestamps', { bili: { enabled: true, at: 'not-a-date' }, gateway: { enabled: false, entries: { p: { provider: 'p', routeId: 'p', at: 'not-a-date', models: 'bad' } } } }],
  ]) {
    const casePath = await dir()
    t.after(() => rm(casePath, { recursive: true, force: true }))
    await writeFile(join(casePath, 'state.json'), JSON.stringify({ version: 2, ...patch }), 'utf8')
    const store = new Store(casePath)
    const data = await store.load()
    assert.equal(data.version, 2, name)
    assert.deepEqual(data.checks, {}, name)
    assert.deepEqual(data.notices, [], name)
    assert.equal(data.outbound.enabled, true, name)
    assert.equal(data.bili.enabled, true, name)
    assert.deepEqual(data.gateway.entries, name === 'timestamps' ? {
      p: { provider: 'p', routeId: 'p', at: 'not-a-date', models: {} },
    } : {}, name)
    assert.deepEqual(data.metadata.records, {}, name)
    assert.deepEqual(data.metadata.logs, [], name)
  }
})

test('a v1 ledger migrates to v2 in place, keeps every choice and records the migration', async t => {
  const path = await dir()
  t.after(() => rm(path, { recursive: true, force: true }))
  const v1 = {
    version: 1,
    outbound: { enabled: false },
    schedule: { enabled: true, hour: 7 },
    hiddenModels: [['google', 'gemini-4-argon']],
    ignored: { google: ['old-model'] },
    ladder: { google: 'openai-completions' },
    checks: { google: { status: 'ok', catalog: [{ id: 'gemini-4-argon' }] } },
    metadata: { records: { google: { 'gemini-4-argon': { fields: {} } } }, logs: [], fetchedAt: 1, stale: true },
    bili: { enabled: false, written: [] },
    gateway: { enabled: false, entries: {} },
  }
  await writeFile(join(path, 'state.json'), JSON.stringify(v1), 'utf8')
  const store = new Store(path)
  const data = await store.load()
  assert.equal(data.version, 2)
  assert.equal(store.migratedFrom, 1)
  assert.equal(data.outbound.enabled, false)
  assert.deepEqual(data.schedule, { enabled: true, hour: 7 })
  assert.deepEqual(data.hiddenModels, [['google', 'gemini-4-argon']])
  assert.deepEqual(data.ignored, { google: ['old-model'] })
  assert.equal(data.checks.google.status, 'ok')
  assert.deepEqual(data.metadata.records, v1.metadata.records)
  assert.deepEqual(data.metadata.catalogProvenance, {})
  assert.ok(data.notices.some((row) => row.kind === 'state-migration'))

  // The migration is persisted: the next load is already v2 and does not repeat it.
  const again = new Store(path)
  const reloaded = await again.load()
  assert.equal(reloaded.version, 2)
  assert.equal(again.migratedFrom, undefined)
  assert.equal(reloaded.hiddenModels.length, 1)
})


test('an unreadable ledger is an error, not empty defaults, and the real file is untouched (B2)', async (t) => {
  const path = await dir()
  t.after(() => rm(path, { recursive: true, force: true }))
  const original = JSON.stringify({
    version: 2,
    hiddenModels: [['google', 'gemini-4-argon']],
    ignored: { google: ['old'] },
    metadata: { records: {}, logs: [], catalogProvenance: {} },
  })
  const file = join(path, 'state.json')
  const originalFile = join(path, 'state.json.original')
  await writeFile(originalFile, original, 'utf8')
  // A directory at the ledger path fails readFile with EISDIR/EPERM on every
  // platform; chmod 000 does not deny reads on Windows, which made this test
  // pass locally and fail in the Windows CI job.
  await mkdir(file)
  try {
    const store = new Store(path)
    await assert.rejects(() => store.load(), (error) => {
      assert.equal(error.code, 'LEDGER_UNREADABLE')
      assert.equal(error.status, 503)
      assert.match(error.publicMessage, /账本无法读取/)
      return true
    })
    // The boot self-check must never reach a save: Controller.start() awaits the
    // ledger first, and no save may happen after a failed load.
    const { Controller } = await import('../lib/controller.js')
    let saves = 0
    const controller = new Controller({ get: () => undefined, logger: { warn() {}, info() {}, error() {} } }, { dir: path })
    controller.store.save = async () => { saves += 1 }
    await assert.rejects(() => controller.start(), (error) => error.code === 'LEDGER_UNREADABLE')
    assert.equal(saves, 0, 'a failed ledger read must never be followed by a save')
  } finally {
    await rm(file, { recursive: true, force: true })
    await rename(originalFile, file)
    assert.equal(await readFile(file, 'utf8'), original, 'the ledger file is byte-identical')
  }
})
