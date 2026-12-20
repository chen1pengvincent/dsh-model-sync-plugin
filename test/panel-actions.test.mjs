/**
 * The panel's bugs live in the seams between a click and the state it is
 * supposed to change, and the plain-render harness cannot see them: its
 * `useState` returns a do-nothing setter, so every click is a no-op that still
 * "renders fine". That is exactly how `textButton('清空', onClear)` shipped with
 * `onClear(event)` deleting `drafts["[object Object]"]` — the button looked
 * wired, the markup looked right, and the selection never cleared.
 *
 * So this file renders the real panel through a tiny hook runtime: `useState`
 * keeps its value per component instance, a click re-renders the panel, and the
 * assertion is about what the user can read afterwards ("待移除 1" gone) rather
 * than which prop was passed.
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
    useRef: (value) => react.useState(() => ({ current: value }))[0],
    useState(initial) {
      const values = slots.get(current) ?? []
      const index = cursor.get(current) ?? 0
      cursor.set(current, index + 1)
      if (index >= values.length) values[index] = typeof initial === 'function' ? initial() : initial
      slots.set(current, values)
      // The setter writes into the slot; the next render reads it back. Updates
      // are applied synchronously because the test drives renders by hand.
      const set = (next) => {
        values[index] = typeof next === 'function' ? next(values[index]) : next
      }
      return [values[index], set]
    },
  }
  return {
    react,
    // One hook list per component instance, identified by name + provider, so
    // two cards never share a query or an expansion flag.
    enter(key, run) {
      const previous = current
      current = key
      cursor.set(key, 0)
      try {
        return run()
      } finally {
        current = previous
      }
    },
  }
}

function instanceKey(element) {
  const name = typeof element.type === 'function' ? element.type.name || 'component' : String(element.type)
  const id = element.props?.row?.provider ?? element.props?.key ?? ''
  return `${name}:${id}`
}

function render(element, runtime) {
  if (element === null || element === undefined || typeof element !== 'object') return element
  if (Array.isArray(element)) return element.map((child) => render(child, runtime))
  if (typeof element.type === 'function') {
    const children = element.children ?? []
    const props = { ...(element.props ?? {}), children: children.length === 1 ? children[0] : children }
    return render(runtime.enter(instanceKey(element), () => element.type(props)), runtime)
  }
  return { type: element.type, props: element.props ?? {}, children: render(element.children ?? [], runtime) }
}

/** Only tags remain after `render`, so this is a plain tree walk. */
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

function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join(' ')
  if (typeof node !== 'object') return ''
  return textOf(node.children)
}

async function mount(options = {}) {
  const source = await readFile(SOURCE, 'utf8')
  const runtime = createRuntime()
  const registered = []
  const calls = []
  const context = {
    window: { __ModuleLoader__: { load: (entry) => registered.push(entry) } },
    console,
    fetch: async (url, init) => {
      calls.push({ url, body: init?.body })
      if (typeof options.fetch === 'function') return options.fetch(url, init)
      return { ok: true, status: 200, async json() { return { ok: true, view: options.view } } }
    },
    setTimeout,
    clearTimeout,
    __dshModelSyncSelectorVersion: 1,
  }
  vm.createContext(context)
  vm.runInContext(source, context, { filename: 'client.js' })
  const module = registered[0].factory(() => runtime.react)
  let Panel
  module.apply({
    slots: {
      inject: (name, factory) => factory(),
      register: (options, component) => {
        Panel = component
        return () => undefined
      },
    },
  })

  // `view` is a prop because the reload lives in an effect and effects never run
  // here; everything else is a test seam (which card starts expanded).
  const element = () => runtime.react.createElement(Panel, { view: options.view, ...(options.props ?? {}) })
  const api = {
    context,
    calls,
    tree: render(element(), runtime),
    text() {
      return textOf(api.tree)
    },
    rerender() {
      api.tree = render(element(), runtime)
      return api.tree
    },
    buttons(label) {
      return findAll(api.tree, (node) => node.type === 'button' && textOf(node).trim() === label)
    },
    click(label, index = 0) {
      const button = api.buttons(label)[index]
      assert.ok(button, `no button labelled "${label}"`)
      button.props.onClick()
      return api.rerender()
    },
    /** The checkbox of the row whose label mentions this model id. */
    checkbox(id) {
      const label = findAll(api.tree, (node) => node.type === 'label' && textOf(node).includes(id))[0]
      assert.ok(label, `no row for "${id}"`)
      const input = findAll(label, (node) => node.type === 'input')[0]
      assert.ok(input, `no checkbox for "${id}"`)
      return input
    },
    toggle(id) {
      const input = api.checkbox(id)
      assert.equal(input.props.disabled, false)
      input.props.onChange({ target: { checked: !input.props.checked } })
      return api.rerender()
    },
  }
  return api
}

