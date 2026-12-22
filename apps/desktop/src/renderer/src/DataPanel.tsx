import { useEffect, useRef, useState } from 'react'
import { FileText, FolderOpen } from 'lucide-react'
import type { DataInfo, Snapshot } from '../../shared/contracts'
import { MEDIA_CACHE_LIMIT_OPTIONS_MB } from '../../shared/preferences'
import { call, type Perform } from './api'
import { formatBytes as size } from './format'
import { Select } from './Select'

function formatMaintenanceFailureReasons(failureReasons: { reason: string; count: number }[]): string {
  return failureReasons.map(({ reason, count }) => `${reason} ${count} 条`).join('；') || '无'
}

function pausedKey(
  task:
    | {
        status: string
        pauseReason: string | null
        total: number
        current: number
        failed: number
      }
    | null
    | undefined
): string | null {
  return task && task.status !== 'running'
    ? `${task.pauseReason ?? ''}:${task.total}:${task.current}:${task.failed}`
    : null
}

function useAutoDismiss(key: string | null, delay = 10000): boolean {
  const [dismissed, setDismissed] = useState(true)
  const previousKey = useRef<string | null | undefined>(undefined)
  useEffect(() => {
    const previous = previousKey.current
    previousKey.current = key
    if (previous === undefined || previous === key) return
    if (!key) {
      setDismissed(false)
      return
    }
    setDismissed(false)
    const timer = setTimeout(() => setDismissed(true), delay)
    return () => clearTimeout(timer)
  }, [key, delay])
  return !!key && !dismissed
}

