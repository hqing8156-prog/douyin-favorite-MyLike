// Real-network update check against the configured GitHub latest-release API.
// Download/install is only exercised when a release newer than this build exists.
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const exe = process.env.MYLIKE_EXE || join(process.env.CARGO_TARGET_DIR || join(root, 'target'), 'debug/MyLike.exe')
const userData = process.env.MYLIKE_USER_DATA
if (!userData || !existsSync(userData)) throw new Error('MYLIKE_USER_DATA must point to an existing disposable database copy')
if (!existsSync(exe)) throw new Error(`Missing shell: ${exe}`)
const testUserData = join(userData, '..', `mylike-update-user-data-${process.pid}`)
mkdirSync(testUserData, { recursive: true })
const sourceDb = new DatabaseSync(join(userData, 'mylike.sqlite'), { readOnly: true })
try {
  sourceDb.prepare('VACUUM INTO ?').run(join(testUserData, 'mylike.sqlite'))
} finally {
  sourceDb.close()
}
let output = ''
let child
const log = () => output
try {
  child = spawn(exe, [], {
    env: { ...process.env, MYLIKE_USER_DATA: testUserData, MYLIKE_HEADLESS: '1', MYLIKE_TRACE: '1', MYLIKE_SMOKE: 'update' },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.on('data', chunk => { output += chunk.toString() })
  child.stderr.on('data', chunk => { output += chunk.toString() })
  const deadline = Date.now() + 45_000
  while (!log().includes('[mylike] smoke update ')) {
    if (child.exitCode !== null) throw new Error(`shell exited ${child.exitCode}\n${log()}`)
    if (Date.now() > deadline) throw new Error(`update check timeout\n${log()}`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const match = log().match(/\[mylike\] smoke update (\{.*\})/)
  if (!match) throw new Error(`missing update result\n${log()}`)
  const result = JSON.parse(match[1])
  if (!result.ok || result.error) throw new Error(`update check failed: ${JSON.stringify(result)}\n${log()}`)
  console.log(`PASS real update check: current=${result.current}, latest=${result.latest}, available=${result.available}`)
  if (result.available) console.log('NOTE: a newer release exists; download/install acceptance remains to be run against that asset.')
} finally {
  writeFileSync(join(process.env.CARGO_TARGET_DIR || join(root, 'target'), 'update-smoke.log'), log())
  if (child && child.exitCode === null) child.kill()
}
