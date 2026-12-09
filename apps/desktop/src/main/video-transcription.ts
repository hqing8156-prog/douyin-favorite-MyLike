import { execFile, spawn } from 'node:child_process'
import { access } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import { OfflineRecognizer } from 'sherpa-onnx-node'
import Tesseract from 'tesseract.js'
import { mediaUrlExpired, safeMediaUrl } from '../shared/media-url'
import {
  decodePcm16,
  buildStreamingTranscript,
  parseWebVtt,
  reconcileSubtitleCues,
  selectSubtitleOcrText,
  TRANSCRIPTION_CHUNK_SECONDS,
  TRANSCRIPTION_CHUNK_OVERLAP_SECONDS,
  TRANSCRIPTION_PREVIEW_SECONDS,
  type TranscriptionPhase,
  type TranscriptionProgress,
  type TimedSpeechChunk,
  type TimedSubtitleCue
} from '../shared/transcription'
import { AppError } from './errors'

const TRANSCRIPTION_TIMEOUT_MS = 30 * 60_000
const TRANSCRIPTION_CACHE_VERSION = 'subtitle-ocr-sensevoice-v10'
const VIDEO_USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
const VIDEO_REFERER = 'Referer: https://www.douyin.com/\r\n'
const execFileAsync = promisify(execFile)
const TEXT_SUBTITLE_CODECS = new Set([
  'ass',
  'mov_text',
  'realtext',
  'sami',
  'srt',
  'ssa',
  'text',
  'ttml',
  'webvtt'
])
const JPEG_START = Buffer.from([0xff, 0xd8])
const JPEG_END = Buffer.from([0xff, 0xd9])

export class VideoTranscriber {
  private recognizer: { directory: string; promise: Promise<OfflineRecognizer> } | null = null
  private subtitleOcr: Promise<Tesseract.Worker> | null = null
  private queue: Promise<void> = Promise.resolve()
  private readonly transcripts = new Map<string, string>()
  private readonly inflight = new Map<string, Promise<{ text: string }>>()

  constructor(private readonly onProgress: (progress: TranscriptionProgress) => void = () => {}) {}

  transcribe(
    accountId: string,
    workId: string,
    remote: string,
    configuredModelDirectory: string
  ): Promise<{ text: string }> {
    const url = safeMediaUrl(remote)
    if (!url)
      return Promise.reject(new AppError('TRANSCRIPTION_URL_INVALID', '视频地址无效，请刷新播放地址后重试。'))
    if (mediaUrlExpired(url))
      return Promise.reject(
        new AppError('TRANSCRIPTION_URL_EXPIRED', '视频地址已过期，请刷新播放地址后重试。')
      )

    const key = `${TRANSCRIPTION_CACHE_VERSION}:${accountId}:${workId}`,
      cached = this.transcripts.get(key)
    if (cached !== undefined) return Promise.resolve({ text: cached })
    const active = this.inflight.get(key)
    if (active) return active

    const task = this.queue.then(async () => {
      const previous = this.transcripts.get(key)
      if (previous !== undefined) return { text: previous }
      const report = (phase: TranscriptionPhase, currentChunk = 0, totalChunks = 0, text = '') =>
        this.onProgress({ accountId, workId, phase, currentChunk, totalChunks, text })
      report('checking-subtitles')
      const text = await this.transcribeNow(url, configuredModelDirectory, report)
      this.transcripts.set(key, text)
      if (this.transcripts.size > 200) {
        const oldest = this.transcripts.keys().next().value
        if (oldest) this.transcripts.delete(oldest)
      }
      report('complete', 1, 1, text)
      return { text }
    })
    this.queue = task.then(
      () => undefined,
      () => undefined
    )
    this.inflight.set(key, task)
    this.onProgress({
      accountId,
      workId,
      phase: 'queued',
      currentChunk: 0,
      totalChunks: 0,
      text: ''
    })
    void task.then(
      () => {
        if (this.inflight.get(key) === task) this.inflight.delete(key)
      },
      () => {
        if (this.inflight.get(key) === task) this.inflight.delete(key)
      }
    )
    return task
  }

