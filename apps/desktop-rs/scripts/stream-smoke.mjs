// Native IStream protocol regression: byte-exact Range/HEAD/OPTIONS/416 against
// a 512 MiB sparse file. Full-body fetch buffering/cancellation is covered as a
// platform limitation in the handoff; FileStream cancellation has unit tests.
import { spawn, execFileSync } from 'node:child_process'
import { closeSync, existsSync, ftruncateSync, mkdirSync, openSync, readSync, writeFileSync, writeSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const exe = process.env.MYLIKE_EXE || join(process.env.CARGO_TARGET_DIR || join(root, 'target'), 'debug/MyLike.exe')
const userData = process.env.MYLIKE_USER_DATA
if (!userData || !existsSync(userData)) throw new Error('MYLIKE_USER_DATA must point to an existing disposable database copy')
if (!existsSync(exe)) throw new Error(`Missing shell: ${exe}`)

// Use a disposable SQLite copy so the test never changes the user's cache
// path preference or writes a fixture into a real cache directory.
const testUserData = join(userData, '..', `mylike-stream-user-data-${process.pid}`)
mkdirSync(testUserData, { recursive: true })
const testDbPath = join(testUserData, 'mylike.sqlite')
const sourceDb = new DatabaseSync(join(userData, 'mylike.sqlite'), { readOnly: true })
try {
  sourceDb.prepare('VACUUM INTO ?').run(testDbPath)
} finally {
  sourceDb.close()
}
const testDb = new DatabaseSync(testDbPath)
try {
  const row = testDb.prepare("SELECT value FROM settings WHERE key = 'application'").get()
  const preferences = row ? JSON.parse(row.value) : {}
  preferences.mediaCachePath = join(testUserData, 'media-cache')
  preferences.mediaCacheEnabled = true
  testDb.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES ('application', ?)").run(JSON.stringify(preferences))
} finally {
  testDb.close()
}

const size = 512 * 1024 * 1024
const workId = '9007199254740993999'
const fileName = 'video.mp4'
const directory = join(testUserData, 'media-cache', workId)
mkdirSync(directory, { recursive: true })
const file = join(directory, fileName)
const fd = openSync(file, 'w')
try {
  ftruncateSync(fd, size)
  const pattern = Buffer.alloc(128 * 1024)
  for (let i = 0; i < pattern.length; i++) pattern[i] = (i * 31 + 7) & 0xff
  writeSync(fd, pattern, 0, pattern.length, 0)
  writeSync(fd, pattern.subarray(0, 64 * 1024), 0, 64 * 1024, size - 64 * 1024)
} finally {
  closeSync(fd)
}
writeFileSync(join(directory, 'meta.json'), JSON.stringify({
  workId,
  mediaType: 'video',
  cachedAt: 1,
  lastAccessAt: 1,
  video: fileName,
  contentTypes: { [fileName]: 'video/mp4' }
}))

const head = Buffer.alloc(64 * 1024)
const tail = Buffer.alloc(64 * 1024)
const readFd = openSync(file, 'r')
try {
  readSync(readFd, head, 0, head.length, 0)
  readSync(readFd, tail, 0, tail.length, size - tail.length)
} finally {
  closeSync(readFd)
}
const fnv = bytes => {
  let hash = 2166136261
  for (const byte of bytes) { hash ^= byte; hash = Math.imul(hash, 16777619) }
  return (hash >>> 0).toString(16)
}

let output = ''
let child
const log = () => output
const start = Date.now()
const memory = () => {
  try {
    return Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `(Get-Process -Id ${child.pid} -ErrorAction Stop).PrivateMemorySize64`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim())
  } catch { return 0 }
}
try {
  child = spawn(exe, [], {
    env: {
      ...process.env,
      MYLIKE_USER_DATA: testUserData,
      MYLIKE_HEADLESS: '1',
      MYLIKE_TRACE: '1',
      MYLIKE_SMOKE: `stream=http://mylike.localhost/media/${workId}/${fileName}`
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.on('data', chunk => { output += chunk.toString() })
  child.stderr.on('data', chunk => { output += chunk.toString() })
  const deadline = Date.now() + 60_000
  let baseline = 0
  let peak = 0
  while (!log().includes('[mylike] smoke stream MYLIKE_STREAM ')) {
    if (child.exitCode !== null) throw new Error(`shell exited ${child.exitCode}\n${log()}`)
    if (Date.now() > deadline) throw new Error(`stream smoke timeout\n${log()}`)
    const current = memory()
    if (baseline === 0 && log().includes('snapshot ok=true')) baseline = current
    if (baseline !== 0) peak = Math.max(peak, current)
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  peak = Math.max(peak, memory())
  if (baseline === 0) throw new Error(`could not establish memory baseline\n${log()}`)
  const growth = peak - baseline
  if (growth > 128 * 1024 * 1024) throw new Error(`host memory grew ${growth} bytes for a 512 MiB aborted request\n${log()}`)
  const match = log().match(/\[mylike\] smoke stream MYLIKE_STREAM (\{.*\})/)
  if (!match) throw new Error(`missing stream result\n${log()}`)
  const result = JSON.parse(match[1])
  const expected = {
    rangeStatus: 206,
    rangeLength: 65536,
    rangeHash: fnv(head),
    suffixStatus: 206,
    suffixHash: fnv(tail),
    contentRange: `bytes 0-65535/${size}`,
    cors: '*',
    headStatus: 200,
    headLength: String(size),
    unsatisfiableStatus: 416,
    unsatisfiableRange: `bytes */${size}`,
    optionsStatus: 204
  }
  for (const [key, value] of Object.entries(expected)) {
    if (result[key] !== value) throw new Error(`${key}: expected ${value}, got ${result[key]}\n${log()}`)
  }
  if (result.error) {
    throw new Error(`stream request failed: ${JSON.stringify(result)}\n${log()}`)
  }
  // Shutdown is covered separately by tauri-smoke. This disposable copy can
  // retain restored task state, so the protocol test does not gate on exit.
  console.log(`PASS native IStream protocol: 206/200/416/HEAD/OPTIONS/CORS and exact FNV hashes on a 512 MiB file; host memory growth ${(growth / 1024 / 1024).toFixed(1)} MiB (${Date.now() - start} ms)`)
} finally {
  writeFileSync(join(process.env.CARGO_TARGET_DIR || join(root, 'target'), 'stream-smoke.log'), log())
  if (child && child.exitCode === null) child.kill()
}
