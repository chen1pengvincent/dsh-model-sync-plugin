/**
 * Host-side catalog projection: the DSH 0.3.x replacement for the old
 * selector-overlay mechanism that hid models from the chat model menu.
 *
 * The browser's model menu is fed by exactly one public projection of the live
 * LLM registry — the Remote method `ctx.modelController.catalog()` (wire name
 * `models/catalog`). DSH 0.3.x has no filtering seam for it, so this module
 * decorates that one service method on its owning instance: the wrapper calls
 * the original, removes the ledger's hidden `[provider, modelId]` pairs, drops
 * groups that became empty, and recomputes `routableProviders` exactly as the
 * host's own builder does.
 *
 * The projection hides rows from the chat selector only. It never changes
 * availability, the deployment default or auxiliary-model selection:
 * `default`, `failures`, `auxiliarySlots` and `auxiliaryAutomatic` are copied
 * verbatim. DSH 0.4 resolves auxiliary models from the unfiltered registry and
 * the adapter's own listing, so rewriting the Automatic preview here would
 * misreport what Automatic actually uses.
 *
 * The design rule this file exists to protect: **the projection can never make
 * a working catalog call fail.** Every failure path returns the raw catalog
 * (or lets the original rejection through untouched); the worst case is that
 * hiding temporarily does not apply, never that the chat or the route table
 * breaks.
 *
 * No harness imports, no I/O: the module is pure enough to unit-test with a
 * plain object, and the install/restore path only touches the service instance
 * that was handed to it.
 */

/** What the decoration is doing right now, for the panel's diagnostic line. */
export const VISIBILITY_REASONS = Object.freeze({
  'not-probed': '尚未探测模型目录服务',
  'service-shape': '宿主没有提供可投影的模型目录方法',
  binding: '模型目录服务的契约与预期不符',
  'already-decorated': '另一个插件已经接管了模型目录方法，未覆盖',
  install: '安装目录投影时出错',
  ledger: '读取隐藏模型账本失败',
  'ledger-timeout': '等待隐藏模型账本超时',
  filter: '过滤模型目录时出错',
  active: '已生效',
  inactive: '未启用',
  disposed: '插件已卸载，投影已恢复',
})

/** Presentation copy for one state: a short Chinese sentence for the panel. */
export function describeVisibilityState(state) {
  if (state?.installed === true || state?.reason === 'active') return VISIBILITY_REASONS.active
  const reason = typeof state?.reason === 'string' ? state.reason : 'inactive'
  return VISIBILITY_REASONS[reason] ?? VISIBILITY_REASONS.inactive
}

/** @param {unknown} value */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Is this a `ModelCatalog` value as the wire schema defines it?
 * @param {unknown} catalog
 * @returns {boolean}
 */
export function isCatalogShape(catalog) {
  return isObject(catalog) &&
    Array.isArray((/** @type {any} */ (catalog)).groups) &&
    Array.isArray((/** @type {any} */ (catalog)).routableProviders)
}

/**
 * The ledger representation of one hidden pair, so two pairs cannot collide.
 * @param {readonly [string, string]} pair
 */
function pairKey(pair) {
  return JSON.stringify([pair[0], pair[1]])
}

/**
 * Filter a catalog value down to the visible subset.
 *
 * Rules, all derived from the host's own `buildModelCatalog`:
 *  - a group with no remaining model is dropped (the host never renders empty
 *    groups, and `routableProviders` documents "at least one available model");
 *  - `routableProviders` is recomputed from the groups that remain;
 *  - everything else — notably `default`, `failures`, `auxiliarySlots` and
 *    `auxiliaryAutomatic` — is copied verbatim, because those fields are
 *    resolution or task metadata, not chat-selector visibility. The default
 *    selection and auxiliary Automatic may legitimately name a hidden model,
 *    and provider failures are not visibility decisions.
 *
 * @param {unknown} catalog the raw `catalog()` result
 * @param {unknown} pairs hidden `[provider, modelId]` pairs
 * @returns {any | undefined} the filtered catalog, or `undefined` when the input
 *   is not a catalog (the caller must then return the raw value unchanged)
 */
