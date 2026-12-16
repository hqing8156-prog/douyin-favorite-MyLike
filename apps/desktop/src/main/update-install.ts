import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { copyFile, mkdir, readdir, rename, stat, unlink } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import type { UpdateInstallKind } from '../shared/contracts'
import { isNewerVersion } from './update-check'

const DOWNLOAD_TIMEOUT_MS = 30 * 60_000
const PROGRESS_INTERVAL_MS = 150

function safeFileName(name: string): string {
  const cleaned = basename(name).replace(/[^A-Za-z0-9._-]/g, '_')
  if (!cleaned || cleaned === '.' || cleaned === '..') throw new Error('安装包名称无效')
  return cleaned
}

/** Downloads a release asset to `targetDirectory`, reporting throttled progress. */
export async function downloadUpdateAsset(input: {
  assetName: string
  assetUrl: string
  targetDirectory: string
  size: number | null
  userAgent: string
  onProgress: (receivedBytes: number, totalBytes: number | null) => void
  fetcher?: typeof fetch
}): Promise<{ path: string; size: number }> {
  if (!/^https:\/\/github\.com\//.test(input.assetUrl)) throw new Error('下载地址无效')
  const fileName = safeFileName(input.assetName)
  const fetcher = input.fetcher ?? fetch
  const response = await fetcher(input.assetUrl, {
    headers: { 'User-Agent': input.userAgent, Accept: 'application/octet-stream' },
    redirect: 'follow',
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
  })
  if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
  const contentLength = Number(response.headers.get('content-length'))
  const totalBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : input.size
  await mkdir(input.targetDirectory, { recursive: true })
  const file = join(input.targetDirectory, fileName)
  const temporary = `${file}.download`
  let receivedBytes = 0,
    lastReport = 0
  const tracked = (async function* () {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      receivedBytes += chunk.byteLength
      const now = Date.now()
      if (now - lastReport >= PROGRESS_INTERVAL_MS) {
        lastReport = now
        input.onProgress(receivedBytes, totalBytes)
      }
      yield chunk
    }
  })()
  try {
    await pipeline(Readable.from(tracked), createWriteStream(temporary))
    const written = (await stat(temporary)).size
    if (!written) throw new Error('下载的文件为空。')
    if (totalBytes && written !== totalBytes) throw new Error('下载的文件不完整。')
    await rename(temporary, file)
    input.onProgress(written, totalBytes ?? written)
    return { path: file, size: written }
  } catch (error) {
    await unlink(temporary).catch(() => {})
    throw error
  }
}

function scheduleAfterExit(command: string): void {
  // Wait briefly for this instance to quit so the installer or the new build
  // does not collide with the single-instance lock or locked executable files.
  const line = `ping -n 3 127.0.0.1 >nul & ${command}`
  const child = spawn('cmd.exe', ['/d', '/c', line], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true
  })
  child.unref()
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Removes portable executables left behind by older versions. The freshly
 * started copy runs this after the previous process has exited and released
 * its file lock; files that cannot be removed (locked, read-only) stay put.
 */
export async function cleanupOldPortableExecutables(input: {
  directory: string
  currentVersion: string
  arch?: string
  currentExecutable?: string | null
}): Promise<string[]> {
  const arch = input.arch ?? process.arch
  const pattern = new RegExp(`^MyLike-(\\d+\\.\\d+\\.\\d+)-win-${escapeRegExp(arch)}-portable\\.exe$`, 'i')
  const currentExecutable = input.currentExecutable ? resolve(input.currentExecutable).toLowerCase() : null
  const removed: string[] = []
  try {
    for (const entry of await readdir(input.directory, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const match = pattern.exec(entry.name)
      if (!match) continue
      const file = join(input.directory, entry.name)
      // Only remove strictly older releases, and never the running executable.
      if (!isNewerVersion(input.currentVersion, match[1]!)) continue
      if (currentExecutable && resolve(file).toLowerCase() === currentExecutable) continue
      try {
        await unlink(file)
        removed.push(file)
      } catch {
        // A locked or read-only file is left for a later launch.
      }
    }
  } catch {
    // An unreadable directory simply skips cleanup.
  }
  return removed
}

/**
 * Installs a downloaded update for the running install kind. Installer and
 * portable copies launch the new package after this process quits; archive
 * copies simply return the downloaded path for the caller to reveal.
 */
export async function installUpdateFile(
  kind: UpdateInstallKind,
  downloadedPath: string,
  assetName: string,
  quit: () => void
): Promise<{ kind: 'launching' | 'downloaded'; path: string }> {
  if (process.platform !== 'win32') return { kind: 'downloaded', path: downloadedPath }
  if (kind === 'installer') {
    // The installer runs silently after this process quits; the downloaded
    // setup file is removed once the installer has finished.
    scheduleAfterExit(`"${downloadedPath}" /S & del /f /q "${downloadedPath}"`)
    quit()
    return { kind: 'launching', path: downloadedPath }
  }
  if (kind === 'portable') {
    let target = downloadedPath
    const portableDir = process.env.PORTABLE_EXECUTABLE_DIR
    if (portableDir) {
      try {
        const destination = join(portableDir, safeFileName(assetName))
        await copyFile(downloadedPath, destination)
        target = destination
        // The downloaded copy is no longer needed beside the old portable exe.
        await unlink(downloadedPath).catch(() => {})
      } catch {
        // A read-only portable directory falls back to the downloaded copy.
        target = downloadedPath
      }
    }
    scheduleAfterExit(`start "" "${target}"`)
    quit()
    return { kind: 'launching', path: target }
  }
  return { kind: 'downloaded', path: downloadedPath }
}
