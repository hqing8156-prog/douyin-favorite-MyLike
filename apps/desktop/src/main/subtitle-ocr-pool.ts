import { Worker } from 'node:worker_threads'
import type { SubtitleOcrLineEntry } from '../shared/transcription-reconcile'
import type { SubtitleOcrReading } from './subtitle-ocr-models'

interface WorkerEntry {
  worker: Worker
  alive: boolean
}

interface WorkerReply {
  type?: 'ready' | 'failed'
  id?: number
  text?: string
  confidence?: number
  lines?: SubtitleOcrLineEntry[]
  error?: string
}

/**
 * A small pool of {@link SubtitleOcrPool} worker threads. PaddleOCR spends most
 * of a frame on single-threaded pixel marshalling, so reading frames in the
 * same thread — even concurrently — barely helps; separate threads do.
 */
export class SubtitleOcrPool {
  private readonly entries: WorkerEntry[] = []
  private readonly idle: WorkerEntry[] = []
  private readonly waiters: ((entry: WorkerEntry | null) => void)[] = []
  private starting: Promise<boolean> | null = null
  private disposed = false
  private nextRequestId = 1

  constructor(
    private readonly workerPath: string,
    private readonly size: number
  ) {}

  /** Resolves false when the native engine cannot run in a worker. */
  start(): Promise<boolean> {
    this.starting ??= this.spawnAll().catch(() => false)
    return this.starting
  }

  private async spawnAll(): Promise<boolean> {
    const entries = await Promise.all(Array.from({ length: this.size }, () => this.spawnOne()))
    if (this.disposed || !entries.every(Boolean)) {
      for (const entry of entries) entry?.worker.terminate()
      return false
    }
    this.entries.push(...(entries as WorkerEntry[]))
    this.idle.push(...(entries as WorkerEntry[]))
    return true
  }

  private spawnOne(): Promise<WorkerEntry> {
    return new Promise((resolve, reject) => {
      const worker = new Worker(this.workerPath)
      const settle = (error?: Error) => {
        worker.off('message', onMessage)
        worker.off('error', onError)
        worker.off('exit', onExit)
        if (error) reject(error)
        else resolve({ worker, alive: true })
      }
      const onMessage = (message: WorkerReply) => {
        if (message?.type === 'ready') settle()
        else if (message?.type === 'failed') settle(new Error(message.error ?? 'subtitle OCR failed'))
      }
      const onError = (error: Error) => settle(error)
      const onExit = (code: number) => settle(new Error(`subtitle OCR worker exited with ${code}`))
      worker.on('message', onMessage)
      worker.on('error', onError)
      worker.on('exit', onExit)
      // Keep the process from hanging on a worker that never answers.
      worker.unref()
    })
  }

  private take(): Promise<WorkerEntry | null> {
    const entry = this.idle.pop()
    if (entry) return Promise.resolve(entry)
    if (!this.entries.some((candidate) => candidate.alive)) return Promise.resolve(null)
    return new Promise((resolve) => this.waiters.push(resolve))
  }

  private give(entry: WorkerEntry) {
    const waiter = this.waiters.shift()
    if (waiter) waiter(entry.alive ? entry : null)
    else if (entry.alive) this.idle.push(entry)
  }

  private retire(entry: WorkerEntry) {
    entry.alive = false
    // Waiting frames only give up once no worker is left to serve them.
    if (this.entries.some((candidate) => candidate.alive)) return
    for (const waiter of this.waiters.splice(0)) waiter(null)
  }

  async recognize(path: string): Promise<SubtitleOcrReading> {
    if (this.disposed || !(await this.start())) throw new Error('subtitle OCR workers unavailable')
    const entry = await this.take()
    if (!entry) throw new Error('subtitle OCR workers unavailable')
    try {
      return await this.request(entry, path)
    } finally {
      if (entry.alive) this.give(entry)
    }
  }

  private request(entry: WorkerEntry, path: string): Promise<SubtitleOcrReading> {
    const id = this.nextRequestId++
    return new Promise((resolve, reject) => {
      const worker = entry.worker
      const settle = (error?: Error, reading?: SubtitleOcrReading) => {
        worker.off('message', onMessage)
        worker.off('error', onError)
        worker.off('exit', onExit)
        worker.unref()
        if (error) reject(error)
        else resolve(reading ?? { text: '', confidence: 0 })
      }
      const onMessage = (message: WorkerReply) => {
        if (message?.id !== id) return
        if (message.error) settle(new Error(message.error))
        else
          settle(undefined, {
            text: message.text ?? '',
            confidence: message.confidence ?? 0,
            lines: message.lines
          })
      }
      const onError = (error: Error) => {
        this.retire(entry)
        settle(error)
      }
      const onExit = (code: number) => {
        this.retire(entry)
        settle(new Error(`subtitle OCR worker exited with ${code}`))
      }
      worker.on('message', onMessage)
      worker.on('error', onError)
      worker.on('exit', onExit)
      worker.ref()
      worker.postMessage({ id, path })
    })
  }

  dispose() {
    this.disposed = true
    for (const waiter of this.waiters.splice(0)) waiter(null)
    for (const entry of this.entries) {
      entry.alive = false
      void entry.worker.terminate()
    }
    this.entries.length = 0
    this.idle.length = 0
  }
}
