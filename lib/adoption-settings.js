/** Guarded settings transactions shared by temporary routes and inherited field overrides. */
import { isDeepStrictEqual } from 'node:util'
import { adoptionFingerprint, meaningfulFields, safeAdoptionURL, sameFieldValue } from './adoption.js'
import { isConflict, isOverriddenConfigError, isStaleOverrideRefusal, refuse, staleOverrideRefusalMessage } from './host/errors.js'

export const PI_NS = 'llm-pi-ai'

export function providerRow(section, provider) {
  const row = section?.user?.providers?.[provider] ?? section?.value?.providers?.[provider]
  return row && typeof row === 'object' ? row : undefined
}

/** Local route ownership for undo, including while no catalog is available. */
export function overrideRouteFingerprint(section, provider) {
  const { api, apiKeyEnv, baseURL, headers } = section?.value?.providers?.[provider] ?? {}
  return adoptionFingerprint({ provider, api, apiKeyEnv, baseURL, headers })
}

/** Never delete/edit a provider reused or edited by another writer. */
export function ownsProvider(record, row) {
  if (!row || !record) return false
  if (record.fingerprint) return record.fingerprint === adoptionFingerprint(row)
  // 4.1.1 recorded no whole-row fingerprint. Compare its original authored
  // fields only when the legacy shape is unambiguous. Unknown additions block cleanup.
  if (!record.model || row.models?.length !== 1 || row.api !== record.api ||
      !record.baseURL || safeAdoptionURL(row.baseURL) !== record.baseURL || row.apiKeyEnv !== record.apiKeyEnv ||
      !sameFieldValue(meaningfulFields(row.models[0]), meaningfulFields(record.model)) ||
      !sameFieldValue(meaningfulFields(row.compat), meaningfulFields(record.compat))) return false
  if (record.headerFingerprint || Object.keys(row.headers ?? {}).length > 0) {
    if (adoptionFingerprint(row.headers ?? {}) !== record.headerFingerprint) return false
  }
  if (!row.displayName?.endsWith(' · 临时接入')) return false
  return Object.keys(meaningfulFields(row)).every((key) =>
    ['models', 'api', 'baseURL', 'apiKeyEnv', 'compat', 'headers', 'displayName'].includes(key))
}

// The user layer may omit an effective provider entirely. Falling back to the
// effective row in that case would write inherited fields and RC4 defaults back.
function authoredRow(section, provider) {
  return (section.user === undefined ? section.value : section.user)?.providers?.[provider]
}

function sameProvider(left, right, provider) {
  return left && right &&
    (left.user === undefined) === (right.user === undefined) &&
    isDeepStrictEqual(authoredRow(left, provider), authoredRow(right, provider)) &&
    isDeepStrictEqual(left.value?.providers?.[provider], right.value?.providers?.[provider])
}

function sameSnapshot(left, right, provider) {
  return sameProvider(left, right, provider) && left.revision === right.revision
}

// Validation of the selected leaves is enough for the normal ledger update.
// Restoring a whole property such as modelOverrides needs stronger evidence:
// a sibling may have been edited between mutate() and our first readback.
function ownsRollback(before, after, provider, ops) {
  if (!after || !Number.isSafeInteger(after.revision) ||
      after.revision < before.revision || after.revision > before.revision + 1 ||
      (before.user === undefined) !== (after.user === undefined)) return false
  const expected = { [provider]: structuredClone(authoredRow(before, provider)) }
  for (const { op, path, value } of ops) {
    if (path[0] !== 'providers' || path[1] !== provider || !['set', 'unset'].includes(op)) return false
    let parent = expected
    for (const key of path.slice(1, -1)) {
      if (!Object.hasOwn(parent, key) || parent[key] === undefined) {
        if (op === 'unset') return false
        Object.defineProperty(parent, key, { value: {}, configurable: true, writable: true, enumerable: true })
      }
      parent = parent[key]
      if (!parent || typeof parent !== 'object' || Array.isArray(parent)) return false
    }
    const key = path.at(-1)
    if (op === 'unset') delete parent[key]
    else parent[key] = value
  }
  return isDeepStrictEqual(authoredRow(after, provider), expected[provider])
}

