/**
 * Entry point and composition root for the host half.
 *
 * The plugin is assembled here, in one place, from small modules with one job
 * each (`state` → ledger, `targets` → configured routes, `catalog/*` → catalog
 * reads and metadata, `discovery` → upstream listings, `plan` → settings edits,
 * `catalog-visibility` → the chat-selector projection, `api` → HTTP, `verify` →
 * self-check). This file owns only the wiring and the failure policy below.
 *
 * Failure policy. A plugin that fails to activate is **not** reported to the
 * user: only ten hard-coded entry ids are allowed to reject startup, and this
 * package is not one of them. In the Web/desktop host even the warning is thrown
 * away, so a throw here means the panel and everything behind it silently cease
 * to exist. Therefore this module never throws: it activates what it can, and on
 * failure leaves a note on disk that the panel can show and a log line that the
 * startup log keeps.
 *
 * The one non-advertised touchpoint in the whole plugin is installed next to
 * this comment: the catalog projection decorates `ctx.modelController.catalog`
 * (design D1a). It is version-gated by `engines.dsh`, contract-probed at
 * runtime, fail-open, restored on dispose, and re-installed when the host
 * replaces the service implementation.
 */

import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { Controller } from './controller.js'
import { installCatalogVisibility } from './catalog-visibility.js'
import { installChatRouting } from './egress/chat.js'
import { registerApi } from './api.js'
import { loadModelsDev } from './catalog/models-dev.js'

export const name = 'dsh-model-sync-plugin'
export const inject = ['settings']

/** Where this plugin keeps its memory: inside the profile, next to the harness's own settings. */
function stateDirectory(ctx) {
  const profileDir = ctx.get('profileContext')?.dir
  if (typeof profileDir === 'string' && profileDir.length > 0) return join(profileDir, 'model-sync')
  const home = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.length > 0 ? process.env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'model-sync')
}

/** Leave a readable trace of an activation failure where the panel will look for it. */
function recordFailure(dir, error, logger) {
  const message = error instanceof Error ? `${error.message}\n\n${error.stack ?? ''}` : String(error)
  logger?.error?.(`model-sync: failed to activate: ${message}`)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'activation-error.txt'), `${new Date().toISOString()}\n${message}\n`, 'utf8')
  } catch {
    // Nothing left to do: the log line above already carries the reason.
  }
}

/**
 * A previous failed activation leaves a note behind for the panel. Once the API
 * is actually registered the note is stale -- and a stale note makes every later
 * verification report a failure that no longer exists, so it has to go.
 */
function clearFailure(dir) {
  for (const name of ['activation-error.txt', 'last-runtime-error.txt']) {
    try {
      unlinkSync(join(dir, name))
    } catch {
      // Missing is the normal case; anything else is not worth a second failure.
    }
  }
}

/**
 * Ask open model selectors to reload the catalog after a visibility write.
 * `llm/models-updated` is the public event the selector already listens to;
 * a failing listener (Cordis aggregates them) must never fail the save.
 *
 * @param {any} ctx harness context
 * @param {readonly string[]} providers providers whose visibility changed
 */
function emitCatalogRefresh(ctx, providers) {
  if (typeof ctx.emit !== 'function') return
  for (const provider of providers) {
    try {
      ctx.emit('llm/models-updated', provider)
    } catch {
      // Contained by design: the ledger is authoritative, a refresh is best-effort.
    }
  }
}

/**
 * Install the chat-selector catalog projection (D1a).
 *
 * Wrapped in a callback so any harness that lacks `modelController` — a
 * headless composition, the CLI, an SDK profile — simply runs without a
 * projection. The plugin never fails to activate because this seam moved.
 *
 * @param {any} ctx harness context
 * @param {Controller} controller
 * @param {any} logger
 */
function installVisibilityProjection(ctx, controller, logger) {
  try {
    ctx.inject(['modelController'], (injected) => injected.effect(() => {
      let handle
      try {
        handle = installCatalogVisibility({
          service: injected.modelController,
          // Durable: resolves once the ledger has been read and stays resolved.
          whenLedgerReady: () => controller.ledgerReady,
          hiddenPairs: () => controller.visibility(),
          onDiagnostic: (diagnostic) => controller.noteCatalogDiagnostic(diagnostic),
        })
      } catch (error) {
        // An unexpected failure leaves the catalog untouched and the panel says so.
        logger?.warn?.(`model-sync: catalog projection install failed: ${error instanceof Error ? error.message : String(error)}`)
        controller.noteCatalogDiagnostic({ reason: 'install', error })
        // Keep an explicit handle so the panel reports the install failure
        // instead of the misleading "not probed yet" state.
        controller.attachCatalogVisibility({
          state: { installed: false, reason: 'install', detail: error instanceof Error ? error.message : String(error) },
          dispose() {},
          owns: () => false,
        })
        return () => {}
      }
      controller.attachCatalogVisibility(handle)
      return () => handle.dispose()
    }, 'model-sync: catalog projection'))
  } catch (error) {
    logger?.warn?.(`model-sync: catalog projection unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Compose the host half: ledger → routing → API → catalog projection.
 * Called exactly once per activation by {@link apply}.
 *
 * @param {any} ctx harness context
 */
function activate(ctx) {
  const logger = ctx.logger
  const dir = stateDirectory(ctx)
  // Clear first: a note from a previous session must not be read by the boot
  // self-check below. A failure in *this* session writes its own note later.
  clearFailure(dir)
  const controller = new Controller(ctx, {
    dir,
    logger,
    // The controller supplies the profile cache path and activation signal.
    modelsDevLoader: loadModelsDev,
    // Refresh open selectors only after the visibility write actually saved.
    onVisibilityChanged: (providers) => emitCatalogRefresh(ctx, providers),
  })

  ctx.effect(() => {
    const started = controller.start().catch((error) => {
      logger?.warn?.(`model-sync: could not load saved state: ${error instanceof Error ? error.message : String(error)}`)
    })
    return () => Promise.all([controller.dispose(), started])
  }, 'model-sync: controller')

  ctx.effect(() => installChatRouting(ctx, {
    // Never rejects: an unreadable ledger means "delegate to the host fetch",
    // not "break every model POST".
    enabled: () => controller.chatPolicyEnabled(),
    routeFor: url => controller.proxyWatcher.routeFor(url),
    beforeBili: async (url, { origin }) => controller.egress.beforeBili(url, origin, await controller.proxyWatcher.routeFor(url)),
    onStatus: status => { controller.lastOutbound = status },
  }), 'model-sync: chat routing')

  // The catalog projection is a compose-time seam: it must be installed
  // before the first browser mounts, and re-installed on HMR service replacement.
  installVisibilityProjection(ctx, controller, logger)

  // The route is registered later, from the inject callback: a duplicate route
  // (a hot reload that kept the old registration) throws here, outside the
  // try/catch above, and an unrecorded throw would look exactly like "the
  // panel never loads".
  ctx.inject(['webServer'], (webCtx) => webCtx.effect(() => {
    try {
      const dispose = registerApi(webCtx.webServer, controller)
      clearFailure(dir)
      return dispose
    } catch (error) {
      recordFailure(dir, error, logger)
      throw error
    }
  }, 'model-sync: api'))
}

/**
 * Plugin entry: never throws. A throw would silently disable the panel and
 * everything behind it in the Web host.
 *
 * @param {any} ctx harness context
 */
export function apply(ctx) {
  try {
    activate(ctx)
  } catch (error) {
    recordFailure(stateDirectory(ctx), error, ctx.logger)
  }
}
