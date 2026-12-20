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
 * Every write is tagged with the source value it replaced. When the host's
 * installed catalog later ships the same value (or a newer one), the
 * controller removes only the plugin-owned override; user-authored fields are
 * never touched.
 */

import { createHash } from 'node:crypto'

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
        ...raw,
        provider: providerId,
        sourceProvider,
        modelId,
        api: typeof raw.api === 'string' ? raw.api : '',
        baseURL: typeof raw.baseURL === 'string' ? raw.baseURL : '',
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
  return JSON.stringify(left ?? null) === JSON.stringify(right ?? null)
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
    if (!Array.isArray(input.input) || !input.input.includes('text')) {
      throw new Error('输入能力必须包含 text，且只支持 text/image')
    }
    const inputModes = [...new Set(input.input.filter((item) => item === 'text' || item === 'image'))]
    entry.input = ['text', ...inputModes.filter((item) => item !== 'text')]
  }
  if (isAdoptionObject(input.reasoningEfforts)) {
    const allowed = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    const efforts = {}
    for (const [level, wire] of Object.entries(input.reasoningEfforts)) {
      if (!allowed.has(level) || (wire !== null && (typeof wire !== 'string' || wire.length === 0 || wire.length > 64))) continue
      efforts[level] = wire
    }
    if (Object.keys(efforts).length > 0) entry.reasoningEfforts = efforts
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
  if (originOf(row.baseURL) === undefined) throw new Error('模型调用地址需要是 http(s) URL')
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

/** Candidate defaults shown in the panel for a blocked upstream model. */
export function suggestionForCandidate({ target, model, check, nativeModels }) {
  if (!target || !model || typeof model.id !== 'string') return undefined
  const configured = nonEmptyString(target.configuredBaseURL)
  const requestBase = nonEmptyString(target.requestBaseURL)
  const routeBase = nonEmptyString(target.baseURL)
  const sourceOrigin = originOf(configured) ?? originOf(requestBase) ?? originOf(routeBase)
  const modelBase = nonEmptyString(model.baseURL)
  let baseURL
  // An upstream listing can advertise any base_url. Only accept it when it is
  // same-origin with the source route, otherwise the source API key could be
  // sent to an arbitrary (including loopback/internal) endpoint.
  if (modelBase !== undefined && (sourceOrigin === undefined || originOf(modelBase) === sourceOrigin)) {
    baseURL = modelBase
  } else {
    baseURL = configured ?? requestBase ?? (modelBase === undefined ? routeBase : undefined)
  }
  if (baseURL !== undefined && sourceOrigin !== undefined && originOf(baseURL) !== sourceOrigin) baseURL = undefined
  const api = nonEmptyString(check?.protocol) ?? nonEmptyString(target.api) ?? 'openai-completions'
  const sibling = findCompatSibling(nativeModels, model.id, api)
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
    ...(isAdoptionObject(model.reasoningEfforts) ? { reasoningEfforts: structuredClone(model.reasoningEfforts) } : {}),
    ...(compat === undefined ? {} : { compat, compatFrom: sibling?.id }),
    apiKeyEnv: target.apiEnv,
  }
}

/** Human-readable field label for history and errors. */
export function overrideFieldLabel(field) {
  return ({ name: '显示名', contextWindow: '上下文窗口', maxTokens: '最大输出', input: '输入模态', reasoningEfforts: '推理档位', compat: '协议兼容项' })[field] ?? field
}
