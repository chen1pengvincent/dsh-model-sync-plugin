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

function withHidden(payload = view()) {
  payload.providers[0].eagerIds.push('m-three')
  payload.providers[0].check.added = []
  payload.hidden = [['alpha','m-three']]
  return payload
}

test('discarding a draft to show a hidden model leaves configured models alone', async () => {
  const panel = await mount({ view: withHidden(), props: { expandedProvider: 'alpha' } })
  panel.toggle('m-three')
  assert.match(panel.text(), /待显示/)
  panel.click('放弃更改')
  assert.doesNotMatch(panel.text(), /待显示/)
  assert.match(panel.text(), /m-one/)
  assert.equal(panel.calls.length, 0)
})

test('a failed check never leaks stale candidates to model selection', async () => {
  const payload = view()
  payload.providers[0].check = { ...payload.providers[0].check, status: 'error', error: 'boom', lastSuccessAt: Date.now() }
  const panel = await mount({ view: payload, props: { expandedProvider: 'alpha' } })
  assert.equal(panel.checkbox('m-one').props.disabled, false)
  assert.doesNotMatch(panel.text(), /m-three/)
})

test('supplier-wide selection crosses the search filter and skips blocked models and other providers', async () => {
  const payload = withHidden()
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
  assert.doesNotMatch(panel.text(), /m-blocked/)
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
  const payload = withHidden()
  payload.hidden.push(['beta', 'b-two'])
  payload.providers.splice(1, 0, {
    provider: 'beta',
    displayName: 'beta',
    baseURL: 'https://beta.test/v1',
    api: 'openai-completions',
    explicitModels: true,
    eagerCount: 1,
    eagerIds: ['b-one','b-two'],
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
      if (String(url).endsWith('/visibility')) {
        const { changes } = JSON.parse(init.body)
        if (changes[0].provider === 'alpha') {
          assert.deepEqual(changes, [{ provider: 'alpha', id: 'm-one', visible: false }, { provider:'alpha', id:'m-three', visible:true }])
          throw new Error('boom')
        }
        assert.deepEqual(changes, [{ provider:'beta', id:'b-two', visible:true }])
        payload.hidden.pop()
        return json({ ok: true, hidden: payload.hidden })
      }
      if (String(url).endsWith('/display-models')) return json({ ok: true, groups: payload.providers.map(r =>
        ({provider:r.provider, models:r.eagerIds.map(id=>({id}))})), hidden:payload.hidden })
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
  const retried = panel.calls.slice(beforeRetry).filter(({ url }) => url.endsWith('/visibility'))
  assert.deepEqual(retried.map(({ body }) => JSON.parse(body).changes[0].provider), ['alpha'])
})

test('the normal filter shows normal models in place and returning to the original number clears the draft', async () => {
  const model = {
    provider: 'alpha', id: 'normal-model', name: 'Normal Model', issues: [], pending: false, level: 'partial', canWrite: true,
    fields: { contextWindow: { value: 20000 }, maxTokens: { value: 12000 }, input: { value: ['text'] }, reasoningEfforts: {} },
  }
  const panel = await mount({ view: view({ review: { pendingCount: 0, models: [model], history: [] } }) })
  panel.click('模型管理')
  panel.click('待处理')
  assert.doesNotMatch(panel.text(), /Normal Model/)
  const select = findAll(panel.tree, (node) => node.props['aria-label'] === '筛选当前状态')[0]
  select.props.onChange({ target: { value: 'none' } })
  panel.rerender()
  assert.match(panel.text(), /Normal Model/)
  assert.equal(panel.buttons('全部')[0].props['aria-pressed'], true)

  for (const value of ['15000', '12000']) {
    findAll(panel.tree, (n) => n.props['aria-label'] === '修改最大输出')[0].props.onClick()
    panel.rerender()
    const output = findAll(panel.tree, (node) => node.type === 'input' && node.props['aria-label'] === '最大输出')[0]
    output.props.onChange({ target: { value } })
    panel.rerender()
    panel.click('加入草稿')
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

const jsonResponse = (body) => ({ ok:true, status:200, headers:{get:()=>'application/json'}, json:async()=>body })
function managementFixture() {
  const payload = view()
  const provider = payload.providers[0]
  const id = 'm-one-fast'
  const candidate = { id, name: 'Flash Fast', contextWindow: 1000000, maxTokens: 384000, input: ['text'], api: provider.api, baseURL:provider.baseURL }
  provider.allowAdopt = true
  provider.allowProbe = true
  provider.adoptionCandidates = [candidate]
  provider.nameDrift = [{ id:'m-one', currentName:'1017', upstreamName:'1214' }]
  provider.check.added = [{ ...candidate, blocked: '待确认调用协议' }]
  const model = { provider:'alpha', id, name:candidate.name, installed:false, canAdopt:true, grade:'A', writeMode:'none', pending:true,
    fields: Object.fromEntries(['name','contextWindow','maxTokens','input'].map(k=>[k,{ candidate:candidate[k], candidateSource:'official', sources:{official:candidate[k]} }])) }
  payload.review = { models: [model], history: [], pendingCount:1 }
  return payload
}
const clickAria = (panel, label) => {
  const button = findAll(panel.tree, (n) => n.type==='button' && n.props['aria-label'] === label)[0]
  assert.ok(button && !button.props.disabled, label)
  button.props.onClick()
  panel.rerender()
}
async function confirmPanel(panel, label = '确认保存') {
  const button = panel.buttons(label)[0]
  assert.ok(button && !button.props.disabled, label)
  await button.props.onClick()
  panel.rerender()
}

test('management alone can adopt a blocked model, without a modal or implicit probe', async () => {
  const payload = managementFixture()
  const panel = await mount({view:payload, props:{expandedProvider:'alpha'}, fetch:async()=>jsonResponse({ok:true,view:payload})})
  assert.doesNotMatch(panel.text(), /Flash Fast|上游显示名已更新|临时接入|临时修正/)
  panel.click('模型管理 1')
  assert.match(panel.text(), /Flash Fast/)
  for (const label of ['连接设置','检查更新','自查','网络出口详情']) assert.equal(panel.buttons(label).length,0)
  clickAria(panel,'修改输入能力')
  assert.equal(panel.checkbox('文本').props.disabled,true)
  panel.toggle('图像')
  panel.toggle('文本')
  assert.equal(panel.checkbox('图像').props.disabled,true)
  panel.click('加入草稿')
  panel.click('预览临时接入')
  assert.match(panel.text(), /确认临时接入/)
  assert.equal(findAll(panel.tree, n=>n.type==='dialog').length,0)
  assert.equal(panel.calls.length,0)
  await confirmPanel(panel)
  assert.deepEqual(panel.calls.filter(c=>c.body).map(c=>c.url),['/model-sync/api/adopt'])
  const body = JSON.parse(panel.calls[0].body)
  assert.deepEqual(body.input,['image'])
  assert.equal(body.id,'m-one-fast')
  assert.equal(body.maxTokens,384000)
})

test('failed adoption leaves preview and draft available and never opens a blank dialog', async () => {
  const payload = managementFixture()
  const panel = await mount({view:payload, fetch:async url=>{
    if (url.endsWith('/adopt')) throw new Error('模拟写入失败')
    return jsonResponse({ok:true,view:payload})
  }})
  panel.click('模型管理 1')
  panel.click('预览临时接入')
  await confirmPanel(panel)
  assert.match(panel.text(),/模拟写入失败/)
  assert.match(panel.text(),/m-one-fast/)
  panel.click('返回配置')
  assert.equal(panel.buttons('预览临时接入')[0].props.disabled,false)
  assert.equal(findAll(panel.tree,n=>n.type==='dialog').length,0)
})

test('a field retains its local value until an explicit per-field decision and exact history excludes suffix IDs',async()=>{
  for (const [label,mode] of [['保留我的值','keep'],['仅采用这次','once'],['采用并跟随上游','follow']]) {
    const payload = managementFixture()
    const item = payload.review.models[0]
    Object.assign(item,{id:'m-one',name:'Flash',installed:true,writeMode:'override',fields:{
      name:{value:'Flash',editable:true},maxTokens:{value:200000,locked:true,editable:true,source:'user',candidate:1500000,candidateSource:'official',sources:{official:1500000,host:512000}},
    }})
    payload.review.history = ['m-one','m-one-fast'].map((model,i)=>({provider:'alpha',model,title:'record-'+i,type:'field'}))
    const panel = await mount({view:payload,fetch:async()=>jsonResponse({ok:true,view:payload})})
    panel.click('模型管理 1')
    assert.match(panel.text(),/200,000/)
    assert.match(panel.text(),/1,500,000/)
    panel.click(label)
    panel.click('预览并保存')
    assert.equal(panel.calls.length,0)
    await confirmPanel(panel)
    assert.deepEqual(JSON.parse(panel.calls[0].body).changes,{maxTokens:{mode,value:mode==='keep'?200000:1500000,candidateSource:'official'}})
    assert.ok(panel.calls[0].url.endsWith('/override'))
    panel.click('查看相关记录')
    assert.match(panel.text(),/record-0/)
    assert.doesNotMatch(panel.text(),/record-1/)
    panel.click('查看模型信息')
    assert.match(panel.text(),/200,000/)
  }
})

test('retirement and reversion are independently previewed and target only the selected record',async()=>{
  for(const temporary of [true,false]){
    const payload=managementFixture()
    const item=payload.review.models[0]
    Object.assign(item,{installed:true,writeMode:temporary?'adopt':'override',id:'m-one',provider:temporary?'derived':'alpha'})
    payload.adoptions=temporary?{providers:[{provider:'derived',sourceProvider:'alpha',modelId:'m-one',status:'active'}]}:{overrides:[{provider:'alpha',modelId:'m-one',field:'name',value:'Flash'}]}
    const panel=await mount({view:payload,fetch:async()=>jsonResponse({ok:true,view:payload})})
    panel.click('模型管理 1')
    panel.click(temporary?'清理临时接入':'撤销临时修正')
    assert.equal(panel.calls.length,0)
    await confirmPanel(panel,'确认操作')
    assert.equal(panel.calls[0].url,'/model-sync/api/'+(temporary?'retire-adoption':'override-revert'))
    assert.equal(JSON.parse(panel.calls[0].body).provider,item.provider)
  }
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

test('a legacy display correction can switch to scheduled follow when upstream still agrees', async () => {
  const payload = managementFixture()
  const model = payload.review.models[0]
  const value = 'Flash 1214'
  Object.assign(model, { installed:true, id:'m-one', writeMode:'override', canAdopt:false,
    fields:{ name:{ value, candidate:value, candidateSource:'official', editable:true } } })
  payload.adoptions = { overrides:[{ provider:'alpha', modelId:'m-one', field:'name', mode:'temporary', value }] }
  const panel = await mount({ view:payload, fetch:async()=>jsonResponse({ok:true,view:payload}) })
  panel.click('模型管理 1')
  assert.match(panel.text(),/沿用临时修正/)
  panel.click('采用并跟随上游')
  panel.click('预览并保存')
  await confirmPanel(panel)
  assert.deepEqual(JSON.parse(panel.calls[0].body).changes,{name:{value,mode:'follow',candidateSource:'official'}})
})

test('a provider suggestion alone cannot authorize a rejected route', async () => {
  const payload = managementFixture()
  payload.review.models[0].canAdopt = false
  const panel = await mount({view:payload})
  panel.click('模型管理 1')
  assert.equal(panel.buttons('预览临时接入').length,0)
  assert.equal(panel.buttons('预览接入')[0].props.disabled,true)
  assert.equal(findAll(panel.tree,n=>n.props['aria-label']==='修改输入能力').length,0)
  assert.equal(panel.calls.length,0)
})

test('ignoring a pending addition reports the decision without claiming installation',async()=>{
  const payload = managementFixture()
  payload.review.models[0].canIgnore = true
  const panel = await mount({view:payload,fetch:async()=>jsonResponse({ok:true,view:payload})})
  panel.click('模型管理 1')
  panel.click('忽略本次')
  await confirmPanel(panel)
  assert.equal(JSON.parse(panel.calls[0].body).decision,'ignore')
  assert.match(panel.text(),/已忽略本次提醒/)
  assert.doesNotMatch(panel.text(),/已接入。在/)
})

test('only selection mounts network controls and their popovers, even after a round trip', async () => {
  const panel = await mount({ view: managementFixture() })
  const selectionOnly = (expected) => {
    for (const name of ['连接设置', '自查', '检查更新', '网络出口详情', '立即同步']) {
      assert.equal(panel.buttons(name).length, expected, name)
    }
    for (const id of ['dsh-ms-proxy-label', 'dsh-ms-details', 'dsh-ms-selfcheck']) {
      assert.equal(findAll(panel.tree, (node) => node.props.id === id).length, expected, id)
    }
  }
  selectionOnly(1)
  panel.click('模型管理 1')
  selectionOnly(0)
  assert.equal(panel.buttons('一键应用所有上游更新').length, 1)
  panel.click('同步历史')
  selectionOnly(0)
  assert.equal(panel.buttons('一键应用所有上游更新').length, 0)
  assert.match(panel.text(), /应用上游更新/)
  panel.click('模型选择')
  selectionOnly(1)
  assert.equal(panel.calls.length, 0)
})

test('upstream check and apply are distinct, span all providers and explain partial results', async () => {
  const payload = managementFixture()
  const panel = await mount({ view: payload, fetch: async url => {
    const row = { provider: 'alpha', status: 'error', reason: '供应商目录不完整' }
    if (url.endsWith('/check')) return jsonResponse({ ok: true, view: payload, results: [row], sync: { incomplete: [row] } })
    if (url.endsWith('/apply-upstream')) return jsonResponse({ ok: true, view: payload, sync: {
      updated: 5, locked: 3, skipped: 1, incomplete: [row], details: [
        { ...row, updated: 0, locked: 0, skipped: 0 },
        { provider: 'beta', status: 'ok', updated: 5, locked: 3, skipped: 1, skipReasons: [{reason:'容量限制冲突',count:1}] },
      ],
    } })
    return jsonResponse({ ok: true, view: payload })
  } })
  panel.click('模型管理 1')
  const filter = findAll(panel.tree, n => n.props['aria-label'] === '筛选供应商')[0]
  filter.props.onChange({target:{value:'alpha'}})
  panel.rerender()
  await confirmPanel(panel, '检查上游')
  assert.match(panel.text(), /未改动模型配置.*alpha.*供应商目录不完整/)
  await confirmPanel(panel, '一键应用所有上游更新')
  assert.match(panel.text(), /1 个供应商未完成.*更新 5 项.*保留人工设置 3 项.*跳过 1 项.*alpha.*供应商目录不完整.*beta.*容量限制冲突 1 项/)
  assert.deepEqual(panel.calls.filter(c=>c.body).map(c=>[c.url, c.body]), [
    ['/model-sync/api/check','{}'], ['/model-sync/api/apply-upstream','{}'],
  ])
  assert.equal(findAll(panel.tree, n => n.props['aria-label'] === '筛选供应商')[0].props.value,'alpha')
  clickAria(panel,'关闭上游更新结果')
  assert.doesNotMatch(panel.text(), /供应商目录不完整/)
})

test('unfinished edits and previews block refresh and bulk updates without dropping drafts', async () => {
  const panel = await mount({ view: managementFixture() })
  panel.click('模型管理 1')
  const verify = (disabled) => {
    for (const label of ['检查上游', '一键应用所有上游更新']) {
      const button = panel.buttons(label)[0]
      assert.equal(button.props.disabled, disabled)
      if (disabled) button.props.onClick()
    }
    if (disabled) assert.match(panel.text(), /请先完成或放弃模型编辑/)
  }
  verify(false)
  clickAria(panel,'修改输入能力')
  verify(true)
  panel.toggle('图像')
  panel.click('加入草稿')
  verify(true)
  panel.click('模型选择')
  assert.equal(panel.buttons('检查更新')[0].props.disabled,true)
  assert.equal(panel.buttons('检查更新')[0].props.title,'请先在模型管理完成或放弃编辑。')
  panel.click('模型管理 1')
  panel.click('预览临时接入')
  verify(true)
  panel.click('返回配置')
  panel.click('放弃修改')
  verify(false)
  panel.click('＋ 新增模型')
  verify(true)
  assert.equal(panel.calls.length, 0)
})

function managementInput(panel, label, value) {
  const input = findAll(panel.tree, (node) => node.type === 'input' && node.props['aria-label'] === label)[0]
  assert.ok(input, label)
  if (value === undefined) return input.props.value
  assert.ok(!input.props.disabled, label)
  input.props.onChange({ target: { value } })
  panel.rerender()
}

test('nested history jumps preserve both unsaved edits and the original new model', async () => {
  const payload = managementFixture()
  const first = payload.review.models[0]
  payload.review.models.push({ ...first, id: 'second' })
  payload.review.history = payload.review.models.map(({ id, provider }) => ({ model: id, provider, title: id, type: 'field' }))
  const panel = await mount({ view: payload })
  panel.click('模型管理 1')
  panel.click('＋ 新增模型')
  managementInput(panel, '模型 ID', 'manual-xyz')
  panel.click('同步历史')
  panel.click('查看模型信息')
  clickAria(panel, '修改输入能力')
  panel.toggle('图像')
  panel.click('查看相关记录')
  panel.click('查看模型信息')
  assert.equal(panel.checkbox('图像').props.checked, true, 'returning to the same row keeps its editor')
  panel.click('同步历史')
  panel.click('查看模型信息', 1)
  await confirmPanel(panel, '返回未完成的编辑')
  assert.equal(panel.checkbox('图像').props.checked, true)
  panel.click('加入草稿')
  await confirmPanel(panel, '返回未完成的编辑')
  assert.equal(managementInput(panel, '模型 ID'), 'manual-xyz')
  assert.match(panel.text(), /2 份草稿/)
  panel.click('取消新增')
  assert.match(panel.text(), /1 份草稿/)
  assert.equal(panel.calls.length, 0)
})

test('a disappeared candidate draft can be discarded explicitly without clearing a paused new model', async () => {
  const payload = managementFixture()
  payload.review.history = [{ model: 'm-one-fast', provider: 'alpha', type: 'field', title: 'record' }]
  const latest = structuredClone(payload)
  latest.review.models = []
  const panel = await mount({ view: payload, fetch: async (url) => {
    if (url.endsWith('/adopt')) throw new Error('目标已变化')
    return jsonResponse({ ok: true, view: latest })
  } })
  panel.click('模型管理 1')
  panel.click('＋ 新增模型')
  managementInput(panel, '模型 ID', 'later')
  panel.click('同步历史')
  panel.click('查看模型信息')
  clickAria(panel, '修改输入能力')
  panel.toggle('图像')
  panel.click('加入草稿')
  panel.click('预览临时接入')
  await confirmPanel(panel)
  panel.click('返回目录')
  assert.match(panel.text(), /alpha \/ m-one-fast 已不在目录中/)
  assert.match(panel.text(), /2 份草稿/)
  assert.equal(panel.buttons('检查上游')[0].props.disabled, true)
  await confirmPanel(panel, '放弃这份失效草稿')
  assert.match(panel.text(), /1 份草稿/)
  assert.equal(panel.buttons('放弃这份失效草稿').length, 0)
  await confirmPanel(panel, '返回未完成的编辑')
  assert.equal(managementInput(panel, '模型 ID'), 'later')
  panel.click('取消新增')
  for (const label of ['检查上游', '一键应用所有上游更新']) assert.equal(panel.buttons(label)[0].props.disabled, false)
  assert.equal(panel.calls.length, 2)
})

test('a new model must recheck a revised source and cannot silently move to another provider', async () => {
  for (const removed of [false, true]) {
    const payload = managementFixture()
    payload.providers[0].revision = 7
    const latest = structuredClone(payload)
    Object.assign(latest.providers[0], { revision: 8, baseURL: 'https://alpha.test/v2' })
    latest.providers[1].allowAdopt = true
    if (removed) latest.providers.shift()
    const panel = await mount({ view: payload, fetch: async (url, init) => {
      if (url.endsWith('/adopt') && JSON.parse(init.body).revision === 7) throw new Error('配置已变化')
      return jsonResponse({ ok: true, view: latest })
    } })
    panel.click('模型管理 1')
    panel.click('＋ 新增模型')
    managementInput(panel, '模型 ID', 'manual-xyz')
    managementInput(panel, '调用地址', 'https://alpha.test/custom')
    for (const [field, value] of [['上下文窗口', '10000'], ['最大输出', '500']]) {
      clickAria(panel, '修改' + field)
      managementInput(panel, field, value)
      panel.click('加入草稿')
    }
    panel.click('预览临时接入')
    await confirmPanel(panel)
    assert.equal(panel.buttons('确认保存')[0].props.disabled, true)
    panel.click('返回配置')
    assert.equal(panel.buttons('预览临时接入')[0].props.disabled, true)
    assert.equal(managementInput(panel, '模型 ID'), 'manual-xyz')
    assert.equal(managementInput(panel, '调用地址'), 'https://alpha.test/custom')
    assert.equal(panel.calls.length, 2)
    if (removed) {
      assert.match(panel.text(), /原供应商已不可用/)
      assert.equal(panel.buttons('按最新配置重新核对').length, 0)
      const provider = findAll(panel.tree, (node) => node.props['aria-label'] === '新增到供应商')[0]
      assert.equal(provider.props.disabled, true)
      assert.equal(provider.props.value, 'alpha')
      assert.doesNotMatch(textOf(provider), /locked/)
      continue
    }
    assert.match(panel.text(), /https:\/\/alpha\.test\/v2/)
    await confirmPanel(panel, '按最新配置重新核对')
    await confirmPanel(panel, '预览临时接入')
    assert.equal(panel.calls.length, 2, 'rechecking and previewing are local')
    await confirmPanel(panel)
    const requests = panel.calls.filter(({ body }) => body).map(({ body }) => JSON.parse(body))
    assert.deepEqual(requests.map(({ revision }) => revision), [7, 8])
    assert.deepEqual(requests[1], { ...requests[0], revision: 8 })
  }
})

test('management schedule updates the existing shared setting without also applying or probing', async () => {
  let payload = { ...managementFixture(), schedule:{enabled:false,hour:13} }
  const panel = await mount({ view:payload, fetch:async (url, init)=>{
    assert.match(url, /\/settings$/)
    payload = { ...payload, ...JSON.parse(init.body) }
    return jsonResponse({ok:true,view:payload})
  } })
  panel.click('模型管理 1')
  const change = async (label,target) => {
    await findAll(panel.tree, n => n.props['aria-label'] === label)[0].props.onChange({target})
    panel.rerender()
  }
  assert.equal(panel.checkbox('自动检查并应用').props.checked,false)
  await change('自动检查并应用',{checked:true})
  assert.equal(panel.checkbox('自动检查并应用').props.checked,true)
  await change('自动检查时间',{value:'0'})
  panel.click('模型选择')
  assert.equal(panel.checkbox('定时检查').props.checked, true)
  panel.click('模型管理 1')
  await change('自动检查并应用',{checked:false})
  assert.deepEqual(panel.calls.map(c=>JSON.parse(c.body)), [
    {schedule:{enabled:true,hour:13}}, {schedule:{enabled:true,hour:0}}, {schedule:{enabled:false,hour:0}},
  ])
})

test('failed bulk refresh stays readable with no matches, without claiming success', async () => {
  const panel = await mount({view:managementFixture(),fetch:async()=>{throw new Error('模拟更新失败')}})
  panel.click('模型管理 1')
  findAll(panel.tree, n => n.props['aria-label'] === '搜索管理模型')[0].props.onChange({target:{value:'xyz-missing'}})
  panel.rerender()
  await confirmPanel(panel, '一键应用所有上游更新')
  assert.match(panel.text(), /模拟更新失败.*没有符合筛选的模型/)
  assert.equal(findAll(panel.tree, n => n.props.role === 'alert').length, 1)
  assert.doesNotMatch(panel.text(), /检查完成|未改动模型配置|保留人工设置 0 项/)
})

test('scheduled results distinguish automatic inheritance from models edited by the user', async () => {
  const view = managementFixture()
  const item = view.review.models[0]
  Object.assign(item,{installed:true,writeMode:'override',canAdopt:false})
  view.adoptions = { overrides: [{provider:item.provider,modelId:item.id,field:'name',mode:'follow',value:item.name}] }
  view.metadata = { lastSync: { reason:'schedule', source:'upstream', updated:1, locked:2, skipped:0 } }
  const panel = await mount({view})
  panel.click('模型管理 1')
  assert.match(panel.text(), /自动更新.*更新 1 项.*保留人工设置 2 项/)
  assert.match(panel.text(), /撤销跟随更新/)
  panel.click('我改过')
  assert.match(panel.text(), /没有符合筛选的模型/)
  panel.click('全部')
  assert.match(panel.text(), /Flash Fast/)
  assert.equal(panel.calls.length, 0)
})
