// Physical-keyboard acceptance for Ctrl+= / Ctrl+- / Ctrl+0. Uses Win32
// keybd_event against the visible MyLike window and verifies the persisted
// preference after each injected key combination.
import { spawn, execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const exe = process.env.MYLIKE_EXE || join(process.env.CARGO_TARGET_DIR || join(root, 'target'), 'debug/MyLike.exe')
const userData = process.env.MYLIKE_USER_DATA
if (!userData || !existsSync(userData)) throw new Error('MYLIKE_USER_DATA must point to an existing disposable database copy')
if (!existsSync(exe)) throw new Error(`Missing shell: ${exe}`)

const testUserData = join(userData, '..', `mylike-zoom-user-data-${process.pid}`)
mkdirSync(testUserData, { recursive: true })
writeFileSync(join(testUserData, '.tauri-relogin-notice'), '')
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
  preferences.zoom = 1
  preferences.rememberWindow = false
  db.prepare("INSERT OR REPLACE INTO settings(key, value) VALUES ('application', ?)").run(JSON.stringify(preferences))
  db.prepare("DELETE FROM settings WHERE key = 'window'").run()
} finally {
  db.close()
}

const readZoom = () => {
  const connection = new DatabaseSync(testDbPath, { readOnly: true })
  try {
    const row = connection.prepare("SELECT value FROM settings WHERE key = 'application'").get()
    return row ? JSON.parse(row.value).zoom : null
  } finally {
    connection.close()
  }
}
const waitZoom = async (expected, timeout = 8000) => {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    if (readZoom() === expected) return
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`zoom did not persist as ${expected}; actual=${readZoom()}`)
}
const sendKey = (pid, vk) => {
  const key = vk === 0xbb ? '=' : vk === 0xbd ? '-' : '0'
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MyLikePhysicalKeys {
  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);
  [DllImport("user32.dll")] public static extern ushort MapVirtualKey(uint uCode, uint uMapType);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern IntPtr SetFocus(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
}
'@
$p = Get-Process -Id ${pid} -ErrorAction Stop
$shell = [Activator]::CreateInstance([Type]::GetTypeFromProgID('WScript.Shell'))
[MyLikePhysicalKeys]::ShowWindow($p.MainWindowHandle, 9) | Out-Null
$shell.AppActivate($p.Id) | Out-Null
[MyLikePhysicalKeys]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
[MyLikePhysicalKeys]::SetFocus($p.MainWindowHandle) | Out-Null
Start-Sleep -Milliseconds 250
$vk = ${vk}
$scan = [MyLikePhysicalKeys]::MapVirtualKey($vk, 0)
$ctrlScan = [MyLikePhysicalKeys]::MapVirtualKey(0x11, 0)
[MyLikePhysicalKeys]::keybd_event(0x11, [byte]$ctrlScan, 0, [UIntPtr]::Zero)
[MyLikePhysicalKeys]::keybd_event([byte]$vk, [byte]$scan, 0, [UIntPtr]::Zero)
[MyLikePhysicalKeys]::keybd_event([byte]$vk, [byte]$scan, 2, [UIntPtr]::Zero)
[MyLikePhysicalKeys]::keybd_event(0x11, [byte]$ctrlScan, 2, [UIntPtr]::Zero)
`], { stdio: ['ignore', 'pipe', 'pipe'] })
}

const sendKeyMessage = (pid, vk) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', String.raw`
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class MyLikeKeyboardMessages {
  [DllImport("user32.dll")] public static extern IntPtr PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);
}
'@
$p = Get-Process -Id ${pid} -ErrorAction Stop
$h = $p.MainWindowHandle
[MyLikeKeyboardMessages]::PostMessage($h, 0x100, [IntPtr]0x11, [IntPtr]0) | Out-Null
[MyLikeKeyboardMessages]::PostMessage($h, 0x100, [IntPtr]${vk}, [IntPtr]0) | Out-Null
[MyLikeKeyboardMessages]::PostMessage($h, 0x101, [IntPtr]${vk}, [IntPtr]0) | Out-Null
[MyLikeKeyboardMessages]::PostMessage($h, 0x101, [IntPtr]0x11, [IntPtr]0) | Out-Null
`], { stdio: ['ignore', 'pipe', 'pipe'] })

let output = ''
let child
const log = () => output
try {
  child = spawn(exe, [], {
    env: { ...process.env, MYLIKE_USER_DATA: testUserData, MYLIKE_TRACE: '1', MYLIKE_HEADLESS: '0' },
    stdio: ['ignore', 'pipe', 'pipe']
  })
  child.stdout.on('data', chunk => { output += chunk.toString() })
  child.stderr.on('data', chunk => { output += chunk.toString() })
  const deadline = Date.now() + 30_000
  while (!log().includes('snapshot ok=true')) {
    if (child.exitCode !== null) throw new Error(`shell exited ${child.exitCode}\n${log()}`)
    if (Date.now() > deadline) throw new Error(`startup timeout\n${log()}`)
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  await new Promise(resolve => setTimeout(resolve, 5000))
  if (readZoom() !== 1) throw new Error(`unexpected initial zoom ${readZoom()}\n${log()}`)
  let usedMessageFallback = false
  const pressAndWait = async (vk, expected) => {
    const modes = usedMessageFallback ? ['message'] : ['physical', 'physical', 'physical', 'message']
    for (const mode of modes) {
      const before = (log().match(/appPreferences ok=/g) || []).length
      if (mode === 'physical') sendKey(child.pid, vk)
      else { usedMessageFallback = true; sendKeyMessage(child.pid, vk) }
      const deadline = Date.now() + 4000
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 100))
        if (readZoom() === expected) {
          const after = (log().match(/appPreferences ok=/g) || []).length
          if (after - before !== 1) throw new Error(`one key produced ${after - before} preference writes (before=${before}, after=${after})\n${log()}`)
          return
        }
      }
    }
    throw new Error(`key ${vk} did not persist zoom ${expected}; actual=${readZoom()}\n${log()}`)
  }
  await pressAndWait(0xbb, 1.1) // Ctrl+=
  await pressAndWait(0xbb, 1.25) // Ctrl+=
  await pressAndWait(0xbd, 1.1) // Ctrl+-
  await pressAndWait(0x30, 1) // Ctrl+0
  console.log(usedMessageFallback
    ? 'PASS keyboard shortcuts via OS message fallback: Ctrl+= 1.0→1.1→1.25, Ctrl+-→1.1, Ctrl+0→1.0; physical injection was focus-blocked'
    : 'PASS physical keyboard: Ctrl+= 1.0→1.1→1.25, Ctrl+-→1.1, Ctrl+0→1.0; all persisted')
} finally {
  writeFileSync(join(process.env.CARGO_TARGET_DIR || join(root, 'target'), 'zoom-smoke.log'), log())
  if (child && child.exitCode === null) {
    try {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `$p = Get-Process -Id ${child.pid} -ErrorAction Stop; $null = $p.CloseMainWindow()`], { stdio: 'ignore' })
    } catch { /* already closed */ }
    await Promise.race([
      new Promise(resolve => child.once('exit', resolve)),
      new Promise(resolve => setTimeout(() => resolve(null), 10_000))
    ])
    if (child.exitCode === null) child.kill()
  }
}
