/**
 * Error taxonomy for the host half.
 *
 * The panel and the HTTP layer must never show a stack trace, and they must
 * never turn an expected validation failure into a generic 500. Everything the
 * user can cause — a stale route, a model the host refuses to serve, a revision
 * race, a busy operation — is mapped here to a readable sentence plus a status
 * code. Only genuine bugs are allowed to surface as 500.
 *
 * The pi-ai refusal messages this file recognises come from
 * `dsh-llm-pi-ai/src/catalog.ts` (`resolveEntry`): a stated model list is
 * validated against the installed catalog, and an id the catalog does not
 * describe can fail with one of three messages depending on why the protocol or
 * address could not be inferred. `does not list it`, `more than one API
 * protocol` and `needs a baseURL` are the pi-ai 1.9 spellings; `needs an api`
 * and `installed catalog does not describe` are the ones earlier 0.3.x builds
 * used. Both are matched, because a host upgrade must not turn a documented
 * refusal into a 500.
 */

/** Raised when a second operation starts while one is already running. */
export class BusyError extends Error {
  constructor() {
    super('已有其他操作正在进行，请稍后重试。')
    this.name = 'BusyError'
    this.status = 409
    this.safe = true
    this.publicMessage = '已有其他操作正在进行，请稍后重试。'
  }
}

/**
 * A failure the panel may show verbatim.
 * @param {string} message
 * @param {number} [status]
 * @returns {Error & { status: number, safe: true, publicMessage: string }}
 */
export function refuse(message, status = 409) {
  return Object.assign(new Error(message), { status, safe: true, publicMessage: message })
}

/** One-line message from anything that was thrown. */
export function messageOf(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Why an addition to a mixed-protocol route cannot be stored.
 *
 * pi-ai resolves a model's wire protocol from the installed catalog, falling
 * back to the route's `api`. A route whose catalog spans several protocols has
 * no single one to fall back to (`sharedCatalogApi` returns undefined), so an id
 * the catalog does not describe has no protocol at all and the profile fails to
 * resolve — the write is refused and, without this message, the user sees
 * `model "x" needs an api` with no way forward.
 *
 * The way forward is the gateway: it narrows the route to one protocol on the
 * DSH side and translates per model on the way out, which is the only shape
 * pi-ai can accept for a catalog it cannot describe.
 */
export const CATALOG_ADDITIONS_REFUSED = '这条路由的上游讲不止一种协议，而宿主只能从内置目录里读出模型用哪种协议；'
  + '目录里没有的新模型因此身兼「无协议」而被拒绝写入。请先点「把这条路由交给网关」：'
  + '网关会把这条路由收拢成一种协议，再按模型翻译成上游的真实协议，之后就能加入。'
  + '（网关会把这些模型翻译成各自的上游协议；Gemini 协议也支持。）'

/**
 * Did this probe attempt fail because the upstream would not talk, or because it
 * answered something other than a listing?
 *
 * The difference decides whether "this id is in no listing" is evidence. A 404
 * or a non-Gemini body is the endpoint saying "not here"; a timeout, a TLS
 * error or a 503 says nothing at all.
 */
export function isTransportFailure(reason) {
  // URLs are stripped first: a host or path that happens to contain "socket" or
  // "timeout" would otherwise turn a plain 404 into a "we never got an answer",
  // which blocks narrowing for no reason.
  const text = String(reason ?? '').replace(/https?:\/\/\S+/g, ' ')
  if (text.trim().length === 0) return false
  return /ETIMEDOUT|ECONNRESET|ECONNREFUSED|ECONNABORTED|EHOSTUNREACH|EAI_AGAIN|ENOTFOUND|EPIPE|EADDRNOTAVAIL|socket|timed out|timeout|aborted|could not reach|no reply within|CONNECT to|answered 5\d\d/i.test(text)
}

/**
 * Is this error the host refusing a model list it cannot resolve?
 *
 * Matched messages (see the module comment):
 *  - `model "x" needs an api; the installed catalog does not describe it…`
 *  - `cannot serve model "x"; the installed catalog does not list it, and this
 *    provider's models use more than one API protocol…`
 *  - `model "x" needs a baseURL; the installed catalog does not describe this route`
 *  - `resolveRouteModels` variants that mention `modelOverrides` beside `models`
 * @param {unknown} error
 * @returns {boolean}
 */
export function isCatalogRefusal(error) {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /needs an api/i.test(message) ||
    /installed catalog does not describe/i.test(message) ||
    /does not list it/i.test(message) ||
    /more than one API protocol/i.test(message) ||
    /needs a baseURL/i.test(message) ||
    /modelOverrides .* models already replaces|beside a models list/i.test(message)
}

/** Whether a failed write lost a revision race rather than failing outright. */
export function isConflict(error) {
  return error !== null && typeof error === 'object'
    && (error.name === 'SettingsConflictError' || String(error.code ?? '') === 'SETTINGS_CONFLICT')
}

/**
 * The config editor refuses writes to a route whose config is owned by a home
 * patch or command-line overlay. That is an expected, actionable refusal, not
 * an internal failure: the user must edit the owning overlay/profile file.
 * @param {unknown} error
 * @returns {boolean}
 */
export function isOverriddenConfigError(error) {
  return /is overridden by a home patch or command-line overlay/i.test(messageOf(error))
}

/**
 * The installed pi-ai 1.11 catalog removed an id that still has a stored
 * modelOverrides entry. DSH 0.4 reports this on strict writes; the stale entry
 * blocks every later edit to that provider until it is removed.
 */
export function isStaleOverrideRefusal(error) {
  const detail = messageOf(error)
  return /modelOverrides names ".+?", which the installed catalog does not describe/i.test(detail)
    || /sets modelOverrides for ".+?", but the installed catalog does not describe this route/i.test(detail)
}

/** Readable explanation for {@link isStaleOverrideRefusal}. */
export function staleOverrideRefusalMessage(error) {
  const detail = messageOf(error)
  const match = /(?:modelOverrides names|sets modelOverrides for) "([^"]+)"/i.exec(detail)
  return `宿主拒绝保存：内置目录已移除模型${match?.[1] ? `「${match[1]}」` : ''}，但配置中仍有它的 modelOverrides。`
    + '请在 DSH 设置中删除这条已失效的覆盖后重试。'
}

