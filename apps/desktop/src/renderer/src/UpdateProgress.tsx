import type { UpdateDownloadProgress } from '../../shared/contracts'

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** Inline download progress / install state shown in the update notice rows. */
export function UpdateProgressView({
  progress,
  onRetry
}: {
  progress: UpdateDownloadProgress
  onRetry?: () => void
}) {
  if (progress.state === 'failed')
    return (
      <span className="update-progress-state">
        <span>{progress.message ?? '更新下载失败。'}</span>
        {onRetry && (
          <button className="text-action" onClick={onRetry}>
            重试
          </button>
        )}
      </span>
    )
  if (progress.state === 'installing')
    return <span className="update-progress-state">下载完成，正在安装…</span>
  if (progress.state === 'done')
    return <span className="update-progress-state">{progress.message ?? '新版本已下载完成。'}</span>
  const percent =
    progress.totalBytes && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100))
      : null
  return (
    <span className="update-progress">
      <span
        className="update-progress-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent ?? undefined}
      >
        <span
          className={`update-progress-fill${percent === null ? ' indeterminate' : ''}`}
          style={percent === null ? undefined : { width: `${percent}%` }}
        />
      </span>
      <span className="update-progress-label">
        {percent === null
          ? `下载中 ${formatBytes(progress.receivedBytes)}`
          : `下载中 ${percent}%（${formatBytes(progress.receivedBytes)} / ${formatBytes(progress.totalBytes!)}）`}
      </span>
    </span>
  )
}