  private async transcribeNow(
    url: string,
    configuredModelDirectory: string,
    report: (phase: TranscriptionPhase, currentChunk?: number, totalChunks?: number, text?: string) => void
  ): Promise<string> {
    const subtitle = await this.transcribeSubtitle(url, report)
    if (subtitle) return subtitle

    report('loading-model')
    const modelDirectory = configuredModelDirectory.trim()
    if (!modelDirectory)
      throw new AppError('TRANSCRIPTION_MODEL_PATH_REQUIRED', '请在设置中选择 SenseVoice 模型目录。')
    const model = join(modelDirectory, 'model.int8.onnx')
    const tokens = join(modelDirectory, 'tokens.txt')
    const requiredFiles: [string, string][] = [
      [model, 'model.int8.onnx'],
      [tokens, 'tokens.txt']
    ]
    for (const [file, name] of requiredFiles) {
      try {
        await access(file)
      } catch {
        throw new AppError(
          'TRANSCRIPTION_MODEL_NOT_FOUND',
          `SenseVoice 模型目录缺少 ${name}，请在设置中选择包含模型文件的目录。`
        )
      }
    }

    report('loading-subtitle-model')
    const [recognizer, subtitleRecognizer] = await Promise.all([
      this.getRecognizer(modelDirectory, model, tokens),
      this.getSubtitleOcr()
    ])
    report('extracting')
    return await this.transcribeMedia(url, recognizer, subtitleRecognizer, report)
  }

  private getRecognizer(directory: string, model: string, tokens: string): Promise<OfflineRecognizer> {
    if (this.recognizer?.directory === directory) return this.recognizer.promise
    const promise = OfflineRecognizer.createAsync({
      featConfig: { sampleRate: 16_000, featureDim: 80 },
      modelConfig: {
        senseVoice: { model, language: 'auto', useInverseTextNormalization: 1 },
        tokens,
        numThreads: 2,
        provider: 'cpu'
      }
    })
    this.recognizer = { directory, promise }
    void promise.catch(() => {
      if (this.recognizer?.promise === promise) this.recognizer = null
    })
    return promise.catch((error: unknown) => {
      const detail = error instanceof Error ? ` ${error.message}` : ''
      throw new AppError(
        'TRANSCRIPTION_MODEL_LOAD_FAILED',
        `无法加载 SenseVoice 模型，请检查模型目录。${detail}`
      )
    })
  }

  private async transcribeSubtitle(
    url: string,
    report: (phase: TranscriptionPhase, currentChunk?: number, totalChunks?: number, text?: string) => void
  ): Promise<string | null> {
    let output: string
    try {
      ;({ stdout: output } = await execFileAsync(
        'ffprobe',
        [
          '-v',
          'error',
          '-rw_timeout',
          '20000000',
          '-user_agent',
          VIDEO_USER_AGENT,
          '-headers',
          VIDEO_REFERER,
          '-select_streams',
          's',
          '-show_entries',
          'stream=index,codec_name',
          '-of',
          'json',
          url
        ],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: TRANSCRIPTION_TIMEOUT_MS,
          maxBuffer: 20 * 1024 * 1024
        }
      ))
    } catch (error) {
      if (error && typeof error === 'object' && 'killed' in error && error.killed)
        throw new AppError('TRANSCRIPTION_TIMEOUT', '检查视频字幕超时，请检查网络或稍后重试。')
      return null
    }

    let streams: unknown
    try {
      streams = (JSON.parse(output) as { streams?: unknown }).streams
    } catch {
      throw new AppError('TRANSCRIPTION_SUBTITLE_PROBE_FAILED', 'FFprobe 返回了无法解析的字幕信息。')
    }
    if (!Array.isArray(streams)) return null
    const stream = streams.find(
      (item): item is { index: number; codec_name: string } =>
        !!item &&
        typeof item === 'object' &&
        'index' in item &&
        typeof item.index === 'number' &&
        'codec_name' in item &&
        typeof item.codec_name === 'string' &&
        TEXT_SUBTITLE_CODECS.has(item.codec_name)
    )
    if (!stream) return null

