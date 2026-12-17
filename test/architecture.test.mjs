/** Executable boundaries that do not depend on a particular host installation. */

import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { dirname, relative, resolve, sep } from 'node:path'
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

/** Forward-slash module names keep the boundary assertions platform independent. */
function moduleName(file) {
  return relative(ROOT, file).split(sep).join('/')
}

/** Drop comments so examples in documentation are never read as imports. */
function code(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
}

/** Static imports/re-exports and literal dynamic imports. */
function specifiers(source) {
  const found = []
  const text = code(source)
  for (const pattern of [
    /(?:^|[;\n])\s*import\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /(?:^|[;\n])\s*export\s+[^'"]*?\s+from\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ]) {
    for (const match of text.matchAll(pattern)) found.push(match[1])
  }
  return found
}

async function moduleGraph() {
  const files = await javascriptFiles(resolve(ROOT, 'lib'))
  const graph = new Map()
  for (const file of files) {
    const name = moduleName(file)
    const edges = []
    for (const specifier of specifiers(await readFile(file, 'utf8'))) {
      if (!specifier.startsWith('.')) continue
      const target = resolve(dirname(file), specifier)
      assert.equal(files.includes(target), true, `${name} has an unresolved relative import: ${specifier}`)
      edges.push(moduleName(target))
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
  const protocol = await readFile(resolve(ROOT, 'lib/gateway/protocol.js'), 'utf8')
  const client = await readFile(resolve(ROOT, 'lib/client.js'), 'utf8')
  // The translator imports only protocol vocabulary; the browser bundle has no
  // module imports and reaches React only through its injected `require` host.
  assert.deepEqual(specifiers(protocol), ['./protocols.js'])
  assert.equal(/\brequire\s*\(/.test(code(protocol)), false)
  assert.deepEqual(specifiers(client), [])
  assert.deepEqual([...code(client).matchAll(/\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g)].map((match) => match[1]), ['react'])
  assert.deepEqual(graph.get('lib/gateway/protocol.js'), ['lib/gateway/protocols.js'])
  assert.deepEqual(graph.get('lib/client.js'), [])
})
