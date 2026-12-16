import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import {
  checkLatestRelease,
  detectInstallKind,
  isNewerVersion,
  PROJECT_RELEASES_URL,
  selectReleaseAsset
} from '../../src/main/update-check'

const asset = (name: string) => {
  const url = `https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/download/v2.3.0/${name}`
  return { name, url, browser_download_url: url, size: 1000 }
}

function releaseResponse(tag_name: string, html_url?: string, assets: unknown[] = []) {
  return new Response(JSON.stringify({ tag_name, html_url, assets }), { status: 200 })
}

it('compares x.y.z versions ignoring a v prefix', () => {
  expect(isNewerVersion('v2.3.0', '2.2.4')).toBe(true)
  expect(isNewerVersion('2.2.4', '2.2.4')).toBe(false)
  expect(isNewerVersion('v2.2.3', '2.2.4')).toBe(false)
  expect(isNewerVersion('2.2.10', '2.2.4')).toBe(true)
  expect(isNewerVersion('nightly', '2.2.4')).toBe(false)
})

it('detects how the app was installed', async () => {
  expect(detectInstallKind({ PORTABLE_EXECUTABLE_DIR: 'C:\\Tools' }, 'C:\\Tools\\MyLike.exe')).toBe(
    'portable'
  )
  const directory = await mkdtemp(join(tmpdir(), 'mylike-install-kind-'))
  try {
    const execPath = join(directory, 'MyLike.exe')
    expect(detectInstallKind({}, execPath, 'win32')).toBe('archive')
    await writeFile(join(directory, 'Uninstall MyLike.exe'), '')
    expect(existsSync(join(directory, 'Uninstall MyLike.exe'))).toBe(true)
    expect(detectInstallKind({}, execPath, 'win32')).toBe('installer')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('picks the release asset matching the install kind', () => {
  const assets = [
    asset('MyLike-2.3.0-win-x64-setup.exe'),
    asset('MyLike-2.3.0-win-x64-portable.exe'),
    asset('MyLike-2.3.0-win-x64.zip')
  ]
  expect(selectReleaseAsset(assets, '2.3.0', 'x64', 'installer')?.name).toBe('MyLike-2.3.0-win-x64-setup.exe')
  expect(selectReleaseAsset(assets, '2.3.0', 'x64', 'portable')?.name).toBe(
    'MyLike-2.3.0-win-x64-portable.exe'
  )
  expect(selectReleaseAsset(assets, '2.3.0', 'x64', 'archive')?.name).toBe('MyLike-2.3.0-win-x64.zip')
  expect(selectReleaseAsset(assets, '2.3.0', 'x64', 'installer')?.url).toContain(
    'MyLike-2.3.0-win-x64-setup.exe'
  )
  expect(selectReleaseAsset(assets.slice(2), '2.3.0', 'x64', 'installer')).toBeNull()
})

it('reports an available update with the matching download asset', async () => {
  const assets = [
    asset('MyLike-2.3.0-win-x64-setup.exe'),
    asset('MyLike-2.3.0-win-x64-portable.exe'),
    asset('MyLike-2.3.0-win-x64.zip')
  ]
  const fetcher = vi.fn(async () =>
    releaseResponse(
      'v2.3.0',
      'https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/tag/v2.3.0',
      assets
    )
  )
  const installer = await checkLatestRelease('2.2.4', fetcher as unknown as typeof fetch, {
    kind: 'installer',
    arch: 'x64'
  })
  expect(installer).toMatchObject({
    current: '2.2.4',
    latest: '2.3.0',
    available: true,
    installKind: 'installer',
    assetName: 'MyLike-2.3.0-win-x64-setup.exe',
    assetSize: 1000,
    error: null
  })
  expect(installer.assetUrl).toContain('MyLike-2.3.0-win-x64-setup.exe')
  expect(installer.url).toContain('/releases/tag/v2.3.0')
  expect(fetcher).toHaveBeenCalledWith(
    expect.stringContaining('/releases/latest'),
    expect.objectContaining({
      headers: expect.objectContaining({ 'User-Agent': 'MyLike/2.2.4' })
    })
  )
  const portable = await checkLatestRelease('2.2.4', fetcher as unknown as typeof fetch, {
    kind: 'portable',
    arch: 'x64'
  })
  expect(portable.assetName).toBe('MyLike-2.3.0-win-x64-portable.exe')
  const archive = await checkLatestRelease('2.2.4', fetcher as unknown as typeof fetch, {
    kind: 'archive',
    arch: 'x64'
  })
  expect(archive.assetName).toBe('MyLike-2.3.0-win-x64.zip')
})

it('reports no update when the release is not newer', async () => {
  const fetcher = vi.fn(async () =>
    releaseResponse(
      'v2.2.4',
      'https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/tag/v2.2.4',
      [asset('MyLike-2.2.4-win-x64-setup.exe')]
    )
  )
  const result = await checkLatestRelease('2.2.4', fetcher as unknown as typeof fetch, {
    kind: 'installer',
    arch: 'x64'
  })
  expect(result).toMatchObject({
    latest: '2.2.4',
    available: false,
    assetName: null,
    assetUrl: null,
    error: null
  })
})

it('has no download asset when the release lacks the matching package', async () => {
  const fetcher = vi.fn(async () =>
    releaseResponse(
      'v2.3.0',
      'https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/tag/v2.3.0',
      [asset('MyLike-2.3.0-win-x64-portable.exe')]
    )
  )
  const result = await checkLatestRelease('2.2.4', fetcher as unknown as typeof fetch, {
    kind: 'installer',
    arch: 'x64'
  })
  expect(result).toMatchObject({ available: true, assetName: null, assetUrl: null, error: null })
})

it('reports a failure without throwing when the request fails', async () => {
  const fetcher = vi.fn(async () => new Response('rate limited', { status: 403 }))
  const result = await checkLatestRelease('2.2.4', fetcher as unknown as typeof fetch, {
    kind: 'installer',
    arch: 'x64'
  })
  expect(result).toMatchObject({
    available: false,
    latest: null,
    assetName: null,
    assetUrl: null,
    url: PROJECT_RELEASES_URL,
    error: expect.any(String)
  })
})
