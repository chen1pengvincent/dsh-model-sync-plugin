/**
 * Choose which upstream models to add, and which configured models to show.
 *
 * Deliberately dependency-free: `react` is the only import, because the bundle
 * is served raw to the browser (no build step) and `require` resolves against
 * the harness's own module table.
 *
 *   window.__ModuleLoader__.load({ id, factory })
 */

window.__ModuleLoader__.load({
  id: 'dsh-model-sync-plugin',
  factory: (require) => {
    const React = require('react')
    const { useCallback, useEffect, useRef, useState } = React
    const h = React.createElement

    /* ═══════════════════════════ API client ═══════════════════════════ */

    const API = '/model-sync/api'
    /** Long enough for a real check, short enough that a dead host is visible. */
    const REQUEST_TIMEOUT_MS = 30_000

    /* ════════════════════ Locale dictionaries (fallback) ════════════════════
     *
     * The shell registers these with `ctx.locale.register`/`bind` when the
     * locale service is present and falls back to the built-in Chinese
     * dictionary otherwise, so the panel never loses its labels on a shell
     * built without the locale domain. Chinese stays the default, as before.
     */
    const LOCALE_NS = 'model-sync'
    const STR_ZH = {
      section: '模型管理',
      title: '模型同步',
      intro: '勾选要在对话下拉框中显示的模型，保存后生效。',
      'tab.manage': '模型选择',
      'tab.metadata': '模型管理',
      'tab.history': '同步历史',
      'filter.active': '对话下拉框过滤：已生效',
      'filter.inactive': '对话下拉框过滤：未生效（{reason}）',
      'proxy.title': '模型请求跟随系统代理',
      'proxy.details': '网络出口详情',
      'toolbar.connect': '连接设置',
      'toolbar.selfcheck': '自检详情',
      'toolbar.selfcheckRun': '自查',
      'toolbar.selfcheckBusy': '自查中…',
      'toolbar.check': '检查更新',
      'toolbar.checkBusy': '检查中…',
      'search.placeholder': '搜索模型名称、ID 或供应商',
      'list.loading': '读取模型…',
      'list.empty': '没有匹配的模型。',
      'footer.idle': '没有待保存的选择',
      'footer.pending': '{count} 项选择待保存',
      'footer.discard': '放弃更改',
      'footer.save': '保存模型选择',
      'footer.saveBusy': '保存中…',
      'filter.all': '全部',
      'filter.yes': '已显示',
      'filter.no': '未显示',
      'filter.reason.unknown': '未知原因',
      'state.shown': '已显示',
      'state.hidden': '未显示',
      'state.pendingShow': '待显示',
      'state.pendingHide': '待隐藏',
      'state.blocked': '暂不可选',
      'adopt.api': '调用协议',
      'adopt.baseURL': '调用地址',
      'adopt.compatFrom': '兼容项继承自 {model}',
      'adoption.superseded': '官方目录已支持，临时入口已隐藏为兼容别名',
      'adoption.retire': '清理临时接入',
      'tooltip.contextWindow': '上下文窗口 {count}',
      'tooltip.maxOutput': '上游最大输出 {count}',
      'row.showInChat': '{provider} {model} 在对话中显示',
      'vendor.toggle': '在对话中显示 {label} 当前筛选的模型',
      'vendor.count': '{count} 个模型',
      'provider.count': '已显示 {shown} / {total} 个',
      'provider.selectAll': '全选',
      'provider.selectAllTitle': '勾选此供应商全部可选模型，包括筛选范围之外的模型',
      'provider.selectNone': '全不选',
      'provider.selectNoneTitle': '取消此供应商全部勾选，包括筛选范围之外的模型',
      'provider.selectFiltered': '勾选筛选结果（{count}）',
      'provider.details': '维护与诊断',
      'provider.noMatch': '没有匹配的模型',
      'provider.selectionAria': '{name} 的模型选择',
      'provider.unavailable': '暂时无法读取',
      'provider.pending': '待检查',
      'provider.incomplete': '目录未读全',
      'status.ok': '',
      'status.adapter': '没有目录接口',
      'status.no-endpoint': '无法检查',
      'status.error': '检查失败',
      'status.needs-check': '待检查',
      'reason.ignored': '已忽略。可在「维护与诊断」清除忽略名单。',
      'reason.catalogManaged': '由账号目录管理。',
      'reason.overrides': '此路由使用模型覆盖，请在 DSH「设置 → 模型」调整。',
      'reason.checkFirst': '请先检查此供应商的上游目录。',
      'summary.loading': '读取供应商…',
      'summary.never': '尚未检查上游目录',
      'summary.last': '上次检查 {time} · {count} 个供应商',
      'tabs.aria': '模型管理页面',
      'proxy.aria': '系统代理',
      'input.text': '文本',
      'input.image': '图像',
      'error.timeout': '请求超时（{verb}）。服务端可能仍在进行，请稍后刷新查看结果；请检查网络或系统代理后重试。',
      'error.hostNoJson': '插件宿主半没有应答（{path} 返回 {status}）。通常是插件未被激活：重启 DSH 后看启动日志，或读 profile 下 model-sync/activation-error.txt。',
      'error.unauthorized': '未获授权或会话已过期（{path} 返回 {status}）。请刷新或重新登录 DSH 后重试。',
      'error.badJson': '插件宿主半返回了无法解析的响应（{status}）',
      'error.api': '面板 API 返回 {status}',
    }
    const STR_EN = {
      section: 'Model Manager',
      title: 'Model Sync',
      intro: 'Check the models to show in the chat model menu; changes apply when you save.',
      'tab.manage': 'Model selection',
      'tab.metadata': 'Model management',
      'tab.history': 'History',
      'filter.active': 'Chat menu filter: active',
      'filter.inactive': 'Chat menu filter: inactive ({reason})',
      'proxy.title': 'Route model requests through the system proxy',
      'proxy.details': 'Network route details',
      'toolbar.connect': 'Connection settings',
      'toolbar.selfcheck': 'Self-check details',
      'toolbar.selfcheckRun': 'Self-check',
      'toolbar.selfcheckBusy': 'Checking…',
      'toolbar.check': 'Check for updates',
      'toolbar.checkBusy': 'Checking…',
      'search.placeholder': 'Search by model name, id or provider',
      'list.loading': 'Loading models…',
      'list.empty': 'No matching models.',
      'footer.idle': 'No pending changes',
      'footer.pending': '{count} pending selection(s)',
      'footer.discard': 'Discard changes',
      'footer.save': 'Save model selection',
      'footer.saveBusy': 'Saving…',
      'filter.all': 'All',
      'filter.yes': 'Shown',
      'filter.no': 'Hidden',
      'filter.reason.unknown': 'unknown reason',
      'state.shown': 'Shown',
      'state.hidden': 'Hidden',
      'state.pendingShow': 'Pending show',
      'state.pendingHide': 'Pending hide',
      'state.blocked': 'Unavailable',
      'adopt.api': 'API protocol',
      'adopt.baseURL': 'Base URL',
      'adopt.compatFrom': 'Compat inherited from {model}',
      'adoption.superseded': 'Officially supported now; temporary entry hidden as a compatibility alias',
      'adoption.retire': 'Remove temporary provider',
      'tooltip.contextWindow': 'Context window {count}',
      'tooltip.maxOutput': 'Upstream max output {count}',
      'row.showInChat': 'Show {model} ({provider}) in chat',
      'vendor.toggle': 'Show the filtered {label} models in chat',
      'vendor.count': '{count} models',
      'provider.count': '{shown} shown / {total}',
      'provider.selectAll': 'Select all',
      'provider.selectAllTitle': 'Select every selectable model on this provider, including models outside the current filter',
      'provider.selectNone': 'Clear all',
      'provider.selectNoneTitle': 'Clear every selection on this provider, including models outside the current filter',
      'provider.selectFiltered': 'Select filtered ({count})',
      'provider.details': 'Maintenance & diagnostics',
      'provider.noMatch': 'No matching models',
      'provider.selectionAria': 'Model selection for {name}',
      'provider.unavailable': 'Temporarily unreadable',
      'provider.pending': 'Needs a check',
      'provider.incomplete': 'Listing incomplete',
      'status.ok': '',
      'status.adapter': 'No listing endpoint',
      'status.no-endpoint': 'Cannot check',
      'status.error': 'Check failed',
      'status.needs-check': 'Needs a check',
      'reason.ignored': 'Ignored. Clear the ignore list under Maintenance & diagnostics.',
      'reason.catalogManaged': 'Managed by the account catalog.',
      'reason.overrides': 'This route uses modelOverrides; edit it in DSH Settings → Models.',
      'reason.checkFirst': 'Check this provider\'s upstream catalog first.',
      'summary.loading': 'Reading providers…',
      'summary.never': 'Upstream catalogs have not been checked yet',
      'summary.last': 'Last check {time} · {count} provider(s)',
      'tabs.aria': 'Model management pages',
      'proxy.aria': 'System proxy',
      'input.text': 'Text',
      'input.image': 'Image',
      'error.timeout': 'Request timed out ({verb}). The host may still be working, so refresh shortly to see the result; check the network or system proxy and try again.',
      'error.hostNoJson': 'The plugin host did not answer ({path} returned {status}). Usually the plugin is not active: restart DSH and check the startup log, or read model-sync/activation-error.txt under the profile.',
      'error.unauthorized': 'Not authorized or the session expired ({path} returned {status}). Refresh or sign in to DSH again.',
      'error.badJson': 'The plugin host returned an unreadable response ({status})',
      'error.api': 'The panel API returned {status}',
    }

    /** Bound translator and locale service once the dictionaries were accepted. */
    let translate = null
    let localeRef = null

    /** BCP 47 tag of the active locale, for date/number formatting. */
    function localeCode() {
      try {
        const snapshot = typeof localeRef?.getSnapshot === 'function' ? localeRef.getSnapshot()
          : typeof localeRef?.getLocale === 'function' ? localeRef.getLocale() : undefined
        const active = snapshot?.active
        if (typeof active === 'string' && active.length > 0) return active === 'zh' ? 'zh-CN' : active
      } catch {
        // Fall back to the built-in Chinese formatting.
      }
      return 'zh-CN'
    }

    /** Translate one dictionary key, falling back to the built-in Chinese text. */
    function t(key, vars) {
      let text
      if (translate) {
        try {
          text = translate(key, vars)
        } catch {
          text = undefined
        }
      }
      if (typeof text !== 'string' || (text === key && Object.hasOwn(STR_ZH, key))) text = STR_ZH[key] ?? key
      if (vars) {
        for (const name of Object.keys(vars)) {
          text = text.split(`{${name}}`).join(String(vars[name]))
        }
      }
      return text
    }

    /**
     * Register the dictionaries and bind the namespace on every apply.
     *
     * The previous module-level `localeBound` flag survived the effect's
     * disposal: after a disable/re-enable (or a locale-service restart with a
     * cached module instance) the dictionaries had been removed while the flag
     * still said "registered", so every `t()` fell back to Chinese. The
     * registration lives in `ctx.effect` and its disposer now resets the bound
     * translator, so each activation registers its own dictionaries.
     */
    function setupLocale(ctx) {
      let locale = ctx?.locale
      if (!locale && typeof ctx?.get === 'function') {
        try {
          locale = ctx.get('locale')
        } catch {
          locale = undefined
        }
      }
      if (!locale || typeof locale.register !== 'function') {
        translate = null
        return false
      }
      localeRef = locale
      const bind = () => {
        try {
          translate = typeof locale.bind === 'function' ? locale.bind(LOCALE_NS) : null
        } catch {
          translate = null
        }
      }
      try {
        const register = () => {
          const dispose = locale.register(LOCALE_NS, { zh: STR_ZH, en: STR_EN })
          bind()
          return () => {
            try {
              if (typeof dispose === 'function') dispose()
            } finally {
              translate = null
              if (localeRef === locale) localeRef = null
            }
          }
        }
        if (typeof ctx.effect === 'function') ctx.effect(register, 'model-sync: dictionaries')
        else register()
        bind()
        return translate !== null
      } catch {
        // A duplicate namespace (an earlier activation whose disposer has not
        // run yet) still lets the bound translator resolve the old dictionary.
        bind()
        return translate !== null
      }
    }

    const PROTOCOL_LABEL = {
      'deepseek-models': 'DeepSeek 官方目录',
      'openai-completions': 'Chat Completions',
      'openai-responses': 'Responses',
      'anthropic-messages': 'Anthropic Messages',
      'google-generative-ai': 'Gemini',
      generative: 'Gemini',
    }

    const BILI_LABEL = {
      applied: '已让这些地址走系统代理',
      'applied-unverified': '写入结果待核对',
      'waiting-bili': '等待 bili 就绪',
      'revoke-pending': '等待 bili 就绪后核对并撤销代理声明',
      conflict: 'bili 配置已变化，等待重新核对',
      unchanged: '已是最新，无需改动',
      revoked: '已撤销插件的代理声明',
      disabled: '已关闭 · 按宿主配置出网',
      'no-proxy': '没有检测到系统代理，未写入',
      'no-bili': '没有找到 bili 车道，未写入',
      'no-hosts': '没有需要代理的地址',
      rejected: 'bili 拒绝了这次写入',
      error: '同步时出错',
      busy: '正在同步…',
      'nothing-to-revoke': '没有需要撤销的声明',
    }

    /** One JSON round-trip against the host API. */
    async function call(verb, body) {
      // A host that never answers would leave `busy` set and every button
      // disabled for the rest of the session, so every call is bounded. Checks
      // walk several protocols/suppliers and can take minutes on a slow
      // network (the discovery ladder is budgeted per provider), hence the
      // longer budgets for the two slow operations.
      const timeoutMs = verb === 'check' || verb === 'apply-upstream' ? 300_000
        : verb === 'gateway-route' || verb === 'gateway-unroute' || verb === 'adopt' ? 60_000
          : verb === 'selfcheck' ? 60_000 : REQUEST_TIMEOUT_MS
      const abort = globalThis.AbortSignal
      const signal = typeof abort === 'function' && typeof abort.timeout === 'function'
        ? abort.timeout(timeoutMs) : undefined
      let response
      try {
        response = await fetch(`${API}/${verb}`, body === undefined
          ? { method: 'GET', headers: { accept: 'application/json' }, signal }
          : {
            method: 'POST',
            headers: { 'content-type': 'application/json', accept: 'application/json' },
            body: JSON.stringify(body ?? {}),
            signal,
          })
      } catch (error) {
        if (signal?.aborted === true || error?.name === 'TimeoutError' || error?.name === 'AbortError') {
          throw new Error(t('error.timeout', { verb }))
        }
        throw error
      }
      const type = response.headers?.get?.('content-type') ?? ''
      if (!type.includes('json')) {
        // 401/403 is usually an expired session, not a missing plugin; the
        // generic "plugin is not active" sentence sent users to the wrong
        // place. The host half keeps activation failures quiet, so explain
        // both cases instead of showing a bare status code.
        if (response.status === 401 || response.status === 403) {
          throw new Error(t('error.unauthorized', { path: `${API}/${verb}`, status: response.status }))
        }
        throw new Error(t('error.hostNoJson', { path: `${API}/${verb}`, status: response.status }))
      }
      let payload
      try {
        payload = await response.json()
      } catch {
        throw new Error(t('error.badJson', { status: response.status }))
      }
      if (payload?.ok === false) throw new Error(String(payload.error ?? `the panel API replied ${response.status}`))
      if (!response.ok) throw new Error(t('error.api', { status: response.status }))
      return payload
    }

    const FILTERS = ['all', 'yes', 'no']
    const OTHER = '其他厂商'
    const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
    // Namespace aliases and recognizable unqualified model families. Versions
    // never become a group. Unknown unqualified ids share the fallback group.
    const FAMILIES = [
      ['ByteDance', /^(?:bytedance|byte[ -]dance|doubao)(?:[-_. ]|$)/],
      ['Anthropic', /^(?:anthropic|claude)(?:[-_.]|$)/],
      ['OpenAI', /^(?:openai|gpt(?:-oss)?|o[1-9])(?:[-_.]|$)/],
      ['Google', /^(?:google|gemini|gemma)(?:[-_.0-9]|$)/],
      ['DeepSeek', /^deepseek(?:[-_.]|$)/],
      ['Kimi', /^(?:moonshot(?:ai)?|kimi|k[23])(?:[-_.]|$)/],
      ['Qwen', /^(?:alibaba|qwen)(?:[-_.0-9]|$)/],
      ['xAI', /^(?:x-ai|xai|grok)(?:[-_.]|$)/],
      ['Meta', /^(?:meta(?:-llama)?|llama)(?:[-_.0-9]|$)/],
      ['Z.ai', /^(?:z-ai|zhipu(?:ai)?|glm|bigmodel)(?:[-_.0-9]|$)/],
      ['MiniMax', /^minimax(?:[-_.]|$)/],
      ['Mistral AI', /^(?:mistral(?:ai)?|codestral|devstral|magistral|ministral)(?:[-_.0-9]|$)/],
      ['Cohere', /^(?:cohere|command)(?:[-_.]|$)/],
      ['LongCat', /^(?:meituan|longcat)(?:[-_.]|$)/],
      ['IBM', /^(?:ibm|granite)(?:[-_.]|$)/],
      ['OpenRouter', /^openrouter$/],
    ]
    const SINGLE_VENDOR = [
      ['ByteDance', /^(?:bytedance|doubao)(?:[-_.]|$)/, /(?:^|\.)volces\.com$/],
      ['Kimi', /^(?:kimi|moonshot(?:ai)?)(?:[-_.]|$)/, /(?:^|\.)(?:moonshot\.(?:ai|cn)|kimi\.com)$/],
      ['DeepSeek', /^deepseek(?:[-_.]|$)/, /(?:^|\.)deepseek\.com$/],
      ['Anthropic', /^anthropic(?:[-_.]|$)/, /(?:^|\.)anthropic\.com$/],
      ['Google', /^(?:google|gemini)(?:[-_.]|$)/, /(?:^|\.)googleapis\.com$/],
      ['OpenAI', /^openai(?:[-_.]|$)/, /(?:^|\.)openai\.com$/],
      ['xAI', /^xai(?:[-_.]|$)/, /(?:^|\.)x\.ai$/],
      ['Qwen', /^(?:qwen|dashscope)(?:[-_.]|$)/, /(?:^|\.)dashscope\.aliyuncs\.com$/],
      ['MiniMax', /^minimax(?:[-_.]|$)/, /(?:^|\.)minimax\.(?:io|chat)$/],
    ]

    const CSS = `
      .dsh-ms {
        --ms-line:var(--dsw-alias-border-l1,#e2e7ee);
        --ms-muted:var(--dsw-alias-label-secondary,#606c7c);
        --ms-panel:var(--dsw-alias-bg-layer-2,#fff);
        --ms-soft:var(--dsw-alias-bg-module-platform,#f6f8fb);
        --ms-blue:#376bda;
        --ms-card-head:color-mix(in srgb,var(--ms-blue) 10%,var(--ms-panel));
        --ms-link:var(--dsw-alias-state-business-primary,#2559ca);
        --ms-ok:var(--dsw-alias-state-success-primary,#16714c);
        --ms-warn:var(--dsw-alias-state-warn-label,#895629);
        --ms-error:var(--dsw-alias-state-error-primary,#a33529);
        height:100%; min-height:385px; overflow:auto; min-width:0; width:100%; grid-template-columns:minmax(0,1fr); display:grid; gap:8px;
        grid-template-rows:auto minmax(0,1fr); container-type:inline-size;
      }
      .dsh-ms *, .dsh-ms *::before, .dsh-ms *::after { box-sizing:border-box; }
      .dsh-ms h2, .dsh-ms h3, .dsh-ms p { margin:0; }
      .dsh-ms .panel-nav { display:flex; align-items:center; gap:22px; border-bottom:1px solid var(--ms-line); }
      .dsh-ms h2 { font-size:17px; line-height:26px; }
      .dsh-ms button, .dsh-ms input { font:inherit; color:inherit; }
      .dsh-ms button:not(:disabled) { cursor:pointer; }
      .dsh-ms button:focus-visible, .dsh-ms input:focus-visible { outline:2px solid var(--ms-link); outline-offset:2px; }
      /* Keep a long status message from sizing the panel's grid column. */
      .dsh-ms .head { grid-template-columns:minmax(0,1fr); }
      .dsh-ms .head { display:grid; gap:9px; }
      .dsh-ms .primary:not(:disabled) { background:var(--ms-blue); color:white; }
      .dsh-ms .intro, .dsh-ms .summary, .dsh-ms .clip { min-width:0; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .dsh-ms .intro { height:20px; line-height:20px; font-size:12px; color:var(--ms-muted); }
      .dsh-ms .filter-status { height:18px; line-height:18px; font-size:11px; color:var(--ms-ok);
        white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
      .dsh-ms .filter-status.warn { color:var(--ms-warn); }
      .dsh-ms .proxy { height:60px; display:flex; justify-content:space-between; align-items:center; gap:9px;
        padding:6px 12px; border:1px solid var(--ms-line); border-radius:9px; background:var(--ms-soft); }
      .dsh-ms .proxy strong, .dsh-ms .proxy small { display:block; }
      .dsh-ms .proxy strong { font-size:13px; }
      .dsh-ms .proxy small { color:var(--ms-muted); font-size:11px; }
      .dsh-ms .actions { display:flex; align-items:center; gap:6px; flex:none; }
      .dsh-ms .switch { width:40px; height:23px; padding:3px; border:0; border-radius:999px;
        display:flex; align-items:center; background:#79869a; }
      .dsh-ms .switch[aria-checked=true] { background:var(--ms-blue); justify-content:flex-end; }
      .dsh-ms .switch span { width:17px; height:17px; border-radius:50%; background:white; box-shadow:0 1px 2px #18202b35; }
      .dsh-ms .toolbar { height:33px; display:flex; justify-content:space-between; align-items:center; gap:6px; }
      .dsh-ms .summary { color:var(--ms-muted); font-size:11px; }
      .dsh-ms .btn { height:30px; border:1px solid var(--ms-line); border-radius:7px; padding:0 8px;
        color:inherit; background:var(--ms-panel); white-space:nowrap; font-size:12px; }
      .dsh-ms .btn.primary:not(:disabled) { border-color:var(--ms-blue); }
      .dsh-ms .btn:disabled, .dsh-ms .link:disabled, .dsh-ms .switch:disabled { opacity:.55; }
      .dsh-ms .link { border:0; background:none; color:var(--ms-link); border-radius:4px; padding:3px;
        font-size:12px; white-space:nowrap; }
      /* Put status rows inside the shared scroller so even a short pane can
       * keep filters and footer visible. Model edits use the management pane. */
      .dsh-ms .pane { min-width:0; min-height:0; display:flex; flex-direction:column; gap:7px; }
      .dsh-ms .pane > * { min-width:0; }
      .dsh-ms .pane > .filter-bar { flex:none; height:38px; }
      .dsh-ms .pane > .list { flex:1 1 0; }
      .dsh-ms .pane > .foot { flex:none; height:44px; }
      .dsh-ms .filter-bar { display:flex; align-items:center; gap:7px; }
      .dsh-ms .search { flex:1; min-width:0; }
      .dsh-ms .search input { width:100%; height:33px; border:1px solid var(--ms-line); border-radius:7px;
        padding:0 9px; font-size:12px; background:var(--ms-panel); }
      .dsh-ms .filter { height:30px; border:1px solid transparent; border-radius:7px; padding:0 7px;
        color:var(--ms-muted); font-size:12px; background:none; white-space:nowrap; }
      .dsh-ms .filter[aria-pressed=true] { background:var(--ms-soft); border-color:var(--ms-line); color:var(--ms-link); font-weight:600; }
      .dsh-ms .list { grid-template-columns:minmax(0,1fr); min-width:0; min-height:0; overflow:auto; scrollbar-gutter:stable; display:grid; gap:8px; align-content:start; padding:2px; }
      .dsh-ms .provider { min-width:0; border:1px solid var(--ms-line); border-radius:9px; background:var(--ms-panel); }
      .dsh-ms .provider-head { width:100%; height:42px; display:flex; align-items:center; gap:8px; text-align:left;
        border:0; border-radius:8px; padding:0 10px; background:var(--ms-card-head); }
      .dsh-ms .provider-head[aria-expanded=true] { border-radius:8px 8px 0 0; }
      .dsh-ms .provider-head:hover { background:color-mix(in srgb,var(--ms-blue) 15%,var(--ms-panel)); }
      .dsh-ms .provider-head strong { font-size:14px; }
      .dsh-ms .provider-head small { font-size:11px; color:var(--ms-muted); }
      .dsh-ms .provider-head .count { margin-inline-start:auto; flex:none; font-size:11px; color:var(--ms-muted); }
      .dsh-ms .provider-body { border-top:1px solid var(--ms-line); padding:8px; }
      .dsh-ms .provider-tools { display:flex; align-items:center; justify-content:space-between; gap:6px; min-height:26px; padding:0 0 4px; }
      .dsh-ms .groups.mixed { column-count:2; column-gap:8px; }
      .dsh-ms .groups.single { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px; align-items:start; }
      .dsh-ms .vendor { min-width:0; border:1px solid var(--ms-line); background:var(--ms-panel); border-radius:8px; overflow:hidden; }
      .dsh-ms .mixed .vendor { break-inside:avoid; margin-bottom:8px; }
      .dsh-ms .vendor h3 { display:flex; align-items:center; gap:6px; min-height:30px; padding:0 8px; background:var(--ms-card-head); font-size:12px; font-weight:650; }
      .dsh-ms .vendor h3 small { margin-inline-start:auto; color:var(--ms-muted); font-weight:400; white-space:nowrap; }
      .dsh-ms .model { display:grid; grid-template-columns:14px minmax(0,1fr) auto; align-items:center; gap:6px;
        height:40px; margin:0 8px; border-top:1px solid var(--ms-line); }
      .dsh-ms .single .model:first-child { border-top:0; }
      .dsh-ms .model input, .dsh-ms .vendor input { width:13px; height:13px; margin:0; accent-color:var(--ms-blue); }
      .dsh-ms .model .name { font-size:12px; font-weight:560; line-height:16px; }
      .dsh-ms .model .name small { display:block; color:var(--ms-muted); font-size:10px; font-weight:400; }
      .dsh-ms .badge { flex:none; padding:1px 4px; border-radius:4px; font-size:10px; white-space:nowrap;
        background:var(--ms-panel); color:var(--ms-muted); }
      .dsh-ms .badge.changed { color:var(--ms-link); }
      .dsh-ms .badge.blocked { color:var(--ms-warn); }
      .dsh-ms .notice { padding:12px 3px; font-size:12px; color:var(--ms-muted); }
      .dsh-ms .foot { border-top:1px solid var(--ms-line); display:flex; align-items:center; justify-content:space-between; gap:6px; }
      .dsh-ms .foot .link, .dsh-ms .foot .btn { font-size:11px; }
      .dsh-ms .foot .failed { color:var(--ms-error); }
      .dsh-ms .check-popover, .dsh-ms .detail-popover { position:fixed; inset:auto; margin:0; width:min(320px,calc(100vw - 20px));
        max-height:calc(100vh - 20px); overflow:auto; padding:12px 14px;
        border:1px solid var(--ms-line); border-radius:10px; background:var(--ms-panel);
        color:var(--dsw-alias-label-primary,#18202b); box-shadow:0 9px 29px #18202b30; font-size:12px; }
      .dsh-ms .popover-head { display:flex; justify-content:space-between; align-items:center; }
      .dsh-ms [popover] h3 { font-size:14px; }
      .dsh-ms [popover] dl { margin:8px 0; display:grid; gap:6px; }
      .dsh-ms [popover] dl div { display:flex; justify-content:space-between; gap:10px; }
      .dsh-ms [popover] dt, .dsh-ms [popover] dd { overflow-wrap:anywhere; min-width:0; }
      .dsh-ms [popover] dd { margin:0; color:var(--ms-muted); text-align:right; }
      .dsh-ms [popover] p { margin:6px 0; overflow-wrap:anywhere; }
      .dsh-ms .detail-popover section + section { border-top:1px solid var(--ms-line); padding-top:8px; margin-top:10px; }
      .dsh-ms .detail-popover .actions { flex-wrap:wrap; }
      .dsh-ms .ok { color:var(--ms-ok); } .dsh-ms .warn { color:var(--ms-warn); }
      .dsh-ms .tabs { height:34px; display:flex; align-items:center; gap:18px; }
      .dsh-ms .tab { position:relative; height:34px; border:0; background:none; padding:0 2px; color:var(--ms-muted); font-size:13px; }
      .dsh-ms .tab[aria-selected=true] { color:var(--dsw-alias-label-primary,#18202b); font-weight:650; }
      .dsh-ms .tab[aria-selected=true]::after { content:''; position:absolute; left:0; right:0; bottom:-1px; height:2px; background:var(--ms-blue); border-radius:2px; }
      .dsh-ms .tab-count { display:inline-flex; align-items:center; justify-content:center; min-width:16px; height:16px; margin-inline-start:5px;
        padding:0 5px; border-radius:999px; background:var(--ms-blue); color:#fff; font-size:10px; font-weight:600; vertical-align:1px; }
      .dsh-ms .review-tab-panel { min-height:0; height:100%; overflow:auto; }
      .dsh-ms .review-page { display:grid; grid-template-rows:auto auto auto minmax(0,1fr); gap:7px; min-height:0; height:100%; }
      .dsh-ms .review-intro h3 { font-size:14px; margin-bottom:3px; }
      .dsh-ms .review-intro p, .dsh-ms .review-intro div { color:var(--ms-muted); font-size:12px; }
      .dsh-ms .review-intro div { display:flex; align-items:center; flex-wrap:wrap; gap:2px 8px; position:relative; }
      .dsh-ms .review-help { display:inline-flex; position:relative; }
      .dsh-ms .review-help-tag { color:var(--ms-link); padding:1px 6px; border:1px solid var(--ms-line); border-radius:5px; background:var(--ms-soft); font-size:11px; }
      .dsh-ms .review-help-content:not([hidden]) { display:grid; gap:6px; }
      .dsh-ms .review-help-content { position:absolute; inset-block-start:100%; inset-inline-end:0; width:min(340px,calc(100cqw - 10px)); z-index:5; padding:8px; background:var(--ms-panel); color:var(--dsw-alias-label-primary,#18202b); border:1px solid var(--ms-line); border-radius:7px; box-shadow:0 6px 18px #0003; line-height:1.5; }
      .dsh-ms .review-help-content b { margin-inline-end:5px; }
      .dsh-ms .review-filters, .dsh-ms .review-options, .dsh-ms .review-savebar { display:flex; flex-wrap:wrap; gap:5px; align-items:center; min-width:0; }
      .dsh-ms .review-savebar { justify-content:space-between; }
      .dsh-ms .review-filters input, .dsh-ms .review-field input[type=number] { background:var(--ms-panel); color:inherit; border:1px solid var(--ms-line); border-radius:7px; padding:5px 7px; font-size:12px; min-width:0; }
      .dsh-ms .review-filters input { flex:1 1 145px; height:30px; }
      .dsh-ms .review-filters select { max-width:100%; }
      .dsh-ms .review-field-filters { display:grid; grid-template-columns:minmax(0,1.5fr) repeat(4,minmax(0,1fr)); }
      .dsh-ms .review-field-filters input, .dsh-ms .review-field-filters select { width:100%; min-width:0; }
      .dsh-ms .review-field-filters select { padding-inline:5px; text-overflow:ellipsis; }
      .dsh-ms .review-workspace { display:grid; grid-template-rows:minmax(0,1fr); min-height:230px; border:1px solid var(--ms-line); border-radius:8px; overflow:hidden; background:var(--ms-panel); }
      .dsh-ms .review-sidebar, .dsh-ms .review-detail { min-height:0; min-width:0; display:grid; }
      .dsh-ms .review-sidebar { grid-template-rows:auto minmax(0,1fr); border-inline-end:1px solid var(--ms-line); }
      .dsh-ms .review-sidebar > h4 { font-size:11px; margin:0; padding:5px 9px; border-bottom:1px solid var(--ms-line); background:var(--ms-soft); }
      .dsh-ms .review-detail { grid-template:"body" minmax(0,1fr) "save" auto / minmax(0,1fr); }
      .dsh-ms .review-list, .dsh-ms .review-detail-body, .dsh-ms .review-history-list { min-height:0; overflow:auto; overscroll-behavior:contain; }
      .dsh-ms .review-list, .dsh-ms .review-history-list { scrollbar-gutter:stable; }
      .dsh-ms .review-list { padding:4px; }
      .dsh-ms .review-model { width:100%; height:50px; display:grid; grid-template-rows:16px 12px 16px; gap:0; padding:2px 6px; margin:0 0 2px; overflow:hidden; text-align:start; color:inherit; border:1px solid transparent; border-radius:6px; background:none; }
      .dsh-ms .review-model:hover { background:var(--ms-soft); }
      .dsh-ms .review-model[aria-pressed=true] { border-color:var(--ms-blue); background:var(--ms-card-head); }
      .dsh-ms .review-model-top, .dsh-ms .review-model-meta { display:flex; align-items:center; justify-content:space-between; gap:6px; min-width:0; }
      .dsh-ms .review-model-top strong { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:12px; line-height:16px; }
      .dsh-ms .review-model > code { display:block; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--ms-muted); font-size:9px; line-height:12px; }
      .dsh-ms .review-model-provider { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--ms-muted); font-size:10px; line-height:19px; }
      .dsh-ms .review-model-badges { flex:none; flex-wrap:nowrap; gap:4px; }
      .dsh-ms .review-current { flex:none; max-width:112px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--ms-warn); font-size:10px; line-height:16px; }
      .dsh-ms .review-current.normal { color:var(--ms-ok); }
      .dsh-ms .review-current.gateway { color:var(--ms-error); }
      .dsh-ms .review-field-note { font-size:11px; line-height:14px; color:var(--ms-muted); overflow-wrap:anywhere; }
      .dsh-ms .review-detail-body { grid-area:body; padding:5px 8px; display:grid; gap:3px; align-content:start; }
      .dsh-ms .review-detail-body h4 { font-size:12px; line-height:16px; margin:0; }
      .dsh-ms .review-detail-body .meta-banner { padding:3px 6px; line-height:14px; overflow-wrap:anywhere; }
      .dsh-ms .review-feedback .review-savebar { padding:3px 8px; border-top:1px solid var(--ms-line); background:var(--ms-soft); }
      .dsh-ms .review-detail-body .link { padding:0 2px; font-size:11px; line-height:16px; }
      .dsh-ms .review-candidate { display:flex; align-items:baseline; flex-wrap:wrap; column-gap:3px; }
      .dsh-ms .review-detail-actions { gap:2px 5px; }
      .dsh-ms .review-detail-actions > p { margin-inline-end:auto; }
      .dsh-ms .review-notice { color:var(--ms-ok); }
      .dsh-ms .review-history { grid-template-rows:auto auto minmax(0,1fr); }
      .dsh-ms .history-entry { margin:0 0 7px; overflow-wrap:anywhere; }
      .dsh-ms .history-entry summary, .dsh-ms .history-entry > div { padding:8px; }
      .dsh-ms .history-entry summary > span { margin-inline-end:6px; }
      .dsh-ms .review-back { display:none; }
      .dsh-ms .review-tab-panel, .dsh-ms .review-page, .dsh-ms .review-detail-body, .dsh-ms .review-sidebar,
      .dsh-ms .review-list, .dsh-ms .review-feedback, .dsh-ms .review-page > * { min-width:0; grid-template-columns:minmax(0,1fr); }
      .dsh-ms .provider-tools, .dsh-ms .provider-tools .actions { flex-wrap:wrap; min-width:0; }
      .dsh-ms .provider-tools .actions { flex:0 1 auto; }
      .dsh-ms .vendor h3 > label { display:flex; align-items:center; gap:6px; width:100%; min-width:0; min-height:30px; cursor:pointer; }
      .dsh-ms .review-page { font-size:12px; line-height:1.5; gap:5px; }
      .dsh-ms .upstream { min-width:0; padding-block-end:5px; border-bottom:1px solid var(--ms-line); }
      .dsh-ms .auto-options label { display:inline-flex; gap:5px; align-items:center; cursor:pointer; }
      .dsh-ms .auto-options input { accent-color:var(--ms-blue); margin:0; width:14px; height:14px; }
      .dsh-ms .auto-options select { padding-inline:4px; height:28px; }
      .dsh-ms .upstream :is(.upstream-result,.upstream-hint,.upstream-error) { margin-top:4px; font-size:11px; line-height:17px; overflow-wrap:anywhere; }
      .dsh-ms .upstream-hint:not(.warn) { color:var(--ms-muted); }
      .dsh-ms .upstream-error { max-height:54px; overflow:auto; }
      .dsh-ms .upstream-result { display:flex; align-items:start; gap:5px; justify-content:space-between; }
      .dsh-ms .upstream-result details { min-width:0; flex:1; }
      .dsh-ms .upstream-result summary { cursor:pointer; color:var(--ms-link); }
      .dsh-ms .upstream-result summary.warn { color:var(--ms-warn); }
      .dsh-ms .upstream-result .link { padding:0 3px; }
      .dsh-ms .upstream-result ul { margin:3px 0 0; padding:3px 6px; background:var(--ms-soft); list-style:none; overflow:auto; max-height:80px; }
      .dsh-ms .review-intro .filter { padding-inline:6px; }
      .dsh-ms .review-intro .review-options { gap:2px; }
      .dsh-ms .review-model-meta .meta-tag { line-height:14px; height:15px; }
      .dsh-ms .more-filters { margin-top:5px; }
      .dsh-ms .review-workspace { grid-template-columns:minmax(166px,32%) minmax(0,1fr); }
      .dsh-ms .tree-label { display:flex; align-items:center; gap:6px; width:100%; border:none; padding:4px 6px; text-align:left; background:var(--ms-soft); border-radius:5px; }
      .dsh-ms .tree-label small { margin-inline-start:auto; color:var(--ms-muted); }
      .dsh-ms .tree-provider + .tree-provider { margin-top:4px; }
      .dsh-ms .tree-vendor { margin-left:7px; border-left:1px solid var(--ms-line); padding-left:3px; }
      .dsh-ms .tree-vendor .tree-label { background:transparent; font-size:11px; }
      .dsh-ms .tree-label:hover { color:var(--ms-link); }
      .dsh-ms .review-model { grid-template-columns:minmax(0,1fr); }
      .dsh-ms .review-current { flex:0 1 auto; }
      .dsh-ms .review-detail-body { scrollbar-gutter:stable; padding:6px 9px; gap:3px; font-size:12px; overflow-wrap:anywhere; }
      .dsh-ms .review-detail-body h3, .dsh-ms .preview h3 { font-size:15px; line-height:1.35; }
      .dsh-ms .review-detail-body code, .dsh-ms .review-page small, .dsh-ms .review-detail-body .route-info { font-size:11px; color:var(--ms-muted); }
      .dsh-ms .review-feedback { grid-area:save; }
      .dsh-ms .review-feedback > p { margin:4px 7px; max-height:68px; overflow:auto; padding:4px; overflow-wrap:anywhere; }
      .dsh-ms .review-feedback .review-savebar { min-height:42px; gap:3px; }
      .dsh-ms .review-feedback .summary { flex:1; }
      .dsh-ms .config-row { display:grid; grid-template-columns:1.06fr 1.62fr 1.05fr 1.05fr; gap:5px; align-items:center; }
      .dsh-ms .config-row > * { min-width:0; }
      .dsh-ms .config-row > :is(.link, .tag-button) { justify-self:start; white-space:normal; padding:3px 0; text-align:left; }
      .dsh-ms .config-head { background:var(--ms-soft); margin:2px -5px 0; padding:5px; border-radius:4px; color:var(--ms-muted); font-size:11px; }
      .dsh-ms .field-block { border-bottom:1px solid var(--ms-line); padding:2px 0 4px; }
      .dsh-ms .config-row .pending, .dsh-ms .tag-button { color:var(--ms-link); }
      .dsh-ms .tag-button { border:0; background:transparent; font-size:11px; }
      .dsh-ms .tag-button:not(:disabled):hover { text-decoration:underline; }
      .dsh-ms .source-grid { display:grid; grid-template-columns:repeat(3,minmax(0,1fr)); gap:5px; padding:6px; margin-top:3px; font-size:11px; border-radius:5px; background:var(--ms-soft); }
      .dsh-ms .source-grid p { grid-column:1/-1; color:var(--ms-muted); }
      .dsh-ms .inline-edit, .dsh-ms .route-editor, .dsh-ms .preview { display:grid; grid-template-columns:minmax(0,1fr); gap:7px; min-width:0; }
      .dsh-ms .inline-edit, .dsh-ms .route-editor, .dsh-ms .detail-note { padding:7px; margin-top:4px; background:var(--ms-card-head); border-radius:6px; }
      .dsh-ms .detail-note { font-size:11px; line-height:1.6; }
      .dsh-ms .route-editor label { display:grid; grid-template-columns:65px minmax(0,1fr); gap:4px; align-items:center; }
      .dsh-ms .route-editor :is(input,select), .dsh-ms .inline-edit input:not([type=checkbox]) { width:100%; min-width:0; height:29px; border:1px solid var(--ms-line); border-radius:5px; background:var(--ms-panel); color:inherit; font-size:12px; padding:3px 6px; }
      .dsh-ms .review-option { cursor:pointer; display:inline-flex; align-items:center; gap:5px; padding:3px 7px; background:var(--ms-panel); border-radius:5px; border:1px solid var(--ms-line); }
      .dsh-ms .review-option:has(input:checked) { border-color:var(--ms-blue); color:var(--ms-link); }
      .dsh-ms .review-option input { width:14px; height:14px; margin:0; accent-color:var(--ms-blue); }
      .dsh-ms .review-detail-body summary { cursor:pointer; }
      .dsh-ms .review-detail-actions { padding-top:4px; }
      .dsh-ms .review-history-list { min-width:0; }
      .dsh-ms .review-history select { min-width:0; flex:1 1 100px; }
      @container (max-width:550px) {
        .dsh-ms .review-workspace { grid-template-columns:minmax(0,1fr); }
        .dsh-ms .review-workspace:not([data-detail]) .review-detail, .dsh-ms .review-workspace[data-detail] .review-sidebar { display:none; }
        .dsh-ms .review-detail { grid-template:"back" auto "body" minmax(0,1fr) "save" auto / minmax(0,1fr); }
        .dsh-ms .review-back { display:block; grid-area:back; justify-self:start; margin:3px 6px 0; }
        .dsh-ms .review-field-filters { grid-template-columns:repeat(4,minmax(0,1fr)); }
        .dsh-ms .review-field-filters input { grid-column:1/-1; }
        .dsh-ms .review-intro { position:relative; }
        .dsh-ms .review-help, .dsh-ms .review-intro div { position:static; }
        .dsh-ms .review-help-content { inset-inline:auto 0; }
      }
      @container (max-width:440px) {
        .dsh-ms .panel-nav h2 { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%); }
        .dsh-ms .review-intro { gap:2px; }
        .dsh-ms .review-intro div { gap:2px; }
        .dsh-ms .upstream .btn { padding-inline:6px; }
      }
      @container (max-width:390px) {
        .dsh-ms .toolbar .actions { width:100%; gap:2px; justify-content:space-between; }
        .dsh-ms .toolbar .btn, .dsh-ms .filter { padding-inline:3px; font-size:11px; }
        .dsh-ms .review-field-filters select, .dsh-ms .config-row { font-size:11px; padding-inline:1px; }
        .dsh-ms .review-field-filters { gap:3px; }
        .dsh-ms .review-detail-body { padding-inline:6px; }
      }

      .dsh-ms .meta-banner { border:1px solid color-mix(in srgb,var(--ms-warn) 28%,var(--ms-line)); background:color-mix(in srgb,var(--ms-warn) 7%,var(--ms-panel));
        border-radius:8px; padding:9px 11px; color:var(--ms-warn); font-size:11px; line-height:17px; }
      .dsh-ms .meta-select { height:31px; border:1px solid var(--ms-line); border-radius:7px; padding:0 7px; background:var(--ms-panel); font-size:12px; color:inherit; }
      .dsh-ms .meta-card { border:1px solid var(--ms-line); border-radius:9px; background:var(--ms-panel); overflow:hidden; }
      .dsh-ms .meta-tag { display:inline-flex; align-items:center; height:17px; padding:0 5px; border-radius:4px; background:var(--ms-panel); color:var(--ms-muted); font-size:10px; white-space:nowrap; }
      .dsh-ms .meta-tag.warn { color:var(--ms-warn); background:color-mix(in srgb,var(--ms-warn) 10%,var(--ms-panel)); }
      .dsh-ms .meta-tag.blue { color:var(--ms-link); background:color-mix(in srgb,var(--ms-blue) 10%,var(--ms-panel)); }
      .dsh-ms .meta-tag.ok { color:var(--ms-ok); background:color-mix(in srgb,var(--ms-ok) 9%,var(--ms-panel)); }
      @container (max-width:450px) {
        .dsh-ms .groups.mixed { column-count:1; }
        .dsh-ms .groups.single { grid-template-columns:minmax(0,1fr); }
        .dsh-ms .toolbar > .summary { display:none; }
        .dsh-ms .provider-head .route { display:none; }
        .dsh-ms .foot .actions { gap:3px; }
      }
      @container (max-width:290px) {
        .dsh-ms .toolbar, .dsh-ms .proxy, .dsh-ms .tabs { height:auto; flex-wrap:wrap; gap:4px; }
        .dsh-ms .toolbar .actions, .dsh-ms .proxy .actions, .dsh-ms .foot .actions, .dsh-ms .review-feedback .review-options { flex-wrap:wrap; flex:1 1 auto; }
        .dsh-ms .head { gap:4px; }
        .dsh-ms .tabs { gap:7px; }
        .dsh-ms .tab { font-size:11px; }
        .dsh-ms .review-field-filters { grid-template-columns:repeat(2,minmax(0,1fr)); }
        .dsh-ms .review-field-filters select { height:24px; }
        .dsh-ms .review-feedback .summary, .dsh-ms .config-head { display:none; }
        .dsh-ms .field-block .config-row { grid-template-columns:1fr 1fr; }
        .dsh-ms .review-page { gap:2px; }
        .dsh-ms .review-detail-body { padding-inline:4px; }
        .dsh-ms .review-tab-panel { overflow:auto; }
        .dsh-ms .review-workspace { min-height:218px; }
        .dsh-ms .review-intro .review-options { gap:0; }
        .dsh-ms .pane > .foot { display:grid; grid-template-columns:minmax(0,1fr); height:auto; min-height:58px; gap:2px; }
        .dsh-ms .foot .actions { justify-content:flex-end; }
        .dsh-ms .pane > .filter-bar { flex-wrap:wrap; height:auto; }
        .dsh-ms .pane > .filter-bar .search { flex-basis:100%; }
        .dsh-ms .review-intro button { font-size:10px; }
      }
      @container (max-width:340px) {
        .dsh-ms .btn, .dsh-ms .filter { padding-inline:4px; }
        .dsh-ms .proxy, .dsh-ms .actions { gap:3px; }
        .dsh-ms .proxy { padding-inline:6px; }
        .dsh-ms .provider-head { gap:4px; padding-inline:6px; }
      }
    `

    function nameOf(row) {
      return row.displayName || row.name || row.provider
    }

    function formatTime(value) {
      if (!value) return ''
      const date = new Date(value)
      if (Number.isNaN(date.valueOf())) return String(value)
      return new Intl.DateTimeFormat(localeCode(), {
        year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
      }).format(date)
    }

    function vendorOf(id) {
      const key = id.toLowerCase()
      const slash = key.indexOf('/')
      // OpenRouter's aliases use a leading tilde on the manufacturer's slug.
      const prefix = (slash > 0 ? key.slice(0, slash) : key).replace(/^~/, '')
      return FAMILIES.find(([, match]) => match.test(prefix))?.[0] ?? (slash > 0 ? prefix : OTHER)
    }

    function singleVendor(row, groups) {
      let host = ''
      try { host = new URL(row.baseURL).hostname } catch {}
      if (/^(?:openrouter|opencode(?:-go)?)(?:[-_.]|$)/i.test(row.provider) || /(?:^|\.)(?:openrouter|opencode)\.ai$/.test(host)) {
        return undefined
      }
      return SINGLE_VENDOR.find(([, route, domain]) => route.test(row.provider.toLowerCase()) || domain.test(host))?.[0]
        ?? (groups.size === 1 ? groups.values().next().value : undefined)
    }

    function button(label, onClick, options = {}) {
      return h('button', { type: 'button', className: 'btn', onClick, ...options }, label)
    }

    function link(label, onClick, options = {}) {
      return button(label, onClick, { className: 'link', ...options })
    }

    function positionPopover(panel, source) {
      if (!panel?.matches(':popover-open') || !source?.isConnected) return
      const anchor = source.getBoundingClientRect()
      const top = anchor.bottom + 6
      const below = window.innerHeight - top - 10
      const above = anchor.top - 16
      const openBelow = below >= Math.min(panel.scrollHeight, 200) || below >= above
      panel.style.left = `${Math.max(10, Math.min(anchor.left, window.innerWidth - panel.offsetWidth - 10))}px`
      panel.style.maxHeight = `${Math.max(0, Math.min(360, openBelow ? below : above))}px`
      panel.style.top = `${openBelow ? top : anchor.top - panel.offsetHeight - 6}px`
    }

    function ModelRow({ route, entry, onToggle, selectionDisabled }) {
      const { id, name, checked, change, metadata } = entry
      const state = change ? (checked ? t('state.pendingShow') : t('state.pendingHide'))
        : checked ? t('state.shown') : t('state.hidden')
      const title = [name || id, metadata?.description,
        metadata?.contextWindow ? t('tooltip.contextWindow', { count: metadata.contextWindow.toLocaleString(localeCode()) }) : '',
        metadata?.maxTokens ? t('tooltip.maxOutput', { count: metadata.maxTokens.toLocaleString(localeCode()) }) : '',
      ].filter(Boolean).join('\n')
      return h('label', { className: 'model', title, 'data-model': id },
        h('input', {
          type: 'checkbox', checked, disabled: selectionDisabled,
          'aria-label': t('row.showInChat', { provider: nameOf(route), model: name || id }),
          'aria-description': state,
          onChange: (event) => onToggle(entry, event.target.checked),
        }),
        h('span', { className: 'name clip' }, name || id,
          name && name !== id ? h('small', { className: 'clip', title: id }, id) : null),
        h('span', { className: change ? 'badge changed' : 'badge' }, state))
    }

    function VendorCard({ label, models, route, onToggle, selectionDisabled }) {
      const selected = models.filter(({ checked }) => checked).length
      return h('section', { className: 'vendor', 'data-vendor': label },
        label === undefined ? null : h('h3', null, h('label', null,
          h('input', {
            ref: (node) => { if (node) node.indeterminate = selected > 0 && selected < models.length },
            type: 'checkbox', checked: selected === models.length, disabled: selectionDisabled,
            'aria-label': t('vendor.toggle', { label }),
            onChange: (event) => onToggle(models, event.target.checked),
          }),
          h('span', { className: 'clip', title: label }, label),
          h('small', null, t('vendor.count', { count: models.length })))),
        models.map((entry) => h(ModelRow, {
          key: entry.id, route, entry, selectionDisabled, onToggle: (model, value) => onToggle([model], value),
        })))
    }

    function ProviderCard({ row, models, expanded, onExpand, onToggle, onDetails, detailsOpen, selectionDisabled }) {
      const vendor = singleVendor(row, new Set(row.models.map(({ id }) => vendorOf(id))))
      const toSelect = row.models.filter((model) => !model.checked)
      const toClear = row.models.filter((model) => model.checked)
      const filteredCandidates = models.length < row.models.length
        ? models.filter((model) => !model.checked)
        : []
      const groups = new Map()
      for (const model of models) {
        const key = vendor ?? vendorOf(model.id)
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(model)
      }
      const middle = Math.ceil(models.length / 2)
      const cards = vendor
        ? [models.slice(0, middle), models.slice(middle)].map((items, index) => ({ key: String(index), items }))
        : [...groups].sort(([a], [b]) => collator.compare(a, b)).map(([label, items]) => ({ key: label, label, items }))
      const count = row.models.filter((model) => model.baseline).length
      const check = row.sync?.check
      const status = row.unavailable ? t('provider.unavailable') : row.sync && (
        check ? (t(`status.${check.status}`) || (check.complete === false ? t('provider.incomplete') : '')) : t('provider.pending'))
      const counts = t('provider.count', { shown: count, total: row.models.length })
      return h('article', { className: 'provider', 'data-provider': row.provider },
        button([
          h('strong', { key: 'name', className: 'clip', title: nameOf(row) }, nameOf(row)),
          nameOf(row) === row.provider ? null : h('small', { key: 'route', className: 'route clip' }, row.provider),
          h('span', { key: 'count', className: 'count', title: status || undefined }, status ? `${counts} · ${status}` : counts),
          h('span', { key: 'arrow', 'aria-hidden': 'true' }, expanded ? '▾' : '▸'),
        ], onExpand, { className: 'provider-head', 'aria-expanded': expanded }),
        expanded ? h('div', { className: 'provider-body' },
          h('div', { className: 'provider-tools' },
            h('div', { className: 'actions', role: 'group', 'aria-label': t('provider.selectionAria', { name: nameOf(row) }) },
              link(t('provider.selectAll'), () => onToggle(toSelect, true), {
                disabled: selectionDisabled || toSelect.length === 0,
                title: t('provider.selectAllTitle'),
              }),
              link(t('provider.selectNone'), () => onToggle(toClear, false), {
                disabled: selectionDisabled || toClear.length === 0,
                title: t('provider.selectNoneTitle'),
              }),
              filteredCandidates.length > 0
                ? link(t('provider.selectFiltered', { count: filteredCandidates.length }), () => onToggle(filteredCandidates, true), { disabled: selectionDisabled })
                : null),
            row.sync ? link(t('provider.details'), onDetails, { 'aria-expanded': detailsOpen, 'aria-controls': 'dsh-ms-details' }) : null),
          models.length === 0 ? h('p', { className: 'notice' }, t('provider.noMatch')) : h('div', { className: `groups ${vendor ? 'single' : 'mixed'}` },
            cards.filter(({ items }) => items.length > 0).map(({ key, label, items }) => h(VendorCard, {
              key, label, models: items, route: row, onToggle, selectionDisabled,
            })))) : null)
    }

    function modelRoutes(view, catalog, drafts) {
      const configured = new Map((view?.providers ?? []).map((row) => [row.provider, row]))
      const local = new Map((catalog?.groups ?? []).map((row) => [row.provider, row]))
      const hidden = new Set((catalog?.hidden ?? view?.hidden ?? []).map((pair) => JSON.stringify(pair)))
      return [...new Set([...configured.keys(), ...local.keys()])].map((provider) => {
        const sync = configured.get(provider)
        const group = local.get(provider)
        const names = new Map(sync?.modelNames ?? [])
        for (const { id, name } of group?.models ?? []) if (name) names.set(id, name)
        // Only the host registry defines membership. Discovery can enrich the
        // tooltip but must never make a model selectable or writable here.
        const upstream = new Map((sync?.check?.catalog ?? []).map((model) => [model.id, model]))
        const installed = Array.isArray(catalog?.groups)
          ? (group?.models ?? []).map(({ id }) => id)
          : sync?.eagerIds ?? []
        const models = [...new Set(installed)].map((id) => {
          const key = JSON.stringify([provider, id])
          const baseline = !hidden.has(key)
          const metadata = upstream.get(id)
          const checked = drafts.get(key)?.visible ?? baseline
          return {
            id, name: names.get(id) ?? metadata?.name, baseline, checked, change: checked !== baseline, metadata,
          }
        })
        return {
          provider, displayName: sync?.displayName ?? group?.name, baseURL: sync?.baseURL,
          unavailable: group?.unavailable, sync, models,
        }
      })
    }

    const REVIEW_FIELDS = {
      name: '显示名', contextWindow: '上下文窗口', maxTokens: '最大输出', input: '输入能力', reasoningEfforts: '推理档位',
    }
    const INPUT_LABEL = { text: 'input.text', image: 'input.image' }
    const EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    const EFFORT_NAME = ['极低', '低', '中', '高', '极高', '最高']
    const LEVELS = { A: '上游完整', B: 'DSH 补齐', C: 'models.dev 补齐', D: '资料不全' }
    const REVIEW_ISSUE = { missing: '缺字段', conflict: '字段差异', route: '路由待确认', gateway: '网关未就绪', absent: '上游目录暂缺' }
    const REVIEW_SOURCE = { official: '上游', host: 'DSH', 'models.dev': 'models.dev', user: '人工填写' }
    const HISTORY_TYPE = { model: '模型接入与移除', upstream: '应用上游更新', check: '检查更新', discovery: '目录发现', field: '字段变更', selection: '模型选择', decision: '人工处理', adoption: '临时接入', override: '临时修正', revert: '撤销', superseded: '官方接管' }
    const HISTORY_STATUS = { ok: '成功', error: '失败', 'no-endpoint': '跳过', adapter: 'DSH 内置目录' }
    const MODES = { keep: '保留我的设置', manual: '人工锁定', once: '仅采用这次，保持锁定', follow: '采用并跟随上游', temporary: '临时修正' }
    const reviewKey = (model) => JSON.stringify([model.provider, model.id])
    const currentValue = (item) => item?.observed ?? item?.value
    const reference = (item) => item?.candidateSource ?? ['official', 'host', 'models.dev'].find((k) => item?.sources?.[k] != null)
    const hasUpdate = (item) => item?.candidate != null && !item.acknowledged && !sameReviewValue(currentValue(item), item.candidate)
    const isLocked = (field) => field?.locked || field?.external || field?.source === 'user'
    const isNumber = (name) => name === 'contextWindow' || name === 'maxTokens'

    function sameReviewValue(left, right) {
      if (left === right) return true
      if (left == null || right == null || typeof left !== 'object' || typeof right !== 'object') return false
      const keys = Object.keys(left)
      return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && left[key] === right[key])
    }

    function reviewValue(value) {
      if (value == null || value === '') return '未填写'
      if (value === false || (typeof value === 'object' && !Object.keys(value).length)) return '关闭'
      if (Array.isArray(value)) return value.map((mode) => (INPUT_LABEL[mode] === undefined ? mode : t(INPUT_LABEL[mode]))).join('、')
      if (typeof value === 'object') return Object.keys(value).map((id) => EFFORT_NAME[EFFORT_LEVELS.indexOf(id)] ?? id).join('、')
      return typeof value === 'number' ? value.toLocaleString(localeCode()) : String(value)
    }

    function reviewSelect(label, value, onChange, options, disabled = false) {
      return h('select', { className: 'meta-select', 'aria-label': label, value, disabled, onChange: (event) => onChange(event.target.value) },
        options.map(([id, name]) => h('option', { key: id, value: id }, name)))
    }

    function ConfidenceHelp() {
      const [open, setOpen] = useState(false)
      return h('span', { className: 'review-help',
        onPointerEnter: (event) => { if (event.pointerType === 'mouse') setOpen(true) },
        onPointerLeave: (event) => { if (event.pointerType === 'mouse') setOpen(false) },
        onKeyDown: (event) => { if (event.key === 'Escape' && open) { event.stopPropagation(); setOpen(false) } },
      }, button('可信度与来源 ⓘ', (event) => setOpen(event?.nativeEvent?.pointerType === 'mouse' || !open), {
        className: 'review-help-tag', 'aria-expanded': open, 'aria-controls': 'dsh-ms-confidence-rules',
        onFocus: (event) => { if (event.currentTarget.matches(':focus-visible')) setOpen(true) }, onBlur: () => setOpen(false),
      }), h('span', { id: 'dsh-ms-confidence-rules', role: 'tooltip', className: 'review-help-content', hidden: !open },
        h('b', null, '只评价资料来源，不代表能否调用或额度是否充足。'),
        h('span', null, 'A 上游完整　B 需要 DSH 补齐　C 需要 models.dev 精准匹配补齐　D 仍缺少资料。'),
        h('span', null, '人工设置单列。每个锁定项都优先使用你确认的值，其他字段仍可跟随更新。')))
    }

    function FieldEditor({ name, value, change, fact, working }) {
      if (name === 'input') {
        const chosen = Array.isArray(value) ? value : []
        return h(React.Fragment, null,
          h('div', { className: 'review-options', role: 'group', 'aria-label': '输入能力' },
            Object.entries(INPUT_LABEL).map(([id, label]) => {
              const checked = chosen.includes(id)
              const last = checked && chosen.length === 1
              return h('label', { key: id, className: 'review-option', title: last ? '至少保留一种输入能力，可先勾选其他项' : undefined },
                h('input', { type: 'checkbox', checked, disabled: working || last,
                  onChange: (event) => {
                    const next = Object.keys(INPUT_LABEL).filter((key) => key === id ? event.target.checked : chosen.includes(key))
                    if (next.length) change(next)
                  },
                }), t(label))
            })),
          h('small', null, '至少选一项。请按模型实际能力勾选。此版 DSH 不能写入音频、视频或 PDF 输入。'))
      }
      if (name === 'reasoningEfforts') {
        return h(React.Fragment, null,
          h('div', { className: 'review-options', role: 'group', 'aria-label': '推理档位' }, EFFORT_LEVELS.map((id, index) =>
            h('label', { key: id, className: 'review-option', title: id },
              h('input', { type: 'checkbox', checked: Object.hasOwn(value ?? {}, id), disabled: working,
                onChange: (event) => {
                  const next = { ...(value || {}) }
                  if (event.target.checked) next[id] = currentValue(fact)?.[id] ?? fact?.candidate?.[id] ?? id
                  else delete next[id]
                  change(Object.keys(next).some((key) => key !== 'off') ? next : false)
                },
              }), EFFORT_NAME[index]))),
          h('small', null, '可多选，全部取消表示关闭。'))
      }
      return h('input', {
        type: isNumber(name) ? 'number' : 'text', 'aria-label': REVIEW_FIELDS[name], disabled: working, value: value ?? '',
        ...(isNumber(name) ? { min: 1, max: 1000000000, step: 1, placeholder: '正整数，单位为 tokens' } : { maxLength: 200 }),
        onChange: (event) => change(event.target.value),
      })
    }

    // Only the actual provider and exact ID identify a model. The tree groups a
    // temporary route with its source without changing its write destination.
    function managementRows(view) {
      const providers = new Map((view?.providers ?? []).map((row) => [row.provider, row]))
      const adopted = new Map((view?.adoptions?.providers ?? []).map((row) => [row.provider, row]))
      const aliases = new Set([...adopted.values()].filter((row) => row.status === 'active').map((row) => reviewKey({ provider: row.sourceProvider, id: row.modelId })))
      const rows = []
      for (const raw of view?.review?.models ?? []) {
        const route = providers.get(raw.provider) ?? {}
        const temp = adopted.get(raw.provider) ?? route.adopted
        if (raw.installed === false && aliases.has(reviewKey(raw))) continue
        const source = providers.get(temp?.sourceProvider ?? raw.sourceProvider) ?? route
        const suggestion = source.adoptionCandidates?.find(({ id }) => id === raw.id)
        const group = source.provider ?? raw.provider
        const fields = raw.fields ?? {}
        const facts = Object.values(fields)
        const overrides = (view?.adoptions?.overrides ?? []).filter((r) => r.provider === raw.provider && r.modelId === raw.id)
        rows.push({
          ...raw, fields, temp, overrides, route, source, group, suggestion,
          corrections: overrides.some(({ mode }) => mode !== 'follow'),
          groupName: source.displayName || raw.displayName || group,
          vendor: singleVendor(source.provider ? source : raw, new Set()) ?? vendorOf(raw.id),
          name: currentValue(fields.name) ?? raw.name ?? raw.id, issues: raw.issues ?? [],
          grade: raw.grade ?? ({ official: 'A', partial: 'B', unverified: 'D' }[raw.level] ?? 'D'),
          locked: facts.some(isLocked), updated: raw.installed !== false && facts.some((fact) => reference(fact) === 'official' && hasUpdate(fact)),
        })
      }
      return rows
    }

    function ModelTree({ rows, model, drafts, openModel, search, working }) {
      const [folds, setFolds] = useState({})
      const groups = new Map()
      for (const row of rows) {
        if (!groups.has(row.group)) groups.set(row.group, new Map())
        const group = groups.get(row.group)
        if (!group.has(row.vendor)) group.set(row.vendor, [])
        group.get(row.vendor).push(row)
      }
      const branch = (path, title, count, child, active) => {
        const key = JSON.stringify(path)
        const open = folds[key] ?? (active || search !== '' || (path.length === 1 && groups.size === 1))
        return h('div', { key, className: path.length === 1 ? 'tree-provider' : 'tree-vendor' },
          button(h(React.Fragment, null, h('span', { 'aria-hidden': true }, open ? '▾' : '▸'),
            h('strong', { className: 'clip', title }, title), h('small', null, count)),
          () => setFolds({ ...folds, [key]: !open }), { className: 'tree-label', 'aria-expanded': open }),
          open ? child() : null)
      }
      return [...groups].map(([group, vendors]) => {
        const items = [...vendors.values()].flat()
        return branch([group], items[0].groupName, items.length, () => [...vendors].map(([vendor, children]) =>
          branch([group, vendor], vendor, children.length, () => children.map((row) => {
            const key = reviewKey(row)
            const status = row.temp?.status === 'superseded' ? '官方接管' : row.temp ? '临时接入' : row.installed === false ? '待接入'
              : row.updated ? '有更新' : REVIEW_ISSUE[row.issues[0]?.kind] ?? (row.locked ? '已锁定' : '正常')
            return h('button', { key, type: 'button', className: 'review-model', title: row.name + ' · ' + row.id,
              'aria-label': [row.groupName, row.vendor, row.name, row.id, status, LEVELS[row.grade]].join(' · '),
              disabled: working, onClick: () => openModel(row), 'aria-pressed': Boolean(model && key === reviewKey(model)) },
              h('span', { className: 'review-model-top' }, h('strong', { title: row.name }, row.name)),
              h('code', { title: row.id }, row.id),
              h('span', { className: 'review-model-meta' }, h('span', { className: 'review-current ' + (status === '正常' ? 'normal' : '') }, status),
                h('span', { className: 'meta-tag' }, drafts.has(key) ? '草稿' : row.grade + ' · ' + LEVELS[row.grade])))
          }), model?.group === group && model?.vendor === vendor)), model?.group === group)
      })
    }


    const protocols = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai']
    function managementIdentity(model) {
      const { provider, id, revision, reviewRevision, fingerprint, routeKey } = model
      return { provider, id, revision, reviewRevision, fingerprint, routeKey }
    }
    // A write to an unrelated model increments the host section revision. Drafts
    // only depend on this model's evidence. Final previews bind both revisions.
    const stableVersion = (model) => JSON.stringify(managementIdentity(model))
    const draftVersion = (model) => JSON.stringify({ ...managementIdentity(model), revision: model.manual ? model.revision : undefined })
    const sourceVersion = (source) => JSON.stringify([source.provider, source.revision, source.displayName,
      source.api, source.baseURL, source.check?.protocol, ...protocols.map((api) => source.adoptionURLs?.[api])])
    const hasDraft = (draft) => Boolean(draft && Object.keys(draft.changes).length)
    function manualRow(source, copy) {
      const fields = {}
      for (const name of Object.keys(REVIEW_FIELDS)) {
        const value = currentValue(copy?.fields?.[name]) ?? (name === 'input' ? ['text'] : undefined)
        fields[name] = { value, source: value != null ? 'user' : undefined }
      }
      return { provider: source.provider, revision: source.revision, id: '', name: copy ? '复制模型' : '手动新增模型',
        group: source.provider, groupName: source.displayName || source.provider, source, route: source, manual: true, fields,
        copied: copy?.id, installed: false, issues: [], overrides: [], grade: 'D' }
    }

    function applicationReport(sync, view) {
      const { incomplete = [], details = [] } = sync
      const counts = (row) => '更新 ' + row.updated + ' 项 · 保留人工设置 ' + row.locked + ' 项 · 跳过 ' + row.skipped + ' 项'
      const title = (sync.reason === 'schedule' ? '自动更新 · ' : '') +
        (incomplete.length ? incomplete.length + ' 个供应商未完成 · ' : '') + counts(sync)
      const lines = details.map((row) => {
        const name = nameOf(view?.providers?.find((p) => p.provider === row.provider) ?? row)
        const reasons = (row.skipReasons ?? []).map((item) => item.reason + ' ' + item.count + ' 项')
        return name + ' · ' + [row.reason, counts(row), ...reasons].filter(Boolean).join(' · ')
      })
      for (const item of incomplete) {
        if (!details.some((row) => row.provider === item.provider)) lines.push(item.provider + ' · ' + item.reason)
      }
      if (sync.at) lines.push('检查时间 · ' + formatTime(sync.at))
      return { title, lines, warning: incomplete.length > 0 || sync.skipped > 0 }
    }

    function MetadataTab({
      view, working, busy, act, schedule, updateSchedule, report, clearReport, upstreamError, error,
      refresh, drafts, setDrafts, state, setState, onHistory, onConnection, resume, clearError,
    }) {
      const { mode = 'all', query = '', provider = 'all', level = 'all', kind = 'all', sort = 'recent', vendor = 'all',
        flag = 'all', selected, detail = false, extra = false, full = false, manual } = state
      const update = (next) => setState((current) => ({ ...current, ...next }))
      const { editing } = state
      const setEditing = (editing) => update({ editing })
      const [evidence, setEvidence] = useState('')
      const [confirmation, setConfirmation] = useState(null)
      const [notice, setNotice] = useState(null)
      const [warning, setWarning] = useState('')
      const list = useRef(null)
      const body = useRef(null)
      const previousScroll = useRef(0)
      const editor = useRef(null)
      useEffect(() => {
        if (!editing || !editor.current) return
        editor.current.scrollIntoView({ block: 'nearest' })
        editor.current.querySelector('input:not(:disabled)')?.focus({ preventScroll: true })
      }, [editing?.name])
      const models = managementRows(view)
      const present = new Set(models.map(reviewKey))
      // A manually created row has no catalog ID until saved, even when paused.
      const missing = [...drafts].find(([key, draft]) => draft.id && !present.has(key))
      const providers = [...new Map(models.map((row) => [row.group, row.groupName]))]
      const available = (view?.providers ?? []).filter((row) => row.allowAdopt && !row.adopted)
      const latest = manual && available.find((row) => row.provider === manual.provider)
      const sourceChanged = Boolean(manual && (!latest || sourceVersion(latest) !== sourceVersion(manual.source)))
      const vendors = [...new Set(models.filter((row) => provider === 'all' || row.group === provider).map((row) => row.vendor))].sort(collator.compare)
      const search = query.trim().toLowerCase()
      const rows = models.filter((row) => (mode !== 'pending' || row.pending) &&
        (mode !== 'edited' || row.edited || row.locked || row.temp || row.corrections) &&
        (provider === 'all' || provider === row.group) && (vendor === 'all' || row.vendor === vendor) &&
        (level === 'all' || level === row.level || level === row.grade) &&
        (kind === 'all' || (kind === 'none' ? row.issues.length === 0 : row.issues.some((issue) => issue.kind === kind))) &&
        (flag === 'all' || ({ updates: row.updated, temporary: row.temp || row.corrections, locked: row.locked,
          new: row.installed === false, draft: drafts.has(reviewKey(row)) })[flag]) &&
        [row.id, row.name, row.provider, row.groupName, row.vendor, row.fields.name?.candidate].filter(Boolean).join(' ').toLowerCase().includes(search))
      const compare = {
        recent: () => 0, name: (a, b) => collator.compare(a.name, b.name),
        provider: (a, b) => collator.compare(a.groupName, b.groupName),
        low: (a, b) => collator.compare(b.grade, a.grade), high: (a, b) => collator.compare(a.grade, b.grade),
      }[sort]
      rows.sort((a, b) => compare(a, b) || (b.updatedAt || 0) - (a.updatedAt || 0) || collator.compare(reviewKey(a), reviewKey(b)))
      const matched = models.find((row) => selected && reviewKey(row) === selected)
      const model = manual ?? matched ?? (selected ? undefined : rows[0])
      const key = model && reviewKey(model)
      const draft = drafts.get(key)
      const changes = draft?.changes ?? {}
      const dirty = hasDraft(draft)
      const stale = dirty && draft.version !== draftVersion(model)
      const creating = model?.installed === false
      const ordinary = creating && Boolean(model?.canApply)
      const canAdopt = manual ? Boolean(model.source.allowAdopt) : Boolean(model?.canAdopt)
      const temporary = Boolean(model?.temp || (creating && canAdopt && !ordinary))
      const disabled = working || Boolean(confirmation || editing)
      const fieldBase = (name) => {
        const field = model.fields[name]
        const saved = currentValue(field)
        return creating ? field?.candidate ?? saved ?? model.suggestion?.[name] ?? (name === 'name' && !model.manual ? model.name : undefined) : saved
      }
      const initial = (name) => {
        if (name === 'id') return model.id
        if (name === 'api') return model.temp?.api ?? model.suggestion?.api ?? model.protocol ?? model.source.api ?? (creating ? model.source.check?.protocol : undefined)
        if (name === 'baseURL') {
          if (!creating) return model.temp?.baseURL ?? model.callBaseURL
          if (model.suggestion) return model.suggestion.baseURL
          return model.source.adoptionURLs?.[initial('api')] ?? (model.source.api ? model.source.baseURL : undefined)
        }
        return fieldBase(name)
      }
      const value = (name) => Object.hasOwn(changes, name) ? changes[name].value : initial(name)
      const saveDraft = (next, version = draft?.version ?? draftVersion(model)) => {
        setDrafts((current) => {
          const result = new Map(current)
          if (Object.keys(next).length) result.set(key, { provider: model.provider, id: model.id, version, changes: next })
          else result.delete(key)
          return result
        })
        setEditing(null); setNotice(null); setWarning('')
      }
      const stage = (name, nextValue, action = 'manual', source = reference(model.fields[name])) => {
        const next = { ...changes }
        if (action === 'undo' || (action === 'manual' && sameReviewValue(nextValue, initial(name)))) delete next[name]
        else next[name] = { value: nextValue, mode: action, ...(action === 'manual' ? {} : { candidateSource: source }) }
        if (name === 'api') {
          const nextURL = model.source.adoptionURLs?.[nextValue]
          const previousURL = changes.baseURL?.value ?? initial('baseURL')
          if (nextURL && (!changes.baseURL || previousURL === model.source.adoptionURLs?.[value('api')])) {
            if (nextURL === initial('baseURL')) delete next.baseURL
            else next.baseURL = { value: nextURL, mode: 'manual' }
          }
        }
        saveDraft(next)
      }
      const changeFilter = (field) => (next) => {
        update({ [field]: next, ...(field === 'provider' ? { vendor: 'all' } : {}),
          ...(field === 'kind' && next === 'none' && mode === 'pending' ? { mode: 'all' } : {}),
          ...(field === 'mode' && next === 'pending' && kind === 'none' ? { kind: 'all' } : {}), selected: '', detail: false })
        setEditing(null); setEvidence(''); setConfirmation(null); setNotice(null); setWarning(''); clearError()
        if (list.current) list.current.scrollTop = 0
      }
      const openModel = (row) => {
        update({ selected: reviewKey(row), detail: true, manual: undefined })
        setEditing(null); setEvidence(''); setConfirmation(null); setNotice(null); setWarning(''); clearError()
        if (body.current) body.current.scrollTop = 0
      }
      const create = (source, copy) => {
        update({ manual: manualRow(source, copy), detail: true })
        setNotice(null); setWarning(''); setEditing(null); setEvidence(''); clearError()
        if (body.current) body.current.scrollTop = 0
      }
      const discard = () => {
        saveDraft({}); clearError()
        if (manual) update({ manual: undefined, detail: false, selected: selected === key ? '' : selected })
      }
      const discardMissing = () => {
        const [lostKey] = missing
        setDrafts((current) => {
          const result = new Map(current)
          result.delete(lostKey)
          return result
        })
        if (!manual && selected === lostKey) {
          setConfirmation(null); setWarning(''); clearError()
          update({ selected: '', detail: false, editing: null })
        }
      }
      const recheckSource = () => {
        if (disabled || !latest || !sourceChanged) return
        const next = { ...manual, source: latest, route: latest, revision: latest.revision, groupName: nameOf(latest) }
        update({ manual: next })
        saveDraft(changes, draftVersion(next))
        clearError()
      }
      const commitEditor = () => {
        if (editing.version !== draftVersion(model)) return setWarning('编辑期间模型资料已更新，请取消后重新核对。')
        let { name, next } = editing
        if (isNumber(name)) {
          next = Number(next)
          if (!Number.isSafeInteger(next) || next < 1 || next > 1_000_000_000) return setWarning('请输入 1 到 1,000,000,000 之间的整数。')
        } else if (name === 'name') {
          next = (next ?? '').trim()
          if (!next) return setWarning('显示名不能为空。')
        } else if (name === 'input' && !next?.length) return setWarning('请至少选择一种输入能力。')
        stage(name, next)
      }
      const plan = (verb, request, title, summary, diff = []) => {
        previousScroll.current = body.current?.scrollTop ?? 0
        if (body.current) body.current.scrollTop = 0
        update({ selected: key })
        setWarning(''); setNotice(null)
        setConfirmation({ key, verb, request, title, summary, diff, version: stableVersion(model) })
      }
      const preview = () => {
        if (working || editing || stale || sourceChanged) return
        const identity = managementIdentity(model)
        const details = Object.fromEntries(Object.entries(changes).filter(([field]) => Object.hasOwn(REVIEW_FIELDS, field)))
        const names = creating ? Object.keys(REVIEW_FIELDS).filter((name) => value(name) != null) : Object.keys(changes)
        const diff = names.map((name) => ({ name, before: creating ? undefined : initial(name), after: value(name), mode: changes[name]?.mode }))
        if ((creating && temporary || changes.maxTokens || changes.contextWindow) && value('maxTokens') > value('contextWindow')) {
          return setWarning('最大输出不能超过上下文窗口。请一起核对这两项。')
        }
        if (creating && !manual && model.source.check?.status && model.source.check.status !== 'ok') return setWarning('请先重新检查供应商目录。')
        if (ordinary && model.blocked && !(value('contextWindow') && value('maxTokens'))) return setWarning('请补齐上下文窗口和最大输出。')
        if (ordinary) return plan('apply', { ...identity, changes: details, ids: [model.id], showInPicker: false },
          '确认接入模型', '使用当前供应商的配置。新模型默认不显示，保存不发起调用。', diff)
        if (temporary) {
          const id = value('id')?.trim()
          const api = value('api')
          const baseURL = value('baseURL')?.trim()
          if (!id || !api || !baseURL) return setWarning('请填写模型 ID、调用协议和同一供应商的调用地址。')
          if (!value('contextWindow') || !value('maxTokens') || !value('input')?.length) return setWarning('请补充上下文窗口、最大输出和至少一种输入能力。')
          if (manual && models.some((row) => row.id === id && row.group === model.group)) return setWarning('此供应商已有同 ID 的模型。请在目录里选择该模型进行修改。')
          return plan('adopt', {
            ...identity, provider: model.group, id, api, baseURL, manual: Boolean(manual || model.temp?.manual), existingProvider: model.temp?.provider ?? (model.temp ? model.provider : undefined),
            ...Object.fromEntries(Object.keys(REVIEW_FIELDS).map((name) => [name, value(name)])),
            changes: details,
          }, creating ? '确认临时接入' : '核对临时模型配置',
          creating ? '创建独立入口，沿用原供应商凭证。默认不在对话中显示，保存无需额度。' : '只修改这个临时入口，保留当前显示选择。保存不会发起调用。', diff)
        }
        const verb = model.writeMode === 'override' ? 'override' : 'review-save'
        plan(verb, { ...identity, changes: details }, '核对待保存配置', '仅更新所列字段。调用 ID、已有关联和对话显示选择保持不变。', diff)
      }
      const back = () => {
        setConfirmation(null); clearError()
        globalThis.requestAnimationFrame?.(() => { if (body.current) body.current.scrollTop = previousScroll.current })
      }
      const submit = async () => {
        const { request, verb, version } = confirmation
        if (sourceChanged || confirmation.key !== key || version !== stableVersion(model)) {
          back(); setWarning('资料已变化，请重新核对。'); return
        }
        const result = await act(verb, () => call(verb, request))
        if (!result) { if (verb !== 'probe') await refresh().catch(() => {}); return }
        if (verb === 'apply' && !result.written?.includes(model.id)) {
          back(); setWarning(result.skipped?.[0]?.reason || '模型未写入，请检查配置后重试。'); return
        }
        back()
        if (verb === 'probe') {
          const probe = result.probe
          if (probe?.ok) setNotice('调用测试成功' + (probe.ms != null ? ' · ' + probe.ms + ' ms' : ''))
          else setWarning('测试失败' + (probe?.status && !String(probe.error).includes(String(probe.status)) ? '（' + probe.status + '）' : '') + '。' + (probe?.error ?? '') + ' 已保存的模型信息不变。')
          return
        }
        saveDraft({})
        if (result.adopted?.recognized === false) setWarning('配置已保存。DSH 尚未识别此模型，请检查协议和地址。')
        const target = { provider: result.adopted?.provider ?? model.provider, id: request.id ?? model.id }
        if (verb === 'retire-adoption') {
          update({ selected: '', detail: false })
          setNotice('已清理临时接入，原供应商配置保留。')
        } else {
          update({ selected: reviewKey(target), manual: undefined, detail: true })
          setNotice(result.notice || (request.decision === 'ignore' ? '已忽略本次提醒。' : creating ? '已接入。在「模型选择」勾选后即可显示。' :
            verb === 'override-revert' || verb === 'metadata-revert' ? '已撤销所选修改。' :
            '已保存模型信息。'))
        }
      }


      const resetEdit = () => { setEditing(null); setWarning('') }
      const fieldRow = (name) => {
        const fact = model.fields[name] ?? {}
        const title = REVIEW_FIELDS[name]
        const source = reference(fact)
        const candidate = name === 'input' && fact.candidate?.some((v) => !Object.hasOwn(INPUT_LABEL, v)) ? undefined : fact.candidate
        const locked = isLocked(fact)
        const pending = changes[name]
        const expanded = full || evidence === name
        const editable = !fact.unsupported && !(model.temp && !canAdopt) && (creating ? ordinary || (temporary && canAdopt) : fact.editable ?? model.canWrite)
        const modifying = editing?.name === name
        const busy = working || Boolean(editing) || stale
        const overridden = model.overrides.find((o) => o.field === name)
        const legacy = overridden?.mode === 'temporary'
        const compare = (id) => {
          const observed = fact.sources?.[id] ?? (source === id ? candidate : undefined)
          return h('div', { key: id }, h('small', null, REVIEW_SOURCE[id]), h('div', null, observed == null ? '—' : reviewValue(observed)),
            editable && !manual && observed != null && !sameReviewValue(observed, value(name)) &&
            (name !== 'input' || observed.every((v) => Object.hasOwn(INPUT_LABEL, v))) ?
              link('采用此值', () => stage(name, observed, 'once', id), { disabled: busy, 'aria-label': '采用' + REVIEW_SOURCE[id] + '的' + title }) : null)
        }
        return h('section', { key: name, className: 'field-block', 'data-field': name, 'aria-label': title },
          h('div', { className: 'config-row' },
            h('strong', null, title),
            h('span', { className: pending ? 'pending' : undefined }, fact.unsupported ? '供应商统一设置' : reviewValue(value(name)), pending ? ' *' : null),
            button(source ? REVIEW_SOURCE[source] : '未提供', () => setEvidence(expanded ? '' : name),
              { className: 'tag-button', 'aria-label': '核对' + title + '来源', 'aria-expanded': expanded, disabled: full }),
            editable ? link(pending ? '待保存' : locked ? '已锁定 · 改' : '修改', () => {
              setWarning(''); update({ selected: key, editing: { name, next: value(name), version: draftVersion(model) } })
            }, { 'aria-label': '修改' + title, disabled: busy, className: 'link' + (locked ? ' warn' : '') })
              : h('small', null, fact.external ? '外部设置' : '只读')),
          expanded ? h('div', { className: 'source-grid' }, ['official', 'host', 'models.dev'].map(compare),
            h('p', null, '当前来源 · ' + (fact.external ? '在 DSH 中修改' : REVIEW_SOURCE[fact.source] ?? (creating && source ? REVIEW_SOURCE[source] : '尚未确认')),
              fact.sources?.user != null ? '　人工设置 · ' + reviewValue(fact.sources.user) : null,
              name === 'input' && model.inputAvailable?.length ? '　当前对话可发送 · ' + reviewValue(model.inputAvailable) : null)) : null,
          modifying ? h('div', { className: 'inline-edit', ref: editor },
            h('b', null, '编辑' + title),
            h(FieldEditor, { name, value: editing.next, fact, working,
              change: (next) => { setEditing({ ...editing, next }); setWarning('') } }),
            h('div', { className: 'review-options' }, link('取消', resetEdit, { disabled: working }),
              !locked && !creating && !pending && initial(name) != null && sameReviewValue(editing.next, initial(name))
                ? link('锁定当前值', () => stage(name, initial(name), 'keep'), { disabled: working }) : null,
              button('加入草稿', commitEditor, { className: 'btn primary', disabled: working }))) :
            pending ? h('div', { className: 'review-savebar detail-note' },
              h('span', null, MODES[pending.mode] + (creating ? '' : ' · 原值 ' + reviewValue(initial(name)))),
              link('撤回此项', () => stage(name, null, 'undo'), { disabled: working || Boolean(editing) })) :
              !creating && !fact.unsupported && (locked || legacy || hasUpdate(fact)) ? h('div', { className: 'detail-note' },
                h('div', null, candidate == null ? '暂无可核对的参考值' : (REVIEW_SOURCE[source] || '参考') + '最新 · ' + reviewValue(candidate),
                  fact.acknowledged ? '　已保留，同一差异不再提醒' : locked ? '　保留人工设置' : legacy ? '　沿用临时修正' : null),
                editable && candidate != null ? h('div', { className: 'review-options' },
                  (hasUpdate(fact) || legacy) && initial(name) != null ? link('保留我的值', () => stage(name, initial(name), 'keep'), { disabled: busy }) : null,
                  !sameReviewValue(initial(name), candidate) ? link('仅采用这次', () => stage(name, candidate, 'once'), { disabled: busy }) : null,
                  source === 'official' ? link('采用并跟随上游', () => stage(name, candidate, 'follow'), { disabled: busy }) : null) : null) : null,
          overridden ? link(overridden.mode === 'follow' ? '撤销跟随更新' : '撤销临时修正', () => plan('override-revert', { ...managementIdentity(model), field: name },
            '撤销' + title + '修正', (overridden.mode === 'follow' ? '后续批量或自动更新可能再次采用上游值。如需固定，请在修改时锁定该项。' : '') + '撤销本插件写入的' + title + '（' + reviewValue(overridden.value) + '）' + (overridden.originalValue == null ? '，恢复继承设置。' : '，恢复原手动值 ' + reviewValue(overridden.originalValue) + '。') + '其他字段不变。'),
          { disabled: busy || dirty, 'aria-label': '撤销' + title + '修正' }) : null)
      }

      const routeEditor = () => h('div', { className: 'route-editor' },
        manual ? h(React.Fragment, null,
          h('label', null, '供应商', reviewSelect('新增到供应商', model.provider,
            (id) => create(available.find((r) => r.provider === id)), (sourceChanged ? [manual.source] : available).map((r) => [r.provider, nameOf(r)]), disabled || dirty || sourceChanged)),
          h('label', null, '模型 ID', h('input', { type: 'text', value: value('id') ?? '', disabled: disabled || Boolean(editing),
            'aria-label': '模型 ID', onChange: (event) => stage('id', event.target.value), placeholder: '由供应商指定的调用 ID' })),
          model.copied ? h('small', null, '复制自 ' + model.copied + '，请使用新的 ID 并核对显示名。') : null) : null,
        h('label', null, '调用协议', reviewSelect('调用协议', value('api') ?? '',
          (next) => stage('api', next), [['', '请选择协议'], ...protocols.map((v) => [v, PROTOCOL_LABEL[v] ?? v])], disabled || Boolean(editing))),
        h('label', null, '调用地址', h('input', { type: 'text', value: value('baseURL') ?? '', disabled: disabled || Boolean(editing),
          'aria-label': '调用地址', onChange: (event) => stage('baseURL', event.target.value) })),
        h('small', null, '仅允许同一供应商的地址。', model.suggestion?.compatFrom ? t('adopt.compatFrom', { model: model.suggestion.compatFrom }) : null))
      const details = () => h(React.Fragment, null,
        h('div', { className: 'review-savebar' }, h('small', null, model.groupName + (model.vendor ? ' / ' + model.vendor : '')),
          h('div', { className: 'review-options' }, h('span', { className: 'meta-tag blue' }, model.grade + ' · ' + LEVELS[model.grade]),
            h('span', { className: 'meta-tag' }, creating ? '待接入' : model.temp?.status === 'superseded' ? '官方接管' : model.temp ? '临时接入' : '已接入'))),
        h('div', { className: 'review-savebar' }, h('h3', null, model.name), link(full ? '简洁视图' : '对照来源', () => update({ full: !full }), { 'aria-pressed': full })),
        model.id ? h('code', null, model.id) : null,
        model.temp?.status === 'superseded' ? h('p', { className: 'meta-banner' }, t('adoption.superseded')) : null,
        creating ? h('p', { className: 'detail-note' }, temporary ? '以独立入口接入，不改动原有模型。保存无需额度。' :
          ordinary ? '可直接接入。可修改参数或补齐缺失项，再预览保存。' : '此供应商暂不支持写入，请先检查目录或核对供应商设置。')
          : model.writeMode === 'none' && model.temp?.status !== 'superseded' ? h('p', { className: 'detail-note' }, model.temp ? '原供应商或模型已变化，请先核对调用配置。' : '此目录由宿主管理，无法单独写入。') : null,
        ...model.issues.filter((issue) => ['absent', 'route', 'gateway'].includes(issue.kind)).map((issue) =>
          h('div', { className: 'meta-banner', key: issue.kind }, issue.text ?? (issue.kind === 'absent' ? '上游暂未列出该模型，保留现有配置。' : REVIEW_ISSUE[issue.kind]),
            issue.kind === 'gateway' ? link('查看连接设置', onConnection) : null)),
        sourceChanged ? h('div', { className: 'meta-banner', role: 'alert' },
          latest ? h(React.Fragment, null, '供应商配置已变化。最新配置 · ', nameOf(latest), '（', latest.provider, '） · ',
            latest.api || latest.check?.protocol || '按目录', ' · ', latest.baseURL || '由供应商提供',
            '。保留已填写的内容，请重新核对协议和地址。', link('按最新配置重新核对', recheckSource, { disabled }))
            : '原供应商已不可用，草稿已保留。无法改用其他供应商保存。') : null,
        creating && temporary && canAdopt ? routeEditor() : null,
        h('div', { className: 'config-row config-head' }, h('span', null, '字段'), h('span', null, creating ? '待写入值' : '当前配置'), h('span', null, '参考来源'), h('span', null, '人工设置')),
        ...Object.keys(REVIEW_FIELDS).map(fieldRow),
        h('details', { className: 'route-info', key }, h('summary', null, '调用配置 · ' + (value('api') || model.protocol || '继承供应商')),
          !creating && temporary && canAdopt ? routeEditor() : null,
          h('p', null, '供应商 · ' + model.provider),
          h('p', null, '调用 ID · ' + (value('id') || '未填写')),
          !creating && temporary && canAdopt ? null : h('p', null, '地址 · ' + (value('baseURL') || '由供应商提供')),
          h('p', null, '修改显示名不会更改调用 ID。共享地址与凭证沿用供应商设置。')),
        !manual ? h('div', { className: 'review-options review-detail-actions' },
          link('查看相关记录', () => onHistory(model), { disabled: working }),
          model.source.allowAdopt && !resume ? link('复制新增', () => create(model.source, model), { disabled: working || dirty || Boolean(editing) }) : null,
          model.installed !== false && model.route.allowProbe ? link('调用测试', () => plan('probe', managementIdentity(model),
            '确认调用测试', '将使用已保存的配置发送一次真实请求，可能消耗额度。测试结果不影响已保存的配置。'),
          { disabled: working || dirty || Boolean(editing) }) : null,
          model.canIgnore && !manual ? link('忽略本次', () => plan('review-save', { ...managementIdentity(model), decision: 'ignore' },
            '忽略本次提醒', '仅忽略本次普通提醒。字段差异仍可逐项处理。'), { disabled: working || dirty || Boolean(editing) }) : null,
          model.canRevert ? link('撤销补全', () => plan('metadata-revert', managementIdentity(model),
            '撤销自动补全', '仅撤销本模型的自动补全，保留已确认的人工设置。'), { disabled: working || dirty || Boolean(editing) }) : null,
          model.temp ? link(t('adoption.retire'), () => plan('retire-adoption', managementIdentity(model), '清理临时接入',
            '将移除这个独立入口，原供应商配置不变。仍引用此入口的旧会话可能无法继续调用。'),
          { disabled: working || dirty || Boolean(editing) }) : null) : null)
      const previewBody = () => h('div', { className: 'preview' },
        h('h3', null, confirmation.title),
        h('strong', null, model.groupName + ' / ' + (confirmation.request.id || model.id)),
        h('p', null, confirmation.summary),
        confirmation.verb === 'adopt' ? h('p', null, confirmation.request.api + ' · ' + confirmation.request.baseURL) : null,
        ...confirmation.diff.map(({ name, before, after, mode }) => h('section', { className: 'field-block', key: name },
          h('strong', null, REVIEW_FIELDS[name] ?? t(name === 'api' ? 'adopt.api' : 'adopt.baseURL')),
          model.fields[name]?.external && model.writeMode === 'override' ? h('p', { className: 'meta-banner' }, '此项曾在 DSH 中手动修改。保存后由插件管理这一项，撤销可恢复原设置。') : null,
          h('div', null,
            creating ? null : reviewValue(before) + ' → ', h('b', null, reviewValue(after)), mode ? ' · ' + MODES[mode] : null))))
      const validPlan = model && !sourceChanged && confirmation?.key === key && confirmation?.version === stableVersion(model)
      const footer = model && h('footer', { className: 'review-savebar' },
        h('span', { className: 'summary', role: 'status' }, confirmation ? '待确认' : editing ? '编辑中' : dirty ? Object.keys(changes).length + ' 项待保存' : creating ? '保存无需额度' : '无待保存变更'),
        h('div', { className: 'review-options' }, confirmation ? [
          button('返回配置', back, { key: 'back', disabled: working }),
          button(working ? '处理中…' : confirmation.verb === 'probe' ? '确认测试' : ['retire-adoption', 'metadata-revert', 'override-revert'].includes(confirmation.verb) ? '确认操作' : '确认保存',
            submit, { key: 'confirm', className: 'btn primary', disabled: working || !validPlan })] : [
          button(manual ? '取消新增' : '放弃修改', discard, { key: 'discard', disabled: working || !(manual || dirty || editing) }),
          button(creating ? temporary ? '预览临时接入' : '预览接入' : '预览并保存', preview,
            { key: 'preview', className: 'btn primary', disabled: working || Boolean(editing) || stale || sourceChanged || (creating ? !ordinary && !(temporary && canAdopt) : !dirty) })]))
      const unfinished = Boolean(manual || resume || editing || confirmation || drafts.size)
      const checkDisabled = working || !view || unfinished
      const upstreamAction = (verb) => {
        if (checkDisabled) return
        setNotice(null)
        setWarning('')
        return act(verb, () => call(verb, {}))
      }
      const checkedAt = view?.lastCheckAt ? '上次检查 ' + formatTime(view.lastCheckAt) : '尚未检查'
      const blocked = '请先完成或放弃模型编辑，再检查或应用上游更新。'
      const scope = '全部供应商 · 仅更新已接入模型，保留人工设置'
      const hint = unfinished ? blocked : checkedAt + ' · ' + scope
      return h('div', { className: 'review-page' },
        h('section', { className: 'upstream', 'aria-label': '上游更新' },
          h('div', { className: 'review-savebar' },
            h('div', { className: 'review-options' },
              button(busy === 'check' ? '检查中…' : '检查上游', () => upstreamAction('check'), {
                disabled: checkDisabled, title: unfinished ? blocked : '刷新全部供应商的资料，不改动模型配置' }),
              button(busy === 'apply-upstream' ? '检查并应用中…' : '一键应用所有上游更新', () => upstreamAction('apply-upstream'), {
                className: 'btn primary', disabled: checkDisabled, title: unfinished ? blocked : '先检查最新目录，再应用更新。' + scope })),
            h('div', { className: 'review-options auto-options' },
              h('label', { title: '每天按本地时间检查，自动应用安全的上游更新。' + scope },
                h('input', { type: 'checkbox', checked: schedule.enabled === true, disabled: working || !view,
                  'aria-label': '自动检查并应用', onChange: (event) => updateSchedule({ enabled: event.target.checked }) }),
                '自动检查并应用'),
              schedule.enabled ? reviewSelect('自动检查时间', schedule.hour ?? 9, (value) => updateSchedule({ hour: Number(value) }),
                Array.from({ length: 24 }, (_, hour) => [hour, '每天 ' + String(hour).padStart(2, '0') + ':00']), working) : null)),
          missing ? h('p', { className: 'upstream-hint warn' }, missing[1].provider + ' / ' + missing[1].id + ' 已不在目录中，草稿仍保留。',
            link('放弃这份失效草稿', discardMissing, { disabled: working }))
          : upstreamError ? h('p', { className: 'upstream-error warn', role: 'alert' }, upstreamError)
            : !unfinished && report ? h('div', { className: 'upstream-result', role: 'status' },
              report.lines.length ? h('details', null, h('summary', { className: report.warning ? 'warn' : '' }, report.title),
                h('ul', null, report.lines.map((line, index) => h('li', { key: index }, line)))) : h('span', null, report.title),
              link('关闭', clearReport, { 'aria-label': '关闭上游更新结果' }))
            : h('p', { className: unfinished ? 'upstream-hint warn' : 'upstream-hint', title: hint },
              busy === 'apply-upstream' ? '正在检查所有供应商并应用更新，人工设置会保留。' : busy === 'check' ? '正在读取上游资料，不改动模型配置。' : hint)),
        h('div', { className: 'review-savebar review-intro' },
          h('div', { className: 'review-options' }, [['all','全部'],['pending','待处理'],['edited','我改过']].map(([id, label]) =>
            button(label, () => changeFilter('mode')(id), { key: id, className: 'filter', 'aria-pressed': mode === id, disabled: disabled || Boolean(manual) }))),
          h('div', null,
            link(extra ? '收起筛选' : '更多筛选' + (flag !== 'all' || vendor !== 'all' ? ' · 已启用' : ''), () => update({ extra: !extra }), { 'aria-expanded': extra }),
            h(ConfidenceHelp),
            resume ? button('返回未完成的编辑', resume, { disabled }) : button('＋ 新增模型', () => create(available.find((r) => r.provider === model?.group) ?? available[0]), {
              disabled: disabled || Boolean(manual || editing) || !available.length, title: available.length ? '从空白配置新增' : '未找到允许手动接入的供应商' }))),
        h('div', null, h('div', { className: 'review-filters review-field-filters' },
          h('input', { type: 'search', value: query, placeholder: '搜索模型、ID 或供应商', 'aria-label': '搜索管理模型', disabled: disabled || Boolean(manual), onChange: (event) => changeFilter('query')(event.target.value) }),
          reviewSelect('筛选供应商', provider, changeFilter('provider'), [['all','全部供应商'], ...providers], disabled || Boolean(manual)),
          reviewSelect('筛选可信度', level, changeFilter('level'), [['all','全部可信度'], ...Object.entries(LEVELS).map(([grade, name]) => [grade, grade + ' · ' + name]), ['official','官方核实'], ['partial','部分核实'], ['unverified','待核实']], disabled || Boolean(manual)),
          reviewSelect('筛选当前状态', kind, changeFilter('kind'), [['all','全部状态'], ...Object.entries(REVIEW_ISSUE), ['none','正常（无当前问题）']], disabled || Boolean(manual)),
          reviewSelect('排序', sort, changeFilter('sort'), [['recent','最近更新'],['low','可信度从低到高'],['high','可信度从高到低'],['name','模型名称 A–Z'],['provider','供应商 A–Z']], disabled || Boolean(manual))),
          extra ? h('div', { className: 'review-filters more-filters' },
            reviewSelect('筛选厂商', vendor, changeFilter('vendor'), [['all','全部厂商'], ...vendors.map((v) => [v,v])], disabled || Boolean(manual)),
            reviewSelect('筛选变更', flag, changeFilter('flag'), [['all','全部变更'], ['updates','上游有更新'], ['temporary','临时接入或修正'], ['locked','人工锁定'], ['new','待接入'], ['draft','有草稿']], disabled || Boolean(manual))) : null),
        h('div', { className: 'review-workspace', 'data-detail': detail || undefined },
          h('aside', { className: 'review-sidebar', 'aria-label': '模型列表' },
            h('h4', { title: '供应商 / 厂商 / 模型' }, '模型目录 · ' + rows.length + ' 个模型' + (drafts.size ? ' · ' + drafts.size + ' 份草稿' : '')),
            h('div', { className: 'review-list', ref: list }, rows.length ? h(ModelTree, { rows, model, drafts, openModel, search, working: disabled || Boolean(manual || editing), key: JSON.stringify([search, provider, mode, flag, kind, level, vendor]) })
              : h('p', { className: 'notice' }, '没有符合筛选的模型。'))),
          h('section', { className: 'review-detail', 'aria-label': '模型配置' },
            detail ? link('返回模型列表', () => update({ detail: false }), { className: 'link review-back', disabled: disabled || Boolean(manual || editing) }) : null,
            h('div', { className: 'review-detail-body', ref: body },
              model ? confirmation ? validPlan ? previewBody() : h('p', { className: 'meta-banner' }, '资料已更新，请返回配置重新核对。') : details()
                : h('p', { className: 'notice' }, selected ? '原模型已不在当前目录。' : '请调整筛选或检查更新。',
                  selected ? link('返回目录', () => { setConfirmation(null); resetEdit(); update({ selected: '', detail: false }) }) : null)),
            h('div', { className: 'review-feedback' },
              (error && !upstreamError) || warning || stale ? h('p', { className: 'meta-banner', role: 'alert' }, (!upstreamError && error) || warning || '编辑期间资料已变化。请放弃旧草稿，核对最新值后重新编辑。')
                : notice ? h('p', { role: 'status', className: 'review-notice' }, notice) : null, footer))))
    }

    function HistoryTab({ view, state, setState, onModel, working }) {
      const { query = '', provider = 'all', type = 'all', jump } = state
      const setQuery = (query) => setState({ ...state, query, jump: null })
      const setProvider = (provider) => setState({ ...state, provider, jump: null })
      const setType = (type) => setState({ ...state, type })
      const eventType = (row) => /撤销|清理/.test(row.title) ? 'revert' : /接管|兼容别名|正式支持/.test(row.title) ? 'superseded' : row.type
      const providers = [...new Map((view?.providers ?? []).map((row) => [row.provider, row.displayName || row.provider]))]
      const label = new Map(providers)
      for (const row of view?.review?.history ?? []) {
        if (row.provider && !label.has(row.provider)) { label.set(row.provider, row.provider); providers.push([row.provider, row.provider]) }
      }
      const models = new Set(managementRows(view).map(reviewKey))
      const search = query.trim().toLowerCase()
      const rows = (view?.review?.history ?? []).filter((row) => (provider === 'all' || provider === row.provider) &&
        (!jump || row.model === jump.id) && (type === 'all' || type === row.type || type === eventType(row)) && [row.title, row.provider, label.get(row.provider), row.model].filter(Boolean).join(' ').toLowerCase().includes(search))
      return h('div', { className: 'review-page review-history' },
        h('header', { className: 'review-intro' }, jump ? link('仅此模型 · ' + jump.id + ' ×', () => setState({})) : h('p', null, '查看目录检查、字段变更和模型选择的结果。')),
        h('div', { className: 'review-filters' }, h('input', { type: 'search', value: query, placeholder: '搜索模型 ID 或记录', 'aria-label': '搜索同步记录', onChange: (event) => setQuery(event.target.value) }),
          reviewSelect('筛选供应商', provider, setProvider, [['all','全部供应商'], ...providers]),
          reviewSelect('筛选记录类型', type, setType, [['all','全部类型'], ...Object.entries(HISTORY_TYPE)])),
        h('div', { className: 'review-history-list' }, rows.length ? rows.map((row, index) => {
          const model = { provider: row.provider, id: row.model }
          // Open the row the jump actually names; assuming the first filtered
          // row is the target opened the wrong record when several mention the
          // same model id.
          const openTarget = jump?.id !== undefined && row.model === jump.id
            && (jump.provider === undefined || row.provider === jump.provider)
          return h('details', { className: 'meta-card history-entry', key: `${row.at}:${row.provider}:${index}`, open: openTarget || undefined },
            h('summary', null, h('span', null, formatTime(row.at)), h('span', { className: 'meta-tag' }, HISTORY_TYPE[eventType(row)] ?? row.type),
              h('span', { className: 'meta-tag' }, label.get(row.provider) ?? row.provider), HISTORY_STATUS[row.status] ? h('span', { className: 'meta-tag' }, HISTORY_STATUS[row.status]) : null,
              h('strong', null, row.title)),
            h('div', null, row.model ? h('code', null, row.model) : null,
              row.field && (row.from !== undefined || row.to !== undefined) ? h('p', null, `${REVIEW_FIELDS[row.field] ?? row.field} · ${reviewValue(row.from)} → ${reviewValue(row.to)}`) : null,
              row.model && models.has(reviewKey(model)) ? link('查看模型信息', () => onModel(model), { disabled: working }) : null))
        }) : h('p', { className: 'notice' }, '没有符合条件的同步记录。')))
    }

    function Panel(props) {
      const [view, setView] = useState(props?.view ?? null)
      const [catalog, setCatalog] = useState(null)
      const [catalogError, setCatalogError] = useState('')
      const [expanded, setExpanded] = useState(props?.expandedProvider ?? null)
      const [expandedSearch, setExpandedSearch] = useState(null)
      const [query, setQuery] = useState('')
      const [filter, setFilter] = useState('all')
      const [drafts, setDrafts] = useState(new Map())
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [message, setMessage] = useState('')
      const [details, setDetails] = useState(null)
      const [actionReport, setReport] = useState()
      const lastSync = view?.metadata?.lastSync
      const report = actionReport === undefined && lastSync?.reason === 'schedule' && lastSync.source === 'upstream'
        ? applicationReport(lastSync, view) : actionReport
      const [upstreamError, setUpstreamError] = useState('')
      const [confirmingRevoke, setConfirmingRevoke] = useState(false)
      const [tab, setTab] = useState('manage')
      const [reviewDrafts, setReviewDrafts] = useState(() => new Map())
      const [reviewState, setReviewState] = useState({})
      const [pausedEditors, setPausedEditors] = useState([])
      const pausedEditor = pausedEditors.at(-1)
      const [historyState, setHistoryState] = useState({})
      const running = useRef(false)
      const selfCheckTrigger = useRef(null)
      const selfCheckPopover = useRef(null)
      const detailsPopover = useRef(null)
      const detailsOrigin = useRef(null)
      const hoverTimer = useRef(null)
      const pendingFocus = useRef(null)
      const pinned = useRef(false)
      const list = useRef(null)
      const working = busy !== ''
      // Host-reported projection state (read-only). The panel must always stay
      // usable; a capability limitation is explained inline instead of asking
      // the user to restart DSH to load a selector patch that no longer exists.
      const visibilityFilter = view?.visibilityFilter

      const refreshDisplay = useCallback(async () => {
        try {
          const payload = await call('display-models')
          setCatalog(payload)
          setCatalogError('')
        } catch (err) {
          setCatalogError(err.message)
        }
      }, [])

      const refresh = useCallback(async () => {
        const payload = await call('view')
        setView(payload.view)
        return payload.view
      }, [])

      useEffect(() => {
        void refresh().catch((err) => setError(err.message))
        void refreshDisplay()
      }, [refresh, refreshDisplay])

      // The controller owns the clock and upstream network requests. An open,
      // idle panel only checks a local timestamp, never re-runs the schedule.
      const editingModel = Boolean(reviewDrafts.size || reviewState.editing || reviewState.manual || pausedEditor)
      const checkOptions = {
        disabled: working || !view || editingModel,
        title: editingModel ? '请先在模型管理完成或放弃编辑。' : undefined,
      }
      const watchSchedule = view?.schedule?.enabled === true && !working && !drafts.size && !editingModel
      const scheduledAt = view?.metadata?.lastScheduledAt
      useEffect(() => {
        if (!watchSchedule) return
        let disposed = false
        let loading = false
        const observe = async () => {
          if (loading || running.current || globalThis.document?.hidden) return
          loading = true
          try {
            const { at } = await call('scheduled-at')
            if (disposed || running.current || !at || at === scheduledAt) return
            const [latest, display] = await Promise.all([call('view'), call('display-models')])
            if (disposed || running.current || latest.view?.metadata?.lastScheduledAt !== at) return
            setView(latest.view)
            setCatalog(display)
            setCatalogError('')
            setReport(undefined)
            setUpstreamError('')
          } catch {
            // A transient local read failure can wait until the next interval.
          } finally { loading = false }
        }
        const timer = setInterval(observe, 30_000)
        window.addEventListener('focus', observe)
        return () => {
          disposed = true
          clearInterval(timer)
          window.removeEventListener('focus', observe)
        }
      }, [watchSchedule, scheduledAt])

      const act = async (label, run, onError) => {
        if (working || running.current) return undefined
        running.current = true
        setBusy(label)
        setReport(null)
        setUpstreamError('')
        setError('')
        setMessage('')
        try {
          const payload = await run()
          const freshView = payload?.view ?? (label !== 'probe' ? await refresh() : undefined)
          if (payload?.view) setView(payload.view)
          if (['check', 'apply-upstream', 'adopt', 'retire-adoption', 'override', 'override-revert', 'review-save', 'metadata-revert', 'apply'].includes(label)) await refreshDisplay()
          if (label === 'apply-upstream') {
            if (!payload?.sync) throw new Error('没有收到应用结果，请查看同步历史后再决定是否重试。')
            const result = applicationReport(payload.sync, freshView)
            setReport(result)
            setMessage(result.title)
          }
          if (label === 'check' && payload?.sync !== undefined) {
            const incomplete = new Map((payload.sync.incomplete ?? []).map(({ provider, reason }) => [provider, reason]))
            const results = Array.isArray(payload.results) ? [...payload.results] : []
            for (const provider of incomplete.keys()) {
              if (!results.some((row) => row.provider === provider)) results.push({ provider, status: 'error' })
            }
            const failed = results.filter((row) => row.status !== 'ok' || row.complete === false || incomplete.has(row.provider))
            const outcome = failed.length === 0 ? '检查完成' : failed.length === results.length ? '检查未全部完成' : '部分检查完成'
            const details = failed.map((row) => {
              const name = nameOf(view?.providers?.find(({ provider }) => provider === row.provider) ?? row)
              const reason = incomplete.get(row.provider) ?? (row.status === 'no-endpoint' ? '没有目录端点' : row.status === 'ok' ? '目录未读全' : '目录检查失败')
              return `${name}（${reason}）`
            })
            const pending = freshView?.review?.pendingCount
            setReport({ title: [outcome, details.length ? details.length + ' 个供应商未完成' : '',
              pending == null ? '' : pending + ' 项待处理', '未改动模型配置'].filter(Boolean).join(' · '),
              lines: details, warning: details.length > 0 })
            setMessage([outcome, pending == null ? '' : '模型管理中有 ' + pending + ' 项待处理', details.join('、'), '未更改模型配置和对话显示选择。'].filter(Boolean).join(' · '))
          }
          return payload
        } catch (err) {
          setError(err.message)
          if (label === 'check' || label === 'apply-upstream' || label === 'schedule') setUpstreamError(err.message)
          onError?.(err.message)
          return undefined
        } finally {
          running.current = false
          setBusy('')
        }
      }

      const positionSelfCheck = () => positionPopover(selfCheckPopover.current, selfCheckTrigger.current)
      const positionDetails = () => positionPopover(detailsPopover.current, detailsOrigin.current)
      useEffect(() => {
        const reposition = () => {
          positionSelfCheck()
          positionDetails()
        }
        // Settings also listens for Escape on the document. Close the open
        // popover first so dismissing it keeps the current settings section.
        const dismissPopover = (event) => {
          if (event.key !== 'Escape') return
          const panel = [detailsPopover.current, selfCheckPopover.current].find((node) => node?.matches(':popover-open'))
          if (!panel) return
          event.preventDefault()
          event.stopPropagation()
          panel.hidePopover()
        }
        window.addEventListener?.('resize', reposition)
        window.addEventListener?.('keydown', dismissPopover, true)
        return () => {
          window.removeEventListener?.('resize', reposition)
          window.removeEventListener?.('keydown', dismissPopover, true)
          clearTimeout(hoverTimer.current)
          clearTimeout(pendingFocus.current)
        }
      }, [])
      useEffect(() => { positionDetails() }, [details, view, error])

      const toggleSelfCheck = () => {
        selfCheckPopover.current?.togglePopover({ source: selfCheckTrigger.current })
        positionSelfCheck()
      }

      const runSelfCheck = async () => {
        const result = await act('selfcheck', () => call('selfcheck', {}))
        if (result && selfCheckTrigger.current) {
          selfCheckPopover.current?.showPopover({ source: selfCheckTrigger.current })
          positionSelfCheck()
        }
      }

      const cancelHoverClose = () => clearTimeout(hoverTimer.current)
      const closeDetails = () => {
        cancelHoverClose()
        detailsPopover.current?.hidePopover()
      }
      const queueHoverClose = () => {
        cancelHoverClose()
        if (!pinned.current) hoverTimer.current = setTimeout(closeDetails, 180)
      }
      const openDetails = (event, kind, provider, pin = true) => {
        const source = event?.currentTarget
        if (!source || (!pin && pinned.current)) return
        cancelHoverClose()
        const panel = detailsPopover.current
        if (pin && pinned.current && detailsOrigin.current === source && panel?.matches(':popover-open')) {
          closeDetails()
          return
        }
        detailsOrigin.current = source
        pinned.current = pin
        setConfirmingRevoke(false)
        setDetails({ kind, provider })
        selfCheckPopover.current?.hidePopover()
        panel?.showPopover({ source })
        positionDetails()
      }

      const routes = modelRoutes(view, catalog, drafts)
      const search = query.trim().toLowerCase()
      const filtered = routes.map((row) => ({
        row,
        models: row.models.filter((model) => (
          (search === '' || `${nameOf(row)} ${row.provider} ${model.name ?? ''} ${model.id} ${vendorOf(model.id)}`.toLowerCase().includes(search))
          && (filter === 'all' || model.baseline === (filter === 'yes'))
        )).sort((a, b) => collator.compare(a.name || a.id, b.name || b.id)),
      })).filter(({ row, models }) => models.length > 0 || row.unavailable)

      const onToggle = (provider, entries, visible) => {
        if (working) return
        setMessage('')
        setError('')
        setDrafts((current) => {
          const next = new Map(current)
          for (const { id, baseline } of entries) {
            const key = JSON.stringify([provider, id])
            if (visible === baseline) next.delete(key)
            else next.set(key, { provider, id, visible })
          }
          return next
        })
      }

      const saveModels = async () => {
        if (working || running.current || !drafts.size) return
        running.current = true
        setBusy('save')
        setError('')
        setMessage('')
        // Re-evaluate against the full, unfiltered registry. Another tab may
        // have removed a temporary entry or already applied a visibility change.
        const pending = new Map()
        const failures = []
        let matched = 0
        let saved = 0
        try {
          for (const row of routes) {
            const changes = []
            for (const { id, change } of row.models) {
              const key = JSON.stringify([row.provider, id])
              if (drafts.has(key)) matched++
              if (change) changes.push(drafts.get(key))
            }
            if (!changes.length) continue
            try {
              const result = await call('visibility', { changes })
              saved += changes.length
              setCatalog((current) => ({ ...current, hidden: result.hidden }))
            } catch (err) {
              for (const change of changes) pending.set(JSON.stringify([change.provider, change.id]), change)
              failures.push(`${nameOf(row)}：${err.message}`)
            }
          }
          if (matched < drafts.size) failures.push(`${drafts.size - matched} 项已不在当前模型清单中，未保存。`)
          // A failed batch may reference a model that has just disappeared.
          // Refresh membership before a retry, even when no write succeeded.
          if (saved > 0) await Promise.all([refresh(), refreshDisplay()])
          else if (pending.size) await refreshDisplay()
        } catch (err) {
          failures.push(`刷新清单失败：${err.message}`)
        } finally {
          setDrafts(pending)
          const result = saved > 0 ? `已保存 ${saved} 项对话显示选择。` : ''
          if (failures.length) setError(result + failures.join('；'))
          else setMessage(result)
          running.current = false
          setBusy('')
        }
      }

      const reset = () => {
        setDrafts(new Map())
        setError('')
        setMessage('')
      }

      const bili = view?.bili
      const outboundEnabled = view?.outbound?.enabled ?? bili?.enabled ?? true
      const routeLabels = { proxy: '系统代理', direct: '直连', bili: 'bili 转发', delegated: '外部传输', blocked: '传输失败' }
      const transportNote = !outboundEnabled ? '已关闭' : view?.outbound?.last
        ? '上次聊天出口 · ' + (routeLabels[view.outbound.last.kind] ?? '未知') + (view.outbound.last.reason ? ' · ' + view.outbound.last.reason : '')
        : '按请求读取系统代理'
      const canRevoke = Number(bili?.recorded ?? bili?.written) > 0 || bili?.status === 'applied-unverified'
      const biliLabel = !bili ? '读取中…' : BILI_LABEL[bili.status]
        ?? (outboundEnabled ? '已开启 · 检测到系统代理时应用' : BILI_LABEL.disabled)
      const schedule = view?.schedule ?? { enabled: false, hour: 9 }
      const selfCheck = view?.selfCheck
      const summary = view === null ? t('summary.loading') : !view.lastCheckAt ? t('summary.never')
        : t('summary.last', { time: formatTime(view.lastCheckAt), count: view.providers?.length ?? 0 })
      const diagnostic = view?.providers?.find((row) => row.provider === details?.provider)
      const pendingCount = view?.review?.pendingCount ?? view?.metadata?.pendingCount ?? 0
      // Status messages must not disappear behind the pending counter: a check
      // result ("incomplete: provider X") is exactly when the user needs it.
      const footerNotice = error || catalogError || message
      const footerPending = drafts.size > 0 ? t('footer.pending', { count: drafts.size }) : ''
      const footerText = [footerNotice, footerPending]
        .filter(Boolean).join(' · ') || t('footer.idle')
      const filterStatus = visibilityFilter === undefined ? ''
        : visibilityFilter.installed === true ? t('filter.active')
          : t('filter.inactive', { reason: visibilityFilter.text ?? visibilityFilter.reason ?? t('filter.reason.unknown') })

      const infoPairs = (pairs) => h('dl', { key: 'facts' }, pairs.map(([label, value]) => h('div', { key: label },
        h('dt', null, label), h('dd', null, value))))
      const updateSchedule = (next) => act('schedule', () => call('settings', { schedule: { ...schedule, ...next } }))
      const detailsTitle = details?.kind === 'network' ? '网络出口详情'
        : details?.kind === 'provider' ? '维护与诊断' : '连接与检查设置'
      const detailContents = details?.kind === 'network'
        ? [
            h('p', { key: 'transport' }, '支持的 HTTP/SSE 聊天和模型目录会按请求选择出口。切换节点后，新连接由代理决定路由。'),
            view?.proxy ? h('p', { key: 'endpoint' }, '系统 HTTPS 入口 · ' + (view.proxy.url ?? (view.proxy.reason ? '策略不可用 · ' + view.proxy.reason : '直连'))) : null,
            h('p', { key: 'limits' }, 'WebSocket、Bedrock、独立进程及自管传输由宿主处理。仅配置 PAC 或 SOCKS 而无法确定 HTTP 出口时，受管公网请求会报错。'),
            bili?.found || bili?.candidate ? h('p', { key: 'origin' }, `bili 车道 · ${bili?.found ? bili.origin : bili?.candidate ? '尚未确认就绪' : '未连接'}`) : null,
            infoPairs((bili?.rows ?? []).map((entry) => [entry.host,
              `${entry.proxy ?? '直连'}${entry.proxy && entry.owned === false ? '（现有声明）' : ''}`])),
            bili?.warning ? h('p', { key: 'warning', className: 'warn' }, bili.warning) : null,
            bili?.found || bili?.candidate || canRevoke ? h('p', { key: 'status' }, biliLabel) : null,
          ]
        : details?.kind === 'provider' && diagnostic
          ? [
              h('p', { key: 'name' }, nameOf(diagnostic)),
              infoPairs([
                ['供应商', diagnostic.provider],
                ['地址', diagnostic.baseURL ?? '适配器默认'],
                ['协议', PROTOCOL_LABEL[diagnostic.api] ?? diagnostic.api ?? '按目录'],
                ['模型清单', diagnostic.explicitModels ? '已指定清单' : '继承内置目录'],
                ['最近检查', formatTime(diagnostic.check?.at) || '尚未检查'],
              ]),
              diagnostic.check?.error ? h('p', { key: 'error', className: 'warn' }, diagnostic.check.error) : null,
              diagnostic.catalogManaged ? h('p', { key: 'managed' }, '模型由账号目录提供，可在这里勾选要显示的模型。') : null,
              diagnostic.check?.status === 'no-endpoint' && !diagnostic.catalogManaged
                ? h('p', { key: 'endpoint' }, '当前路由没有可用于检查的目录地址。') : null,
              diagnostic.check?.complete === false ? h('p', { key: 'partial', className: 'warn' }, '上游目录仅部分读到，当前显示已读取的模型。') : null,
              diagnostic.check?.gone?.length ? h('p', { key: 'gone' }, `上游本次未列出：${diagnostic.check.gone.join('、')}`) : null,
              diagnostic.check?.upstreamChanged?.length ? h('p', { key: 'changed' }, `上游资料有变化：${diagnostic.check.upstreamChanged.join('、')}`) : null,
              (diagnostic.ignored ?? []).length ? h('div', { key: 'ignored' },
                h('p', null, `已忽略：${diagnostic.ignored.join('、')}`),
                button('清除忽略名单', () => act('unignore', () => call('unignore', { provider: diagnostic.provider })), { disabled: working })) : null,
              h('div', { key: 'gateway', className: 'actions' },
                diagnostic.routedThroughGateway
                  ? button('停止转发', () => act('gateway-unroute', () => call('gateway-unroute', { provider: diagnostic.provider })), { disabled: working })
                  : button('交给网关', () => act('gateway-route', () => call('gateway-route', { provider: diagnostic.provider })), { disabled: working || !diagnostic.baseURL }),
                button('检查此供应商', () => act('check', () => call('check', { provider: diagnostic.provider })), checkOptions)),
            ]
          : [
              h('section', { key: 'schedule' }, h('p', null, h('label', null,
                h('input', {
                  type: 'checkbox', checked: schedule.enabled === true, disabled: working || !view,
                  onChange: (event) => updateSchedule({ enabled: event.target.checked }),
                }), ' 定时检查并应用上游更新（保留人工设置）')),
              h('p', null, h('label', null, '每天 ',
                h('select', {
                  value: schedule.hour ?? 9, disabled: working || !schedule.enabled,
                  onChange: (event) => {
                    const hour = Number(event.target.value)
                    if (Number.isInteger(hour) && hour >= 0 && hour < 24) return updateSchedule({ hour })
                  },
                }, Array.from({ length: 24 }, (_, hour) => h('option', { value: hour, key: hour },
                  `${String(hour).padStart(2, '0')}:00`))), ' 检查上游目录'))),
              h('section', { key: 'proxy' },
                h('h3', null, '代理同步'),
                h('p', null, bili?.configPath),
                h('div', { className: 'actions' },
                  button('立即同步', () => act('bili', () => call('bili', {})), { disabled: working }),
                  button(confirmingRevoke ? '确认撤销' : '撤销插件的声明', () => {
                    if (!confirmingRevoke) return setConfirmingRevoke(true)
                    setConfirmingRevoke(false)
                    return act('bili', () => call('bili-revoke', {}))
                  }, { disabled: working || !canRevoke }))),
              (view?.legacy ?? []).length ? h('p', { key: 'legacy' }, `待核对的旧版路由：${view.legacy.map((row) => row.provider).join('、')}`) : null,
              (view?.foreign ?? []).length ? h('p', { key: 'foreign' }, `待核对的供应商键：${view.foreign.join('、')}`) : null,
              (view?.problems ?? []).map(({ provider, reason }, index) => h('p', { key: index, className: 'warn' }, `${provider}：${reason}`)),
            ]

      const switchTab = (next) => {
        if (next !== 'manage') {
          closeDetails()
          selfCheckPopover.current?.hidePopover()
          pinned.current = false
          detailsOrigin.current = null
          setDetails(null)
        }
        setTab(next)
      }
      const onTabKey = (event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        const pages = ['manage', 'metadata', 'history']
        const next = event.key === 'Home' ? pages[0] : event.key === 'End' ? pages.at(-1)
          : pages[(pages.indexOf(tab) + (event.key === 'ArrowLeft' ? 2 : 1)) % pages.length]
        if (next !== tab && next === 'history' && historyState.jump) setHistoryState({})
        switchTab(next)
        clearTimeout(pendingFocus.current)
        pendingFocus.current = globalThis.setTimeout?.(() => {
          globalThis.document?.getElementById(`dsh-ms-tab-${next}`)?.focus()
        }, 0)
      }

      return h('div', { className: 'dsh-ms' },
        h('style', null, CSS),
        h('header', { className: 'head' },
          h('div', { className: 'panel-nav' },
          h('h2', null, t('title')),
          h('div', { className: 'tabs', role: 'tablist', 'aria-label': t('tabs.aria') },
            h('button', {
              id: 'dsh-ms-tab-manage', type: 'button', role: 'tab',
              className: `tab ${tab === 'manage' ? 'active' : ''}`,
              'aria-selected': tab === 'manage',
              'aria-controls': 'dsh-ms-panel-manage',
              tabIndex: tab === 'manage' ? 0 : -1,
              onClick: () => setTab('manage'), onKeyDown: onTabKey,
            }, t('tab.manage')),
            h('button', {
              id: 'dsh-ms-tab-metadata', type: 'button', role: 'tab',
              className: `tab ${tab === 'metadata' ? 'active' : ''}`,
              'aria-selected': tab === 'metadata',
              'aria-controls': 'dsh-ms-panel-metadata',
              tabIndex: tab === 'metadata' ? 0 : -1,
              onClick: () => switchTab('metadata'), onKeyDown: onTabKey,
            }, t('tab.metadata'), pendingCount > 0
              ? h('span', { className: 'tab-count' }, String(pendingCount))
              : null),
            h('button', { id: 'dsh-ms-tab-history', type: 'button', role: 'tab', className: 'tab',
              'aria-selected': tab === 'history', tabIndex: tab === 'history' ? 0 : -1,
              'aria-controls': 'dsh-ms-panel-history',
              onClick: () => { if (historyState.jump) setHistoryState({}); switchTab('history') }, onKeyDown: onTabKey,
            }, t('tab.history')))),
          tab === 'manage' ? h(React.Fragment, null,
          h('p', { className: 'intro', title: t('intro') }, t('intro')),
          visibilityFilter === undefined || visibilityFilter.installed === true ? null : h('p', {
            className: 'filter-status warn', role: 'status', title: filterStatus,
          }, filterStatus),
          h('section', { className: 'proxy', 'aria-label': t('proxy.aria') },
            h('div', { className: 'clip' },
              h('strong', { id: 'dsh-ms-proxy-label', className: 'clip', title: t('proxy.title') }, t('proxy.title')),
              h('small', { id: 'dsh-ms-proxy-note', className: 'clip', title: transportNote }, transportNote, bili?.candidate && !bili?.found ? ` · ${biliLabel}` : null)),
            h('div', { className: 'actions' },
              link(t('proxy.details'), (event) => openDetails(event, 'network'), {
                'aria-controls': 'dsh-ms-details', 'aria-expanded': details?.kind === 'network',
                onPointerEnter: (event) => { if (event.pointerType === 'mouse') openDetails(event, 'network', undefined, false) },
                onPointerLeave: queueHoverClose,
                onFocus: (event) => { if (event.currentTarget.matches(':focus-visible')) openDetails(event, 'network', undefined, false) },
                onBlur: queueHoverClose,
              }),
              h('button', {
                type: 'button', className: 'switch', role: 'switch', 'aria-checked': outboundEnabled,
                'aria-labelledby': 'dsh-ms-proxy-label', 'aria-describedby': 'dsh-ms-proxy-note',
                disabled: working || !view, onClick: () => act('settings', () => call('settings', { outbound: { enabled: !outboundEnabled } })),
              }, h('span', { 'aria-hidden': true })))),
          h('div', { className: 'toolbar' },
            h('p', { className: 'summary', title: summary }, summary),
            h('div', { className: 'actions' },
              button(t('toolbar.connect'), (event) => openDetails(event, 'settings'), {
                id: 'dsh-ms-connection-trigger', 'aria-controls': 'dsh-ms-details', 'aria-expanded': details?.kind === 'settings',
              }),
              button(t('toolbar.selfcheck'), toggleSelfCheck, {
                id: 'dsh-ms-check-trigger', ref: selfCheckTrigger, 'aria-controls': 'dsh-ms-selfcheck', 'aria-expanded': false,
              }),
              button(busy === 'selfcheck' ? t('toolbar.selfcheckBusy') : t('toolbar.selfcheckRun'), runSelfCheck, { disabled: working }),
              button(busy === 'check' ? t('toolbar.checkBusy') : t('toolbar.check'), () => act('check', () => call('check', {})), { className: 'btn primary', ...checkOptions })))) : null),
        tab === 'manage' ? h('div', { className: 'pane', id: 'dsh-ms-panel-manage', role: 'tabpanel', 'aria-labelledby': 'dsh-ms-tab-manage' },
          h('div', { className: 'filter-bar' },
            h('label', { className: 'search' }, h('input', {
              type: 'search', value: query,
              placeholder: t('search.placeholder'), 'aria-label': t('search.placeholder'),
              onChange: (event) => {
                setQuery(event.target.value)
                setExpandedSearch(null)
                if (list.current) list.current.scrollTop = 0
              },
            })),
            h('div', { className: 'actions' }, FILTERS.map((id) => button(t(`filter.${id}`),
              () => setFilter(id), { key: id, className: 'filter', 'aria-pressed': filter === id })))),
          h('div', { className: 'list', ref: list, onScroll: () => { if (details?.kind === 'provider') closeDetails() } },
            filtered.length === 0 ? h('p', { className: 'notice' },
              view === null && !error ? t('list.loading') : t('list.empty'))
              : filtered.map(({ row, models }) => h(ProviderCard, {
                key: row.provider, row, models,
                expanded: search ? expandedSearch === null || expandedSearch === row.provider : expanded === row.provider,
                onExpand: () => search ? setExpandedSearch(expandedSearch === null || expandedSearch === row.provider ? '' : row.provider)
                  : setExpanded(expanded === row.provider ? null : row.provider),
                onToggle: (entries, value) => onToggle(row.provider, entries, value),
                selectionDisabled: working,
                onDetails: (event) => openDetails(event, 'provider', row.provider),
                detailsOpen: details?.kind === 'provider' && details.provider === row.provider,
              }))),
          h('footer', { className: 'foot' },
            h('span', { className: `summary ${error ? 'failed' : ''}`, role: error ? 'alert' : 'status', title: footerText }, footerText),
            h('div', { className: 'actions' },
              drafts.size > 0 ? link(t('footer.discard'), reset, { disabled: working }) : null,
              button(busy === 'save' ? t('footer.saveBusy') : t('footer.save'), saveModels, {
                className: 'btn primary', disabled: working || drafts.size === 0,
              })))) : tab === 'metadata' ? h('div', { id: 'dsh-ms-panel-metadata', className: 'review-tab-panel', role: 'tabpanel', 'aria-labelledby': 'dsh-ms-tab-metadata' }, h(MetadataTab, {
                view, working, busy, act, error, refresh, schedule, updateSchedule, report, clearReport: () => setReport(null), upstreamError,
                drafts: reviewDrafts, setDrafts: setReviewDrafts, state: reviewState, setState: setReviewState, clearError: () => { setError(''); setUpstreamError('') },
                resume: pausedEditor ? () => { setReviewState(pausedEditor); setPausedEditors(pausedEditors.slice(0, -1)) } : undefined,
                onHistory: (model) => { setHistoryState({ jump: { id: model.id }, provider: model.provider, query: model.id }); setTab('history') },
                onConnection: () => {
                  setTab('manage')
                  clearTimeout(pendingFocus.current)
                  pendingFocus.current = globalThis.setTimeout?.(() => globalThis.document?.getElementById('dsh-ms-connection-trigger')?.click(), 0)
                },
              })) : h('div', { id: 'dsh-ms-panel-history', className: 'review-tab-panel', role: 'tabpanel', 'aria-labelledby': 'dsh-ms-tab-history' }, h(HistoryTab, {
                view, working, state: historyState, setState: setHistoryState, onModel: (model) => {
                  const selected = reviewKey(model)
                  // A second history jump must not overwrite a paused manual entry.
                  const matches = (state) => !state.manual && state.selected === selected
                  if (reviewState.editing && matches(reviewState)) return setTab('metadata')
                  const paused = pausedEditors.find(matches)
                  const stack = pausedEditors.filter((entry) => entry !== paused)
                  if (reviewState.manual || reviewState.editing) stack.push(reviewState)
                  setPausedEditors(stack)
                  setReviewState(paused ?? { selected, detail: true, query: model.id })
                  setTab('metadata')
                },
              })),
        tab === 'manage' ? h(React.Fragment, null, h('div', {
          ref: selfCheckPopover, id: 'dsh-ms-selfcheck', className: 'check-popover', popover: 'auto',
          'aria-labelledby': 'dsh-ms-selfcheck-title',
          onToggle: (event) => {
            const open = event.currentTarget.matches(':popover-open')
            selfCheckTrigger.current?.setAttribute('aria-expanded', String(open))
            if (open) positionSelfCheck()
          },
        },
          h('div', { className: 'popover-head' },
            h('h3', { id: 'dsh-ms-selfcheck-title' }, '自检结果'),
            link('关闭', () => selfCheckPopover.current?.hidePopover())),
          selfCheck ? h(React.Fragment, null,
            infoPairs([
              ['检查结果', h('span', { className: selfCheck.ok ? 'ok' : 'warn' }, selfCheck.ok ? '通过' : '有待处理事项')],
              ['已配置供应商', `${view?.providers?.length ?? 0} 个`],
              ['系统代理', outboundEnabled ? '已开启' : '已关闭'],
              ['检查时间', formatTime(selfCheck.at)],
            ]),
            (selfCheck.failures ?? []).map(({ message }, index) => h('p', { key: `failure${index}`, className: 'warn' }, message)),
            (selfCheck.warnings ?? []).map(({ message }, index) => h('p', { key: `warning${index}` }, message)),
            h('details', null, h('summary', null, '技术详情'), h('pre', { style: { whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' } }, selfCheck.text)))
            : h('p', null, '还没有自检结果。')),
        h('div', {
          ref: detailsPopover, id: 'dsh-ms-details', className: 'detail-popover', popover: 'auto',
          'aria-labelledby': 'dsh-ms-details-title',
          onPointerEnter: cancelHoverClose, onPointerLeave: queueHoverClose,
          onToggle: (event) => {
            if (event.currentTarget.matches(':popover-open')) positionDetails()
            else {
              pinned.current = false
              setDetails(null)
            }
          },
        },
          h('div', { className: 'popover-head' },
            h('h3', { id: 'dsh-ms-details-title' }, detailsTitle),
            details?.kind === 'network' ? null : link('关闭', closeDetails)),
          detailContents,
          details?.kind !== 'network' && error ? h('p', { role: 'alert', className: 'warn' }, error) : null)) : null)
    }

    /* ═══════════════════════════ Client entry ═══════════════════════════ */

    function apply(ctx) {
      // Dictionaries first: every label below goes through `t()`, and a shell
      // without the locale domain keeps the built-in Chinese fallback.
      setupLocale(ctx)
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'model-sync',
        order: 30,
        locale: LOCALE_NS,
        label: () => t('section'),
      }, Panel))
    }

    const module = { name: 'dsh-model-sync-plugin', apply, inject: ['slots', 'locale'] }
    return module
  },
})
