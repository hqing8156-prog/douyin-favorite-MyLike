export type TranscriptionPhase =
  | 'queued'
  | 'checking-subtitles'
  | 'extracting-subtitles'
  | 'loading-subtitle-model'
  | 'recognizing-subtitles'
  | 'extracting'
  | 'loading-model'
  | 'recognizing'
  | 'complete'
export const TRANSCRIPTION_CHUNK_SECONDS = 30
export const TRANSCRIPTION_CHUNK_OVERLAP_SECONDS = 8
export const TRANSCRIPTION_PREVIEW_SECONDS = 10

export interface TranscriptionProgress {
  accountId: string
  workId: string
  phase: TranscriptionPhase
  currentChunk: number
  totalChunks: number
  text: string
  /** Final timed lines; only present on the `complete` phase. */
  segments?: TimedTranscriptSegment[]
}

/** A readable line of the transcript with its place on the video timeline. */
export interface TimedTranscriptSegment {
  timeSeconds: number
  text: string
}

export interface TranscriptionResult {
  text: string
  segments: TimedTranscriptSegment[]
}

export interface SubtitleOcrBlock {
  text: string
  confidence: number
  bbox: { x0: number; y0: number; x1: number; y1: number }
}

export interface TimedSubtitleCue {
  timeSeconds: number
  text: string
  /** OCR confidence in 0..1. Absent for embedded subtitle tracks. */
  confidence?: number
  /** Local OCR engine that read the burned-in subtitle, when applicable. */
  source?: 'tesseract' | 'guten'
  /** Vertical center of the printed line in the OCR frame, 0..1 from the top. */
  centerY?: number
  /** Horizontal center of the printed line in the OCR frame, 0..1 from the left. */
  centerX?: number
  /** Printed line height relative to the OCR frame. */
  heightRatio?: number
}

export interface TimedSpeechChunk {
  startSeconds: number
  text: string
  /** Audio covered by this window; defaults to the full chunk length. */
  durationSeconds?: number
}

/**
 * Progress snapshot kept when a transcription is preempted or fails, so the
 * next attempt can resume from the last completed audio chunk instead of
 * starting over. `resumeSeconds` is always a chunk boundary of the original run;
 * `previewSeconds` is where the streamed preview text stops, so previews that
 * were already shown are skipped after resuming.
 */
export interface TranscriptionCheckpoint {
  resumeSeconds: number
  previewSeconds: number
  speechChunks: TimedSpeechChunk[]
  subtitleCues: TimedSubtitleCue[]
  text: string
}

export function parseWebVtt(input: string): string {
  return parseWebVttCues(input)
    .map((cue) => cue.text)
    .join('\n')
}

const WEBVTT_TIMESTAMP = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})(?:[.,](\d{1,3}))?$/

function parseVttTimestamp(value: string): number | null {
  const match = WEBVTT_TIMESTAMP.exec(value.trim())
  if (!match) return null
  const [, hours, minutes, seconds, fraction] = match
  const milliseconds = Number((fraction ?? '').padEnd(3, '0').slice(0, 3))
  return Number(hours ?? 0) * 3600 + Number(minutes) * 60 + Number(seconds) + milliseconds / 1000
}

/** Parses WebVTT into cues that keep their start time, for seekable transcripts. */
export function parseWebVttCues(input: string): TimedTranscriptSegment[] {
  const blocks = input
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
  const cues: TimedTranscriptSegment[] = []
  for (const block of blocks) {
    const lines = block.split('\n')
    const timingLine = lines.findIndex((line) => line.includes('-->'))
    if (timingLine < 0) continue
    const timeSeconds = parseVttTimestamp(lines[timingLine]!.split('-->')[0] ?? '') ?? 0
    const text = lines
      .slice(timingLine + 1)
      .join(' ')
      .replace(/<[^>]*>/g, '')
      .replace(/\{[^}]*\}/g, '')
      .replace(/\\N/g, ' ')
      .replace(/&amp;/gi, '&')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/g, "'")
      .replace(/&nbsp;/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    if (text) cues.push({ timeSeconds, text })
  }
  return cues
}

export function decodePcm16(pcm: Uint8Array): Float32Array {
  const sampleCount = Math.floor(pcm.byteLength / 2)
  const view = new DataView(pcm.buffer, pcm.byteOffset, sampleCount * 2)
  const samples = new Float32Array(sampleCount)
  for (let index = 0; index < sampleCount; index++) samples[index] = view.getInt16(index * 2, true) / 32768
  return samples
}

const sentenceEndings = new Set(['。', '！', '？', '!', '?', '；', ';', '…'])
const sentenceClosers = new Set(['”', '’', '」', '』', '】', '》', '〉', ')', ']', '"', "'"])

export function splitTranscriptSentences(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return []

  const sentences: string[] = []
  let current = ''
  for (let index = 0; index < normalized.length; index++) {
    const character = normalized[index] ?? ''
    current += character
    const next = normalized[index + 1] ?? ''
    const isDecimalPoint = character === '.' && /\d/.test(normalized[index - 1] ?? '') && /\d/.test(next)
    const isPeriod =
      character === '.' && !isDecimalPoint && (!next || /\s/.test(next) || sentenceClosers.has(next))
    const isEllipsis = character === '…' && next === '…'
    const isSentenceEnd =
      !isEllipsis && (sentenceEndings.has(character) || isPeriod) && !sentenceEndings.has(next)
    if (isSentenceEnd)
      while (sentenceClosers.has(normalized[index + 1] ?? '')) {
        current += normalized[++index]
      }
    if (character === '\n' || isSentenceEnd) {
      const sentence = current.trim()
      if (sentence) sentences.push(sentence)
      current = ''
    }
  }
  const remainder = current.trim()
  if (remainder) sentences.push(remainder)
  return sentences
}
