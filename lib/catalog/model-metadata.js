/** Field validation and read-only projections shared by metadata review and writes. */
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { adoptionFingerprint, originOf, safeAdoptionURL } from '../adoption.js'
import { lookupModelsDev, metadataFor } from './models-dev.js'

/** Object keys that would alias a prototype slot if used as a ledger key. */
const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

/** Whether a provider/model id is safe as a plain-object key in the ledger. */
export function safeLedgerKey(value) {
  return typeof value === 'string' && value.length > 0 && !RESERVED_KEYS.has(value)
}

export function isLedgerObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Levels the DSH reasoning schema accepts. `off` is only a wire value. */
const EFFORT_LEVELS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'off'])

/**
 * A `reasoningEfforts` map the DSH schema can accept.
 *
 * A listing or cache is untrusted input even when its source is official: a
 * malformed map would otherwise make the *whole* provider route fail schema
 * validation on the next write. Keep only known level names, non-empty short
 * wire strings, and require at least one enabled level.
 */
export function normalizeReasoningEfforts(value) {
  if (value === false) return false
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  /** @type {Record<string, string>} */
  const efforts = {}
  for (const [level, wire] of Object.entries(value)) {
    if (!EFFORT_LEVELS.has(level)) continue
    if (typeof wire !== 'string' || wire.length === 0 || wire.length > 64) continue
    if (/[\r\n]/.test(wire)) continue
    efforts[level] = wire
  }
  return Object.keys(efforts).some((level) => level !== 'off') ? efforts : undefined
}

/** Fields the metadata ledger tracks, in display order. */
export const METADATA_FIELDS = ['name', 'contextWindow', 'maxTokens', 'reasoningEfforts', 'input']
const REVIEW_REQUIRED = ['contextWindow', 'maxTokens', 'input']
/**
 * Input modalities DSH 0.3 can actually store. `ModelModalityMap` in
 * `@deepseek-ai/dsh-llm` and pi-ai's `MODALITY_GATE` are both text/image; a
 * checkbox or ledger row offering audio/video/pdf can be saved but never takes
 * effect. Keep the server contract aligned with the host.
 */
export const REVIEW_INPUTS = ['text', 'image']

/**
 * Metadata fields one route's adapter can actually store and report.
 *
 * DeepSeek's model schema has no per-model `reasoningEfforts` (reasoning is a
 * route-level `reasoningEffort`/`thinking`); writing the key only pollutes the
 * profile and leaves a row that no official listing can ever confirm.
 * @param {any} target configured route
 * @returns {string[]}
 */
export function metadataFieldsFor(target) {
  return target?.adapter === 'deepseek'
    ? METADATA_FIELDS.filter((field) => field !== 'reasoningEfforts')
    : METADATA_FIELDS
}

export function ordinaryReminderSignatures({ issues, fields, installed }) {
  const signatures = issues.filter(({ kind }) => kind !== 'conflict').map((issue) => {
    const field = fields[issue.field]
    const value = field?.candidate
    const comparable = value && !Array.isArray(value) && typeof value === 'object' ? Object.entries(value).sort() : value
    return JSON.stringify([issue, comparable, field?.candidateSource])
  })
  if (installed === false) signatures.push(JSON.stringify(['candidate', Object.values(fields).map((row) => [row.candidate, row.candidateSource])]))
  return signatures
}

export function reviewInput(value) {
  if (!Array.isArray(value)) return undefined
  const categories = value.map((item) => typeof item === 'string'
    ? item.split('/')[0]
    : undefined)
  const modes = REVIEW_INPUTS.filter((mode) => categories.includes(mode))
  return modes.length ? modes : undefined
}

/** Only the input modalities DSH can express, with `text` required. */
export function normalizeInput(value) {
  if (!Array.isArray(value)) return undefined
  const input = []
  for (const item of value) {
    if ((item === 'text' || item === 'image') && !input.includes(item)) input.push(item)
  }
  if (!input.includes('text')) return undefined
  return ['text', ...input.filter((item) => item !== 'text')]
}

