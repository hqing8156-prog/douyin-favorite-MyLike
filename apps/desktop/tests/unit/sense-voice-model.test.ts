import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import {
  downloadSenseVoiceModel,
  inspectSenseVoiceModel,
  resolveSenseVoiceModelDirectory,
  SENSE_VOICE_MODEL_SIZE_BYTES
} from '../../src/main/sense-voice-model'

it('resolves the managed default directory when no custom path is configured', () => {
  expect(resolveSenseVoiceModelDirectory('', 'C:\\data')).toBe(join('C:\\data', 'models', 'sense-voice'))
  expect(resolveSenseVoiceModelDirectory('  D:\\models\\sensevoice  ', 'C:\\data')).toBe(
    'D:\\models\\sensevoice'
  )
})

it('reports missing model files and recognises a complete directory', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mylike-sensevoice-inspect-'))
  try {
    expect(await inspectSenseVoiceModel(directory)).toEqual({
      installed: false,
      missing: ['model.int8.onnx', 'tokens.txt']
    })
    await writeFile(join(directory, 'model.int8.onnx'), 'weights')
    expect(await inspectSenseVoiceModel(directory)).toEqual({
      installed: false,
      missing: ['tokens.txt']
    })
    await writeFile(join(directory, 'tokens.txt'), 'tokens')
    expect(await inspectSenseVoiceModel(directory)).toEqual({ installed: true, missing: [] })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('downloads both model files and falls back to the next mirror', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mylike-sensevoice-download-'))
  try {
    const files: Record<string, string> = { 'model.int8.onnx': 'weights', 'tokens.txt': 'tokens' }
    const fetcher = vi.fn(async (url: string) => {
      if (url.includes('hf-mirror.com') && url.endsWith('model.int8.onnx'))
        return new Response('mirror down', { status: 503 })
      const name = url.endsWith('model.int8.onnx') ? 'model.int8.onnx' : 'tokens.txt'
      const body = new TextEncoder().encode(files[name])
      return new Response(body, {
        status: 200,
        headers: { 'content-length': String(body.length) }
      })
    })
    const progress: { received: number; total: number }[] = []
    await downloadSenseVoiceModel({
      directory,
      onProgress: (received, total) => progress.push({ received, total }),
      fetcher: fetcher as unknown as typeof fetch
    })
    expect(await readFile(join(directory, 'model.int8.onnx'), 'utf8')).toBe('weights')
    expect(await readFile(join(directory, 'tokens.txt'), 'utf8')).toBe('tokens')
    expect(progress.at(-1)).toEqual({
      received: SENSE_VOICE_MODEL_SIZE_BYTES,
      total: SENSE_VOICE_MODEL_SIZE_BYTES
    })
    expect(await inspectSenseVoiceModel(directory)).toEqual({ installed: true, missing: [] })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('keeps finished files and skips re-downloading them', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mylike-sensevoice-resume-'))
  try {
    await writeFile(join(directory, 'model.int8.onnx'), 'existing weights')
    const fetcher = vi.fn(
      async (_url: string) => new Response(new TextEncoder().encode('tokens'), { status: 200 })
    )
    await downloadSenseVoiceModel({
      directory,
      onProgress: () => {},
      fetcher: fetcher as unknown as typeof fetch
    })
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(String(fetcher.mock.calls[0]?.[0])).toMatch(/tokens\.txt$/)
    expect(await readFile(join(directory, 'model.int8.onnx'), 'utf8')).toBe('existing weights')
    expect(await readFile(join(directory, 'tokens.txt'), 'utf8')).toBe('tokens')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('fails when every mirror returns an incomplete file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'mylike-sensevoice-incomplete-'))
  try {
    const fetcher = vi.fn(
      async () =>
        new Response(new TextEncoder().encode('ab'), { status: 200, headers: { 'content-length': '5' } })
    )
    await expect(
      downloadSenseVoiceModel({
        directory,
        onProgress: () => {},
        fetcher: fetcher as unknown as typeof fetch
      })
    ).rejects.toThrow(/model\.int8\.onnx/)
    expect(await inspectSenseVoiceModel(directory)).toEqual({
      installed: false,
      missing: ['model.int8.onnx', 'tokens.txt']
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
