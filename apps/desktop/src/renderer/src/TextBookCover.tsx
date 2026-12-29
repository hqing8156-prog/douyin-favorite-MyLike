import { useId } from 'react'

/**
 * A text work's cover, drawn the way Folio's shelf binds it: a cloth board in
 * the colour its title picks, lettered in the foil that reads on that cloth
 * inside a stamped border. Folio paints the real thing on a 3D book in
 * public/folio/js/stamping.js (coverArt) from chooseLook's colours
 * (public/folio/js/textures.js); the palette and the colour rules below follow
 * those files so a card and the book on the shelf agree.
 */

// Binding cloths, in the order of textures.js CLOTHS (the title's hash picks the index).
const CLOTHS = [
  '#7c1d25',
  '#b23a2e',
  '#571f30',
  '#4a3560',
  '#1d2f52',
  '#2d5a8a',
  '#567a8c',
  '#1f4a3d',
  '#5f6b3a',
  '#93a08c',
  '#c79b3b',
  '#b68a5c',
  '#6a4530',
  '#d8cfbc',
  '#8b8780',
  '#29292c'
]

/** Deterministic hash → [0,1) (same function as folio/js/anim.js hash01). */
function hash01(str: string, salt = 0): number {
  let h = 2166136261 ^ salt
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  h ^= h >>> 13
  h = Math.imul(h, 0x5bd1e995)
  h ^= h >>> 15
  return (h >>> 0) / 4294967296
}

function luminance(hex: string): number {
  const n = parseInt(hex.replace('#', ''), 16)
  const lin = (v: number) => {
    v /= 255
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)
  }
  const r = lin((n >> 16) & 255)
  const g = lin((n >> 8) & 255)
  const b = lin(n & 255)
  return 0.2126 * r + 0.7152 * g + 0.0722 * b
}

const contrast = (a: string, b: string): number => {
  const [p, q] = [luminance(a) + 0.05, luminance(b) + 0.05]
  return p > q ? p / q : q / p
}

/** The cloth and the foil Folio would give this book (textures.js chooseLook + stamping.js foilOf). */
export function bookColours(title: string): { cloth: string; foil: string } {
  const name = title.trim() || '未命名作品'
  const cloth = CLOTHS[Math.floor(hash01(name, 7) * CLOTHS.length)] ?? '#1d2f52'
  const dark = luminance(cloth) < 0.3
  // Folio seeds the accent with its own book id, which a work id never matches;
  // the title keeps the choice stable here and from the same foil family.
  const foils = dark ? ['#d9ab5f', '#e2c48a', '#f0ece2'] : ['#1d1b19', '#7a1f2b', '#1f3b7a', '#1d1b19']
  const accent = foils[Math.floor(hash01(name, 13) * foils.length)] ?? '#d9ab5f'
  const ink = dark ? '#efebe2' : '#1f1d1a'
  const own = dark ? accent : ink
  const all = [own, '#f3dfae', '#1b1917', '#f6f1e6']
  const fallback = [...all].sort((a, b) => contrast(b, cloth) - contrast(a, cloth))[0] ?? '#f6f1e6'
  const foil = all.find((c) => contrast(c, cloth) >= 3.6) ?? fallback
  return { cloth, foil }
}

const VIEW_W = 100
const VIEW_H = 125
const K = VIEW_W / 15.5 // the book's centimetre, in the viewBox's units

