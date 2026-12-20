/**
 * Adversarial-review regression tests for the client half:
 * C-8 (locale registration follows effect disposal), N-13 (main labels follow
 * the active locale), N-14 (a check result is not hidden behind pending
 * drafts), MH-05 (modality choices are limited to text/image) and the N-15
 * tab/accessibility fixes.
 *
 * Run: node --test
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { test } from 'node:test'

const SOURCE = new URL('../lib/client.js', import.meta.url)

function createRuntime() {
  const slots = new Map()
  const cursor = new Map()
  let current = ''
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: 'fragment',
    useCallback: (fn) => fn,
    useEffect: () => undefined,
    useMemo: (fn) => fn(),
    useRef: (value) => ({ current: value }),
    useState(initial) {
      const values = slots.get(current) ?? []
      const index = cursor.get(current) ?? 0
      cursor.set(current, index + 1)
      if (index >= values.length) values[index] = typeof initial === 'function' ? initial() : initial
      slots.set(current, values)
      const set = (next) => { values[index] = typeof next === 'function' ? next(values[index]) : next }
      return [values[index], set]
    },
  }
  return {
    react,
    enter(key, run) {
      const previous = current
      current = key
      cursor.set(key, 0)
      try { return run() } finally { current = previous }
    },
  }
}

function render(element, runtime) {
  if (element === null || element === undefined || typeof element !== 'object') return element
  if (Array.isArray(element)) return element.map((child) => render(child, runtime))
  if (typeof element.type === 'function') {
    const children = element.children ?? []
    const props = { ...(element.props ?? {}), children: children.length === 1 ? children[0] : children }
    const key = `${element.type.name || 'fn'}:${element.props?.row?.provider ?? element.props?.key ?? ''}`
    return render(runtime.enter(key, () => element.type(props)), runtime)
  }
  return { type: element.type, props: element.props ?? {}, children: render(element.children ?? [], runtime) }
}

function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (typeof node !== 'object') return ''
  return textOf(node.children)
}

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  findAll(node.children, predicate, out)
  return out
}

function makeLocale(initial = 'en') {
  const dicts = new Map()
  let active = initial
  let revision = 0
  return {
    get active() { return active },
    setActive(next) { active = next; revision += 1 },
    getSnapshot() { return { active, revision } },
    register(ns, dictionaries) {
      let owner = dicts.get(ns)
      if (!owner) { owner = new Map(); dicts.set(ns, owner) }
      for (const locale of Object.keys(dictionaries)) {
        if (owner.has(locale)) throw new Error(`locale namespace "${ns}" already has locale "${locale}"`)
      }
      for (const [locale, dict] of Object.entries(dictionaries)) owner.set(locale, dict)
      revision += 1
      return () => {
        for (const [locale, dict] of Object.entries(dictionaries)) {
          if (owner.get(locale) === dict) owner.delete(locale)
        }
        revision += 1
      }
    },
    bind(ns) {
      return (key, params) => {
        const chain = active === 'zh' ? ['zh', 'en'] : [active, 'en']
        let text
        for (const locale of chain) {
          const value = dicts.get(ns)?.get(locale)?.[key]
          if (value !== undefined) { text = value; break }
        }
        if (text === undefined) return key
        if (!params) return text
        return text.replace(/\{(\w+)\}/g, (match, name) => name in params ? String(params[name]) : match)
      }
    },
  }
}

function view(overrides = {}) {
  return {
    proxy: { enabled: false, available: true, url: 'http://127.0.0.1:7897', source: 'system' },
    schedule: { enabled: true, hour: 9 },
    summary: { at: Date.now(), providers: 1, added: 1 },
    providers: [{
      provider: 'alpha', displayName: 'Alpha', baseURL: 'https://alpha.test/v1', api: 'openai-completions',
      explicitModels: true, eagerCount: 2, eagerIds: ['m-one', 'm-two'], ignored: [],
      check: { at: Date.now(), status: 'ok', protocol: 'openai-completions', upstreamCount: 3, added: [{ id: 'm-three', name: 'Three' }], gone: [] },
    }],
    problems: [], legacy: [], foreign: [], hidden: [],
    bili: { enabled: false, found: true, hosts: [], rows: [], written: [], status: 'disabled' },
    gateway: { enabled: false, running: false, entries: [] },
    review: { models: [], history: [], pendingCount: 0 },
    metadata: { pendingCount: 0 },
    visibilityFilter: { installed: true, reason: 'active', text: '已生效' },
    ...overrides,
  }
}

async function loadModule(fetchImpl = async () => { throw new Error('unexpected fetch') }) {
  const source = await readFile(SOURCE, 'utf8')
  const registered = []
  const context = {
    window: { __ModuleLoader__: { load: (entry) => registered.push(entry) } },
    console,
    fetch: fetchImpl,
    setTimeout,
    clearTimeout,
    __dshModelSyncSelectorVersion: 1,
  }
  vm.createContext(context)
  vm.runInContext(source, context, { filename: 'client.js' })
  return { registered, context }
}

async function mount({ options = {}, locale, props = {} } = {}) {
  const runtime = createRuntime()
  const calls = []
  const effects = []
  const sections = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), body: init?.body })
    if (typeof options.fetch === 'function') return options.fetch(String(url), init)
    const json = (body) => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, async json() { return body } })
    if (String(url).endsWith('/view')) return json({ ok: true, view: options.view })
    if (String(url).endsWith('/display-models')) return json({ ok: true, groups: [], hidden: [] })
    return json({ ok: true })
  }
  const { registered } = await loadModule(fetchImpl)
  const module = registered[0].factory(() => runtime.react)
  let Panel
  const ctx = {
    slots: {
      inject: (_name, factory) => factory(),
      register: (opts, component) => { sections.push(opts); Panel = component; return () => undefined },
    },
    effect: (fn) => { effects.push(fn()) },
    ...(locale ? { locale } : {}),
  }
  module.apply(ctx)
  const element = () => runtime.react.createElement(Panel, { view: options.view, ...props })
  const api = {
    calls, effects, sections, runtime,
    render() { api.tree = render(element(), runtime); return api.tree },
    text() { return textOf(api.tree) },
    findAll: (predicate) => findAll(api.tree, predicate),
    clickButton(label) {
      const button = api.findAll((node) => node.type === 'button' && textOf(node).trim().includes(label))[0]
      assert.ok(button, `no button labelled "${label}"`)
      button.props.onClick()
      api.render()
    },
  }
  api.render()
  return api
}

/* ───────────────────────── C-8: locale registration ───────────────────────── */

