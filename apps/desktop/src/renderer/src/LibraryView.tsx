import { useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import {
  ArrowRight,
  ArrowDownToLine,
  Download,
  Heart,
  ImageIcon,
  LoaderCircle,
  LogIn,
  Play,
  Plus,
  X,
  CheckSquare,
  Trash2,
  Shuffle,
  FileText,
  FolderHeart,
  FolderInput
} from 'lucide-react'
import {
  MAX_BATCH_SIZE,
  type Account,
  type Filter,
  type QueueMode,
  type Work,
  type QueueState
} from '../../shared/contracts'
import type { Library } from './useLibrary'
import { call } from './api'
import { Select } from './Select'
import { VideoDurationFilter } from './VideoDurationFilter'
import { AuthorName } from './AuthorName'
import { CoverImage } from './CoverImage'
import { TextBookCover } from './TextBookCover'

const sortOptions = [
  { value: 'published', text: '按发布时间' },
  { value: 'liked', text: '按点赞时间' },
  { value: 'digg', text: '按点赞量' },
  { value: 'duration', text: '按时长' },
  { value: 'name', text: '按名称' }
] as const

export function LibrarySortSelect({
  sort,
  directions,
  onChange,
  onToggleDirection,
  visibleSorts
}: {
  sort: Filter['sort']
  directions: Record<Filter['sort'], Filter['direction']>
  onChange: (sort: Filter['sort']) => void
  onToggleDirection: (sort: Filter['sort']) => void
  /** Restricts which sort options are offered; omitted means all options. */
  visibleSorts?: readonly Filter['sort'][]
}) {
  const pick = (value: string) =>
    onChange(value === 'liked' || value === 'digg' || value === 'duration' || value === 'name' ? value : 'published')
  const visible = visibleSorts
    ? sortOptions.filter((option) => visibleSorts.includes(option.value))
    : sortOptions
  return (
    <Select
      label="排序方式"
      value={sort}
      options={visible.map(({ value, text }) => {
        const direction = directions[value]
        const arrow = direction === 'asc' ? '↑' : '↓'
        return {
          value,
          label: `${text} ${arrow}`,
          displayLabel: (
            <span className="sort-option-display">
              <span>{text}</span>
              <button
                type="button"
                className={`sort-direction${sort === value ? ' is-current' : ''}`}
                aria-label={`${text}当前${direction === 'asc' ? '升序' : '降序'}，点击切换`}
                title={direction === 'asc' ? '当前升序，点击切换为降序' : '当前降序，点击切换为升序'}
                onClick={(event) => {
                  event.stopPropagation()
                  onToggleDirection(value)
                }}
              >
                {arrow}
              </button>
            </span>
          )
        }
      })}
      onChange={pick}
      onReselect={pick}
    />
  )
}

type Props = {
  readOnly?: boolean
  library: Library
  account: Account | undefined
  busy: boolean
  mutationBusy: boolean
  collection: { start: () => void; running: boolean; busy: boolean }
  play: (work: Work) => void
  login: () => void
  setAdding: Dispatch<SetStateAction<boolean>>
  selectAll: () => void
  downloadSelected: () => void
  downloadFolder?: { run: () => void; disabled: boolean; hint: string }
  remove: () => void
  unlike: () => void
  folderId?: string | null
  removeFromFolder?: () => void
  moveToFolder?: () => void
  addToFavorites?: () => void
  copyAuthor: (author: string) => void
  openAuthor: (
    authorId: string | null,
    author: string,
    workId: string,
    accountId: string | null,
    authorUrl?: string | null
  ) => void
  /** Pressing the already selected “文字” again: show Folio's 3D shelf instead. */
  onOpenShelf?: () => void
  playRange: (mode: QueueMode) => void
  resume: QueueState | null
  continuePlayback: () => void
  dismissPlayback: () => void
}
export function LibraryView({
  library,
  readOnly = false,
  account,
  busy,
  mutationBusy,
  collection,
  play,
  login,
  setAdding,
  selectAll,
  downloadSelected,
  downloadFolder,
  remove,
  unlike,
  folderId,
  removeFromFolder,
  moveToFolder,
  addToFavorites,
  copyAuthor,
  openAuthor,
  onOpenShelf,
  playRange,
  resume,
  continuePlayback,
  dismissPlayback
}: Props) {
  const {
    search,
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
    directions,
    toggleSortDirection,
    page,
    querying,
    scroll,
    columns,
    rowHeight,
    selection,
    pendingChanges
  } = library
  // The list only offers the format filters its scope actually holds; a list with a
  // single format shows just that one format block.
  const scopeFilter = library.filter
  const scopeKey = JSON.stringify([
    scopeFilter.accountId,
    scopeFilter.source,
    scopeFilter.folderId,
    scopeFilter.folderIds,
    scopeFilter.excludeFolderIds,
    scopeFilter.intersectFolderIds,
    scopeFilter.searchIncludesExcludedFolders
  ])
  const scopeRef = useRef(scopeFilter)
  scopeRef.current = scopeFilter
  const [kinds, setKinds] = useState<Record<'video' | 'gallery' | 'text', boolean> | null>(null)
  useEffect(() => {
    if (!scopeRef.current.accountId) {
      setKinds(null)
      return
    }
    let current = true
    const exists = (mediaType: 'video' | 'gallery' | 'text') =>
      call(
        window.mylike.invoke('query', {
          ...scopeRef.current,
          search: '',
          mediaType,
          durationGreaterThanMs: null,
          year: null,
          month: null,
          sort: 'published',
          direction: 'desc',
          limit: 1,
          offset: 0
        })
      ).then((result) => result.total > 0)
    void Promise.all([exists('video'), exists('gallery'), exists('text')]).then(
      ([video, gallery, text]) => {
        if (current) setKinds({ video, gallery, text })
      },
      () => {
        // If the check fails, keep offering every filter rather than hiding one that works.
        if (current) setKinds({ video: true, gallery: true, text: true })
      }
    )
    return () => {
      current = false
    }
  }, [scopeKey, library.dataRevision])
  useEffect(() => {
    if (!kinds) return
    if (type !== 'all' && !kinds[type]) setType('all')
  }, [kinds, type, setType])
  const kindLabels: Record<'video' | 'gallery' | 'text', string> = {
    video: '视频',
    gallery: '图集',
    text: '文字'
  }
  const presentKinds = kinds ? (['video', 'gallery', 'text'] as const).filter((kind) => kinds[kind]) : null
  const singleKind = presentKinds && presentKinds.length === 1 ? presentKinds[0] : null
  const filterValues: ('all' | 'video' | 'gallery' | 'text')[] = singleKind
    ? [singleKind]
    : presentKinds
      ? ['all', ...presentKinds]
      : ['all', 'video', 'gallery', 'text']
  const virtual = useVirtualizer({
    count: Math.ceil(page.items.length / columns),
    getScrollElement: () => scroll.current,
    estimateSize: () => rowHeight,
    overscan: 2
  })
  useEffect(() => {
    virtual.measure()
  }, [rowHeight, columns, virtual])
  useEffect(() => {
    const request = library.scrollRequest
    if (!request) return
    const node = scroll.current
    if (!node) return
    const frame = requestAnimationFrame(() => {
      if (request.row === null) {
        node.scrollTop = node.scrollHeight
        return
      }
      const lastRow = Math.max(0, Math.ceil(page.items.length / columns) - 1)
      node.scrollTop = Math.min(request.row, lastRow) * rowHeight
    })
    return () => cancelAnimationFrame(frame)
  }, [library.scrollRequest])
  const filtered = !!(search || type !== 'all' || durationFilterEnabled || year || month)
  const connected = !!account?.lastVerifiedAt
  const pageItems = buildPageItems(library.pageNumber, library.pageCount)
  const lastGapIndex = pageItems.lastIndexOf('gap')
  const renderPageJump = (withLabel: boolean) => {
    const field = (placeholder: string) => (
      <input
        key={`${JSON.stringify(library.filter)}-${library.pageNumber}`}
        name="page"
        aria-label="跳转到页码"
        title="输入页码后回车跳转"
        placeholder={placeholder || undefined}
        type="number"
        min={1}
        max={library.pageCount}
        disabled={querying || library.jumpPending}
        onInput={({ currentTarget: input }) => {
          const value = input.valueAsNumber
          if (Number.isFinite(value) && (value < 1 || value > library.pageCount)) {
            input.value = String(Math.max(1, Math.min(value, library.pageCount)))
          }
        }}
      />
    )
    return (
      <form
        key="page-jump"
        className="library-page-jump"
        noValidate
        onSubmit={(event) => {
          event.preventDefault()
          const input = event.currentTarget.elements.namedItem('page')
          if (!(input instanceof HTMLInputElement)) return
          const value = input.valueAsNumber
          if (!Number.isFinite(value)) return
          const number = Math.max(1, Math.min(Math.trunc(value), library.pageCount))
          input.value = ''
          library.goToPage(number)
        }}
      >
        {withLabel ? (
          <label>
            跳至
            {field('')}页
          </label>
        ) : (
          field('跳至')
        )}
      </form>
    )
  }
  return (
    <>
      {resume && (
        <div className="resume-banner">
          <span>
            上次看到：{resume.work.title || '未命名作品'}
            <small>
              第 {resume.index + 1} / {resume.total} 条 · {Math.floor(resume.position.seconds)} 秒
            </small>
          </span>
          <button disabled={busy} onClick={continuePlayback}>
            <Play size={14} />
            继续回看
          </button>
          <button disabled={busy} aria-label="不再提示上次播放" onClick={dismissPlayback}>
            <X size={14} />
          </button>
        </div>
      )}
      <div className="filter-bar">
        <div className="segmented">
          {filterValues.map((value) => {
            const selected = singleKind ? value === singleKind : type === value
            return (
              <button
                key={value}
                aria-pressed={selected}
                className={selected ? 'selected' : ''}
                title={value === 'text' && type === 'text' && onOpenShelf ? '再点一次展开书架' : undefined}
                onClick={() => {
                  if (value === 'text' && type === 'text' && onOpenShelf) onOpenShelf()
                  else setType(value)
                }}
              >
                {value === 'all' ? '全部内容' : kindLabels[value]}
              </button>
            )
          })}
        </div>
        <div className="range-play-actions">
          {downloadFolder && (
            <button
              disabled={downloadFolder.disabled}
              onClick={downloadFolder.run}
              title={downloadFolder.hint}
            >
              <Download size={14} />
              下载此收藏夹
            </button>
          )}
          <button disabled={!page.total || querying || busy} onClick={() => playRange('sequence')}>
            <Play size={14} />
            {selection.ids.size ? '播放所选' : '顺序播放'}
          </button>
          <button disabled={!page.total || querying || busy} onClick={() => playRange('shuffle')}>
            <Shuffle size={14} />
            {selection.ids.size ? '洗牌所选' : '洗牌播放'}
          </button>
        </div>
        <VideoDurationFilter
          enabled={durationFilterEnabled}
          thresholdMinutes={durationThresholdMinutes}
          onEnabledChange={setDurationFilterEnabled}
          onThresholdChange={setDurationThresholdMinutes}
        />
        <Select
          label="年份筛选"
          disabled={sort === 'liked'}
          value={String(year ?? '')}
          options={[
            { value: '', label: '全部年份' },
            ...page.years.map((y) => ({ value: String(y), label: `${y} 年` }))
          ]}
          onChange={(value) => setYear(value ? Number(value) : null)}
        />
        <Select
          label="月份筛选"
          disabled={sort === 'liked'}
          value={String(month ?? '')}
          options={[
            { value: '', label: '全部月份' },
            ...Array.from({ length: 12 }, (_, i) => ({ value: String(i + 1), label: `${i + 1} 月` }))
          ]}
          onChange={(value) => setMonth(value ? Number(value) : null)}
          onReselect={(value) => setMonth(value ? Number(value) : null)}
        />
        <LibrarySortSelect
          sort={sort}
          directions={directions}
          onChange={setSort}
          onToggleDirection={toggleSortDirection}
          visibleSorts={['published', 'liked', 'digg', 'duration']}
        />
      </div>
      <div className="list-caption">
        <span>
          {querying
            ? '正在查询…'
            : library.loadError && !page.items.length
              ? '读取失败'
              : `${page.total} 条内容`}
        </span>
        <div className="list-actions">
          <button
            disabled={!page.total || busy}
            onClick={selection.enabled ? selection.clear : selection.enable}
          >
            <CheckSquare size={15} />
            {selection.enabled ? '退出选择' : '批量选择'}
          </button>
        </div>
      </div>
      {selection.enabled && (
        <div className="batch-bar" aria-label="批量操作">
          <strong aria-live="polite">已选 {selection.ids.size} 条</strong>
          <button
            disabled={!selection.ids.size || selection.ids.size > MAX_BATCH_SIZE || busy || querying}
            onClick={downloadSelected}
            title="视频保存为 MP4，图集保存原图，文字作品导出为 PDF"
          >
            <Download size={14} />
            导出所选内容
          </button>
          <button disabled={busy || querying} onClick={selectAll}>
            {page.total > MAX_BATCH_SIZE ? `选择前 ${MAX_BATCH_SIZE} 条` : '选择全部筛选结果'}
          </button>
          <button disabled={!selection.ids.size || busy} onClick={selection.clear}>
            清空选择
          </button>
          {!readOnly && (
            <button disabled={!selection.ids.size || mutationBusy} onClick={remove}>
              <Trash2 size={14} />
              删除本地条目
            </button>
          )}
          {!readOnly && addToFavorites && (
            <button
              disabled={!selection.ids.size || selection.ids.size > MAX_BATCH_SIZE || mutationBusy}
              onClick={addToFavorites}
              title="把所选喜欢作品加入一个或多个收藏夹"
            >
              <FolderHeart size={14} />
              添加到收藏夹
            </button>
          )}
          {readOnly && folderId && removeFromFolder && (
            <button
              disabled={!selection.ids.size || selection.ids.size > MAX_BATCH_SIZE || mutationBusy}
              onClick={removeFromFolder}
              title="从当前筛选的收藏夹中移出所选作品，保留默认收藏"
            >
              从收藏夹中移除
            </button>
          )}
          {readOnly && folderId && moveToFolder && (
            <button
              disabled={!selection.ids.size || selection.ids.size > MAX_BATCH_SIZE || mutationBusy}
              onClick={moveToFolder}
              title="从当前收藏夹移出所选作品，并加入另一个收藏夹"
            >
              <FolderInput size={14} />
              移动到其他收藏夹
            </button>
          )}
          {pendingChanges && <span>内容有更新，清空选择后刷新。</span>}
          <button
            className="danger-button"
            disabled={!selection.ids.size || selection.ids.size > MAX_BATCH_SIZE || mutationBusy}
            onClick={unlike}
          >
            {readOnly ? '取消抖音收藏' : '取消抖音点赞'}
          </button>
          {selection.ids.size > MAX_BATCH_SIZE && <span>一次最多 {MAX_BATCH_SIZE} 条，请缩小选择范围。</span>}
        </div>
      )}
      <div className="library-scroll" ref={scroll}>
        {library.loadError && !page.items.length ? (
          <div className="empty-state">
            <h2>内容读取失败</h2>
            <p>{library.loadError}</p>
            <button onClick={library.retry}>重新读取</button>
          </div>
        ) : querying && !page.items.length ? (
          <div className="empty-state">
            <h2>正在查询…</h2>
          </div>
        ) : !page.items.length ? (
          <div className="empty-state">
            {collection.running && !filtered ? (
              <LoaderCircle className="empty-icon spin" size={32} strokeWidth={1.5} />
            ) : (
              <Heart className="empty-icon" size={32} strokeWidth={1.5} />
            )}
            <h2>
              {filtered
                ? '没有匹配内容'
                : collection.running
                  ? '正在收录内容'
                  : connected
                    ? readOnly
                      ? '开始收录收藏'
                      : '开始收录喜欢'
                    : account
                      ? '暂无内容'
                      : '添加账号'}
            </h2>
            <p>
              {account
                ? filtered
                  ? '试试其他关键词或筛选条件。'
                  : collection.running
                    ? '作品将陆续出现在这里，采集途中也可以观看已收录的视频。'
                    : connected
                      ? `${readOnly ? '点击“向下采集”，收录收藏作品和收藏夹。' : '点击上方“向下采集”，收录喜欢的作品。'}\n采集途中也可以观看已收录的视频。`
                      : '登录抖音后开始采集。'
                : '添加抖音账号后开始采集。'}
            </p>
            {(!collection.running || filtered) && (
              <button
                className="primary"
                disabled={filtered ? busy : busy || collection.busy}
                onClick={() =>
                  filtered
                    ? library.resetFilters()
                    : connected
                      ? collection.start()
                      : account
                        ? login()
                        : setAdding(true)
                }
              >
                {filtered ? (
                  <X size={17} />
                ) : connected ? (
                  <ArrowDownToLine size={17} />
                ) : account ? (
                  <LogIn size={17} />
                ) : (
                  <Plus size={17} />
                )}
                {filtered
                  ? '清空筛选'
                  : connected
                    ? readOnly
                      ? '开始同步'
                      : '开始采集'
                    : account
                      ? '打开抖音登录'
                      : '添加抖音账号'}
                <ArrowRight size={16} />
              </button>
            )}
          </div>
        ) : (
          <>
            {library.loadError && (
              <div className="library-load-error" role="alert">
                <span>列表刷新失败：{library.loadError}</span>
                <button onClick={library.retry}>重新读取</button>
              </div>
            )}
            <div
              className={`virtual-grid ${library.paginated && querying ? 'is-page-loading' : ''}`}
              style={{ height: virtual.getTotalSize() }}
            >
              {virtual.getVirtualItems().map((row) => (
                <div
                  className="grid-row"
                  key={`${row.index}-${columns}`}
                  style={{
                    transform: `translateY(${row.start}px)`,
                    gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`
                  }}
                >
                  {page.items.slice(row.index * columns, (row.index + 1) * columns).map((work) => (
                    <div
                      key={work.id}
                      className={`work-item ${selection.ids.has(work.id) ? 'is-selected' : ''}`}
                    >
                      <button
                        className="work-card"
                        disabled={busy || (querying && selection.enabled)}
                        onClick={() => (selection.enabled ? selection.toggle(work.id) : play(work))}
                        title={work.title}
                      >
                        <div className="cover">
                          <CoverImage
                            url={work.coverUrl}
                            size={36}
                            fallback={
                              work.mediaType === 'text' ? (
                                <TextBookCover title={work.title} author={work.author} />
                              ) : null
                            }
                          />
                          <span className="type-badge">
                            {work.mediaType === 'text' ? (
                              <FileText size={12} />
                            ) : work.mediaType === 'gallery' ? (
                              <ImageIcon size={12} />
                            ) : (
                              <Play size={11} fill="currentColor" />
                            )}
                            {work.isLive
                              ? '实况'
                              : work.mediaType === 'text'
                                ? '文字'
                                : work.mediaType === 'gallery'
                                  ? '图集'
                                  : '视频'}
                          </span>
                          <span className="play-hover">
                            <Play size={24} fill="currentColor" />
                          </span>
                        </div>
                        <h3>{work.title || '未命名作品'}</h3>
                        <p>
                          <AuthorName
                            author={work.author}
                            authorId={work.authorId ?? null}
                            authorUrl={work.authorUrl ?? null}
                            workId={work.id}
                            accountId={account?.id ?? null}
                            openAuthor={openAuthor}
                            copyAuthor={copyAuthor}
                          />
                          <time>
                            {work.publishedAt
                              ? new Date(work.publishedAt * 1000).toLocaleDateString('zh-CN')
                              : ''}
                          </time>
                        </p>
                      </button>
                      {selection.enabled && (
                        <input
                          className="work-select"
                          type="checkbox"
                          aria-label={`选择 ${work.title || work.id}`}
                          checked={selection.ids.has(work.id)}
                          disabled={busy}
                          onChange={() => selection.toggle(work.id)}
                        />
                      )}
                    </div>
                  ))}
                </div>
              ))}
            </div>
            {!library.paginated && (
              <div className="library-load-status" ref={library.sentinel} aria-live="polite">
                {library.moreError ? (
                  <div className="library-load-error" role="alert">
                    <span>加载失败：{library.moreError}</span>
                    <button onClick={library.retryMore}>重试加载</button>
                    <button onClick={library.retry}>刷新列表</button>
                  </div>
                ) : library.loadingMore ? (
                  '正在加载…'
                ) : library.hasMore ? (
                  pendingChanges ? (
                    '内容有更新，清空选择后继续加载。'
                  ) : null
                ) : (
                  '已显示全部内容'
                )}
              </div>
            )}
          </>
        )}
      </div>
      {page.total > 0 && sort !== 'published' && (
        <nav className="library-pagination" aria-label="内容分页">
          <div className="library-page-numbers">
            {pageItems.map((item, index) =>
              item === 'gap' ? (
                index === lastGapIndex ? (
                  renderPageJump(false)
                ) : (
                  <span key={`gap-${index}`} className="library-page-gap" aria-hidden="true">
                    …
                  </span>
                )
              ) : (
                <button
                  key={item}
                  type="button"
                  aria-current={item === library.pageNumber ? 'page' : undefined}
                  disabled={item === library.pageNumber || querying || library.jumpPending}
                  onClick={() => library.goToPage(item)}
                >
                  {item}
                </button>
              )
            )}
          </div>
          {lastGapIndex === -1 && renderPageJump(true)}
          {library.jumpPending && <span role="status">正在跳转…</span>}
        </nav>
      )}
    </>
  )
}

type PageItem = number | 'gap'

function buildPageItems(current: number, total: number): PageItem[] {
  if (total <= 13) return Array.from({ length: total }, (_, index) => index + 1)
  const pages = new Set<number>([1, total])
  for (let page = current - 4; page <= current + 4; page += 1) pages.add(page)
  const sorted = [...pages].filter((page) => page >= 1 && page <= total).sort((a, b) => a - b)
  const items: PageItem[] = []
  let previous = 0
  for (const page of sorted) {
    if (page - previous > 1) items.push('gap')
    items.push(page)
    previous = page
  }
  return items
}
