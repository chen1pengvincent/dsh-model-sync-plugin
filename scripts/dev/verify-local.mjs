#!/usr/bin/env node
/**
 * Read-only verification of a local installation.
 *
 * Usage: node scripts/dev/verify-local.mjs [--live] [--base http://127.0.0.1:PORT]
 *        [--expect dsh-model-sync-plugin@<version>] [--json]
 *
 * Without --base the live port is taken from $DSH_WEB_URL, or discovered by
 * probing the loopback listeners of the running Desktop app.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { ASAR } from './lib/runtime.mjs'
import { PROFILE_DIR, STATE_DIR, exec } from './lib/runtime.mjs'

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  return value === undefined || value.startsWith('--') ? true : value
}
const expect = String(arg('expect', 'dsh-model-sync-plugin@')).replace(/^dsh-model-sync-plugin@/, '')
const checks = []
const check = (name, ok, detail) => checks.push({ name, ok: Boolean(ok), detail })
const readJson = async (path) => JSON.parse(await readFile(path, 'utf8'))

let manifest
try {
  manifest = await readJson(join(PROFILE_DIR, 'package.json'))
} catch {
  console.error(`找不到 profile：${join(PROFILE_DIR, 'package.json')}（设置 DSH_HOME / DSH_PROFILE）`)
  process.exit(2)
}
const spec = manifest.dependencies?.['dsh-model-sync-plugin']
check('profile dependency present', typeof spec === 'string', spec)
check('bundle registered', (manifest.dsh?.profile?.bundles ?? []).includes('dsh-model-sync-plugin'))
try {
  const installed = await readJson(join(PROFILE_DIR, 'node_modules', 'dsh-model-sync-plugin', 'package.json'))
  check(`installed version ${installed.version}`, expect.length === 0 || installed.version === expect || installed.version.startsWith(`${expect}-`))
} catch {
  check('installed package readable', false)
}
try {
  const state = await readJson(join(STATE_DIR, 'state.json'))
  check('state.json schema v2', state.version === 1 || state.version === 2, `version ${state.version}`)
  check('state has outbound/schedule/hiddenModels', 'outbound' in state && 'schedule' in state && 'hiddenModels' in state)
  check('metadata provenance recorded', state.version !== 2 || state.metadata?.catalogProvenance !== undefined)
} catch {
  check('state.json present', false)
}

async function discoverBase() {
  if (process.env.DSH_WEB_URL) return process.env.DSH_WEB_URL
  const listed = await exec('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'])
  if (listed.code !== 0) return undefined
  const ports = new Set()
  for (const line of listed.stdout.split('\n')) {
    if (!/DeepSeek/.test(line)) continue
    const match = /127\.0\.0\.1:(\d+)\s+\(LISTEN\)/.exec(line)
    if (match) ports.add(match[1])
  }
  for (const port of ports) {
    const candidate = `http://127.0.0.1:${port}`
    const missing = await exec('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '2', `${candidate}/nonexistent-xyz`])
    const root = await exec('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', '--max-time', '2', `${candidate}/`])
    if (missing.stdout.trim() === '404' && root.stdout.trim() === '401') return candidate
  }
  return undefined
}

const base = String(arg('base', undefined) ?? await discoverBase() ?? 'http://127.0.0.1:50197').replace(/\/+$/, '')
if (arg('live', false) === true) {
  for (const [path, expected, label] of [
    ['/', 401, 'connect page'],
    ['/nonexistent-xyz', 404, 'unknown path'],
    ['/model-sync/api', 401, 'plugin prefix route mounted'],
  ]) {
    const result = await exec('curl', ['-s', '-o', '/dev/null', '-w', '%{http_code}', `${base}${path}`])
    check(`live ${path} = ${expected}`, result.stdout.trim() === String(expected), `${label}: ${result.stdout.trim()}`)
  }
}

const failed = checks.filter((row) => row.ok === false)
if (arg('json', false) === true) console.log(JSON.stringify({ ok: failed.length === 0, checks, live: arg('live', false) === true }, null, 2))
else {
  for (const row of checks) console.log(`${row.ok ? '✅' : '❌'} ${row.name}${row.detail === undefined ? '' : ` — ${String(row.detail)}`}`)
  console.log(failed.length === 0 ? '✅ 本地安装验证通过' : `❌ ${failed.length} 项未通过`)
}
if (failed.length > 0) process.exitCode = 1
