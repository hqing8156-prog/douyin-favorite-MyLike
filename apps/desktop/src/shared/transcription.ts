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
}

export interface SubtitleOcrBlock {
  text: string
  confidence: number
  bbox: { x0: number; y0: number; x1: number; y1: number }
}

export interface TimedSubtitleCue {
  timeSeconds: number
  text: string
}

export interface TimedSpeechChunk {
  startSeconds: number
  text: string
}

function normalizeForComparison(text: string): string[] {
  return Array.from(text.toLocaleLowerCase().replace(/[^\p{Script=Han}\p{L}\p{N}]/gu, ''))
}

function editDistance(left: string[], right: string[]): number {
  let previous = Uint16Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let leftIndex = 1; leftIndex <= left.length; leftIndex++) {
    const current = new Uint16Array(right.length + 1)
    current[0] = leftIndex
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex++) {
      current[rightIndex] = Math.min(
        (previous[rightIndex] ?? 0) + 1,
        (current[rightIndex - 1] ?? 0) + 1,
        (previous[rightIndex - 1] ?? 0) + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1)
      )
    }
    previous = current
  }
  return previous[right.length] ?? 0
}

function longestCommonSubsequenceLength(left: string[], right: string[]): number {
  let previous = new Uint16Array(right.length + 1)
  for (const character of left) {
    const current = new Uint16Array(right.length + 1)
    for (let index = 1; index <= right.length; index++) {
      current[index] =
        character === right[index - 1]
          ? (previous[index - 1] ?? 0) + 1
          : Math.max(previous[index] ?? 0, current[index - 1] ?? 0)
    }
    previous = current
  }
  return previous[right.length] ?? 0
}

function correctSpeechWithSubtitleCue(
  speech: string,
  cue: TimedSubtitleCue,
  chunkStartSeconds: number
): string {
  const speechText = normalizeWithOffsets(speech)
  const cueCharacters = normalizeForComparison(cue.text)
  if (cueCharacters.length < 6 || !speechText.characters.length) return speech

  const relativeTime = Math.max(0, cue.timeSeconds - chunkStartSeconds)
  const expectedPosition = Math.round(
    (Math.min(relativeTime, TRANSCRIPTION_CHUNK_SECONDS) / TRANSCRIPTION_CHUNK_SECONDS) *
      speechText.characters.length
  )
  const maximumDistance = Math.max(1, Math.floor(cueCharacters.length * 0.1))
  let bestMatch: { distance: number; expectedDistance: number; start: number; length: number } | undefined

  for (let start = 0; start < speechText.characters.length; start++) {
    for (
      let length = Math.max(1, cueCharacters.length - maximumDistance);
      length <= Math.min(cueCharacters.length + maximumDistance, speechText.characters.length - start);
      length++
    ) {
      const distance = editDistance(speechText.characters.slice(start, start + length), cueCharacters)
      if (distance > maximumDistance) continue
      const expectedDistance = Math.abs(start - expectedPosition)
      if (
        !bestMatch ||
        distance < bestMatch.distance ||
        (distance === bestMatch.distance && expectedDistance < bestMatch.expectedDistance)
      ) {
        bestMatch = { distance, expectedDistance, start, length }
      }
    }
  }

  if (!bestMatch) return speech
  const start = speechText.starts[bestMatch.start]
  const end = speechText.ends[bestMatch.start + bestMatch.length - 1]
  if (start === undefined || end === undefined) return speech
  const correctedCue = cue.text.trim().replace(/[，。！？；：、,.!?;:]+$/u, '')
  return `${speech.slice(0, start)}${correctedCue}${speech.slice(end)}`
}

