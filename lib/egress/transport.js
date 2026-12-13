/**
 * Public-API replacement for the private-undici chat transport loader.
 *
 * The old loader reached into `undici/lib/**` to obtain `Agent`, `ProxyAgent`,
 * `Pool`, `api-connect.js` and `dispatcher1-wrapper.js`, and it reassigned
 * `pool.connect`. This module obtains the same capability from the package root
 * only:
 *
 *   - `Agent`, `ProxyAgent`, `Pool` and (8.x) `Dispatcher1Wrapper` are
 *     documented root exports;
 *   - the package root installs `dispatch/connect/request/...` on the Dispatcher
 *     prototype, so a plain `Pool` returned from the public `clientFactory`
 *     option of `ProxyAgent` can tunnel CONNECT by itself — no private
 *     `pool.connect` patch is needed;
 *   - `Dispatcher1Wrapper.wrapHandler` is the public, static legacy-handler
 *     adapter of undici 8, replacing the private `wrapHandler` import.
 *
 * One host contract is preserved. Loading the package root runs undici's
 * `lib/global.js`, which installs *that copy's* Agent into the well-known
 * `undici.globalDispatcher.1/.2` symbols **when the process has no dispatcher
 * yet**. That would change the host's global default dispatcher and is visible
 * to callers that read the symbol (the DSH fixture asserts it is unchanged).
 * Node defines its web globals lazily and installs its own dispatcher on first
 * access, so we materialise the host's dispatcher first: no request is made and
 * an existing symbol keeps its value.
 *
 * Everything here is lazy: the transport is loaded on the first managed
 * generation, so activating the plugin does not pay the module-graph cost
 * unless a chat actually happens.
 */

import { createRequire } from 'node:module'
import { join } from 'node:path'

/** Well-known symbols Node's internal undici uses for its global dispatcher. */
export const DISPATCHER_SYMBOL = Symbol.for('undici.globalDispatcher.1')
export const NEWER_DISPATCHER_SYMBOL = Symbol.for('undici.globalDispatcher.2')
/** Test escape hatch: force resolution through one specific anchor/copy. */
export const ANCHOR_ENV = 'DSH_MODEL_SYNC_UNDICI_ANCHOR'

/**
 * Materialise the host's own undici dispatcher without sending anything.
 * @returns {any} the host dispatcher, when one exists after materialisation
 */
export function ensureHostDispatcher() {
  if (globalThis[DISPATCHER_SYMBOL] !== undefined || globalThis[NEWER_DISPATCHER_SYMBOL] !== undefined) {
    return hostDispatcher()
  }
  try {
    // Node installs its web globals lazily; the first access loads its internal
    // undici, which then installs the host's own Agent into the dispatcher
    // symbols.
    void globalThis.Headers
  } catch {
    /* A host without web globals cannot have an undici dispatcher to preserve. */
  }
  return hostDispatcher()
}

/** The host-owned global dispatcher, or `undefined` when the process has none. */
export function hostDispatcher() {
  const value = globalThis[DISPATCHER_SYMBOL] ?? globalThis[NEWER_DISPATCHER_SYMBOL]
  return value !== null && typeof value === 'object' && typeof value.dispatch === 'function' ? value : undefined
}

/** @param {string | undefined} profileDirectory */
function anchorsFor(profileDirectory) {
  return [
    ...(process.resourcesPath ? [join(process.resourcesPath, 'app.asar', 'dsh', 'package.json')] : []),
    import.meta.url,
    ...(profileDirectory ? [join(profileDirectory, 'package.json')] : []),
    ...(process.argv[1]?.startsWith('/') ? [process.argv[1]] : []),
  ]
}

/** Anchors requested by the test escape hatch, if any. */
function configuredAnchors() {
  const value = typeof process.env[ANCHOR_ENV] === 'string' ? process.env[ANCHOR_ENV].trim() : ''
  return value.length === 0 ? undefined : value.split(':').filter(Boolean)
}

/**
 * Resolve the host-provided undici copy through its public entry point.
 *
 * @param {string} [profileDirectory] profile root used as a resolution anchor
 * @param {{ anchors?: string[] }} [options] test-only anchor override
 * @returns {{
 *   major: 7 | 8,
 *   Agent: any,
 *   ProxyAgent: any,
 *   Pool: any,
 *   clientFactory: (origin: string | URL, options: object) => any,
 *   wrapHandler?: (handler: object) => object,
 * }}
 */
export function loadChatTransport(profileDirectory, { anchors: override } = {}) {
  for (const anchor of override ?? configuredAnchors() ?? anchorsFor(profileDirectory)) {
    try {
      const require = createRequire(anchor)
      const major = Number(require('undici/package.json').version.split('.')[0])
      if (major !== 7 && major !== 8) continue
      // Keep the host's global dispatcher exactly as it was before the package root runs.
      ensureHostDispatcher()
      const undici = require('undici') // PUBLIC root only: no `undici/lib/**`
      const Agent = undici.Agent
      const ProxyAgent = undici.ProxyAgent
      const Pool = undici.Pool
      if (typeof Agent !== 'function' || typeof ProxyAgent !== 'function' || typeof Pool !== 'function') continue
      return {
        major,
        Agent,
        ProxyAgent,
        Pool,
        // Bound CONNECT-response deadline for the proxy client. `clientFactory` is a
        // documented ProxyAgent option; the returned Pool inherits the public `connect`
        // method installed by the package root, so no prototype patch is needed.
        clientFactory: (origin, options) => new Pool(origin, { ...options, headersTimeout: 5000 }),
        // undici 8 exposes the legacy-handler adapter publicly; undici 7.30.x accepts legacy
        // handlers natively. Newer (v2) consumer handlers are a no-op for 8.x wrapHandler.
        ...(major === 8 ? { wrapHandler: (handler) => undici.Dispatcher1Wrapper.wrapHandler(handler) } : {}),
      }
    } catch {
      /* Try the dependency tree that belongs to the next host. */
    }
  }
  throw new Error('模型请求需要宿主提供兼容的 undici 7 或 8。')
}
