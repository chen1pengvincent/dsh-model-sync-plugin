/**
 * Finding the network proxy the machine is actually using.
 *
 * The user's mental model is "I turned on my proxy app, so requests that need
 * it should go through it". On macOS that switch lives in System Settings and
 * is readable through `scutil --proxy`; on Windows it lives in the Internet
 * Settings registry key; on Linux it is conventions in the environment. This
 * module asks each of those in its own language and returns one URL, or
 * `undefined` when no proxy is on.
 *
 * Configuration views and requests each read current policy. Actual requests call
 * routeFor(targetUrl), which reads current policy and distinguishes a valid
 * direct exit from an unsupported or unreadable configuration.
 */

import { execFile } from 'node:child_process'
import { BlockList, isIP } from 'node:net'

import { parseProxy } from './http.js'

/** Commands are given a budget so a wedged system tool cannot stall a check. */
const EXEC_TIMEOUT_MS = 2_000

/**
 * Run a command and resolve its stdout, or `undefined` on any failure.
 * @param {string} file
 * @param {string[]} args
 * @returns {Promise<string | undefined>}
 */
function run(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: EXEC_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
      resolve(error === null ? String(stdout) : undefined)
    })
  })
}

const direct = (reason) => ({ kind: 'direct', reason })
const blocked = (reason) => ({ kind: 'blocked', reason })
const REGISTRY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'

const privateIPs = new BlockList()
for (const [address, bits] of [
  ['127.0.0.0', 8], ['10.0.0.0', 8], ['172.16.0.0', 12], ['192.168.0.0', 16],
  ['169.254.0.0', 16], ['0.0.0.0', 32], ['::1', 128], ['::', 128], ['fc00::', 7], ['fe80::', 10],
]) privateIPs.addSubnet(address, bits, isIP(address) === 6 ? 'ipv6' : 'ipv4')

function describeTarget(value) {
  try {
    if (!(value instanceof URL) && typeof value !== 'string') return undefined
    const url = new URL(value)
    if (url.username || url.password) return undefined
    const scheme = { 'https:': 'https', 'wss:': 'https', 'http:': 'http', 'ws:': 'http' }[url.protocol]
    if (!scheme) return undefined
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
    if (!host || host.startsWith('.') || host.endsWith('.') || host.includes('..') || url.port === '0') return undefined
    const family = isIP(host)
    const local = family ? privateIPs.check(host, family === 6 ? 'ipv6' : 'ipv4')
      : !host.includes('.') || host.endsWith('.localhost') || host.endsWith('.local')
    return { host, family, local, scheme, port: Number(url.port || (scheme === 'https' ? 443 : 80)) }
  } catch { return undefined }
}

function isBypassed(target, patterns) {
  return patterns.some((raw) => {
    const value = raw.trim().toLowerCase()
    if (!value || value === '<local>') return false // Single-label names are already local.
    if (value.includes('/')) {
      if (!target.family) return false // Never resolve the upstream name to test a CIDR.
      const match = /^([^/]+)\/(\d{1,3})$/.exec(value)
      if (!match || !isIP(match[1])) return false
      try {
        const list = new BlockList()
        list.addSubnet(match[1], Number(match[2]), isIP(match[1]) === 6 ? 'ipv6' : 'ipv4')
        return list.check(target.host, target.family === 6 ? 'ipv6' : 'ipv4')
      } catch { return false }
    }
    const match = isIP(value) === 6 ? [null, value] : /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(value)
    if (!match || (match[2] && Number(match[2]) !== target.port)) return false
    const pattern = match[1].replace(/^\[|\]$/g, '').replace(/\.$/, '')
    if (isIP(pattern) === 6) {
      // Scoped IPv6 literals are not valid WHATWG URL hosts.
      return !pattern.includes('%') && target.family === 6 && new URL('http://[' + pattern + ']').hostname === '[' + target.host + ']'
    }
    if (pattern === '*') return true
    if (pattern.startsWith('.')) return target.host === pattern.slice(1) || target.host.endsWith(pattern)
    if (!pattern.includes('*')) return target.host === pattern
    // Match literal segments in order. Avoid executing regexes from a bypass list.
    const parts = pattern.split('*')
    const first = parts.shift()
    const last = parts.pop()
    if (!target.host.startsWith(first) || !target.host.endsWith(last)) return false
    let pos = first.length
    for (const part of parts) {
      pos = target.host.indexOf(part, pos)
      if (pos === -1) return false
      pos += part.length
    }
    return pos <= target.host.length - last.length
  })
}

function localDecision(target, env) {
  if (!target) return blocked('invalid-target')
  if (target.local) return direct('local')
  if (isBypassed(target, (env.no_proxy ?? env.NO_PROXY ?? '').split(/[\s,]+/))) return direct('bypass')
}

