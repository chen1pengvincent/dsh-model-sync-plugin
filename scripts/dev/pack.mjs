#!/usr/bin/env node
/**
 * Build a local `.tgz` with the app's own pnpm, verify it, and print the exact
 * `plugin_manager install_bundle` call. Never installs anything itself.
 *
 * Usage: node scripts/dev/pack.mjs [--plugin <dir>] [--version <semver>]
 *        [--out .local-builds/tgz] [--write-package-json] [--json]
 */
import { execFile } from 'node:child_process'
import { cp, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { sizeOf, ensureLayout, recordArtifact, sha256, TGZ_DIR } from './lib/artifacts.mjs'
import { satisfies } from './lib/compat.mjs'
import { ASAR, BUNDLED_NODE, BUNDLED_PNPM, REPO_ROOT, dshVersion, exec, fail } from './lib/runtime.mjs'

const run = promisify(execFile)

function arg(name, fallback) {
  const index = process.argv.indexOf(`--${name}`)
  if (index === -1) return fallback
  const value = process.argv[index + 1]
  if (value === undefined || value.startsWith('--')) return true
  return value
}

const pluginDir = resolve(arg('plugin', REPO_ROOT))
const manifest = JSON.parse(await readFile(join(pluginDir, 'package.json'), 'utf8'))
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')
const version = typeof arg('version', undefined) === 'string' ? arg('version') : `${manifest.version}-local.${stamp}`
const outDir = resolve(arg('out', TGZ_DIR))
await ensureLayout()

const staging = await mkdtemp(join(tmpdir(), 'model-sync-pack-'))
try {
  // Stage a clean copy: pnpm honours `files`, but a clean tree also keeps
  // node_modules and .git out of the build entirely.
  await cp(pluginDir, staging, {
    recursive: true,
    filter: (source) => !/(?:node_modules|\.git|\.local-builds|\.asar)(?:[/\\]|$)/.test(source.slice(pluginDir.length)),
  })
  const stagedManifestPath = join(staging, 'package.json')
  const staged = JSON.parse(await readFile(stagedManifestPath, 'utf8'))
  if (arg('write-package-json', false) === true) {
    await writeFile(join(pluginDir, 'package.json'), `${JSON.stringify({ ...manifest, version }, null, 2)}\n`)
  }
  staged.version = version
  await writeFile(stagedManifestPath, `${JSON.stringify(staged, null, 2)}\n`)
  const packed = await run(BUNDLED_NODE, [BUNDLED_PNPM, 'pack', '--config.ignore-scripts=true', '--json', '--pack-destination', outDir], {
    cwd: staging,
    env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined },
  })
  const result = JSON.parse(packed.stdout)
  const tarball = result.filename?.startsWith('/') ? result.filename : join(outDir, result.filename)
  const entries = result.files.map((file) => file.path)
  const problems = []
  if (!entries.includes('package.json')) problems.push('package.json missing from the tarball')
  if (!entries.some((entry) => entry.startsWith('lib/'))) problems.push('lib/ missing from the tarball')
  if (!entries.includes('cordis.patch.yml')) problems.push('cordis.patch.yml missing from the tarball')
  if (entries.some((entry) => entry.startsWith('test/') || entry.startsWith('node_modules/') || entry.startsWith('.'))) problems.push('private files leaked into the tarball')
  const dsh = await dshVersion().catch(() => undefined)
  const compatible = dsh === undefined ? false : satisfies(dsh, staged.engines?.dsh ?? '')
  if (!compatible) problems.push(`engines.dsh "${staged.engines?.dsh}" does not accept DSH ${dsh ?? '(unknown)'}`)
  const digest = await sha256(tarball)
  const record = {
    name: staged.name, version, tarball, sha256: digest, bytes: await sizeOf(tarball),
    packedAt: new Date().toISOString(), dshVersion: dsh,
    sourceRepoCommit: (await run('git', ['rev-parse', 'HEAD'], { cwd: pluginDir })).stdout.trim(),
    sourceDirty: (await run('git', ['status', '--porcelain'], { cwd: pluginDir })).stdout.trim().length > 0,
  }
  await recordArtifact(record)
  const summary = {
    artifact: tarball, name: staged.name, version, sha256: digest, compatible, dshVersion: dsh,
    problems,
    next: `plugin_manager action=install_bundle target=${tarball}`,
  }
  if (arg('json', false) === true) console.log(JSON.stringify(summary, null, 2))
  else {
    console.log(`打包完成: ${tarball}`)
    console.log(`版本: ${version} · sha256: ${digest} · DSH: ${dsh ?? '未知'} · 兼容: ${compatible ? '是' : '否'}`)
    if (problems.length > 0) console.error(`问题:\n- ${problems.join('\n- ')}`)
    console.log(`下一步（root agent 工具调用）: ${summary.next}`)
  }
  if (problems.length > 0) process.exitCode = compatible ? 1 : 2
} finally {
  await rm(staging, { recursive: true, force: true })
}