/** Rough advance of one glyph in em (CJK square, Latin proportioned). */
function glyphWidth(ch: string): number {
  if (/\s/.test(ch)) return 0.3
  if (/[0-9]/.test(ch)) return 0.5
  const code = ch.codePointAt(0) ?? 0
  if (code >= 0x2e80) return 1
  if (/[A-Z]/.test(ch)) return 0.66
  if (/[MW@%]/.test(ch)) return 0.85
  if (/[il.,:;'!|]/.test(ch)) return 0.28
  return 0.55
}

/** Titles with CJK text set their digits in the Chinese serif too, so numbers and characters share one baseline. */
const CJK = /[\u2e80-\u9fff\uf900-\ufaff\uff00-\uffef]/

function fontFamily(text: string): string {
  return CJK.test(text)
    ? "'Songti SC', SimSun, 'Noto Serif SC', 'Iowan Old Style', Georgia, serif"
    : "'Iowan Old Style', Georgia, 'Songti SC', SimSun, 'Noto Serif SC', serif"
}

function textWidth(text: string): number {
  let w = 0
  for (const ch of text) w += glyphWidth(ch)
  return w
}

/** A title and what follows it, as folio's coverArt splits it ("人类简史：从动物到上帝"). */
function titleParts(raw: string): [string, string] {
  const text = raw.replace(/_/g, ' ').replace(/\s+/g, ' ').trim() || '未命名作品'
  const m = text.match(/^(.{2,}?)\s*[:：;；]\s*(.{2,})$/) ?? text.match(/^(.{2,}?)\s+[–—-]\s+(.{2,})$/)
  return m ? [m[1]?.trim() ?? text, m[2]?.trim() ?? ''] : [text, '']
}

/** Break text into `n` lines of about the same width, never inside a Latin word or before punctuation. */
function splitEven(text: string, n: number): string[] {
  const chars = Array.from(text)
  if (chars.length <= n) return chars
  const total = textWidth(text)
  const bounds: number[] = []
  let w = 0
  for (const ch of chars) {
    w += glyphWidth(ch)
    bounds.push(w)
  }
  const cuts: number[] = []
  for (let k = 1; k < n; k++) {
    const target = (total * k) / n
    let best = -1
    let bestD = Infinity
    for (let i = 1; i < chars.length; i++) {
      const lastCut = cuts[cuts.length - 1] ?? 0
      if (i <= lastCut) continue
      if (/[A-Za-z0-9]/.test(chars[i - 1] ?? '') && /[A-Za-z0-9]/.test(chars[i] ?? '')) continue
      // Keep closing punctuation at the end of the line, never at the start of the next.
      if (/[，。、：；！？）》”’…,.;:!?)\]]/.test(chars[i] ?? '')) continue
      const d = Math.abs((bounds[i - 1] ?? 0) - target)
      if (d < bestD) {
        bestD = d
        best = i
      }
    }
    if (best > 0) cuts.push(best)
  }
  cuts.sort((a, b) => a - b)
  const out: string[] = []
  let start = 0
  for (const cut of cuts) {
    out.push(chars.slice(start, cut).join('').trim())
    start = cut
  }
  out.push(chars.slice(start).join('').trim())
  return out.filter(Boolean)
}

const TITLE_SIZES = [9.4, 8.2, 7.1, 6.2, 5.4, 4.9]

type TitleSet = { size: number; lines: string[]; subSize: number; subLines: string[] }

/** Folio's coverArt tries a large title first, then more lines, with the rest as a smaller subtitle. */
function layoutTitle(raw: string, room: number, roomHeight: number): TitleSet {
  const [main, rest] = titleParts(raw)
  const fits = (lines: string[], size: number) => lines.every((line) => textWidth(line) * size <= room)
  for (const size of TITLE_SIZES) {
    for (let n = 1; n <= 4; n++) {
      const lines = splitEven(main, n)
      if (lines.length !== n || !fits(lines, size)) continue
      const height = n * size * 1.26
      if (!rest) {
        if (height <= roomHeight) return { size, lines, subSize: 0, subLines: [] }
        continue
      }
      const subSize = size * 0.66
      for (let sn = 1; sn <= 3; sn++) {
        const subLines = splitEven(rest, sn)
        if (subLines.length !== sn || !fits(subLines, subSize)) continue
        if (height + size * 0.5 + sn * subSize * 1.22 <= roomHeight) {
          return { size, lines, subSize, subLines }
        }
      }
    }
  }
  const size = 4.9
  const per = Math.max(1, Math.floor(room / size))
  const chars = Array.from(main)
  const lines: string[] = []
  for (let i = 0; i < chars.length && lines.length < 4; i += per) lines.push(chars.slice(i, i + per).join(''))
  if (chars.length > per * 4) lines[3] = `${(lines[3] ?? '').slice(0, Math.max(1, per - 1))}…`
  return { size, lines, subSize: 0, subLines: [] }
}

function fitAuthor(author: string, room: number, size: number): string {
  const text = author.replace(/\s+/g, ' ').trim()
  if (!text || textWidth(text) * size <= room) return text
  const max = room / size - 0.9
  let w = 0
  let out = ''
  for (const ch of text) {
    const cw = glyphWidth(ch)
    if (w + cw > max) break
    out += ch
    w += cw
  }
  return `${out.trim()}…`
}