/**
 * The settings key for a logical metadata field. The DeepSeek adapter names
 * the capability `inputModalities`; pi-ai names it `input`.
 */
export function entryFieldFor(target, field) {
  return field === 'input' && target?.adapter === 'deepseek' ? 'inputModalities' : field
}

/** Whether a logical input value is absent (undefined or an empty list). */
export function inputMissing(value) {
  return value === undefined || (Array.isArray(value) && value.length === 0)
}

/** First non-empty input capability among the candidates. */
export function firstInput(...values) {
  for (const value of values) {
    const input = normalizeInput(value)
    if (input !== undefined) return input
  }
  return undefined
}

/** DSH accepts any nonempty subset of text/image for an explicit choice.
 * Automatic discovery still requires a text-capable model via normalizeInput.
 */
export function explicitInput(value) {
  if (!Array.isArray(value) || value.some((item) => !REVIEW_INPUTS.includes(item))) return undefined
  return reviewInput(value)
}

/** A field value the DSH schema can accept, or undefined for junk. */
export function validFieldValue(field, value) {
  if (field === 'name') {
    const name = typeof value === 'string' ? value.trim() : ''
    return name && name.length <= 200 && !/[\u0000-\u001f\u007f]/.test(name) ? name : undefined
  }
  if (field === 'reasoningEfforts') return normalizeReasoningEfforts(value)
  if (field === 'input') return explicitInput(value)
  return Number.isInteger(value) && value > 0 && value <= 1_000_000_000 ? value : undefined
}

/** The tab's data: only model entries whose values are not official, and only for live routes. */
export function metadataView(targets, metadata) {
  const byProvider = new Map(targets.map((target) => [target.provider, target]))
  const models = []
  for (const [provider, rows] of Object.entries(metadata.records)) {
    const target = byProvider.get(provider)
    if (target === undefined || !isLedgerObject(rows)) continue
    if (!Array.isArray(target.modelEntries)) continue
    const fieldsForTarget = metadataFieldsFor(target).filter((field) => field !== 'name')
    const effective = new Set(target.effectiveIds)
    const entries = new Map()
    for (const entry of target.modelEntries) {
      if (entry === null || typeof entry !== 'object') continue
      const id = String(entry.id ?? '')
      if (!entries.has(id)) entries.set(id, entry)
    }
    for (const [id, record] of Object.entries(rows)) {
      if (!safeLedgerKey(id) || !isLedgerObject(record)) continue
      if (!effective.has(id)) continue
      if (record.pending === false && Object.keys(record.fields ?? {}).length === 0) continue
      const entry = entries.get(id)
      if (entry === undefined) continue
      const fields = {}
      let untrusted = false
      let missing = 0
      let hasUser = false
      // Start at "no models.dev field"; a low field wins over a medium one so
      // the filter matches the worst provenance on the card.
      let rank = 3
      for (const field of fieldsForTarget) {
        const fieldKey = entryFieldFor(target, field)
        const { routeIdentity, ...publicFields } = record.fields?.[field] ?? {}
        const row = record.fields?.[field] == null ? undefined : publicFields
        const live = validFieldValue(field, entry[fieldKey])
        if (row === undefined) {
          if (live !== undefined) {
            // A value written in DSH settings before this ledger row existed.
            // Show what is actually in settings instead of a false "missing".
            fields[field] = { value: live, source: 'user', confidence: 'high', external: true, missing: false }
            untrusted = true
            hasUser = true
            continue
          }
          fields[field] = { missing: true, ...(record.rejected?.[field] === undefined ? {} : { rejected: true }) }
          missing += 1
          continue
        }
        if (!isDeepStrictEqual(live, row.value)) {
          if (live === undefined) {
            fields[field] = { missing: true, ...(record.rejected?.[field] === undefined ? {} : { rejected: true }) }
            missing += 1
            untrusted = true
            continue
          }
          // The setting was changed outside the panel after the ledger wrote
          // it. The live value is the truth until an official answer lands.
          fields[field] = { ...row, value: live, source: 'user', confidence: 'high', external: true, missing: false }
          untrusted = true
          hasUser = true
          continue
        }
        fields[field] = { ...row, missing: false }
        if (row.source !== 'official') untrusted = true
        if (row.source === 'user') hasUser = true
        if (row.source === 'models.dev') rank = Math.min(rank, row.confidence === 'low' ? 1 : 2)
      }
      if (!untrusted) continue
      models.push({
        provider,
        displayName: target.displayName,
        id,
        name: record.name ?? id,
        family: record.family,
        modality: record.modality,
        firstSeenAt: record.firstSeenAt,
        upstreamCreatedAt: record.upstreamCreatedAt,
        fields,
        missing,
        pending: true,
        status: hasUser ? 'user' : missing > 0 ? 'missing' : 'pending',
        confidence: rank === 1 ? 'low' : rank === 2 ? 'medium' : hasUser ? 'user' : 'medium',
        log: Array.isArray(record.log) ? record.log.slice(-10).reverse() : [],
        stale: record.stale === true,
      })
    }
  }
  models.sort((left, right) => (right.firstSeenAt ?? 0) - (left.firstSeenAt ?? 0))
  return {
    pendingCount: models.length,
    models,
    logs: metadata.logs.slice(-200).reverse(),
    fetchedAt: metadata.fetchedAt,
    stale: metadata.stale === true,
    error: metadata.error,
    lastSync: metadata.lastSync,
  }
}

