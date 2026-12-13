/**
 * Plugin-manager display metadata: the card the user sees before installing
 * anything. A missing/broken file here makes the plugin look broken in the
 * manager, so presence and shape are pinned.
 */

import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const ROOT = new URL('../', import.meta.url)

async function json(path) {
  return JSON.parse(await readFile(new URL(path, ROOT), 'utf8'))
}

test('locale dictionaries export the plugin-manager meta fields and a Markdown detail path', async () => {
  for (const name of ['locale/zh.json', 'locale/en.json']) {
    const value = await json(name)
    assert.equal(typeof value.meta?.title, 'string')
    assert.equal(typeof value.meta?.description, 'string')
    assert.ok(value.meta.title.length > 0, `${name} title`)
    // DSH's manifest validator requires meta.detail to name a relative
    // Markdown file (a sentence is rejected as "must name a Markdown file").
    assert.match(value.meta?.detail ?? '', /^docs\/[^/]+\.md$/)
  }
  for (const detail of [(await json('locale/en.json')).meta.detail, (await json('locale/zh.json')).meta.detail]) {
    const text = await readFile(new URL(detail, ROOT), 'utf8')
    assert.match(text, /DSH 0\.3\.0/)
  }
})

test('package.json exports and ships locale, icon and detail docs', async () => {
  const manifest = await json('package.json')
  assert.equal(manifest.exports['./locale/en.json'], './locale/en.json')
  assert.equal(manifest.exports['./locale/zh.json'], './locale/zh.json')
  assert.equal(manifest.exports['./icon'], './icon.svg')
  for (const entry of ['lib', 'locale', 'icon.svg', 'docs', 'cordis.patch.yml']) {
    assert.ok(manifest.files.includes(entry), `files must ship ${entry}`)
  }
  assert.ok(!manifest.files.includes('test'), 'tests are not part of the package')
  const icon = await readFile(new URL('icon.svg', ROOT), 'utf8')
  assert.match(icon, /<svg/)
  const detail = await readFile(new URL('docs/DETAIL.md', ROOT), 'utf8')
  assert.match(detail, /DSH 0\.3\.0/)
})
