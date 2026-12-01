/** Local discovery and configuration API of the billion-context compression lane.
 * The host's transport and the lane's final upstream connection are separate.
 * Provider changes preserve unrelated configuration and go through the native API.
 */

import { readFileSync, readdirSync } from 'node:fs'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { request } from './http.js'

// Hosts used for migration and explicit configuration sync before a model sends traffic.
// A verified generation can claim its own HTTPS upstream at any port.
export const DEFAULT_PROXY_HOSTS = [
  'generativelanguage.googleapis.com',
  'api.openai.com',
  'api.anthropic.com',
]

/** bili's runtime state directory: where the lane announces its port. */
function stateDir(env = process.env) {
  const base = typeof env['XDG_STATE_HOME'] === 'string' && env['XDG_STATE_HOME'].length > 0
    ? env['XDG_STATE_HOME']
    : join(homedir(), '.local', 'state')
  return join(base, 'billion-context')
}

/** Whether a pid is alive. Signal 0 performs the permission and existence check. */
function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return /** @type {any} */ (error)?.code === 'EPERM'
  }
}

/** The compression lane's default port; it refuses a tunnel aimed at itself. */
export const BILI_ZONE_PORT = 18787

/**
 * Find the running bili lane.
 *
 * `proxy-origin` is written by the lane at startup and carries the pid, so it is
 * preferred: a stale port-zone from a previous boot would otherwise point at a
 * port that now belongs to something else.
 *
 * @param {{env?: NodeJS.ProcessEnv, dir?: string, isAlive?: (pid: number) => boolean}} [options]
 * @returns {{origin: string, pid?: number, instanceId?: string, lane?: string, configPath: string, statePath: string, source: string} | undefined}
 */
export function locate(options = {}) {
  const env = options.env ?? process.env
  const dir = options.dir ?? stateDir(env)
  const live = options.isAlive ?? alive
  const originPath = join(dir, 'proxy-origin')
  const zonePath = join(dir, 'port-zone.json')
  const configPath = typeof env['BILI_CONFIG_FILE'] === 'string' && env['BILI_CONFIG_FILE'].length > 0
    ? env['BILI_CONFIG_FILE']
    : join(typeof env['XDG_CONFIG_HOME'] === 'string' && env['XDG_CONFIG_HOME'].length > 0 ? env['XDG_CONFIG_HOME'] : join(homedir(), '.config'), 'billion-context', 'billion-context.json')

  const readRecord = (path) => {
    try { return JSON.parse(readFileSyncSafe(path) ?? 'null') } catch { return undefined }
  }
  const port = readRecord(zonePath)?.lanes?.dsh
  const zone = Number.isInteger(port) && port > 0 && port <= 65535 ? `http://127.0.0.1:${port}` : undefined
  const attached = env.BILLION_CONTEXT_PROXY?.replace(/\/+$/, '')
  const localEndpoint = (value) => {
    if (typeof value !== 'string') return undefined
    try {
      const url = new URL(value)
      if (url.protocol === 'http:' && ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
          && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash) return url.origin
    } catch { /* Ignore invalid discovery records. */ }
  }
  const requested = localEndpoint(attached)
  if (attached && !requested) return undefined
  const records = [readRecord(originPath)]
  // proxy-origin is shared by all lanes; an unrelated client may have
  // announced itself last. Match the host's attached endpoint, or the only
  // live DSH lane. An unlabelled legacy record also needs DSH's port record.
  let files
  try { files = readdirSync(join(dir, 'instances')) } catch { files = [] }
  for (const name of files) {
    if (name.endsWith('.json')) records.push(readRecord(join(dir, 'instances', name)))
  }
  const candidates = []
  for (const record of records) {
    const endpoint = localEndpoint(record?.origin)
    if (!endpoint || !Number.isInteger(record.pid) || !live(record.pid)) continue
    if (requested ? endpoint !== requested : record.lane !== 'dsh' && (record.lane || endpoint !== zone)) continue
    candidates.push({ origin: endpoint, pid: record.pid, instanceId: record.instanceId, lane: record.lane,
      configPath, statePath: dir, source: 'instance' })
  }
  const explicit = candidates.filter((candidate) => candidate.lane === 'dsh')
  const matching = !requested && explicit.length ? explicit : candidates
  const unique = new Map(matching.map((record) => [JSON.stringify([record.origin, record.pid, record.instanceId]), record]))
  if (unique.size === 1) return unique.values().next().value
  // A preferred port survives shutdown. Reserve it for the gateway, but never
  // treat it or an ambiguous multi-instance discovery as authority for a PUT.
  const hint = requested ?? zone ?? matching[0]?.origin
  if (hint) return { origin: hint, lane: 'dsh', configPath, statePath: dir, source: 'candidate' }
  return undefined
}

