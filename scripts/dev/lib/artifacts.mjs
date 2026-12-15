/** `.local-builds/` layout and artifact records (gitignored). */
import { createHash } from 'node:crypto'
import { appendFile, mkdir, readFile, stat } from 'node:fs/promises'
import { join } from 'node:path'

import { LOCAL_BUILDS } from './runtime.mjs'

export const TGZ_DIR = join(LOCAL_BUILDS, 'tgz')
export const LAST_GOOD = join(LOCAL_BUILDS, 'last-good')
export const RECORDS = join(LOCAL_BUILDS, 'artifacts.jsonl')

export async function ensureLayout() {
  await mkdir(TGZ_DIR, { recursive: true })
  await mkdir(LAST_GOOD, { recursive: true })
}

export async function sha256(path) {
  return createHash('sha256').update(await readFile(path)).digest('hex')
}

/** Append one artifact record so a tgz can be traced back to its tree. */
export async function recordArtifact(record) {
  await mkdir(LOCAL_BUILDS, { recursive: true })
  await appendFile(RECORDS, `${JSON.stringify(record)}\n`, 'utf8')
}

export async function sizeOf(path) {
  return (await stat(path)).size
}
