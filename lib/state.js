/**
 * Durable state for this plugin, and the snapshots that make every write
 * reversible.
 *
 * All of it lives in one JSON file inside the profile directory, next to the
 * harness's own settings, so a profile backup captures the plugin's memory too.
 * Writes are atomic (temp file + rename) because the daemon can be killed
 * between a check and an apply, and a half-written state file would be worse
 * than a stale one.
 *
 * The snapshot directory holds *redacted* copies of the effective settings
 * (`describe({redactSecrets: true})`). That is deliberate: a backup is for
 * comparing and hand-restoring a `models` array, not for storing credentials a
 * second time.
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { emptyAdoptions, normalizeAdoptions } from './adoption.js'

/** How many snapshots to keep; each is small (no secrets, no catalog dump). */
const KEEP_SNAPSHOTS = 20

/** Canonical schedule defaults; every ledger receives its own mutable copy. */
export const DEFAULT_SCHEDULE = Object.freeze({ enabled: false, hour: 9 })

/**
 * Schema version of the ledger. v2 added metadata provenance so a value that
 * came from the installed catalog can be re-checked when that catalog changes;
 * v1 files are migrated in place by {@link migrateState}.
 */
export const CURRENT_STATE_VERSION = 2

/**
 * Shape of a fresh state file.
 *
 * `metadata.catalogProvenance` is the per-provider fingerprint of the installed
 * pi-ai catalog a value was read from: `{ fingerprint, protocolCount, at }`.
 * A fingerprint change with a model id missing means the installed catalog no
 * longer describes that model, so its `host`-sourced fields are stale ("由内置
 * 目录提供" values must not present themselves as official any more).
 */
export function emptyState() {
  return {
    version: CURRENT_STATE_VERSION,
    outbound: { enabled: true },
    /** Local time for an explicitly scheduled catalog check. */
    schedule: { ...DEFAULT_SCHEDULE },
    /** Provider → the protocol that last answered its listing. */
    ladder: {},
    /** Provider → model ids the user does not want proposed again. */
    ignored: {},
    /** [provider, model] pairs excluded from the conversation choice lists. */
    hiddenModels: [],
    /** Last check per provider, for the panel. */
    checks: {},
    /** `{ at, providers, additions }` summary of the last completed run. */
    summary: undefined,
    /**
     * Metadata that came from the public models.dev catalog, plus the change
     * log shown in the "待确认模型信息" tab. Per-field provenance is stored so a
     * later official answer can replace a provisional value and the panel can
     * explain where a number came from.
     */
    metadata: {
      records: {}, logs: [], fetchedAt: undefined, stale: false, error: undefined,
      /** Provider → fingerprint of the installed catalog the ledger trusted last. */
      catalogProvenance: {},
    },
    /**
     * bili egress table: `{ enabled, hosts, written }`. `written` is the only
     * record of which keys this plugin put there, so revoking can never remove
     * an entry the user made by hand.
     */
    bili: { enabled: true, supervisor: true, hosts: undefined, written: [] },
    /**
     * Local protocol gateway: `{ enabled, entries }`, where each entry is
     * `{ provider, routeId, previousBaseURL, models, at }`. Only the *shape* of
     * what was routed is stored here — credentials stay in the settings layer
     * and are resolved fresh on every activation, never copied into this file.
     */
    gateway: { enabled: false, entries: {} },
    /**
     * Temporary adoptions: dedicated custom providers and plugin-owned
     * `modelOverrides` fields. Every entry records the source value it
     * replaced so the controller can retire it once the installed catalog
     * ships the official value.
     */
    adoptions: emptyAdoptions(),
  }
}

/**
 * Read one stored ledger into the current schema.
 *
 * Only an object with a version number this plugin actually wrote is accepted.
 * v1 is a shape-compatible predecessor, so it is migrated field-by-field
 * instead of being archived; every other version is somebody else's file and
 * must be moved aside (the caller owns that decision).
 *
 * @param {unknown} stored parsed JSON
 * @returns {{ data: any, migratedFrom?: number } | undefined}
 */
