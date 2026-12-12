import { createRequire } from 'node:module'
import { dirname, join, sep } from 'node:path'
import type { SubtitleOcrLineEntry } from '../shared/transcription-reconcile'

/** One subtitle line read by PaddleOCR, in 0..100 confidence units. */
export interface SubtitleOcrReading {
  text: string
  confidence: number
  /** Per-line content and geometry, one entry per newline in {@link text}. */
  lines?: SubtitleOcrLineEntry[]
}

export type SubtitleOcrModelOptions = {
  models?: { detectionPath: string; recognitionPath: string; dictionaryPath: string }
  onnxOptions?: { intraOpNumThreads?: number; interOpNumThreads?: number }
}

const unpackedPath = (path: string) => path.replace(`${sep}app.asar${sep}`, `${sep}app.asar.unpacked${sep}`)

/**
 * Both the in-process fallback and the worker threads must point at the same
 * model files. Resolution goes through the OCR package so pnpm's strict layout
 * and the packaged app.asar.unpacked directory both work.
 */
export function subtitleOcrModelOptions(): SubtitleOcrModelOptions {
  try {
    const resolveFromOcr = createRequire(require.resolve('@gutenye/ocr-node'))
    const assets = join(dirname(resolveFromOcr.resolve('@gutenye/ocr-models/node')), 'assets')
    return {
      models: {
        detectionPath: unpackedPath(join(assets, 'ch_PP-OCRv4_det_infer.onnx')),
        recognitionPath: unpackedPath(join(assets, 'ch_PP-OCRv4_rec_infer.onnx')),
        dictionaryPath: unpackedPath(join(assets, 'ppocr_keys_v1.txt'))
      }
    }
  } catch {
    return {}
  }
}
