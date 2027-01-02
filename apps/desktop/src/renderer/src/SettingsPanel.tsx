import { useEffect, useRef, useState, type Dispatch, type SetStateAction, type ReactNode } from 'react'
import {
  Settings2,
  Sparkles,
  CloudUpload,
  Wrench,
  Play,
  Keyboard,
  Database,
  Info,
  Search,
  RotateCcw,
  Copy,
  PlugZap,
  Loader2
} from 'lucide-react'
import {
  playbackPreferencesSchema,
  type Account,
  type Diagnostics,
  type FolioDownloadProgress,
  type SenseVoiceDownloadProgress,
  type Snapshot,
  type UpdateDownloadProgress,
  type PlaybackPreferences
} from '../../shared/contracts'
import {
  appPreferencesSchema,
  appZoomLevels,
  shortcutKeys,
  shortcutActions,
  keyLabel,
  playbackRates,
  WRITEBACK_BATCH_INTERVAL_MAX_SEC,
  WRITEBACK_BATCH_INTERVAL_MIN_SEC,
  WRITEBACK_BATCH_INTERVAL_RECOMMENDED_MAX_SEC,
  WRITEBACK_BATCH_INTERVAL_RECOMMENDED_MIN_SEC,
  type AppPreferences,
  type ShortcutAction
} from '../../shared/preferences'
import { call, type Perform } from './api'
import { DataPanel } from './DataPanel'
import { Select } from './Select'
import { ConfirmDialog } from './ConfirmDialog'
import { BrandMark, GitHubMark } from './BrandMark'
import { UpdateProgressView } from './UpdateProgress'
import { SenseVoiceModelCard } from './SenseVoiceModel'
import { FolioResourcesCard } from './FolioResources'
import './settings.css'