function view(overrides = {}) {
  const rows = [
    {
      provider: 'alpha',
      displayName: 'alpha',
      baseURL: 'https://alpha.test/v1',
      api: 'openai-completions',
      explicitModels: true,
      eagerCount: 2,
      eagerIds: ['m-one', 'm-two'],
      ignored: [],
      check: {
        at: Date.now(),
        status: 'ok',
        protocol: 'openai-completions',
        via: 'proxy',
        upstreamCount: 3,
        added: [{ id: 'm-three' }],
        gone: [],
      },
    },
    {
      provider: 'locked',
      displayName: 'locked',
      baseURL: 'https://locked.test/v1',
      api: 'openai-completions',
      hasModelOverrides: true,
      eagerCount: 1,
      eagerIds: ['l-one'],
      ignored: [],
      check: { at: Date.now(), status: 'ok', protocol: 'openai-completions', upstreamCount: 1, added: [], gone: [] },
    },
  ]
  return {
    proxy: { enabled: false, available: true, url: 'http://127.0.0.1:7897', source: 'system' },
    schedule: { enabled: true, hour: 9 },
    summary: { at: Date.now(), providers: rows.length, added: 1 },
    providers: rows,
    problems: [],
    legacy: [],
    foreign: [],
    bili: { enabled: false, found: true, hosts: [], rows: [], written: [], status: 'disabled' },
    gateway: { enabled: false, running: false, entries: [] },
    snapshots: [],
    ...overrides,
  }
}

test('unchecking a configured model stages hiding, and checking it again clears the draft', async () => {
  const panel = await mount({ view: view(), props: { expandedProvider: 'alpha' } })
  assert.equal(panel.checkbox('m-one').props.checked, true)
  panel.toggle('m-one')
  assert.match(panel.text(), /待隐藏/)
  assert.equal(panel.checkbox('m-one').props.checked, false)
  panel.toggle('m-one')
  assert.doesNotMatch(panel.text(), /待隐藏/)
  assert.equal(panel.checkbox('m-one').props.checked, true)
  assert.equal(panel.calls.length, 0)
})

test('discarding an upstream draft leaves configured models alone', async () => {
  const panel = await mount({ view: view(), props: { expandedProvider: 'alpha' } })
  panel.toggle('m-three')
  assert.match(panel.text(), /待显示/)
  panel.click('放弃更改')
  assert.doesNotMatch(panel.text(), /待显示/)
  assert.match(panel.text(), /m-one/)
  assert.equal(panel.calls.length, 0)
})

test('a failed check keeps stale candidates visible and disables selecting them', async () => {
  const payload = view()
  payload.providers[0].check = { ...payload.providers[0].check, status: 'error', error: 'boom', lastSuccessAt: Date.now() }
  const panel = await mount({ view: payload, props: { expandedProvider: 'alpha' } })
  assert.equal(panel.checkbox('m-one').props.disabled, false)
  assert.equal(panel.checkbox('m-three').props.disabled, true)
})

