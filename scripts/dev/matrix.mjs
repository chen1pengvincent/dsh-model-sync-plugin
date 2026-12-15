#!/usr/bin/env node
/**
 * Run the unit suite with the bundled runtime, once per undici variant.
 *
 * The work tree's `node_modules/undici` symlinks into the live profile, so a
 * variant run stages a copy under `/tmp` and swaps only that one dependency.
 *
 * Usage: node scripts/dev/matrix.mjs [--undici 7.30.1,8.12.4] [--boot-graph] [--json]
 */
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { ASAR, ELECTRON, PROFILE_DIR, REPO_ROOT, exec, fail } from './lib/runtime.mjs'

const SELF = fileURLToPath(import.meta.url)
// The 8.x copy lives inside app.asar, which only Electron-as-node can read.
// Re-exec there automatically so the documented `node scripts/dev/matrix.mjs`
// command really tests both versions instead of silently skipping one.
if (process.env.DSH_MODEL_SYNC_MATRIX_CHILD !== '1' && typeof process.versions.electron !== 'string' && existsSync(ELECTRON)) {
  const child = spawnSync(ELECTRON, [SELF, ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
      DSH_MODEL_SYNC_MATRIX_CHILD: '1',
      DSH_ASAR_DIR: process.env.DSH_ASAR_DIR || ASAR,
    },
  })
  process.exit(child.status ?? 1)
}

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  return value === undefined || value.startsWith('--') ? true : value
}
const variants = String(arg('undici', '7.30.1,8.12.4')).split(',').map((value) => value.trim()).filter(Boolean)
const root = await mkdtemp(join(tmpdir(), 'model-sync-matrix-'))
const summary = []
const undiciSource = {
  '7.30.1': join(PROFILE_DIR, 'node_modules', 'undici'),
  '8.12.4': join(ASAR, 'dsh', 'node_modules', 'undici'),
}
try {
  for (const variant of variants) {
    const staged = join(root, `model-sync-${variant}`)
    await cp(REPO_ROOT, staged, {
      recursive: true,
      filter: (source) => !/(?:node_modules|\.git|\.local-builds|\.asar)(?:[/\\]|$)/.test(source.slice(REPO_ROOT.length)),
    })
    await mkdir(join(staged, 'node_modules'), { recursive: true })
    const source = undiciSource[variant]
    if (source === undefined) {
      summary.push({ variant, skipped: 'unknown undici variant (only 7.30.1 and 8.12.4 are staged)' })
      continue
    }
    try {
      await readFile(join(source, 'package.json'))
    } catch {
      summary.push({ variant, skipped: `undici copy not found: ${source}` })
      continue
    }
    await symlink(source, join(staged, 'node_modules', 'undici'), 'dir')
    const args = ['--test']
    if (arg('boot-graph', false) === true) args.push('test/boot-graph.test.mjs')
    const result = await exec(ELECTRON, args, {
      cwd: staged,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', DSH_ASAR_DIR: ASAR },
      timeout: 15 * 60_000,
    })
    const counts = {}
    for (const match of result.stdout.matchAll(/^ℹ (tests|pass|fail|skipped|cancelled) (\d+)$/gm)) counts[match[1]] = Number(match[2])
    const failures = [...result.stdout.matchAll(/^✖ (.+)$/gm)].map((match) => match[1])
    summary.push({ variant, code: result.code, ...counts, failures })
  }
} finally {
  await rm(root, { recursive: true, force: true })
}
if (arg('json', false) === true) console.log(JSON.stringify({ summary }, null, 2))
else {
  for (const row of summary) {
    if (row.code === undefined) console.log(`${row.variant}: 跳过 — ${row.skipped}`)
    else console.log(`${row.variant}: tests ${row.tests ?? '?'} / pass ${row.pass ?? '?'} / fail ${row.fail ?? '?'} / skipped ${row.skipped ?? 0}${row.failures?.length ? `\n  失败: ${row.failures.join(' | ')}` : ''}`)
  }
}
// A requested variant that could not be staged is not a pass: the matrix is
// supposed to cover every listed version.
if (summary.some((row) => row.code !== 0)) process.exitCode = 1
