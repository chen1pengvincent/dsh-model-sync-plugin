/**
 * The settings adapter: the single place the host half touches the harness's
 * settings service.
 *
 * Every read is a redacted `describe()` snapshot (the snapshot files under the
 * profile keep no credentials), and every write is a revision-checked
 * `mutate()`. Isolating the calls here means the controller never has to know
 * whether it holds the service object, a proxy, or a test double.
 */

import { describeSections } from '../targets.js'
import { isConflict } from './errors.js'

/**
 * @param {any} ctx harness context
 * @returns {{
 *   service: () => any,
 *   describe: () => {ns: string, value: unknown, revision: number}[],
 *   section: (ns: string) => {ns: string, value: unknown, revision: number} | undefined,
 *   revisionOf: (ns: string) => number | undefined,
 *   mutate: (ns: string, ops: object[], revision?: number) => Promise<void>,
 * }}
 */
export function createSettingsAdapter(ctx) {
  const service = () => (typeof ctx?.get === 'function' ? ctx.get('settings') : undefined)
  const describe = () => describeSections(service())
  return {
    service,
    describe,
    section: (ns) => describe().find((row) => row.ns === ns),
    revisionOf: (ns) => describe().find((row) => row.ns === ns)?.revision,
    async mutate(ns, ops, revision) {
      const settings = service()
      if (settings === undefined || typeof settings.mutate !== 'function') {
        throw Object.assign(new Error('the settings service is unavailable'), { safe: false })
      }
      try {
        await settings.mutate(ns, ops, revision)
      } catch (error) {
        // A revision race is a documented outcome; the caller decides whether to
        // retry or report it. Re-wrap nothing here, just classify.
        if (isConflict(error)) error.settingsConflict = true
        throw error
      }
    },
  }
}
