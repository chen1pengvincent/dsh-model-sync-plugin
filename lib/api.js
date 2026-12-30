/**
 * The panel's HTTP surface, mounted on the harness web server.
 *
 * Every reply is JSON. Errors carry `safe: true` and a `publicMessage` when the
 * sentence is written for the user; the harness renders that instead of a stack
 * trace. Anything else is a bug and is allowed to surface as a 500.
 *
 * Route shape: `/model-sync/api/<verb>`, POST for anything that changes
 * something. Bodies are capped so a stray request cannot exhaust memory.
 */

import { classifyHostError } from './host/errors.js'
import { browserSourceError } from './local-request.js'
import { format } from './verify.js'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Largest request body accepted; every documented call is a few hundred bytes. */
const MAX_BODY = 64 * 1024

/** Build an error the harness is allowed to show verbatim. */
function publicError(message, status = 400) {
  return Object.assign(new Error(message), { status, safe: true, publicMessage: message })
}

/** Read and parse a JSON request body. */
async function readJsonBody(request) {
  const chunks = []
  let total = 0
  for await (const chunk of request) {
    total += chunk.length
    if (total > MAX_BODY) throw publicError('request body too large', 413)
    chunks.push(chunk)
  }
  if (total === 0) return {}
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    return parsed
  } catch {
    throw publicError('request body is not a JSON object')
  }
}

/** Write one JSON reply. */
function sendJson(response, status, payload) {
  // A client that disconnected while the controller was working has no
  // response left to write to; touching it again can throw after cleanup.
  if (response?.destroyed === true || response?.writableEnded === true) return
  const body = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8')
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(body.length),
    'cache-control': 'no-store',
  })
  response.end(body)
}

/**
 * Run one controller action with an abort signal tied to the response
 * lifecycle. `response`'s `close` event fires on client disconnect and after a
 * finished response, so only abort when the response never ended. The request
 * stream's own `close` fires as soon as its body is read and is not a
 * disconnect signal.
 * @template T
 * @param {any} response
 * @param {(signal: AbortSignal) => Promise<T>} run
 * @returns {Promise<T>}
 */
async function withCancellation(response, run) {
  const abort = new AbortController()
  const cancel = () => {
    if (response?.writableEnded !== true) abort.abort()
  }
  if (typeof response?.once === 'function') response.once('close', cancel)
  try {
    return await run(abort.signal)
  } finally {
    if (typeof response?.off === 'function') response.off('close', cancel)
  }
}

/** Abort-shaped errors from the request signal or the shared HTTP transport. */
function isAbortError(error) {
  const value = /** @type {any} */ (error)
  return value?.name === 'AbortError'
    || value?.name === 'AbortedError'
    || value?.code === 'ABORT_ERR'
    || value?.code === 'ABORTED'
}

/**
 * Register the prefix handler.
 * @param {any} webServer harness web server service
 * @param {import('./controller.js').Controller} controller
 * @returns {() => void} unregister
 */
