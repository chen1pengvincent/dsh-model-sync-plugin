/**
 * Temporary, provenance-tracked adoptions.
 *
 * The plugin normally only calibrates metadata and visibility on routes the
 * user already configured. This module holds the pure helpers for the one
 * explicit exception the user asked for:
 *
 *  - a model the installed catalog cannot resolve (mixed-protocol route) is
 *    adopted through a dedicated custom provider so it becomes usable now;
 *  - an existing installed model's field (for example a stale display name)
 *    can be temporarily overridden through `modelOverrides`.
 *
 * A manual value or one-time adoption is retained until explicitly released.
 * A temporary fix can retire when the installed catalog has the same value.
 */

import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { PROTOCOLS } from './gateway/protocols.js'

export const ADOPTION_STATE_VERSION = 1

/** Model fields the plugin is allowed to write into a temporary override. */
export const OVERRIDE_FIELDS = ['name', 'contextWindow', 'maxTokens', 'input', 'reasoningEfforts', 'compat']
const RESERVED_KEYS = new Set(['__proto__', 'prototype', 'constructor'])

/** Compat switches pi-ai accepts on openai-completions routes. */
const COMPLETIONS_COMPAT_KEYS = new Set([
  'supportsStore', 'supportsDeveloperRole', 'supportsReasoningEffort', 'supportsUsageInStreaming',
  'supportsFinishReason', 'maxTokensField', 'requiresToolResultName', 'requiresAssistantAfterToolResult',
  'requiresNonNullAssistantContent', 'requiresToolsWithToolHistory', 'requiresThinkingAsText',
  'requiresReasoningContentOnAssistantMessages', 'thinkingFormat', 'chatTemplateKwargs',
  'chatTemplateArgs', 'supportsThinkingTokenBudget', 'thinkingTokenBudgetField', 'vllmPriority',
  'supportsStrictMode', 'cacheControlFormat', 'promptCacheKeyMode', 'supportsLongCacheRetention',
])
const SHARED_COMPAT_KEYS = new Set([
  'supportsStore', 'supportsReasoningEffort', 'maxTokensField', 'supportsUsageInStreaming',
  'supportsStrictMode', 'promptCacheKeyMode', 'supportsLongCacheRetention', 'supportsFinishReason',
])

/** `scheme://host[:port]` of an absolute http(s) URL, or undefined. */
export function originOf(value) {
  if (typeof value !== 'string' || value.length === 0) return undefined
  try {
    const url = new URL(value)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
    return `${url.protocol}//${url.host}`
  } catch {
    return undefined
  }
}

