/** Check browser-supplied metadata. Node SDKs usually supply neither header. */
export function browserSourceError(headers) {
  const origin = headers.origin
  if (origin !== undefined && origin !== '' && (typeof origin !== 'string' || !/^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(origin))) {
    return 'cross-origin request refused'
  }
  const site = headers['sec-fetch-site']
  if (site !== undefined && site !== '' && site !== 'same-origin' && site !== 'none') return 'cross-site request refused'
}
