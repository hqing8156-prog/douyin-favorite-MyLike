import type { DatabaseSync } from 'node:sqlite'
import type { CollectionTask, Work } from '../../shared/contracts'

// Store the order observed while reading the likes list separately from work rows.
export const likedOrderSchema = `
CREATE TABLE IF NOT EXISTS liked_order (
  accountId TEXT NOT NULL,
  workId TEXT NOT NULL,
  generation INTEGER NOT NULL,
  position INTEGER NOT NULL,
  PRIMARY KEY(accountId, workId),
  FOREIGN KEY(accountId, workId) REFERENCES account_items(accountId, workId) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS liked_order_position ON liked_order(accountId, generation DESC, position);
CREATE TABLE IF NOT EXISTS liked_order_progress (
  taskId TEXT NOT NULL REFERENCES collection_tasks(id) ON DELETE CASCADE,
  phase TEXT NOT NULL,
  generation INTEGER NOT NULL,
  nextPosition INTEGER NOT NULL,
  PRIMARY KEY(taskId, phase)
);
CREATE TABLE IF NOT EXISTS liked_order_unfillable (
  accountId TEXT NOT NULL,
  workId TEXT NOT NULL,
  recordedAt INTEGER NOT NULL,
  PRIMARY KEY(accountId, workId)
);
CREATE TABLE IF NOT EXISTS liked_order_tail_confirmed (
  accountId TEXT NOT NULL,
  workId TEXT NOT NULL,
  confirmedAt INTEGER NOT NULL,
  PRIMARY KEY(accountId, workId)
);
CREATE TABLE IF NOT EXISTS liked_order_tail_extra (
  accountId TEXT NOT NULL,
  workId TEXT NOT NULL,
  recordedAt INTEGER NOT NULL,
  PRIMARY KEY(accountId, workId)
);
CREATE TABLE IF NOT EXISTS liked_fallback_keys (
  accountId TEXT NOT NULL,
  workId TEXT NOT NULL,
  anchorRank INTEGER NOT NULL,
  side INTEGER NOT NULL,
  basis INTEGER NOT NULL,
  timeValue INTEGER NOT NULL,
  PRIMARY KEY(accountId, workId)
);
`
export const likedOrderJoin =
  'LEFT JOIN liked_order l ON l.accountId=a.accountId AND l.workId=a.workId LEFT JOIN liked_order_unfillable u ON u.accountId=a.accountId AND u.workId=a.workId LEFT JOIN liked_fallback_keys k ON k.accountId=a.accountId AND k.workId=a.workId'

/**
 * Works without a current likes order use a fallback key (see
 * `ensureLikedFallback`): their key interleaves them into the ordered works by
 * their publish time or first-seen time instead of piling them at one end.
 */
export function likedOrderSort(direction: 'desc' | 'asc' = 'desc'): string {
  return direction === 'asc'
    ? 'ORDER BY k.anchorRank DESC,k.side DESC,k.basis DESC,k.timeValue ASC,w.id ASC'
    : 'ORDER BY k.anchorRank,k.side,k.basis,k.timeValue DESC,w.id DESC'
}

/** A first-seen day with at least this many unordered works uses publish time instead. */
export const LIKED_FALLBACK_BATCH = 50

/**
 * The generation of the latest complete likes traversal (补齐点赞顺序 /
 * 重新扫描列表). Falls back to the largest generation for databases written
 * before that marker existed.
 */
export function likedOrderGeneration(db: DatabaseSync, accountId: string): number | null {
  const marker = db
    .prepare('SELECT value FROM settings WHERE key=?')
    .get(`likedOrderGeneration:${accountId}`) as { value: string } | undefined
  if (marker && /^-?\d+$/.test(String(marker.value))) return Number(marker.value)
  const largest = db
    .prepare(
      'SELECT generation FROM liked_order WHERE accountId=? GROUP BY generation ORDER BY count(*) DESC, generation DESC LIMIT 1'
    )
    .get(accountId) as { generation: number } | undefined
  return largest ? Number(largest.generation) : null
}

export function recordLikedOrderGeneration(db: DatabaseSync, taskId: string, accountId: string): void {
  const row = db.prepare('SELECT generation FROM liked_order_progress WHERE taskId=? LIMIT 1').get(taskId) as
    { generation: number } | undefined
  if (!row) return
  db.prepare(
    'INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value'
  ).run(`likedOrderGeneration:${accountId}`, String(row.generation))
}

type Anchor = { rank: number; t: number }
function nearestAnchor(anchors: Anchor[], t: number): Anchor | null {
  if (!anchors.length) return null
  let lo = 0,
    hi = anchors.length
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (anchors[mid]!.t < t) lo = mid + 1
    else hi = mid
  }
  const candidates = [anchors[lo - 1], anchors[lo]].filter(Boolean) as Anchor[]
  candidates.sort((a, b) => Math.abs(a.t - t) - Math.abs(b.t - t) || a.rank - b.rank)
  return candidates[0] ?? null
}

