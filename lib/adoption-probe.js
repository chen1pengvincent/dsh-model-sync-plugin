/** One explicitly requested, potentially billable chat test. Never called by saving. */

import { randomUUID } from 'node:crypto'

import { authHeaders } from './discovery.js'
import { completionsCompat } from './gateway/protocol.js'
import { request } from './http.js'

const PROBE_TIMEOUT_MS = 15_000

/** Join a base URL prefix with a path while keeping its query string. */
function joinURL(baseURL, suffix) {
  const raw = String(baseURL ?? '').trim()
  const cut = raw.indexOf('?')
  const trimmed = (cut === -1 ? raw : raw.slice(0, cut)).replace(/\/+$/, '')
  const query = cut === -1 ? '' : raw.slice(cut + 1)
  const url = `${trimmed}${suffix}`
  return query.length === 0 ? url : `${url}${url.includes('?') ? '&' : '?'}${query}`
}

/** Exact chat endpoint for one protocol. */
export function probeUrl(baseURL, api, modelId) {
  if (api === 'openai-completions') return joinURL(baseURL, '/chat/completions')
  if (api === 'openai-responses') return joinURL(baseURL, '/responses')
  if (api === 'anthropic-messages') {
    const raw = String(baseURL ?? '').trim()
    const cut = raw.indexOf('?')
    const trimmed = (cut === -1 ? raw : raw.slice(0, cut)).replace(/\/+$/, '')
    const root = trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed
    const query = cut === -1 ? '' : raw.slice(cut + 1)
    const url = `${root}/v1/messages`
    return query.length === 0 ? url : `${url}?${query}`
  }
  if (api === 'google-generative-ai') {
    // DSH treats a custom endpoint as complete, including its version prefix.
    return joinURL(baseURL, `/models/${encodeURIComponent(modelId)}:generateContent`)
  }
  throw new Error(`不支持的临时接入协议：${String(api ?? '')}`)
}

/** One tiny non-streaming request body for one protocol. */
export function probeBody(api, modelId, options = {}) {
  if (api === 'openai-completions') {
    const field = completionsCompat(options).maxTokensField
    return { model: modelId, messages: [{ role: 'user', content: 'ping' }], [field]: 8, stream: false }
  }
  if (api === 'openai-responses') {
    return { model: modelId, input: 'ping', max_output_tokens: 16 }
  }
  if (api === 'anthropic-messages') {
    return { model: modelId, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] }
  }
  if (api === 'google-generative-ai') {
    return { contents: [{ role: 'user', parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 8 } }
  }
  throw new Error(`不支持的临时接入协议：${String(api ?? '')}`)
}

// Return a bounded classification only. Upstreams sometimes echo the entire
// request, including headers, in an otherwise ordinary JSON error.message.
export function publicProbeResult(result) {
  const status = Number.isInteger(result?.status) && result.status >= 100 && result.status <= 599 ? result.status : 0
  const ms = Number.isFinite(result?.ms) ? Math.max(0, Math.round(result.ms)) : undefined
  if (result?.ok === true && status >= 200 && status < 300) return { ok: true, status, ms }
  const reason = status === 401 || status === 403 ? '凭证或访问权限受限'
    : status === 402 || result?.kind === 'quota' ? '供应商提示额度不足或需要付费'
      : status === 429 ? '调用受限，请稍后再试或检查额度'
        : status === 404 ? '模型或接口不存在'
          : status === 0 ? '网络连接失败、超时或已取消'
            : result?.kind === 'format' ? '响应不是 JSON 或不符合所选协议'
              : '供应商未接受本次测试'
  return { ok: false, status, ms, error: status ? `${reason}（HTTP ${status}）` : reason }
}

function answered(api, body) {
  if (api === 'openai-completions') return Array.isArray(body?.choices) && body.choices.some((c) => c?.message)
  if (api === 'openai-responses') return Array.isArray(body?.output) && body.output.length > 0
  if (api === 'anthropic-messages') return Array.isArray(body?.content) && body.content.length > 0
  return Array.isArray(body?.candidates) && body.candidates.some((c) => c?.content)
}

export async function probeChatModel(options) {
  const { api, baseURL, modelId, apiKey, signal } = options
  const url = probeUrl(baseURL, api, modelId)
  const headers = {
    ...authHeaders(api, apiKey),
    'content-type': 'application/json',
    accept: 'application/json',
    ...(options.headers ?? {}),
  }
  // OpenCode rejects requests without a session id; the host supplies one per
  // conversation, so the probe needs its own.
  let hostname
  try { hostname = new URL(url).hostname } catch { hostname = '' }
  if (hostname === 'opencode.ai' && !Object.keys(headers).some((key) => key.toLowerCase() === 'x-opencode-session')) {
    headers['x-opencode-session'] = `model-sync-probe-${randomUUID()}`
  }
  const body = JSON.stringify(probeBody(api, modelId, { provider: options.provider, compat: options.compat, baseURL }))
  const startedAt = Date.now()
  try {
    const proxy = options.proxyFor ? await options.proxyFor(url) : undefined
    const reply = await request({
      url,
      method: 'POST',
      headers,
      body,
      proxy,
      timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
      maxBytes: 256 * 1024,
      signal,
    })
    const ms = Date.now() - startedAt
    const status = reply.status
    let parsed
    try { parsed = JSON.parse(reply.text) } catch {}
    const ok = status >= 200 && status < 300 && !parsed?.error && answered(api, parsed)
    const detail = parsed?.error?.message ?? parsed?.error ?? parsed?.message
    const kind = typeof detail === 'string' && /quota|余额不足|额度不足|insufficient (?:balance|funds|credits)/i.test(detail)
      ? 'quota' : status >= 200 && status < 300 && !parsed?.error ? 'format' : undefined
    return publicProbeResult({ ok, status, ms, kind })
  } catch {
    return publicProbeResult({ ok: false, status: 0, ms: Date.now() - startedAt })
  }
}