export function reconcileSubtitleCues(
  cues: TimedSubtitleCue[],
  speechChunks: TimedSpeechChunk[],
  videoStartSeconds = 0,
  audioStartSeconds = 0
): string {
  const subtitleCuesByChunk = new Map<number, TimedSubtitleCue[]>()
  for (const cue of cues) {
    const text = cue.text.trim()
    const subtitleCharacters = normalizeForComparison(text)
    const audioTimeSeconds = cue.timeSeconds + videoStartSeconds - audioStartSeconds
    if (audioTimeSeconds < 0 || !Number.isFinite(audioTimeSeconds)) continue
    let chunkIndex = -1
    for (let index = 0; index < speechChunks.length; index++) {
      const startSeconds = speechChunks[index]?.startSeconds ?? Number.NaN
      if (audioTimeSeconds >= startSeconds && audioTimeSeconds < startSeconds + TRANSCRIPTION_CHUNK_SECONDS)
        chunkIndex = index
    }
    if (chunkIndex < 0 || subtitleCharacters.length < 4) continue
    const speechCharacters = normalizeForComparison(speechChunks[chunkIndex]?.text ?? '')
    if (!speechCharacters.length) continue

    const subtitles = subtitleCuesByChunk.get(chunkIndex) ?? []
    const duplicateIndex = subtitles.findIndex(({ text: existingText }) => {
      const existingCharacters = normalizeForComparison(existingText)
      const sharedLength = longestCommonSubsequenceLength(subtitleCharacters, existingCharacters)
      return sharedLength / Math.min(subtitleCharacters.length, existingCharacters.length) >= 0.8
    })
    if (duplicateIndex < 0) subtitles.push({ ...cue, text })
    else if (subtitleCharacters.length > normalizeForComparison(subtitles[duplicateIndex]?.text ?? '').length)
      subtitles[duplicateIndex] = { ...cue, text }
    subtitleCuesByChunk.set(chunkIndex, subtitles)
  }

  const resolvedChunks = speechChunks
    .map(({ startSeconds, text: speech }, chunkIndex) => {
      const subtitles = subtitleCuesByChunk.get(chunkIndex)
      if (!subtitles?.length) return speech.trim()

      const subtitleText = subtitles.map(({ text }) => text).join('')
      const subtitleCharacters = normalizeForComparison(subtitleText)
      const speechCharacters = normalizeForComparison(speech)
      const sharedLength = longestCommonSubsequenceLength(subtitleCharacters, speechCharacters)
      const subtitleCoverage = sharedLength / subtitleCharacters.length
      const speechCoverage = sharedLength / speechCharacters.length
      if (subtitleCoverage === 1 && speechCoverage === 1) return subtitleText

      return subtitles
        .reduce(
          (correctedSpeech, cue) =>
            correctSpeechWithSubtitleCue(
              correctedSpeech,
              {
                ...cue,
                timeSeconds: cue.timeSeconds + videoStartSeconds - audioStartSeconds
              },
              startSeconds
            ),
          speech
        )
        .trim()
    })
    .filter(Boolean)
  return mergeOverlappingTranscripts(resolvedChunks)
}

function normalizeWithOffsets(text: string): {
  characters: string[]
  ends: number[]
  starts: number[]
} {
  const characters: string[] = []
  const ends: number[] = []
  const starts: number[] = []
  let rawOffset = 0
  for (const character of text) {
    for (const normalizedCharacter of normalizeForComparison(character)) {
      characters.push(normalizedCharacter)
      ends.push(rawOffset + character.length)
      starts.push(rawOffset)
    }
    rawOffset += character.length
  }
  return { characters, ends, starts }
}

