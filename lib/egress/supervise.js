import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { isDeepStrictEqual as equal } from 'node:util'

import { DEFAULT_PROXY_HOSTS, reloadConfig } from '../bili.js'
import { writeJsonAtomic } from '../state.js'
import { decide, entryProxy, providerHost, sameProxy } from './decide.js'
import { execute, LaneUnavailable, readLane, settlePending } from './execute.js'
import { withLock } from './lock.js'

const FIRST_TICK_MS = 5_000
const TICK_MS = 20_000
const CLAIM_TTL_MS = 60_000
const VERIFIED_RELOAD_VERSIONS = new Set(['0.1.216', '0.1.217', '0.1.218'])

async function readJournal(file) {
  try {
    const value = JSON.parse(await readFile(file, 'utf8'))
    if (value?.version !== 1 || !value.lanes || typeof value.lanes !== 'object' || Array.isArray(value.lanes)) {
      throw new Error('unrecognized journal')
    }
    return value
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, lanes: {} }
    throw new Error('model-sync egress journal could not be read', { cause: error })
  }
}

function pendingFor(lane, profile) {
  return lane.pending?.some(({ key, record }) => record?.owner === profile || lane.entries[key]?.owner === profile)
}

/** Expose the configured fallback only. Bili's process can also supply env rules. */
function fallback(config, providers, hosts) {
  if (Object.entries(providers).some(([key, entry]) => hosts.includes(providerHost(key.trim())) && entryProxy(entry))) return 'lane'
  if (config.upstreamProxyMode === 'direct') return 'direct'
  if (typeof config.upstreamProxy === 'string' && config.upstreamProxy.trim() !== '') return 'global-proxy'
  return 'unknown'
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

function claimActive(claim, now) {
  return now - claim.at < CLAIM_TTL_MS && now >= claim.at && pidAlive(claim.pid)
}

// Only its registered spawning host can establish the initial environment
// provenance. The random instance ID and PID keep that proof local to one run.
function ownedInstance(where, health, lane) {
  if (where.lane !== 'dsh' || !where.instanceId || !VERIFIED_RELOAD_VERSIONS.has(health?.version)) return false
  const parent = health.watchdog?.parentPid
  const verified = lane?.native
  return parent === process.pid || (verified?.origin === where.origin && verified.pid === where.pid &&
    verified.id === where.instanceId && verified.parent === parent)
}

function proxyUrl(value) {
  try {
    const url = new URL(value)
    if (['http:', 'https:'].includes(url.protocol) && url.hostname && url.port !== '0' && url.pathname === '/' && !url.search && !url.hash) return url.href
  } catch { /* Unsupported transports belong to their owner. */ }
}

// bili resolves URL-prefix entries by longest match, including named aliases
// with a bind. A more specific foreign route takes precedence over our origin.
function externalRoute(providers, target) {
  for (const [key, value] of Object.entries(providers)) {
    const urlKey = /^(https?|mitm):\/\//i.test(key.trim())
    const prefix = urlKey ? key : value?.bind
    if (typeof prefix !== 'string') continue
    if (key === target.origin) continue
    try {
      const url = new URL(prefix)
      if (url.origin !== target.origin) continue
      const path = url.pathname.replace(/\/+$/, '')
      if (!path || target.pathname === path || target.pathname.startsWith(path + '/')) return true
    } catch { /* Named entries without a URL binding are routing-inert. */ }
  }
  return false
}

export class EgressSupervisor {
  constructor({ dir, profile, store, bili, hosts, proxy, routeFor, logger, now = Date.now }) {
    Object.assign(this, { dir, profile, store, bili, hosts, proxy, routeFor, logger, now })
    this.file = join(dir, 'egress.json')
    this.lock = join(dir, 'egress.lock')
    this.requests = new Set()
    this.session = randomUUID()
  }

  start() {
    if (this.bootTimer !== undefined || this.stopped) return
    this.bootTimer = setTimeout(() => { void this.run('boot') }, FIRST_TICK_MS)
    this.timer = setInterval(() => { void this.run('timer') }, TICK_MS)
    this.bootTimer.unref()
    this.timer.unref()
  }

  stop() {
    if (this.disposing) return this.disposing
    this.stopped = true
    clearTimeout(this.bootTimer)
    clearInterval(this.timer)
    this.disposing = Promise.allSettled([this.running, ...this.requests]).then(() => this.releaseOnStop())
      .catch(() => this.logger?.warn?.('[egress] 卸载交还等待核对共享台账'))
    return this.disposing
  }

  async releaseOnStop() {
    const claimed = lane => lane.claims[this.profile]?.session === this.session
    if (!Object.values((await readJournal(this.file)).lanes).some(claimed)) return
    await withLock(this.lock, async () => {
      const journal = await readJournal(this.file)
      for (const lane of Object.values(journal.lanes).filter(claimed)) {
        delete lane.claims[this.profile]
        lane.departed = [...new Set([...(lane.departed ?? []), this.profile])]
      }
      const save = () => writeJsonAtomic(this.file, journal)
      await save()
      const where = this.bili.locate()
      if (!where) return
      let before
      try { before = await readLane(this.bili, where) } catch { return }
      const lane = journal.lanes['lane:' + before.identity]
      if (!lane?.departed?.includes(this.profile) ||
          (where.source === 'instance' && !ownedInstance(where, before.health, lane))) return
      settlePending(lane, before.providers)
      await this.releaseDeparted(lane, before, where, save)
      const settings = this.store.data.bili
      if (settings.configIdentity === before.identity && !lane.departed?.includes(this.profile)) {
        settings.written = (settings.written ?? []).filter(row => lane.entries[row.key]?.owner === this.profile)
        await this.store.save()
      }
    })
  }

  async releaseDeparted(lane, before, where, save) {
    if (!lane.departed?.length) return false
    const changes = []
    for (const [id, claim] of Object.entries(lane.claims)) {
      if (!claimActive(claim, this.now())) delete lane.claims[id]
    }
    for (const owner of lane.departed) {
      for (const [key, row] of Object.entries(lane.entries)) {
        if (row.owner === owner && !equal(row.written, before.providers[key])) delete lane.entries[key]
      }
      const plan = decide({ profile: owner, hosts: [], enabled: false, lane,
        providers: before.providers, managedHosts: DEFAULT_PROXY_HOSTS })
      lane.entries = plan.entries
      changes.push(...plan.changes)
    }
    if (changes.length) {
      const result = await execute({ bili: this.bili, where, before, lane, changes,
        dir: this.store.dir, save, stopped: () => false })
      if (result.status !== 'revoked') throw new Error('bili 的卸载交还等待回读确认')
    }
    delete lane.departed
    await save()
    return changes.length > 0
  }

  beforeBili(upstreamUrl, biliOrigin, decision) {
    const settings = this.store.data.bili
    if (this.stopped || !settings.enabled || settings.supervisor === false || settings.revokeRequested) return
    let target
    try { target = new URL(upstreamUrl) } catch { return }
    if (target.protocol !== 'https:' || target.username || target.password || target.hostname === 'localhost'
        || target.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(target.hostname)) return
    const where = this.bili.locate()
    if (!where || where.origin !== biliOrigin) {
      if (settings.origin === biliOrigin && settings.written?.some(row => row.key === target.origin))
        throw new Error('无法确认此前受管的 bili 实例，当前请求已停止')
      return
    }
    const request = withLock(this.lock, () => this.prepareRequest(target, where, decision, settings))
    this.requests.add(request)
    return request.finally(() => this.requests.delete(request))
  }

  async prepareRequest(target, where, decision, settings) {
    const journal = await readJournal(this.file)
    const prior = journal.lanes['lane:' + where.configPath]
    const key = target.origin
    const oldRows = settings.written ?? []
    if (settings.configIdentity && where.configPath !== settings.configIdentity && oldRows.length) {
      const original = journal.lanes['lane:' + settings.configIdentity]
      if (!original || oldRows.some(row => !equal(original.entries[row.key]?.written, row.written)))
        throw new Error('等待确认原先记录的 bili 配置，当前请求已停止')
    }
    const known = prior?.entries?.[key] || settings.written?.some(row => row.key === key)
    if (prior?.suppressed?.[target.hostname]) return
    if (where.source !== 'instance' || where.lane !== 'dsh' || !where.instanceId || !Number.isInteger(where.pid)) {
      if (known) throw new Error('当前请求的 bili 实例无法确认')
      return
    }
    const stillCurrent = () => !this.stopped && this.store.data.bili === settings && settings.enabled
      && settings.supervisor !== false && !settings.revokeRequested && equal(this.bili.locate(), where)
    let before
    try { before = await readLane(this.bili, where) } catch (error) {
      if (error instanceof LaneUnavailable) throw new Error('bili 实例已改变，当前请求已停止')
      throw error
    }
    if (!stillCurrent()) throw new Error('bili 出站设置已改变，当前请求已停止')
    if (before.identity !== where.configPath) throw new Error('bili 配置归属已改变，当前请求已停止')
    if (known && !VERIFIED_RELOAD_VERSIONS.has(before.health?.version))
      throw new Error('当前 bili 版本尚未验证连接重载，当前请求已停止')
    if (!ownedInstance(where, before.health, prior) ||
        process.env.ACP_PROVIDERS || before.snapshot.providersPath || externalRoute(before.providers, target)) return
    const { lane, save } = await this.openJournal(journal, before, where, settings)
    const record = lane.entries[key], value = before.providers[key]
    if (lane.suppressed[target.hostname] || (record ? !equal(value, record.written) : value !== undefined)) {
      await save()
      return
    }
    if (decision?.kind !== 'direct' && (decision?.kind !== 'proxy' || !proxyUrl(decision.url)))
      throw Object.assign(new Error('bili 上游代理不可用，当前请求已停止'), { routingReason: decision?.reason })
    const desired = decision.kind === 'direct' ? '' : decision.url
    if (!stillCurrent()) throw new Error('bili 出站设置已改变，当前请求已停止')
    // execute() persists this lease and the PUT intent in the same atomic journal write.
    // A failed reply or immediate process exit can then be reconciled by another host.
    if (lane.departed?.includes(this.profile)) lane.departed = lane.departed.filter(id => id !== this.profile)
    const previousClaim = lane.claims[this.profile]
    lane.claims[this.profile] = { ...previousClaim, pid: process.pid, at: this.now(), session: this.session,
      requested: { ...previousClaim?.requested, [key]: desired } }
    // The native lane has one mutable proxy slot per origin. Both the owner and its peers
    // may change that slot only after the other active claimants agree on the new route.
    if (record && !sameProxy(value.proxy, desired)) {
      const peers = Object.entries(lane.claims).filter(([id, claim]) => id !== this.profile
        && claimActive(claim, this.now()) && (Object.hasOwn(claim.requested ?? {}, key) || id === record.owner))
      const conflicts = peers.filter(([, claim]) => !sameProxy(claim.requested?.[key], desired))
      if (conflicts.length) {
        await save() // publish our target preference so their heartbeats can confirm it
        const wait = this.policyWait
        const sameWait = wait?.key === key && sameProxy(wait.desired, desired)
        if (sameWait && conflicts.every(([, claim]) => claim.checkedAt > wait.at))
          throw Object.assign(new Error('另一个 DSH 配置已确认不同的 bili 出站策略'), { routingReason: 'bili-peer-policy-conflict' })
        if (!sameWait) this.policyWait = {key, desired, at: this.now()}
        throw Object.assign(new Error('等待其他活跃 DSH 配置确认此上游的出站策略'), { routingReason: 'bili-peer-pending' })
      }
    }
    if (this.policyWait?.key === key) this.policyWait = undefined
    if (!record || !sameProxy(value.proxy, desired)) {
      const after = { ...value, proxy: desired }
      const updated = { ...(record ?? { key, created: true }), owner: this.profile, written: after }
      const result = await execute({ bili: this.bili, where, before, lane,
        changes: [{ key, before: value, after, record: updated }], dir: this.store.dir, save,
        stopped: () => !stillCurrent(), accepts: read => !read.snapshot.providersPath })
      // The supported bili versions resetProxyCache on a successful config PUT.
      if (result.status !== 'applied') throw new Error('bili 代理写入未经回读确认，当前请求已停止')
    } else if (decision.kind === 'proxy') {
      if (!await (this.bili.reload ?? reloadConfig)(where.origin))
        throw new Error('bili 连接刷新未经确认，当前请求已停止')
      const confirmed = await readLane(this.bili, where)
      if (confirmed.identity !== before.identity || confirmed.snapshot.providersPath || !equal(confirmed.providers, before.providers))
        throw new Error('bili 出站配置在刷新期间改变，当前请求已停止')
    }
    await save()
    if (!stillCurrent()) throw new Error('bili 出站设置已改变，当前请求已停止')
    if (lane.entries[key]?.owner === this.profile) {
      const { owner: _owner, ...row } = lane.entries[key]
      const rows = settings.configIdentity === before.identity ? oldRows : []
      if (settings.origin !== where.origin || !rows.some(existing => equal(existing, row))) {
        Object.assign(settings, { origin: where.origin, configIdentity: before.identity,
          written: [...rows.filter(existing => existing.key !== key), row] })
        await this.store.save()
      }
    }
    if (!stillCurrent()) throw new Error('bili 出站设置已改变，当前请求已停止')
    return true
  }

  run(trigger, reason = trigger) {
    if (this.stopped) return Promise.resolve({ status: 'disposed' })
    if (trigger === 'timer' && this.running !== undefined) return Promise.resolve({ status: 'busy' })
    const next = (this.running ?? Promise.resolve()).then(() => this.reconcile(trigger, reason)).catch((error) => {
      if (error.code === 'LOCK_TIMEOUT') return { status: 'busy' }
      return this.record({ status: 'error', phase: 'error', warning: undefined }, reason, error.message)
        .catch(() => ({ status: 'error' }))
    }).finally(() => {
      if (this.running === next) this.running = undefined
    })
    this.running = next
    return next
  }

  async record(result, reason, error = result.error) {
    const saved = this.store.data.bili
    const { status, phase = status, ...details } = result
    const at = this.now()
    const changed = saved.status !== status || saved.phase !== phase || saved.error !== error
      || Object.entries(details).some(([key, value]) => !equal(saved[key], value))
    Object.assign(saved, details, { status, phase, error, reason })
    if (changed || result.snapshot !== undefined) {
      saved.at = at
      await this.store.save()
    }
    if (changed) this.logger?.info?.(`[egress] ${reason}: ${phase}`)
    return { ...details, status, phase, error, reason, at }
  }

  async waitingStatus(withdrawing) {
    if (withdrawing) return 'revoke-pending'
    // A lost PUT reply stays uncertain until a new read resolves it, even
    // if the listener remains down for several more ticks.
    const journal = await readJournal(this.file)
    for (const lane of Object.values(journal.lanes)) {
      if (pendingFor(lane, this.profile)) {
        return 'applied-unverified'
      }
    }
    return 'waiting-bili'
  }

  async needsCleanup(saved, releaseClaim = false) {
    if (saved.written?.length && !releaseClaim) return true
    const journal = await readJournal(this.file)
    if (releaseClaim) {
      // Another profile may disable immediately after this one. Its reconcile
      // must not transfer ownership to a profile that has already opted out.
      let changed = false
      for (const lane of Object.values(journal.lanes)) {
        if (!Object.hasOwn(lane.claims, this.profile)) continue
        delete lane.claims[this.profile]
        changed = true
      }
      if (changed) await writeJsonAtomic(this.file, journal)
    }
    if (saved.written?.length) return true
    return Object.values(journal.lanes).some((lane) =>
      Object.values(lane.entries).some((entry) => entry.owner === this.profile)
      || pendingFor(lane, this.profile))
  }

  async reconcile(trigger, reason) {
    if (this.stopped) return { status: 'disposed' }
    const background = trigger === 'timer' || trigger === 'boot'
    if (this.store.data.bili.supervisor === false && background) return { status: this.store.data.bili.status }
    return withLock(this.lock, async () => {
      if (this.stopped) return { status: 'disposed' }
      const saved = this.store.data.bili
      if (saved.supervisor === false && background) return { status: saved.status }
      const manualRevoke = trigger === 'revoke' || (saved.revokeRequested === true && background)
      const withdrawing = saved.enabled === false || manualRevoke
      if (withdrawing && !await this.needsCleanup(saved, true)) {
        return this.record({ status: saved.enabled === false ? 'disabled' : 'nothing-to-revoke',
          revokeRequested: false, warning: undefined }, reason)
      }
      if (manualRevoke !== (saved.revokeRequested === true)) {
        saved.revokeRequested = manualRevoke
        await this.store.save()
      }
      const where = this.bili.locate()
      if (!where) {
        const pending = await this.waitingStatus(withdrawing)
        if (pending !== 'waiting-bili' || saved.written?.length) return this.record({ status: pending, warning: undefined }, reason)
        const proxy = await this.proxy({ fresh: true })
        return this.record({ status: proxy.available ? 'no-bili' : 'no-proxy', warning: undefined }, reason)
      }
      try {
        return await this.reconcileLane(where, { trigger, reason, manualRevoke, saved })
      } catch (error) {
        if (!(error instanceof LaneUnavailable)) throw error
        if (saved !== this.store.data.bili || this.stopped) return { status: 'busy' }
        return this.record({ status: await this.waitingStatus(withdrawing), warning: undefined }, reason)
      }
    })
  }

  /** Re-read only local system policy. A timer must never dial an origin or change its live slot. */
  async refreshSharedPolicy(lane, providers, now) {
    const own = lane.claims[this.profile]
    if (!own || !this.routeFor) return
    const peers = Object.entries(lane.claims).filter(([id, claim]) => id !== this.profile && claimActive(claim, now))
    const requested = { ...own.requested }
    for (const key of Object.keys(requested)) {
      if (!lane.entries[key] || !equal(lane.entries[key].written, providers[key])) delete requested[key]
    }
    const shared = Object.entries(lane.entries).filter(([key, record]) =>
      (record.owner === this.profile || Object.hasOwn(requested, key)) && equal(record.written, providers[key])
      && peers.some(([id, peer]) => record.owner === id || Object.hasOwn(peer.requested ?? {}, key)))
    // Parallel local reads share the one in-flight OS snapshot in ProxyWatcher.
    await Promise.all(shared.map(async ([key]) => {
      const route = await this.routeFor(key)
      requested[key] = route?.kind === 'proxy' ? route.url : route?.kind === 'direct' ? '' : null
    }))
    own.requested = Object.keys(requested).length ? requested : undefined
    if (shared.length) own.checkedAt = now
  }

  async reconcileLane(where, { trigger, reason, manualRevoke, saved }) {
    const enabled = saved.enabled !== false
    const before = await readLane(this.bili, where)
    if (saved !== this.store.data.bili || this.stopped) return { status: 'busy' }
    const { config, providers } = before
    // Old ledgers may only identify the source by origin. Preserve those
    // snapshots until the original instance (or a known config path) returns.
    const journal = await readJournal(this.file)
    const previousLane = journal.lanes[`lane:${before.identity}`]
    if (where.source === 'instance' && !ownedInstance(where, before.health, previousLane)) {
      return this.record({ status: !enabled || manualRevoke ? 'revoke-pending' : 'unchanged', phase: 'foreign',
        warning: '此 bili 实例的出站由其宿主管理' }, reason)
    }
    const recordedHere = previousLane && (pendingFor(previousLane, this.profile)
      || Object.values(previousLane.entries).some((entry) => entry.owner === this.profile))
    const legacyRows = (saved.written ?? []).filter((row) => row?.written !== undefined)
    const snapshotMatches = saved.configIdentity ? saved.configIdentity === before.identity
      : recordedHere || ((!saved.origin || saved.origin === where.origin) && legacyRows.every((row) => equal(providers[row.key], row.written)))
    const originalLane = saved.configIdentity && journal.lanes[`lane:${saved.configIdentity}`]
    const backedByJournal = originalLane && legacyRows.every((row) => equal(originalLane.entries[row.key]?.written, row.written))
    if (legacyRows.length && !snapshotMatches && (!backedByJournal || ((!enabled || manualRevoke) && !recordedHere))) {
      return this.record({ status: !enabled || manualRevoke ? 'revoke-pending' : 'conflict',
        warning: undefined, error: '等待确认原先记录的 bili 配置' }, reason)
    }
    const { lane, save, recovered } = await this.openJournal(journal, before, where, saved)

    const now = this.now()
    for (const [id, claim] of Object.entries(lane.claims)) {
      if (id === this.profile || claimActive(claim, now)) continue
      if (claim.session && !pidAlive(claim.pid)) {
        if (now - claim.at < CLAIM_TTL_MS) {
          // Release after a full lease. Until then the departed process cannot receive a transfer.
          claim.hosts = []
          delete claim.requested
          continue
        }
        lane.departed = [...new Set([...(lane.departed ?? []), id])]
      }
      delete lane.claims[id]
    }
    if (await this.releaseDeparted(lane, before, where, save))
      return this.reconcileLane(where, { trigger, reason, manualRevoke, saved })

    const hosts = await this.hosts(trigger)
    const proxy = enabled && !manualRevoke ? await this.proxy({ fresh: true }) : undefined
    const desired = proxy?.available && proxyUrl(proxy.url) ? proxy.url : undefined
    // Preserve the duration of the existing manual action: the next user
    // sync, settings activation or restart can resume it.
    if (enabled && !manualRevoke && trigger !== 'timer') {
      for (const [host, owner] of Object.entries(lane.suppressed)) {
        if (owner === this.profile || (trigger === 'manual' && hosts.includes(host))) delete lane.suppressed[host]
      }
    }
    if (!enabled || manualRevoke) {
      for (const [key, entry] of Object.entries(lane.entries)) {
        if (entry.owner !== this.profile) continue
        if (!equal(providers[key], entry.written)) delete lane.entries[key]
        else if (manualRevoke) {
          let host = providerHost(key.trim())
          try { host ??= new URL(key).hostname } catch { /* Ignore an invalid historical key. */ }
          if (host) lane.suppressed[host] = this.profile
        }
      }
    }

    if (this.stopped) return { status: 'disposed' }
    if (saved !== this.store.data.bili) return { status: 'busy' }
    if (enabled && !manualRevoke) await this.refreshSharedPolicy(lane, providers, now)
    if (this.stopped || saved !== this.store.data.bili) return { status: 'busy' }
    const { requested, checkedAt } = lane.claims[this.profile] ?? {}
    if (enabled && !manualRevoke && (desired !== undefined || requested ||
        Object.values(lane.entries).some(entry => entry.owner === this.profile))) {
      lane.claims[this.profile] = { pid: process.pid, at: now, session: this.session, proxy: desired, requested, checkedAt,
        hosts: hosts.filter(host => !lane.suppressed[host]) }
    } else delete lane.claims[this.profile]
    const plan = decide({ profile: this.profile, hosts, desired, enabled, manualRevoke, lane, providers,
      managedHosts: DEFAULT_PROXY_HOSTS, background: trigger === 'timer' || trigger === 'boot',
      canDeclare: key => !process.env.ACP_PROVIDERS && !before.snapshot.providersPath && !externalRoute(providers, new URL(key)) })
    lane.entries = plan.entries
    const status = manualRevoke ? 'nothing-to-revoke'
      : !enabled ? 'disabled'
        : desired === undefined ? 'no-proxy'
          : hosts.length === 0 ? 'no-hosts'
            : hosts.every((host) => lane.suppressed[host] !== undefined) ? 'revoked'
              : 'unchanged'
    const phase = plan.phase === 'foreign' ? 'foreign' : status
    let result = { status, phase }
    const changes = plan.changes.filter(({ key, before, after }) => {
      if (!equal(before, after)) return true
      delete lane.entries[key]
      return false
    })
    if (changes.length !== 0) {
      result = await execute({ bili: this.bili, where, before, lane, changes,
        dir: this.store.dir, save, stopped: () => this.stopped || saved !== this.store.data.bili })
    } else {
      await save()
      if (plan.changes.length > 0) result = { status: 'revoked', phase: 'revoked' }
    }
    const { observed = providers, ...summary } = result
    const written = Object.values(lane.entries)
      .filter(({ key, owner, written }) => owner === this.profile && equal(observed[key], written))
      .map(({ owner: _owner, ...row }) => row)
    let shown = result.status
    if (!enabled && !manualRevoke && shown === 'revoked') shown = 'disabled'
    else if (shown === 'unchanged' && phase === 'unchanged' && written.length > 0
      && (recovered || (trigger === 'timer' && saved.status === 'applied'))) shown = 'applied'
    if ((!enabled || manualRevoke) && ['revoked', 'disabled', 'nothing-to-revoke'].includes(shown)
        && await this.needsCleanup({ written: [] })) shown = 'revoke-pending'
    return this.record({ ...summary, status: shown, written, origin: where.origin, configIdentity: before.identity,
      revokeRequested: manualRevoke && !['revoked', 'disabled', 'nothing-to-revoke'].includes(shown),
      fallback: fallback(config, observed, hosts), probeReason: undefined, warning: undefined, error: result.error }, reason)
  }

  async openJournal(journal, { identity, providers, snapshot, health }, where, saved) {
    let persisted = structuredClone(journal)
    const lane = journal.lanes[`lane:${identity}`] ??= { entries: {}, claims: {}, failures: {}, suppressed: {}, migrated: [] }
    if (where.source === 'instance' && health?.watchdog?.parentPid === process.pid &&
        ownedInstance(where, health) && !process.env.ACP_PROVIDERS && !snapshot.providersPath) {
      lane.native = { origin: where.origin, pid: where.pid, id: where.instanceId, parent: process.pid }
    }
    const save = async () => {
      if (equal(persisted, journal)) return
      await writeJsonAtomic(this.file, journal)
      persisted = structuredClone(journal)
    }
    const recovered = (lane.pending ?? []).some(({ after, key, record }) => record?.owner === this.profile && equal(after, providers[key]))
    settlePending(lane, providers)
    if (!lane.migrated.includes(this.profile)) {
      if (saved.configIdentity ? saved.configIdentity === identity : saved.origin === undefined || saved.origin === where.origin) {
        for (const row of Array.isArray(saved.written) ? saved.written : []) {
          if (row?.written === undefined || typeof row.key !== 'string' || !DEFAULT_PROXY_HOSTS.includes(providerHost(row.key.trim()))) continue
          lane.entries[row.key] ??= { ...row, owner: this.profile }
        }
      }
      lane.migrated.push(this.profile)
    }
    return { lane, save, recovered }
  }

}
