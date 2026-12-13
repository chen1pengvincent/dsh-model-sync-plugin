/**
 * Preflight for entries the host will reject.
 *
 * `dsh-llm-pi-ai/src/catalog.ts` validates a route's stated `models` list when it
 * materialises the route. An id the installed catalog does not describe must
 * carry enough on the entry — or the route — for pi-ai to resolve an API
 * protocol, a base URL, a context window and a max-token budget. Otherwise the
 * whole route fails to resolve, which is the "catalog refusal" that used to
 * surface as a 500.
 *
 * This module re-implements those four rules as a pure predicate so the plugin
 * can filter an addition list *before* writing it. It is deliberately a mirror,
 * not a parser of the host's error strings: the strings are only the fallback
 * when something unexpected slips through (see `lib/host/errors.js`).
 */

/** @param {unknown} value */
function positiveInteger(value) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0
}

/**
 * Why the host would refuse this model entry on this route, or `undefined` when
 * it would resolve fine.
 *
 * @param {object} input
 * @param {any} input.target configured route (see `lib/targets.js`)
 * @param {any} [input.model] candidate metadata from the last check
 * @param {{byId: Map<string, any>, protocolCount: number}} input.native installed-catalog view
 * @param {any} [input.entry] the entry that would be written, when one exists
 * @returns {string | undefined}
 */
export function hostRejectionReason({ target, model, native, entry }) {
  if (target?.hasModelOverrides) return '需先在 DSH 官方设置处理模型覆盖'
  const id = String(entry?.id ?? model?.id ?? '')
  if (id.length === 0) return '模型 id 为空'
  const described = native?.byId?.get(id)
  // `api` resolution: route-level api wins, then the installed entry, then the
  // catalog's single shared protocol. More than one protocol and no route api
  // means pi-ai cannot infer it ("more than one API protocol").
  const api = (typeof target?.api === 'string' && target.api.length > 0)
    ? target.api
    : described?.api ?? (native?.protocolCount === 1 ? [...native.byId.values()][0]?.api : undefined)
  if (typeof api !== 'string' || api.length === 0) {
    return '宿主无法从内置目录推断这个模型的调用协议'
  }
  // `baseUrl` resolution mirrors pi-ai's `resolveEntry`: only
  // `request.baseURL ?? base.baseUrl ?? providerBaseUrl`. An entry-level
  // `baseURL` (and discovery's `api.*.base_url` evidence) is ignored by the
  // host, so it must not make the preflight believe an address exists.
  const baseURL = target?.requestBaseURL ?? described?.baseUrl
  if (typeof baseURL !== 'string' || baseURL.length === 0) return '宿主缺少这个模型的调用地址'
  // Capacities: entry, installed entry, then the route's configured defaults.
  const contextWindow = entry?.contextWindow ?? described?.contextWindow ?? model?.contextWindow ?? target?.defaultContextWindow
  if (!positiveInteger(contextWindow)) return '缺少上下文窗口'
  const maxTokens = entry?.maxTokens ?? described?.maxTokens ?? model?.maxTokens ?? target?.defaultMaxTokens
  if (!positiveInteger(maxTokens)) return '缺少最大输出'
  return undefined
}

/**
 * Filter an addition list down to the entries the host can resolve.
 *
 * @param {object} input
 * @param {any} input.target
 * @param {readonly string[]} input.ids
 * @param {(id: string) => Promise<any>} [input.resolveModelInfo] public host lookup
 * @param {(id: string) => any} [input.candidate] candidate metadata from the last check
 * @param {{byId: Map<string, any>, protocolCount: number}} input.native
 * @returns {Promise<{ accepted: string[], skipped: {id: string, reason: string}[] }>}
 */
export async function preflightAdditions({ target, ids, resolveModelInfo, candidate, native }) {
  const accepted = []
  const skipped = []
  for (const id of ids) {
    // A model the live LLM registry can resolve already has a usable shape
    // (protocol/address/capacities come from the host itself), so no further
    // preflight is needed for it.
    let describedByHost = false
    if (typeof resolveModelInfo === 'function') {
      try {
        describedByHost = (await resolveModelInfo(target?.provider, id)) !== undefined
      } catch {
        describedByHost = false
      }
    }
    if (describedByHost) {
      accepted.push(id)
      continue
    }
    const reason = hostRejectionReason({ target, model: candidate?.(id), native, entry: { id } })
    if (reason === undefined) accepted.push(id)
    else skipped.push({ id, reason })
  }
  return { accepted, skipped }
}