export function mergeOverlappingTranscripts(chunks: string[]): string {
  let merged = ''
  for (const chunk of chunks.map((value) => value.trim()).filter(Boolean)) {
    if (!merged) {
      merged = chunk
      continue
    }

    const previous = normalizeWithOffsets(merged)
    const current = normalizeWithOffsets(chunk)
    const maxPreviousLength = Math.min(80, previous.characters.length)
    const maxCurrentLength = Math.min(80, current.characters.length)
    let bestOverlap: { previousLength: number; score: number; currentLength: number } | undefined

    for (let previousLength = 4; previousLength <= maxPreviousLength; previousLength++) {
      const previousCharacters = previous.characters.slice(-previousLength)
      let previousRow = new Uint16Array(maxCurrentLength + 1)
      for (const previousCharacter of previousCharacters) {
        const currentRow = new Uint16Array(maxCurrentLength + 1)
        for (let index = 1; index <= maxCurrentLength; index++) {
          currentRow[index] =
            previousCharacter === current.characters[index - 1]
              ? (previousRow[index - 1] ?? 0) + 1
              : Math.max(previousRow[index] ?? 0, currentRow[index - 1] ?? 0)
        }
        previousRow = currentRow
      }

      for (let currentLength = 4; currentLength <= maxCurrentLength; currentLength++) {
        const score = previousRow[currentLength] ?? 0
        const longest = Math.max(previousLength, currentLength)
        const exactShortOverlap = longest < 8 && score === Math.min(previousLength, currentLength)
        if (score < 8 && !exactShortOverlap) continue
        if (!exactShortOverlap && score / longest < 0.8) continue

        const similarity = score / longest
        const bestSimilarity = bestOverlap
          ? bestOverlap.score / Math.max(bestOverlap.previousLength, bestOverlap.currentLength)
          : 0
        if (
          !bestOverlap ||
          score > bestOverlap.score ||
          (score === bestOverlap.score && similarity > bestSimilarity)
        ) {
          bestOverlap = { previousLength, score, currentLength }
        }
      }
    }
    if (!bestOverlap) {
      merged += `\n${chunk}`
      continue
    }

    const previousStart =
      previous.starts[previous.characters.length - bestOverlap.previousLength] ?? merged.length
    merged = merged.slice(0, previousStart) + chunk
  }
  return merged
}

export function buildStreamingTranscript(
  speechChunks: TimedSpeechChunk[],
  previewChunks: TimedSpeechChunk[],
  finalizedThroughSeconds: number
): string {
  const pendingPreviews = previewChunks.filter(
    ({ startSeconds }) => startSeconds + TRANSCRIPTION_PREVIEW_SECONDS > finalizedThroughSeconds
  )
  const chunks = [...speechChunks, ...pendingPreviews].sort(
    (left, right) => left.startSeconds - right.startSeconds
  )
  return mergeOverlappingTranscripts(chunks.map(({ text }) => text))
}

export function selectSubtitleOcrText(
  blocks: SubtitleOcrBlock[] | null,
  frameWidth: number,
  frameHeight: number
): string {
  if (!blocks) return ''
  const candidates = blocks
    .filter((block) => {
      const { x0, y0, x1, y1 } = block.bbox
      const centerX = (x0 + x1) / 2 / frameWidth
      const centerY = (y0 + y1) / 2 / frameHeight
      const heightRatio = (y1 - y0) / frameHeight
      const text = block.text.replace(/\s+/g, '').trim()
      return (
        centerX >= 0.12 &&
        centerX <= 0.88 &&
        centerY >= 0.55 &&
        centerY <= 0.9 &&
        heightRatio >= 0.02 &&
        heightRatio <= 0.1 &&
        text.length > 0 &&
        (text.match(/\p{Script=Han}/gu)?.length ?? 0) > 0
      )
    })
    .sort((left, right) => {
      const verticalOrder = left.bbox.y0 - right.bbox.y0
      return verticalOrder || left.bbox.x0 - right.bbox.x0
    })

  const lines: { centerY: number; blocks: SubtitleOcrBlock[] }[] = []
  for (const block of candidates) {
    const centerY = (block.bbox.y0 + block.bbox.y1) / 2
    const line = lines.find((candidate) => Math.abs(candidate.centerY - centerY) <= frameHeight * 0.015)
    if (line) line.blocks.push(block)
    else lines.push({ centerY, blocks: [block] })
  }

  return lines
    .map(({ blocks: lineBlocks }) => {
      const text = lineBlocks
        .sort((left, right) => left.bbox.x0 - right.bbox.x0)
        .map((block) => block.text.replace(/\s+/g, '').trim())
        .join('')
      return (text.match(/\p{Script=Han}/gu)?.length ?? 0) >= 4 && text.length <= 32 ? text : ''
    })
    .filter(Boolean)
    .join('\n')
}

export function parseWebVtt(input: string): string {
  const blocks = input
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split(/\n{2,}/)
  const cues: string[] = []
  for (const block of blocks) {
    const lines = block.split('\n')
    const timingLine = lines.findIndex((line) => line.includes('-->'))
    if (timingLine < 0) continue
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
    if (text) cues.push(text)
  }
  return cues.join('\n')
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
