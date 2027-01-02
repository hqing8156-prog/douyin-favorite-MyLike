// Low-frequency real-account write/read-back acceptance. Uses the small test
// account profile, creates one private cloud favorite folder, reads it back,
// then deletes it and reads back again. No bulk/high-frequency writes.
import { spawn } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const exe = process.env.MYLIKE_EXE || join(process.env.CARGO_TARGET_DIR || join(root, 'target'), 'debug/MyLike.exe')
const userData = process.env.MYLIKE_USER_DATA
const accountId = process.env.MYLIKE_WRITE_ACCOUNT
const sourceProfile = process.env.MYLIKE_WRITE_PROFILE
if (!userData || !existsSync(userData)) throw new Error('MYLIKE_USER_DATA must point to an existing disposable database copy')
if (!accountId || !sourceProfile || !existsSync(sourceProfile)) throw new Error('MYLIKE_WRITE_ACCOUNT and MYLIKE_WRITE_PROFILE are required')
if (!existsSync(exe)) throw new Error(`Missing shell: ${exe}`)

const testUserData = join(userData, '..', `mylike-write-user-data-${process.pid}`)
mkdirSync(testUserData, { recursive: true })
const testDbPath = join(testUserData, 'mylike.sqlite')
const sourceDb = new DatabaseSync(join(userData, 'mylike.sqlite'), { readOnly: true })
try {
  sourceDb.prepare('VACUUM INTO ?').run(testDbPath)
} finally {
  sourceDb.close()
}
const db = new DatabaseSync(testDbPath)
try {
  const row = db.prepare("SELECT value FROM settings WHERE key = 'application'").get()
  const preferences = row ? JSON.parse(row.value) : {}
  preferences.syncFavoritesToCloud = true
  db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES ('application', ?)").run(JSON.stringify(preferences))
  // Point the account's queue at a liked work that is not collected yet, so the
  // work-level smoke stays net-zero: collect → read back → uncollect → read back.
  const queue = db.prepare('SELECT id FROM playback_queues WHERE accountId = ? ORDER BY updatedAt DESC LIMIT 1').get(accountId)
  if (queue) {
    const candidate = db.prepare(`
      SELECT q.position, q.workId FROM playback_items q
      JOIN liked_order l ON l.accountId = ? AND l.workId = q.workId
      WHERE q.queueId = ?
        AND NOT EXISTS (SELECT 1 FROM saved_items s WHERE s.accountId = ? AND s.workId = q.workId AND s.origin = 'favorite')
      ORDER BY q.position LIMIT 1
    `).get(accountId, queue.id, accountId)
    if (!candidate) throw new Error('no liked-not-collected work in queue for work-level smoke')
    db.prepare('UPDATE playback_queues SET currentIndex = ? WHERE id = ?').run(candidate.position, queue.id)
    console.log(`work-level target: ${candidate.workId} at position ${candidate.position}`)
  }
} finally {
  db.close()
}
const profileTarget = join(testUserData, 'profiles', accountId)
mkdirSync(dirname(profileTarget), { recursive: true })
cpSync(sourceProfile, profileTarget, { recursive: true })

let output = ''
let child
const log = () => output
try {
  child = spawn(exe, [], {
    env: {
      ...process.env,
      MYLIKE_USER_DATA: testUserData,
      MYLIKE_HEADLESS: '1',
      MYLIKE_TRACE: '1',
      MYLIKE_SMOKE: `write=${accountId}`
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.on('data', chunk => { output += chunk.toString() })
  child.stderr.on('data', chunk => { output += chunk.toString() })
  const deadline = Date.now() + 180_000
  while (!/\[mylike\] smoke write \{/.test(log())) {
    if (child.exitCode !== null) throw new Error(`shell exited ${child.exitCode}\n${log()}`)
    if (Date.now() > deadline) throw new Error(`write smoke timeout\n${log()}`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const match = log().match(/\[mylike\] smoke write (\{.*\})/)
  if (!match) throw new Error(`missing write result\n${log()}`)
  const result = JSON.parse(match[1])
  for (const key of ['health', 'editor', 'create', 'createReadback', 'delete', 'deleteReadback', 'workAdd', 'workAddReadback', 'workRemove', 'workRemoveReadback']) {
    if (result[key] !== true) throw new Error(`${key} failed: ${JSON.stringify(result)}\n${log()}`)
  }
  if (result.workSkipped === true) throw new Error(`work-level smoke was skipped: ${JSON.stringify(result)}\n${log()}`)
  console.log('PASS real account: folder create/delete read-back + work collect/uncollect read-back')
} finally {
  writeFileSync(join(process.env.CARGO_TARGET_DIR || join(root, 'target'), 'write-smoke.log'), log())
  if (child && child.exitCode === null) child.kill()
}
