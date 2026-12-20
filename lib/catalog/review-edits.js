/** Shared preview validation for editing a row or accepting a new candidate. */
import { isDeepStrictEqual } from 'node:util'

import { refuse } from '../host/errors.js'
import { METADATA_FIELDS, entryFieldFor, isLedgerObject, metadataFieldsFor, validFieldValue } from './model-metadata.js'

export function verifyPreview(model, request) {
  if (!model || model.routeKey !== request.routeKey || model.revision !== request.revision ||
      model.reviewRevision !== request.reviewRevision || model.fingerprint !== request.fingerprint) {
    throw refuse('模型信息、候选值或来源已变化，请重新核对。', 409)
  }
}

/** Explicit manual edits must round-trip intact. Do not quietly drop an
 * unsupported option just because a subset of the input could be saved. */
export function reviewChange(target, model, field, change) {
  if (!METADATA_FIELDS.includes(field) || !isLedgerObject(change)) throw refuse('模型字段无效。', 400)
  if (!metadataFieldsFor(target).includes(field)) {
    throw refuse('DeepSeek 路由不支持模型级推理档位，请使用路由的 reasoningEffort 设置。', 400)
  }
  const fact = model.fields[field]
  const mode = change.mode ?? (change.useCandidate === true ? 'follow' : 'manual')
  if (!['manual', 'keep', 'once', 'follow'].includes(mode)) throw refuse('无效的字段保存方式。', 400)
  const fromCandidate = mode === 'follow' || mode === 'once'
  const source = fromCandidate ? change.candidateSource : 'user'
  if (fromCandidate && (!['official', 'host', 'models.dev'].includes(source) ||
      (mode === 'follow' && source !== fact.candidateSource) || fact.sources[source] === undefined ||
      !isDeepStrictEqual(change.value, fact.sources[source]))) {
    throw refuse('候选值或来源已变化，请重新选择并预览。', 409)
  }
  if (mode === 'keep' && (fact.value === undefined ||
      (change.value !== undefined && !isDeepStrictEqual(change.value, fact.value)))) {
    throw refuse('当前值已变化，请重新核对。', 409)
  }
  const raw = mode === 'keep' ? fact.value : change.value
  const value = validFieldValue(field, raw)
  if (field === 'input' && value === undefined) throw refuse('请检查输入模态：只支持 text 与 image，至少选择一种。', 400)
  if (value === undefined || (field === 'reasoningEfforts' && !isDeepStrictEqual(value, raw))) {
    throw refuse('请检查所填写的模型字段。', 400)
  }
  return { field, key: entryFieldFor(target, field), from: fact.value, value, source, mode }
}

export function checkLimits(target, model, updated, changes) {
  if (!changes.some(({ field }) => field === 'contextWindow' || field === 'maxTokens')) return
  const context = updated.contextWindow ?? model.fields.contextWindow.value ?? target.defaultContextWindow
  const output = updated.maxTokens ?? model.fields.maxTokens.value ?? target.defaultMaxTokens
  if (context > 0 && output > context) throw refuse('最大输出不能超过上下文窗口。', 400)
  if (changes.some(({ field }) => field === 'maxTokens') && target.adapter === 'deepseek' &&
      target.modelMaxTokens > 0 && output > target.modelMaxTokens) {
    throw refuse(`超过该路由的最大输出上限 ${target.modelMaxTokens}。`, 400)
  }
}

export function reviewedField(change, fact, routeIdentity) {
  const { value, source, mode } = change
  const pinned = mode !== 'follow'
  return {
    value, source, mode, confidence: source === 'models.dev' ? 'medium' : 'high',
    at: Date.now(), reviewPinned: pinned, routeIdentity,
    ...(pinned && fact.candidate !== undefined
      ? { acknowledged: { value: fact.candidate, source: fact.candidateSource } } : {}),
  }
}

/** Resolve the exact values shown in the preview. Do not let a caller supply
 * protocol, credentials, URL, or a second model via this operation. */
export function previewAddition(target, model, request) {
  verifyPreview(model, request)
  if (!model.canApply) throw refuse('当前候选模型无法直接接入，请刷新后核对。')
  if (request.changes !== undefined && !isLedgerObject(request.changes)) throw refuse('模型字段无效。', 400)
  const changes = []
  const entry = {}
  const requested = request.changes ?? {}
  const fields = new Set([...metadataFieldsFor(target), ...Object.keys(requested)])
  for (const field of fields) {
    const fact = model.fields[field]
    const explicit = Object.hasOwn(requested, field)
    if (!explicit && fact?.candidate === undefined) continue
    const change = reviewChange(target, model, field, explicit ? requested[field] : {
      value: fact.candidate, mode: 'follow', candidateSource: fact.candidateSource,
    })
    changes.push(change)
    entry[change.key] = change.value
  }
  checkLimits(target, model, entry, changes)
  return { entry, changes, model }
}
