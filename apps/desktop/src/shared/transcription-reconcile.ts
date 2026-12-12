import { pinyin } from 'pinyin-pro'
import {
  splitTranscriptSentences,
  TRANSCRIPTION_CHUNK_OVERLAP_SECONDS,
  TRANSCRIPTION_CHUNK_SECONDS,
  type SubtitleOcrBlock,
  type TimedSpeechChunk,
  type TimedSubtitleCue,
  type TimedTranscriptSegment,
  type TranscriptionResult
} from './transcription'

interface NormalizedTranscriptText {
  characters: string[]
  ends: number[]
  starts: number[]
}

interface TranscriptOverlap {
  previousLength: number
  score: number
  currentLength: number
}

export interface MergeTranscriptOptions {
  /** Shortest suffix/prefix overlap accepted when stitching two speech windows. */
  minimumOverlap?: number
  /** Only start a new paragraph when the previous text ends a sentence. */
  joinContinuousChunks?: boolean
}

export interface SubtitleOcrLineEntry {
  text: string
  /** Smallest block confidence in 0..100, matching Tesseract's scale. */
  confidence: number
  /** Vertical center of the assembled line relative to the OCR frame (0..1). */
  centerY: number
  /** Horizontal center of the assembled line relative to the OCR frame (0..1). */
  centerX: number
  /** Assembled line height relative to the OCR frame. */
  heightRatio: number
}

export interface SubtitleOcrLine {
  text: string
  /** Smallest block confidence in 0..100, matching Tesseract's scale. */
  confidence: number
  /** One entry per subtitle line, in the same order as {@link text}. */
  lines: SubtitleOcrLineEntry[]
}

export interface SubtitleOcrOptions {
  /**
   * Smallest glyph height relative to the OCR frame. Tight OCR boxes can sit
   * just under the default, so the fallback engine uses a lower bound.
   */
  minimumHeightRatio?: number
  /** Vertical band that may contain subtitles, relative to the OCR frame. */
  minimumCenterY?: number
  maximumCenterY?: number
  /**
   * Largest line height relative to the OCR frame. A cropped subtitle band
   * makes glyphs occupy a much larger share than a full-frame scan.
   */
  maximumHeightRatio?: number
}

/**
 * Vertical band of the cropped subtitle frame that may hold a burned-in line.
 * The band runs to the very bottom because audited subtitles reach 99% of the
 * frame; a full-frame caller keeps the safer {@link SubtitleOcrOptions}
 * defaults instead of these.
 */
export const SUBTITLE_BAND_MIN_CENTER_Y = 0.02
export const SUBTITLE_BAND_MAX_CENTER_Y = 0.98

const phoneticCache = new Map<string, string>()

/**
 * Speech recognition usually picks the wrong homophone (王林 → 亡林, 资本巨鳄 →
 * 资本巨恶), while OCR mistakes are shape-based and sound different. Comparing
 * reading instead of the character lets a clear subtitle correct homophones
 * without accepting unrelated or misread OCR text.
 */
function phoneticCharacter(character: string): string {
  const cached = phoneticCache.get(character)
  if (cached !== undefined) return cached
  const lower = character.toLocaleLowerCase()
  const value = /\p{Script=Han}/u.test(character)
    ? (pinyin(character, { toneType: 'none', type: 'array', multiple: false })[0] ?? lower)
    : lower
  phoneticCache.set(character, value)
  return value
}

const PINYIN_INITIALS = [
  'zh',
  'ch',
  'sh',
  'b',
  'p',
  'm',
  'f',
  'd',
  't',
  'n',
  'l',
  'g',
  'k',
  'h',
  'j',
  'q',
  'x',
  'r',
  'z',
  'c',
  's',
  'y',
  'w'
]
// Sound pairs that ASR commonly confuses. A mismatch inside a group still
// means "same spoken word", so the printed subtitle wins. Each initial belongs
// to at most one group.
const INITIAL_CONFUSIONS = [
  ['zh', 'z'],
  ['ch', 'c'],
  ['sh', 's'],
  ['b', 'p'],
  ['d', 't'],
  ['g', 'k', 'h'],
  ['n', 'l', 'w'],
  ['j', 'q', 'x']
]
// -in/-ing and -en/-eng are routinely mixed up in Mandarin ASR (林 → 灵).
const FINAL_CONFUSIONS = [
  ['in', 'ing'],
  ['en', 'eng'],
  ['an', 'ang'],
  ['ian', 'iang'],
  ['uan', 'uang']
]
const confusedInitial = new Map<string, string>()
for (const group of INITIAL_CONFUSIONS) {
  for (const initial of group) confusedInitial.set(initial, group[0] ?? initial)
}
const confusedFinal = new Map<string, string>()
for (const group of FINAL_CONFUSIONS) {
  for (const final of group) confusedFinal.set(final, group[0] ?? final)
}
// Confidence swing between two OCR samples of the same subtitle line. A frame
// that flips a similar glyph (叱/此) usually moves the mean by under 2%.
const OCR_CONFIDENCE_JITTER = 0.02

/**
 * A character read differently by the two engines is only replaced by the
 * subtitle when the readings still sound alike. A clearly different syllable
 * (杂耍 → 杂要, 神龛 → 神复) is an OCR shape error, and the speech recognizer
 * usually has the acoustically correct character.
 */
function similarPronunciation(left: string, right: string): boolean {
  if (left === right) return true
  if (!left || !right) return false
  const split = (syllable: string) => {
    const initial = PINYIN_INITIALS.find((candidate) => syllable.startsWith(candidate)) ?? ''
    return { initial, final: syllable.slice(initial.length) }
  }
  const leftParts = split(left)
  const rightParts = split(right)
  if (!leftParts.final || !rightParts.final) return false
  const sameFinal =
    (confusedFinal.get(leftParts.final) ?? leftParts.final) ===
    (confusedFinal.get(rightParts.final) ?? rightParts.final)
  return (
    sameFinal &&
    (confusedInitial.get(leftParts.initial) ?? leftParts.initial) ===
      (confusedInitial.get(rightParts.initial) ?? rightParts.initial)
  )
}

