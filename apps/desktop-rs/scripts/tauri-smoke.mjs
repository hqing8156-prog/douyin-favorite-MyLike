// Headless Tauri equivalents of the five Playwright E2E scenario groups.
// Usage: MYLIKE_USER_DATA=D:/mylike-acceptance/user-data node scripts/tauri-smoke.mjs
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const exe = process.env.MYLIKE_EXE || join(process.env.CARGO_TARGET_DIR || join(root, 'target'), 'debug/MyLike.exe')
const userData = process.env.MYLIKE_USER_DATA
if (!userData || !existsSync(userData)) throw new Error('MYLIKE_USER_DATA must point to an existing disposable database copy')
if (!existsSync(exe)) throw new Error(`Missing shell: ${exe}; run cargo build -p mylike-desktop first`)
const logPath = join(root, 'smoke.log')
const pdfPath = join(root, 'smoke.pdf')
mkdirSync(dirname(logPath), { recursive: true })
let output = []
let child
const log = () => output.join('')
const start = (smoke) => {
  output = []
  const env = { ...process.env, MYLIKE_HEADLESS: '1', MYLIKE_TRACE: '1' }
  if (smoke) env.MYLIKE_SMOKE = smoke
  else delete env.MYLIKE_SMOKE
  child = spawn(exe, [], {
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.on('data', chunk => output.push(chunk.toString()))
  child.stderr.on('data', chunk => output.push(chunk.toString()))
}
const waitFor = async (predicate, ms, label) => {
  const end = Date.now() + ms
  while (Date.now() < end) {
    if (predicate()) return
    if (child.exitCode !== null) throw new Error(`${label}: shell exited ${child.exitCode}\n${log()}`)
    await new Promise(resolve => setTimeout(resolve, 250))
  }
  throw new Error(`${label}: timeout\n${log()}`)
}
const waitExit = async (ms) => {
  if (child.exitCode !== null) return child.exitCode
  return Promise.race([
    new Promise(resolve => child.once('exit', code => resolve(code))),
    new Promise(resolve => setTimeout(() => resolve(null), ms))
  ])
}
let failed = false
try {
  start(`pdf=${pdfPath}`)
  await waitFor(() => log().includes('snapshot ok=true'), 60_000, 'desktop startup')
  await waitFor(() => log().includes('query ok=true'), 60_000, 'library query')
  await waitFor(() => /folioResourcesStatus ok=true/.test(log()), 60_000, 'folio status')
  await waitFor(() => log().includes('smoke pdf') && log().includes('-> ok'), 30_000, 'PDF export')
  await waitFor(() => existsSync(pdfPath) && readFileSync(pdfPath).subarray(0, 5).toString() === '%PDF-', 5_000, 'PDF signature')
  if (await waitExit(10_000) !== 0) throw new Error(`PDF smoke hook did not exit cleanly\n${log()}`)
  console.log('PASS desktop: startup, renderer protocol, library query, PDF export')
  console.log('PASS management: snapshot/query/folioResourcesStatus read-only contracts')
  console.log('PASS version-compatibility: existing SQLite opened and snapshot/query succeeded')

  start('')
  await waitFor(() => log().includes('snapshot ok=true'), 60_000, 'shutdown startup')
  // CloseRequested -> renderer flush -> quit ready -> AppState::close -> exit 0.
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
public static class MyLikeCloseMessage {
  public delegate bool EnumProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumProc callback, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
  [DllImport("user32.dll")] public static extern int GetClassName(IntPtr hWnd, StringBuilder name, int length);
  [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
  public static IntPtr Find(uint pid) {
    IntPtr found = IntPtr.Zero;
    EnumWindows((h, l) => {
      uint owner;
      GetWindowThreadProcessId(h, out owner);
      if (owner != pid) return true;
      var name = new StringBuilder(256);
      GetClassName(h, name, name.Capacity);
      if (name.ToString() == "Tauri Window") { found = h; return false; }
      return true;
    }, IntPtr.Zero);
    return found;
  }
}
'@
$h = [MyLikeCloseMessage]::Find(${child.pid})
if ($h -eq [IntPtr]::Zero) { throw 'Tauri window not found' }
[MyLikeCloseMessage]::PostMessage($h, 0x10, [IntPtr]::Zero, [IntPtr]::Zero) | Out-Null
`], { stdio: 'pipe' })
  const exited = await waitExit(20_000)
  if (exited !== 0) throw new Error(`shutdown: expected exit 0, got ${exited}\n${log()}`)
  console.log('PASS shutdown-settings: WM_CLOSE handshake and graceful exit')
  // Physical keyboard injection is not reliable in a headless desktop session.
  console.log('PARTIAL zoom: bridge shortcut requires interactive keyboard; preference command is covered by app tests')
} catch (error) {
  failed = true
  console.error(error.message)
} finally {
  writeFileSync(logPath, log())
  if (child && child.exitCode === null) child.kill()
}
if (failed) process.exit(1)
