/**
 * Check browser-supplied metadata against the request's own authority.
 *
 * DSH's host fence (`dsh-client-connection/src/api-request-trust.ts`) already
 * admits loopback, the listener's bind address and configured `--trusted-host`
 * authorities, and rejects a cross-origin `Origin`. The plugin route lives
 * outside `/api` but still passes that fence. Its own guard must therefore
 * accept any same-origin browser request the Host admitted — including a
 * reverse-proxy / TLS deployment — rather than requiring a loopback Origin.
 *
 * Non-browser clients (Node SDKs, scripts, tests) usually supply neither
 * `Origin` nor `Sec-Fetch-Site`, and keep working.
 *
 * @param {Record<string, unknown>} headers request headers
 * @returns {string | undefined} refusal sentence, or undefined when admitted
 */
export function browserSourceError(headers) {
  const site = headers['sec-fetch-site']
  if (site !== undefined && site !== '' && site !== 'same-origin' && site !== 'none') return 'cross-site request refused'
  const origin = headers.origin
  if (origin === undefined || origin === '') return undefined
  if (typeof origin !== 'string') return 'cross-origin request refused'
  let originUrl
  try {
    originUrl = new URL(origin)
  } catch {
    return 'cross-origin request refused'
  }
  if (originUrl.protocol !== 'http:' && originUrl.protocol !== 'https:') return 'cross-origin request refused'
  // A request without Host can only be a synthetic/test carrier; preserve the
  // old loopback-only allowlist for it.
  const host = headers.host
  if (typeof host !== 'string' || host.length === 0) {
    return /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|localhost|\[::1\])$/i.test(originUrl.hostname)
      ? undefined
      : 'cross-origin request refused'
  }
  // Compare under the Origin's scheme so default ports normalize the same way
  // the DSH fence does (`http://host` vs `Host: host:80`).
  let hostUrl
  try {
    hostUrl = new URL(`${originUrl.protocol}//${host}`)
  } catch {
    return 'cross-origin request refused'
  }
  return originUrl.host === hostUrl.host ? undefined : 'cross-origin request refused'
}
