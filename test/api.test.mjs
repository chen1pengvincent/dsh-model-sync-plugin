/**
 * The panel's HTTP surface, exercised the way the browser will call it.
 *
 * These tests pin the two properties a mis-typed route could silently break:
 * every documented verb answers, and an unknown verb answers 404 instead of
 * falling through to something that writes.
 */

import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'

import { registerApi } from '../lib/api.js'

/** A controller stub that records which action the API called. */
function stubController() {
  const calls = []
  const view = { providers: [], foreign: [], proxy: { enabled: false }, schedule: { enabled: false, hour: 9 } }
  return {
    calls,
    logger: { error() {} },
    async view() { return view },
    async check(body) { calls.push(['check', body]); return { results: [] } },
    async applyUpstream(body) { calls.push(['apply-upstream', body]); return { results: [], sync: { updated: 0 } } },
    async apply(body) { calls.push(['apply', body]); return { written: ['x'] } },
    async remove(body) { calls.push(['remove', body]); return { removed: body.id } },
    async ignore(body) { calls.push(['ignore', body]); return { ignored: body.ids } },
    async restore(body) { calls.push(['restore', body]); return {} },
    async cleanup(body) { calls.push(['cleanup', body]); return { removed: body.providers } },
    async settings(body) { calls.push(['settings', body]); return view },
    async adoptModel(body) { calls.push(['adopt', body]); return { adopted: { provider: 'p', modelId: body.id } } },
    async overrideField(body) { calls.push(['override', body]); return { field: body.field } },
    async revertOverride(body) { calls.push(['override-revert', body]); return { removed: [body.field] } },
    async retireAdoption(body) { calls.push(['retire-adoption', body]); return { removed: true } },
  }
}

/** Mount the API and return a function that performs one request. */
function mount(controller) {
  let registered
  const webServer = {
    register(options) { registered = options; return () => {} },
  }
  registerApi(webServer, controller)
  assert.equal(registered.kind, 'prefix')
  assert.equal(registered.path, '/model-sync')
  assert.equal(registered.auth, 'required')

  return async function request(method, url, body, headers) {
    const request_ = Object.assign(
      Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]),
      { method, url, headers },
    )
    /** @type {any} */
    const response = {
      status: 0,
      headers: undefined,
      body: '',
      writeHead(status, headers) { this.status = status; this.headers = headers },
      end(chunk) { this.body = chunk === undefined ? '' : String(chunk) },
    }
    await registered.handler(request_, response)
    return { status: response.status, json: response.body === '' ? undefined : JSON.parse(response.body) }
  }
}

test('GET view answers with the panel payload', async () => {
  const controller = stubController()
  const request = mount(controller)
  const reply = await request('GET', '/model-sync/api/view')
  assert.equal(reply.status, 200)
  assert.equal(reply.json.ok, true)
  assert.deepEqual(reply.json.view.providers, [])
})

test('each documented verb reaches its controller method with the body', async () => {
  const controller = stubController()
  const request = mount(controller)
  const cases = [
    ['check', { provider: 'google' }],
    ['apply-upstream', {}],
    ['apply', { provider: 'google', ids: ['a'] }],
    ['remove', { provider: 'google', id: 'a' }],
    ['ignore', { provider: 'google', ids: ['a'] }],
    ['restore', { provider: 'google' }],
    ['cleanup', { providers: ['x'] }],
    ['settings', { schedule: { enabled: true, hour: 9 } }],
    ['adopt', { provider: 'opencode-go', id: 'deepseek-v4.1-flash-fast', api: 'openai-completions' }],
    ['override', { provider: 'opencode-go', id: 'deepseek-v4.1-flash', field: 'name', value: 'DeepSeek V4.1 Flash 1214' }],
    ['override-revert', { provider: 'opencode-go', id: 'deepseek-v4.1-flash', field: 'name' }],
    ['retire-adoption', { provider: 'opencode-go-adopted-deepseek-v4-1-flash-fast' }],
  ]
  for (const [verb, body] of cases) {
    const reply = await request('POST', `/model-sync/api/${verb}`, body)
    assert.equal(reply.status, 200, `${verb} should answer 200`)
    assert.equal(reply.json.ok, true, `${verb} should answer ok`)
  }
  assert.deepEqual(controller.calls.map(([name]) => name), cases.map(([verb]) => verb))
})

