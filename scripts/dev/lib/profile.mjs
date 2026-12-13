/** Read-only helpers for the managed Desktop profile. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { DSH_HOME, PROFILE_DIR } from './runtime.mjs'

/** @param {string} path */
export function readJson(path, fallback = undefined) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

export function manifest() {
  return readJson(join(PROFILE_DIR, 'package.json'))
}

export function profileState() {
  const value = manifest() ?? {}
  const dependencies = value.dependencies ?? {}
  return {
    profileDir: PROFILE_DIR,
    packages: Object.fromEntries(Object.entries(dependencies).filter(([name]) => name.startsWith('dsh-') || name.startsWith('@'))),
    bundles: value.dsh?.profile?.bundles ?? [],
    staleOverrides: Object.keys(value.pnpm?.overrides ?? {}),
    state: readJson(join(PROFILE_DIR, 'model-sync', 'state.json')),
  }
}

export { DSH_HOME, PROFILE_DIR }
