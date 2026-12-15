/**
 * Pure ledger helpers shared by the controller and its verification code.
 *
 * Kept free of harness imports and of the controller class so a state file can
 * be reasoned about (and tested) in isolation. The ledger itself still lives in
 * `lib/state.js`; this module only interprets it.
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { isLedgerObject } from '../catalog/model-metadata.js'

/**
 * The note `index.js` leaves when activation threw. Its presence means the panel
 * is missing for a stated reason, which is worth saying before anything else.
 * @param {string} dir state directory
 * @returns {string | undefined}
 */
export function readActivationError(dir) {
  try {
    return readFileSync(join(dir, 'activation-error.txt'), 'utf8')
  } catch {
    return undefined
  }
}

/** Scheduled checks refresh catalogs and eligible fields. Picker changes require a saved selection. */
export const DEFAULT_SCHEDULE = { enabled: false, hour: 9 }

/** Per-provider budget for one listing attempt. */
export const CHECK_TIMEOUT_MS = 12_000

/**
 * Does this stored check lack the evidence `reviewModels` needs?
 * @param {any} check
 */
export function needsReviewFacts(check) {
  return check?.catalog?.length > 0 && (check.reviewFacts === undefined || check.routeIdentity === null)
}

/**
 * Undo a one-model edit, including history entries displaced by the retention limit.
 * @param {any} metadata the ledger's metadata namespace
 * @param {string} provider
 * @param {string} id
 * @returns {() => void}
 */
export function checkpointMetadataEdit(metadata, provider, id) {
  const hasProvider = Object.hasOwn(metadata.records, provider)
  const rows = hasProvider ? metadata.records[provider] : undefined
  const hasRecord = isLedgerObject(rows) && Object.hasOwn(rows, id)
  const previous = hasRecord ? structuredClone(rows[id]) : undefined
  const logs = metadata.logs.slice()
  return () => {
    metadata.logs = logs
    if (!hasProvider) delete metadata.records[provider]
    else if (!isLedgerObject(rows)) metadata.records[provider] = rows
    else if (hasRecord) rows[id] = previous
    else delete rows[id]
  }
}

/** Compact catalog projection for the read-only visibility check. */
export function summarizeCatalog(catalog) {
  if (catalog === null || typeof catalog !== 'object') return undefined
  const value = /** @type {any} */ (catalog)
  return {
    groups: (Array.isArray(value.groups) ? value.groups : []).map((group) => ({
      id: group?.id,
      name: group?.name,
      models: (Array.isArray(group?.models) ? group.models : []).map((model) => model?.id),
    })),
    routableProviders: Array.isArray(value.routableProviders) ? value.routableProviders : [],
  }
}
