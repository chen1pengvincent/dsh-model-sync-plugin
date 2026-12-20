/**
 * Minimal live probe before writing a temporary provider.
 *
 * A protocol can be listed and still refuse chat completions (wrong path,
 * missing session header, unsupported max-token field). Writing an unprobed
 * provider would turn a clear "unavailable" into a silent runtime failure, so
 * the controller sends one tiny request on the exact protocol/baseURL it is
 * about to persist.
 */

import { randomUUID } from 'node:crypto'

import { authHeaders } from './discovery.js'
import { maskUrl, redactSecrets, request } from './http.js'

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
    const raw = String(baseURL ?? '').trim()
    const cut = raw.indexOf('?')
    const trimmed = (cut === -1 ? raw : raw.slice(0, cut)).replace(/\/+$/, '')
    const query = cut === -1 ? '' : raw.slice(cut + 1)
    const base = /\/v\d+(?:beta|alpha)?\d*$/.test(trimmed) ? trimmed : `${trimmed}/v1beta`
    return joinURL(query.length > 0 ? `${base}?${query}` : base, `/models/${encodeURIComponent(modelId)}:generateContent`)
  }
  throw new Error(`不支持的临时接入协议：${String(api ?? '')}`)
}

/** One tiny non-streaming request body for one protocol. */
export function probeBody(api, modelId) {
  if (api === 'openai-completions') {
    return { model: modelId, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8, stream: false }
  }
  if (api === 'openai-responses') {
    return { model: modelId, input: 'ping', max_output_tokens: 8 }
  }
  if (api === 'anthropic-messages') {
    return { model: modelId, max_tokens: 8, messages: [{ role: 'user', content: 'ping' }] }
  }
  if (api === 'google-generative-ai') {
    return { contents: [{ role: 'user', parts: [{ text: 'ping' }] }], generationConfig: { maxOutputTokens: 8 } }
  }
  throw new Error(`不支持的临时接入协议：${String(api ?? '')}`)
}

/** Extract a short, redacted sentence from a structured upstream error. */
function extractUpstreamError(value) {
  let text
  if (typeof value === 'string') text = value
  else if (value && typeof value === 'object' && typeof value.message === 'string') text = value.message
  if (typeof text !== 'string') return ''
  return redactSecrets(text).trim().replace(/\s+/g, ' ').slice(0, 160)
}

/**
 * Verify a model can actually answer on the protocol/baseURL about to be
 * written. Returns a result instead of throwing for expected upstream
 * refusals; transport errors are reported the same way.
 *
 * @param {object} options
 * @param {string} options.api
 * @param {string} options.baseURL
 * @param {string} options.modelId
 * @param {string} [options.apiKey]
 * @param {Record<string, string>} [options.headers]
 * @param {(url: string) => Promise<string | undefined>} [options.proxyFor]
 * @param {number} [options.timeoutMs]
 * @param {AbortSignal} [options.signal]
 */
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
  if (/(^|\.)opencode\.ai$/i.test(hostname)) headers['x-opencode-session'] = `model-sync-probe-${randomUUID()}`
  let body = JSON.stringify(probeBody(api, modelId))
  const startedAt = Date.now()
  try {
    const proxy = options.proxyFor ? await options.proxyFor(url) : undefined
    const send = () => request({
      url,
      method: 'POST',
      headers,
      body,
      proxy,
      timeoutMs: options.timeoutMs ?? PROBE_TIMEOUT_MS,
      maxBytes: 256 * 1024,
      signal,
    })
    let reply = await send()
    // Some OpenAI-compatible endpoints only accept max_completion_tokens.
    if (reply.status === 400 && api === 'openai-completions' && body.includes('"max_tokens"')) {
      const retryBody = JSON.parse(body)
      delete retryBody.max_tokens
      retryBody.max_completion_tokens = 8
      body = JSON.stringify(retryBody)
      const retry = await send().catch(() => undefined)
      if (retry !== undefined && retry.status >= 200 && retry.status < 300) reply = retry
    }
    const ms = Date.now() - startedAt
    if (reply.status >= 200 && reply.status < 300) {
      let parsed
      try { parsed = JSON.parse(reply.text) } catch { parsed = undefined }
      if (parsed === undefined || parsed === null || typeof parsed !== 'object') {
        return { ok: false, status: reply.status, ms, via: reply.via, url: maskUrl(url), error: '探活响应不是 JSON，未写入配置' }
      }
      if (parsed && typeof parsed === 'object' && parsed.error !== undefined && parsed.error !== null) {
        const detail = extractUpstreamError(parsed.error)
        return {
          ok: false, status: reply.status, ms, via: reply.via, url: maskUrl(url),
          error: `探活响应包含错误${detail ? `：${detail}` : ''}`,
        }
      }
      return { ok: true, status: reply.status, ms, via: reply.via, url: maskUrl(url) }
    }
    // Never echo an arbitrary response body: a malicious baseURL could use it
    // as an SSRF read oracle. Only a short structured error message is kept.
    let detail
    try {
      const parsed = JSON.parse(reply.text)
      detail = extractUpstreamError(parsed?.error ?? parsed?.message)
    } catch {
      detail = undefined
    }
    return {
      ok: false,
      status: reply.status,
      ms,
      via: reply.via,
      url: maskUrl(url),
      error: `探活请求被上游拒绝（HTTP ${String(reply.status)}${detail ? `：${detail}` : ''}）`,
    }
  } catch (error) {
    const ms = Date.now() - startedAt
    return {
      ok: false,
      status: 0,
      ms,
      url: maskUrl(url),
      error: `探活请求失败：${redactSecrets(error instanceof Error ? error.message : String(error))}`,
    }
  }
}