test('apply-upstream requires a distinct empty POST and check cannot request the writer', async () => {
  const controller = stubController()
  const request = mount(controller)
  const forged = { reason: 'schedule', applyUpdates: true, provider: 'google' }
  assert.equal((await request('POST', '/model-sync/api/check', forged)).status, 200)
  assert.equal(controller.calls[0][1].reason, 'manual')
  assert.equal(controller.calls[0][1].applyUpdates, undefined)
  assert.equal((await request('GET', '/model-sync/api/apply-upstream')).status, 405)
  assert.equal((await request('POST', '/model-sync/api/apply-upstream', forged)).status, 400)
  assert.equal((await request('POST', '/model-sync/api/apply-upstream', {}, { origin: 'https://other.example' })).status, 403)
  assert.equal(controller.calls.length, 1)
  const applied = await request('POST', '/model-sync/api/apply-upstream', {})
  assert.equal(applied.status, 200)
  assert.equal(applied.json.sync.updated, 0)
  assert.deepEqual(Object.keys(controller.calls[1][1]), ['signal'])
  assert.ok(controller.calls[1][1].signal instanceof AbortSignal)
})

test('browser cross-site writes are refused before the controller sees them', async () => {
  const controller = stubController()
  const request = mount(controller)

  const crossOrigin = await request('POST', '/model-sync/api/check', { provider: 'google' }, {
    origin: 'https://evil.example',
    'content-type': 'application/json',
  })
  assert.equal(crossOrigin.status, 403)
  assert.equal(crossOrigin.json.ok, false)

  const crossSite = await request('POST', '/model-sync/api/check', { provider: 'google' }, {
    'sec-fetch-site': 'cross-site',
    'content-type': 'application/json',
  })
  assert.equal(crossSite.status, 403)

  const textPlain = await request('POST', '/model-sync/api/check', { provider: 'google' }, {
    origin: 'http://127.0.0.1:53186',
    'content-type': 'text/plain',
  })
  assert.equal(textPlain.status, 415)
  assert.equal(controller.calls.length, 0, 'no refused request may reach the controller')
})

test('an unknown verb answers 404 and calls nothing', async () => {
  const controller = stubController()
  const request = mount(controller)
  const reply = await request('POST', '/model-sync/api/apply-all-the-things', {})
  assert.equal(reply.status, 404)
  assert.equal(reply.json.ok, false)
  assert.equal(controller.calls.length, 0)
})

test('a safe error keeps its sentence, an unsafe one does not leak', async () => {
  const controller = stubController()
  controller.apply = async () => {
    throw Object.assign(new Error('internal detail'), { status: 409, safe: true, publicMessage: 'check this provider before applying' })
  }
  controller.check = async () => { throw new Error('secret-bearing message') }
  const request = mount(controller)

  const safe = await request('POST', '/model-sync/api/apply', { provider: 'google' })
  assert.equal(safe.status, 409)
  assert.equal(safe.json.error, 'check this provider before applying')

  const unsafe = await request('POST', '/model-sync/api/check', {})
  assert.equal(unsafe.status, 500)
  assert.ok(!unsafe.json.error.includes('secret-bearing'), 'upstream detail must not reach the browser')
})

test('GET on a POST-only verb is refused', async () => {
  const controller = stubController()
  const request = mount(controller)
  const reply = await request('GET', '/model-sync/api/apply')
  assert.equal(reply.status, 405)
  assert.equal(controller.calls.length, 0)
})

test('a body that is not a JSON object is rejected', async () => {
  const controller = stubController()
  const request = mount(controller)
  const reply = await request('POST', '/model-sync/api/check', ['not', 'an', 'object'])
  assert.equal(reply.status, 400)
  assert.equal(controller.calls.length, 0)
})