const signatures = new WeakMap<DatabaseSync, Map<string, string>>()

function fallbackSignature(db: DatabaseSync, accountId: string, generation: number | null): string {
  const order = db
    .prepare(
      'SELECT count(*) AS c,coalesce(sum(position),0) AS ps,coalesce(sum(generation),0) AS gs FROM liked_order WHERE accountId=?'
    )
    .get(accountId) as { c: number; ps: number; gs: number }
  const likes = db
    .prepare(
      'SELECT count(*) AS c,coalesce(sum(firstSeen % 1000003),0) AS s,coalesce(sum((firstSeen / 1000003) % 1000003),0) AS s2 FROM account_items WHERE accountId=?'
    )
    .get(accountId) as { c: number; s: number; s2: number }
  const saved = db
    .prepare(
      'SELECT count(*) AS c,coalesce(sum(firstSeen % 1000003),0) AS s,coalesce(sum((firstSeen / 1000003) % 1000003),0) AS s2 FROM saved_items WHERE accountId=?'
    )
    .get(accountId) as { c: number; s: number; s2: number }
  const works = db
    .prepare(
      `SELECT count(*) AS c,coalesce(sum(w.publishedAt % 1000003),0) AS s,coalesce(sum((w.publishedAt / 1000003) % 1000003),0) AS s2
      FROM works w WHERE EXISTS(SELECT 1 FROM account_items x WHERE x.accountId=? AND x.workId=w.id)
        OR EXISTS(SELECT 1 FROM saved_items y WHERE y.accountId=? AND y.workId=w.id)`
    )
    .get(accountId, accountId) as { c: number; s: number; s2: number }
  return [
    generation,
    order.c,
    order.ps,
    order.gs,
    likes.c,
    likes.s,
    likes.s2,
    saved.c,
    saved.s,
    saved.s2,
    works.c,
    works.s,
    works.s2
  ].join('|')
}

/**
 * Rebuilds the fallback sort keys for every work of an account when its likes
 * order or work timestamps changed.
 *
 * Ordered works (current generation and newer top-up generations) keep their
 * likes position. Every other work is attached to the ordered work with the
 * closest time (publish time for a first-seen day with many unordered works,
 * first-seen time otherwise) and sorted next to it.
 */
export function ensureLikedFallback(db: DatabaseSync, accountId: string): void {
  const generation = likedOrderGeneration(db, accountId)
  const signature = fallbackSignature(db, accountId, generation)
  let cache = signatures.get(db)
  if (!cache) signatures.set(db, (cache = new Map()))
  if (cache.get(accountId) === signature) return

  const universe = db
    .prepare(
      `SELECT u.workId AS workId,u.firstSeen AS firstSeen,w.publishedAt AS publishedAt
      FROM (SELECT workId,min(firstSeen) AS firstSeen FROM (
        SELECT workId,firstSeen FROM account_items WHERE accountId=?
        UNION ALL SELECT workId,firstSeen FROM saved_items WHERE accountId=?
      ) GROUP BY workId) u JOIN works w ON w.id=u.workId`
    )
    .all(accountId, accountId) as { workId: string; firstSeen: number; publishedAt: number }[]
  const ordered =
    generation === null
      ? []
      : (db
          .prepare(
            `SELECT l.workId AS workId,l.position AS position,w.publishedAt AS publishedAt,ai.firstSeen AS firstSeen
            FROM liked_order l JOIN works w ON w.id=l.workId
            JOIN account_items ai ON ai.accountId=l.accountId AND ai.workId=l.workId
            WHERE l.accountId=? AND l.generation>=?
            ORDER BY l.generation DESC,l.position ASC`
          )
          .all(accountId, generation) as {
          workId: string
          position: number
          publishedAt: number
          firstSeen: number
        }[])

  const keys = new Map<string, { anchorRank: number; side: number; basis: number; timeValue: number }>()
  if (!ordered.length) {
    // Without any ordered work the fallback is a plain publish-time order.
    for (const work of universe)
      keys.set(work.workId, {
        anchorRank: 0,
        side: 1,
        basis: 0,
        timeValue: work.publishedAt
      })
  } else {
    const orderedIds = new Set<string>()
    ordered.forEach((work, rank) => {
      orderedIds.add(work.workId)
      keys.set(work.workId, {
        anchorRank: rank,
        side: 1,
        basis: 0,
        timeValue: work.publishedAt
      })
    })
    const dayOf = (ms: number) => {
      const date = new Date(ms)
      return `${date.getFullYear()}-${date.getMonth()}-${date.getDate()}`
    }
    const unordered = universe.filter((work) => !orderedIds.has(work.workId))
    const dayCounts = new Map<string, number>()
    for (const work of unordered) {
      const day = dayOf(work.firstSeen)
      dayCounts.set(day, (dayCounts.get(day) ?? 0) + 1)
    }
    const publishAnchors = ordered
      .map((work, rank) => ({ rank, t: work.publishedAt }))
      .sort((a, b) => a.t - b.t || a.rank - b.rank)
    const seenAnchors = ordered
      .map((work, rank) => ({ rank, t: work.firstSeen }))
      .sort((a, b) => a.t - b.t || a.rank - b.rank)
    for (const work of unordered) {
      const usePublish = (dayCounts.get(dayOf(work.firstSeen)) ?? 0) >= LIKED_FALLBACK_BATCH
      const timeValue = usePublish ? work.publishedAt : work.firstSeen
      const anchor = nearestAnchor(usePublish ? publishAnchors : seenAnchors, timeValue)
      if (!anchor) keys.set(work.workId, { anchorRank: 0, side: 1, basis: usePublish ? 0 : 1, timeValue })
      else
        keys.set(work.workId, {
          anchorRank: anchor.rank,
          side: timeValue > anchor.t ? 0 : timeValue < anchor.t ? 2 : 1,
          basis: usePublish ? 0 : 1,
          timeValue
        })
    }
  }

  db.exec('SAVEPOINT liked_fallback')
  try {
    db.prepare('DELETE FROM liked_fallback_keys WHERE accountId=?').run(accountId)
    const insert = db.prepare(
      'INSERT INTO liked_fallback_keys(accountId,workId,anchorRank,side,basis,timeValue) VALUES(?,?,?,?,?,?)'
    )
    for (const work of universe) {
      const key = keys.get(work.workId)!
      insert.run(accountId, work.workId, key.anchorRank, key.side, key.basis, key.timeValue)
    }
    db.exec('RELEASE liked_fallback')
  } catch (error) {
    db.exec('ROLLBACK TO liked_fallback; RELEASE liked_fallback')
    throw error
  }
  cache.set(accountId, signature)
}