/** Saved connection addresses never embed credentials, query parameters or fragments. */
export function safeAdoptionURL(value) {
  if (!originOf(value) || /[\s\\?#]/.test(value)) return undefined
  const url = new URL(value)
  if (url.username || url.password) return undefined
  return url.href.replace(/\/+$/, '')
}

/** Stable ownership mark, including headers without recording their contents. */
export function adoptionFingerprint(row) {
  const sorted = (item) => Array.isArray(item) ? item.map(sorted) : isAdoptionObject(item)
    ? Object.fromEntries(Object.keys(item).sort().map((key) => [key, sorted(item[key])]))
    : item
  return createHash('sha256').update(JSON.stringify(sorted(row))).digest('hex')
}

/**
 * Merge route-level compat switches over a sibling's validated compat, keeping
 * only keys the chosen protocol accepts. Unknown switches are dropped instead
 * of letting the host reject the whole provider row.
 */
export function mergeAdoptCompat(api, siblingCompat, routeCompat) {
  const base = isAdoptionObject(siblingCompat) ? structuredClone(siblingCompat) : {}
  if (isAdoptionObject(routeCompat)) {
    const allowed = api === 'openai-completions' ? COMPLETIONS_COMPAT_KEYS : SHARED_COMPAT_KEYS
    for (const [key, value] of Object.entries(routeCompat)) {
      if (value === undefined || value === null) continue
      if (!Object.hasOwn(base, key) && !allowed.has(key)) continue
      base[key] = structuredClone(value)
    }
  }
  return Object.keys(base).length === 0 ? undefined : base
}

/** @param {unknown} value */
export function isAdoptionObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether a field value carries real data rather than schema-default empties. */
export function hasMeaningfulValue(value) {
  if (value === undefined || value === null) return false
  if (Array.isArray(value)) return value.length > 0
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'object') return Object.values(value).some(hasMeaningfulValue)
  return true
}

/** Strip schema-default empty keys so only real override fields remain. */
export function meaningfulFields(value) {
  if (!isAdoptionObject(value)) return {}
  return Object.fromEntries(Object.entries(value).filter(([, fieldValue]) => hasMeaningfulValue(fieldValue)))
}

export function emptyAdoptions() {
  return { version: ADOPTION_STATE_VERSION, providers: {}, overrides: {} }
}

/**
 * Bring a stored adoption ledger into a shape callers can trust without
 * throwing. Unknown/garbage slots are dropped; known ones are shallow-cloned.
 */
export function normalizeAdoptions(value) {
  const source = isAdoptionObject(value) ? value : {}
  const providers = {}
  if (isAdoptionObject(source.providers)) {
    for (const [providerId, raw] of Object.entries(source.providers)) {
      if (!isAdoptionObject(raw) || RESERVED_KEYS.has(providerId)) continue
      const sourceProvider = typeof raw.sourceProvider === 'string' ? raw.sourceProvider : ''
      const modelId = typeof raw.modelId === 'string' ? raw.modelId : ''
      if (!providerId || !sourceProvider || !modelId) continue
      providers[providerId] = {
        // v4.1.1 also kept copies of request headers. Migrate only a checksum.
        headerFingerprint: raw.headerFingerprint ?? (raw.headers ? adoptionFingerprint(raw.headers) : undefined),
        fingerprint: raw.fingerprint,
        sourceIdentity: typeof raw.sourceIdentity === 'string' ? raw.sourceIdentity : undefined,
        autoHidden: raw.autoHidden === true,
        manual: raw.manual === true,
        decisions: isAdoptionObject(raw.decisions) ? structuredClone(raw.decisions) : {},
        model: raw.model,
        compat: raw.compat,
        provider: providerId,
        sourceProvider,
        modelId,
        api: typeof raw.api === 'string' ? raw.api : '',
        baseURL: safeAdoptionURL(raw.baseURL) ?? '',
        apiKeyEnv: typeof raw.apiKeyEnv === 'string' ? raw.apiKeyEnv : undefined,
        compatSource: typeof raw.compatSource === 'string' ? raw.compatSource : undefined,
        fields: isAdoptionObject(raw.fields) ? { ...raw.fields } : {},
        status: raw.status === 'superseded' ? 'superseded' : 'active',
        createdAt: Number.isFinite(raw.createdAt) ? raw.createdAt : undefined,
        updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : undefined,
        supersededAt: Number.isFinite(raw.supersededAt) ? raw.supersededAt : undefined,
      }
    }
  }
  const overrides = {}
  if (isAdoptionObject(source.overrides)) {
    for (const [providerId, rawModels] of Object.entries(source.overrides)) {
      if (!isAdoptionObject(rawModels) || RESERVED_KEYS.has(providerId)) continue
      const models = {}
      for (const [modelId, raw] of Object.entries(rawModels)) {
        if (!isAdoptionObject(raw) || RESERVED_KEYS.has(modelId)) continue
        const fields = {}
        if (isAdoptionObject(raw.fields)) {
          for (const [field, entry] of Object.entries(raw.fields)) {
            if (!OVERRIDE_FIELDS.includes(field) || !isAdoptionObject(entry)) continue
            if (entry.value === undefined || entry.baseValue === undefined) continue
            fields[field] = {
              value: structuredClone(entry.value),
              baseValue: structuredClone(entry.baseValue),
              ...(entry.originalValue !== undefined ? { originalValue: structuredClone(entry.originalValue) } : {}),
              mode: ['manual', 'once', 'follow', 'temporary'].includes(entry.mode) ? entry.mode : 'temporary',
              ...(typeof entry.routeIdentity === 'string' ? { routeIdentity: entry.routeIdentity } : {}),
              ...(typeof entry.profileFingerprint === 'string' ? { profileFingerprint: entry.profileFingerprint } : {}),
              ...(typeof entry.candidateSource === 'string' ? { candidateSource: entry.candidateSource } : {}),
              ...(isAdoptionObject(entry.acknowledged) ? { acknowledged: structuredClone(entry.acknowledged) } : {}),
              createdAt: Number.isFinite(entry.createdAt) ? entry.createdAt : undefined,
            }
          }
        }
        if (Object.keys(fields).length === 0) continue
        models[modelId] = {
          ...raw,
          fields,
          updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : undefined,
        }
      }
      if (Object.keys(models).length > 0) overrides[providerId] = models
    }
  }
  return { version: ADOPTION_STATE_VERSION, providers, overrides }
}

/** Lowercase, provider-id-safe slug for one model id. */
export function slugPart(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28)
}

