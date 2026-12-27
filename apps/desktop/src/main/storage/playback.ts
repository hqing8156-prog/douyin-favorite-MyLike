import type { DatabaseSync } from 'node:sqlite'
import { randomInt, randomUUID } from 'node:crypto'
import { playbackPreferencesSchema, type Filter, type QueueState, type Work } from '../../shared/contracts'
import { readPlaybackPreferences } from '../../shared/preferences'
import type { Inputs, Replies } from './protocol'
import { AppError } from '../errors'
import { ensureLikedFallback, likedOrderJoin } from './liked-order'
import { titleSortKey } from '../../shared/title-sort-key'

type Method =
  | 'queueState'
  | 'queueCreate'
  | 'queueMode'
  | 'queueResume'
  | 'queueMove'
  | 'queueProgress'
  | 'queueEnd'
  | 'queueReplay'
  | 'queueDismiss'
  | 'queueItems'
  | 'playbackPreferences'
type Row = {
  id: string
  accountId: string
  source: QueueState['source']
  mode: QueueState['mode']
  currentIndex: number
  total: number
  revision: number
  seconds: number
  slide: number
  musicSeconds: number
  completed: number
  progressSequence: number
}
export class PlaybackStore {
  constructor(
    private readonly db: DatabaseSync,
    private readonly filter: (filter: Filter) => { from: string; params: (string | number)[]; order: string },
    private readonly transaction: <T>(action: () => T) => T
  ) {}
  private row(accountId: string, queueId?: string, revision?: number): Row {
    const row = this.db
      .prepare('SELECT * FROM playback_queues WHERE accountId=?')
      .get(accountId) as unknown as Row | undefined
    if (!row || (queueId && row.id !== queueId) || (revision !== undefined && row.revision !== revision))
      throw new AppError('QUEUE_CHANGED', '播放队列已变化，旧操作已忽略。')
    return row
  }
  private work(queueId: string, index: number): Work | null {
    const row = this.db
      .prepare(
        'SELECT w.* FROM playback_items q JOIN works w ON w.id=q.workId WHERE q.queueId=? AND q.position=?'
      )
      .get(queueId, index)
    return row ? ({ ...row, isLive: !!row.isLive } as unknown as Work) : null
  }
  private state(row: Row): QueueState {
    const work = this.work(row.id, row.currentIndex)
    if (!work) throw new AppError('STORAGE_ERROR', '队列内容无法读取，原数据已保留。')
    return {
      queueId: row.id,
      accountId: row.accountId,
      revision: row.revision,
      mode: row.mode,
      source: row.source,
      index: row.currentIndex,
      total: row.total,
      completed: !!row.completed,
      position: { seconds: row.seconds, slide: row.slide, musicSeconds: row.musicSeconds },
      work,
      next: this.work(row.id, row.currentIndex + 1)
    }
  }
  call<K extends Method>(method: K, input: Inputs[K]): Replies[K] {
    return this.dispatch(method, input) as Replies[K]
  }
  private dispatch(method: Method, input: any): unknown {
    if (method === 'playbackPreferences') {
      if (input.preferences) {
        const value = playbackPreferencesSchema.parse(input.preferences)
        this.db
          .prepare(
            "INSERT INTO settings(key,value) VALUES('playback',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value"
          )
          .run(JSON.stringify(value))
        return value
      }
      const row = this.db.prepare("SELECT value FROM settings WHERE key='playback'").get()
      try {
        return readPlaybackPreferences(row ? JSON.parse(String(row.value)) : {})
      } catch {
        throw new AppError('SETTINGS_ERROR', '播放设置无法读取，原设置已保留。')
      }
    }
    if (method === 'queueState') {
      const row = this.db
        .prepare('SELECT * FROM playback_queues WHERE accountId=?')
        .get(input.accountId) as unknown as Row | undefined
      return row ? this.state(row) : null
    }
    if (method === 'queueCreate')
      return this.transaction(() => {
        let ids: string[]
        if (input.source.type === 'filter') {
          const { from, params, order } = this.filter({ ...input.source.filter, accountId: input.accountId })
          ids = this.db
            .prepare(`SELECT w.id ${from} ${order} LIMIT 100001`)
            .all(...params)
            .map((row) => String(row.id))
        } else {
          const table = input.source.source === 'favorites' ? 'saved_items' : 'account_items'
          const liked = input.source.sort === 'liked'
          if (liked) ensureLikedFallback(this.db, input.accountId)
          const find = this.db.prepare(
            `SELECT w.id,w.title,w.publishedAt,w.diggCount,w.durationMs,a.firstSeen${liked ? ',k.anchorRank,k.side,k.basis,k.timeValue' : ''} FROM works w JOIN ${table} a ON a.workId=w.id ${liked ? likedOrderJoin : ''} WHERE a.accountId=? AND w.id=?`
          )
          const rows = [...new Set<string>(input.source.ids)].map((id) => {
            const row = find.get(input.accountId, id)
            if (!row) throw new AppError('WORK_NOT_FOUND', '部分条目已不在当前账号列表，请刷新选择。')
            return row as {
              id: string
              title: string
              publishedAt: number
              diggCount?: number | null
              durationMs?: number | null
              firstSeen: number
              anchorRank?: number | null
              side?: number | null
              basis?: number | null
              timeValue?: number | null
            }
          })
          const asc = input.source.direction === 'asc'
          // `desc` puts larger values first, so its comparator sign is negated.
          const dir = asc ? 1 : -1
          // Missing values (unknown like count, unranked likes) stay last in both directions.
          const byValue = (x: number | null | undefined, y: number | null | undefined) => {
            if (x === null || x === undefined) return y === null || y === undefined ? 0 : 1
            if (y === null || y === undefined) return -1
            return (x - y) * dir
          }
          const byTitle = (x: string, y: string) => {
            const kx = titleSortKey(x)
            const ky = titleSortKey(y)
            if (!kx && !ky) return 0
            if (!kx) return 1
            if (!ky) return -1
            return kx === ky ? 0 : (kx < ky ? -1 : 1) * dir
          }
          /**
           * Mirrors `likedOrderSort`: anchor rank, side, basis and time value
           * form the fallback key written by `ensureLikedFallback`; ascending
           * simply reverses the descending comparison.
           */
          const byLikedDesc = (
            a: {
              anchorRank?: number | null
              side?: number | null
              basis?: number | null
              timeValue?: number | null
              id: string
            },
            b: {
              anchorRank?: number | null
              side?: number | null
              basis?: number | null
              timeValue?: number | null
              id: string
            }
          ) => {
            const rank = (a.anchorRank ?? 0) - (b.anchorRank ?? 0)
            if (rank) return rank
            const side = (a.side ?? 0) - (b.side ?? 0)
            if (side) return side
            const basis = (a.basis ?? 0) - (b.basis ?? 0)
            if (basis) return basis
            const time = (b.timeValue ?? 0) - (a.timeValue ?? 0)
            if (time) return time
            return a.id < b.id ? 1 : a.id > b.id ? -1 : 0
          }
          rows.sort((a, b) => {
            if (liked) {
              const order = byLikedDesc(a, b)
              if (order) return asc ? -order : order
            }
            const primary =
              input.source.sort === 'digg'
                ? byValue(a.diggCount, b.diggCount)
                : input.source.sort === 'collected'
                  ? byValue(a.firstSeen, b.firstSeen)
                  : input.source.sort === 'duration'
                    ? byValue(a.durationMs || null, b.durationMs || null)
                    : input.source.sort === 'name'
                      ? byTitle(a.title, b.title)
                      : byValue(a.publishedAt, b.publishedAt)
            if (primary) return primary
            return (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) * -dir
          })
          ids = rows.map((row) => row.id)
        }
        if (!ids.length) throw new AppError('EMPTY_QUEUE', '当前范围没有可播放的条目。')
        if (ids.length > 100000)
          throw new AppError('QUEUE_TOO_LARGE', '一次最多播放 10 万条，请缩小筛选范围。')
        if (input.startWorkId && !ids.includes(input.startWorkId))
          throw new AppError('WORK_NOT_FOUND', '点播作品已不在当前筛选范围，请刷新后重试。')
        if (input.mode === 'shuffle') {
          for (let i = ids.length - 1; i > 0; i--) {
            const j = randomInt(i + 1)
            ;[ids[i], ids[j]] = [ids[j]!, ids[i]!]
          }
          if (input.startWorkId) {
            ids.splice(ids.indexOf(input.startWorkId), 1)
            ids.unshift(input.startWorkId)
          }
        } else if (input.mode === 'reverse') {
          ids.reverse()
        }
        const id = randomUUID(),
          index = input.startWorkId ? ids.indexOf(input.startWorkId) : 0
        this.db.prepare('DELETE FROM playback_queues WHERE accountId=?').run(input.accountId)
        this.db
          .prepare(
            'INSERT INTO playback_queues(id,accountId,mode,currentIndex,total,updatedAt,source) VALUES(?,?,?,?,?,?,?)'
          )
          .run(
            id,
            input.accountId,
            input.mode,
            index,
            ids.length,
            Date.now(),
            input.source.type === 'filter'
              ? (input.source.filter.source ?? 'likes')
              : (input.source.source ?? 'likes')
          )
        const insert = this.db.prepare(
          'INSERT INTO playback_items(queueId,position,workId,basePosition) VALUES(?,?,?,?)'
        )
        ids.forEach((workId, index) => insert.run(id, index, workId, index))
        this.db.exec(
          'DELETE FROM works WHERE NOT EXISTS(SELECT 1 FROM account_items a WHERE a.workId=works.id) AND NOT EXISTS(SELECT 1 FROM playback_items q WHERE q.workId=works.id) AND NOT EXISTS(SELECT 1 FROM saved_items s WHERE s.workId=works.id)'
        )
        return this.state(this.row(input.accountId, id))
      })
    if (method === 'queueMode')
      return this.transaction(() => {
        const row = this.row(input.accountId, input.queueId)
        if (row.mode === input.mode) return this.state(row)
        const items = this.db
          .prepare('SELECT workId,basePosition FROM playback_items WHERE queueId=? ORDER BY position')
          .all(row.id) as { workId: string; basePosition: number }[]
        const currentWorkId = items[row.currentIndex]?.workId
        const order = [...items].sort((a, b) => a.basePosition - b.basePosition)
        if (input.mode === 'reverse') order.reverse()
        else if (input.mode === 'shuffle') {
          for (let i = order.length - 1; i > 0; i--) {
            const j = randomInt(i + 1)
            ;[order[i], order[j]] = [order[j]!, order[i]!]
          }
        }
        // Park every position on a negative value first so the rewrite never
        // collides with playback_items' (queueId, position) primary key.
        this.db.prepare('UPDATE playback_items SET position=-position-1 WHERE queueId=?').run(row.id)
        const place = this.db.prepare('UPDATE playback_items SET position=? WHERE queueId=? AND workId=?')
        order.forEach((item, index) => place.run(index, row.id, item.workId))
        const index = Math.max(
          0,
          currentWorkId ? order.findIndex((item) => item.workId === currentWorkId) : 0
        )
        this.db
          .prepare('UPDATE playback_queues SET mode=?,currentIndex=?,updatedAt=? WHERE id=?')
          .run(input.mode, index, Date.now(), row.id)
        return this.state(this.row(input.accountId, row.id))
      })
    if (method === 'queueItems') {
      const row = this.row(input.accountId, input.queueId)
      const items = this.db
        .prepare(
          'SELECT q.position,w.* FROM playback_items q JOIN works w ON w.id=q.workId WHERE q.queueId=? ORDER BY q.position LIMIT ? OFFSET ?'
        )
        .all(row.id, input.limit, input.offset)
        .map(({ position, ...work }) => ({
          index: Number(position),
          work: { ...work, isLive: !!work.isLive }
        }))
      return { items, total: row.total }
    }
    return this.transaction(() => {
      const row = this.row(
        input.accountId,
        input.queueId,
        ['queueResume', 'queueMove'].includes(method) ? undefined : input.revision
      )
      let index = row.currentIndex,
        seconds = row.seconds,
        slide = row.slide,
        musicSeconds = row.musicSeconds,
        completed = row.completed,
        revision = row.revision,
        sequence = row.progressSequence
      if (method === 'queueProgress') {
        if (input.sequence <= sequence || completed) return this.state(row)
        ;({ seconds, slide, musicSeconds } = input.position)
        sequence = input.sequence
      } else if (method === 'queueResume') {
        if (completed) throw new AppError('QUEUE_FINISHED', '本轮已播放完毕，可以重新创建队列。')
        revision++
        sequence = 0
      } else if (method === 'queueMove') {
        index = input.target === 'next' ? index + 1 : input.target === 'previous' ? index - 1 : input.target
        if (index < 0 || index >= row.total) throw new AppError('QUEUE_BOUNDARY', '已经到达队列边界。')
        seconds = slide = musicSeconds = sequence = completed = 0
        revision++
      } else if (method === 'queueReplay') {
        seconds = slide = musicSeconds = sequence = completed = 0
        revision++
      } else if (method === 'queueDismiss') {
        completed = 1
        revision++
      } else if (method === 'queueEnd') {
        if (input.advance && index + 1 < row.total) {
          index++
          seconds = slide = musicSeconds = completed = 0
        } else {
          completed = 1
          ;({ seconds, slide, musicSeconds } = input.position)
        }
        revision++
        sequence = 0
      }
      this.db
        .prepare(
          'UPDATE playback_queues SET currentIndex=?,seconds=?,slide=?,musicSeconds=?,completed=?,revision=?,progressSequence=?,updatedAt=? WHERE id=? AND accountId=?'
        )
        .run(
          index,
          seconds,
          slide,
          musicSeconds,
          completed,
          revision,
          sequence,
          Date.now(),
          row.id,
          row.accountId
        )
      return this.state(this.row(row.accountId, row.id))
    })
  }
}
