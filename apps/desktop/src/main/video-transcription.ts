import { execFile, spawn } from 'node:child_process'
import { access, unlink, writeFile } from 'node:fs/promises'
import { cpus, tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { Readable } from 'node:stream'
import { promisify } from 'node:util'
import v8 from 'node:v8'
import vm from 'node:vm'
import type { OfflineRecognizer } from 'sherpa-onnx-node'
import type Tesseract from 'tesseract.js'
import { mediaUrlExpired, safeMediaUrl } from '../shared/media-url'
import {
  decodePcm16,
  parseWebVttCues,
  TRANSCRIPTION_CHUNK_SECONDS,
  TRANSCRIPTION_CHUNK_OVERLAP_SECONDS,
  TRANSCRIPTION_PREVIEW_SECONDS,
  type TranscriptionPhase,
  type TranscriptionProgress,
  type TranscriptionCheckpoint,
  type TranscriptionResult,
  type TimedSpeechChunk,
  type TimedSubtitleCue,
  type TimedTranscriptSegment
} from '../shared/transcription'
import {
  appendTranscriptText,
  mergeTranscriptTimeline,
  reconcileSubtitleCuesTimed,
  selectSubtitleOcrLine,
  SUBTITLE_BAND_MAX_CENTER_Y,
  SUBTITLE_BAND_MIN_CENTER_Y
} from '../shared/transcription-reconcile'
import { AppError } from './errors'
import { SubtitleOcrPool } from './subtitle-ocr-pool'
import { subtitleOcrModelOptions, type SubtitleOcrReading } from './subtitle-ocr-models'

const TRANSCRIPTION_TIMEOUT_MS = 30 * 60_000
const TRANSCRIPTION_CACHE_VERSION = 'subtitle-ocr-sensevoice-v13'
/** After the last transcription the models stay loaded this long, then their memory is freed. */
const MODEL_IDLE_RELEASE_MS = 60_000
/** Runs V8's collector on demand so native model sessions (freed only when their JS wrapper is collected) go back to the OS now. */
let gcRunner: (() => void) | null | undefined
function collectGarbage(): void {
  if (gcRunner === undefined) {
    try {
      v8.setFlagsFromString('--expose_gc')
      const gc = vm.runInNewContext('gc') as unknown
      gcRunner = typeof gc === 'function' ? (gc as () => void) : null
    } catch {
      gcRunner = null
    }
  }
  try {
    gcRunner?.()
  } catch {
    // (collecting is best effort)
  }
}
// Transcription libraries are only needed when a transcription starts; loading
// them lazily keeps them out of the main-process startup path.
type SharpFactory = typeof import('sharp')
let sharpLoader: Promise<SharpFactory> | null = null
function loadSharp(): Promise<SharpFactory> {
  sharpLoader ??= import('sharp').then((module) => module.default)
  return sharpLoader
}
let tesseractLoader: Promise<typeof Tesseract> | null = null
function loadTesseract(): Promise<typeof Tesseract> {
  tesseractLoader ??= import('tesseract.js').then((module) => module.default)
  return tesseractLoader
}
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

// PaddleOCR is the primary subtitle reader; Tesseract only steps in when the
// ONNX engine is unavailable or cannot read the frame.
const TESSERACT_FALLBACK_CONFIDENCE = 60
// The video stream is cropped to its lowest 40% (where burned-in subtitles
// live) and scaled to at most 960x480, so glyphs are larger and the OCR input
// area smaller than the old 720x1280 full frame. The band starts at 0.6 because
// audited subtitles sit at 0.65-0.98 of the frame; 0.5-0.6 held no real lines.
const SUBTITLE_FRAME_MAX_WIDTH = 960
const SUBTITLE_FRAME_MAX_HEIGHT = 480
const SUBTITLE_CROP_FILTER = `crop=iw:ih*0.4:0:ih*0.6,scale=w='min(${SUBTITLE_FRAME_MAX_WIDTH},iw)':h='min(${SUBTITLE_FRAME_MAX_HEIGHT},ih)':force_original_aspect_ratio=decrease,setsar=1`
// A small white-text fingerprint of the subtitle band; consecutive frames that
// look the same skip OCR entirely. Two subtitle lines of similar length light
// up the same coarse cells at 160x48, so a line swap could slip through; the
// finer grid keeps the glyph layout while the white threshold ignores most
// background motion.
const SUBTITLE_SIGNATURE_WIDTH = 320
const SUBTITLE_SIGNATURE_HEIGHT = 96
const SUBTITLE_SIGNATURE_WHITE = 215
const SUBTITLE_CHANGE_RATIO = 0.003
// Even when the fingerprint looks unchanged, sample the frame again after a
// few seconds so a subtle subtitle swap cannot hide for the whole video.
const SUBTITLE_REFRESH_FRAMES = 5
const unpackedPath = (path: string) => path.replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`)

/** Reads width/height from a JPEG's SOF marker without decoding pixels. */
function jpegSize(jpeg: Buffer): { width: number; height: number } | null {
  if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return null
  let offset = 2
  while (offset + 9 < jpeg.length) {
    if (jpeg[offset] !== 0xff) {
      offset++
      continue
    }
    const marker = jpeg[offset + 1]
    if (marker === undefined) return null
    if (marker === 0xd8 || marker === 0xd9) {
      offset += 2
      continue
    }
    const length = jpeg.readUInt16BE(offset + 2)
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: jpeg.readUInt16BE(offset + 5), width: jpeg.readUInt16BE(offset + 7) }
    }
    offset += 2 + length
  }
  return null
}

interface GutenTextLine {
  text: string
  mean: number
  box: [number, number][]
}

interface GutenOcrResult {
  texts: GutenTextLine[]
  resizedImageWidth: number
  resizedImageHeight: number
}

interface GutenOcr {
  detect(path: string): Promise<GutenOcrResult>
}

const transcriptionCancelled = () => new AppError('TRANSCRIPTION_CANCELLED', '转写已被新的转写请求取代。')
const throwIfAborted = (signal: AbortSignal) => {
  if (signal.aborted) throw transcriptionCancelled()
}

export class VideoTranscriber {
  private recognizer: { directory: string; promise: Promise<OfflineRecognizer> } | null = null
  private subtitleOcr: Promise<Tesseract.Worker> | null = null
  private gutenOcr: Promise<GutenOcr | null> | null = null
  private subtitleOcrPool: SubtitleOcrPool | null = null
  // Newest request wins: starting a transcription for another work aborts
  // every previously running or queued attempt.
  private queue: Promise<void> = Promise.resolve()
  private readonly attempts = new Set<AbortController>()
  private readonly transcripts = new Map<string, TranscriptionResult>()
  // Interrupted runs keep their finished chunks here so returning to the work
  // resumes after the last completed chunk instead of transcribing from zero.
  private readonly partials = new Map<string, TranscriptionCheckpoint>()
  private readonly inflight = new Map<string, Promise<TranscriptionResult>>()
  /** Idle timer: when it fires with nothing running, the OCR/SenseVoice models are released. */
  private releaseTimer: ReturnType<typeof setTimeout> | null = null

  constructor(
    private readonly onProgress: (progress: TranscriptionProgress) => void = () => {},
    private readonly onDiagnostic: (message: string) => void = () => {}
  ) {}

  /**
   * Frees the transcription models (SenseVoice, PaddleOCR worker threads,
   * Tesseract, the PaddleOCR fallback) from memory. Everything is loaded again
   * on demand by the next transcription. Called once the transcriber has been
   * idle for {@link MODEL_IDLE_RELEASE_MS}.
   */
  releaseModels(): void {
    if (this.releaseTimer) clearTimeout(this.releaseTimer)
    this.releaseTimer = null
    const pool = this.subtitleOcrPool
    this.subtitleOcrPool = null
    pool?.dispose()
    const tesseract = this.subtitleOcr
    this.subtitleOcr = null
    if (tesseract) void tesseract.then((worker) => worker.terminate()).catch(() => undefined)
    // These hold native sessions that V8 only frees when their wrapper is
    // collected: dropping the references and collecting right away returns the
    // memory to the system instead of waiting for heap pressure.
    this.gutenOcr = null
    this.recognizer = null
    collectGarbage()
  }

  private cancelRelease(): void {
    if (this.releaseTimer) clearTimeout(this.releaseTimer)
    this.releaseTimer = null
  }

  /** Starts the idle countdown once nothing is running or queued. */
  private scheduleReleaseIfIdle(): void {
    if (this.releaseTimer || this.inflight.size || this.attempts.size) return
    this.releaseTimer = setTimeout(() => {
      this.releaseTimer = null
      if (this.inflight.size || this.attempts.size) return
      this.releaseModels()
    }, MODEL_IDLE_RELEASE_MS)
    this.releaseTimer.unref?.()
  }

  transcribe(
    accountId: string,
    workId: string,
    remote: string,
    configuredModelDirectory: string
  ): Promise<TranscriptionResult> {
    const url = safeMediaUrl(remote)
    if (!url)
      return Promise.reject(new AppError('TRANSCRIPTION_URL_INVALID', '视频地址无效，请刷新播放地址后重试。'))
    if (mediaUrlExpired(url))
      return Promise.reject(
        new AppError('TRANSCRIPTION_URL_EXPIRED', '视频地址已过期，请刷新播放地址后重试。')
      )

    const key = `${TRANSCRIPTION_CACHE_VERSION}:${accountId}:${workId}`,
      cached = this.transcripts.get(key)
    if (cached !== undefined) return Promise.resolve(cached)
    const active = this.inflight.get(key)
    if (active) return active

    // A new request needs the models again: stop a pending idle release.
    this.cancelRelease()
    for (const attempt of this.attempts) attempt.abort()
    const controller = new AbortController()
    this.attempts.add(controller)
    // Read after aborting: the preempted run stores its checkpoint synchronously.
    const resume = this.partials.get(key)

    const task = this.queue.then(async () => {
      throwIfAborted(controller.signal)
      const previous = this.transcripts.get(key)
      if (previous !== undefined) return previous
      let latestText = resume?.text ?? ''
      const report = (
        phase: TranscriptionPhase,
        currentChunk = 0,
        totalChunks = 0,
        text = '',
        segments?: TimedTranscriptSegment[]
      ) => {
        // Keep the resumed text visible while later phases report no text yet.
        if (phase === 'complete' || text) latestText = text
        this.onProgress({
          accountId,
          workId,
          phase,
          currentChunk,
          totalChunks,
          text: latestText,
          ...(segments ? { segments } : {})
        })
      }
      report('checking-subtitles')
      const result = await this.transcribeNow(
        url,
        configuredModelDirectory,
        report,
        controller.signal,
        resume,
        (checkpoint) => this.savePartial(key, checkpoint)
      )
      this.transcripts.set(key, result)
      this.partials.delete(key)
      if (this.transcripts.size > 200) {
        const oldest = this.transcripts.keys().next().value
        if (oldest) this.transcripts.delete(oldest)
      }
      report('complete', 1, 1, result.text, result.segments)
      return result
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
      text: resume?.text ?? ''
    })
    const settle = () => {
      this.attempts.delete(controller)
      if (this.inflight.get(key) === task) this.inflight.delete(key)
      // Nothing is running any more: free the models once the idle window passes.
      this.scheduleReleaseIfIdle()
    }
    void task.then(settle, settle)
    return task
  }

  private savePartial(key: string, checkpoint: TranscriptionCheckpoint): void {
    // Re-insert so the map stays least-recently-saved last.
    this.partials.delete(key)
    this.partials.set(key, checkpoint)
    if (this.partials.size > 50) {
      const oldest = this.partials.keys().next().value
      if (oldest) this.partials.delete(oldest)
    }
  }

  private async transcribeNow(
    url: string,
    configuredModelDirectory: string,
    report: (
      phase: TranscriptionPhase,
      currentChunk?: number,
      totalChunks?: number,
      text?: string,
      segments?: TimedTranscriptSegment[]
    ) => void,
    signal: AbortSignal,
    resume?: TranscriptionCheckpoint,
    onCheckpoint?: (checkpoint: TranscriptionCheckpoint) => void
  ): Promise<TranscriptionResult> {
    throwIfAborted(signal)
    const subtitle = await this.transcribeSubtitle(url, report, signal)
    if (subtitle) return subtitle

    throwIfAborted(signal)
    report('loading-model')
    const modelDirectory = configuredModelDirectory.trim()
    if (!modelDirectory)
      throw new AppError(
        'TRANSCRIPTION_MODEL_PATH_REQUIRED',
        '请在设置中下载 SenseVoice 模型或选择模型目录。'
      )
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
          `SenseVoice 模型目录缺少 ${name}，请在设置中下载模型或选择包含模型文件的目录。`
        )
      }
      throwIfAborted(signal)
    }

    report('loading-subtitle-model')
    // Windows resolves native DLLs by base name. sherpa-onnx ships its own
    // onnxruntime.dll, so loading it before onnxruntime-node makes the OCR
    // binding fail with "The operating system cannot run %1". Load PaddleOCR
    // first; a missing fallback simply resolves to null.
    await this.getGutenOcr()
    const [recognizer, subtitleRecognizer] = await Promise.all([
      this.getRecognizer(modelDirectory, model, tokens),
      this.getSubtitleOcr()
    ])
    throwIfAborted(signal)
    report('extracting')
    let checkpoint: TranscriptionCheckpoint | undefined
    const capture = (value: TranscriptionCheckpoint) => {
      checkpoint = value
      onCheckpoint?.(value)
    }
    try {
      return await this.transcribeMedia(url, recognizer, subtitleRecognizer, report, signal, resume, capture)
    } catch (error) {
      const cancelled =
        signal.aborted || (error instanceof AppError && error.code === 'TRANSCRIPTION_CANCELLED')
      const progressed = (checkpoint?.speechChunks.length ?? 0) > (resume?.speechChunks.length ?? 0)
      const timedOut = error instanceof AppError && error.code === 'TRANSCRIPTION_TIMEOUT'
      // A resumed seek that fails without producing any new chunk is retried
      // from the beginning, in case the source does not support seeking. The
      // text already shown is kept; only its preview windows are skipped.
      if (cancelled || timedOut || !resume || progressed) throw error
      return await this.transcribeMedia(
        url,
        recognizer,
        subtitleRecognizer,
        report,
        signal,
        {
          resumeSeconds: 0,
          previewSeconds: resume.previewSeconds,
          speechChunks: [],
          subtitleCues: [],
          text: checkpoint?.text ?? resume.text
        },
        capture
      )
    }
  }

  private getRecognizer(directory: string, model: string, tokens: string): Promise<OfflineRecognizer> {
    if (this.recognizer?.directory === directory) return this.recognizer.promise
    // Required lazily so PaddleOCR can load onnxruntime first; see transcribeNow.
    const { OfflineRecognizer: Recognizer } = require('sherpa-onnx-node') as typeof import('sherpa-onnx-node')
    const promise = Recognizer.createAsync({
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
        `无法加载 SenseVoice 模型，请检查模型目录或重新下载。${detail}`
      )
    })
  }

  private async transcribeSubtitle(
    url: string,
    report: (
      phase: TranscriptionPhase,
      currentChunk?: number,
      totalChunks?: number,
      text?: string,
      segments?: TimedTranscriptSegment[]
    ) => void,
    signal: AbortSignal
  ): Promise<TranscriptionResult | null> {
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
          maxBuffer: 20 * 1024 * 1024,
          signal
        }
      ))
    } catch (error) {
      if (signal.aborted) throw transcriptionCancelled()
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
          maxBuffer: 20 * 1024 * 1024,
          signal
        }
      ))
    } catch (error) {
      if (signal.aborted) throw transcriptionCancelled()
      const detail = error instanceof Error ? ` ${error.message}` : ''
      throw new AppError('TRANSCRIPTION_SUBTITLE_FAILED', `提取视频字幕失败。${detail}`)
    }
    const cues = parseWebVttCues(subtitleOutput)
    if (!cues.length) return null
    return { text: cues.map((cue) => cue.text).join('\n'), segments: cues }
  }

  private getSubtitleOcr(): Promise<Tesseract.Worker> {
    if (this.subtitleOcr) return this.subtitleOcr
    const workerPath = unpackedPath(require.resolve('tesseract.js/src/worker-script/node/index.js'))
    const languagePath = unpackedPath(
      join(dirname(require.resolve('@tesseract.js-data/chi_sim')), '4.0.0_best_int')
    )
    const worker = loadTesseract()
      .then((Tesseract) =>
        Tesseract.createWorker('chi_sim', Tesseract.OEM.LSTM_ONLY, {
          workerPath,
          langPath: languagePath,
          gzip: true,
          cacheMethod: 'none',
          workerBlobURL: false
        })
      )
      .catch((error: unknown) => {
        if (this.subtitleOcr === worker) this.subtitleOcr = null
        const detail = error instanceof Error ? ` ${error.message}` : ''
        throw new AppError('TRANSCRIPTION_OCR_LOAD_FAILED', `无法加载本机字幕识别模型。${detail}`)
      })
    this.subtitleOcr = worker
    return worker
  }

  /** Lazily loads PaddleOCR/ONNX; a missing native module only disables the fallback. */
  private getGutenOcr(): Promise<GutenOcr | null> {
    if (!this.gutenOcr) {
      this.gutenOcr = import('@gutenye/ocr-node')
        .then(async (module) => (await module.default.create(subtitleOcrModelOptions())) as GutenOcr)
        .catch((error: unknown) => {
          // The fallback is optional, but a silent failure would leave users
          // with the weaker Tesseract reading and no clue why.
          const detail = error instanceof Error ? ` ${error.message}` : ''
          this.onDiagnostic(`PaddleOCR 加载失败，仅使用 Tesseract 识别字幕。${detail}`)
          return null
        })
    }
    return this.gutenOcr
  }

  /**
   * Frame OCR runs in worker threads. The engine is normally warmed in this
   * thread first (see transcribeNow) so Windows resolves the PaddleOCR
   * onnxruntime.dll before sherpa-onnx ships its own.
   */
  private getSubtitleOcrPool(): SubtitleOcrPool {
    if (!this.subtitleOcrPool) {
      const workers = Math.max(1, Math.min(4, Math.floor(cpus().length / 4)))
      this.subtitleOcrPool = new SubtitleOcrPool(join(__dirname, 'subtitle-ocr-worker.cjs'), workers)
    }
    return this.subtitleOcrPool
  }

  private async probeMediaStartTimes(
    url: string,
    signal: AbortSignal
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
          maxBuffer: 1024 * 1024,
          signal
        }
      ))
    } catch (error) {
      if (signal.aborted) throw transcriptionCancelled()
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
    report: (
      phase: TranscriptionPhase,
      currentChunk?: number,
      totalChunks?: number,
      text?: string,
      segments?: TimedTranscriptSegment[]
    ) => void,
    signal: AbortSignal,
    resume?: TranscriptionCheckpoint,
    onCheckpoint?: (checkpoint: TranscriptionCheckpoint) => void
  ): Promise<TranscriptionResult> {
    throwIfAborted(signal)
    const { audioStartSeconds, videoStartSeconds } = await this.probeMediaStartTimes(url, signal)
    throwIfAborted(signal)
    const { PSM } = await loadTesseract()
    await subtitleRecognizer.setParameters({
      tessedit_pageseg_mode: PSM.SPARSE_TEXT,
      preserve_interword_spaces: '1'
    })
    // A resumed run seeks to the first unprocessed audio chunk. Checkpoints
    // store audio-relative seconds, so convert to the container timeline that
    // ffmpeg seeks on; both pipelines then restart there.
    const resumeAudioSeconds = resume?.resumeSeconds ?? 0
    const seekSeconds = resume ? resumeAudioSeconds + audioStartSeconds : 0
    const seekArguments = resumeAudioSeconds > 0 ? ['-ss', String(seekSeconds)] : []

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
        ...seekArguments,
        '-i',
        url,
        '-filter_complex',
        `[0:v:0]setpts=PTS-STARTPTS,fps=1,${SUBTITLE_CROP_FILTER}[subtitle_frames]`,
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
    let aborted = false
    const onAbort = () => {
      aborted = true
      process.kill()
      videoOutput.destroy()
      audioOutput.destroy()
    }
    if (signal.aborted) onAbort()
    else signal.addEventListener('abort', onAbort, { once: true })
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

    const subtitleCues: TimedSubtitleCue[] = resume ? [...resume.subtitleCues] : []
    const seenCuesByChunk = new Map<number, Set<string>>()
    const speechChunks: TimedSpeechChunk[] = resume ? [...resume.speechChunks] : []
    let nextStartSeconds = resumeAudioSeconds
    let nextPreviewStartSeconds = resume?.previewSeconds ?? resumeAudioSeconds
    // Live text is append-only: finalized chunks feed the final result, while
    // the sidebar grows preview by preview and never rewrites what was shown.
    let speechTranscript = resume?.text ?? ''
    // Preview windows keep their own timeline, so lines recognized so far are
    // already seekable while the rest of the video is still being transcribed.
    const previewChunks: TimedSpeechChunk[] = resume?.text
      ? [
          {
            startSeconds: 0,
            durationSeconds: Math.max(TRANSCRIPTION_PREVIEW_SECONDS, resume.previewSeconds),
            text: resume.text
          }
        ]
      : []
    let streamingText = resume?.text ?? ''
    let processedWindows = 0
    let currentFrame = 0
    // Frames after a seek start at the seek point; report them in the same
    // video-relative coordinates the original pass used.
    const frameBaseSeconds = seekArguments.length ? seekSeconds - videoStartSeconds : 0
    const captureCheckpoint = () => {
      if (!onCheckpoint || (!speechChunks.length && !speechTranscript)) return
      onCheckpoint({
        resumeSeconds: nextStartSeconds,
        previewSeconds: nextPreviewStartSeconds,
        speechChunks: [...speechChunks],
        subtitleCues: [...subtitleCues],
        text: speechTranscript
      })
    }
    // Capture synchronously when preempted so the next request can resume.
    if (signal.aborted) captureCheckpoint()
    else signal.addEventListener('abort', captureCheckpoint, { once: true })
    let previousSignature: Uint8Array | null = null
    let lastOcrChunk = Number.NaN
    let lastOcrFrame = Number.NEGATIVE_INFINITY
    // Returns true when the subtitle band differs from the previous frame.
    // White glyphs are the signal; scene motion elsewhere in the band mostly
    // cancels out in the downscaled mask.
    const subtitleChanged = async (jpeg: Buffer): Promise<boolean> => {
      try {
        const sharp = await loadSharp()
        const raw = await sharp(jpeg)
          .greyscale()
          .threshold(SUBTITLE_SIGNATURE_WHITE)
          .resize(SUBTITLE_SIGNATURE_WIDTH, SUBTITLE_SIGNATURE_HEIGHT, { fit: 'fill' })
          .raw()
          .toBuffer()
        const previous = previousSignature
        previousSignature = new Uint8Array(raw)
        if (!previous) return true
        let changed = 0
        for (let index = 0; index < raw.length; index++) {
          const now = (raw[index] ?? 0) > 200 ? 1 : 0
          const before = (previous[index] ?? 0) > 200 ? 1 : 0
          if (now !== before) changed++
        }
        return changed > raw.length * SUBTITLE_CHANGE_RATIO
      } catch {
        return true
      }
    }
    // Tesseract and the in-process PaddleOCR fallback share one engine, so
    // calls into them are chained; the worker pool is what runs in parallel.
    let tesseractChain: Promise<unknown> = Promise.resolve()
    const readTesseractLine = (jpeg: Buffer, size: { width: number; height: number }) => {
      const run = tesseractChain.then(async () => {
        const { data } = await subtitleRecognizer.recognize(jpeg, {}, { text: true, blocks: true })
        return selectSubtitleOcrLine(data.blocks, size.width, size.height, {
          minimumCenterY: SUBTITLE_BAND_MIN_CENTER_Y,
          maximumCenterY: SUBTITLE_BAND_MAX_CENTER_Y,
          maximumHeightRatio: 0.3
        })
      })
      tesseractChain = run.catch(() => undefined)
      return run
    }
    let fallbackChain: Promise<unknown> = Promise.resolve()
    const readGutenLineInProcess = (framePath: string) => {
      const run = fallbackChain.then(async (): Promise<SubtitleOcrReading> => {
        const guten = await this.getGutenOcr()
        if (!guten) return { text: '', confidence: 0 }
        const result = await guten.detect(framePath)
        const blocks = result.texts.map((textLine) => {
          const xs = textLine.box.map(([x]) => x)
          const ys = textLine.box.map(([, y]) => y)
          return {
            text: textLine.text,
            confidence: textLine.mean * 100,
            bbox: {
              x0: Math.min(...xs),
              y0: Math.min(...ys),
              x1: Math.max(...xs),
              y1: Math.max(...ys)
            }
          }
        })
        return selectSubtitleOcrLine(blocks, result.resizedImageWidth, result.resizedImageHeight, {
          minimumHeightRatio: 0.012,
          minimumCenterY: SUBTITLE_BAND_MIN_CENTER_Y,
          maximumCenterY: SUBTITLE_BAND_MAX_CENTER_Y,
          maximumHeightRatio: 0.3
        })
      })
      fallbackChain = run.catch(() => undefined)
      return run
    }

    const readSubtitleLine = async (
      jpeg: Buffer,
      size: { width: number; height: number }
    ): Promise<SubtitleOcrReading & { source: 'tesseract' | 'guten' }> => {
      let line: SubtitleOcrReading = { text: '', confidence: 0 }
      let source: 'tesseract' | 'guten' = 'guten'
      // PaddleOCR first: it handles outlined subtitles far better than
      // Tesseract, and when its line is strong there is no second pass.
      const framePath = join(tmpdir(), `mylike-subtitle-${process.pid}-${Date.now()}-${currentFrame}.jpg`)
      try {
        await writeFile(framePath, jpeg)
        try {
          line = await this.getSubtitleOcrPool().recognize(framePath)
        } catch {
          // Worker threads are unavailable or crashed; read this frame here.
          line = await readGutenLineInProcess(framePath)
        }
      } catch {
        // A missing native module only disables this pass.
      } finally {
        await unlink(framePath).catch(() => {})
      }

      if (!line.text || line.confidence < TESSERACT_FALLBACK_CONFIDENCE) {
        const tesseractLine = await readTesseractLine(jpeg, size)
        if (tesseractLine.text && tesseractLine.confidence > line.confidence) {
          line = tesseractLine
          source = 'tesseract'
        }
      }
      return { text: line.text, confidence: line.confidence, source, lines: line.lines }
    }

    // Frames are read in order but OCR runs a few at a time in worker threads.
    // Cues are applied through a chain so de-duplication sees frame order no
    // matter which worker answered first.
    const OCR_MAX_INFLIGHT = 8
    const frameReads: Promise<unknown>[] = []
    let cueChain: Promise<void> = Promise.resolve()
    let cueFailureReported = false
    const recognizeFrame = async (jpeg: Buffer) => {
      const size = jpegSize(jpeg)
      const frameIndex = currentFrame
      currentFrame++
      const timeSeconds = Math.max(0, frameBaseSeconds + frameIndex)
      const audioTimeSeconds = timeSeconds + videoStartSeconds - audioStartSeconds
      const chunkIndex = Math.floor(
        audioTimeSeconds / (TRANSCRIPTION_CHUNK_SECONDS - TRANSCRIPTION_CHUNK_OVERLAP_SECONDS)
      )
      // Subtitles persist for several frames; re-reading an unchanged frame
      // cannot change the cue. Each new speech window is still sampled once so
      // a line crossing the window boundary is available on both sides.
      const changed = await subtitleChanged(jpeg)
      const stale = frameIndex - lastOcrFrame >= SUBTITLE_REFRESH_FRAMES
      if (!size || (!changed && !stale && chunkIndex === lastOcrChunk)) {
        report('recognizing-subtitles', currentFrame, 0, streamingText)
        return
      }
      lastOcrChunk = chunkIndex
      lastOcrFrame = frameIndex

      // A frame that cannot be read must not stop the rest of the video.
      const reading = readSubtitleLine(jpeg, size).catch((error: unknown) => {
        if (!cueFailureReported) {
          cueFailureReported = true
          const detail = error instanceof Error ? ` ${error.message}` : ''
          this.onDiagnostic(`读取字幕帧失败，已跳过该帧。${detail}`)
        }
        return { text: '', confidence: 0, source: 'guten' as const, lines: [] }
      })
      frameReads.push(reading)
      cueChain = cueChain.then(async () => {
        const line = await reading
        if (chunkIndex < 0) return
        const seenCues = seenCuesByChunk.get(chunkIndex) ?? new Set<string>()
        const texts = line.text
          .split('\n')
          .map((value) => value.trim())
          .filter(Boolean)
        for (let index = 0; index < texts.length; index++) {
          const text = texts[index] ?? ''
          // `lines` mirrors `text` one entry per newline; it carries the printed
          // row so the reconciler can tell dialogue from on-screen material.
          const entry = line.lines?.[index]
          const normalizedText = text.toLocaleLowerCase().replace(/[^\p{Script=Han}\p{L}\p{N}]/gu, '')
          if (normalizedText.length < 4 || seenCues.has(normalizedText)) continue
          subtitleCues.push({
            timeSeconds,
            text,
            confidence: line.confidence / 100,
            source: line.source,
            centerY: entry?.centerY,
            centerX: entry?.centerX,
            heightRatio: entry?.heightRatio
          })
          seenCues.add(normalizedText)
        }
        seenCuesByChunk.set(chunkIndex, seenCues)
      })
      report('recognizing-subtitles', currentFrame, 0, streamingText)
      if (frameReads.length >= OCR_MAX_INFLIGHT) await frameReads.shift()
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
      // Wait for the frames still being read and for every cue to be applied.
      await Promise.allSettled(frameReads)
      await cueChain
    }
    const readAudio = async () => {
      const bytesPerSecond = 16_000 * 2
      const chunkBytes = TRANSCRIPTION_CHUNK_SECONDS * 16_000 * 2
      const overlapBytes = TRANSCRIPTION_CHUNK_OVERLAP_SECONDS * 16_000 * 2
      const strideBytes = chunkBytes - overlapBytes
      const previewBytes = TRANSCRIPTION_PREVIEW_SECONDS * bytesPerSecond
      let pending = Buffer.alloc(0)
      let previewPending = Buffer.alloc(0)
      // After an interruption, previews already streamed to the sidebar are
      // skipped so resumed text is appended, never duplicated or rewritten.
      let previewSkipBytes = Math.max(0, nextPreviewStartSeconds - resumeAudioSeconds) * bytesPerSecond
      // SenseVoice is not streaming, so several windows decode at once. The
      // batch is small enough to keep memory flat and replay in window order.
      const ASR_BATCH = Math.max(1, Math.min(4, Math.floor(cpus().length / 4)))
      const recognizePcm = async (pcm: Buffer): Promise<string> => {
        const samples = decodePcm16(pcm)
        if (!samples.length) return ''
        const stream = speechRecognizer.createStream()
        stream.acceptWaveform({ samples, sampleRate: 16_000 })
        const result = await speechRecognizer.decodeAsync(stream)
        return result.text.trim()
      }
      const previewBatch: { pcm: Buffer; startSeconds: number }[] = []
      const flushPreviews = async () => {
        if (!previewBatch.length) return
        const batch = previewBatch.splice(0, previewBatch.length)
        const texts = await Promise.all(batch.map(({ pcm }) => recognizePcm(pcm)))
        // Previews drive the live text; finalized windows only feed the final
        // result, so nothing already displayed is ever replaced or deleted.
        for (let index = 0; index < batch.length; index++) {
          const item = batch[index]
          const text = texts[index] ?? ''
          speechTranscript = appendTranscriptText(speechTranscript, text)
          previewChunks.push({
            startSeconds: item?.startSeconds ?? 0,
            durationSeconds: item ? item.pcm.byteLength / bytesPerSecond : undefined,
            text
          })
        }
        processedWindows += batch.length
        // Rebuilding from timed windows keeps every visible line seekable
        // while the rest of the video is still being recognized.
        const timeline = mergeTranscriptTimeline(previewChunks, videoStartSeconds, audioStartSeconds, {
          minimumOverlap: 4,
          joinContinuousChunks: true
        })
        streamingText = timeline.text
        report('recognizing', processedWindows, 0, streamingText, timeline.segments)
      }
      const chunkBatch: { pcm: Buffer; startSeconds: number }[] = []
      const flushChunks = async () => {
        if (!chunkBatch.length) return
        const batch = chunkBatch.splice(0, chunkBatch.length)
        const texts = await Promise.all(batch.map(({ pcm }) => recognizePcm(pcm)))
        for (let index = 0; index < batch.length; index++) {
          const item = batch[index]
          speechChunks.push({
            startSeconds: item?.startSeconds ?? 0,
            durationSeconds: item ? item.pcm.byteLength / bytesPerSecond : undefined,
            text: texts[index] ?? ''
          })
        }
        processedWindows += batch.length
        report('recognizing', processedWindows, 0, streamingText)
      }

      for await (const data of audioOutput) {
        const buffer = Buffer.from(data)
        pending = pending.length ? Buffer.concat([pending, buffer]) : buffer
        previewPending = previewPending.length ? Buffer.concat([previewPending, buffer]) : buffer

        if (previewSkipBytes > 0) {
          const skip = Math.min(previewSkipBytes, previewPending.length)
          previewPending = previewPending.subarray(skip)
          previewSkipBytes -= skip
        }
        while (previewPending.length >= previewBytes) {
          previewBatch.push({
            pcm: previewPending.subarray(0, previewBytes),
            startSeconds: nextPreviewStartSeconds
          })
          previewPending = previewPending.subarray(previewBytes)
          nextPreviewStartSeconds += TRANSCRIPTION_PREVIEW_SECONDS
          if (previewBatch.length >= ASR_BATCH) await flushPreviews()
        }
        while (pending.length >= chunkBytes) {
          chunkBatch.push({ pcm: pending.subarray(0, chunkBytes), startSeconds: nextStartSeconds })
          pending = pending.subarray(strideBytes)
          nextStartSeconds += TRANSCRIPTION_CHUNK_SECONDS - TRANSCRIPTION_CHUNK_OVERLAP_SECONDS
          if (chunkBatch.length >= ASR_BATCH) await flushChunks()
        }
      }
      if (pending.length % 2 !== 0)
        throw new AppError('TRANSCRIPTION_AUDIO_INVALID', 'FFmpeg 返回了不完整的音频采样。')
      // Show the final partial preview so the live text reaches the very end.
      if (!signal.aborted && previewSkipBytes === 0 && previewPending.length >= bytesPerSecond / 2)
        previewBatch.push({ pcm: previewPending, startSeconds: nextPreviewStartSeconds })
      await flushPreviews()
      if (!signal.aborted && (pending.length > overlapBytes || !speechChunks.length))
        chunkBatch.push({ pcm: pending, startSeconds: nextStartSeconds })
      await flushChunks()
    }

    try {
      await Promise.all([readFrames(), readAudio()])
      const exit = await exited
      if (signal.aborted || aborted) throw transcriptionCancelled()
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
      return reconcileSubtitleCuesTimed(subtitleCues, speechChunks, videoStartSeconds, audioStartSeconds)
    } catch (error) {
      process.kill()
      await exited
      // Keep finished chunks for the next attempt, even when this one failed
      // for a transient reason such as an expired media URL.
      captureCheckpoint()
      if (signal.aborted || aborted) throw transcriptionCancelled()
      throw error
    } finally {
      signal.removeEventListener('abort', onAbort)
      signal.removeEventListener('abort', captureCheckpoint)
      clearTimeout(timer)
      clearTimeout(backstop)
    }
  }
}