export function registerApi(webServer, controller) {
  const route = async (request, response) => {
    const path = new URL(request.url ?? '/', 'http://localhost').pathname
    const verb = path.replace(/^\/model-sync\/api\/?/, '').replace(/\/+$/, '')
    try {
      // This route lives outside the host's `/api` trust fence, so refuse
      // browser cross-site calls here. Non-browser clients (tests, scripts)
      // send no Origin/Sec-Fetch-Site and keep working.
      const headers = request.headers ?? {}
      const sourceError = browserSourceError(headers)
      if (sourceError) throw publicError(sourceError, 403)
      if (request.method === 'POST') {
        const contentType = String(headers['content-type'] ?? '').toLowerCase()
        if (contentType && !contentType.startsWith('application/json')) {
          throw publicError('content-type must be application/json', 415)
        }
      }
      // The route can be mounted while the profile ledger is still loading.
      // Never read or overwrite a returning user's choices using fresh defaults.
      await controller.ledgerReady
      if (request.method === 'GET' && (verb === 'view' || verb === '')) {
        sendJson(response, 200, { ok: true, view: await controller.view() })
        return
      }
      if (request.method === 'GET' && verb === 'scheduled-at') {
        // The visible panel only needs a change signal. No catalog lookup.
        sendJson(response, 200, { ok: true, at: controller.lastScheduledAt() })
        return
      }
      if (request.method === 'GET' && verb === 'visibility') {
        sendJson(response, 200, { ok: true, hidden: controller.visibility() })
        return
      }
      if (request.method === 'GET' && verb === 'visibility-check') {
        // Read-only proof that the catalog projection is what the browser sees.
        sendJson(response, 200, { ok: true, ...await controller.visibilityCheck() })
        return
      }
      if (request.method === 'GET' && verb === 'display-models') {
        sendJson(response, 200, { ok: true, ...await controller.displayModels() })
        return
      }
      if (request.method !== 'POST') throw publicError('this endpoint only accepts POST', 405)
      const body = await readJsonBody(request)
      switch (verb) {
        case 'check':
          sendJson(response, 200, {
            ok: true,
            ...await withCancellation(response, (signal) =>
              controller.check({ provider: body.provider, reason: 'manual', signal })),
          })
          return
        case 'apply-upstream':
          // Always obtain a fresh provider listing. This operation accepts
          // neither specific model values nor a client-selected sync mode.
          if (Object.keys(body).length) throw publicError('应用上游更新不接受自定义参数。')
          sendJson(response, 200, {
            ok: true,
            ...await withCancellation(response, (signal) => controller.applyUpstream({ signal })),
          })
          return
        case 'apply':
          sendJson(response, 200, { ok: true, ...await controller.apply({
            provider: body.provider, ids: body.ids, showInPicker: body.showInPicker,
            changes: body.changes, revision: body.revision, routeKey: body.routeKey,
            reviewRevision: body.reviewRevision, fingerprint: body.fingerprint,
            removeIds: body.removeIds, seenUsage: body.seenUsage, pickerChanges: body.pickerChanges,
          }) })
          return
        case 'visibility':
          sendJson(response, 200, { ok: true, ...await controller.setVisibility(body.changes) })
          return
        case 'remove':
          sendJson(response, 200, { ok: true, ...await controller.remove({ provider: body.provider, id: body.id }) })
          return
        case 'ignore':
          sendJson(response, 200, { ok: true, ...await controller.ignore({ provider: body.provider, ids: body.ids }) })
          return
        case 'unignore':
          sendJson(response, 200, { ok: true, ...await controller.unignore({ provider: body.provider }), view: await controller.view() })
          return
        case 'restore':
          sendJson(response, 200, { ok: true, ...await controller.restore({ provider: body.provider }) })
          return
        case 'metadata-update':
          sendJson(response, 200, { ok: true, view: await controller.updateMetadata({
            provider: body.provider, id: body.id, field: body.field, value: body.value,
          }) })
          return
        case 'review-save':
          sendJson(response, 200, { ok: true, view: await controller.saveReview(body) })
          return
        case 'metadata-revert': {
          const view = await controller.revertMetadata(body)
          sendJson(response, 200, { ok: true, view, notice: controller.takeMetadataNotice() })
          return
        }
        case 'probe':
          sendJson(response, 200, {
            ok: true,
            ...await withCancellation(response, (signal) => controller.probeModel({
              provider: body.provider, id: body.id, api: body.api, baseURL: body.baseURL,
              manual: body.manual, input: body.input, signal,
              revision: body.revision, routeKey: body.routeKey,
              reviewRevision: body.reviewRevision, fingerprint: body.fingerprint,
            })),
          })
          return
        case 'adopt':
          sendJson(response, 200, {
            ok: true,
            ...await withCancellation(response, (signal) => controller.adoptModel({
              provider: body.provider, id: body.id, api: body.api, baseURL: body.baseURL,
              name: body.name, contextWindow: body.contextWindow, maxTokens: body.maxTokens,
              input: body.input, reasoningEfforts: body.reasoningEfforts, compat: body.compat,
              providerDisplayName: body.providerDisplayName, signal, manual: body.manual,
              changes: body.changes, existingProvider: body.existingProvider, revision: body.revision,
              routeKey: body.routeKey, reviewRevision: body.reviewRevision, fingerprint: body.fingerprint,
            })),
            view: await controller.view(),
          })
          return
        case 'override':
          sendJson(response, 200, {
            ok: true,
            ...await controller.overrideField({
              provider: body.provider, id: body.id, field: body.field, value: body.value,
              changes: body.changes, mode: body.mode, revision: body.revision,
              routeKey: body.routeKey, reviewRevision: body.reviewRevision, fingerprint: body.fingerprint,
            }),
            view: await controller.view(),
          })
          return
        case 'override-revert':
          sendJson(response, 200, {
            ok: true,
            ...await controller.revertOverride({
              provider: body.provider, id: body.id, field: body.field,
              revision: body.revision,
            }),
            view: await controller.view(),
          })
          return
        case 'retire-adoption':
          sendJson(response, 200, {
            ok: true,
            ...await controller.retireAdoption({ provider: body.provider, id: body.id, revision: body.revision }),
            view: await controller.view(),
          })
          return
        case 'prune':
          throw publicError('旧路由现在仅供核对，请在 DSH 设置中确认归属和模型配置后处理。', 409)
        case 'cleanup':
          sendJson(response, 200, { ok: true, ...await controller.cleanup({ providers: body.providers }) })
          return
        case 'settings':
          sendJson(response, 200, { ok: true, view: await controller.settings({ outbound: body.outbound, schedule: body.schedule, ignored: body.ignored, bili: body.bili, gateway: body.gateway }) })
          return
        case 'gateway-start':
          sendJson(response, 200, { ok: true, gateway: await controller.startGateway(), view: await controller.view() })
          return
        case 'gateway-stop':
          sendJson(response, 200, { ok: true, gateway: await controller.stopGateway(), view: await controller.view() })
          return
        case 'gateway-route':
          sendJson(response, 200, {
            ok: true,
            ...await withCancellation(response, (signal) =>
              controller.routeGateway({ provider: body.provider, signal })),
            view: await controller.view(),
          })
          return
        case 'gateway-unroute':
          sendJson(response, 200, { ok: true, ...await controller.unrouteGateway({ provider: body.provider }), view: await controller.view() })
          return
        case 'bili':
        case 'bili-revoke': {
          const action = verb === 'bili' ? await controller.syncBili({ reason: 'manual' }) : await controller.revokeBili()
          const view = await controller.view()
          // The durable write receipt contains private proxy credentials for recovery.
          sendJson(response, 200, { ok: true, bili: { ...view.bili, status: action.status }, view })
          return
        }
        case 'selfcheck': {
          // The panel cannot read the profile manifest, and a terminal script
          // cannot see what the loaded plugin sees; this verb runs both halves
          // inside the host so one click covers the manual acceptance steps.
          // `runSelfCheck` also stores the verdict, so the panel's first row
          // and the text agree after a manual run instead of disagreeing until
          // the next restart.
          const verdict = await controller.runSelfCheck()
          sendJson(response, 200, { ok: true, verdict, text: format(verdict), view: await controller.view() })
          return
        }
        default:
          throw publicError(`unknown endpoint "/model-sync/api/${verb}"`, 404)
      }
    } catch (error) {
      // A disconnected client cannot receive an error page; skip the write
      // entirely instead of writing into a destroyed response.
      if (response?.destroyed === true || response?.writableEnded === true) {
        if (!isAbortError(error)) controller.logger?.error?.(error)
        return
      }
      if (isAbortError(error)) {
        sendJson(response, 499, { ok: false, error: '请求已取消。' })
        return
      }
      // Expected host validation failures (pi-ai refusing a model list it
      // cannot resolve) are documented 4xx outcomes, not plugin bugs: map them
      // to a readable sentence instead of leaking a generic 500.
      const classified = classifyHostError(error)
      const status = classified?.status
        ?? (typeof (/** @type {any} */ (error))?.status === 'number' ? /** @type {any} */ (error).status : 500)
      const safe = classified !== undefined || /** @type {any} */ (error)?.safe === true
      const message = classified?.publicMessage ?? (safe
        ? String(/** @type {any} */ (error).publicMessage ?? /** @type {any} */ (error).message)
        : 'the model-sync plugin failed; see the harness log or <profile>/model-sync/last-runtime-error.txt for details')
      if (classified !== undefined) controller.logger?.warn?.(`model-sync: host validation refused a write: ${String(/** @type {any} */ (error)?.message ?? error)}`)
      else if (!safe) {
        controller.logger?.error?.(error)
        // Product profiles may not export ctx.logger anywhere durable. Leave a
        // readable trace where the error message points, like activation-error.
        try {
          const dir = controller?.store?.dir
          if (typeof dir === 'string' && dir.length > 0) {
            mkdirSync(dir, { recursive: true })
            writeFileSync(join(dir, 'last-runtime-error.txt'),
              `${new Date().toISOString()}\n${error instanceof Error ? `${error.message}\n\n${error.stack ?? ''}` : String(error)}\n`,
              { encoding: 'utf8', mode: 0o600 })
          }
        } catch {
          // The log line above is the fallback.
        }
      }
      sendJson(response, status, { ok: false, error: message })
    }
  }

  // `register` returns the disposer; the server exposes no `unregister`.
  const dispose = webServer.register({ kind: 'prefix', path: '/model-sync', auth: 'required', handler: route })
  return () => dispose?.()
}
