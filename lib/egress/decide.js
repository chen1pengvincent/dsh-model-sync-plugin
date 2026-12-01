import { isDeepStrictEqual as equal } from 'node:util'

export function providerHost(key) {
  return /^(?:https|mitm):\/\/([a-z0-9.-]+)(?::443)?\/?$/i.exec(key)?.[1].toLowerCase()
}

export function entryProxy(entry) {
  return typeof entry?.proxy === 'string' && entry.proxy.trim() !== '' ? entry.proxy.trim() : undefined
}

export function sameProxy(left, right) {
  if (left === right) return true
  try { return new URL(left).href === new URL(right).href } catch { return false }
}

/** A compatibility declaration is withdrawn only on user intent or provider removal.
 * A missing proxy or failed connection provides no authority to send a request direct. */
export function decide({ profile, hosts, desired, enabled, manualRevoke, lane, providers, managedHosts, background, canDeclare }) {
  const entries = { ...lane.entries }, changes = []
  let phase = 'unchanged'
  const keys = new Set([...Object.keys(providers), ...Object.keys(entries)])
  const existingOrigins = new Set([...keys].filter(key => /^https:\/\//i.test(key.trim())).map(key => providerHost(key.trim())))
  for (const host of hosts) {
    if (!existingOrigins.has(host)) keys.add('https://' + host)
  }
  for (const key of keys) {
    let host = providerHost(key)
    if (!host && entries[key]) {
      try { host = new URL(key).hostname } catch { /* An unrecognized old key is not ours to change. */ }
    }
    if (!host || (!managedHosts.includes(host) && !entries[key])) continue
    const value = providers[key], record = entries[key]
    const own = record && equal(record.written, value)
    const selected = hosts.includes(host) || (Boolean(record) && (!managedHosts.includes(host)
      || Object.hasOwn(lane.claims[record.owner]?.requested ?? {}, key)))
    const peer = Object.entries(lane.claims).find(([name, claim]) => name !== profile
      && (Object.hasOwn(claim.requested ?? {}, key)
        ? sameProxy(claim.requested[key], value?.proxy)
        : claim.hosts?.includes(host) && sameProxy(claim.proxy, value?.proxy)))?.[0]
    if (own && record.owner === profile && (!enabled || manualRevoke || !selected)) {
      if (!manualRevoke && peer) entries[key] = { ...record, owner: peer }
      else changes.push({ key, before: value, after: record.created ? undefined : record.previous })
      continue
    }
    if (!enabled || manualRevoke || !selected || lane.suppressed[host]) continue
    if (own && record.owner !== profile && !lane.claims[record.owner] && sameProxy(value.proxy, desired)) {
      entries[key] = { ...record, owner: profile }
    }
    if (!own && value !== undefined) { phase = 'foreign'; continue }
    // Only the actual request knows the target's bypass decision. Background
    // reconciliation must not overwrite that decision with a machine-wide URL.
    if (!background && desired !== undefined && value === undefined && !record && (!canDeclare || canDeclare(key))) {
      const after = { proxy: desired }
      changes.push({ key, after, record: { key, owner: profile, created: true, written: after } })
    }
  }
  return { changes, entries, phase }
}
