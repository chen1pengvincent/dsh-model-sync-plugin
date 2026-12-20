/**
 * Enumerating what the harness is actually configured to serve.
 *
 * The registry is the only source of truth here. `llm.listConfigurableProviders()`
 * names every route the installed adapters can configure, and a settings
 * section that carries an object at the route's `settingsPath` is what makes
 * one of them *configured* — the same test the Models page uses to decide
 * whether a card is drawn. A route that is merely registered is not configured
 * and must not appear in this plugin's list.
 *
 * Model lists are read through `llm.listModels`, i.e. through the route the
 * user's composer will actually use, so the set this module diffs against is
 * the set of ids that exist today, whether they come from an explicit `models`
 * array or from the adapter's shipped catalog.
 */

import { createHash } from 'node:crypto'

import { hintedBaseURL } from './endpoints.js'
import { meaningfulFields } from './adoption.js'

/**
 * Walk a settings section by path.
 * @param {unknown} root
 * @param {readonly string[]} path
 * @returns {unknown}
 */
export function atPath(root, path) {
  let node = root
  for (const key of path) {
    if (node === null || typeof node !== 'object') return undefined
    node = /** @type {Record<string, unknown>} */ (node)[key]
  }
  return node
}

/**
 * Keys the previous version of this plugin synthesised so that one provider
 * could serve several protocols: `<base>-chat`, `-messages`, `-responses`.
 *
 * Only a key whose *parent* route is also configured counts as synthetic. A
 * provider someone created by hand under the same name is theirs, and stays
 * visible and manageable — which is why this is a predicate over the whole
 * provider table rather than a name match.
 *
 * @param {readonly string[]} providers every provider key in one settings section
 * @returns {string[]} the synthetic ones
 */
export function syntheticSiblings(providers) {
  const present = new Set(providers)
  return providers.filter((provider) => {
    const match = /^(.+)-(chat|messages|responses)$/.exec(provider)
    return match !== null && present.has(match[1])
  })
}

