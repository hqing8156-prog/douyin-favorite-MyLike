import { useCallback, useEffect, useRef, useState } from 'react'
import { Check, Download, FolderOpen } from 'lucide-react'
import type { SenseVoiceDownloadProgress, SenseVoiceModelStatus } from '../../shared/contracts'
import { call, type Perform } from './api'

function modelSizeLabel(bytes: number): string {
  return `${Math.round(bytes / 1_000_000)} MB`
}

/**
 * SenseVoice model card: install state, managed download and directory picker.
 * The managed default lives under userData; a custom directory overrides it.
 */
export function SenseVoiceModelCard({
  customPath,
  progress,
  perform,
  notice
}: {
  customPath: string
  progress: SenseVoiceDownloadProgress | null
  perform: Perform
  notice: (message: string) => void
}) {
  const [status, setStatus] = useState<SenseVoiceModelStatus | null>(null)
  const [picking, setPicking] = useState(false)
  const sequence = useRef(0)
  const refresh = useCallback(async () => {
    const current = ++sequence.current
    try {
      const next = await call(window.mylike.invoke('senseVoiceModelStatus', {}))
      if (current === sequence.current) setStatus(next)
    } catch {
      // Keep the last known state; transcription reports its own model errors.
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
    void perform('选择本地语音模型目录', async () => {
      try {
        const path = await call(window.mylike.invoke('pickSenseVoiceModelDirectory', {}))
        if (!path) return
        await call(
          window.mylike.invoke('appPreferences', {
            preferences: { senseVoiceModelPath: path }
          })
        )
        notice('本地语音模型目录已保存。')
        await refresh()
      } finally {
        setPicking(false)
      }
    })
  }
  const download = () =>
    void perform('下载 SenseVoice 模型', async () => {
      await call(window.mylike.invoke('downloadSenseVoiceModel', {}))
      await refresh()
    })
  const directory = status?.directory ?? customPath
  const failed = progress?.state === 'failed' && !installed
  return (
    <div className="sense-voice-card">
      <div className="sense-voice-head">
        <span className="sense-voice-title">SenseVoiceSmall</span>
        {status && <span className="sense-voice-size">{modelSizeLabel(status.sizeBytes)}</span>}
        <span
          className={`sense-voice-badge${installed ? ' is-installed' : downloading ? ' is-downloading' : ''}`}
        >
          {installed && <Check size={13} />}
          {status === null ? '检测中…' : downloading ? '下载中' : installed ? '已安装' : '未安装'}
        </span>
      </div>
      <div className="sense-voice-controls">
        <input
          className="sense-voice-path"
          readOnly
          value={directory || '默认目录'}
          title={directory || undefined}
          aria-label="SenseVoice 模型目录"
        />
        {!installed && (
          <button disabled={downloading} onClick={download}>
            <Download size={14} />
            {downloading ? '下载中…' : failed ? '重试下载' : '下载模型'}
          </button>
        )}
        <button disabled={picking || downloading} onClick={chooseDirectory}>
          <FolderOpen size={14} />
          选择目录
        </button>
      </div>
      {downloading && (
        <div className="sense-voice-progress">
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
        <p className="sense-voice-message" role="status">
          {progress.message}
        </p>
      )}
      {!downloading && status && !installed && !failed && (
        <p className="sense-voice-message">
          缺少 {status.missing.join('、')}。点击“下载模型”自动获取，或选择已包含模型文件的目录。
        </p>
      )}
    </div>
  )
}
