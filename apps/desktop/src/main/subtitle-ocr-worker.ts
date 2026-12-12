// Subtitle OCR worker: PaddleOCR is driven from a worker thread because its
// pixel marshalling runs on the JS thread. Several of these run in parallel so
// frames are read concurrently without blocking the Electron main process.
import { parentPort, type MessagePort } from 'node:worker_threads'
import {
  selectSubtitleOcrLine,
  SUBTITLE_BAND_MAX_CENTER_Y,
  SUBTITLE_BAND_MIN_CENTER_Y
} from '../shared/transcription-reconcile'
import { subtitleOcrModelOptions } from './subtitle-ocr-models'

interface OcrTextLine {
  text: string
  mean: number
  box: [number, number][]
}

interface OcrResult {
  texts: OcrTextLine[]
  resizedImageWidth: number
  resizedImageHeight: number
}

interface OcrEngine {
  detect(path: string): Promise<OcrResult>
}

interface RecognizeRequest {
  id: number
  path: string
}

const BAND_OPTIONS = {
  minimumHeightRatio: 0.012,
  minimumCenterY: SUBTITLE_BAND_MIN_CENTER_Y,
  maximumCenterY: SUBTITLE_BAND_MAX_CENTER_Y,
  maximumHeightRatio: 0.3
}

if (!parentPort) throw new Error('subtitle OCR worker needs a parent port')
const channel: MessagePort = parentPort

let enginePromise: Promise<OcrEngine> | null = null

function loadEngine(): Promise<OcrEngine> {
  enginePromise ??= import('@gutenye/ocr-node').then(async (module) => {
    // One ONNX thread per worker: parallelism comes from the worker count, and
    // oversubscribing cores only adds scheduling noise.
    return (await module.default.create({
      ...subtitleOcrModelOptions(),
      onnxOptions: { intraOpNumThreads: 1, interOpNumThreads: 1 }
    })) as OcrEngine
  })
  return enginePromise
}

async function recognize({ id, path }: RecognizeRequest) {
  try {
    const engine = await loadEngine()
    const result = await engine.detect(path)
    const blocks = result.texts.map((line) => {
      const xs = line.box.map(([x]) => x)
      const ys = line.box.map(([, y]) => y)
      return {
        text: line.text,
        confidence: line.mean * 100,
        bbox: {
          x0: Math.min(...xs),
          y0: Math.min(...ys),
          x1: Math.max(...xs),
          y1: Math.max(...ys)
        }
      }
    })
    const selected = selectSubtitleOcrLine(
      blocks,
      result.resizedImageWidth,
      result.resizedImageHeight,
      BAND_OPTIONS
    )
    channel.postMessage({
      id,
      text: selected.text,
      confidence: selected.confidence,
      lines: selected.lines
    })
  } catch (error) {
    channel.postMessage({ id, error: error instanceof Error ? error.message : String(error) })
  }
}

loadEngine()
  .then(() => channel.postMessage({ type: 'ready' }))
  .catch((error: unknown) => {
    enginePromise = null
    channel.postMessage({ type: 'failed', error: error instanceof Error ? error.message : String(error) })
  })

channel.on('message', (message: RecognizeRequest) => {
  void recognize(message)
})
