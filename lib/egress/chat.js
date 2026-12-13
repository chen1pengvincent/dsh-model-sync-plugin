import { AsyncLocalStorage } from 'node:async_hooks'
import { join } from 'node:path'

import { hostDispatcher, loadChatTransport } from './transport.js'

// Re-exported so scripts and tests that used the old chat.js seam keep working;
// the implementation now lives in the public-API loader module.
export { loadChatTransport }

const bridgeKey = Symbol.for('dsh-model-sync.chat-fetch.v2')
const generationPath = /(?:\/(?:chat\/completions|responses|messages)|\/models\/[^/]+:(?:streamGenerateContent|generateContent))\/?$/

function targetOf(input) {
  try {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url)
    if (url.protocol === 'https:' || url.protocol === 'http:') return url
  } catch { /* Leave invalid fetch arguments to the original implementation. */ }
}

function isLoopback(url) {
  return url.hostname === 'localhost' || url.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(url.hostname)
}

function biliUpstream(url) {
  if (!isLoopback(url) || url.protocol !== 'http:' || url.username || url.password) return
  const match = /^\/bili\/(?:(?:responses|anthropic|openai|google)\/)?(https?:\/\/.+)$/.exec(url.pathname)
  const upstream = match && targetOf(match[1] + url.search)
  if (upstream && !upstream.username && !upstream.password && generationPath.test(upstream.pathname)) return upstream
}

function scopedIterable(scope, run, next) {
  const iterable = run(scope, next)
  return {
    [Symbol.asyncIterator]() {
      const iterator = run(scope, () => iterable[Symbol.asyncIterator]?.() ?? iterable[Symbol.iterator]())
      return {
        next: (...args) => run(scope, () => iterator.next(...args)),
        return: (value) => run(scope, () => iterator.return?.(value) ?? { done: true, value }),
        throw: (reason) => run(scope, () => iterator.throw ? iterator.throw(reason) : Promise.reject(reason)),
      }
    },
  }
}

function trackStatus(scope, status) {
  try { scope.onStatus?.(status) } catch { /* Observation must not affect transport. */ }
}

const terminalCallbacks = new Set(['onComplete', 'onError', 'onUpgrade', 'onResponseEnd', 'onResponseError', 'onRequestUpgrade'])
const transportCodes = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND',
  'EAI_AGAIN', 'EPIPE', 'ETIMEDOUT', 'ABORT_ERR', 'UND_ERR_ABORTED', 'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_PRX_TLS',
  'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT',
  'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
])

function failureReason(error) {
  const causes = [error]
  // fetch can wrap socket failures in a TypeError or aggregate multiple connection attempts.
  // Only emit platform error codes and the exact HTTP status from undici's CONNECT refusal.
  for (let index = 0; index < causes.length && index < 8; index++) {
    const cause = causes[index]
    if (!cause) continue
    if (typeof cause.routingReason === 'string' && /^[a-z-]{1,64}$/.test(cause.routingReason))
      return cause.routingReason
    const status = /^Proxy response \((\d{3})\) !== 200 when HTTP Tunneling$/.exec(cause.message)?.[1]
    if (status) return 'proxy-connect-' + status
    if (cause.message === 'Proxy Authentication Required (407)') return 'proxy-connect-407'
    if (transportCodes.has(cause.code)) return cause.code
    if (cause.cause) causes.push(cause.cause)
    if (Array.isArray(cause.errors)) causes.push(...cause.errors.slice(0, 4))
  }
  return 'transport-error'
}

function routingError(reason) {
  // Reasons from system policy are identifiers. Never echo a URL with credentials in diagnostics.
  const code = typeof reason === 'string' && /^[a-z-]{1,64}$/.test(reason) ? reason : 'proxy-unavailable'
  return Object.assign(new Error(`系统代理无法完成模型请求（${code}）。`), { routingReason: code })
}

function reportFailure(scope, error, signal) {
  // Fetch also reports a caller abort or cancelled response reader to the dispatcher.
  // Undici also names CONNECT refusals AbortError. Fetch reader cancellation uses the
  // platform DOMException (code 20), while caller-supplied reasons are covered by the signal.
  if (signal?.aborted || (error?.name === 'AbortError' && error.code === 20)) return
  trackStatus(scope, { kind: 'blocked', reason: failureReason(error) })
}

