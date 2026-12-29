import { readdir, stat } from 'node:fs/promises'
import { basename, extname, join } from 'node:path'

/** Extensions treated as local video works. */
const VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.m4v',
  '.mov',
  '.mkv',
  '.webm',
  '.avi',
  '.flv',
  '.wmv',
  '.ts',
  '.mpg',
  '.mpeg',
  '.3gp'
])
/** Extensions treated as local gallery images. */
const IMAGE_EXTENSIONS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.bmp',
  '.avif',
  '.heic',
  '.heif',
  '.tif',
  '.tiff'
])
/**
 * Extensions Folio reads as books, imported as text works opened in the Folio
 * reader: the text formats of js/textbook.js `isText` (EPUB, plain text,
 * markdown, TEI XML and The Greek Library's reading files) plus PDF, which
 * Folio keeps as a PDF book (`isPdf` in js/library.js).
 */
const BOOK_EXTENSIONS = new Set(['.pdf', '.epub', '.txt', '.text', '.md', '.markdown', '.xml', '.tei', '.json'])
/** Files Windows or macOS leave in folders that should never become works. */
const IGNORED_FILES = new Set(['thumbs.db', 'desktop.ini', '.ds_store'])

/** Whether a file name is one of the book formats Folio can open. */
export function isLocalTextFileName(name: string): boolean {
  const lower = name.toLowerCase()
  if (lower.endsWith('.json.gz')) return true
  return BOOK_EXTENSIONS.has(extname(lower))
}

/** A work discovered in a local folder. */
export interface ScannedLocalWork {
  kind: 'video' | 'gallery' | 'text'
  title: string
  author: string
  authorId: string | null
  /** Unix seconds: from the file name when it carries a date, else file creation time. */
  publishedAt: number
  videoPath?: string
  /** Same-named video files grouped into one work, played in order. */
  videoPaths?: string[]
  imagePaths?: string[]
  /** A text or EPUB file read by the Folio reader. */
  textPath?: string
}

export interface ScannedLocalFolder {
  title: string
  path: string
  works: ScannedLocalWork[]
  children: { title: string; path: string; works: ScannedLocalWork[] }[]
}

/**
 * Accepts author ids written in file names: ASCII letters, digits, `_`, `.` or
 * `-`, optionally prefixed with `@`. Bare numbers such as `X(5)` or copy
 * numbers `(2)` are rejected so those names stay titles.
 */
function parseAuthorId(raw: string): string | null {
  const id = raw.trim().replace(/^@+/, '')
  if (id.length < 2 || id.length > 64) return null
  if (!/^[A-Za-z0-9_.-]+$/.test(id)) return null
  if (!/[A-Za-z_]/.test(id)) return null
  return id
}

export interface LocalWorkNameOptions {
  /**
   * Download folders (see `TITLE_FIRST_DIRECTORIES`) name files
   * `标题 - 网站` instead of the usual `作者-标题`.
   */
  titleFirst?: boolean
}

/**
 * Download folders whose files put the title first and append the site after a
 * dash: vivo browser writes `标题_-_站点`, older saves use `标题 - 站点`. The
 * site is not the author, so it is dropped. Matching is by path segment so
 * scanning a parent folder still applies the rule.
 */
const TITLE_FIRST_DIRECTORIES = new Set(['vivo_browser'])

function isTitleFirstDirectory(directory: string): boolean {
  return directory.split(/[\\/]+/).some((segment) => TITLE_FIRST_DIRECTORIES.has(segment.toLowerCase()))
}

function trimNameEdge(value: string): string {
  return value.replace(/^[\s_]+|[\s_]+$/g, '')
}

/**
 * Parses a `标题 - 网站` name from a download folder. The split is on the last
 * dash so dashes inside the title stay intact: `（原创）标题_-_示例站点` → title
 * `（原创）标题`. The trailing site name is dropped and the author stays empty.
 * Names without a usable dash keep the whole name as title.
 */
