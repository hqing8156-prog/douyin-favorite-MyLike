import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { deflateRawSync } from 'node:zlib'
import { expect, it, vi } from 'vitest'
import {
  downloadFolioResources,
  extractZip,
  FOLIO_REQUIRED_FILES,
  inspectFolioResources,
  resolveFolioDirectory
} from '../../src/main/folio-resources'
import { crc32, readZip } from '../../src/main/zip'

function makeZip(entries: { name: string; data: string | Buffer; store?: boolean }[]): Buffer {
  const chunks: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const entry of entries) {
    const data = typeof entry.data === 'string' ? Buffer.from(entry.data, 'utf8') : entry.data
    const name = Buffer.from(entry.name, 'utf8')
    const method = entry.store ? 0 : 8
    const compressed = entry.store ? data : deflateRawSync(data)
    const checksum = crc32(data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(0x0800, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt32LE(checksum, 14)
    local.writeUInt32LE(compressed.length, 18)
    local.writeUInt32LE(data.length, 22)
    local.writeUInt16LE(name.length, 26)
    chunks.push(local, name, compressed)
    const header = Buffer.alloc(46)
    header.writeUInt32LE(0x02014b50, 0)
    header.writeUInt16LE(20, 4)
    header.writeUInt16LE(20, 6)
    header.writeUInt16LE(0x0800, 8)
    header.writeUInt16LE(method, 10)
    header.writeUInt32LE(checksum, 16)
    header.writeUInt32LE(compressed.length, 20)
    header.writeUInt32LE(data.length, 24)
    header.writeUInt16LE(name.length, 28)
    header.writeUInt32LE(offset, 42)
    central.push(header, name)
    offset += 30 + name.length + compressed.length
  }
  const centralSize = central.reduce((sum, chunk) => sum + chunk.length, 0)
  const end = Buffer.alloc(22)
  end.writeUInt32LE(0x06054b50, 0)
  end.writeUInt16LE(entries.length, 8)
  end.writeUInt16LE(entries.length, 10)
  end.writeUInt32LE(centralSize, 12)
  end.writeUInt32LE(offset, 16)
  return Buffer.concat([...chunks, ...central, end])
}

function folioZip(extra: { name: string; data: string | Buffer; store?: boolean }[] = []): Buffer {
  return makeZip([
    ...FOLIO_REQUIRED_FILES.map((name) => ({ name, data: `content of ${name}` })),
    { name: 'js/extra.js', data: 'export const extra = 1', store: true },
    ...extra
  ])
}

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex')
}

it('resolves the managed default directory when no custom path is configured', () => {
  expect(resolveFolioDirectory('', 'C:\\data')).toBe(join('C:\\data', 'folio'))
  expect(resolveFolioDirectory('  D:\\folio  ', 'C:\\data')).toBe('D:\\folio')
})

it('reports missing reader files and recognises a complete directory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mylike-folio-inspect-'))
  try {
    const empty = await inspectFolioResources(directory)
    expect(empty.installed).toBe(false)
    expect(empty.missing).toEqual([...FOLIO_REQUIRED_FILES])
    for (const name of FOLIO_REQUIRED_FILES) {
      const path = join(directory, name)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, 'x')
    }
    expect(await inspectFolioResources(directory)).toEqual({ installed: true, missing: [] })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('reads stored and deflated zip entries and rejects corrupted data', () => {
  const archive = makeZip([
    { name: 'a.txt', data: 'hello', store: true },
    { name: 'nested/b.txt', data: 'world '.repeat(100) }
  ])
  expect(readZip(archive).map((entry) => [entry.name, entry.data.toString('utf8')])).toEqual([
    ['a.txt', 'hello'],
    ['nested/b.txt', 'world '.repeat(100)]
  ])
  const corrupted = Buffer.from(archive)
  corrupted[40] = (corrupted[40] ?? 0) ^ 0xff
  expect(() => readZip(corrupted)).toThrow()
})

it('rejects zip entries that would escape the target directory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mylike-folio-safe-'))
  try {
    for (const name of ['../evil.txt', '/abs.txt', 'a/../../b.txt', 'C:/evil.txt']) {
      await expect(extractZip(makeZip([{ name, data: 'x' }]), directory)).rejects.toThrow(/无效路径/)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('strips the single repository folder GitHub wraps around archives', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mylike-folio-root-'))
  try {
    const prefix = 'mylike-folio-folio-1'
    const archive = makeZip([
      { name: `${prefix}/`, data: '' },
      ...FOLIO_REQUIRED_FILES.map((name) => ({ name: `${prefix}/${name}`, data: `content of ${name}` })),
      { name: `${prefix}/js/extra.js`, data: 'export const extra = 1' }
    ])
    await extractZip(archive, directory)
    expect((await inspectFolioResources(directory)).installed).toBe(true)
    expect(await readFile(join(directory, 'js/extra.js'), 'utf8')).toBe('export const extra = 1')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('downloads, verifies and extracts the resource archive, falling back to the next mirror', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mylike-folio-download-'))
  try {
    const archive = folioZip()
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('broken.example')) return new Response('missing', { status: 404 })
      return new Response(new Uint8Array(archive), {
        status: 200,
        headers: { 'content-length': String(archive.length) }
      })
    })
    const progress: { received: number; total: number }[] = []
    await downloadFolioResources({
      directory,
      onProgress: (received, total) => progress.push({ received, total }),
      fetcher: fetcher as unknown as typeof fetch,
      sources: ['https://broken.example/folio.zip', 'https://mirror.example/folio.zip'],
      archiveSha256: sha256(archive),
      archiveSizeBytes: archive.length
    })
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(progress.at(-1)).toEqual({ received: archive.length, total: archive.length })
    expect((await inspectFolioResources(directory)).installed).toBe(true)
    expect(await readFile(join(directory, 'js/extra.js'), 'utf8')).toBe('export const extra = 1')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('rejects an archive whose checksum does not match and keeps the existing files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mylike-folio-keep-'))
  try {
    for (const name of FOLIO_REQUIRED_FILES) {
      // The existing files carry a marker the archive would overwrite.
      const path = join(directory, name)
      await mkdir(dirname(path), { recursive: true })
      await writeFile(path, `old ${name}`)
    }
    const archive = folioZip()
    const fetcher = vi.fn(
      async () =>
        new Response(new Uint8Array(archive), {
          status: 200,
          headers: { 'content-length': String(archive.length) }
        })
    )
    await expect(
      downloadFolioResources({
        directory,
        onProgress: () => {},
        fetcher: fetcher as unknown as typeof fetch,
        sources: ['https://mirror.example/folio.zip'],
        archiveSha256: '0'.repeat(64),
        archiveSizeBytes: archive.length
      })
    ).rejects.toThrow(/校验失败/)
    expect(await readFile(join(directory, 'index.html'), 'utf8')).toBe('old index.html')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