    report('extracting-subtitles')
    let subtitleOutput: string
    try {
      ;({ stdout: subtitleOutput } = await execFileAsync(
        'ffmpeg',
        [
          '-hide_banner',
          '-loglevel',
          'error',
          '-rw_timeout',
          '20000000',
          '-user_agent',
          VIDEO_USER_AGENT,
          '-headers',
          VIDEO_REFERER,
          '-i',
          url,
          '-map',
          `0:${stream.index}`,
          '-f',
          'webvtt',
          'pipe:1'
        ],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: TRANSCRIPTION_TIMEOUT_MS,
          maxBuffer: 20 * 1024 * 1024
        }
      ))
    } catch (error) {
      const detail = error instanceof Error ? ` ${error.message}` : ''
      throw new AppError('TRANSCRIPTION_SUBTITLE_FAILED', `提取视频字幕失败。${detail}`)
    }
    return parseWebVtt(subtitleOutput) || null
  }

  private getSubtitleOcr(): Promise<Tesseract.Worker> {
    if (this.subtitleOcr) return this.subtitleOcr
    const unpackedPath = (path: string) =>
      path.replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`)
    const workerPath = unpackedPath(require.resolve('tesseract.js/src/worker-script/node/index.js'))
    const languagePath = unpackedPath(
      join(dirname(require.resolve('@tesseract.js-data/chi_sim')), '4.0.0_best_int')
    )
    const worker = Tesseract.createWorker('chi_sim', Tesseract.OEM.LSTM_ONLY, {
      workerPath,
      langPath: languagePath,
      gzip: true,
      cacheMethod: 'none',
      workerBlobURL: false
    }).catch((error: unknown) => {
      if (this.subtitleOcr === worker) this.subtitleOcr = null
      const detail = error instanceof Error ? ` ${error.message}` : ''
      throw new AppError('TRANSCRIPTION_OCR_LOAD_FAILED', `无法加载本机字幕识别模型。${detail}`)
    })
    this.subtitleOcr = worker
    return worker
  }

  private async probeMediaStartTimes(
    url: string
  ): Promise<{ audioStartSeconds: number; videoStartSeconds: number }> {
    let output: string
    try {
      ;({ stdout: output } = await execFileAsync(
        'ffprobe',
        [
          '-v',
          'error',
          '-rw_timeout',
          '20000000',
          '-user_agent',
          VIDEO_USER_AGENT,
          '-headers',
          VIDEO_REFERER,
          '-show_entries',
          'stream=codec_type,start_time:format=start_time',
          '-of',
          'json',
          url
        ],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: TRANSCRIPTION_TIMEOUT_MS,
          maxBuffer: 1024 * 1024
        }
      ))
    } catch (error) {
      if (error && typeof error === 'object' && 'killed' in error && error.killed)
        throw new AppError('TRANSCRIPTION_TIMEOUT', '读取音视频时间信息超时，请检查网络或稍后重试。')
      const detail = error instanceof Error ? ` ${error.message}` : ''
      if (detail.includes('ENOENT'))
        throw new AppError('TRANSCRIPTION_FFMPEG_REQUIRED', '需要安装 FFmpeg，并确保 ffprobe 命令可用。')
      throw new AppError('TRANSCRIPTION_MEDIA_PROBE_FAILED', `无法读取音视频时间信息。${detail}`)
    }

    let probe: {
      streams?: { codec_type?: unknown; start_time?: unknown }[]
      format?: { start_time?: unknown }
    }
    try {
      probe = JSON.parse(output) as typeof probe
    } catch {
      throw new AppError('TRANSCRIPTION_MEDIA_PROBE_FAILED', 'FFprobe 返回了无法解析的音视频时间信息。')
    }
    const parseSeconds = (value: unknown) => {
      if (typeof value !== 'string') return null
      const seconds = Number(value)
      return Number.isFinite(seconds) ? seconds : null
    }
    const formatStart = parseSeconds(probe.format?.start_time)
    const streams = Array.isArray(probe.streams) ? probe.streams : []
    const streamStart = (type: 'audio' | 'video') => {
      const stream = streams.find(
        (candidate) =>
          candidate &&
          typeof candidate === 'object' &&
          'codec_type' in candidate &&
          candidate.codec_type === type
      )
      return (
        parseSeconds(
          stream && typeof stream === 'object' && 'start_time' in stream ? stream.start_time : null
        ) ??
        formatStart ??
        0
      )
    }

    return { audioStartSeconds: streamStart('audio'), videoStartSeconds: streamStart('video') }
  }

  private async transcribeMedia(
    url: string,
    speechRecognizer: OfflineRecognizer,
    subtitleRecognizer: Tesseract.Worker,
    report: (phase: TranscriptionPhase, currentChunk?: number, totalChunks?: number, text?: string) => void
  ): Promise<string> {
    const { audioStartSeconds, videoStartSeconds } = await this.probeMediaStartTimes(url)
    await subtitleRecognizer.setParameters({
      tessedit_pageseg_mode: Tesseract.PSM.SPARSE_TEXT,
      preserve_interword_spaces: '1'
    })

    const process = spawn(
      'ffmpeg',
      [
        '-hide_banner',
        '-loglevel',
        'error',
        '-rw_timeout',
        '20000000',
        '-user_agent',
        VIDEO_USER_AGENT,
        '-headers',
        VIDEO_REFERER,
        '-i',
        url,
        '-filter_complex',
        '[0:v:0]setpts=PTS-STARTPTS,fps=1,scale=720:1280:force_original_aspect_ratio=decrease,pad=720:1280:(ow-iw)/2:(oh-ih)/2,setsar=1[subtitle_frames]',
        '-map',
        '[subtitle_frames]',
        '-an',
        '-sn',
        '-dn',
        '-f',
        'image2pipe',
        '-vcodec',
        'mjpeg',
        '-q:v',
        '5',
        'pipe:1',
        '-map',
        '0:a:0',
        '-vn',
        '-sn',
        '-dn',
        '-af',
        'asetpts=PTS-STARTPTS',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-f',
        's16le',
        '-acodec',
        'pcm_s16le',
        'pipe:3'
      ],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'pipe'] }
    )
    const videoOutput = process.stdout
    const errorOutput = process.stderr
    const audioOutput = process.stdio[3]
    if (
      !(videoOutput instanceof Readable) ||
      !(errorOutput instanceof Readable) ||
      !(audioOutput instanceof Readable)
    ) {
      process.kill()
      throw new AppError('TRANSCRIPTION_MEDIA_FAILED', '无法启动 FFmpeg 媒体输出管道。')
    }
    let resolveExit!: (result: { code?: number | null; error?: Error }) => void
    let exitSettled = false
    const exited = new Promise<{ code?: number | null; error?: Error }>((resolve) => {
      resolveExit = (result) => {
        if (exitSettled) return
        exitSettled = true
        resolve(result)
      }
    })
    let killed = false
    const timedOut = new AppError('TRANSCRIPTION_TIMEOUT', '扫描视频字幕超时，请检查网络或稍后重试。')
    const timer = setTimeout(() => {
      killed = true
      process.kill()
    }, TRANSCRIPTION_TIMEOUT_MS)
    const backstop = setTimeout(() => {
      videoOutput.destroy()
      audioOutput.destroy()
      errorOutput.destroy()
      resolveExit({ error: new Error('timeout') })
    }, TRANSCRIPTION_TIMEOUT_MS + 5_000)
    let stderr = ''
    errorOutput.on('data', (data: Buffer) => {
      if (stderr.length < 4096) stderr += data.toString('utf8').slice(0, 4096 - stderr.length)
    })
    process.once('error', (error) => resolveExit({ error }))
    process.once('close', (code) => resolveExit({ code }))

    const subtitleCues: TimedSubtitleCue[] = []
    const seenCuesByChunk = new Map<number, Set<string>>()
    const speechChunks: TimedSpeechChunk[] = []
    let speechTranscript = ''
    let currentFrame = 0
    const recognizeFrame = async (jpeg: Buffer) => {
      const { data } = await subtitleRecognizer.recognize(jpeg, {}, { text: true, blocks: true })
      const cue = selectSubtitleOcrText(data.blocks, 720, 1280)
      const timeSeconds = currentFrame
      const audioTimeSeconds = timeSeconds + videoStartSeconds - audioStartSeconds
      const chunkIndex = Math.floor(
        audioTimeSeconds / (TRANSCRIPTION_CHUNK_SECONDS - TRANSCRIPTION_CHUNK_OVERLAP_SECONDS)
      )
      if (chunkIndex >= 0) {
        const seenCues = seenCuesByChunk.get(chunkIndex) ?? new Set<string>()
        for (const text of cue
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)) {
          const normalizedText = text.toLocaleLowerCase().replace(/[^\p{Script=Han}\p{L}\p{N}]/gu, '')
          if (normalizedText.length < 4 || seenCues.has(normalizedText)) continue
          subtitleCues.push({ timeSeconds, text })
          seenCues.add(normalizedText)
        }
        seenCuesByChunk.set(chunkIndex, seenCues)
      }
      currentFrame++
      report('recognizing-subtitles', currentFrame, 0, speechTranscript)
    }
    const readFrames = async () => {
      let pending = Buffer.alloc(0)
      for await (const data of videoOutput) {
        pending = pending.length ? Buffer.concat([pending, Buffer.from(data)]) : Buffer.from(data)
        while (pending.length) {
          const start = pending.indexOf(JPEG_START)
          if (start < 0) {
            pending = pending.subarray(pending.length - (pending.at(-1) === JPEG_START[0] ? 1 : 0))
            break
          }
          if (start) pending = pending.subarray(start)
          const end = pending.indexOf(JPEG_END, JPEG_START.length)
          if (end < 0) break
          const jpeg = pending.subarray(0, end + JPEG_END.length)
          pending = pending.subarray(end + JPEG_END.length)
          await recognizeFrame(jpeg)
        }
      }
    }
    const readAudio = async () => {
      const bytesPerSecond = 16_000 * 2
      const chunkBytes = TRANSCRIPTION_CHUNK_SECONDS * 16_000 * 2
      const overlapBytes = TRANSCRIPTION_CHUNK_OVERLAP_SECONDS * 16_000 * 2
      const strideBytes = chunkBytes - overlapBytes
      const previewBytes = TRANSCRIPTION_PREVIEW_SECONDS * bytesPerSecond
      let pending = Buffer.alloc(0)
      let previewPending = Buffer.alloc(0)
      let nextStartSeconds = 0
      let nextPreviewStartSeconds = 0
      let finalizedThroughSeconds = 0
      const previewChunks: TimedSpeechChunk[] = []
      const decode = async (pcm: Buffer, startSeconds: number, preview = false) => {
        const samples = decodePcm16(pcm)
        if (!samples.length) return
        const stream = speechRecognizer.createStream()
        stream.acceptWaveform({ samples, sampleRate: 16_000 })
        const result = await speechRecognizer.decodeAsync(stream)
        const chunk = { startSeconds, text: result.text.trim() }
        if (preview) previewChunks.push(chunk)
        else {
          speechChunks.push(chunk)
          finalizedThroughSeconds = Math.max(
            finalizedThroughSeconds,
            startSeconds + pcm.length / bytesPerSecond
          )
        }
        speechTranscript = buildStreamingTranscript(speechChunks, previewChunks, finalizedThroughSeconds)
        report('recognizing', speechChunks.length + previewChunks.length, 0, speechTranscript)
      }

      for await (const data of audioOutput) {
        const buffer = Buffer.from(data)
        pending = pending.length ? Buffer.concat([pending, buffer]) : buffer
        previewPending = previewPending.length ? Buffer.concat([previewPending, buffer]) : buffer

        while (previewPending.length >= previewBytes) {
          const preview = previewPending.subarray(0, previewBytes)
          previewPending = previewPending.subarray(previewBytes)
          await decode(preview, nextPreviewStartSeconds, true)
          nextPreviewStartSeconds += TRANSCRIPTION_PREVIEW_SECONDS
        }
        while (pending.length >= chunkBytes) {
          const chunk = pending.subarray(0, chunkBytes)
          pending = pending.subarray(strideBytes)
          await decode(chunk, nextStartSeconds)
          nextStartSeconds += TRANSCRIPTION_CHUNK_SECONDS - TRANSCRIPTION_CHUNK_OVERLAP_SECONDS
        }
      }
      if (pending.length % 2 !== 0)
        throw new AppError('TRANSCRIPTION_AUDIO_INVALID', 'FFmpeg 返回了不完整的音频采样。')
      if (pending.length > overlapBytes || !speechChunks.length) await decode(pending, nextStartSeconds)
    }

    try {
      await Promise.all([readFrames(), readAudio()])
      const exit = await exited
      if (killed || exit.error?.message === 'timeout') throw timedOut
      if (exit.error) {
        throw new AppError(
          exit.error.message.includes('ENOENT')
            ? 'TRANSCRIPTION_FFMPEG_REQUIRED'
            : 'TRANSCRIPTION_SUBTITLE_SCAN_FAILED',
          exit.error.message.includes('ENOENT')
            ? '需要安装 FFmpeg，并确保 ffmpeg 命令可用。'
            : `读取视频画面和音频失败。${exit.error.message}`
        )
      }
      if (exit.code !== 0)
        throw new AppError(
          'TRANSCRIPTION_MEDIA_FAILED',
          `读取视频画面或音频失败。${stderr.trim() || `FFmpeg 退出代码 ${exit.code}`}`
        )
      if (!speechChunks.length) throw new AppError('TRANSCRIPTION_AUDIO_EMPTY', '视频中没有可识别的音频。')
      return reconcileSubtitleCues(subtitleCues, speechChunks, videoStartSeconds, audioStartSeconds)
    } catch (error) {
      process.kill()
      await exited
      throw error
    } finally {
      clearTimeout(timer)
      clearTimeout(backstop)
    }
  }
}
