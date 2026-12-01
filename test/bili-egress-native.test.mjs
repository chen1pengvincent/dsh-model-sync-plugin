import test from 'node:test'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { verifyNativeBili } from '../test-fixtures/bili-egress.mjs'

const cli = process.env.DSH_MODEL_SYNC_TEST_BILI_CLI ?? join(process.env.DSH_HOME || join(homedir(), '.dsh'),
  'profiles', 'desktop', 'node_modules', 'billion-context', 'dist', 'index.js')
const pkg = join(dirname(dirname(cli)), 'package.json')
const version = existsSync(pkg) && JSON.parse(readFileSync(pkg, 'utf8')).version
const supported = ['0.1.216', '0.1.217', '0.1.218'].includes(version)

test('native bili retires the old proxy tunnel and lets its active SSE stream finish', {
  timeout: 30_000, skip: !supported && 'set DSH_MODEL_SYNC_TEST_BILI_CLI to a supported bili CLI',
}, async () => { await verifyNativeBili(cli) })