export function TextBookCover({
  title,
  author
}: {
  title?: string | null
  author?: string | null
}) {
  const uid = useId()
  const name = (title || '').trim() || '未命名作品'
  const { cloth, foil } = bookColours(name)
  const mid = VIEW_W / 2
  const at = 0.72 * K
  const band = 0.62 * K
  const inner = at + band + 0.26 * K
  const room = VIEW_W - 2 * (inner + 0.95 * K)
  const foot = VIEW_H - inner - 1.25 * K
  const authorSize = 0.7 * K
  const firstY = inner + 1.55 * K + 9.4 * 0.35
  const roomHeight = foot - authorSize - 2.4 * K - firstY
  const { size, lines, subSize, subLines } = layoutTitle(name, room, roomHeight)
  const lead = size * 1.26
  const goStep = subLines.length ? size * 0.5 + subSize * 0.85 : 0
  const subLead = subSize * 1.22
  const mainLastY = firstY + (lines.length - 1) * lead
  const subFirstY = mainLastY + goStep
  const lastY = subLines.length ? subFirstY + (subLines.length - 1) * subLead : mainLastY

  const who = fitAuthor(author || '', room, authorSize)
  const titleFont = fontFamily(name)
  const authorFont = fontFamily(author || '')

  // The ornament sits in the gap between the title and the author (folio coverArt).
  const top = lastY + size * 0.4
  const bottom = who ? foot - authorSize : foot - authorSize * 0.5
  const gap = Math.max(0, bottom - top)
  const ornamentR = Math.min(3.2, gap * 0.28)
  const ornamentY = top + gap * 0.5
  const ornament = ornamentR > 0.8

  const weave = `${uid}-weave`
  const light = `${uid}-light`
  const corner = band * 0.28

  return (
    <span className="text-book-cover" aria-hidden="true">
      <svg viewBox={`0 0 ${VIEW_W} ${VIEW_H}`} preserveAspectRatio="xMidYMid slice">
        <defs>
          <linearGradient id={light} x1="0" y1="0" x2="0.8" y2="1">
            <stop offset="0" stopColor="#ffffff" stopOpacity="0.1" />
            <stop offset="0.5" stopColor="#ffffff" stopOpacity="0.02" />
            <stop offset="1" stopColor="#000000" stopOpacity="0.18" />
          </linearGradient>
          <pattern id={weave} width="1.6" height="1.6" patternUnits="userSpaceOnUse">
            <path d="M0 0.8H1.6" stroke="#ffffff" strokeOpacity="0.035" strokeWidth="0.35" />
            <path d="M0.8 0V1.6" stroke="#000000" strokeOpacity="0.05" strokeWidth="0.3" />
          </pattern>
        </defs>

        <rect width={VIEW_W} height={VIEW_H} fill={cloth} />
        <rect width={VIEW_W} height={VIEW_H} fill={`url(#${weave})`} />
        <rect width={VIEW_W} height={VIEW_H} fill={`url(#${light})`} />

        {/* Border: blind lines, a rosette in each corner, a foil line inside */}
        <rect
          x={at}
          y={at}
          width={VIEW_W - 2 * at}
          height={VIEW_H - 2 * at}
          fill="none"
          stroke="#000000"
          strokeOpacity="0.28"
          strokeWidth="0.42"
        />
        <rect
          x={at + band}
          y={at + band}
          width={VIEW_W - 2 * (at + band)}
          height={VIEW_H - 2 * (at + band)}
          fill="none"
          stroke="#000000"
          strokeOpacity="0.16"
          strokeWidth="0.28"
        />
        {[
          [at + band / 2, at + band / 2],
          [VIEW_W - at - band / 2, at + band / 2],
          [VIEW_W - at - band / 2, VIEW_H - at - band / 2],
          [at + band / 2, VIEW_H - at - band / 2]
        ].map(([cx, cy], i) => (
          <circle key={i} cx={cx} cy={cy} r={corner} fill={foil} fillOpacity="0.9" />
        ))}
        <rect
          x={inner}
          y={inner}
          width={VIEW_W - 2 * inner}
          height={VIEW_H - 2 * inner}
          fill="none"
          stroke={foil}
          strokeOpacity="0.85"
          strokeWidth="0.22"
        />

        {lines.map((line, i) => (
          <text
            key={i}
            x={mid}
            y={firstY + i * lead}
            textAnchor="middle"
            fontSize={size}
            fill={foil}
            style={{ fontFamily: titleFont }}
          >
            {line}
          </text>
        ))}
        {subLines.map((line, i) => (
          <text
            key={`s${i}`}
            className="tbc-sub"
            x={mid}
            y={subFirstY + i * subLead}
            textAnchor="middle"
            fontSize={subSize}
            fill={foil}
            fillOpacity="0.88"
            style={{ fontFamily: titleFont }}
          >
            {line}
          </text>
        ))}

        {ornament && (
          <g fill={foil} fillOpacity="0.9" stroke={foil} strokeOpacity="0.9">
            <path
              d={`M${mid} ${ornamentY - ornamentR}L${mid + ornamentR} ${ornamentY}L${mid} ${ornamentY + ornamentR}L${mid - ornamentR} ${ornamentY}Z`}
              stroke="none"
            />
            <path d={`M${mid - ornamentR * 2.6} ${ornamentY}H${mid - ornamentR * 1.4}`} strokeWidth="0.28" />
            <path d={`M${mid + ornamentR * 1.4} ${ornamentY}H${mid + ornamentR * 2.6}`} strokeWidth="0.28" />
            <circle cx={mid - ornamentR * 3.1} cy={ornamentY} r="0.32" stroke="none" />
            <circle cx={mid + ornamentR * 3.1} cy={ornamentY} r="0.32" stroke="none" />
          </g>
        )}

        {who && (
          <text
            className="tbc-author"
            x={mid}
            y={foot}
            textAnchor="middle"
            fontSize={authorSize}
            fill={foil}
            fillOpacity="0.88"
            style={{ fontFamily: authorFont }}
          >
            {who}
          </text>
        )}
      </svg>
    </span>
  )
}
