import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { AppUpdateInfo, UpdateInstallKind } from '../shared/contracts'

export const PROJECT_RELEASES_URL = 'https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases'
const LATEST_RELEASE_API =
  'https://api.github.com/repos/hqing8156-prog/douyin-favorite-MyLike/releases/latest'
const REQUEST_TIMEOUT_MS = 10_000
/** electron-builder names the NSIS uninstaller after the product. */
const UNINSTALLER_NAME = 'Uninstall MyLike.exe'

function parseVersion(value: string): number[] | null {
  const match = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/i.exec(value.trim())
  return match ? match.slice(1, 4).map(Number) : null
}

/** True when `latest` is a strictly newer x.y.z release than `current`. */
export function isNewerVersion(latest: string, current: string): boolean {
  const next = parseVersion(latest)
  const now = parseVersion(current)
  if (!next || !now) return false
  for (let index = 0; index < 3; index++) {
    if (next[index] !== now[index]) return next[index]! > now[index]!
  }
  return false
}

/** How this copy of the app was started, which decides the update artifact. */
export function detectInstallKind(
  env: NodeJS.ProcessEnv = process.env,
  execPath: string = process.execPath,
  platform: NodeJS.Platform = process.platform
): UpdateInstallKind {
  if (env.PORTABLE_EXECUTABLE_FILE || env.PORTABLE_EXECUTABLE_DIR) return 'portable'
  if (platform === 'win32') {
    try {
      if (existsSync(join(dirname(execPath), UNINSTALLER_NAME))) return 'installer'
    } catch {
      // An unreadable install directory falls back to the archive layout.
    }
  }
  return 'archive'
}

export interface ReleaseAsset {
  name: string
  url: string
  size: number | null
}

/** Picks the release asset matching this build's installer format. */
export function selectReleaseAsset(
  assets: ReleaseAsset[],
  version: string,
  arch: string,
  kind: UpdateInstallKind
): ReleaseAsset | null {
  const marker = `-${version}-win-${arch}`.toLowerCase()
  const suffix = kind === 'installer' ? '-setup.exe' : kind === 'portable' ? '-portable.exe' : '.zip'
  return (
    assets.find((asset) => {
      const name = asset.name.toLowerCase()
      return name.includes(marker) && name.endsWith(suffix)
    }) ?? null
  )
}

export type UpdateFetcher = typeof fetch

/**
 * Reads the newest GitHub release and reports whether it is newer than the
 * running version, together with the artifact matching this install kind.
 * Network failures come back as a failed result instead of throwing, so the
 * automatic check can stay silent.
 */
export async function checkLatestRelease(
  currentVersion: string,
  fetcher: UpdateFetcher = fetch,
  options: { kind?: UpdateInstallKind; arch?: string } = {}
): Promise<AppUpdateInfo> {
  const checkedAt = Date.now()
  const installKind = options.kind ?? detectInstallKind()
  const arch = options.arch ?? process.arch
  const base = {
    current: currentVersion,
    installKind,
    checkedAt
  }
  try {
    const response = await fetcher(LATEST_RELEASE_API, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': `MyLike/${currentVersion}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const data = (await response.json()) as {
      tag_name?: unknown
      html_url?: unknown
      assets?: unknown
    }
    const tag = typeof data.tag_name === 'string' ? data.tag_name.trim() : ''
    if (!parseVersion(tag)) throw new Error('invalid release tag')
    const latest = tag.replace(/^v/i, '')
    const url =
      typeof data.html_url === 'string' && /^https:\/\/github\.com\//.test(data.html_url)
        ? data.html_url
        : PROJECT_RELEASES_URL
    const assets: ReleaseAsset[] = []
    if (Array.isArray(data.assets)) {
      for (const item of data.assets) {
        if (!item || typeof item !== 'object') continue
        const entry = item as { name?: unknown; browser_download_url?: unknown; size?: unknown }
        if (
          typeof entry.name !== 'string' ||
          typeof entry.browser_download_url !== 'string' ||
          !/^https:\/\/github\.com\//.test(entry.browser_download_url)
        )
          continue
        assets.push({
          name: entry.name,
          url: entry.browser_download_url,
          size: typeof entry.size === 'number' && entry.size > 0 ? entry.size : null
        })
      }
    }
    const available = isNewerVersion(tag, currentVersion)
    const asset = available ? selectReleaseAsset(assets, latest, arch, installKind) : null
    return {
      ...base,
      latest,
      available,
      url,
      assetName: asset?.name ?? null,
      assetUrl: asset?.url ?? null,
      assetSize: asset?.size ?? null,
      error: null
    }
  } catch {
    return {
      ...base,
      latest: null,
      available: false,
      url: PROJECT_RELEASES_URL,
      assetName: null,
      assetUrl: null,
      assetSize: null,
      error: '检查更新失败，请检查网络后重试。'
    }
  }
}
