import { readdir, stat } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'

/** Image extensions a downloader may save beside a video as its cover. */
const SIDECAR_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp']
const SIDECAR_MAX_BYTES = 16 * 1024 * 1024

/** Thumbnails this app wrote under <userData>/local-thumbs: local-<uuid>.jpg. */
const LOCAL_THUMB_NAME = /^(local-[0-9a-fA-F-]{36})\.jpg$/

/**
 * Finds an image saved beside the video under the same base name, the way
 * downloads often keep covers. Reading it replaces decoding the first frame.
 */
export async function findSidecarCover(sourcePath: string): Promise<string | null> {
  const directory = dirname(sourcePath)
  const base = basename(sourcePath, extname(sourcePath))
  for (const extension of SIDECAR_EXTENSIONS) {
    // Both spellings are tried so uppercase extensions on case-sensitive volumes
    // are found too; on Windows both names hit the same file.
    for (const name of [`${base}${extension}`, `${base}${extension.toUpperCase()}`]) {
      const path = join(directory, name)
      try {
        const info = await stat(path)
        if (info.isFile() && info.size > 0 && info.size <= SIDECAR_MAX_BYTES) return path
      } catch {
        // Missing candidates are expected; try the next spelling.
      }
    }
  }
  return null
}

/**
 * Keeps at most maxFiles thumbnails in the directory, moving the oldest ones
 * to the trash. Returns the work ids whose files were removed so their stored
 * cover path can be cleared and the cover regenerated when next requested.
 */
export async function pruneLocalThumbs(
  directory: string,
  maxFiles: number,
  trash: (file: string) => Promise<void>
): Promise<string[]> {
  let names: string[]
  try {
    names = await readdir(directory)
  } catch {
    return []
  }
  const files: { name: string; workId: string; modifiedAt: number }[] = []
  for (const name of names) {
    const match = LOCAL_THUMB_NAME.exec(name)
    if (!match) continue
    try {
      const info = await stat(join(directory, name))
      if (info.isFile()) files.push({ name, workId: match[1]!, modifiedAt: info.mtimeMs })
    } catch {
      // A file removed between readdir and stat is simply gone.
    }
  }
  if (files.length <= maxFiles) return []
  files.sort((left, right) => left.modifiedAt - right.modifiedAt || left.name.localeCompare(right.name))
  const removed: string[] = []
  for (const file of files.slice(0, files.length - maxFiles)) {
    try {
      await trash(join(directory, file.name))
      removed.push(file.workId)
    } catch {
      // A file locked by a current cover response is tried on a later prune.
    }
  }
  return removed
}

export interface LocalCoverQueueOptions {
  /** How many covers are produced at once. */
  concurrency?: number
  /** Produces the cover file for one work; null when no cover is available. */
  produce: (workId: string, sourcePath: string) => Promise<string | null>
  /** Stores the produced cover path on the work. */
  commit: (workId: string, coverPath: string) => Promise<void>
  onError?: (workId: string, error: unknown) => void
}

interface CoverJob {
  workId: string
  sourcePath: string
  promise: Promise<string | null>
  resolve: (coverPath: string | null) => void
}

/**
 * Produces local video covers on demand with a small concurrency limit, so a
 * folder import writes rows immediately and covers are made only for cards
 * that actually ask for them. Cards waiting on screen are queued ahead of
 * background fills.
 */
export class LocalCoverQueue {
  private readonly jobs: CoverJob[] = []
  private readonly pending = new Map<string, CoverJob>()
  /** Works whose cover could not be produced this session; retrying each request would only stall. */
  private readonly failed = new Set<string>()
  private running = 0
  private closed = false
  private readonly concurrency: number

  constructor(private readonly options: LocalCoverQueueOptions) {
    this.concurrency = Math.max(1, options.concurrency ?? 2)
  }

  /** Queues a cover for a card that is waiting for it, ahead of background work. */
  request(workId: string, sourcePath: string): Promise<string | null> {
    if (this.closed || this.failed.has(workId)) return Promise.resolve(null)
    const pending = this.pending.get(workId)
    if (pending) return pending.promise
    return this.enqueue(workId, sourcePath, true).promise
  }

  /** Queues a cover to fill in after the cards on screen, without waiting for it. */
  prefetch(workId: string, sourcePath: string): void {
    if (this.closed || this.failed.has(workId) || this.pending.has(workId)) return
    void this.enqueue(workId, sourcePath, false).promise
  }

  /**
   * Forgets recorded failures (all works when omitted) after a rescan, so a
   * repaired file gets its cover tried again.
   */
  retry(workIds?: Iterable<string>): void {
    if (!workIds) {
      this.failed.clear()
      return
    }
    for (const workId of workIds) this.failed.delete(workId)
  }

  /** Stops starting new covers; queued requests resolve with no cover. */
  close(): void {
    this.closed = true
    for (const job of this.jobs.splice(0)) {
      this.pending.delete(job.workId)
      job.resolve(null)
    }
  }

  private enqueue(workId: string, sourcePath: string, front: boolean): CoverJob {
    let resolve!: (coverPath: string | null) => void
    const job: CoverJob = {
      workId,
      sourcePath,
      promise: new Promise((settle) => (resolve = settle)),
      resolve
    }
    this.pending.set(workId, job)
    if (front) this.jobs.unshift(job)
    else this.jobs.push(job)
    this.pump()
    return job
  }

  private pump(): void {
    while (!this.closed && this.running < this.concurrency && this.jobs.length) {
      const job = this.jobs.shift()!
      this.running++
      void this.run(job).finally(() => {
        this.running--
        this.pending.delete(job.workId)
        this.pump()
      })
    }
  }

  private async run(job: CoverJob): Promise<void> {
    let coverPath: string | null = null
    try {
      coverPath = await this.options.produce(job.workId, job.sourcePath)
    } catch (error) {
      this.options.onError?.(job.workId, error)
    }
    if (!coverPath) {
      this.failed.add(job.workId)
      job.resolve(null)
      return
    }
    try {
      await this.options.commit(job.workId, coverPath)
    } catch (error) {
      // The file exists on disk, so the waiting card can still show it and the
      // stored path is filled in on the next request.
      this.options.onError?.(job.workId, error)
    }
    job.resolve(coverPath)
  }
}