export function migrateState(stored) {
  if (stored === null || typeof stored !== 'object' || Array.isArray(stored)) return undefined
  const value = /** @type {any} */ (stored)
  if (typeof value.version !== 'number') return undefined
  if (value.version === CURRENT_STATE_VERSION) {
    return { data: normalizeState(value) }
  }
  if (value.version === 1) {
    const defaults = emptyState()
    const metadata = value.metadata !== null && typeof value.metadata === 'object' && !Array.isArray(value.metadata)
      ? value.metadata : {}
    const enabled = [value.outbound?.enabled, value.bili?.enabled, defaults.outbound.enabled]
      .find(item => typeof item === 'boolean')
    return {
      migratedFrom: 1,
      data: normalizeState({
        ...defaults,
        ...value,
        version: CURRENT_STATE_VERSION,
        outbound: { enabled },
        bili: { ...defaults.bili, ...value.bili, enabled },
        metadata: { ...defaults.metadata, ...metadata, catalogProvenance: {} },
        notices: [
          ...(Array.isArray(value.notices) ? value.notices : []),
          {
            at: new Date().toISOString(),
            kind: 'state-migration',
            detail: '账本已从 v1 迁移到 v2（新增目录来源指纹，其余数据保留）。',
          },
        ],
      }),
    }
  }
  return undefined
}

/** @param {unknown} value */
function asObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? /** @type {Record<string, any>} */ (value) : undefined
}

/**
 * Bring one stored ledger into a shape the controller can read without
 * throwing. `load()` distinguishes a missing ledger from an unreadable one, but
 * a writable JSON document with a valid `version: 2` and a corrupted nested
 * field (manual edit, partial external writer) must not abort `start()` or make
 * every `view()` answer 500. Unknown top-level fields are preserved; only the
 * fields this plugin reads are type-checked.
 *
 * @param {any} value parsed JSON object with a supported version
 * @returns {any}
 */
export function normalizeState(value) {
  const defaults = emptyState()
  const source = asObject(value) ?? {}
  const out = { ...defaults, ...source, version: CURRENT_STATE_VERSION }

  const outbound = asObject(source.outbound) ?? {}
  out.outbound = { ...outbound, enabled: typeof outbound.enabled === 'boolean' ? outbound.enabled : defaults.outbound.enabled }

  const schedule = asObject(source.schedule) ?? {}
  out.schedule = {
    ...schedule,
    enabled: typeof schedule.enabled === 'boolean' ? schedule.enabled : defaults.schedule.enabled,
    hour: Number.isInteger(schedule.hour) && schedule.hour >= 0 && schedule.hour <= 23 ? schedule.hour : defaults.schedule.hour,
  }

  out.ladder = asObject(source.ladder) ?? {}
  out.ignored = asObject(source.ignored) ? Object.fromEntries(
    Object.entries(asObject(source.ignored)).map(([provider, ids]) => [provider, Array.isArray(ids) ? ids.filter((id) => typeof id === 'string') : []]),
  ) : {}
  out.hiddenModels = Array.isArray(source.hiddenModels)
    ? source.hiddenModels.filter((pair) => Array.isArray(pair) && pair.length === 2 && pair.every((id) => typeof id === 'string'))
    : []

  const checks = asObject(source.checks)
  out.checks = checks === undefined ? {} : Object.fromEntries(Object.entries(checks).filter(([, check]) => asObject(check) !== undefined))
  out.summary = asObject(source.summary)

  const metadata = asObject(source.metadata) ?? {}
  const records = asObject(metadata.records)
  out.metadata = {
    ...defaults.metadata,
    ...metadata,
    // Preserve individual record slots exactly (including null/legacy slots);
    // metadataRecord and checkpointMetadataEdit already handle and restore them.
    records: records === undefined ? {} : records,
    logs: Array.isArray(metadata.logs) ? metadata.logs.filter((row) => asObject(row) !== undefined) : [],
    catalogProvenance: asObject(metadata.catalogProvenance) ?? {},
    ...(Number.isFinite(metadata.fetchedAt) ? { fetchedAt: metadata.fetchedAt } : { fetchedAt: undefined }),
    stale: metadata.stale === true,
    ...(typeof metadata.error === 'string' ? { error: metadata.error } : { error: undefined }),
    ...(asObject(metadata.lastSync) === undefined ? { lastSync: undefined } : { lastSync: asObject(metadata.lastSync) }),
  }

  const bili = asObject(source.bili) ?? {}
  out.bili = {
    ...defaults.bili,
    ...bili,
    enabled: typeof bili.enabled === 'boolean' ? bili.enabled : defaults.bili.enabled,
    supervisor: typeof bili.supervisor === 'boolean' ? bili.supervisor : defaults.bili.supervisor,
    written: Array.isArray(bili.written) ? bili.written : [],
  }

  const gateway = asObject(source.gateway) ?? {}
  const entries = asObject(gateway.entries)
  out.gateway = {
    ...defaults.gateway,
    ...gateway,
    enabled: typeof gateway.enabled === 'boolean' ? gateway.enabled : defaults.gateway.enabled,
    entries: entries === undefined ? {} : Object.fromEntries(Object.entries(entries).flatMap(([provider, row]) => {
      const entry = asObject(row)
      if (entry === undefined) return []
      const clean = { ...entry }
      clean.provider = typeof entry.provider === 'string' ? entry.provider : provider
      clean.routeId = typeof entry.routeId === 'string' ? entry.routeId : provider
      clean.models = asObject(entry.models) ?? {}
      delete clean.addedAfterRouting
      delete clean.unattributed
      delete clean.blind
      if (Array.isArray(entry.addedAfterRouting)) clean.addedAfterRouting = entry.addedAfterRouting.filter((id) => typeof id === 'string')
      if (Array.isArray(entry.unattributed)) clean.unattributed = entry.unattributed.filter((id) => typeof id === 'string')
      if (Array.isArray(entry.blind)) clean.blind = entry.blind.filter((id) => typeof id === 'string')
      for (const key of ['routedPort', 'nextPort']) {
        if (clean[key] !== undefined && !Number.isInteger(clean[key])) delete clean[key]
      }
      return [[provider, clean]]
    })),
  }

  out.adoptions = normalizeAdoptions(source.adoptions)

  out.notices = Array.isArray(source.notices) ? source.notices.filter((item) => item !== null && item !== undefined) : []
  out.reviewHistory = Array.isArray(source.reviewHistory) ? source.reviewHistory.filter((row) => asObject(row) !== undefined) : undefined
  out.selfCheck = asObject(source.selfCheck)
  return out
}

