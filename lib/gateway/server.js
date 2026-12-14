/**
 * A loopback protocol gateway: one provider card, many wire protocols.
 *
 * The harness resolves one `api` per provider route, and a model entry carries
 * no protocol of its own (`catalog.ts` `resolveEntry`: `api = request.api ??
 * base?.api ?? routeApi`). So a provider whose catalogue spans Chat
 * Completions, Anthropic Messages and Responses can only offer one of them —
 * which is why the previous version of this plugin answered that with extra
 * provider keys, and why those keys showed up as extra cards in the official
 * picker. This server is the alternative: the route keeps a single `api` and
 * its baseURL points here, and the gateway speaks that one protocol towards the
 * harness while forwarding each model to the protocol it actually serves.
 *
 * Two forwarding paths:
 *
 *  - same protocol — bytes are proxied verbatim. Translation would only add
 *    ways to be wrong.
 *  - different protocol — the request is decoded to a canonical form, encoded
 *    for the upstream, and the upstream stream is decoded back into the
 *    caller's protocol (`./protocol.js`).
 *
 * Egress deliberately avoids `fetch`. In this profile `fetch` is rewritten by
 * the compression plugin and re-issued from a lane subprocess whose proxy
 * environment has been stripped, and whose body is rewritten on the way out
 * (an inbound chat request has already been through that rewrite once). A
 * second pass would double the injected system prompt, so the upstream call
 * goes out over `../http.js`'s raw socket with an explicit proxy instead.
 */

import http from 'node:http'

import { browserSourceError } from '../local-request.js'

import { describeError, maskUrl, openStream } from '../http.js'
import { PROTOCOLS as TRANSLATABLE_PROTOCOLS } from './protocols.js'

export { TRANSLATABLE_PROTOCOLS }

/** Upper limit for inbound chat requests. */
const MAX_REQUEST_BYTES = 32 * 1024 * 1024

/** How long an idle upstream connection is kept before the gateway gives up on it. */
const UPSTREAM_IDLE_MS = 180_000

/** Join roots with deployment prefixes, preserving base and request queries verbatim. */
export function joinUpstreamPath(baseURL, tail) {
  const [base, ...baseQuery] = baseURL.split('?')
  const [tailPath, ...tailQuery] = tail.split('?')
  const root = base.replace(/\/+$/, '')
  let path = '/' + tailPath.replace(/^\/+/, '')
  const version = /\/(v\d+(?:beta|alpha)?\d*)$/i.exec(root)?.[1]
  if (version && path.startsWith('/' + version + '/')) path = path.slice(version.length + 1)
  const query = [baseQuery.join('?'), tailQuery.join('?')].filter(Boolean).join('&')
  return root + path + (query ? '?' + query : '')
}

/**
 * Reject a caller-supplied tail that tries to walk out of the route's upstream
 * base path. `new URL()` normalizes `..` and `%2e%2e` dot segments only after
 * concatenation, so the check runs on the raw tail first and then proves the
 * resulting URL stayed on the configured origin and base path.
 */
export function validateUpstreamTail(tail) {
  const path = String(tail ?? '').split('?')[0]
  if (path.includes('\\')) throw new Error('upstream path contains a backslash')
  for (const raw of path.split('/')) {
    if (raw === '') continue
    let decoded
    try {
      decoded = decodeURIComponent(raw)
    } catch {
      throw new Error('upstream path has a malformed escape')
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')
        || /%(?:2e|2f|5c)/i.test(decoded)) {
      throw new Error('upstream path contains a traversal segment')
    }
    if (/[\u0000-\u001f\u007f]/.test(decoded)) throw new Error('upstream path contains a control character')
  }
  return path
}

/** Prove an upstream URL stayed on the route's origin and base path. */
export function assertUpstreamUrl(baseURL, url) {
  const base = new URL(baseURL)
  const target = new URL(url)
  if (target.origin !== base.origin || target.username !== base.username || target.password !== base.password) {
    throw new Error('upstream url left its origin')
  }
  const basePath = base.pathname.replace(/\/+$/, '')
  if (basePath.length > 0 && target.pathname !== basePath && !target.pathname.startsWith(basePath + '/')) {
    throw new Error('upstream url left the configured base path')
  }
  return target.href
}

/** Build and validate the upstream URL for one passthrough request. */
export function upstreamRequestUrl(baseURL, tail) {
  validateUpstreamTail(tail)
  return assertUpstreamUrl(baseURL, joinUpstreamPath(baseURL, tail))
}

const HOP_HEADERS = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']