test('C-8: dictionaries are registered again after the effect is disposed', async () => {
  const { registered } = await loadModule()
  const runtime = createRuntime()
  const locale = makeLocale('en')
  const effects = []
  const sections = []
  const module = registered[0].factory(() => runtime.react)
  const apply = () => module.apply({
    slots: {
      inject: (_name, factory) => factory(),
      register: (options, component) => { sections.push(options); return () => undefined },
    },
    effect: (fn) => { effects.push(fn()) },
    locale,
  })

  apply()
  assert.equal(sections.at(-1).label(), 'Model Manager', 'English label while the registration is live')
  for (const dispose of effects.splice(0)) dispose?.()
  assert.equal(sections.at(-1).label(), '模型管理', 'after disposal the built-in fallback applies')

  // Re-enabling the plugin with the same module instance must register again;
  // the old module-level `localeBound` flag skipped this and lost English.
  apply()
  assert.equal(sections.at(-1).label(), 'Model Manager', 're-applying registers the dictionaries again')
  for (const dispose of effects.splice(0)) dispose?.()
})

test('C-8/N-13: zh and en dictionaries carry the same keys', async () => {
  const { registered } = await loadModule()
  const runtime = createRuntime()
  const locale = makeLocale('en')
  const module = registered[0].factory(() => runtime.react)
  let dictionaries
  module.apply({
    slots: { inject: (_name, factory) => factory(), register: () => () => undefined },
    effect: (fn) => fn(),
    locale: {
      ...locale,
      register: (ns, value) => { dictionaries = value; return () => undefined },
    },
  })
  const zh = Object.keys(dictionaries.zh).sort()
  const en = Object.keys(dictionaries.en).sort()
  assert.deepEqual(zh, en, 'every translated key exists in both dictionaries')
  const source = await readFile(SOURCE, 'utf8')
  const used = new Set([...source.matchAll(/\bt\(\s*['"]([^'"]+)['"]/g)].map((match) => match[1]))
  for (const key of used) {
    assert.ok(Object.hasOwn(dictionaries.zh, key), `missing zh translation for ${key}`)
    assert.ok(Object.hasOwn(dictionaries.en, key), `missing en translation for ${key}`)
  }
})

/* ───────────────────────── N-13: main labels ───────────────────────── */

test('N-13: the manage tab labels follow the active locale', async () => {
  const locale = makeLocale('en')
  const panel = await mount({ options: { view: view() }, locale, props: { expandedProvider: 'alpha' } })
  const text = panel.text()
  for (const label of ['All', 'Shown', 'Hidden', 'Select all', 'Clear all', 'Maintenance & diagnostics', '2 shown / 2', 'Model selection', 'Model management']) {
    assert.ok(text.includes(label), `English manage label "${label}" missing from: ${text.slice(0, 400)}`)
  }
  // The filter buttons and state badges must not fall back to Chinese.
  assert.equal(/全部|已显示|未显示|全选|全不选|维护与诊断/.test(text), false)
})

/* ───────────────────────── N-14: check result visibility ───────────────────────── */

test('N-14: check results stay visible while drafts are pending', async () => {
  const payload = view()
  const panel = await mount({
    options: {
      view: payload,
      props: {},
      fetch: async (url) => {
        const json = (body) => ({ ok: true, status: 200, headers: { get: () => 'application/json' }, async json() { return body } })
        if (url.endsWith('/check')) {
          return json({ ok: true, results: [{ provider: 'alpha', status: 'error', complete: false }], sync: { fields: { updated: 0 }, incomplete: [{ provider: 'alpha', reason: '目录检查失败' }] } })
        }
        if (url.endsWith('/view')) return json({ ok: true, view: payload })
        if (url.endsWith('/display-models')) return json({ ok: true, groups: [], hidden: [] })
        return json({ ok: true })
      },
    },
    props: { expandedProvider: 'alpha' },
  })
  // Stage one draft (uncheck an installed model).
  const label = panel.findAll((node) => node.type === 'label' && textOf(node).includes('m-one'))[0]
  findAll(label, (node) => node.type === 'input')[0].props.onChange({ target: { checked: false } })
  panel.render()
  assert.match(panel.text(), /1 项选择待保存/)

  const check = panel.findAll((node) => node.type === 'button' && textOf(node).includes('检查更新'))[0]
  check.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 40))
  panel.render()
  const text = panel.text()
  assert.match(text, /1 项选择待保存/)
  assert.match(text, /检查未全部完成/)
  assert.match(text, /目录检查失败/)
})