test('every verb the panel sends has a handler on this side', async () => {
  // A button wired to a verb the host half does not know is a dead button that
  // still shows a toast -- the failure is invisible in any single-file test.
  const [client, api] = await Promise.all([
    readFile(new URL('../lib/client.js', import.meta.url), 'utf8'),
    readFile(new URL('../lib/api.js', import.meta.url), 'utf8'),
  ])
  const verbs = new Set()
  // act() labels busy state; the actual methods come from calls, preview
  // plans and the management page's dedicated upstream action.
  for (const match of client.matchAll(/\b(?:call|plan|upstreamAction)\('([a-z-]+)'/g)) verbs.add(match[1])
  assert.ok(verbs.size >= 10, `expected the panel to use the api, saw ${String(verbs.size)} verbs`)
  for (const verb of verbs) {
    assert.ok(api.includes(`'${verb}'`), `the api has no handler for the verb "${verb}"`)
  }
})

test('the panel outbound switch reaches the controller when bili is absent', async () => {
  const controller = stubController()
  const request = mount(controller)
  for (const enabled of [false, true]) {
    const response = await request('POST', '/model-sync/api/settings', {outbound: {enabled}})
    assert.equal(response.status, 200)
    assert.deepEqual(controller.calls.at(-1)[1].outbound, { enabled })
    assert.equal(controller.calls.at(-1)[1].bili, undefined)
  }
})

test('bili actions expose the public diagnostic view and action status only', async () => {
  const controller = stubController()
  const publicBili = { written: 1, rows: [{proxy: 'http://localhost:1234'}] }
  controller.view = async () => ({ bili: publicBili })
  controller.syncBili = controller.revokeBili = async () => ({
    status: 'verified', written: [{ written: { proxy: 'http://user:fixture-private@localhost:1234' } }],
  })
  const request = mount(controller)
  for (const verb of ['bili', 'bili-revoke']) {
    const response = await request('POST', '/model-sync/api/' + verb, {})
    assert.equal(response.status, 200)
    assert.deepEqual(response.json.bili, { ...publicBili, status: 'verified' })
    assert.doesNotMatch(JSON.stringify(response.json), /fixture-private/)
  }
})

test('an unreadable ledger answers a readable 503 instead of a 500 (B2)', async () => {
  const ledgerError = Object.assign(new Error('EACCES'), {
    code: 'LEDGER_UNREADABLE',
    status: 503,
    safe: true,
    publicMessage: '账本无法读取（EACCES）。为保护你的隐藏选择与同步记录，本次不会写入任何状态。',
  })
  const controller = {
    logger: { warn() {}, error() {} },
    get ledgerReady() { return Promise.reject(ledgerError) },
    async view() { throw new Error('must not be reached') },
  }
  const request = mount(controller)
  const reply = await request('GET', '/model-sync/api/view')
  assert.equal(reply.status, 503)
  assert.equal(reply.json.ok, false)
  assert.match(reply.json.error, /账本无法读取/)
  assert.doesNotMatch(reply.json.error, /model-sync plugin failed/)
})

test('MH-02: same-origin browser writes under a trusted external authority are admitted', async () => {
  const controller = stubController()
  const request = mount(controller)
  const trusted = await request('POST', '/model-sync/api/check', { provider: 'google' }, {
    origin: 'https://app.example',
    host: 'app.example',
    'content-type': 'application/json',
  })
  assert.equal(trusted.status, 200, JSON.stringify(trusted.json))
  assert.equal(controller.calls.length, 1, 'the DSH trusted-host deployment must reach the controller')

  const mismatched = await request('POST', '/model-sync/api/check', { provider: 'google' }, {
    origin: 'https://evil.example',
    host: 'app.example',
    'content-type': 'application/json',
  })
  assert.equal(mismatched.status, 403)
  assert.equal(controller.calls.length, 1, 'a cross-origin write still never reaches the controller')
})

test('MH-09: a settings conflict is a readable 409, not a generic 500', async () => {
  const controller = stubController()
  controller.restore = async () => {
    throw Object.assign(new Error('settings namespace changed since it was read'), { name: 'SettingsConflictError', code: 'SETTINGS_CONFLICT' })
  }
  const request = mount(controller)
  const reply = await request('POST', '/model-sync/api/restore', { provider: 'google' })
  assert.equal(reply.status, 409)
  assert.match(reply.json.error, /刷新后重试/)
  assert.doesNotMatch(reply.json.error, /model-sync plugin failed/)
})

test('MH-09: a route owned by a home patch or overlay reports why it cannot be written', async () => {
  const controller = stubController()
  controller.apply = async () => {
    throw new Error('Configuration for "google" is overridden by a home patch or command-line overlay')
  }
  const request = mount(controller)
  const reply = await request('POST', '/model-sync/api/apply', { provider: 'google' })
  assert.equal(reply.status, 409)
  assert.match(reply.json.error, /home patch/)
  assert.match(reply.json.error, /overlay/)
  assert.doesNotMatch(reply.json.error, /model-sync plugin failed/)
})

test('MH-09: an unexpected runtime failure leaves a readable trace on disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'model-sync-api-error-'))
  try {
    const controller = stubController()
    controller.store = { dir }
    controller.apply = async () => { throw new Error('secret-bearing runtime detail') }
    const request = mount(controller)
    const reply = await request('POST', '/model-sync/api/apply', { provider: 'google' })
    assert.equal(reply.status, 500)
    assert.doesNotMatch(reply.json.error, /secret-bearing/)
    assert.match(reply.json.error, /last-runtime-error\.txt/)
    const trace = await readFile(join(dir, 'last-runtime-error.txt'), 'utf8')
    assert.match(trace, /secret-bearing runtime detail/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/* ─────────────── F5: request cancellation wiring ─────────────── */

/**
 * Like `mount`, but with a response that supports `once('close')`/`off` so the
 * test can simulate a client disconnect before the response ends.
 */
async function mountControlled(controller, { url, body, before } = {}) {
  let registered
  const webServer = { register(options) { registered = options; return () => {} } }
  registerApi(webServer, controller)
  const listeners = new Map()
  const response = {
    status: 0,
    headers: undefined,
    body: '',
    writableEnded: false,
    destroyed: false,
    once(event, listener) {
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(listener)
      return this
    },
    off(event, listener) {
      listeners.get(event)?.delete(listener)
      return this
    },
    emitClose() {
      for (const listener of [...(listeners.get('close') ?? [])]) listener()
    },
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk); this.writableEnded = true },
  }
  const request = Object.assign(
    Readable.from([Buffer.from(JSON.stringify(body ?? {}))]),
    { method: 'POST', url, headers: { 'content-type': 'application/json' } },
  )
  const handling = registered.handler(request, response)
  if (before !== undefined) await before(response)
  await handling
  return { status: response.status, json: response.body === '' ? undefined : JSON.parse(response.body), response }
}

test('F5: a check client disconnect aborts the controller signal and answers 499 while writable', async () => {
  const controller = stubController()
  let captured
  let entered
  const enteredP = new Promise((resolve) => { entered = resolve })
  controller.check = ({ signal }) => {
    captured = signal
    entered()
    return new Promise((_, reject) => signal.addEventListener('abort', () =>
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }))
  }
  const reply = await mountControlled(controller, {
    url: '/model-sync/api/check',
    body: { provider: 'google' },
    before: async (response) => { await enteredP; response.emitClose() },
  })
  assert.ok(captured instanceof AbortSignal)
  assert.equal(captured.aborted, true)
  assert.equal(reply.status, 499)
  assert.match(reply.json.error, /取消/)
})

test('F5: a destroyed response is not written to after the check is cancelled', async () => {
  const controller = stubController()
  let captured
  let entered
  const enteredP = new Promise((resolve) => { entered = resolve })
  controller.check = ({ signal }) => {
    captured = signal
    entered()
    return new Promise((_, reject) => signal.addEventListener('abort', () =>
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }))
  }
  const reply = await mountControlled(controller, {
    url: '/model-sync/api/check',
    body: { provider: 'google' },
    before: async (response) => {
      await enteredP
      response.destroyed = true
      response.emitClose()
    },
  })
  assert.equal(captured.aborted, true)
  assert.equal(reply.status, 0, 'no status line may be written into a destroyed response')
  assert.equal(reply.response.body, '')
})

