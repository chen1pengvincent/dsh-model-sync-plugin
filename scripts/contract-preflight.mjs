#!/usr/bin/env node
/**
 * T4 — build/contract preflight against the running DSH installation.
 *
 * Read-only. Asserts the three contracts the refactor relies on:
 *  1. the installed DSH version satisfies this package's `engines.dsh`;
 *  2. `models/catalog` is still bound to the `modelController` service;
 *  3. the official model selector still loads that catalog and reloads on
 *     `llm/models-updated` (the two things the catalog projection depends on).
 *
 * Exit codes: 0 compatible, 1 contract drift, 2 payload missing.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import { satisfies } from './dev/lib/compat.mjs'
import { ASAR, BUNDLED_NODE, REPO_ROOT, dshVersion, electronEval, fail } from './dev/lib/runtime.mjs'

const manifest = JSON.parse(await readFile(join(REPO_ROOT, 'package.json'), 'utf8'))
const range = manifest.engines?.dsh
let dsh
try {
  dsh = await dshVersion()
} catch {
  fail(2, '找不到 DSH 安装：设置 DSH_APP 或 DSH_ASAR_DIR')
  process.exit(2)
}

const sources = await electronEval(`
  const fs = require('fs')
  const root = ${JSON.stringify(join(ASAR, 'dsh', 'node_modules', '@deepseek-ai'))}
  const read = (path) => { try { return fs.readFileSync(path, 'utf8') } catch { return '' } }
  const typertCandidates = [
    root + '/dsh-api-settings-controller/lib/typert.host.js',
    root + '/dsh-api-settings-controller/src/models.ts',
  ]
  const selectorCandidates = [
    root + '/dsh-client-ui-model-selection/lib/client.js',
    root + '/dsh-client-ui-model-selection/src/client/catalog.ts',
  ]
  process.stdout.write(JSON.stringify({
    typert: typertCandidates.map(read).join('\\n'),
    selector: selectorCandidates.map(read).join('\\n'),
  }))
`)
const { typert, selector } = JSON.parse(sources)
const problems = []
if (!satisfies(dsh, range)) problems.push(`engines.dsh "${range}" 不接受当前 DSH ${dsh}`)
if (!/['"]models\/catalog['"]\s*:\s*\{[^}]*service['"]?\s*:\s*['"]modelController['"]/.test(typert)) {
  problems.push('找不到 models/catalog → modelController 的严格描述符（目录投影依赖它）')
}
if (!/remote\.models\.catalog/.test(selector)) problems.push('官方模型选择器不再调用 remote.models.catalog')
if (!/llm\/models-updated/.test(selector)) problems.push('官方模型选择器不再监听 llm/models-updated（保存后不会刷新）')
if (problems.length === 0) {
  console.log(`✅ 契约预检通过：DSH ${dsh} · engines "${range}" · models/catalog → modelController · 选择器监听 llm/models-updated`)
} else {
  console.error(`❌ 契约已变化（DSH ${dsh}）：\n- ${problems.join('\n- ')}`)
  console.error('   目录投影会安全降级为「未生效」；请重新核对 design D1a 后再发布。')
  process.exitCode = 1
}
