/** Executable boundaries that do not depend on a particular host installation. */

import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

async function javascriptFiles(directory) {
  const entries = await readdir(directory, { withFileTypes: true })
  const files = await Promise.all(entries.map(async (entry) => {
    const path = resolve(directory, entry.name)
    if (entry.isDirectory()) return javascriptFiles(path)
    return entry.isFile() && entry.name.endsWith('.js') ? [path] : []
  }))
  return files.flat()
}

function specifiers(source) {
  const found = []
  for (const pattern of [
    /(?:^|\n)\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /(?:^|\n)\s*export\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/g,
  ]) {
    for (const match of source.matchAll(pattern)) found.push(match[1])
  }
  return found
}

async function moduleGraph() {
  const files = await javascriptFiles(resolve(ROOT, 'lib'))
  const graph = new Map()
  for (const file of files) {
    const name = file.slice(ROOT.length + 1)
    const edges = []
    for (const specifier of specifiers(await readFile(file, 'utf8'))) {
      if (!specifier.startsWith('.')) continue
      const target = resolve(dirname(file), specifier)
      assert.equal(files.includes(target), true, `${name} has an unresolved relative import: ${specifier}`)
      edges.push(target.slice(ROOT.length + 1))
    }
    graph.set(name, edges.sort())
  }
  return graph
}

test('production module imports stay resolved and acyclic', async () => {
  const graph = await moduleGraph()
  const visiting = new Set()
  const visited = new Set()
  const cycles = []
  function visit(name, path) {
    if (visited.has(name)) return
    if (visiting.has(name)) {
      cycles.push([...path.slice(path.indexOf(name)), name])
      return
    }
    visiting.add(name)
    for (const target of graph.get(name) ?? []) visit(target, [...path, target])
    visiting.delete(name)
    visited.add(name)
  }
  for (const name of graph.keys()) visit(name, [name])
  assert.deepEqual(cycles, [])
})

test('protocol translation and the browser bundle retain their dependency boundaries', async () => {
  const graph = await moduleGraph()
  assert.deepEqual(graph.get('lib/gateway/protocol.js'), ['lib/gateway/protocols.js'])
  assert.deepEqual(graph.get('lib/client.js'), [])
})