function parseTitleFirstWorkName(name: string): {
  title: string
  author: string
  authorId: string | null
} {
  let cut = -1
  for (let index = name.length - 1; index >= 0; index--) {
    if ('-－—–'.includes(name[index]!)) {
      cut = index
      break
    }
  }
  if (cut > 0 && cut < name.length - 1) {
    const title = trimNameEdge(name.slice(0, cut))
    const site = trimNameEdge(name.slice(cut + 1))
    if (title && site) return { title, author: '', authorId: null }
  }
  return { title: name, author: '', authorId: null }
}

/**
 * Parses the author embedded in a local file name: `作者(ID)-标题`,
 * `作者(ID)标题`, `作者(ID)`, `作者：（@ID）标题`, `@ID 标题` and, when no
 * `(ID)` is present, `作者-标题` (author id stays empty). Anything else,
 * including a bracketed number such as `X(5)`, keeps the whole name as title.
 * In download folders (`options.titleFirst`) the order is reversed:
 * `标题-网站`, with the site dropped and the author left empty.
 */
export function parseLocalWorkName(
  raw: string,
  options: LocalWorkNameOptions = {}
): {
  title: string
  author: string
  authorId: string | null
} {
  const name = raw.trim()
  if (options.titleFirst) return parseTitleFirstWorkName(name)
  const leadingAt = /^@\s*([A-Za-z0-9_.-]+)\s*(.*)$/.exec(name)
  if (leadingAt) {
    const authorId = parseAuthorId(leadingAt[1] ?? '')
    if (authorId) {
      return { title: (leadingAt[2] ?? '').trim(), author: authorId, authorId }
    }
  }
  const match = /^(.*?)\s*[（(]\s*(@?[A-Za-z0-9_.-]+)\s*[）)]\s*(?:[-－—–]\s*)?(.*)$/.exec(name)
  if (match) {
    const author = (match[1] ?? '').replace(/[:：]\s*$/, '').trim()
    const authorId = parseAuthorId(match[2] ?? '')
    const title = (match[3] ?? '').trim()
    if (author && authorId) return { title, author, authorId }
  }
  // Without an `(ID)`, `作者-标题` names are split on the first dash. A date
  // before the dash (`20240502-标题`) is a date-prefixed name, not an author.
  const plain = /^([^\s\-－—–].*?)\s*[-－—–]\s*(.+)$/.exec(name)
  if (plain) {
    const author = (plain[1] ?? '').trim()
    const title = (plain[2] ?? '').trim()
    if (author && title && !/^\d+$/.test(author) && parseLocalDateFromName(author) === null) {
      return { title, author, authorId: null }
    }
  }
  return { title: name, author: '', authorId: null }
}

const DATE_PATTERNS: RegExp[] = [
  // 2024-05-01 12:30 / 2024.05.01-12.30.45 / 2024年5月1日 12:30
  /(?:^|[^\d])((?:19|20)\d{2})[-._年](\d{1,2})[-._月](\d{1,2})日?(?:\s*[-_ T]([01]?\d|2[0-3])[:：._-]([0-5]\d)(?:[:：._-]([0-5]\d))?(?!\d))?/,
  // 20240501 or 20240501123045 / IMG_20240501_123045
  /(?:^|[^\d])((?:19|20)\d{2})(\d{2})(\d{2})(?:\D?([01]\d|2[0-3])([0-5]\d)([0-5]\d)(?!\d))?/
]

const AUTHOR_AT_TOKEN = /@\s*([A-Za-z0-9_.-]+)/g
const AUTHOR_ID_BRACKET = /[（(]\s*@?([A-Za-z0-9_.-]+)\s*[）)]/g

function blankOut(value: string): string {
  return value.replace(/[^\s]/g, ' ')
}

/**
 * Replaces author ids in a file name with spaces of the same length so numbers
 * inside them (e.g. `Luofei19971010`, `@user20260923`) are never read as a
 * work date. Indices stay aligned with the original string for stripping.
 */
