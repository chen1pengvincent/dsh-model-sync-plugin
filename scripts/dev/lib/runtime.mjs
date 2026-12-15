/**
 * Shared runtime facts for the local toolchain.
 *
 * Uses the Node/pnpm bundled with the Desktop app; no system toolchain needed.
 * Exit-code convention: 0 ok, 1 verification failed, 2 precondition missing,
 * 3 safety refusal.
 */
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
export const APP = process.env.DSH_APP || '/Applications/DeepSeek Harness.app'
export const ASAR = process.env.DSH_ASAR_DIR || join(APP, 'Contents', 'Resources', 'app.asar')
export const ELECTRON = process.env.DSH_DESKTOP_NODE_EXECUTABLE || join(APP, 'Contents', 'MacOS', 'DeepSeek Harness')
export const BUNDLED_NODE = join(APP, 'Contents', 'Resources', 'runtime', 'primary-runtime', 'dependencies', 'node', 'bin', 'node')
export const BUNDLED_PNPM = join(APP, 'Contents', 'Resources', 'runtime', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.mjs')
export const DESKTOP_CLI = join(APP, 'Contents', 'Resources', 'runtime', 'cli', 'bin', 'dsh')
export const DSH_HOME = process.env.DSH_HOME || join(process.env.HOME || '', '.dsh')
export const PROFILE_DIR = join(DSH_HOME, 'profiles', process.env.DSH_PROFILE || 'desktop')
export const STATE_DIR = join(PROFILE_DIR, 'model-sync')
export const LOCAL_BUILDS = join(REPO_ROOT, '.local-builds')

/** @param {string} path */
export function requirePath(path, label = path) {
  if (!existsSync(path)) {
    console.error(`缺少 ${label}：${path}`)
    process.exitCode = 2
    throw new Error('precondition-missing')
  }
  return path
}

/** Electron-as-node JSON probe: run a small module inside the host runtime. */
export async function electronEval(code) {
  const { stdout } = await run(ELECTRON, ['-e', code], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } })
  return stdout.trim()
}

export async function dshVersion() {
  const { stdout } = await run(BUNDLED_NODE, ['-e', `const fs=require('fs');console.log(JSON.parse(fs.readFileSync(${JSON.stringify(join(ASAR, 'dsh', 'package.json'))},'utf8')).version)`], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }).catch(async () => ({ stdout: await electronEval(`const fs=require('fs');process.stdout.write(JSON.parse(fs.readFileSync(${JSON.stringify(join(ASAR, 'dsh', 'package.json'))},'utf8')).version)`) }))
  return stdout.trim()
}

/** Run a command in a directory, streaming nothing; returns {code, stdout, stderr}. */
export async function exec(command, args, options = {}) {
  try {
    const { stdout, stderr } = await run(command, args, { maxBuffer: 32 * 1024 * 1024, ...options })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: /** @type {any} */ (error).code ?? 1, stdout: String(/** @type {any} */ (error).stdout ?? ''), stderr: String(/** @type {any} */ (error).stderr ?? '') }
  }
}

export function usage(lines) {
  console.log(lines.trim())
}

export function fail(code, message) {
  console.error(message)
  process.exitCode = code
}