/** Synchronous read that returns undefined instead of throwing. */
function readFileSyncSafe(path) {
  try {
    return readFileSync(path, 'utf8')
  } catch {
    return undefined
  }
}

/**
 * Strip comments and trailing commas so a hand-edited JSONC config can be read.
 *
 * A tiny scanner rather than a regex: a `//` inside a URL string must not be
 * treated as a comment, and bili's config is full of URLs.
 * @param {string} text
 */
export function parseJsonc(raw) {
  const text = raw.replace(/^\uFEFF/, '')
  let out = ''
  let inString = false
  let inLine = false
  let inBlock = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    const next = text[index + 1]
    if (inLine) {
      if (char === '\n') { inLine = false; out += char }
      continue
    }
    if (inBlock) {
      if (char === '*' && next === '/') { inBlock = false; index += 1 }
      continue
    }
    if (inString) {
      out += char
      if (char === '\\') { out += next ?? ''; index += 1; continue }
      if (char === '"') inString = false
      continue
    }
    if (char === '"') { inString = true; out += char; continue }
    if (char === '/' && next === '/') { inLine = true; index += 1; continue }
    if (char === '/' && next === '*') { inBlock = true; index += 1; continue }
    if (char === '}' || char === ']') {
      // A trailing comma is legal JSONC and illegal JSON. Doing this here
      // instead of with a regex afterwards keeps `{"h":"x,}"}` intact: a
      // rewrite would silently change a user's header value.
      out = out.replace(/,\s*$/, '')
    }
    out += char
  }
  return out
}

/** Read the on-disk config, or `{}` when it does not exist yet. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

export class BiliConfigError extends Error {
  constructor(message) {
    super(message)
    this.name = 'BiliConfigError'
  }
}

/**
 * Read the lane config for a *write*. `readConfigFile` swallows every failure
 * into `{}`, which is fine for a display but not for a write: the lane replaces
 * the whole `providers` table, so writing "what we read" of an unreadable file
 * deletes every entry the user had. Only a missing file may become an empty
 * table; anything else has to stop the write.
 *
 * @param {string} path
 * @returns {Promise<Record<string, any>>}
 */
export async function readConfigStrict(path) {
  let text
  try {
    text = await readFile(path, 'utf8')
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') return {}
    throw new BiliConfigError(`bili 配置读不动（${String(/** @type {any} */ (error)?.code ?? messageOf(error))}）：${path}`)
  }
  try {
    const parsed = JSON.parse(parseJsonc(text))
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
  } catch (error) {
    throw new BiliConfigError(`bili 配置解析失败，没有写入：${String(/** @type {any} */ (error)?.message ?? error)}`)
  }
}

/** Lenient read for displays: an unreadable file shows as an empty table. */
export async function readConfigFile(path) {
  try {
    return await readConfigStrict(path)
  } catch {
    return {}
  }
}

/**
 * The provider keys that carry a proxy for a host. bili keeps a second entry for
 * MITM-lane traffic under the `mitm://` scheme, so a host that already has one
 * gets both updated: leaving the twin alone would make half the traffic direct.
 * @param {Record<string, unknown> | undefined} providers
 * @param {string} host
 */