/** Write a file atomically, owner-readable only. */
export async function writeJsonAtomic(path, value, replacer) {
  const data = JSON.stringify(value, replacer, 2) + '\n'
  const temp = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(temp, data, { encoding: 'utf8', mode: 0o600 })
    await rename(temp, path)
  } catch (error) {
    await rm(temp, { force: true }).catch(() => {})
    throw error
  }
}

/** Mask credentials embedded in a URL (userinfo and query values). */
function redactUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return value
  const hashAt = value.indexOf('#')
  const fragment = hashAt === -1 ? '' : value.slice(hashAt + 1)
  const withoutFragment = hashAt === -1 ? value : value.slice(0, hashAt)
  const cut = withoutFragment.indexOf('?')
  const query = cut === -1 ? '' : withoutFragment.slice(cut + 1)
  let base = (cut === -1 ? withoutFragment : withoutFragment.slice(0, cut)).replace(/^(https?:\/\/)([^/@]+@)/i, '$1***@')
  const maskedQuery = query.length === 0 ? '' : query.split('&').map((pair) => {
    const eq = pair.indexOf('=')
    return eq === -1 ? pair : `${pair.slice(0, eq)}=***`
  }).join('&')
  if (maskedQuery.length > 0) base += `?${maskedQuery}`
  if (fragment.length > 0) base += `#${/=|key|token|secret|auth|pass/i.test(fragment) ? '***' : fragment}`
  return base
}

// Host redaction covers schema-defined secrets. User-defined header values and
// credentials embedded in URLs (some gateways use `?key=...` or userinfo) are
// masked here too: a snapshot is a redacted copy, not a credential store.
function snapshotField(key, value) {
  if (key === 'headers' && value != null) {
    if (typeof value !== 'object' || Array.isArray(value)) return '***'
    return Object.fromEntries(Object.keys(value).map(name => [name, '***']))
  }
  return redactUrl(value)
}