function endToEndHeaders(...sources) {
  const excluded = new Set(HOP_HEADERS)
  const headers = Object.create(null)
  for (const source of sources) {
    for (const [key, value] of Object.entries(source ?? {})) {
      const name = key.toLowerCase()
      if (name === 'connection') {
        for (const token of String(value).toLowerCase().split(',')) excluded.add(token.trim())
      }
      headers[name] = value
    }
  }
  for (const name of excluded) delete headers[name]
  return headers
}

const GEMINI_MODEL = /(?:^|\/)models\/([^/:]+):(?:streamGenerateContent|generateContent|countTokens)$/i

/**
 * The path shape pi-ai produces for a baseURL of `http://127.0.0.1:<port>/g/<id>`.
 *
 * pi-ai concatenates, it does not resolve (`openai/client.js:471-478`), so the
 * tail carries whatever the adapter appends: `/chat/completions`,
 * `/v1/messages`, `/responses`. Every shape is accepted here and forwarded
 * unchanged on the passthrough path.
 *
 * @param {string} path
 * @returns {{routeId: string, tail: string} | undefined}
 */
export function splitGatewayPath(path) {
  const match = /^\/g\/([^/]+)\/(.+)$/.exec(path)
  if (match === null) return undefined
  try {
    return { routeId: decodeURIComponent(match[1]), tail: match[2] }
  } catch {
    // `GET /g/%/x` throws URIError. This runs inside the `http.createServer`
    // listener, where a synchronous throw is an uncaught exception: any local
    // process (or a no-cors fetch from a web page) could kill the host process
    // with one request. An unreadable route id is simply not a route.
    return undefined
  }
}

/**
 * Which protocol a path tail belongs to, for the sanity check that a request
 * arrived on the endpoint its route advertises.
 *
 * @param {string} tail
 * @returns {string | undefined}
 */
export function protocolOfTail(tail) {
  const text = tail.toLowerCase()
  // Checked first: a Gemini path also ends in neither `/messages` nor a bare
  // `/responses`, but this keeps the intent explicit rather than accidental.
  if (GEMINI_MODEL.test(tail)) return 'google-generative-ai'
  if (text.endsWith('/chat/completions') || text.endsWith('chat/completions')) return 'openai-completions'
  if (text === 'messages' || text.endsWith('/messages')) return 'anthropic-messages'
  if (text === 'responses' || text.endsWith('/responses')) return 'openai-responses'
  return undefined
}

/** Read a request body, refusing anything over `MAX_REQUEST_BYTES`. */
function readBody(request) {
  return new Promise((resolve, reject) => {
    /** @type {Buffer[]} */
    const chunks = []
    let total = 0
    request.on('data', (chunk) => {
      total += chunk.length
      if (total > MAX_REQUEST_BYTES) {
        // Pause instead of destroying: a destroyed socket never delivers the
        // 413, so the caller saw `ECONNRESET` and retried a request that can
        // never succeed. The handler answers and closes afterwards.
        request.pause()
        reject(Object.assign(new Error('the gateway request body is too large'), { status: 413 }))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks)))
    request.on('error', reject)
  })
}

/**
 * Create the gateway. Nothing listens until `start()`.
 *
 * @param {object} options
 * @param {() => Map<string, {tap: string, upstreamBaseURL: string, apiKey?: string, headers?: Record<string, string>, models: Map<string, string>}>} options.routes
 *   Called per request so a route change never needs a restart.
 * @param {(host: string, url: string) => string | undefined | Promise<string | undefined>} [options.proxyFor]
 * @param {(host: string) => boolean} [options.hostNeedsProxy] optional legacy host filter, applied before proxyFor
 * @param {{info?: Function, warn?: Function, error?: Function}} [options.logger]
 */
