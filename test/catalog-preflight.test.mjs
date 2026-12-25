/**
 * MS-3: the preflight predicts pi-ai's `resolveEntry` refusals before a write,
 * and known host validation failures map to readable 4xx codes.
 */

import assert from 'node:assert/strict'
import test from 'node:test'

import { hostRejectionReason, preflightAdditions } from '../lib/catalog/preflight.js'
import {
  classifyHostError, isCatalogRefusal, isStaleOverrideRefusal, staleOverrideRefusalMessage,
} from '../lib/host/errors.js'

const native = { byId: new Map(), protocolCount: 2 }
const target = { provider: 'google', api: 'openai-completions', requestBaseURL: 'https://x/v1' }

test('an entry with no inferable protocol is predicted as a refusal', () => {
  assert.match(hostRejectionReason({ target: { ...target, api: undefined }, native, model: { id: 'x' } }) ?? '', /协议/)
  const single = { byId: new Map([['x', { id: 'x', api: 'openai-completions' }]]), protocolCount: 1 }
  assert.equal(hostRejectionReason({
    target: { provider: 'p', api: undefined, requestBaseURL: 'https://x' }, native: single,
    model: { id: 'x', contextWindow: 10, maxTokens: 5 },
  }), undefined)
})

test('missing address and capacities are predicted as refusals', () => {
  assert.match(hostRejectionReason({ target: { ...target, requestBaseURL: undefined }, native, model: { id: 'x' } }) ?? '', /地址/)
  assert.match(hostRejectionReason({ target, native, model: { id: 'x' } }) ?? '', /上下文窗口/)
  const described = { byId: new Map([['x', { id: 'x', api: 'openai-completions', baseUrl: 'https://x', contextWindow: 10, maxTokens: 5 }]]), protocolCount: 1 }
  assert.equal(hostRejectionReason({ target: { provider: 'p', api: undefined, requestBaseURL: undefined }, native: described, model: { id: 'x' } }), undefined)
})

test('an entry-level baseURL is not address evidence (pi-ai ignores it)', () => {
  const reason = hostRejectionReason({
    target: { provider: 'p', api: 'openai-completions', requestBaseURL: undefined },
    native: { byId: new Map(), protocolCount: 1 },
    entry: { id: 'x', baseURL: 'https://entry.example/v1' },
    model: { id: 'x', baseURL: 'https://entry.example/v1' },
  })
  assert.match(reason ?? '', /地址/, 'only route-level baseURL/default counts')
})

test('preflightAdditions keeps host-resolvable ids and reports skipped ones', async () => {
  const { accepted, skipped } = await preflightAdditions({
    target,
    ids: ['known', 'unknown'],
    resolveModelInfo: async (_provider, id) => (id === 'known' ? { id } : Promise.reject(new Error('UNKNOWN_MODEL'))),
    candidate: () => undefined,
    native,
  })
  assert.deepEqual(accepted, ['known'])
  assert.equal(skipped.length, 1)
  assert.equal(skipped[0].id, 'unknown')
})

test('pi-ai 1.9 refusal spellings are recognised and mapped away from 500', () => {
  for (const message of [
    'cannot serve model "x"; the installed catalog does not list it, and this provider\'s models use more than one API protocol',
    'model "x" needs a baseURL; the installed catalog does not describe this route',
    'model "x" needs an api; the installed catalog does not describe it',
    'modelOverrides is not allowed beside a models list',
  ]) {
    assert.equal(isCatalogRefusal(new Error(message)), true, message)
    const mapped = classifyHostError(new Error(message))
    assert.ok(mapped, message)
    assert.equal(mapped.status, 409)
    assert.match(mapped.publicMessage, /宿主拒绝/)
  }
  assert.equal(classifyHostError(new Error('model "x" contextWindow must be a positive integer')).status, 400)
  assert.equal(classifyHostError(new Error('unexpected boom')), undefined)
})

test('a DSH 0.4 stale modelOverride refusal keeps the removed model id and remediation', () => {
  const stale = new Error('modelOverrides names "removed-model", which the installed catalog does not describe')
  assert.equal(isStaleOverrideRefusal(stale), true)
  assert.match(staleOverrideRefusalMessage(stale), /removed-model/)
  assert.match(staleOverrideRefusalMessage(stale), /DSH 设置/)
  const mapped = classifyHostError(stale)
  assert.equal(mapped.status, 409)
  assert.match(mapped.publicMessage, /内置目录已移除模型「removed-model」/)
  assert.match(mapped.publicMessage, /modelOverrides/)
  assert.equal(classifyHostError(new Error('unexpected boom')), undefined)
})

test('route default capacities satisfy the host fallback for an entry that states none', () => {
  const native = { byId: new Map(), protocolCount: 0 }
  const base = { provider: 'custom', api: 'openai-completions', requestBaseURL: 'https://gw.example/v1' }
  assert.equal(hostRejectionReason({
    target: { ...base, defaultContextWindow: 200_000, defaultMaxTokens: 8_000 },
    model: { id: 'new-model' }, native, entry: { id: 'new-model' },
  }), undefined)
  assert.match(hostRejectionReason({ target: base, model: { id: 'new-model' }, native, entry: { id: 'new-model' } }) ?? '', /上下文窗口/)
})

test('preflightAdditions accepts a capacity-less model when the route supplies defaults', async () => {
  const target = {
    provider: 'custom', api: 'openai-completions', requestBaseURL: 'https://gw.example/v1',
    defaultContextWindow: 200_000, defaultMaxTokens: 8_000,
  }
  const result = await preflightAdditions({
    target, ids: ['new-model'], native: { byId: new Map(), protocolCount: 0 },
    resolveModelInfo: async () => { throw new Error('UNKNOWN_MODEL') },
  })
  assert.deepEqual(result.accepted, ['new-model'])
  assert.deepEqual(result.skipped, [])
})
