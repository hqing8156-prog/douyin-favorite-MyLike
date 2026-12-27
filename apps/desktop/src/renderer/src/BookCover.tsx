import type { Work } from '../../shared/contracts'
import { CoverImage } from './CoverImage'
import './book-cover.css'

/**
 * Text works stand as hardcover books on the shelf: a rotated cover with a
 * spine on the left and stacked paper edges on the right. Only text works get
 * this treatment; video and gallery covers stay plain thumbnails.
 */
const TONES: [string, string][] = [
  ['#5a3a2c', '#2e2018'],
  ['#27403a', '#14231f'],
  ['#3a3f52', '#23273a'],
  ['#4a3550', '#241a2a'],
  ['#4d4230', '#262015']
]

function toneFor(seed: string): [string, string] {
  let hash = 0
  for (const character of seed) hash = (hash * 31 + character.codePointAt(0)!) >>> 0
  return TONES[hash % TONES.length] ?? ['#3a3f52', '#23273a']
}

export function BookCover({ url, title, author }: { url: string | null; title: string; author: string }) {
  const [from, to] = toneFor(title || author || 'book')
  const name = title || '未命名作品'
  return (
    <div className="book-cover" style={{ ['--book-a' as string]: from, ['--book-b' as string]: to }}>
      <div className="book-cover-spine" />
      <div className="book-cover-cover">
        {url && <CoverImage url={url} size={36} fallback={null} />}
        <span className="book-cover-meta">
          <strong className="book-cover-title">{name}</strong>
          {author && <small className="book-cover-author">{author}</small>}
        </span>
      </div>
      <div className="book-cover-pages" />
    </div>
  )
}

/** Cover slot for a work card: a standing book for text works, a plain cover otherwise. */
export function WorkCover({ work }: { work: Pick<Work, 'mediaType' | 'coverUrl' | 'title' | 'author'> }) {
  return work.mediaType === 'text' ? (
    <BookCover url={work.coverUrl} title={work.title} author={work.author} />
  ) : (
    <CoverImage url={work.coverUrl} size={36} fallback={null} />
  )
}
