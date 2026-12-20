/**
 * The behaviour behind the panel: check upstream, propose additions, write
 * them on request, and undo a write.
 *
 * Division of labour inside this plugin:
 *
 *   targets.js      which routes exist and what they serve today
 *   discovery.js    what the provider advertises (over its own endpoint)
 *   proxy.js        which exit a request should take
 *   plan.js         the smallest settings edit that closes the gap
 *   state.js        what to remember and how to back out
 *   controller.js   this file — ordering, failure containment, scheduling
 *
 * The invariant the whole design protects: **this plugin never creates a
 * provider key**. A check reads; an apply edits the `models` array of a route
 * the user already configured. That is why the Models page gains no card and
 * the composer gains no group, whatever the check finds.
 */

import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { dirname, join, resolve } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'

import {
  BILI_ZONE_PORT, DEFAULT_PROXY_HOSTS, backupConfig, getConfig, locate as locateBili, putProviders,
} from './bili.js'
import { EgressSupervisor } from './egress/supervise.js'
import { LaneUnavailable, readLane } from './egress/execute.js'
import { listAll, listModels, protocolLadder } from './discovery.js'
import { PROTOCOLS } from './gateway/protocols.js'
import { diffModels, additionOp, removalOp, restoreOp } from './plan.js'
import {
  ADOPTION_STATE_VERSION, OVERRIDE_FIELDS, buildAdoptedModelEntry, buildAdoptedProviderRow, deriveProviderId,
  emptyAdoptions, findCompatSibling, hasMeaningfulValue, meaningfulFields, mergeAdoptCompat, nativeFieldValue,
  normalizeAdoptions, originOf, sameFieldValue, suggestionForCandidate, uniqueProviderId, overrideFieldLabel,
} from './adoption.js'
import { probeChatModel } from './adoption-probe.js'
import { ProxyWatcher, proxyDisplay } from './proxy.js'
import { atPath, configuredProxyHosts, configuredTargets, describeSections, foreignProviderKeys, llmProviderNamespaces, syntheticSiblings } from './targets.js'
import { DEFAULT_SCHEDULE, Store } from './state.js'
import { displayCatalog, hiddenModels, updateVisibility } from './visibility.js'
import { describeVisibilityState, inspectCatalogFilter } from './catalog-visibility.js'
import { endpointFor } from './endpoints.js'
import { metadataFor } from './catalog/models-dev.js'
import {
  METADATA_FIELDS, REVIEW_INPUTS, entryFieldFor, firstInput, inputMissing, isLedgerObject, metadataFieldsFor, metadataView,
  normalizeInput, normalizeReasoningEfforts, ordinaryReminderSignatures, reviewHistory, reviewInput,
  reviewModels, safeLedgerKey, validFieldValue,
} from './catalog/model-metadata.js'
import { nativeCatalog } from './catalog/native.js'
import { hostRejectionReason, preflightAdditions } from './catalog/preflight.js'
import {
  BusyError, CATALOG_ADDITIONS_REFUSED, classifyHostError, isCatalogRefusal, isConflict, isTransportFailure,
  messageOf, refuse,
} from './host/errors.js'
import {
  CHECK_TIMEOUT_MS, checkpointMetadataEdit, needsReviewFacts, readActivationError,
  summarizeCatalog,
} from './host/ledger.js'
import { createSettingsAdapter } from './host/settings-adapter.js'
import { format, inspectFiles, inspectView, merge, withoutLegacyBiliFailure } from './verify.js'

/** This checkout, so the profile's `link:` dependency can be compared against it. */
const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/**
 * Fingerprint of the installed catalog rows a route's metadata can fall back
 * to. Stored in the ledger so a host upgrade that drops an id is detectable:
 * the id's `host`-sourced fields become stale instead of silently official.
 * @param {readonly any[]} installed
 */
function catalogFingerprint(installed) {
  const rows = installed
    .filter((model) => typeof model?.id === 'string')
    .map((model) => [model.id, model.api ?? null])
    .sort((left, right) => String(left[0]).localeCompare(String(right[0])))
  return createHash('sha256').update(JSON.stringify(rows)).digest('hex').slice(0, 16)
}





/** Hosts that need no proxy regardless of the switch: the machine itself. */
const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[?::1\]?|0\.0\.0\.0|.*\.local)$/i

/** Bounded wait for provider routes to settle while a restart restores a gateway. */
const GATEWAY_ROUTE_WAIT_ATTEMPTS = 8
const GATEWAY_ROUTE_WAIT_MS = 250

/** @param {number} ms */
function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Recognise a provider baseURL that this plugin's loopback gateway wrote:
 * `http://127.0.0.1:<port>/g/<routeId>`.
 * @param {unknown} baseURL
 * @returns {{ port: number, routeId: string } | undefined}
 */
function gatewayAddressOf(baseURL) {
  if (typeof baseURL !== 'string') return undefined
  try {
    const url = new URL(baseURL)
    if (url.protocol !== 'http:') return undefined
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return undefined
    const match = /^\/g\/([^/]+)\/?$/.exec(url.pathname)
    if (match === null) return undefined
    const port = url.port === '' ? 80 : Number(url.port)
    if (!Number.isInteger(port) || port <= 0) return undefined
    return { port, routeId: match[1] }
  } catch {
    return undefined
  }
}

/** Provider families whose listing endpoint is not OpenAI-shaped, by host. */
const HOST_HINTS = [
  { test: /generativelanguage\.googleapis\.com/i, hints: ['google-generative-ai'] },
  { test: /anthropic\.com/i, hints: ['anthropic-messages'] },
  { test: /kimi\.com\/coding/i, hints: ['anthropic-messages'] },
]

/** The hostname of a baseURL, or undefined when it is not a URL at all. */
function safeHostname(baseURL) {
  try {
    return new URL(baseURL).hostname
  } catch {
    return undefined
  }
}

/** A positive integer raw value, or undefined for junk/missing. */
function positiveInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

/** Compatibility switches the gateway encoder understands (protocol.js targetOf). */
const GATEWAY_COMPAT_FIELDS = [
  'maxTokensField',
  'thinkingFormat',
  'supportsReasoningEffort',
  'supportsTemperature',
  'forceAdaptiveThinking',
]

/**
 * Pick the encoder-relevant compat switches from route, catalog and stated
 * model layers, later layers winning. Extra pi-ai catalog fields (fallback
 * models, store flags, ...) stay out of the per-request target payload.
 * @param {...any} sources
 * @returns {Record<string, any> | undefined}
 */
function pickGatewayCompat(...sources) {
  /** @type {Record<string, any>} */
  const picked = {}
  for (const source of sources) {
    if (source === null || typeof source !== 'object' || Array.isArray(source)) continue
    for (const key of GATEWAY_COMPAT_FIELDS) {
      if (source[key] !== undefined) picked[key] = source[key]
    }
  }
  return Object.keys(picked).length === 0 ? undefined : picked
}

/** pi-ai's canonical thinking levels, in escalation order. */
const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/**
 * Reproduce DSH pi-ai's `resolveModelReasoning()` map for a declared
 * `reasoningEfforts` dict: declared levels carry their wire spelling,
 * undeclared levels are pinned to `null` (unsupported) and an explicit
 * `off: null` is omitted (supported, protocol dispatches off itself).
 * @param {Record<string, any>} efforts
 * @returns {Record<string, string | null>}
 */
function thinkingLevelMapFromEfforts(efforts) {
  /** @type {Record<string, string | null>} */
  const map = {}
  for (const level of THINKING_LEVELS) {
    const wire = efforts[level]
    if (wire === undefined) map[level] = null
    else if (wire !== null && typeof wire === 'string' && wire.length > 0) map[level] = wire
  }
  return map
}

function isLocalEndpoint(baseURL) {
  if (typeof baseURL !== 'string' || baseURL.length === 0) return false
  try {
    return LOOPBACK.test(new URL(baseURL).hostname)
  } catch {
    return false
  }
}

/** Gateway settings writes are supported for the pi-ai provider table. */
function gatewayProviderPath(target) {
  const path = target.settingsPath.slice(0, -1)
  if (path.length !== 2 || path[0] !== 'providers' || path[1] !== target.provider) {
    throw refuse('the protocol gateway requires a configured provider table entry', 409)
  }
  return path
}

function currentGatewayProvider(settings, target) {
  const section = describeSections(settings).find(({ ns }) => ns === target.settingsNs)
  if (!section) throw refuse('could not read the settings section to verify the gateway write', 409)
  const providers = section?.value?.providers
  const live = providers && Object.hasOwn(providers, target.provider) ? providers[target.provider] : undefined
  return live && typeof live === 'object' && !Array.isArray(live) ? live : undefined
}

function gatewayAddress(row, port) {
  if (Number.isInteger(port) && port > 0 && port <= 65535) return `http://127.0.0.1:${port}/g/${row.routeId}`
}

function ownedGatewayPort(target, row, savedPort) {
  const written = Object.hasOwn(row, 'routedPort') ? row.routedPort : savedPort
  for (const port of [written, row.nextPort]) {
    const address = gatewayAddress(row, port)
    if (address !== undefined && target.configuredBaseURL === address) return port
  }
}

function restoredGatewayAddress(row, baseURL, api) {
  return baseURL === row.previousBaseURL && (row.inbound === undefined || api !== row.inbound)
}

/** Keep the guard for uncertain catalogs; a user can also remove a model in DSH settings. */
function remainingGatewayModels(target, row, models) {
  const tracked = row.addedAfterRouting ?? []
  if (!tracked.length) return tracked
  const catalog = Array.isArray(models) && models.length > 0 ? models
    : isDeepStrictEqual(models, target.modelEntries) ? target.effectiveModels : undefined
  const ids = catalog?.map((model) => typeof model === 'string' ? model : model?.id)
  if (!ids?.length || !ids.every((id) => typeof id === 'string' && id.length > 0)) return tracked
  const present = new Set(ids)
  return tracked.filter((id) => present.has(id))
}

function gatewayRestoreConfirmed(settings, target, row) {
  try {
    const live = currentGatewayProvider(settings, target)
    return Boolean(live && restoredGatewayAddress(row, live.baseURL, live.api) && !remainingGatewayModels(target, row, live.models).length)
  } catch {
    // An unreadable settings section cannot authorize forgetting the route.
    return false
  }
}

/** Protocol hints for a route whose configuration does not state one. */
function hintsFor(target) {
  for (const row of HOST_HINTS) {
    if (typeof target.baseURL === 'string' && row.test.test(target.baseURL)) return row.hints
  }
  return []
}

/** ISO timestamp for the panel. */
function stamp(at) {
  if (at === undefined || at === null) return undefined
  const date = new Date(at)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}


export { BusyError }