function normalizeForComparison(text: string): string[] {
  const characters: string[] = []
  for (const character of text) {
    if (/[\p{Script=Han}\p{L}\p{N}]/u.test(character)) characters.push(phoneticCharacter(character))
  }
  return characters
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

function normalizeWithOffsets(text: string): NormalizedTranscriptText {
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

interface SpeechCorrection {
  text: string
  matched: boolean
}

interface SpanMatch {
  length: number
  distance: number
}

/**
 * Stitches the half of a subtitle line that landed in an adjacent speech window.
 * Both windows contain the same audio, so the subtitle's head may match the
 * tail of one window and its tail the head of the next; only equal-length spans
 * are swapped, which avoids eating a neighbouring character.
 */
function matchBoundarySpan(
  speechText: NormalizedTranscriptText,
  cueCharacters: string[],
  side: 'chunk-start' | 'chunk-end',
  maximumDistanceRatio = 0.1,
  minimumSpan = 4
): SpanMatch | undefined {
  const speechLength = speechText.characters.length
  const cueLength = cueCharacters.length
  const maximumSpan = Math.min(cueLength, speechLength)
  let best: SpanMatch | undefined

  // Four characters are enough to anchor a boundary half; a speech window can
  // start mid-phrase ("是充满好奇" for "师充满好奇"), where a longer minimum
  // would never find the match. Callers lower it to three when the cue starts
  // at the very edge of the window and only its tail reaches this one.
  for (let length = minimumSpan; length <= maximumSpan; length++) {
    const cueStart = side === 'chunk-end' ? 0 : cueLength - length
    const speechStart = side === 'chunk-end' ? speechLength - length : 0
    const distance = editDistance(
      speechText.characters.slice(speechStart, speechStart + length),
      cueCharacters.slice(cueStart, cueStart + length)
    )
    const maximumDistance = Math.max(1, Math.floor(length * maximumDistanceRatio))
    if (distance > maximumDistance) continue
    if (!best || length > best.length || (length === best.length && distance < best.distance))
      best = { length, distance }
  }
  return best
}

function replaceBoundarySpan(
  speech: string,
  cueText: string,
  speechText: NormalizedTranscriptText,
  cueOffsets: NormalizedTranscriptText,
  match: SpanMatch,
  side: 'chunk-start' | 'chunk-end',
  cueContinues: boolean
): string {
  const speechLength = speechText.characters.length
  const cueLength = cueOffsets.characters.length
  const speechStartIndex = side === 'chunk-end' ? speechLength - match.length : 0
  const speechEndIndex = speechStartIndex + match.length - 1
  const cueStartIndex = side === 'chunk-end' ? 0 : cueLength - match.length
  const cueEndIndex = cueStartIndex + match.length - 1
  const speechStart = speechText.starts[speechStartIndex]
  const speechEnd = speechText.ends[speechEndIndex]
  const cueStart = cueOffsets.starts[cueStartIndex]
  const cueEnd = cueOffsets.ends[cueEndIndex]
  if (speechStart === undefined || speechEnd === undefined || cueStart === undefined || cueEnd === undefined)
    return speech

  let rawEnd = speechEnd
  // The window ended mid-sentence, so trailing punctuation the recognizer
  // guessed after the matched span no longer belongs there.
  if (cueContinues)
    while (rawEnd < speech.length && /[，。！？；：、,.!?;:]/u.test(speech[rawEnd] ?? '')) rawEnd++
  // Use the same per-character arbitration as a full-line merge: the boundary
  // half can still contain an OCR shape error that the speech got right.
  const merged = mergeWithCue(
    speech,
    cueText,
    speechText,
    cueOffsets,
    speechStartIndex,
    match.length,
    cueStartIndex,
    match.length,
    side === 'chunk-start' && cueStartIndex > 0,
    side === 'chunk-end' && cueStartIndex + match.length < cueLength
  )
  return `${speech.slice(0, speechStart)}${merged}${speech.slice(rawEnd)}`
}

interface AlignmentStep {
  speech?: number
  cue?: number
}

/**
 * Character-level alignment between the speech span and the subtitle line.
 * Matches are homophone-aware because both sides are already phonetic tokens.
 */
function alignTranscripts(left: string[], right: string[]): AlignmentStep[] {
  const width = right.length + 1
  const costs = new Uint16Array((left.length + 1) * width)
  for (let index = 0; index <= left.length; index++) costs[index * width] = index
  for (let index = 0; index <= right.length; index++) costs[index] = index

  for (let leftIndex = 1; leftIndex <= left.length; leftIndex++) {
    for (let rightIndex = 1; rightIndex <= right.length; rightIndex++) {
      const substitute =
        (costs[(leftIndex - 1) * width + rightIndex - 1] ?? 0) +
        (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1)
      const removeSpeech = (costs[(leftIndex - 1) * width + rightIndex] ?? 0) + 1
      const removeCue = (costs[leftIndex * width + rightIndex - 1] ?? 0) + 1
      costs[leftIndex * width + rightIndex] = Math.min(substitute, removeSpeech, removeCue)
    }
  }

  const steps: AlignmentStep[] = []
  let leftIndex = left.length
  let rightIndex = right.length
  while (leftIndex > 0 || rightIndex > 0) {
    const current = costs[leftIndex * width + rightIndex] ?? 0
    if (leftIndex > 0 && rightIndex > 0) {
      const substitute =
        (costs[(leftIndex - 1) * width + rightIndex - 1] ?? 0) +
        (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1)
      if (current === substitute) {
        steps.push({ speech: leftIndex - 1, cue: rightIndex - 1 })
        leftIndex--
        rightIndex--
        continue
      }
    }
    if (leftIndex > 0 && current === (costs[(leftIndex - 1) * width + rightIndex] ?? 0) + 1) {
      steps.push({ speech: leftIndex - 1 })
      leftIndex--
      continue
    }
    steps.push({ cue: rightIndex - 1 })
    rightIndex--
  }
  return steps.reverse()
}

/**
 * The subtitle line wins wherever it has a character, including homophones the
 * speech recognizer spelled differently. Characters the OCR dropped are filled
 * from the speech, so a missing glyph in the middle of the line is restored.
 * A pair that sounds clearly different is treated as an OCR shape error and the
 * speech character is kept instead (杂耍 → 杂要, 神龛 → 神复).
 */
function mergeWithCue(
  speech: string,
  cueText: string,
  speechText: NormalizedTranscriptText,
  cueOffsets: NormalizedTranscriptText,
  speechStart: number,
  speechLength: number,
  cueStart = 0,
  cueLength = cueOffsets.characters.length,
  protectCueStart = false,
  protectCueEnd = false,
  options: { forceCue?: boolean; dropUnpairedSpeech?: boolean } = {}
): string {
  const steps = alignTranscripts(
    speechText.characters.slice(speechStart, speechStart + speechLength),
    cueOffsets.characters.slice(cueStart, cueStart + cueLength)
  )
  const lastSpeechIndex = speechStart + speechLength - 1
  let merged = ''
  for (const step of steps) {
    const speechIndex = step.speech === undefined ? undefined : speechStart + step.speech
    const speechStartOffset = speechIndex === undefined ? undefined : speechText.starts[speechIndex]
    const speechEndOffset = speechIndex === undefined ? undefined : speechText.ends[speechIndex]
    const speechCharacter =
      speechStartOffset === undefined || speechEndOffset === undefined
        ? ''
        : speech.slice(speechStartOffset, speechEndOffset)

    let emitted = options.dropUnpairedSpeech && step.cue === undefined ? '' : speechCharacter
    if (step.cue !== undefined) {
      const cueIndex = cueStart + step.cue
      const cueStartOffset = cueOffsets.starts[cueIndex]
      const cueEndOffset = cueOffsets.ends[cueIndex]
      const cueCharacter =
        cueStartOffset === undefined || cueEndOffset === undefined
          ? ''
          : cueText.slice(cueStartOffset, cueEndOffset)
      // A boundary span can start or end mid-word. The speech character at
      // that cut may correspond to the neighbouring subtitle character, so
      // positional arbitration is unreliable there; keep the printed half.
      const protectCue = (step.cue === 0 && protectCueStart) || (step.cue === cueLength - 1 && protectCueEnd)
      const keepSpeech =
        !protectCue &&
        !!speechCharacter &&
        speechIndex !== undefined &&
        !!cueCharacter &&
        !similarPronunciation(speechText.characters[speechIndex] ?? '', cueOffsets.characters[cueIndex] ?? '')
      if (cueCharacter && (options.forceCue || !keepSpeech)) emitted = cueCharacter
    }
    merged += emitted

    // The subtitle line carries no punctuation. When a corrected span swallows
    // the speech that did, put the punctuation back between its characters.
    if (speechIndex !== undefined && speechIndex < lastSpeechIndex) {
      const nextStart = speechText.starts[speechIndex + 1]
      if (nextStart !== undefined && speechEndOffset !== undefined) {
        const gap = speech.slice(speechEndOffset, nextStart)
        if (gap && !/[\p{Script=Han}\p{L}\p{N}]/u.test(gap)) merged += gap
      }
    }
  }
  return merged
}

/**
 * Finds the span of heard characters that a trusted printed line explains
 * almost entirely. The recognizer mangles a whole line instead of dropping it
 * when an English or technical word is spoken (agent → A健科, leetcode → 了考),
 * so the character-level match never lands. Here the heard characters must be
 * a near-complete subsequence of the line; the line supplies the words the
 * recognizer got wrong.
 */
function matchSubsequenceSpan(
  speech: string,
  speechText: NormalizedTranscriptText,
  cueText: string,
  cueCharacters: string[],
  expectedPosition: number,
  nextCueText?: string
): { start: number; length: number } | undefined {
  const cueLength = cueCharacters.length
  if (cueLength < 6) return undefined
  const speechLength = speechText.characters.length
  const minimumSpan = Math.max(5, Math.ceil(cueLength * 0.35))
  if (speechLength < minimumSpan) return undefined
  const first = Math.max(0, expectedPosition - 12)
  const last = Math.min(speechLength - minimumSpan, expectedPosition + 10)
  let best: { start: number; length: number; shared: number; head: boolean } | undefined
  for (let start = first; start <= last; start++) {
    const head = speechText.characters[start] === cueCharacters[0]
    for (let length = minimumSpan; length <= Math.min(cueLength, speechLength - start); length++) {
      const shared = longestCommonSubsequenceLength(
        speechText.characters.slice(start, start + length),
        cueCharacters
      )
      if (shared < minimumSpan || shared / length < 0.8) continue
      if (
        !best ||
        shared > best.shared ||
        (shared === best.shared && length < best.length) ||
        (shared === best.shared && length === best.length && head && !best.head) ||
        (shared === best.shared &&
          length === best.length &&
          head === best.head &&
          Math.abs(start - expectedPosition) < Math.abs(best.start - expectedPosition))
      ) {
        best = { start, length, shared, head }
      }
    }
  }
  if (!best) return undefined

  // Subtitle lines run back to back, so the next line's opening words mark the
  // end of this one. The recognizer's rendering of an English word (A健科 for
  // agent) sits just before that mark and is swallowed with the span; repeated
  // fragments of this line (了考 for 了) are swallowed too, but a new word
  // (领域的人) is left in place.
  const anchor = normalizeForComparison(nextCueText ?? '').slice(0, 3)
  const limit = Math.min(speechLength, best.start + best.length + 8)
  let anchorStart: number | undefined
  if (anchor.length === 3) {
    for (let position = best.start + best.length; position <= limit; position++) {
      const slice = speechText.characters.slice(position, position + 3)
      if (slice.length === 3 && editDistance(slice, anchor) <= 1) {
        anchorStart = position
        break
      }
    }
  }
  let end = best.start + best.length
  if (anchorStart !== undefined) {
    if (/[A-Za-z]$/u.test(cueText.trim())) {
      end = anchorStart
    } else {
      while (end < anchorStart && cueCharacters.includes(speechText.characters[end] ?? '')) end++
    }
  }
  const rawStart = speechText.starts[best.start]
  const rawEnd = speechText.ends[end - 1]
  if (rawStart === undefined || rawEnd === undefined) return undefined
  if (/[。！？!?；;]/u.test(speech.slice(rawStart, rawEnd))) return undefined
  return { start: best.start, length: end - best.start }
}

/** Whole-line takeover is the most aggressive correction: only a near-perfect print joins. */
const WHOLESALE_CUE_MIN_CONFIDENCE = 0.95

/**
 * Last resort for a line the recognizer heard wrong rather than dropped.
 * Chinese is repetitive enough that a plain subsequence match also fires on
 * OCR-mangled lines (白色 → 自色, 究竟 → 究竞), so this takeover is limited
 * to lines printing an English word — the one thing speech recognition
 * reliably cannot spell — and to lines without layout signatures.
 */
function replaceWholeLineWithCue(
  speech: string,
  cue: TimedSubtitleCue,
  chunkStartSeconds: number,
  nextCueText?: string
): SpeechCorrection {
  const cueText = cue.text.trim()
  if (
    cue.source !== 'guten' ||
    (cue.confidence ?? 0) < WHOLESALE_CUE_MIN_CONFIDENCE ||
    !/[A-Za-z]{2,}/u.test(cueText) ||
    looksLikeScreenText(cueText) ||
    (cue.heightRatio !== undefined &&
      (cue.heightRatio < SUBTITLE_MIN_HEIGHT_RATIO || cue.heightRatio > SUBTITLE_MAX_HEIGHT_RATIO))
  )
    return { text: speech, matched: false }
  const speechText = normalizeWithOffsets(speech)
  const cueOffsets = normalizeWithOffsets(cueText)
  const cueCharacters = normalizeForComparison(cueText)
  if (cueCharacters.length < 6 || !speechText.characters.length) return { text: speech, matched: false }
  const relativeTime = Math.max(0, cue.timeSeconds - chunkStartSeconds)
  const expectedPosition = Math.round(
    (Math.min(relativeTime, TRANSCRIPTION_CHUNK_SECONDS) / TRANSCRIPTION_CHUNK_SECONDS) *
      speechText.characters.length
  )
  const matched = matchSubsequenceSpan(
    speech,
    speechText,
    cueText,
    cueCharacters,
    expectedPosition,
    nextCueText
  )
  if (!matched) return { text: speech, matched: false }
  const start = speechText.starts[matched.start]
  const end = speechText.ends[matched.start + matched.length - 1]
  if (start === undefined || end === undefined) return { text: speech, matched: false }
  const merged = mergeWithCue(
    speech,
    cueText,
    speechText,
    cueOffsets,
    matched.start,
    matched.length,
    0,
    cueOffsets.characters.length,
    true,
    true,
    { forceCue: true, dropUnpairedSpeech: true }
  )
  return { text: `${speech.slice(0, start)}${merged}${speech.slice(end)}`, matched: true }
}

function correctSpeechWithSubtitleCue(
  speech: string,
  cue: TimedSubtitleCue,
  chunkStartSeconds: number
): SpeechCorrection {
  const speechText = normalizeWithOffsets(speech)
  const cueText = cue.text.trim()
  const cueCharacters = normalizeForComparison(cueText)
  if (cueCharacters.length < 6 || !speechText.characters.length) return { text: speech, matched: false }

  const relativeTime = Math.max(0, cue.timeSeconds - chunkStartSeconds)
  const expectedPosition = Math.round(
    (Math.min(relativeTime, TRANSCRIPTION_CHUNK_SECONDS) / TRANSCRIPTION_CHUNK_SECONDS) *
      speechText.characters.length
  )
  const cueOffsets = normalizeWithOffsets(cueText)
  // A high-confidence PaddleOCR line is closer to the printed subtitle than the
  // speech recognizer, so it may bridge a few more homophones/missing glyphs.
  const trustedCue = cue.source === 'guten' && (cue.confidence ?? 0) >= 0.9
  const maximumDistance = trustedCue
    ? Math.max(2, Math.floor(cueCharacters.length * 0.2))
    : Math.max(1, Math.floor(cueCharacters.length * 0.1))
  let bestMatch:
    { distance: number; expectedDistance: number; start: number; length: number; ratio: number } | undefined

  for (let start = 0; start < speechText.characters.length; start++) {
    for (
      let length = Math.max(1, cueCharacters.length - maximumDistance);
      length <= Math.min(cueCharacters.length + maximumDistance, speechText.characters.length - start);
      length++
    ) {
      const distance = editDistance(speechText.characters.slice(start, start + length), cueCharacters)
      if (distance > maximumDistance) continue
      const expectedDistance = Math.abs(start - expectedPosition)
      const ratio = distance / Math.max(length, cueCharacters.length)
      if (
        !bestMatch ||
        ratio < bestMatch.ratio ||
        (ratio === bestMatch.ratio && distance < bestMatch.distance) ||
        // An equally good shorter span only shifts the boundary, which would
        // leave the skipped speech character in front of the merged line.
        (ratio === bestMatch.ratio && distance === bestMatch.distance && length > bestMatch.length) ||
        (ratio === bestMatch.ratio &&
          distance === bestMatch.distance &&
          length === bestMatch.length &&
          expectedDistance < bestMatch.expectedDistance)
      ) {
        bestMatch = { distance, expectedDistance, start, length, ratio }
      }
    }
  }

  if (bestMatch) {
    const start = speechText.starts[bestMatch.start]
    const end = speechText.ends[bestMatch.start + bestMatch.length - 1]
    if (start !== undefined && end !== undefined) {
      const merged = mergeWithCue(speech, cueText, speechText, cueOffsets, bestMatch.start, bestMatch.length)
      return { text: `${speech.slice(0, start)}${merged}${speech.slice(end)}`, matched: true }
    }
  }

  // A line that straddles a window boundary is only half present in each
  // window's recognition. Repair the touching edge instead of requiring the
  // whole cue to fit inside one window.
  const nearChunkEnd = relativeTime >= TRANSCRIPTION_CHUNK_SECONDS - TRANSCRIPTION_CHUNK_OVERLAP_SECONDS
  const nearChunkStart = relativeTime <= TRANSCRIPTION_CHUNK_OVERLAP_SECONDS
  const boundaryRatio = trustedCue ? 0.2 : 0.1
  if (nearChunkEnd) {
    const match = matchBoundarySpan(speechText, cueCharacters, 'chunk-end', boundaryRatio)
    if (match)
      return {
        text: replaceBoundarySpan(speech, cueText, speechText, cueOffsets, match, 'chunk-end', true),
        matched: true
      }
  }
  if (nearChunkStart) {
    // A line displayed just after the window opens was mostly spoken before
    // it, so this window only catches its tail (江湖杂耍 → 胡杂耍). Three
    // characters still locate that tail; further into the window a short
    // match could be a coincidence, so the four-character anchor stays.
    const minimumSpan = relativeTime <= 1 ? 3 : 4
    const match = matchBoundarySpan(speechText, cueCharacters, 'chunk-start', boundaryRatio, minimumSpan)
    if (match)
      return {
        text: replaceBoundarySpan(speech, cueText, speechText, cueOffsets, match, 'chunk-start', false),
        matched: true
      }
  }
  return { text: speech, matched: false }
}

/**
 * A burned-in dialogue line sits in a fixed row near the middle of the cropped
 * subtitle frame. Text elsewhere — newspaper pages, hotel signs, banners — is
 * on-screen material the narration did not say, so it is never inserted back.
 */
const SUBTITLE_ROW_TOLERANCE = 0.04
const SUBTITLE_MIN_HEIGHT_RATIO = 0.08
const SUBTITLE_MAX_HEIGHT_RATIO = 0.24
const SUBTITLE_MAX_OFF_CENTER_X = 0.22
const INSERTION_MIN_CONFIDENCE = 0.9
const INSERTION_MIN_LENGTH = 4
const INSERTION_MAX_LENGTH = 24
const INSERTION_ANCHOR_RUN = 4
// Layout signatures of printed material: photo credits, newspaper headlines,
// dates, document separators and watermark codes (J08888).
const SCREEN_TEXT_PATTERN =
  /摄影|摄[／/]|供图|记者|来源|主办|赞助|责任编辑|通讯员|新华社|转载|出品|《|》|【|】|「|」|“|”|"|／|#|@/u
const SCREEN_CODE_PATTERN = /[A-Za-z]\d{3,}|\d{3,}[A-Za-z]/
const SCREEN_DATE_START = /^(?:(?:19|20)\d{2}年|\d{1,2}月\d{1,2}日)/u
const SCREEN_TERMINAL_PUNCTUATION = /[。，、；：！？.!?,;:]$/u

function looksLikeScreenText(text: string): boolean {
  return (
    SCREEN_TEXT_PATTERN.test(text) ||
    SCREEN_CODE_PATTERN.test(text) ||
    SCREEN_DATE_START.test(text) ||
    SCREEN_TERMINAL_PUNCTUATION.test(text)
  )
}

/** Longest run of consecutive matching tokens; anchors a line inside speech. */
function longestCommonTokenRun(left: string[], right: string[]): number {
  let previous = new Uint16Array(right.length + 1)
  let best = 0
  for (const token of left) {
    const current = new Uint16Array(right.length + 1)
    for (let index = 1; index <= right.length; index++) {
      if (token === right[index - 1]) {
        const run = (previous[index - 1] ?? 0) + 1
        current[index] = run
        if (run > best) best = run
      }
    }
    previous = current
  }
  return best
}

/**
 * Rows that matched dialogue consistently occupied. A video can move its
 * subtitle band between scenes (a full-screen food shot lowers it), so every
 * well-supported row is kept. Each row needs at least five aligned lines, so an
 * on-screen caption shown once cannot invent a row of its own.
 */
function subtitleRowCenters(cues: TimedSubtitleCue[]): number[] {
  const centers = cues
    .map((cue) => cue.centerY)
    .filter((center): center is number => center !== undefined && Number.isFinite(center))
    .sort((left, right) => left - right)
  const rows: number[] = []
  let start = 0
  for (let index = 1; index <= centers.length; index++) {
    if (index < centers.length && (centers[index] ?? 0) - (centers[start] ?? 0) <= 0.02) continue
    if (index - start >= 5) rows.push(centers[Math.floor((start + index - 1) / 2)] ?? centers[start] ?? 0)
    start = index
  }
  return rows
}

// Digits and Chinese numerals are the same spoken number written differently.
const NUMERIC_CHARACTER = /[0-9０-９零〇一二三四五六七八九十百千万亿两]/u

/**
 * Characters that may anchor a line, with numeric notation removed so a
 * subtitle and the recognizer cannot disagree merely on "90" vs "九十".
 */
function anchorCharacters(text: string): string[] {
  const characters: string[] = []
  for (const character of text) {
    if (!/[\p{Script=Han}\p{L}\p{N}]/u.test(character)) continue
    if (NUMERIC_CHARACTER.test(character)) continue
    characters.push(character)
  }
  return characters
}

function canInsertCue(cue: TimedSubtitleCue, rowCenters: number[], speechText: string): boolean {
  if (cue.source !== 'guten' || (cue.confidence ?? 0) < INSERTION_MIN_CONFIDENCE) return false
  const text = cue.text.replace(/\s+/g, '').trim()
  if (text.length < INSERTION_MIN_LENGTH || text.length > INSERTION_MAX_LENGTH) return false
  if (looksLikeScreenText(text)) return false
  const { centerY, centerX, heightRatio } = cue
  if (centerY === undefined || centerX === undefined || heightRatio === undefined) return false
  if (!rowCenters.some((row) => Math.abs(centerY - row) <= SUBTITLE_ROW_TOLERANCE)) return false
  if (Math.abs(centerX - 0.5) > SUBTITLE_MAX_OFF_CENTER_X) return false
  if (heightRatio < SUBTITLE_MIN_HEIGHT_RATIO || heightRatio > SUBTITLE_MAX_HEIGHT_RATIO) return false
  const characters = normalizeForComparison(text)
  const speechCharacters = normalizeForComparison(speechText)
  if (characters.length < INSERTION_MIN_LENGTH || !speechCharacters.length) return false
  // A contiguous run means the recognizer heard this line, even if it mangled
  // it; the per-cue correction pass owns that case, and inserting would repeat.
  if (longestCommonTokenRun(characters, speechCharacters) >= INSERTION_ANCHOR_RUN) return false
  // Spoken and printed numbers differ in notation, not in sound.
  return longestCommonTokenRun(anchorCharacters(text), anchorCharacters(speechText)) < INSERTION_ANCHOR_RUN
}

/** Raw offset for a token index, kept outside ASCII words so "agent" survives. */
function insertionOffset(text: string, tokenIndex: number): number {
  const normalized = normalizeWithOffsets(text)
  const count = normalized.characters.length
  if (!count) return text.length
  if (tokenIndex >= count) return text.length
  const index = Math.max(0, tokenIndex)
  // A sentence boundary is the most natural place for a recovered clause.
  const punctuation = nearestPunctuationOffset(text, normalized, index)
  if (punctuation !== undefined) return punctuation
  let offset = normalized.starts[index] ?? text.length
  while (
    offset > 0 &&
    offset < text.length &&
    /[A-Za-z0-9]/.test(text[offset - 1] ?? '') &&
    /[A-Za-z0-9]/.test(text[offset] ?? '')
  ) {
    offset++
  }
  return snapToWordBoundary(text, offset)
}

/** Offset just past the closest comma or full stop within twelve characters. */
function nearestPunctuationOffset(
  text: string,
  normalized: NormalizedTranscriptText,
  index: number
): number | undefined {
  const target = normalized.starts[Math.min(index, normalized.characters.length - 1)] ?? text.length
  let best: number | undefined
  let bestDistance = Number.POSITIVE_INFINITY
  for (let offset = 0; offset < text.length; offset++) {
    const character = text[offset] ?? ''
    if (!/[，。！？；：、,.!?;:]/u.test(character)) continue
    const distance = Math.abs(offset - target)
    if (distance > 12 || distance >= bestDistance) continue
    bestDistance = distance
    // A recovered clause reads best as its own sentence, after the boundary.
    best = offset + character.length
  }
  return best
}

/**
 * Time-based positioning is approximate because speech density varies inside
 * a window; the nearest word boundary keeps an inserted clause from cutting a
 * Chinese word in half.
 */
function snapToWordBoundary(text: string, offset: number): number {
  try {
    const segmenter = new Intl.Segmenter('zh', { granularity: 'word' })
    let best = offset
    let bestDistance = Number.POSITIVE_INFINITY
    for (const { index } of segmenter.segment(text)) {
      const distance = Math.abs(index - offset)
      if (distance < bestDistance) {
        bestDistance = distance
        best = index
      }
    }
    if (Math.abs(text.length - offset) < bestDistance) return text.length
    return best
  } catch {
    return offset
  }
}

interface ChunkResolution {
  startSeconds: number
  text: string
  subtitles: TimedSubtitleCue[]
  matched: Set<TimedSubtitleCue>
}

/** Shared by the similarity checks that stop the same line being added twice. */
function similarLine(left: string[], right: string[]): boolean {
  if (!left.length || !right.length) return false
  return longestCommonSubsequenceLength(left, right) / Math.min(left.length, right.length) >= 0.8
}

/**
 * Lines the recognizer dropped entirely have no anchor inside the speech text,
 * so the per-cue correction cannot restore them. They are inserted back only
 * when the printed line occupies the dialogue row and carries no layout
 * signature; everything else is on-screen material and is discarded.
 */
function insertMissingSubtitleLines(
  resolutions: ChunkResolution[],
  speechChunks: TimedSpeechChunk[],
  videoStartSeconds: number,
  audioStartSeconds: number
): void {
  // A line is a duplicate only when it was read nearby in time. The same
  // address or name can legitimately be printed again minutes later, and
  // comparing against the whole video would swallow that second occurrence.
  const matchedLines = resolutions.flatMap((resolution) =>
    resolution.subtitles
      .filter((cue) => resolution.matched.has(cue))
      .map((cue) => ({ timeSeconds: cue.timeSeconds, characters: normalizeForComparison(cue.text) }))
  )
  const rowCenters = subtitleRowCenters(
    resolutions.flatMap((resolution) => resolution.subtitles.filter((cue) => resolution.matched.has(cue)))
  )
  if (!rowCenters.length) return

  const inserted: { timeSeconds: number; characters: string[] }[] = []
  const pending: { chunkIndex: number; audioTime: number; text: string }[] = []

  resolutions.forEach((resolution, chunkIndex) => {
    for (const cue of resolution.subtitles) {
      if (resolution.matched.has(cue)) continue
      const audioTime = cue.timeSeconds + videoStartSeconds - audioStartSeconds
      if (!Number.isFinite(audioTime)) continue
      // Overlapping windows hold copies of the same line; the latest window
      // that contains the cue owns the insertion.
      let owner = -1
      for (let index = 0; index < resolutions.length; index++) {
        if (audioTime >= (resolutions[index]?.startSeconds ?? Number.POSITIVE_INFINITY)) owner = index
      }
      if (owner !== chunkIndex) continue
      if (!canInsertCue(cue, rowCenters, speechChunks[chunkIndex]?.text ?? '')) continue

      const characters = normalizeForComparison(cue.text)
      const text = cue.text.replace(/\s+/g, '').trim()
      // Already present — matched in another window, corrected here, or read
      // from several frames of the same subtitle.
      const nearby = ({ timeSeconds, characters: line }: { timeSeconds: number; characters: string[] }) =>
        Math.abs(timeSeconds - cue.timeSeconds) <= TRANSCRIPTION_CHUNK_SECONDS &&
        similarLine(line, characters)
      if (matchedLines.some(nearby)) continue
      if (inserted.some(nearby)) continue
      if (normalizeForComparison(resolution.text).join('').includes(characters.join(''))) continue

      inserted.push({ timeSeconds: cue.timeSeconds, characters })
      pending.push({ chunkIndex, audioTime, text })
    }
  })

  pending.sort((left, right) => left.chunkIndex - right.chunkIndex || left.audioTime - right.audioTime)
  for (const insertion of pending) {
    const resolution = resolutions[insertion.chunkIndex]
    if (!resolution) continue
    const relative = Math.max(0, insertion.audioTime - resolution.startSeconds)
    const target = Math.round(
      (Math.min(relative, TRANSCRIPTION_CHUNK_SECONDS) / TRANSCRIPTION_CHUNK_SECONDS) *
        normalizeWithOffsets(resolution.text).characters.length
    )
    const offset = insertionOffset(resolution.text, target)
    const before = resolution.text.slice(0, offset)
    const after = resolution.text.slice(offset)
    // Subtitles carry no punctuation; keep the recovered clause from gluing
    // onto the speech on either side.
    const lead = before && !/[，。！？；：、\s]$/u.test(before) ? '，' : ''
    const trail = after && !/^[，。！？；：、\s]/u.test(after) ? '，' : ''
    resolution.text = `${before}${lead}${insertion.text}${trail}${after}`
  }
}

function resolveTranscriptChunks(
  cues: TimedSubtitleCue[],
  speechChunks: TimedSpeechChunk[],
  videoStartSeconds = 0,
  audioStartSeconds = 0
): { startSeconds: number; durationSeconds?: number; text: string }[] {
  const subtitleCuesByChunk = new Map<number, TimedSubtitleCue[]>()
  for (const cue of cues) {
    const text = cue.text.trim()
    // Screen-layout lines still take part in the per-cue correction: a spoken
    // line with quotes (《新京报》记者张寒) is genuine dialogue. On-screen
    // material is rejected later, where whole lines are inserted back.
    const subtitleCharacters = normalizeForComparison(text)
    const audioTimeSeconds = cue.timeSeconds + videoStartSeconds - audioStartSeconds
    if (audioTimeSeconds < 0 || !Number.isFinite(audioTimeSeconds)) continue
    if (subtitleCharacters.length < 4) continue

    // Overlapping windows both contain the cue's audio; keeping the cue in each
    // one lets a line split by the window boundary be repaired on both sides.
    for (let chunkIndex = 0; chunkIndex < speechChunks.length; chunkIndex++) {
      const startSeconds = speechChunks[chunkIndex]?.startSeconds ?? Number.NaN
      if (audioTimeSeconds < startSeconds || audioTimeSeconds >= startSeconds + TRANSCRIPTION_CHUNK_SECONDS)
        continue
      const speechCharacters = normalizeForComparison(speechChunks[chunkIndex]?.text ?? '')
      if (!speechCharacters.length) continue

      const subtitles = subtitleCuesByChunk.get(chunkIndex) ?? []
      const duplicateIndex = subtitles.findIndex(({ text: existingText, timeSeconds: existingTime }) => {
        // The same on-screen line is sampled frame after frame; readings far
        // apart in time are different lines even when they sound alike.
        if (Math.abs(cue.timeSeconds - existingTime) > 2.5) return false
        const existingCharacters = normalizeForComparison(existingText)
        const sharedLength = longestCommonSubsequenceLength(subtitleCharacters, existingCharacters)
        return sharedLength / Math.min(subtitleCharacters.length, existingCharacters.length) >= 0.8
      })
      if (duplicateIndex < 0) subtitles.push({ ...cue, text })
      else {
        const existing = subtitles[duplicateIndex]
        if (!existing) continue
        const existingCharacters = normalizeForComparison(existing.text)
        const existingLength = existingCharacters.length
        // Slide the kept cue's time to the latest sample so a line displayed for
        // several seconds is still recognised as one cue. Prefer the more
        // confident engine's reading; on equal confidence keep the fuller line,
        // so a later PaddleOCR pass can replace a weak Tesseract reading.
        // Two equally full readings within the OCR jitter window are resolved
        // by the audio: one frame can flip a similar glyph (叱/此) with the
        // same confidence, and the speech recognizer heard the real syllable.
        // An equally supported later reading still replaces the kept one,
        // because subtitles settle as they finish rendering.
        const confidenceDelta = (cue.confidence ?? 0) - (existing.confidence ?? 0)
        let preferCue = subtitleCharacters.length > existingLength
        if (!preferCue) {
          if (
            subtitleCharacters.length === existingLength &&
            Math.abs(confidenceDelta) <= OCR_CONFIDENCE_JITTER
          ) {
            preferCue =
              longestCommonSubsequenceLength(subtitleCharacters, speechCharacters) >=
              longestCommonSubsequenceLength(existingCharacters, speechCharacters)
          } else {
            preferCue = confidenceDelta > OCR_CONFIDENCE_JITTER
          }
        }
        subtitles[duplicateIndex] = {
          ...existing,
          timeSeconds: cue.timeSeconds,
          ...(preferCue
            ? {
                text,
                confidence: cue.confidence,
                source: cue.source,
                centerY: cue.centerY,
                centerX: cue.centerX,
                heightRatio: cue.heightRatio
              }
            : {})
        }
      }
      subtitleCuesByChunk.set(chunkIndex, subtitles)
    }
  }

  const resolutions: ChunkResolution[] = speechChunks.map(({ startSeconds, text: speech }, chunkIndex) => {
    const subtitles = subtitleCuesByChunk.get(chunkIndex) ?? []
    if (!subtitles.length) {
      return { startSeconds, text: speech.trim(), subtitles, matched: new Set<TimedSubtitleCue>() }
    }

    const subtitleText = subtitles.map(({ text }) => text).join('')
    const subtitleCharacters = normalizeForComparison(subtitleText)
    const speechCharacters = normalizeForComparison(speech)
    const sharedLength = longestCommonSubsequenceLength(subtitleCharacters, speechCharacters)
    const subtitleCoverage = sharedLength / subtitleCharacters.length
    const speechCoverage = sharedLength / speechCharacters.length
    // Printed lines that cover most of the window are taken as a whole: they
    // spell names and technical words correctly, and a line the recognizer
    // mangled ("agent" → "A健科", a whole clause dropped) cannot be repaired
    // one cue at a time. Speech-only fragments survive the merge, and the
    // recognizer's punctuation is kept.
    if (subtitleCoverage === 1 && speechCoverage === 1) {
      const speechText = normalizeWithOffsets(speech)
      const subtitleOffsets = normalizeWithOffsets(subtitleText)
      const prefix = speech.slice(0, speechText.starts[0])
      const suffix = speech.slice(speechText.ends[speechText.characters.length - 1])
      const merged = mergeWithCue(
        speech,
        subtitleText,
        speechText,
        subtitleOffsets,
        0,
        speechText.characters.length,
        0,
        subtitleOffsets.characters.length,
        true,
        true
      )
      return {
        startSeconds,
        text: `${prefix}${merged}${suffix}`,
        subtitles,
        matched: new Set(subtitles)
      }
    }

    const matched = new Set<TimedSubtitleCue>()
    let text = subtitles
      .reduce((correctedSpeech, cue) => {
        const audioCue = {
          ...cue,
          timeSeconds: cue.timeSeconds + videoStartSeconds - audioStartSeconds
        }
        const correction = correctSpeechWithSubtitleCue(correctedSpeech, audioCue, startSeconds)
        if (correction.matched) matched.add(cue)
        return correction.text
      }, speech)
      .trim()
    // Recover lines the recognizer heard wrong, latest line first: an earlier
    // insertion shifts every anchor after it. A line seen by two overlapping
    // windows is skipped, because replacing both copies differently breaks the
    // overlap merge and duplicates the passage.
    for (let index = subtitles.length - 1; index >= 0; index--) {
      const cue = subtitles[index]
      if (!cue || matched.has(cue)) continue
      const audioTime = cue.timeSeconds + videoStartSeconds - audioStartSeconds
      const sharedWindow = speechChunks.some(
        (chunk, other) =>
          other !== chunkIndex &&
          audioTime >= chunk.startSeconds &&
          audioTime < chunk.startSeconds + TRANSCRIPTION_CHUNK_SECONDS
      )
      if (sharedWindow) continue
      // The window's last seconds feed the overlap merge with the next window;
      // changing them there can make the merge miss the overlap.
      const nearWindowEnd =
        audioTime - startSeconds > TRANSCRIPTION_CHUNK_SECONDS - TRANSCRIPTION_CHUNK_OVERLAP_SECONDS - 2
      if (nearWindowEnd && chunkIndex < speechChunks.length - 1) continue
      const correction = replaceWholeLineWithCue(
        text,
        { ...cue, timeSeconds: audioTime },
        startSeconds,
        subtitles[index + 1]?.text
      )
      if (correction.matched) {
        text = correction.text
        matched.add(cue)
      }
    }
    return { startSeconds, text: text.trim(), subtitles, matched }
  })

  insertMissingSubtitleLines(resolutions, speechChunks, videoStartSeconds, audioStartSeconds)

  return resolutions
    .map(({ startSeconds, text }, index) => ({
      startSeconds,
      durationSeconds: speechChunks[index]?.durationSeconds,
      text
    }))
    .filter(({ text }) => text)
}

/**
 * Stitches the finalized windows into one transcript, keeping each window's
 * start time so the renderer can jump to the matching place in the video.
 */
export function reconcileSubtitleCuesTimed(
  cues: TimedSubtitleCue[],
  speechChunks: TimedSpeechChunk[],
  videoStartSeconds = 0,
  audioStartSeconds = 0
): TranscriptionResult {
  return mergeTranscriptTimeline(
    resolveTranscriptChunks(cues, speechChunks, videoStartSeconds, audioStartSeconds),
    videoStartSeconds,
    audioStartSeconds,
    { minimumOverlap: 1, joinContinuousChunks: true }
  )
}

export function reconcileSubtitleCues(
  cues: TimedSubtitleCue[],
  speechChunks: TimedSpeechChunk[],
  videoStartSeconds = 0,
  audioStartSeconds = 0
): string {
  return mergeTranscriptChunks(
    resolveTranscriptChunks(cues, speechChunks, videoStartSeconds, audioStartSeconds),
    { minimumOverlap: 1, joinContinuousChunks: true }
  ).text
}

function findTranscriptOverlap(
  previous: NormalizedTranscriptText,
  current: NormalizedTranscriptText,
  minimumOverlap: number
): TranscriptOverlap | undefined {
  const maxPreviousLength = Math.min(80, previous.characters.length)
  const maxCurrentLength = Math.min(80, current.characters.length)
  let bestOverlap: TranscriptOverlap | undefined

  for (let previousLength = minimumOverlap; previousLength <= maxPreviousLength; previousLength++) {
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

    for (let currentLength = minimumOverlap; currentLength <= maxCurrentLength; currentLength++) {
      const score = previousRow[currentLength] ?? 0
      const longest = Math.max(previousLength, currentLength)
      // Equal lengths mean the LCS is the whole span, so the previous suffix
      // really is the current prefix; unequal lengths can match a loose
      // subsequence and splice unrelated text together.
      const exactShortOverlap = previousLength === currentLength && longest < 8 && score === previousLength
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
  return bestOverlap
}

/** True when the text visibly ends a sentence, so a paragraph break reads naturally. */
function endsSentence(text: string): boolean {
  return /[。！？!?；;…]["'”’)\]}]*$/u.test(text.trimEnd())
}

interface MergedTranscriptPart {
  /** Character offset of this part inside the merged text. */
  startOffset: number
  startSeconds: number
  durationSeconds: number
  text: string
}

interface MergedTranscript {
  text: string
  parts: MergedTranscriptPart[]
}

/**
 * Merges overlapping speech windows while tracking where every window landed in
 * the final text, so timed lines can be derived from the same pass.
 */
function mergeTranscriptChunks(
  chunks: { startSeconds: number; durationSeconds?: number; text: string }[],
  options: MergeTranscriptOptions = {}
): MergedTranscript {
  const minimumOverlap = options.minimumOverlap ?? 4
  const joinContinuousChunks = options.joinContinuousChunks ?? false
  let text = ''
  const parts: MergedTranscriptPart[] = []
  const trimPartsTo = (length: number) => {
    for (let index = parts.length - 1; index >= 0; index--) {
      const part = parts[index]
      if (!part) continue
      if (part.startOffset >= length) {
        parts.splice(index, 1)
        continue
      }
      if (part.startOffset + part.text.length > length)
        part.text = part.text.slice(0, length - part.startOffset)
      return
    }
  }

  for (const chunk of chunks) {
    const body = chunk.text.trim()
    if (!body) continue
    const part: MergedTranscriptPart = {
      startOffset: 0,
      startSeconds: chunk.startSeconds,
      durationSeconds: chunk.durationSeconds ?? TRANSCRIPTION_CHUNK_SECONDS,
      text: body
    }
    if (!text) {
      text = body
      parts.push(part)
      continue
    }

    const previous = normalizeWithOffsets(text)
    const bestOverlap = findTranscriptOverlap(previous, normalizeWithOffsets(body), minimumOverlap)
    if (!bestOverlap) {
      // Speech windows always overlap in this pipeline, so a missing overlap is
      // a recognition difference. Keep the sentence flowing instead of cutting
      // it into paragraphs; only break where the text already ended a sentence.
      text += joinContinuousChunks && !endsSentence(text) ? body : `\n${body}`
      part.startOffset = text.length - body.length
      parts.push(part)
      continue
    }

    const previousStart =
      previous.starts[previous.characters.length - bestOverlap.previousLength] ?? text.length
    text = text.slice(0, previousStart) + body
    trimPartsTo(previousStart)
    part.startOffset = previousStart
    parts.push(part)
  }
  return { text, parts }
}

/**
 * Splits the merged transcript into sentences and places each one on the
 * timeline by its share of the window it starts in. Speech density is not
 * strictly uniform, but a sentence lands within a few seconds of where it was
 * spoken. Sentences are split over the whole text, so a clause that crosses a
 * window boundary stays one readable line.
 */
function timedTranscriptSegments(
  text: string,
  parts: MergedTranscriptPart[],
  videoStartSeconds: number,
  audioStartSeconds: number
): TimedTranscriptSegment[] {
  const segments: TimedTranscriptSegment[] = []
  let cursor = 0
  for (const sentence of splitTranscriptSentences(text)) {
    const index = text.indexOf(sentence, cursor)
    const offset = index >= 0 ? index : cursor
    cursor = offset + sentence.length
    let part: MergedTranscriptPart | undefined
    for (const candidate of parts) {
      if (candidate.startOffset > offset) break
      part = candidate
    }
    if (!part) continue
    const timelineStart = part.startSeconds + audioStartSeconds - videoStartSeconds
    const duration =
      part.durationSeconds > 0
        ? Math.min(part.durationSeconds, TRANSCRIPTION_CHUNK_SECONDS)
        : TRANSCRIPTION_CHUNK_SECONDS
    const localOffset = Math.max(0, Math.min(offset - part.startOffset, part.text.length))
    const ratio = part.text.length ? localOffset / part.text.length : 0
    segments.push({ timeSeconds: Math.max(0, timelineStart + ratio * duration), text: sentence })
  }
  return segments
}

export function mergeOverlappingTranscripts(chunks: string[], options: MergeTranscriptOptions = {}): string {
  return mergeTranscriptChunks(
    chunks.map((text) => ({ startSeconds: 0, text })),
    options
  ).text
}

/**
 * Merges already-timed windows (live previews or finalized speech chunks) into
 * text plus seekable lines. Used while a transcription is still running, so the
 * sidebar can link text that has been recognized so far.
 */
export function mergeTranscriptTimeline(
  chunks: { startSeconds: number; durationSeconds?: number; text: string }[],
  videoStartSeconds = 0,
  audioStartSeconds = 0,
  options: MergeTranscriptOptions = {}
): TranscriptionResult {
  const merged = mergeTranscriptChunks(chunks, options)
  return {
    text: merged.text,
    segments: timedTranscriptSegments(merged.text, merged.parts, videoStartSeconds, audioStartSeconds)
  }
}

/**
 * Appends recognized speech to a live transcript without ever rewriting or
 * removing text that was already shown. Only the overlapping head of `addition`
 * is dropped, which keeps the streaming sidebar monotonic.
 */
export function appendTranscriptText(existing: string, addition: string): string {
  const base = existing.trim()
  const next = addition.trim()
  if (!next) return base
  if (!base) return next

  const additionText = normalizeWithOffsets(next)
  const overlap = findTranscriptOverlap(normalizeWithOffsets(base), additionText, 4)
  const end = overlap ? additionText.ends[overlap.currentLength - 1] : undefined
  // Preview windows are consecutive slices of the same audio, so a missing
  // overlap is normal. Continue the sentence instead of starting a paragraph.
  return end === undefined ? base + next : base + next.slice(end)
}

export function selectSubtitleOcrLine(
  blocks: SubtitleOcrBlock[] | null,
  frameWidth: number,
  frameHeight: number,
  options: SubtitleOcrOptions = {}
): SubtitleOcrLine {
  if (!blocks) return { text: '', confidence: 0, lines: [] }
  const minimumHeightRatio = options.minimumHeightRatio ?? 0.02
  const minimumCenterY = options.minimumCenterY ?? 0.55
  const maximumCenterY = options.maximumCenterY ?? 0.9
  const maximumHeightRatio = options.maximumHeightRatio ?? 0.1
  const candidates = blocks
    .filter((block) => {
      const { x0, y0, x1, y1 } = block.bbox
      const centerX = (x0 + x1) / 2 / frameWidth
      const centerY = (y0 + y1) / 2 / frameHeight
      const text = block.text.replace(/\s+/g, '').trim()
      return (
        centerX >= 0.12 &&
        centerX <= 0.88 &&
        centerY >= minimumCenterY &&
        centerY <= maximumCenterY &&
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

  const selected: SubtitleOcrLineEntry[] = []
  for (const { blocks: lineBlocks } of lines) {
    // Judge the assembled line, not each fragment: a short leading fragment
    // can have a tight box that would be discarded on its own.
    const top = Math.min(...lineBlocks.map((block) => block.bbox.y0))
    const bottom = Math.max(...lineBlocks.map((block) => block.bbox.y1))
    const left = Math.min(...lineBlocks.map((block) => block.bbox.x0))
    const right = Math.max(...lineBlocks.map((block) => block.bbox.x1))
    const heightRatio = (bottom - top) / frameHeight
    if (heightRatio < minimumHeightRatio || heightRatio > maximumHeightRatio) continue

    const text = lineBlocks
      .sort((left, right) => left.bbox.x0 - right.bbox.x0)
      .map((block) => block.text.replace(/\s+/g, '').trim())
      .join('')
    if ((text.match(/\p{Script=Han}/gu)?.length ?? 0) < 4 || text.length > 32) continue
    selected.push({
      text,
      confidence: Math.min(...lineBlocks.map((block) => block.confidence)),
      centerY: (top + bottom) / 2 / frameHeight,
      centerX: (left + right) / 2 / frameWidth,
      heightRatio
    })
  }

  return {
    text: selected.map((line) => line.text).join('\n'),
    confidence: selected.length ? Math.min(...selected.map((line) => line.confidence)) : 0,
    lines: selected
  }
}

export function selectSubtitleOcrText(
  blocks: SubtitleOcrBlock[] | null,
  frameWidth: number,
  frameHeight: number,
  options: SubtitleOcrOptions = {}
): string {
  return selectSubtitleOcrLine(blocks, frameWidth, frameHeight, options).text
}
