import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import vm from 'node:vm'

import { Controller } from '../lib/controller.js'

// Mount the browser bundle through its public settings slot. Effects are
// unnecessary here: the view is seeded and all HTTP responses are in memory.
async function mountPicker(view, reply) {
  const source = await readFile(new URL('../lib/client.js', import.meta.url), 'utf8')
  const calls = []
  const state = []
  let cursor, Panel
  const React = {
    createElement: (type, props, ...children) => typeof type === 'function'
      ? type({ ...props, children }) : { type, props: props ?? {}, children },
    Fragment: 'fragment',
    useState(value) {
      const i = cursor++
      if (i === state.length) state.push(typeof value === 'function' ? value() : value)
      return [state[i], (next) => { state[i] = typeof next === 'function' ? next(state[i]) : next }]
    },
    useRef: (value) => React.useState({ current: value })[0],
    useEffect: () => {},
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
  }
  const slots = { inject: (_, factory) => factory(), register: (_, component) => { Panel = component } }
  vm.runInNewContext(source, {
    window: { __ModuleLoader__: { load: ({ factory }) => factory(() => React).apply({ slots }) } },
    setTimeout, clearTimeout, URL,
    fetch: async (url, init) => {
      const body = init.body && JSON.parse(init.body)
      const verb = url.split('/').at(-1)
      if (init.method === 'POST') calls.push({ verb, body })
      return Response.json(await reply(verb, body))
    },
  })
  const render = () => {
    cursor = 0
    const nodes = []
    function visit(node) {
      if (Array.isArray(node)) return node.forEach(visit)
      if (node?.props) { nodes.push(node); visit(node.children) }
    }
    visit(Panel({ view, expandedProvider: view.providers[0].provider }))
    return nodes
  }
  const find = (predicate) => {
    const node = render().find(predicate)
    assert.ok(node, 'missing selection control: ' + predicate)
    return node
  }
  const button = (text) => find(n => n.type === 'button' && n.children[0] === text).props
  const models = () => render().filter(n => n.props['data-model']).map(n => n.props['data-model'])
  const search = (value) => find(n => n.props.type === 'search').props.onChange({ target: { value } })
  return { calls, render, find, button, models, search }
}

const provider = 'opencode-go'
const installed = ['deepseek-flash', 'deepseek-pro', 'qwen-3']
const discovered = [{ id: 'new' }, { id: 'new-fast', blocked: '待确认协议' }]
const hidden = [[provider, installed[1]], [provider, installed[2]]]
const view = {
  providers: [{
    provider, displayName: 'OpenCode Go', eagerIds: installed,
    check: { status: 'ok', catalog: [...installed.map(id => ({ id })), ...discovered], added: discovered },
    nameDrift: [{ id: installed[0], currentName: '1017', upstreamName: '1214' }],
    adoptionCandidates: [discovered[1]],
  }],
  hidden,
}

test('selection only lists installed models and keeps filtered changes separate from provider-wide actions', async () => {
  const panel = await mountPicker(view)
  assert.deepEqual(panel.models(), installed)
  assert.equal(panel.render().some(n => /adopt-(trigger|banner|dialog)/.test(n.props.className)), false)
  const toggle = panel.find(n => n.props['aria-label']?.includes('DeepSeek 当前筛选')).props
  const box = {}
  toggle.ref(box)
  assert.equal(box.indeterminate, true)
  toggle.onChange({ target: { checked: true } })
  assert.equal(panel.button('全选').disabled, false)
  panel.button('放弃更改').onClick()
  panel.search('deepseek')
  assert.deepEqual(panel.models(), installed.slice(0, 2))
  panel.button('勾选筛选结果（1）').onClick()
  panel.button('全选').onClick()
  panel.search('')
  assert.equal(panel.button('全选').disabled, true)
  panel.button('未显示').onClick()
  assert.deepEqual(panel.models(), installed.slice(1), 'the filter uses saved state until commit')
  panel.button('全不选').onClick()
  assert.equal(panel.button('全不选').disabled, true)
  assert.deepEqual(panel.calls, [])
})

test('saving never adds a model, preserves failed drafts, and trusts the refreshed host catalog', async () => {
  let fail = true
  const panel = await mountPicker(view, (verb) => {
    if (verb === 'view') return { ok: true, view }
    if (verb === 'display-models') return {
      ok: true, hidden: fail ? hidden : [], groups: [{ provider, models: (fail ? installed : installed.slice(0, 2)).map(id => ({ id })) }],
    }
    return fail ? { ok: false, error: '拒绝修改' } : { ok: true, hidden: [] }
  })
  panel.button('全选').onClick()
  const request = { verb: 'visibility', body: { changes: installed.slice(1).map(id => ({ provider, id, visible: true })) } }
  const save = panel.button('保存模型选择').onClick
  await Promise.all([save(), save()])
  assert.deepEqual(panel.calls, [request])
  assert.equal(panel.button('保存模型选择').disabled, false)
  fail = false
  await panel.button('保存模型选择').onClick()
  assert.deepEqual(panel.calls, [request, request])
  assert.deepEqual(panel.models(), installed.slice(0, 2))
  assert.equal(panel.button('保存模型选择').disabled, true)
})

test('a retry omits vanished models and preserves the remaining visibility changes', async () => {
  let fail = true
  const panel = await mountPicker(view, (verb) => {
    if (verb === 'view') return { ok: true, view }
    if (verb === 'display-models') return {
      ok: true, hidden: fail ? hidden : [], groups: [{ provider, models: installed.slice(0, 2).map(id => ({ id })) }],
    }
    return fail ? { ok: false, error: '模型清单已变化' } : { ok: true, hidden: [] }
  })
  panel.button('全选').onClick()
  await panel.button('保存模型选择').onClick()
  assert.deepEqual(panel.models(), installed.slice(0, 2))
  fail = false
  await panel.button('保存模型选择').onClick()
  assert.equal(panel.calls.length, 2)
  assert.deepEqual(panel.calls[1], { verb: 'visibility', body: { changes: [{ provider, id: installed[1], visible: true }] } })
  assert.match(panel.find(n => n.props.role === 'alert').props.title, /1 项已不在当前模型清单/)
  assert.equal(panel.button('保存模型选择').disabled, true)
})

test('a DeepSeek Account replacement is allowed in either order, but hiding the last model still fails', async () => {
  const provider = 'deepseek-account'
  const llm = {
    listProviders: () => [{ id: provider }],
    listModels: () => [{ id: 'a' }, { id: 'b' }],
  }
  const controller = Object.create(Controller.prototype)
  controller.ctx = { get: name => name === 'llm' ? llm : undefined }
  controller.store = { data: { hiddenModels: [[provider, 'b']] }, save: async () => {} }
  const changes = [{ provider, id: 'a', visible: false }, { provider, id: 'b', visible: true }]
  for (const order of [changes, changes.toReversed()]) {
    controller.store.data.hiddenModels = [[provider, 'b']]
    const result = await controller.setVisibility(order)
    assert.deepEqual(result.hidden, [[provider, 'a']])
    await assert.rejects(controller.setVisibility([{ provider, id: 'b', visible: false }]), /至少保留一个/)
    assert.deepEqual(controller.visibility(), [[provider, 'a']])
  }
})
