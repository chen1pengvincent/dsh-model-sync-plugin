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
  id: 'dsh-model-sync',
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
      title: '模型管理',
      intro: '勾选要在对话下拉框中显示的模型，保存后生效。',
      'tab.manage': '模型管理',
      'tab.metadata': '待确认模型信息',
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
      'state.adoptTemporary': '临时接入…',
      'adopt.title': '临时接入模型',
      'adopt.protocol': '调用协议',
      'adopt.baseURL': '调用地址',
      'adopt.name': '显示名',
      'adopt.contextWindow': '上下文窗口',
      'adopt.maxTokens': '最大输出',
      'adopt.note': '将创建独立自定义供应商，写入前会发送最小请求探活；官方内置目录支持后插件会自动将其隐藏为兼容别名，可一键清理。',
      'adopt.confirm': '确认探活并接入',
      'adopt.cancel': '取消',
      'adopt.invalidLimits': '上下文窗口和最大输出必须是正整数。',
      'adopt.probing': '正在探活并接入模型…',
      'adoption.status': '临时接入和修正',
      'adopt.compatFrom': '兼容项继承自 {model}',
      'drift.prefix': '上游显示名已更新：',
      'drift.apply': '临时修正为 {name}',
      'adoption.superseded': '官方目录已支持，临时入口已隐藏为兼容别名',
      'adoption.active': '临时接入进行中',
      'adoption.retire': '清理临时接入',
      'adoption.overrideUndo': '撤销临时修正',
      'adoption.overrideLabel': '临时修正：{provider} / {model} / {field} = {value}',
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
      title: 'Model Manager',
      intro: 'Check the models to show in the chat model menu; changes apply when you save.',
      'tab.manage': 'Models',
      'tab.metadata': 'Pending metadata',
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
      'state.adoptTemporary': 'Adopt temporarily…',
      'adopt.title': 'Adopt model temporarily',
      'adopt.protocol': 'API protocol',
      'adopt.baseURL': 'Base URL',
      'adopt.name': 'Display name',
      'adopt.contextWindow': 'Context window',
      'adopt.maxTokens': 'Max output',
      'adopt.note': 'Creates a separate custom provider after a minimal live probe. Once the installed catalog supports the model officially, the plugin hides this alias and you can remove it with one click.',
      'adopt.confirm': 'Probe and adopt',
      'adopt.cancel': 'Cancel',
      'adopt.invalidLimits': 'Context window and maximum output must be positive integers.',
      'adopt.probing': 'Probing and connecting the model…',
      'adoption.status': 'Temporary adoptions and overrides',
      'adopt.compatFrom': 'Compat inherited from {model}',
      'drift.prefix': 'Upstream display name changed: ',
      'drift.apply': 'Temporarily set to {name}',
      'adoption.superseded': 'Officially supported now; temporary entry hidden as a compatibility alias',
      'adoption.active': 'Temporary adoption active',
      'adoption.retire': 'Remove temporary provider',
      'adoption.overrideUndo': 'Undo temporary override',
      'adoption.overrideLabel': 'Temporary override: {provider} / {model} / {field} = {value}',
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
      const timeoutMs = verb === 'check' ? 300_000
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
        height:100%; min-height:330px; display:grid; gap:8px;
        grid-template-rows:auto minmax(0,1fr); container-type:inline-size;
      }
      .dsh-ms *, .dsh-ms *::before, .dsh-ms *::after { box-sizing:border-box; }
      .dsh-ms h2, .dsh-ms h3, .dsh-ms p { margin:0; }
      .dsh-ms h2 { font-size:24px; line-height:32px; }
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
       * keep filters and footer visible. The form uses the browser's top layer. */
      .dsh-ms .pane { min-height:0; display:flex; flex-direction:column; gap:7px; }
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
      .dsh-ms .list { min-height:0; overflow:auto; scrollbar-gutter:stable; display:grid; gap:8px; align-content:start; padding:2px; }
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
      .dsh-ms .tabs { height:34px; display:flex; align-items:center; gap:18px; border-bottom:1px solid var(--ms-line); }
      .dsh-ms .tab { position:relative; height:34px; border:0; background:none; padding:0 2px; color:var(--ms-muted); font-size:13px; }
      .dsh-ms .tab[aria-selected=true] { color:var(--dsw-alias-label-primary,#18202b); font-weight:650; }
      .dsh-ms .tab[aria-selected=true]::after { content:''; position:absolute; left:0; right:0; bottom:-1px; height:2px; background:var(--ms-blue); border-radius:2px; }
      .dsh-ms .tab-count { display:inline-flex; align-items:center; justify-content:center; min-width:16px; height:16px; margin-inline-start:5px;
        padding:0 5px; border-radius:999px; background:var(--ms-blue); color:#fff; font-size:10px; font-weight:600; vertical-align:1px; }
      .dsh-ms .review-tab-panel { min-height:0; height:100%; }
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
      .dsh-ms .review-workspace { display:grid; grid-template-columns:minmax(245px,.82fr) minmax(0,1.55fr); grid-template-rows:minmax(0,1fr); min-height:0; border:1px solid var(--ms-line); border-radius:8px; overflow:hidden; background:var(--ms-panel); }
      .dsh-ms .review-sidebar, .dsh-ms .review-detail { min-height:0; min-width:0; display:grid; }
      .dsh-ms .review-sidebar { grid-template-rows:auto minmax(0,1fr); border-inline-end:1px solid var(--ms-line); }
      .dsh-ms .review-sidebar > h4 { font-size:11px; margin:0; padding:8px 9px; border-bottom:1px solid var(--ms-line); background:var(--ms-soft); }
      .dsh-ms .review-detail { grid-template:"body" minmax(0,1fr) "save" auto / minmax(0,1fr); }
      .dsh-ms .review-list, .dsh-ms .review-detail-body, .dsh-ms .review-history-list { min-height:0; overflow:auto; overscroll-behavior:contain; }
      .dsh-ms .review-list, .dsh-ms .review-history-list { scrollbar-gutter:stable; }
      .dsh-ms .review-list { padding:4px; }
      .dsh-ms .review-model { width:100%; height:61px; display:grid; grid-template-rows:16px 12px 19px; gap:1px; padding:4px 7px; margin:0 0 2px; overflow:hidden; text-align:start; color:inherit; border:1px solid transparent; border-radius:6px; background:none; }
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
      .dsh-ms .review-detail .review-savebar { grid-area:save; padding:3px 8px; border-top:1px solid var(--ms-line); background:var(--ms-soft); }
      .dsh-ms .review-field-grid { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); align-items:start; gap:7px; overflow-wrap:anywhere; }
      .dsh-ms .review-field { display:grid; align-content:start; gap:2px; min-width:0; }
      .dsh-ms .review-field > label { font-size:12px; line-height:16px; }
      .dsh-ms .review-field small { color:var(--ms-muted); }
      .dsh-ms .review-field input[type=number] { display:block; width:100%; height:23px; margin-top:2px; padding-block:2px; }
      .dsh-ms .review-field-section { padding-block-start:4px; border-top:1px solid var(--ms-line); }
      .dsh-ms .review-choice-field { border-top:1px solid var(--ms-line); padding-top:3px; }
      .dsh-ms .review-field-caption, .dsh-ms .review-choice-context { display:flex; flex-wrap:wrap; align-items:baseline; gap:0 7px; }
      .dsh-ms .review-choice-field .review-options { gap:2px; }
      .dsh-ms .review-option { display:inline-flex; align-items:center; gap:2px; padding:0 2px; border:1px solid var(--ms-line); border-radius:5px; font-size:11px; line-height:16px; white-space:nowrap; }
      .dsh-ms .review-option:has(input:checked) { background:var(--ms-card-head); }
      .dsh-ms .review-option input { width:11px; height:11px; margin:0; accent-color:var(--ms-blue); }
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
      @container (max-width:510px) {
        .dsh-ms .review-help { position:static; }
        .dsh-ms .review-help-content { inset-inline:0 auto; }
        .dsh-ms .review-workspace { grid-template-columns:minmax(0,1fr); }
        .dsh-ms .review-workspace:not([data-detail]) .review-detail, .dsh-ms .review-workspace[data-detail] .review-sidebar { display:none; }
        .dsh-ms .review-detail { grid-template:"back" auto "body" minmax(0,1fr) "save" auto / minmax(0,1fr); }
        .dsh-ms .review-back { display:block; grid-area:back; justify-self:start; margin:3px 6px 0; }
      }
      @container (max-width:440px) {
        .dsh-ms .review-field-filters { grid-template-columns:repeat(4,minmax(0,1fr)); }
        .dsh-ms .review-field-filters input { grid-column:1 / -1; }
      }
      @container (max-width:340px) {
        .dsh-ms .review-field-filters { grid-template-columns:repeat(2,minmax(0,1fr)); }
      }
      .dsh-ms .adopt-notice { min-width:0; padding:7px 9px; border:1px solid color-mix(in srgb,var(--ms-link) 26%,var(--ms-line)); border-radius:8px; background:color-mix(in srgb,var(--ms-link) 5%,var(--ms-panel)); font-size:11px; display:flex; flex-direction:column; gap:4px; }
      .dsh-ms .adopt-row, .dsh-ms .adopt-banner { display:flex; flex-wrap:wrap; align-items:center; gap:5px; justify-content:space-between; }
      .dsh-ms .adopt-row { flex:none; }
      .dsh-ms .adopt-row > span { min-width:0; overflow-wrap:anywhere; }
      .dsh-ms .adopt-banner { margin:0 0 5px; padding:5px 7px; border:1px solid color-mix(in srgb,var(--ms-warn) 24%,var(--ms-line)); border-radius:7px; background:color-mix(in srgb,var(--ms-warn) 6%,var(--ms-panel)); font-size:11px; }
      .dsh-ms .adopt-trigger { padding:0 5px; font-size:10px; line-height:16px; }
      .dsh-ms .adopt-dialog { position:fixed; inset:0; box-sizing:border-box; width:min(420px,calc(100vw - 24px)); max-height:calc(100dvh - 24px); overflow:auto;
        overscroll-behavior:contain; margin:auto; padding:11px 12px; border:1px solid var(--ms-line); border-radius:10px;
        background:var(--ms-panel); color:var(--dsw-alias-label-primary,inherit); overflow-wrap:anywhere; font-size:12px; }
      .dsh-ms .adopt-dialog::backdrop { background:var(--dsw-alias-bg-overlay,color-mix(in srgb,var(--ms-muted) 26%,transparent)); }
      .dsh-ms .adopt-dialog > * + * { margin-top:5px; }
      .dsh-ms .adopt-dialog h3 { margin:0; font-size:12px; }
      .dsh-ms .adopt-dialog label { display:flex; flex-wrap:wrap; align-items:center; justify-content:space-between; gap:4px 8px; }
      .dsh-ms .adopt-dialog input, .dsh-ms .adopt-dialog select { width:min(100%,12rem); min-width:0; height:26px; border:1px solid var(--ms-line); border-radius:6px; padding:0 6px; background:var(--ms-panel); color:inherit; font-size:12px; }
      .dsh-ms .adopt-dialog .actions { flex-wrap:wrap; }
      .dsh-ms .adopt-note { margin:0; color:var(--ms-muted); font-size:11px; line-height:16px; }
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
        .dsh-ms .summary:has(+ .actions) { display:none; }
        .dsh-ms .provider-head .route { display:none; }
        .dsh-ms .foot .actions { gap:3px; }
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

    function ModelRow({ route, entry, onToggle, onAdopt, selectionDisabled }) {
      const { id, name, checked, change, blocked, reason, metadata, adoption } = entry
      const state = change ? (checked ? t('state.pendingShow') : t('state.pendingHide'))
        : checked ? t('state.shown') : reason ? t('state.blocked') : t('state.hidden')
      const title = [name || id, reason, metadata?.description,
        metadata?.contextWindow ? t('tooltip.contextWindow', { count: metadata.contextWindow.toLocaleString(localeCode()) }) : '',
        metadata?.maxTokens ? t('tooltip.maxOutput', { count: metadata.maxTokens.toLocaleString(localeCode()) }) : '',
      ].filter(Boolean).join('\n')
      return h('label', { className: 'model', title, 'data-model': id },
        h('input', {
          type: 'checkbox', checked, disabled: blocked,
          'aria-label': t('row.showInChat', { provider: nameOf(route), model: name || id }),
          'aria-description': reason,
          onChange: (event) => onToggle(entry, event.target.checked),
        }),
        h('span', { className: 'name clip' }, name || id,
          name && name !== id ? h('small', { className: 'clip', title: id }, id) : null),
        adoption && onAdopt ? h('button', {
          type: 'button', className: 'btn adopt-trigger', disabled: selectionDisabled,
          onClick: (event) => { event?.preventDefault?.(); event?.stopPropagation?.(); onAdopt(route, id, adoption, event?.currentTarget) },
        }, t('state.adoptTemporary')) : null,
        h('span', { className: `badge ${change ? 'changed' : reason ? 'blocked' : ''}` }, state))
    }

    function VendorCard({ label, models, route, onToggle, onAdopt, selectionDisabled }) {
      const selectable = models.filter((model) => !model.blocked)
      const selected = selectable.filter(({ checked }) => checked).length
      return h('section', { className: 'vendor', 'data-vendor': label },
        label === undefined ? null : h('h3', null,
          selectable.length ? h('input', {
            ref: (node) => { if (node) node.indeterminate = selected > 0 && selected < selectable.length },
            type: 'checkbox', checked: selected === selectable.length,
            'aria-label': t('vendor.toggle', { label }),
            onChange: (event) => onToggle(selectable, event.target.checked),
          }) : null,
          h('span', { className: 'clip', title: label }, label),
          h('small', null, t('vendor.count', { count: models.length }))),
        models.map((entry) => h(ModelRow, {
          key: entry.id, route, entry, onAdopt, selectionDisabled, onToggle: (model, value) => onToggle([model], value),
        })))
    }

    function ProviderCard({ row, models, expanded, onExpand, onToggle, onDetails, detailsOpen, selectionDisabled, onAdopt, onOverride }) {
      const vendor = singleVendor(row, new Set(row.models.map(({ id }) => vendorOf(id))))
      const toSelect = row.models.filter((model) => !model.checked && !model.blocked)
      const toClear = row.models.filter((model) => model.checked && (!model.blocked || model.change))
      const filteredCandidates = models.length < row.models.length
        ? models.filter((model) => !model.checked && !model.blocked)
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
          (row.nameDrift ?? []).length > 0 ? h('div', { className: 'adopt-banner' },
            h('span', null, `${t('drift.prefix')}${row.nameDrift.map((item) => `${item.id} ${item.currentName} → ${item.upstreamName}`).join('；')}`),
            ...row.nameDrift.map((item) => button(t('drift.apply', { name: item.upstreamName }),
              () => onOverride?.(row.provider, item.id, 'name', item.upstreamName),
              { key: `drift-${item.id}`, disabled: selectionDisabled, className: 'btn' }))) : null,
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
                ? link(t('provider.selectFiltered', { count: filteredCandidates.length }), () => onToggle(filteredCandidates, true))
                : null),
            row.sync ? link(t('provider.details'), onDetails, { 'aria-expanded': detailsOpen, 'aria-controls': 'dsh-ms-details' }) : null),
          models.length === 0 ? h('p', { className: 'notice' }, t('provider.noMatch')) : h('div', { className: `groups ${vendor ? 'single' : 'mixed'}` },
            cards.filter(({ items }) => items.length > 0).map(({ key, label, items }) => h(VendorCard, {
              key, label, models: items, route: row, onToggle, onAdopt, selectionDisabled,
            })))) : null)
    }

    function modelRoutes(view, catalog, drafts, disabled) {
      const configured = new Map((view?.providers ?? []).map((row) => [row.provider, row]))
      const local = new Map((catalog?.groups ?? []).map((row) => [row.provider, row]))
      const hidden = new Set((catalog?.hidden ?? view?.hidden ?? []).map((pair) => JSON.stringify(pair)))
      return [...new Set([...configured.keys(), ...local.keys()])].map((provider) => {
        const sync = configured.get(provider)
        const group = local.get(provider)
        const names = new Map(sync?.modelNames ?? [])
        for (const { id, name } of group?.models ?? []) if (name) names.set(id, name)
        const additions = new Map((sync?.check?.added ?? []).map((model) => [model.id, model]))
        const upstream = new Map((sync?.check?.catalog ?? []).map((model) => [model.id, model]))
        const adoptionCandidates = new Map((sync?.adoptionCandidates ?? []).map((candidate) => [candidate.id, candidate]))
        const installed = new Set([...(sync?.eagerIds ?? []), ...(group?.models ?? []).map(({ id }) => id)])
        const ignored = new Set(sync?.ignored ?? [])
        const models = [...new Set([...installed, ...upstream.keys(), ...additions.keys()])].map((id) => {
          const key = JSON.stringify([provider, id])
          const isInstalled = installed.has(id)
          const baseline = isInstalled && !hidden.has(key)
          const metadata = additions.get(id) ?? upstream.get(id)
          let reason
          if (!isInstalled) {
            if (ignored.has(id)) reason = t('reason.ignored')
            else if (sync?.catalogManaged) reason = t('reason.catalogManaged')
            else if (sync?.hasModelOverrides) reason = t('reason.overrides')
            else if (sync?.check?.status !== 'ok' || !additions.has(id)) reason = t('reason.checkFirst')
            else reason = metadata?.blocked
          }
          return {
            id, name: names.get(id) ?? metadata?.name, installed: isInstalled, baseline,
            checked: drafts.get(key)?.visible ?? baseline, change: drafts.has(key),
            blocked: disabled || reason !== undefined, reason, metadata,
            adoption: !isInstalled ? adoptionCandidates.get(id) : undefined,
          }
        })
        return {
          provider, displayName: sync?.displayName ?? group?.name, baseURL: sync?.baseURL,
          unavailable: group?.unavailable, sync, models,
          nameDrift: sync?.nameDrift ?? [], adoptionCandidates: sync?.adoptionCandidates ?? [],
          adopted: sync?.adopted,
        }
      })
    }

    const REVIEW_FIELDS = {
      contextWindow: '上下文窗口', maxTokens: '最大输出', input: '输入模态', reasoningEfforts: '推理档位',
    }
    // DSH 0.3.0 only accepts text/image for a model's input modalities; the
    // old audio/video/pdf options could be saved and then silently never take
    // effect. Keep only the two modes the host understands.
    const INPUT_LABEL = { text: 'input.text', image: 'input.image' }
    const EFFORT_LEVELS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max']
    const REVIEW_LEVEL = { official: '官方', partial: '部分核实', unverified: '待核实' }
    const REVIEW_RANK = { unverified: 0, partial: 1, official: 2 }
    const REVIEW_ISSUE = { missing: '缺字段', conflict: '字段差异', route: '路由待确认', gateway: '网关未就绪', absent: '上游目录暂缺' }
    const REVIEW_ISSUE_HELP = {
      missing: '所需字段仍未确认；未知值保持空白，不猜测。',
      conflict: '当前配置、官方证据或已确认值之间存在差异。',
      route: '模型条目尚未满足当前路由的调用条件。',
      gateway: '该路由依赖网关，但当前网关未就绪。',
      absent: '本次上游目录或当前内置目录已不再列出该模型；现有配置保留，数值不再视为已确认。',
    }
    // `host` can also be a previously confirmed official-API value. Keep its
    // broader label instead of misattributing old ledger rows to the native catalog.
    const REVIEW_SOURCE = { official: '官方 API', 'models.dev': 'models.dev 精准匹配', user: '人工填写', host: '本机已确认' }
    const HISTORY_TYPE = { check: '检查更新', discovery: '目录发现', field: '字段变更', selection: '模型选择', decision: '人工处理', adoption: '临时接入', override: '临时修正' }
    const HISTORY_STATUS = { ok: '成功', error: '失败', 'no-endpoint': '跳过', adapter: 'DSH 内置目录' }
    const reviewKey = (model) => JSON.stringify([model.provider, model.id])

    function reviewFieldValue(field, value) {
      if (field === 'contextWindow' || field === 'maxTokens') return value === '' ? undefined : Number(value)
      return value
    }

    function sameReviewValue(left, right) {
      if (left === right) return true
      if (left == null || right == null || typeof left !== 'object' || typeof right !== 'object') return false
      const keys = Object.keys(left)
      return keys.length === Object.keys(right).length && keys.every((key) => Object.hasOwn(right, key) && left[key] === right[key])
    }

    function reviewValue(value) {
      if (value == null) return '未设置'
      if (Array.isArray(value)) return value.map((mode) => (INPUT_LABEL[mode] === undefined ? mode : t(INPUT_LABEL[mode]))).join('、')
      if (typeof value === 'object') return Object.keys(value).join('、')
      return typeof value === 'number' ? value.toLocaleString(localeCode()) : String(value)
    }

    function reviewSelect(label, value, onChange, options) {
      return h('select', { className: 'meta-select', 'aria-label': label, value, onChange: (event) => onChange(event.target.value) },
        options.map(([id, name]) => h('option', { key: id, value: id }, name)))
    }

    function ConfidenceHelp() {
      const [open, setOpen] = useState(false)
      return h('span', { className: 'review-help',
        onPointerEnter: (event) => { if (event.pointerType === 'mouse') setOpen(true) },
        onPointerLeave: (event) => { if (event.pointerType === 'mouse') setOpen(false) },
        onKeyDown: (event) => { if (event.key === 'Escape' && open) { event.stopPropagation(); setOpen(false) } },
      }, button('可信度与数据来源 ⓘ', (event) => setOpen(event.nativeEvent?.pointerType === 'mouse' || !open), {
        className: 'review-help-tag', 'aria-expanded': open, 'aria-controls': 'dsh-ms-confidence-rules',
        onFocus: (event) => { if (event.currentTarget.matches(':focus-visible')) setOpen(true) }, onBlur: () => setOpen(false),
      }), h('span', { id: 'dsh-ms-confidence-rules', role: 'tooltip', className: 'review-help-content', hidden: !open },
        h('span', null, h('b', null, '官方'), '三项关键字段均与当前路由的官方 API 证据匹配，且没有未解决的字段冲突。'),
        h('span', null, h('b', null, '部分核实'), '已有部分字段证据，但尚未达到三项关键字段均为官方 API 的标准。'),
        h('span', null, h('b', null, '待核实'), '缺少可核验的字段来源，或仍有字段冲突。'),
        h('small', null, '五层数据来源：1. 官方 API；2. DSH 内置目录；3. models.dev 精准匹配；4. models.dev 泛化（仅辅助展示，不自动补数值）；5. 人工填写。'),
        h('small', null, '五层是统一表达口径，实际自动写入仍受字段缺失、人工保护和本次官方检查是否成功等规则约束。关键字段包括上下文窗口、最大输出和输入模态；信息状态与路由可用状态分别判断。')))
    }

    function MetadataTab({ view, working, act, error, refresh, drafts, setDrafts, jump, onHistory, onConnection }) {
      const [mode, setMode] = useState(jump?.id ? 'all' : 'pending')
      const [query, setQuery] = useState(jump?.id ?? '')
      const [provider, setProvider] = useState(jump?.provider ?? 'all')
      const [level, setLevel] = useState('all')
      const [kind, setKind] = useState('all')
      const [sort, setSort] = useState('recent')
      const [selected, setSelected] = useState(jump?.id ? reviewKey(jump) : '')
      const [detail, setDetail] = useState(Boolean(jump?.id))
      const [confirmation, setConfirmation] = useState(null)
      const [notice, setNotice] = useState(null)
      const list = useRef(null)
      const body = useRef(null)
      const models = view?.review?.models ?? []
      const providers = [...new Map(models.map((row) => [row.provider, row.displayName || row.provider]))]
      const search = query.trim().toLowerCase()
      const rows = models.filter((row) => (mode !== 'pending' || kind === 'none' || row.pending) && (mode !== 'edited' || row.edited) &&
        (provider === 'all' || provider === row.provider) && (level === 'all' || level === row.level) &&
        (kind === 'all' || (kind === 'none' ? row.issues.length === 0 : row.issues.some((issue) => issue.kind === kind))) &&
        [row.id, row.name, row.provider, row.displayName].filter(Boolean).join(' ').toLowerCase().includes(search))
      const compare = {
        recent: () => 0, name: (a, b) => collator.compare(a.name, b.name),
        provider: (a, b) => collator.compare(a.displayName || a.provider, b.displayName || b.provider),
        low: (a, b) => REVIEW_RANK[a.level] - REVIEW_RANK[b.level], high: (a, b) => REVIEW_RANK[b.level] - REVIEW_RANK[a.level],
      }[sort]
      rows.sort((a, b) => compare(a, b) || b.updatedAt - a.updatedAt || collator.compare(reviewKey(a), reviewKey(b)))
      const model = models.find((row) => selected && reviewKey(row) === selected) ?? rows[0]
      const key = model && reviewKey(model)
      const draft = drafts.get(key) ?? {}
      const dirty = Object.keys(draft).length > 0
      const chosen = (field) => Object.hasOwn(draft, field) ? draft[field].value : model.fields[field]?.value
      const choose = (field, value, useCandidate = false) => {
        const next = { ...draft }
        if (!useCandidate && sameReviewValue(reviewFieldValue(field, value), model.fields[field]?.value)) delete next[field]
        else next[field] = { value, useCandidate, candidateSource: useCandidate ? model.fields[field].candidateSource : undefined }
        setDrafts((current) => {
          const result = new Map(current)
          if (Object.keys(next).length) result.set(key, next)
          else result.delete(key)
          return result
        })
        setNotice(null)
      }
      const resetDraft = () => setDrafts((current) => { const next = new Map(current); next.delete(key); return next })
      const changeFilter = (setter) => (value) => {
        setter(value); setSelected(''); setDetail(false); setConfirmation(null); setNotice(null)
        if (list.current) list.current.scrollTop = 0
        if (body.current) body.current.scrollTop = 0
      }
      const openModel = (row) => {
        setSelected(reviewKey(row)); setDetail(true); setConfirmation(null); setNotice(null)
        if (body.current) body.current.scrollTop = 0
      }
      const plan = (decision) => {
        const changes = decision ? undefined : Object.fromEntries(Object.entries(draft).map(([field, row]) => [field, {
          ...row, value: reviewFieldValue(field, row.value),
        }]))
        const before = Object.fromEntries(Object.entries(changes ?? {}).map(([name]) => [name, model.fields[name].observed ?? model.fields[name].value]))
        setSelected(key)
        setConfirmation({ before, officialDifference: model.issues.some(({ kind }) => kind === 'conflict'),
          request: { provider: model.provider, routeKey: model.routeKey, id: model.id, revision: model.revision,
            reviewRevision: model.reviewRevision, fingerprint: model.fingerprint, changes, decision } })
        if (body.current) body.current.scrollTop = 0
      }
      const submit = async () => {
        const { request, officialDifference } = confirmation
        const result = await act('review-save', () => call('review-save', request))
        setConfirmation(null)
        if (!result) { await refresh().catch(() => {}); return }
        if (!request.decision) resetDraft()
        setNotice(request.decision === 'ignore' ? (officialDifference ? '已记录本次处理，官方值差异仍待确认' : '已忽略本次提醒')
          : request.decision === 'keep' ? '已保留并锁定当前值' : '已保存模型信息')
      }
      const revert = async () => {
        if (!globalThis.confirm?.('撤销本模型的自动补全？已确认的手动配置会保留。')) return
        const result = await act('metadata-revert', () => call('metadata-revert', { provider: model.provider, id: model.id }))
        if (result) setNotice(result.notice ?? '已撤销自动补全')
      }

      const badge = (row) => h('span', {
        className: `meta-tag ${row.level === 'official' ? 'ok' : row.level === 'partial' ? 'blue' : 'warn'}`,
        title: `信息状态：${REVIEW_LEVEL[row.level]}。只描述资料证据，不代表路由一定可调用。`,
      }, REVIEW_LEVEL[row.level])
      const currentStatus = (row) => {
        const primary = row.issues[0]
        if (!primary) return { label: '正常', kind: 'normal', title: '当前无字段、路由、网关或目录问题' }
        const title = row.issues.map((issue) => {
          const label = REVIEW_ISSUE[issue.kind] ?? issue.kind
          const field = issue.field ? ` · ${REVIEW_FIELDS[issue.field]}` : ''
          return `${label}${field}：${issue.text ?? REVIEW_ISSUE_HELP[issue.kind] ?? '请查看详情'}`
        }).join('\n')
        return {
          label: `${REVIEW_ISSUE[primary.kind] ?? primary.kind}${row.issues.length > 1 ? ` ＋${row.issues.length - 1}` : ''}`,
          kind: primary.kind,
          title,
        }
      }
      const fieldEvidence = (name) => {
        const field = model.fields[name]
        const candidate = field.candidate !== undefined && (field.observed !== undefined ||
          !sameReviewValue(field.candidate, field.value) || field.candidateSource !== field.source || field.locked)
        const source = field.source ? REVIEW_SOURCE[field.source] : '尚未确认'
        return {
          source: h('span', null, Object.hasOwn(draft, name) ? '待保存' : field.locked ? `已锁定 · ${source}` : source),
          candidate: candidate ? h('div', { className: 'review-candidate' },
            h('span', null, REVIEW_SOURCE[field.candidateSource]), h('span', null, reviewValue(field.candidate)),
            link('使用候选值', () => choose(name, field.candidate, true), { disabled: working })) : null,
          observed: field.observed !== undefined ? h('div', null, `当前配置 · ${reviewValue(field.observed)}`) : null,
        }
      }
      const numberField = (name) => {
        const { source, candidate, observed } = fieldEvidence(name)
        return h('div', { className: 'review-field', key: name },
          h('label', null, h('strong', null, REVIEW_FIELDS[name]), h('small', null, ' tokens'),
            h('input', { type: 'number', min: 1, step: 1, 'aria-label': REVIEW_FIELDS[name], placeholder: '尚未确认', value: chosen(name) ?? '',
              onChange: (event) => choose(name, event.target.value), disabled: working })),
          h('div', { className: 'review-field-note' }, source, candidate, observed))
      }
      const choiceField = (name, options, context) => {
        const { source, candidate, observed } = fieldEvidence(name)
        return h('section', { className: 'review-field review-choice-field', 'aria-label': REVIEW_FIELDS[name] },
          h('div', { className: 'review-field-caption' }, h('h4', null, REVIEW_FIELDS[name]), h('span', { className: 'review-field-note' }, source)),
          h('div', { className: 'review-options' }, options),
          candidate ? h('div', { className: 'review-field-note' }, candidate) : null,
          observed || context ? h('div', { className: 'review-field-note review-choice-context' }, observed, context) : null)
      }
      const inputModes = () => {
        const selectedModes = chosen('input') ?? []
        const options = Object.entries(INPUT_LABEL).map(([id, name]) =>
          h('label', { key: id, className: 'review-option' }, h('input', { type: 'checkbox', checked: selectedModes.includes(id), disabled: working,
            onChange: (event) => choose('input', Object.keys(INPUT_LABEL).filter((item) => item === id ? event.target.checked : selectedModes.includes(item))),
          }), t(name)))
        const availability = selectedModes.length > 0 && reviewValue(selectedModes) !== reviewValue(model.inputAvailable)
          ? h('p', null, `当前对话可发送${(model.inputAvailable ?? []).length ? `：${reviewValue(model.inputAvailable)}` : '的模态尚未确认'}。`) : null
        return choiceField('input', options, availability)
      }
      const reasoning = () => {
        const previous = chosen('reasoningEfforts') ?? {}
        const options = EFFORT_LEVELS.map((id) =>
          h('label', { key: id, className: 'review-option' }, h('input', { type: 'checkbox', checked: Object.hasOwn(previous, id), disabled: working,
            onChange: (event) => {
              const next = { ...previous }
              if (event.target.checked) next[id] = model.fields.reasoningEfforts.value?.[id] ?? model.fields.reasoningEfforts.candidate?.[id] ?? id
              else delete next[id]
              choose('reasoningEfforts', next)
            },
          }), id))
        return choiceField('reasoningEfforts', options)
      }
      const issues = new Map()
      for (const { kind, field, text } of model?.issues ?? []) {
        const help = text ?? REVIEW_ISSUE_HELP[kind] ?? '请查看当前路由配置。'
        const key = JSON.stringify([kind, help])
        if (!issues.has(key)) issues.set(key, { label: REVIEW_ISSUE[kind] ?? kind, fields: [], help, detail: kind === 'conflict' ? text : help })
        if (field) issues.get(key).fields.push(REVIEW_FIELDS[field] ?? field)
      }
      const content = model ? h('div', { className: 'review-detail-body', ref: body },
        error ? h('p', { className: 'meta-banner', role: 'alert' }, error) : null,
        confirmation ? h(React.Fragment, null,
          h('h4', null, confirmation.request.decision === 'ignore' ? '忽略本次提醒' : confirmation.request.decision === 'keep' ? '保留当前配置' : '核对待保存配置'),
          h('p', { className: 'review-field-note' }, confirmation.request.decision ? '官方值与当前配置有差异时仍会提醒。' : '只更新当前供应商路由下这个模型的所选字段。'),
          ...Object.entries(confirmation.request.changes ?? {}).map(([name, change]) => h('section', { key: name, className: 'review-field-section' },
            h('h4', null, REVIEW_FIELDS[name]), change.useCandidate && sameReviewValue(confirmation.before[name], change.value)
              ? h('p', { className: 'review-field-note' }, `确认来源 · ${REVIEW_SOURCE[change.candidateSource]} · ${reviewValue(change.value)}`)
              : h('div', { className: 'review-field-grid' },
                h('div', null, h('small', null, '保存前'), h('p', null, reviewValue(confirmation.before[name]))),
                h('div', null, h('small', null, '保存后'), h('p', null, reviewValue(change.value),
                  change.useCandidate ? h('small', null, ` · ${REVIEW_SOURCE[change.candidateSource]}`) : null))))))
          : h(React.Fragment, null,
            notice ? h('p', { role: 'status', className: 'review-notice' }, notice, ' ', link('查看相关记录', () => onHistory(model))) : null,
            issues.size ? h('div', { className: 'meta-banner' }, [...issues].map(([key, { label, fields, help, detail }]) =>
              h('div', { key, title: help }, [label, fields.join('、'), detail].filter(Boolean).join(' · ')))) : null,
            model.canWrite ? null : h('p', { className: 'review-field-note' }, '此路由没有可写模型条目，可以保留草稿。'),
            h('div', { className: 'review-field-grid' }, ['contextWindow', 'maxTokens'].map(numberField)),
            inputModes(), reasoning(),
            h('div', { className: 'review-options review-detail-actions' },
              h('p', { className: 'review-field-note' }, model.protocol ? `调用协议 · ${model.protocol}` : '调用协议 · 继承当前路由'),
              model.keepable ? link('保留我的值', () => plan('keep'), { disabled: working }) : null,
              model.pending ? link('忽略本次', () => plan('ignore'), { disabled: working }) : null,
              model.canRevert ? link('撤销补全', revert, { disabled: working }) : null,
              model.issues.some((issue) => issue.kind === 'gateway') ? link('查看连接设置', onConnection) : null,
              link('查看相关记录', () => onHistory(model))))) : h('p', { className: 'notice' }, '筛选结果为空。')
      const footer = model && h('footer', { className: 'review-savebar' },
        h('span', { className: 'summary', role: 'status' }, confirmation ? '待确认' : dirty ? `${Object.keys(draft).length} 项${model.canWrite ? '待保存' : '草稿'}` : '无待保存变更'),
        h('div', { className: 'review-options' }, confirmation ? [button('返回配置', () => setConfirmation(null), { key: 'back', disabled: working }),
          button(confirmation.request.decision ? '确认处理' : '确认保存', submit, { key: 'confirm', className: 'btn primary', disabled: working })]
          : [button('放弃修改', resetDraft, { key: 'discard', disabled: working || !dirty }),
            button('预览并保存', () => plan(), { key: 'preview', className: 'btn primary', disabled: working || !dirty || !model.canWrite })]))

      return h('div', { className: 'review-page' },
        h('header', { className: 'review-intro' }, h('h3', null, '待确认模型信息'),
          h('div', null, h('span', null, '核对模型字段、来源和路由异常，再决定如何处理。'), h(ConfidenceHelp))),
        h('div', { className: 'review-filters review-field-filters' }, h('input', { type: 'search', value: query, placeholder: '搜索模型、ID 或供应商', 'aria-label': '搜索待确认模型', onChange: (event) => changeFilter(setQuery)(event.target.value) }),
          reviewSelect('筛选供应商', provider, changeFilter(setProvider), [['all','全部供应商'], ...providers]),
          reviewSelect('筛选可信度', level, changeFilter(setLevel), [['all','全部可信度'], ...Object.entries(REVIEW_LEVEL)]),
          reviewSelect('筛选当前状态', kind, changeFilter(setKind), [['all','全部状态'], ...Object.entries(REVIEW_ISSUE), ['none','正常（无当前问题）']]),
          reviewSelect('排序', sort, changeFilter(setSort), [['recent','最近更新'],['low','可信度从低到高'],['high','可信度从高到低'],['name','模型名称 A–Z'],['provider','供应商 A–Z']])),
        h('div', { className: 'review-savebar' }, h('div', { className: 'review-options' }, [['pending','待处理'],['all','全部模型信息'],['edited','我改过']].map(([id, label]) =>
          button(label, () => changeFilter(setMode)(id), { key: id, className: 'filter', 'aria-pressed': mode === id }))), h('span', { className: 'summary' }, `${rows.length} 个模型`)),
        h('div', { className: 'review-workspace', 'data-detail': detail || undefined },
          h('aside', { className: 'review-sidebar', 'aria-label': '模型列表' }, h('h4', null, '模型列表'),
            h('div', { className: 'review-list', ref: list }, rows.map((row) => {
              const status = currentStatus(row)
              const providerName = row.displayName || row.provider
              return h('button', {
                key: reviewKey(row), className: 'review-model', type: 'button',
                'aria-label': `${row.name}，当前状态：${status.label}，信息状态：${REVIEW_LEVEL[row.level]}`,
                'aria-pressed': key === reviewKey(row), onClick: () => openModel(row),
              },
                h('span', { className: 'review-model-top' },
                  h('strong', { title: row.name }, row.name),
                  h('span', { className: `review-current ${status.kind}`, title: status.title }, status.label)),
                h('code', { title: row.id }, row.id),
                h('span', { className: 'review-model-meta' },
                  h('span', { className: 'review-model-provider', title: providerName }, providerName),
                  h('span', { className: 'review-options review-model-badges' }, badge(row),
                    drafts.has(reviewKey(row)) ? h('span', { className: 'meta-tag blue' }, '草稿') : null)))
            }))),
          h('section', { className: 'review-detail', 'aria-label': '模型配置' },
            detail ? link('返回模型列表', () => setDetail(false), { className: 'link review-back' }) : null, content, footer)))
    }

    function HistoryTab({ view, jump, onModel }) {
      const [query, setQuery] = useState(jump?.id ?? '')
      const [provider, setProvider] = useState(jump?.provider ?? 'all')
      const [type, setType] = useState('all')
      const providers = [...new Map((view?.providers ?? []).map((row) => [row.provider, row.displayName || row.provider]))]
      const label = new Map(providers)
      const models = new Set((view?.review?.models ?? []).map(reviewKey))
      const search = query.trim().toLowerCase()
      const rows = (view?.review?.history ?? []).filter((row) => (provider === 'all' || provider === row.provider) &&
        (type === 'all' || type === row.type) && [row.title, row.provider, row.model].filter(Boolean).join(' ').toLowerCase().includes(search))
      return h('div', { className: 'review-page review-history' },
        h('header', { className: 'review-intro' }, h('h3', null, '同步历史'), h('p', null, '查看目录检查、字段变更和模型选择的结果。')),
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
            h('summary', null, h('span', null, formatTime(row.at)), h('span', { className: 'meta-tag' }, HISTORY_TYPE[row.type]),
              h('span', { className: 'meta-tag' }, label.get(row.provider) ?? row.provider), HISTORY_STATUS[row.status] ? h('span', { className: 'meta-tag' }, HISTORY_STATUS[row.status]) : null,
              h('strong', null, row.title)),
            h('div', null, row.model ? h('code', null, row.model) : null,
              row.field && (row.from !== undefined || row.to !== undefined) ? h('p', null, `${REVIEW_FIELDS[row.field] ?? row.field} · ${reviewValue(row.from)} → ${reviewValue(row.to)}`) : null,
              row.model && models.has(reviewKey(model)) ? link('查看模型信息', () => onModel(model)) : null))
        }) : h('p', { className: 'notice' }, '没有符合条件的同步记录。')))
    }

    function AdoptDialog({ target, act, onClose }) {
      const candidate = target.candidate ?? {}
      const [api, setApi] = useState(candidate.api ?? 'openai-completions')
      const [baseURL, setBaseURL] = useState(candidate.baseURL ?? '')
      const [name, setName] = useState(candidate.name ?? target.id)
      const [contextWindow, setContextWindow] = useState(String(candidate.contextWindow ?? 1000000))
      const [maxTokens, setMaxTokens] = useState(String(candidate.maxTokens ?? 384000))
      const [busy, setBusy] = useState(false)
      const [localError, setLocalError] = useState('')
      const dialogRef = useRef(null)
      const statusRef = useRef(null)
      const errorRef = useRef(null)
      const submitting = useRef(false)
      useEffect(() => {
        const dialog = dialogRef.current
        if (!dialog) return
        const hostWindow = dialog.ownerDocument.defaultView
        const fallback = dialog.closest('.dsh-ms')?.querySelector('#dsh-ms-tab-manage')
        dialog.showModal()
        // DSH's outer settings listens for Escape on the document. Let one
        // Escape dismiss only this layer. The browser handles modal focus and
        // background inertness; the cancel event covers native dismiss actions.
        const onKeyDown = (event) => {
          if (event.key !== 'Escape' || event.isComposing || !dialog.open) return
          event.preventDefault()
          event.stopPropagation()
          if (!event.repeat && !submitting.current) onClose()
        }
        hostWindow?.addEventListener('keydown', onKeyDown, true)
        return () => {
          hostWindow?.removeEventListener('keydown', onKeyDown, true)
          if (dialog.open) dialog.close()
          const origin = target.origin
          if (origin?.isConnected && !origin.disabled) origin.focus({ preventScroll: true })
          else if (fallback?.isConnected) fallback.focus({ preventScroll: true })
        }
      }, [target, onClose])
      useEffect(() => {
        // While every form control is disabled, keep focus inside the modal.
        // If the probe fails, reveal the error even in a scrolled dialog.
        if (busy) statusRef.current?.focus({ preventScroll: true })
        else if (localError) errorRef.current?.focus()
      }, [busy, localError])
      const submit = async () => {
        if (submitting.current) return
        const cw = Number(contextWindow)
        const mt = Number(maxTokens)
        if (!Number.isInteger(cw) || cw <= 0 || !Number.isInteger(mt) || mt <= 0) {
          setLocalError(t('adopt.invalidLimits'))
          return
        }
        submitting.current = true
        setBusy(true)
        setLocalError('')
        const payload = await act('adopt', () => call('adopt', {
          provider: target.provider, id: target.id, api, baseURL, name,
          contextWindow: cw, maxTokens: mt,
          ...(candidate.input === undefined ? {} : { input: candidate.input }),
          ...(candidate.reasoningEfforts === undefined ? {} : { reasoningEfforts: candidate.reasoningEfforts }),
        }), setLocalError)
        submitting.current = false
        setBusy(false)
        if (payload !== undefined) onClose()
      }
      return h('dialog', { ref: dialogRef, className: 'adopt-dialog', 'aria-label': t('adopt.title'), 'data-adopt': target.id,
        onCancel: (event) => { event.preventDefault(); if (!submitting.current) onClose() },
      },
        h('h3', null, `${t('adopt.title')} · ${target.id}`),
        h('p', { className: 'adopt-note' }, t('adopt.note')),
        h('label', null, t('adopt.protocol'),
          h('select', { value: api, disabled: busy, onChange: (event) => setApi(event.target.value) },
            ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'].map((value) =>
              h('option', { key: value, value }, PROTOCOL_LABEL[value] ?? value)))),
        h('label', null, t('adopt.baseURL'),
          h('input', { type: 'text', value: baseURL, disabled: busy, onChange: (event) => setBaseURL(event.target.value) })),
        h('label', null, t('adopt.name'),
          h('input', { type: 'text', value: name, disabled: busy, onChange: (event) => setName(event.target.value) })),
        h('label', null, t('adopt.contextWindow'),
          h('input', { type: 'number', min: 1, value: contextWindow, disabled: busy, onChange: (event) => setContextWindow(event.target.value) })),
        h('label', null, t('adopt.maxTokens'),
          h('input', { type: 'number', min: 1, value: maxTokens, disabled: busy, onChange: (event) => setMaxTokens(event.target.value) })),
        candidate.compatFrom ? h('p', { className: 'adopt-note' }, t('adopt.compatFrom', { model: candidate.compatFrom })) : null,
        busy ? h('p', { role: 'status', ref: statusRef, tabIndex: -1 }, t('adopt.probing')) : null,
        localError ? h('p', { className: 'warn', role: 'alert', ref: errorRef, tabIndex: -1 }, localError) : null,
        h('div', { className: 'actions' },
          button(t('adopt.confirm'), submit, { disabled: busy, className: 'btn primary' }),
          button(t('adopt.cancel'), onClose, { disabled: busy })))
    }

    function Panel(props) {
      const [view, setView] = useState(props?.view ?? null)
      const [catalog, setCatalog] = useState(null)
      const [catalogError, setCatalogError] = useState('')
      const [expanded, setExpanded] = useState(props?.expandedProvider ?? null)
      const [query, setQuery] = useState('')
      const [filter, setFilter] = useState('all')
      const [drafts, setDrafts] = useState(new Map())
      const [busy, setBusy] = useState('')
      const [error, setError] = useState('')
      const [message, setMessage] = useState('')
      const [details, setDetails] = useState(null)
      const [confirmingRevoke, setConfirmingRevoke] = useState(false)
      const [tab, setTab] = useState('manage')
      const [reviewDrafts, setReviewDrafts] = useState(() => new Map())
      const [reviewJump, setReviewJump] = useState(null)
      const [historyJump, setHistoryJump] = useState(null)
      const [adoptTarget, setAdoptTarget] = useState(null)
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

      const act = async (label, run, onError) => {
        if (working) return undefined
        setBusy(label)
        setError('')
        setMessage('')
        try {
          const payload = await run()
          if (payload?.view) setView(payload.view)
          else await refresh()
          if (label === 'check' || label === 'adopt' || label === 'retire-adoption' || label === 'override' || label === 'override-revert') await refreshDisplay()
          if (label === 'check' && payload?.sync !== undefined) {
            const counts = payload.sync?.fields ?? {}
            const updated = payload.sync?.updated ?? counts.updated ?? 0
            const promoted = counts.promoted ?? 0
            const adopted = counts.adopted ?? 0
            const incomplete = new Map((payload.sync.incomplete ?? []).map(({ provider, reason }) => [provider, reason]))
            const results = Array.isArray(payload.results) ? payload.results : []
            const failed = results.filter((row) => row.status !== 'ok' || row.complete === false || incomplete.has(row.provider))
            const outcome = failed.length === 0 ? '检查完成' : failed.length === results.length ? '检查未全部完成' : '部分检查完成'
            const details = failed.map((row) => {
              const name = nameOf(view?.providers?.find(({ provider }) => provider === row.provider) ?? row)
              const reason = incomplete.get(row.provider) ?? (row.status === 'no-endpoint' ? '没有目录端点' : row.status === 'ok' ? '目录未读全' : '目录检查失败')
              return `${name}（${reason}）`
            })
            const progress = `更新 ${updated} 个字段，确认 ${promoted} 项来源，采纳 ${adopted} 项当前配置`
            setMessage(`${outcome}：${progress}。${details.length ? `未完成：${details.join('、')}。` : ''}对话显示选择不变。`)
          }
          return payload
        } catch (err) {
          setError(err.message)
          onError?.(err.message)
          return undefined
        } finally {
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

      const routes = modelRoutes(view, catalog, drafts, working)
      const search = query.trim().toLowerCase()
      const filtered = routes.map((row) => ({
        row,
        models: row.models.filter((model) => (
          (search === '' || `${nameOf(row)} ${row.provider} ${model.name ?? ''} ${model.id} ${vendorOf(model.id)}`.toLowerCase().includes(search))
          && (filter === 'all' || model.baseline === (filter === 'yes'))
        )).sort((a, b) => collator.compare(a.name || a.id, b.name || b.id)),
      })).filter(({ row, models }) => models.length > 0 || row.unavailable)

      const onToggle = (provider, entries, visible) => {
        setMessage('')
        setError('')
        setDrafts((current) => {
          const next = new Map(current)
          for (const { id, baseline, installed } of entries) {
            const key = JSON.stringify([provider, id])
            if (visible === baseline) next.delete(key)
            else next.set(key, { provider, id, installed, visible })
          }
          return next
        })
      }

      const saveModels = async () => {
        setBusy('save')
        setError('')
        setMessage('')
        const plan = new Map()
        for (const [key, change] of drafts) {
          if (!plan.has(change.provider)) plan.set(change.provider, { keys: [], ids: [], pickerChanges: [] })
          const row = plan.get(change.provider)
          row.keys.push(key)
          if (change.installed) row.pickerChanges.push({ id: change.id, visible: change.visible })
          else row.ids.push(change.id)
        }
        const failures = []
        const skipped = []
        let saved = 0
        try {
          for (const [provider, { keys, ids, pickerChanges }] of plan) {
            try {
              const result = ids.length > 0
                ? await call('apply', { provider, ids, removeIds: [], showInPicker: true, pickerChanges })
                : await call('visibility', { changes: pickerChanges.map((change) => ({ provider, ...change })) })
              saved += keys.length
              for (const row of result.skipped ?? []) skipped.push(`${row.id}（${row.reason}）`)
              setCatalog((current) => current && { ...current, hidden: result.hidden })
              setDrafts((current) => {
                const next = new Map(current)
                for (const key of keys) next.delete(key)
                return next
              })
            } catch (err) {
              failures.push(`${nameOf(routes.find((row) => row.provider === provider) ?? { provider })}：${err.message}`)
            }
          }
          if (saved > 0 || skipped.length > 0) {
            setMessage(`已保存 ${saved} 项对话显示选择。`
              + (skipped.length ? `宿主暂不能解析、已跳过：${skipped.join('、')}。` : ''))
          }
          await Promise.all([refresh(), refreshDisplay()])
        } catch (err) {
          failures.push(`刷新清单失败：${err.message}`)
        } finally {
          setError(failures.join('；'))
          setBusy('')
        }
      }

      const reset = () => {
        setDrafts(new Map())
        setError('')
        setMessage('')
      }

      const closeAdopt = useCallback(() => setAdoptTarget(null), [])
      const openAdopt = (route, id, candidate, origin) => {
        if (working) return
        closeDetails()
        selfCheckPopover.current?.hidePopover()
        setAdoptTarget({ provider: route.provider, id, candidate, origin })
      }
      const applyOverride = (provider, id, field, value) =>
        act('override', () => call('override', { provider, id, field, value }))
          .then((result) => { if (result !== undefined && list.current) list.current.scrollTop = 0 })
      const adoptions = view?.adoptions ?? { providers: [], overrides: [] }
      const adoptionNotice = (adoptions.providers.length > 0 || adoptions.overrides.length > 0)
        ? h('section', { className: 'adopt-notice', 'aria-label': t('adoption.status') },
          adoptions.providers.map((row) => h('div', { key: `adopt-${row.provider}`, className: 'adopt-row' },
            h('span', null, `${row.status === 'superseded' ? t('adoption.superseded') : t('adoption.active')}：${row.provider} → ${row.sourceProvider}/${row.modelId}`),
            button(t('adoption.retire'), () => act('retire-adoption', () => call('retire-adoption', { provider: row.provider })), { disabled: working }))),
          adoptions.overrides.map((row) => h('div', { key: `override-${row.provider}-${row.modelId}-${row.field}`, className: 'adopt-row' },
            h('span', null, t('adoption.overrideLabel', { provider: row.provider, model: row.modelId, field: row.field, value: String(row.value) })),
            button(t('adoption.overrideUndo'), () => act('override-revert', () => call('override-revert', { provider: row.provider, id: row.modelId, field: row.field })), { disabled: working }))))
        : null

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
      const updateSchedule = (next) => act('settings', () => call('settings', { schedule: { ...schedule, ...next } }))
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
                button('检查此供应商', () => act('check', () => call('check', { provider: diagnostic.provider })), { disabled: working })),
            ]
          : [
              h('section', { key: 'schedule' }, h('p', null, h('label', null,
                h('input', {
                  type: 'checkbox', checked: schedule.enabled !== false, disabled: working || !view,
                  onChange: (event) => updateSchedule({ enabled: event.target.checked }),
                }), ' 定时检查')),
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

      const onTabKey = (event) => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
        event.preventDefault()
        const pages = ['manage', 'metadata', 'history']
        const next = event.key === 'Home' ? pages[0] : event.key === 'End' ? pages.at(-1)
          : pages[(pages.indexOf(tab) + (event.key === 'ArrowLeft' ? 2 : 1)) % pages.length]
        // Keyboard navigation is the same tab switch as clicking: do not carry
        // a stale jump target (a model/history filter) into the next tab.
        if (next !== tab) {
          setReviewJump(null)
          setHistoryJump(null)
        }
        setTab(next)
        clearTimeout(pendingFocus.current)
        pendingFocus.current = globalThis.setTimeout?.(() => {
          globalThis.document?.getElementById(`dsh-ms-tab-${next}`)?.focus()
        }, 0)
      }

      return h('div', { className: 'dsh-ms' },
        h('style', null, CSS),
        h('header', { className: 'head' },
          h('h2', null, t('title')),
          h('p', { className: 'intro', title: t('intro') }, t('intro')),
          // Only an inactive projection needs a line: the normal "active" state is
          // silent (the pre-4.0 panel had no permanent green status row).
          visibilityFilter === undefined || visibilityFilter.installed === true ? null : h('p', {
            className: 'filter-status warn',
            role: 'status', title: filterStatus,
          }, filterStatus),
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
              onClick: () => { setReviewJump(null); setTab('metadata') }, onKeyDown: onTabKey,
            }, t('tab.metadata'), pendingCount > 0
              ? h('span', { className: 'tab-count' }, String(pendingCount))
              : null),
            h('button', { id: 'dsh-ms-tab-history', type: 'button', role: 'tab', className: 'tab',
              'aria-selected': tab === 'history', tabIndex: tab === 'history' ? 0 : -1,
              'aria-controls': 'dsh-ms-panel-history',
              onClick: () => { setHistoryJump(null); setTab('history') }, onKeyDown: onTabKey,
            }, t('tab.history'))),
          tab === 'manage' ? h(React.Fragment, null,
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
              button(busy === 'check' ? t('toolbar.checkBusy') : t('toolbar.check'), () => act('check', () => call('check', {})), { className: 'btn primary', disabled: working || !view })))) : null),
        tab === 'manage' ? h('div', { className: 'pane', id: 'dsh-ms-panel-manage', role: 'tabpanel', 'aria-labelledby': 'dsh-ms-tab-manage' },
          h('div', { className: 'filter-bar' },
            h('label', { className: 'search' }, h('input', {
              type: 'search', value: query,
              placeholder: t('search.placeholder'), 'aria-label': t('search.placeholder'),
              onChange: (event) => {
                setQuery(event.target.value)
                if (list.current) list.current.scrollTop = 0
              },
            })),
            h('div', { className: 'actions' }, FILTERS.map((id) => button(t(`filter.${id}`),
              () => setFilter(id), { key: id, className: 'filter', 'aria-pressed': filter === id })))),
          h('div', { className: 'list', ref: list, onScroll: () => { if (details?.kind === 'provider') closeDetails() } },
            adoptionNotice,
            filtered.length === 0 ? h('p', { className: 'notice' },
              view === null && !error ? t('list.loading') : t('list.empty'))
              : filtered.map(({ row, models }) => h(ProviderCard, {
                key: row.provider, row, models,
                expanded: expanded === row.provider || (search !== '' && expanded === null),
                onExpand: () => setExpanded(expanded === row.provider || (search !== '' && expanded === null) ? '' : row.provider),
                onToggle: (entries, value) => onToggle(row.provider, entries, value),
                onAdopt: openAdopt,
                onOverride: applyOverride,
                selectionDisabled: working,
                onDetails: (event) => openDetails(event, 'provider', row.provider),
                detailsOpen: details?.kind === 'provider' && details.provider === row.provider,
              }))),
          adoptTarget ? h(AdoptDialog, {
            key: `${adoptTarget.provider}:${adoptTarget.id}`, target: adoptTarget, act, onClose: closeAdopt,
          }) : null,
          h('footer', { className: 'foot' },
            h('span', { className: `summary ${error ? 'failed' : ''}`, role: error ? 'alert' : 'status', title: footerText }, footerText),
            h('div', { className: 'actions' },
              drafts.size > 0 ? link(t('footer.discard'), reset, { disabled: working }) : null,
              button(busy === 'save' ? t('footer.saveBusy') : t('footer.save'), saveModels, {
                className: 'btn primary', disabled: working || drafts.size === 0,
              })))) : tab === 'metadata' ? h('div', { id: 'dsh-ms-panel-metadata', className: 'review-tab-panel', role: 'tabpanel', 'aria-labelledby': 'dsh-ms-tab-metadata' }, h(MetadataTab, {
                view, working, act, error, refresh, drafts: reviewDrafts, setDrafts: setReviewDrafts, jump: reviewJump,
                onHistory: (model) => { setHistoryJump(model); setTab('history') },
                onConnection: () => {
                  setTab('manage')
                  clearTimeout(pendingFocus.current)
                  pendingFocus.current = globalThis.setTimeout?.(() => globalThis.document?.getElementById('dsh-ms-connection-trigger')?.click(), 0)
                },
              })) : h('div', { id: 'dsh-ms-panel-history', className: 'review-tab-panel', role: 'tabpanel', 'aria-labelledby': 'dsh-ms-tab-history' }, h(HistoryTab, {
                view, jump: historyJump, onModel: (model) => { setReviewJump(model); setTab('metadata') },
              })),
        h('div', {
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
          details?.kind !== 'network' && error ? h('p', { role: 'alert', className: 'warn' }, error) : null))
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

    const module = { name: 'dsh-model-sync', apply, inject: ['slots', 'locale'] }
    return module
  },
})