/** Read the different shapes of a host listing without mixing route defaults into evidence. */
function listedValue(row, name) {
  if (!row) return undefined
  if (name === 'name' && row.name === row.id) return undefined
  if (name === 'input') return reviewInput(row.input ?? row.inputModalities)
  const raw = row[name] ?? (name === 'contextWindow' ? row.context?.contextWindow :
    name === 'maxTokens' ? row.defaultMaxTokens : undefined)
  return validFieldValue(name, raw)
}

/** Equal values alone are not ownership proof. For an explicit list the
 * stored source and route must both match, even for display names. */
export function localFieldState({ value, ledger, identity, explicit = false }) {
  const linked = explicit
    ? ledger?.routeIdentity === identity && ['official', 'host', 'models.dev', 'user'].includes(ledger?.source)
    : !ledger?.routeIdentity || ledger.routeIdentity === identity
  const matches = linked && isLedgerObject(ledger) && isDeepStrictEqual(value, ledger.value)
  const external = matches ? ledger.external === true : value !== undefined || ledger?.value !== undefined
  const locked = external || (matches && (ledger.reviewPinned === true || ledger.source === 'user' ||
    ledger.mode === 'manual' || ledger.mode === 'once' || ledger.mode === 'keep'))
  const source = external ? 'user' : matches ? ledger.source : undefined
  return { external, locked, source, matches }
}

// RC4 only supplies a protocol for extra IDs when every catalog entry agrees.
export function sharedCatalogApi(models) {
  const first = models?.[0]?.api
  return first && models.every((row) => row.api === first) ? first : undefined
}

/** Only display live route data. A listing's per-model address and protocol
 * are suggestions, never evidence of where a configured model is called. */
function installedConnection(target, native, effective, sharedApi) {
  const protocol = target.adapter === 'deepseek' ? 'anthropic-messages'
    : target.api ?? native?.api ?? effective?.api ?? sharedApi
  const base = target.adapter === 'deepseek' ? target.messagesBaseURL ?? target.listingBaseURL
    : target.configuredBaseURL ?? target.requestBaseURL
  const source = originOf(base ?? target.baseURL)
  const url = safeAdoptionURL(target.adapter === 'deepseek' ? base :
    target.configuredBaseURL ?? native?.baseUrl ?? target.requestBaseURL ?? target.baseURL)
  return {
    ...(typeof protocol === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(protocol) ? { protocol } : {}),
    ...(source && originOf(url) === source ? { callBaseURL: url } : {}),
  }
}

/** A listing may contain the same ID on a different wire protocol or
 * origin. Ignore that row for unattended updates on this installed route. */
