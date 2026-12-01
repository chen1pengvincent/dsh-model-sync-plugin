import { isDeepStrictEqual as equal } from 'node:util'
import { getHealth, parseJsonc } from '../bili.js'

function object(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export class LaneUnavailable extends Error {}

/** GET supplies the raw provider table and reports configuration parse errors. */
export async function readLane(bili, where) {
  const origin = new URL(where.origin)
  if (origin.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(origin.hostname)
      || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new Error('bili control origin is not local')
  }
  if (where.source === 'candidate') throw new LaneUnavailable('等待 bili 公布运行实例')
  let health, reply
  try {
    if (where.source === 'instance') {
      health = await (bili.getHealth ?? getHealth)(where.origin)
      if (health?.ok !== true || health.pid !== where.pid
          || (where.instanceId && health.instanceId !== where.instanceId)) {
        throw new LaneUnavailable('等待 bili 实例就绪')
      }
    }
    reply = await bili.getConfig(where.origin)
  } catch (error) {
    if (error instanceof LaneUnavailable) throw error
    throw new LaneUnavailable('无法连接 bili 控制端口', { cause: error })
  }
  if (reply.status !== 200) throw new Error(`bili config read failed (${reply.status})`)
  // Parser diagnostics can echo raw config (including credentials).
  const parse = (text) => {
    try { return JSON.parse(text) } catch { throw new Error('bili 配置读取失败：响应不是有效 JSON') }
  }
  const config = parse(reply.text)
  if (!object(config) || config.parseError || !object(config.providers)) {
    throw new Error('bili 配置读不动，没有写入')
  }
  const snapshot = typeof config.raw === 'string' ? parse(parseJsonc(config.raw)) : config
  if (!object(snapshot) || !equal(snapshot.providers ?? {}, config.providers)) {
    throw new Error('bili 配置读取结果不一致，没有写入')
  }
  const identity = typeof config.path === 'string' && config.path !== ''
    ? config.path : where.configPath ?? where.origin
  return { config, snapshot, providers: config.providers, identity, health }
}

/** Recover the ledger after a reply was lost or the daemon exited after PUT. */
export function settlePending(lane, providers) {
  for (const change of lane.pending ?? []) {
    if (!equal(providers[change.key], change.after)) continue
    if (change.record === undefined) delete lane.entries[change.key]
    else lane.entries[change.key] = change.record
  }
  delete lane.pending
}

export async function execute({ bili, where, before, lane, changes, dir, save, stopped, accepts }) {
  const providers = { ...before.providers }
  for (const { key, after } of changes) {
    if (after === undefined) delete providers[key]
    else providers[key] = after
  }

  // Persist intent first. A failed backup or a known rejection cannot create
  // ownership; an unknown PUT result is resolved from the next GET.
  const snapshot = await bili.backup(dir, before.snapshot)
  lane.pending = changes
  await save()
  let latest
  try {
    latest = await readLane(bili, where)
  } catch (error) {
    // This GET failed before dispatch. There is no write to recover.
    delete lane.pending
    await save()
    throw error
  }
  const located = bili.locate()
  if (stopped() || located?.origin !== where.origin || located?.pid !== where.pid || located?.instanceId !== where.instanceId
      || latest.identity !== before.identity || !equal(latest.providers, before.providers) || (accepts && !accepts(latest))) {
    delete lane.pending
    await save()
    return { status: 'conflict', phase: 'conflict', error: 'bili 配置已变更，未写入' }
  }

  let reply
  try {
    reply = await bili.putProviders(where.origin, providers)
  } catch {
    // The lane might have saved the table and dropped the reply. Preserve
    // pending until a GET of the same config proves what actually landed.
    return { status: 'applied-unverified', phase: 'applied-unverified', snapshot,
      error: '未收到 bili 写入回执，等待核对' }
  }
  if (reply.status >= 400 && reply.status < 500) {
    delete lane.pending
    await save()
    return { status: 'rejected', phase: 'put-rejected', error: `bili refused the config (${reply.status})` }
  }
  if (reply.status < 200 || reply.status >= 300) {
    return { status: 'applied-unverified', phase: 'applied-unverified', snapshot,
      error: `bili could not confirm the config (${reply.status})` }
  }

  let confirmed = false
  let observed
  try {
    const after = await readLane(bili, where)
    if (after.identity === before.identity) {
      observed = after.providers
      settlePending(lane, observed)
      confirmed = equal(observed, providers) && (!accepts || accepts(after))
    }
  } catch {
    // Leave the journal intact until a valid read can resolve the outcome.
  }
  await save()
  if (!confirmed) return { status: 'applied-unverified', phase: 'applied-unverified', snapshot, observed }
  const applied = changes.some(({ record }) => record !== undefined)
  return { status: applied ? 'applied' : 'revoked', phase: applied ? 'applied' : 'revoked', snapshot, observed }
}
