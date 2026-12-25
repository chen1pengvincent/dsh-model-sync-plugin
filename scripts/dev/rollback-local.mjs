#!/usr/bin/env node
/**
 * Print the rollback path for a local install. Read-only.
 * Usage: node scripts/dev/rollback-local.mjs [--baseline <dir>] [--json]
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return fallback
  return process.argv[index + 1] ?? true
}
const baselinePath = String(arg('baseline', ''))
let baseline
if (baselinePath.length > 0) {
  try {
    baseline = JSON.parse(await readFile(join(baselinePath, 'baseline.json'), 'utf8'))
  } catch {
    console.error(`读不到基线：${join(baselinePath, 'baseline.json')}`)
    process.exit(2)
  }
}
const plan = []
if (baseline !== undefined) {
  const previous = baseline.dependencies?.['dsh-model-sync-plugin']
  plan.push('快速回滚（若旧版本可在当前 DSH 安装）:')
  plan.push('  plugin_manager action=remove_bundle target=dsh-model-sync-plugin')
  plan.push(`  plugin_manager action=install_bundle target=${previous ?? '(无记录)'}`)
  plan.push('  → 重启 → node scripts/dev/verify-local.mjs --live')
}
plan.push('3.2.0 无法安装到 DSH 0.3.0-rc.1（engines.dsh 排除 0.3.x），因此 model-sync 的保底回滚是冷恢复:')
plan.push(`  退出应用 → rsync -a --delete <baseline>/profile/ ${'$DSH_HOME/profiles/desktop/'} → 重新打开`)
plan.push('注意: 本地安装会在 profile 里写入指向 .local-builds/ 的 file: 依赖，回滚前不要删除该目录。')
if (arg('json', false) === true) console.log(JSON.stringify({ plan }, null, 2))
else for (const line of plan) console.log(line)