export class Store {
  /** @param {string} dir */
  constructor(dir) {
    this.dir = dir
    this.file = join(dir, 'state.json')
    this.snapshotDir = join(dir, 'snapshots')
    /** @type {any} */
    this.data = emptyState()
    /** Serializes overlapping saves so they cannot interleave on one temp file. */
    this.saving = Promise.resolve()
    /**
     * Set when a state file written by another version was found and moved
     * aside. Kept on the instance so the panel can say where it went instead of
     * the plugin silently starting from an empty ledger.
     * @type {string | undefined}
     */
    this.rejected = undefined
    /** Set when this load migrated a ledger from an older schema. */
    this.migratedFrom = undefined
    /** Whether {@link load} has completed at least once. */
    this.loaded = false
  }

  async load() {
    await mkdir(this.dir, { recursive: true })
    // A missing file is a first run, not a rejected one: distinguishing them
    // matters because every fresh install would otherwise open the panel on a
    // red "a state file from another version could not be moved aside" row.
    let raw
    try {
      raw = await readFile(this.file, 'utf8')
    } catch (error) {
      if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') {
        this.loaded = true
        return this.data
      }
      // Any other read error (permissions, I/O) means the ledger is *unknown*,
      // not empty. Returning defaults here used to let the boot self-check save
      // over the real file, destroying hidden choices and review history.
      throw Object.assign(new Error(`state.json 无法读取：${/** @type {any} */ (error)?.message ?? String(error)}`), {
        code: 'LEDGER_UNREADABLE',
        ledgerUnreadable: true,
        status: 503,
        safe: true,
        publicMessage: `账本无法读取（${/** @type {any} */ (error)?.message ?? String(error)}）。为保护你的隐藏选择与同步记录，本次不会写入任何状态；请检查 ${this.file} 的权限后重启 DSH。`,
        cause: error,
      })
    }
    let stored
    try {
      stored = JSON.parse(raw)
    } catch {
      stored = undefined
    }
    const migrated = migrateState(stored)
    if (migrated !== undefined) {
      this.data = migrated.data
      if (migrated.migratedFrom !== undefined) {
        // Persist the migration once: the next boot must not repeat it (and an
        // older release must not read this ledger after a downgrade anyway).
        this.migratedFrom = migrated.migratedFrom
        await this.save().catch(() => undefined)
      }
      this.loaded = true
      return this.data
    }

    // Another version's file: a 0.12.x state carries a different schema, and
    // half-reading it would invent a ledger this plugin never wrote. Archive it
    // so the next save starts clean but the old bytes stay recoverable.
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const path = `${this.file}.rejected-${stamp}.json`
    try {
      await rename(this.file, path)
      this.rejected = path
    } catch {
      this.rejected = undefined
    }
    this.data = { ...emptyState(), notices: [{
      at: new Date().toISOString(),
      kind: 'state-version',
      detail: this.rejected === undefined
        ? 'a state file from another version could not be moved aside; this session starts empty'
        : `a state file from another version was archived as ${path}`,
    }] }
    this.loaded = true
    return this.data
  }

  async save() {
    await mkdir(this.dir, { recursive: true })
    // Overlapping saves would race on the temp file; the chain keeps the last
    // writer's snapshot of `this.data` and runs them one at a time.
    const write = this.saving.then(() => writeJsonAtomic(this.file, this.data))
    this.saving = write.catch(() => undefined)
    await write
  }

  /**
   * Keep one redacted copy of the settings document before a write, and drop
   * the oldest beyond the retention limit.
   * @param {string} label short suffix in the file name
   * @param {unknown} sections `settings.describe({redactSecrets:true})` output
   * @returns {Promise<string>} snapshot path
   */
  async snapshot(label, sections) {
    await mkdir(this.snapshotDir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const fileLabel = label.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 96)
    const path = join(this.snapshotDir, `settings-${stamp}-${fileLabel}-${randomUUID()}.json`)
    await writeJsonAtomic(path, { takenAt: new Date().toISOString(), label, sections }, snapshotField)
    const names = (await readdir(this.snapshotDir)).filter((name) => name.endsWith('.json')).sort()
    for (const name of names.slice(0, Math.max(0, names.length - KEEP_SNAPSHOTS))) {
      await rm(join(this.snapshotDir, name), { force: true })
    }
    return path
  }

  /** Newest snapshots first, for the panel's "restore" list. */
  async snapshots() {
    try {
      const names = (await readdir(this.snapshotDir)).filter((name) => name.endsWith('.json')).sort().reverse()
      return names.map((name) => ({ name, path: join(this.snapshotDir, name) }))
    } catch {
      return []
    }
  }
}