/** @returns {value is Record<string, unknown>} */
function isProfile(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Read every section this profile exposes, without secrets when the service
 * supports redaction. Redaction is what makes it safe to keep a copy of the
 * effective configuration on disk for the "restore" button.
 * @param {any} settings
 * @returns {{ns: string, value: unknown, revision: number}[]}
 */
export function describeSections(settings) {
  const described = settings.describe?.({ redactSecrets: true })
  if (Array.isArray(described)) return described
  return []
}

/**
 * The model-list entries the user's own layer states for one route.
 *
 * The `settings.describe()` effective value has schema defaults materialized
 * (for DeepSeek official, `models` defaults to the built-in catalog; for
 * pi-ai model entries, defaults such as `input: []` and an empty `compat`
 * block appear). Using that value as "the route's stated list" made metadata
 * auto-fill materialize the built-in catalog into the user's patch and made
 * every write carry schema defaults back. This helper keeps the distinction:
 *
 *  - a real harness descriptor exposes `user` (the written profile/home-patch
 *    layer); when that layer states `models`, those are the stated entries;
 *  - when `user` exists but does not state `models`, pi-ai routes may still
 *    carry models from a provider row / command-line overlay (pi-ai's `models`
 *    schema has no default); those are stated entries, but a DeepSeek-style
 *    schema default is inherited, not stated;
 *  - a descriptor without `user` (unit-test doubles and callers of the old
 *    shape) falls back to the effective list, preserving the previous
 *    contract for callers that never expose layers.
 *
 * @param {any} descriptor one `settings.describe()` row
 * @param {any} entry one `listConfigurableProviders()` row
 * @param {any} path effective value at `entry.settingsPath`
 * @returns {unknown[] | undefined} stated entries, or undefined when inherited
 */
function statedModelEntries(descriptor, entry, path) {
  const effective = Array.isArray(path.models) ? path.models : undefined
  if (descriptor.user === undefined) return effective
  const userPath = atPath(descriptor.user, entry.settingsPath)
  if (isProfile(userPath) && Array.isArray(userPath.models)) {
    // An empty list means "inherit the installed catalog" everywhere in pi-ai.
    return userPath.models.length > 0 ? userPath.models : undefined
  }
  // pi-ai's `models` profile field has no schema default: a non-empty effective
  // list without a user-layer statement came from a provider row or overlay.
  // DeepSeek's `models` has a schema default, so an unstated list is inherited
  // and must not be materialized by auto-fill or replayed by a write.
  if (entry.provider !== 'deepseek-official' && entry.provider !== 'deepseek-account' &&
      Array.isArray(effective) && effective.length > 0) return effective
  return undefined
}

/** A positive integer, or undefined. */
function positiveNumber(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

/** Join the adapter registry to the actual settings and resolve each listing address. */
function* configuredRoutes(llm, settings, provider = undefined) {
  const descriptors = describeSections(settings)
  for (const entry of llm.listConfigurableProviders?.() ?? []) {
    if (provider !== undefined && entry.provider !== provider) continue
    const descriptor = descriptors.find((row) => row.ns === entry.settingsNs)
    if (descriptor === undefined) continue
    const path = atPath(descriptor.value, entry.settingsPath)
    if (!isProfile(path)) continue
    const baseURL = typeof path.baseURL === 'string'
      ? path.baseURL
      : (Array.isArray(entry.baseURLEnv) ? process.env[entry.baseURLEnv[0]] : undefined)
        ?? entry.defaultBaseURL ?? hintedBaseURL(entry.provider)
    yield { entry, descriptor, path, baseURL: typeof baseURL === 'string' ? baseURL : undefined }
  }
}

/** A configured route is eligible only when its effective catalog can be read and contains models. */
async function effectiveCatalog(llm, provider, problems = undefined) {
  try {
    const effectiveModels = await llm.listModels(provider)
    if (Array.isArray(effectiveModels) && effectiveModels.length > 0) {
      return { effectiveModels, effectiveIds: effectiveModels.map((model) => String(model.id)) }
    }
  } catch (error) {
    problems?.push({ provider, reason: `could not read the route's model list: ${error instanceof Error ? error.message : String(error)}` })
  }
}

/**
 * The provider routes this profile has configured, with everything needed to
 * check them and to write their model list back.
 *
 * @param {any} ctx harness context
 * @param {string} [provider] restrict catalog and credential reads to this provider
 * @returns {Promise<{targets: any[], problems: {provider: string, reason: string}[]}>}
 */
export async function configuredTargets(ctx, provider, { localOnly = false, gatewayEntries } = {}) {
  const llm = ctx.get('llm')
  const settings = ctx.get('settings')
  const credentials = ctx.get('credentials')
  const profileDir = ctx.get('profileContext')?.dir
  if (llm === undefined || settings === undefined) {
    return { targets: [], problems: [{ provider: '*', reason: 'the llm or settings service is unavailable' }] }
  }
  const profileId = typeof profileDir === 'string' ? createHash('sha256').update(profileDir).digest('hex').slice(0, 24) : 'unknown'
  /** @type {any[]} */
  const targets = []
  /** @type {{provider: string, reason: string}[]} */
  const problems = []

  for (const { entry, descriptor, path, baseURL } of configuredRoutes(llm, settings, provider)) {
    if (localOnly) {
      targets.push({ provider: entry.provider, baseURL, configuredBaseURL: path['baseURL'] })
      continue
    }
    if (gatewayEntries && !Object.hasOwn(gatewayEntries, entry.provider)) continue
    // Rebuilding an explicitly saved gateway needs the configured route and credentials.
    // The host may perform network I/O in listModels(), even during startup.
    const catalog = gatewayEntries ? { effectiveModels: path.models ?? [], effectiveIds: [] }
      : await effectiveCatalog(llm, entry.provider, problems)
    if (catalog === undefined) continue
    const deepseek = entry.settingsPath.length === 0 && entry.provider === 'deepseek-official'
    const environment = deepseek ? ctx.get('launchEnvironment') : undefined
    const messagesBaseURL = deepseek ? path['baseURL'] ?? environment?.get('DEEPSEEK_BASE_URL')?.value
      ?? (environment === undefined ? process.env.DEEPSEEK_BASE_URL : undefined) : undefined
    const apiEnv = typeof path['apiKeyEnv'] === 'string'
      ? path['apiKeyEnv']
      : deepseek ? 'DEEPSEEK_API_KEY' : Array.isArray(entry.nativeAuth?.env) ? entry.nativeAuth.env[0] : undefined

    let apiKey
    if (apiEnv !== undefined) {
      try {
        const resolved = credentials === undefined && deepseek
          ? (environment?.get(apiEnv)?.value ?? (environment === undefined ? process.env[apiEnv] : undefined))
          : await credentials?.resolve(apiEnv)
        const value = typeof resolved === 'string' ? resolved : resolved?.value
        if (typeof value === 'string' && value.length > 0) apiKey = value
      } catch {
        apiKey = undefined
      }
    }

    const modelEntries = statedModelEntries(descriptor, entry, path)
    const explicitModels = Array.isArray(modelEntries)
    const rawModelOverrides = isProfile(path['modelOverrides']) ? path['modelOverrides'] : undefined
    const userModelOverrides = descriptor.user !== undefined
      ? atPath(descriptor.user, entry.settingsPath)?.['modelOverrides']
      : undefined
    const overrideSource = isProfile(userModelOverrides) ? userModelOverrides : rawModelOverrides
    const effectiveModelOverrides = isProfile(overrideSource) && Object.values(overrideSource)
      .some((value) => Object.keys(meaningfulFields(value)).length > 0)
    targets.push({
      provider: entry.provider,
      displayName: typeof path['displayName'] === 'string' ? path['displayName'] : entry.displayName,
      settingsNs: entry.settingsNs,
      settingsPath: [...entry.settingsPath, 'models'],
      // The profile's own protocol wins when it sets one; a mixed-catalog
      // route leaves it unset and the ladder decides per check.
      api: typeof path['api'] === 'string' ? path['api'] : undefined,
      baseURL,
      configuredBaseURL: path['baseURL'],
      requestBaseURL: typeof path['baseURL'] === 'string' ? path['baseURL'] : entry.defaultBaseURL,
      apiEnv,
      apiKey,
      headers: isProfile(path['headers']) ? path['headers'] : undefined,
      /** pi-ai route-level compatibility profile (targetInfo forwards it to the gateway encoder). */
      compat: isProfile(path['compat']) ? path['compat'] : undefined,
      /** Optional route-default thinking level; not a capability boolean. */
      reasoning: typeof path['reasoning'] === 'string' ? path['reasoning'] : undefined,
      /** Whether this route currently states its own model list (vs inheriting the adapter's catalog). */
      explicitModels,
      /** The entries to preserve verbatim when a write happens. */
      modelEntries,
      /** Sparse per-model overrides for an inherited pi-ai catalog (never combined with `models`). */
      modelOverrides: rawModelOverrides,
      /**
       * Route-level capacity fallbacks the host uses for entries that do not
       * state their own. pi-ai always carries these (1,000,000 / 128,000 by
       * default); the DeepSeek adapter has `defaultContextWindow` and
       * `maxTokens`. Preflight/enrichment must mirror the host here: a missing
       * model capacity is not a refusal when the route supplies one.
       */
      defaultContextWindow: positiveNumber(path['defaultContextWindow'])
        ?? (deepseek ? 1_000_000 : undefined),
      defaultMaxTokens: positiveNumber(path['defaultMaxTokens'])
        ?? (deepseek ? (positiveNumber(path['maxTokens']) ?? 256_000) : undefined),
      /**
       * `modelOverrides` and `models` cannot coexist (`resolveRouteModels`
       * rejects the pair), so a route carrying overrides must not be given a
       * list. The panel reports this instead of failing at write time.
       */
      // DSH's patch writer can leave an emptied model entry (`{ id: {} }`)
      // behind after an unset; treat that as "no overrides", not as a route
      // that blocks every model-list write.
      hasModelOverrides: effectiveModelOverrides,
      /**
       * Which adapter serves the route. Only the deepseek adapter validates a
       * stated `models` array without falling back to per-id catalog metadata,
       * so it is the adapter where a bare `{id}` materialization loses
       * capabilities (image input, context window, display name).
       */
      adapter: deepseek ? 'deepseek' : 'pi-ai',
      ...(deepseek ? {
        listingBaseURL: messagesBaseURL ?? 'https://api.deepseek.com',
        messagesBaseURL: messagesBaseURL ?? 'https://api.deepseek.com/anthropic',
        modelMaxTokens: path['maxTokens'] ?? 256_000,
      } : {}),
      ...catalog,
      revision: descriptor.revision,
      // Stable across restarts because it is derived from configuration
      // identity, not from a random id at boot.
      key: `route_${createHash('sha256').update(`${profileId}|${entry.settingsNs}|${entry.settingsPath.join('.')}|${entry.provider}`).digest('hex').slice(0, 16)}`,
      declared: entry.declared === true,
    })
  }

  return { targets, problems }
}

/** The egress supervisor only needs membership of the managed host set. */
export async function configuredProxyHosts(ctx, managedHosts, localOnly = false) {
  const llm = ctx.get('llm')
  const settings = ctx.get('settings')
  if (llm === undefined || settings === undefined || managedHosts.length === 0) return []
  const pending = new Set(managedHosts.map((host) => host.toLowerCase()))
  for (const { entry, baseURL } of configuredRoutes(llm, settings)) {
    if (baseURL === undefined) continue
    let host
    try {
      host = new URL(baseURL).hostname.toLowerCase()
    } catch {
      continue
    }
    if (!pending.has(host)) continue
    if (!localOnly && await effectiveCatalog(llm, entry.provider) === undefined) continue
    pending.delete(host)
    if (pending.size === 0) break
  }
  return managedHosts.filter((host) => !pending.has(host.toLowerCase()))
}

/**
 * Settings namespaces owned by the LLM adapters (from the configurable-provider
 * directory). Legacy provider keys can only have been written into these; other
 * plugins' `providers` tables are not ours to classify or clean up.
 * @param {any} ctx
 * @returns {Set<string>}
 */
export function llmProviderNamespaces(ctx) {
  const llm = ctx.get('llm')
  if (llm === undefined) return new Set()
  return new Set((llm.listConfigurableProviders?.() ?? []).map((entry) => entry.settingsNs))
}

/**
 * Routes that exist in the profile's settings but are not configurable entries,
 * i.e. leftover provider keys written by an earlier version of this plugin.
 * These have no route behind them; they only draw a card on the Models page.
 *
 * @param {any} ctx
 * @returns {string[]}
 */
export function foreignProviderKeys(ctx) {
  const llm = ctx.get('llm')
  const settings = ctx.get('settings')
  if (llm === undefined || settings === undefined) return []
  const known = new Set((llm.listConfigurableProviders?.() ?? []).map((entry) => entry.provider))
  const namespaces = llmProviderNamespaces(ctx)
  const descriptors = describeSections(settings)
  /** @type {string[]} */
  const foreign = []
  for (const descriptor of descriptors) {
    if (!namespaces.has(descriptor.ns)) continue
    const providers = atPath(descriptor.value, ['providers'])
    if (!isProfile(providers)) continue
    for (const [provider, profile] of Object.entries(providers)) {
      if (known.has(provider)) continue
      if (!isProfile(profile)) continue
      foreign.push(provider)
    }
  }
  return foreign
}