export function createGateway(options) {
  const { routes, proxyFor, hostNeedsProxy, logger } = options
  /** @type {http.Server | undefined} */
  let server
  let listening = 0
  const stats = { requests: 0, passedThrough: 0, translated: 0, failures: 0, lastError: undefined, lastAt: undefined }

  function proxyForTarget(target) {
    const host = target.hostname
    if (typeof hostNeedsProxy === 'function' && hostNeedsProxy(host) !== true) return undefined
    return proxyFor?.(host, target.href)
  }

  async function forward(request, response, entry, tail, body) {
    // The tail may carry a query string (Gemini appends `?alt=sse`); the
    // endpoint shape is decided by the path alone.
    const inbound = protocolOfTail(tail.split('?')[0])
    if (inbound === undefined) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: `unknown model endpoint "${maskUrl(tail)}"` } }))
      return
    }

    // Pure passthrough needs no decoded body, including compressed JSON. Mixed
    // routes still need model attribution before choosing an upstream protocol.
    let json
    let model
    let target = inbound
    if ((entry.tap && entry.tap !== inbound) || [...entry.models.values()].some(api => api !== inbound)) {
      try {
        json = body.length ? JSON.parse(body.toString('utf8')) : undefined
      } catch {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'the gateway received a non-JSON body for a mixed-protocol route' } }))
        return
      }
      model = typeof json?.model === 'string' ? json.model
        : inbound === 'google-generative-ai' ? GEMINI_MODEL.exec(tail.split('?')[0])?.[1] : undefined
      if (model === undefined) {
        response.writeHead(400, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: 'the gateway needs a "model" field' } }))
        return
      }
      target = entry.models.get(model) ?? entry.tap ?? inbound
    }
    let payload
    const upstreamURL = upstreamRequestUrl(entry.upstreamBaseURL, tail)
    const headers = endToEndHeaders(entry.headers, target === inbound ? request.headersDistinct : request.headers)
    delete headers.host
    delete headers['content-length']
    delete headers.expect

    /** @type {import('../http.js').openStream extends Function ? any : any} */
    let upstream

    if (target !== inbound && (TRANSLATABLE_PROTOCOLS.includes(target) === false || TRANSLATABLE_PROTOCOLS.includes(inbound) === false)) {
      // Refusing beats guessing: a Gemini-shaped payload translated by hand would
      // fail deeper and less legibly than a 501 the panel can explain.
      stats.failures += 1
      response.writeHead(501, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        error: {
          message: `the gateway cannot translate ${inbound} to ${target}; only ${TRANSLATABLE_PROTOCOLS.join(', ')} can be rewritten`,
        },
      }))
      return
    }

    /**
     * The route's own auth beats the encoder's. Some providers speak a protocol
     * without authenticating the way that protocol's SDK does — opencode serves
     * `anthropic-messages` with a bearer token, so the encoder's `x-api-key`
     * would be answered with `401 OpenCode Go requires an API key`.
     */
    const routeAuth = entry.authHeaders ?? {}

    if (target === inbound) {
      payload = body
      stats.passedThrough += 1
      // The harness normally sends the provider's own header; when it does not
      // (a direct call, or a provider whose adapter reads its key elsewhere),
      // the route supplies it rather than letting the request die at 401.
      const hasAuth = headers['authorization'] !== undefined || headers['x-api-key'] !== undefined || headers['x-goog-api-key'] !== undefined
      if (hasAuth === false) Object.assign(headers, routeAuth)
    } else {
      const { decodeRequest, encodeRequest } = await import('./protocol.js')
      const canonical = decodeRequest(inbound, json)
      // Gemini's model lives in the URL, not the body, so the decoder cannot
      // know it. Leaving it empty makes every translated request fail upstream
      // with a 400 that does not mention the gateway.
      if (typeof canonical.model !== 'string' || canonical.model.length === 0) canonical.model = model
      // Optional target-model metadata supplied by the route (see
      // `protocol.js` `targetOf`): maxTokens, reasoning, thinkingLevelMap and
      // compatibility switches. Without it the encoder falls back to
      // provider/baseURL heuristics and conservative defaults.
      const targetInfo = typeof entry.targetInfo === 'function' ? entry.targetInfo(model) : entry.targetInfo
      const encoded = encodeRequest(target, canonical, {
        baseURL: entry.upstreamBaseURL,
        apiKey: entry.apiKey,
        headers,
        target: {
          provider: entry.routeId ?? entry.provider,
          baseURL: entry.upstreamBaseURL,
          ...(targetInfo !== null && typeof targetInfo === 'object' ? targetInfo : {}),
        },
      })
      payload = Buffer.from(encoded.body, 'utf8')
      // Encoder output first, route auth last: the route knows how this
      // particular upstream wants to be authenticated.
      for (const key of Object.keys(headers)) delete headers[key]
      Object.assign(headers, encoded.headers, routeAuth)
      headers['content-type'] = 'application/json'
      delete headers['content-length']
      stats.translated += 1
      upstream = assertUpstreamUrl(entry.upstreamBaseURL, encoded.url)
    }

    if (response.destroyed) return
    // Cancellation starts before dialling: the client can leave while the
    // upstream is still connecting, waiting for headers or sending an error.
    const controller = new AbortController()
    response.once('close', () => controller.abort())
    const url = upstream ?? upstreamURL
    const reply = await openStream({
      url,
      method: 'POST',
      headers: target === inbound ? headers : { ...headers, 'accept-encoding': 'identity' },
      body: payload,
      proxy: await proxyForTarget(new URL(url)),
      timeoutMs: UPSTREAM_IDLE_MS,
      signal: controller.signal,
    })

    const status = reply.status
    const passthrough = target === inbound || status < 200 || status >= 300
    const waitDrain = () =>
      new Promise((resolve) => {
        if (controller.signal.aborted || response.writableEnded === true) {
          resolve()
          return
        }
        const settle = () => {
          response.off('drain', settle)
          response.off('close', settle)
          resolve()
        }
        response.on('drain', settle)
        response.on('close', settle)
      })

    /**
     * The encoder is built before the head is written: `writeHead` seals the
     * header set, so `setHeader` afterwards throws ERR_HTTP_HEADERS_SENT — and
     * the client would see an empty 200 instead of the stream.
     */
    /** @type {{decoder: any, encoder: any} | undefined} */
    let translator
    if (!passthrough) {
      const { createStreamDecoder, createStreamEncoder } = await import('./protocol.js')
      translator = { decoder: createStreamDecoder(target), encoder: createStreamEncoder(inbound, { model }) }
    }
    const responseHeaders = endToEndHeaders(reply.headersDistinct)
    // openStream has removed transfer framing. A peer-supplied length alongside
    // Transfer-Encoding cannot describe the bytes we are forwarding.
    if (reply.headers['transfer-encoding']) delete responseHeaders['content-length']
    if (translator) {
      delete responseHeaders['content-length']
      delete responseHeaders['content-encoding']
      delete responseHeaders.etag
      Object.assign(responseHeaders, translator.encoder.headers)
    }
    try {
      response.writeHead(status, responseHeaders)
      if (passthrough) {
        for await (const chunk of reply.chunks) {
          if (controller.signal.aborted || response.writableEnded === true) break
          if (response.write(chunk) === false) await waitDrain()
        }
        if (!controller.signal.aborted) response.end()
        return
      }

      if (translator === undefined) throw new Error('the translation state was not prepared')
      const { decoder, encoder } = translator
      const writer = async (frames) => {
        for (const frame of frames) {
          if (controller.signal.aborted || response.writableEnded === true) return
          if (response.write(frame) === false) await waitDrain()
        }
      }
      /**
       * `push` takes one event at a time. Spreading a whole chunk's events into
       * it silently keeps only the first, which is how a stream arrives with a
       * `message_start` and no content.
       */
      const write = async (events) => {
        for (const event of events) await writer(encoder.push(event))
      }
      for await (const chunk of reply.chunks) {
        if (controller.signal.aborted) break
        // Bytes, not text: `chunk.toString('utf8')` splits multi-byte characters
        // at TCP boundaries and the decoder's own streaming TextDecoder is the
        // only thing that can join them back together.
        await write(decoder.push(chunk))
      }
      if (!controller.signal.aborted) {
        await writer(decoder.end())
        await writer([encoder.end()].flat())
        response.end()
      }
    } catch (error) {
      if (controller.signal.aborted) return
      const sawError = describeError(error)
      stats.failures += 1
      stats.lastError = sawError
      logger?.warn?.(`gateway: forwarding ${maskUrl(url)} failed: ${sawError}`)
      if (passthrough) {
        response.destroy()
        return
      }
      if (response.headersSent !== true) {
        response.writeHead(502, { 'content-type': 'application/json' })
        response.end(JSON.stringify({ error: { message: `gateway translation failed: ${sawError}` } }))
      } else {
        response.end()
      }
    } finally {
      reply.close()
    }
  }

  const handler = (request, response) => {
    // The gateway has upstream credentials. Only its loopback authority may
    // address this listener, including when browsers use DNS-backed names.
    const authority = request.headers.host?.toLowerCase()
    const port = request.socket.localPort
    const local = ['127.0.0.1', 'localhost', '[::1]'].some(host =>
      authority === `${host}:${port}` || (port === 80 && authority === host))
    const origin = request.headers.origin
    const expectedOrigin = 'http://' + authority?.replace(/:80$/, '')
    if (!local || browserSourceError(request.headers) ||
        (origin && origin.toLowerCase().replace(/:80$/, '') !== expectedOrigin)) {
      response.writeHead(403, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'gateway requires a local request' } }))
      return
    }
    // Split on the pathname only: pi-ai appends `?alt=sse` to Gemini calls, and
    // a query string is part of what the upstream must receive, not of the
    // endpoint shape the gateway dispatches on.
    const requested = request.url ?? '/'
    const cut = requested.indexOf('?')
    const path = cut === -1 ? requested : requested.slice(0, cut)
    const query = cut === -1 ? '' : requested.slice(cut)
    stats.requests += 1
    stats.lastAt = Date.now()

    if (path === '/health' || path === '/g/health') {
      const table = routes()
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({
        ok: true,
        listening,
        routes: [...table.keys()],
        stats,
      }))
      return
    }

    const split = splitGatewayPath(path)
    if (split === undefined) {
      response.writeHead(404, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'the gateway only serves /g/<route>/<endpoint>' } }))
      return
    }

    const entry = routes().get(split.routeId)
    if (entry === undefined) {
      response.writeHead(503, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: `no gateway route "${split.routeId}" is active` } }))
      return
    }

    if (request.method !== 'POST') {
      response.writeHead(405, { 'content-type': 'application/json', allow: 'POST' })
      response.end(JSON.stringify({ error: { message: 'the gateway only accepts POST' } }))
      return
    }

    // Refuse traversal before reading a body: the tail is caller-controlled
    // and the route's upstream credentials would otherwise follow it.
    try {
      validateUpstreamTail(split.tail + query)
    } catch (error) {
      stats.failures += 1
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: `invalid gateway path: ${error instanceof Error ? error.message : String(error)}` } }))
      return
    }

    readBody(request).then(
      (body) => forward(request, response, entry, split.tail + query, body).catch((error) => {
        if (response.destroyed) return
        stats.failures += 1
        stats.lastError = describeError(error)
        logger?.error?.(`gateway: ${stats.lastError}`)
        if (response.headersSent !== true) {
          response.writeHead(502, { 'content-type': 'application/json' })
          response.end(JSON.stringify({ error: { message: `gateway failure: ${stats.lastError}` } }))
        } else {
          response.end()
        }
      }),
      (error) => {
        const status = typeof error?.status === 'number' ? error.status : 400
        const tooLarge = status === 413
        response.writeHead(status, { 'content-type': 'application/json', ...(tooLarge ? { connection: 'close' } : {}) })
        response.end(JSON.stringify({ error: { message: describeError(error) } }), () => {
          // Now that the answer is on the wire, drop the rest of the body.
          if (tooLarge) request.destroy()
        })
      },
    )
  }

  /**
   * Listen on loopback. Port 0 asks the OS for a free one; the bili lane's own
   * port is refused because its tunnel rejects a destination that points back
   * at itself (`tunnel_destination_denied`), which would break every request.
   */
  async function start(preferredPort = 0, forbidden = []) {
    if (server !== undefined) return listening
    const s = http.createServer(handler)
    server = s
    try {
      await new Promise((resolve, reject) => {
        const onError = (error) => reject(error)
        s.once('error', onError)
        s.listen(preferredPort, '127.0.0.1', () => {
          s.off('error', onError)
          resolve(undefined)
        })
      })
    } catch (error) {
      // A failed bind must not leave `server` set: the next start() would
      // otherwise "succeed" by returning the stale port 0 without listening.
      if (server === s) {
        server = undefined
        listening = 0
      }
      await new Promise((resolve) => {
        try {
          s.close(() => resolve(undefined))
        } catch {
          resolve(undefined)
        }
      })
      throw error
    }
    // Keep a listener for the life of the server: an error event with no
    // handler is an uncaught exception in the host process.
    s.on('error', (error) => {
      logger?.error?.(`gateway: listener error: ${error instanceof Error ? error.message : String(error)}`)
    })
    const address = s.address()
    listening = typeof address === 'object' && address !== null ? address.port : preferredPort
    if (forbidden.includes(listening)) {
      await stop()
      throw new Error(`port ${String(listening)} is reserved by the compression lane; pick another`)
    }
    logger?.info?.(`gateway: listening on http://127.0.0.1:${String(listening)}`)
    return listening
  }

  async function stop() {
    const s = server
    server = undefined
    listening = 0
    if (s === undefined) return
    await new Promise((resolve) => {
      s.close(() => resolve(undefined))
      // A keep-alive client would otherwise hold the close for as long as it
      // likes; the gateway has no in-flight state worth draining.
      s.closeAllConnections?.()
    })
  }

  return {
    start,
    stop,
    get port() {
      return listening
    },
    get url() {
      return listening === 0 ? undefined : `http://127.0.0.1:${String(listening)}`
    },
    stats: () => ({ ...stats }),
  }
}