export function filterCatalog(catalog, pairs) {
  if (!isCatalogShape(catalog)) return undefined
  const hidden = new Set(
    (Array.isArray(pairs) ? pairs : [])
      .filter((pair) => Array.isArray(pair) && pair.length === 2 && pair.every((id) => typeof id === 'string'))
      .map(pairKey),
  )
  if (hidden.size === 0) return catalog
  const source = /** @type {any} */ (catalog)
  const groups = source.groups.flatMap((group) => {
    if (!isObject(group) || !Array.isArray(/** @type {any} */ (group).models)) return []
    const models = (/** @type {any} */ (group).models).filter((model) =>
      !hidden.has(JSON.stringify([/** @type {any} */ (group).id, /** @type {any} */ (model)?.id])))
    return models.length === 0 ? [] : [{ ...group, models }]
  })
  if (groups.length === source.groups.length) {
    let same = true
    for (let index = 0; index < groups.length; index += 1) {
      if (groups[index].models.length !== source.groups[index].models.length) {
        same = false
        break
      }
    }
    if (same) return catalog
  }
  return {
    ...source,
    groups,
    routableProviders: groups.map((group) => group.id),
  }
}

/**
 * Contract probe: is this really the Remote `models` namespace service the
 * browser reads? Verified against DSH 0.3.0-rc.1 and 0.3.0-rc.2, where
 * `ModelController extends TypertRemoteService` and binds itself as
 * `{ serviceKey: 'modelController', namespace: 'models' }`.
 *
 * @param {any} service the value of `ctx.modelController`
 * @returns {{ ok: true } | { ok: false, reason: string, error?: Error }}
 */
export function probeCatalogService(service) {
  try {
    if (service === undefined || service === null) return { ok: false, reason: 'service-shape' }
    if (typeof service.catalog !== 'function') return { ok: false, reason: 'service-shape' }
    const binding = service.typertRemote
    if (!isObject(binding) || binding.namespace !== 'models' || binding.serviceKey !== 'modelController') {
      return { ok: false, reason: 'binding' }
    }
    return { ok: true }
  } catch (error) {
    return { ok: false, reason: 'install', error: error instanceof Error ? error : new Error(String(error)) }
  }
}

/** How long the catalog may wait for the ledger before answering unfiltered. */
export const LEDGER_WAIT_MS = 2_000

/**
 * Install the catalog projection on the live model-controller service.
 *
 * @param {object} options
 * @param {any} options.service `ctx.modelController`
 * @param {() => Promise<unknown>} [options.whenLedgerReady] resolves once the
 *   ledger has been loaded (durable across the whole activation)
 * @param {() => unknown} [options.hiddenPairs] reads the current hidden pairs
 * @param {(diagnostic: {reason: string, error?: Error}) => void} [options.onDiagnostic]
 * @param {number} [options.ledgerWaitMs]
 * @returns {{ state: any, dispose: () => void }}
 */
