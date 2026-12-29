/** Progress of one work export, emitted while the download command runs. */
export interface DownloadProgress {
  accountId: string
  workId: string
  /** 1-based index of the media item currently being transferred. */
  current: number
  /** Number of media items this export transfers. */
  total: number
  receivedBytes: number
  /** Size of the current item when the CDN reports a content length. */
  totalBytes: number | null
  /**
   * Overall completion in 0..1 when the exporter reports it directly. Used by
   * exports whose work is not measured in bytes (PDF stages and printing).
   */
  fraction?: number
}

/**
 * Overall completion in 0..1. Returns null while the size of the current item
 * is unknown and no earlier item has completed, so the UI can show an
 * indeterminate indicator instead of a fake percentage.
 */
export function downloadProgressFraction(progress: DownloadProgress): number | null {
  if (typeof progress.fraction === 'number' && Number.isFinite(progress.fraction))
    return Math.min(1, Math.max(0, progress.fraction))
  const item =
    progress.totalBytes && progress.totalBytes > 0
      ? Math.min(1, progress.receivedBytes / progress.totalBytes)
      : null
  if (item === null) return progress.current > 1 ? (progress.current - 1) / progress.total : null
  return Math.min(1, (progress.current - 1 + item) / progress.total)
}
