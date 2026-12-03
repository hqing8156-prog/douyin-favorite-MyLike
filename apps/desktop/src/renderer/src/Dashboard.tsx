import { useEffect, useLayoutEffect, useRef, useState, type UIEvent } from 'react'
import {
  ArrowLeft,
  ArrowRight,
  Film,
  Heart,
  ImageIcon,
  Database,
  Play,
  Plus,
  Shuffle,
  CalendarDays,
  TrendingUp,
  FileText,
  UsersRound,
  RefreshCw
} from 'lucide-react'
import type { Account, LibraryOverview, Snapshot, Work } from '../../shared/contracts'
import './dashboard.css'
import './dashboard-extra.css'
import { formatBytes as size } from './format'
import { cachedCoverUrl } from './CoverImage'
import { BrandMark } from './BrandMark'
import { call } from './api'

type Props = {
  account: Account | undefined
  snapshot: Snapshot | null
  overview: { data: LibraryOverview | null; error: string; loading: boolean; retry: () => void }
  busy: boolean
  browse: () => void
  add: () => void
  play: (work?: Work) => void
  resume: () => void
  searchAuthor: (author: string) => void
  /** Opens the likes list filtered to a publication year, optionally a month. */
  openPeriod: (year: number, month: number | null) => void
}
const number = (value: number | undefined) => (value === undefined ? '—' : value.toLocaleString('zh-CN'))

/**
 * 仪表盘在切换 tab 时会整体卸载，组件内的 ref 留不住滚动位置，
 * 所以把位置记在模块级。作者列表按“第一条可见作者”锚定，
 * 回来后即使后台重新统计改变了行高或顺序，也能落回原来那几条。
 */
const scrollMemory = {
  page: 0,
  authors: 0,
  anchor: null as string | null,
  anchorDelta: 0
}