test('F5: gateway-route receives the cancellation signal and a normal call still answers', async () => {
  const controller = stubController()
  let captured
  controller.routeGateway = async ({ provider, signal }) => {
    captured = signal
    return { provider, baseURL: 'http://127.0.0.1:41234/g/google' }
  }
  const reply = await mountControlled(controller, {
    url: '/model-sync/api/gateway-route',
    body: { provider: 'google' },
  })
  assert.equal(reply.status, 200)
  assert.ok(captured instanceof AbortSignal)
  assert.equal(captured.aborted, false)
  assert.equal(reply.json.baseURL, 'http://127.0.0.1:41234/g/google')
})

test('F5: a gateway-route client disconnect aborts discovery before it can write', async () => {
  const controller = stubController()
  let captured
  let entered
  const enteredP = new Promise((resolve) => { entered = resolve })
  let writes = 0
  controller.routeGateway = ({ signal }) => {
    captured = signal
    entered()
    return new Promise((_, reject) => signal.addEventListener('abort', () => {
      writes += 1
      reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    }, { once: true }))
  }
  const reply = await mountControlled(controller, {
    url: '/model-sync/api/gateway-route',
    body: { provider: 'google' },
    before: async (response) => { await enteredP; response.emitClose() },
  })
  assert.equal(captured.aborted, true)
  assert.equal(writes, 1)
  assert.equal(reply.status, 499)
})

test('scheduled-at exposes just the completion timestamp, without loading provider data', async () => {
  const controller = stubController()
  controller.view = () => assert.fail('the status request must not load the entire view')
  let latest = null
  controller.lastScheduledAt = () => latest
  const request = mount(controller)
  const url = '/model-sync/api/scheduled-at'
  assert.deepEqual(await request('GET', url), {status:200,json:{ok:true,at:null}})
  latest = 1234567890000
  assert.deepEqual(await request('GET', url), {status:200,json:{ok:true,at:latest}})
  assert.equal((await request('GET', url, undefined, { 'sec-fetch-site':'cross-site' })).status, 403)
  assert.deepEqual(controller.calls,[])
})
