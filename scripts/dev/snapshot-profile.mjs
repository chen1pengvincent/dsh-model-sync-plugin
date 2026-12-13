#!/usr/bin/env node
/**
 * Read-only baseline of the live profile, recorded before any install.
 * Usage: node scripts/dev/snapshot-profile.mjs [--out .local-builds/baselines/<stamp>] [--cold]
 */
import { cp, mkdir, writeFile, readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { DSH_HOME, LOCAL_BUILDS, PROFILE_DIR } from './lib/runtime.mjs'

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return fallback
  return process.argv[index + 1] ?? true
}
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
const out = String(arg('out', join(LOCAL_BUILDS, 'baselines', stamp)))
const hash = (text) => createHash('sha256').update(text).digest('hex')
const record = { at: new Date().toISOString(), profileDir: PROFILE_DIR, files: {} }
for (const name of ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml', 'pnpm-workspace.yaml']) {
  try {
    const text = await readFile(join(PROFILE_DIR, name), 'utf8')
    record.files[name] = { sha256: hash(text), bytes: Buffer.byteLength(text) }
  } catch { /* optional file */ }
}
const manifest = JSON.parse(await readFile(join(PROFILE_DIR, 'package.json'), 'utf8'))
record.dependencies = Object.fromEntries(Object.entries(manifest.dependencies ?? {}).filter(([name]) => name.startsWith('dsh-')))
record.bundles = manifest.dsh?.profile?.bundles ?? []
record.installedVersions = {}
for (const name of Object.keys(record.dependencies)) {
  try {
    record.installedVersions[name] = JSON.parse(await readFile(join(PROFILE_DIR, 'node_modules', name, 'package.json'), 'utf8')).version
  } catch { record.installedVersions[name] = undefined }
}
for (const [label, source] of [
  ['model-sync-state.json', join(PROFILE_DIR, 'model-sync', 'state.json')],
  ['archived-manager.json', join(DSH_HOME, 'archived-manager', 'archive-times.json')],
  ['workspace.json', join(DSH_HOME, 'storages', 'workspace.json')],
]) {
  try { await cp(source, join(out, label), { errorOnExist: false }) } catch { /* absent */ }
}
await mkdir(out, { recursive: true })
await writeFile(join(out, 'baseline.json'), `${JSON.stringify(record, null, 2)}\n`)
if (arg('cold', false) === true) {
  await cp(PROFILE_DIR, join(out, 'profile'), { recursive: true, errorOnExist: false })
  console.log(`冷快照: ${join(out, 'profile')}`)
}
console.log(`基线已写入: ${join(out, 'baseline.json')}`)
console.log(`当前依赖: ${JSON.stringify(record.dependencies)}`)
