import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { readZip } from './zip'

/**
 * The MyLike-adapted Folio reader lives in its own repository (the GPL-3.0
 * source of the modified reader). The app downloads the GitHub archive of a
 * tagged release of that repository: `https://github.com/<owner>/<repo>/archive/refs/tags/<tag>.zip`.
 * Update the tag here when the reader changes; tools/sync-folio.mjs keeps the
 * repository in step with src/renderer/public/folio.
 */
export const FOLIO_REPOSITORY = 'hqing8156-prog/mylike-folio'
export const FOLIO_TAG = 'folio-1'
/**
 * Approximate size of the archive (the extracted files are about 38 MB), shown
 * before downloading and used for progress because codeload sends no
 * content-length.
 */
export const FOLIO_ARCHIVE_SIZE_BYTES = 33_400_000
/** Optional SHA-256 of the archive; GitHub archives are rebuilt on demand, so it stays empty. */
export const FOLIO_ARCHIVE_SHA256 = ''
const ARCHIVE_URL = `https://github.com/${FOLIO_REPOSITORY}/archive/refs/tags/${FOLIO_TAG}.zip`
/** Mirrors tried after the official GitHub link; the last one that works wins. */
export const FOLIO_DOWNLOAD_SOURCES = [
  ARCHIVE_URL,
  `https://ghfast.top/${ARCHIVE_URL}`,
  `https://gh-proxy.com/${ARCHIVE_URL}`
]

/**
 * Files that must exist inside an installed Folio directory. The reader itself
 * cannot start without them, so a half-extracted or foreign directory is
 * reported as missing instead of being served.
 */
export const FOLIO_REQUIRED_FILES = [
  'index.html',
  'css/app.css',
  'js/main.js',
  'js/mylike-bridge.js',
  'js/mylike-chrome.js',
  'js/zh.js',
  'vendor/three/three.module.min.js'
] as const

const DOWNLOAD_TIMEOUT_MS = 30 * 60_000
const PROGRESS_INTERVAL_MS = 150

/** Custom directory when configured, otherwise the managed default under userData. */
export function resolveFolioDirectory(configuredDirectory: string, userData: string): string {
  const configured = configuredDirectory.trim()
  return configured || join(userData, 'folio')
}

export async function inspectFolioResources(
  directory: string
): Promise<{ installed: boolean; missing: string[] }> {
  const missing: string[] = []
  for (const name of FOLIO_REQUIRED_FILES) {
    try {
      const info = await stat(join(directory, name))
      if (!info.isFile() || info.size === 0) missing.push(name)
    } catch {
      missing.push(name)
    }
  }
  return { installed: missing.length === 0, missing }
}

/** Resolves an archive entry below `root`, rejecting absolute and parent paths. */
function entryTarget(root: string, name: string): string | null {
  const normalized = name.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized))
    throw new Error(`资源包包含无效路径：${name}`)
  const segments = normalized.split('/').filter((segment) => segment.length > 0 && segment !== '.')
  if (segments.some((segment) => segment === '..')) throw new Error(`资源包包含无效路径：${name}`)
  if (!segments.length) return null
  const target = resolve(root, ...segments)
  if (!target.startsWith(root + sep)) throw new Error(`资源包包含无效路径：${name}`)
  return target
}

/**
 * The single folder GitHub wraps around a repository archive (`repo-tag/...`).
 * Returns null when the archive has files at its root or must not be stripped.
 */
function archiveRoot(entries: { name: string }[]): string | null {
  let root: string | null = null
  for (const entry of entries) {
    const name = entry.name.replace(/\\/g, '/')
    if (!name || name === '/') continue
    if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return null
    const slash = name.indexOf('/')
    if (slash <= 0) return null
    const top = name.slice(0, slash)
    if (top === '.' || top === '..') return null
    if (root === null) root = top
    else if (root !== top) return null
  }
  return root
}

/** Extracts the files of a zip archive into `directory` (created when needed). */
export async function extractZip(buffer: Buffer, directory: string): Promise<void> {
  const entries = readZip(buffer)
  const root = archiveRoot(entries)
  await mkdir(directory, { recursive: true })
  for (const entry of entries) {
    const name = root ? entry.name.replace(/\\/g, '/').slice(root.length + 1) : entry.name
    if (root && !name) continue
    const isDirectory = name.endsWith('/')
    const target = entryTarget(directory, name)
    if (!target) continue
    if (isDirectory) {
      await mkdir(target, { recursive: true })
      continue
    }
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, entry.data)
  }
}

function sha256(buffer: Buffer): string {
  return createHash('sha256').update(buffer).digest('hex')
}

/**
 * Downloads the Folio resource archive, verifies the optional SHA-256, extracts
 * it into a staging directory and copies the files into `directory`. Mirrors
 * are tried in turn; the installed directory is only touched after the archive
 * has been verified and extracted, so a failed download never breaks an
 * existing reader.
 */
export async function downloadFolioResources(input: {
  directory: string
  onProgress: (receivedBytes: number, totalBytes: number) => void
  fetcher?: typeof fetch
  sources?: string[]
  archiveSha256?: string
  archiveSizeBytes?: number
}): Promise<void> {
  const fetcher = input.fetcher ?? fetch
  const sources = input.sources ?? FOLIO_DOWNLOAD_SOURCES
  const expectedSha = (input.archiveSha256 ?? FOLIO_ARCHIVE_SHA256).toLowerCase()
  let totalBytes = input.archiveSizeBytes ?? FOLIO_ARCHIVE_SIZE_BYTES
  let archive: Buffer | null = null
  let failure: unknown = new Error('没有可用的下载源。')
  for (const source of sources) {
    try {
      const response = await fetcher(source, {
        headers: { Accept: 'application/octet-stream' },
        redirect: 'follow',
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
      })
      if (!response.ok || !response.body) {
        failure = new Error(`HTTP ${response.status}`)
        await response.body?.cancel().catch(() => {})
        continue
      }
      const contentLength = Number(response.headers.get('content-length'))
      if (Number.isFinite(contentLength) && contentLength > 0) totalBytes = contentLength
      const chunks: Buffer[] = []
      let received = 0
      let lastReport = 0
      const report = (force = false) => {
        const now = Date.now()
        if (!force && now - lastReport < PROGRESS_INTERVAL_MS) return
        lastReport = now
        input.onProgress(Math.min(received, totalBytes), totalBytes)
      }
      report(true)
      for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
        chunks.push(Buffer.from(chunk))
        received += chunk.byteLength
        report()
      }
      const data = Buffer.concat(chunks)
      if (!data.length) throw new Error('下载的文件为空。')
      if (expectedSha && sha256(data) !== expectedSha) throw new Error('资源包校验失败。')
      archive = data
      break
    } catch (error) {
      failure = error
    }
  }
  if (!archive) {
    const detail = failure instanceof Error ? `（${failure.message}）` : ''
    throw new Error(`下载 Folio 资源失败${detail}`)
  }
  const doneBytes = Math.max(totalBytes, archive.length)
  input.onProgress(doneBytes, doneBytes)
  const staging = await mkdtemp(join(tmpdir(), 'mylike-folio-'))
  try {
    await extractZip(archive, staging)
    await mkdir(input.directory, { recursive: true })
    await cp(staging, input.directory, { recursive: true, force: true })
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {})
  }
  const checked = await inspectFolioResources(input.directory)
  if (!checked.installed) throw new Error(`资源文件不完整：缺少 ${checked.missing.join('、')}`)
}
