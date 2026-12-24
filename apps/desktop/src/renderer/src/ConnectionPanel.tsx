import { useEffect, useState } from 'react'
import { FolderPlus, Pause, Play, RotateCw, Sparkles, Square } from 'lucide-react'
import './tasks.css'
import type { FavoriteFolder, FavoritesTask, Snapshot } from '../../shared/contracts'
import type { ExportTaskState } from './export-task'
import { CollectionActions } from './CollectionActions'
import { HealthPanel } from './HealthPanel'
import { UnlikePanel } from './UnlikePanel'
import { RuntimeHistory } from './RuntimeHistory'
import { FavoriteIssues } from './FavoritesPanel'
import { Select } from './Select'
import { formatBytes } from './format'
import { call, type Perform } from './api'

const activityText: Record<
  NonNullable<Snapshot['favoritesActivity']> | NonNullable<Snapshot['collectionActivity']>,
  string
> = {
  requesting: '正在读取数据…',
  waiting: '等待下一次请求…',
  recycling: '正在更换页面会话…',
  confirming: '正在确认列表末尾…',
  cooling: '正在冷却…',
  probing: '正在探查空页…'
}

export function ConnectionPanel({
  snapshot,
  accountId,
  busy,
  operationBusy,
  login,
  probe,
  perform,
  openClassification,
  folders = [],
  foldersLoaded = true,
  exportTask,
  toggleExportPause,
  cancelExport,
  retryExport
}: {
  snapshot: Snapshot | null
  accountId: string | null
  busy: boolean
  operationBusy: boolean
  login: () => void
  probe: () => void
  perform: Perform
  openClassification: (source: 'likes' | 'favorites') => void
  folders?: FavoriteFolder[]
  foldersLoaded?: boolean
  exportTask?: ExportTaskState | null
  toggleExportPause?: () => void
  cancelExport?: () => void
  retryExport?: () => void
}) {
  const exportRunning = exportTask?.status === 'running'
  const exportPaused = exportTask?.status === 'paused'
  const exportFailed =
    !!exportTask &&
    !exportRunning &&
    !exportPaused &&
    exportTask.failed.length > 0 &&
    (exportTask.status === 'failed' || exportTask.status === 'partial')
  const exportItemFraction =
    exportRunning && exportTask && exportTask.totalBytes && exportTask.totalBytes > 0
      ? Math.min(1, exportTask.receivedBytes / exportTask.totalBytes)
      : 0
  const exportPercent = exportTask
    ? Math.min(
        100,
        Math.round(((exportTask.done + exportItemFraction) / Math.max(1, exportTask.total)) * 100)
      )
    : 0
  const aiProgress = snapshot?.aiClassification
  const aiRunning = aiProgress?.status === 'running'
  const aiPercent =
    aiProgress && aiProgress.total > 0
      ? Math.min(100, Math.round((aiProgress.current / aiProgress.total) * 100))
      : 0
  const aiHasProgress = !!aiProgress && aiProgress.total > 0
  const sync = snapshot?.favoriteSync ?? null
  const syncRunning = !!sync
  const lastSync = snapshot?.favoriteSyncLast ?? null
  const pendingWrites = snapshot?.favoriteWritePending ?? 0
  const autoContinue = snapshot?.appPreferences.autoContinueWriteback ?? false
  const syncToCloudEnabled = snapshot?.appPreferences.syncFavoritesToCloud ?? false
  // Keep the card out of the way unless sync is enabled and a writeback is running, has pending
  // work, or last failed. Once writeback finishes with nothing left to write back, hide the card.
  const showWriteback =
    syncToCloudEnabled && (!!sync || pendingWrites > 0 || lastSync?.status === 'failed')
  // Only folders that will actually receive writes: local-only folders and
  // folders with pending writes. A count mismatch alone is usually cloud-only
  // works, which writeback never deletes.
  const changedFolders = folders.filter((folder) => folder.localOnly || (folder.pendingWrites ?? 0) > 0)
  const likesRunning = snapshot?.collection?.status === 'running'
  const [now, setNow] = useState(Date.now())
  useEffect(() => {
    if (!syncRunning && !autoContinue && !likesRunning) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [syncRunning, autoContinue, likesRunning])
  const syncPercent =
    sync && sync.total > 0 ? Math.min(100, Math.round((sync.current / sync.total) * 100)) : 0
  const saveAuto = (value: boolean) => {
    void call(
      window.mylike.invoke('appPreferences', { preferences: { autoContinueWriteback: value } })
    ).catch(() => {})
    if (!value) stopAuto()
  }
  const stopAuto = () => {
    void call(window.mylike.invoke('favoriteSyncStop', {})).catch(() => {})
  }
  const startWriteback = () => {
    if (!accountId || busy || syncRunning) return
    const scope = {
      accountId,
      folderIds: changedFolders.map((folder) => folder.id),
      includeDefault: true
    }
    if (autoContinue) {
      void perform('启动自动续批', () => call(window.mylike.invoke('favoriteSyncAutoStart', scope)))
      return
    }
    void perform('写回云端收藏夹', () => call(window.mylike.invoke('favoriteSyncToCloud', scope)))
  }
  const clock = (ts: number) =>
    new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
  const elapsed = (startedAt: number) => {
    const minutes = Math.floor(Math.max(0, now - startedAt) / 60_000)
    return minutes > 0
      ? `${minutes} 分 ${Math.floor((Math.max(0, now - startedAt) % 60_000) / 1000)} 秒`
      : `${Math.floor(Math.max(0, now - startedAt) / 1000)} 秒`
  }
  const minutesLeft = (ts: number) => Math.max(1, Math.ceil((ts - now) / 60_000))
  const estimate = sync?.estimatedFinishAt
    ? `预计 ${clock(sync.estimatedFinishAt)} 完成（约 ${minutesLeft(sync.estimatedFinishAt)} 分钟）`
    : sync && !sync.autoContinue
      ? '自动续批已关闭，本批完成后停止'
      : sync
        ? '正在核对，预计完成时间计算中…'
        : lastSync?.status === 'completed'
          ? `${pendingWrites ? '最近一批' : '写回'}已完成（${clock(lastSync.at)}）${
              lastSync.message ? `；${lastSync.message}` : ''
            }${pendingWrites ? `；仍有 ${pendingWrites} 项待写回` : ''}`
          : lastSync?.status === 'stopped'
            ? '上次写回已停止'
            : lastSync?.status === 'failed'
              ? `上次写回失败：${lastSync.message ?? '未知错误'}`
              : autoContinue
                ? '自动续批已开启；开始写回后会显示预计完成时间'
                : '自动续批已关闭'
  const waitSeconds = sync?.nextBatchAt ? Math.max(0, Math.ceil((sync.nextBatchAt - now) / 1000)) : 0
  return (
    <div className="panel-scroll task-center">
      <div className="task-content">
        <HealthPanel snapshot={snapshot} accountId={accountId} login={login} probe={probe} />
        <div className="collection-tasks" aria-label="采集任务">
          {(['likes', 'favorites'] as const).map((source) => {
            const task = source === 'likes' ? snapshot?.collection : snapshot?.favorites
            const top = source === 'favorites' ? snapshot?.favoritesUpdate : null
            const running = task?.status === 'running' || top?.status === 'running'
            const title = source === 'likes' ? '喜欢列表采集' : '收藏同步'
            const label = source === 'likes' ? '自动采集任务' : '收藏同步'
            const current =
              top && (top.status === 'running' || top.updatedAt > (task?.updatedAt ?? 0)) ? top : task
            const favoritesTask = source === 'favorites' ? (current as FavoritesTask | null) : null
            const activity = source === 'likes' ? snapshot?.collectionActivity : snapshot?.favoritesActivity
            const percent =
              favoritesTask && favoritesTask.foldersTotal > 0
                ? Math.min(100, Math.round((favoritesTask.foldersDone / favoritesTask.foldersTotal) * 100))
                : 0
            const likesProgress =
              source === 'likes' && running ? (snapshot?.collectionProgress ?? null) : null
            const likesEstimated = likesProgress?.estimatedPages ?? null
            const likesPageMs = likesProgress?.pageMs ?? null
            const likesPercent =
              source === 'likes' && task && likesEstimated && likesEstimated > 0
                ? Math.min(99, Math.round((task.pages / likesEstimated) * 100))
                : 0
            const likesRemainingMs =
              source === 'likes' && task && likesEstimated !== null && likesPageMs !== null
                ? Math.max(0, likesEstimated - task.pages) * likesPageMs
                : null
            const likesEta =
              source !== 'likes' || !task || !running
                ? ''
                : likesPageMs === null
                  ? '正在估算剩余时间…'
                  : likesEstimated !== null && likesRemainingMs !== null
                    ? task.pages < likesEstimated
                      ? `平均每页约 ${(likesPageMs / 1000).toFixed(1)} 秒 · 预计剩余约 ${Math.max(1, Math.ceil(likesRemainingMs / 60_000))} 分钟（约 ${clock(now + likesRemainingMs)} 完成）`
                      : `平均每页约 ${(likesPageMs / 1000).toFixed(1)} 秒 · 已超过预估页数，剩余时间估算中…`
                    : '暂无总页数估计'
            const likesProgressText =
              source === 'likes' && task && likesProgress
                ? `已读取 ${task.pages} 页${
                    likesEstimated !== null ? `（预计共约 ${likesEstimated} 页）` : ''
                  } · 已扫描 ${task.received} 条 · 已用时 ${elapsed(likesProgress.startedAt)}`
                : ''
            return (
              <section key={source} className="simple-task" aria-label={label}>
                <div className="simple-task-heading">
                  <h2>{title}</h2>
                  <span className="task-badge">
                    {running
                      ? '进行中'
                      : current?.status === 'completed'
                        ? '已完成'
                        : current?.status === 'partial'
                          ? '部分完成'
                          : current
                            ? '已停止'
                            : '未开始'}
                  </span>
                </div>
                <div className="simple-task-body">
                  <div className="simple-task-copy">
                    <p>
                      {current ? (
                        <>
                          {'本次新增 ' + current.added + ' 条'}
                          {favoritesTask
                            ? favoritesTask.mode === 'update'
                              ? ' · 更新顶部'
                              : ' · 收藏夹 ' + favoritesTask.foldersDone + '/' + favoritesTask.foldersTotal
                            : ''}
                        </>
                      ) : source === 'likes' ? (
                        '将喜欢的作品收录到本机'
                      ) : (
                        '收录收藏作品，并同步收藏夹分组'
                      )}
                    </p>
                    {running && (activity || favoritesTask?.folderTitle || likesEta) && (
                      <span className="task-activity">
                        {favoritesTask?.folderTitle
                          ? `正在同步收藏夹「${favoritesTask.folderTitle}」`
                          : activity
                            ? activityText[activity]
                            : ''}
                        {likesEta ? `${activity ? ' · ' : ''}${likesEta}` : ''}
                      </span>
                    )}
                    {likesProgressText && <span className="task-activity">{likesProgressText}</span>}
                  </div>
                  <CollectionActions
                    snapshot={snapshot}
                    accountId={accountId}
                    source={source}
                    busy={busy}
                    perform={perform}
                  />
                </div>
                {source === 'favorites' && <FavoriteIssues task={snapshot?.favorites ?? null} />}
                {running ? (
                  favoritesTask && favoritesTask.foldersTotal > 0 ? (
                    <div
                      className="task-progress"
                      role="progressbar"
                      aria-label="收藏夹同步进度"
                      aria-valuemin={0}
                      aria-valuemax={favoritesTask.foldersTotal}
                      aria-valuenow={favoritesTask.foldersDone}
                    >
                      <span style={{ width: `${percent}%` }} />
                    </div>
                  ) : source === 'likes' && task && likesEstimated && likesEstimated > 0 ? (
                    <div
                      className="task-progress"
                      role="progressbar"
                      aria-label="喜欢采集进度"
                      aria-valuemin={0}
                      aria-valuemax={likesEstimated}
                      aria-valuenow={Math.min(task.pages, likesEstimated)}
                    >
                      <span style={{ width: `${likesPercent}%` }} />
                    </div>
                  ) : (
                    <div className="task-working" role="progressbar" aria-label={title + '进度'} />
                  )
                ) : null}
              </section>
            )
          })}
          {showWriteback && (
            <section className="simple-task" aria-label="写回云端">
              <div className="simple-task-heading">
                <h2>写回云端</h2>
                <span
                  className={`task-badge${sync ? ' running' : lastSync?.status === 'failed' ? ' attention' : ''}`}
                >
                  {sync
                    ? sync.phase === 'waiting'
                      ? '等待中'
                      : '进行中'
                    : lastSync?.status === 'failed'
                      ? '上次失败'
                      : pendingWrites
                        ? '待写回'
                        : '未开始'}
                </span>
              </div>
              <div className="simple-task-body">
                <div className="simple-task-copy">
                  <p>
                    {sync
                      ? sync.phase === 'checking'
                        ? `第 ${sync.batch} 批 · 正在核对云端收藏夹…`
                        : sync.phase === 'waiting'
                          ? `第 ${sync.batch} 批已完成 · ${waitSeconds} 秒后开始下一批`
                          : `第 ${sync.batch} 批 · 已处理 ${sync.current}/${sync.total} 项（${syncPercent}%）`
                      : pendingWrites
                        ? `有 ${pendingWrites} 项本地改动等待写回`
                        : '本地改动已全部写回'}
                  </p>
                  {sync && sync.phase === 'writing' && (
                    <span className="task-activity">剩余约 {sync.scopeRemaining} 项</span>
                  )}
                </div>
                <div className="writeback-controls" role="group" aria-label="写回云端控制">
                  <div className="writeback-auto-box">
                    <span>自动续批</span>
                    <Select
                      label="自动续批"
                      value={autoContinue ? 'on' : 'off'}
                      options={[
                        { value: 'on', label: '已开启' },
                        { value: 'off', label: '已关闭' }
                      ]}
                      hideValue
                      onChange={(value) => saveAuto(value === 'on')}
                    />
                  </div>
                  <button
                    type="button"
                    disabled={!accountId || busy || syncRunning || !foldersLoaded}
                    onClick={startWriteback}
                    title={
                      autoContinue
                        ? '把有待写回改动的收藏夹与默认收藏写回抖音，并自动继续后续批次'
                        : '把有待写回改动的收藏夹与默认收藏写回抖音'
                    }
                  >
                    <Play size={15} />
                    开始
                  </button>
                  <button
                    type="button"
                    disabled={!syncRunning}
                    onClick={stopAuto}
                    title="停止当前批次及后续批次"
                  >
                    <Square size={15} />
                    停止
                  </button>
                </div>
              </div>
              {sync?.autoContinue ? (
                <p className="task-note">自动续批设置与批次间隔修改会在下一批生效。</p>
              ) : null}
              <p className="task-note">{estimate}</p>
              {sync ? (
                sync.phase === 'checking' ? (
                  <div className="task-working" role="progressbar" aria-label="正在核对云端收藏夹" />
                ) : (
                  <div
                    className="task-progress"
                    role="progressbar"
                    aria-label="写回云端进度"
                    aria-valuemin={0}
                    aria-valuemax={sync.total}
                    aria-valuenow={sync.current}
                  >
                    <span style={{ width: `${syncPercent}%` }} />
                  </div>
                )
              ) : null}
            </section>
          )}
          <section className="simple-task" aria-label="AI 自动分类进度">
            <div className="simple-task-heading">
              <h2>AI 自动分类</h2>
              <span className={`task-badge${aiRunning ? ' running' : ''}`}>
                {aiRunning
                  ? '进行中'
                  : aiProgress?.status === 'completed'
                    ? '已完成'
                    : aiProgress?.status === 'failed'
                      ? '失败'
                      : aiProgress?.status === 'stopped'
                        ? '已停止'
                        : '未开始'}
              </span>
            </div>
            <div className="simple-task-body">
              <div className="simple-task-copy">
                <p>
                  {aiProgress
                    ? `${aiProgress.phase}${
                        aiHasProgress
                          ? ` · ${aiProgress.current}/${aiProgress.total} 条（${aiPercent}%）`
                          : ''
                      }`
                    : '选择喜欢或收藏作品，分析后添加到勾选的收藏夹'}
                </p>
                {aiProgress?.status === 'failed' && aiProgress.error && (
                  <p className="task-problem" role="alert">
                    {aiProgress.error}
                  </p>
                )}
              </div>
              <div className="simple-task-actions">
                <button
                  disabled={!accountId || busy || aiRunning}
                  onClick={() => openClassification('likes')}
                  title="分析喜欢的作品，并添加到选中的收藏夹"
                >
                  <FolderPlus size={15} />
                  添加喜欢
                </button>
                <button
                  disabled={!accountId || busy || aiRunning}
                  onClick={() => openClassification('favorites')}
                  title="分析已收藏的作品，并分类到选中的收藏夹"
                >
                  <Sparkles size={15} />
                  收藏分类
                </button>
              </div>
            </div>
            {aiHasProgress ? (
              <div
                className={`task-progress${aiProgress?.status === 'failed' ? ' failed' : ''}`}
                role="progressbar"
                aria-label="AI 自动分类进度"
                aria-valuemin={0}
                aria-valuemax={aiProgress.total}
                aria-valuenow={aiProgress.current}
              >
                <span style={{ width: `${aiPercent}%` }} />
              </div>
            ) : aiRunning ? (
              <div className="task-working" role="progressbar" aria-label="AI 自动分类进度" />
            ) : null}
          </section>
          {exportTask && (
            <section className="simple-task" aria-label="下载导出">
              <div className="simple-task-heading">
                <h2>下载导出</h2>
                <span
                  className={`task-badge${exportRunning || exportPaused ? ' running' : exportTask.status === 'failed' || exportTask.status === 'partial' ? ' attention' : ''}`}
                >
                  {exportTask.status === 'running'
                    ? '进行中'
                    : exportTask.status === 'paused'
                      ? '已暂停'
                      : exportTask.status === 'completed'
                        ? '已完成'
                        : exportTask.status === 'partial'
                          ? '部分完成'
                          : exportTask.status === 'cancelled'
                            ? '已终止'
                            : '失败'}
                </span>
              </div>
              <div className="simple-task-body">
                <div className="simple-task-copy">
                  <p>
                    {exportTask.title}
                    {exportRunning || exportPaused
                      ? ` · 已完成 ${exportTask.done}/${exportTask.total} 条`
                      : ` · 成功 ${exportTask.succeeded}/${exportTask.total} 条`}
                    {(exportRunning || exportPaused) && exportTask.retryRound > 0
                      ? ` · 正在自动重试失败项（${exportTask.retryRound}/${exportTask.retryTotal}）`
                      : ''}
                  </p>
                  {(exportRunning || exportPaused) && exportTask.currentTitle && (
                    <span className="task-activity">
                      当前：{exportTask.currentTitle}
                      {exportTask.totalBytes
                        ? `（${formatBytes(exportTask.receivedBytes)} / ${formatBytes(exportTask.totalBytes)}）`
                        : ''}
                    </span>
                  )}
                  {exportTask.failed.length > 0 && (
                    <details className="favorite-sync-issues">
                      <summary>{exportTask.failed.length} 条失败</summary>
                      <ul>
                        {exportTask.failed.map((item) => (
                          <li key={item.workId}>
                            <small>
                              {item.workId}：{item.message}
                            </small>
                          </li>
                        ))}
                      </ul>
                    </details>
                  )}
                </div>
                {(exportRunning || exportPaused || (exportFailed && retryExport)) && (
                  <div className="simple-task-actions">
                    {exportRunning || exportPaused ? (
                      <>
                        <button type="button" onClick={toggleExportPause}>
                          {exportPaused ? <Play size={15} /> : <Pause size={15} />}
                          {exportPaused ? '继续' : '暂停'}
                        </button>
                        <button type="button" onClick={cancelExport}>
                          <Square size={15} />
                          终止
                        </button>
                      </>
                    ) : (
                      <button type="button" onClick={retryExport}>
                        <RotateCw size={15} />
                        重试失败项
                      </button>
                    )}
                  </div>
                )}
              </div>
              <div
                className={`task-progress${exportTask.status === 'failed' ? ' failed' : ''}`}
                role="progressbar"
                aria-label="下载导出进度"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={exportPercent}
              >
                <span style={{ width: `${exportPercent}%` }} />
              </div>
            </section>
          )}
        </div>
        <UnlikePanel
          key={accountId ?? 'no-account'}
          accountId={accountId}
          latest={snapshot?.unlike ?? null}
          busy={operationBusy}
          resumeDisabled={busy}
          perform={perform}
          recovery={snapshot?.recovery}
          accessChecks={snapshot?.accessChecks}
          login={login}
        />
        <details className="task-tools">
          <summary>诊断与运行记录</summary>
          <div className="task-tools-content">
            <RuntimeHistory accountId={accountId} revision={snapshot} />
          </div>
        </details>
      </div>
    </div>
  )
}