function maskAuthorIds(raw: string): string {
  const withoutAt = raw.replace(AUTHOR_AT_TOKEN, (whole, id: string) =>
    parseAuthorId(id) ? blankOut(whole) : whole
  )
  return withoutAt.replace(AUTHOR_ID_BRACKET, (whole, id: string) =>
    parseAuthorId(id) ? whole.replace(id, blankOut(id)) : whole
  )
}

interface LocalDateMatch {
  timestamp: number
  /** Index of the date (without the leading separator) in the source text. */
  start: number
  end: number
}

function findLocalDate(raw: string): LocalDateMatch | null {
  const source = maskAuthorIds(raw)
  for (const pattern of DATE_PATTERNS) {
    const match = pattern.exec(source)
    if (!match) continue
    const year = Number(match[1])
    const month = Number(match[2])
    const day = Number(match[3])
    if (month < 1 || month > 12 || day < 1 || day > 31) continue
    const date = new Date(
      year,
      month - 1,
      day,
      match[4] !== undefined ? Number(match[4]) : 0,
      match[5] !== undefined ? Number(match[5]) : 0,
      match[6] !== undefined ? Number(match[6]) : 0
    )
    if (Number.isNaN(date.getTime())) continue
    // Reject overflowed dates such as 2024-02-31.
    if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) continue
    // The leading `(?:^|[^\d])` consumes at most one non-digit character.
    const lead = /^\d/.test(match[0]) ? 0 : 1
    return {
      timestamp: Math.floor(date.getTime() / 1000),
      start: match.index + lead,
      end: match.index + match[0].length
    }
  }
  return null
}

/** Extracts a date written in the file name, as local-time Unix seconds. */
export function parseLocalDateFromName(raw: string): number | null {
  return findLocalDate(raw)?.timestamp ?? null
}

const NAME_SEPARATOR = /[\s\-－—–_.]+/

/**
 * Removes a date already extracted from a file name (see `parseLocalDateFromName`)
 * so the work title does not repeat it. Only one joining separator is kept
 * between the remaining parts; a name that is nothing but a date returns an
 * empty string (later shown as `未命名作品`, like Douyin works without captions).
 */
export function stripLocalDateFromName(raw: string): string {
  const found = findLocalDate(raw)
  if (!found) return raw
  const left = raw.slice(0, found.start)
  const right = raw.slice(found.end)
  const leftSep = new RegExp(`${NAME_SEPARATOR.source}$`).exec(left)
  const rightSep = new RegExp(`^${NAME_SEPARATOR.source}`).exec(right)
  const leftBody = leftSep ? left.slice(0, left.length - leftSep[0].length) : left
  const rightBody = rightSep ? right.slice(rightSep[0].length) : right
  if (!leftBody && !rightBody) return ''
  if (!leftBody) return rightBody
  if (!rightBody) return leftBody
  return leftBody + (leftSep?.[0] ?? rightSep?.[0] ?? '') + rightBody
}

interface DirFile {
  name: string
  path: string
  stats: { birthtimeMs: number; ctimeMs: number; mtimeMs: number }
}

async function listFiles(directory: string): Promise<{ files: DirFile[]; directories: string[] }> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => [])
  const files: DirFile[] = []
  const directories: string[] = []
  for (const entry of entries) {
    if (entry.name.startsWith('.') || IGNORED_FILES.has(entry.name.toLowerCase())) continue
    const full = join(directory, entry.name)
    if (entry.isDirectory()) {
      directories.push(full)
      continue
    }
    if (!entry.isFile()) continue
    const extension = extname(entry.name).toLowerCase()
    if (
      !VIDEO_EXTENSIONS.has(extension) &&
      !IMAGE_EXTENSIONS.has(extension) &&
      !isLocalTextFileName(entry.name)
    )
      continue
    try {
      const info = await stat(full)
      files.push({ name: entry.name, path: full, stats: info })
    } catch {
      // Unreadable files are skipped instead of failing the whole folder.
    }
  }
  return { files, directories }
}

