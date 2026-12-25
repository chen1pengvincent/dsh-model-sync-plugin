#!/usr/bin/env node
/**
 * Print the exact plugin_manager calls for a tarball built by pack.mjs.
 * Never installs into the live profile itself.
 *
 * Usage: node scripts/dev/install-local.mjs --tarball <abs tgz> [--json]
 */
import { readFile } from 'node:fs/promises'

import { PROFILE_DIR } from './lib/runtime.mjs'

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return fallback
  return process.argv[index + 1] ?? true
}
const tarball = arg('tarball', undefined)
if (typeof tarball !== 'string' || !tarball.startsWith('/')) {
  console.error('用法: node scripts/dev/install-local.mjs --tarball /abs/path/x.tgz')
  process.exit(2)
}
let manifest = {}
try {
  manifest = JSON.parse(await readFile(`${PROFILE_DIR}/package.json`, 'utf8'))
} catch { /* profile missing: the tool call will explain */ }
const saved = manifest.dependencies?.['dsh-model-sync-plugin']
const current = saved === `file:${tarball}`
const calls = []
if (current) calls.push('plugin_manager action=remove_bundle target=dsh-model-sync-plugin')
calls.push(`plugin_manager action=install_bundle target=${tarball}`)
if (arg('json', false) === true) console.log(JSON.stringify({ saved, retryRequiresRemove: current, calls }, null, 2))
else {
  console.log('按顺序执行（root agent 工具调用）:')
  for (const call of calls) console.log(`  ${call}`)
  console.log('期望: {"application":"restart-required"|"applied","bundle":"dsh-model-sync-plugin"}')
  if (current) console.log('说明: 该 tarball 已是保存的依赖（重试场景），HMR 会拒绝重复安装，需先 remove_bundle。')
  console.log('未安装前先运行 snapshot-profile.mjs；安装后重启应用再运行 verify-local.mjs --live。')
}
