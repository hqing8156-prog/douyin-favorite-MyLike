import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'

export const SENSE_VOICE_MODEL_NAME = 'SenseVoiceSmall'
export const SENSE_VOICE_MODEL_FILES = ['model.int8.onnx', 'tokens.txt'] as const
// Byte sizes of the files published in csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17.
const SENSE_VOICE_MODEL_FILE_SIZES: Record<(typeof SENSE_VOICE_MODEL_FILES)[number], number> = {
  'model.int8.onnx': 239_233_841,
  'tokens.txt': 315_894
}
export const SENSE_VOICE_MODEL_SIZE_BYTES =
  SENSE_VOICE_MODEL_FILE_SIZES['model.int8.onnx'] + SENSE_VOICE_MODEL_FILE_SIZES['tokens.txt']

const MODEL_REPOSITORY = 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17'
const DOWNLOAD_TIMEOUT_MS = 30 * 60_000
const PROGRESS_INTERVAL_MS = 150
// Mirrors first: the official host is not reachable from every network.
const SOURCES = [
  `https://hf-mirror.com/${MODEL_REPOSITORY}/resolve/main`,
  `https://huggingface.co/${MODEL_REPOSITORY}/resolve/main`
]

/** Custom directory when configured, otherwise the managed default under userData. */
export function resolveSenseVoiceModelDirectory(configuredDirectory: string, userData: string): string {
  const configured = configuredDirectory.trim()
  return configured || join(userData, 'models', 'sense-voice')
}

export async function inspectSenseVoiceModel(
  directory: string
): Promise<{ installed: boolean; missing: string[] }> {
  const missing: string[] = []
  for (const name of SENSE_VOICE_MODEL_FILES) {
    try {
      const info = await stat(join(directory, name))
      if (!info.isFile() || info.size === 0) missing.push(name)
    } catch {
      missing.push(name)
    }
  }
  return { installed: missing.length === 0, missing }
}

/**
 * Downloads the SenseVoice files missing from `directory`, trying each mirror in
 * turn. Finished files are kept in place so an interrupted run resumes from the
 * remaining file instead of re-fetching the model weights.
 */
export async function downloadSenseVoiceModel(input: {
  directory: string
  onProgress: (receivedBytes: number, totalBytes: number) => void
  fetcher?: typeof fetch
}): Promise<void> {
  const fetcher = input.fetcher ?? fetch
  const totalBytes = SENSE_VOICE_MODEL_SIZE_BYTES
  await mkdir(input.directory, { recursive: true })
  let completedBytes = 0
  let lastReport = 0
  const report = (receivedBytes: number, force = false) => {
    const now = Date.now()
    if (!force && now - lastReport < PROGRESS_INTERVAL_MS) return
    lastReport = now
    input.onProgress(Math.min(receivedBytes, totalBytes), totalBytes)
  }
  report(0, true)
  for (const name of SENSE_VOICE_MODEL_FILES) {
    const file = join(input.directory, name)
    const existing = await stat(file).catch(() => null)
    if (existing?.isFile() && existing.size > 0) {
      completedBytes += existing.size
      report(completedBytes, true)
      continue
    }
    const baseBytes = completedBytes
    let failure: unknown = new Error('没有可用的下载源。')
    let downloaded = false
    for (const source of SOURCES) {
      const temporary = `${file}.download`
      try {
        const response = await fetcher(`${source}/${name}`, {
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
        let written = 0
        const tracked = (async function* () {
          for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
            written += chunk.byteLength
            report(baseBytes + written)
            yield chunk
          }
        })()
        try {
          await pipeline(Readable.from(tracked), createWriteStream(temporary))
          if (!written) throw new Error('下载的文件为空。')
          if (Number.isFinite(contentLength) && contentLength > 0 && written !== contentLength)
            throw new Error('下载的文件不完整。')
          await rename(temporary, file)
        } catch (error) {
          await rm(temporary, { force: true }).catch(() => {})
          throw error
        }
        completedBytes = baseBytes + written
        report(completedBytes, true)
        downloaded = true
        break
      } catch (error) {
        failure = error
      }
    }
    if (!downloaded) {
      const detail = failure instanceof Error ? `（${failure.message}）` : ''
      throw new Error(`下载 ${name} 失败${detail}`)
    }
  }
  input.onProgress(totalBytes, totalBytes)
}
