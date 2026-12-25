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
 * Manual checks and tests never edit model configuration. Ordinary additions
 * stay on the configured route. Only an explicit adoption can create a route,
 * and its provenance must be verified before later changes or cleanup.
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
  adoptionFingerprint, adoptionURLs, safeAdoptionURL, OVERRIDE_FIELDS, buildAdoptedModelEntry, buildAdoptedProviderRow, deriveProviderId,
  findCompatSibling, hasMeaningfulValue, meaningfulFields, mergeAdoptCompat, nativeFieldValue,
  normalizeAdoptions, originOf, sameFieldValue, skipConflictingLimits, suggestionForCandidate, uniqueProviderId, overrideFieldLabel,
} from './adoption.js'
import { probeChatModel, publicProbeResult } from './adoption-probe.js'
import { commitAdoption, overrideRouteFingerprint, ownsProvider, PI_NS, providerRow } from './adoption-settings.js'
import { ProxyWatcher, proxyDisplay } from './proxy.js'
import { atPath, configuredProxyHosts, configuredTargets, describeSections, foreignProviderKeys, llmProviderNamespaces, syntheticSiblings } from './targets.js'
import { DEFAULT_SCHEDULE, Store } from './state.js'
import { displayCatalog, hiddenModels, updateVisibility } from './visibility.js'
import { describeVisibilityState, inspectCatalogFilter } from './catalog-visibility.js'
import { endpointFor } from './endpoints.js'
import { metadataFor } from './catalog/models-dev.js'
import {
  METADATA_FIELDS, entryFieldFor, firstInput, isLedgerObject, localFieldState, metadataFieldsFor, metadataView,
  normalizeInput, normalizeReasoningEfforts, ordinaryReminderSignatures, reviewHistory, reviewInput,
  reviewModels, safeLedgerKey, sharedCatalogApi, upstreamMatchesRoute, validFieldValue,
} from './catalog/model-metadata.js'
import { nativeCatalog } from './catalog/native.js'
import { checkLimits, previewAddition, reviewChange, reviewedField, verifyPreview } from './catalog/review-edits.js'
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
    this.initializeScheduleCursor()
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
    this.armSchedule()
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
  metadataSetField(provider, id, field, value, source, confidence, extra = {}, baseline) {
    const record = this.metadataRecord(provider, id)
    const previous = record.fields[field]
    const same = previous !== undefined && previous.source === source && isDeepStrictEqual(previous.value, value)
    record.fields[field] = { value, source, confidence, at: Date.now(), ...extra }
    if (source !== 'models.dev' && record.rejected?.[field] !== undefined) delete record.rejected[field]
    if (!same) this.metadataLog(provider, id,
      extra.external === true ? '设置中手动修改' : source === 'official' ? '官方来源更新' : '自动补全', {
        field,
        from: previous?.value ?? baseline,
        to: value,
        source,
      })
    return !same
  }

  lastScheduledAt() {
    const at = this.store.data.metadata?.lastScheduledAt
    return Number.isSafeInteger(at) && at > 0 ? at : null
  }

  metadataView(targets) {
    return { ...metadataView(targets, this.metadataState()), lastScheduledAt: this.lastScheduledAt() }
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

  /** A cached or newly listed address must cross the same trust boundary as
   * a temporary suggestion before being included in any browser response. */
  publicListingRows(target, rows) {
    const origin = originOf(target.configuredBaseURL ?? target.requestBaseURL ?? target.baseURL)
    return rows.map((row) => {
      if (row?.baseURL === undefined) return row
      const { baseURL, api, connectionKeys, ...rest } = row
      const safe = safeAdoptionURL(baseURL)
      return safe && origin && originOf(safe) === origin
        ? { ...rest, baseURL: safe, ...(PROTOCOLS.includes(api) ? { api } : {}) } : rest
    })
  }

  currentCheck(target, identity) {
    const check = this.store.data.checks?.[target.provider]
    return check?.routeIdentity === undefined || check.routeIdentity === (identity ?? this.listingRoute(target).identity) ? check : undefined
  }

  reviewModels(target, ids, nativeModels = [], sourceTarget) {
    const routeIdentity = this.listingRoute(target).identity
    const adoptions = this.store.data.adoptions
    const adopted = adoptions?.providers?.[target.provider]
    const sourceMatches = !adopted || Boolean(sourceTarget && (adopted.sourceIdentity
      ? adopted.sourceIdentity === this.listingRoute(sourceTarget).identity
      : adopted.apiKeyEnv === sourceTarget.apiEnv && Boolean(originOf(adopted.baseURL)) &&
        originOf(adopted.baseURL) === originOf(sourceTarget.baseURL)))
    return reviewModels(target, {
      routeIdentity, sourceMatches,
      allowAdopt: sourceMatches && this.canAdoptTarget(adopted ? sourceTarget : target),
      sourceInstalled: adopted && sourceTarget?.effectiveIds.includes(adopted.modelId),
      check: sourceMatches ? adopted ? this.currentCheck(sourceTarget) : this.currentCheck(target, routeIdentity) : undefined,
      records: this.store.data.metadata?.records?.[target.provider],
      gatewayOffline: Boolean(this.activeGatewayEntry(target)) && !this.gatewayHandle,
      modelsDevIndex: sourceMatches ? this.modelsDevIndex : undefined,
      nativeModels: sourceMatches ? nativeModels : [],
      overrides: adoptions?.overrides?.[target.provider],
      adopted,
    }, ids)
  }

  reviewView(targets, nativeByProvider = new Map()) {
    const byProvider = new Map(targets.map((target) => [target.provider, target]))
    const adopted = this.store.data.adoptions?.providers ?? {}
    const active = new Set(Object.entries(adopted)
      .filter(([provider, row]) => row.status === 'active' && byProvider.has(provider))
      .map(([, row]) => JSON.stringify([row.sourceProvider, row.modelId])))
    const models = targets.flatMap((target) => {
      const source = adopted[target.provider]?.sourceProvider ?? target.provider
      return this.reviewModels(target, undefined, nativeByProvider.get(source), byProvider.get(source))
        .filter((row) => row.installed || !active.has(JSON.stringify([row.provider, row.id])))
    })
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

  /** A host can accept a mutation while an effective layer suppresses it.
   * Verify changed leaves only: DSH can supply defaults for unrelated keys.
   */
  metadataCommitRevision(target, previous, submitted) {
    const section = this.settingsAdapter.section(target.settingsNs)
    const entries = atPath(section?.value, target.settingsPath)
    const live = new Map((Array.isArray(entries) ? entries : []).map((row) => [row?.id, row]))
    const before = new Map(previous.map((row) => [row?.id, row]))
    for (const row of submitted) {
      if (!row?.id) continue
      for (const field of metadataFieldsFor(target)) {
        const key = entryFieldFor(target, field)
        if (isDeepStrictEqual(row[key], before.get(row.id)?.[key])) continue
        const value = live.get(row.id)?.[key]
        // Removing a provisional input list on DeepSeek restores the schema's
        // text default. Accept that default only if the authored list actually
        // lost the key and the effective list has no other unexplained edits.
        if (target.adapter === 'deepseek' && field === 'input' && !Object.hasOwn(row, key) &&
            isDeepStrictEqual(value, ['text']) && isDeepStrictEqual(atPath(section?.user, target.settingsPath), submitted) &&
            this.sameModelEntries(submitted, entries, target.adapter)) continue
        if (!live.has(row.id) || !isDeepStrictEqual(validFieldValue(field, value), validFieldValue(field, row[key]))) {
          throw refuse('写入后模型配置与预览不一致，请刷新后核对。')
        }
      }
    }
    return section?.revision
  }

  async saveReview(options) {
    if (this.busy !== undefined || this.visibilityBusy) throw new BusyError()
    this.busy = 'metadata'
    try {
      if (!safeLedgerKey(options.provider) || !safeLedgerKey(options.id)) throw refuse('模型标识无效。', 400)
      const { targets } = await configuredTargets(this.ctx, options.provider)
      const target = targets.find((row) => row.provider === options.provider)
      const native = target?.adapter === 'pi-ai' ? await this.nativeCatalog(target.provider).catch(() => []) : []
      const model = target && this.reviewModels(target, [options.id], native)[0]
      verifyPreview(model, options)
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
        if (decision === 'keep') {
          const conflicts = model.issues.filter((row) => row.kind === 'conflict')
          const chosen = options.field ?? (conflicts.length === 1 ? conflicts[0].field : undefined)
          if (!conflicts.some((row) => row.field === chosen)) throw refuse('请指定要保留的字段。', 400)
          const change = reviewChange(target, model, chosen, { mode: 'keep' })
          changes.push(change)
          updated[change.key] = change.value
        }
      } else {
        if (decision !== undefined || !isLedgerObject(requested)) throw refuse('请输入要保存的模型信息。', 400)
        if (!model.canWrite) throw refuse('当前模型没有可写的配置条目。', 409)
        for (const [field, item] of Object.entries(requested)) {
          const change = reviewChange(target, model, field, item)
          updated[change.key] = change.value
          changes.push(change)
        }
        if (changes.length === 0) throw refuse('没有待保存的模型字段。', 400)
        checkLimits(target, model, updated, changes)
      }

      const settings = this.settingsAdapter.service()
      const metadataBefore = structuredClone(this.store.data.metadata)
      const historyBefore = this.store.data.reviewHistory
      const nextEntries = changes.length && !isDeepStrictEqual(current, updated) ? entries.map((row) => row === current ? updated : row) : undefined
      if (!nextEntries && this.settingsAdapter.section(target.settingsNs)?.revision !== target.revision) {
        throw refuse('配置已变化，请刷新后重新保存。', 409)
      }
      let committedRevision
      if (nextEntries) {
        this.assertUpstreamModelLayers(target)
        await this.snapshotMetadata(target, 'review')
        this.assertUpstreamModelLayers(target)
        try {
          await settings.mutate(target.settingsNs, [{ op: 'set', path: target.settingsPath, value: nextEntries }], target.revision)
        } catch (error) {
          if (isConflict(error)) throw refuse('配置已变化，请刷新后重新保存。', 409)
          throw error
        }
        committedRevision = this.metadataCommitRevision(target, entries, nextEntries)
      }
      try {
        const record = this.metadataRecord(model.provider, model.id)
        record.fields ??= {}
        record.reviewRevision = model.reviewRevision + 1
        if (decision === 'ignore') {
          const signatures = ordinaryReminderSignatures(model)
          record.reviewDecision = { action: 'ignore', routeIdentity: this.listingRoute(target).identity, signatures }
        }
        if (decision) {
          this.addReviewHistory([{ at: Date.now(), type: 'decision', provider: model.provider, model: model.id,
            title: decision === 'keep' ? '保留当前配置' : '忽略本次提醒' }])
        }
        for (const change of changes) {
          const { field, value, source, mode } = change
          record.fields[field] = reviewedField(change, model.fields[field], this.listingRoute(target).identity)
          if (field === 'input') delete record.reviewInput
          if (field === 'name') record.name = value
          if (record.rejected?.[field] !== undefined) delete record.rejected[field]
          this.metadataLog(model.provider, model.id, mode === 'keep' ? '保留当前字段' : '保存模型配置',
            { field, from: change.from, to: value, source, mode })
        }
        await this.store.save()
      } catch (error) {
        this.store.data.metadata = metadataBefore
        this.store.data.reviewHistory = historyBefore
        if (nextEntries) await this.rollbackMetadataWrite(target, entries, nextEntries, committedRevision)
        throw error
      }
      if (nextEntries) await this.notifyMetadataChanged(target.provider)
      return this.view()
    } finally {
      this.busy = undefined
    }
  }

  async notifyMetadataChanged(provider) {
    try {
      await this.onVisibilityChanged?.([provider])
    } catch (error) {
      this.logger?.warn?.(`model-sync: catalog refresh event failed: ${messageOf(error)}`)
    }
  }

  /** Fixed labels only. Never echo a rejected value, URL or upstream error
   * in a provider-level summary or the history ledger. */
  countUpstreamSkip(totals, kind, count = 1) {
    if (!totals || count <= 0) return
    totals.skipped = (totals.skipped ?? 0) + count
    const reason = { route: '调用路径或协议不匹配', limits: '容量限制冲突' }[kind] ?? '字段格式不受支持'
    if (totals.skipReasons) totals.skipReasons.set(reason, (totals.skipReasons.get(reason) ?? 0) + count)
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
  async autoFillMetadata(target, totals, { officialOnly = false, signal = this.lifetime.signal } = {}) {
    signal.throwIfAborted()
    if (!Array.isArray(target.modelEntries) || target.modelEntries.length === 0) return 0
    if (target.provider === 'deepseek-account' && target.settingsPath.length === 1) return 0
    if (this.store.data.adoptions?.providers?.[target.provider]) return 0
    const identity = this.listingRoute(target).identity
    const check = this.currentCheck(target, identity)
    // A failed check inherits the previous catalog so the panel can keep
    // rendering it. Those rows are useful history, but they are not a fresh
    // official answer and must not overwrite a field during this run.
    const officialTrusted = check?.status === 'ok'
    if (officialOnly && (!officialTrusted || check.complete !== true || check.routeIdentity !== identity)) return 0
    if (officialOnly) this.assertUpstreamModelLayers(target)
    const live = new Map((target.effectiveModels ?? []).map((row) => [row.id, row]))
    const catalog = new Map((check?.catalog ?? []).map((model) => [model.id, model]))
    // The installed pi-ai catalog is a local source. It is read even
    // when the provider listing failed, because it can still describe a model's
    // input capability without any network answer. Its fingerprint is recorded
    // in the ledger: a later host upgrade that no longer lists an id turns that
    // id's `host`-sourced fields stale instead of leaving them looking official.
    let nativeById = new Map()
    let nativeFingerprint
    let sharedApi
    /** @type {any} */
    let previousProvenance
    if (target.adapter !== 'deepseek') {
      try {
        const installed = (await this.nativeCatalog(target.provider)) ?? []
        nativeById = new Map(installed.map((model) => [model.id, model]))
        nativeFingerprint = catalogFingerprint(installed)
        sharedApi = sharedCatalogApi(installed)
        const ledgerMetadata = this.metadataState()
        const provenance = ledgerMetadata.catalogProvenance ?? (ledgerMetadata.catalogProvenance = {})
        // Keep the previous fingerprint: staleness is a *change* of the
        // installed catalog, not "this provider has no installed catalog".
        previousProvenance = provenance[target.provider]
        provenance[target.provider] = {
          fingerprint: nativeFingerprint,
          protocolCount: new Set(installed.map((model) => model.api).filter(Boolean)).size,
          count: installed.length,
          at: Date.now(),
        }
      } catch {
        nativeById = new Map()
      }
    }
    signal.throwIfAborted()
    const staged = []
    const metas = []
    let changed = false
    const entries = target.modelEntries.map((entry) => {
      if (entry === null || typeof entry !== 'object') return entry
      const id = String(entry.id ?? '')
      if (id.length === 0 || !safeLedgerKey(id)) return entry
      const official = officialTrusted ? catalog.get(id) : undefined
      const native = nativeById.get(id)
      const facts = official && check.reviewFacts?.[id]
      if (officialOnly && (!official || !live.has(id))) return entry
      const compatible = !officialOnly || upstreamMatchesRoute(official, target, {
        native, effective: live.get(id), listingProtocol: check.protocol, sharedApi,
      })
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
      const fallback = officialOnly || this.modelsDevIndex === undefined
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
        const current = validFieldValue(field, entry[fieldKey])
        const previous = record?.fields?.[field]
        // An upstream-only batch may consult the installed catalog for safety
        // constraints, never for a missing update. catalog.input can be
        // synthetic, so only the captured provider evidence is eligible.
        const upstreamRaw = officialOnly ? field === 'name' ? official.name : facts?.[field]
          : field === 'input'
            ? check?.reviewFacts === undefined ? firstInput(official?.input, official?.inputModalities)
              : previous?.mode === 'follow' ? reviewInput(facts?.input) : normalizeInput(facts?.input)
            : facts?.[field] ?? official?.[field]
        const officialValue = validFieldValue(field, officialOnly ? upstreamRaw : clamp(field, upstreamRaw))
        if (officialOnly && (officialValue === undefined || (field === 'name' && officialValue === id))) {
          if (officialValue === undefined && field !== 'input' && official[field] != null) this.countUpstreamSkip(totals, 'unsupported')
          continue
        }
        if (!compatible) {
          if (!isDeepStrictEqual(officialValue, current)) this.countUpstreamSkip(totals, 'route')
          continue
        }
        const ownership = localFieldState({ value: current, ledger: previous, identity, explicit: true })
        if (ownership.locked) {
          if (officialOnly) {
            if (totals && !isDeepStrictEqual(officialValue, current)) totals.locked++
            continue
          }
          // External changes include values entered before first sync and
          // deletions since a previous write. Never restore a removed field.
          if (ownership.external && !ownership.matches && current !== undefined) {
            writes.push({ field, value: current, source: 'user', confidence: 'high', external: true, adopt: true })
          }
          continue
        }
        // Never replace a malformed user value or silently lower an official
        // value to the route limit. Each field succeeds or is reported skipped.
        if (current === undefined && entry[fieldKey] != null &&
            !(Array.isArray(entry[fieldKey]) && entry[fieldKey].length === 0) && entry[fieldKey] !== '') {
          if (officialOnly) this.countUpstreamSkip(totals, 'unsupported')
          continue
        }
        if (officialOnly && field === 'maxTokens' && target.adapter === 'deepseek' &&
            target.modelMaxTokens > 0 && officialValue > target.modelMaxTokens) {
          this.countUpstreamSkip(totals, 'limits')
          continue
        }
        const hostRaw = field === 'input' ? firstInput(native?.input, native?.inputModalities) : native?.[field]
        const hostValue = validFieldValue(field, clamp(field, hostRaw))
        const fallbackValue = validFieldValue(field, clamp(field, fallback?.[field]))
        let source, nextValue
        if (officialValue !== undefined && !(field === 'name' && officialValue === id)) {
          source = 'official'
          nextValue = officialValue
        } else if (!officialOnly && field !== 'name' && previous?.source !== 'official') {
          // Missing evidence is not a downgrade signal for a stronger source.
          if (hostValue !== undefined) {
            source = 'host'
            nextValue = hostValue
          } else if (fallbackValue !== undefined && previous?.source !== 'host' &&
              record?.rejected?.[field] === undefined && this.modelsDevInfo?.stale !== true) {
            source = 'models.dev'
            nextValue = fallbackValue
          }
        }
        if (nextValue === undefined) continue
        const promote = isDeepStrictEqual(nextValue, current)
        if (promote && previous?.source === source) continue
        writes.push({ field, value: nextValue, source, confidence: source === 'official' ? 'high' : 'medium', promote, from: current })
        if (!promote) next[fieldKey] = nextValue
      }
      const effective = live.get(id)
      const context = next.contextWindow ?? native?.contextWindow ?? effective?.context?.contextWindow ?? target.defaultContextWindow
      const output = next.maxTokens ?? native?.maxTokens ?? effective?.defaultMaxTokens ?? target.defaultMaxTokens
      if (context > 0 && output > context) {
        // A protected limit can make its counterpart invalid. Preserve both
        // while still accepting an independent display-name update.
        for (let index = writes.length - 1; index >= 0; index -= 1) {
          const write = writes[index]
          if (write.adopt || write.promote || !['contextWindow', 'maxTokens'].includes(write.field)) continue
          if (Object.hasOwn(entry, write.field)) next[write.field] = entry[write.field]
          else delete next[write.field]
          writes.splice(index, 1)
          if (officialOnly) this.countUpstreamSkip(totals, 'limits')
        }
      }
      if (!isDeepStrictEqual(next, entry)) changed = true
      if (writes.length === 0 && (officialOnly || record === undefined)) return entry
      if (writes.length > 0 || record !== undefined) {
        metas.push({
          id,
          name: next.name ?? id,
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
          { routeIdentity: identity, ...(item.external ? { external: true, reviewPinned: true, mode: 'manual' } : { mode: 'follow' }) }, item.from)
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
      if (officialOnly && this.settingsAdapter.revisionOf(target.settingsNs) !== target.revision) {
        throw refuse('配置已变化，已跳过当前供应商')
      }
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
    signal.throwIfAborted()
    if (officialOnly) this.assertUpstreamModelLayers(target)
    if (officialOnly && check !== this.currentCheck(target)) throw refuse('上游证据已变化，已跳过当前供应商')
    try {
      await settings.mutate(target.settingsNs, [{
        op: 'set',
        path: [...target.settingsPath],
        value: entries,
      }], target.revision)
    } catch (error) {
      if (isConflict(error)) {
        if (officialOnly) throw refuse('配置已变化，已跳过当前供应商')
        const metadata = this.metadataState()
        metadata.logs.push({ at: Date.now(), provider: target.provider, modelId: '*', message: '并发修改导致自动补全跳过' })
        if (metadata.logs.length > 300) metadata.logs.splice(0, metadata.logs.length - 300)
        await this.store.save().catch(() => undefined)
        return 0
      }
      throw error
    }
    const committedRevision = this.metadataCommitRevision(target, before, entries)
    try {
      await commit()
      countCommitted()
      await this.notifyMetadataChanged(target.provider)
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

  /** A manual check can replace summary and lastSync. Persist the scheduled
   * cursor separately so neither manual path consumes a pending daily run. */
  initializeScheduleCursor(now = Date.now()) {
    const { schedule, scheduleCursor, summary, metadata } = this.store.data
    if (schedule?.enabled !== true) return
    if (scheduleCursor?.hour === schedule.hour && Number.isSafeInteger(scheduleCursor.after) &&
        scheduleCursor.after > 0 && scheduleCursor.after <= now) return
    // Older profiles never recorded enablement. Only an actual prior scheduled
    // run is evidence of a missed slot. Otherwise wait for the next wall hour.
    const previous = [summary, metadata?.lastSync].filter((row) => row?.reason === 'schedule' &&
      Number.isSafeInteger(row.at) && row.at > 0 && row.at <= now)
    const after = previous.length ? Math.max(...previous.map((row) => row.at)) : now
    this.store.data.scheduleCursor = { hour: schedule.hour, after }
  }

  /** Resolve a local wall-clock hour on each calendar day, including DST. */
  scheduledSlot(nowMs, next) {
    const schedule = this.store.data.schedule ?? DEFAULT_SCHEDULE
    if (schedule.enabled !== true) return undefined
    const hour = Number.isInteger(schedule.hour) ? schedule.hour : DEFAULT_SCHEDULE.hour
    const at = new Date(nowMs)
    at.setHours(hour, 0, 0, 0)
    if (next ? at.getTime() <= nowMs : at.getTime() > nowMs) {
      at.setDate(at.getDate() + (next ? 1 : -1))
      at.setHours(hour, 0, 0, 0)
    }
    return at.getTime()
  }

  nextScheduledAt(nowMs = Date.now()) {
    return this.scheduledSlot(nowMs, true)
  }

  dueScheduledAt(nowMs = Date.now()) {
    const slot = this.scheduledSlot(nowMs, false)
    const cursor = this.store.data.scheduleCursor
    return slot !== undefined && cursor?.hour === this.store.data.schedule.hour && cursor.after < slot ? slot : undefined
  }

  /** A single catch-up covers any number of missed days. Busy operations
   * defer the claim. Failed directory requests never loop on every restart. */
  armSchedule(retry = false) {
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    if (this.disposed) return
    const now = Date.now()
    const next = this.nextScheduledAt(now)
    if (next === undefined) return
    const delay = this.dueScheduledAt(now) === undefined ? next - now : retry ? 60_000 : 1_500
    const timer = setTimeout(async () => {
      if (this.disposed || this.timer !== timer) return
      let defer = false
      try {
        const slot = this.dueScheduledAt()
        if (slot !== undefined) await this.#startCheck({ reason: 'schedule', applyUpdates: true, slot })
      } catch (error) {
        defer = true
        if (!(error instanceof BusyError) && !this.disposed) this.logger?.warn?.(`model-sync: scheduled check failed: ${messageOf(error)}`)
      } finally {
        if (this.timer === timer && !this.disposed) this.armSchedule(defer)
      }
    }, Math.min(delay, 2_147_483_000))
    timer.unref?.()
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
    // Diagnostics may refresh the reference cache. They never write models.
    const library = { updated: 0, fields: { updated: 0, promoted: 0, adopted: 0 }, providers: routes.targets.length }
    try {
      await this.refreshModelsDev({ force: !offline, offline })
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
        packageName: 'dsh-model-sync-plugin',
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
      ? `已检查 ${library.providers} 个供应商，未修改模型配置。models.dev ${syncedAt}${info?.stale === true ? '，缓存' : ''}`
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
    if (this.visibilityBusy || ['apply', 'apply-upstream', 'adopt', 'override', 'schedule', 'metadata'].includes(this.busy)) throw new BusyError()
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
    // Validate the same final state persistVisibility will commit. A batch can
    // reveal the replacement while hiding the only currently visible model.
    const hidden = new Set(updateVisibility(this.store.data, changes).map((pair) => JSON.stringify(pair)))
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
    const autoHidden = []
    for (const { provider, id } of changes) {
      const record = this.store.data.adoptions?.providers?.[provider]
      if (record?.modelId === id && record.autoHidden === true) {
        record.autoHidden = false
        autoHidden.push(record)
      }
    }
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
      for (const record of autoHidden) record.autoHidden = true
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
      // The selection tab must display the name in use, not an unapproved suggestion.
      const entries = new Map((target.effectiveModels ?? []).map((model) => [model.id, model]))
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
          if (suggestion !== undefined) {
            const { compat, ...preview } = suggestion
            adoptionCandidates.push({ id: model.id, ...preview, blocked: model.blocked })
          }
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
        baseURL: safeAdoptionURL(target.baseURL),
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
        allowProbe: this.canProbeTarget(target, nativeModels),
        allowAdopt: this.canAdoptTarget(target), revision: target.revision,
        adoptionURLs: this.canAdoptTarget(target) ? adoptionURLs(target, nativeModels) : undefined,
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
            added: this.publicListingRows(target, check.added ?? []),
            catalog: this.publicListingRows(target, check.catalog ?? []),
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
      review: this.reviewView(targets, nativeByProvider),
      snapshots: (await this.store.snapshots()).slice(0, 8).map((row) => row.name),
    }
  }

  /** Public, read-only summary of temporary adoptions for the panel. */
  adoptionView() {
    const adoptions = normalizeAdoptions(this.store.data.adoptions)
    return {
      providers: Object.values(adoptions.providers).map((row) => ({
        provider: row.provider, sourceProvider: row.sourceProvider, modelId: row.modelId,
        api: row.api, baseURL: row.baseURL, compatSource: row.compatSource, fields: row.fields,
        status: row.status, createdAt: row.createdAt, updatedAt: row.updatedAt,
        supersededAt: row.supersededAt, manual: row.manual, decisions: row.decisions,
      })),
      overrides: Object.entries(adoptions.overrides).flatMap(([provider, models]) =>
        Object.entries(models).flatMap(([modelId, record]) =>
          Object.entries(record.fields ?? {}).map(([field, { routeIdentity, profileFingerprint, ...entry }]) => ({
            provider, modelId, field, ...entry,
          })))),
    }
  }

  /** Discovery is read-only even if a caller supplies a forged reason or
   * arbitrary properties. Only the two explicit writer methods opt in. */
  async check({ provider, reason, evidenceOnly, signal } = {}) {
    return this.#startCheck({ provider, reason: reason === 'boot' ? 'boot' : 'manual', evidenceOnly, signal })
  }

  async applyUpstream({ signal } = {}) {
    return this.#startCheck({ reason: 'apply-upstream', applyUpdates: true, signal })
  }

  async runScheduledCheck({ provider, signal } = {}) {
    return this.#startCheck({ provider, reason: 'schedule', applyUpdates: true, signal })
  }

  async #startCheck(options) {
    this.lifetime.signal.throwIfAborted()
    if (this.busy !== undefined || (options.applyUpdates && this.visibilityBusy)) throw new BusyError()
    const signal = options.signal ? AbortSignal.any([options.signal, this.lifetime.signal]) : this.lifetime.signal
    this.busy = options.reason
    this.checkRun = this.#runCheck({ ...options, signal }).finally(() => {
      this.checkRun = undefined
      this.busy = undefined
    })
    return this.checkRun
  }

  async #runCheck(options) {
    const signal = options.signal ?? this.lifetime.signal
    signal.throwIfAborted()
    if (options.slot !== undefined) {
      // Claim before starting network I/O or a settings mutation. A failed
      // ledger write aborts this run and cannot authorize a model update.
      const previous = this.store.data.scheduleCursor
      this.store.data.scheduleCursor = { hour: this.store.data.schedule.hour, after: options.slot }
      try {
        await this.store.save()
      } catch (error) {
        this.store.data.scheduleCursor = previous
        throw error
      }
      signal.throwIfAborted()
    }
    const { targets: allTargets, problems } = await configuredTargets(this.ctx, options.provider)
    // Plugin-derived temporary providers share the source route's upstream
    // catalog; checking them would propose the entire upstream list as missing.
    const adoptedProviderIds = new Set(Object.keys(normalizeAdoptions(this.store.data.adoptions).providers))
    const targets = allTargets.filter(({ provider }) => !adoptedProviderIds.has(provider))
    signal.throwIfAborted()
    const selected = options.evidenceOnly ? targets.filter(({ provider }) => needsReviewFacts(this.store.data.checks?.[provider])) : targets
    const unreadable = (problems ?? []).filter(({ provider }) => !adoptedProviderIds.has(provider))
    if (selected.length === 0 && (options.evidenceOnly || !unreadable.length)) {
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

    // A regular check also refreshes the optional comparison column. Neither
    // writer consults that service or uses its cached values to fill gaps.
    if (!options.evidenceOnly && !options.applyUpdates) await this.refreshModelsDev({ force: true, signal }).catch(() => undefined)
    signal.throwIfAborted()
    const results = []
    const evidence = new Map()
    for (const target of selected) {
      signal.throwIfAborted()
      results.push(await this.checkOne(target, { signal }))
      evidence.set(target.provider, this.store.data.checks?.[target.provider])
    }
    for (const { provider } of unreadable) {
      results.push({ at: Date.now(), provider, status: 'error', error: '无法读取已配置的模型清单' })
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

    const fields = { updated: 0, promoted: 0, adopted: 0, locked: 0, skipped: 0 }
    const incomplete = []
    const details = []
    const finish = (provider, counts, reason) => {
      if (reason) incomplete.push({ provider, reason })
      if (!options.applyUpdates) return
      const { updated, locked, skipped } = counts
      const status = reason ? 'error' : 'ok'
      const skipReasons = Array.from(counts.skipReasons ?? [], ([reason, count]) => ({ reason, count }))
      details.push({ provider, status, updated, locked, skipped, skipReasons, ...(reason ? { reason } : {}) })
      const label = options.reason === 'schedule' ? '定时应用上游更新' : '应用上游更新'
      this.addReviewHistory([{
        at: Date.now(), provider, type: 'upstream', status,
        title: `${label} · 更新 ${updated} 项，保留 ${locked} 项人工设置，跳过 ${skipped} 项${reason ? ' · ' + reason : ''}`,
      }])
    }
    for (const { provider } of unreadable) finish(provider, fields, '无法读取已配置的模型清单')
    for (const [index, target] of selected.entries()) {
      signal.throwIfAborted()
      const provider = target.provider
      const result = results[index]
      const current = { updated: 0, promoted: 0, adopted: 0, locked: 0, skipped: 0, skipReasons: new Map() }
      let failure
      try {
        // Each successful write advances the revision for every provider
        // sharing that namespace. Always read the next one again.
        const fresh = await this.freshTarget(provider, target.settingsNs)
        const identity = this.listingRoute(fresh).identity
        if (identity !== this.listingRoute(target).identity) throw refuse('检查期间路由已变化，请重新检查')
        signal.throwIfAborted()
        const check = this.currentCheck(fresh, identity)
        if (options.applyUpdates) {
          if (result.status !== 'ok') throw refuse(result.status === 'no-endpoint' ? '缺少目录端点' : '上游目录检查失败')
          if (result.complete !== true || check?.complete !== true) throw refuse('上游目录未读全')
          if (!check || check !== evidence.get(provider) || check.status !== 'ok' ||
              check.routeIdentity !== identity || check.at !== result.at) throw refuse('本次目录证据已变化')
          if (check.duplicateIds || new Set(check.catalog.map(({ id }) => id)).size !== check.catalog.length) throw refuse('上游目录包含重复模型 ID')
          if (new Set(fresh.effectiveIds).size !== fresh.effectiveIds.length) throw refuse('本机目录包含重复模型 ID')
          if (this.activeGatewayEntry(fresh)) throw refuse('网关托管中，无法核实模型原始调用路径，已跳过自动写入')
        }
        this.refreshReviewIgnores(fresh)
        if (options.applyUpdates) {
          const policy = { officialOnly: true, signal }
          if (fresh.explicitModels) await this.autoFillMetadata(fresh, current, policy)
          else await this.syncInheritedMetadata(fresh, current, policy)
          signal.throwIfAborted()
          await this.syncAdoptedMetadata(this.store.data.adoptions?.providers ?? {}, fresh, current, policy)
        }
      } catch (error) {
        signal.throwIfAborted()
        failure = error?.safe ? error.publicMessage : classifyHostError(error)?.publicMessage ?? '配置更新失败，请刷新后核对'
        this.logger?.warn?.(`model-sync: metadata refresh for ${provider} skipped: ${failure}`)
      }
      for (const key of Object.keys(fields)) fields[key] += current[key]
      finish(provider, current, failure)
    }
    signal.throwIfAborted()
    const info = options.applyUpdates ? undefined : this.modelsDevInfo
    this.metadataState().lastSync = {
      at: Date.now(),
      reason: options.reason ?? 'manual',
      source: options.applyUpdates ? 'upstream' : 'check',
      providers: results.length,
      ...(options.applyUpdates ? { details, locked: fields.locked, skipped: fields.skipped } : {}),
      incomplete,
      updated: fields.updated,
      fields,
      fetchedAt: info?.fetchedAt,
      stale: info?.stale === true,
      error: info?.error,
    }

    // Manual reads and self-checks replace lastSync. Keep the time of the
    // last finished scheduled run so an already-open panel can detect it.
    if (options.applyUpdates && options.reason === 'schedule') {
      this.metadataState().lastScheduledAt = this.metadataState().lastSync.at
    }
    const additions = results.reduce((total, row) => total + (row.status === 'ok' ? (row.added?.length ?? 0) : 0), 0)
    this.store.data.summary = {
      at: Date.now(),
      reason: options.reason ?? 'manual',
      providers: results.length,
      ok: results.filter((row) => row.status === 'ok').length,
      additions,
    }
    // This operation edits metadata only. Reconciliation can retire aliases
    // or change visibility, so it is deliberately outside both writers.
    await this.store.save()
    const reported = options.applyUpdates
      ? results.map(({ provider, at, status, complete, upstreamCount }) => ({ provider, at, status, complete, upstreamCount }))
      : results
    return { results: reported, summary: this.store.data.summary, sync: this.store.data.metadata?.lastSync }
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
      if (listed.duplicateIds) record.duplicateIds = true
      record.reviewFacts = Object.fromEntries(listed.models.filter(({ id }) => safeLedgerKey(id)).flatMap((model) => {
        const value = {
          contextWindow: validFieldValue('contextWindow', model.contextWindow),
          maxTokens: validFieldValue('maxTokens', model.maxTokens),
          // A default for new DeepSeek entries is not an upstream declaration.
          input: model.inputDefaulted ? undefined : reviewInput(model.input ?? model.inputModalities),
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
    result.added = this.publicListingRows(target, result.added)
    if (result.catalog) result.catalog = this.publicListingRows(target, result.catalog)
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
    if (model.connectionRejected) return '上游模型的调用地址或协议无法核对'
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
      if (this.store.data.adoptions?.providers?.[target.provider]) throw refuse('请通过临时接入更新该模型。')
      if (target.provider === 'deepseek-account' && target.settingsPath.length === 1) {
        throw refuse('DeepSeek Account 的模型清单由账号目录提供，可以在模型选择中调整下拉框选项。')
      }
      const check = this.currentCheck(target)
      const addsRequested = !membership || options.ids.length > 0
      if (addsRequested && check?.status !== 'ok') {
        throw refuse(membership ? '请先检查供应商的上游目录，再保存新增模型。' : 'check this provider before applying', 409)
      }
      if (target.hasModelOverrides) {
        throw refuse('this provider sets "modelOverrides", which cannot be combined with a model list; edit it in Settings → Models instead', 409)
      }
      if (pickerChanges?.some(({ id }) => !target.effectiveIds.includes(id) || removals.has(id))) {
        throw refuse('模型清单已变化，请刷新后重新保存。')
      }
      const known = new Map((check?.added ?? []).map((model) => [model.id, model]))
      let preview
      if (options.fingerprint !== undefined || options.changes !== undefined) {
        if (!validIds(options.ids) || options.ids.length !== 1 || membership || pickerChanges?.length) {
          throw refuse('一次预览只能接入一个模型。', 400)
        }
        const id = options.ids[0]
        const native = target.adapter === 'pi-ai' ? await this.nativeCatalog(target.provider).catch(() => []) : []
        const model = this.reviewModels(target, [id], native)[0]
        preview = previewAddition(target, model, options)
        known.set(id, { ...known.get(id), ...preview.entry })
      }
      const requested = Array.isArray(options.ids) ? options.ids.map(String) : [...known.keys()]
      /** @type {string[]} */
      let wanted = requested.filter((id) => known.has(id))
      if (wanted.some((id) => known.get(id)?.connectionRejected)) throw refuse('上游模型的调用地址或协议无法核对，未接入。')
      /** Additions the preflight dropped; reported in the panel's message area. */
      let skipped = []
      if (wanted.length === 0 && removals.size === 0) throw refuse('nothing to add: run a check first, or pick models the last check reported', 409)
      if (removeRequested || options.showInPicker !== undefined || preview) {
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
          if (preview && (fresh.revision !== target.revision ||
              this.listingRoute(fresh).identity !== this.listingRoute(target).identity)) {
            throw refuse('供应商配置已变化，请重新预览。')
          }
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
            const name = validFieldValue('name', model?.name)
            const named = name && name !== id ? { name } : {}
            return { id, ...extra, ...named, ...preview?.entry }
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
      const pickerUnverified = (pickerChanges !== undefined || preview !== undefined) &&
        (!after || [...written, ...(pickerChanges ?? []).map(({ id }) => id)].some((id) => !after.effectiveIds.includes(id)))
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

      if (preview) this.metadataCommitRevision(target, previous ?? [], submitted.value.filter((row) => written.includes(row.id)))
      const previousCheck = check && { ...check }
      const previousRoute = routed && { ...routed }
      const previousGatewayRoutes = this.gatewayRoutesCache
      const historyBefore = this.store.data.reviewHistory
      const metadataBefore = structuredClone(this.store.data.metadata)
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
          ...written.map((model) => ({ at: Date.now(), provider: options.provider, model, type: 'model', title: '添加到模型配置' })),
          ...removed.map((model) => ({ at: Date.now(), provider: options.provider, model, type: 'model', title: '从模型配置移除' })),
        ])
        const changes = (pickerChanges ?? []).map((row) => ({ ...row, provider: options.provider }))
        changes.push(...written.map((id) => ({ provider: options.provider, id, visible: options.showInPicker === true })))
        // Persist provenance, membership and visibility in the same ledger write.
        this.recordAddedMetadata(target, written, known, submitted.value, preview)
        if (changes.length === 0) {
          await this.store.save()
          hidden = this.visibility()
        } else {
          hidden = await this.persistVisibility(changes)
        }
        return { provider: options.provider, written, ...(membership ? { removed } : {}), snapshot, hidden, ...(skipped.length > 0 ? { skipped } : {}) }
      } catch (error) {
        this.store.data.metadata = metadataBefore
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
  recordAddedMetadata(target, ids, known, written, preview) {
    const routeIdentity = this.listingRoute(target).identity
    const entries = new Map(written.map((entry) => [entry?.id, entry]))
    for (const id of ids) {
      if (!safeLedgerKey(id)) continue
      const model = known.get(id)
      const entry = entries.get(id)
      const fallback = this.modelsDevIndex && metadataFor(this.modelsDevIndex, target.provider, id)
      const record = this.metadataRecord(target.provider, id)
      // An earlier model with the same ID may have been removed. Its old
      // locks and confirmations cannot describe newly submitted values.
      record.fields = {}
      delete record.reviewDecision
      delete record.reviewInput
      delete record.rejected
      record.reviewRevision = (record.reviewRevision ?? 0) + 1
      record.name = entry?.name ?? id
      if (fallback?.family !== undefined) record.family = fallback.family
      if (fallback?.modality !== undefined) record.modality = fallback.modality
      if (fallback?.canonical !== undefined) record.canonical = fallback.canonical
      if (model?.createdAt !== undefined) record.upstreamCreatedAt = model.createdAt
      record.firstSeenAt ??= Date.now()
      for (const field of metadataFieldsFor(target)) {
        const key = entryFieldFor(target, field)
        const value = validFieldValue(field, entry?.[key])
        if (value === undefined) continue
        const change = preview?.changes.find((item) => item.field === field)
        if (change) {
          record.fields[field] = reviewedField(change, preview.model.fields[field], routeIdentity)
          this.metadataLog(target.provider, id, '保存模型配置', { field, to: value, source: change.source, mode: change.mode })
        } else {
          const declared = field === 'input' ? firstInput(model?.input, model?.inputModalities) : model?.[field]
          const source = declared !== undefined ? 'official' : fallback?.[field] !== undefined ? 'models.dev' : 'host'
          this.metadataSetField(target.provider, id, field, value, source, source === 'official' ? 'high' : 'medium',
            { routeIdentity, mode: 'follow' })
        }
      }
      record.pending = Object.values(record.fields).some((row) => row.source !== 'official')
    }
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
      if (this.store.data.adoptions?.providers?.[target.provider]) throw refuse('请通过临时接入更新该模型。')
      const native = target.adapter === 'pi-ai' ? await this.nativeCatalog(target.provider).catch(() => []) : []
      const model = this.reviewModels(target, [id], native)[0]
      if (!model?.canWrite) throw refuse('当前模型没有可写的配置条目。')
      const change = reviewChange(target, model, field, { mode: 'manual', value: options.value })
      const { value } = change
      checkLimits(target, model, { ...target.modelEntries[index], [field]: value }, [change])
      const fieldKey = entryFieldFor(target, field)
      const entries = target.modelEntries.map((entry, position) =>
        position === index ? { ...entry, [fieldKey]: value } : entry)
      const settings = this.settingsAdapter.service()
      const undoLedger = checkpointMetadataEdit(this.metadataState(), target.provider, id)
      this.assertUpstreamModelLayers(target)
      await this.snapshotMetadata(target, 'metadata-update')
      this.assertUpstreamModelLayers(target)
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
      const committedRevision = this.metadataCommitRevision(target, target.modelEntries, entries)
      try {
        const record = this.metadataRecord(target.provider, id)
        record.fields[field] = reviewedField(change, model.fields[field], this.listingRoute(target).identity)
        record.reviewRevision = (record.reviewRevision ?? 0) + 1
        if (field === 'input') delete record.reviewInput
        if (field === 'name') record.name = value
        if (record.rejected?.[field] !== undefined) delete record.rejected[field]
        record.pending = Object.values(record.fields).some((row) => row.source !== 'official')
        this.metadataLog(target.provider, id, '手动修改', { field, to: value })
        await this.store.save()
      } catch (error) {
        undoLedger()
        await this.rollbackMetadataWrite(target, target.modelEntries, entries, committedRevision)
        throw error
      }
      await this.notifyMetadataChanged(target.provider)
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
      if (this.store.data.adoptions?.providers?.[target.provider]) throw refuse('请通过临时接入更新该模型。')
      if (!Array.isArray(target.modelEntries)) {
        throw refuse('该供应商使用继承目录，没有可撤销的显式模型字段。', 409)
      }
      const id = String(options.id ?? '')
      if (!safeLedgerKey(target.provider) || !safeLedgerKey(id)) throw refuse('模型标识包含不支持的保留字符。', 400)
      if (options.fingerprint !== undefined || options.revision !== undefined ||
          options.routeKey !== undefined || options.reviewRevision !== undefined) {
        const native = target.adapter === 'pi-ai' ? await this.nativeCatalog(target.provider).catch(() => []) : []
        verifyPreview(this.reviewModels(target, [id], native)[0], options)
      }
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
        if (row?.source !== 'models.dev' || row.reviewPinned === true ||
            (row.routeIdentity && row.routeIdentity !== this.listingRoute(target).identity)) continue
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
        record.reviewRevision = (record.reviewRevision ?? 0) + 1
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
      this.assertUpstreamModelLayers(target)
      await this.snapshotMetadata(target, 'metadata-revert')
      this.assertUpstreamModelLayers(target)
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
      const committedRevision = this.metadataCommitRevision(target, target.modelEntries, entries)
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
      await this.notifyMetadataChanged(target.provider)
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
    // RC4 materializes schema defaults only in the effective layer. Require an
    // exact match in the authored layer and independently check the whole
    // effective list. Older descriptors without a user layer still need an
    // exact effective match; defaults alone cannot establish ownership.
    const effective = atPath(live?.value, target.settingsPath)
    const authored = live?.user === undefined ? effective : atPath(live.user, target.settingsPath)
    // A second mutation may have completed before the first read-back.
    const crossedRevision = target.revision !== undefined && (revision < target.revision || revision > target.revision + 1)
    if (!Number.isSafeInteger(revision) || revision < 0 || live?.revision !== revision ||
        crossedRevision || !Array.isArray(written) || !isDeepStrictEqual(authored, written) ||
        (live.user !== undefined && !this.sameModelEntries(written, effective, target.adapter))) {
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
      if (this.store.data.adoptions?.providers?.[target.provider]) throw refuse('请通过临时接入清理该模型。')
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
      if (this.store.data.adoptions?.providers?.[target.provider]) throw refuse('请通过临时接入清理该模型。')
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
      if (model?.inputModalities !== undefined && model.blocked === undefined) {
        const { contextWindow, maxTokens, inputModalities, systemPromptUpdate, toolUpdate, description } = model
        map.set(id, {
          inputModalities,
          ...(contextWindow === undefined ? {} : { contextWindow }),
          ...(maxTokens === undefined ? {} : { maxTokens: Math.min(maxTokens, target.modelMaxTokens) }),
          ...(systemPromptUpdate === undefined ? {} : { systemPromptUpdate }),
          ...(toolUpdate === undefined ? {} : { toolUpdate }),
          ...(description === undefined ? {} : { description }),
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
   * a parent this generic writer must never create.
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


  canProbeTarget(target, nativeModels = []) {
    return target?.adapter === 'pi-ai' && target.settingsNs === PI_NS &&
      !this.activeGatewayEntry(target) && Boolean(originOf(target.baseURL)) &&
      (PROTOCOLS.includes(target.api) || nativeModels.some((row) => PROTOCOLS.includes(row?.api)) ||
        PROTOCOLS.includes(this.currentCheck(target)?.protocol))
  }

  canAdoptTarget(target) {
    return target?.adapter === 'pi-ai' && target.settingsNs === PI_NS &&
      !this.activeGatewayEntry(target) && !Object.hasOwn(this.store.data.adoptions?.providers ?? {}, target.provider) &&
      typeof target.apiEnv === 'string' && Boolean(target.apiEnv.trim() && originOf(target.baseURL))
  }

  /** Consult the configured route, never a caller-supplied credential or destination. */
  async adoptionTarget(provider, id) {
    if (!safeLedgerKey(provider) || !safeLedgerKey(id) || id.trim() !== id || /[\x00-\x1f\x7f]/.test(id) || id.length > 512) {
      throw refuse('模型或供应商标识无效。', 400)
    }
    const { targets, problems } = await configuredTargets(this.ctx, provider)
    const target = targets.find((row) => row.provider === provider)
    if (!target) throw refuse(problems?.length ? '无法读取供应商的本机模型目录，请刷新后重试。' : '供应商未配置。', 400)
    if (target.adapter !== 'pi-ai' || target.settingsNs !== PI_NS ||
        !sameFieldValue(target.settingsPath, ['providers', provider, 'models'])) {
      throw refuse('该操作只适用于可配置的 pi-ai 路由。')
    }
    const nativeModels = await this.nativeCatalog(provider).catch(() => [])
    return { target, nativeModels, check: this.currentCheck(target) }
  }

  /** One explicit probe. Never write settings, a success flag, or the response body. */
  async probeModel(options = {}) {
    if (this.busy !== undefined || this.visibilityBusy) throw new BusyError()
    this.busy = 'probe'
    try {
      const { provider, id } = options
      const { target, nativeModels, check } = await this.adoptionTarget(provider, id)
      if (this.activeGatewayEntry(target)) throw refuse('请在原始路由测试，当前路由已由网关转发。')
      await this.assertAdoptionPreview(options, target, nativeModels)
      const live = target.effectiveModels?.find((row) => row.id === id)
      const native = nativeModels.find((row) => row.id === id)
      const entry = target.modelEntries?.find((row) => row.id === id)
      const candidate = check?.status === 'ok' && check.catalog?.find((row) => row.id === id)
      if (!live && candidate?.connectionRejected && !(options.manual === true && options.api && options.baseURL)) {
        throw refuse('上游模型的调用地址或协议无法核对，未发送测试。')
      }
      if (!live && !candidate && options.manual !== true) throw refuse('模型未配置，请先核对模型来源。')
      const input = live ? [target.modelOverrides?.[id]?.input, entry?.input, live?.inputModalities, native?.input]
        .find((value) => Array.isArray(value) && value.length) : options.input ?? candidate?.input
      if (Array.isArray(input) && input.length > 0 && !input.includes('text')) throw refuse('仅支持图片输入的模型无法使用文本测试。')
      const suggested = !live && candidate ? suggestionForCandidate({ target, model: candidate, check, nativeModels }) : undefined
      const api = live ? target.api ?? native?.api ?? live?.api : options.api ?? suggested?.api ?? target.api ?? check?.protocol
      if (!PROTOCOLS.includes(api) || (options.api !== undefined && api !== options.api)) throw refuse('请确认该模型的调用协议。', 400)
      const source = originOf(target.configuredBaseURL ?? target.requestBaseURL ?? target.baseURL)
      const base = target.configuredBaseURL ?? target.requestBaseURL
      // A draft can use a known same-origin route or a matching installed protocol
      // address. A custom path only becomes testable after saving it to DSH.
      const allowed = (live ? [target.configuredBaseURL ?? native?.baseUrl ?? base ?? target.baseURL]
        : [suggested?.api === api ? suggested.baseURL : undefined, adoptionURLs(target, nativeModels)[api],
          base, target.baseURL, ...nativeModels.filter((row) => row.api === api).map((row) => row.baseUrl)])
        .map(safeAdoptionURL).filter((url) => url && originOf(url) === source)
      const baseURL = safeAdoptionURL(options.baseURL ?? allowed[0])
      if (!source || !baseURL || !allowed.includes(baseURL)) throw refuse('仅可测试该供应商已确认的同源调用地址。', 400)
      if (this.settingsAdapter.section(PI_NS)?.revision !== target.revision) throw refuse('配置已变化，请刷新后重试。')
      const signal = options.signal ? AbortSignal.any([options.signal, this.lifetime.signal]) : this.lifetime.signal
      signal.throwIfAborted()
      const inherited = live ? native : findCompatSibling(nativeModels, id, api)
      const compat = {
        ...inherited?.compat, ...target.compat, ...entry?.compat, ...target.modelOverrides?.[id]?.compat,
      }
      const result = await this.probeChat({
        api, baseURL, modelId: id, apiKey: target.apiKey, headers: target.headers, provider, compat,
        proxyFor: (url) => this.transportProxy(url), signal,
      }).catch(() => ({ ok: false, status: 0 }))
      return { probe: this.probeChat === probeChatModel ? result : publicProbeResult(result) }
    } finally {
      this.busy = undefined
    }
  }

  /** Model evidence is route-bound. A failed check is useful history, never new evidence. */
  adoptionSources(target, nativeModels, id) {
    const reviewed = this.reviewModels(target, [id], nativeModels)[0]?.fields
    return (field) => reviewed?.[field]?.sources ?? {}
  }

  /** A preview belongs to a specific route, effective values and source evidence. */
  async assertAdoptionPreview(options, target, nativeModels) {
    if (options.revision !== undefined && options.revision !== target.revision) throw refuse('配置已变化，请刷新后重新预览。')
    if (options.routeKey === undefined && options.reviewRevision === undefined && options.fingerprint === undefined) return
    let reviewTarget = target
    let sourceTarget = target
    if (options.existingProvider) {
      const { targets } = await configuredTargets(this.ctx, options.existingProvider)
      reviewTarget = targets.find((item) => item.provider === options.existingProvider)
    } else if (this.store.data.adoptions?.providers?.[target.provider]?.sourceProvider) {
      const source = this.store.data.adoptions.providers[target.provider].sourceProvider
      sourceTarget = await this.freshTarget(source, PI_NS).catch(() => undefined)
      nativeModels = sourceTarget ? await this.nativeCatalog(source).catch(() => []) : []
    }
    const model = reviewTarget && this.reviewModels(reviewTarget, [options.id], nativeModels, sourceTarget)[0]
    if (!model || ['routeKey', 'reviewRevision', 'fingerprint'].some((key) =>
      options[key] !== undefined && model[key] !== options[key])) throw refuse('模型信息已变化，请刷新后重新预览。')
  }

  /** The caller chooses the mode. The candidate and its provenance come from a fresh read. */
  adoptionDecision(change, sources, current, fallback = 'manual') {
    if (!isLedgerObject(change)) throw refuse('字段参数无效。', 400)
    const requested = change.mode ?? fallback
    if (!['manual', 'keep', 'once', 'follow', 'temporary'].includes(requested)) throw refuse('字段更新方式无效。', 400)
    const mode = requested === 'keep' ? 'manual' : requested
    const source = change.candidateSource ?? 'official'
    const value = requested === 'keep' ? current : change.value
    if (requested === 'keep' && (current === undefined || (change.value !== undefined && !sameFieldValue(change.value, current)))) {
      throw refuse('当前字段已变化，请刷新后重新确认。')
    }
    const best = ['official', 'host', 'models.dev'].find((name) => sources[name] !== undefined)
    if (mode === 'once' || mode === 'follow') {
      if (!['official', 'host', 'models.dev'].includes(source) || sources[source] === undefined ||
          (mode === 'follow' && source !== best) || !sameFieldValue(sources[source], value)) {
        throw refuse('候选值或来源已变化，请重新核对。')
      }
    }
    const acknowledged = best && mode !== 'follow' ? { source: best, value: structuredClone(sources[best]) } : undefined
    return { mode, value, ...(mode === 'once' || mode === 'follow' ? { candidateSource: source } : {}), ...(acknowledged ? { acknowledged } : {}) }
  }

  async notifyAdoption(providers) {
    try { await this.onVisibilityChanged?.(providers) } catch {
      this.logger?.warn?.('model-sync: catalog refresh failed after saving model settings')
    }
  }

  /** Explicit user action only. The independently addressable provider starts hidden. */
  async adoptModel(options = {}) {
    if (this.busy !== undefined || this.visibilityBusy) throw new BusyError()
    this.busy = 'adopt'
    try {
      const { provider, id } = options
      const { target, nativeModels, check } = await this.adoptionTarget(provider, id)
      if (!this.canAdoptTarget(target)) throw refuse('来源供应商缺少可信的调用地址或 API Key 引用，或属于网关或临时供应商。')
      const ledger = normalizeAdoptions(this.store.data.adoptions)
      const section = this.settingsAdapter.section(PI_NS)
      if (!section || section.revision !== target.revision ||
          (options.revision !== undefined && section.revision !== options.revision)) throw refuse('配置已变化，请刷新后再保存。')
      const existing = Object.values(ledger.providers).find((row) => row.sourceProvider === provider && row.modelId === id)
      if (options.existingProvider !== undefined && (!existing || existing.provider !== options.existingProvider)) {
        throw refuse('临时接入记录已变化，请刷新后再保存。')
      }
      if (existing && !options.existingProvider) throw refuse('该模型已临时接入，请编辑现有条目。')
      await this.assertAdoptionPreview(options, target, nativeModels)
      if (target.effectiveIds.includes(id) || nativeModels.some((row) => row.id === id)) {
        throw refuse('当前路由已支持该模型，无需临时接入。')
      }
      const manual = existing?.manual ?? (options.manual === true)
      const model = manual || check?.status !== 'ok' ? undefined :
        check.catalog?.find((row) => row.id === id) ?? check.added?.find((row) => row.id === id)
      if (!existing && model?.connectionRejected) throw refuse('上游模型的调用地址或协议无法核对，未接入。')
      if (!model && !manual && !existing) throw refuse('请先检查该供应商的上游目录，或选择手动添加。')
      const suggestion = model ? suggestionForCandidate({ target, model, check, nativeModels }) : undefined
      const api = String(options.api ?? existing?.api ?? suggestion?.api ?? target.api ?? '').trim()
      if (!PROTOCOLS.includes(api)) throw refuse('不支持的模型调用协议。', 400)
      const baseURL = safeAdoptionURL(options.baseURL ?? existing?.baseURL ??
        (suggestion?.api === api ? suggestion.baseURL : undefined) ??
        (manual || suggestion?.baseURL ? adoptionURLs(target, nativeModels)[api] ?? target.requestBaseURL ?? target.baseURL : undefined))
      const source = originOf(target.configuredBaseURL ?? target.requestBaseURL ?? target.baseURL)
      if (!baseURL || !source || originOf(baseURL) !== source) throw refuse('只允许与来源路由同源的调用地址，地址中不能包含凭证、查询参数或片段。', 400)
      const taken = [...Object.keys(section.value?.providers ?? {}), ...Object.keys(ledger.providers)]
      const providerId = existing?.provider ?? uniqueProviderId(deriveProviderId(provider, id), taken)
      if (!existing && taken.includes(providerId)) throw refuse('临时供应商标识冲突，请重新检查。')
      const old = providerRow(section, providerId)
      const sourceIdentity = this.listingRoute(target).identity
      if (existing && (!ownsProvider(existing, old) || old.apiKeyEnv !== target.apiEnv ||
          (existing.sourceIdentity && existing.sourceIdentity !== sourceIdentity) || this.store.data.gateway.entries[providerId])) {
        throw refuse('临时供应商配置已在外部修改或正在使用网关，请先在 DSH 设置中核对。')
      }
      const sibling = findCompatSibling(nativeModels, id, api)
      const keepProtocol = existing && existing.api === api
      const compat = keepProtocol ? old.compat : mergeAdoptCompat(api, sibling?.compat, target.compat)
      if (options.compat !== undefined && !sameFieldValue(options.compat, compat)) throw refuse('协议兼容项由插件推导，不接受手工覆盖。', 400)
      const sources = this.adoptionSources(target, nativeModels, id)
      const fields = existing ? { ...existing.fields } : {
        name: model?.name ?? id, contextWindow: suggestion?.contextWindow, maxTokens: suggestion?.maxTokens,
        input: suggestion?.input, reasoningEfforts: suggestion?.reasoningEfforts,
      }
      const decisions = { ...existing?.decisions }
      if (options.changes !== undefined && (!isLedgerObject(options.changes) ||
          Object.entries(options.changes).some(([key, change]) => !METADATA_FIELDS.includes(key) ||
            !isLedgerObject(change) || change.mode === 'temporary'))) throw refuse('模型字段无效。', 400)
      for (const key of METADATA_FIELDS) {
        const change = options.changes?.[key]
        // The panel also supplies display defaults. On update, the preview
        // selection is authoritative, even for an empty protocol-only edit.
        if (existing && options.changes !== undefined && !change) continue
        if (!change && options[key] === undefined && (existing || fields[key] === undefined)) continue
        if (!change && existing && sameFieldValue(options[key], fields[key])) continue
        const value = options[key] === undefined ? fields[key] : options[key]
        const evidence = sources(key)
        const best = ['official', 'host', 'models.dev'].find((name) => evidence[name] !== undefined)
        const follow = !manual && !existing && options.changes !== undefined && best && sameFieldValue(value, evidence[best])
        const decision = this.adoptionDecision(change ?? (follow
          ? { value, mode: 'follow', candidateSource: best } : { value }), evidence, fields[key])
        fields[key] = decision.value
        decisions[key] = decision
      }
      if (manual && !fields.input) throw refuse('手动接入时请至少选择一种输入能力。', 400)
      let row
      try {
        row = buildAdoptedProviderRow({
          sourceProvider: provider, sourceDisplayName: target.displayName,
          displayName: options.providerDisplayName ?? old?.displayName, apiKeyEnv: target.apiEnv,
          api, baseURL, compat, headers: existing ? old.headers : target.headers, model: { id, ...fields },
        })
      } catch (error) { throw refuse(messageOf(error), 400) }
      const modelEntry = row.models[0]
      const now = Date.now()
      for (const [field, decision] of Object.entries(decisions)) decision.value = modelEntry[field]
      const record = {
        provider: providerId, sourceProvider: provider, sourceIdentity, modelId: id, api, baseURL,
        apiKeyEnv: row.apiKeyEnv, compatSource: keepProtocol ? existing.compatSource : compat === undefined ? undefined : sibling?.id,
        fields: Object.fromEntries(Object.entries(modelEntry).filter(([key]) => key !== 'id')),
        decisions, model: structuredClone(modelEntry), manual,
        createdAt: existing?.createdAt ?? now, updatedAt: now, status: 'active', autoHidden: false,
      }
      // In particular, never rewrite credential references or headers on a
      // metadata edit. Compatibility belongs to the selected protocol.
      const ops = existing ? ['displayName', 'api', 'baseURL', 'compat', 'models']
        .filter((key) => !sameFieldValue(old[key], row[key]))
        .map((key) => ({
          path: ['providers', providerId, key],
          ...(row[key] === undefined ? { op: 'unset' } : { op: 'set', value: row[key] }),
        })) : [{ op: 'set', path: ['providers', providerId], value: row }]
      const snapshot = await commitAdoption(this, {
        provider: providerId, section, label: `before-adopt-${providerId}`, signal: options.signal, ops,
        validate: (after) => {
          // The user layer must be precisely the row we authored. Do not
          // adopt extra properties added by another writer during readback.
          const saved = after.value?.providers?.[providerId]
          return sameFieldValue(providerRow(after, providerId), row) &&
            saved?.api === api && saved.baseURL === baseURL && saved.apiKeyEnv === target.apiEnv &&
            saved.models?.length === 1 && Object.entries(modelEntry).every(([key, value]) => sameFieldValue(saved.models[0][key], value))
        },
        publish: (after) => {
          record.fingerprint = adoptionFingerprint(providerRow(after, providerId))
          ledger.providers[providerId] = record
          this.store.data.adoptions = ledger
          if (!existing) this.store.data.hiddenModels = updateVisibility(this.store.data, [{ provider: providerId, id, visible: false }])
          const details = existing ? METADATA_FIELDS.filter((field) =>
            !sameFieldValue(existing.fields[field], record.fields[field]) ||
            !sameFieldValue(existing.decisions[field], record.decisions[field])).map((field) => ({
            at: now, provider: providerId, sourceProvider: provider, model: id, type: 'field', status: 'ok', field,
            from: existing.fields[field], to: record.fields[field], title: `更新临时接入 · ${overrideFieldLabel(field)}`,
          })) : []
          this.addReviewHistory([...details, {
            at: now, provider: providerId, sourceProvider: provider, model: id, type: 'adoption', status: 'ok',
            title: `${existing ? '更新临时接入' : '保存临时接入'}（协议 ${api}，来源 ${provider}）`,
          }])
        },
      })
      await this.notifyAdoption([providerId, provider])
      let recognized
      try {
        const published = await this.ctx.get('llm')?.listModels(providerId)
        if (Array.isArray(published)) recognized = published.some((model) => model.id === id)
      } catch { /* A delayed catalog refresh cannot turn a committed save into failure. */ }
      return {
        adopted: {
          provider: providerId, sourceProvider: provider, modelId: id, api, baseURL,
          compatSource: record.compatSource, model: modelEntry, recognized,
          hidden: this.visibility().some(([p, m]) => p === providerId && m === id),
        },
        snapshot,
      }
    } finally { this.busy = undefined }
  }

  /** Accept all selected fields under a single host revision and ownership check. */
  async overrideField(options = {}) {
    if (this.busy !== undefined || this.visibilityBusy) throw new BusyError()
    this.busy = 'override'
    try {
      const { provider, id } = options
      const { target, nativeModels } = await this.adoptionTarget(provider, id)
      if (target.explicitModels) throw refuse('该供应商使用显式模型清单，请直接编辑模型字段。')
      await this.assertAdoptionPreview(options, target, nativeModels)
      const native = nativeModels.find((row) => row.id === id)
      if (!native) throw refuse('内置目录没有该模型，modelOverrides 只能覆盖已有模型。')
      const changes = options.changes ?? { [options.field]: { value: options.value, mode: options.mode ?? 'temporary' } }
      if (!isLedgerObject(changes) || !Object.keys(changes).length) throw refuse('请选择要修改的模型字段。', 400)
      const reviewed = options.changes !== undefined &&
        ['revision', 'routeKey', 'reviewRevision', 'fingerprint'].every((key) => options[key] !== undefined)
      const result = await this.writeInheritedFields(target, nativeModels, { [id]: changes }, options.revision, undefined, reviewed)
      return { ...result, provider, modelId: id, field: options.field, value: options.value, baseValue: nativeFieldValue(native, options.field) }
    } finally { this.busy = undefined }
  }

  /** Compare an authored array with DSH's effective array, permitting only
   * defaults materialized by the known model schemas. Order matters. */
  sameModelEntries(authored, effective, adapter) {
    if (isDeepStrictEqual(authored, effective)) return true
    if (!Array.isArray(authored) || !Array.isArray(effective) || authored.length !== effective.length) return false
    return authored.every((entry, index) => {
      const current = effective[index]
      if (isDeepStrictEqual(entry, current)) return true
      if (!isLedgerObject(entry) || !isLedgerObject(current)) return false
      const live = { ...current }
      if (adapter === 'pi-ai') {
        if (!Object.hasOwn(entry, 'input') && isDeepStrictEqual(live.input, [])) delete live.input
        if (isLedgerObject(live.compat)) {
          live.compat = { ...live.compat }
          for (const key of ['chatTemplateKwargs', 'chatTemplateArgs']) {
            if (!Object.hasOwn(entry.compat ?? {}, key) && isDeepStrictEqual(live.compat[key], {})) delete live.compat[key]
          }
          if (!Object.hasOwn(entry, 'compat') && Object.keys(live.compat).length === 0) delete live.compat
        }
      } else if (adapter === 'deepseek' && !Object.hasOwn(entry, 'inputModalities') &&
          isDeepStrictEqual(live.inputModalities, ['text'])) delete live.inputModalities
      return isDeepStrictEqual(entry, live)
    })
  }

  /** A whole-array mutation must not remove or absorb another layer's model
   * or its fields. A host with no user-layer API uses the effective baseline. */
  assertUpstreamModelLayers(target) {
    const section = this.settingsAdapter.section(target.settingsNs)
    if (!section || section.revision !== target.revision) throw refuse('配置已变化，请刷新后重新核对。')
    const entries = target.modelEntries
    const effective = atPath(section.value, target.settingsPath)
    const authored = section.user === undefined ? entries : atPath(section.user, target.settingsPath)
    if (!Array.isArray(entries) || !isDeepStrictEqual(entries, authored) ||
        !this.sameModelEntries(entries, effective, target.adapter)) {
      throw refuse('模型清单与生效配置不一致，已跳过整条路由。请先在 DSH 设置中核对配置来源。')
    }
    const ids = entries.map((row) => typeof row === 'string' ? row : row?.id)
    if (new Set(ids).size !== ids.length || !ids.every(safeLedgerKey)) throw refuse('本机模型清单包含无效或重复的 ID。')
  }

  /** Batch writes need a complete listing from this exact source route. */
  adoptionUpdateSource(target) {
    if (target.adapter !== 'pi-ai' || target.settingsNs !== PI_NS || !safeLedgerKey(target.provider) ||
        !sameFieldValue(target.settingsPath, ['providers', target.provider, 'models']) ||
        this.store.data.adoptions?.providers?.[target.provider] || this.activeGatewayEntry(target)) return
    const identity = this.listingRoute(target).identity
    const check = this.currentCheck(target, identity)
    if (check?.status !== 'ok' || check.complete !== true || check.duplicateIds || check.routeIdentity !== identity ||
        !Array.isArray(check.catalog) || !check.catalog.length) return
    const catalog = new Map(check.catalog.map((row) => [row.id, row]))
    if (catalog.size !== check.catalog.length) return
    return { identity, check, catalog }
  }

  /** Plan the same five metadata fields for both types of pi-ai routes. Only
   * reviewFacts can distinguish an upstream input declaration from DSH input
   * merged into the display catalog. Never infer capabilities from siblings. */
  officialAdoptionChanges({ check, upstream, current, compatible, locked, totals }) {
    const changes = {}
    const facts = check.reviewFacts?.[upstream.id]
    for (const field of METADATA_FIELDS) {
      const raw = field === 'name' ? upstream.name : facts?.[field]
      if (raw === undefined || (field === 'name' && raw === upstream.id)) {
        if (raw === undefined && field !== 'input' && upstream[field] != null) this.countUpstreamSkip(totals, 'unsupported')
        continue
      }
      const value = validFieldValue(field, raw)
      if (value === undefined || (field === 'reasoningEfforts' && !sameFieldValue(raw, value))) {
        this.countUpstreamSkip(totals, 'unsupported')
        continue
      }
      if (sameFieldValue(value, current[field])) continue
      if (!compatible) this.countUpstreamSkip(totals, 'route')
      else if (locked(field)) {
        if (totals) totals.locked = (totals.locked ?? 0) + 1
      } else changes[field] = { value, mode: 'follow', candidateSource: 'official' }
    }
    const proposed = Object.keys(changes).length
    skipConflictingLimits(changes, current)
    this.countUpstreamSkip(totals, 'limits', proposed - Object.keys(changes).length)
    return changes
  }

  /** Shared by apply-upstream and scheduled refresh. Do not materialize a list. */
  async syncInheritedMetadata(target, totals, { signal } = {}) {
    signal?.throwIfAborted()
    const source = this.adoptionUpdateSource(target)
    if (!source || target.explicitModels) return 0
    const { identity, check, catalog } = source
    const nativeModels = await this.nativeCatalog(target.provider)
    signal?.throwIfAborted()
    const section = this.settingsAdapter.section(PI_NS)
    if (section?.revision !== target.revision || this.currentCheck(target) !== check) throw refuse('检查期间路由或上游目录已变化。')
    if (atPath(section.value, target.settingsPath)?.length) throw refuse('生效配置已有显式模型清单，已跳过继承目录更新。')
    const profile = overrideRouteFingerprint(section, target.provider)
    const authored = section.user?.providers?.[target.provider]?.modelOverrides
    const ledger = normalizeAdoptions(this.store.data.adoptions)
    const records = ledger.overrides[target.provider]
    const pending = Object.create(null)
    const effective = new Map(target.effectiveModels.map((model) => [model.id, model]))
    const ids = [...effective.keys()].filter((id) => catalog.has(id))
    // Read the official and host facts only. Community data is never a
    // substitute for a missing declaration in either upstream writer.
    const reviewed = new Map(reviewModels(target, {
      routeIdentity: identity, check, nativeModels, overrides: records,
    }, ids).map((row) => [row.id, row.fields]))
    for (const native of nativeModels) {
      const { id } = native
      const upstream = catalog.get(id)
      const fields = reviewed.get(id)
      if (!safeLedgerKey(id) || !fields || !upstream) continue
      const held = records?.[id]?.fields
      const live = meaningfulFields(target.modelOverrides?.[id])
      const current = Object.fromEntries(METADATA_FIELDS.map((field) => [field, fields[field].value]))
      const changes = this.officialAdoptionChanges({
        check, upstream, current, totals,
        compatible: upstreamMatchesRoute(upstream, target, { native, effective: effective.get(id), listingProtocol: check.protocol }),
        locked: (field) => {
          const owner = held?.[field]
          if (!owner) return live[field] !== undefined || Object.hasOwn(authored?.[id] ?? {}, field)
          return owner.mode !== 'follow' || owner.routeIdentity !== identity ||
            owner.profileFingerprint !== profile || !sameFieldValue(live[field], owner.value) ||
            (section.user !== undefined && !sameFieldValue(authored?.[id]?.[field], owner.value))
        },
      })
      if (Object.keys(changes).length) pending[id] = changes
    }
    if (!Object.keys(pending).length) return 0
    const result = await this.writeInheritedFields(target, nativeModels, pending, target.revision, reviewed, false, { signal, check })
    if (totals) totals.updated = (totals.updated ?? 0) + result.changed
    return result.changed ? 1 : 0
  }

  /** Preserve all unselected values and release only fields explicitly chosen to follow. */
  async writeInheritedFields(target, nativeModels, pending, revision, reviewed, takeOwnership = false, { signal, check } = {}) {
    const { provider } = target
    const section = this.settingsAdapter.section(PI_NS)
    if (!section || section.revision !== target.revision || (revision !== undefined && section.revision !== revision)) {
      throw refuse('配置已被其他操作修改，请刷新后重试。')
    }
    const ledger = normalizeAdoptions(this.store.data.adoptions)
    const records = Object.hasOwn(ledger.overrides, provider) ? ledger.overrides[provider] : {}
    const ops = []
    const history = []
    const now = Date.now()
    const byId = new Map(nativeModels.map((row) => [row.id, row]))
    const routeIdentity = this.listingRoute(target).identity
    const profileFingerprint = overrideRouteFingerprint(section, provider)
    const fields = section.value?.providers?.[provider]?.modelOverrides
    for (const [id, changes] of Object.entries(pending)) {
      const native = byId.get(id)
      const current = meaningfulFields(fields?.[id])
      const record = Object.hasOwn(records, id) ? records[id] : { fields: {} }
      const sources = reviewed ? (field) => reviewed.get(id)?.[field]?.sources ?? {} : this.adoptionSources(target, nativeModels, id)
      for (const [field, change] of Object.entries(changes)) {
        if (!OVERRIDE_FIELDS.includes(field) || field === 'compat') throw refuse('模型覆盖参数无效。', 400)
        const own = record.fields[field]
        const valueBefore = current[field]
        const external = (own?.routeIdentity && own.routeIdentity !== routeIdentity) ||
          (own ? !sameFieldValue(valueBefore, own.value) : valueBefore !== undefined)
        if (external && (!takeOwnership || !['manual', 'keep', 'once', 'follow'].includes(change?.mode))) {
          throw refuse('该字段已在 DSH 设置中手动设置，请先在原位置调整。')
        }
        // A user-confirmed takeover is reversible even after later scheduled
        // updates. A subsequent external edit supersedes the earlier baseline.
        const originalValue = external ? valueBefore : own?.originalValue
        const baseValue = nativeFieldValue(native, field)
        const decision = this.adoptionDecision(change, sources(field), valueBefore ?? baseValue)
        let { value, mode } = decision
        if (field === 'name') {
          if (typeof value !== 'string' || !value.trim() || value.length > 200 || /[\u0000-\u001f\u007f]/.test(value)) throw refuse('显示名需要是非空文本。', 400)
          value = value.trim()
        } else if (field === 'contextWindow' || field === 'maxTokens') {
          if (!Number.isInteger(value) || value <= 0 || value > 1_000_000_000) throw refuse('请输入合理的正整数。', 400)
        } else if (field === 'input') {
          if (!Array.isArray(value) || !value.length || value.some((item) => !['text', 'image'].includes(item))) {
            throw refuse('输入能力不能为空，且只支持 text/image。', 400)
          }
          value = ['text', 'image'].filter((item) => value.includes(item))
        } else if (field === 'reasoningEfforts') {
          if (isLedgerObject(value) && Object.keys(value).length === 1 && Object.hasOwn(value, 'off')) value = false
          if (value !== false && (!isLedgerObject(value) || !sameFieldValue(normalizeReasoningEfforts(value), value))) {
            throw refuse('请选择有效的推理档位，或明确关闭推理。', 400)
          }
        }
        if (mode === 'temporary' && sameFieldValue(baseValue, value)) throw refuse('宿主内置目录已经是这个值，无需临时覆盖。')
        if (!external && own && own.mode === mode && sameFieldValue(valueBefore, value) &&
            own.candidateSource === decision.candidateSource && sameFieldValue(own.acknowledged, decision.acknowledged)) continue
        if (!sameFieldValue(valueBefore, value)) ops.push({
          op: 'set', path: ['providers', provider, 'modelOverrides', id, field], value,
        })
        current[field] = value
        record.fields[field] = { ...decision, value, routeIdentity, profileFingerprint, originalValue, baseValue: baseValue ?? null, createdAt: now }
        history.push({
          at: now, provider, model: id, type: 'override', status: 'ok', field, from: valueBefore ?? baseValue, to: value,
          title: `${({ temporary: '临时修正', manual: '保留人工值', once: '采用本次', follow: '跟随更新' })[mode]} · ${overrideFieldLabel(field)}`,
        })
      }
      if (('contextWindow' in changes || 'maxTokens' in changes) &&
          (current.maxTokens ?? native.maxTokens) > (current.contextWindow ?? native.contextWindow)) {
        throw refuse('最大输出不能超过上下文窗口。', 400)
      }
      record.updatedAt = now
      records[id] = record
    }
    if (!history.length) return { changed: 0, unchanged: true }
    ledger.overrides[provider] = records
    const snapshot = await commitAdoption(this, {
      section, provider, ops, signal, label: `before-override-${provider}`,
      beforeWrite: () => {
        if (check && this.adoptionUpdateSource(target)?.check !== check) throw refuse('上游目录已变化，请重新检查。')
      },
      validate: (after) => ops.every(({ path, value }) => sameFieldValue(atPath(after.value, path), value)),
      publish: () => {
        this.store.data.adoptions = ledger
        this.addReviewHistory(history)
      },
    })
    await this.notifyAdoption([provider])
    return { changed: history.length, snapshot }
  }

  /** Remove a batch of plugin-owned leaves. Other changes in the same row survive. */
  async releaseOverrides(provider, requests, automatic = false) {
    const section = this.settingsAdapter.section(PI_NS)
    if (!section?.value?.providers?.[provider]) throw refuse('该供应商未配置。')
    const ledger = normalizeAdoptions(this.store.data.adoptions)
    const records = Object.hasOwn(ledger.overrides, provider) ? ledger.overrides[provider] : undefined
    const current = structuredClone(section.value.providers[provider].modelOverrides ?? {})
    const profileFingerprint = overrideRouteFingerprint(section, provider)
    const removed = []
    const retained = []
    let ops = []
    const history = []
    const now = Date.now()
    for (const [id, fields] of Object.entries(requests)) {
      const record = Object.hasOwn(records ?? {}, id) ? records[id] : undefined
      if (!record) throw refuse('没有由插件写入的临时覆盖可撤销。')
      const selected = fields ?? Object.keys(record.fields)
      const cleared = []
      let limitsChanged = false
      const limits = { contextWindow: record.fields.contextWindow?.baseValue, maxTokens: record.fields.maxTokens?.baseValue }
      for (const field of selected) {
        if (!Object.hasOwn(record.fields, field)) throw refuse('指定字段没有由插件写入的临时覆盖。')
        const live = current[id]?.[field]
        const own = record.fields[field]
        const matches = (!own.profileFingerprint || own.profileFingerprint === profileFingerprint) &&
          hasMeaningfulValue(live) && sameFieldValue(live, own.value)
        if (matches) {
          if (own.originalValue !== undefined) {
            current[id][field] = own.originalValue
            if (!sameFieldValue(own.originalValue, live)) ops.push({
              op: 'set', path: ['providers', provider, 'modelOverrides', id, field], value: own.originalValue,
            })
          } else {
            delete current[id][field]
            cleared.push(field)
          }
          if (field === 'contextWindow' || field === 'maxTokens') limitsChanged = true
          removed.push(field)
        } else retained.push(field)
        delete record.fields[field]
        history.push({
          at: now, provider, model: id, type: 'override', field, status: 'ok', from: own.value,
          to: matches ? (automatic ? own.value : own.originalValue ?? own.baseValue ?? undefined) : live,
          title: `${!matches ? '保留外部修改，解除管理' : automatic ? '官方目录已接管' : '撤销修正'} · ${overrideFieldLabel(field)}`,
        })
      }
      if (limitsChanged) {
        const native = (await this.nativeCatalog(provider).catch(() => [])).find((item) => item.id === id)
        const context = current[id]?.contextWindow ?? native?.contextWindow ?? limits.contextWindow
        const output = current[id]?.maxTokens ?? native?.maxTokens ?? limits.maxTokens
        if (output > context) throw refuse('撤销后最大输出将超过上下文窗口，请先调整另一项或一起撤销。')
      }
      if (!Object.keys(record.fields).length) delete records[id]
      if (!cleared.length) continue
      if (!Object.keys(meaningfulFields(current[id])).length) {
        delete current[id]
        ops.push({ op: 'unset', path: ['providers', provider, 'modelOverrides', id] })
      } else for (const field of cleared) ops.push({ op: 'unset', path: ['providers', provider, 'modelOverrides', id, field] })
    }
    if (ops.length && !Object.keys(meaningfulFields(current)).length) ops = [{ op: 'unset', path: ['providers', provider, 'modelOverrides'] }]
    if (records && !Object.keys(records).length) delete ledger.overrides[provider]
    const snapshot = await commitAdoption(this, {
      section, provider, ops, label: `before-override-revert-${provider}`,
      validate: (after) => ops.every(({ path, op, value }) => op === 'set'
        ? sameFieldValue(atPath(after.value, path), value) : !hasMeaningfulValue(atPath(after.value, path))),
      publish: () => {
        this.store.data.adoptions = ledger
        this.addReviewHistory(history)
      },
    })
    await this.notifyAdoption([provider])
    return { provider, removed, retained, snapshot }
  }

  /** Undo does not require a working remote service or a successful model listing. */
  async revertOverride(options = {}) {
    if (this.busy !== undefined || this.visibilityBusy) throw new BusyError()
    this.busy = 'override'
    try {
      const { provider, id, field } = options
      if (!safeLedgerKey(provider) || !safeLedgerKey(id) || (field !== undefined && !OVERRIDE_FIELDS.includes(field))) {
        throw refuse('模型覆盖参数无效。', 400)
      }
      if (options.revision !== undefined && this.settingsAdapter.revisionOf(PI_NS) !== options.revision) {
        throw refuse('配置已变化，请刷新后再撤销。')
      }
      return { ...await this.releaseOverrides(provider, { [id]: field ? [field] : undefined }), modelId: id }
    } finally { this.busy = undefined }
  }

  /** References include both persistent defaults and the active selections of existing sessions. */
  hasProviderReference(providerId) {
    const seen = new Set()
    const visit = (value) => {
      if (!value || typeof value !== 'object' || seen.has(value)) return false
      seen.add(value)
      return value.provider === providerId || Object.values(value).some(visit)
    }
    return this.settingsAdapter.describe().some((row) => {
      const value = structuredClone(row.value)
      if (row.ns === PI_NS && value?.providers) delete value.providers[providerId]
      return visit(value)
    })
  }

  async retireAdoption(options = {}) {
    if (this.busy !== undefined || this.visibilityBusy) throw new BusyError()
    this.busy = 'adopt'
    try {
      const provider = options.provider
      if (!safeLedgerKey(provider)) throw refuse('临时供应商标识无效。', 400)
      const ledger = normalizeAdoptions(this.store.data.adoptions)
      const record = Object.hasOwn(ledger.providers, provider) ? ledger.providers[provider] : undefined
      if (!record) throw refuse('这不是插件创建的临时供应商。')
      const section = this.settingsAdapter.section(PI_NS)
      if ((options.revision !== undefined && section?.revision !== options.revision) ||
          (options.id !== undefined && options.id !== record.modelId)) throw refuse('配置已变化，请刷新后再清理。')
      const row = providerRow(section, provider)
      const beforeWrite = () => {
        if (this.store.data.gateway?.entries?.[provider]) throw refuse('该临时供应商正在由插件网关转发，请先停止转发。')
        if (this.hasProviderReference(provider)) throw refuse('仍有配置引用该临时供应商，请先在 DSH 设置中切换模型。')
        if (this.modelUsage().get(JSON.stringify([provider, record.modelId]))) throw refuse('已有会话引用该临时模型，请先切换模型。')
        if (row && !ownsProvider(record, row)) throw refuse('临时供应商已有外部修改，为保留这些修改，本次没有清理。')
      }
      beforeWrite()
      const snapshot = await commitAdoption(this, {
        section, provider, label: `before-retire-${provider}`, beforeWrite,
        ops: row ? [{ op: 'unset', path: ['providers', provider] }] : [],
        validate: (after) => after.value?.providers?.[provider] === undefined,
        publish: () => {
          delete ledger.providers[provider]
          this.store.data.adoptions = ledger
          this.store.data.hiddenModels = this.visibility().filter(([p, id]) => p !== provider || id !== record.modelId)
          this.addReviewHistory([{
            at: Date.now(), provider, sourceProvider: record.sourceProvider, model: record.modelId, type: 'adoption',
            title: '清理临时接入供应商', status: 'ok',
          }])
        },
      })
      await this.notifyAdoption([provider, record.sourceProvider])
      return { provider, removed: true, snapshot }
    } finally { this.busy = undefined }
  }

  /** Refresh active aliases without changing routing, visibility or membership. */
  async syncAdoptedMetadata(providers, target, totals, { signal } = {}) {
    signal?.throwIfAborted()
    const source = this.adoptionUpdateSource(target)
    if (!source) return 0
    const { identity, check, catalog } = source
    let updated = 0
    let failure
    for (const item of Object.values(providers ?? {})) {
      signal?.throwIfAborted()
      if (item?.sourceProvider !== target.provider || item.status !== 'active' || !catalog.has(item.modelId)) continue
      if (this.settingsAdapter.revisionOf(PI_NS) !== target.revision) {
        // A scheduled write to another model may have advanced the same
        // section. Re-read and bind to the original source again.
        target = await this.freshTarget(target.provider, PI_NS)
        if (this.listingRoute(target).identity !== identity || this.currentCheck(target) !== check) {
          throw refuse('检查期间路由或上游目录已变化。')
        }
      }
      try {
        const count = await this.syncAdoptedRecord(item, target, source, totals, signal)
        updated += count
        if (totals) totals.updated = (totals.updated ?? 0) + count
      } catch (error) {
        signal?.throwIfAborted()
        this.lifetime.signal.throwIfAborted()
        failure ??= error
      }
    }
    if (failure) throw failure
    return updated
  }

  async syncAdoptedRecord(item, target, { identity, check, catalog }, totals, signal) {
    const { provider, modelId: id } = item
    const ledger = normalizeAdoptions(this.store.data.adoptions)
    const record = ledger.providers[provider]
    if (!safeLedgerKey(provider) || !safeLedgerKey(id) || !record || record.sourceIdentity !== identity ||
        record.sourceProvider !== target.provider || record.modelId !== id || record.status !== 'active' ||
        target.effectiveIds.includes(id) || this.store.data.gateway.entries[provider]) return 0
    const section = this.settingsAdapter.section(PI_NS)
    if (section?.revision !== target.revision) throw refuse('检查期间路由配置已变化。')
    const row = providerRow(section, provider)
    const live = section.value?.providers?.[provider]
    if (!row || !live || live.models?.length !== 1 || live.models[0]?.id !== id) return 0
    const upstream = catalog.get(id)
    const stated = meaningfulFields(live.models[0])
    const owned = ownsProvider(record, row) && sameFieldValue(record.model, row.models?.[0]) &&
      this.sameModelEntries(row.models, live.models, 'pi-ai') &&
      (section.user === undefined || sameFieldValue(section.user?.providers?.[provider], row)) &&
      sameFieldValue(meaningfulFields(live.headers), meaningfulFields(row.headers)) &&
      live.api === record.api && live.apiKeyEnv === target.apiEnv && live.baseURL === record.baseURL &&
      originOf(live.baseURL) === originOf(target.baseURL) &&
      METADATA_FIELDS.every((field) => sameFieldValue(stated[field], record.fields[field]))
    const changes = this.officialAdoptionChanges({
      check, upstream, totals, current: live.models[0],
      compatible: upstreamMatchesRoute(upstream, live, { listingProtocol: check.protocol }),
      locked: (field) => {
        const decision = record.decisions[field]
        // Never infer permission from a legacy value with no provenance.
        if (!owned || !decision) return !owned || record.fields[field] !== undefined
        return decision.mode !== 'follow' || !sameFieldValue(record.fields[field], decision.value)
      },
    })
    const history = []
    for (const [field, change] of Object.entries(changes)) {
      history.push({
        at: Date.now(), provider, sourceProvider: target.provider, model: id, type: 'field', field,
        from: record.fields[field], to: change.value, title: `跟随更新 · ${overrideFieldLabel(field)}`, status: 'ok',
      })
      record.fields[field] = change.value
      record.decisions[field] = change
    }
    if (!history.length) return 0
    const model = buildAdoptedModelEntry({ ...record.fields, id })
    await commitAdoption(this, {
      section, provider, signal, label: `before-adoption-sync-${provider}`,
      beforeWrite: () => {
        if (this.adoptionUpdateSource(target)?.check !== check) throw refuse('上游目录已变化，请重新检查。')
      },
      ops: [{ op: 'set', path: ['providers', provider, 'models'], value: [model] }],
      validate: (after) => sameFieldValue(providerRow(after, provider), { ...row, models: [model] }) &&
        Object.entries(model).every(([key, value]) => sameFieldValue(after.value?.providers?.[provider]?.models?.[0]?.[key], value)),
      publish: (after) => {
        record.fingerprint = adoptionFingerprint(providerRow(after, provider))
        record.model = model
        record.updatedAt = Date.now()
        this.store.data.adoptions = ledger
        this.addReviewHistory(history)
      },
    })
    await this.notifyAdoption([provider])
    return history.length
  }

  /** Retire only exact matches. Unavailable or empty catalogs prove no change. */
  async reconcileAdoptions(options = {}) {
    // Scheduled checks already own the controller. Startup can overlap an
    // open panel and needs the same exclusion as a normal adoption write.
    if (options.reason === 'check' && this.busy === 'schedule') return this.reconcileOwnedAdoptions(options)
    if (this.busy !== undefined || this.visibilityBusy) throw new BusyError()
    this.busy = 'adopt'
    try {
      return await this.reconcileOwnedAdoptions(options)
    } finally { this.busy = undefined }
  }

  async reconcileOwnedAdoptions(options) {
    let retiredOverrides = 0
    let supersededProviders = 0
    const initial = normalizeAdoptions(this.store.data.adoptions)
    const cache = new Map()
    const read = async (provider) => {
      if (!cache.has(provider)) cache.set(provider, await this.nativeCatalog(provider).catch(() => undefined))
      return cache.get(provider)
    }
    for (const [provider, models] of Object.entries(initial.overrides)) {
      options.signal?.throwIfAborted()
      const native = await read(provider)
      if (!native?.length) continue
      const byId = new Map(native.map((row) => [row.id, row]))
      const section = this.settingsAdapter.section(PI_NS)
      const active = section?.value?.providers?.[provider]
      if (!active) continue
      const requests = Object.create(null)
      let identity
      for (const [id, record] of Object.entries(models)) {
        for (const [field, own] of Object.entries(record.fields)) {
          const current = active.modelOverrides?.[id]?.[field]
          const installedModel = byId.get(id)
          if (installedModel === undefined) {
            // DSH 0.4 ships pi-ai 1.11, which removed some catalog models. A
            // modelOverrides entry for a removed id makes strict validation
            // reject every later write on this provider, so retire the
            // plugin-owned fields whose live value is still ours. An externally
            // changed field is left untouched and the host reports it.
            if (hasMeaningfulValue(current) && sameFieldValue(current, own.value)) {
              (requests[id] ??= []).push(field)
            }
            continue
          }
          const installed = nativeFieldValue(installedModel, field)
          // Keep the evidence of an external deletion. Dropping the record
          // would allow the next schedule to silently restore the deleted name.
          if (own.mode !== 'temporary' || installed === undefined || !sameFieldValue(current, own.value) ||
              !sameFieldValue(installed, own.value)) continue
          if (own.routeIdentity) {
            if (identity === undefined) {
              const target = await this.freshTarget(provider, PI_NS).catch(() => undefined)
              identity = target && target.revision === section.revision ? this.listingRoute(target).identity : null
            }
            if (own.routeIdentity !== identity) continue
          }
          const selected = requests[id] ??= []
          selected.push(field)
        }
      }
      if (!Object.keys(requests).length || section.revision !== this.settingsAdapter.revisionOf(PI_NS)) continue
      try {
        const result = await this.releaseOverrides(provider, requests, true)
        retiredOverrides += result.removed.length
      } catch (error) {
        this.logger?.warn?.(`model-sync: override reconciliation skipped: ${messageOf(error)}`)
      }
    }
    for (const [provider, item] of Object.entries(initial.providers)) {
      options.signal?.throwIfAborted()
      const native = await read(item.sourceProvider)
      if (!native?.length) continue
      const ledger = normalizeAdoptions(this.store.data.adoptions)
      const record = ledger.providers[provider]
      const section = this.settingsAdapter.section(PI_NS)
      if (!record || !section?.value?.providers?.[record.sourceProvider] || !ownsProvider(record, providerRow(section, provider))) continue
      const official = native.some((model) => model.id === record.modelId)
      if (official === (record.status === 'superseded')) continue
      const id = record.modelId
      // Explicit lists can omit a newly shipped model. A different route
      // reusing this provider id is not a replacement for the original.
      const target = await this.freshTarget(record.sourceProvider, PI_NS).catch(() => undefined)
      if (!target || target.revision !== section.revision || (official && !target.effectiveIds.includes(id)) ||
          (record.sourceIdentity && record.sourceIdentity !== this.listingRoute(target).identity)) continue
      const now = Date.now()
      await commitAdoption(this, {
        section, provider, ops: [], signal: options.signal, validate: () => true,
        publish: () => {
          const wasHidden = this.visibility().some(([p, m]) => p === provider && m === id)
          if (official && !wasHidden || !official && record.autoHidden) {
            this.store.data.hiddenModels = updateVisibility(this.store.data, [{ provider, id, visible: !official }])
          }
          record.status = official ? 'superseded' : 'active'
          record.autoHidden = official && !wasHidden
          record.updatedAt = now
          record.supersededAt = official ? now : undefined
          this.store.data.adoptions = ledger
          this.addReviewHistory([{
            at: now, provider, sourceProvider: item.sourceProvider, model: id, type: 'adoption', status: 'ok',
            title: official ? '官方目录已支持，临时入口保留为兼容别名' : '内置目录已变更，恢复临时入口',
          }])
        },
      })
      if (official) supersededProviders++
      await this.notifyAdoption([provider, record.sourceProvider])
    }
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
        if (next.schedule.enabled !== true) delete next.scheduleCursor
        else if (!this.store.data.schedule?.enabled || this.store.data.schedule.hour !== next.schedule.hour) {
          next.scheduleCursor = { hour: next.schedule.hour, after: Date.now() }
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