function ownAgent(agent, handler, scope, signal) {
  // Fetch may transfer a streaming body or pause its reader after receiving headers. Retire the
  // proxy CONNECT pool only after final trailers, failure or upgrade. Preserve callback receivers.
  return new Proxy(handler, {
    get(original, key) {
      const member = Reflect.get(original, key, original)
      if (typeof member !== 'function') return member
      if (!terminalCallbacks.has(key)) return member.bind(original)
      return (...args) => {
        try { return member.apply(original, args) }
        finally {
          if (key === 'onError' || key === 'onResponseError') {
            const error = key === 'onError' ? args[0] : args[1]
            reportFailure(scope, error, signal)
          }
          void agent.close().catch(() => {})
        }
      }
    },
  })
}

// Policy readiness and bili reconciliation happen before fetch has seen the caller's signal.
async function waitForPolicy(operation, signal) {
  signal?.throwIfAborted()
  const result = operation()
  if (!signal || typeof result?.then !== 'function') return result
  let onAbort
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
  try { return await Promise.race([result, aborted]) }
  finally { signal.removeEventListener('abort', onAbort) }
}

async function scopedFetch(fetch, scope, input, init) {
  const url = targetOf(input)
  const method = init?.method ?? input?.method ?? 'GET'
  if (!url || method.toUpperCase() !== 'POST') return fetch(input, init)
  const upstream = biliUpstream(url)
  if (!upstream && !generationPath.test(url.pathname)) return fetch(input, init)
  if (url.hostname === 'billion-context.inline') return fetch(input, init)

  const signal = init?.signal ?? input?.signal
  if (!await waitForPolicy(scope.enabled, signal)) return fetch(input, init)
  let checked
  let managed
  async function alignBili(target, origin) {
    if (checked === origin + target.href) return
    try {
      managed = await scope.beforeBili?.(target.href, { origin, provider: scope.provider, model: scope.model })
    } catch (error) {
      // bili treats a TypeError as a failed proxy socket and may retry direct. A refused
      // policy decision is a preflight failure and must not enter that recovery branch.
      signal?.throwIfAborted()
      const refusal = routingError(error?.routingReason ?? 'bili-unavailable')
      trackStatus(scope, { kind: 'blocked', reason: refusal.routingReason })
      throw refusal
    }
    signal?.throwIfAborted()
    checked = origin + target.href
    trackStatus(scope, { kind: managed === true ? 'bili' : 'delegated' })
  }

  if (upstream) {
    await waitForPolicy(() => alignBili(upstream, url.origin), signal)
    signal?.throwIfAborted()
  }
  async function fetchOnce(options) {
    try { return await fetch(input, options) }
    catch (error) {
      // The native bili wrapper can retry a TypeError with the original public URL. Once a
      // managed local hop was attempted, a missing response cannot tell us whether it wrote.
      if (upstream && managed === true && error instanceof TypeError)
        throw Object.assign(routingError('bili-transport-error'), { cause: error })
      throw error
    }
  }
  if (init?.dispatcher) {
    trackStatus(scope, { kind: 'delegated' })
    return fetchOnce(init)
  }

  // fetch can follow redirects internally, and bili can rewrite an upstream URL to its loopback
  // listener before passing this init to its downstream fetch. Decide at the actual send boundary.
  let writeStarted = false
  async function send(opts, handler) {
    if (opts.method !== 'GET' && opts.method !== 'HEAD') {
      // A 307/308 may ask fetch to repeat a completed model POST. A single fetch owns one write.
      if (writeStarted) throw routingError('request-replay')
      writeStarted = true
    }
    const target = new URL(new URL(opts.origin).origin + opts.path)
    const localUpstream = biliUpstream(target)
    if (localUpstream) await alignBili(localUpstream, target.origin)
    const decision = isLoopback(target) ? { kind: 'direct' } : await scope.routeFor(target.href)
    signal?.throwIfAborted()
    if (decision?.kind !== 'proxy' && decision?.kind !== 'direct') throw routingError(decision?.reason || 'proxy-unavailable')
    let transport
    try {
      transport = scope.getTransport()
    } catch {
      // Safe degradation (design §7.4): a host without a compatible undici copy must not take
      // the whole chat down. A direct/loopback send has no managed transport to lose, so it is
      // delegated to the host's own dispatcher — semantically what was asked for. A proxy send
      // never falls back direct: that would silently leak around the user's proxy decision.
      if (decision.kind !== 'direct') {
        trackStatus(scope, { kind: 'blocked', reason: 'transport-unavailable' })
        throw routingError('transport-unavailable')
      }
      const delegating = scope.hostDispatcher?.()
      if (delegating === undefined) {
        trackStatus(scope, { kind: 'blocked', reason: 'transport-unavailable' })
        throw routingError('transport-unavailable')
      }
      delegating.dispatch(opts, handler)
      trackStatus(scope, { kind: 'delegated' })
      return
    }
    // A future Node whose fetch passes the newer (v2) handler needs an 8.x adapter. With a
    // 7.x copy we cannot adapt it safely, so fail loudly before dispatch instead of guessing.
    if (typeof handler.onRequestStart === 'function' && transport.wrapHandler === undefined) {
      trackStatus(scope, { kind: 'blocked', reason: 'transport-incompatible' })
      throw routingError('transport-incompatible')
    }
    let agent
    if (decision.kind === 'proxy') {
      const proxy = new URL(decision.url)
      if (!['http:', 'https:'].includes(proxy.protocol)) throw new Error('模型代理协议不受支持。')
      let token
      if (proxy.username || proxy.password) {
        const credentials = decodeURIComponent(proxy.username) + ':' + decodeURIComponent(proxy.password)
        token = 'Basic ' + Buffer.from(credentials).toString('base64')
      }
      agent = new transport.ProxyAgent({
        uri: proxy.origin, token, clientFactory: transport.clientFactory,
        connectTimeout: 5000, proxyTls: { timeout: 5000 }, requestTls: { timeout: 5000 },
      })
    } else {
      agent = new transport.Agent({ connectTimeout: 5000 })
    }
    try {
      const compatible = transport.wrapHandler ? transport.wrapHandler(handler) : handler
      agent.dispatch(opts, ownAgent(agent, compatible, scope, signal))
      if (!localUpstream) trackStatus(scope, { kind: decision.kind })
    } catch (error) {
      void agent.close().catch(() => {})
      throw error
    }
  }

  const dispatcher = {
    dispatch(opts, handler) {
      send(opts, handler).catch(error => {
        reportFailure(scope, error, signal)
        if (typeof handler.onResponseError === 'function') handler.onResponseError(null, error)
        else handler.onError(error)
      })
      return false
    },
  }
  return fetchOnce({ ...init, dispatcher })
}

