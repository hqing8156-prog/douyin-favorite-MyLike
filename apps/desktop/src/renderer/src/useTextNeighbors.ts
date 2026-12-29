import { useEffect, useMemo, useState } from 'react'
import type { QueueState, Work } from '../../shared/contracts'
import { call } from './api'

export type TextNeighbor = { index: number; title: string }

export type TextNeighbors = {
  prev: TextNeighbor | null
  next: TextNeighbor | null
  /** Position of the work being read among the queue's text works (1-based). */
  position: number
  total: number
}

type Entry = { index: number; id: string; title: string; mediaType: Work['mediaType'] }
type Listing = { key: string; items: Entry[] }

/**
 * The text works around the one being read, within the same queue.
 *
 * The double-page (Folio) reader steps only between text works: its previous /
 * next buttons skip videos and galleries instead of leaving the book for the
 * player (the single-page reader and the player's own footer keep the plain
 * queue order). The queue itself lives in the main process, so its items are
 * read once per queue layout (id, order, length) and reused for every text work
 * of that queue.
 */
export function useTextNeighbors(
  queue: QueueState | null | undefined,
  active: boolean,
  workId: string | null
): TextNeighbors | null {
  const [listing, setListing] = useState<Listing | null>(null)
  const accountId = queue?.accountId ?? ''
  const queueId = queue?.queueId ?? ''
  const mode = queue?.mode ?? ''
  const total = queue?.total ?? 0
  const layoutKey = active && queue ? `${accountId}\u0000${queueId}\u0000${mode}\u0000${total}` : ''
  useEffect(() => {
    if (!layoutKey) return
    let alive = true
    void (async () => {
      try {
        const items: Entry[] = []
        let offset = 0
        let count = total
        for (;;) {
          const page = await call(
            window.mylike.invoke('queueItems', { accountId, queueId, offset, limit: 100 })
          )
          if (!alive) return
          count = page.total
          for (const item of page.items)
            items.push({
              index: item.index,
              id: item.work.id,
              title: item.work.title,
              mediaType: item.work.mediaType
            })
          offset += page.items.length
          if (!page.items.length || offset >= count) break
        }
        if (alive) setListing({ key: layoutKey, items })
      } catch {
        // The reader's previous / next stay off when the queue cannot be read.
      }
    })()
    return () => {
      alive = false
    }
    // `workId` re-reads the listing on every text work switch: a work's mediaType
    // is confirmed by its media detail, which may only have been fetched since
    // the listing was last read.
  }, [layoutKey, accountId, queueId, total, workId])
  return useMemo(() => {
    if (!active || !queue || !workId || !listing || listing.key !== layoutKey) return null
    const texts = listing.items.filter((item) => item.mediaType === 'text')
    let prev: TextNeighbor | null = null
    let next: TextNeighbor | null = null
    let position = 0
    for (let i = 0; i < texts.length; i++) {
      const item = texts[i]!
      if (item.id === workId) position = i + 1
      if (item.index < queue.index) prev = { index: item.index, title: item.title }
      else if (item.index > queue.index && !next) next = { index: item.index, title: item.title }
    }
    if (!position) return null
    return { prev, next, position, total: texts.length }
  }, [active, queue, workId, listing, layoutKey])
}
