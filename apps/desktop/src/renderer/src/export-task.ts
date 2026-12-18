export type ExportTaskStatus = 'running' | 'paused' | 'completed' | 'partial' | 'failed' | 'cancelled'

export interface ExportTaskFailure {
  workId: string
  message: string
}

/** State of the background export started from the library or a favorite folder. */
export interface ExportTaskState {
  id: string
  title: string
  status: ExportTaskStatus
  /** Number of selected works. */
  total: number
  /** Number of works already processed, including failed ones. */
  done: number
  currentWorkId: string | null
  currentTitle: string
  receivedBytes: number
  totalBytes: number | null
  succeeded: number
  /** Works still failing after the latest attempt, with their last error message. */
  failed: ExportTaskFailure[]
  /** 1-based automatic retry round while retrying failed works; 0 otherwise. */
  retryRound: number
  /** Number of automatic retry rounds allowed. */
  retryTotal: number
}