function filePublishedAt(file: DirFile): number {
  const dated = parseLocalDateFromName(file.name)
  if (dated !== null) return dated
  const createdMs = file.stats.birthtimeMs || file.stats.ctimeMs || file.stats.mtimeMs
  return Math.floor(createdMs / 1000)
}

/**
 * Splits a numbered suffix shared by same-name files: `名字_1`, `名字_2` → base `名字`,
 * index 1, 2; tolerates repeated underscores such as `名字__16`. Used for gallery
 * images and for the strict `_N` form of video segments.
 */
export function galleryBaseName(stem: string): { base: string; index: number } {
  const match = /^(.*?)_+(\d+)$/.exec(stem)
  if (!match || !match[1]) return { base: stem, index: 0 }
  return { base: match[1], index: Number(match[2]) }
}

/**
 * Video-only: also accepts a short bare digit suffix (`名字2`, `名字3`) without an
 * underscore. Only a 1–3 digit tail qualifies, so dates (`20240502`) and long IDs
 * keep their names; single files with that suffix are restored by the grouper.
 */
function videoBaseName(stem: string): { base: string; index: number; loose?: boolean } {
  const strict = galleryBaseName(stem)
  if (strict.base !== stem || strict.index !== 0) return strict
  const match = /^(.*?[^\d\s])(\d{1,3})$/.exec(stem)
  if (!match || !match[1]) return { base: stem, index: 0 }
  return { base: match[1], index: Number(match[2]), loose: true }
}

/** Case- and whitespace-insensitive key for matching group names. */
function normalizeGroupKey(raw: string): string {
  return raw.replace(/\s+/g, ' ').trim().toLocaleLowerCase()
}

/** Local calendar day of a Unix-second timestamp, used to match same-day series. */
function localDateKey(timestamp: number): string {
  const date = new Date(timestamp * 1000)
  return `${date.getFullYear()}-${date.getMonth() + 1}-${date.getDate()}`
}

/**
 * The leading part of a title that identifies a series: text before the first
 * separator (`-`, `_`, `:`, whitespace...). Falls back to the whole title when
 * there is no separator or the head is only one character, so a single-letter
 * prefix does not merge unrelated works.
 */
function seriesPrefix(title: string): string {
  const cleaned = stripLocalDateFromName(title).replace(/\s+/g, ' ').trim()
  if (!cleaned) return ''
  const match = /[\s\-－—–_:：·]/.exec(cleaned)
  const head = (match && match.index > 0 ? cleaned.slice(0, match.index) : cleaned).trim()
  return [...head].length >= 2 ? head : cleaned
}

/** Key permitting `作者(id)-系列-分集` files to merge into one multi-part work. */
function seriesMatchKey(base: string, file: DirFile, options: LocalWorkNameOptions): string | null {
  const parsed = parseLocalWorkName(base, options)
  if (!parsed.author || !parsed.authorId || !parsed.title) return null
  const prefix = seriesPrefix(parsed.title)
  if (!prefix) return null
  const dateKey = localDateKey(parseLocalDateFromName(file.name) ?? filePublishedAt(file))
  return [parsed.author, parsed.authorId, dateKey, prefix].map(normalizeGroupKey).join('\u0000')
}

interface NameGroup {
  base: string
  files: { index: number; file: DirFile; loose?: boolean }[]
  /** Set when several same-series base names merged into one group. */
  series?: { title: string; author: string; authorId: string | null }
}

function compareGroupFiles(
  left: { index: number; file: DirFile },
  right: { index: number; file: DirFile }
): number {
  return (
    left.index - right.index || left.file.name.localeCompare(right.file.name, undefined, { numeric: true })
  )
}

/**
 * Merges separate base-name groups that belong to the same series: same author,
 * author id, calendar date and title prefix (e.g. `作者(id)-系列-上` and
 * `作者(id)-系列-下`). Files keep their numeric order across the merged group.
 */