test('supplier-wide selection crosses the search filter and skips blocked models and other providers', async () => {
  const payload = view()
  payload.providers[0].check.added.push({ id: 'm-blocked', blocked: '缺少调用协议' })
  const panel = await mount({ view: payload, props: { expandedProvider: 'alpha' } })
  const search = findAll(panel.tree, (node) => node.props.type === 'search')[0]
  search.props.onChange({ target: { value: 'm-three' } })
  panel.rerender()
  assert.equal(panel.buttons('全选')[0].props.disabled, false)
  assert.equal(panel.buttons('全不选')[0].props.disabled, false)
  panel.click('全选')
  assert.equal(panel.checkbox('m-three').props.checked, true)
  search.props.onChange({ target: { value: '' } })
  panel.rerender()
  assert.equal(panel.checkbox('m-blocked').props.checked, false)
  assert.equal(panel.checkbox('m-blocked').props.disabled, true)
  assert.equal(panel.buttons('全选')[0].props.disabled, true)
  search.props.onChange({ target: { value: 'm-three' } })
  panel.rerender()
  panel.click('全不选')
  search.props.onChange({ target: { value: '' } })
  panel.rerender()
  for (const id of ['m-one', 'm-two', 'm-three']) assert.equal(panel.checkbox(id).props.checked, false)
  assert.equal(panel.buttons('全不选')[0].props.disabled, true)
  findAll(panel.tree, (node) => node.props.className === 'provider-head' && textOf(node).includes('locked'))[0].props.onClick()
  panel.rerender()
  assert.equal(panel.checkbox('l-one').props.checked, true)
  assert.equal(panel.calls.length, 0)
})

test('every button and switch survives a click without throwing', async () => {
  const panel = await mount({ view: view(), props: { expandedProvider: 'alpha' } })
  const targets = findAll(panel.tree, (node) => typeof node.props?.onClick === 'function' || typeof node.props?.onChange === 'function')
  assert.ok(targets.length > 6)
  // A DOM event, because some controls read `event.target` (the hour field).
  const event = { target: { checked: true, value: '9' } }
  for (const node of targets) {
    if (typeof node.props.onClick === 'function') node.props.onClick(event)
    if (typeof node.props.onChange === 'function') node.props.onChange(event)
  }
  // Handlers that call the API return promises; the rejection path must not
  // surface as an unhandled rejection either.
  await new Promise((resolve) => setTimeout(resolve, 0))
  panel.rerender()
  assert.ok(panel.text().length > 0)
})

test('a PUT with a lost reply can still be withdrawn from the panel', async () => {
  const panel = await mount({ view: view({ bili: { enabled: true, written: 0, status: 'applied-unverified' } }) })
  panel.buttons('连接设置')[0].props.onClick({ currentTarget: {} })
  panel.rerender()
  assert.equal(panel.buttons('撤销插件的声明')[0].props.disabled, false)
  panel.click('撤销插件的声明')
  await panel.buttons('确认撤销')[0].props.onClick()
  assert.ok(panel.calls.some(({ url }) => url.endsWith('/bili-revoke')))
})

test('possible legacy routes have no delete action', async () => {
  const panel = await mount({ view: view({ legacy: [{ provider: 'alpha-chat' }] }) })
  assert.match(panel.text(), /待核对的旧版路由/)
  assert.equal(panel.buttons('删除这些合成供应商').length, 0)
})

test('a save that fails halfway keeps only what is still pending', async () => {
  const payload = view()
  payload.providers.splice(1, 0, {
    provider: 'beta',
    displayName: 'beta',
    baseURL: 'https://beta.test/v1',
    api: 'openai-completions',
    explicitModels: true,
    eagerCount: 1,
    eagerIds: ['b-one'],
    ignored: [],
    check: { at: Date.now(), status: 'ok', protocol: 'openai-completions', upstreamCount: 2, added: [{ id: 'b-two' }], gone: [] },
  })
  const json = (body) => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    async json() { return body },
  })
  const panel = await mount({
    view: payload,
    props: { expandedProvider: 'alpha' },
    // The host accepts beta and refuses alpha, which is the case that used to
    // strand the whole draft and make the retry fail with "already configured".
    fetch: async (url, init) => {
      if (String(url).endsWith('/apply')) {
        const body = JSON.parse(init.body)
        assert.equal(body.showInPicker, true)
        assert.deepEqual(body.removeIds, [])
        if (body.provider === 'alpha') assert.deepEqual(body.pickerChanges, [{ id: 'm-one', visible: false }])
        if (body.provider === 'alpha') throw new Error('boom')
        return json({ ok: true, written: ['b-two'], removed: [] })
      }
      return json({ ok: true, view: payload })
    },
  })

  panel.toggle('m-three')
  panel.toggle('m-one')
  // Expand the other card the way a user would, by clicking its header.
  const header = findAll(panel.tree, (node) => node.type === 'button' && textOf(node).includes('beta'))[0]
  assert.ok(header, 'no header button for beta')
  header.props.onClick()
  panel.rerender()
  panel.toggle('b-two')
  assert.match(panel.text(), /3 项选择待保存/)

  panel.click('保存模型选择')
  // Several awaits deep (each call settles one host round trip), so give the
  // microtask queue more than one turn before reading the panel.
  await new Promise((resolve) => setTimeout(resolve, 50))
  panel.rerender()

  // beta landed and left the draft; alpha did not, and is still queued.
  assert.match(panel.text(), /alpha/)
  const beforeRetry = panel.calls.length
  panel.click('保存模型选择')
  await new Promise((resolve) => setTimeout(resolve, 0))
  const retried = panel.calls.slice(beforeRetry).filter(({ url }) => url.endsWith('/apply'))
  assert.deepEqual(retried.map(({ body }) => JSON.parse(body).provider), ['alpha'])
})

