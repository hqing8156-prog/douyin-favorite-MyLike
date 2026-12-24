import { randomUUID } from 'node:crypto'
import type { Account, CollectionOrigin, CollectionTask, Snapshot } from '../shared/contracts'
import type { Database } from './storage/client'
import type { DouyinEngine } from './douyin/engine'
import { parseLikedPage } from './douyin/parse'
import { AppError, publicError } from './errors'
import { PageProgress, EndConfirmation, EmptyPageTraversal } from './read-recovery'
import { collectionPolicy as policy } from './collection-policy'
import { readRecovery } from './recovery'
import type { RuntimeEventInput } from '../shared/runtime-events'

type Runner = <T>(
  accountId: string,
  operation: (check: () => void) => Promise<T>,
  background?: boolean
) => Promise<T>
type Policy = typeof policy

export class CollectionService {
  private controller: AbortController | null = null
  private loop: Promise<void> | null = null
  private current: CollectionTask | null = null
  activity: Snapshot['collectionActivity'] = null
  private pageTimes: number[] = []
  private startedAt = 0
  private estimatedPages: number | null = null
  constructor(
    private readonly db: Pick<Database, 'call'>,
    private readonly engine: Pick<DouyinEngine, 'request' | 'cancel' | 'release' | 'snapshot'> &
      Partial<Pick<DouyinEngine, 'assertAvailable'>>,
    private readonly run: Runner,
    private readonly identity: (accountId: string, check: () => void) => Promise<Account>,
    private readonly changed: (committed?: boolean) => void,
    private readonly timing: Policy = policy,
    private readonly report: (accountId: string, event: RuntimeEventInput) => void = () => {},
    private readonly log: (line: string) => void = () => {},
    private readonly onFullTraversalComplete: (accountId: string) => void = () => {}
  ) {}
  get running(): boolean {
    return !!this.loop
  }
  /** Timing and size estimate for the running task; null when idle. */
  get progress(): Snapshot['collectionProgress'] {
    if (!this.loop) return null
    const recent = this.pageTimes.slice(-12)
    const pageMs =
      recent.length >= 2 ? Math.round((recent[recent.length - 1]! - recent[0]!) / (recent.length - 1)) : null
    return { startedAt: this.startedAt, pageMs, estimatedPages: this.estimatedPages }
  }
  private async estimate(accountId: string): Promise<number | null> {
    try {
      const info = await this.db.call('collectionEstimate', { accountId })
      const fromLikes = info.likes > 0 ? Math.ceil(info.likes / 18) : 0
      const pages = Math.max(fromLikes, info.lastFullPages ?? 0)
      return pages > 0 ? pages : null
    } catch {
      return null
    }
  }
  private launch(task: CollectionTask, estimatedPages: number | null): void {
    this.current = task
    this.pageTimes = []
    this.startedAt = Date.now()
    this.estimatedPages = estimatedPages
    const controller = new AbortController()
    this.controller = controller
    this.loop = this.collect(task, controller.signal).finally(() => {
      const finished = this.current
      this.activity = null
      this.pageTimes = []
      this.estimatedPages = null
      this.loop = null
      this.controller = null
      this.changed()
      // After a completed full traversal the like list has been read end to
      // end; check the remaining works without an order position for
      // availability. Wait until the loop is cleared so the check task can
      // take over without pausing this collected task.
      if (finished?.status === 'completed' && finished.mode === 'full')
        this.onFullTraversalComplete(finished.accountId)
    })
    this.changed()
  }
  async start(
    accountId: string,
    mode: CollectionTask['mode'],
    origin: CollectionOrigin | null = null
  ): Promise<CollectionTask> {
    if (this.loop) throw new AppError('BUSY', '请先暂停或停止现有采集任务。')
    this.engine.assertAvailable?.(accountId, 'likes')
    const previous = await this.db.call('collection', { accountId })
    if (mode === 'update' && previous && previous.status !== 'completed')
      return this.control(accountId, previous.id, 'resume')
    if (mode === 'incremental' && previous?.mode === 'incremental' && previous.status !== 'completed')
      return this.control(accountId, previous.id, 'resume')
    const estimated = await this.estimate(accountId)
    const task = await this.db.call('startCollection', { accountId, id: randomUUID(), mode, origin })
    this.launch(task, estimated)
    return task
  }
  async control(
    accountId: string,
    taskId: string,
    action: 'pause' | 'resume' | 'stop'
  ): Promise<CollectionTask> {
    if (action === 'resume') {
      if (this.loop) throw new AppError('BUSY', '采集任务正在收口，请稍后继续。')
      this.engine.assertAvailable?.(accountId, 'likes')
      const estimated = await this.estimate(accountId)
      const task = await this.db.call('updateCollection', {
        accountId,
        taskId,
        status: 'running',
        reason: null
      })
      this.launch(task, estimated)
      return task
    }
    const ownsLoop = this.current?.id === taskId && this.current.accountId === accountId
    if (ownsLoop) {
      this.controller?.abort()
      // A pause must not cancel a foreground media request which owns the lane.
      if (this.activity === 'requesting') this.engine.cancel()
    }
    const task = await this.db.call('updateCollection', {
      accountId,
      taskId,
      status: action === 'pause' ? 'paused' : 'stopped',
      reason: action === 'pause' ? '已暂停，可继续已保存进度。' : '已停止，不会自动重启；仍可手动继续。'
    })
    if (ownsLoop) await this.loop
    this.changed()
    return task
  }
  async pause(): Promise<void> {
    if (this.loop && this.current) await this.control(this.current.accountId, this.current.id, 'pause')
  }
  private async wait(ms: number, signal: AbortSignal): Promise<void> {
    if (signal.aborted) return
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      signal.addEventListener('abort', done, { once: true })
    })
  }
  private async collect(initial: CollectionTask, signal: AbortSignal): Promise<void> {
    const progress = new PageProgress()
    const ending = new EndConfirmation()
    let traversal = new EmptyPageTraversal(initial.cursor)
    let task = initial,
      retries = 0,
      segmentPages = 0,
      segmentStart = Date.now()
    const noAvailableItems =
      '平台暂未返回可采集内容，可能是临时限制或内容不可访问，尚未确认末尾。断点已保留，请稍后继续。'
    const valid = () => {
      if (signal.aborted) throw new AppError('CANCELLED', '采集已停止。')
    }
    const originText = (origin: CollectionTask['origin']) =>
      origin === 'rescan' ? '重新扫描列表' : origin === 'like-order' ? '补齐点赞顺序' : '完整采集'
    if (task.mode === 'full')
      this.log(`开始完整扫描（来源：${originText(task.origin)}），起始断点 ${task.cursor}。`)
    while (!signal.aborted && task.status === 'running') {
      try {
        this.engine.assertAvailable?.(task.accountId, 'likes')
        const recycled =
          segmentPages >= this.timing.pagesPerSegment || Date.now() - segmentStart >= this.timing.segmentMs
        if (recycled) {
          this.activity = 'recycling'
          this.changed()
          await this.run(
            task.accountId,
            async (check) => {
              check()
              valid()
              if (this.engine.snapshot().status !== 'visible') this.engine.release()
            },
            true
          )
          await this.wait(this.timing.cooldown, signal)
          valid()
          segmentPages = 0
          segmentStart = Date.now()
        }
        this.activity = 'waiting'
        this.changed()
        const saved = await this.run(
          task.accountId,
          async (check) => {
            const guard = () => {
              check()
              valid()
            }
            guard()
            this.activity = 'requesting'
            this.changed()
            try {
              const account = await this.identity(task.accountId, guard)
              guard()
              const page = parseLikedPage(
                await this.engine.request(task.accountId, 'likes', {
                  sec_user_id: account.remoteId!,
                  max_cursor: traversal.cursor,
                  min_cursor: '0',
                  count: '18',
                  publish_video_strategy_type: '2',
                  pc_client_type: '1'
                }),
                { allowEmpty: true }
              )
              guard()
              const confirmed = ending.check(
                `${task.phase}:${traversal.cursor}`,
                page.items.map((item) => item.id),
                page.hasMore
              )
              if (page.hasMore && !page.items.length) {
                traversal.check(page.cursor)
                this.activity = 'probing'
                return null
              }
              if (!confirmed) {
                this.activity = 'confirming'
                this.report(task.accountId, {
                  kind: 'task',
                  message: '喜欢采集收到结束标记，稍后在同一断点再次确认。'
                })
                this.changed()
                return null
              }
              progress.check(
                task.phase,
                page.items.map((item) => item.id),
                page.hasMore
              )
              const saved = await this.db.call('saveCollectionPage', {
                accountId: task.accountId,
                taskId: task.id,
                remoteId: account.remoteId!,
                checkpointCursor: task.cursor,
                requestCursor: traversal.cursor,
                traversedCursors: traversal.requests,
                ...page
              })
              this.changed(true)
              return saved
            } finally {
              if (this.activity !== 'confirming' && this.activity !== 'probing') this.activity = 'waiting'
            }
          },
          true
        )
        if (saved) {
          if (task.mode === 'full' && saved.addedWorkIds.length)
            this.log(
              `第 ${saved.pages} 页：新增 ${saved.addedWorkIds.length} 条作品：${saved.addedWorkIds.join(', ')}`
            )
          if (task.mode === 'full' && saved.status === 'completed')
            this.log(
              `完整扫描结束（${originText(task.origin)}）：共 ${saved.pages} 页，扫描 ${saved.received} 条，新增 ${saved.added} 条；` +
                `无法补齐点赞顺序的作品 ${saved.unfillableWorkIds.length} 条${
                  saved.unfillableWorkIds.length ? '：' + saved.unfillableWorkIds.join(', ') : ''
                }` +
                `；本次新增整合进待检测的作品 ${saved.traversalAddedWorkIds.length} 条${
                  saved.traversalAddedWorkIds.length ? '：' + saved.traversalAddedWorkIds.join(', ') : ''
                }`
            )
          this.pageTimes.push(Date.now())
          task = saved
          traversal = new EmptyPageTraversal(task.cursor)
          retries = 0
        }
        this.current = task
        segmentPages++
        this.changed()
        if (task.status === 'running')
          await this.wait(saved ? this.timing.interval : this.timing.retry, signal)
      } catch (error) {
        if (signal.aborted) return
        const detail = publicError(error)
        ending.reset()
        traversal = new EmptyPageTraversal(task.cursor)
        const recovery = readRecovery({
          source: 'likes',
          code: detail.code,
          retries,
          baseDelay: this.timing.retry,
          visible: this.engine.snapshot().status === 'visible'
        })
        if (recovery) {
          this.activity = recovery.activity
          this.changed()
          if (recovery.rebuild) {
            try {
              await this.run(
                task.accountId,
                async (check) => {
                  check()
                  valid()
                  this.engine.release()
                },
                true
              )
            } catch {
              if (signal.aborted) return
            }
          }
          retries++
          await this.wait(recovery.delay, signal)
          continue
        }
        try {
          await this.db.call('updateCollection', {
            accountId: task.accountId,
            taskId: task.id,
            status: 'paused',
            reason: ['EMPTY_PAGE', 'EMPTY_RESPONSE'].includes(detail.code)
              ? noAvailableItems
              : detail.message,
            errorCode: ['EMPTY_PAGE', 'EMPTY_RESPONSE', 'EMPTY_PAGE_LIMIT'].includes(detail.code)
              ? 'NO_AVAILABLE_ITEMS'
              : detail.code
          })
          if (task.mode === 'full') this.log(`扫描暂停：${detail.message}（断点 ${task.cursor}）。`)
        } catch {
          console.error('[MyLike] Collection paused; progress could not be updated.')
        }
        return
      }
    }
  }
}