/** `https://Host:443/` and `https://host` address the same provider. */
function normalizeKey(key) {
  return String(key).trim().toLowerCase().replace(/^([a-z]+):\/\//, '$1://').replace(/:443(?=\/|$)/, '').replace(/\/+$/, '')
}

function entryKeys(providers, host) {
  const wanted = `https://${host}`
  /** @type {string[]} */
  const keys = [wanted]
  for (const key of Object.keys(providers ?? {})) {
    const normalized = normalizeKey(key)
    // Reuse the spelling that is already there (`https://Host:443`) instead of
    // adding a second entry for the same host.
    if (normalized === wanted) keys[0] = key
    else if (normalized === `mitm://${host}`) keys.push(key)
  }
  return keys
}

/**
 * Compute the smallest edit that makes every listed host use `proxy`.
 *
 * @param {{providers?: Record<string, any>} & Record<string, unknown>} config parsed config
 * @param {readonly string[]} hosts
 * @param {string} proxy absolute `http://host:port`
 * @returns {{next: Record<string, unknown>, touched: {key: string, previous?: unknown, created: boolean}[], unchanged: string[]}}
 */
export function planProviders(config, hosts, proxy) {
  const providers = config.providers !== null && typeof config.providers === 'object' && !Array.isArray(config.providers)
    ? { .../** @type {Record<string, any>} */ (config.providers) }
    : {}
  /** @type {{key: string, previous?: unknown, created: boolean}[]} */
  const touched = []
  /** @type {string[]} */
  const unchanged = []

  for (const host of hosts) {
    for (const key of entryKeys(providers, host)) {
      const current = providers[key]
      if (current !== null && typeof current === 'object' && !Array.isArray(current)) {
        if (/** @type {any} */ (current).proxy === proxy) {
          unchanged.push(key)
          continue
        }
        const replacement = { .../** @type {Record<string, unknown>} */ (current), proxy }
        touched.push({ key, previous: structuredClone(current), created: false, written: structuredClone(replacement) })
        providers[key] = replacement
        continue
      }
      const created = { proxy }
      touched.push({ key, previous: current, created: current === undefined, written: structuredClone(created) })
      providers[key] = created
    }
  }

  return { next: { ...config, providers }, touched, unchanged }
}

/** Build the reverse edit: drop the proxy this plugin wrote and restore what was there. */
export function revertProviders(config, touched) {
  const providers = config.providers !== null && typeof config.providers === 'object' && !Array.isArray(config.providers)
    ? { .../** @type {Record<string, any>} */ (config.providers) }
    : {}
  for (const entry of touched) {
    // The user may have edited this entry after we wrote it (their own note, a
    // different proxy, a different shape). Undoing our write must not delete or
    // overwrite their edit — the revoke is ours to withdraw, not theirs.
    const current = providers[entry.key]
    const expected = entry.written
    if (expected !== undefined && JSON.stringify(current) !== JSON.stringify(expected)) continue
    if (entry.created) {
      delete providers[entry.key]
      continue
    }
    if (entry.previous === undefined) continue
    providers[entry.key] = entry.previous
  }
  return { ...config, providers }
}

/**
 * Push a config through bili's own validated channel.
 *
 * The HTTP API is the only path that validates the payload **and** applies it
 * without a restart (the lane watches no files). It is reached over a raw socket
 * on purpose: `fetch` is the very thing bili rewrites, and the process
 * environment may ask node to route loopback through the system proxy.
 *
 * @param {string} origin
 * @param {unknown} config
 * @returns {Promise<{status: number, body: string}>}
 */
/**
 * Write just the providers table.
 *
 * The lane's PUT handler reads its own file, replaces `providers` wholesale and
 * keeps every other key. Sending the full config instead would make this
 * plugin an author of `compress`/`security` too, and a stale read would then
 * silently revert someone else's edit — the exact cross-plugin coupling worth
 * avoiding.
 *
 * @param {string} origin
 * @param {Record<string, unknown>} providers
 * @param {{timeoutMs?: number}} [options]
 */
export async function putProviders(origin, providers, options = {}) {
  return putConfig(origin, { providers }, options)
}

export async function putConfig(origin, config, options = {}) {
  const body = JSON.stringify(config)
  const reply = await request({
    url: `${origin.replace(/\/+$/, '')}/__bili/config`,
    method: 'PUT',
    headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)) },
    body,
    proxy: undefined,
    timeoutMs: options.timeoutMs ?? 8_000,
  })
  return { status: reply.status, body: reply.text }
}

/** Match the listener to the instance that announced itself, before reading its config. */
export async function getHealth(origin) {
  const reply = await request({ url: `${origin}/__bili/health`, method: 'GET', proxy: undefined, timeoutMs: 2_000 })
  if (reply.status !== 200) return undefined
  try { return JSON.parse(reply.text) } catch { return undefined }
}

/** Retire idle dispatchers without interrupting in-flight model streams. */
export async function reloadConfig(origin) {
  const reply = await request({ url: new URL('/__bili/config/reload', origin).href,
    method: 'POST', headers: { 'content-length': '0' }, proxy: undefined, timeoutMs: 2_000 })
  if (reply.status !== 200) return false
  try { return JSON.parse(reply.text).ok === true } catch { return false }
}

/** Read bili's effective config (used to confirm a write landed). */
export async function getConfig(origin, options = {}) {
  const reply = await request({ url: `${origin.replace(/\/+$/, '')}/__bili/config`, method: 'GET', proxy: undefined, timeoutMs: options.timeoutMs ?? 8_000 })
  return { status: reply.status, text: reply.text }
}

/** Keep the previous config on disk, next to this plugin's own state. */
export async function backupConfig(dir, config) {
  await mkdir(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const path = join(dir, `bili-config-${stamp}.json`)
  await writeFile(path, `${JSON.stringify(config, undefined, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  return path
}