test('the normal filter shows normal models in place and returning to the original number clears the draft', async () => {
  const model = {
    provider: 'alpha', id: 'normal-model', name: 'Normal Model', issues: [], pending: false, level: 'partial', canWrite: true,
    fields: { contextWindow: { value: 20000 }, maxTokens: { value: 12000 }, input: { value: ['text'] }, reasoningEfforts: {} },
  }
  const panel = await mount({ view: view({ review: { pendingCount: 0, models: [model], history: [] } }) })
  panel.click('待确认模型信息')
  assert.doesNotMatch(panel.text(), /Normal Model/)
  const select = findAll(panel.tree, (node) => node.props['aria-label'] === '筛选当前状态')[0]
  select.props.onChange({ target: { value: 'none' } })
  panel.rerender()
  assert.match(panel.text(), /Normal Model/)
  assert.equal(panel.buttons('待处理')[0].props['aria-pressed'], true)

  for (const value of ['15000', '12000']) {
    const output = findAll(panel.tree, (node) => node.type === 'input' && node.props['aria-label'] === '最大输出')[0]
    output.props.onChange({ target: { value } })
    panel.rerender()
    assert.equal(panel.buttons('预览并保存')[0].props.disabled, value === '12000')
  }
})

test('a failed upstream check is shown as incomplete with the supplier name', async () => {
  const payload = view()
  const panel = await mount({
    view: payload,
    fetch: async (url) => ({
      ok: true, status: 200, headers: { get: () => 'application/json' },
      async json() {
        if (!url.endsWith('/check')) return { ok: true, view: payload }
        return { ok: true, results: [{ provider: 'alpha', status: 'error' }], sync: { updated: 0 } }
      },
    }),
  })
  const check = panel.buttons('检查更新')[0]
  await check.props.onClick()
  panel.rerender()
  assert.match(panel.text(), /检查未全部完成.*alpha.*目录检查失败/)
})

test('the routing switch writes outbound even on a profile without bili', async () => {
  const panel = await mount({ view: view({ bili: undefined, outbound: {enabled: true} }) })
  const [toggle] = findAll(panel.tree, node => node.props?.['aria-labelledby'] === 'dsh-ms-proxy-label')
  assert.equal(toggle.props['aria-checked'], true)
  await toggle.props.onClick()
  const write = panel.calls.find(row => row.url.endsWith('/settings'))
  assert.deepEqual(JSON.parse(write.body), {outbound: {enabled: false}})
})

/* ─────────────── catalog projection status (design D1a, T3) ─────────────── */

test('the panel explains an inactive catalog filter inline instead of asking for a restart', async () => {
  const withFilter = (filter) => view({ visibilityFilter: filter })
  const inactive = await mount({ view: withFilter({ installed: false, reason: 'binding', text: '模型目录服务的契约与预期不符' }) })
  assert.match(inactive.text(), /对话下拉框过滤：未生效（模型目录服务的契约与预期不符）/)
  assert.doesNotMatch(inactive.text(), /请重启 DSH 加载对话选择器适配/)
  const active = await mount({ view: withFilter({ installed: true, reason: 'active', text: '已生效' }) })
  assert.doesNotMatch(active.text(), /对话下拉框过滤/, 'an active projection renders no permanent status line')
})

