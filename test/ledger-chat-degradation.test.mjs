/**
 * Regression: an unreadable ledger must never break chat.
 *
 * `installChatRouting` asks the plugin's `enabled` gate before any network. The
 * B2 ledger fix made that gate reject when the ledger cannot be read, which used
 * to abort every model POST (and before B2 it silently resolved with defaults).
 * The gate now catches the ledger error, warns once and returns `false`, so the
 * request is delegated to the host's native fetch — exactly the pre-B2 chat
 * behavior. The panel still reports the ledger error via its readable 503.
 */

import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, rename, writeFile } from 'node:fs/promises'
import { Readable } from 'node:stream'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { Controller } from '../lib/controller.js'
import { registerApi } from '../lib/api.js'
import { installChatRouting } from '../lib/egress/chat.js'

const upstream = 'https://ledger.fixture.test/v1/chat/completions'

async function unreadableLedger() {
  const dir = await mkdtemp(join(tmpdir(), 'model-sync-ledger-chat-'))
  const file = join(dir, 'state.json')
  const original = join(dir, 'state.json.original')
  await writeFile(original, JSON.stringify({ version: 2, hiddenModels: [['google', 'm']] }), 'utf8')
  // A directory at the ledger path fails readFile on every platform; chmod 000
  // does not deny reads on Windows.
  await mkdir(file)
  return { dir, file, restore: async () => { await rename(original, file).catch(() => {}); await rm(dir, { recursive: true, force: true }) } }
}

test('a rejecting ledger gate delegates the model POST to the host fetch (no throw)', async (t) => {
  const ledger = await unreadableLedger()
  t.after(() => ledger.restore())
  const warnings = []
  const controller = new Controller(
    { get: () => undefined },
    { dir: ledger.dir, egress: { dir: ledger.dir }, logger: { warn: (line) => warnings.push(line), info() {}, error() {} } },
  )
  assert.equal(await controller.chatPolicyEnabled(), false)
  assert.equal(await controller.chatPolicyEnabled(), false, 'still degraded on the next send')
  assert.equal(warnings.length, 1, 'the degradation is logged once, not per request')

  let hook
  const host = {
    calls: 0,
    async fetch(input, init) {
      host.calls += 1
      host.last = { input, init }
      return new Response('native-ok', { status: 200 })
    },
  }
  const statuses = []
  const dispose = installChatRouting(
    { on(event, fn) { assert.equal(event, 'llm/stream'); hook = fn } },
    {
      // The real gate used by lib/index.js.
      enabled: () => controller.chatPolicyEnabled(),
      fetchHost: host,
      routeFor: () => { throw new Error('a degraded gate must not consult routing') },
      beforeBili: () => { throw new Error('a degraded gate must not consult bili') },
      onStatus: (status) => statuses.push(status),
    },
  )
  t.after(dispose)
  const out = []
  for await (const part of hook({ provider: 'google', model: 'm' }, () =>
    (async function* () {
      yield await host.fetch(upstream, { method: 'POST', body: 'payload' })
    })(),
  )) out.push(part)
  assert.equal(host.calls, 1, 'the host fetch was called exactly once')
  assert.equal(host.last.input, upstream)
  assert.equal(host.last.init.body, 'payload')
  assert.equal(out[0].status, 200)
  assert.equal(await out[0].text(), 'native-ok')
  assert.deepEqual(statuses, [], 'no managed status is reported for a delegated request')
})

test('the same unreadable ledger still answers panel verbs with a readable 503', async (t) => {
  const ledger = await unreadableLedger()
  t.after(() => ledger.restore())
  const controller = new Controller(
    { get: () => undefined },
    { dir: ledger.dir, egress: { dir: ledger.dir }, logger: { warn() {}, info() {}, error() {} } },
  )
  let registered
  registerApi({ register(spec) { registered = spec; return () => {} } }, controller)
  assert.equal(registered.path, '/model-sync')

  const response = {
    status: 0,
    body: '',
    writeHead(status) { this.status = status },
    end(chunk) { this.body = chunk === undefined ? '' : String(chunk) },
  }
  const request = Object.assign(Readable.from([]), { method: 'GET', url: '/model-sync/api/view', headers: {} })
  await registered.handler(request, response)
  assert.equal(response.status, 503)
  const payload = JSON.parse(response.body)
  assert.equal(payload.ok, false)
  assert.match(payload.error, /账本无法读取/)
  assert.doesNotMatch(payload.error, /model-sync plugin failed/)
})
