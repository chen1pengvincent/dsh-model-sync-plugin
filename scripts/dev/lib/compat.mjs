/**
 * `engines.dsh` preflight without pulling a semver dependency.
 *
 * Supports the forms this repo actually uses: `^x.y.z`, `~x.y.z`, `>=a <b`,
 * exact versions and `*`. Anything else is reported as "unknown" instead of
 * silently passing, so a future range syntax change cannot hide an
 * incompatibility.
 */
function parse(version) {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(version).trim())
  if (!match) return undefined
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), pre: match[4] ?? '' }
}

function compare(left, right) {
  for (const key of ['major', 'minor', 'patch']) {
    if (left[key] !== right[key]) return left[key] - right[key]
  }
  if (left.pre === right.pre) return 0
  if (left.pre === '') return 1
  if (right.pre === '') return -1
  const a = left.pre.split('.')
  const b = right.pre.split('.')
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if (a[index] === undefined) return -1
    if (b[index] === undefined) return 1
    if (a[index] === b[index]) continue
    const leftNumeric = /^\d+$/.test(a[index])
    const rightNumeric = /^\d+$/.test(b[index])
    if (leftNumeric && rightNumeric) return Number(a[index]) - Number(b[index])
    if (leftNumeric) return -1
    if (rightNumeric) return 1
    return a[index] < b[index] ? -1 : 1
  }
  return 0
}

function one(range, version) {
  const value = range.trim()
  if (value === '*' || value === '') return true
  const parsed = parse(version)
  if (parsed === undefined) return false
  const caret = /^\^(.+)$/.exec(value)
  if (caret) {
    const base = parse(caret[1])
    if (!base) return false
    if (base.major > 0) return parsed.major === base.major && compare(parsed, base) >= 0
    return parsed.major === 0 && parsed.minor === base.minor && compare(parsed, base) >= 0
  }
  const tilde = /^~(.+)$/.exec(value)
  if (tilde) {
    const base = parse(tilde[1])
    return base !== undefined && parsed.major === base.major && parsed.minor === base.minor && compare(parsed, base) >= 0
  }
  const gte = /^>=(.+)$/.exec(value)
  if (gte) {
    const base = parse(gte[1])
    return base !== undefined && compare(parsed, base) >= 0
  }
  const lt = /^<(.+)$/.exec(value)
  if (lt) {
    const base = parse(lt[1])
    return base !== undefined && compare(parsed, base) < 0
  }
  const exact = parse(value)
  return exact !== undefined && compare(parsed, exact) === 0
}

/**
 * Does `version` satisfy the `||`-separated `range`? Each alternative is a
 * space-separated conjunction, so both `^0.3.0-rc.1 || ^0.4.0-alpha.1` and
 * `>=0.3.0-rc.1 <0.4.0-0` keep the exact meaning used by the plugin runtime.
 */
export function satisfies(version, range) {
  if (typeof range !== 'string' || range.trim().length === 0) return false
  return range.split('||').some((alternative) => {
    const terms = alternative.trim().split(/\s+/).filter(Boolean)
    // DSH 0.4 evaluates engines.dsh with semver's includePrerelease option,
    // so range bounds such as `>=0.3.0 <0.4.0` also admit a prerelease of the
    // upper tuple and caret ranges admit later prereleases. Mirror that here.
    return terms.length > 0 && terms.every((part) => one(part, version))
  })
}

export { compare, parse }