/**
 * After a full likes traversal, works the list no longer returned have no place
 * in the likes order. Remember them so they stop counting as pending; a later
 * traversal replaces the set, and a recorded order always wins over the mark.
 */
export function recordLikedOrderUnfillable(db: DatabaseSync, accountId: string): void {
  db.prepare('DELETE FROM liked_order_unfillable WHERE accountId=?').run(accountId)
  db.prepare(
    `INSERT OR IGNORE INTO liked_order_unfillable(accountId,workId,recordedAt)
    SELECT a.accountId,a.workId,? FROM account_items a
    WHERE a.accountId=? AND NOT EXISTS(
      SELECT 1 FROM liked_order l WHERE l.accountId=a.accountId AND l.workId=a.workId
    )`
  ).run(Date.now(), accountId)
}

/**
 * Works first added by the current full traversal, kept so the tail check
 * includes them together with the works that have no likes order at all.
 */
export function recordLikedOrderTailExtra(db: DatabaseSync, accountId: string, workIds: string[]): void {
  if (!workIds.length) return
  const insert = db.prepare(
    'INSERT OR IGNORE INTO liked_order_tail_extra(accountId,workId,recordedAt) VALUES(?,?,?)'
  )
  const now = Date.now()
  for (const workId of workIds) insert.run(accountId, workId, now)
}

export function clearLikedOrderTailExtra(db: DatabaseSync, accountId: string): void {
  db.prepare('DELETE FROM liked_order_tail_extra WHERE accountId=?').run(accountId)
}

export function recordLikedOrder(db: DatabaseSync, task: CollectionTask, items: Work[]): void {
  if (!items.length) return
  // Head pages and full traversals see the newest likes first; backfill walks older likes.
  const newest = task.phase === 'head' || task.mode === 'full'
  let run = db
    .prepare('SELECT generation,nextPosition FROM liked_order_progress WHERE taskId=? AND phase=?')
    .get(task.id, task.phase) as { generation: number; nextPosition: number } | undefined
  if (!run) {
    const extreme = db
      .prepare(
        newest
          ? 'SELECT max(generation) AS n FROM liked_order WHERE accountId=?'
          : 'SELECT min(generation) AS n FROM liked_order WHERE accountId=?'
      )
      .get(task.accountId)
    run = { generation: Number(extreme?.n ?? 0) + (newest ? 1 : -1), nextPosition: 0 }
    db.prepare('INSERT INTO liked_order_progress VALUES(?,?,?,0)').run(task.id, task.phase, run.generation)
  }
  const save = db.prepare(
    newest
      ? 'INSERT INTO liked_order VALUES(?,?,?,?) ON CONFLICT(accountId,workId) DO UPDATE SET generation=excluded.generation,position=excluded.position WHERE liked_order.generation<>excluded.generation'
      : 'INSERT OR IGNORE INTO liked_order VALUES(?,?,?,?)'
  )
  for (const item of items) save.run(task.accountId, item.id, run.generation, run.nextPosition++)
  db.prepare('UPDATE liked_order_progress SET nextPosition=? WHERE taskId=? AND phase=?').run(
    run.nextPosition,
    task.id,
    task.phase
  )
}