/* ───────────────────────── MH-05: input modalities ───────────────────────── */

test('MH-05: the metadata editor offers only text and image modalities', async () => {
  const model = {
    provider: 'alpha', id: 'm-one', name: 'M One', issues: [{ kind: 'missing', field: 'input' }], pending: true,
    level: 'unverified', canWrite: true, canRevert: false, revision: 1, reviewRevision: 0, routeKey: 'route',
    fields: {
      contextWindow: { value: 20000, candidate: 20000, candidateSource: 'official' },
      maxTokens: { value: 12000, candidate: 12000, candidateSource: 'official' },
      input: { value: ['text'], candidate: ['text', 'image', 'audio', 'video', 'pdf'], candidateSource: 'official' },
      reasoningEfforts: {},
    },
  }
  const panel = await mount({
    options: { view: view({ review: { models: [model], history: [], pendingCount: 1 } }) },
  })
  panel.clickButton('模型管理')
  panel.findAll((n) => n.props['aria-label'] === '修改输入能力')[0].props.onClick()
  panel.render()
  const text = panel.text()
  assert.match(text, /文本/)
  assert.match(text, /图像/)
  const inputs = findAll(panel.findAll((n) => n.props.role === 'group' && n.props['aria-label'] === '输入能力')[0], (n) => n.props.type === 'checkbox')
  assert.equal(inputs.length, 2)
  assert.equal(inputs[0].props.disabled, true)
  assert.equal(inputs[1].props.disabled, false)
  assert.match(text, /不能写入音频、视频或 PDF/)
  assert.doesNotMatch(text, /仅采用这次|采用并跟随上游/)
})

/* ───────────────────────── N-15: tabs and keyboard ───────────────────────── */

test('N-15: tabs expose aria-controls and keyboard switching resets stale jumps', async () => {
  const panel = await mount({ options: { view: view() } })
  const tabs = panel.findAll((node) => node.type === 'button' && node.props.role === 'tab')
  assert.equal(tabs.length, 3)
  for (const tab of tabs) {
    assert.ok(typeof tab.props['aria-controls'] === 'string' && tab.props['aria-controls'].length > 0)
  }
  // ArrowRight moves to metadata and clears any jump state before rendering.
  tabs[0].props.onKeyDown({ key: 'ArrowRight', preventDefault() {} })
  panel.render()
  assert.equal(panel.findAll((node) => node.type === 'button' && node.props.role === 'tab')[1].props['aria-selected'], true)
})