test('blocked candidates offer temporary adoption, name drift offers an override and adoptions can be retired', async () => {
  const payload = view()
  payload.providers[0].adoptionCandidates = [{
    id: 'm-four', api: 'openai-completions', baseURL: 'https://gw.example/v1', name: 'New Model',
    contextWindow: 1000000, maxTokens: 384000, compatFrom: 'm-one',
  }]
  payload.providers[0].check.added.push({ id: 'm-four', name: 'New Model', blocked: '待确认模型调用协议' })
  payload.providers[0].nameDrift = [{ id: 'm-one', currentName: 'Old Model', upstreamName: 'New Model' }]
  payload.adoptions = {
    providers: [{ provider: 'alpha-adopted-m-four', sourceProvider: 'alpha', modelId: 'm-four', status: 'active' }],
    overrides: [{ provider: 'alpha', modelId: 'm-one', field: 'name', value: 'New Model' }],
  }
  const json = (body) => ({
    ok: true, status: 200, headers: { get: () => 'application/json' },
    async json() { return body },
  })
  const panel = await mount({
    view: payload,
    props: { expandedProvider: 'alpha' },
    fetch: async (url, init) => {
      if (url.endsWith('/adopt') || url.endsWith('/override') || url.endsWith('/override-revert') || url.endsWith('/retire-adoption')) {
        return json({ ok: true, view: payload })
      }
      return json({ ok: true, view: payload })
    },
  })
  assert.match(panel.text(), /上游显示名已更新/)
  panel.click('临时修正为 New Model')
  await new Promise((resolve) => setTimeout(resolve, 10)); panel.rerender()
  assert.ok(panel.calls.some(({ url, body }) => url.endsWith('/override') && JSON.parse(body).field === 'name'))
  panel.click('撤销临时修正')
  await new Promise((resolve) => setTimeout(resolve, 10)); panel.rerender()
  assert.ok(panel.calls.some(({ url }) => url.endsWith('/override-revert')))
  panel.click('清理临时接入')
  await new Promise((resolve) => setTimeout(resolve, 10)); panel.rerender()
  assert.ok(panel.calls.some(({ url }) => url.endsWith('/retire-adoption')))
  panel.click('临时接入…')
  assert.match(panel.text(), /临时接入模型/)
  assert.match(panel.text(), /兼容项继承自 m-one/)
  const confirm = panel.buttons('确认探活并接入')[0]
  await confirm.props.onClick()
  await new Promise((resolve) => setTimeout(resolve, 10)); panel.rerender()
  const adoptCall = panel.calls.find(({ url }) => url.endsWith('/adopt'))
  assert.ok(adoptCall)
  const body = JSON.parse(adoptCall.body)
  assert.equal(body.provider, 'alpha')
  assert.equal(body.id, 'm-four')
  assert.equal(body.api, 'openai-completions')
  assert.equal(body.baseURL, 'https://gw.example/v1')
  assert.equal(body.contextWindow, 1000000)
  assert.equal(body.maxTokens, 384000)
  assert.equal(findAll(panel.tree, (node) => node.type === 'dialog').length, 0, 'successful adoption closes the form')
})