function sharedBridge(target) {
  if (target[bridgeKey]) {
    const bridge = target[bridgeKey]
    restoreDetachedBridge(target, bridge)
    return bridge
  }
  const original = target.fetch
  const storage = new AsyncLocalStorage()
  function wrapper(input, init) {
    const scope = storage.getStore()
    if (!scope?.live()) return original.call(this, input, init)
    return scope.fetch(original.bind(this), scope, input, init)
  }
  const bridge = { storage, wrapper, original, users: 0 }
  Object.defineProperty(target, bridgeKey, { value: bridge, configurable: true })
  try { target.fetch = wrapper }
  catch (error) { delete target[bridgeKey]; throw error }
  return bridge
}

// Another plugin can restore the original function during out-of-order unload. Only repair
// that exact data property. A third-party accessor or wrapper may still forward to our bridge.
function restoreDetachedBridge(target, bridge) {
  const descriptor = Object.getOwnPropertyDescriptor(target, 'fetch')
  if (descriptor?.writable && descriptor.value === bridge.original) target.fetch = bridge.wrapper
}

/** Mount a single host's model waterfall. No URL, Request body, auth headers or response are rewritten. */
export function installChatRouting(ctx, { enabled, routeFor, beforeBili, onStatus, transport, fetchHost = globalThis }) {
  if (typeof ctx.on !== 'function' || typeof fetchHost.fetch !== 'function') return () => {}
  const bridge = sharedBridge(fetchHost)
  bridge.users++
  let live = true
  let off
  const getTransport = () => transport ??= loadChatTransport(ctx.get?.('profileContext')?.dir)
  const run = bridge.storage.run.bind(bridge.storage)
  function dispose() {
    if (!live) return
    live = false
    try { if (typeof off === 'function') off() }
    finally {
      if (--bridge.users === 0 && fetchHost.fetch === bridge.wrapper) {
        fetchHost.fetch = bridge.original
        delete fetchHost[bridgeKey]
      }
    }
    // A third-party accessor (including bili) may own the current top function. Its reference to
    // our bridge becomes a transparent pass-through and is reused if this plugin mounts again.
  }
  try {
    off = ctx.on('llm/stream', (options, next) => {
      if (!live) return next()
      restoreDetachedBridge(fetchHost, bridge)
      const scope = { fetch: scopedFetch, enabled, routeFor, beforeBili, onStatus, getTransport,
        hostDispatcher, live: () => live, provider: options.provider, model: options.model }
      return scopedIterable(scope, run, next)
    }, { global: true, prepend: true })
    return dispose
  } catch (error) {
    dispose()
    throw error
  }
}
