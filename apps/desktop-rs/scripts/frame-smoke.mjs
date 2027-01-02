// P0-A regression: a same-origin Folio iframe must not invoke app commands,
// either through Tauri's globals or the private native WebMessage channel.
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const exe = process.env.MYLIKE_EXE || join(process.env.CARGO_TARGET_DIR || join(root, 'target'), 'debug/MyLike.exe')
const userData = process.env.MYLIKE_USER_DATA
if (!userData || !existsSync(userData)) throw new Error('MYLIKE_USER_DATA must point to an existing disposable database copy')
if (!existsSync(exe)) throw new Error(`Missing shell: ${exe}`)
const sourceFolio = resolve(root, '../desktop/out/renderer/folio')
if (!existsSync(sourceFolio)) throw new Error(`Missing Folio assets: ${sourceFolio}`)
// Packaged builds deliberately omit Folio (it is downloaded on demand), so
// install it into a disposable copy for this real-frame regression.
const testUserData = join(userData, '..', `mylike-frame-user-data-${process.pid}`)
mkdirSync(testUserData, { recursive: true })
const sourceDb = new DatabaseSync(join(userData, 'mylike.sqlite'), { readOnly: true })
try {
  sourceDb.prepare('VACUUM INTO ?').run(join(testUserData, 'mylike.sqlite'))
} finally {
  sourceDb.close()
}
cpSync(sourceFolio, join(testUserData, 'folio'), { recursive: true })
let output = ''
let child
try {
  child = spawn(exe, [], {
    env: {
      ...process.env,
      MYLIKE_USER_DATA: testUserData,
      MYLIKE_HEADLESS: '1',
      MYLIKE_TRACE: '1',
      MYLIKE_SMOKE: 'frame=http://folio.mylike.localhost/index.html'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.on('data', chunk => { output += chunk.toString() })
  child.stderr.on('data', chunk => { output += chunk.toString() })
  const deadline = Date.now() + 45_000
  while (!output.includes('[mylike] smoke frame MYLIKE_FRAME ')) {
    if (child.exitCode !== null) throw new Error(`shell exited ${child.exitCode}\n${output}`)
    if (Date.now() > deadline) throw new Error(`frame smoke timeout\n${output}`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const match = output.match(/\[mylike\] smoke frame MYLIKE_FRAME (\{.*\})/)
  if (!match) throw new Error(`missing frame result\n${output}`)
  const result = JSON.parse(match[1])
  // Tauri 2.13 answers an unregistered command with HTTP 204 and leaves the
  // JS promise pending. The security assertion is therefore "not executed";
  // the private native channel below must reject explicitly.
  if (result.directTauri !== 'REJECTED' && result.directTauri !== 'NOT_EXECUTED') {
    throw new Error(`same-origin iframe direct Tauri invoke executed: ${JSON.stringify(result)}\n${output}`)
  }
  if (result.nativeChild !== 'REJECTED') {
    throw new Error(`same-origin iframe native command with a valid capability was not rejected: ${JSON.stringify(result)}\n${output}`)
  }
  if (result.mainBridge !== 'ACCEPTED') {
    throw new Error(`main-frame bridge regressed: ${JSON.stringify(result)}\n${output}`)
  }
  if (!String(result.topBridge || '').startsWith('BLOCKED')) {
    throw new Error(`P0-A residual: Folio child realm reached window.top.mylike: ${JSON.stringify(result)}\n${output}`)
  }
  if (result.folioOrigin !== 'http://folio.mylike.localhost') {
    throw new Error(`Folio iframe is not on its isolated origin: ${JSON.stringify(result)}\n${output}`)
  }
  if (result.bridgeAbsent !== 'OK') {
    throw new Error(`Folio child realm must not receive window.mylike: ${JSON.stringify(result)}\n${output}`)
  }
  if (result.folioStorage !== 'OK' || !['OK', 'AVAILABLE'].includes(result.folioIndexedDb)) {
    throw new Error(`Folio reader storage regressed: ${JSON.stringify(result)}\n${output}`)
  }
  if (result.probeReady !== 'OK') {
    throw new Error(`Folio child probe did not complete its handshake: ${JSON.stringify(result)}\n${output}`)
  }
  if (!output.includes('native IPC rejected child frame source=http://folio.mylike.localhost/index.html')) {
    throw new Error(`native frame identity rejection was not observed\n${output}`)
  }
  console.log('PASS P0-A: isolated-origin Folio child realm blocked window.top.mylike, no bridge/nonce, direct Tauri not executed and native command rejected, Folio storage usable; main bridge accepted')
} finally {
  writeFileSync(join(process.env.CARGO_TARGET_DIR || join(root, 'target'), 'frame-smoke.log'), output)
  if (child && child.exitCode === null) child.kill()
}
