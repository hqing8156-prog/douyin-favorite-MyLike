import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { cleanupOldPortableExecutables, downloadUpdateAsset } from '../../src/main/update-install'

const assetUrl =
  'https://github.com/hqing8156-prog/douyin-favorite-MyLike/releases/download/v2.3.0/MyLike-2.3.0-win-x64-setup.exe'

it('downloads an update asset and reports progress', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mylike-update-download-'))
  try {
    const bytes = new Uint8Array([1, 2, 3, 4, 5])
    const fetcher = vi.fn(
      async () =>
        new Response(bytes, {
          status: 200,
          headers: { 'content-length': String(bytes.length) }
        })
    )
    const progress: { received: number; total: number | null }[] = []
    const result = await downloadUpdateAsset({
      assetName: 'MyLike-2.3.0-win-x64-setup.exe',
      assetUrl,
      targetDirectory: directory,
      size: bytes.length,
      userAgent: 'MyLike/2.2.4',
      onProgress: (received, total) => progress.push({ received, total }),
      fetcher: fetcher as unknown as typeof fetch
    })
    expect(result.path).toBe(join(directory, 'MyLike-2.3.0-win-x64-setup.exe'))
    expect(result.size).toBe(bytes.length)
    expect([...(await readFile(result.path))]).toEqual([...bytes])
    expect(progress.at(-1)).toEqual({ received: bytes.length, total: bytes.length })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('rejects download URLs outside GitHub and incomplete downloads', async () => {
  await expect(
    downloadUpdateAsset({
      assetName: 'setup.exe',
      assetUrl: 'https://example.com/setup.exe',
      targetDirectory: tmpdir(),
      size: null,
      userAgent: 'MyLike/2.2.4',
      onProgress: () => {}
    })
  ).rejects.toThrow()

  const directory = await mkdtemp(join(tmpdir(), 'mylike-update-download-'))
  try {
    const fetcher = vi.fn(
      async () => new Response(new Uint8Array([1, 2]), { status: 200, headers: { 'content-length': '5' } })
    )
    await expect(
      downloadUpdateAsset({
        assetName: 'setup.exe',
        assetUrl,
        targetDirectory: directory,
        size: 5,
        userAgent: 'MyLike/2.2.4',
        onProgress: () => {},
        fetcher: fetcher as unknown as typeof fetch
      })
    ).rejects.toThrow()
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('removes only older portable executables on startup', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mylike-portable-cleanup-'))
  try {
    const names = [
      'MyLike-2.2.1-win-x64-portable.exe',
      'MyLike-2.2.2-win-x64-portable.exe',
      'MyLike-2.2.5-win-x64-portable.exe',
      'MyLike-2.2.1-win-x64-setup.exe',
      'MyLike-2.2.1-win-arm64-portable.exe',
      'unrelated.exe'
    ]
    for (const name of names) await writeFile(join(directory, name), 'x')
    const removed = await cleanupOldPortableExecutables({
      directory,
      currentVersion: '2.2.5',
      arch: 'x64',
      // Pretend 2.2.2 is the running executable; it must survive regardless.
      currentExecutable: join(directory, 'MyLike-2.2.2-win-x64-portable.exe')
    })
    expect(removed).toEqual([join(directory, 'MyLike-2.2.1-win-x64-portable.exe')])
    expect((await readdir(directory)).sort()).toEqual([
      'MyLike-2.2.1-win-arm64-portable.exe',
      'MyLike-2.2.1-win-x64-setup.exe',
      'MyLike-2.2.2-win-x64-portable.exe',
      'MyLike-2.2.5-win-x64-portable.exe',
      'unrelated.exe'
    ])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