export function DataPanel({
  accountId,
  perform,
  notice,
  coverRefresh,
  durationRefresh,
  authorIdRefresh,
  authorIdRefreshStats,
  unavailableRefresh,
  unavailableRefreshStats,
  tailCheck,
  tailCheckStats,
  collection,
  coverCachePath,
  updateCoverCachePath,
  backupPath,
  downloadPath,
  updateDownloadPath,
  mediaCacheEnabled,
  updateMediaCacheEnabled,
  mediaCachePath,
  updateMediaCachePath,
  mediaCacheLimitMb,
  updateMediaCacheLimitMb,
  part
}: {
  accountId: string | null
  perform: Perform
  notice: (message: string) => void
  coverRefresh: Snapshot['coverRefresh']
  durationRefresh: Snapshot['durationRefresh']
  authorIdRefresh: Snapshot['authorIdRefresh']
  authorIdRefreshStats: Snapshot['authorIdRefreshStats']
  unavailableRefresh: Snapshot['unavailableRefresh']
  unavailableRefreshStats: Snapshot['unavailableRefreshStats']
  tailCheck: Snapshot['tailCheck']
  tailCheckStats: Snapshot['tailCheckStats']
  collection: Snapshot['collection']
  coverCachePath: string
  updateCoverCachePath: (path: string) => void
  backupPath: string
  downloadPath: string
  updateDownloadPath: (path: string) => void
  mediaCacheEnabled: boolean
  updateMediaCacheEnabled: (value: boolean) => void
  mediaCachePath: string
  updateMediaCachePath: (path: string) => void
  mediaCacheLimitMb: number
  updateMediaCacheLimitMb: (value: number) => void
  /** 只渲染指定分组：storage=目录与缓存，maintenance=备份与维护；省略时全部渲染。 */
  part?: 'storage' | 'maintenance'
}) {
  const [info, setInfo] = useState<DataInfo | null>(null),
    [error, setError] = useState(''),
    [backingUp, setBackingUp] = useState(false),
    [fetchingCovers, setFetchingCovers] = useState(false),
    [stoppingCovers, setStoppingCovers] = useState(false),
    [coverFetchResult, setCoverFetchResult] = useState(''),
    [coverFetchError, setCoverFetchError] = useState(''),
    [syncingDurations, setSyncingDurations] = useState(false),
    [stoppingDurationSync, setStoppingDurationSync] = useState(false),
    [durationSyncResult, setDurationSyncResult] = useState(''),
    [durationSyncError, setDurationSyncError] = useState(''),
    [syncingAuthorIds, setSyncingAuthorIds] = useState(false),
    [stoppingAuthorIdSync, setStoppingAuthorIdSync] = useState(false),
    [authorIdSyncResult, setAuthorIdSyncResult] = useState(''),
    [authorIdSyncError, setAuthorIdSyncError] = useState(''),
    [refreshingUnavailable, setRefreshingUnavailable] = useState(false),
    [stoppingUnavailable, setStoppingUnavailable] = useState(false),
    [unavailableResult, setUnavailableResult] = useState(''),
    [unavailableError, setUnavailableError] = useState(''),
    [startingLikeOrder, setStartingLikeOrder] = useState(false),
    [stoppingLikeOrder, setStoppingLikeOrder] = useState(false),
    [likeOrderError, setLikeOrderError] = useState(''),
    [startingTailCheck, setStartingTailCheck] = useState(false),
    [stoppingTailCheck, setStoppingTailCheck] = useState(false),
    [tailCheckResult, setTailCheckResult] = useState(''),
    [tailCheckError, setTailCheckError] = useState(''),
    [clearingCache, setClearingCache] = useState<'cover' | 'media' | 'all' | null>(null)
  const sequence = useRef(0)
  const refresh = async () => {
    const current = ++sequence.current
    try {
      const next = await call(window.mylike.invoke('dataInfo', { accountId }))
      if (current === sequence.current) {
        setInfo(next)
        setError('')
      }
    } catch (e) {
      if (current === sequence.current) setError(e instanceof Error ? e.message : '数据占用读取失败。')
    }
  }
  useEffect(() => {
    setInfo(null)
    void refresh()
    return () => {
      sequence.current++
    }
  }, [accountId])
  const previousBackupPath = useRef(backupPath)
  useEffect(() => {
    if (previousBackupPath.current === backupPath) return
    previousBackupPath.current = backupPath
    void refresh()
  }, [backupPath])
  useEffect(() => {
    if (!coverFetchResult) return
    const timer = setTimeout(() => setCoverFetchResult(''), 10000)
    return () => clearTimeout(timer)
  }, [coverFetchResult])
  useEffect(() => {
    if (!durationSyncResult) return
    const timer = setTimeout(() => setDurationSyncResult(''), 10000)
    return () => clearTimeout(timer)
  }, [durationSyncResult])
  useEffect(() => {
    if (!authorIdSyncResult) return
    const timer = setTimeout(() => setAuthorIdSyncResult(''), 10000)
    return () => clearTimeout(timer)
  }, [authorIdSyncResult])
  useEffect(() => {
    if (!unavailableResult) return
    const timer = setTimeout(() => setUnavailableResult(''), 10000)
    return () => clearTimeout(timer)
  }, [unavailableResult])
  useEffect(() => {
    if (!tailCheckResult) return
    const timer = setTimeout(() => setTailCheckResult(''), 10000)
    return () => clearTimeout(timer)
  }, [tailCheckResult])
  useEffect(() => {
    void refresh()
  }, [collection?.status, collection?.mode])
  const likeOrderRunning =
    collection?.status === 'running' && collection?.mode === 'full' && collection?.origin === 'like-order'
  const coverPausedVisible = useAutoDismiss(pausedKey(coverRefresh))
  const durationPausedVisible = useAutoDismiss(pausedKey(durationRefresh))
  const authorPausedVisible = useAutoDismiss(pausedKey(authorIdRefresh))
  const unavailablePausedVisible = useAutoDismiss(pausedKey(unavailableRefresh))
  const tailCheckPausedVisible = useAutoDismiss(pausedKey(tailCheck))
  const [showAuthorStatsEmpty, setShowAuthorStatsEmpty] = useState(false)
  const previousAuthorStatsTotal = useRef<number | null>(null)
  useEffect(() => {
    const total = authorIdRefreshStats?.total ?? null
    const previous = previousAuthorStatsTotal.current
    previousAuthorStatsTotal.current = total
    if (total !== 0) {
      setShowAuthorStatsEmpty(false)
      return
    }
    if (previous === null || previous === 0) return
    setShowAuthorStatsEmpty(true)
    const timer = setTimeout(() => setShowAuthorStatsEmpty(false), 10000)
    return () => clearTimeout(timer)
  }, [authorIdRefreshStats?.total])
  const openCacheFolder = (kind: 'cover' | 'media') =>
    void perform(kind === 'cover' ? '打开封面缓存文件夹' : '打开媒体缓存文件夹', () =>
      call(window.mylike.invoke('openCacheFolder', { kind }))
    )
  const openDataFolder = (target: 'data' | 'backups') =>
    void perform(target === 'data' ? '打开数据目录' : '打开备份目录', () =>
      call(window.mylike.invoke('openDataFolder', { target }))
    )
  const openDownloadFolder = () =>
    void perform('打开视频下载目录', () => call(window.mylike.invoke('openDownloadFolder', {})))
  const clearCaches = (scope: 'cover' | 'media' | 'all') => {
    if (clearingCache) return
    setClearingCache(scope)
    setError('')
    void perform(
      scope === 'all' ? '清空缓存' : scope === 'cover' ? '清除封面缓存' : '清除媒体缓存',
      async () => {
        if (scope === 'cover' || scope === 'all') await call(window.mylike.invoke('clearCoverCache', {}))
        if (scope === 'media' || scope === 'all') await call(window.mylike.invoke('clearMediaCache', {}))
        await refresh()
        notice(
          scope === 'all' ? '缓存已全部清空。' : scope === 'cover' ? '封面缓存已清除。' : '媒体缓存已清除。'
        )
      }
    ).finally(() => setClearingCache(null))
  }
  const coverStatus =
    coverRefresh?.status === 'running'
      ? `当前还有 ${Math.max(0, coverRefresh.total - coverRefresh.current) + coverRefresh.failed} 条成功采集的作品未补齐封面，其中 ${coverRefresh.failed} 条因封面下载失败。`
      : coverFetchResult ||
        (coverRefresh && coverPausedVisible
          ? coverRefresh.pauseReason === 'verification'
            ? `抖音要求登录或验证；当前还有 ${Math.max(0, coverRefresh.total - coverRefresh.current) + coverRefresh.failed} 条成功采集的作品未补齐封面，其中 ${coverRefresh.failed} 条因封面下载失败。`
            : coverRefresh.pauseReason === 'manual'
              ? `已手动停止；当前还有 ${Math.max(0, coverRefresh.total - coverRefresh.current) + coverRefresh.failed} 条成功采集的作品未补齐封面，其中 ${coverRefresh.failed} 条因封面下载失败。`
              : coverRefresh.pauseReason === 'interrupted'
                ? `应用上次关闭后任务已暂停；当前还有 ${Math.max(0, coverRefresh.total - coverRefresh.current) + coverRefresh.failed} 条成功采集的作品未补齐封面，其中 ${coverRefresh.failed} 条因封面下载失败。`
                : `抖音暂时限制详情读取；当前还有 ${Math.max(0, coverRefresh.total - coverRefresh.current) + coverRefresh.failed} 条成功采集的作品未补齐封面，其中 ${coverRefresh.failed} 条因封面下载失败。`
          : '')
  const durationStatus =
    durationRefresh?.status === 'running'
      ? `当前还有 ${Math.max(0, durationRefresh.total - durationRefresh.current) + durationRefresh.failed} 条成功采集的视频未同步时长，其中 ${durationRefresh.failed} 条因详情读取失败。${durationRefresh.stopping ? '正在停止。' : ''}`
      : durationSyncResult ||
        (durationRefresh && durationPausedVisible
          ? durationRefresh.pauseReason === 'verification'
            ? `抖音要求登录或验证；当前还有 ${Math.max(0, durationRefresh.total - durationRefresh.current) + durationRefresh.failed} 条成功采集的视频未同步时长，其中 ${durationRefresh.failed} 条因详情读取失败。`
            : durationRefresh.pauseReason === 'limited'
              ? `抖音暂时限制详情读取；当前还有 ${Math.max(0, durationRefresh.total - durationRefresh.current) + durationRefresh.failed} 条成功采集的视频未同步时长，其中 ${durationRefresh.failed} 条因详情读取失败。`
              : durationRefresh.pauseReason === 'manual'
                ? `已手动停止；当前还有 ${Math.max(0, durationRefresh.total - durationRefresh.current) + durationRefresh.failed} 条成功采集的视频未同步时长，其中 ${durationRefresh.failed} 条因详情读取失败。`
                : `应用中断，任务已暂停；当前还有 ${Math.max(0, durationRefresh.total - durationRefresh.current) + durationRefresh.failed} 条成功采集的视频未同步时长，其中 ${durationRefresh.failed} 条因详情读取失败。`
          : syncingDurations
            ? '正在准备同步任务…'
            : '')
  const authorStatsText = !authorIdRefreshStats
    ? ''
    : authorIdRefreshStats.total === 0
      ? showAuthorStatsEmpty
        ? '当前没有需要补全详情的成功采集作品（已排除不可见作品）。'
        : ''
      : `当前待补全 ${authorIdRefreshStats.total} 条（已排除不可见作品）：缺作者 ID ${authorIdRefreshStats.authorId} 条，缺封面 ${authorIdRefreshStats.cover} 条，缺视频时长 ${authorIdRefreshStats.duration} 条，缺点赞量 ${authorIdRefreshStats.diggCount} 条；同一条作品可能同时缺少多项。`
  const authorProgress = authorIdRefresh
    ? `已处理 ${authorIdRefresh.current}/${authorIdRefresh.total} 条，已更新 ${authorIdRefresh.updated} 条，失败 ${authorIdRefresh.failed} 条`
    : ''
  const authorStatus =
    authorIdRefresh?.status === 'running'
      ? `正在补全作者 ID：${authorProgress}${authorIdRefresh.stopping ? '正在停止。' : ''}`
      : authorIdSyncResult ||
        (authorIdRefresh && authorPausedVisible
          ? authorIdRefresh.pauseReason === 'verification'
            ? `抖音要求登录或验证；任务已暂停：${authorProgress}。`
            : authorIdRefresh.pauseReason === 'limited'
              ? `抖音暂时限制详情读取；任务已暂停：${authorProgress}。`
              : authorIdRefresh.pauseReason === 'manual'
                ? `已手动停止：${authorProgress}。`
                : `应用中断，任务已暂停：${authorProgress}。`
          : syncingAuthorIds
            ? '正在准备作者 ID 补全任务…'
            : '')
  const authorOutput = authorStatus || authorStatsText
  const unavailableStatsText = !unavailableRefreshStats
    ? ''
    : unavailableRefreshStats.total === 0
      ? '当前没有标记为不可见的作品。'
      : `当前有 ${unavailableRefreshStats.total} 条标记为不可见的作品（详情接口曾确认已删除、仅作者可见或下架）。`
  const unavailableSummary = unavailableRefresh
    ? `已检测 ${unavailableRefresh.current}/${unavailableRefresh.total} 条，恢复可见 ${unavailableRefresh.updated} 条，仍不可见 ${unavailableRefresh.stillUnavailable} 条，失败 ${unavailableRefresh.failed} 条。`
    : ''
  const unavailableStatus =
    unavailableRefresh?.status === 'running'
      ? `正在复检不可见作品：${unavailableSummary}${unavailableRefresh.stopping ? '正在停止。' : ''}`
      : unavailableResult ||
        (unavailableRefresh && unavailablePausedVisible
          ? unavailableRefresh.pauseReason === 'verification'
            ? `抖音要求登录或验证；${unavailableSummary}`
            : unavailableRefresh.pauseReason === 'limited'
              ? `抖音暂时限制详情读取；${unavailableSummary}`
              : unavailableRefresh.pauseReason === 'manual'
                ? `已手动停止；${unavailableSummary}`
                : `应用中断，任务已暂停；${unavailableSummary}`
          : refreshingUnavailable
            ? '正在准备不可见作品复检任务…'
            : '')
  const tailStatsText = !tailCheckStats
    ? ''
    : tailCheckStats.total === 0
      ? ''
      : `当前有 ${tailCheckStats.total} 条无点赞顺序的可见作品待检查。`
  const tailCheckSummary = tailCheck
    ? `已检查 ${tailCheck.current}/${tailCheck.total} 条，确认不可见 ${tailCheck.unavailable} 条，失败 ${tailCheck.failed} 条。`
    : ''
  const tailCheckStatus =
    tailCheck?.status === 'running'
      ? `正在检查队尾作品：${tailCheckSummary}${tailCheck.stopping ? '正在停止。' : ''}`
      : tailCheckResult ||
        (tailCheck && tailCheckPausedVisible
          ? tailCheck.pauseReason === 'verification'
            ? `抖音要求登录或验证；${tailCheckSummary}`
            : tailCheck.pauseReason === 'limited'
              ? `抖音暂时限制详情读取；${tailCheckSummary}`
              : tailCheck.pauseReason === 'manual'
                ? `已手动停止；${tailCheckSummary}`
                : `应用中断，任务已暂停；${tailCheckSummary}`
          : startingTailCheck
            ? '正在准备队尾作品检查任务…'
            : '')
  const likeOrderStatus = likeOrderRunning
    ? `正在从头读取抖音喜欢列表补齐点赞顺序：已读取 ${collection?.pages ?? 0} 页，已扫描 ${collection?.received ?? 0} 条，已收录 ${collection?.added ?? 0} 条新作品。`
    : info?.unfillableLikes
      ? `完整遍历后仍有 ${info.unfillableLikes} 条作品无法补齐点赞顺序，它们已不再计入待补齐统计，可随时点击按钮手动再次补齐。`
      : ''
  const tailOutput = likeOrderRunning ? likeOrderStatus : tailCheckStatus || tailStatsText || likeOrderStatus
  const backupBlock = (
    <>
      <h2>数据与备份</h2>
      <div className="settings-card settings-card-diagnostics">
        {info && (
          <dl className="diagnostics">
            <dt>数据目录</dt>
            <dd className="data-path-row">
              <span className="data-path">{info.folder}</span>
              <button
                className="icon-button"
                title="打开数据目录"
                aria-label="打开数据目录"
                onClick={() => openDataFolder('data')}
              >
                <FolderOpen size={16} />
              </button>
            </dd>
            <dt>元数据文件</dt>
            <dd>{size(info.metadataBytes)}</dd>
            <dt>数据库备份</dt>
            <dd>
              {info.backupsCount} 份 · {size(info.backupsBytes)}
            </dd>
            <dt>备份目录</dt>
            <dd className="data-path-row">
              <span className="data-path">{backupPath || info.backupsFolder}</span>
              <button
                className="icon-button"
                title="打开备份目录"
                aria-label="打开备份目录"
                onClick={() => openDataFolder('backups')}
              >
                <FolderOpen size={16} />
              </button>
            </dd>
          </dl>
        )}
        {error && (
          <p role="alert" className="task-error">
            {error}
          </p>
        )}
        <div className="panel-actions">
          <button
            disabled={backingUp}
            onClick={() => {
              if (backingUp) return
              setBackingUp(true)
              setError('')
              void call(window.mylike.invoke('backup', {}))
                .then(async (result) => {
                  notice(`数据库备份已创建：${result.fileName}`)
                  await refresh()
                })
                .catch((cause) => setError(cause instanceof Error ? cause.message : '数据库备份未完成。'))
                .finally(() => setBackingUp(false))
            }}
          >
            {backingUp ? '正在备份…' : '立即备份数据库'}
          </button>
          <button onClick={() => void refresh()}>刷新占用</button>
        </div>
      </div>
    </>
  )
  const storageBlock = (
    <>
      <h2>存储位置</h2>
      <div className="settings-card">
        <div className="setting-row setting-row-wide">
          <span>封面缓存目录</span>
          <div className="setting-value">
            <span className="setting-path" title={coverCachePath || undefined}>
              {coverCachePath || '默认：应用数据目录\\covers'}
            </span>
            <button
              className="icon-button"
              title="打开封面缓存目录"
              aria-label="打开封面缓存目录"
              onClick={() => openCacheFolder('cover')}
            >
              <FolderOpen size={16} />
            </button>
            <button
              onClick={() =>
                void perform('选择封面缓存目录', async () => {
                  const path = await call(window.mylike.invoke('pickCoverCacheDirectory', {}))
                  if (path) updateCoverCachePath(path)
                })
              }
            >
              选择目录
            </button>
          </div>
        </div>
        <div className="setting-row setting-row-wide">
          <span>作品下载目录</span>
          <div className="setting-value">
            <span className="setting-path" title={downloadPath || undefined}>
              {downloadPath || '默认：下载\\MyLike'}
            </span>
            <button
              className="icon-button"
              title="打开作品下载目录"
              aria-label="打开作品下载目录"
              onClick={openDownloadFolder}
            >
              <FolderOpen size={16} />
            </button>
            <button
              onClick={() =>
                void perform('选择作品下载目录', async () => {
                  const path = await call(window.mylike.invoke('pickDownloadDirectory', {}))
                  if (path) updateDownloadPath(path)
                })
              }
            >
              选择目录
            </button>
          </div>
        </div>
      </div>
      <h2>媒体缓存</h2>
      <div className="settings-card">
        <div className="setting-row setting-row-wide">
          <span>
            缓存视频
            <small>
              开启后，播放当前作品时会在后台预存下一个视频、图集或文字作品的媒体，下次播放直接读取本地缓存。
            </small>
          </span>
          <div className="setting-value">
            <input
              className="setting-switch"
              type="checkbox"
              aria-label="缓存视频"
              checked={mediaCacheEnabled}
              onChange={(event) => updateMediaCacheEnabled(event.target.checked)}
            />
          </div>
        </div>
        <div className="setting-row setting-row-wide">
          <span>缓存目录</span>
          <div className="setting-value">
            <span className="setting-path" title={info?.mediaCache.folder || mediaCachePath || undefined}>
              {info?.mediaCache.folder || mediaCachePath || '默认：应用数据目录\\media-cache'}
            </span>
            <button
              className="icon-button"
              title="打开媒体缓存目录"
              aria-label="打开媒体缓存目录"
              onClick={() => openCacheFolder('media')}
            >
              <FolderOpen size={16} />
            </button>
            <button
              onClick={() =>
                void perform('选择媒体缓存目录', async () => {
                  const path = await call(window.mylike.invoke('pickMediaCacheDirectory', {}))
                  if (path) updateMediaCachePath(path)
                })
              }
            >
              选择目录
            </button>
          </div>
        </div>
        <div className="setting-row setting-row-wide">
          <span>
            缓存上限
            <small>超过上限后自动清除最久未访问的作品缓存。</small>
          </span>
          <div className="setting-value">
            <Select
              label="缓存上限"
              value={String(mediaCacheLimitMb)}
              options={MEDIA_CACHE_LIMIT_OPTIONS_MB.map((value) => ({
                value: String(value),
                label: `${value / 1024} GB`
              }))}
              onChange={(value) => updateMediaCacheLimitMb(Number(value))}
            />
          </div>
        </div>
        <div className="setting-row setting-row-wide">
          <span>已缓存作品</span>
          <div className="setting-value">
            <span className="setting-path">
              {info ? `${info.mediaCache.works} 条 · ${size(info.mediaCache.bytes)}` : '—'}
            </span>
          </div>
        </div>
      </div>
      <div className="cache-detail-head">
        <h2>缓存详情</h2>
        <button
          disabled={
            clearingCache !== null || !info || (info.coverCacheBytes === 0 && info.mediaCache.bytes === 0)
          }
          title="清空封面缓存和媒体缓存；不会删除收藏夹、作品数据和已下载的文件"
          onClick={() => clearCaches('all')}
        >
          {clearingCache === 'all' ? '正在清空…' : '全部清空'}
        </button>
      </div>
      <div className="settings-card cache-details">
        <div className="setting-row setting-row-wide">
          <span>封面缓存</span>
          <div className="setting-value">
            <span className="setting-path">{info ? size(info.coverCacheBytes) : '—'}</span>
            <button
              className="icon-button"
              title="打开封面缓存文件夹"
              aria-label="打开封面缓存文件夹"
              onClick={() => openCacheFolder('cover')}
            >
              <FolderOpen size={16} />
            </button>
            <button
              disabled={clearingCache !== null || !info || info.coverCacheBytes === 0}
              onClick={() => clearCaches('cover')}
            >
              {clearingCache === 'cover' ? '正在清除…' : '清除'}
            </button>
          </div>
        </div>
        <div className="setting-row setting-row-wide">
          <span>
            媒体缓存
            <small>
              {info
                ? `视频 ${info.mediaCache.videos} 条 · 图集 ${info.mediaCache.galleries} 条 · 文字 ${info.mediaCache.texts} 条`
                : '视频 / 图集 / 文字作品'}
            </small>
          </span>
          <div className="setting-value">
            <span className="setting-path">{info ? size(info.mediaCache.bytes) : '—'}</span>
            <button
              className="icon-button"
              title="打开媒体缓存文件夹"
              aria-label="打开媒体缓存文件夹"
              onClick={() => openCacheFolder('media')}
            >
              <FolderOpen size={16} />
            </button>
            <button
              disabled={clearingCache !== null || !info || info.mediaCache.bytes === 0}
              onClick={() => clearCaches('media')}
            >
              {clearingCache === 'media' ? '正在清除…' : '清除'}
            </button>
          </div>
        </div>
      </div>
    </>
  )
  const maintenanceBlock = (
    <>
      <h2>数据维护</h2>
      <div className="settings-card settings-card-maintenance">
        <section className="data-maintenance">
          <div className="data-maintenance-main">
            <div className="data-maintenance-copy">
              <h3>补齐缺失封面</h3>
              <p
                className="settings-description"
                title="仅处理成功采集且本地还没有封面图片的作品，按作品当前保存的竖版封面地址下载到本机；地址已过期或缺失时，改用详情接口的封面兜底。"
              >
                仅处理成功采集且本地还没有封面图片的作品，按作品当前保存的竖版封面地址下载到本机；地址已过期或缺失时，改用详情接口的封面兜底。
              </p>
            </div>
            <div className="panel-actions">
              <button
                className="icon-button"
                title="用记事本打开封面获取日志"
                aria-label="用记事本打开封面获取日志"
                onClick={() =>
                  void perform('打开封面获取日志', () =>
                    call(window.mylike.invoke('openLogFile', { name: 'cover-refresh' }))
                  )
                }
              >
                <FileText size={16} />
              </button>
              <button
                className="data-maintenance-primary"
                disabled={
                  !accountId ||
                  fetchingCovers ||
                  coverRefresh?.status === 'running' ||
                  syncingDurations ||
                  durationRefresh?.status === 'running' ||
                  syncingAuthorIds ||
                  authorIdRefresh?.status === 'running' ||
                  refreshingUnavailable ||
                  unavailableRefresh?.status === 'running' ||
                  tailCheck?.status === 'running'
                }
                onClick={() => {
                  if (!accountId || fetchingCovers) return
                  setFetchingCovers(true)
                  setCoverFetchResult('')
                  setCoverFetchError('')
                  void call(window.mylike.invoke('fetchMissingCovers', { accountId }))
                    .then((result) => {
                      setCoverFetchResult(
                        result.deferred + result.failed === 0
                          ? '没有尚未补齐封面的成功采集作品。'
                          : `${result.stopped ? '已手动停止；' : result.needsVerification ? '抖音要求登录或验证；' : result.deferred ? '抖音暂时限制详情读取；' : ''}当前还有 ${result.deferred + result.failed} 条成功采集的作品未补齐封面，其中 ${result.deferred} 条待处理，${result.failed} 条失败（${formatMaintenanceFailureReasons(result.failureReasons)}）。`
                      )
                    })
                    .catch((cause) =>
                      setCoverFetchError(cause instanceof Error ? cause.message : '获取封面未完成。')
                    )
                    .finally(() => setFetchingCovers(false))
                }}
              >
                {fetchingCovers || coverRefresh?.status === 'running' ? '正在补齐…' : '获取缺失封面'}
              </button>
              {(fetchingCovers || coverRefresh?.status === 'running') && (
                <button
                  disabled={!accountId || stoppingCovers}
                  onClick={() => {
                    if (!accountId || stoppingCovers) return
                    setStoppingCovers(true)
                    setCoverFetchError('')
                    void call(window.mylike.invoke('stopMissingCovers', { accountId }))
                      .catch((cause) =>
                        setCoverFetchError(cause instanceof Error ? cause.message : '停止封面获取失败。')
                      )
                      .finally(() => setStoppingCovers(false))
                  }}
                >
                  {stoppingCovers ? '正在停止…' : '停止获取'}
                </button>
              )}
            </div>
          </div>
          {coverStatus && (
            <p className="settings-description" role="status" title={coverStatus}>
              {coverStatus}
            </p>
          )}
          {coverFetchError && (
            <p className="task-error" role="alert">
              {coverFetchError}
            </p>
          )}
        </section>
        <section className="data-maintenance">
          <div className="data-maintenance-main">
            <div className="data-maintenance-copy">
              <h3>同步视频时长</h3>
              <p
                className="settings-description"
                title="仅处理成功采集且缺少时长的视频（不含图集和文字），已排除不可见作品，约每秒读取一条详情。"
              >
                仅处理成功采集且缺少时长的视频（不含图集和文字），已排除不可见作品，约每秒读取一条详情。
              </p>
            </div>
            <div className="panel-actions">
              <button
                className="icon-button"
                title="用记事本打开时长同步日志"
                aria-label="用记事本打开时长同步日志"
                onClick={() =>
                  void perform('打开时长同步日志', () =>
                    call(window.mylike.invoke('openLogFile', { name: 'duration-refresh' }))
                  )
                }
              >
                <FileText size={16} />
              </button>
              <button
                className="data-maintenance-primary"
                disabled={
                  !accountId ||
                  syncingDurations ||
                  durationRefresh?.status === 'running' ||
                  coverRefresh?.status === 'running' ||
                  syncingAuthorIds ||
                  authorIdRefresh?.status === 'running' ||
                  refreshingUnavailable ||
                  unavailableRefresh?.status === 'running' ||
                  tailCheck?.status === 'running'
                }
                onClick={() => {
                  if (!accountId || syncingDurations) return
                  setSyncingDurations(true)
                  setDurationSyncResult('')
                  setDurationSyncError('')
                  void call(window.mylike.invoke('syncVideoDurations', { accountId }))
                    .then((result) => {
                      setDurationSyncResult(
                        result.deferred + result.failed === 0
                          ? '没有尚未同步时长的成功采集视频。'
                          : `${result.stopped ? '已手动停止；' : result.needsVerification ? '抖音要求登录或验证；' : result.deferred ? '抖音暂时限制详情读取；' : ''}当前还有 ${result.deferred + result.failed} 条成功采集的视频未同步时长，其中 ${result.deferred} 条待处理，${result.failed} 条失败（${formatMaintenanceFailureReasons(result.failureReasons)}）。`
                      )
                    })
                    .catch((cause) =>
                      setDurationSyncError(cause instanceof Error ? cause.message : '视频时长同步未完成。')
                    )
                    .finally(() => setSyncingDurations(false))
                }}
              >
                {syncingDurations || durationRefresh?.status === 'running' ? '正在同步…' : '同步视频时长'}
              </button>
              {(syncingDurations || durationRefresh?.status === 'running') && (
                <button
                  disabled={!accountId || stoppingDurationSync}
                  onClick={() => {
                    if (!accountId || stoppingDurationSync) return
                    setStoppingDurationSync(true)
                    setDurationSyncError('')
                    void call(window.mylike.invoke('stopVideoDurationSync', { accountId }))
                      .catch((cause) =>
                        setDurationSyncError(
                          cause instanceof Error ? cause.message : '停止视频时长同步失败。'
                        )
                      )
                      .finally(() => setStoppingDurationSync(false))
                  }}
                >
                  {stoppingDurationSync ? '正在停止…' : '停止同步'}
                </button>
              )}
            </div>
          </div>
          {durationStatus && (
            <p className="settings-description" role="status" title={durationStatus}>
              {durationStatus}
            </p>
          )}
          {durationSyncError && (
            <p className="task-error" role="alert">
              {durationSyncError}
            </p>
          )}
        </section>
        <section className="data-maintenance">
          <div className="data-maintenance-main">
            <div className="data-maintenance-copy">
              <h3>补全作者 ID</h3>
              <p
                className="settings-description"
                title="扫描当前账号喜欢与收藏中作者 ID 缺失或无效、以及缺少封面、时长或点赞量的作品，逐条读取详情，补全作者 ID，也可补齐封面、视频时长、点赞量和主页链接。"
              >
                扫描当前账号喜欢与收藏中作者 ID 缺失或无效、以及缺少封面、时长或点赞量的作品，
                逐条读取详情，补全作者 ID，也可补齐封面、视频时长、点赞量和主页链接。
              </p>
            </div>
            <div className="panel-actions">
              <button
                className="icon-button"
                title="用记事本打开作者 ID 补全日志"
                aria-label="用记事本打开作者 ID 补全日志"
                onClick={() =>
                  void perform('打开作者 ID 补全日志', () =>
                    call(window.mylike.invoke('openLogFile', { name: 'author-id-refresh' }))
                  )
                }
              >
                <FileText size={16} />
              </button>
              <button
                className="data-maintenance-primary"
                disabled={
                  !accountId ||
                  syncingAuthorIds ||
                  authorIdRefresh?.status === 'running' ||
                  coverRefresh?.status === 'running' ||
                  durationRefresh?.status === 'running' ||
                  refreshingUnavailable ||
                  unavailableRefresh?.status === 'running' ||
                  tailCheck?.status === 'running'
                }
                onClick={() => {
                  if (!accountId || syncingAuthorIds) return
                  setSyncingAuthorIds(true)
                  setAuthorIdSyncResult('')
                  setAuthorIdSyncError('')
                  void call(window.mylike.invoke('syncMissingAuthorIds', { accountId }))
                    .then((result) => {
                      setAuthorIdSyncResult(
                        result.total === 0
                          ? ''
                          : `${result.stopped ? '已手动停止；' : result.needsVerification ? '抖音要求登录或验证；' : result.deferred ? '抖音暂时限制详情读取；' : '补全完成；'}本次共处理 ${result.total} 条，更新 ${result.updated} 条，失败 ${result.failed} 条${result.failed ? `（${formatMaintenanceFailureReasons(result.failureReasons)}）` : ''}${result.deferred ? `，还有 ${result.deferred} 条待处理` : ''}。`
                      )
                    })
                    .catch((cause) =>
                      setAuthorIdSyncError(cause instanceof Error ? cause.message : '作者 ID 补全未完成。')
                    )
                    .finally(() => setSyncingAuthorIds(false))
                }}
              >
                {syncingAuthorIds || authorIdRefresh?.status === 'running' ? '正在补全…' : '补全作者 ID'}
              </button>
              {(syncingAuthorIds || authorIdRefresh?.status === 'running') && (
                <button
                  disabled={!accountId || stoppingAuthorIdSync}
                  onClick={() => {
                    if (!accountId || stoppingAuthorIdSync) return
                    setStoppingAuthorIdSync(true)
                    setAuthorIdSyncError('')
                    void call(window.mylike.invoke('stopMissingAuthorIds', { accountId }))
                      .catch((cause) =>
                        setAuthorIdSyncError(
                          cause instanceof Error ? cause.message : '停止作者 ID 补全失败。'
                        )
                      )
                      .finally(() => setStoppingAuthorIdSync(false))
                  }}
                >
                  {stoppingAuthorIdSync ? '正在停止…' : '停止补全'}
                </button>
              )}
            </div>
          </div>
          {authorOutput && (
            <p className="settings-description" role="status" title={authorOutput}>
              {authorOutput}
            </p>
          )}
          {authorIdSyncError && (
            <p className="task-error" role="alert">
              {authorIdSyncError}
            </p>
          )}
        </section>
        <section className="data-maintenance">
          <div className="data-maintenance-main">
            <div className="data-maintenance-copy">
              <h3>补齐点赞顺序</h3>
              <p
                className="settings-description"
                title="从头读取抖音喜欢列表，补齐缺失的点赞顺序；完整遍历后仍无法补齐的作品会从待补齐统计中剔除。"
              >
                从头读取抖音喜欢列表，补齐缺失的点赞顺序；完整遍历后仍无法补齐的作品会从待补齐统计中剔除，可在这里随时手动再次补齐。
              </p>
            </div>
            <div className="panel-actions panel-actions-split">
              <button
                className="icon-button"
                title="用记事本打开点赞顺序日志"
                aria-label="用记事本打开点赞顺序日志"
                onClick={() =>
                  void perform('打开点赞顺序日志', () =>
                    call(window.mylike.invoke('openLogFile', { name: 'like-order' }))
                  )
                }
              >
                <FileText size={16} />
              </button>
              <button
                className="data-maintenance-primary"
                disabled={
                  !accountId ||
                  startingLikeOrder ||
                  likeOrderRunning ||
                  collection?.status === 'running' ||
                  coverRefresh?.status === 'running' ||
                  durationRefresh?.status === 'running' ||
                  authorIdRefresh?.status === 'running' ||
                  refreshingUnavailable ||
                  unavailableRefresh?.status === 'running' ||
                  tailCheck?.status === 'running'
                }
                onClick={() => {
                  if (!accountId || startingLikeOrder || likeOrderRunning) return
                  setStartingLikeOrder(true)
                  setLikeOrderError('')
                  setTailCheckResult('')
                  setTailCheckError('')
                  void perform('补齐点赞顺序', () =>
                    call(window.mylike.invoke('collectionStart', { accountId, mode: 'like-order' }))
                  )
                    .then((ok) => {
                      if (ok) void refresh()
                    })
                    .finally(() => setStartingLikeOrder(false))
                }}
              >
                {likeOrderRunning || startingLikeOrder ? '正在补齐…' : '补齐点赞顺序'}
              </button>
              {likeOrderRunning && (
                <button
                  disabled={!accountId || stoppingLikeOrder}
                  onClick={() => {
                    if (!accountId || stoppingLikeOrder) return
                    setStoppingLikeOrder(true)
                    setLikeOrderError('')
                    void perform('停止补齐点赞顺序', () =>
                      call(
                        window.mylike.invoke('collectionAction', {
                          accountId,
                          source: 'likes',
                          action: 'stop'
                        })
                      )
                    )
                      .catch((cause) =>
                        setLikeOrderError(cause instanceof Error ? cause.message : '停止补齐点赞顺序失败。')
                      )
                      .finally(() => setStoppingLikeOrder(false))
                  }}
                >
                  {stoppingLikeOrder ? '正在停止…' : '停止补齐'}
                </button>
              )}
              <button
                className="data-maintenance-primary"
                disabled={
                  !accountId ||
                  startingTailCheck ||
                  tailCheck?.status === 'running' ||
                  collection?.status === 'running' ||
                  coverRefresh?.status === 'running' ||
                  durationRefresh?.status === 'running' ||
                  authorIdRefresh?.status === 'running' ||
                  refreshingUnavailable ||
                  unavailableRefresh?.status === 'running'
                }
                onClick={() => {
                  if (!accountId || startingTailCheck) return
                  setStartingTailCheck(true)
                  setTailCheckResult('')
                  setTailCheckError('')
                  void call(window.mylike.invoke('startTailCheck', { accountId }))
                    .then((result) => {
                      setTailCheckResult(
                        result.total === 0
                          ? '没有待检查的无点赞顺序可见作品。'
                          : `${result.stopped ? '已手动停止；' : result.needsVerification ? '抖音要求登录或验证；' : result.deferred ? '抖音暂时限制详情读取；' : ''}已检测 ${result.total - result.deferred} 条：确认不可见 ${result.unavailable} 条，失败 ${result.failed} 条（${formatMaintenanceFailureReasons(result.failureReasons)}）。`
                      )
                    })
                    .catch((cause) =>
                      setTailCheckError(cause instanceof Error ? cause.message : '队尾作品检查未完成。')
                    )
                    .finally(() => setStartingTailCheck(false))
                }}
              >
                {startingTailCheck || tailCheck?.status === 'running'
                  ? '正在检查…'
                  : tailCheck?.status === 'paused'
                    ? '继续检查队尾作品'
                    : '检查队尾作品'}
              </button>
              {tailCheck?.status === 'running' && (
                <button
                  disabled={!accountId || stoppingTailCheck}
                  onClick={() => {
                    if (!accountId || stoppingTailCheck) return
                    setStoppingTailCheck(true)
                    setTailCheckError('')
                    void call(window.mylike.invoke('stopTailCheck', { accountId }))
                      .catch((cause) =>
                        setTailCheckError(cause instanceof Error ? cause.message : '停止队尾作品检查失败。')
                      )
                      .finally(() => setStoppingTailCheck(false))
                  }}
                >
                  {stoppingTailCheck ? '正在停止…' : '停止检查'}
                </button>
              )}
            </div>
          </div>
          {tailOutput && (
            <p className="settings-description" role="status" title={tailOutput}>
              {tailOutput}
            </p>
          )}
          {likeOrderError && (
            <p className="task-error" role="alert">
              {likeOrderError}
            </p>
          )}
          {tailCheckError && (
            <p className="task-error" role="alert">
              {tailCheckError}
            </p>
          )}
        </section>
        <section className="data-maintenance">
          <div className="data-maintenance-main">
            <div className="data-maintenance-copy">
              <h3>复检不可见</h3>
              <p
                className="settings-description"
                title="逐条读取已标记为不可见作品的详情，确认是否恢复可见；恢复可见的作品会清除不可见标记、补全详情并重新导入列表，仍不可见的保留标记。"
              >
                逐条读取已标记为不可见作品的详情，确认是否恢复可见；恢复可见的作品会清除不可见标记、补全详情并重新导入列表，仍不可见的保留标记。
              </p>
              {unavailableStatsText && (
                <p className="settings-description" title={unavailableStatsText}>
                  {unavailableStatsText}
                </p>
              )}
            </div>
            <div className="panel-actions">
              <button
                className="icon-button"
                title="用记事本打开不可见作品复检日志"
                aria-label="用记事本打开不可见作品复检日志"
                onClick={() =>
                  void perform('打开不可见作品复检日志', () =>
                    call(window.mylike.invoke('openLogFile', { name: 'unavailable-refresh' }))
                  )
                }
              >
                <FileText size={16} />
              </button>
              <button
                className="data-maintenance-primary"
                disabled={
                  !accountId ||
                  refreshingUnavailable ||
                  unavailableRefresh?.status === 'running' ||
                  coverRefresh?.status === 'running' ||
                  durationRefresh?.status === 'running' ||
                  syncingAuthorIds ||
                  authorIdRefresh?.status === 'running' ||
                  tailCheck?.status === 'running'
                }
                onClick={() => {
                  if (!accountId || refreshingUnavailable) return
                  setRefreshingUnavailable(true)
                  setUnavailableResult('')
                  setUnavailableError('')
                  void call(window.mylike.invoke('refreshUnavailable', { accountId }))
                    .then((result) => {
                      setUnavailableResult(
                        result.total === 0
                          ? '没有标记为不可见的作品。'
                          : `${result.stopped ? '已手动停止；' : result.needsVerification ? '抖音要求登录或验证；' : result.deferred ? '抖音暂时限制详情读取；' : ''}已检测 ${result.total - result.deferred} 条：恢复可见 ${result.updated} 条，仍不可见 ${result.stillUnavailable} 条，失败 ${result.failed} 条（${formatMaintenanceFailureReasons(result.failureReasons)}）。`
                      )
                    })
                    .catch((cause) =>
                      setUnavailableError(cause instanceof Error ? cause.message : '不可见作品复检未完成。')
                    )
                    .finally(() => setRefreshingUnavailable(false))
                }}
              >
                {refreshingUnavailable || unavailableRefresh?.status === 'running'
                  ? '正在复检…'
                  : '复检不可见'}
              </button>
              {(refreshingUnavailable || unavailableRefresh?.status === 'running') && (
                <button
                  disabled={!accountId || stoppingUnavailable}
                  onClick={() => {
                    if (!accountId || stoppingUnavailable) return
                    setStoppingUnavailable(true)
                    setUnavailableError('')
                    void call(window.mylike.invoke('stopUnavailableRefresh', { accountId }))
                      .catch((cause) =>
                        setUnavailableError(
                          cause instanceof Error ? cause.message : '停止不可见作品复检失败。'
                        )
                      )
                      .finally(() => setStoppingUnavailable(false))
                  }}
                >
                  {stoppingUnavailable ? '正在停止…' : '停止复检'}
                </button>
              )}
            </div>
          </div>
          {unavailableStatus && (
            <p className="settings-description" role="status" title={unavailableStatus}>
              {unavailableStatus}
            </p>
          )}
          {unavailableError && (
            <p className="task-error" role="alert">
              {unavailableError}
            </p>
          )}
        </section>
      </div>
    </>
  )
  return (
    <section className="panel">
      {(!part || part === 'maintenance') && backupBlock}
      {(!part || part === 'storage') && storageBlock}
      {(!part || part === 'maintenance') && maintenanceBlock}
    </section>
  )
}