function mergeSeriesGroups(groups: NameGroup[], options: LocalWorkNameOptions): NameGroup[] {
  const merged: NameGroup[] = []
  const series = new Map<string, NameGroup[]>()
  for (const group of groups) {
    const first = group.files[0]
    const key = first ? seriesMatchKey(group.base, first.file, options) : null
    if (!key) {
      merged.push(group)
      continue
    }
    const list = series.get(key) ?? []
    list.push(group)
    series.set(key, list)
  }
  for (const list of series.values()) {
    if (list.length === 1) {
      merged.push(list[0]!)
      continue
    }
    const parsed = parseLocalWorkName(list[0]!.base, options)
    merged.push({
      base: list[0]!.base,
      files: list.flatMap((group) => group.files).sort(compareGroupFiles),
      series: { title: seriesPrefix(parsed.title), author: parsed.author, authorId: parsed.authorId }
    })
  }
  return merged
}

/** Groups same-name files by their base name (case-insensitive), keeping the numeric order. */
function groupByName(
  files: DirFile[],
  target: Map<string, NameGroup>,
  baseName: (stem: string) => { base: string; index: number; loose?: boolean } = galleryBaseName
) {
  for (const file of files) {
    const stem = basename(file.name, extname(file.name))
    const { base, index, loose } = baseName(stem)
    const key = normalizeGroupKey(base)
    let group = target.get(key)
    if (!group) {
      group = { base, files: [] }
      target.set(key, group)
    }
    group.files.push({ index, file, loose })
  }
  for (const group of target.values()) {
    // A bare-number suffix only means "part of a same-name group" when at least
    // one other file shares that base name; otherwise keep the full name as title.
    if (group.files.length === 1 && group.files[0]!.loose) {
      const only = group.files[0]!
      group.base = basename(only.file.name, extname(only.file.name))
      group.files = [{ index: 0, file: only.file }]
    }
    group.files.sort(compareGroupFiles)
  }
}

function workTitle(raw: string): string {
  // A title left empty after removing the date matches Douyin works without
  // captions, which display as `未命名作品`.
  return stripLocalDateFromName(raw).trim() || '未命名作品'
}

function compareWorks(left: ScannedLocalWork, right: ScannedLocalWork): number {
  return (
    left.publishedAt - right.publishedAt ||
    left.title.localeCompare(right.title, undefined, { numeric: true })
  )
}

function isImageFile(file: DirFile): boolean {
  return IMAGE_EXTENSIONS.has(extname(file.name).toLowerCase())
}

function scanVideoWorks(files: DirFile[], options: LocalWorkNameOptions): ScannedLocalWork[] {
  const works: ScannedLocalWork[] = []
  const videoFiles = files.filter((file) => VIDEO_EXTENSIONS.has(extname(file.name).toLowerCase()))
  const videos = new Map<string, NameGroup>()
  groupByName(videoFiles, videos, videoBaseName)
  for (const group of mergeSeriesGroups([...videos.values()], options)) {
    const first = group.files[0]!.file
    const parsed = group.series ?? parseLocalWorkName(group.base, options)
    const dated = group.files
      .map((entry) => parseLocalDateFromName(entry.file.name))
      .find((value): value is number => value !== null)
    const videoPaths = group.files.map((entry) => entry.file.path)
    works.push({
      kind: 'video',
      title: workTitle(parsed.title || (parsed.author ? '' : group.base)),
      author: parsed.author,
      authorId: parsed.authorId,
      publishedAt: dated ?? filePublishedAt(first),
      videoPath: videoPaths[0],
      videoPaths
    })
  }
  return works
}

/** File name without the text extension; `.json.gz` counts as one extension. */
function textStem(name: string): string {
  const lower = name.toLowerCase()
  if (lower.endsWith('.json.gz')) return name.slice(0, -'.json.gz'.length)
  return basename(name, extname(name))
}

/**
 * Each text file is one text work of its own (no name grouping: two books in a
 * folder never form a series or gallery), named the same way as videos:
 * `作者(ID)-标题` or the bare title.
 */