export function Dashboard({
  account,
  snapshot,
  overview,
  busy,
  browse,
  add,
  play,
  resume,
  searchAuthor,
  openPeriod
}: Props) {
  const data = overview.data
  const playback = snapshot?.playback && !snapshot.playback.completed ? snapshot.playback : null
  const pageRef = useRef<HTMLDivElement>(null)
  const authorsRef = useRef<HTMLDivElement>(null)
  const authorsRestored = useRef(false)

  useLayoutEffect(() => {
    if (pageRef.current) pageRef.current.scrollTop = scrollMemory.page
  }, [])

  useLayoutEffect(() => {
    const list = authorsRef.current
    if (authorsRestored.current || !list || !list.childElementCount) return
    authorsRestored.current = true
    if (scrollMemory.anchor) {
      const row = Array.from(list.children).find(
        (child) => (child as HTMLElement).dataset.authorId === scrollMemory.anchor
      ) as HTMLElement | undefined
      if (row) {
        list.scrollTop = row.offsetTop + scrollMemory.anchorDelta
        return
      }
    }
    list.scrollTop = scrollMemory.authors
  }, [data])

  /**
   * 左键点年份柱跳到喜欢列表并按年筛选；右键则原地切换到该年的月份分布。
   * 月份数据按需向后端请求，不阻塞仪表盘首次加载；月份柱左右键都在喜欢列表中筛选年月。
   */
  const accountId = account?.id ?? null
  const [selectedYear, setSelectedYear] = useState<number | null>(null)
  const [months, setMonths] = useState<{
    year: number
    items: { month: number; count: number }[]
  } | null>(null)
  const [monthsLoading, setMonthsLoading] = useState(false)
  const [monthsError, setMonthsError] = useState('')
  const [monthsRetry, setMonthsRetry] = useState(0)

  useEffect(() => {
    setSelectedYear(null)
  }, [accountId])

  // `data` 变化代表重新统计或收录更新，月份分布需要跟着刷新。
  useEffect(() => {
    if (selectedYear === null || !accountId) {
      setMonths(null)
      setMonthsError('')
      setMonthsLoading(false)
      return
    }
    let current = true
    setMonthsLoading(true)
    setMonthsError('')
    void call(window.mylike.invoke('libraryOverview', { accountId, year: selectedYear }))
      .then((next) => {
        if (current) setMonths({ year: selectedYear, items: next.months ?? [] })
      })
      .catch((error) => {
        if (current) {
          setMonths(null)
          setMonthsError(error instanceof Error ? error.message : '月份数据读取失败')
        }
      })
      .finally(() => {
        if (current) setMonthsLoading(false)
      })
    return () => {
      current = false
    }
  }, [selectedYear, accountId, monthsRetry, data])

  const rememberPage = (event: UIEvent<HTMLDivElement>) => {
    scrollMemory.page = event.currentTarget.scrollTop
  }

  const rememberAuthors = (event: UIEvent<HTMLDivElement>) => {
    const node = event.currentTarget
    scrollMemory.authors = node.scrollTop
    let anchor: HTMLElement | undefined
    for (const child of Array.from(node.children) as HTMLElement[]) {
      if (child.offsetTop > node.scrollTop + 1) break
      anchor = child
    }
    scrollMemory.anchor = anchor?.dataset.authorId ?? null
    scrollMemory.anchorDelta = anchor ? node.scrollTop - anchor.offsetTop : 0
  }

  const currentMonths = months?.year === selectedYear ? months.items : []
  const monthCount = (month: number) => currentMonths.find((item) => item.month === month)?.count ?? 0
  const maxMonthCount = Math.max(1, ...currentMonths.map((item) => item.count))

  if (!account)
    return (
      <div className="dashboard-scroll">
        <section className="dashboard-welcome">
          <div className="welcome-mark">
            <Heart size={30} fill="currentColor" />
          </div>
          <h2>开始整理你的喜欢</h2>
          <p>连接抖音账号，收录后随时回看。</p>
          <button className="primary" onClick={add}>
            <Plus size={16} />
            添加账号
          </button>
        </section>
      </div>
    )
  return (
    <div
      className="dashboard-scroll"
      role="region"
      aria-label="仪表盘内容"
      ref={pageRef}
      onScroll={rememberPage}
    >
      <section className="dashboard-hero">
        <div>
          <span className="dashboard-eyebrow">YOUR PERSONAL COLLECTION</span>
          <h2>你好，{account.name}</h2>
          <p>喜欢与收藏，都在这里。</p>
        </div>
        <div className="dashboard-hero-date">
          <CalendarDays size={14} />
          <span>
            {new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric', weekday: 'long' })}
          </span>
        </div>
        <div className="dashboard-hero-art" aria-hidden="true">
          <i />
          <i />
          <BrandMark size={106} />
        </div>
      </section>
      {overview.error && (
        <div className="overview-error" role="alert">
          <span>概览读取失败：{overview.error}</span>
          <button onClick={overview.retry}>重新读取</button>
        </div>
      )}
      <section className="dashboard-metrics" aria-label="内容与数据统计">
        {[
          { label: '本地内容', value: data?.total, icon: Heart },
          { label: '视频', value: data?.videos, icon: Film },
          { label: '图集', value: data?.galleries, icon: ImageIcon },
          {
            label: '数据占用',
            value: data ? size(data.metadataBytes) : '—',
            icon: Database,
            title: '本机全部账号的元数据数据库及日志，不含媒体缓存和备份'
          }
        ].map((item) => (
          <div
            className="overview-metric"
            role="group"
            aria-label={item.label}
            key={item.label}
            title={'title' in item ? item.title : undefined}
          >
            <span>
              <item.icon size={16} />
              {item.label}
            </span>
            <strong>{typeof item.value === 'string' ? item.value : number(item.value)}</strong>
          </div>
        ))}
      </section>
      <div className="dashboard-middle">
        <section className="dashboard-play-card">
          <div className="dashboard-section-title">
            <Play size={15} />
            <h2>{playback ? '继续回看' : '开始回看'}</h2>
          </div>
          {playback ? (
            <div className="dashboard-resume">
              <div className="resume-cover">
                {playback.work.coverUrl ? (
                  <img src={cachedCoverUrl(playback.work.coverUrl)} alt="" />
                ) : (
                  <Play size={26} />
                )}
              </div>
              <div>
                <h3>{playback.work.title || '未命名作品'}</h3>
                <p>@{playback.work.author || '未知作者'}</p>
                <span>
                  第 {playback.index + 1} / {number(playback.total)} 条
                </span>
              </div>
            </div>
          ) : (
            <div className="dashboard-play-empty">
              <div className="play-orbit">
                <Shuffle size={27} />
              </div>
              <h3>{data?.total ? '从喜欢的内容开始' : '内容库还没有作品'}</h3>
              <p>{data?.total ? '洗牌回看，或进入内容库挑选。' : '到“喜欢的内容”采集作品。'}</p>
            </div>
          )}
          <div className="dashboard-play-actions">
            {playback && (
              <button className="primary" disabled={busy} onClick={resume}>
                <Play size={15} />
                继续播放
              </button>
            )}
            <button
              className={playback ? '' : 'primary'}
              disabled={busy || !data?.total}
              onClick={() => play()}
            >
              <Shuffle size={15} />
              洗牌回看
            </button>
            <button className="text-action" onClick={browse}>
              浏览内容
              <ArrowRight size={15} />
            </button>
          </div>
        </section>
        <section className="dashboard-chart-card" aria-label="作品年份分布">
          <div className="dashboard-section-title">
            <TrendingUp size={16} />
            <h2>收录足迹</h2>
            <span>{selectedYear === null ? '按作品发布年份' : `${selectedYear} 年 · 按发布月份`}</span>
            {selectedYear !== null && (
              <button className="text-action" onClick={() => setSelectedYear(null)}>
                <ArrowLeft size={13} />
                返回年份
              </button>
            )}
          </div>
          {data ? (
            selectedYear === null ? (
              <div
                className="collection-chart"
                role="group"
                aria-label={
                  data.years.length
                    ? data.years.map((item) => `${item.year ?? '未知年份'}：${item.count} 条`).join('，')
                    : '暂无收录作品'
                }
              >
                {data.years.map((item) => {
                  const year = item.year
                  return (
                    <div
                      className={`chart-column${year === null ? '' : ' is-drillable'}`}
                      key={year ?? 'unknown'}
                      tabIndex={year === null ? undefined : 0}
                      role={year === null ? undefined : 'button'}
                      aria-label={
                        year === null
                          ? undefined
                          : `${year} 年，${item.count} 条。左键在喜欢中筛选，右键查看各月收录`
                      }
                      title={
                        year === null
                          ? `未知年份 · ${item.count} 条`
                          : `左键：在喜欢中筛选 ${year} 年；右键：查看 ${year} 年各月收录`
                      }
                      onClick={year === null ? undefined : () => openPeriod(year, null)}
                      onContextMenu={
                        year === null
                          ? undefined
                          : (event) => {
                              event.preventDefault()
                              setSelectedYear(year)
                            }
                      }
                      onKeyDown={
                        year === null
                          ? undefined
                          : (event) => {
                              if (event.key === 'ContextMenu' || (event.key === 'Enter' && event.shiftKey)) {
                                event.preventDefault()
                                setSelectedYear(year)
                              } else if (event.key === 'Enter' || event.key === ' ') {
                                event.preventDefault()
                                openPeriod(year, null)
                              }
                            }
                      }
                    >
                      <strong>{number(item.count)}</strong>
                      <div>
                        <i
                          style={{
                            height: `${Math.max(4, (100 * item.count) / Math.max(1, ...data.years.map((v) => v.count)))}%`
                          }}
                        />
                      </div>
                      <span>{year ?? '未知'}</span>
                    </div>
                  )
                })}
                {!data.years.length && <div className="recent-empty">暂无收录作品</div>}
              </div>
            ) : monthsError ? (
              <div className="recent-empty" role="alert">
                月份数据读取失败：{monthsError}
                <button className="text-action" onClick={() => setMonthsRetry((value) => value + 1)}>
                  重试
                </button>
              </div>
            ) : monthsLoading && months?.year !== selectedYear ? (
              <div className="recent-empty">正在读取 {selectedYear} 年各月收录…</div>
            ) : (
              <div
                className="collection-chart is-monthly"
                role="group"
                aria-label={Array.from(
                  { length: 12 },
                  (_, index) => `${index + 1} 月：${monthCount(index + 1)} 条`
                ).join('，')}
              >
                {Array.from({ length: 12 }, (_, index) => {
                  const month = index + 1
                  const count = monthCount(month)
                  return (
                    <div
                      className="chart-column is-navigable"
                      key={month}
                      tabIndex={0}
                      role="button"
                      aria-label={`${selectedYear} 年 ${month} 月，${count} 条。左键或右键在喜欢中筛选`}
                      title={`${selectedYear} 年 ${month} 月 · ${count} 条；左键或右键：在喜欢中筛选 ${selectedYear} 年 ${month} 月`}
                      onClick={() => openPeriod(selectedYear, month)}
                      onContextMenu={(event) => {
                        event.preventDefault()
                        openPeriod(selectedYear, month)
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === ' ' || event.key === 'ContextMenu') {
                          event.preventDefault()
                          openPeriod(selectedYear, month)
                        }
                      }}
                    >
                      <strong>{number(count)}</strong>
                      <div>
                        <i style={{ height: `${Math.max(4, (100 * count) / maxMonthCount)}%` }} />
                      </div>
                      <span>{month}月</span>
                    </div>
                  )
                })}
              </div>
            )
          ) : (
            <div className="recent-empty">正在读取收录记录…</div>
          )}
        </section>
      </div>
      <section className="dashboard-authors" aria-label="喜欢作者作品数">
        <div className="dashboard-section-title">
          <UsersRound size={16} />
          <h2>喜欢作者</h2>
          <span>按作者 ID 统计 · 仅显示 3 条及以上作品的作者</span>
          <button
            className="text-action"
            disabled={overview.loading}
            aria-busy={overview.loading}
            title="仅重新读取本机缓存并统计，不请求抖音"
            onClick={overview.retry}
          >
            <RefreshCw className={overview.loading ? 'spin' : undefined} size={13} />
            {overview.loading ? '统计中…' : '重新统计'}
          </button>
        </div>
        {data ? (
          data.authors.length ? (
            <div className="dashboard-author-list" ref={authorsRef} onScroll={rememberAuthors}>
              {data.authors.map((author) => (
                <div className="dashboard-author-row" key={author.authorId} data-author-id={author.authorId}>
                  <div className="dashboard-author-info">
                    <button
                      className="dashboard-author-name"
                      title={`搜索作者：${author.name || author.authorId}`}
                      onClick={() => searchAuthor(author.name || author.authorId)}
                    >
                      {author.name || author.authorId}
                    </button>
                    <button
                      className="dashboard-author-id"
                      aria-label={`搜索作者 ID ${author.authorId}`}
                      title={`按作者 ID 搜索：${author.authorId}`}
                      onClick={() => searchAuthor(author.authorId)}
                    >
                      ID: {author.authorId}
                    </button>
                    <span className="dashboard-author-breakdown">
                      视频 {number(author.videos)} · 图集 {number(author.galleries)} · 文字{' '}
                      {number(author.texts)}
                    </span>
                  </div>
                  <span>{number(author.total)} 条</span>
                </div>
              ))}
            </div>
          ) : (
            <div className="dashboard-author-empty">喜欢列表中暂无 3 条及以上作品的作者。</div>
          )
        ) : (
          <div className="dashboard-author-empty">正在读取作者统计…</div>
        )}
      </section>
      <section className="dashboard-recent">
        <div className="dashboard-section-title">
          <h2>最近收录</h2>
          <button className="text-action" onClick={browse}>
            查看全部
            <ArrowRight size={14} />
          </button>
        </div>
        {data?.recent.length ? (
          <div className="recent-grid">
            {data.recent.map((work) => (
              <button
                className="recent-work"
                key={work.id}
                disabled={busy}
                onClick={() => play(work)}
                title={work.title}
              >
                <span className="recent-cover">
                  {work.coverUrl ? (
                    <img src={cachedCoverUrl(work.coverUrl)} alt="" loading="lazy" />
                  ) : work.mediaType === 'text' ? (
                    <FileText size={22} />
                  ) : work.mediaType === 'gallery' ? (
                    <ImageIcon size={22} />
                  ) : (
                    <Film size={22} />
                  )}
                </span>
                <span className="recent-work-text">
                  <strong>{work.title || '未命名作品'}</strong>
                  <small>@{work.author || '未知作者'}</small>
                </span>
              </button>
            ))}
          </div>
        ) : (
          <div className="recent-empty">{data ? '采集后，最近收录的作品会显示在这里。' : '正在读取…'}</div>
        )}
      </section>
    </div>
  )
}
