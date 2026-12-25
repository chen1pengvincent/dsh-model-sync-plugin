import test from 'node:test'
import assert from 'node:assert/strict'

import { satisfies } from '../scripts/dev/lib/compat.mjs'

test('the dual-kernel engines range accepts both supported kernels and nothing outside them', () => {
  const range = '^0.3.0-rc.1 || ^0.4.0-alpha.1'
  for (const version of ['0.3.0-rc.1', '0.3.0-rc.4', '0.3.0', '0.3.9', '0.4.0-alpha.1', '0.4.0-alpha.2', '0.4.0-rc.1', '0.4.0', '0.4.9']) {
    assert.equal(satisfies(version, range), true, `${version} must be accepted`)
  }
  for (const version of ['0.2.9', '0.3.0-rc.0', '0.4.0-alpha.0', '0.5.0', '1.0.0', 'not-a-version']) {
    assert.equal(satisfies(version, range), false, `${version} must be rejected`)
  }
})

test('single-caret, space-joined and malformed ranges fail closed', () => {
  assert.equal(satisfies('0.3.0-rc.4', '^0.3.0-rc.1'), true)
  assert.equal(satisfies('0.4.0-alpha.1', '^0.3.0-rc.1'), false)
  assert.equal(satisfies('0.3.5', '>=0.3.0 <0.4.0'), true)
  assert.equal(satisfies('0.4.0-alpha.1', '>=0.3.0 <0.4.0'), true, 'DSH 0.4 evaluates engines.dsh with includePrerelease');
  assert.equal(satisfies('0.3.0-rc.4', '>=0.3.0-rc.1 <0.5.0-0'), true)
  assert.equal(satisfies('0.4.0-alpha.1', '>=0.3.0-rc.1 <0.5.0-0'), true)
  assert.equal(satisfies('0.4.1-alpha.1', '^0.4.0-alpha.1'), true)
  assert.equal(satisfies('0.4.0-alpha.2', '^0.4.0-alpha.10'), false, 'prerelease identifiers compare numerically');
  assert.equal(satisfies('0.4.0-alpha.10', '^0.4.0-alpha.2'), true);
  assert.equal(satisfies('0.3.1-rc.1', '^0.3.0-rc.1'), true)
  assert.equal(satisfies('0.4.0-alpha.1', ''), false)
  assert.equal(satisfies('0.4.0-alpha.1', '^0.4.0 || nope'), false)
  assert.equal(satisfies('0.4.0-alpha.1', '^0.4.0-alpha.1 ||'), true)
})