/**
 * Deterministic dedicated provider id for one adopted model. Keeps the source
 * provider readable while staying lowercase and stable across restarts.
 */
export function deriveProviderId(sourceProvider, modelId) {
  const source = slugPart(sourceProvider)
  const model = slugPart(modelId)
  const base = `${source}-adopted${model ? `-${model}` : ''}`
  if (base.length <= 56) return base
  const digest = createHash('sha256').update(`${sourceProvider}\u0000${modelId}`).digest('hex').slice(0, 8)
  return `${base.slice(0, 47)}-${digest}`
}

/** Pick an unused provider id, never overwriting an existing route. */
export function uniqueProviderId(base, taken) {
  const existing = new Set((Array.isArray(taken) ? taken : []).map((id) => String(id)))
  if (!existing.has(base)) return base
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${base}-${index}`
    if (!existing.has(candidate)) return candidate
  }
  return `${base}-${createHash('sha256').update(base).digest('hex').slice(0, 6)}`
}

function commonPrefixLength(left, right) {
  const length = Math.min(left.length, right.length)
  let index = 0
  while (index < length && left[index] === right[index]) index += 1
  return index
}

/**
 * Find the closest installed sibling model whose wire compatibility switches
 * can seed a new derived provider. A new model is normally a variant of an
 * existing family id (`...-flash-fast` beside `...-flash`), so the longest
 * shared prefix is both easy to explain and deterministic.
 */
export function findCompatSibling(nativeModels, modelId, api = undefined) {
  const models = (Array.isArray(nativeModels) ? nativeModels : [])
    .filter((model) => model && typeof model.id === 'string' && model.id !== modelId)
    .filter((model) => api === undefined || model.api === undefined || model.api === api)
  let best
  for (const model of models) {
    const prefix = commonPrefixLength(String(model.id), String(modelId))
    if (prefix < 4) continue
    if (best === undefined || prefix > best.prefix) best = { prefix, model }
  }
  if (best === undefined) return undefined
  const compat = isAdoptionObject(best.model.compat) && Object.keys(best.model.compat).length > 0
    ? structuredClone(best.model.compat)
    : undefined
  return { id: best.model.id, api: best.model.api, compat }
}

/**
 * Read a field from an installed catalog model with the same key names DSH's
 * pi-ai resolver uses.
 */
export function nativeFieldValue(model, field) {
  if (!isAdoptionObject(model)) return undefined
  if (field === 'input') {
    return Array.isArray(model.input) && model.input.length > 0 ? [...model.input] : undefined
  }
  return model[field]
}

/** Whether two field values are the same for supersede purposes. */
export function sameFieldValue(left, right) {
  return isDeepStrictEqual(left ?? null, right ?? null)
}

/** An incompatible upstream limit must not block unrelated scheduled edits. */
export function skipConflictingLimits(changes, current, fallback = {}) {
  if (!changes || (!changes.maxTokens && !changes.contextWindow)) return
  const output = changes.maxTokens?.value ?? current.maxTokens ?? fallback.maxTokens
  const context = changes.contextWindow?.value ?? current.contextWindow ?? fallback.contextWindow
  if (output > context) {
    delete changes.maxTokens
    delete changes.contextWindow
  }
}

function firstPositiveInt(...candidates) {
  for (const value of candidates) {
    if (typeof value === 'number' && Number.isInteger(value) && value > 0) return value
  }
  return undefined
}

function nonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * Build the model entry for a derived custom provider. Mirrors the fields DSH
 * pi-ai accepts on `models` entries; rejects values the host would refuse.
 */
export function buildAdoptedModelEntry(input) {
  const id = nonEmptyString(input?.id)
  if (id === undefined) throw new Error('模型 id 为空')
  const rawName = nonEmptyString(input.name)
  if (input.name !== undefined && (!rawName || /[\u0000-\u001f\u007f]/.test(input.name))) throw new Error('模型显示名无效')
  if (rawName !== undefined && rawName.length > 200) throw new Error('模型显示名过长')
  const contextWindow = firstPositiveInt(input.contextWindow)
  const maxTokens = firstPositiveInt(input.maxTokens)
  if (contextWindow === undefined || contextWindow > 1_000_000_000) throw new Error('缺少有效的上下文窗口（不超过 1,000,000,000 的正整数）')
  if (maxTokens === undefined || maxTokens > 1_000_000_000) throw new Error('缺少有效的最大输出（不超过 1,000,000,000 的正整数）')
  if (maxTokens > contextWindow) throw new Error('最大输出不能超过上下文窗口')
  const entry = {
    id,
    ...(rawName === undefined ? {} : { name: rawName }),
    contextWindow,
    maxTokens,
  }
  if (input.input !== undefined) {
    if (!Array.isArray(input.input) || !input.input.length || input.input.some((item) => !['text', 'image'].includes(item))) {
      throw new Error('输入能力不能为空，且只支持 text/image')
    }
    entry.input = ['text', 'image'].filter((item) => input.input.includes(item))
  }
  if (input.reasoningEfforts === false || (isAdoptionObject(input.reasoningEfforts) &&
      Object.keys(input.reasoningEfforts).length === 1 && Object.hasOwn(input.reasoningEfforts, 'off'))) {
    entry.reasoningEfforts = false
  } else if (isAdoptionObject(input.reasoningEfforts)) {
    const allowed = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    const efforts = {}
    for (const [level, wire] of Object.entries(input.reasoningEfforts)) {
      if (!allowed.has(level) || typeof wire !== 'string' || wire.length === 0 || wire.length > 64 || /[\r\n]/.test(wire)) throw new Error('推理档位无效')
      efforts[level] = wire
    }
    if (!Object.keys(efforts).some((level) => level !== 'off' && efforts[level] != null)) throw new Error('至少保留一个有效的推理档位')
    entry.reasoningEfforts = efforts
  } else if (input.reasoningEfforts !== undefined) {
    throw new Error('推理档位无效')
  }
  return entry
}

/**
 * Build one complete custom-provider row. Only credential *references* and
 * non-secret compatibility switches are copied from the source route.
 */
export function buildAdoptedProviderRow(input) {
  const sourceDisplayName = nonEmptyString(input.sourceDisplayName)
  const displayName = nonEmptyString(input.displayName)
    ?? `${sourceDisplayName ?? input.sourceProvider} · 临时接入`
  if (/[\u0000-\u001f\u007f]/.test(displayName)) throw new Error('供应商显示名无效')
  if (displayName.length > 120) throw new Error('供应商显示名过长')
  const row = {
    displayName,
    apiKeyEnv: nonEmptyString(input.apiKeyEnv),
    api: nonEmptyString(input.api),
    baseURL: nonEmptyString(input.baseURL),
    models: [buildAdoptedModelEntry(input.model)],
  }
  if (row.apiKeyEnv === undefined) throw new Error('源供应商没有可引用的 API Key 凭证引用，无法安全创建临时供应商')
  if (row.api === undefined) throw new Error('缺少模型调用协议')
  if (row.baseURL === undefined) throw new Error('缺少模型调用地址')
  if (!safeAdoptionURL(row.baseURL)) throw new Error('模型调用地址需要是不含凭证、查询参数和片段的 http(s) URL')
  if (isAdoptionObject(input.headers)) {
    const headers = Object.fromEntries(Object.entries(input.headers)
      .filter(([key, value]) => typeof key === 'string' && key.length > 0 && typeof value === 'string'))
    if (Object.keys(headers).length > 0) row.headers = headers
  }
  if (isAdoptionObject(input.compat) && Object.keys(input.compat).length > 0) {
    row.compat = structuredClone(input.compat)
  }
  return row
}

/** Mixed catalogs often have a discovery-only prefix. Never offer it as the
 * chat endpoint when installed models give a specific route per protocol. */
export function adoptionURLs(target, nativeModels = []) {
  const source = originOf(target.configuredBaseURL ?? target.requestBaseURL ?? target.baseURL)
  const configured = safeAdoptionURL(target.configuredBaseURL)
  const result = {}
  for (const api of PROTOCOLS) {
    const addresses = new Set(nativeModels.filter((row) => row?.api === api)
      .map((row) => safeAdoptionURL(row.baseUrl)).filter((url) => url && originOf(url) === source))
    if (configured) result[api] = configured
    else if (addresses.size === 1) result[api] = [...addresses][0]
  }
  return result
}

/** Candidate defaults shown in the panel for a blocked upstream model. */
export function suggestionForCandidate({ target, model, check, nativeModels }) {
  if (!target || !model || model.connectionRejected || typeof model.id !== 'string') return undefined
  const configured = nonEmptyString(target.configuredBaseURL)
  const requestBase = nonEmptyString(target.requestBaseURL)
  const routeBase = nonEmptyString(target.baseURL)
  const sourceOrigin = originOf(configured) ?? originOf(requestBase) ?? originOf(routeBase)
  if (Array.isArray(model.connectionKeys)) {
    // Never combine the first listed address with an unrelated protocol.
    const known = adoptionURLs(target, nativeModels)
    const choices = [...new Set([target.api, check?.protocol, ...PROTOCOLS])].filter((api) => PROTOCOLS.includes(api))
    const matched = choices.flatMap((api) => [known[api], requestBase, routeBase, model.baseURL]
      .map(safeAdoptionURL).filter((url) => url && originOf(url) === sourceOrigin)
      .map((baseURL) => ({ api, baseURL })))
      .find((pair) => model.connectionKeys.includes(adoptionFingerprint(pair)))
    if (!matched) return undefined
    model = { ...model, ...matched }
  }
  const modelBase = nonEmptyString(model.baseURL)
  const trustedURL = safeAdoptionURL(modelBase)
  const trusted = trustedURL && sourceOrigin && originOf(trustedURL) === sourceOrigin
  const protocols = new Set((nativeModels ?? []).filter((row) =>
    trusted && safeAdoptionURL(row?.baseUrl) === trustedURL && PROTOCOLS.includes(row?.api))
    .map((row) => row.api))
  const closest = findCompatSibling(nativeModels, model.id)
  const api = [!modelBase || trusted ? model.api : undefined, protocols.size === 1 ? [...protocols][0] : undefined,
    !modelBase ? closest?.api : undefined, target.api, check?.protocol].find((key) => PROTOCOLS.includes(key)) ?? 'openai-completions'
  const sibling = findCompatSibling(nativeModels, model.id, api)
  const siblingURL = safeAdoptionURL(nativeModels?.find((row) => row?.id === sibling?.id && row?.api === api)?.baseUrl)
  let baseURL
  // An upstream listing can advertise any base_url. Only accept it when it is
  // same-origin with the source route, otherwise the source API key could be
  // sent to an arbitrary (including loopback/internal) endpoint.
  if (trusted) {
    baseURL = trustedURL
  } else {
    const native = siblingURL && originOf(siblingURL) === sourceOrigin ? siblingURL : adoptionURLs(target, nativeModels)[api]
    baseURL = configured ?? (modelBase === undefined ? native ?? requestBase ?? routeBase : requestBase)
  }
  baseURL = safeAdoptionURL(baseURL)
  if (sourceOrigin === undefined || originOf(baseURL) !== sourceOrigin) baseURL = undefined
  const compat = mergeAdoptCompat(api, sibling?.compat, target.compat)
  const input = Array.isArray(model.input) ? [...model.input] : Array.isArray(model.inputModalities) ? [...model.inputModalities] : undefined
  return {
    providerId: deriveProviderId(target.provider, model.id),
    api,
    ...(baseURL === undefined ? {} : { baseURL }),
    name: nonEmptyString(model.name) ?? model.id,
    contextWindow: firstPositiveInt(model.contextWindow, target.defaultContextWindow),
    maxTokens: firstPositiveInt(model.maxTokens, target.defaultMaxTokens),
    ...(input === undefined ? {} : { input }),
    ...(model.reasoningEfforts === false || isAdoptionObject(model.reasoningEfforts) ? { reasoningEfforts: structuredClone(model.reasoningEfforts) } : {}),
    ...(compat === undefined ? {} : { compat, compatFrom: sibling?.id }),
  }
}

/** Human-readable field label for history and errors. */
export function overrideFieldLabel(field) {
  return ({ name: '显示名', contextWindow: '上下文窗口', maxTokens: '最大输出', input: '输入模态', reasoningEfforts: '推理档位', compat: '协议兼容项' })[field] ?? field
}