function scanTextWorks(files: DirFile[], options: LocalWorkNameOptions): ScannedLocalWork[] {
  const works: ScannedLocalWork[] = []
  for (const file of files) {
    if (!isLocalTextFileName(file.name)) continue
    const stem = textStem(file.name)
    const parsed = parseLocalWorkName(stem, options)
    works.push({
      kind: 'text',
      title: workTitle(parsed.title || (parsed.author ? '' : stem)),
      author: parsed.author,
      authorId: parsed.authorId,
      publishedAt: parseLocalDateFromName(file.name) ?? filePublishedAt(file),
      textPath: file.path
    })
  }
  return works
}

function scanGalleryWorks(groups: Iterable<NameGroup>, options: LocalWorkNameOptions): ScannedLocalWork[] {
  const works: ScannedLocalWork[] = []
  for (const group of mergeSeriesGroups([...groups], options)) {
    const first = group.files[0]!.file
    const parsed = group.series ?? parseLocalWorkName(group.base, options)
    const dated = group.files
      .map((entry) => parseLocalDateFromName(entry.file.name))
      .find((value): value is number => value !== null)
    works.push({
      kind: 'gallery',
      title: workTitle(parsed.title || (parsed.author ? '' : group.base)),
      author: parsed.author,
      authorId: parsed.authorId,
      publishedAt: dated ?? filePublishedAt(first),
      imagePaths: group.files.map((entry) => entry.file.path)
    })
  }
  return works
}

function galleryGroupsOf(files: DirFile[]): Map<string, NameGroup> {
  const galleries = new Map<string, NameGroup>()
  groupByName(files.filter(isImageFile), galleries)
  return galleries
}

/**
 * Scans one folder: files directly inside become the drawer's own works, and
 * each direct subfolder becomes a local favorite folder with its own works.
 * Gallery images sharing a base name (e.g. `标题_1`, `标题_2`) are merged into
 * one work even when they sit in different direct subfolders; that merged work
 * belongs to the scanned folder itself.
 */
export async function scanLocalFolder(directory: string): Promise<ScannedLocalFolder> {
  const { files, directories } = await listFiles(directory)
  const childDirectories = directories.sort((left, right) =>
    left.localeCompare(right, undefined, { numeric: true })
  )
  const childFiles = await Promise.all(childDirectories.map(async (child) => (await listFiles(child)).files))
  const levels: DirFile[][] = [files, ...childFiles]
  const imageGroups = levels.map(galleryGroupsOf)
  const levelCounts = new Map<string, number>()
  for (const groups of imageGroups) {
    for (const key of groups.keys()) levelCounts.set(key, (levelCounts.get(key) ?? 0) + 1)
  }
  // Same-name galleries split across directories combine into the scanned folder.
  const rootGroups = imageGroups[0]!
  for (const [key, count] of levelCounts) {
    if (count < 2) continue
    let base = ''
    const merged: NameGroup['files'] = []
    for (const groups of imageGroups) {
      const group = groups.get(key)
      if (!group) continue
      if (!base) base = group.base
      merged.push(...group.files)
      groups.delete(key)
    }
    merged.sort(compareGroupFiles)
    rootGroups.set(key, { base, files: merged })
  }
  const levelDirectories = [directory, ...childDirectories]
  const worksForLevel = (levelIndex: number): ScannedLocalWork[] => {
    const options: LocalWorkNameOptions = {
      titleFirst: isTitleFirstDirectory(levelDirectories[levelIndex]!)
    }
    return [
      ...scanVideoWorks(levels[levelIndex]!, options),
      ...scanGalleryWorks(imageGroups[levelIndex]!.values(), options),
      ...scanTextWorks(levels[levelIndex]!, options)
    ].sort(compareWorks)
  }
  const works = worksForLevel(0)
  const children: ScannedLocalFolder['children'] = childDirectories.map((child, index) => ({
    title: basename(child),
    path: child,
    works: worksForLevel(index + 1)
  }))
  return { title: basename(directory), path: directory, works, children }
}
