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
/** Files Windows or macOS leave in folders that should never become works. */
const IGNORED_FILES = new Set(['thumbs.db', 'desktop.ini', '.ds_store'])

/** A work discovered in a local folder. */
export interface ScannedLocalWork {
  kind: 'video' | 'gallery'
  title: string
  author: string
  authorId: string | null
  /** Unix seconds: from the file name when it carries a date, else file creation time. */
  publishedAt: number
  videoPath?: string
  /** Same-named video files grouped into one work, played in order. */
  videoPaths?: string[]
  imagePaths?: string[]
}

export interface ScannedLocalFolder {
  title: string
  path: string
  works: ScannedLocalWork[]
  children: { title: string; path: string; works: ScannedLocalWork[] }[]
}

/** Parses `作者名（作者id）-标题`; anything else keeps the whole name as the title. */
export function parseLocalWorkName(raw: string): {
  title: string
  author: string
  authorId: string | null
} {
  const name = raw.trim()
  const match = /^(.*?)\s*[（(]\s*([^（）()]+?)\s*[）)]\s*[-－—–]\s*(.+)$/.exec(name)
  if (!match) return { title: name, author: '', authorId: null }
  const author = (match[1] ?? '').trim()
  const authorId = (match[2] ?? '').trim()
  const title = (match[3] ?? '').trim()
  if (!authorId || !author || !title) return { title: name, author: '', authorId: null }
  return { title, author, authorId }
}

const DATE_PATTERNS: RegExp[] = [
  // 2024-05-01 12:30 / 2024.05.01-12.30.45 / 2024年5月1日 12:30
  /(?:^|[^\d])((?:19|20)\d{2})[-._年](\d{1,2})[-._月](\d{1,2})日?(?:\s*[-_ T]([01]?\d|2[0-3])[:：._-]([0-5]\d)(?:[:：._-]([0-5]\d))?(?!\d))?/,
  // 20240501 or 20240501123045 / IMG_20240501_123045
  /(?:^|[^\d])((?:19|20)\d{2})(\d{2})(\d{2})(?:\D?([01]\d|2[0-3])([0-5]\d)([0-5]\d)(?!\d))?/
]

interface LocalDateMatch {
  timestamp: number
  /** Index of the date (without the leading separator) in the source text. */
  start: number
  end: number
}

function findLocalDate(raw: string): LocalDateMatch | null {
  for (const pattern of DATE_PATTERNS) {
    const match = pattern.exec(raw)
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
    if (!VIDEO_EXTENSIONS.has(extension) && !IMAGE_EXTENSIONS.has(extension)) continue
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

interface NameGroup {
  base: string
  files: { index: number; file: DirFile; loose?: boolean }[]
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
    const key = base.toLocaleLowerCase()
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
    group.files.sort(
      (left, right) =>
        left.index - right.index ||
        left.file.name.localeCompare(right.file.name, undefined, { numeric: true })
    )
  }
}

function scanFiles(files: DirFile[]): ScannedLocalWork[] {
  const works: ScannedLocalWork[] = []
  // A title left empty after removing the date matches Douyin works without
  // captions, which display as `未命名作品`.
  const workTitle = (raw: string) => stripLocalDateFromName(raw).trim() || '未命名作品'
  const videoFiles: DirFile[] = []
  const imageFiles: DirFile[] = []
  for (const file of files) {
    const extension = extname(file.name).toLowerCase()
    if (VIDEO_EXTENSIONS.has(extension)) videoFiles.push(file)
    else if (IMAGE_EXTENSIONS.has(extension)) imageFiles.push(file)
  }
  const videos = new Map<string, NameGroup>()
  const galleries = new Map<string, NameGroup>()
  groupByName(videoFiles, videos, videoBaseName)
  groupByName(imageFiles, galleries)
  for (const group of videos.values()) {
    const first = group.files[0]!.file
    const parsed = parseLocalWorkName(group.base)
    const dated = group.files
      .map((entry) => parseLocalDateFromName(entry.file.name))
      .find((value): value is number => value !== null)
    const videoPaths = group.files.map((entry) => entry.file.path)
    works.push({
      kind: 'video',
      title: workTitle(parsed.title || group.base),
      author: parsed.author,
      authorId: parsed.authorId,
      publishedAt: dated ?? filePublishedAt(first),
      videoPath: videoPaths[0],
      videoPaths
    })
  }
  for (const group of galleries.values()) {
    const first = group.files[0]!.file
    const parsed = parseLocalWorkName(group.base)
    const dated = group.files
      .map((entry) => parseLocalDateFromName(entry.file.name))
      .find((value): value is number => value !== null)
    works.push({
      kind: 'gallery',
      title: workTitle(parsed.title || group.base),
      author: parsed.author,
      authorId: parsed.authorId,
      publishedAt: dated ?? filePublishedAt(first),
      imagePaths: group.files.map((entry) => entry.file.path)
    })
  }
  return works.sort(
    (left, right) =>
      left.publishedAt - right.publishedAt ||
      left.title.localeCompare(right.title, undefined, { numeric: true })
  )
}

/**
 * Scans one folder: files directly inside become the drawer's own works, and
 * each direct subfolder becomes a local favorite folder with its own works.
 */
export async function scanLocalFolder(directory: string): Promise<ScannedLocalFolder> {
  const { files, directories } = await listFiles(directory)
  const works = scanFiles(files)
  const childDirectories = directories.sort((left, right) =>
    left.localeCompare(right, undefined, { numeric: true })
  )
  const children: ScannedLocalFolder['children'] = []
  for (const child of childDirectories) {
    const listed = await listFiles(child)
    children.push({ title: basename(child), path: child, works: scanFiles(listed.files) })
  }
  return { title: basename(directory), path: directory, works, children }
}
