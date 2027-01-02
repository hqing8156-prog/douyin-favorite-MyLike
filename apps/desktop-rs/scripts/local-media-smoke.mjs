// Real local-media acceptance: generate a harmless 4-second H.264 fixture with
// ffmpeg, register it in a disposable SQLite copy, then verify HTMLMediaElement
// playback/seek and on-demand JPEG cover extraction through the native protocol.
import { spawn, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const exe = process.env.MYLIKE_EXE || join(process.env.CARGO_TARGET_DIR || join(root, 'target'), 'debug/MyLike.exe')
const userData = process.env.MYLIKE_USER_DATA
if (!userData || !existsSync(userData)) throw new Error('MYLIKE_USER_DATA must point to an existing disposable database copy')
if (!existsSync(exe)) throw new Error(`Missing shell: ${exe}`)

const testUserData = join(userData, '..', `mylike-local-media-user-data-${process.pid}`)
mkdirSync(testUserData, { recursive: true })
const testDbPath = join(testUserData, 'mylike.sqlite')
const sourceDb = new DatabaseSync(join(userData, 'mylike.sqlite'), { readOnly: true })
try {
  sourceDb.prepare('VACUUM INTO ?').run(testDbPath)
} finally {
  sourceDb.close()
}

const fixtureDirectory = join(testUserData, 'fixtures')
mkdirSync(fixtureDirectory, { recursive: true })
const videoPath = join(fixtureDirectory, 'local-media-fixture.mp4')
execFileSync('ffmpeg', [
  '-hide_banner', '-loglevel', 'error', '-y',
  '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24',
  '-t', '4', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', videoPath
], { stdio: ['ignore', 'ignore', 'pipe'] })

const workId = `local-${randomUUID()}`
const db = new DatabaseSync(testDbPath)
try {
  const now = Date.now()
  db.prepare('INSERT INTO works(id,title,author,publishedAt,coverUrl,mediaType,isLive) VALUES(?,?,?,?,?,?,?)')
    .run(workId, 'Local media acceptance fixture', 'MyLike test', now, `http://mylike.localhost/local/cover/${workId}`, 'video', 0)
  db.prepare('INSERT INTO local_works(workId,mediaKind,videoPath,videoPaths,imagePaths,textPath,coverPath,folderPath,scannedAt) VALUES(?,?,?,?,?,?,?,?,?)')
    .run(workId, 'video', videoPath, JSON.stringify([videoPath]), '[]', null, null, fixtureDirectory, now)
} finally {
  db.close()
}

const videoUrl = `http://mylike.localhost/local/video/${workId}/0`
const coverUrl = `http://mylike.localhost/local/cover/${workId}`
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
      MYLIKE_SMOKE: `play=${videoUrl},cover=${coverUrl}`
    },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.on('data', chunk => { output += chunk.toString() })
  child.stderr.on('data', chunk => { output += chunk.toString() })
  const deadline = Date.now() + 60_000
  while (!log().includes('[mylike] smoke cover MYLIKE_COVER ')) {
    if (child.exitCode !== null) throw new Error(`shell exited ${child.exitCode}\n${log()}`)
    if (Date.now() > deadline) throw new Error(`local media smoke timeout\n${log()}`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  const play = log().match(/\[mylike\] smoke play MYLIKE_PLAY (\{.*\})/)
  const cover = log().match(/\[mylike\] smoke cover MYLIKE_COVER (\{.*\})/)
  if (!play || !cover) throw new Error(`missing local media result\n${log()}`)
  const playback = JSON.parse(play[1])
  const thumbnail = JSON.parse(cover[1])
  if (playback.error || !(playback.duration >= 3.5) || playback.width !== 640 || playback.height !== 360 || !(playback.currentTime > 0.35) || !playback.seeked) {
    throw new Error(`local video playback failed: ${JSON.stringify(playback)}\n${log()}`)
  }
  if (thumbnail.error || thumbnail.status !== 200 || !thumbnail.jpeg || !(thumbnail.length > 1000) || !String(thumbnail.contentType).includes('image/jpeg')) {
    throw new Error(`local cover extraction failed: ${JSON.stringify(thumbnail)}\n${log()}`)
  }
  const coverPath = join(testUserData, 'local-thumbs', `${workId}.jpg`)
  if (!existsSync(coverPath)) throw new Error(`cover file was not persisted: ${coverPath}\n${log()}`)
  const jpeg = readFileSync(coverPath)
  if (jpeg[0] !== 0xff || jpeg[1] !== 0xd8 || jpeg[2] !== 0xff) throw new Error('persisted cover is not JPEG')
  console.log(`PASS local media: H.264 playback + seek (${playback.width}x${playback.height}, ${playback.duration.toFixed(2)}s) and ffmpeg JPEG cover (${jpeg.length} bytes)`)
} finally {
  writeFileSync(join(process.env.CARGO_TARGET_DIR || join(root, 'target'), 'local-media-smoke.log'), log())
  if (child && child.exitCode === null) child.kill()
}