export class Controller {
  /**
   * @param {any} ctx harness context
   * @param {object} options
   * @param {string} options.dir state directory
   * @param {any} [options.logger]
   * @param {typeof listModels} [options.list] listing implementation (defaults to the real one)
   */
  constructor(ctx, options) {
    this.ctx = ctx
    this.logger = options.logger
    this.store = new Store(options.dir)
    // Injectable so the check path can be exercised without a network.
    this.list = options.list ?? listModels
    // The gateway probe asks every protocol at once, which is the only way to
    // learn *which* protocol serves a given model id upstream.
    this.listAll = options.listAll ?? listAll
    this.nativeCatalog = options.nativeCatalog ?? nativeCatalog
    // Injectable so the temporary-provider probe stays offline in tests.
    this.probeChat = options.probeChat ?? probeChatModel
    // Injected so gateway routing can be exercised without binding a socket.
    this.gateway = options.gateway
    this.proxyWatcher = options.proxyWatcher ?? new ProxyWatcher()
    // Optional so tests stay offline: the real activation passes this in, and
    // the fallback catalog is merely absent when it is not.
    this.modelsDevLoader = options.modelsDevLoader
    this.modelsDevCachePath = join(options.dir, 'models.dev.json')
    this.modelsDevIndex = undefined
    this.modelsDevInfo = undefined
    this.modelsDevPromise = undefined
    // Injected so bili integration can be exercised without a live lane.
    this.bili = {
      locate: options.bili?.locate ?? locateBili,
      putProviders: options.bili?.putProviders ?? putProviders,
      getHealth: options.bili?.getHealth,
      getConfig: options.bili?.getConfig ?? getConfig,
      backup: options.bili?.backup ?? backupConfig,
    }
    this.busy = undefined
    // Share the egress ledger between Desktop and Web profiles inside the same
    // DSH home (the design's cross-profile coordination), but follow that home
    // instead of hard-coding ~/.dsh: a custom DSH_HOME or a shadow/test host
    // must not touch the default home's lock/journal.
    const profileContext = ctx.get('profileContext')
    const profileHome = typeof profileContext?.home === 'string' && profileContext.home.length > 0
      ? profileContext.home
      : (typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), '.dsh'))
    this.egress = new EgressSupervisor({
      dir: options.egress?.dir ?? (process.env.DSH_MODEL_SYNC_EGRESS_DIR || join(profileHome, 'model-sync')),
      profile: resolve(options.dir),
      store: this.store,
      bili: this.bili,
      hosts: trigger => configuredProxyHosts(this.ctx, DEFAULT_PROXY_HOSTS, trigger === 'boot' || trigger === 'timer'),
      routeFor: url => this.proxyWatcher.routeFor(url),
      proxy: (options) => this.proxyState(options),
      logger: this.logger,
    })
    /** Live gateway handle; `undefined` means the listener is not running. */
    this.gatewayHandle = undefined
    /** One-shot note for a successful metadata action that had no error. */
    this.metadataNotice = undefined
    /** @type {NodeJS.Timeout | undefined} */
    this.timer = undefined
    this.lifetime = new AbortController()
    this.disposed = false
    /** Single-flight loader behind the durable {@link ledgerReady} getter. */
    this.ledgerPromise = undefined
    /** Set once when chat routing degraded because the ledger was unreadable. */
    this.ledgerWarned = false
    /** All settings reads/writes go through the adapter (see lib/host/settings-adapter.js). */
    this.settingsAdapter = createSettingsAdapter(ctx)
    /** Catalog projection handle, attached by the composition root. */
    this.catalogVisibility = undefined
    /** Last projection diagnostic, for the panel's read-only status line. */
    this.catalogDiagnostic = undefined
    /** Called after a successful visibility write, to refresh open selectors. */
    this.onVisibilityChanged = options.onVisibilityChanged
  }

  /**
   * Durable "the ledger has been read" promise, created lazily and never
   * cleared: the catalog projection and the panel API must be able to tell
   * "not loaded yet" from "loaded" for the whole activation, not just during
   * `start()` (the old transient `stateReady` was gone by the time the first
   * browser catalog request arrived).
   *
   * Lazy matters: a controller may be constructed by a test or an embedding
   * that calls `store.load()` itself. Starting an unobserved load in the
   * constructor raced that caller and could overwrite freshly written state
   * with the bytes that were on disk when the constructor ran.
   */
  get ledgerReady() {
    if (this.ledgerPromise === undefined) {
      this.ledgerPromise = this.store.loaded
        ? Promise.resolve(undefined)
        : this.store.load().then(() => undefined)
    }
    return this.ledgerPromise
  }

  /** Load state and arm the schedule. Safe to call once per activation. */
  async start() {
    await this.ledgerReady
    if (this.disposed) return
    // Historical catalogs without a route identity can still appear in history.
    for (const check of Object.values(this.store.data.checks ?? {})) {
      if (check && typeof check === 'object' && check.routeIdentity === undefined) check.routeIdentity = null
    }
    this.armSchedule()
    this.egress.start()
    await this.restoreGateway().catch((error) => {
      this.logger?.warn?.(`model-sync: gateway restore failed: ${messageOf(error)}`)
    })
    if (this.disposed) return
    // A ledger that was archived or lost leaves provider baseURLs pointing at
    // our loopback gateway while no entry explains how to restore them. Repair
    // what the write-ahead snapshots can prove, and let the boot self-check
    // report anything that remains (never a silent green).
    await this.recoverOrphanedGatewayRoutes().catch((error) => {
      this.logger?.warn?.(`model-sync: gateway recovery failed: ${messageOf(error)}`)
    })
    if (this.disposed) return
    // Temporary adoptions retire themselves once the installed catalog ships
    // the official model/field. Never let a reconciliation bug block startup.
    await this.reconcileAdoptions({ reason: 'boot' }).catch((error) => {
      this.logger?.warn?.(`model-sync: adoption reconciliation failed: ${messageOf(error)}`)
    })
    if (this.disposed) return
    // The panel should open on the answer rather than on a button: after a
    // restart the first question is "did it load, and can it see my profile?".
    await this.runSelfCheck({ offline: true }).catch((error) => {
      this.logger?.warn?.(`model-sync: boot self-check failed: ${messageOf(error)}`)
    })
  }

  /**
   * Share overlapping catalog loads. Boot is cache-only. Manual checks can force a refresh.
   */
  refreshModelsDev(options = {}) {
    if (this.modelsDevLoader === undefined) return Promise.resolve(undefined)
    if (options.signal?.aborted === true) return Promise.reject(options.signal.reason)
    if (this.modelsDevPromise !== undefined) {
      if (options.signal === undefined) return this.modelsDevPromise
      // A caller that joins an already-running shared load must not cancel it
      // for the others, but its own abort should release the caller promptly.
      const shared = this.modelsDevPromise
      const signal = options.signal
      if (signal.aborted) return Promise.reject(signal.reason)
      return new Promise((resolve, reject) => {
        const onAbort = () => reject(signal.reason)
        signal.addEventListener('abort', onAbort, { once: true })
        shared.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort))
      })
    }
    if (this.modelsDevIndex !== undefined && options.force !== true) return Promise.resolve(this.modelsDevIndex)
    // Only the call that starts the shared load can cancel it; a caller that
    // joins an in-flight load still checks its own signal after awaiting.
    const signal = options.signal === undefined
      ? this.lifetime.signal
      : AbortSignal.any([options.signal, this.lifetime.signal])
    this.modelsDevPromise = (async () => {
      try {
        const result = await this.modelsDevLoader({
          cachePath: this.modelsDevCachePath,
          force: options.force === true,
          offline: options.offline === true,
          proxyFor: url => this.transportProxy(url),
          signal,
        })
        if (this.disposed) return undefined
        this.modelsDevIndex = result.index
        this.modelsDevInfo = {
          fetchedAt: result.fetchedAt,
          stale: result.stale === true,
          error: typeof result.error === 'string' ? result.error : undefined,
        }
        const metadata = this.metadataState()
        metadata.fetchedAt = result.fetchedAt
        metadata.stale = result.stale === true
        metadata.error = this.modelsDevInfo.error
        await this.store.save()
        return result.index
      } catch (error) {
        // A cancelled check must stop promptly; do not record the abort as a
        // catalog failure (another caller may still hold the cache).
        if (options.signal?.aborted === true) throw error
        if (this.disposed) return undefined
        const metadata = this.metadataState()
        metadata.error = error instanceof Error ? error.message : String(error)
        await this.store.save().catch(() => undefined)
        this.logger?.warn?.(`model-sync: models.dev unavailable: ${metadata.error}`)
        return undefined
      } finally {
        this.modelsDevPromise = undefined
      }
    })()
    return this.modelsDevPromise
  }

  /** Consume the one-shot note returned by the last metadata action. */
  takeMetadataNotice() {
    const notice = this.metadataNotice
    this.metadataNotice = undefined
    return notice
  }

  /** The persisted metadata namespace, created on first use for old state files. */
  metadataState() {
    const data = this.store.data
    if (data.metadata === null || typeof data.metadata !== 'object') {
      data.metadata = { records: {}, logs: [], fetchedAt: undefined, stale: false, error: undefined }
    }
    const metadata = data.metadata
    if (metadata.records === null || typeof metadata.records !== 'object') metadata.records = {}
    if (!Array.isArray(metadata.logs)) metadata.logs = []
    return metadata
  }

  /** One model's ledger row, created lazily. */
  metadataRecord(provider, id) {
    if (!safeLedgerKey(provider) || !safeLedgerKey(id)) {
      throw refuse('模型标识包含不支持的保留字符。', 400)
    }
    const records = this.metadataState().records
    if (!Object.hasOwn(records, provider) || !isLedgerObject(records[provider])) records[provider] = Object.create(null)
    const byProvider = records[provider]
    if (!Object.hasOwn(byProvider, id) || !isLedgerObject(byProvider[id])) byProvider[id] = {
      provider,
      id,
      firstSeenAt: Date.now(),
      pending: true,
      fields: {},
      log: [],
    }
    return byProvider[id]
  }

  /** Snapshot the settings document before a metadata write. */
  async snapshotMetadata(target, label) {
    return this.store.snapshot(
      `before-${label}-${target.provider}`,
      this.settingsAdapter.describe(),
    )
  }

  /** Add one human-readable line to the tab's change log. */
  metadataLog(provider, id, message, extra = {}) {
    const metadata = this.metadataState()
    const record = this.metadataRecord(provider, id)
    const row = { at: Date.now(), provider, modelId: id, message, ...extra }
    metadata.logs.push(row)
    if (metadata.logs.length > 300) metadata.logs.splice(0, metadata.logs.length - 300)
    if (!Array.isArray(record.log)) record.log = []
    record.log.push(row)
    if (record.log.length > 40) record.log.splice(0, record.log.length - 40)
  }

  /**
   * Write one field and remember where it came from. The previous value is not
   * overwritten in the settings until a caller decides to write; this only
   * maintains the ledger's view of what *this plugin* put there.
   */
  metadataSetField(provider, id, field, value, source, confidence, extra = {}) {
    const record = this.metadataRecord(provider, id)
    const previous = record.fields[field]
    const same = previous !== undefined && previous.source === source && isDeepStrictEqual(previous.value, value)
    record.fields[field] = { value, source, confidence, at: Date.now(), ...extra }
    if (source !== 'models.dev' && record.rejected?.[field] !== undefined) delete record.rejected[field]
    if (!same) this.metadataLog(provider, id,
      extra.external === true ? '设置中手动修改' : source === 'official' ? '官方来源更新' : '自动补全', {
        field,
        from: previous?.value,
        to: value,
        source,
      })
    return !same
  }

  metadataView(targets) {
    return metadataView(targets, this.metadataState())
  }

  activeGatewayEntry(target) {
    const gateway = this.store.data.gateway
    const row = gateway?.entries?.[target.provider]
    return row && ownedGatewayPort(target, row, gateway.port) !== undefined ? row : undefined
  }

  listingRoute(target) {
    const routed = this.activeGatewayEntry(target)
    const original = routed?.upstreamBaseURL ?? routed?.previousBaseURL
    const baseURL = target.adapter === 'deepseek' ? original ?? target.listingBaseURL
      : endpointFor(typeof original === 'string' ? { ...target, baseURL: original } : target).baseURL
    // The persisted identity binds the evidence without storing the endpoint or credentials.
    const identity = createHash('sha256').update(JSON.stringify([
      target.key, target.provider, baseURL, target.adapter, target.api, target.apiEnv, target.apiKey,
      Object.entries(target.headers ?? {}).sort(([left], [right]) => left.localeCompare(right)),
    ])).digest('hex')
    return { baseURL, identity }
  }

  currentCheck(target, identity) {
    const check = this.store.data.checks?.[target.provider]
    return check?.routeIdentity === undefined || check.routeIdentity === (identity ?? this.listingRoute(target).identity) ? check : undefined
  }

  reviewModels(target, ids) {
    const routeIdentity = this.listingRoute(target).identity
    return reviewModels(target, {
      routeIdentity,
      check: this.currentCheck(target, routeIdentity),
      records: this.store.data.metadata?.records?.[target.provider],
      gatewayOffline: Boolean(this.activeGatewayEntry(target)) && !this.gatewayHandle,
      modelsDevIndex: this.modelsDevIndex,
    }, ids)
  }

  reviewView(targets) {
    // DeepSeek Account's catalog is owned by the account listing and has no
    // writable model list. Review rows for it can never be resolved (missing
    // fields, `canWrite: false`), so they must not inflate the pending badge or
    // show unfixable "missing metadata" cards.
    const reviewable = targets.filter((target) =>
      !(target.provider === 'deepseek-account' && target.settingsPath.length === 1))
    const models = reviewable.flatMap((target) => this.reviewModels(target))
    const data = this.store.data
    return {
      models,
      pendingCount: models.filter((model) => model.pending).length,
      history: reviewHistory(data.checks ?? {}, data.reviewHistory ?? [], data.metadata?.logs ?? []),
    }
  }

  refreshReviewIgnores(target) {
    const rows = this.store.data.metadata?.records?.[target.provider]
    const ignored = Object.entries(rows ?? {}).filter(([, row]) => row?.reviewDecision?.signatures?.length)
    if (ignored.length === 0) return
    const identity = this.listingRoute(target).identity
    const models = new Map(this.reviewModels(target, ignored.map(([id]) => id)).map((model) => [model.id, model]))
    for (const [id, record] of ignored) {
      const decision = record?.reviewDecision
      if (decision?.action !== 'ignore' || !decision.signatures?.length) continue
      const model = models.get(id)
      const current = decision.routeIdentity === identity && model ? ordinaryReminderSignatures(model) : []
      const signatures = decision.signatures.filter((signature) => current.includes(signature))
      if (signatures.length === 0) delete record.reviewDecision
      else if (signatures.length !== decision.signatures.length) record.reviewDecision = { ...decision, signatures }
    }
  }

  addReviewHistory(rows) {
    this.store.data.reviewHistory = [...(this.store.data.reviewHistory ?? []), ...rows].slice(-200)
  }

  async saveReview(options) {
    if (this.busy !== undefined || this.visibilityBusy) throw new BusyError()
    this.busy = 'metadata'
    try {
      if (!safeLedgerKey(options.provider) || !safeLedgerKey(options.id)) throw refuse('模型标识无效。', 400)
      const { targets } = await configuredTargets(this.ctx, options.provider)
      const target = targets.find((row) => row.provider === options.provider)
      const model = target && this.reviewModels(target, [options.id])[0]
      if (!model || model.routeKey !== options.routeKey || model.revision !== options.revision ||
          model.reviewRevision !== options.reviewRevision || model.fingerprint !== options.fingerprint) {
        throw refuse('模型信息已变化，请切换到最新资料后重新核对。', 409)
      }
      const entries = target.modelEntries
      const current = entries?.find((row) => row?.id === model.id)
      const updated = current && { ...current }
      const decision = options.decision
      const requested = options.changes
      const changes = []
      if (decision === 'ignore' || decision === 'keep') {
        if (requested !== undefined || !(decision === 'keep' ? model.keepable : model.pending)) {
          throw refuse('当前模型没有可处理的提醒。', 409)
        }
      } else {
        if (decision !== undefined || !requested || typeof requested !== 'object' || Array.isArray(requested)) throw refuse('请输入要保存的模型信息。', 400)
        if (!model.canWrite) throw refuse('当前模型没有可写的配置条目。', 409)
        const allowedFields = metadataFieldsFor(target)
        for (const [field, change] of Object.entries(requested)) {
          if (!METADATA_FIELDS.includes(field) || !change || typeof change !== 'object') throw refuse('模型字段无效。', 400)
          if (!allowedFields.includes(field)) {
            throw refuse('DeepSeek 路由不支持模型级推理档位；请使用路由的 reasoningEffort 设置。', 400)
          }
          const fromCandidate = change.useCandidate === true
          const fact = model.fields[field]
          if (fromCandidate && (change.candidateSource !== fact.candidateSource || fact.candidate === undefined ||
            !isDeepStrictEqual(change.value, fact.candidate))) {
            throw refuse('候选值或来源已变化，请重新选择并预览。', 409)
          }
          const source = fromCandidate ? fact.candidateSource : 'user'
          const raw = change.value
          let value
          let hostValue
          if (field === 'input') {
            if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string' || !REVIEW_INPUTS.includes(item))) {
              throw refuse('请检查输入模态：只支持 text 与 image，且必须包含 text。', 400)
            }
            value = reviewInput(raw)
            hostValue = normalizeInput(value)
            if (value === undefined || hostValue === undefined || source === undefined) {
              throw refuse('请检查输入模态：只支持 text 与 image，且必须包含 text。', 400)
            }
          } else {
            value = validFieldValue(field, raw)
            hostValue = value
            if (value === undefined || source === undefined) throw refuse('请检查所填写的模型字段。', 400)
          }
          const key = entryFieldFor(target, field)
          if (hostValue !== undefined) updated[key] = hostValue
          changes.push({ field, key, from: fact.observed ?? fact.value, value, source, hostValue })
        }
        if (changes.length === 0) throw refuse('没有待保存的模型字段。', 400)
        const changedLimits = changes.some(({field}) => field === 'contextWindow' || field === 'maxTokens')
        const context = updated.contextWindow ?? model.fields.contextWindow.value
        const output = updated.maxTokens ?? model.fields.maxTokens.value
        if (changedLimits && context > 0 && output > context) throw refuse('最大输出不能超过上下文窗口。', 400)
        if (changes.some(({field}) => field === 'maxTokens') && target.adapter === 'deepseek' && target.modelMaxTokens > 0 && output > target.modelMaxTokens) {
          throw refuse(`超过该路由的最大输出上限 ${target.modelMaxTokens}。`, 400)
        }
      }

      const settings = this.settingsAdapter.service()
      const metadataBefore = structuredClone(this.store.data.metadata)
      const historyBefore = this.store.data.reviewHistory
      const nextEntries = changes.length && !isDeepStrictEqual(current, updated) ? entries.map((row) => row === current ? updated : row) : undefined
      let committedRevision
      if (nextEntries) {
        await this.snapshotMetadata(target, 'review')
        try {
          await settings.mutate(target.settingsNs, [{ op: 'set', path: target.settingsPath, value: nextEntries }], target.revision)
        } catch (error) {
          if (isConflict(error)) throw refuse('配置已变化，请刷新后重新保存。', 409)
          throw error
        }
        committedRevision = describeSections(settings).find(({ ns }) => ns === target.settingsNs)?.revision
      }
      try {
        const record = this.metadataRecord(model.provider, model.id)
        record.fields ??= {}
        record.reviewRevision = model.reviewRevision + 1
        if (decision === 'ignore') {
          const signatures = ordinaryReminderSignatures(model)
          record.reviewDecision = { action: 'ignore', routeIdentity: this.listingRoute(target).identity, signatures }
        }
        if (decision === 'keep') {
          for (const { kind, field } of model.issues) {
            if (kind !== 'conflict' || model.fields[field].locked) continue
            const value = validFieldValue(field, current?.[entryFieldFor(target, field)])
            if (value === undefined) continue
            const source = model.fields[field].observed !== undefined ? 'user' : model.fields[field].source ?? 'user'
            record.fields[field] = { value, source, confidence: 'high', at: Date.now(), reviewPinned: true }
          }
        }
        if (decision) {
          this.addReviewHistory([{ at: Date.now(), type: 'decision', provider: model.provider, model: model.id,
            title: decision === 'keep' ? '保留当前配置' : '忽略本次提醒' }])
        }
        for (const change of changes) {
          const { field, value, source, hostValue } = change
          const at = Date.now()
          // Store the value the host actually received (never the raw selection).
          if (field === 'input') record.reviewInput = { value: hostValue ?? value, source, at }
          if (hostValue !== undefined) {
            record.fields[field] = { value: hostValue, source, confidence: source === 'models.dev' ? 'medium' : 'high', at, reviewPinned: source !== 'official' }
            if (record.rejected?.[field] !== undefined) delete record.rejected[field]
          }
          this.metadataLog(model.provider, model.id, '保存模型配置', { field, from: change.from, to: hostValue ?? value, source })
        }
        await this.store.save()
      } catch (error) {
        this.store.data.metadata = metadataBefore
        this.store.data.reviewHistory = historyBefore
        if (nextEntries) await this.rollbackMetadataWrite(target, entries, nextEntries, committedRevision)
        throw error
      }
      return this.view()
    } finally {
      this.busy = undefined
    }
  }

  /**
   * Backfill explicit model lists once the public catalog is available. This is
   * deliberately fire-and-forget: a slow catalog must not delay the panel, and
   * a conflict is harmless because the next check retries.
   */
  async warmMetadata() {
    if (this.busy !== undefined) throw new BusyError()
    this.busy = 'metadata'
    try {
      const { targets } = await configuredTargets(this.ctx)
      const fields = { updated: 0, promoted: 0, adopted: 0 }
      let providers = 0
      for (const target of targets) {
        if (this.disposed) break
        try {
          const fresh = await this.freshTarget(target.provider, target.settingsNs)
          this.refreshReviewIgnores(fresh)
          await this.autoFillMetadata(fresh, fields)
          providers += 1
        } catch (error) {
          this.logger?.warn?.(`model-sync: metadata warm-up for ${target.provider} failed: ${messageOf(error)}`)
        }
      }
      return { updated: fields.updated, fields, providers }
    } finally {
      this.busy = undefined
    }
  }

  /**
   * Fill fields that are missing on a route that states its own model list.
   *
   * This is deliberately conservative:
   *  - a route that inherits the adapter catalog is never materialized here;
   *  - pinned values and user-set input capabilities are preserved;
   *    models.dev never replaces hand-written values;
   *  - models.dev only ever supplies values for an exact provider/model pair;
   *  - every write is a single revision-checked `set` of the whole model array.
   */
  async autoFillMetadata(target, totals) {
    if (!Array.isArray(target.modelEntries) || target.modelEntries.length === 0) return 0
    if (target.provider === 'deepseek-account' && target.settingsPath.length === 1) return 0
    const check = this.currentCheck(target)
    // A failed check inherits the previous catalog so the panel can keep
    // rendering it. Those rows are useful history, but they are not a fresh
    // official answer and must not overwrite a field during this run.
    const officialTrusted = check?.status === 'ok'
    const catalog = new Map((check?.catalog ?? []).map((model) => [model.id, model]))
    // The installed pi-ai catalog is a local source. It is read even
    // when the provider listing failed, because it can still describe a model's
    // input capability without any network answer. Its fingerprint is recorded
    // in the ledger: a later host upgrade that no longer lists an id turns that
    // id's `host`-sourced fields stale instead of leaving them looking official.
    let nativeById = new Map()
    let nativeFingerprint
    let nativeProtocols = 0
    /** @type {any} */
    let previousProvenance
    if (target.adapter !== 'deepseek') {
      try {
        const installed = (await this.nativeCatalog(target.provider)) ?? []
        nativeById = new Map(installed.map((model) => [model.id, model]))
        nativeFingerprint = catalogFingerprint(installed)
        nativeProtocols = new Set(installed.map((model) => model.api).filter(Boolean)).size
        const ledgerMetadata = this.metadataState()
        const provenance = ledgerMetadata.catalogProvenance ?? (ledgerMetadata.catalogProvenance = {})
        // Keep the previous fingerprint: staleness is a *change* of the
        // installed catalog, not "this provider has no installed catalog".
        previousProvenance = provenance[target.provider]
        provenance[target.provider] = {
          fingerprint: nativeFingerprint,
          protocolCount: nativeProtocols,
          count: installed.length,
          at: Date.now(),
        }
      } catch {
        nativeById = new Map()
      }
    }
    this.lifetime.signal.throwIfAborted()
    const staged = []
    const metas = []
    let changed = false
    const entries = target.modelEntries.map((entry) => {
      if (entry === null || typeof entry !== 'object') return entry
      const id = String(entry.id ?? '')
      if (id.length === 0 || !safeLedgerKey(id)) return entry
      const official = officialTrusted ? catalog.get(id) : undefined
      const native = nativeById.get(id)
      const officialSource = official ?? (target.adapter === 'deepseek' ? undefined : native)
      // Provenance of the best available source. Only the route's own listing
      // is "official"; the installed catalog is this machine's catalog, so a
      // value taken from it is `host` and stays pending until the provider
      // itself answers. This is what MS-4 protects: route defaults must not
      // masquerade as official facts.
      const officialOrigin = official !== undefined ? 'official' : officialSource !== undefined ? 'host' : undefined
      const record = this.metadataState().records?.[target.provider]?.[id]
      // A model that the installed catalog used to describe but no longer does
      // is stale: keep the values, stop presenting them as confirmed. Only a
      // non-empty catalog that changed can prove that; an absent catalog says
      // nothing about any id.
      if (record !== undefined) {
        if (official !== undefined || nativeById.has(id)) {
          // A fresh official answer (or a catalog that lists the id again)
          // revalidates the row; staleness must not survive good evidence.
          record.stale = false
        } else if (nativeById.size > 0 && previousProvenance !== undefined &&
          previousProvenance.fingerprint !== nativeFingerprint &&
          Object.values(record.fields ?? {}).some((field) => field?.source === 'host')) {
          record.stale = true
        }
      }
      const fallback = this.modelsDevIndex === undefined
        ? undefined
        : metadataFor(this.modelsDevIndex, target.provider, id)
      const next = { ...entry }
      const writes = []
      const clamp = (field, value) => (
        field === 'maxTokens' && target.adapter === 'deepseek' &&
        Number.isInteger(target.modelMaxTokens) && target.modelMaxTokens > 0 &&
        Number.isInteger(value)
          ? Math.min(value, target.modelMaxTokens)
          : value
      )
      for (const field of metadataFieldsFor(target)) {
        const fieldKey = entryFieldFor(target, field)
        const officialRaw = field === 'input'
          ? firstInput(official?.input, official?.inputModalities, native?.input, native?.inputModalities)
          : officialSource?.[field]
        const officialValue = validFieldValue(field, clamp(field, officialRaw))
        const fallbackValue = validFieldValue(field, clamp(field, fallback?.[field]))
        const current = entry[fieldKey]
        const previous = record?.fields?.[field]
        if (previous?.reviewPinned === true && isDeepStrictEqual(current, previous.value)) continue
        // A value that no longer matches what the ledger says this plugin
        // wrote was changed outside the panel (DSH settings, another tool).
        // It is a hand-written value now. The official source outranks all
        // user values by product decision, but the aggregator must not touch it.
        const manual = current !== undefined && previous !== undefined && !isDeepStrictEqual(current, previous.value)
        const external = previous?.external === true
        // `input` is a capability switch, not a measurement: a non-empty value
        // in settings is a user decision unless this plugin wrote that exact
        // value as a models.dev fallback. A later official answer may replace a
        // fallback, but never a hand-written `[text]`.
        const userInput = field === 'input' && !inputMissing(current) &&
          (previous === undefined || previous.source === 'user' || !isDeepStrictEqual(current, previous.value))
        let nextValue
        let source
        let confidence
        if (userInput) {
          // Adopt the hand-written capability so the tab reflects settings and
          // neither models.dev nor an official answer silently widens it.
          writes.push({ field, value: current, source: 'user', confidence: 'high', external: true, adopt: true })
          continue
        }
        if (officialValue !== undefined) {
          if (previous !== undefined && previous.source !== officialOrigin && isDeepStrictEqual(current, officialValue)) {
            // The value was already right, but it was credited to models.dev
            // or to the user. Promote the provenance without a settings write.
            writes.push({ field, value: officialValue, source: officialOrigin, confidence: officialOrigin === 'official' ? 'high' : 'medium', promote: true })
          } else if (!isDeepStrictEqual(current, officialValue)) {
            // The best available source wins, including over a hand-written DSH setting.
            nextValue = officialValue
            source = officialOrigin
            confidence = officialOrigin === 'official' ? 'high' : 'medium'
          }
        } else if (manual || external) {
          // Adopt the hand-written value into the ledger so the tab shows what
          // is actually in settings. models.dev never overwrites it.
          writes.push({ field, value: current, source: 'user', confidence: 'high', external: true, adopt: true })
          continue
        } else {
          const absent = field === 'input' ? inputMissing(current) : current === undefined
          if (record?.rejected?.[field] === undefined &&
              (previous === undefined || previous.source === 'models.dev') &&
              absent && fallbackValue !== undefined) {
            nextValue = fallbackValue
            source = 'models.dev'
            confidence = fallback.confidence
          } else if (record?.rejected?.[field] === undefined &&
                     previous?.source === 'models.dev' && fallbackValue !== undefined &&
                     isDeepStrictEqual(current, previous.value) && !isDeepStrictEqual(current, fallbackValue)) {
            nextValue = fallbackValue
            source = 'models.dev'
            confidence = fallback.confidence
          }
        }
        if (nextValue === undefined && !writes.some((item) => item.field === field)) continue
        if (nextValue !== undefined) {
          writes.push({ field, value: nextValue, source, confidence })
          next[fieldKey] = nextValue
          if (!isDeepStrictEqual(nextValue, current)) changed = true
        }
      }
      if (writes.length === 0 && record === undefined) return entry
      if (writes.length > 0 || record !== undefined) {
        metas.push({
          id,
          name: official?.name ?? entry.name ?? id,
          family: fallback?.family,
          modality: fallback?.modality,
          canonical: fallback?.canonical,
          firstSeenAt: record?.firstSeenAt ?? Date.now(),
          upstreamCreatedAt: official?.createdAt ?? record?.upstreamCreatedAt,
        })
      }
      for (const write of writes) staged.push({ id, ...write })
      return next
    })
    if (staged.length === 0 && metas.length === 0) return 0
    const metadataBefore = structuredClone(this.store.data.metadata)
    const commit = async () => {
      for (const item of staged) {
        this.metadataSetField(target.provider, item.id, item.field, item.value, item.source, item.confidence,
          item.external === true ? { external: true } : {})
      }
      for (const meta of metas) {
        const record = this.metadataRecord(target.provider, meta.id)
        if (meta.name !== undefined && meta.name !== meta.id) record.name = meta.name
        if (meta.family !== undefined) record.family = meta.family
        if (meta.modality !== undefined) record.modality = meta.modality
        if (meta.canonical !== undefined) record.canonical = meta.canonical
        record.firstSeenAt ??= meta.firstSeenAt
        if (meta.upstreamCreatedAt !== undefined) record.upstreamCreatedAt = meta.upstreamCreatedAt
        const rows = Object.values(record.fields ?? {})
        record.pending = rows.length > 0 && rows.some((row) => row.source !== 'official')
      }
      await this.store.save()
    }
    const countCommitted = () => {
      if (!totals) return
      for (const item of staged) {
        const previous = metadataBefore?.records?.[target.provider]?.[item.id]?.fields?.[item.field]
        if (item.adopt === true) {
          if (previous?.source !== item.source || !isDeepStrictEqual(previous.value, item.value)) totals.adopted += 1
        } else if (item.promote === true) totals.promoted += 1
        else totals.updated += 1
      }
    }
    if (!changed) {
      try {
        await commit()
        countCommitted()
      } catch (error) {
        this.store.data.metadata = metadataBefore
        throw error
      }
      return 0
    }
    const before = target.modelEntries
    const settings = this.settingsAdapter.service()
    await this.snapshotMetadata(target, 'metadata-autofill')
    this.lifetime.signal.throwIfAborted()
    try {
      await settings.mutate(target.settingsNs, [{
        op: 'set',
        path: [...target.settingsPath],
        value: entries,
      }], target.revision)
    } catch (error) {
      if (isConflict(error)) {
        const metadata = this.metadataState()
        metadata.logs.push({ at: Date.now(), provider: target.provider, modelId: '*', message: '并发修改导致自动补全跳过' })
        if (metadata.logs.length > 300) metadata.logs.splice(0, metadata.logs.length - 300)
        await this.store.save().catch(() => undefined)
        return 0
      }
      throw error
    }
    const committedRevision = describeSections(settings).find(({ ns }) => ns === target.settingsNs)?.revision
    try {
      await commit()
      countCommitted()
      return 1
    } catch (error) {
      this.store.data.metadata = metadataBefore
      await this.rollbackMetadataWrite(target, before, entries, committedRevision)
      throw error
    }
  }

  dispose() {
    this.disposed = true
    this.lifetime.abort()
    if (this.timer !== undefined) clearTimeout(this.timer)
    return Promise.all([
      this.egress.stop(), this.stopGateway(),
      this.checkRun?.catch(() => undefined), this.selfCheckRun?.catch(() => undefined),
    ])
  }

  /**
   * When the daily timer will next fire, or `undefined` when it is off.
   * Local time on purpose: the hour is something the user typed on this clock.
   */
  nextScheduledAt(nowMs = Date.now()) {
    const schedule = this.store.data.schedule ?? DEFAULT_SCHEDULE
    if (schedule?.enabled !== true) return undefined
    const hour = Number.isInteger(schedule.hour) ? schedule.hour : DEFAULT_SCHEDULE.hour
    const now = new Date(nowMs)
    const next = new Date(now)
    next.setHours(hour, 0, 0, 0)
    if (next.getTime() <= now.getTime()) next.setDate(next.getDate() + 1)
    return next.getTime()
  }

  /** Arm the next daily check. Only one timer exists; each arm replaces it. */
  armSchedule() {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    if (this.disposed) return
    const at = this.nextScheduledAt()
    if (at === undefined) return
    const delay = at - Date.now()
    const timer = setTimeout(() => {
      this.check({ reason: 'schedule' })
        .catch((error) => {
          this.logger?.warn?.(`model-sync: scheduled check failed: ${error instanceof Error ? error.message : String(error)}`)
        })
        .finally(() => {
          if (this.disposed !== true) this.armSchedule()
        })
    }, Math.min(delay, 2_147_483_000))
    if (typeof timer.unref === 'function') timer.unref()
    this.timer = timer
  }

  /** The proxy this machine currently offers, and whether this plugin will use it. */
  async proxyState(options) {
    const detected = await this.proxyWatcher.current(options)
    return {
      enabled: this.store.data.outbound.enabled,
      available: detected.url !== undefined,
      url: detected.url,
      source: detected.source,
      detail: detected.detail,
      reason: detected.reason,
    }
  }

  async transportProxy(url) {
    await this.ledgerReady
    if (!this.store.data.outbound.enabled) return undefined
    const route = await this.proxyWatcher.routeFor(url)
    if (route.kind === 'direct') return undefined
    if (route.kind === 'proxy') return route.url
    throw new Error(route.reason || '系统代理策略无法用于该请求')
  }

  /**
   * What bili currently has for those hosts. Read-only.
   *
   * `mode` and `rows` are what the panel shows: the whole point of this feature
   * is that the user can see the difference between "bili has no proxy for
   * Google" and "bili has one and it is stale".
   */
  async biliState(targets) {
    return (await this.inspectBili(targets)).view
  }

  async inspectBili(targets) {
    const saved = this.store.data.bili ?? {}
    const enabled = saved.enabled !== false
    /** @type {any} */
    const base = {
      enabled,
      status: saved.status,
      at: stamp(saved.at),
      error: saved.error,
      warning: enabled ? saved.warning : undefined,
      written: Array.isArray(saved.written) ? saved.written.length : 0,
    }
    const unavailable = (status, candidate = false, error) => ({
      view: { ...base, status, error, warning: undefined, found: false, candidate, hosts: [], rows: [] },
    })
    const withdrawing = !enabled || saved.revokeRequested === true
    let where
    let lane
    try {
      if (withdrawing && !await this.egress.needsCleanup(saved)) {
        return unavailable(enabled ? 'nothing-to-revoke' : 'disabled')
      }
      where = this.bili.locate()
      if (!where) {
        const pending = await this.egress.waitingStatus(withdrawing)
        const status = pending === 'waiting-bili' && !saved.written?.length ? (saved.status === 'no-proxy' ? 'no-proxy' : 'no-bili') : pending
        return unavailable(status)
      }
      try {
        lane = await readLane(this.bili, where)
      } catch (error) {
        if (!(error instanceof LaneUnavailable)) throw error
        return unavailable(await this.egress.waitingStatus(withdrawing), true)
      }
    } catch (error) {
      return unavailable('error', Boolean(where), messageOf(error))
    }
    if (withdrawing && !['applied-unverified', 'rejected', 'error', 'conflict'].includes(base.status)) {
      base.status = 'revoke-pending'
    }
    // Older ledgers used "rejected" for any error before a PUT. A fresh read
    // has just succeeded; only retain an actual PUT response as a refusal.
    if (base.status === 'rejected' && saved.phase !== 'put-rejected' && !/bili refused the config \(4\d\d\)/.test(base.error ?? '')) {
      base.status = saved.phase === 'conflict' ? 'conflict' : (/could not reach/.test(base.error ?? '') ? 'waiting-bili' : 'error')
      if (base.status === 'waiting-bili') base.error = undefined
    }
    const configured = new Set(targets.map((target) => safeHostname(target.baseURL)?.toLowerCase()))
    const hosts = DEFAULT_PROXY_HOSTS.filter((host) => configured.has(host.toLowerCase()))
    const providers = lane?.providers ?? {}
    const globalMode = typeof lane?.config.upstreamProxyMode === 'string' ? lane.config.upstreamProxyMode : undefined
    const sameConfig = saved.configIdentity ? saved.configIdentity === lane.identity : !saved.origin || saved.origin === where.origin
    const owned = new Set((saved.written ?? []).filter((entry) => sameConfig && entry?.written !== undefined
      && isDeepStrictEqual(providers[entry.key], entry.written)).map((entry) => entry.key))
    if (owned.size < base.written && ['applied', 'unchanged', 'disabled', 'revoked'].includes(base.status)) {
      base.status = withdrawing ? 'revoke-pending' : 'conflict'
      base.error = '当前 bili 配置与账本记录不一致，需重新核对'
    }
    const view = {
      ...base,
      recorded: base.written,
      written: owned.size,
      found: true,
      candidate: true,
      origin: where.origin,
      pid: where.pid,
      configPath: lane.identity,
      globalMode,
      hosts,
      rows: hosts.map((host) => {
        const entry = /** @type {any} */ (providers)[`https://${host}`]
        const key = `https://${host}`
        return {
          host,
          key,
          proxy: typeof entry?.proxy === 'string' && entry.proxy.trim() !== ''
            ? proxyDisplay(entry.proxy) ?? '代理地址无效' : undefined,
          present: entry !== undefined,
          owned: owned.has(key),
        }
      }),
    }
    return { view, config: lane.config, sameConfig }
  }

  async syncBili({ reason = 'manual' } = {}) {
    return this.egress.run(reason === 'settings' ? 'settings' : 'manual', reason)
  }

  async revokeBili({ reason = 'manual' } = {}) {
    return this.egress.run('revoke', reason)
  }

  /**
   * Ports the gateway must never bind. The compression lane answers model
   * traffic on its own port and refuses a tunnel aimed at itself, so binding
   * there would turn every request into a 403.
   */
  async reservedPorts() {
    const ports = new Set([BILI_ZONE_PORT])
    try {
      const where = await this.bili.locate()
      const port = where === undefined ? undefined : Number(new URL(where.origin).port)
      if (Number.isInteger(port) && port > 0) ports.add(port)
    } catch {
      // A missing lane only means the default reservation is all we know.
    }
    return [...ports]
  }

  /** Gateway bookkeeping for the panel. State and the live handle only. */
  async gatewayState(proxy) {
    const saved = this.store.data.gateway ?? {}
    const handle = this.gatewayHandle
    const exit = proxy
    return {
      enabled: saved.enabled === true,
      running: handle !== undefined && typeof handle.port === 'number',
      url: handle?.url,
      port: handle?.port,
      stats: handle?.stats?.(),
      exit: exit === undefined
        ? undefined
        : {
          available: exit.available === true,
          url: exit.available === true ? proxyDisplay(exit.url) : undefined,
          source: exit.source,
        },
      entries: Object.entries(saved.entries ?? {}).map(([provider, row]) => ({
        provider,
        routeId: row.routeId,
        at: stamp(row.at),
        models: Object.keys(row.models ?? {}).length,
        previousBaseURL: row.previousBaseURL,
        // A narrowed route answers one protocol on the way in and is translated
        // per model on the way out; saying so is what makes the panel's "why
        // did my model list change" question answerable.
        inbound: row.inbound,
        addedAfterRouting: (row.addedAfterRouting ?? []).length,
        // Non-zero means the probe could not name a protocol for that many of
        // the route's own models, which is why the route was left un-narrowed.
        unattributed: (row.unattributed ?? []).length,
        // Protocols the probe could not reach at all; when this is non-empty the
        // un-narrowed route is a "try again later", not a permanent state.
        blind: row.blind ?? [],
      })),
    }
  }

  /**
   * How this particular upstream wants to be authenticated.
   *
   * A route that speaks `anthropic-messages` is not necessarily an Anthropic
   * deployment: opencode serves that protocol behind a bearer token, and the
   * encoder's `x-api-key` gets a 401. So the route states its own auth, and the
   * server applies it after the encoder.
   *
   * @param {any} target a configured route
   * @returns {Record<string, string> | undefined}
   */
  authHeadersFor(target) {
    const key = typeof target.apiKey === 'string' && target.apiKey.length > 0 ? target.apiKey : undefined
    if (key === undefined) return undefined
    const api = target.api ?? 'openai-completions'
    if (api === 'anthropic-messages') return { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
    if (api === 'google-generative-ai') return { 'x-goog-api-key': key }
    return { authorization: `Bearer ${key}` }
  }

  /** Rebuild the runtime route table with fresh credentials from the host. */
  async refreshGatewayRoutes() {
    const { targets } = await configuredTargets(this.ctx, undefined, { gatewayEntries: this.store.data.gateway?.entries ?? {} })
    /** @type {Map<string, any>} */
    const routes = new Map()
    for (const [provider, row] of Object.entries(this.store.data.gateway?.entries ?? {})) {
      const target = targets.find((candidate) => candidate.provider === provider)
      if (target === undefined) continue
      // `target.baseURL` becomes this gateway once the route is written, so the
      // upstream is remembered on the entry: reading the live value here would
      // point the gateway at itself on the next refresh — and would also hide
      // the host-specific headers below.
      const upstreamBaseURL = typeof row.upstreamBaseURL === 'string'
        ? row.upstreamBaseURL
        : row.previousBaseURL ?? target.baseURL
      // During initial routing the settings still point at the recorded upstream.
      // After a manual redirect, keep the journal for recovery without pairing
      // the new settings' credentials with the old upstream.
      if (target.baseURL !== upstreamBaseURL && !this.activeGatewayEntry(target)) continue
      /**
       * opencode answers `400 MissingSessionID` to anything without this header,
       * and a rewritten baseURL means the harness never sends it. Stable per
       * route so the provider can attribute requests to one session.
       */
      const host = typeof upstreamBaseURL === 'string' ? safeHostname(upstreamBaseURL) : undefined
      const session = host !== undefined && /(^|\.)opencode\.ai$/.test(host)
        ? { 'x-opencode-session': row.session ?? `model-sync-${target.key}` }
        : {}
      // Translation needs target-model metadata (output ceiling, reasoning
      // support, thinking-level map, wire-compat switches). The installed
      // pi-ai catalog is the most complete local source; user-stated entries
      // override it, and route-level compat is the baseline. DeepSeek/other
      // adapters have no built-in catalog here, so the chain falls back to
      // target defaults (defaultMaxTokens/modelMaxTokens/route compat).
      let installedModels = []
      try {
        const loaded = this.nativeCatalog === undefined ? undefined : await this.nativeCatalog(target.provider)
        if (Array.isArray(loaded)) installedModels = loaded
      } catch {
        installedModels = []
      }
      /** @type {Map<string, any>} */
      const installedById = new Map(installedModels
        .filter((model) => model !== null && typeof model === 'object' && model.id !== undefined)
        .map((model) => [String(model.id), model]))
      const statedEntries = Array.isArray(target.modelEntries) ? target.modelEntries : []
      const modelOverrides = target.modelOverrides !== null && typeof target.modelOverrides === 'object'
        && !Array.isArray(target.modelOverrides)
        ? target.modelOverrides
        : undefined
      routes.set(row.routeId, {
        tap: target.api,
        upstreamBaseURL,
        apiKey: target.apiKey,
        headers: target.headers,
        authHeaders: { ...session, ...(this.authHeadersFor(target) ?? {}) },
        models: new Map(Object.entries(row.models ?? {})),
        targetInfo: (model) => {
          const modelId = String(model ?? '')
          const catalogModel = installedById.get(modelId)
          const direct = statedEntries.find((item) =>
            item !== null && typeof item === 'object' && String(item.id) === modelId)
          const override = modelOverrides !== undefined && Object.hasOwn(modelOverrides, modelId)
            ? modelOverrides[modelId]
            : undefined
          // `models` and `modelOverrides` cannot coexist, but tests/legacy
          // callers may hand us either; prefer a stated list, then override.
          const stated = direct ?? (override !== null && typeof override === 'object' && !Array.isArray(override)
            ? { ...override, id: modelId }
            : undefined)
          const statedEfforts = stated?.reasoningEfforts
          const catalogMap = catalogModel?.thinkingLevelMap !== null
            && typeof catalogModel?.thinkingLevelMap === 'object'
            && !Array.isArray(catalogModel.thinkingLevelMap)
            ? catalogModel.thinkingLevelMap
            : undefined
          // pi-ai only inherits the installed entry's compat while the model
          // still speaks the same wire protocol (a route `api` repoint drops
          // the catalog compat block); the model's reasoning/maxTokens still
          // ride along. `row.models` is the protocol the gateway forwards this
          // model in; `target.api` is the route-wide fallback.
          const resolvedModelApi = row.models?.[modelId] ?? target.api
          const catalogCompat = catalogModel?.api === undefined
            || resolvedModelApi === undefined
            || catalogModel.api === resolvedModelApi
            ? catalogModel?.compat
            : undefined
          let reasoning
          let thinkingLevelMap
          if (statedEfforts === false) {
            reasoning = false
            thinkingLevelMap = undefined
          } else if (statedEfforts !== null && typeof statedEfforts === 'object' && !Array.isArray(statedEfforts)) {
            // pi-ai resolves a declared dict into a complete map (undeclared
            // levels pinned null); it does not merge with the catalog map.
            reasoning = true
            thinkingLevelMap = thinkingLevelMapFromEfforts(statedEfforts)
          } else {
            reasoning = typeof catalogModel?.reasoning === 'boolean' ? catalogModel.reasoning : undefined
            thinkingLevelMap = catalogMap
          }
          return {
            maxTokens: positiveInteger(stated?.maxTokens)
              ?? positiveInteger(catalogModel?.maxTokens)
              ?? positiveInteger(target.defaultMaxTokens)
              ?? positiveInteger(target.modelMaxTokens),
            reasoning,
            thinkingLevelMap,
            // Mirror pi-ai's `resolveModelCompat()`: installed catalog compat
            // is the floor, the route's compat overrides it, and the model's
            // own compat overrides both.
            compat: pickGatewayCompat(catalogCompat, target.compat, stated?.compat),
          }
        },
      })
    }
    this.gatewayRoutesCache = routes
    return routes
  }

  /** Start the listener if it is not running yet. Writes nothing to settings. */
  async ensureGateway() {
    if (this.disposed) throw new Error('the controller was disposed')
    if (this.gatewayHandle !== undefined) return this.gatewayHandle
    // Two clicks (or a click during boot) would otherwise both pass the check
    // above, both bind a listener, and only the last would be reachable — an
    // orphan listener with no way to stop it.
    if (this.ensureRun !== undefined) return this.ensureRun
    this.ensureRun = this.#openGateway().finally(() => {
      this.ensureRun = undefined
    })
    return this.ensureRun
  }

  async #openGateway() {
    const routes = await this.refreshGatewayRoutes()
    if (routes.size === 0) throw refuse('no provider is routed through the gateway yet', 409)
    const gateway = this.gateway ?? await import('./gateway/server.js')
    const handle = gateway.createGateway({
      // Called per request, so a route change never needs a restart.
      routes: () => this.gatewayRoutesCache,
      proxyFor: (_host, url) => this.transportProxy(url),
      logger: this.logger,
    })
    const forbidden = await this.reservedPorts()
    if (this.disposed) throw new Error('the controller was disposed')
    try {
      await handle.start(this.store.data.gateway?.port ?? 0, forbidden)
      if (this.disposed) throw new Error('the controller was disposed')
      const saved = this.store.data.gateway
      if (saved.port !== handle.port) {
        // Older ledgers only recorded the shared port. Preserve that evidence
        // before saving the new listener port, including across partial repairs.
        const entries = Object.fromEntries(Object.entries(saved.entries).map(([provider, row]) => [
          provider, Object.hasOwn(row, 'routedPort') ? row : { ...row, routedPort: saved.port ?? null },
        ]))
        await this.recordGateway({ port: handle.port, entries })
      } else {
        await this.recordGateway({ port: handle.port })
      }
      if (this.disposed) throw new Error('the controller was disposed')
    } catch (error) {
      await handle.stop?.()
      throw error
    }
    this.gatewayHandle = handle
    return handle
  }

  async startGateway() {
    const handle = await this.ensureGateway()
    return { url: handle.url, port: handle.port }
  }

  async stopGateway() {
    if (this.ensureRun) await this.ensureRun.catch(() => undefined)
    const handle = this.gatewayHandle
    this.gatewayHandle = undefined
    if (handle !== undefined) await handle.stop?.()
    return { running: false }
  }

  /**
   * Bring the gateway back up on boot.
   *
   * A routed provider's `baseURL` lives in the user's settings, so it survives a
   * restart; the listener does not. Leaving the two out of sync would make every
   * request to that provider fail with a connection refused and no explanation,
   * so this either restarts the listener (and re-points baseURLs at the port it
   * actually got) or puts the baseURLs back and says why.
   */
  async restoreGateway() {
    const entries = this.store.data.gateway?.entries ?? {}
    if (Object.keys(entries).length === 0) return
    let lastError
    for (let attempt = 0; attempt < GATEWAY_ROUTE_WAIT_ATTEMPTS; attempt += 1) {
      if (this.disposed) return
      // Provider routes can still be settling while the loader mounts adapter
      // rows (the same window `selfCheck` retries for). Starting the gateway
      // before they are readable used to fail immediately and then fail the
      // revert too, leaving dead baseURLs and a stopped listener.
      let visible = true
      try {
        const { targets } = await configuredTargets(this.ctx, undefined, { localOnly: true })
        visible = targets.length > 0
      } catch {
        visible = false
      }
      if (!visible) {
        lastError = new Error('no provider route is readable yet')
        if (attempt + 1 < GATEWAY_ROUTE_WAIT_ATTEMPTS) await delay(GATEWAY_ROUTE_WAIT_MS)
        continue
      }
      try {
        const handle = await this.ensureGateway()
        if (this.disposed) return
        await this.reconcileGatewayPort(handle.port)
        return
      } catch (error) {
        if (this.disposed) return
        lastError = error
        // Only a still-settling provider directory is worth another attempt; a
        // port bind refusal or a settings rejection is not.
        if (!/no provider is routed through the gateway yet/.test(messageOf(error))) break
        if (attempt + 1 < GATEWAY_ROUTE_WAIT_ATTEMPTS) await delay(GATEWAY_ROUTE_WAIT_MS)
      }
    }
    if (this.disposed) return
    this.logger?.warn?.(`model-sync: the gateway did not start: ${messageOf(lastError)}`)
    await this.revertRoutedBases('the gateway did not start, so the routes were put back')
  }

  /**
   * Configured routes whose `baseURL` still points at this plugin's loopback
   * gateway although no live entry/listener serves it. A lost or archived
   * ledger leaves exactly this state; the self-check must not call it healthy.
   * @param {any[]} targets configured routes
   * @returns {{ provider: string, baseURL: string }[]}
   */
  orphanedGatewayRoutes(targets) {
    const entries = this.store.data.gateway?.entries ?? {}
    const handle = this.gatewayHandle
    const handleURL = typeof handle?.url === 'string' ? handle.url : undefined
    const orphans = []
    for (const target of Array.isArray(targets) ? targets : []) {
      if (gatewayAddressOf(target?.configuredBaseURL) === undefined) continue
      const row = entries[target.provider]
      if (handleURL !== undefined && row !== undefined && target.configuredBaseURL === `${handleURL}/g/${row.routeId}`) continue
      orphans.push({ provider: target.provider, baseURL: target.configuredBaseURL })
    }
    return orphans
  }

  /** Append an informational/notice row to the ledger. */
  addNotice(kind, detail, severity = undefined) {
    const current = Array.isArray(this.store.data.notices) ? this.store.data.notices : []
    this.store.data.notices = [...current, {
      at: new Date().toISOString(), kind, detail,
      ...(severity === 'error' ? { severity: 'error' } : {}),
    }]
  }

  /**
   * Undo a gateway baseURL using the write-ahead snapshot taken by
   * `routeGateway`. Only snapshots labelled `before-gateway-route` count, and
   * only while the provider's snapshot value is not itself a gateway URL (a
   * snapshot taken before routing a second provider can contain the first
   * provider already routed; keep looking for its older snapshot).
   * @param {any} target
   * @returns {Promise<boolean>}
   */
  async restoreGatewayFromSnapshot(target) {
    const snapshots = await this.store.snapshots()
    for (const snapshot of snapshots) {
      let stored
      try {
        stored = JSON.parse(await readFile(snapshot.path, 'utf8'))
      } catch {
        continue
      }
      if (stored?.label !== 'before-gateway-route') continue
      const section = Array.isArray(stored.sections)
        ? stored.sections.find((row) => row?.ns === target.settingsNs)
        : undefined
      if (section === undefined) continue
      const providerPath = target.settingsPath.slice(0, -1)
      const previous = atPath(section.value, providerPath)
      if (previous === null || typeof previous !== 'object' || Array.isArray(previous)) continue
      const previousBaseURL = typeof previous.baseURL === 'string' ? previous.baseURL : undefined
      if (gatewayAddressOf(previousBaseURL) !== undefined) continue
      const previousApi = typeof previous.api === 'string' ? previous.api : undefined
      const settings = this.settingsAdapter.service()
      await this.write(target.settingsNs, async () => {
        const live = currentGatewayProvider(settings, target)
        if (!live || live.baseURL !== target.configuredBaseURL) {
          throw refuse('the configured provider changed during gateway recovery', 409)
        }
        const ops = []
        if (previousBaseURL === undefined) ops.push({ op: 'unset', path: [...providerPath, 'baseURL'] })
        else if (live.baseURL !== previousBaseURL) ops.push({ op: 'set', path: [...providerPath, 'baseURL'], value: previousBaseURL })
        if (previousApi === undefined) {
          if (typeof live.api === 'string') ops.push({ op: 'unset', path: [...providerPath, 'api'] })
        } else if (live.api !== previousApi) {
          ops.push({ op: 'set', path: [...providerPath, 'api'], value: previousApi })
        }
        if (ops.length === 0) throw refuse('the gateway recovery found nothing to restore', 409)
        return ops
      }, target.revision)
      return true
    }
    return false
  }

  /**
   * Repair routes left pointing at a gateway that is not running, then report
   * what could not be repaired. Runs once at boot; the boot self-check turns
   * any remaining orphan into a failure instead of a silent green.
   * @returns {Promise<{ recovered: {provider: string, baseURL: string}[], orphaned: {provider: string, baseURL: string}[] }>}
   */
  async recoverOrphanedGatewayRoutes() {
    if (this.disposed) return { recovered: [], orphaned: [] }
    let { targets } = await configuredTargets(this.ctx, undefined, { localOnly: true })
    const entries = this.store.data.gateway?.entries ?? {}
    if (Object.keys(entries).length > 0 && this.gatewayHandle === undefined) {
      await this.revertRoutedBases('the gateway did not start, so the routes were put back').catch((error) => {
        this.logger?.warn?.(`model-sync: gateway revert retry failed: ${messageOf(error)}`)
      })
      ;({ targets } = await configuredTargets(this.ctx, undefined, { localOnly: true }))
    }
    const orphans = this.orphanedGatewayRoutes(targets)
    if (orphans.length === 0) return { recovered: [], orphaned: [] }
    const recovered = []
    const remaining = []
    for (const orphan of orphans) {
      const listed = targets.find((row) => row.provider === orphan.provider)
      // The local-only targets used for the boot check carry just the address;
      // the write needs settingsNs/settingsPath/revision, so resolve the full
      // target for the one route we are about to repair.
      let target = listed
      if (target !== undefined) {
        try {
          const { targets: full } = await configuredTargets(this.ctx, orphan.provider)
          target = full.find((row) => row.provider === orphan.provider) ?? target
        } catch {
          // Keep the local target; the write below will refuse if it is unusable.
        }
      }
      // An entry still present means the route was not lost with the ledger;
      // revertRoutedBases above is the path for it, not snapshot guessing.
      if (target === undefined || Object.hasOwn(entries, orphan.provider)) {
        remaining.push(orphan)
        continue
      }
      try {
        if (await this.restoreGatewayFromSnapshot(target)) {
          recovered.push(orphan)
          this.addNotice('gateway-recovery',
            `检测到 ${orphan.provider} 的地址仍指向失效的本地网关 ${orphan.baseURL}（账本中没有对应路由）；已从写前快照恢复该路由的地址和协议。`)
          continue
        }
      } catch (error) {
        this.logger?.warn?.(`model-sync: could not recover gateway route ${orphan.provider}: ${messageOf(error)}`)
      }
      remaining.push(orphan)
    }
    if (recovered.length > 0) {
      await this.store.save().catch((error) => this.logger?.warn?.(`model-sync: could not save gateway recovery: ${messageOf(error)}`))
    }
    return { recovered, orphaned: remaining }
  }

  /** Revalidate the route on each revision attempt, including the first. */
  async writeGatewayRoute(target, fields, restoring) {
    const path = gatewayProviderPath(target)
    const settings = this.settingsAdapter.service()
    return this.write(target.settingsNs, () => {
      const live = currentGatewayProvider(settings, target)
      const narrowing = fields.api !== undefined && target.api === undefined
      if (!live || live.baseURL !== target.configuredBaseURL || live.api !== target.api
        || (narrowing && !isDeepStrictEqual(live.models, target.modelEntries))
        || (restoring && remainingGatewayModels(target, restoring, live.models).length)) {
        throw refuse('the configured provider or its gateway settings changed during this operation', 409)
      }
      return Object.entries(fields).map(([key, value]) => value === undefined
        ? { op: 'unset', path: [...path, key] }
        : { op: 'set', path: [...path, key], value })
    }, target.revision)
  }

  async recordGatewayPorts(provider, routedPort, nextPort) {
    const entries = this.store.data.gateway.entries
    await this.recordGateway({ entries: { ...entries, [provider]: { ...entries[provider], routedPort, nextPort } } })
  }

  async restoreGatewayFields(target, row) {
    const settings = this.settingsAdapter.service()
    const live = currentGatewayProvider(settings, target)
    if (!live || live.baseURL !== target.configuredBaseURL || live.api !== target.api) {
      throw refuse('the configured provider or its gateway settings changed during this operation', 409)
    }
    const added = remainingGatewayModels(target, row, live.models)
    if (added.length > 0) {
      throw refuse(
        `这条路由里的 ${added.join(', ')} 是在收拢协议之后加进来的：它们本来由上游按各自协议服务，现在只有网关会翻译。撤销网关前请先在设置里把它们从这条路由移除，否则它们会被当成 ${String(row.inbound ?? '入站')} 直接打到上游。`,
        409,
      )
    }
    if (restoredGatewayAddress(row, live.baseURL, live.api)) return
    if (ownedGatewayPort(target, row, this.store.data.gateway.port) === undefined) {
      throw refuse('this route no longer points at the gateway; check the route in Settings', 409)
    }
    const fields = { baseURL: row.previousBaseURL }
    if (row.inbound !== undefined && target.api === row.inbound) fields.api = row.previousApi
    try {
      await this.writeGatewayRoute(target, fields, row)
    } catch (error) {
      const live = currentGatewayProvider(this.ctx.get('settings'), target)
      if (!live || !Object.entries(fields).every(([key, value]) => live[key] === value)) throw error
    }
  }

  /**
   * The kernel may hand us a different port than last time. If it did, the
   * persisted baseURLs point at a port nothing listens on, so they are rewritten
   * to the one that is live.
   */
  async reconcileGatewayPort(port) {
    const url = `http://127.0.0.1:${String(port)}`
    const entries = this.store.data.gateway?.entries ?? {}
    if (Object.keys(entries).length === 0) return
    const { targets } = await configuredTargets(this.ctx, undefined, { gatewayEntries: this.store.data.gateway?.entries ?? {} })
    const settings = this.settingsAdapter.service()
    const restored = []
    /** @type {string | undefined} */
    let snapshot
    for (const [provider, row] of Object.entries(entries)) {
      const target = targets.find((candidate) => candidate.provider === provider)
      if (target === undefined) continue
      if (restoredGatewayAddress(row, target.configuredBaseURL, target.api)) {
        restored.push([target, row])
        continue
      }
      const wanted = `${url}/g/${row.routeId}`
      const owned = ownedGatewayPort(target, row, this.store.data.gateway.port)
      if (owned === undefined) continue
      if (target.configuredBaseURL === wanted) {
        if (row.nextPort !== undefined) await this.recordGatewayPorts(provider, port)
        continue
      }
      // The only settings write in this plugin that used to run without a
      // snapshot: the old port is about to be forgotten, so keep it somewhere.
      snapshot ??= await this.store.snapshot('before-gateway-port', describeSections(settings))
      await this.recordGatewayPorts(provider, owned, port)
      try {
        await this.writeGatewayRoute(target, { baseURL: wanted })
      } catch (error) {
        this.logger?.warn?.(`model-sync: could not re-point ${provider} at the gateway: ${messageOf(error)}`)
        continue
      }
      await this.recordGatewayPorts(provider, port)
    }
    if (restored.length && !this.busy) {
      const remaining = { ...this.store.data.gateway.entries }
      for (const [target, row] of restored) {
        if (remaining[target.provider] === row && gatewayRestoreConfirmed(settings, target, row)) delete remaining[target.provider]
      }
      if (Object.keys(remaining).length === Object.keys(this.store.data.gateway.entries).length) return
      await this.recordGateway({ entries: remaining })
      if (Object.keys(remaining).length === 0) await this.stopGateway()
      else await this.refreshGatewayRoutes()
    }
  }

  /** Put every routed baseURL back the way it was and forget the routes. */
  async revertRoutedBases(reason) {
    const entries = { ...(this.store.data.gateway?.entries ?? {}) }
    if (Object.keys(entries).length === 0) return
    /** @type {string[]} */
    const unreverted = []
    const restored = []
    const { targets } = await configuredTargets(this.ctx, undefined, { gatewayEntries: this.store.data.gateway?.entries ?? {} })
    for (const [provider, row] of Object.entries(entries)) {
      const target = targets.find((candidate) => candidate.provider === provider)
      if (target === undefined) {
        unreverted.push(`${provider}: the configured route could not be read`)
        continue
      }
      // The entry is the only memory of the original baseURL. Dropping it on a
      // failed write would leave the route pointed at a gateway that is about to
      // stop, with nothing left to restore from.
      const failure = await this.restoreGatewayFields(target, row).then(
        () => undefined,
        (error) => messageOf(error),
      )
      if (failure === undefined) {
        restored.push([target, row])
        continue
      }
      unreverted.push(`${provider}: ${failure}`)
    }
    const settings = this.settingsAdapter.service()
    for (const [target, row] of restored) {
      if (gatewayRestoreConfirmed(settings, target, row)) delete entries[target.provider]
      else unreverted.push(`${target.provider}: could not verify the restored gateway settings`)
    }
    const status = unreverted.length === 0 ? 'reverted' : 'revert-failed'
    const reasonText = unreverted.length === 0 ? reason : `${String(reason)} (${unreverted.join('; ')})`
    await this.recordGateway({ entries, status, reason: reasonText }).catch((error) => this.logger?.warn?.(messageOf(error)))
    await this.refreshGatewayRoutes().catch(() => undefined)
    await this.stopGateway().catch(() => undefined)
  }

  /** Remember the gateway's own port so a restart reuses it instead of drifting. */
  async recordGateway(patch) {
    const previous = this.store.data.gateway
    const next = { ...previous, ...patch }
    this.store.data.gateway = next
    try {
      await this.store.save()
    } catch (error) {
      if (this.store.data.gateway === next) this.store.data.gateway = previous
      throw error
    }
  }

  /**
   * Point one route at the gateway.
   *
   * Only the route's `baseURL` is written; the credential the user configured
   * stays where it is (`apiKeyEnv` untouched, and the gateway forwards the
   * authorization header it receives). The previous value is remembered, so
   * this is a two-way door rather than a one-way edit.
   *
   * @param {object} options
   * @param {string} options.provider
   */
  async routeGateway(options) {
    if (this.busy !== undefined) throw new BusyError()
    this.busy = 'gateway-route'
    const signal = options.signal === undefined
      ? this.lifetime.signal
      : AbortSignal.any([options.signal, this.lifetime.signal])
    try {
      signal.throwIfAborted()
      const settings = this.settingsAdapter.service()
      const { targets } = await configuredTargets(this.ctx, options.provider)
      signal.throwIfAborted()
      const target = targets.find((row) => row.provider === options.provider)
      if (target === undefined) throw refuse(`provider "${options.provider}" is not configured`, 400)
      gatewayProviderPath(target)
      if (typeof target.baseURL !== 'string' || target.baseURL.length === 0) {
        throw refuse('this route declares no baseURL, so there is no upstream to put behind the gateway', 409)
      }
      // Asked before the loopback check: once routed, the baseURL *is* this
      // machine, and "already routed" is the message that explains why.
      if ((this.store.data.gateway?.entries ?? {})[target.provider] !== undefined) {
        throw refuse('this provider is already routed through the gateway', 409)
      }
      if (isLocalEndpoint(target.baseURL) === true) {
        throw refuse('this route already points at this machine; pointing it at the gateway would make it talk to itself', 409)
      }

      const candidates = protocolLadder({
        configured: target.api,
        remembered: this.store.data.ladder?.[target.provider],
        hints: hintsFor(target),
      })
      // Which protocol serves which id is the one thing only the upstream can
      // answer, and it is asked once, here, not on every request.
      const probe = await this.listAll({
        baseURL: target.baseURL,
        candidates,
        apiKey: target.apiKey,
        headers: target.headers,
        proxyFor: url => this.transportProxy(url),
        timeoutMs: CHECK_TIMEOUT_MS,
        signal,
        prefer: target.api === undefined ? [] : [target.api],
      })
      // A client disconnect during discovery must not route the provider:
      // check before any ledger/listener mutation.
      signal.throwIfAborted()
      /** @type {Record<string, string>} */
      const models = {}
      for (const [id, api] of probe.attribution) models[id] = api
      if (Object.keys(models).length === 0) {
        throw refuse('the upstream answered a listing with no models, so there is nothing to route', 409)
      }

      const routeId = target.provider
      /**
       * A route whose upstream speaks several protocols has no single `api`, so
       * pi-ai cannot resolve any id the catalog does not describe (it reports
       * `model "X" needs an api` and refuses the whole profile). Stating one
       * protocol here and translating per model is what makes such an id
       * storable at all — so the gateway route is also a protocol narrowing.
       */
      const inboundProtocols = new Set(Object.values(models))
      /**
       * Narrowing states one protocol for the *whole* route, so every model the
       * route currently serves has to be one the gateway can name. A probe that
       * timed out on one dialect would otherwise look like "this route only
       * speaks completions" and quietly break the models it missed.
       */
      const unattributed = target.effectiveIds.filter((id) => models[id] === undefined)
      /**
       * "This id is in no listing" means two very different things depending on
       * whether the listings were actually reachable. A protocol that answered
       * 404 answered the question — it does not serve these ids. A protocol that
       * timed out answered nothing, and narrowing on a partial picture is how a
       * working model silently becomes one that 400s.
       */
      // An incomplete pagination is also a blind spot: the ids on the missing
      // pages are not evidence that another protocol serves them, so narrowing
      // on a partial listing is just as unsafe as narrowing on a timeout.
      const blind = (probe.attempts ?? []).filter((attempt) =>
        (attempt.ok !== true && isTransportFailure(attempt.reason)) || attempt.complete === false)
      /**
       * Stating one `api` makes every request on this route that one protocol,
       * so it is only safe when the gateway can translate all of them. A route
       * serving a protocol this build has no codec for keeps `api` unset and
       * passes requests through instead.
       */
      const translatable = [...inboundProtocols].every((api) => PROTOCOLS.includes(api))
      // Unattributed ids only block narrowing when some protocol never answered;
      // ids no listing mentions are ones the upstream does not serve at all.
      const lock = target.api === undefined
        && inboundProtocols.size > 1
        && translatable
        && (unattributed.length === 0 || blind.length === 0)
        ? 'openai-completions'
        : undefined
      const entry = {
        provider: target.provider,
        routeId,
        routedPort: null,
        upstreamBaseURL: target.baseURL,
        previousBaseURL: target.configuredBaseURL,
        ...(lock === undefined ? {} : { inbound: lock, previousApi: target.api }),
        ...(unattributed.length === 0 ? {} : { unattributed: unattributed.slice(0, 12) }),
        ...(blind.length === 0 ? {} : { blind: blind.map((attempt) => attempt.api) }),
        models,
        at: Date.now(),
      }
      this.store.data.gateway = {
        ...(this.store.data.gateway ?? {}),
        entries: { ...(this.store.data.gateway?.entries ?? {}), [target.provider]: entry },
      }
      let keepListener = false
      try {
        signal.throwIfAborted()
        const handle = await this.ensureGateway()
        signal.throwIfAborted()
        const baseURL = `${handle.url}/g/${routeId}`
        await this.recordGatewayPorts(target.provider, handle.port)
        signal.throwIfAborted()
        const snapshot = await this.store.snapshot('before-gateway-route', describeSections(settings))
        signal.throwIfAborted()
        try {
          await this.writeGatewayRoute(target, { baseURL, ...(lock === undefined ? {} : { api: lock }) })
        } catch (error) {
          // A host may persist the edit and then fail to acknowledge it. Keep
          // serving that URL while the outcome is unknown or partially applied.
          keepListener = true
          const live = currentGatewayProvider(settings, target)
          keepListener = live?.baseURL === baseURL
          if (!keepListener || live.api !== (lock ?? target.api)) throw error
        }
        // The route now reads differently (baseURL, maybe api), and the server
        // compares each request against `tap`; leaving the cache stale would
        // mis-file every request until the next restart.
        await this.refreshGatewayRoutes().catch(() => undefined)
        return {
          provider: target.provider,
          baseURL,
          previousBaseURL: target.configuredBaseURL,
          inbound: lock,
          models: Object.keys(models).length,
          unattributed,
          blind: blind.map((attempt) => attempt.api),
          snapshot,
        }
      } catch (error) {
        if (keepListener) throw error
        const entries = { ...(this.store.data.gateway?.entries ?? {}) }
        delete entries[target.provider]
        this.store.data.gateway = { ...(this.store.data.gateway ?? {}), entries }
        try {
          await this.store.save()
        } finally {
          if (Object.keys(entries).length === 0) await this.stopGateway()
          await this.refreshGatewayRoutes().catch(() => undefined)
        }
        throw error
      }
    } finally {
      this.busy = undefined
    }
  }

  /** Undo `routeGateway` for one provider: restore the baseURL it had before. */
  async unrouteGateway(options) {
    if (this.busy !== undefined) throw new BusyError()
    this.busy = 'gateway-unroute'
    try {
      const settings = this.settingsAdapter.service()
      const { targets } = await configuredTargets(this.ctx, options.provider)
      const target = targets.find((row) => row.provider === options.provider)
      const row = (this.store.data.gateway?.entries ?? {})[options.provider]
      if (row === undefined) throw refuse(`provider "${options.provider}" is not routed through the gateway`, 400)
      if (target === undefined) throw refuse(`provider "${options.provider}" is not configured`, 400)
      const snapshot = await this.store.snapshot('before-gateway-unroute', describeSections(settings))
      await this.restoreGatewayFields(target, row)
      if (!gatewayRestoreConfirmed(settings, target, row)) throw refuse('could not verify the restored gateway settings', 409)
      const entries = { ...(this.store.data.gateway?.entries ?? {}) }
      delete entries[options.provider]
      await this.recordGateway({ entries })
      if (Object.keys(entries).length === 0) await this.stopGateway()
      await this.refreshGatewayRoutes().catch(() => undefined)
      return { provider: options.provider, baseURL: row.previousBaseURL, snapshot }
    } finally {
      this.busy = undefined
    }
  }

  /**
   * Answer "is this installation working?" from the inside.
   *
   * The panel could not do the install half (it would have to read the
   * profile's manifest), and a terminal script cannot see what the loaded
   * plugin sees. Running both halves here means one click covers what used to
   * be seven manual checks in an acceptance list.
   *
   * @returns {Promise<{ok: boolean, failures: object[], warnings: object[], notes: string[]}>}
   */
  async selfCheck({ offline = false } = {}) {
    // Provider routes can still be settling when a restart reaches this point.
    // An empty first read used to be recorded as a permanent failure: every
    // later self-check read that verdict back through inspectFiles(), so the
    // panel stayed red even after the providers appeared. Give the routes a
    // short, bounded chance to load, and never carry the previous verdict into
    // the next one.
    let routes = await configuredTargets(this.ctx, undefined, { localOnly: offline })
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (this.disposed || routes.targets.length > 0) break
      await delay(250)
      routes = await configuredTargets(this.ctx, undefined, { localOnly: offline })
    }
    if (this.disposed) throw new Error('the controller was disposed')
    const profileDir = this.ctx.get('profileContext')?.dir
    /** @type {any} */
    let manifest
    if (typeof profileDir === 'string') {
      try {
        manifest = JSON.parse(readFileSync(join(profileDir, 'package.json'), 'utf8'))
      } catch {
        manifest = undefined
      }
    }
    // A self-check is also the "自查" button: it must read both libraries and
    // write what it learned, not just inspect the already-cached snapshot.
    let library = { updated: 0, fields: { updated: 0, promoted: 0, adopted: 0 }, providers: 0 }
    try {
      await this.refreshModelsDev({ force: !offline, offline })
      if (this.disposed) throw new Error('the controller was disposed')
      if (!offline) {
        library = await this.warmMetadata()
        routes = await configuredTargets(this.ctx)
      }
    } catch (error) {
      library.error = messageOf(error)
    }
    if (this.disposed) throw new Error('the controller was disposed')
    const bili = await this.inspectBili(routes.targets)
    const view = { ...await this.diagnostics(routes, bili.view), providers: routes.targets }
    this.lifetime.signal.throwIfAborted()
    const info = this.modelsDevInfo
    const state = {
      ...this.store.data,
      bili: { ...this.store.data.bili, status: view.bili.status },
      selfCheck: undefined,
      // `inspectFiles` reads the snapshot count from the inspection input; the
      // live ledger does not carry it.
      snapshots: await this.store.snapshots(),
    }
    const verdict = merge(
      inspectFiles({
        manifest,
        state,
        lane: bili.config,
        sameConfig: bili.sameConfig,
        source: PACKAGE_ROOT,
        packageName: 'dsh-model-sync',
        // An earlier activation failure is recorded as a file by `index.js`,
        // because a throwing optional plugin is silent in the Web host.
        activationError: readActivationError(this.store.dir),
        // `inspectView` already reports each ledger notice; avoid printing the
        // same migration/archive note twice in one verdict.
        noticeSummary: false,
      }),
      inspectView(view),
    )
    // One explicit row about the catalog projection. It is a warning only:
    // hiding is a display preference, and an inactive filter must never make
    // the panel red or block a save.
    const visibilityState = this.catalogVisibilityState()
    if (this.visibility().length > 0 && visibilityState.installed !== true) {
      verdict.warnings.push({
        area: 'providers',
        message: `对话下拉框过滤未生效（${visibilityState.text}）：隐藏选择已保存，但当前不会从下拉框移除。`,
      })
    } else {
      verdict.notes.push(`对话下拉框过滤：${visibilityState.text}`)
    }
    const syncedAt = info?.fetchedAt === undefined ? '本次未获取' : new Date(info.fetchedAt).toLocaleString('zh-CN')
    const syncNote = offline ? '启动时仅读取本地配置与目录缓存。' : library.error === undefined
      ? `模型库同步：更新 ${library.updated} 个字段（${library.providers} 个供应商；models.dev ${syncedAt}${info?.stale === true ? '，缓存' : ''}）`
      : `模型库同步未完成：${library.error}`
    verdict.notes = [...(verdict.notes ?? []), syncNote]
    this.metadataState().lastSync = {
      at: Date.now(),
      reason: 'selfcheck',
      source: 'selfcheck',
      providers: library.providers,
      updated: library.updated,
      fields: library.fields,
      fetchedAt: info?.fetchedAt,
      stale: info?.stale === true,
      error: info?.error ?? library.error,
    }
    return verdict
  }

  /**
   * Run the self-check and keep its verdict in the ledger.
   *
   * Stored rather than computed per request: the panel asks for this every time
   * it mounts, and reading the lane config on every render would be wasted IO.
   * The text is stored too — it is a few hundred bytes and it means the panel
   * can show the same sentences the terminal prints.
   */
  async runSelfCheck(options) {
    this.lifetime.signal.throwIfAborted()
    // The boot run and a click on 「自检」 can overlap: the boot one is fired
    // without being awaited, so a fast user would otherwise store two verdicts
    // and show a first row that disagrees with the text under it. One run at a
    // time, and everyone awaiting it gets the same object.
    if (this.selfCheckRun !== undefined) return this.selfCheckRun
    this.selfCheckRun = this.#writeSelfCheck(options).finally(() => {
      this.selfCheckRun = undefined
    })
    return this.selfCheckRun
  }

  async #writeSelfCheck(options) {
    const verdict = await this.selfCheck(options)
    this.lifetime.signal.throwIfAborted()
    this.store.data.selfCheck = {
      at: new Date().toISOString(),
      ok: verdict.ok,
      failures: verdict.failures.slice(0, 8),
      warnings: verdict.warnings.slice(0, 8),
      text: format(verdict),
    }
    await this.store.save()
    return verdict
  }


  visibility() {
    return hiddenModels(this.store.data)
  }

  /** Attach the catalog projection installed by the composition root. */
  attachCatalogVisibility(handle) {
    if (handle === undefined) return this.catalogVisibility
    if (this.catalogVisibility === handle) return handle
    const previous = this.catalogVisibility
    // If the new install reported `already-decorated` because OUR previous
    // wrapper still owns the method (effect re-run without a prior cleanup),
    // disposing the old handle would delete that wrapper and install nothing.
    // Keep the handle that still owns the decoration instead.
    if (handle?.state?.reason === 'already-decorated' && previous?.owns?.() === true) return previous
    this.catalogVisibility = handle
    // HMR / service replacement runs the install effect again: the old handle
    // was disposed by its effect cleanup, but if it was not, dispose it now.
    // Keeping the old handle would make the panel report "disposed" forever and
    // `visibilityCheck` would call the stale `raw` method.
    try {
      previous?.dispose?.()
    } catch {
      // A disposed service cannot be restored; the new handle is authoritative.
    }
    return handle
  }

  /** The projection's runtime state, always serializable for the panel. */
  catalogVisibilityState() {
    const state = this.catalogVisibility?.state
    if (state === undefined) {
      return { installed: false, reason: 'not-probed', text: describeVisibilityState({ installed: false, reason: 'not-probed' }) }
    }
    return {
      installed: state.installed === true,
      reason: state.reason,
      detail: state.detail ?? this.catalogDiagnostic?.detail,
      text: describeVisibilityState(state),
    }
  }

  /** Record a projection diagnostic once; the panel shows the last one. */
  noteCatalogDiagnostic(diagnostic) {
    if (diagnostic === undefined || diagnostic === null) return
    this.catalogDiagnostic = {
      reason: String(diagnostic.reason ?? 'unknown'),
      detail: diagnostic.error instanceof Error ? diagnostic.error.message : undefined,
      at: Date.now(),
    }
    this.logger?.warn?.(`model-sync: catalog projection ${this.catalogDiagnostic.reason}`)
  }

  async displayModels() {
    return { groups: await displayCatalog(this.ctx), hidden: this.visibility() }
  }

  /**
   * Compare the raw catalog with the value clients receive. Read-only: it never
   * mutates the ledger or the service, and never installs anything.
   *
   * @returns {Promise<{ok: boolean, hidden: string[][], filter: any, raw: any, shown: any, checks: {ok: boolean, failures: string[], notes: string[]}}>}
   */
  async visibilityCheck() {
    const hidden = this.visibility()
    const service = this.ctx.get('modelController')
    const handle = this.catalogVisibility
    /** @type {any} */
    let rawCatalog
    /** @type {any} */
    let shownCatalog
    try {
      // `raw` is the captured original method; when nothing was installed the
      // two calls are deliberately the same read, which is still a valid check.
      rawCatalog = await (handle?.raw ?? (() => service?.catalog?.()))()
      shownCatalog = await service?.catalog?.()
    } catch (error) {
      return {
        ok: false,
        hidden,
        filter: this.catalogVisibilityState(),
        raw: undefined,
        shown: undefined,
        checks: { ok: false, failures: [`读取模型目录失败：${messageOf(error)}`], notes: [] },
      }
    }
    const checks = inspectCatalogFilter({ raw: rawCatalog, shown: shownCatalog, hidden, state: this.catalogVisibility?.state })
    return {
      ok: checks.ok,
      hidden,
      filter: this.catalogVisibilityState(),
      raw: summarizeCatalog(rawCatalog),
      shown: summarizeCatalog(shownCatalog),
      checks,
    }
  }

  async setVisibility(changes) {
    if (this.visibilityBusy || this.busy === 'apply') throw new BusyError()
    if (!Array.isArray(changes) || changes.length === 0 || changes.some((row) =>
      typeof row?.provider !== 'string' || !row.provider || typeof row.id !== 'string' || !row.id || typeof row.visible !== 'boolean')) {
      throw refuse('请选择要显示或隐藏的模型。', 400)
    }
    this.visibilityBusy = true
    try {
      const groups = await displayCatalog(this.ctx)
      const available = new Set(groups.flatMap((row) => row.models.map(({ id }) => JSON.stringify([row.provider, id]))))
      const stillHidden = new Set(this.visibility().map((pair) => JSON.stringify(pair)))
      if (changes.some(({ provider, id, visible }) => {
        const key = JSON.stringify([provider, id])
        // A pair that has already vanished from the live catalog (route
        // removed, upstream dropped it) can no longer be shown again from the
        // UI; allow clearing its stale hidden entry explicitly.
        return !available.has(key) && !(visible === true && stillHidden.has(key))
      })) {
        throw refuse('模型清单已变化，请刷新后重新保存。')
      }
      return { hidden: await this.persistVisibility(changes) }
    } finally {
      this.visibilityBusy = false
    }
  }

  /**
   * Design §8.8.1: hiding *every* DeepSeek-account model also removes the
   * account card from Settings → Models (the native page derives its
   * availability from the catalog). Accept-and-warn: refuse the last one with a
   * readable sentence in the existing message area instead of breaking the card.
   */
  async assertAccountVisibilityPreserved(changes) {
    const hides = changes.filter((row) => row.provider === 'deepseek-account' && row.visible === false)
    if (hides.length === 0) return
    let group
    try {
      group = (await displayCatalog(this.ctx)).find((row) => row.provider === 'deepseek-account')
    } catch (error) {
      // The first read succeeded for setVisibility, so a second read failing is
      // transient. Refuse the hide rather than fail-open and let the account
      // card disappear from Settings.
      throw refuse(`无法确认 DeepSeek 账号当前模型清单，本次没有保存：${messageOf(error)}`, 409)
    }
    if (group === undefined || !Array.isArray(group.models)) return
    const hidden = new Set([
      ...this.visibility().map((pair) => JSON.stringify(pair)),
      ...hides.map((row) => JSON.stringify([row.provider, row.id])),
    ])
    const remaining = group.models.filter((model) => !hidden.has(JSON.stringify([group.provider, model.id])))
    if (remaining.length === 0) {
      throw refuse('DeepSeek 账号的模型至少保留一个。全部隐藏会连带移除「设置 → 模型」里的 DeepSeek 账号卡片；'
        + '请保留一个账号模型，或直接在官方设置里处理。', 409)
    }
  }

  async persistVisibility(changes) {
    await this.assertAccountVisibilityPreserved(changes)
    const previous = this.visibility()
    const hidden = updateVisibility(this.store.data, changes)
    const historyBefore = this.store.data.reviewHistory
    const previousKeys = new Set(previous.map((pair) => JSON.stringify(pair)))
    this.addReviewHistory(changes.filter(({ provider, id, visible }) => visible === previousKeys.has(JSON.stringify([provider, id])))
      .map(({ provider, id, visible }) => ({ at: Date.now(), provider, model: id, type: 'selection', title: visible ? '显示到对话下拉框' : '从对话下拉框隐藏' })))
    this.store.data.hiddenModels = hidden
    try {
      await this.store.save()
      // Ask open selectors to reload the (now projected) catalog. The event is
      // public and already forwarded to the browser; listener failures must
      // never turn a successful save into an error.
      const touched = [...new Set(changes.map(({ provider }) => provider))]
      if (touched.length > 0) {
        try {
          await this.onVisibilityChanged?.(touched)
        } catch (error) {
          this.logger?.warn?.(`model-sync: catalog refresh event failed: ${messageOf(error)}`)
        }
      }
      return hidden
    } catch (error) {
      if (this.store.data.hiddenModels === hidden) this.store.data.hiddenModels = previous
      this.store.data.reviewHistory = historyBefore
      throw error
    }
  }

  modelUsage() {
    const counts = new Map()
    const projections = this.ctx.get('sessionProjections')
    // 0.3.0 exposes `getProjections`; `snapshot` is the older spelling. Probe
    // the method instead of a version number so a host upgrade cannot silently
    // turn every usage count into zero.
    const read = typeof projections?.getProjections === 'function'
      ? (session, keys) => projections.getProjections(session, keys)
      : typeof projections?.snapshot === 'function'
        ? (session, keys) => projections.snapshot(session, keys)
        : undefined
    if (read === undefined) return counts
    for (const session of this.ctx.get('sessions')?.list?.() ?? []) {
      /** @type {any} */
      let snapshot
      try {
        snapshot = read(session, ['modelSelection'])
      } catch {
        // One unreadable session must not hide the usage of the others.
        continue
      }
      const selection = snapshot?.values?.modelSelection?.next
      if (!selection?.provider || !selection.model) continue
      const key = JSON.stringify([selection.provider, selection.model])
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }

  async diagnostics({ targets, problems }, currentBili) {
    const proxy = await this.proxyState()
    const gateway = await this.gatewayState(proxy)
    const orphans = this.orphanedGatewayRoutes(targets)
    return {
      proxy: { ...proxy, url: proxyDisplay(proxy.url) },
      outbound: { enabled: this.store.data.outbound.enabled, last: this.lastOutbound },
      bili: currentBili ?? await this.biliState(targets),
      gateway: { ...gateway, orphans },
      legacy: this.legacySiblings(),
      schedule: this.store.data.schedule ?? DEFAULT_SCHEDULE,
      lastCheckAt: stamp(this.store.data.summary?.at),
      // Ledger notices are informational (migration, archived foreign file).
      // They stay in the existing warning area but carry an explicit severity so
      // a verifier can never read "migrated" as "the ledger failed to load".
      notices: (Array.isArray(this.store.data.notices) ? this.store.data.notices : []).map((notice) => ({
        at: notice?.at,
        kind: typeof notice?.kind === 'string' ? notice.kind : 'state-note',
        detail: String(notice?.detail ?? notice),
        severity: notice?.severity === 'error' ? 'error' : 'note',
      })),
      problems: [
        ...problems,
        ...(Array.isArray(this.store.data.notices) ? this.store.data.notices : []).map((notice) => ({
          provider: 'state',
          severity: notice?.severity === 'error' ? 'error' : 'note',
          kind: typeof notice?.kind === 'string' ? notice.kind : 'state-note',
          reason: String(notice?.detail ?? notice),
        })),
        // Surface the projection diagnostic where problems already render.
        ...(this.visibility().length > 0 && this.catalogVisibilityState().installed !== true
          ? [{
            provider: 'catalog-filter',
            reason: this.catalogVisibilityState().text
              + (this.catalogDiagnostic?.detail ? `：${this.catalogDiagnostic.detail}` : ''),
          }]
          : []),
      ],
    }
  }

  async view() {
    const routes = await configuredTargets(this.ctx)
    const { targets } = routes
    const ignored = this.store.data.ignored ?? {}
    const adoptions = normalizeAdoptions(this.store.data.adoptions)
    const adoptedProviders = adoptions.providers
    const nativeByProvider = new Map()
    for (const target of targets) {
      if (target.adapter !== 'pi-ai') continue
      try {
        nativeByProvider.set(target.provider, await this.nativeCatalog(target.provider))
      } catch {
        nativeByProvider.set(target.provider, [])
      }
    }
    const providerRows = []
    for (const target of targets) {
      const check = this.currentCheck(target)
      const routed = (this.store.data.gateway?.entries ?? {})[target.provider]
      const entries = new Map((check?.catalog ?? []).map((model) => [model.id, model]))
      for (const model of target.modelEntries ?? []) {
        if (typeof model?.name === 'string') entries.set(model.id, model)
      }
      const nativeModels = nativeByProvider.get(target.provider) ?? []
      const adoptedRecord = adoptedProviders[target.provider]
      const adoptionCandidates = []
      const nameDrift = []
      const activelyAdopted = new Set(Object.values(adoptedProviders)
        .filter((row) => row.status === 'active')
        .map((row) => `${row.sourceProvider}\u0000${row.modelId}`))
      if (target.adapter === 'pi-ai' && adoptedRecord === undefined) {
        for (const model of check?.added ?? []) {
          if (!model?.blocked || activelyAdopted.has(`${target.provider}\u0000${model.id}`)) continue
          const suggestion = suggestionForCandidate({ target, model, check, nativeModels })
          if (suggestion !== undefined) adoptionCandidates.push({ id: model.id, ...suggestion, blocked: model.blocked })
        }
        if (!target.explicitModels && check?.status === 'ok') {
          const nativeIds = new Set(nativeModels.map((model) => String(model?.id ?? '')))
          const upstreamByName = new Map((check.catalog ?? []).map((model) => [model.id, model]))
          for (const installed of target.effectiveModels ?? []) {
            const id = String(installed?.id ?? '')
            const upstream = upstreamByName.get(id)
            const currentName = typeof installed?.name === 'string' ? installed.name : undefined
            const upstreamName = typeof upstream?.name === 'string' ? upstream.name : undefined
            if (!id || !nativeIds.has(id) || currentName === undefined || upstreamName === undefined || currentName === upstreamName) continue
            nameDrift.push({ id, currentName, upstreamName })
          }
        }
      }
      providerRows.push({
        provider: target.provider,
        displayName: target.displayName,
        baseURL: target.baseURL,
        api: target.api,
        explicitModels: target.explicitModels,
        // A route carrying `modelOverrides` cannot also state a model list,
        // so the panel stops offering one instead of letting the write fail.
        hasModelOverrides: target.hasModelOverrides,
        catalogManaged: target.provider === 'deepseek-account' && target.settingsPath.length === 1,
        routedThroughGateway: routed !== undefined,
        eagerCount: target.effectiveIds.length,
        eagerIds: target.effectiveIds,
        modelNames: target.effectiveIds.flatMap((id) => {
          const model = entries.get(id)
          return model?.name && model.name !== id ? [[id, model.name]] : []
        }),
        key: target.key,
        adoptionCandidates,
        nameDrift,
        adopted: adoptedRecord === undefined ? undefined : {
          sourceProvider: adoptedRecord.sourceProvider,
          modelId: adoptedRecord.modelId,
          status: adoptedRecord.status,
          api: adoptedRecord.api,
          baseURL: adoptedRecord.baseURL,
          compatSource: adoptedRecord.compatSource,
          createdAt: adoptedRecord.createdAt,
          supersededAt: adoptedRecord.supersededAt,
        },
        check: check === undefined || (target.adapter === 'deepseek' && check.status === 'adapter')
          ? undefined
          : {
            at: stamp(check.at),
            status: check.status,
            protocol: check.protocol,
            via: check.via,
            lastSuccessAt: stamp(check.lastSuccessAt),
            complete: check.complete,
            upstreamNew: check.upstreamNew ?? [],
            upstreamChanged: check.upstreamChanged ?? [],
            upstreamCount: check.upstreamCount,
            added: check.added ?? [],
            catalog: check.catalog ?? [],
            gone: check.gone ?? [],
            error: check.error,
          },
        ignored: ignored[target.provider] ?? [],
      })
    }
    return {
      ...await this.diagnostics(routes),
      // Written by `runSelfCheck()` on boot and by the panel's 自检 button.
      selfCheck: withoutLegacyBiliFailure(this.store.data.selfCheck) ?? undefined,
      summary: this.store.data.summary ?? undefined,
      hidden: this.visibility(),
      // Read-only projection status: the panel explains an inactive filter
      // inline instead of telling the user to restart DSH.
      visibilityFilter: this.catalogVisibilityState(),
      usage: [...this.modelUsage()],
      providers: providerRows,
      adoptions: this.adoptionView(),
      foreign: foreignProviderKeys(this.ctx),
      metadata: this.metadataView(targets),
      review: this.reviewView(targets),
      snapshots: (await this.store.snapshots()).slice(0, 8).map((row) => row.name),
    }
  }

  /** Public, read-only summary of temporary adoptions for the panel. */
  adoptionView() {
    const adoptions = normalizeAdoptions(this.store.data.adoptions)
    return {
      providers: Object.values(adoptions.providers).map((row) => ({ ...row })),
      overrides: Object.entries(adoptions.overrides).flatMap(([provider, models]) =>
        Object.entries(models).flatMap(([modelId, record]) =>
          Object.entries(record.fields ?? {}).map(([field, entry]) => ({
            provider, modelId, field, ...entry,
          })))),
    }
  }

  /**
   * Ask every configured provider (or one) what it advertises, store the
   * comparison, and auto-fill blank metadata fields on explicit model lists.
   *
   * @param {object} [options]
   * @param {string} [options.provider] limit to one route
   * @param {string} [options.reason] 'manual' | 'boot' | 'schedule'
   * @param {boolean} [options.evidenceOnly] refresh legacy catalogs without applying metadata
   * @param {AbortSignal} [options.signal]
   */
  async check(options = {}) {
    this.lifetime.signal.throwIfAborted()
    if (this.busy !== undefined) throw new BusyError()
    this.busy = options.reason ?? 'manual'
    const signal = options.signal ? AbortSignal.any([options.signal, this.lifetime.signal]) : this.lifetime.signal
    this.checkRun = this.#runCheck({ ...options, signal }).finally(() => {
      this.checkRun = undefined
      this.busy = undefined
    })
    return this.checkRun
  }

  async #runCheck(options) {
    const signal = options.signal ?? this.lifetime.signal
    signal.throwIfAborted()
    const { targets: allTargets } = await configuredTargets(this.ctx, options.provider)
    // Plugin-derived temporary providers share the source route's upstream
    // catalog; checking them would propose the entire upstream list as missing.
    const adoptedProviderIds = new Set(Object.keys(normalizeAdoptions(this.store.data.adoptions).providers))
    const targets = allTargets.filter(({ provider }) => !adoptedProviderIds.has(provider))
    signal.throwIfAborted()
    const selected = options.evidenceOnly ? targets.filter(({ provider }) => needsReviewFacts(this.store.data.checks?.[provider])) : targets
    if (selected.length === 0) {
      if (options.evidenceOnly) return { results: [] }
      if (options.provider !== undefined && adoptedProviderIds.has(options.provider)) {
        throw Object.assign(new Error('这是插件创建的临时接入供应商，目录检查跟随来源供应商，无需单独检查。'), {
          status: 409,
          safe: true,
          publicMessage: '这是插件创建的临时接入供应商，目录检查跟随来源供应商，无需单独检查。',
        })
      }
      throw Object.assign(new Error(options.provider === undefined ? 'no provider is configured' : `provider "${options.provider}" is not configured`), {
        status: 400,
        safe: true,
        publicMessage: options.provider === undefined ? 'no provider is configured' : `provider "${options.provider}" is not configured`,
      })
    }

    // The button means "look at both libraries": the user explicitly asks
    // for a fresh models.dev answer, not whatever was cached at activation.
    if (!options.evidenceOnly) await this.refreshModelsDev({ force: true, signal }).catch(() => undefined)
    signal.throwIfAborted()
    const results = []
    for (const target of selected) {
      signal.throwIfAborted()
      results.push(await this.checkOne(target, { signal }))
    }
    signal.throwIfAborted()
    this.addReviewHistory(results.flatMap((row) => {
      const event = { at: row.at, provider: row.provider, type: 'check', status: row.status }
      if (row.status !== 'ok') return [{ ...event, title: row.status === 'no-endpoint' ? '缺少目录端点' : '目录检查失败' }]
      const added = row.upstreamNew ?? row.added?.map(({ id }) => id) ?? []
      return [{ ...event, title: `检查 ${row.upstreamCount} 个模型` }, ...added.slice(0, 12).map((model) => ({
        ...event, type: 'discovery', model, title: '发现目录模型',
      }))]
    }))
    if (options.evidenceOnly) {
      for (const target of selected) this.refreshReviewIgnores(target)
      await this.store.save()
      return { results }
    }

    // Fill metadata only after every provider answered, so one slow route does
    // not delay another route's check. Each write is revision-checked; a
    // conflict is skipped rather than replayed (the next check will retry).
    const fields = { updated: 0, promoted: 0, adopted: 0 }
    const incomplete = []
    for (const target of selected) {
      signal.throwIfAborted()
      try {
        // Multiple providers share one settings namespace, so each write
        // advances the revision the next provider must use.
        const fresh = await this.freshTarget(target.provider, target.settingsNs)
        if (this.listingRoute(fresh).identity !== this.listingRoute(target).identity) {
          incomplete.push({ provider: target.provider, reason: '检查期间路由已变化，请重新检查' })
          continue
        }
        signal.throwIfAborted()
        this.refreshReviewIgnores(fresh)
        await this.autoFillMetadata(fresh, fields)
      } catch (error) {
        signal.throwIfAborted()
        incomplete.push({ provider: target.provider, reason: messageOf(error) })
        this.logger?.warn?.(`model-sync: metadata fill for ${target.provider} failed: ${messageOf(error)}`)
      }
    }
    signal.throwIfAborted()
    const info = this.modelsDevInfo
    this.metadataState().lastSync = {
      at: Date.now(),
      reason: options.reason ?? 'manual',
      source: 'check',
      providers: selected.length,
      incomplete,
      updated: fields.updated,
      fields,
      fetchedAt: info?.fetchedAt,
      stale: info?.stale === true,
      error: info?.error,
    }

    const additions = results.reduce((total, row) => total + (row.status === 'ok' ? (row.added?.length ?? 0) : 0), 0)
    this.store.data.summary = {
      at: Date.now(),
      reason: options.reason ?? 'manual',
      providers: results.length,
      ok: results.filter((row) => row.status === 'ok').length,
      additions,
    }
    // The installed catalog may have shipped official 1214/Fast support since
    // the last boot; retire plugin-owned temporary fields/providers now.
    const retirement = await this.reconcileAdoptions({ reason: 'check', signal }).catch((error) => {
      this.logger?.warn?.(`model-sync: adoption reconciliation failed: ${messageOf(error)}`)
      return undefined
    })
    await this.store.save()
    return {
      results, summary: this.store.data.summary, sync: this.store.data.metadata?.lastSync,
      ...(retirement === undefined ? {} : { retirement }),
    }
  }

  /** Record the provider's result unless the controller is shutting down. */
  async checkOne(target, options = {}) {
    const signal = options.signal ?? this.lifetime.signal
    signal.throwIfAborted()
    const checks = this.store.data.checks ?? (this.store.data.checks = {})
    /** @type {any} */
    const previous = this.currentCheck(target)
    const record = {
      at: Date.now(),
      status: 'error',
      protocol: undefined,
      via: undefined,
      upstreamCount: 0,
      added: [],
      gone: [],
      error: undefined,
    }
    // A pi-ai route whose address lives on each catalog model (opencode and
    // opencode-go are the two installed here) gets its endpoint from the hints
    // table. When even that has nothing, the honest answer is "the plugin does
    // not know where to ask" — not a red failure, because the route itself may
    // be perfectly usable.
    const { baseURL, identity } = this.listingRoute(target)
    record.routeIdentity = identity
    if (baseURL === undefined) {
      record.status = 'no-endpoint'
      record.protocol = target.api
      checks[target.provider] = record
      const { routeIdentity, ...result } = record
      return { provider: target.provider, ...result }
    }

    const candidates = target.adapter === 'deepseek' ? ['deepseek-models'] : protocolLadder({
      configured: target.api,
      remembered: this.store.data.ladder?.[target.provider],
      hints: hintsFor(target),
    })

    try {
      const listed = await this.list({
        baseURL,
        candidates,
        apiKey: target.apiKey,
        headers: target.headers,
        proxyFor: url => this.transportProxy(url),
        timeoutMs: CHECK_TIMEOUT_MS,
        signal,
      })
      signal.throwIfAborted()
      const { added, gone } = diffModels({ upstream: listed.models, effective: target.effectiveIds })
      const ignored = new Set(this.store.data.ignored?.[target.provider] ?? [])
      record.protocol = listed.api
      record.via = listed.via
      record.upstreamCount = listed.models.length
      record.complete = listed.complete !== false
      record.reviewFacts = Object.fromEntries(listed.models.filter(({ id }) => safeLedgerKey(id)).flatMap((model) => {
        const value = {
          contextWindow: validFieldValue('contextWindow', model.contextWindow),
          maxTokens: validFieldValue('maxTokens', model.maxTokens),
          input: reviewInput(model.input ?? model.inputModalities),
          reasoningEfforts: normalizeReasoningEfforts(model.reasoningEfforts),
        }
        return Object.values(value).some((field) => field !== undefined) ? [[model.id, value]] : []
      }))
      // The provider listing is authoritative, but some routes omit a model's
      // input capability. The catalog shipped with the host knows the model it
      // actually runs, so merge only that missing capability into the official
      // row. Numbers and reasoning stay from the provider answer.
      const getNative = this.nativeCatalogForBatch(target.provider)
      const nativeIndex = target.adapter === 'deepseek' ? undefined : await getNative().catch(() => undefined)
      record.catalog = listed.models.map((model) => {
        const native = nativeIndex?.byId.get(model.id)
        const input = firstInput(model.input, model.inputModalities, native?.input, native?.inputModalities)
        return input === undefined ? model : { ...model, input }
      })
      const old = new Map((previous?.catalog ?? []).map((model) => [model.id, model]))
      if (previous?.complete === true && record.complete) {
        record.upstreamNew = listed.models.filter(({ id }) => !old.has(id)).map(({ id }) => id)
        record.upstreamChanged = listed.models.filter((model) => {
          const prior = old.get(model.id)
          if (!prior) return false
          // The saved catalog may include host input. Only reviewFacts records
          // what the upstream actually declared; older snapshots lack that evidence.
          if (previous.reviewFacts && !isDeepStrictEqual(previous.reviewFacts[model.id]?.input, record.reviewFacts[model.id]?.input)) return true
          if (!Object.hasOwn(prior, 'input') && !Object.hasOwn(model, 'input')) return !isDeepStrictEqual(model, prior)
          const { input, ...priorListing } = prior
          if (Object.hasOwn(model, 'input')) priorListing.input = model.input
          return !isDeepStrictEqual(model, priorListing)
        }).map(({ id }) => id)
      }
      record.added = await Promise.all(added.filter((model) => !ignored.has(model.id)).map(async (model) => {
        const blocked = await this.candidateBlock(target, model, getNative)
        return { ...model, ...(blocked ? { blocked } : {}) }
      }))
      signal.throwIfAborted()
      record.gone = record.complete ? gone : []
      record.status = 'ok'
      // Only an answered-with-models listing confirms a protocol: a 200 whose
      // body has an empty `data` array is what a wrong path on a real gateway
      // looks like, and remembering it would pin the wrong protocol forever.
      if (listed.models.length > 0 && target.adapter !== 'deepseek') {
        this.store.data.ladder = { ...this.store.data.ladder, [target.provider]: listed.api }
      }
    } catch (error) {
      signal.throwIfAborted()
      record.error = error instanceof Error ? error.message : String(error)
      if (previous?.status === 'ok' || previous?.lastSuccessAt !== undefined) {
        record.lastSuccessAt = previous.lastSuccessAt ?? previous.at
        record.added = previous.added ?? []
        record.upstreamCount = previous.upstreamCount
        record.catalog = previous.catalog
        record.reviewFacts = previous.reviewFacts
        record.complete = previous.complete
        record.upstreamNew = previous.upstreamNew
        record.upstreamChanged = previous.upstreamChanged
      }
    }
    checks[target.provider] = record
    const { routeIdentity, ...result } = record
    return { provider: target.provider, ...result }
  }

  /** One host snapshot per validation batch; a failed optional read can be retried. */
  nativeCatalogForBatch(provider) {
    let pending
    const load = async () => {
      const byId = new Map()
      const protocols = new Set()
      for (const model of await this.nativeCatalog(provider)) {
        byId.set(model.id, model)
        protocols.add(model.api)
      }
      return { byId, protocolCount: protocols.size }
    }
    return () => pending ??= load().catch((error) => {
      pending = undefined
      throw error
    })
  }

  async candidateBlock(target, model, getNative) {
    if (target.hasModelOverrides) return '需先在 DSH 官方设置处理模型覆盖'
    if (target.adapter === 'deepseek' && model.blocked !== undefined) return model.blocked
    if (target.adapter === 'deepseek' && model.inputModalities !== undefined) return undefined
    const llm = this.ctx.get('llm')
    try {
      if (await llm?.resolveModelInfo?.(target.provider, model.id)) return undefined
    } catch {
      // A candidate outside the live catalog needs the route's explicit metadata.
    }
    const { byId, protocolCount } = await getNative()
    if (byId.has(model.id)) return undefined
    if (target.api === undefined && protocolCount !== 1) return '待确认模型调用协议'
    if (!target.requestBaseURL) return '需补充模型调用地址'
    // The host falls back to the route's defaults (`defaultContextWindow` /
    // `defaultMaxTokens`); a model whose listing omits capacities is resolvable
    // whenever the route supplies them. Only refuse when neither exists.
    const contextWindow = positiveInteger(model.contextWindow) ?? target.defaultContextWindow
    const maxTokens = positiveInteger(model.maxTokens) ?? target.defaultMaxTokens
    if (positiveInteger(contextWindow) === undefined || positiveInteger(maxTokens) === undefined) return '待补上下文窗口和最大输出'
    return undefined
  }

  /**
   * Chat-path policy gate. A ledger problem must never break chat: when the
   * ledger cannot be read the request is delegated (returns `false`), so the
   * host's native fetch handles it untouched. The panel still reports the
   * ledger error through its 503/self-check path.
   *
   * @returns {Promise<boolean>} whether managed routing should be applied
   */
  async chatPolicyEnabled() {
    try {
      await this.ledgerReady
    } catch (error) {
      if (this.ledgerWarned !== true) {
        this.ledgerWarned = true
        this.logger?.warn?.(`model-sync: chat routing disabled for this session (${messageOf(error)}); requests are delegated to the host fetch`)
      }
      return false
    }
    return !this.disposed && this.store.data.outbound.enabled
  }

  /**
   * Save one route's model list. Existing addition-only callers may omit removeIds.
   *
   * @param {object} options
   * @param {string} options.provider
   * @param {string[]} [options.ids] defaults to every non-ignored addition from the last check
   * @returns {Promise<{provider: string, written: string[], snapshot: string}>}
   */
  async apply(options) {
    if (this.busy !== undefined || this.visibilityBusy) throw new BusyError()
    this.busy = 'apply'
    try {
      // `removeIds` is present in the picker flow even when it is empty. Only a
      // real removal makes this a membership swap (all-or-nothing, freshness
      // checked); additions-only calls keep the preflight and can report
      // `skipped` so one unresolvable model does not discard the others.
      const removeRequested = options.removeIds !== undefined
      const membership = removeRequested && Array.isArray(options.removeIds) && options.removeIds.length > 0
      const pickerChanges = options.pickerChanges
      if (pickerChanges !== undefined && (!Array.isArray(pickerChanges) || pickerChanges.some((row) =>
        typeof row?.id !== 'string' || !row.id || typeof row.visible !== 'boolean'))) {
        throw refuse('显示选项无效。', 400)
      }
      const validIds = (ids) => Array.isArray(ids) && ids.every((id) => typeof id === 'string' && id.length > 0)
      if (removeRequested && (!validIds(options.removeIds) || !validIds(options.ids))) throw refuse('模型变更无效。', 400)
      const removals = new Set(options.removeIds ?? [])
      const seenUsage = new Map(Array.isArray(options.seenUsage)
        ? options.seenUsage.filter((pair) => Array.isArray(pair) && typeof pair[0] === 'string' && Number.isSafeInteger(pair[1]) && pair[1] >= 0)
        : [])
      if (options.showInPicker !== undefined && typeof options.showInPicker !== 'boolean') throw refuse('显示选项无效。', 400)
      const { targets } = await configuredTargets(this.ctx, options.provider)
      const target = targets.find((row) => row.provider === options.provider)
      if (target === undefined) {
        throw Object.assign(new Error(`provider "${options.provider}" is not configured`), {
          status: 400,
          safe: true,
          publicMessage: `provider "${options.provider}" is not configured`,
        })
      }
      if (removeRequested && target.provider === 'deepseek-account' && target.settingsPath.length === 1) {
        throw refuse('DeepSeek Account 的模型清单由账号目录提供，可以在模型管理中调整下拉框选项。')
      }
      const check = this.currentCheck(target)
      const addsRequested = !membership || options.ids.length > 0
      if (addsRequested && (check === undefined || ((membership || options.showInPicker !== undefined) && check.status !== 'ok'))) {
        throw refuse(membership ? '请先检查供应商的上游目录，再保存新增模型。' : 'check this provider before applying', 409)
      }
      if (target.hasModelOverrides) {
        throw refuse('this provider sets "modelOverrides", which cannot be combined with a model list; edit it in Settings → Models instead', 409)
      }
      if (pickerChanges?.some(({ id }) => !target.effectiveIds.includes(id) || removals.has(id))) {
        throw refuse('模型清单已变化，请刷新后重新保存。')
      }
      const known = new Map((check?.added ?? []).map((model) => [model.id, model]))
      const requested = Array.isArray(options.ids) ? options.ids.map(String) : [...known.keys()]
      /** @type {string[]} */
      let wanted = requested.filter((id) => known.has(id))
      /** Additions the preflight dropped; reported in the panel's message area. */
      let skipped = []
      if (wanted.length === 0 && removals.size === 0) throw refuse('nothing to add: run a check first, or pick models the last check reported', 409)
      if (removeRequested || options.showInPicker !== undefined) {
        if (new Set(wanted).size !== new Set(requested).size || wanted.some((id) => removals.has(id))) {
          throw refuse('候选清单已变化，请刷新后重新选择。')
        }
        const getNative = this.nativeCatalogForBatch(target.provider)
        let acceptable = []
        for (const id of wanted) {
          const blocked = await this.candidateBlock(target, known.get(id), getNative)
          if (blocked === undefined) acceptable.push(id)
          else skipped.push({ id, reason: blocked })
        }
        if (acceptable.length > 0) {
          // The real preflight (mirrors pi-ai's `resolveEntry`): host-resolvable
          // ids pass, ids the host cannot resolve are filtered and reported.
          // Additions only — an existing routed id is never dropped here.
          const llm = this.ctx.get('llm')
          const native = await getNative().catch(() => undefined)
          const humanize = (reason) => /协议/.test(reason) ? '待确认模型调用协议'
            : /地址/.test(reason) ? '需补充模型调用地址'
              : /上下文窗口|最大输出/.test(reason) ? '待补上下文窗口和最大输出' : reason
          const preflight = await preflightAdditions({
            target,
            ids: acceptable,
            resolveModelInfo: typeof llm?.resolveModelInfo === 'function'
              ? (provider, id) => llm.resolveModelInfo(provider, id)
              : undefined,
            candidate: (id) => known.get(id),
            native: native ?? { byId: new Map(), protocolCount: 0 },
          })
          for (const row of preflight.skipped) skipped.push({ id: row.id, reason: humanize(row.reason) })
          acceptable = preflight.accepted
        }
        if (skipped.length > 0) {
          const summary = skipped.map(({ id, reason }) => `${id}（${reason}）`).join('、')
          // A membership swap must be all-or-nothing: writing a filtered list
          // would silently drop the model the user is replacing. Additions are
          // safe to filter — the user asked for a set, and the rest still lands.
          if (membership || options.showInPicker === undefined) {
            throw refuse(`${summary} 不能被宿主解析，本次没有写入。请先在 DSH「设置 → 模型」补齐协议/地址，或换一个模型。`, 409)
          }
          if (acceptable.length === 0 && removals.size === 0) {
            throw refuse(`${summary} 不能被宿主解析，本次没有写入。请先在 DSH「设置 → 模型」补齐协议/地址，或换一个模型。`, 409)
          }
          wanted = acceptable
        }
      }

      const routed = this.activeGatewayEntry(target)
      const routedModels = { ...(routed?.models ?? {}) }
      if (routed !== undefined && wanted.length > 0) {
        const upstream = routed.upstreamBaseURL ?? routed.previousBaseURL
        if (!upstream) throw refuse('网关记录缺少原始上游地址。')
        const probe = await this.listAll({
          baseURL: upstream,
          candidates: protocolLadder({
            configured: routed.inbound ?? target.api,
            remembered: this.store.data.ladder?.[options.provider],
            hints: hintsFor(target),
          }),
          apiKey: target.apiKey,
          headers: target.headers,
          proxyFor: url => this.transportProxy(url),
          timeoutMs: CHECK_TIMEOUT_MS,
          prefer: routed.inbound === undefined ? [] : [routed.inbound],
        }).catch(() => undefined)
        const ambiguous = wanted.filter((id) =>
          probe?.attribution?.get(id) === undefined || (probe.claimants?.get(id)?.length ?? 0) > 1)
        if (ambiguous.length > 0) {
          throw refuse(`暂未确认 ${ambiguous.join('、')} 的转发协议，模型配置未写入。`)
        }
        for (const id of wanted) routedModels[id] = probe.attribution.get(id)
      }

      /**
       * A stated list is written back verbatim, so only the additions need a
       * shape; a route that inherits the catalog gets every id materialized and
       * therefore needs them all. Asking about ids we merely keep would let a
       * pre-existing entry the catalog cannot describe block an unrelated add.
       */
      const enrichIds = target.adapter === 'deepseek' || target.modelEntries === undefined
        ? [...new Set([...wanted, ...target.effectiveIds.filter((id) => !removals.has(id))])]
        : wanted
      const metadata = await this.enrichment(target, enrichIds, known)
      const enrich = (id) => metadata.get(id)
      const snapshot = await this.store.snapshot(`before-${membership ? 'models' : 'add'}-${options.provider}`, this.settingsAdapter.describe())
      let previous
      let submitted
      /** @type {string[]} */
      let written = []
      let removed = []
      try {
        await this.write(target.settingsNs, async () => {
          const fresh = await this.freshTarget(options.provider, target.settingsNs)
          if (fresh.hasModelOverrides) throw refuse('模型覆盖设置已变化，请在 DSH「设置 → 模型」处理。')
          if (removeRequested && (!isDeepStrictEqual(fresh.modelEntries, target.modelEntries) ||
            !isDeepStrictEqual(fresh.effectiveIds, target.effectiveIds) ||
            fresh.baseURL !== target.baseURL || fresh.listingBaseURL !== target.listingBaseURL || fresh.api !== target.api)) {
            throw refuse('此供应商的配置已变化，请核对清单后重新保存。')
          }
          previous = fresh.modelEntries
          // A model somebody else added between the read and this retry also gets
          // materialized here, so it needs the same metadata treatment.
          // Entries already in the document are written back untouched, so only
          // ids that would be *synthesized* need a shape from the catalog.
          const carried = new Set((fresh.modelEntries ?? []).map((entry) => String(entry?.id ?? entry)))
          const latecomers = fresh.effectiveIds.filter((id) => !removals.has(id) && !metadata.has(id) && !carried.has(id))
          if (latecomers.length > 0) {
            for (const [id, entry] of await this.enrichment(fresh, latecomers, known)) metadata.set(id, entry)
          }
          const missing = wanted.filter((id) => !fresh.effectiveIds.includes(id))
          removed = fresh.effectiveIds.filter((id) => removals.has(id))
          if (membership && removed.length !== removals.size) throw refuse('已添加的模型发生变化，请核对清单后重新保存。')
          if (membership && fresh.effectiveIds.length - removed.length + missing.length === 0) {
            throw refuse('每个供应商至少保留一个模型。可以同时勾选替代模型，再保存。')
          }
          if (removed.length > 0) {
            const usage = this.modelUsage()
            if (removed.some((id) => (usage.get(JSON.stringify([options.provider, id])) ?? 0) > (seenUsage.get(id) ?? 0))) {
              throw refuse('有新的会话在使用待移除的模型。请核对提醒后重新保存。')
            }
          }
          if (missing.length === 0 && removed.length === 0) throw refuse('those models are already configured', 409)
          written = missing
          const additions = missing.map((id) => {
            const model = known.get(id)
            const extra = metadata.get(id) ?? {}
            const named = model?.name !== undefined && model.name !== id ? { name: model.name } : {}
            return { id, ...extra, ...named }
          })
          submitted = additionOp({ target: fresh, additions, removals, enrich })
          return [submitted]
        }, target.revision)
      } catch (error) {
        // A catalog that cannot name the protocol refuses the whole profile, so
        // the mutation is rejected rather than stored — name the way out.
        if (isCatalogRefusal(error)) throw refuse(CATALOG_ADDITIONS_REFUSED, 409)
        // Any other known host validation failure is still a 4xx with a
        // readable sentence, never a generic 500.
        const classified = classifyHostError(error)
        if (classified !== undefined) throw refuse(classified.publicMessage, classified.status)
        throw error
      }

      // Read the edit back. Validation is expected to have refused a profile it
      // cannot resolve, but a host that stored it anyway would leave this route
      // without any model at all; undoing is cheaper than explaining that.
      const committed = this.settingsAdapter.describe().find((row) => row.ns === target.settingsNs)
      const after = (await configuredTargets(this.ctx, options.provider)).targets.find((row) => row.provider === options.provider)
      /**
       * Only pi-ai resolves a stated list against a catalog, and its failure mode
       * is unmistakable: the route keeps its key but reports **no models at all**
       * (`resolveProfiles(..., 'deferred')`). A list that merely lags the write is
       * not evidence of anything, and undoing a good write is worse than the
       * problem it guards against — so only the empty route is rolled back.
       */
      const lost = (target.adapter === 'pi-ai' || membership) && (after === undefined || after.effectiveIds.length === 0)
      const removalUnverified = removed.length > 0 && (!after || removed.some((id) => after.effectiveIds.includes(id)))
      const pickerUnverified = pickerChanges !== undefined &&
        (!after || [...written, ...pickerChanges.map(({ id }) => id)].some((id) => !after.effectiveIds.includes(id)))
      const restore = async () => {
        const current = this.settingsAdapter.describe().find((row) => row.ns === target.settingsNs)
        if (current === undefined || current.revision !== committed?.revision ||
          !isDeepStrictEqual(atPath(current.value, submitted.path), submitted.value)) {
          throw new Error('the committed model list no longer matches')
        }
        await this.rollbackModels(target, previous, current.revision)
      }
      if (lost || removalUnverified || pickerUnverified) {
        try {
          await restore()
        } catch {
          throw refuse('写入后模型清单无法解析，且未能安全恢复。请重新打开 DSH「设置 → 模型」核对。')
        }
        if (removalUnverified && !lost) throw refuse('宿主仍将此模型列为已添加，本次变更已恢复。')
        if (pickerUnverified && !lost) throw refuse('宿主暂未列出所选模型，本次变更已恢复。')
        throw refuse(CATALOG_ADDITIONS_REFUSED, 409)
      }

      const previousCheck = check && { ...check }
      const previousRoute = routed && { ...routed }
      const previousGatewayRoutes = this.gatewayRoutesCache
      const historyBefore = this.store.data.reviewHistory
      try {
        if (routed !== undefined) {
          for (const id of removed) delete routedModels[id]
          routed.models = routedModels
          routed.addedAfterRouting = [...new Set([...(routed.addedAfterRouting ?? []), ...written])].filter((id) => !removals.has(id))
          await this.refreshGatewayRoutes()
        }
        if (check !== undefined) {
          const ignored = new Set(this.store.data.ignored?.[options.provider])
          const offeredAgain = (check.catalog ?? []).filter(({ id }) => removals.has(id) && !ignored.has(id))
          const getNative = this.nativeCatalogForBatch(target.provider)
          const candidates = await Promise.all(offeredAgain.map(async (model) => {
            const blocked = await this.candidateBlock(after, model, getNative)
            return blocked ? { ...model, blocked } : model
          }))
          check.added = [
            ...(check.added ?? []).filter((model) => !written.includes(model.id) && !removals.has(model.id)),
            ...candidates,
          ]
          if (check.gone !== undefined) check.gone = check.gone.filter((id) => !removals.has(id))
        }
        let hidden
        this.addReviewHistory([
          ...written.map((model) => ({ at: Date.now(), provider: options.provider, model, type: 'selection', title: '添加到模型配置' })),
          ...removed.map((model) => ({ at: Date.now(), provider: options.provider, model, type: 'selection', title: '从模型配置移除' })),
        ])
        const changes = (pickerChanges ?? []).map((row) => ({ ...row, provider: options.provider }))
        if (options.showInPicker !== undefined) {
          changes.push(...written.map((id) => ({ provider: options.provider, id, visible: options.showInPicker })))
        }
        if (changes.length === 0) {
          await this.store.save()
          hidden = this.visibility()
        } else {
          hidden = await this.persistVisibility(changes)
        }
        await this.recordAddedMetadata(target, written, known, metadata).catch((error) => {
          this.logger?.warn?.(`model-sync: metadata ledger for ${options.provider} failed: ${messageOf(error)}`)
        })
        return { provider: options.provider, written, ...(membership ? { removed } : {}), snapshot, hidden, ...(skipped.length > 0 ? { skipped } : {}) }
      } catch (error) {
        if (previousCheck) this.store.data.checks[options.provider] = previousCheck
        this.store.data.reviewHistory = historyBefore
        if (previousRoute) this.store.data.gateway.entries[options.provider] = previousRoute
        this.gatewayRoutesCache = previousGatewayRoutes
        try {
          await restore()
        } catch {
          throw refuse('模型清单已写入，但未能保存插件状态或恢复清单。请刷新后核对实际结果。')
        }
        // A documented 4xx raised *after* the write (for example the
        // deepseek-account visibility guard) keeps its own readable sentence:
        // wrapping it would hide why the save was refused.
        if (error !== null && typeof error === 'object' && (/** @type {any} */ (error)).safe === true) throw error
        this.logger?.error?.(error)
        throw refuse('插件状态未能保存，本次模型变更已恢复。')
      }
    } finally {
      this.busy = undefined
    }
  }

  /**
   * Remember the provenance of fields that were just synthesized for additions.
   * Official values (the provider's own listing) are trusted immediately; a
   * models.dev fallback stays in the "待确认模型信息" tab until the provider
   * itself answers.
   */
  async recordAddedMetadata(target, ids, known, enriched) {
    if (!Array.isArray(ids) || ids.length === 0) return
    let touched = false
    for (const id of ids) {
      if (!safeLedgerKey(id)) continue
      const model = known.get(id)
      const extra = enriched.get(id) ?? {}
      const fallback = this.modelsDevIndex === undefined
        ? undefined
        : metadataFor(this.modelsDevIndex, target.provider, id)
      const rows = {}
      for (const field of metadataFieldsFor(target)) {
        const fieldKey = entryFieldFor(target, field)
        const value = field === 'input'
          ? firstInput(extra.input, extra.inputModalities, model?.input, model?.inputModalities, fallback?.input)
          : extra[fieldKey] ?? model?.[fieldKey] ?? fallback?.[field]
        if (validFieldValue(field, value) === undefined) continue
        const official = field === 'input'
          ? firstInput(model?.input, model?.inputModalities) !== undefined
          : model?.[fieldKey] !== undefined
        rows[field] = { value, official }
      }
      if (Object.keys(rows).length === 0) continue
      const record = this.metadataRecord(target.provider, id)
      record.name = model?.name !== undefined && model.name !== id ? model.name : id
      if (fallback?.family !== undefined) record.family = fallback.family
      if (fallback?.modality !== undefined) record.modality = fallback.modality
      if (fallback?.canonical !== undefined) record.canonical = fallback.canonical
      if (model?.createdAt !== undefined) record.upstreamCreatedAt = model.createdAt
      record.firstSeenAt ??= Date.now()
      for (const [field, row] of Object.entries(rows)) {
        this.metadataSetField(
          target.provider,
          id,
          field,
          row.value,
          row.official ? 'official' : 'models.dev',
          row.official ? 'high' : (fallback?.confidence ?? 'medium'),
        )
      }
      const fields = Object.values(record.fields ?? {})
      record.pending = fields.length > 0 && fields.some((row) => row.source !== 'official')
      this.metadataLog(target.provider, id, '自动补全', {
        note: record.pending ? 'models.dev 推测值，待官方来源确认' : '官方来源',
      })
      touched = true
    }
    if (touched) await this.store.save()
  }

  /** One model's ledger row for editing from the tab. */
  async updateMetadata(options) {
    if (this.busy !== undefined) throw new BusyError()
    this.busy = 'metadata'
    try {
      const field = String(options.field ?? '')
      if (!METADATA_FIELDS.includes(field)) throw refuse('字段无效。', 400)
      const { targets } = await configuredTargets(this.ctx, options.provider)
      const target = targets.find((row) => row.provider === options.provider)
      if (target === undefined) throw refuse('供应商不存在。', 400)
      if (!metadataFieldsFor(target).includes(field)) {
        throw refuse('DeepSeek 路由不支持模型级推理档位；请使用路由的 reasoningEffort 设置。', 400)
      }
      if (!Array.isArray(target.modelEntries)) {
        throw refuse('该供应商使用继承目录，没有可编辑的显式模型字段。', 409)
      }
      const id = String(options.id ?? '')
      if (!safeLedgerKey(target.provider) || !safeLedgerKey(id)) throw refuse('模型标识包含不支持的保留字符。', 400)
      const index = target.modelEntries.findIndex((entry) =>
        entry !== null && typeof entry === 'object' && String(entry.id ?? '') === id)
      if (index < 0) throw refuse('模型不在当前供应商的显式清单中。', 409)
      let value = options.value
      if (field === 'reasoningEfforts') {
        value = normalizeReasoningEfforts(value)
        if (value === undefined) throw refuse('至少保留一个有效的推理档位。', 400)
      } else if (field === 'input') {
        value = normalizeInput(value)
        if (value === undefined) throw refuse('输入能力至少需要包含 text，且只支持 text/image。', 400)
      } else {
        if (!Number.isInteger(value) || value <= 0 || value > 1_000_000_000) throw refuse('请输入合理的正整数。', 400)
        if (field === 'maxTokens' && target.adapter === 'deepseek' &&
            Number.isInteger(target.modelMaxTokens) && target.modelMaxTokens > 0 && value > target.modelMaxTokens) {
          throw refuse(`超过该路由的最大输出上限 ${target.modelMaxTokens}。`, 400)
        }
      }
      const fieldKey = entryFieldFor(target, field)
      const entries = target.modelEntries.map((entry, position) =>
        position === index ? { ...entry, [fieldKey]: value } : entry)
      const settings = this.settingsAdapter.service()
      const undoLedger = checkpointMetadataEdit(this.metadataState(), target.provider, id)
      await this.snapshotMetadata(target, 'metadata-update')
      try {
        await settings.mutate(target.settingsNs, [{
          op: 'set',
          path: [...target.settingsPath],
          value: entries,
        }], target.revision)
      } catch (error) {
        if (isConflict(error)) throw refuse('配置已被其他操作修改，请刷新后重试。', 409)
        throw error
      }
      const committedRevision = describeSections(settings).find(({ ns }) => ns === target.settingsNs)?.revision
      try {
        const record = this.metadataRecord(target.provider, id)
        // A value edited in this tab is provisional until an official answer arrives.
        record.fields[field] = { value, source: 'user', confidence: 'high', at: Date.now() }
        if (record.rejected?.[field] !== undefined) delete record.rejected[field]
        record.pending = Object.values(record.fields).some((row) => row.source !== 'official')
        this.metadataLog(target.provider, id, '手动修改', { field, to: value })
        await this.store.save()
      } catch (error) {
        undoLedger()
        await this.rollbackMetadataWrite(target, target.modelEntries, entries, committedRevision)
        throw error
      }
      return this.view()
    } finally {
      this.busy = undefined
    }
  }

  /** Undo provisional fields for one model; official values and user edits stay. */
  async revertMetadata(options) {
    if (this.busy !== undefined) throw new BusyError()
    this.busy = 'metadata'
    try {
      const { targets } = await configuredTargets(this.ctx, options.provider)
      const target = targets.find((row) => row.provider === options.provider)
      if (target === undefined) throw refuse('供应商不存在。', 400)
      if (!Array.isArray(target.modelEntries)) {
        throw refuse('该供应商使用继承目录，没有可撤销的显式模型字段。', 409)
      }
      const id = String(options.id ?? '')
      if (!safeLedgerKey(target.provider) || !safeLedgerKey(id)) throw refuse('模型标识包含不支持的保留字符。', 400)
      const record = this.metadataState().records?.[target.provider]?.[id]
      if (record === undefined || record === null || typeof record !== 'object') {
        throw refuse('没有可撤销的补全记录。', 409)
      }
      const index = target.modelEntries.findIndex((entry) =>
        entry !== null && typeof entry === 'object' && String(entry.id ?? '') === id)
      if (index < 0) throw refuse('模型已不在当前供应商的显式清单中。', 409)
      const entry = target.modelEntries[index]
      const deletions = new Set()
      const adoptions = []
      const cleared = new Set()
      for (const [field, row] of Object.entries(record.fields ?? {})) {
        if (row?.source !== 'models.dev' || row.reviewPinned === true) continue
        if (!METADATA_FIELDS.includes(field)) continue
        const current = entry[entryFieldFor(target, field)]
        if (current === undefined) {
          // The user deleted the field in DSH settings; there is no value to
          // restore, but the stale ledger entry should go away too.
          cleared.add(field)
          continue
        }
        if (!isDeepStrictEqual(current, row.value)) {
          // The user rewrote this field after the fallback was written. Never
          // delete that value; adopt it as a hand-written field instead.
          adoptions.push([field, current])
          continue
        }
        deletions.add(field)
      }
      const adoptLedger = () => {
        for (const [field, value] of adoptions) {
          record.fields[field] = { value, source: 'user', confidence: 'high', at: Date.now(), external: true }
        }
        if (!record.rejected || typeof record.rejected !== 'object' || Array.isArray(record.rejected)) {
          record.rejected = Object.create(null)
        }
        for (const field of cleared) {
          delete record.fields[field]
          record.rejected[field] = Date.now()
        }
        // A reverted models.dev value must stay reverted: without this tombstone
        // the next startup/check would silently write the same fallback again.
        for (const field of deletions) record.rejected[field] = Date.now()
        record.pending = Object.values(record.fields ?? {}).some((row) => row.source !== 'official')
      }
      const undoLedger = checkpointMetadataEdit(this.metadataState(), target.provider, id)
      if (deletions.size === 0) {
        if (adoptions.length === 0 && cleared.size === 0) {
          throw refuse('这条记录没有可撤销的自动补全字段。', 409)
        }
        try {
          adoptLedger()
          this.metadataLog(target.provider, id, '保留手动值', {
            note: '设置中的字段已与补全值不同，撤销不会删除它',
          })
          await this.store.save()
        } catch (error) {
          undoLedger()
          throw error
        }
        this.metadataNotice = '检测到手动修改，已保留你的值；没有可删除的自动补全字段。'
        return this.view()
      }
      const entries = target.modelEntries.map((candidate, position) => {
        if (position !== index) return candidate
        const next = { ...candidate }
        for (const field of deletions) delete next[entryFieldFor(target, field)]
        return next
      })
      if (isDeepStrictEqual(entries, target.modelEntries)) {
        throw refuse('这条记录没有可撤销的自动补全字段。', 409)
      }
      if (deletions.has('contextWindow') || deletions.has('maxTokens')) {
        const next = entries[index]
        if (!Number.isInteger(next?.contextWindow) || !Number.isInteger(next?.maxTokens)) {
          const installed = new Set((await this.nativeCatalog(target.provider)).map(({ id: knownId }) => knownId))
          let known = installed.has(id)
          if (!known) {
            try {
              await this.ctx.get('llm').resolveModelInfo(target.provider, id)
              known = true
            } catch {
              known = false
            }
          }
          if (!known) {
            throw refuse('撤销后该模型会缺少宿主必需的上下文窗口/最大输出，整条路由可能失效。请先在设置里手写这两个数值，再撤销。', 409)
          }
        }
      }
      const settings = this.settingsAdapter.service()
      await this.snapshotMetadata(target, 'metadata-revert')
      try {
        await settings.mutate(target.settingsNs, [{
          op: 'set',
          path: [...target.settingsPath],
          value: entries,
        }], target.revision)
      } catch (error) {
        if (isConflict(error)) throw refuse('配置已被其他操作修改，请刷新后重试。', 409)
        throw error
      }
      const committedRevision = describeSections(settings).find(({ ns }) => ns === target.settingsNs)?.revision
      try {
        for (const field of deletions) delete record.fields[field]
        adoptLedger()
        this.metadataLog(target.provider, id, '撤销补全', adoptions.length > 0 ? {
          note: '手动修改的字段已保留',
        } : {})
        await this.store.save()
      } catch (error) {
        undoLedger()
        await this.rollbackMetadataWrite(target, target.modelEntries, entries, committedRevision)
        throw error
      }
      return this.view()
    } finally {
      this.busy = undefined
    }
  }

  /**
   * Put a route's model list back the way a failed write found it.
   *
   * `undefined` means the route inherited the catalog; restoring that state is
   * an `unset`, which the schema reads as "no stated list".
   * @param {any} target
   * @param {readonly unknown[] | undefined} previous
   */
  async rollbackMetadataWrite(target, previous, written, revision) {
    const live = this.settingsAdapter.describe().find(({ ns }) => ns === target.settingsNs)
    if (revision === undefined || live?.revision !== revision || !isDeepStrictEqual(atPath(live.value, target.settingsPath), written)) {
      throw refuse('插件状态保存失败，模型配置已有其他变更，请重新核对。', 409)
    }
    await this.rollbackModels(target, previous, revision)
  }

  async rollbackModels(target, previous, revision) {
    const op = previous === undefined
      ? { op: 'unset', path: [...target.settingsPath] }
      : { op: 'set', path: [...target.settingsPath], value: previous }
    await this.settingsAdapter.mutate(target.settingsNs, [op], revision)
  }

  /**
   * Remove one model from a route's stated list.
   * @param {{provider: string, id: string}} options
   */
  async remove(options) {
    if (this.busy !== undefined) throw new BusyError()
    this.busy = 'remove'
    try {
      const { targets } = await configuredTargets(this.ctx, options.provider)
      const target = targets.find((row) => row.provider === options.provider)
      if (target === undefined) throw refuse(`provider "${options.provider}" is not configured`, 400)
      const snapshot = await this.store.snapshot(`before-remove-${options.provider}`, this.settingsAdapter.describe())
      /** @type {{ fallsBackToCatalog?: boolean } | undefined} */
      let lastOne
      /** @type {unknown[] | undefined} */
      let previous
      await this.write(target.settingsNs, async () => {
        const fresh = await this.freshTarget(options.provider, target.settingsNs)
        const op = removalOp(fresh, options.id)
        if ('unsupported' in op) throw refuse(op.unsupported, 409)
        previous = fresh.modelEntries
        lastOne = op
        // The flag is for this method's return value, not for the settings
        // schema: `mutate` expects exactly {op, path} or {op, path, value}.
        return [op.op === 'set'
          ? { op: /** @type {'set'} */ ('set'), path: op.path, value: op.value }
          : { op: /** @type {'unset'} */ ('unset'), path: op.path }]
      }, target.revision)
      // Removing a model is not the same as ignoring it: the removal is in the
      // settings, so the next check sees the id as an addition again and the
      // user can add it back. Only `ignore()` writes the blacklist.
      // A routed route keeps a list of the models that only exist because the
      // gateway states one protocol. Removing one has to shrink that list, or
      // undoing the gateway would complain about a model that is already gone.
      const routed = (this.store.data.gateway?.entries ?? {})[options.provider]
      const routedBefore = routed === undefined ? undefined : structuredClone(routed)
      if (Array.isArray(routed?.addedAfterRouting)) {
        const left = routed.addedAfterRouting.filter((id) => id !== options.id)
        if (left.length === 0) delete routed.addedAfterRouting
        else routed.addedAfterRouting = left
      }
      try {
        await this.store.save()
      } catch (error) {
        if (routedBefore !== undefined) this.store.data.gateway.entries[options.provider] = routedBefore
        const current = describeSections(this.settingsAdapter.service()).find(({ ns }) => ns === target.settingsNs)
        try {
          if (current === undefined) throw new Error('the settings section vanished')
          await this.rollbackModels(target, previous, current.revision)
        } catch (rollbackError) {
          this.logger?.error?.(rollbackError)
          throw refuse('模型已移除，但插件状态未能保存且清单未能恢复。请刷新后核对实际结果。')
        }
        throw error
      }
      return {
        provider: options.provider,
        removed: options.id,
        snapshot,
        ...(lastOne?.fallsBackToCatalog === true
          ? { note: '这是最后一条：列表已删除，这条路由回到内置目录；要彻底停用它，请在官方设置里关掉这个供应商' }
          : {}),
      }
    } finally {
      this.busy = undefined
    }
  }

  /**
   * Stop offering a set of upstream ids for one route without writing anything.
   * The list lives here rather than upstream, so it is lossless and undoable by
   * clearing `ignored` in the state file.
   * @param {{provider: string, ids: string[]}} options
   */
  async ignore(options) {
    if (this.busy !== undefined) throw new BusyError()
    this.busy = 'ignore'
    try {
      const provider = String(options.provider ?? '')
      const ids = (Array.isArray(options.ids) ? options.ids : []).map(String)
      if (provider.length === 0 || ids.length === 0) throw refuse('nothing to ignore', 400)
      const current = this.store.data.ignored?.[provider] ?? []
      const ignoredBefore = this.store.data.ignored
      this.store.data.ignored = { ...this.store.data.ignored, [provider]: [...new Set([...current, ...ids])] }
      const check = this.store.data.checks?.[provider]
      const addedBefore = check?.added
      if (check !== undefined) check.added = (check.added ?? []).filter((model) => !ids.includes(model.id))
      try {
        await this.store.save()
      } catch (error) {
        this.store.data.ignored = ignoredBefore
        if (check !== undefined) check.added = addedBefore
        throw error
      }
      return { provider, ignored: this.store.data.ignored[provider] }
    } finally {
      this.busy = undefined
    }
  }

  /**
   * Forget the ids the user asked not to see again for one route. The ids were
   * only filtered out of the last check, so nothing upstream has to change.
   * @param {{provider: string}} options
   */
  async unignore(options) {
    if (this.busy !== undefined) throw new BusyError()
    this.busy = 'unignore'
    try {
      const provider = String(options.provider ?? '')
      if (provider.length === 0) throw refuse('which provider?', 400)
      const ignoredBefore = this.store.data.ignored
      const remaining = { ...(this.store.data.ignored ?? {}) }
      delete remaining[provider]
      this.store.data.ignored = remaining
      try {
        await this.store.save()
      } catch (error) {
        this.store.data.ignored = ignoredBefore
        throw error
      }
      return { provider, ignored: [] }
    } finally {
      this.busy = undefined
    }
  }

  /**
   * Stop stating a model list for one route, so it serves the adapter's
   * catalog again. `unset` restores the inherited value when the base layer has
   * one and otherwise deletes the key, so this is also the undo for a
   * materialization.
   * @param {{provider: string}} options
   */
  async restore(options) {
    if (this.busy !== undefined) throw new BusyError()
    this.busy = 'restore'
    try {
      const { targets } = await configuredTargets(this.ctx, options.provider)
      const target = targets.find((row) => row.provider === options.provider)
      if (target === undefined) throw refuse(`provider "${options.provider}" is not configured`, 400)
      const snapshot = await this.store.snapshot(`before-restore-${options.provider}`, this.settingsAdapter.describe())
      /** @type {unknown[] | undefined} */
      let previous
      await this.write(target.settingsNs, async () => {
        const fresh = await this.freshTarget(options.provider, target.settingsNs)
        previous = fresh.modelEntries
        return [restoreOp(fresh)]
      }, target.revision)
      const checksBefore = this.store.data.checks
      const checks = { ...this.store.data.checks }
      delete checks[options.provider]
      this.store.data.checks = checks
      try {
        await this.store.save()
      } catch (error) {
        this.store.data.checks = checksBefore
        const current = describeSections(this.settingsAdapter.service()).find(({ ns }) => ns === target.settingsNs)
        try {
          if (current === undefined) throw new Error('the settings section vanished')
          await this.rollbackModels(target, previous, current.revision)
        } catch (rollbackError) {
          this.logger?.error?.(rollbackError)
          throw refuse('模型清单已恢复默认，但插件状态未能保存且清单未能还原。请刷新后核对实际结果。')
        }
        throw error
      }
      return { provider: options.provider, snapshot }
    } finally {
      this.busy = undefined
    }
  }

  /**
   * Remove provider keys that no registered route backs — the leftovers an
   * earlier version of this plugin created. Each key is only dropped after the
   * caller names it, and a snapshot is taken first.
   * @param {{providers: string[]}} options
   */
  async cleanup(options) {
    if (this.busy !== undefined) throw new BusyError()
    this.busy = 'cleanup'
    try {
      const foreign = new Set(foreignProviderKeys(this.ctx))
      const doomed = (options.providers ?? []).filter((provider) => foreign.has(provider))
      if (doomed.length === 0) throw refuse('none of the named providers are unknown to this profile', 400)
      const settings = this.settingsAdapter.service()
      // Every foreign key in this profile lives in the section that also holds
      // the configured routes; find the namespace that actually contains them.
      // Grouped by namespace: an `unset` only lands in the section it is aimed
      // at, so a key that lives in the other section would be reported as
      // removed while still being there.
      /** @type {Map<string, {revision: number, providers: string[]}>} */
      const groups = new Map()
      const namespaces = llmProviderNamespaces(this.ctx)
      for (const provider of doomed) {
        const holder = this.namespaceHolding([provider], namespaces)
        if (holder === undefined) continue
        const group = groups.get(holder.ns) ?? { revision: holder.revision, providers: [] }
        group.providers.push(provider)
        groups.set(holder.ns, group)
      }
      if (groups.size === 0) throw refuse('could not find the settings section holding those providers', 500)
      const snapshot = await this.store.snapshot('before-cleanup', describeSections(settings))
      /** @type {string[]} */
      const removed = []
      for (const [ns, group] of groups) {
        await this.write(ns, async () => {
          const stillForeign = new Set(foreignProviderKeys(this.ctx))
          const left = group.providers.filter((provider) => stillForeign.has(provider))
          removed.push(...left)
          return left.map((provider) => ({ op: 'unset', path: ['providers', provider] }))
        }, group.revision)
      }
      if (removed.length === 0) throw refuse('those providers are already gone', 409)
      return { removed, snapshot }
    } finally {
      this.busy = undefined
    }
  }

  /** Flag possible 0.x protocol siblings for manual review. Names alone cannot establish ownership. */
  legacySiblings() {
    /** @type {{ns: string, provider: string, parent: string, api?: string, baseURL?: string}[]} */
    const found = []
    const namespaces = llmProviderNamespaces(this.ctx)
    for (const descriptor of this.settingsAdapter.describe()) {
      if (!namespaces.has(descriptor.ns)) continue
      const value = descriptor.value
      if (value === null || typeof value !== 'object') continue
      const table = /** @type {any} */ (value)['providers']
      if (table === null || typeof table !== 'object') continue
      for (const provider of syntheticSiblings(Object.keys(table))) {
        const entry = /** @type {any} */ (table)[provider]
        found.push({
          ns: descriptor.ns,
          provider,
          parent: /^(.*)-(?:chat|messages|responses)$/.exec(provider)[1],
          api: typeof entry?.api === 'string' ? entry.api : undefined,
          baseURL: typeof entry?.baseURL === 'string' ? entry.baseURL : undefined,
        })
      }
    }
    return found
  }

  /** Find the section (and revision) that holds one of these provider keys. */
  namespaceHolding(providers, namespaces = undefined) {
    for (const descriptor of this.settingsAdapter.describe()) {
      if (namespaces !== undefined && !namespaces.has(descriptor.ns)) continue
      const value = descriptor.value
      if (value === null || typeof value !== 'object') continue
      const table = /** @type {Record<string, unknown>} */ (value)['providers']
      if (table === null || typeof table !== 'object') continue
      for (const provider of providers) {
        if (Object.hasOwn(table, provider)) return { ns: descriptor.ns, revision: descriptor.revision }
      }
    }
    return undefined
  }

  /** Re-read one configured route, failing safely when it disappeared. */
  async freshTarget(provider, ns) {
    const { targets } = await configuredTargets(this.ctx, provider)
    const target = targets.find((row) => row.provider === provider)
    if (target === undefined) throw refuse(`provider "${provider}" is no longer configured`, 409)
    if (ns !== undefined && target.settingsNs !== ns) throw refuse(`provider "${provider}" moved to another settings section`, 409)
    return target
  }

  /**
   * Per-model metadata to write beside a bare id, for adapters that validate a
   * stated list without falling back to catalog metadata. Only the deepseek
   * adapter is like that: materializing `{id}` there would drop
   * `inputModalities`, `contextWindow` and the display name.
   *
   * @param {any} target
   * @param {readonly string[]} ids
   */
  async enrichment(target, ids, discovered = new Map()) {
    /** @type {Map<string, object>} */
    const map = new Map()
    const llm = this.ctx.get('llm')
    if (target.adapter !== 'deepseek') {
      // pi-ai falls back to catalog metadata per id, so a bare `{id}` is enough
      // for a model the installed catalog describes. An id it does **not**
      // describe is another matter: the schema then requires `contextWindow`
      // and `maxTokens` on the entry, and refuses the whole route without them.
      const installed = new Set((await this.nativeCatalog(target.provider)).map(({ id }) => id))
      for (const id of ids) {
        const model = discovered.get(id)
        // A per-model `api.<protocol>.base_url` cannot be written: pi-ai's
        // `PiAiModelProfile` has no entry-level address and resolves
        // `request.baseURL ?? base.baseUrl ?? providerBaseUrl`. The parsed value
        // stays discovery evidence; the route-level address is what counts.
        if (installed.has(id)) continue
        let known = true
        try {
          await llm.resolveModelInfo(target.provider, id)
        } catch {
          known = false
        }
        if (known) continue
        const fallback = this.modelsDevIndex === undefined
          ? undefined
          : metadataFor(this.modelsDevIndex, target.provider, id)
        // A missing capacity does not need to be invented when the route
        // supplies its own default: pi-ai resolves `entry ?? catalog ?? route
        // default`, so omit the field and let the host use the route's value.
        // Writing the current default into the entry would pin it instead.
        const window = positiveInteger(model?.contextWindow) ?? positiveInteger(fallback?.contextWindow)
        const maxTokens = positiveInteger(model?.maxTokens) ?? positiveInteger(fallback?.maxTokens)
        if ((window === undefined && positiveInteger(target.defaultContextWindow) === undefined)
            || (maxTokens === undefined && positiveInteger(target.defaultMaxTokens) === undefined)) {
          throw refuse(
            `上游没有给出 "${id}" 的上下文窗口与最大输出，且这条路由也没有默认容量，宿主无法为一个内置目录里没有的模型建路由。请先在设置里手写这两个数值或路由默认值，或用 "\"ignore\"" 忽略它。`,
            409,
          )
        }
        const reasoningEfforts = normalizeReasoningEfforts(model?.reasoningEfforts ?? fallback?.reasoningEfforts)
        const input = firstInput(model?.input, model?.inputModalities, fallback?.input)
        map.set(id, {
          ...(map.get(id) ?? {}),
          ...(window === undefined ? {} : { contextWindow: window }),
          ...(maxTokens === undefined ? {} : { maxTokens }),
          ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
          ...(input === undefined ? {} : { input }),
        })
      }
      return map
    }
    for (const id of ids) {
      const model = discovered.get(id)
      const fallback = this.modelsDevIndex === undefined
        ? undefined
        : metadataFor(this.modelsDevIndex, target.provider, id)
      const reasoningEfforts = normalizeReasoningEfforts(model?.reasoningEfforts ?? fallback?.reasoningEfforts)
      if (model?.inputModalities !== undefined && model.blocked === undefined) {
        const { contextWindow, maxTokens, inputModalities, systemPromptUpdate, toolUpdate, description } = model
        map.set(id, {
          inputModalities,
          ...(contextWindow === undefined ? {} : { contextWindow }),
          ...(maxTokens === undefined ? {} : { maxTokens: Math.min(maxTokens, target.modelMaxTokens) }),
          ...(systemPromptUpdate === undefined ? {} : { systemPromptUpdate }),
          ...(toolUpdate === undefined ? {} : { toolUpdate }),
          ...(description === undefined ? {} : { description }),
          ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
          ...(firstInput(model.input, model.inputModalities) === undefined ? {} : { inputModalities: firstInput(model.input, model.inputModalities) }),
        })
        continue
      }
      try {
        const info = await llm?.resolveModelInfo?.(target.provider, id)
        /** @type {Record<string, unknown>} */
        const entry = {}
        if (typeof info?.name === 'string' && info.name.length > 0 && info.name !== id) entry['name'] = info.name
        const window = info?.context?.contextWindow
        if (Number.isInteger(window) && window > 0) entry['contextWindow'] = window
        if (Number.isInteger(info?.defaultMaxTokens) && info.defaultMaxTokens > 0) {
          const maxTokens = target.adapter === 'deepseek' && Number.isInteger(target.modelMaxTokens) && target.modelMaxTokens > 0
            ? Math.min(info.defaultMaxTokens, target.modelMaxTokens)
            : info.defaultMaxTokens
          entry['maxTokens'] = maxTokens
        }
        const input = firstInput(info?.input, info?.inputModalities, fallback?.input)
        if (input !== undefined) entry[entryFieldFor(target, 'input')] = input
        if (reasoningEfforts !== undefined) entry['reasoningEfforts'] = reasoningEfforts
        map.set(id, entry)
      } catch {
        // A lookup failure must not block the write: the bare id still works.
      }
    }
    return map
  }

  /**
   * One write, with the only retry this plugin performs: a revision conflict
   * means somebody else edited settings between the read and the write, so the
   * ops are **rebuilt** from a fresh read rather than replayed. Replaying would
   * recreate a provider key somebody else deleted — and `providers` is exactly
   * the key this plugin must never create.
   *
   * @param {string} ns
   * @param {() => Promise<object[]> | object[]} build
   * @param {number} revision
   */
  async write(ns, build, revision) {
    const settings = this.settingsAdapter.service()
    const attempt = async (expected) => {
      await settings.mutate(ns, await build(), expected)
    }
    try {
      await attempt(revision)
      return
    } catch (error) {
      if (!isConflict(error)) throw error
      const fresh = describeSections(settings).find((row) => row.ns === ns)
      if (fresh === undefined) throw refuse('the settings section disappeared while this write was in flight', 409)
      await attempt(fresh.revision)
    }
  }

  adoptionLedger() {
    this.store.data.adoptions = normalizeAdoptions(this.store.data.adoptions)
    return this.store.data.adoptions
  }

  /** Does any settings section still reference a temporary provider id? */
  hasProviderReference(providerId) {
    const visit = (value, depth = 0) => {
      if (depth > 8 || value === null || typeof value !== 'object') return false
      if (Array.isArray(value)) return value.some((item) => visit(item, depth + 1))
      if (value.provider === providerId) return true
      return Object.values(value).some((item) => visit(item, depth + 1))
    }
    return describeSections(this.settingsAdapter.service()).some((row) => {
      // The temporary provider's own row is not a reference to itself.
      const value = structuredClone(row.value)
      if (isLedgerObject(value?.providers) && Object.hasOwn(value.providers, providerId)) {
        delete value.providers[providerId]
      }
      return visit(value)
    })
  }

  /**
   * Explicitly adopt one upstream model through a dedicated custom provider.
   * Used for models the installed catalog cannot resolve on a mixed-protocol
   * route. Requires explicit protocol confirmation, probes the endpoint, writes
   * with a snapshot, and records provenance for automatic retirement later.
   */
  async adoptModel(options = {}) {
    if (this.busy !== undefined || this.visibilityBusy) throw new BusyError()
    this.busy = 'adopt'
    try {
      const provider = String(options.provider ?? '')
      const id = String(options.id ?? '')
      if (!safeLedgerKey(provider) || !safeLedgerKey(id)) throw refuse('模型或供应商标识无效。', 400)
      const { targets } = await configuredTargets(this.ctx, provider)
      const target = targets.find((row) => row.provider === provider)
      if (target === undefined) throw refuse(`供应商 ${provider} 未配置。`, 400)
      if (target.adapter !== 'pi-ai') throw refuse('临时接入只适用于 pi-ai 路由。', 409)
      const check = this.currentCheck(target)
      const model = check?.catalog?.find((row) => row.id === id) ?? check?.added?.find((row) => row.id === id)
      if (check?.status !== 'ok' || model === undefined) throw refuse('请先检查该供应商的上游目录，再临时接入模型。', 409)
      if (target.effectiveIds.includes(id)) throw refuse('该模型已出现在当前路由的可用目录中，无需临时接入。', 409)
      const nativeModels = await this.nativeCatalog(provider).catch(() => [])
      if (nativeModels.some((row) => String(row?.id ?? '') === id)) {
        throw refuse('宿主内置目录已经描述该模型，无需临时接入。', 409)
      }
      const ledger = this.adoptionLedger()
      const existing = Object.values(ledger.providers).find((row) =>
        row.sourceProvider === provider && row.modelId === id && row.status === 'active')
      if (existing !== undefined) throw refuse(`该模型已临时接入为 ${existing.provider}。`, 409)

      const suggestion = suggestionForCandidate({ target, model, check, nativeModels }) ?? {}
      const api = String(options.api ?? suggestion.api ?? '').trim()
      if (!PROTOCOLS.includes(api)) throw refuse(`不支持的模型调用协议：${api || '（空）'}`, 400)
      const baseURL = String(options.baseURL ?? suggestion.baseURL ?? '').trim()
      if (!/^https?:\/\//i.test(baseURL)) throw refuse('模型调用地址需要是 http(s) URL。', 400)
      // The probe sends the source route's credential. Never allow an upstream
      // listing or request to redirect it to a different origin.
      const sourceOrigin = originOf(target.configuredBaseURL) ?? originOf(target.requestBaseURL) ?? originOf(target.baseURL)
      if (sourceOrigin !== undefined && originOf(baseURL) !== sourceOrigin) {
        throw refuse('临时接入只允许使用与来源路由同源的调用地址，不能把来源凭证发送到其它来源。', 400)
      }
      // Compat is derived server-side from the installed sibling for the
      // *confirmed* protocol; request bodies cannot inject arbitrary switches.
      const sibling = findCompatSibling(nativeModels, id, api)
      const compat = mergeAdoptCompat(api, sibling?.compat, target.compat)
      const compatSource = compat === undefined ? undefined : sibling?.id
      if (options.compat !== undefined && !sameFieldValue(options.compat, compat ?? null)) {
        throw refuse('临时接入的兼容项由插件按协议与同族模型自动推导，不接受手工覆盖。', 400)
      }
      let modelEntry
      try {
        modelEntry = buildAdoptedModelEntry({
          id,
          name: options.name ?? model.name ?? id,
          contextWindow: options.contextWindow ?? model.contextWindow ?? suggestion.contextWindow ?? target.defaultContextWindow,
          maxTokens: options.maxTokens ?? model.maxTokens ?? suggestion.maxTokens ?? target.defaultMaxTokens,
          input: (() => {
            const value = options.input ?? model.input ?? model.inputModalities
            return Array.isArray(value) && value.length > 0 ? value : undefined
          })(),
          reasoningEfforts: options.reasoningEfforts ?? model.reasoningEfforts ?? suggestion.reasoningEfforts,
        })
      } catch (error) {
        throw refuse(messageOf(error), 400)
      }
      const settingsSection = this.settingsAdapter.section(target.settingsNs)
      const taken = Object.keys(settingsSection?.value?.providers ?? {})
      const providerId = uniqueProviderId(deriveProviderId(provider, id), taken)
      let row
      try {
        row = buildAdoptedProviderRow({
          sourceProvider: provider,
          sourceDisplayName: target.displayName,
          displayName: options.providerDisplayName ?? `${target.displayName ?? provider} · 临时接入`,
          apiKeyEnv: target.apiEnv,
          api,
          baseURL,
          compat,
          headers: target.headers,
          model: modelEntry,
        })
      } catch (error) {
        throw refuse(messageOf(error), 400)
      }
      const probeSignal = options.signal ? AbortSignal.any([options.signal, this.lifetime.signal]) : this.lifetime.signal
      const probe = await this.probeChat({
        api, baseURL, modelId: id, apiKey: target.apiKey, headers: target.headers,
        proxyFor: (url) => this.transportProxy(url), signal: probeSignal,
      }).catch((error) => ({ ok: false, status: 0, error: `探活请求失败：${messageOf(error)}` }))
      if (probe?.ok !== true) {
        const reason = probe?.error ?? `HTTP ${String(probe?.status ?? 0)}`
        throw refuse(`临时接入探活失败，未写入配置：${reason}`, 409)
      }
      const snapshot = await this.store.snapshot(`before-adopt-${providerId}`, this.settingsAdapter.describe())
      let submitted = false
      try {
        let lastError
        for (let attempt = 0; attempt < 2; attempt += 1) {
          const fresh = this.settingsAdapter.section(target.settingsNs)
          try {
            await this.settingsAdapter.mutate(target.settingsNs, [{
              op: 'set', path: ['providers', providerId], value: row,
            }], fresh?.revision)
            submitted = true
            break
          } catch (error) {
            lastError = error
            if (!isConflict(error)) throw error
          }
        }
        if (!submitted) throw lastError ?? new Error('could not write the temporary provider')
      } catch (error) {
        const classified = classifyHostError(error)
        if (classified !== undefined) throw refuse(classified.publicMessage, classified.status)
        throw error
      }
      const committed = this.settingsAdapter.section(target.settingsNs)
      const writtenRow = committed?.value?.providers?.[providerId]
      if (writtenRow === undefined) {
        try {
          await this.settingsAdapter.mutate(target.settingsNs, [{
            op: 'unset', path: ['providers', providerId],
          }], committed?.revision)
        } catch {}
        throw refuse('临时供应商写入后未出现在配置中，已尝试恢复。', 409)
      }
      const now = Date.now()
      const hiddenBefore = this.store.data.hiddenModels
      const historyBefore = this.store.data.reviewHistory
      try {
        ledger.providers[providerId] = {
          provider: providerId,
          sourceProvider: provider,
          modelId: id,
          api,
          baseURL,
          apiKeyEnv: row.apiKeyEnv,
          compatSource,
          probe: { status: probe.status, ms: probe.ms, at: now },
          fields: {
            name: modelEntry.name,
            contextWindow: modelEntry.contextWindow,
            maxTokens: modelEntry.maxTokens,
            ...(modelEntry.input === undefined ? {} : { input: modelEntry.input }),
            ...(modelEntry.reasoningEfforts === undefined ? {} : { reasoningEfforts: modelEntry.reasoningEfforts }),
          },
          model: structuredClone(modelEntry),
          ...(row.compat === undefined ? {} : { compat: structuredClone(row.compat) }),
          ...(row.headers === undefined ? {} : { headers: structuredClone(row.headers) }),
          createdAt: now,
          updatedAt: now,
          status: 'active',
          autoHidden: false,
        }
        // A previously hidden derived pair would hide the model the user just adopted.
        const hidden = this.visibility().filter((pair) => !(pair[0] === providerId && pair[1] === id))
        this.store.data.hiddenModels = hidden
        this.addReviewHistory([{
          at: now, provider: providerId, model: id, type: 'adoption',
          title: `临时接入模型（协议 ${api}，来源 ${provider}）`,
        }])
        await this.store.save()
      } catch (error) {
        let removed = false
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            const current = this.settingsAdapter.section(target.settingsNs)
            await this.settingsAdapter.mutate(target.settingsNs, [{
              op: 'unset', path: ['providers', providerId],
            }], current?.revision)
            if (this.settingsAdapter.section(target.settingsNs)?.value?.providers?.[providerId] === undefined) {
              removed = true
              break
            }
          } catch (rollbackError) {
            if (!isConflict(rollbackError)) break
          }
        }
        if (removed) {
          delete ledger.providers[providerId]
          this.store.data.hiddenModels = hiddenBefore
          this.store.data.reviewHistory = historyBefore
          throw refuse('插件状态未能保存，临时供应商已恢复。')
        }
        // Keep the in-memory ledger entry so the user can still retire it.
        throw refuse('插件状态未能保存，且临时供应商未能自动移除；请在面板「清理临时接入」处理。')
      }
      this.onVisibilityChanged?.([providerId, provider])
      return {
        adopted: {
          provider: providerId, sourceProvider: provider, modelId: id, api, baseURL,
          compatSource, model: modelEntry,
        },
        probe, snapshot,
      }
    } finally {
      this.busy = undefined
    }
  }

  /**
   * Temporarily override one field of an installed catalog model through
   * `modelOverrides`. Refuses to overwrite a user-authored value and records
   * the pre-write installed value so the controller can retire it later.
   */
  async overrideField(options = {}) {
    if (this.busy !== undefined || this.visibilityBusy) throw new BusyError()
    this.busy = 'override'
    try {
      const provider = String(options.provider ?? '')
      const id = String(options.id ?? '')
      const field = String(options.field ?? '')
      if (!safeLedgerKey(provider) || !safeLedgerKey(id) || !OVERRIDE_FIELDS.includes(field)) {
        throw refuse('模型覆盖参数无效。', 400)
      }
      let value = options.value
      if (field === 'name') {
        if (typeof value !== 'string' || value.trim().length === 0 || value.length > 200) throw refuse('显示名需要是非空文本。', 400)
        value = value.trim()
      } else if (field === 'contextWindow' || field === 'maxTokens') {
        if (!Number.isInteger(value) || value <= 0 || value > 1_000_000_000) throw refuse('请输入合理的正整数。', 400)
      } else if (field === 'input') {
        value = normalizeInput(value)
        if (value === undefined) throw refuse('输入能力至少需要包含 text，且只支持 text/image。', 400)
      } else if (field === 'reasoningEfforts') {
        value = normalizeReasoningEfforts(value)
        if (value === undefined) throw refuse('至少保留一个有效的推理档位。', 400)
      } else if (field === 'compat') {
        if (!isLedgerObject(value)) throw refuse('协议兼容项需要是对象。', 400)
        value = structuredClone(value)
      }
      const { targets } = await configuredTargets(this.ctx, provider)
      const target = targets.find((row) => row.provider === provider)
      if (target === undefined) throw refuse(`供应商 ${provider} 未配置。`, 400)
      if (target.adapter !== 'pi-ai') throw refuse('模型字段临时覆盖只适用于 pi-ai 路由。', 409)
      if (target.explicitModels) throw refuse('该供应商使用显式模型清单，请直接在 DSH「设置 → 模型」中修改条目。', 409)
      const nativeModels = await this.nativeCatalog(provider).catch(() => [])
      const native = nativeModels.find((row) => String(row?.id ?? '') === id)
      if (native === undefined) throw refuse('内置目录没有该模型；modelOverrides 只能覆盖已有模型，不能新增模型。', 409)
      const section = this.settingsAdapter.section(target.settingsNs)
      const live = section?.value?.providers?.[provider]
      const currentOverrides = isLedgerObject(live?.modelOverrides) ? structuredClone(live.modelOverrides) : {}
      const currentOverride = isLedgerObject(currentOverrides[id]) ? structuredClone(currentOverrides[id]) : {}
      const rawCurrentValue = currentOverride[field]
      const currentValue = hasMeaningfulValue(rawCurrentValue) ? rawCurrentValue : undefined
      const ledger = this.adoptionLedger()
      const providerOverrides = Object.hasOwn(ledger.overrides, provider) ? ledger.overrides[provider] : undefined
      const record = providerOverrides !== undefined && Object.hasOwn(providerOverrides, id) ? providerOverrides[id] : undefined
      const ownership = record?.fields !== undefined && Object.hasOwn(record.fields, field) ? record.fields[field] : undefined
      if (currentValue !== undefined) {
        if (ownership === undefined || !sameFieldValue(currentValue, ownership.value)) {
          throw refuse('该字段已被手动设置，插件不会覆盖手工配置；请先在 DSH 设置中调整。', 409)
        }
        if (sameFieldValue(currentValue, value)) {
          return { provider, modelId: id, field, value, unchanged: true }
        }
      }
      const baseValue = nativeFieldValue(native, field)
      if (baseValue !== undefined && sameFieldValue(baseValue, value)) {
        throw refuse('宿主内置目录已经是这个值，无需临时覆盖。', 409)
      }
      const snapshot = await this.store.snapshot(`before-override-${provider}-${id}-${field}`, this.settingsAdapter.describe())
      try {
        await this.settingsAdapter.mutate(target.settingsNs, [{
          op: 'set', path: ['providers', provider, 'modelOverrides', id, field], value: structuredClone(value),
        }], section?.revision)
      } catch (error) {
        if (isConflict(error)) throw refuse('配置已被其他操作修改，请刷新后重试。', 409)
        const classified = classifyHostError(error)
        if (classified !== undefined) throw refuse(classified.publicMessage, classified.status)
        throw error
      }
      const after = this.settingsAdapter.section(target.settingsNs)
      const written = after?.value?.providers?.[provider]?.modelOverrides?.[id]?.[field]
      if (!sameFieldValue(written, value)) {
        try {
          const restore = Object.keys(currentOverrides).length === 0 ? undefined : currentOverrides
          await this.settingsAdapter.mutate(target.settingsNs, [restore === undefined
            ? { op: 'unset', path: ['providers', provider, 'modelOverrides'] }
            : { op: 'set', path: ['providers', provider, 'modelOverrides'], value: restore }], after?.revision)
        } catch {}
        throw refuse('临时覆盖写入后未能核对，已尝试恢复。', 409)
      }
      const now = Date.now()
      const previousProviderLedger = ledger.overrides[provider] === undefined
        ? undefined : structuredClone(ledger.overrides[provider])
      const historyBefore = this.store.data.reviewHistory
      if (!Object.hasOwn(ledger.overrides, provider)) ledger.overrides[provider] = {}
      if (!Object.hasOwn(ledger.overrides[provider], id)) ledger.overrides[provider][id] = { fields: {} }
      ledger.overrides[provider][id].fields[field] = {
        value: structuredClone(value),
        baseValue: baseValue === undefined ? null : structuredClone(baseValue),
        createdAt: now,
      }
      ledger.overrides[provider][id].updatedAt = now
      this.addReviewHistory([{
        at: now, provider, model: id, type: 'override',
        title: `临时修正${overrideFieldLabel(field)}（${String(baseValue ?? '无')} → ${String(value)}）`,
      }])
      try {
        await this.store.save()
      } catch (error) {
        if (previousProviderLedger === undefined) delete ledger.overrides[provider]
        else ledger.overrides[provider] = previousProviderLedger
        this.store.data.reviewHistory = historyBefore
        try {
          const fresh = this.settingsAdapter.section(target.settingsNs)
          await this.settingsAdapter.mutate(target.settingsNs, [currentValue === undefined
            ? { op: 'unset', path: ['providers', provider, 'modelOverrides', id, field] }
            : { op: 'set', path: ['providers', provider, 'modelOverrides', id, field], value: structuredClone(currentValue) }], fresh?.revision)
        } catch {}
        throw refuse('插件状态未能保存，临时修正已恢复。')
      }
      this.onVisibilityChanged?.([provider])
      return { provider, modelId: id, field, value, baseValue, snapshot }
    } finally {
      this.busy = undefined
    }
  }

  /** Remove plugin-owned temporary override fields (never user-authored ones). */
  async revertOverride(options = {}) {
    if (this.busy !== undefined || this.visibilityBusy) throw new BusyError()
    this.busy = 'override'
    try {
      const provider = String(options.provider ?? '')
      const id = String(options.id ?? '')
      const requestedField = options.field === undefined ? undefined : String(options.field)
      if (!safeLedgerKey(provider) || !safeLedgerKey(id)) throw refuse('模型覆盖参数无效。', 400)
      const ledger = this.adoptionLedger()
      const providerOverrides = Object.hasOwn(ledger.overrides, provider) ? ledger.overrides[provider] : undefined
      const record = providerOverrides !== undefined && Object.hasOwn(providerOverrides, id) ? providerOverrides[id] : undefined
      if (record === undefined) throw refuse('没有由插件写入的临时覆盖可撤销。', 409)
      const fields = requestedField !== undefined ? [requestedField] : Object.keys(record.fields ?? {})
      if (fields.length === 0 || fields.some((field) => record.fields?.[field] === undefined)) {
        throw refuse('指定字段没有由插件写入的临时覆盖。', 409)
      }
      const { targets } = await configuredTargets(this.ctx, provider)
      const target = targets.find((row) => row.provider === provider)
      if (target === undefined) throw refuse(`供应商 ${provider} 未配置。`, 400)
      const section = this.settingsAdapter.section(target.settingsNs)
      const currentOverrides = isLedgerObject(section?.value?.providers?.[provider]?.modelOverrides)
        ? structuredClone(section.value.providers[provider].modelOverrides) : {}
      const currentOverride = isLedgerObject(currentOverrides[id]) ? { ...currentOverrides[id] } : {}
      const previousProviderLedger = structuredClone(ledger.overrides[provider])
      /** Fields whose ownership is released (settings + ledger commit happen on success). */
      const releasedFields = []
      /** Fields also removed from live settings. */
      const removedSettingsFields = []
      /** The previous plugin-owned values, used to roll settings back on save failure. */
      const removedOwnership = []
      for (const field of fields) {
        const own = record.fields[field]
        const rawLiveValue = currentOverride[field]
        const liveValue = hasMeaningfulValue(rawLiveValue) ? rawLiveValue : undefined
        // A value changed outside the plugin is the user's now: drop ownership,
        // keep the setting.
        if (liveValue !== undefined && !sameFieldValue(liveValue, own.value)) {
          releasedFields.push(field)
          continue
        }
        if (liveValue !== undefined) {
          delete currentOverride[field]
          removedSettingsFields.push(field)
          removedOwnership.push({ field, value: structuredClone(own.value) })
        }
        releasedFields.push(field)
      }
      if (removedSettingsFields.length > 0) {
        const remainingOverride = meaningfulFields(currentOverride)
        const otherOverrides = Object.keys(currentOverrides).filter((key) => key !== id && Object.keys(meaningfulFields(currentOverrides[key])).length > 0)
        let ops
        if (Object.keys(remainingOverride).length === 0) {
          // Remove at the highest emptied level: DSH's patch writer keeps
          // empty parent objects behind if nested leaves are unset first.
          ops = otherOverrides.length === 0
            ? [{ op: 'unset', path: ['providers', provider, 'modelOverrides'] }]
            : [{ op: 'unset', path: ['providers', provider, 'modelOverrides', id] }]
        } else {
          ops = removedSettingsFields.map((field) => ({
            op: 'unset', path: ['providers', provider, 'modelOverrides', id, field],
          }))
        }
        await this.store.snapshot(`before-override-revert-${provider}-${id}`, this.settingsAdapter.describe())
        try {
          await this.settingsAdapter.mutate(target.settingsNs, ops, section?.revision)
        } catch (error) {
          if (isConflict(error)) throw refuse('配置已被其他操作修改，请刷新后重试。', 409)
          throw error
        }
      }
      // Commit ledger ownership only after the settings write succeeded.
      for (const field of releasedFields) delete record.fields[field]
      if (record.fields === undefined || Object.keys(record.fields).length === 0) delete ledger.overrides[provider][id]
      if (ledger.overrides[provider] !== undefined && Object.keys(ledger.overrides[provider]).length === 0) delete ledger.overrides[provider]
      try {
        await this.store.save()
      } catch (error) {
        ledger.overrides[provider] = previousProviderLedger
        if (removedOwnership.length > 0) {
          try {
            const fresh = this.settingsAdapter.section(target.settingsNs)
            await this.settingsAdapter.mutate(target.settingsNs, removedOwnership.map(({ field, value }) => ({
              op: 'set', path: ['providers', provider, 'modelOverrides', id, field], value,
            })), fresh?.revision)
          } catch {}
        }
        throw refuse('插件状态未能保存，临时覆盖已恢复。')
      }
      this.onVisibilityChanged?.([provider])
      return { provider, modelId: id, removed: releasedFields }
    } finally {
      this.busy = undefined
    }
  }

  /** Delete a plugin-created temporary provider once nothing references it. */
  async retireAdoption(options = {}) {
    if (this.busy !== undefined || this.visibilityBusy) throw new BusyError()
    this.busy = 'adopt'
    try {
      const providerId = String(options.provider ?? '')
      if (!safeLedgerKey(providerId)) throw refuse('临时供应商标识无效。', 400)
      const ledger = this.adoptionLedger()
      const record = Object.hasOwn(ledger.providers, providerId) ? ledger.providers[providerId] : undefined
      if (record === undefined) throw refuse('这不是插件创建的临时供应商。', 409)
      if (this.store.data.gateway?.entries?.[providerId] !== undefined) {
        throw refuse('该临时供应商正在由插件网关转发，请先在「维护与诊断」停止转发后再清理。', 409)
      }
      if (this.hasProviderReference(providerId)) {
        throw refuse('仍有配置引用该临时供应商（例如默认模型），请先在 DSH 设置中切换模型后再清理。', 409)
      }
      const { targets } = await configuredTargets(this.ctx, record.sourceProvider)
      const source = targets.find((row) => row.provider === record.sourceProvider)
      const ns = source?.settingsNs ?? 'llm-pi-ai'
      const section = this.settingsAdapter.section(ns)
      const oldRow = section?.value?.providers?.[providerId] === undefined
        ? undefined : structuredClone(section.value.providers[providerId])
      const hiddenBefore = this.store.data.hiddenModels
      const historyBefore = this.store.data.reviewHistory
      const snapshot = await this.store.snapshot(`before-retire-${providerId}`, this.settingsAdapter.describe())
      if (section?.value?.providers?.[providerId] !== undefined) {
        try {
          await this.settingsAdapter.mutate(ns, [{ op: 'unset', path: ['providers', providerId] }], section.revision)
        } catch (error) {
          if (isConflict(error)) throw refuse('配置已被其他操作修改，请刷新后重试。', 409)
          throw error
        }
        const after = this.settingsAdapter.section(ns)
        if (after?.value?.providers?.[providerId] !== undefined) {
          throw refuse('临时供应商未能从配置中移除，请刷新后重试。', 409)
        }
      }
      delete ledger.providers[providerId]
      this.store.data.hiddenModels = this.visibility().filter((pair) => !(pair[0] === providerId && pair[1] === record.modelId))
      this.addReviewHistory([{
        at: Date.now(), provider: providerId, model: record.modelId, type: 'adoption',
        title: '清理临时接入供应商',
      }])
      try {
        await this.store.save()
      } catch (error) {
        ledger.providers[providerId] = record
        this.store.data.hiddenModels = hiddenBefore
        this.store.data.reviewHistory = historyBefore
        if (oldRow !== undefined) {
          try {
            const fresh = this.settingsAdapter.section(ns)
            await this.settingsAdapter.mutate(ns, [{ op: 'set', path: ['providers', providerId], value: oldRow }], fresh?.revision)
          } catch {}
        }
        throw refuse('插件状态未能保存，临时供应商已恢复。')
      }
      this.onVisibilityChanged?.([providerId, record.sourceProvider])
      return { provider: providerId, removed: true, snapshot }
    } finally {
      this.busy = undefined
    }
  }

  /**
   * Reconcile plugin-owned temporary overrides/providers against the host's
   * installed catalog. Official support always wins: matching plugin overrides
   * are removed, and temporary providers become hidden compatibility aliases
   * (retirable with one click) instead of duplicates in the model menu.
   */
  async reconcileAdoptions(options = {}) {
    const signal = options.signal
    const ledger = normalizeAdoptions(this.store.data.adoptions)
    let changedLedger = false
    let retiredOverrides = 0
    let supersededProviders = 0
    const nativeCache = new Map()
    const nativeFor = async (provider) => {
      if (!nativeCache.has(provider)) {
        nativeCache.set(provider, await this.nativeCatalog(provider).catch(() => []))
      }
      return nativeCache.get(provider)
    }
    // 1) modelOverrides superseded by the installed catalog
    for (const provider of Object.keys(ledger.overrides)) {
      if (signal?.aborted === true) throw signal.reason
      const models = ledger.overrides[provider]
      const nativeModels = await nativeFor(provider)
      const nativeById = new Map(nativeModels.map((model) => [String(model?.id ?? ''), model]))
      // Find the settings namespace/route from the configured providers when possible.
      const { targets } = await configuredTargets(this.ctx, provider).catch(() => ({ targets: [] }))
      const target = targets.find((row) => row.provider === provider)
      const ns = target?.settingsNs ?? 'llm-pi-ai'
      const section = this.settingsAdapter.section(ns)
      const liveProviders = section?.value?.providers
      if (!isLedgerObject(liveProviders) || !isLedgerObject(liveProviders[provider])) {
        delete ledger.overrides[provider]
        changedLedger = true
        continue
      }
      const liveOverrides = isLedgerObject(liveProviders[provider].modelOverrides)
        ? structuredClone(liveProviders[provider].modelOverrides) : {}
      const beforeLedgerModels = structuredClone(models)
      const changedBefore = changedLedger
      let ops = []
      const emptiedIds = []
      const pendingHistory = []
      let pendingRetired = 0
      for (const [id, record] of Object.entries(models)) {
        const native = nativeById.get(id)
        if (native === undefined) continue
        const originalOverride = isLedgerObject(liveOverrides[id]) ? liveOverrides[id] : undefined
        const liveOverride = originalOverride === undefined ? {} : { ...originalOverride }
        const removedFields = []
        for (const [field, own] of Object.entries(record.fields ?? {})) {
          const rawLiveValue = liveOverride[field]
          const liveValue = hasMeaningfulValue(rawLiveValue) ? rawLiveValue : undefined
          if (liveValue === undefined || !sameFieldValue(liveValue, own.value)) {
            // The user changed or removed the setting: it is theirs now.
            delete record.fields[field]
            changedLedger = true
            continue
          }
          const official = nativeFieldValue(native, field)
          if (official !== undefined && (!sameFieldValue(official, own.baseValue) || sameFieldValue(official, own.value))) {
            delete liveOverride[field]
            removedFields.push(field)
            pendingRetired += 1
            delete record.fields[field]
            pendingHistory.push({
              at: Date.now(), provider, model: id, type: 'override',
              title: `官方目录已接管${overrideFieldLabel(field)}，移除临时覆盖`,
            })
          }
        }
        if (removedFields.length > 0) {
          const remaining = meaningfulFields(liveOverride)
          if (Object.keys(remaining).length === 0) {
            delete liveOverrides[id]
            emptiedIds.push(id)
          } else {
            liveOverrides[id] = liveOverride
            for (const field of removedFields) {
              ops.push({ op: 'unset', path: ['providers', provider, 'modelOverrides', id, field] })
            }
          }
        }
        if (Object.keys(record.fields ?? {}).length === 0) delete models[id]
      }
      if (Object.keys(models).length === 0) delete ledger.overrides[provider]
      const remainingMeaningful = Object.keys(liveOverrides)
        .filter((key) => Object.keys(meaningfulFields(liveOverrides[key])).length > 0)
      if (emptiedIds.length > 0) {
        if (remainingMeaningful.length === 0) ops = [{ op: 'unset', path: ['providers', provider, 'modelOverrides'] }]
        else for (const id of emptiedIds) ops.push({ op: 'unset', path: ['providers', provider, 'modelOverrides', id] })
      }
      if (ops.length > 0) {
        try {
          await this.store.snapshot(`before-override-supersede-${provider}`, this.settingsAdapter.describe())
          await this.settingsAdapter.mutate(ns, ops, section?.revision)
          this.addReviewHistory(pendingHistory)
          retiredOverrides += pendingRetired
          changedLedger = true
          this.onVisibilityChanged?.([provider])
        } catch (error) {
          // Conflict: restore this provider's ledger slice and history plan; next check retries.
          if (Object.keys(beforeLedgerModels).length > 0) ledger.overrides[provider] = beforeLedgerModels
          else delete ledger.overrides[provider]
          changedLedger = changedBefore
          this.logger?.warn?.(`model-sync: override reconciliation for ${provider} skipped: ${messageOf(error)}`)
        }
      }
    }
    // 2) temporary providers superseded by the installed catalog
    for (const [providerId, record] of Object.entries(ledger.providers)) {
      if (signal?.aborted === true) throw signal.reason
      const section = this.settingsAdapter.section('llm-pi-ai')
      const configured = section?.value?.providers?.[providerId]
      if (configured === undefined) {
        delete ledger.providers[providerId]
        this.store.data.hiddenModels = this.visibility().filter((pair) =>
          !(pair[0] === providerId && pair[1] === record.modelId))
        changedLedger = true
        continue
      }
      const sourceNative = await nativeFor(record.sourceProvider)
      const officialNow = sourceNative.some((model) => String(model?.id ?? '') === record.modelId)
      if (officialNow && record.status !== 'superseded') {
        record.status = 'superseded'
        record.supersededAt = Date.now()
        record.updatedAt = Date.now()
        const hidden = this.visibility()
        if (!hidden.some((pair) => pair[0] === providerId && pair[1] === record.modelId)) {
          this.store.data.hiddenModels = [...hidden, [providerId, record.modelId]]
          record.autoHidden = true
        }
        supersededProviders += 1
        changedLedger = true
        this.addReviewHistory([{
          at: Date.now(), provider: providerId, model: record.modelId, type: 'adoption',
          title: `官方目录已支持该模型，临时入口已标记为兼容别名（源 ${record.sourceProvider}）`,
        }])
        this.onVisibilityChanged?.([providerId, record.sourceProvider])
      } else if (!officialNow && record.status === 'superseded') {
        // Host downgraded or catalog changed back: restore the temporary entry.
        record.status = 'active'
        delete record.supersededAt
        record.updatedAt = Date.now()
        if (record.autoHidden === true) {
          this.store.data.hiddenModels = this.visibility().filter((pair) =>
            !(pair[0] === providerId && pair[1] === record.modelId))
          record.autoHidden = false
        }
        changedLedger = true
        this.onVisibilityChanged?.([providerId, record.sourceProvider])
      }
    }
    this.store.data.adoptions = ledger
    if (changedLedger || retiredOverrides > 0 || supersededProviders > 0) await this.store.save()
    return { retiredOverrides, supersededProviders, reason: options.reason ?? 'auto' }
  }

  /** Persist panel settings and apply schedule or egress changes. */
  async settings(patch) {
    if (this.busy !== undefined) throw new BusyError()
    this.busy = 'settings'
    try {
      const next = { ...this.store.data }
      // Ledger entries, listener ports and ownership are maintained by their writers.
      // A client can only change the preferences exposed by this API.
      for (const [section, fields] of Object.entries({
        schedule: ['enabled', 'hour'], gateway: ['enabled'],
        bili: ['enabled', 'supervisor'], outbound: ['enabled'],
      })) {
        const value = patch[section]
        if (value === undefined) continue
        if (!isLedgerObject(value) || Object.keys(value).some(key => !fields.includes(key))) {
          throw refuse(`"${section}" accepts only ${fields.join(', ')}`, 400)
        }
        for (const name of fields) {
          if (name !== 'hour' && Object.hasOwn(value, name) && typeof value[name] !== 'boolean') {
            throw refuse(`"${section}.${name}" must be a boolean`, 400)
          }
        }
      }
      if (patch.schedule !== undefined) {
        next.schedule = { ...next.schedule, ...patch.schedule }
        if (Object.hasOwn(patch.schedule, 'hour')) {
          const value = patch.schedule.hour
          const hour = typeof value === 'string' && /^\d{1,2}$/.test(value) ? Number(value) : value
          if (!Number.isInteger(hour) || hour < 0 || hour > 23) throw refuse('the check hour must be a whole hour between 0 and 23', 400)
          next.schedule.hour = hour
        }
      }
      if (patch.ignored !== undefined) {
        if (!isLedgerObject(patch.ignored) || !Object.entries(patch.ignored).every(([provider, ids]) =>
          safeLedgerKey(provider) && Array.isArray(ids) && ids.every(id => typeof id === 'string'))) {
          throw refuse('"ignored" must map provider names to arrays of model IDs', 400)
        }
        next.ignored = patch.ignored
      }
      if (patch.gateway !== undefined) next.gateway = { ...next.gateway, ...patch.gateway }
      if (patch.bili !== undefined) next.bili = { ...next.bili, ...patch.bili }
      const enabled = patch.outbound?.enabled ?? patch.bili?.enabled
      if (patch.outbound !== undefined && enabled === undefined) throw refuse('"outbound.enabled" is required', 400)
      if (enabled !== undefined) {
        next.outbound = { enabled }
        next.bili = { ...next.bili, enabled }
      }
      const previous = this.store.data
      this.store.data = next
      try {
        await this.store.save()
      } catch (error) {
        if (this.store.data === next) this.store.data = previous
        throw error
      }
      this.proxyWatcher.invalidate()
      if (patch.schedule !== undefined) this.armSchedule()
      // Turning the feature on takes effect immediately rather than at the next check.
      if (patch.bili?.supervisor === true || enabled !== undefined) {
        try {
          await this.syncBili({ reason: 'settings' })
        } catch (error) {
          // The preference is already durable; a failing proxy reconciliation
          // must not make the panel report that the switch was not saved.
          this.logger?.warn?.(`model-sync: proxy sync after settings failed: ${messageOf(error)}`)
          this.addNotice('bili-sync-failed', `代理同步失败：${messageOf(error)}`, 'error')
          await this.store.save().catch(() => undefined)
        }
      }
      return this.view()
    } finally {
      this.busy = undefined
    }
  }
}