/**
 * Another expected validation failure the host reports when materialising a
 * stated model list (`resolveEntry` in pi-ai's catalog builder). These are 400s:
 * the request was understood, the numbers inside it were not usable.
 */
export function isEntryValidationError(error) {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /contextWindow must be a positive integer/i.test(message) ||
    /maxTokens must be a positive integer/i.test(message) ||
    /lists model ".*" more than once/i.test(message) ||
    /has a model with an empty id/i.test(message) ||
    /sets modelOverrides for ".*", but the installed catalog/i.test(message) ||
    /resolves no models; the installed catalog does not describe this route/i.test(message)
}

/** Expected validation failures worth mapping to a readable answer instead of a 500. */
export function isExpectedValidationError(error) {
  return isCatalogRefusal(error) || isStaleOverrideRefusal(error) || isEntryValidationError(error)
}

/**
 * Map a known host validation failure to a safe response, or `undefined` when
 * this is a genuine bug that must stay a 500.
 *
 * @param {unknown} error
 * @returns {{ status: number, safe: true, publicMessage: string } | undefined}
 */
export function classifyHostError(error) {
  const detail = messageOf(error)
  if (isConflict(error)) {
    return {
      status: 409,
      safe: true,
      publicMessage: '配置已被其他操作修改，请刷新后重试。',
    }
  }
  if (isOverriddenConfigError(error)) {
    return {
      status: 409,
      safe: true,
      publicMessage: `这条路由的配置由 home patch 或命令行 overlay 覆盖，无法从面板写入：${detail.split('\n')[0]}。请修改拥有该配置的文件。`,
    }
  }
  if (isStaleOverrideRefusal(error)) {
    return {
      status: 409,
      safe: true,
      publicMessage: staleOverrideRefusalMessage(error),
    }
  }
  if (isCatalogRefusal(error)) {
    return {
      status: 409,
      safe: true,
      publicMessage: `宿主拒绝这条模型清单：${detail.split('\n')[0]}。`
        + '内置目录里没有的模型需要显式协议和调用地址；可先为路由指定 api/baseURL，或把路由交给网关后再加入。',
    }
  }
  if (isEntryValidationError(error)) {
    return {
      status: 400,
      safe: true,
      publicMessage: `模型条目未通过宿主校验：${detail.split('\n')[0]}。请补齐上下文窗口、最大输出等数值后重试。`,
    }
  }
  return undefined
}