export function installCatalogVisibility(options) {
  const state = { installed: false, reason: 'not-probed', detail: undefined, at: Date.now() }
  let disposed = false
  /** @type {Set<string>} */
  const reported = new Set()
  const report = (reason, error) => {
    state.reason = reason
    state.installed = false
    const detail = error instanceof Error ? error.message : undefined
    state.detail = detail
    const key = `${reason}\u0000${detail ?? ''}`
    if (reported.has(key)) return
    reported.add(key)
    try {
      options.onDiagnostic?.({ reason, ...(error === undefined ? {} : { error }) })
    } catch {
      // A diagnostic listener must never break the catalog path.
    }
  }
  try {
    const probe = probeCatalogService(options.service)
    if (probe.ok !== true) {
      state.reason = probe.reason
      if (probe.error !== undefined) state.detail = probe.error.message
      try {
        options.onDiagnostic?.({ reason: probe.reason, ...(probe.error === undefined ? {} : { error: probe.error }) })
      } catch {
        // ignore
      }
      return { state, dispose() {}, owns: () => false }
    }
    const service = options.service
    if (Object.getOwnPropertyDescriptor(service, 'catalog') !== undefined) {
      report('already-decorated')
      return { state, dispose() {}, owns: () => false }
    }
    const original = service.catalog.bind(service)
    const waitMs = Number.isInteger(options.ledgerWaitMs) && options.ledgerWaitMs > 0
      ? options.ledgerWaitMs
      : LEDGER_WAIT_MS

    /** Resolve the hidden pairs, or a timeout sentinel. Never rejects. */
    const resolvePairs = async () => {
      if (typeof options.whenLedgerReady !== 'function') {
        return typeof options.hiddenPairs === 'function' ? options.hiddenPairs() : []
      }
      let timer
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve(Symbol.for('dsh-model-sync.ledger-timeout')), waitMs)
        // Do not keep a Node process alive (tests, scripts) for the timeout.
        timer?.unref?.()
      })
      try {
        const ready = await Promise.race([options.whenLedgerReady(), timeout])
        if (typeof ready === 'symbol') return ready
        return typeof options.hiddenPairs === 'function' ? options.hiddenPairs() : []
      } finally {
        clearTimeout(timer)
      }
    }

    const wrapper = async function catalogProjection(...args) {
      // The raw call stays untouched: its result, its latency and its error
      // surface are the host's, exactly as before the decoration.
      const raw = await original(...args)
      // A disposed projection must become a pass-through even when another
      // plugin wrapped on top of it and keeps calling this function.
      if (disposed) return raw
      try {
        const pairs = await resolvePairs()
        if (typeof pairs === 'symbol') {
          report('ledger-timeout')
          return raw
        }
        const filtered = filterCatalog(raw, pairs)
        if (filtered === undefined) {
          report('filter', new Error('the host returned an unexpected catalog shape'))
          return raw
        }
        state.installed = true
        state.reason = 'active'
        state.detail = undefined
        return filtered
      } catch (error) {
        report('ledger', error instanceof Error ? error : new Error(String(error)))
        return raw
      }
    }
    Object.defineProperty(service, 'catalog', {
      configurable: true,
      enumerable: false,
      writable: true,
      value: wrapper,
    })
    state.installed = true
    state.reason = 'active'
    return {
      state,
      /** Read the undecorated catalog; used by the read-only visibility check. */
      raw: (...args) => original(...args),
      /** Whether this handle's wrapper still owns the live catalog method. */
      owns: () => {
        try {
          return Object.getOwnPropertyDescriptor(service, 'catalog')?.value === wrapper
        } catch {
          return false
        }
      },
      dispose() {
        disposed = true
        try {
          const current = Object.getOwnPropertyDescriptor(service, 'catalog')
          // Only our own descriptor is removed. If another plugin wrapped on
          // top after us, deleting it would drop their decoration — and if
          // somebody replaced ours, deleting would drop theirs.
          if (current?.value === wrapper) delete service.catalog
        } catch {
          // A disposed service cannot be restored; nothing else to do.
        }
        state.installed = false
        state.reason = 'disposed'
      },
    }
  } catch (error) {
    report('install', error instanceof Error ? error : new Error(String(error)))
    return { state, dispose() {}, owns: () => false }
  }
}

/**
 * Compare the raw catalog with the shown one. Used by the panel's read-only
 * `visibility-check` verb and by `scripts/verify.mjs`: it proves that every
 * hidden pair is absent from what the browser sees and still present upstream.
 *
 * @param {object} options
 * @param {any} options.raw the undecorated catalog value
 * @param {any} options.shown the value a client would receive
 * @param {readonly (readonly [string, string])[]} options.hidden
 * @param {any} [options.state] the projection state
 * @returns {{ ok: boolean, failures: string[], notes: string[] }}
 */
export function inspectCatalogFilter({ raw, shown, hidden, state }) {
  /** @type {string[]} */
  const failures = []
  /** @type {string[]} */
  const notes = []
  const collect = (catalog) => {
    const pairs = new Set()
    for (const group of Array.isArray(catalog?.groups) ? catalog.groups : []) {
      for (const model of Array.isArray(group?.models) ? group.models : []) {
        pairs.add(JSON.stringify([group.id, model?.id]))
      }
    }
    return pairs
  }
  const rawPairs = collect(raw)
  const shownPairs = collect(shown)
  let relevantHidden = false
  for (const pair of Array.isArray(hidden) ? hidden : []) {
    const key = JSON.stringify(pair)
    if (rawPairs.has(key) !== true && shownPairs.has(key) !== true) notes.push(`${pair[0]}/${pair[1]} 已不在当前目录中`)
    else relevantHidden = true
    if (shownPairs.has(key)) failures.push(`${pair[0]}/${pair[1]} 仍在对话下拉框目录中`)
  }
  if (relevantHidden && state?.installed !== true) {
    failures.push(`隐藏模型未生效（${state?.reason ?? '未知原因'}）`)
  }
  return { ok: failures.length === 0, failures, notes }
}