export function upstreamMatchesRoute(model, target, { native, effective, listingProtocol, sharedApi } = {}) {
  if (!model || model.connectionRejected || (target.adapter === 'deepseek' && model.blocked)) return false
  const { protocol, callBaseURL } = installedConnection(target, native, effective, sharedApi)
  if (model.connectionKeys !== undefined) {
    return Boolean(protocol && callBaseURL && Array.isArray(model.connectionKeys) &&
      model.connectionKeys.includes(adoptionFingerprint({ api: protocol, baseURL: callBaseURL })))
  }
  if (model.baseURL !== undefined && (!callBaseURL || safeAdoptionURL(model.baseURL) !== callBaseURL)) return false
  if (model.api !== undefined) return model.api === protocol

  // Directory discovery may have fallen back to another wire protocol.
  // An ID alone is only meaningful in the matching directory. Responses
  // and Completions share GET /models. DeepSeek has a dedicated directory.
  if (target.adapter === 'deepseek') return listingProtocol === 'deepseek-models'
  if (!protocol || !listingProtocol) return false
  const directory = (api) => api === 'openai-responses' ? 'openai-completions'
    : api === 'generative' ? 'google-generative-ai' : api
  return directory(protocol) === directory(listingProtocol)
}

/** Source values are independent from the setting that currently wins. A
 * user lock changes write permission, never the supplier's latest evidence.
 */
