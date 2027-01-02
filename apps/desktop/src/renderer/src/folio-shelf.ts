import { MAX_BATCH_SIZE, type Filter, type LibraryPage } from '../../shared/contracts'
import { call } from './api'

/**
 * A text work as the host hands it to Folio's shelf: just enough for Folio to
 * stand a book for it. Works that were never opened in Folio have no book in
 * its library yet, so its index alone cannot show them on a narrowed shelf.
 */
export interface FolioShelfWork {
  id: string
  title: string
  author: string
  /** Stands in for Folio's own addedAt: keeps the host list's order on the shelf. */
  addedAt: number
}

const PAGE_LIMIT = 120

/**
 * Every text work of a list scope (likes, the default favorites, a favorite
 * folder or a drawer), in the list's own order, for Folio's shelf.
 */
export async function loadFolioShelfWorks(filter: Filter): Promise<FolioShelfWork[]> {
  const works: FolioShelfWork[] = []
  for (let offset = 0; offset < MAX_BATCH_SIZE; offset += PAGE_LIMIT) {
    const page: LibraryPage = await call(
      window.mylike.invoke('query', {
        ...filter,
        mediaType: 'text',
        offset,
        limit: PAGE_LIMIT
      })
    )
    for (const item of page.items) {
      if (works.length >= MAX_BATCH_SIZE) break
      works.push({
        id: item.id,
        title: item.title || '',
        author: item.author || '',
        addedAt: works.length
      })
    }
    if (page.items.length < PAGE_LIMIT || works.length >= page.total) break
  }
  return works
}
