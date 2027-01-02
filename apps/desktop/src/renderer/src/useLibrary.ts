import { useEffect, useRef, useState } from 'react'
import type { Filter, LibraryPage } from '../../shared/contracts'
import type { AppPreferences } from '../../shared/preferences'
import { call } from './api'
import {
  defaultLibrarySortPreference,
  updateLibrarySortPreference,
  useLibrarySortPreference
} from './library-sort-preference'

const PAGE_SIZE = 60
const emptyPage: LibraryPage = { items: [], total: 0, years: [] }
type Result = { key: string; revision: number; pageNumber: number; page: LibraryPage; offset: number }

/** Owns a library view, including a fixed set of selected IDs independent of incoming pages. */
export function useLibrary(
  accountId: string | null,
  visible: boolean,
  revision: number,
  onError: (message: string) => void,
  origin?: {
    source: Filter['source']
    folderId?: string | null
    folderIds?: string[]
    excludeFolderIds?: string[]
    intersectFolderIds?: string[]
    searchIncludesExcludedFolders?: boolean
  },
  mode: AppPreferences['libraryMode'] = 'scroll',
  /** Names the list whose sort choice is remembered; each list persists its own. */
  sortScope = 'library'
) {
  const [search, setSearch] = useState('')
  const [type, setType] = useState<Filter['mediaType']>('all')
  const [durationFilterEnabled, setDurationFilterEnabled] = useState(false)
  const [durationThresholdMinutes, setDurationThresholdMinutes] = useState(1)
  const [year, setYear] = useState<number | null>(null)
  const [month, setMonthState] = useState<number | null>(null)
  const { sort, directions } = useLibrarySortPreference(sortScope)
  const direction = directions[sort]
  const [result, setResult] = useState<Result | null>(null)
  const [querying, setQuerying] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [moreError, setMoreError] = useState('')
  const [loadError, setLoadError] = useState('')
  const [retryToken, setRetryToken] = useState(0)
  const [jumpToken, setJumpToken] = useState(0)
  const [jumpPending, setJumpPending] = useState(false)
  const [scrollRequest, setScrollRequest] = useState<{ id: number; row: number | null } | null>(null)
  const [pageNumber, setPageNumber] = useState(1)
  const jumpTarget = useRef<{ offset: number; row: number | null } | null>(null)
  const [queryRevision, setQueryRevision] = useState(revision)
  const [pendingChanges, setPendingChanges] = useState(false)
  const appliedRevision = useRef(revision)
  const [selecting, setSelecting] = useState(false)
  const [selected, setSelected] = useState<Set<string>>(new Set())
  const scroll = useRef<HTMLDivElement>(null),
    savedScroll = useRef(0),
    sentinel = useRef<HTMLDivElement>(null),
    loadedCount = useRef(PAGE_SIZE),
    appendLock = useRef<object | null>(null)
  const sequence = useRef(0),
    selectionSequence = useRef(0),
    // The first query for an account (app startup, account switch) skips the
    // typing debounce; later queries wait for typing to settle.
    loadedAccount = useRef<string | null>(null),
    // Identifies the scope currently on screen so a revision bump from a
    // background task reloads it in place instead of flashing a loading state.
    loadedKey = useRef<string | null>(null),
    loadedPage = useRef(0)
  const filter: Filter = {
    accountId: accountId ?? '',
    search,
    mediaType: type,
    durationGreaterThanMs: durationFilterEnabled ? Math.floor(durationThresholdMinutes * 60_000) : null,
    year: sort === 'liked' ? null : year,
    month: sort === 'liked' ? null : month,
    sort,
    direction,
    ...origin
  }
  const flipDirection = (target: Filter['sort'] = sort) =>
    updateLibrarySortPreference(sortScope, (old) => ({
      ...old,
      directions: { ...old.directions, [target]: old.directions[target] === 'desc' ? 'asc' : 'desc' }
    }))
  /** Every sort starts descending the first time it is picked. */
  const setSort = (next: Filter['sort']) => {
    if (next === sort) flipDirection(next)
    else updateLibrarySortPreference(sortScope, (old) => ({ ...old, sort: next }))
  }
  /**
   * The arrow next to a sort option only flips that option's direction. For the
   * active sort the list re-sorts immediately; other options just remember the
   * direction for when they are picked, without switching the current sort.
   */
  const toggleSortDirection = (target: Filter['sort']) => flipDirection(target)
  /** Picking the current month again flips the direction; a new month starts descending. */
  const setMonth = (next: number | null) => {
    // Clearing the month is a filter reset, not a sort action: never flip the direction.
    if (next === null) {
      setMonthState(null)
      return
    }
    if (next === month) flipDirection()
    else {
      setMonthState(next)
      updateLibrarySortPreference(sortScope, (old) => ({
        ...old,
        directions: { ...old.directions, [old.sort]: 'desc' }
      }))
    }
  }
  // Sorting by publish time never paginates: the page bar is hidden for it, so
  // a "paged" preference falls back to continuous scrolling to keep loading.
  const paginated = mode === 'paged' && sort !== 'published'
  const key = JSON.stringify([filter, mode]),
    scope = useRef(key)
  scope.current = key
  const sameResult = result?.key === key ? result : null
  const page = sameResult ? sameResult.page : emptyPage
  const hasMore = !paginated && !!sameResult && sameResult.offset < page.total
  const pageCount = Math.max(1, Math.ceil(page.total / PAGE_SIZE))
  const clearSelection = () => {
    selectionSequence.current++
    setSelected(new Set())
    setSelecting(false)
  }
  useEffect(() => {
    clearSelection()
    loadedCount.current = PAGE_SIZE
    savedScroll.current = 0
    jumpTarget.current = null
    setJumpPending(false)
    setPageNumber(1)
    if (scroll.current) scroll.current.scrollTop = 0
  }, [key])
  const originKey = JSON.stringify(origin ?? null)
  useEffect(() => {
    setYear(null)
    setMonthState(null)
  }, [accountId, originKey])
  // Revision refreshes wait while the view is hidden (another tab, the player,
  // settings) and apply once it is visible again. Each refresh re-reads the
  // range already on screen (and, in paged mode, the current page) in place,
  // keeping the scroll position so background tasks such as metadata backfill
  // or collection never yank the list back to the top.
  const refreshToRevision = () => {
    appliedRevision.current = revision
    setQueryRevision(revision)
  }
  useEffect(() => {
    if (!visible) return
    if (selected.size) setPendingChanges(true)
    else {
      setPendingChanges(false)
      if (appliedRevision.current !== revision) refreshToRevision()
    }
    // A live selection keeps its visible list stable; the selection itself is an ID snapshot.
  }, [revision, accountId, visible])
  useEffect(() => {
    if (!selected.size && pendingChanges && visible) {
      setPendingChanges(false)
      if (appliedRevision.current !== revision) refreshToRevision()
    }
  }, [selected.size, pendingChanges, revision, visible])
  const pagedPage = paginated ? pageNumber : 0
  useEffect(() => {
    const seq = ++sequence.current
    appendLock.current = null
    setLoadingMore(false)
    setMoreError('')
    if (!accountId) {
      loadedAccount.current = null
      loadedKey.current = null
      setResult(null)
      setQuerying(false)
      setLoadError('')
      return
    }
    // Reloading the scope already on screen (a revision bump, or a retry after
    // a failed refresh) keeps the list visible and the controls usable.
    const refreshingInPlace = loadedKey.current === key && (!paginated || loadedPage.current === pageNumber)
    if (!refreshingInPlace) setQuerying(true)
    setLoadError('')
    const timer = setTimeout(
      () => {
        void (async () => {
          if (paginated) {
            const offset = (pageNumber - 1) * PAGE_SIZE
            const chunk = await call(window.mylike.invoke('query', { ...filter, limit: PAGE_SIZE, offset }))
            if (seq !== sequence.current || scope.current !== key) return
            if (!chunk.items.length && chunk.total) {
              const last = Math.max(1, Math.ceil(chunk.total / PAGE_SIZE))
              if (last !== pageNumber) {
                setPageNumber(last)
                return
              }
              throw new Error('列表已变化，请重新读取。')
            }
            loadedAccount.current = accountId
            loadedKey.current = key
            loadedPage.current = pageNumber
            setResult({
              key,
              revision: queryRevision,
              pageNumber,
              page: chunk,
              offset: offset + chunk.items.length
            })
            loadedCount.current = offset + chunk.items.length
            return
          }
          const jumping = jumpTarget.current
          const target = jumping ? jumping.offset : loadedCount.current
          const first = await call(window.mylike.invoke('query', { ...filter, limit: PAGE_SIZE, offset: 0 }))
          const items = [...first.items]
          let offset = first.items.length
          if (!offset && first.total) throw new Error('列表已变化，请重新读取。')
          while (offset < target && offset < first.total) {
            if (seq !== sequence.current || scope.current !== key) return
            const next = await call(window.mylike.invoke('query', { ...filter, limit: PAGE_SIZE, offset }))
            if (!next.items.length) throw new Error('列表已变化，请重新读取。')
            items.push(...next.items)
            offset += next.items.length
          }
          if (seq === sequence.current && scope.current === key) {
            const unique = [...new Map(items.map((work) => [work.id, work])).values()]
            loadedAccount.current = accountId
            loadedKey.current = key
            setResult({
              key,
              revision: queryRevision,
              pageNumber,
              page: { ...first, items: unique },
              offset
            })
            loadedCount.current = Math.max(PAGE_SIZE, offset)
            if (jumping) {
              jumpTarget.current = null
              setScrollRequest((old) => ({ id: (old?.id ?? 0) + 1, row: jumping.row }))
            }
          }
        })()
          .catch((e) => {
            if (seq === sequence.current && scope.current === key) {
              setLoadError(e.message)
              onError(e.message)
            }
          })
          .finally(() => {
            if (seq === sequence.current && scope.current === key) {
              setQuerying(false)
              setJumpPending(false)
            }
          })
      },
      paginated ? 0 : loadedAccount.current === accountId && !jumpTarget.current ? 150 : 0
    )
    return () => {
      clearTimeout(timer)
      sequence.current++
    }
  }, [key, queryRevision, retryToken, jumpToken, pagedPage])
  const loadMore = async (retry = false) => {
    if (
      paginated ||
      !visible ||
      !accountId ||
      !result ||
      result.key !== key ||
      result.revision !== queryRevision ||
      revision !== queryRevision ||
      !hasMore ||
      querying ||
      loadingMore ||
      appendLock.current ||
      result.offset !== loadedCount.current ||
      pendingChanges ||
      loadError ||
      (moreError && !retry)
    )
      return
    const seq = sequence.current,
      token = {}
    appendLock.current = token
    setLoadingMore(true)
    setMoreError('')
    try {
      const next = await call(
        window.mylike.invoke('query', { ...filter, limit: PAGE_SIZE, offset: result.offset })
      )
      if (seq !== sequence.current || scope.current !== key) return
      const existing = new Set(result.page.items.map((work) => work.id))
      const added = next.items.filter((work) => !existing.has(work.id))
      if (!added.length) throw new Error('列表已变化，请重新读取后继续浏览。')
      const offset = result.offset + next.items.length
      loadedCount.current = offset
      setResult({
        key,
        revision: queryRevision,
        pageNumber: result.pageNumber,
        page: { ...next, items: [...result.page.items, ...added] },
        offset
      })
    } catch (error) {
      if (seq === sequence.current && scope.current === key)
        setMoreError(error instanceof Error ? error.message : '加载失败，请重试。')
    } finally {
      if (appendLock.current === token && seq === sequence.current) {
        appendLock.current = null
        setLoadingMore(false)
      }
    }
  }
  const nextPage = useRef<() => void>(() => {})
  nextPage.current = () => void loadMore()
  useEffect(() => {
    if (
      !visible ||
      !hasMore ||
      querying ||
      loadingMore ||
      pendingChanges ||
      loadError ||
      moreError ||
      !scroll.current ||
      !sentinel.current
    )
      return
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) nextPage.current()
      },
      { root: scroll.current, rootMargin: '0px 0px 240px 0px' }
    )
    observer.observe(sentinel.current)
    return () => observer.disconnect()
  }, [visible, hasMore, querying, loadingMore, pendingChanges, loadError, moreError, page.items.length])
  const [columns, setColumns] = useState(4),
    [cardWidth, setCardWidth] = useState(180)
  useEffect(() => {
    if (!visible || !scroll.current) return
    const node = scroll.current
    const observer = new ResizeObserver(() => {
      const width = node.clientWidth - 48,
        count = Math.max(2, Math.floor((width + 18) / 195))
      setColumns(count)
      setCardWidth((width - (count - 1) * 18) / count)
    })
    observer.observe(node)
    node.scrollTop = savedScroll.current
    const remember = () => {
      savedScroll.current = node.scrollTop
    }
    node.addEventListener('scroll', remember, { passive: true })
    return () => {
      observer.disconnect()
      node.removeEventListener('scroll', remember)
    }
  }, [visible, page.items.length])
  const rowHeight = cardWidth * 1.25 + 82
  useEffect(() => {
    if (!visible || !scroll.current || paginated) return
    const node = scroll.current
    const update = () => {
      const index = Math.floor(node.scrollTop / rowHeight) * columns
      const number = Math.max(1, Math.min(pageCount, Math.floor(index / PAGE_SIZE) + 1))
      setPageNumber((old) => (old === number ? old : number))
    }
    update()
    node.addEventListener('scroll', update, { passive: true })
    return () => node.removeEventListener('scroll', update)
  }, [visible, columns, rowHeight, pageCount, page.items.length, paginated])
  const selectAll = async () => {
    if (!accountId) return
    const seq = ++selectionSequence.current,
      requestScope = key
    const ids = await call(window.mylike.invoke('matchingIds', filter))
    if (seq === selectionSequence.current && scope.current === requestScope) {
      setSelected(new Set(ids))
      setSelecting(true)
    }
  }
  const toggle = (id: string) => {
    selectionSequence.current++
    setSelected((old) => {
      const next = new Set(old)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const goToPage = (target: number) => {
    if (!accountId || querying || jumpPending || !result || result.key !== key || !result.page.total) return
    const pages = Math.max(1, Math.ceil(result.page.total / PAGE_SIZE))
    const number = Math.max(1, Math.min(Math.trunc(target), pages))
    if (!Number.isFinite(number)) return
    if (paginated) {
      if (number === pageNumber) return
      savedScroll.current = 0
      if (scroll.current) scroll.current.scrollTo({ top: 0, behavior: 'smooth' })
      setPageNumber(number)
      return
    }
    setPageNumber(number)
    const row = Math.floor(((number - 1) * PAGE_SIZE) / columns)
    if (number * PAGE_SIZE <= loadedCount.current) {
      setScrollRequest((old) => ({ id: (old?.id ?? 0) + 1, row }))
      return
    }
    jumpTarget.current = { offset: number * PAGE_SIZE, row }
    setJumpPending(true)
    setJumpToken((n) => n + 1)
  }
  return {
    search,
    setSearch,
    type,
    setType,
    durationFilterEnabled,
    setDurationFilterEnabled,
    durationThresholdMinutes,
    setDurationThresholdMinutes,
    year,
    setYear,
    month,
    setMonth,
    sort,
    setSort,
    direction,
    directions,
    toggleSortDirection,
    page,
    paginated,
    /** The data revision this view last refreshed to, for scope-level probes. */
    dataRevision: queryRevision,
    querying,
    loadError,
    retry: () => setRetryToken((n) => n + 1),
    resetFilters: () => {
      setSearch('')
      setType('all')
      setDurationFilterEnabled(false)
      setYear(null)
      setMonthState(null)
      updateLibrarySortPreference(sortScope, () => defaultLibrarySortPreference())
    },
    filter,
    jumpPending,
    goToPage,
    pageNumber,
    pageCount,
    scrollRequest,
    scroll,
    columns,
    rowHeight,
    sentinel,
    hasMore,
    loadingMore,
    moreError,
    retryMore: () => void loadMore(true),
    pendingChanges,
    selection: {
      enabled: selecting,
      enable: () => setSelecting(true),
      ids: selected,
      all: selectAll,
      toggle,
      clear: clearSelection
    }
  }
}
export type Library = ReturnType<typeof useLibrary>
