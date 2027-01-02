// Verifies that a configured/installed Folio directory wins over the embedded
// fallback. A harmless marker is appended to the disposable copy's main.js.
import { spawn } from 'node:child_process'
import { appendFileSync, cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const exe = process.env.MYLIKE_EXE || join(process.env.CARGO_TARGET_DIR || join(root, 'target'), 'debug/MyLike.exe')
const userData = process.env.MYLIKE_USER_DATA
const sourceFolio = resolve(root, '../desktop/out/renderer/folio')
if (!userData || !existsSync(userData)) throw new Error('MYLIKE_USER_DATA must point to an existing disposable database copy')
if (!existsSync(exe)) throw new Error(`Missing shell: ${exe}`)
if (!existsSync(sourceFolio)) throw new Error(`Missing built Folio assets: ${sourceFolio}`)
const testUserData = join(userData, '..', `mylike-folio-user-data-${process.pid}`)
mkdirSync(testUserData, { recursive: true })
const sourceDb = new DatabaseSync(join(userData, 'mylike.sqlite'), { readOnly: true })
try {
  sourceDb.prepare('VACUUM INTO ?').run(join(testUserData, 'mylike.sqlite'))
} finally {
  sourceDb.close()
}
const installedFolio = join(testUserData, 'folio')
cpSync(sourceFolio, installedFolio, { recursive: true })
const marker = 'MYLIKE_INSTALLED_FOLIO_MARKER'
appendFileSync(join(installedFolio, 'js', 'main.js'), `\n/* ${marker} */\n`)
let output = ''
let child
const log = () => output
try {
  child = spawn(exe, [], {
    env: { ...process.env, MYLIKE_USER_DATA: testUserData, MYLIKE_HEADLESS: '1', MYLIKE_TRACE: '1', MYLIKE_SMOKE: `folio=${marker}` },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.on('data', chunk => { output += chunk.toString() })
  child.stderr.on('data', chunk => { output += chunk.toString() })
  const deadline = Date.now() + 45_000
  while (!log().includes('[mylike] smoke folio MYLIKE_FOLIO ')) {
    if (child.exitCode !== null) throw new Error(`shell exited ${child.exitCode}\n${log()}`)
    if (Date.now() > deadline) throw new Error(`folio smoke timeout\n${log()}`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const match = log().match(/\[mylike\] smoke folio MYLIKE_FOLIO (\{.*\})/)
  if (!match) throw new Error(`missing folio result\n${log()}`)
  const result = JSON.parse(match[1])
  if (result.error || result.indexStatus !== 200 || result.mainStatus !== 200 || !result.installedMarker) {
    throw new Error(`installed Folio directory was not used: ${JSON.stringify(result)}\n${log()}`)
  }
  console.log('PASS installed Folio directory: index/main served from configured folio path, embedded fallback not used')
} finally {
  writeFileSync(join(process.env.CARGO_TARGET_DIR || join(root, 'target'), 'folio-smoke.log'), log())
  if (child && child.exitCode === null) child.kill()
}