function viaProxy(value) {
  try {
    if (!value || /\s/.test(value)) return blocked('invalid-proxy')
    const raw = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : 'http://' + value
    const u = new URL(raw)
    if (u.protocol !== 'http:') return blocked('unsupported-proxy')
    if (u.pathname !== '/' || u.search || u.hash || (!u.username && u.password) || !parseProxy(raw)) {
      return blocked('invalid-proxy')
    }
    return { kind: 'proxy', url: raw }
  } catch { return blocked('invalid-proxy') }
}

// Only root fields describe the default network. Nested service policies need an OS resolver.
function readMacFields(text) {
  if (typeof text !== 'string') return undefined
  const lines = text.trim().split(/\r?\n/)
  const wrapped = lines[0]?.trim() === '<dictionary> {'
  if (wrapped) lines.shift()
  const values = {}
  const exceptions = []
  const nested = []
  let closed = false
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (line === '}') {
      if (nested.length) nested.pop()
      else if (wrapped && !closed) closed = true
      else return undefined
      continue
    }
    const m = /^([^:\s]+)\s*:\s*(.*?)$/.exec(line)
    if (!m || closed) return undefined
    if (/^<(array|dictionary)> \{$/.test(m[2])) {
      if (!nested.length) values[m[1]] = true
      nested.push(m[1])
    } else if (!nested.length) values[m[1]] = m[2]
    else if (nested.length === 1 && nested[0] === 'ExceptionsList') exceptions.push(m[2])
  }
  if (nested.length || (wrapped ? !closed : !Object.keys(values).some(k => /Enable$/.test(k)))) return undefined
  return { values, exceptions }
}