export function reviewModels(target, context, requestedIds) {
  const { routeIdentity, check, records, gatewayOffline, modelsDevIndex, overrides, adopted } = context
  const provider = target.provider
  const sourceProvider = adopted?.sourceProvider ?? provider
  const catalog = new Map((check?.catalog ?? []).map((model) => [model.id, model]))
  const published = new Map((target.effectiveModels ?? []).map((model) => [String(model.id), model]))
  const native = new Map((context.nativeModels ?? []).map((model) => [String(model.id), model]))
  const sharedApi = sharedCatalogApi(context.nativeModels)
  const entries = new Map((target.modelEntries ?? []).filter((row) => typeof row?.id === 'string').map((row) => [row.id, row]))
  const offered = new Set((check?.added ?? []).map((row) => row.id))
  const blocked = new Map((check?.added ?? []).filter((row) => row.blocked).map((row) => [row.id, row.blocked]))
  const gone = new Set(check?.status === 'ok' && check.complete ? check.gone : [])
  const configured = new Set(target.effectiveIds)
  const ids = new Set([...configured, ...entries.keys(), ...(adopted ? [] : catalog.keys())])
  const selected = requestedIds === undefined ? [...ids] : requestedIds.filter((id) => ids.has(id))
  const fieldsForTarget = metadataFieldsFor(target)
  const unsupportedFields = METADATA_FIELDS.filter((field) => !fieldsForTarget.includes(field))
  const account = provider === 'deepseek-account' && target.settingsPath?.length === 1
  return selected.filter(safeLedgerKey).map((id) => {
    const record = Object.hasOwn(records ?? {}, id) ? records[id] : undefined
    const entry = entries.get(id)
    const installed = configured.has(id) || entry !== undefined
    const effective = published.get(id)
    const builtIn = native.get(id) ?? (!target.explicitModels && (target.adapter === 'deepseek' || account) ? effective : undefined)
    const temporary = adopted?.modelId === id ? adopted : undefined
    const allowTemporaryEdit = temporary && temporary.status !== 'superseded' && context.allowAdopt &&
      !context.sourceInstalled && !native.has(id)
    const readonly = !installed || account || (adopted && !allowTemporaryEdit)
    const writeMode = readonly ? 'none' : temporary ? 'adopt'
      : entry && !target.hasModelOverrides ? 'review'
      : !target.explicitModels && builtIn && target.adapter === 'pi-ai' ? 'override' : 'none'
    const upstream = catalog.get(id)
    const canApply = !upstream?.connectionRejected && !installed && !account && !target.hasModelOverrides && check?.status === 'ok' &&
      offered.has(id) && (!blocked.has(id) || (target.adapter === 'pi-ai' && blocked.get(id) === '待补上下文窗口和最大输出'))
    const canAdopt = Boolean(allowTemporaryEdit || (!upstream?.connectionRejected && !installed && !account && !canApply &&
      context.allowAdopt && check?.status === 'ok' && offered.has(id) && !native.has(id) &&
      (blocked.has(id) || target.hasModelOverrides)))
    // catalog.input may have been filled from DSH. Only reviewFacts proves
    // an actual upstream declaration for that field.
    const facts = check?.status === 'ok' ? check.reviewFacts?.[id] : undefined
    const exact = modelsDevIndex && lookupModelsDev(modelsDevIndex, sourceProvider, id)?.model
    const aggregate = exact && metadataFor(modelsDevIndex, sourceProvider, id)
    const fields = {}
    const issues = []
    for (const name of fieldsForTarget) {
      const key = entryFieldFor(target, name)
      const raw = entry ? entry[key] : target.modelOverrides?.[id]?.[key]
      const actual = validFieldValue(name, raw)
      const inherited = !entry && !temporary
      // In 4.1.1 optional fields could be absent. An absent field is never
      // an implicit manual choice. An explicit false is a real saved value.
      const ownership = temporary
        ? temporary.fields?.[name] === undefined ? undefined : {
          ...temporary.decisions?.[name], value: temporary.fields[name], mode: temporary.decisions?.[name]?.mode ?? 'manual',
        }
        : inherited ? overrides?.[id]?.fields?.[name] : record?.fields?.[name]
      const state = localFieldState({
        value: actual, ledger: ownership, identity: routeIdentity, explicit: Boolean(entry && !temporary),
      })
      const official = check?.status !== 'ok' || upstream?.connectionRejected ? undefined : name === 'name' ? listedValue(upstream, name)
        : listedValue(facts, name) ?? (name === 'input' ? undefined : listedValue(upstream, name))
      const host = listedValue(builtIn, name)
      const community = name === 'name' ? listedValue(exact, name) : listedValue(aggregate, name)
      const sources = { official, host, 'models.dev': community, user: state.locked ? actual : undefined }
      const candidateSource = ['official', 'host', 'models.dev'].find((source) => sources[source] !== undefined)
      const candidate = sources[candidateSource]
      const fallback = name === 'contextWindow' ? target.defaultContextWindow : name === 'maxTokens' ? target.defaultMaxTokens : undefined
      const value = installed ? actual ?? listedValue(effective, name) ?? host ?? fallback : undefined
      const source = state.source ?? (state.matches && ownership.candidateSource ? ownership.candidateSource
        : state.locked ? 'user' : state.matches ? 'official' : value !== undefined ? 'host' : undefined)
      const acknowledged = state.matches && ownership.acknowledged?.source === candidateSource &&
        candidate !== undefined && isDeepStrictEqual(ownership.acknowledged?.value, candidate)
      const editable = canApply || canAdopt || writeMode !== 'none'
      const different = candidate !== undefined && value !== undefined && !isDeepStrictEqual(value, candidate)
      const missing = REVIEW_REQUIRED.includes(name) && value === undefined && (installed || candidate === undefined)
      fields[name] = {
        value, source, sources, candidate, latest: candidate, candidateSource,
        mode: state.external ? 'manual' : ownership?.mode ?? (state.locked ? 'manual' : 'follow'),
        locked: state.locked, external: state.external, acknowledged, editable, missing, different,
      }
      if (different && !acknowledged) issues.push({ kind: 'conflict', field: name, value: candidate })
      else if (missing || (installed && name === 'name' && value === undefined && candidate !== undefined)) {
        issues.push({ kind: 'missing', field: name })
      }
    }
    for (const name of unsupportedFields) {
      fields[name] = {
        value: undefined, source: undefined, sources: {}, observed: undefined, candidate: undefined,
        candidateSource: undefined, editable: false, locked: false, missing: false, unsupported: true,
      }
    }
    if (blocked.has(id) && !installed) issues.push({ kind: 'route', text: blocked.get(id) })
    if (gatewayOffline) issues.push({ kind: 'gateway' })
    if (gone.has(id) || record?.stale === true) {
      issues.push({ kind: 'absent', ...(record?.stale === true ? { text: '内置目录已不再列出该模型' } : {}) })
    }
    // Include all evidence, even an optional field which generated no issue.
    // Expose a digest rather than route details in the API.
    const connection = installed ? installedConnection(target, temporary ? undefined : builtIn, effective, temporary ? undefined : sharedApi) : {}
    const fingerprint = createHash('sha256').update(JSON.stringify([
      routeIdentity, id, issues, fields, writeMode, canApply, canAdopt, connection,
      upstream?.api, upstream?.baseURL, upstream?.connectionKeys, upstream?.connectionRejected, check?.protocol,
    ])).digest('hex')
    const previousDecision = record?.reviewDecision
    const ignored = previousDecision?.action === 'ignore' && previousDecision.routeIdentity === routeIdentity
      ? previousDecision.signatures : []
    const pendingOrdinary = ordinaryReminderSignatures({ issues, fields, installed }).some((signature) => !ignored?.includes(signature))
    const conflict = issues.some(({ kind }) => kind === 'conflict')
    const evidence = Object.values(fields).some((field) => field.candidate !== undefined || field.source === 'host')
    const level = !evidence || Object.values(fields).some((field) => field.different) ? 'unverified'
      : REVIEW_REQUIRED.every((name) => fields[name].candidateSource === 'official') ? 'official' : 'partial'
    const editableFields = fieldsForTarget.filter((name) => fields[name].editable)
    const grade = ['A', 'B', 'C', 'D'][Math.max(...fieldsForTarget.map((name) =>
      ({ official: 0, host: 1, 'models.dev': 2 })[fields[name].candidateSource] ?? 3))]
    return {
      provider, routeKey: target.key, id, displayName: target.displayName, installed, writeMode, editableFields, canApply, canAdopt,
      ...(temporary ? { sourceProvider, temporary: true } : {}),
      ...(blocked.has(id) && !installed ? { blocked: blocked.get(id) } : {}),
      name: fields.name.value ?? upstream?.name ?? id,
      fields, issues, fingerprint, level, grade,
      ...(unsupportedFields.length === 0 ? {} : { unsupportedFields }),
      pending: !account && (installed ? writeMode !== 'none' && (conflict || pendingOrdinary)
        : offered.has(id) && check?.status === 'ok' && pendingOrdinary),
      canIgnore: !account && !temporary && pendingOrdinary &&
        (installed ? writeMode !== 'none' : offered.has(id) && check?.status === 'ok'),
      keepable: writeMode === 'review' && conflict,
      edited: Object.values(fields).some((field) => field.locked),
      canWrite: writeMode === 'review',
      canRevert: writeMode === 'review' && Object.values(record?.fields ?? {}).some((field) =>
        field?.source === 'models.dev' && !field.reviewPinned && (!field.routeIdentity || field.routeIdentity === routeIdentity)),
      revision: target.revision,
      reviewRevision: record?.reviewRevision ?? 0,
      updatedAt: Math.max(check?.lastSuccessAt ?? (check?.status === 'ok' ? check.at : 0), record?.log?.at(-1)?.at ?? 0),
      inputAvailable: reviewInput(effective?.inputModalities ?? entry?.[entryFieldFor(target, 'input')]),
      ...connection,
    }
  })
}

export function reviewHistory(checks, journal, logs) {
  const latest = Object.entries(checks).flatMap(([provider, check]) => check?.at && !journal.some((row) => row.type === 'check' && row.provider === provider && row.at === check.at)
    ? [{ at: check.at, provider, type: 'check', status: check.status, title: check.status === 'ok' ? `检查 ${check.upstreamCount} 个模型` : check.status === 'no-endpoint' ? '缺少目录端点' : '目录检查失败' }]
    : [])
  return [...journal, ...latest, ...logs.map((row) => ({
    ...row, type: 'field', title: row.message, model: row.modelId,
  }))].sort((left, right) => right.at - left.at).slice(0, 200)
}