type Props = {
  snapshot: Snapshot | null
  diagnostics: Diagnostics | null
  setDiagnostics: Dispatch<SetStateAction<Diagnostics | null>>
  perform: Perform
  preferences: PlaybackPreferences
  updatePreferences: (patch: Partial<PlaybackPreferences>) => void
  account: Account | undefined
  busy: boolean
  notice: (message: string) => void
  updateProgress: UpdateDownloadProgress | null
  downloadUpdate: () => void
  senseVoiceProgress: SenseVoiceDownloadProgress | null
  folioProgress: FolioDownloadProgress | null
  search: string
  setSearch: Dispatch<SetStateAction<string>>
}
const groups = [
  {
    id: 'general',
    title: '通用',
    icon: Settings2,
    keywords:
      '通用 外观 主题 白天 黑夜 启动 默认 页面 界面 缩放 字体 窗口 记忆 位置 尺寸 动画 列表 浏览 分页 无限 滚动 视频 转写 语音 SenseVoice Whisper 本地模型 模型目录 路径 FFmpeg 不可见 过滤 封面 隐藏 Folio 阅读器 文字作品 书架 资源 下载'
  },
  {
    id: 'ai',
    title: 'AI 与分类',
    icon: Sparkles,
    keywords: 'AI 分类 DeepSeek SiliconFlow Key 测试 连通 收藏夹 画面 识别 关键帧 风控 视频 自动分析'
  },
  {
    id: 'writeback',
    title: '收藏夹写回',
    icon: CloudUpload,
    keywords: '收藏夹 云端 写回 同步 批次 间隔 自动续批'
  },
  {
    id: 'playback',
    title: '播放',
    icon: Play,
    keywords:
      '播放 自动 连播 音量 倍速 失焦 暂停 滚轮 快进 后退 图集 实况 评论 收藏夹 面板 保持 切换 作品 文案 长文 展开 覆盖 侧栏 文字 单页 双页 Folio 阅读'
  },
  {
    id: 'shortcuts',
    title: '快捷键',
    icon: Keyboard,
    keywords:
      '快捷键 按键 绑定 恢复 默认 冲突' +
      Object.values(shortcutActions)
        .map((a) => a.label)
        .join(' ')
  },
  {
    id: 'storage',
    title: '数据与存储',
    icon: Database,
    keywords:
      '数据 存储 元数据 目录 路径 占用 封面 缓存 图片 缓存目录 视频 下载 下载目录 媒体缓存 视频缓存 图集 文字 上限 淘汰 清除 清空'
  },
  {
    id: 'maintenance',
    title: '备份与维护',
    icon: Wrench,
    keywords:
      '备份 数据 元数据 维护 补齐 缺失 封面 作者 ID 时长 同步 日志 刷新 占用 点赞 顺序 不可见 过滤 复检 检测 导入 恢复'
  },
  {
    id: 'about',
    title: '关于',
    icon: Info,
    keywords: '关于 版本 诊断 运行 环境 Electron Chromium Node SQLite 项目 GitHub 发布 更新'
  }
] as const
function Row({
  label,
  description,
  wide,
  keyField,
  children
}: {
  label: string
  description?: string
  wide?: boolean
  keyField?: boolean
  children?: ReactNode
}) {
  return (
    <div className={`setting-row${wide ? ' setting-row-wide' : ''}${keyField ? ' setting-row-key' : ''}`}>
      <span>
        {label}
        {description && <small>{description}</small>}
      </span>
      {children != null && <div className="setting-value">{children}</div>}
    </div>
  )
}
function Toggle({
  label,
  value,
  change
}: {
  label: string
  value: boolean
  change: (value: boolean) => void
}) {
  return (
    <input
      className="setting-switch"
      type="checkbox"
      aria-label={label}
      checked={value}
      onChange={(e) => change(e.target.checked)}
    />
  )
}
export function SettingsPanel({
  snapshot,
  diagnostics,
  setDiagnostics,
  perform,
  preferences,
  updatePreferences,
  account,
  busy,
  notice,
  updateProgress,
  downloadUpdate,
  senseVoiceProgress,
  folioProgress,
  search,
  setSearch
}: Props) {
  const [active, setActive] = useState('general'),
    [reset, setReset] = useState<'general' | 'playback' | 'shortcuts' | null>(null)
  const application = snapshot?.appPreferences ?? appPreferencesSchema.parse({})
  const [deepseekApiKey, setDeepseekApiKey] = useState('')
  const [siliconFlowApiKey, setSiliconFlowApiKey] = useState('')
  const [testingConnection, setTestingConnection] = useState<'deepseek' | 'siliconflow' | null>(null)
  const [checkingUpdate, setCheckingUpdate] = useState(false)
  const update = snapshot?.update ?? null
  const updateUpToDate = !!update && !update.available && !update.error
  const [upToDateVisible, setUpToDateVisible] = useState(false)
  useEffect(() => {
    if (!updateUpToDate || checkingUpdate) {
      setUpToDateVisible(false)
      return
    }
    // Show "up to date" briefly after a check, then let the status line go away.
    const remaining = 5_000 - (Date.now() - (update?.checkedAt ?? 0))
    if (remaining <= 0) {
      setUpToDateVisible(false)
      return
    }
    setUpToDateVisible(true)
    const timer = setTimeout(() => setUpToDateVisible(false), remaining)
    return () => clearTimeout(timer)
  }, [updateUpToDate, update?.checkedAt, checkingUpdate])
  const [batchIntervalDraft, setBatchIntervalDraft] = useState(String(application.writebackBatchIntervalSec))
  useEffect(() => {
    setDeepseekApiKey(application.deepseekApiKey)
    setSiliconFlowApiKey(application.siliconFlowApiKey)
  }, [application.deepseekApiKey, application.siliconFlowApiKey])
  useEffect(() => {
    setBatchIntervalDraft(String(application.writebackBatchIntervalSec))
  }, [application.writebackBatchIntervalSec])
  const updateApplication = (patch: Partial<AppPreferences>) =>
    void perform('保存通用设置', () => call(window.mylike.invoke('appPreferences', { preferences: patch })))
  const saveApiKeyOnBlur = (field: 'deepseekApiKey' | 'siliconFlowApiKey', value: string) => {
    if (value === application[field]) return
    updateApplication({ [field]: value })
  }
  const testConnection = (provider: 'deepseek' | 'siliconflow') =>
    void perform(provider === 'deepseek' ? '测试 DeepSeek 连接' : '测试 SiliconFlow 连接', async () => {
      setTestingConnection(provider)
      try {
        await call(
          window.mylike.invoke('appPreferences', {
            preferences: { deepseekApiKey, siliconFlowApiKey }
          })
        )
        await call(window.mylike.invoke('aiTestConnection', { provider }))
        notice(
          provider === 'deepseek'
            ? 'DeepSeek 连接测试成功。'
            : 'SiliconFlow API Key 验证成功；模型权限以实际调用为准。'
        )
      } finally {
        setTestingConnection(null)
      }
    })
  const saveBatchInterval = () => {
    const value = Math.round(Number(batchIntervalDraft))
    if (
      !Number.isFinite(value) ||
      value < WRITEBACK_BATCH_INTERVAL_MIN_SEC ||
      value > WRITEBACK_BATCH_INTERVAL_MAX_SEC
    ) {
      setBatchIntervalDraft(String(application.writebackBatchIntervalSec))
      return
    }
    if (value === application.writebackBatchIntervalSec) return
    updateApplication({ writebackBatchIntervalSec: value })
  }
  const visible = (id: string) =>
    !search.trim() ||
    groups
      .find((g) => g.id === id)!
      .keywords.toLowerCase()
      .includes(search.trim().toLowerCase())
  const scrollRef = useRef<HTMLDivElement>(null)
  const scrollSyncLocked = useRef(false)
  const scrollSyncTimer = useRef<number | null>(null)
  const syncActiveFromScroll = () => {
    const container = scrollRef.current
    if (!container) return
    const visibleGroups = groups.filter((g) => visible(g.id))
    if (!visibleGroups.length) return
    const first = visibleGroups[0]
    const last = visibleGroups[visibleGroups.length - 1]
    if (!first || !last) return
    const atBottom = container.scrollTop + container.clientHeight >= container.scrollHeight - 2
    let current = first.id
    if (atBottom) {
      current = last.id
    } else {
      const containerTop = container.getBoundingClientRect().top
      for (const g of visibleGroups) {
        const section = document.getElementById(`settings-${g.id}`)
        if (!section) continue
        if (section.getBoundingClientRect().top - containerTop <= 80) current = g.id
        else break
      }
    }
    setActive(current)
  }
  const releaseScrollSync = () => {
    if (scrollSyncTimer.current !== null) window.clearTimeout(scrollSyncTimer.current)
    scrollSyncTimer.current = window.setTimeout(() => {
      scrollSyncTimer.current = null
      scrollSyncLocked.current = false
      syncActiveFromScroll()
    }, 120)
  }
  useEffect(() => {
    syncActiveFromScroll()
    return () => {
      if (scrollSyncTimer.current !== null) window.clearTimeout(scrollSyncTimer.current)
    }
  }, [search])
  const jump = (id: string) => {
    setSearch('')
    setActive(id)
    scrollSyncLocked.current = true
    releaseScrollSync()
    requestAnimationFrame(() =>
      document.getElementById(`settings-${id}`)?.scrollIntoView({
        block: 'start',
        behavior:
          application.motion === 'reduce' || window.matchMedia('(prefers-reduced-motion: reduce)').matches
            ? 'instant'
            : 'smooth'
      })
    )
  }
  const dataPanelProps = {
    accountId: account?.id ?? null,
    perform,
    notice,
    coverRefresh: snapshot?.coverRefresh?.accountId === account?.id ? (snapshot?.coverRefresh ?? null) : null,
    durationRefresh:
      snapshot?.durationRefresh?.accountId === account?.id ? (snapshot?.durationRefresh ?? null) : null,
    authorIdRefresh:
      snapshot?.authorIdRefresh?.accountId === account?.id ? (snapshot?.authorIdRefresh ?? null) : null,
    authorIdRefreshStats: snapshot?.authorIdRefreshStats ?? null,
    unavailableRefresh:
      snapshot?.unavailableRefresh?.accountId === account?.id ? (snapshot?.unavailableRefresh ?? null) : null,
    unavailableRefreshStats: snapshot?.unavailableRefreshStats ?? null,
    tailCheck: snapshot?.tailCheck?.accountId === account?.id ? (snapshot?.tailCheck ?? null) : null,
    tailCheckStats: snapshot?.tailCheckStats ?? null,
    collection: snapshot?.collection ?? null,
    coverCachePath: application.coverCachePath,
    updateCoverCachePath: (coverCachePath: string) => updateApplication({ coverCachePath }),
    backupPath: application.backupPath,
    downloadPath: application.downloadPath,
    updateDownloadPath: (downloadPath: string) => updateApplication({ downloadPath }),
    mediaCacheEnabled: application.mediaCacheEnabled,
    updateMediaCacheEnabled: (mediaCacheEnabled: boolean) => updateApplication({ mediaCacheEnabled }),
    mediaCachePath: application.mediaCachePath,
    updateMediaCachePath: (mediaCachePath: string) => updateApplication({ mediaCachePath }),
    mediaCacheLimitMb: application.mediaCacheLimitMb,
    updateMediaCacheLimitMb: (mediaCacheLimitMb: number) => updateApplication({ mediaCacheLimitMb })
  }
  return (
    <div
      ref={scrollRef}
      className="panel-scroll settings-scroll"
      onScroll={() => {
        if (scrollSyncLocked.current) releaseScrollSync()
        else syncActiveFromScroll()
      }}
    >
      <div className="settings-layout">
        <nav className="settings-nav" aria-label="设置分类">
          {groups.map((g) => (
            <button key={g.id} className={active === g.id ? 'active' : ''} onClick={() => jump(g.id)}>
              <g.icon size={16} />
              {g.title}
            </button>
          ))}
        </nav>
        <div className="settings-content">
          <section id="settings-general" className="panel settings-section" hidden={!visible('general')}>
            <div className="settings-section-heading">
              <Settings2 size={18} />
              <h2>通用</h2>
              <button title="恢复通用默认设置" onClick={() => setReset('general')}>
                <RotateCcw size={14} />
                恢复默认
              </button>
            </div>
            <div className="settings-card">
              <Row label="外观主题">
                <Select
                  label="外观主题"
                  value={snapshot?.theme ?? 'dark'}
                  options={[
                    { value: 'dark', label: '黑夜模式' },
                    { value: 'light', label: '白天模式' }
                  ]}
                  onChange={(value) =>
                    void perform('切换主题', () =>
                      call(window.mylike.invoke('theme', { theme: value as 'dark' | 'light' }))
                    )
                  }
                />
              </Row>
              <Row label="启动时打开">
                <Select
                  label="启动时打开"
                  value={application.startupPage}
                  onChange={(value) =>
                    updateApplication({ startupPage: value as AppPreferences['startupPage'] })
                  }
                  options={[
                    { value: 'library', label: '喜欢' },
                    { value: 'dashboard', label: '仪表盘' },
                    { value: 'favorites', label: '收藏' },
                    { value: 'tasks', label: '连接与任务' }
                  ]}
                />
              </Row>
              <Row label="内容列表浏览方式" description="适用于喜欢、收藏和收藏夹">
                <Select
                  label="内容列表浏览方式"
                  value={application.libraryMode}
                  onChange={(value) =>
                    updateApplication({ libraryMode: value === 'paged' ? 'paged' : 'scroll' })
                  }
                  options={[
                    { value: 'scroll', label: '连续滚动' },
                    { value: 'paged', label: '分页' }
                  ]}
                />
              </Row>
              <Row
                label="自动过滤不可见作品"
                description="详情接口明确返回作品已不可访问（已删除、仅作者可见或下架）时记为不可见；开启后从列表中自动隐藏"
              >
                <Toggle
                  label="自动过滤不可见作品"
                  value={application.hideUnavailableWorks}
                  change={(hideUnavailableWorks) => updateApplication({ hideUnavailableWorks })}
                />
              </Row>
              {application.hideUnavailableWorks && (
                <Row
                  label="不可见作品包括封面还在的作品"
                  description="开启时，本地封面缓存里封面仍在的不可见作品也一起隐藏；关闭时，封面还在的不可见作品仍然显示"
                >
                  <Toggle
                    label="不可见作品包括封面还在的作品"
                    value={application.hideUnavailableIncludeCovers}
                    change={(hideUnavailableIncludeCovers) =>
                      updateApplication({ hideUnavailableIncludeCovers })
                    }
                  />
                </Row>
              )}
              <Row label="界面缩放">
                <Select
                  label="界面缩放"
                  value={String(application.zoom)}
                  onChange={(value) => updateApplication({ zoom: Number(value) as AppPreferences['zoom'] })}
                  options={appZoomLevels.map((v) => ({
                    value: String(v),
                    label: `${Math.round(v * 100)}%`
                  }))}
                />
              </Row>
              <Row label="记住窗口位置与大小">
                <Toggle
                  label="记住窗口位置与大小"
                  value={application.rememberWindow}
                  change={(rememberWindow) => updateApplication({ rememberWindow })}
                />
              </Row>
              <Row label="界面动画">
                <Select
                  label="界面动画"
                  value={application.motion}
                  options={[
                    { value: 'system', label: '跟随系统偏好' },
                    { value: 'reduce', label: '减少动画' }
                  ]}
                  onChange={(value) => updateApplication({ motion: value as AppPreferences['motion'] })}
                />
              </Row>
              <div className="setting-row setting-row-wide sense-voice-section">
                <span>
                  本地视频语音转写模型
                  <small>
                    视频转写只在本机运行，不上传视频或音频。首次使用可点击“下载模型”自动获取
                    SenseVoiceSmall，或选择包含 model.int8.onnx 与 tokens.txt 的模型目录；转写需安装 FFmpeg。
                  </small>
                </span>
                <SenseVoiceModelCard
                  customPath={application.senseVoiceModelPath}
                  progress={senseVoiceProgress}
                  perform={perform}
                  notice={notice}
                />
              </div>
              <div className="setting-row setting-row-wide folio-section">
                <span>
                  Folio 阅读器资源
                  <small>
                    文字作品与 3D 书架由 Folio 原版阅读器呈现（proclus381/folio，GPL-3.0，适配版
                    mylike-folio）。阅读资源不随安装包附带，首次使用可点击“下载资源”自动获取，或选择已包含
                    index.html 等文件的目录（例如手动下载并解压 folio 仓库得到的目录）。
                  </small>
                </span>
                <FolioResourcesCard
                  customPath={application.folioPath}
                  progress={folioProgress}
                  perform={perform}
                  notice={notice}
                />
              </div>
            </div>
          </section>
          <section id="settings-ai" className="panel settings-section" hidden={!visible('ai')}>
            <div className="settings-section-heading">
              <Sparkles size={18} />
              <h2>AI 与分类</h2>
            </div>
            <div className="settings-card">
              <Row
                label="DeepSeek API Key"
                description="用于自动分析和分类收藏内容，仅保存在本机；离开输入框后自动保存"
                keyField
              >
                <input
                  type="password"
                  aria-label="DeepSeek API Key"
                  value={deepseekApiKey}
                  placeholder="sk-..."
                  onChange={(event) => setDeepseekApiKey(event.target.value)}
                  onBlur={() => saveApiKeyOnBlur('deepseekApiKey', deepseekApiKey)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') event.currentTarget.blur()
                  }}
                />
                <button
                  type="button"
                  className="setting-icon-button"
                  aria-label="测试 DeepSeek 连通"
                  title="测试连通"
                  disabled={!deepseekApiKey.trim() || testingConnection !== null}
                  onClick={() => testConnection('deepseek')}
                >
                  {testingConnection === 'deepseek' ? (
                    <Loader2 size={15} className="spin" />
                  ) : (
                    <PlugZap size={15} />
                  )}
                </button>
              </Row>
              <Row
                label="SiliconFlow API Key"
                description="用于短标题视频的语音识别，以及开启下方“逐条识别视频画面”后的关键帧识别；画面描述和转写文本会发送给 SiliconFlow，本机需安装 FFmpeg，Key 仅保存在本机。连接测试验证 Key，模型权限以实际调用为准"
                keyField
              >
                <input
                  type="password"
                  aria-label="SiliconFlow API Key"
                  value={siliconFlowApiKey}
                  placeholder="请输入 API Key"
                  onChange={(event) => setSiliconFlowApiKey(event.target.value)}
                  onBlur={() => saveApiKeyOnBlur('siliconFlowApiKey', siliconFlowApiKey)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') event.currentTarget.blur()
                  }}
                />
                <button
                  type="button"
                  className="setting-icon-button"
                  aria-label="测试 SiliconFlow 连通"
                  title="测试连通"
                  disabled={!siliconFlowApiKey.trim() || testingConnection !== null}
                  onClick={() => testConnection('siliconflow')}
                >
                  {testingConnection === 'siliconflow' ? (
                    <Loader2 size={15} className="spin" />
                  ) : (
                    <PlugZap size={15} />
                  )}
                </button>
              </Row>
              <Row
                label="自动分类时逐条识别视频画面"
                description="开启后，每条视频会额外请求一次抖音详情并读取视频片段提取关键帧，发送给 SiliconFlow 生成画面描述；视频多时请求密集，可能提高平台风控风险。关闭后只用标题、作者和文案分类，不读取画面（短标题的语音识别仍按 SiliconFlow Key 单独进行）"
              >
                <Toggle
                  label="自动分类时逐条识别视频画面"
                  value={application.aiVideoInspection}
                  change={(aiVideoInspection) => updateApplication({ aiVideoInspection })}
                />
              </Row>
            </div>
          </section>
          <section id="settings-writeback" className="panel settings-section" hidden={!visible('writeback')}>
            <div className="settings-section-heading">
              <CloudUpload size={18} />
              <h2>收藏夹写回</h2>
            </div>
            <div className="settings-card">
              <Row
                label="允许同步本地收藏夹到抖音"
                description="开启后可在收藏夹页手动点击“写回云端”，把本机新增的收藏夹、AI 分类结果和新增作品写到抖音；关闭时播放页的“收藏”也只记录在本机。不会自动上传，也不会把云端变化带回本地（云端变化请用“同步收藏夹”）"
              >
                <Toggle
                  label="允许同步本地收藏夹到抖音"
                  value={application.syncFavoritesToCloud}
                  change={(syncFavoritesToCloud) => updateApplication({ syncFavoritesToCloud })}
                />
              </Row>
              <Row
                label="写回批次间隔"
                description={`一批写回结束到下一批开始的等待时间；建议 ${WRITEBACK_BATCH_INTERVAL_RECOMMENDED_MIN_SEC}–${WRITEBACK_BATCH_INTERVAL_RECOMMENDED_MAX_SEC} 秒，间隔越短越快，但连续写触发平台风控的风险越高`}
              >
                <input
                  type="number"
                  aria-label="写回批次间隔"
                  className="setting-seconds"
                  min={WRITEBACK_BATCH_INTERVAL_MIN_SEC}
                  max={WRITEBACK_BATCH_INTERVAL_MAX_SEC}
                  step={10}
                  value={batchIntervalDraft}
                  onChange={(event) => setBatchIntervalDraft(event.target.value)}
                  onBlur={saveBatchInterval}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') event.currentTarget.blur()
                  }}
                />
                <span className="setting-unit">秒</span>
              </Row>
            </div>
          </section>
          <section id="settings-playback" className="panel settings-section" hidden={!visible('playback')}>
            <div className="settings-section-heading">
              <Play size={18} />
              <h2>播放偏好</h2>
              <button title="恢复播放默认设置" onClick={() => setReset('playback')}>
                <RotateCcw size={14} />
                恢复默认
              </button>
            </div>
            <div className="settings-card">
              <Row label="进入作品自动播放">
                <Toggle
                  label="进入作品自动播放"
                  value={preferences.autoplay}
                  change={(autoplay) => updatePreferences({ autoplay })}
                />
              </Row>
              <Row label="自动连播" description="开启后播放下一条，关闭后循环当前作品">
                <Toggle
                  label="自动连播"
                  value={preferences.continuous}
                  change={(continuous) => updatePreferences({ continuous })}
                />
              </Row>
              <Row label="滚轮切换作品">
                <Toggle
                  label="滚轮切换作品"
                  value={preferences.wheelNavigation}
                  change={(wheelNavigation) => updatePreferences({ wheelNavigation })}
                />
              </Row>
              <Row label="失焦时暂停" description="切到其他窗口时暂停，回来后手动继续">
                <Toggle
                  label="失焦时暂停"
                  value={preferences.pauseOnBlur}
                  change={(pauseOnBlur) => updatePreferences({ pauseOnBlur })}
                />
              </Row>
              <Row
                label="刷视频时保持评论区"
                description="手动打开或关闭评论区后，切换作品沿用上次状态；关闭此项时，每次切换作品都会收起评论区"
              >
                <Toggle
                  label="刷视频时保持评论区"
                  value={preferences.keepCommentsPanel}
                  change={(keepCommentsPanel) => updatePreferences({ keepCommentsPanel })}
                />
              </Row>
              <Row
                label="刷视频时保持收藏夹栏"
                description="进入播放器时自动展开，切换作品时保持并跟随新作品，保存后也不关闭；栏打开时仍可正常操作播放器。点 × 或按 Esc 关闭后，下一条作品也保持收起。关闭此项时恢复默认：手动打开，切换作品或保存后自动关闭"
              >
                <Toggle
                  label="刷视频时保持收藏夹栏"
                  value={preferences.keepFavoritePanel}
                  change={(keepFavoritePanel) => updatePreferences({ keepFavoritePanel })}
                />
              </Row>
              <Row
                label="文字作品显示"
                description="单页：一长条滚动阅读页；双页：Folio 立体书（原版双页翻页）"
              >
                <Select
                  label="文字作品显示"
                  value={preferences.textDisplay}
                  onChange={(value) =>
                    updatePreferences({ textDisplay: value === 'double' ? 'double' : 'single' })
                  }
                  options={[
                    { value: 'single', label: '单页' },
                    { value: 'double', label: '双页' }
                  ]}
                />
              </Row>
              <Row
                label="长文案展开方式"
                description="选择点“展开”后的阅读布局；侧栏宽度随窗口适配，也可拖动分隔线调整"
              >
                <Select
                  label="长文案展开方式"
                  value={preferences.captionExpansionMode}
                  onChange={(value) =>
                    updatePreferences({ captionExpansionMode: value === 'side' ? 'side' : 'overlay' })
                  }
                  options={[
                    { value: 'overlay', label: '原位覆盖全屏' },
                    { value: 'side', label: '侧栏阅读' }
                  ]}
                />
              </Row>
              <Row label="播放列表展开方向">
                <Select
                  label="播放列表展开方向"
                  value={preferences.queuePanelSide}
                  onChange={(value) =>
                    updatePreferences({ queuePanelSide: value === 'left' ? 'left' : 'right' })
                  }
                  options={[
                    { value: 'right', label: '右侧' },
                    { value: 'left', label: '左侧' }
                  ]}
                />
              </Row>
              <Row label="快进 / 后退步长">
                <Select
                  label="快进后退步长"
                  value={String(preferences.seekStep)}
                  onChange={(value) => updatePreferences({ seekStep: Number(value) })}
                  options={[1, 2, 3, 5, 10, 15, 30, 60].map((v) => ({ value: String(v), label: `${v} 秒` }))}
                />
              </Row>
              <Row label="播放倍速">
                <Select
                  label="默认播放倍速"
                  value={String(preferences.speed)}
                  onChange={(value) => updatePreferences({ speed: Number(value) })}
                  options={[...new Set([...playbackRates, preferences.speed])]
                    .sort((a, b) => a - b)
                    .map((v) => ({ value: String(v), label: `${v}x` }))}
                />
              </Row>
              <Row label="播放音量">
                <input
                  aria-label="默认音量"
                  type="range"
                  min="0"
                  max="1"
                  step=".05"
                  value={preferences.volume}
                  onChange={(e) => updatePreferences({ volume: Number(e.target.value) })}
                />
                <span className="setting-number">{Math.round(preferences.volume * 100)}%</span>
              </Row>
              <Row label="弹幕" description="播放器底部栏的「弹」也可以随时开关">
                <Toggle
                  label="显示弹幕"
                  value={preferences.danmaku}
                  change={(danmaku) => updatePreferences({ danmaku })}
                />
              </Row>
              <Row label="弹幕不透明度">
                <input
                  aria-label="弹幕不透明度"
                  type="range"
                  min="0.2"
                  max="1"
                  step=".05"
                  value={preferences.danmakuOpacity}
                  onChange={(e) => updatePreferences({ danmakuOpacity: Number(e.target.value) })}
                />
                <span className="setting-number">{Math.round(preferences.danmakuOpacity * 100)}%</span>
              </Row>
              <Row label="弹幕字号">
                <input
                  aria-label="弹幕字号"
                  type="range"
                  min="12"
                  max="36"
                  step="1"
                  value={preferences.danmakuFontSize}
                  onChange={(e) => updatePreferences({ danmakuFontSize: Number(e.target.value) })}
                />
                <span className="setting-number">{preferences.danmakuFontSize}</span>
              </Row>
              <Row label="弹幕粗体">
                <Toggle
                  label="弹幕粗体"
                  value={preferences.danmakuBold}
                  change={(danmakuBold) => updatePreferences({ danmakuBold })}
                />
              </Row>
              <Row label="弹幕速度">
                <Select
                  label="弹幕速度"
                  value={String(preferences.danmakuSpeed)}
                  onChange={(value) => updatePreferences({ danmakuSpeed: Number(value) })}
                  options={[0.75, 1, 1.25, 1.5, 2].map((value) => ({
                    value: String(value),
                    label: `${value}x`
                  }))}
                />
              </Row>
              <Row label="弹幕显示区域">
                <input
                  aria-label="弹幕显示区域"
                  type="range"
                  min="0.1"
                  max="1"
                  step=".05"
                  value={preferences.danmakuRegion}
                  onChange={(e) => updatePreferences({ danmakuRegion: Number(e.target.value) })}
                />
                <span className="setting-number">{Math.round(preferences.danmakuRegion * 100)}%</span>
              </Row>
              <Row
                label="图集轮播"
                description="静态图 3 秒，实况播完显示照片 2 秒；手动翻图后取消勾选“轮播”并停留，重新勾选即继续；自动保存播放进度"
              />
            </div>
          </section>
          <section id="settings-shortcuts" className="panel settings-section" hidden={!visible('shortcuts')}>
            <div className="settings-section-heading">
              <Keyboard size={18} />
              <h2>播放快捷键</h2>
              <button title="恢复默认快捷键" onClick={() => setReset('shortcuts')}>
                <RotateCcw size={14} />
                恢复默认
              </button>
            </div>
            <div className="settings-card">
              {(
                Object.entries(shortcutActions) as [
                  ShortcutAction,
                  (typeof shortcutActions)[ShortcutAction]
                ][]
              ).map(([id, action]) => (
                <Row key={id} label={action.label}>
                  <Select
                    label={`${action.label}快捷键`}
                    value={preferences.shortcuts[id]}
                    onChange={(value) =>
                      updatePreferences({
                        shortcuts: {
                          ...preferences.shortcuts,
                          [id]: value as PlaybackPreferences['shortcuts'][typeof id]
                        }
                      })
                    }
                    options={shortcutKeys.map((key) => ({
                      value: key,
                      label: keyLabel(key),
                      disabled:
                        key !== 'None' &&
                        key !== preferences.shortcuts[id] &&
                        Object.values(preferences.shortcuts).includes(key)
                    }))}
                  />
                </Row>
              ))}
            </div>
          </section>
          <section id="settings-storage" className="panel settings-section" hidden={!visible('storage')}>
            <DataPanel part="storage" {...dataPanelProps} />
          </section>
          <section
            id="settings-maintenance"
            className="panel settings-section"
            hidden={!visible('maintenance')}
          >
            <DataPanel part="maintenance" {...dataPanelProps} />
          </section>
          <section id="settings-about" className="panel settings-section" hidden={!visible('about')}>
            <div className="settings-about-brand">
              <BrandMark size={70} />
              <div>
                <h2>MyLike</h2>
                <p>版本 {snapshot?.version ?? '—'} · Windows x64</p>
              </div>
            </div>
            <p className="settings-description">
              喜欢与收藏的本地整理工具。内容和会话保存在本机，播放依赖网络；应用不收集遥测数据。
            </p>
            <div className="settings-card">
              <Row label="项目与版本">
                <button
                  onClick={() =>
                    void perform('打开项目地址', () => call(window.mylike.invoke('openProject', {})))
                  }
                >
                  <GitHubMark size={15} />
                  项目地址
                </button>
                <button
                  disabled={checkingUpdate}
                  onClick={() => {
                    setCheckingUpdate(true)
                    void perform('检查更新', () => call(window.mylike.invoke('checkUpdate', {}))).finally(
                      () => setCheckingUpdate(false)
                    )
                  }}
                >
                  <RotateCcw size={14} className={checkingUpdate ? 'spin' : undefined} />
                  {checkingUpdate ? '检查中…' : '检查更新'}
                </button>
              </Row>
              {update && (update.error || update.available || upToDateVisible) && (
                <p className="settings-description update-status" role="status">
                  {update.error ? (
                    update.error
                  ) : update.available ? (
                    updateProgress ? (
                      <UpdateProgressView progress={updateProgress} onRetry={downloadUpdate} />
                    ) : update.assetUrl ? (
                      <>
                        {`发现新版本 v${update.latest}（当前 v${update.current}）。`}
                        <button className="text-action" onClick={downloadUpdate}>
                          下载并更新
                        </button>
                      </>
                    ) : (
                      `发现新版本 v${update.latest}，但该版本未提供对应安装包。`
                    )
                  ) : (
                    `当前已是最新版本（v${update.current}）。`
                  )}
                </p>
              )}
              <Row label="运行环境" description="诊断仅含版本与进程占用，不含账号、登录凭据或媒体地址">
                <button
                  onClick={() =>
                    void perform('读取诊断', async () =>
                      setDiagnostics(await call(window.mylike.invoke('diagnostics', {})))
                    )
                  }
                >
                  查看诊断
                </button>
                <button
                  onClick={() =>
                    void perform('复制脱敏诊断', async () => {
                      await call(window.mylike.invoke('copyDiagnostics', {}))
                      notice('脱敏诊断已复制。')
                    })
                  }
                >
                  <Copy size={14} />
                  复制诊断信息
                </button>
              </Row>
              {diagnostics && (
                <dl className="diagnostics">
                  <dt>Electron / Chromium</dt>
                  <dd>
                    {diagnostics.electron} / {diagnostics.chromium}
                  </dd>
                  <dt>Node / SQLite</dt>
                  <dd>
                    {diagnostics.node} / {diagnostics.sqlite}
                  </dd>
                  <dt>运行方式</dt>
                  <dd>{diagnostics.packaged ? '生产包' : '开发构建'}</dd>
                  <dt>进程工作集之和</dt>
                  <dd>
                    {diagnostics.processes.reduce((sum, p) => sum + p.memoryMB, 0)} MB（共享页可能重复计入）
                  </dd>
                </dl>
              )}
            </div>
          </section>
          {search && !groups.some((g) => visible(g.id)) && (
            <div className="settings-no-results">
              <Search size={27} />
              <h3>没有找到相关设置</h3>
              <p>试试“播放”“快捷键”或“数据”。</p>
            </div>
          )}
        </div>
      </div>
      {reset && (
        <ConfirmDialog
          title={
            reset === 'shortcuts'
              ? '恢复默认快捷键'
              : reset === 'playback'
                ? '恢复播放默认设置'
                : '恢复通用默认设置'
          }
          busy={busy}
          danger={false}
          confirmLabel="恢复默认"
          cancel={() => setReset(null)}
          confirm={() => {
            // List sort choices are not part of the general settings form; keep them.
            if (reset === 'general')
              updateApplication({ ...appPreferencesSchema.parse({}), librarySort: application.librarySort })
            else if (reset === 'shortcuts')
              updatePreferences({ shortcuts: playbackPreferencesSchema.parse({}).shortcuts })
            else
              updatePreferences({ ...playbackPreferencesSchema.parse({}), shortcuts: preferences.shortcuts })
            setReset(null)
          }}
        >
          <p>只恢复这组偏好，不删除账号、内容或播放记录。</p>
        </ConfirmDialog>
      )}
    </div>
  )
}
