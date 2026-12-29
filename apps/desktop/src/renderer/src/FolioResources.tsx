import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Download, FolderOpen } from 'lucide-react'
import type { FolioDownloadProgress, FolioResourcesStatus } from '../../shared/contracts'
import { call, type Perform } from './api'

function sizeLabel(bytes: number): string {
  return `${Math.round(bytes / 1_000_000)} MB`
}

/**
 * Folio reader resource card: install state, managed download and directory
 * picker. The resources are not part of the installer; the managed default
 * lives under userData and a custom directory overrides it.
 */
export function FolioResourcesCard({
  customPath,
  progress,
  perform,
  notice
}: {
  customPath: string
  progress: FolioDownloadProgress | null
  perform: Perform
  notice: (message: string) => void
}) {
  const [status, setStatus] = useState<FolioResourcesStatus | null>(null)
  const [picking, setPicking] = useState(false)
  const sequence = useRef(0)
  const refresh = useCallback(async () => {
    const current = ++sequence.current
    try {
      const next = await call(window.mylike.invoke('folioResourcesStatus', {}))
      if (current === sequence.current) setStatus(next)
    } catch {
      // Keep the last known state; the reader reports its own resource errors.
    }
  }, [])
  useEffect(() => {
    void refresh()
    return () => {
      sequence.current++
    }
  }, [refresh, customPath])
  useEffect(() => {
    if (progress?.state === 'done' || progress?.state === 'failed') void refresh()
  }, [progress?.state, refresh])
  const downloading = progress?.state === 'downloading'
  const installed = status?.installed ?? false
  const percent =
    downloading && progress.totalBytes > 0
      ? Math.min(100, Math.round((progress.receivedBytes / progress.totalBytes) * 100))
      : null
  const chooseDirectory = () => {
    setPicking(true)
    void perform('选择本地 Folio 资源目录', async () => {
      try {
        const path = await call(window.mylike.invoke('pickFolioDirectory', {}))
        if (!path) return
        await call(
          window.mylike.invoke('appPreferences', {
            preferences: { folioPath: path }
          })
        )
        notice('Folio 阅读器资源目录已保存。')
        await refresh()
      } finally {
        setPicking(false)
      }
    })
  }
  const download = () =>
    void perform('下载 Folio 阅读器资源', async () => {
      await call(window.mylike.invoke('downloadFolioResources', {}))
      await refresh()
    })
  const directory = status?.directory ?? customPath
  const failed = progress?.state === 'failed' && !installed
  return (
    <div className="folio-card">
      <div className="folio-head">
        <span className="folio-title">Folio 阅读器资源</span>
        {status && status.sizeBytes > 0 && <span className="folio-size">{sizeLabel(status.sizeBytes)}</span>}
        <span className={`folio-badge${installed ? ' is-installed' : downloading ? ' is-downloading' : ''}`}>
          {installed && <Check size={13} />}
          {status === null ? '检测中…' : downloading ? '下载中' : installed ? '已安装' : '未安装'}
        </span>
      </div>
      <div className="folio-controls">
        <input
          className="folio-path"
          readOnly
          value={directory || '默认目录'}
          title={directory || undefined}
          aria-label="Folio 阅读器资源目录"
        />
        {!installed && (
          <button disabled={downloading} onClick={download}>
            <Download size={14} />
            {downloading ? '下载中…' : failed ? '重试下载' : '下载资源'}
          </button>
        )}
        <button disabled={picking || downloading} onClick={chooseDirectory}>
          <FolderOpen size={14} />
          选择目录
        </button>
      </div>
      {downloading && (
        <div className="folio-progress">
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
          <span className="update-progress-label">{percent === null ? '下载中…' : `下载中 ${percent}%`}</span>
        </div>
      )}
      {failed && progress.message && (
        <p className="folio-message" role="status">
          {progress.message}
        </p>
      )}
      {!downloading && status && !installed && !failed && (
        <p className="folio-message">
          {`缺少 ${status.missing.join('、')}。点击“下载资源”自动获取，或选择已包含这些文件的目录（例如解压 folio 仓库得到的目录）。`}
        </p>
      )}
    </div>
  )
}