/**
 * Re-read after the asynchronous snapshot and on rollback. Revision conflicts
 * stop the operation; replaying a previously chosen provider id can overwrite
 * another writer's configuration. The ledger is published only after readback.
 */
export async function commitAdoption(controller, { section, provider, label, ops, validate, publish, beforeWrite, signal }) {
  const { store, settingsAdapter: settings } = controller
  const state = store.data
  const prior = { adoptions: state.adoptions, hiddenModels: state.hiddenModels, reviewHistory: state.reviewHistory }
  const ns = section?.ns
  if (ns !== PI_NS || !Number.isInteger(section.revision)) throw refuse('无法核对配置版本，请刷新后重试。')
  const snapshot = ops.length ? await store.snapshot(label, settings.describe()) : undefined
  const fresh = settings.section(ns)
  if (!sameSnapshot(section, fresh, provider)) {
    throw refuse('配置已被其他操作修改，请刷新后重试。')
  }
  controller.lifetime.signal.throwIfAborted()
  signal?.throwIfAborted()
  beforeWrite?.()
  let after = fresh
  if (ops.length) {
    try {
      await settings.mutate(ns, ops, section.revision)
    } catch (error) {
      // Some host validators include an entire provider row in their message.
      if (isConflict(error)) throw refuse('配置已被其他操作修改，请刷新后重试。')
      if (isOverriddenConfigError(error)) throw refuse('该路由已由外部配置覆盖，请先在 DSH 中核对。')
      if (isStaleOverrideRefusal(error)) throw refuse(staleOverrideRefusalMessage(error))
      throw refuse('宿主未能保存模型配置，请核对路由协议和模型字段。')
    }
    after = settings.section(ns)
  }
  let validated = false
  let accepted
  try {
    if (!after || !validate(after)) throw refuse('写入结果与预览不一致。')
    validated = true
    publish(after)
    accepted = { adoptions: state.adoptions, hiddenModels: state.hiddenModels }
    await store.save()
    return snapshot
  } catch (error) {
    Object.assign(state, prior)
    const message = validated ? '插件状态未能保存' : '写入结果未能核对'
    if (!ops.length) throw refuse(message + '，未修改宿主配置。')
    const current = settings.section(ns)
    const previous = authoredRow(section, provider)
    if (!sameProvider(current, section, provider)) {
      const owned = validated && ownsRollback(section, after, provider, ops)
      try {
        // A failed readback may be a different writer replacing our entry.
        // Neither its values nor its revision are ours to roll back.
        if (!owned || !sameSnapshot(current, after, provider)) throw new Error()
        // Restore only touched properties. In particular, editing model
        // metadata must never re-submit credential references or headers.
        const keys = previous === undefined ? [undefined] : [...new Set(ops.map(({ path }) => path[2]))]
        const restore = keys.map((key) => {
          const path = key ? ['providers', provider, key] : ['providers', provider]
          const value = key ? previous?.[key] : previous
          return value === undefined ? { op: 'unset', path } : { op: 'set', path, value }
        })
        await settings.mutate(ns, restore, current.revision)
        const restored = settings.section(ns)
        if (!sameProvider(restored, section, provider)) throw new Error()
      } catch {
        // When the host kept exactly our verified write, retain its ownership
        // in memory so this session can still undo it. Never claim success
        // in history or claim an intervening writer's replacement.
        const live = settings.section(ns)
        if (owned && accepted && sameSnapshot(live, after, provider)) Object.assign(state, accepted)
        throw refuse(message + '，且未能安全恢复。请在 DSH 设置中核对该模型，快照已保留。')
      }
    }
    throw refuse(message + '，原配置已恢复。')
  }
}