function manualMacProxy(values, scheme) {
  const prefix = scheme.toUpperCase()
  const host = values[prefix + 'Proxy']
  const port = values[prefix + 'Port']
  if (typeof host !== 'string' || !host || /[\s/@?#]/.test(host) || !/^\d+$/.test(port)) return blocked('invalid-proxy')
  const bare = host.replace(/^\[|\]$/g, '')
  if ((host.includes('[') || host.includes(']')) && (host !== '[' + bare + ']' || isIP(bare) !== 6)) return blocked('invalid-proxy')
  if (bare.includes(':') && isIP(bare) !== 6) return blocked('invalid-proxy')
  return viaProxy('http://' + (isIP(bare) === 6 ? '[' + bare + ']' : bare) + ':' + port)
}

export function parseScutilProxy(text) {
  const data = readMacFields(text)
  if (data?.values.HTTPSEnable === '1') return manualMacProxy(data.values, 'https').url
}

function registryFields(text) {
  if (typeof text !== 'string' || !text.trim()) return undefined
  const values = {}
  for (const line of text.split('\n')) {
    const row = /^\s+(\w+)\s+REG_\w+\s+(.+?)\s*$/.exec(line)
    if (row) values[row[1]] = row[2]
  }
  return Object.keys(values).length || /^HKEY_/m.test(text) ? values : undefined
}

function manualWindowsProxy(value, scheme) {
  if (!value) return blocked('invalid-proxy')
  if (!/^[a-z]+=/.test(value.toLowerCase())) return viaProxy(value)
  const mappings = new Map()
  for (const item of value.split(';').filter(Boolean)) {
    const pair = /^(http|https|socks|ftp)=(.+)$/i.exec(item.trim())
    if (!pair) return blocked('invalid-proxy')
    mappings.set(pair[1].toLowerCase(), pair[2].trim())
  }
  if (mappings.has(scheme)) return viaProxy(mappings.get(scheme))
  if (mappings.has('socks')) return blocked('unsupported-proxy')
  return direct('system-direct')
}

export function parseWindowsProxy(text) {
  const r = registryFields(text)
  if (Number(r?.ProxyEnable) === 1) return manualWindowsProxy(r.ProxyServer ?? r.Proxy, 'https').url
}

export function envProxy(env, scheme = 'https') {
  const variable = scheme === 'https' ? 'HTTPS_PROXY' : 'HTTP_PROXY'
  for (const name of [variable.toLowerCase(), variable, 'all_proxy', 'ALL_PROXY']) {
    const value = env[name]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
}

/** Pure URL-specific decision. Only an explicit proxy result carries a transport address. */
export function resolveProxyRoute(targetUrl, { platform, env = {}, system, windowsConnections } = {}) {
  const target = describeTarget(targetUrl)
  const local = localDecision(target, env)
  if (local) return local
  return externalRoute(target, { platform, env, system, windowsConnections })
}

// With no target the panel describes the configured HTTPS ingress before host exceptions.
function externalRoute(target, { platform, env, system, windowsConnections }) {
  const scheme = target?.scheme ?? 'https'
  if (platform === 'darwin') {
    const data = readMacFields(system)
    if (!data) return blocked('system-unavailable')
    const { values: v, exceptions } = data
    if (target && isBypassed(target, exceptions)) return direct('bypass')
    if (['ProxyAutoConfigEnable', 'ProxyAutoDiscoveryEnable', 'SOCKSEnable'].some(key =>
      v[key] !== undefined && !['0', '1'].includes(v[key]))) return blocked('invalid-proxy')
    if (v.ProxyAutoConfigEnable === '1' || v.ProxyAutoDiscoveryEnable === '1') return blocked('automatic-proxy')
    if (v.__SCOPED__ || v.__SERVICES__ || v.__SUPPLEMENTAL__) return blocked('scoped-proxy')
    const flag = v[scheme.toUpperCase() + 'Enable']
    if (flag === '1') return manualMacProxy(v, scheme)
    if (flag !== undefined && flag !== '0') return blocked('invalid-proxy')
    return v.SOCKSEnable === '1' ? blocked('unsupported-proxy') : direct('system-direct')
  }
  if (platform === 'win32') {
    const v = registryFields(system)
    if (!v) return blocked('system-unavailable')
    if (target && isBypassed(target, (v.ProxyOverride ?? '').split(';'))) return direct('bypass')
    const flagsHex = registryFields(windowsConnections)?.DefaultConnectionSettings
    const flags = flagsHex && /^[\da-f]{24,}$/i.test(flagsHex) ? Number.parseInt(flagsHex.slice(16, 18), 16) : undefined
    if ((flagsHex !== undefined && flags === undefined)
      || (v.AutoDetect !== undefined && ![0, 1].includes(Number(v.AutoDetect)))) return blocked('invalid-proxy')
    if ((flags === undefined && v.AutoConfigURL) || Number(v.AutoDetect) === 1 || (flags & 12)) return blocked('automatic-proxy')
    if (flags === undefined && v.AutoDetect === undefined) return blocked('system-unavailable')
    // HKCU and the connection flags are read separately. A switch in progress
    // can leave disagreeing snapshots; wait for the next per-request read.
    if (flags !== undefined && v.ProxyEnable !== undefined && Boolean(flags & 2) !== (Number(v.ProxyEnable) === 1)) {
      return blocked('system-unavailable')
    }
    if (Number(v.ProxyEnable) === 1 || (flags & 2)) return manualWindowsProxy(v.ProxyServer ?? v.Proxy, scheme)
    if (v.ProxyEnable !== undefined && Number(v.ProxyEnable) !== 0) return blocked('invalid-proxy')
    return direct('system-direct')
  }
  const proxy = envProxy(env, scheme)
  return proxy ? viaProxy(proxy) : direct('no-environment-proxy')
}

function summary(url) {
  try {
    const parsed = new URL(url.includes('://') ? url : 'http://' + url)
    return parsed.host
  } catch { return 'an unrecognized proxy' }
}

async function readPolicy(options) {
  const platform = options.platform ?? process.platform
  const env = options.env ?? process.env
  const exec = options.exec ?? run
  try {
    if (platform === 'darwin') return { platform, env, system: await exec('scutil', ['--proxy']) }
    if (platform === 'win32') {
      const [system, windowsConnections] = await Promise.all([
        exec('reg', ['query', REGISTRY]), exec('reg', ['query', REGISTRY + '\\Connections', '/v', 'DefaultConnectionSettings']),
      ])
      return { platform, env, system, windowsConnections }
    }
  } catch { /* Keep the OS source. An unreadable policy must not fall back to an old env proxy. */ }
  return { platform, env }
}

function describePolicy(policy) {
  const source = ['win32', 'darwin'].includes(policy.platform) ? 'system' : 'env'
  const route = externalRoute(undefined, policy)
  if (route.kind === 'proxy') return { source, url: route.url, detail: `HTTPS proxy: ${summary(route.url)}` }
  if (route.kind === 'blocked') return { source, reason: route.reason, detail: `HTTPS proxy unavailable (${route.reason})` }
  return { source: 'none', detail: 'No HTTPS proxy configured' }
}

/** A summary for legacy callers; only .url is used for transport. */
export async function detectSystemProxy(options = {}) {
  return describePolicy(await readPolicy(options))
}

/** Share concurrent reads; a later request or panel refresh always reads again. */
export class ProxyWatcher {
  constructor(options = {}) {
    this.options = options
  }

  async snapshot() {
    if (this.policyRead) return this.policyRead
    const pending = readPolicy(this.options)
    this.policyRead = pending
    try { return await pending }
    finally { if (this.policyRead === pending) this.policyRead = undefined }
  }

  async routeFor(targetUrl) {
    const target = describeTarget(targetUrl)
    const local = localDecision(target, this.options.env ?? process.env)
    if (local) return local
    return externalRoute(target, await this.snapshot())
  }

  async current() {
    return describePolicy(await this.snapshot())
  }

  invalidate() {
    this.policyRead = undefined
  }
}

function foreignEndpoint(value) {
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const raw = value.trim()
  try {
    const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`)
    if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash || url.port === '0') return undefined
    return url
  } catch {
    return undefined
  }
}

/** Labels contain only scheme and authority, even for credentialed proxies. */
export function proxyDisplay(value) {
  return foreignEndpoint(value)?.origin
}