test('temporary notices coexist with the native dialog; failed adoption stays visible in the form', async () => {
  const payload = view()
  payload.providers[0].adoptionCandidates = [{
    id: 'm-four', api: 'openai-completions', baseURL: 'https://gw.example/v1', name: 'New Model',
    contextWindow: 1000000, maxTokens: 384000, compatFrom: 'm-one',
  }]
  payload.providers[0].check.added.push({ id: 'm-four', name: 'New Model', blocked: '待确认模型调用协议' })
  payload.providers[0].nameDrift = [{ id: 'm-one', currentName: 'Old Model', upstreamName: 'New Model' }]
  payload.adoptions = {
    providers: [{ provider: 'alpha-adopted-m-four', sourceProvider: 'alpha', modelId: 'm-four', status: 'active' }],
    overrides: [{ provider: 'alpha', modelId: 'm-one', field: 'name', value: 'New Model' }],
  }
  let reply, replyCheck
  const panel = await mount({ view: payload, props: { expandedProvider: 'alpha' }, fetch(url) {
    if (url.endsWith('/adopt')) return new Promise((resolve) => { reply = resolve })
    if (url.endsWith('/check')) return new Promise((resolve) => { replyCheck = resolve })
    assert.ok(url.endsWith('/display-models'))
    return { ok: true, status: 200, async json() { return { ok: true, groups: [] } } }
  } })
  const paneChildren = () => findAll(panel.tree, (node) => node.props?.className === 'pane')[0]
    .children.flat(Infinity).filter((node) => node && typeof node === 'object' && node.props)
    .map((node) => node.props.className)
  const [list] = findAll(panel.tree, (node) => node.props.className === 'list')
  assert.equal(findAll(list, (node) => node.props.className === 'adopt-notice').length, 1, 'notices scroll with the model list')
  assert.deepEqual(paneChildren(), ['filter-bar', 'list', 'foot'])
  const check = panel.buttons('检查更新')[0].props.onClick()
  panel.rerender()
  assert.equal(panel.buttons('临时接入…')[0].props.disabled, true, 'adoption waits for the ongoing check')
  replyCheck({ ok: true, status: 200, async json() { return { ok: true, view: payload } } })
  await check
  panel.rerender()
  panel.click('临时接入…')
  assert.deepEqual(paneChildren(), ['filter-bar', 'list', 'adopt-dialog', 'foot'])
  const dialog = () => findAll(panel.tree, (node) => node.type === 'dialog')[0]
  assert.ok(dialog(), 'a native dialog lets the browser handle focus and top-layer layout')
  const send = panel.buttons('确认探活并接入')[0].props.onClick()
  panel.rerender()
  assert.equal(panel.buttons('确认探活并接入')[0].props.disabled, true)
  const [status] = findAll(dialog(), (node) => node.props.role === 'status')
  assert.equal(status.props.tabIndex, -1, 'the busy status can hold focus while controls are disabled')
  assert.match(textOf(status), /正在探活并接入模型/)
  let prevented = 0
  dialog().props.onCancel({ preventDefault: () => { prevented++ } })
  panel.rerender()
  assert.ok(dialog(), 'a native cancel must not dismiss a pending request')
  reply({ ok: false, status: 400, headers: { get: () => 'application/json' }, async json() {
    return { ok: false, error: '测试：上游拒绝探活' }
  } })
  await send
  panel.rerender()
  const [alert] = findAll(dialog(), (node) => node.props.role === 'alert')
  assert.equal(alert.props.tabIndex, -1, 'the failure can receive focus and scroll into view')
  assert.match(textOf(alert), /上游拒绝探活/)
  assert.equal(panel.buttons('确认探活并接入')[0].props.disabled, false, 'a failed request permits retry')
  dialog().props.onCancel({ preventDefault: () => { prevented++ } })
  panel.rerender()
  assert.equal(prevented, 2)
  assert.equal(dialog(), undefined)
  assert.deepEqual(paneChildren(), ['filter-bar', 'list', 'foot'])
})

test('saving visibility no longer touches the removed global selector ABI', async () => {
  const json = (body) => ({
    ok: true,
    status: 200,
    headers: { get: () => 'application/json' },
    async json() { return body },
  })
  const panel = await mount({
    view: view(),
    props: { expandedProvider: 'alpha' },
    fetch: async (url) => json(url.endsWith('/visibility')
      ? { ok: true, hidden: [['alpha', 'm-one']] }
      : { ok: true, view: view() }),
  })
  assert.equal(panel.context.__dshModelSyncHidden, undefined)
  panel.toggle('m-one')
  panel.click('保存模型选择')
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.ok(panel.calls.some(({ url }) => url.endsWith('/visibility')))
  assert.equal(panel.context.__dshModelSyncHidden, undefined, 'the global ABI is gone')
})
