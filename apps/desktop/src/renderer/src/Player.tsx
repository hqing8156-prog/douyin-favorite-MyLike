import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
  type RefObject
} from 'react'
import {
  ArrowLeft,
  ChevronLeft,
  ChevronRight,
  ImageIcon,
  LoaderCircle,
  Volume2,
  VolumeX,
  Play,
  Pause,
  SkipBack,
  SkipForward,
  ListVideo,
  Maximize,
  Minimize,
  RotateCw,
  RotateCcw,
  Download,
  HeartOff,
  Star,
  FileText,
  MessageCircle,
  X
} from 'lucide-react'
import type { PlaybackPosition, PlaybackPreferences, UnlikeTask } from '../../shared/contracts'
import { isLocalWorkId } from '../../shared/contracts'
import type { TranscriptionProgress } from '../../shared/transcription'
import { downloadProgressFraction, type DownloadProgress } from '../../shared/download'
import type { Playback } from './usePlayback'
import { CommentsPanel } from './CommentsPanel'
import { DanmakuLayer } from './DanmakuLayer'
import { GalleryProgress, MediaCaption, SeekBar, SpeedMenu } from './PlayerControls'
import { PreparedVideo } from './PreparedVideo'
import './player.css'
import { usePlayerShortcuts } from './usePlayerShortcuts'
import { useStageZoom } from './useStageZoom'
import { useDanmaku } from './useDanmaku'
import { keyLabel, type ShortcutAction } from '../../shared/preferences'
import { FavoriteDialog } from './FavoriteDialog'
import { cachedCoverUrl } from './CoverImage'
import { call } from './api'
import { splitTranscriptSentences, type TimedTranscriptSegment } from '../../shared/transcription'
import type { TextPlaybackActions, TextPlaybackState } from './text-chrome'

/** A transcript line; `timeSeconds` is null while the text is still streaming. */
type TranscriptLine = { timeSeconds: number | null; text: string }

type Props = {
  playback: Playback
  preferences: PlaybackPreferences
  updatePreferences: (patch: Partial<PlaybackPreferences>) => void
  operationError: string
  clearError: () => void
  login: () => void
  openAuthor: (
    authorId: string | null,
    author: string,
    workId: string,
    accountId: string | null,
    authorUrl?: string | null
  ) => void
  copyAuthor: (author: string) => void
  /** Ctrl+Click on a link in the caption opens it in the system browser. */
  openLink?: (url: string) => void
  unlike: (source?: 'likes' | 'favorites') => void
  unlikeBusy: boolean
  unlikeTask: UnlikeTask | null
  reportError: (message: string) => void
  libraryRevision: number
  queueOpen: boolean
  setQueueOpen: (open: boolean) => void
  queueJump: { current: (index: number) => void }
  commentsOpen: boolean
  setCommentsOpen: (open: boolean) => void
  favoriteOpen: boolean
  setFavoriteOpen: (open: boolean) => void
  fullscreenRoot: RefObject<HTMLDivElement | null>
  fullscreenActive: boolean
  clean: boolean
  setClean: (clean: boolean) => void
  exit: () => Promise<void>
  /** Single-page text reading view, laid over the stage like the old reader. */
  sheet?: ReactNode
  /**
   * Double-page (Folio) text reading: the reader's chrome mirrors this state
   * and sends its button presses back through the actions ref below.
   */
  onTextChrome?: (state: TextPlaybackState) => void
  textChromeActions?: RefObject<TextPlaybackActions | null>
}
const seconds = (value: number) => (Number.isFinite(value) ? Math.max(0, Math.min(86400, value)) : 0)
/** Short videos are quicker to watch, so local transcription only targets long ones. */
const TRANSCRIPTION_MIN_DURATION_SECONDS = 4 * 60
const clock = (value: number) =>
  `${Math.floor(seconds(value) / 60)}:${String(Math.floor(seconds(value) % 60)).padStart(2, '0')}`
function DanmakuSlider(props: {
  label: string
  display: string
  value: number
  min: number
  max: number
  step: number
  onChange: (value: number) => void
}) {
  const fill = props.max === props.min ? 0 : ((props.value - props.min) / (props.max - props.min)) * 100
  return (
    <div className="danmaku-menu-item">
      <div className="danmaku-menu-head">
        <span>{props.label}</span>
        <span className="danmaku-menu-value">{props.display}</span>
      </div>
      <input
        type="range"
        aria-label={props.label}
        min={props.min}
        max={props.max}
        step={props.step}
        value={props.value}
        style={{ '--fill': `${fill}%` } as CSSProperties}
        onChange={(event) => props.onChange(Number(event.target.value))}
      />
    </div>
  )
}
export function Player({
  playback,
  preferences,
  updatePreferences,
  operationError,
  clearError,
  login,
  openAuthor,
  copyAuthor,
  openLink,
  unlike,
  unlikeBusy,
  unlikeTask,
  reportError,
  libraryRevision,
  queueOpen,
  setQueueOpen,
  queueJump,
  commentsOpen,
  setCommentsOpen,
  favoriteOpen,
  setFavoriteOpen,
  fullscreenRoot,
  fullscreenActive,
  clean,
  setClean,
  exit,
  sheet,
  onTextChrome,
  textChromeActions
}: Props) {
  const { queue, media, error } = playback.view!,
    work = queue.work,
    scope = playback.key,
    localWork = isLocalWorkId(work.id)
  const stage = useRef<HTMLElement>(null),
    video = useRef<HTMLVideoElement>(null),
    poster = useRef<HTMLImageElement>(null),
    stillImage = useRef<HTMLImageElement>(null),
    preloadedImage = useRef<HTMLImageElement | null>(null),
    music = useRef<HTMLAudioElement>(null),
    footer = useRef<HTMLElement>(null),
    playerBody = useRef<HTMLDivElement>(null),
    captionReaderDrag = useRef<number | null>(null)
  const [image, setImage] = useState(queue.position.slide),
    [videoPart, setVideoPart] = useState(0),
    [candidate, setCandidate] = useState(0),
    [mediaError, setMediaError] = useState('')
  const [playing, setPlaying] = useState(!queue.completed && preferences.autoplay),
    [slidePinned, setSlidePinned] = useState(false),
    [liveStill, setLiveStill] = useState(false),
    [ready, setReady] = useState(false),
    [seekPreview, setSeekPreview] = useState<number | null>(null),
    [musicTime, setMusicTime] = useState(0),
    [musicDuration, setMusicDuration] = useState(0),
    [galleryElapsed, setGalleryElapsed] = useState(queue.position.seconds),
    [videoTime, setVideoTime] = useState(queue.position.seconds),
    [videoDuration, setVideoDuration] = useState(0),
    [musicWarning, setMusicWarning] = useState('')
  const [coverFailed, setCoverFailed] = useState(false)
  // 单击播放/暂停延迟一点执行，给双击让路：否则第一击会暂停并露出居中的
  // 播放按钮，第二击落在按钮上，浏览器就不再派发 dblclick。
  const mediaClickTimer = useRef<number | null>(null)
  const [captionExpanded, setCaptionExpanded] = useState(false)
  const [captionReaderOpen, setCaptionReaderOpen] = useState(false)
  const [captionReaderWidth, setCaptionReaderWidth] = useState(29)
  const [transcriptOpen, setTranscriptOpen] = useState(false)
  const [transcriptStatus, setTranscriptStatus] = useState<'idle' | 'loading' | 'done' | 'error'>('idle')
  const [transcriptProgress, setTranscriptProgress] = useState<TranscriptionProgress | null>(null)
  const [transcriptSegments, setTranscriptSegments] = useState<TranscriptLine[]>([])
  // Lines from the streamed text fade out while the final transcript fades in,
  // so the completed result replaces them without a hard swap.
  const [transcriptLeavingSegments, setTranscriptLeavingSegments] = useState<TranscriptLine[] | null>(null)
  const [transcriptError, setTranscriptError] = useState('')
  const [rotation, setRotation] = useState(0)
  const [downloadBusy, setDownloadBusy] = useState(false)
  const [downloadStatus, setDownloadStatus] = useState('')
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null)
  const currentWorkId = useRef(work.id)
  const [danmakuMenu, setDanmakuMenu] = useState(false)
  /** Rate shown in the top-left OSD briefly after a playback speed shortcut. */
  const [speedNotice, setSpeedNotice] = useState<number | null>(null)
  const speedNoticeTimer = useRef<number | null>(null)
  const commentsButton = useRef<HTMLButtonElement>(null)
  const transcriptRequest = useRef(0)
  const transcriptSegmentsRef = useRef<TranscriptLine[]>([])
  const transcriptLeaveTimer = useRef<number | null>(null)
  const danmakuControl = useRef<HTMLDivElement>(null)
  const [collected, setCollected] = useState(false),
    [liked, setLiked] = useState(true)
  const captionReaderSize = () => {
    const width = playerBody.current?.clientWidth ?? 0
    const max = width ? Math.min(520, Math.max(320, width - 320)) : 520
    return {
      width,
      min: 320,
      max,
      current: width ? Math.max(320, Math.min(max, (width * captionReaderWidth) / 100)) : 0
    }
  }
  const setCaptionReaderWidthFromClientX = (clientX: number) => {
    const { width, min, max } = captionReaderSize()
    const right = playerBody.current?.getBoundingClientRect().right
    if (!width || right === undefined) return
    setCaptionReaderWidth((Math.max(min, Math.min(max, right - clientX)) / width) * 100)
  }
  useEffect(() => {
    currentWorkId.current = work.id
    setRotation(0)
    setDownloadStatus('')
    setDownloadProgress(null)
    if (mediaClickTimer.current !== null) {
      window.clearTimeout(mediaClickTimer.current)
      mediaClickTimer.current = null
    }
  }, [work.id])
  useEffect(
    () =>
      window.mylike.onDownloadProgress((progress) => {
        if (progress.workId === currentWorkId.current) setDownloadProgress(progress)
      }),
    []
  )
  useEffect(() => setDanmakuMenu(false), [work.id])
  useEffect(() => {
    if (!captionReaderOpen) return
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        setCaptionReaderOpen(false)
      }
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [captionReaderOpen])
  useEffect(() => {
    if (!danmakuMenu) return
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !danmakuControl.current?.contains(event.target))
        setDanmakuMenu(false)
    }
    const escape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setDanmakuMenu(false)
    }
    document.addEventListener('pointerdown', outside)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('pointerdown', outside)
      document.removeEventListener('keydown', escape)
    }
  }, [danmakuMenu])
  // The queue panel is rendered outside the keyed Player, so it needs the footer height
  // published on the shell to stay clear of the controls.
  useLayoutEffect(() => {
    const element = footer.current,
      shell = fullscreenRoot.current
    if (!element || !shell) return
    const apply = () => shell.style.setProperty('--player-footer-height', `${element.offsetHeight}px`)
    apply()
    const observer = new ResizeObserver(apply)
    observer.observe(element)
    return () => observer.disconnect()
  }, [fullscreenRoot])
  useEffect(() => {
    let current = true
    setLiked(true)
    if (!unlikeTask || unlikeTask.source !== 'likes')
      return () => {
        current = false
      }
    void (async () => {
      for (let offset = 0; ; offset += 100) {
        const page = await call(
          window.mylike.invoke('unlikeItems', {
            accountId: unlikeTask.accountId,
            taskId: unlikeTask.id,
            offset,
            limit: 100
          })
        )
        if (!current) return
        if (page.items.some((item) => item.workId === work.id && item.status === 'success')) {
          setLiked(false)
          return
        }
        if (offset + page.items.length >= page.total) return
      }
    })().catch((error) => {
      if (current)
        reportError(`读取取消点赞状态失败：${error instanceof Error ? error.message : String(error)}`)
    })
    return () => {
      current = false
    }
  }, [work.id, unlikeTask?.id, unlikeTask?.updatedAt, unlikeTask?.source, unlikeTask?.accountId, reportError])
  useEffect(() => {
    if (isLocalWorkId(work.id)) {
      setCollected(false)
      return
    }
    let current = true
    void call(window.mylike.invoke('favoriteStatus', { accountId: queue.accountId, workId: work.id }))
      .then((state) => {
        if (current) setCollected(state.collected)
      })
      .catch(() => {})
    return () => {
      current = false
    }
  }, [queue.accountId, work.id, libraryRevision])
  const lastVolume = useRef(preferences.volume || 0.7)
  const lastMusicVolume = useRef(preferences.musicVolume || 0.7)
  /** Speed remembered by the 1x toggle so it can be restored on the next press. */
  const lastSpeed = useRef(preferences.speed === 1 ? 1 : preferences.speed)
  /**
   * Latest speed target. Key repeats can arrive before React commits the previous
   * update, so stepped changes must accumulate from this instead of the prop.
   */
  const speedRef = useRef(preferences.speed)
  speedRef.current = preferences.speed
  const hint = (id: ShortcutAction, text: string) =>
    preferences.shortcuts[id] === 'None' ? text : `${text} (${keyLabel(preferences.shortcuts[id])})`
  const playingRef = useRef(playing),
    imageRef = useRef(image),
    videoPartRef = useRef(videoPart),
    elapsed = useRef(queue.position.seconds),
    lastTick = useRef(performance.now()),
    endedOnce = useRef(queue.completed),
    musicEnded = useRef(false),
    liveHold = useRef<number | null>(null),
    resumeVideo = useRef(queue.position.seconds),
    /** A play() promise can resolve after pause(); do not treat that late event as user intent. */
    pausedAt = useRef(0)
  const disposed = useRef(new WeakSet<HTMLMediaElement>())
  const seekPointer = useRef(false),
    pendingSeek = useRef<number | null>(null),
    seekInFlight = useRef(false),
    /** Fraction of a live slide to seek once its freshly mounted <video> has metadata. */
    pendingGallerySeek = useRef<number | null>(null)
  playingRef.current = playing
  imageRef.current = image
  videoPartRef.current = videoPart
  const mediaType = media?.work.mediaType ?? work.mediaType,
    // Text works open as a scrollable reader instead of a one-slide gallery.
    article = mediaType === 'text',
    gallery = mediaType === 'gallery',
    videoPartCount = !article && !gallery ? (media?.videoParts?.length ?? 0) : 0,
    // 图集里只要有一张实况照片就存在实况原声。纯图集没有实况原声，左右
    // 两个音量条共用同一个数值（volume），改一处另一处跟着变；实况图集里
    // 左侧只调背景音乐（musicVolume），右侧 volume 是实况原声 + 背景音乐
    // 的总音量（背景音乐再乘以 musicVolume）。
    hasLivePhoto =
      gallery &&
      !!media &&
      media.images.some((item, index) => !!(media.local?.images?.[index]?.liveUrl || item.liveUrl)),
    sharedGalleryVolume = gallery && !hasLivePhoto,
    musicControlVolume = sharedGalleryVolume ? preferences.volume : preferences.musicVolume,
    musicOutputVolume = sharedGalleryVolume
      ? preferences.volume
      : gallery
        ? preferences.musicVolume * preferences.volume
        : preferences.musicVolume,
    slide = media?.images[image],
    // Playback prefers the local cache (mylike://media) when the work was
    // pre-cached; remote URLs stay in media.videos/images/music for downloads,
    // transcription and fallbacks.
    remoteVideoSource = media?.videos[candidate],
    localVideoSource = videoPartCount > 0 ? media?.videoParts?.[videoPart] : undefined,
    source = gallery
      ? media?.local?.images?.[image]?.liveUrl || slide?.liveUrl
      : article
        ? undefined
        : media?.local?.videos?.[candidate] || localVideoSource || remoteVideoSource,
    slideImageUrl = media?.local?.images?.[image]?.url || slide?.url,
    musicSource = media?.local?.music || media?.music,
    coverUrl = media?.work.coverUrl || work.coverUrl,
    captionAuthor = media?.work.author || work.author,
    captionAuthorId = media?.work.authorId ?? work.authorId ?? null,
    captionAuthorUrl = media?.work.authorUrl ?? work.authorUrl ?? null,
    captionTitle = media?.caption || media?.work.title || work.title,
    // The library record may carry the duration before the media element loads;
    // when neither is known yet the control stays available.
    transcriptDurationSeconds = work.durationMs ? work.durationMs / 1000 : videoDuration,
    // Streaming sources can report an infinite duration; fall back to the
    // duration collected into the library so the timeline stays usable.
    displayDuration = videoDuration || (work.durationMs ? work.durationMs / 1000 : 0),
    transcriptTooShort =
      transcriptDurationSeconds > 0 && transcriptDurationSeconds <= TRANSCRIPTION_MIN_DURATION_SECONDS,
    captionPublishedAt = media?.work.publishedAt || work.publishedAt
  // Pinch / Ctrl+wheel zoom scales the media layer (video, gallery image or
  // article text) only; overlays and controls stay at their own size.
  const zoomContentSize = () => {
    if (article) return null
    const element = video.current
    if (element && element.videoWidth > 0 && element.videoHeight > 0)
      return { width: element.videoWidth, height: element.videoHeight }
    const picture = poster.current ?? stillImage.current
    if (picture && picture.naturalWidth > 0 && picture.naturalHeight > 0)
      return { width: picture.naturalWidth, height: picture.naturalHeight }
    return null
  }
  const {
    zoom: stageZoom,
    resetZoom: resetStageZoom,
    style: stageZoomStyle
  } = useStageZoom({
    stage,
    contentSize: zoomContentSize,
    resetKey: `${work.id}:${gallery ? image : 0}`
  })
  const chapterPosition = seekPreview ?? videoTime
  const currentChapterIndex =
    media?.chapters?.reduce(
      (active, chapter, index) => (chapter.timeMs / 1000 <= chapterPosition ? index : active),
      -1
    ) ?? -1
  const currentChapter = currentChapterIndex >= 0 ? media?.chapters?.[currentChapterIndex] : undefined
  const updateTranscriptSegments = useCallback((segments: TranscriptLine[]) => {
    transcriptSegmentsRef.current = segments
    setTranscriptSegments(segments)
  }, [])
  // The final transcript replaces the streamed previews; keep the previews on
  // stage for a short cross-fade instead of deleting them in a single frame.
  const finishTranscript = useCallback(
    (text: string, timed?: TimedTranscriptSegment[]) => {
      const next: TranscriptLine[] = timed?.length
        ? timed.map((line) => ({ timeSeconds: line.timeSeconds, text: line.text }))
        : splitTranscriptSentences(text).map((line) => ({ timeSeconds: null, text: line }))
      const current = transcriptSegmentsRef.current
      const currentText = current
        .map((line) => line.text)
        .join('\n')
        .trim()
      const nextText = next
        .map((line) => line.text)
        .join('\n')
        .trim()
      if (next.length && current.length && currentText !== nextText) {
        setTranscriptLeavingSegments(current)
        if (transcriptLeaveTimer.current !== null) window.clearTimeout(transcriptLeaveTimer.current)
        transcriptLeaveTimer.current = window.setTimeout(() => {
          transcriptLeaveTimer.current = null
          setTranscriptLeavingSegments(null)
        }, 260)
      }
      updateTranscriptSegments(next)
      setTranscriptStatus('done')
    },
    [updateTranscriptSegments]
  )
  useEffect(
    () => () => {
      if (transcriptLeaveTimer.current !== null) window.clearTimeout(transcriptLeaveTimer.current)
    },
    []
  )
  const requestTranscription = async () => {
    if (!remoteVideoSource || mediaType !== 'video') return
    const request = ++transcriptRequest.current
    setTranscriptStatus('loading')
    setTranscriptProgress({
      accountId: queue.accountId,
      workId: work.id,
      phase: 'queued',
      currentChunk: 0,
      totalChunks: 0,
      text: ''
    })
    setTranscriptLeavingSegments(null)
    if (transcriptLeaveTimer.current !== null) {
      window.clearTimeout(transcriptLeaveTimer.current)
      transcriptLeaveTimer.current = null
    }
    updateTranscriptSegments([])
    setTranscriptError('')
    try {
      const result = await call(
        window.mylike.invoke('transcribeVideo', {
          accountId: queue.accountId,
          workId: work.id,
          url: remoteVideoSource
        })
      )
      if (request !== transcriptRequest.current || !playback.isCurrent(scope)) return
      finishTranscript(result.text, result.segments)
    } catch (error) {
      if (request !== transcriptRequest.current || !playback.isCurrent(scope)) return
      setTranscriptError(error instanceof Error ? error.message : String(error))
      setTranscriptStatus('error')
    }
  }
  useEffect(
    () =>
      window.mylike.onTranscriptionProgress((progress) => {
        if (
          progress.accountId !== queue.accountId ||
          progress.workId !== work.id ||
          !playback.isCurrent(scope)
        )
          return
        setTranscriptProgress(progress)
        if (progress.phase === 'complete') {
          finishTranscript(progress.text, progress.segments)
          return
        }
        if (progress.segments?.length)
          updateTranscriptSegments(
            progress.segments.map((line) => ({ timeSeconds: line.timeSeconds, text: line.text }))
          )
        else if (!transcriptSegmentsRef.current.some((line) => line.timeSeconds !== null))
          // Before the first timed window has been recognized, plain lines keep
          // the sidebar from staying empty. Once times exist, progress from the
          // subtitle scan (same text, no segments) must not strip them.
          updateTranscriptSegments(
            splitTranscriptSentences(progress.text).map((line) => ({ timeSeconds: null, text: line }))
          )
        setTranscriptStatus('loading')
      }),
    [queue.accountId, work.id, playback, scope, finishTranscript, updateTranscriptSegments]
  )
  const danmakuInfo = !gallery && media?.work.mediaType === 'video' ? (media.danmaku ?? null) : null,
    danmakuAvailable = !!danmakuInfo && danmakuInfo.enabled && danmakuInfo.count > 0,
    danmakuEnabled = preferences.danmaku && danmakuAvailable && !gallery,
    danmakuItems = useDanmaku(media, queue.accountId, video, danmakuEnabled)
  // An unavailable work still keeps its cached cover on stage: signed cover
  // URLs expire, so the app protocol reads the local `.img` copy first.
  const coverSrc = coverUrl ? cachedCoverUrl(coverUrl) : null,
    // The blurred stage backdrop is always a still frame from the work's cover.
    // It used to be a second, muted <video> mirroring playback (and, for
    // galleries, the current slide), so the background animated along with
    // playback and decoded the media twice; the cover keeps it static.
    backdropSrc = coverSrc ?? media?.local?.images?.[0]?.url ?? media?.images[0]?.url ?? null,
    unavailableCover = coverSrc && !coverFailed && (error || mediaError) ? coverSrc : null
  // A retry clears the playback error first, which re-attempts the cover too.
  useEffect(() => setCoverFailed(false), [coverSrc, error, mediaError])
  const position = (): PlaybackPosition => {
    if (!media) return queue.position
    return {
      seconds: gallery
        ? seconds(elapsed.current)
        : article && music.current
          ? seconds(music.current.currentTime)
          : video.current && video.current.readyState >= 1
            ? seconds(video.current.currentTime)
            : seconds(resumeVideo.current),
      slide: gallery ? imageRef.current : videoPartCount > 1 ? videoPartRef.current : 0,
      musicSeconds:
        music.current && music.current.readyState >= 1
          ? seconds(music.current.currentTime)
          : queue.position.musicSeconds
    }
  }
  const positionRef = useRef(position)
  positionRef.current = position
  useEffect(
    () =>
      playback.registerReader(
        scope,
        () => positionRef.current(),
        () => pause()
      ),
    [scope]
  )
  const pause = () => {
    playingRef.current = false
    pausedAt.current = performance.now()
    setPlaying(false)
    video.current?.pause()
    music.current?.pause()
  }
  const play = () => {
    if (queue.completed) {
      void playback.replay()
      return
    }
    playingRef.current = true
    setPlaying(true)
    lastTick.current = performance.now()
    if (liveHold.current === null) void video.current?.play().catch(() => {})
    const audio = music.current
    if (audio) {
      // A gallery can outlast its soundtrack; resuming playback restarts the
      // ended track instead of keeping the player silent.
      if (musicEnded.current) {
        musicEnded.current = false
        audio.currentTime = 0
      }
      void audio.play().catch(() => {})
    }
  }
  const changeSlide = (index: number, manual = false) => {
    const changed = index !== imageRef.current,
      live = !!(media?.local?.images?.[index]?.liveUrl || media?.images[index]?.liveUrl)
    if (manual) setSlidePinned(true)
    liveHold.current = null
    pendingGallerySeek.current = null
    elapsed.current = 0
    setGalleryElapsed(0)
    resumeVideo.current = 0
    setImage(index)
    imageRef.current = index
    if (changed) setReady(false)
    setMediaError('')
    lastTick.current = performance.now()
    if (!changed && live && video.current) {
      // Re-selecting the slide already on stage (its progress segment, or the
      // same index from a drag): the source does not change, so nothing
      // remounts or auto-plays the <video>. Show the resting still and wait
      // for an end that never arrives. Rewind and replay the clip here.
      setLiveStill(true)
      video.current.currentTime = 0
      if (playingRef.current && !queue.completed) {
        setLiveStill(false)
        void video.current.play().catch(() => {})
      }
      return
    }
    setLiveStill(live)
  }
  /** Switch between same-name video segments of one local video work. */
  const changeVideoPart = (index: number) => {
    const count = media?.videoParts?.length ?? 0
    if (index < 0 || index >= count || index === videoPartRef.current) return
    elapsed.current = 0
    resumeVideo.current = 0
    setVideoTime(0)
    setVideoPart(index)
    videoPartRef.current = index
    setReady(false)
    setMediaError('')
    lastTick.current = performance.now()
  }
  /** Jump the live clip to a fraction of its duration from a progress-bar click or drag. */
  const seekLiveTo = (fraction: number) => {
    const element = video.current,
      clamped = Math.max(0, Math.min(1, fraction))
    if (!element || element.readyState < 1 || !Number.isFinite(element.duration) || element.duration <= 0) {
      // A freshly selected clip has no timing yet; onLoadedMetadata applies it.
      pendingGallerySeek.current = clamped
      return
    }
    pendingGallerySeek.current = null
    liveHold.current = null
    lastTick.current = performance.now()
    const target = Math.min(clamped * element.duration, Math.max(0, element.duration - 0.05))
    element.currentTime = target
    setLiveStill(false)
    setGalleryElapsed(seconds(target))
    setVideoTime(seconds(target))
    if (playingRef.current && !queue.completed) void element.play().catch(() => {})
  }
  /** Progress bar selection: change slides; only the active live slide scrubs to the pointer. */
  const selectGallerySlide = (index: number, fraction?: number) => {
    const live = !!(media?.local?.images?.[index]?.liveUrl || media?.images[index]?.liveUrl)
    if (index !== imageRef.current) {
      // Another slide (live or still) always starts from its beginning; the
      // pointer's position inside its segment belongs to the slide already on
      // stage, not the one being switched to.
      changeSlide(index, true)
      return
    }
    if (live && fraction !== undefined) {
      setSlidePinned(true)
      seekLiveTo(fraction)
      return
    }
    changeSlide(index, true)
  }
  const end = () => {
    if (endedOnce.current || !playback.isCurrent(scope)) return
    endedOnce.current = true
    const value = positionRef.current()
    pause()
    void playback.ended(value, true, scope)
  }
  useEffect(() => {
    setCandidate(0)
    setMediaError('')
    setMusicWarning('')
    const part = Math.min(
      Math.max(0, queue.position.slide),
      Math.max(0, (media?.videoParts?.length ?? 1) - 1)
    )
    setVideoPart(part)
    videoPartRef.current = part
    if (!media) {
      setReady(false)
      setLiveStill(false)
    }
    musicEnded.current = false
    liveHold.current = null
    elapsed.current = queue.position.seconds
    setGalleryElapsed(queue.position.seconds)
    resumeVideo.current = queue.position.seconds
    if (media) {
      const index = Math.min(queue.position.slide, Math.max(0, media.images.length - 1))
      setImage(index)
      imageRef.current = index
      setLiveStill(!!media.images[index]?.liveUrl)
    }
  }, [media])
  useEffect(() => {
    const next = gallery && media ? media.images[image + 1] : undefined
    if (!next) return
    const preload = new Image()
    preload.decoding = 'async'
    preload.fetchPriority = 'low'
    preload.src = media?.local?.images?.[image + 1]?.url || next.url
    preloadedImage.current = preload
    return () => {
      if (preloadedImage.current === preload) preloadedImage.current = null
    }
  }, [gallery, image, media])
  useEffect(() => {
    if (video.current) {
      video.current.volume = preferences.volume
      video.current.playbackRate = preferences.speed
    }
    if (music.current) {
      music.current.volume = musicOutputVolume
      music.current.playbackRate = preferences.speed
    }
  }, [preferences.volume, preferences.musicVolume, preferences.speed, source, media, musicOutputVolume])
  useEffect(() => {
    seekPointer.current = false
    pendingSeek.current = null
    seekInFlight.current = false
    setSeekPreview(null)
    setVideoDuration(0)
    const element = video.current
    if (element) disposed.current.delete(element)
    return () => {
      if (element) {
        disposed.current.add(element)
        element.pause()
        element.removeAttribute('src')
        element.load()
      }
    }
  }, [source])
  useEffect(() => {
    const audio = music.current
    // Development StrictMode replays this setup after its own cleanup released
    // the source. React does not re-apply unchanged DOM props, so restore the
    // address here and restart the track while playback is active — the same
    // guard PreparedVideo keeps for the prepared <video>.
    if (audio && musicSource && !audio.getAttribute('src')) {
      audio.src = musicSource
      audio.load()
      if (playingRef.current && !queue.completed) void audio.play().catch(() => {})
    }
    return () => {
      if (audio) {
        disposed.current.add(audio)
        audio.pause()
        audio.removeAttribute('src')
        audio.load()
      }
    }
  }, [musicSource])
  useEffect(() => {
    // Music may already have ended when continuous playback is switched off.
    if (!preferences.continuous && music.current?.ended && playingRef.current) {
      musicEnded.current = false
      music.current.currentTime = 0
      void music.current.play().catch(() => {})
    }
  }, [preferences.continuous])
  useEffect(() => {
    if (!gallery || !media || !ready || !playing || queue.completed || mediaError) return
    lastTick.current = performance.now()
    const timer = setInterval(() => {
      if (!playingRef.current || !playback.isCurrent(scope)) return
      const now = performance.now()
      const delta = (now - lastTick.current) / 1000
      if (source && video.current && Number.isFinite(video.current.currentTime)) {
        setGalleryElapsed(seconds(video.current.currentTime))
      } else if (slidePinned) {
        setGalleryElapsed((current) => seconds(Math.min(3, current + delta)))
      } else {
        elapsed.current += delta
        setGalleryElapsed(seconds(elapsed.current))
      }
      lastTick.current = now
      playback.report(scope, positionRef.current())
      if (source) {
        if (liveHold.current === null) return
        liveHold.current = Math.max(0, liveHold.current - delta)
        if (liveHold.current > 0) return
      } else if (elapsed.current < 3) return
      if (!slidePinned) {
        if (imageRef.current + 1 < media.images.length) {
          changeSlide(imageRef.current + 1)
          return
        }
        if (!preferences.continuous && media.images.length > 1) {
          changeSlide(0)
          return
        }
        if (preferences.continuous && (!media.music || musicEnded.current)) {
          end()
          return
        }
      }
      if (source && video.current) {
        liveHold.current = null
        video.current.currentTime = 0
        void video.current.play().catch(() => {})
      } else if (!preferences.continuous) elapsed.current = 0
    }, 200)
    return () => clearInterval(timer)
  }, [
    gallery,
    media,
    ready,
    playing,
    image,
    source,
    queue.completed,
    mediaError,
    slidePinned,
    preferences.continuous
  ])
  const seek = (amount: number) => {
    const element = (gallery || article) && music.current ? music.current : video.current
    if (!element) return
    const limit = Number.isFinite(element.duration) ? element.duration : displayDuration
    if (limit > 0) element.currentTime = Math.max(0, Math.min(limit, element.currentTime + amount))
  }
  const seekToPending = () => {
    const element = video.current,
      target = pendingSeek.current
    if (!element || target === null) return
    if (element.seeking) {
      seekInFlight.current = true
      return
    }
    if (Math.abs(element.currentTime - target) < 0.1) {
      if (!seekPointer.current) {
        pendingSeek.current = null
        setSeekPreview(null)
      }
      return
    }
    seekInFlight.current = true
    element.currentTime = target
  }
  const requestSeek = (value: number) => {
    pendingSeek.current = value
    setSeekPreview(value)
    if (!seekInFlight.current) seekToPending()
  }
  /** Transcript lines jump the video and the progress bar to where they were spoken. */
  const jumpToTranscriptLine = (line: TranscriptLine) => {
    const time = line.timeSeconds
    const element = video.current
    if (time === null || !element) return
    const duration = Number.isFinite(element.duration) ? element.duration : null
    const target = Math.max(0, duration ? Math.min(time, Math.max(0, duration - 0.05)) : time)
    pendingSeek.current = target
    setSeekPreview(target)
    // A line click is a single target: seek right away instead of queueing
    // behind any seek still in flight, so rapid clicks land on the last line.
    seekInFlight.current = true
    resumeVideo.current = seconds(target)
    setVideoTime(resumeVideo.current)
    element.currentTime = target
  }
  const finishVideoSeek = () => {
    seekPointer.current = false
    if (!seekInFlight.current) seekToPending()
    else if (pendingSeek.current === null) setSeekPreview(null)
  }
  const completeSeek = (element: HTMLVideoElement) => {
    seekInFlight.current = false
    const target = pendingSeek.current
    if (target !== null && Math.abs(element.currentTime - target) >= 0.1) {
      seekToPending()
      return
    }
    resumeVideo.current = seconds(element.currentTime)
    setVideoTime(resumeVideo.current)
    playback.report(scope, positionRef.current())
    if (!seekPointer.current) {
      pendingSeek.current = null
      setSeekPreview(null)
    }
  }
  const fullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => {})
    else void fullscreenRoot.current?.requestFullscreen().catch(() => {})
  }
  const back = () => {
    pause()
    void exit()
  }
  const move = (target: 'next' | 'previous' | number) => {
    pause()
    void playback.move(target)
  }
  queueJump.current = move
  const closeComments = () => {
    setCommentsOpen(false)
    commentsButton.current?.focus()
  }
  const toggleComments = () => {
    if (clean || localWork || !playback.isCurrent(scope)) return
    if (commentsOpen) {
      closeComments()
      return
    }
    setTranscriptOpen(false)
    setCommentsOpen(true)
  }
  const toggleTranscript = () => {
    if (clean || !playback.isCurrent(scope) || transcriptTooShort) return
    if (transcriptOpen) {
      setTranscriptOpen(false)
      return
    }
    setTranscriptOpen(true)
    setCaptionReaderOpen(false)
    setCommentsOpen(false)
    if (transcriptStatus === 'idle' || transcriptStatus === 'error') void requestTranscription()
  }
  const toggleQueue = () => setQueueOpen(!queueOpen)
  const changeClean = (value: boolean) => {
    if (value) {
      setCommentsOpen(false)
      setTranscriptOpen(false)
    }
    setClean(value)
  }
  const openFavorite = () => {
    if (localWork || unlikeBusy || favoriteOpen) return
    if (collected) {
      unlike('favorites')
      return
    }
    if (queue.source && queue.source !== 'likes') return
    setFavoriteOpen(true)
  }
  const openFavoriteFolders = () => {
    if (localWork || unlikeBusy || favoriteOpen) return
    setFavoriteOpen(true)
  }
  const downloadCurrentWork = async () => {
    if (!media || (mediaType === 'video' && !source) || downloadBusy) return
    const requestedWorkId = work.id
    setDownloadBusy(true)
    setDownloadStatus('')
    setDownloadProgress(null)
    try {
      const result = await call(
        window.mylike.invoke('downloadWork', {
          accountId: queue.accountId,
          workId: requestedWorkId,
          mediaType,
          title: media?.work.title || work.title,
          author: captionAuthor,
          publishedAt: captionPublishedAt,
          caption: media?.caption ?? '',
          videos:
            mediaType === 'video'
              ? [
                  remoteVideoSource,
                  ...(media?.videos ?? []).filter((url) => url !== remoteVideoSource)
                ].filter((url): url is string => typeof url === 'string')
              : [],
          images: media?.images ?? []
        })
      )
      if (currentWorkId.current === requestedWorkId) {
        // 等 100% 的收尾过渡动画播完（与 player.css 的 320ms 对应）再切成已导出图标，
        // 免得进度还没走满就瞬间变成绿色。
        await new Promise((resolve) => setTimeout(resolve, 360))
        if (currentWorkId.current === requestedWorkId)
          setDownloadStatus(
            result.fileNames.length === 1
              ? result.fileNames[0]!
              : `${result.fileNames[0]}（${result.fileNames.length} 个文件）`
          )
      }
    } catch (error) {
      reportError(`下载视频失败：${error instanceof Error ? error.message : String(error)}`)
    } finally {
      setDownloadBusy(false)
      setDownloadProgress(null)
    }
  }
  // 进度环固定从 12 点方向起顺时针填充，满一圈即完成；大小未知时停在 0 不动，
  // 不再用旋转动画占位。
  const downloadFraction =
    downloadBusy && downloadProgress ? (downloadProgressFraction(downloadProgress) ?? 0) : null
  const retryMedia = () => {
    pause()
    playingRef.current = true
    setPlaying(true)
    playback.retry()
  }
  const toggleMute = () => {
    // 右侧音量是总音量：静音只清零总音量，实况原声与背景音乐一起静音；
    // 背景音乐自己的音量（musicVolume）保留，恢复时回到之前的水平。
    if (preferences.volume > 0) {
      lastVolume.current = preferences.volume
      updatePreferences({ volume: 0 })
    } else updatePreferences({ volume: lastVolume.current })
  }
  const toggleMusicMute = () => {
    // 左侧背景音乐图标：纯图集与右侧共用 volume，直接复用总音量静音；
    // 实况图集/文章只静音背景音乐（musicVolume），恢复时回到之前的水平。
    if (sharedGalleryVolume) {
      toggleMute()
      return
    }
    if (preferences.musicVolume > 0) {
      lastMusicVolume.current = preferences.musicVolume
      updatePreferences({ musicVolume: 0 })
    } else updatePreferences({ musicVolume: lastMusicVolume.current })
  }
  // 双击画面切换全屏。双击用 click 的 detail 判断，而不是 dblclick：
  // 第一击被延迟后两次点击始终落在同一画面上，浏览器才会把连续点击计成双击。
  const handleMediaClick = (event: { currentTarget?: EventTarget | null; detail?: number }) => {
    const detail = event.detail ?? 1
    if (detail > 2) return
    if (detail === 2) {
      if (mediaClickTimer.current !== null) {
        window.clearTimeout(mediaClickTimer.current)
        mediaClickTimer.current = null
      }
      fullscreen()
      return
    }
    if (mediaClickTimer.current !== null) return
    mediaClickTimer.current = window.setTimeout(() => {
      mediaClickTimer.current = null
      if (playingRef.current) pause()
      else play()
    }, 260)
  }
  useEffect(
    () => () => {
      if (mediaClickTimer.current !== null) window.clearTimeout(mediaClickTimer.current)
      if (speedNoticeTimer.current !== null) window.clearTimeout(speedNoticeTimer.current)
    },
    []
  )
  useEffect(() => {
    if (!preferences.pauseOnBlur) return
    const blur = () => pause()
    window.addEventListener('blur', blur)
    return () => window.removeEventListener('blur', blur)
  }, [preferences.pauseOnBlur])
  const carousel = () => {
    if (!gallery) return
    if (!slidePinned) setSlidePinned(true)
    else {
      elapsed.current = 0
      setGalleryElapsed(0)
      lastTick.current = performance.now()
      setSlidePinned(false)
      play()
    }
  }
  const announceSpeed = (rate: number) => {
    setSpeedNotice(rate)
    if (speedNoticeTimer.current !== null) window.clearTimeout(speedNoticeTimer.current)
    speedNoticeTimer.current = window.setTimeout(() => {
      speedNoticeTimer.current = null
      setSpeedNotice(null)
    }, 1200)
  }
  const cycleSpeed = () => {
    const rates = [0.75, 1, 1.25, 1.5, 1.75, 2]
    const next = rates.find((rate) => rate > preferences.speed) ?? rates[0]!
    updatePreferences({ speed: next })
    announceSpeed(next)
  }
  const changeSpeed = (delta: number) => {
    const current = Math.round(speedRef.current * 10) / 10
    const next = Math.min(3, Math.max(0.5, Math.round((current + delta) * 10) / 10))
    announceSpeed(next)
    if (next === current) return
    speedRef.current = next
    updatePreferences({ speed: next })
  }
  const toggleSpeed = () => {
    const current = Math.round(speedRef.current * 10) / 10
    if (current === 1) {
      speedRef.current = lastSpeed.current
      updatePreferences({ speed: lastSpeed.current })
      announceSpeed(lastSpeed.current)
    } else {
      lastSpeed.current = current
      speedRef.current = 1
      updatePreferences({ speed: 1 })
      announceSpeed(1)
    }
  }
  usePlayerShortcuts(
    preferences.shortcuts,
    {
      playPause: () => (playingRef.current ? pause() : play()),
      previous: () => queue.index > 0 && move('previous'),
      next: () => queue.index + 1 < queue.total && move('next'),
      seekBack: () => (gallery ? image > 0 && changeSlide(image - 1, true) : seek(-preferences.seekStep)),
      seekForward: () =>
        gallery
          ? media && image + 1 < media.images.length && changeSlide(image + 1, true)
          : seek(preferences.seekStep),
      fullscreen,
      queue: toggleQueue,
      clean: () => setClean(!clean),
      continuous: () => updatePreferences({ continuous: !preferences.continuous }),
      rateCycle: cycleSpeed,
      rateDown: () => changeSpeed(-0.1),
      rateUp: () => changeSpeed(0.1),
      rateReset: toggleSpeed,
      mute: toggleMute,
      original: toggleComments,
      favorite: openFavorite,
      favoriteFolders: openFavoriteFolders,
      unlike: () => {
        if ((!queue.source || queue.source === 'likes') && !unlikeBusy) {
          pause()
          unlike()
        }
      }
    },
    stage,
    back,
    () => {
      if (clean) {
        setClean(false)
        return true
      }
      if (commentsOpen) {
        closeComments()
        return true
      }
      return false
    }
  )
  /** Shared by the stage and the favorite dialog's backdrop (see below). */
  const navigateWheel = (delta: number) => {
    if (!preferences.wheelNavigation || !playback.isCurrent(scope)) return
    const direction = delta > 0 ? 'next' : 'previous'
    if (
      (direction === 'next' && queue.index + 1 >= queue.total) ||
      (direction === 'previous' && queue.index === 0)
    )
      return
    if (playback.acceptWheel()) move(direction)
  }
  const wheelAction = useRef<(delta: number) => void>(() => {})
  wheelAction.current = (delta) => {
    // Modal dialogs block the stage; the persistent (non-modal) bar leaves the
    // video interactive, so its presence does not stop wheel navigation.
    if (document.querySelector('dialog[open]:modal')) return
    navigateWheel(delta)
  }
  useEffect(() => {
    let delta = 0,
      at = 0
    const node = stage.current
    const wheel = (event: WheelEvent) => {
      if (
        event.ctrlKey ||
        event.metaKey ||
        Math.abs(event.deltaX) > Math.abs(event.deltaY) ||
        !(event.target instanceof Element) ||
        !event.target.closest('.stage') ||
        !!event.target.closest('.media-caption') ||
        !!event.target.closest('.article-view')
      )
        return
      event.preventDefault()
      if (Date.now() - at > 250 || Math.sign(delta) !== Math.sign(event.deltaY)) delta = 0
      at = Date.now()
      delta += event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? 800 : 1)
      if (Math.abs(delta) >= 80) {
        wheelAction.current(delta)
        delta = 0
      }
    }
    node?.addEventListener('wheel', wheel, { passive: false })
    return () => node?.removeEventListener('wheel', wheel)
  }, [])
  // Folio double-page reader mounts its chrome over the player: mirror the text
  // work's state (background music, like, favorite, comments) and expose the
  // same actions the footer's controls run.
  const hasMusicText = !!musicSource,
    canUnlikeText = !localWork && (!queue.source || queue.source === 'likes'),
    canFavoriteText =
      !localWork && (!queue.source || queue.source === 'likes' || queue.source === 'favorites'),
    favoriteDisabledText = unlikeBusy || (!!queue.source && queue.source !== 'likes' && !collected),
    musicMutedText = musicControlVolume === 0,
    musicTimeWhole = Math.floor(seconds(musicTime)),
    musicDurationWhole = Math.floor(seconds(musicDuration))
  const textChromeReport = useRef(onTextChrome)
  textChromeReport.current = onTextChrome
  useEffect(() => {
    textChromeReport.current?.({
      playing,
      hasMusic: hasMusicText,
      musicMuted: musicMutedText,
      musicVolume: preferences.musicVolume,
      musicTime: musicTimeWhole,
      musicDuration: musicDurationWhole,
      liked,
      canUnlike: canUnlikeText,
      unlikeBusy,
      collected,
      canFavorite: canFavoriteText,
      favoriteDisabled: favoriteDisabledText,
      commentsOpen,
      canComments: !localWork
    })
  }, [
    playing,
    hasMusicText,
    musicMutedText,
    preferences.musicVolume,
    musicTimeWhole,
    musicDurationWhole,
    liked,
    canUnlikeText,
    unlikeBusy,
    collected,
    canFavoriteText,
    favoriteDisabledText,
    commentsOpen,
    localWork,
    onTextChrome
  ])
  if (textChromeActions)
    textChromeActions.current = {
      playPause: () => (playingRef.current ? pause() : play()),
      musicMute: toggleMusicMute,
      musicVolume: (value) =>
        updatePreferences({ musicVolume: Math.min(1, Math.max(0, Number(value) || 0)) }),
      musicSeek: (value) => {
        const audio = music.current
        if (!audio) return
        const duration = Number.isFinite(audio.duration) ? audio.duration : 0
        audio.currentTime = Math.min(
          Math.max(0, Number(value) || 0),
          duration > 0 ? Math.max(0, duration - 0.05) : Number.POSITIVE_INFINITY
        )
      },
      unlike: () => {
        if (canUnlikeText && !unlikeBusy) {
          pause()
          unlike()
        }
      },
      favorite: openFavorite,
      favoriteFolders: openFavoriteFolders,
      comments: toggleComments
    }
  const hasContent = article ? !!media : !!source || !!slide,
    unavailable = !!(error || mediaError),
    captionVisible = !article && (unavailable || (media && hasContent)),
    // With a cached cover the notice moves into the caption band so the cover
    // stays unobstructed; without one it stays centered on the stage.
    noticeInCaption = !!unavailableCover && captionVisible,
    playbackNotice = (
      <>
        <h2>暂时无法播放</h2>
        <p>{error || mediaError}</p>
        <div className="panel-actions">
          <button title="刷新播放地址" onClick={retryMedia}>
            刷新地址重试
          </button>
          <button onClick={login}>打开登录 / 验证</button>
        </div>
      </>
    )
  return (
    <section
      ref={stage}
      className={`player-view${queueOpen && !clean ? ' queue-visible' : ''}${clean ? ' is-clean' : ''}`}
      aria-label="播放器"
    >
      {/* Text works are read by the session-long Folio reader layered over the
          player shell (App.tsx), so its iframe survives work switches. */}
      <header className="player-heading">
        <button className="quiet" aria-label="返回内容库" title="返回内容库 (Esc)" onClick={back}>
          <ArrowLeft size={18} />
          返回
        </button>
      </header>
      {operationError && (
        <div className="player-notice" role="alert">
          {operationError}
          <button aria-label="关闭播放提示" onClick={clearError}>
            <X size={14} />
          </button>
        </div>
      )}
      <div className="player-body" ref={playerBody}>
        <div className="stage" data-rotation={rotation} style={stageZoomStyle}>
          {speedNotice !== null && (
            <div className="speed-notice" role="status" key={speedNotice}>
              {Number.isInteger(speedNotice) ? speedNotice.toFixed(1) : speedNotice}x
            </div>
          )}
          {unavailableCover && (
            <>
              <div
                className="unavailable-backdrop"
                style={{ backgroundImage: `url("${unavailableCover}")` }}
                aria-hidden
              />
              <img
                className="unavailable-cover"
                src={unavailableCover}
                alt=""
                aria-hidden
                draggable={false}
                onError={() => setCoverFailed(true)}
              />
            </>
          )}
          {sheet}
          {/* Text works have no play address to wait for: while the body loads
              the stage stays bare, instead of a spinner over the reader. */}
          {!media && !error && !article && (
            <div className="stage-message">
              <LoaderCircle className="spin" size={30} />
              <h2>正在获取播放地址</h2>
            </div>
          )}
          {unavailable && !noticeInCaption && !sheet && (
            <div className="stage-message" role="alert">
              {playbackNotice}
            </div>
          )}
          {media && !hasContent && (
            <div className="stage-message">
              <ImageIcon size={30} />
              <h2>未取得可播放资源</h2>
              <p>可以刷新地址重试，或稍后重新打开作品。</p>
            </div>
          )}
          {source && mediaType === 'video' && !mediaError && backdropSrc && (
            <div
              className="video-backdrop"
              style={{ backgroundImage: `url("${backdropSrc}")` }}
              aria-hidden
            />
          )}
          {source && !mediaError && (
            <PreparedVideo
              key={source}
              videoRef={video}
              element={!gallery && candidate === 0 ? playback.view?.prepared : undefined}
              volume={preferences.volume}
              speed={preferences.speed}
              src={source}
              className={liveStill ? 'live-resting' : undefined}
              aria-label="当前视频"
              aria-hidden={gallery && liveStill}
              onClick={handleMediaClick}
              autoPlay={playing && !queue.completed}
              loop={!gallery && !preferences.continuous && videoPartCount <= 1}
              playsInline
              onLoadedMetadata={(event) => {
                const element = event.currentTarget
                setVideoDuration(seconds(element.duration))
                const pendingFraction = gallery ? pendingGallerySeek.current : null
                if (pendingFraction !== null) {
                  pendingGallerySeek.current = null
                  liveHold.current = null
                  const duration = element.duration
                  const target =
                    Number.isFinite(duration) && duration > 0
                      ? Math.min(pendingFraction * duration, Math.max(0, duration - 0.05))
                      : 0
                  element.currentTime = target
                  setLiveStill(false)
                  setGalleryElapsed(seconds(element.currentTime))
                  setVideoTime(seconds(element.currentTime))
                  setReady(true)
                  return
                }
                const seekTo = gallery
                  ? Math.min(elapsed.current, element.duration || 0)
                  : resumeVideo.current
                if (seekTo > 0)
                  element.currentTime = Math.min(
                    seekTo,
                    Number.isFinite(element.duration) ? Math.max(0, element.duration - 0.05) : seekTo
                  )
                if (gallery) setGalleryElapsed(seconds(element.currentTime))
                setVideoTime(seconds(element.currentTime))
                setReady(true)
              }}
              onPlay={() => {
                if (!playback.isCurrent(scope) || queue.completed) {
                  video.current?.pause()
                  return
                }
                if (playingRef.current) return
                // A pause() issued right before this play event must win over
                // the element's in-flight play() promise; otherwise the two
                // handlers would restart each other indefinitely.
                if (performance.now() - pausedAt.current < 250) {
                  video.current?.pause()
                  return
                }
                play()
              }}
              onPlaying={() => setLiveStill(false)}
              onPause={(event) => {
                if (gallery && (event.currentTarget.ended || liveHold.current !== null)) return
                if (!disposed.current.has(event.currentTarget) && playingRef.current) pause()
              }}
              onTimeUpdate={() => {
                if (gallery) {
                  if (video.current) {
                    setGalleryElapsed(seconds(video.current.currentTime))
                    setVideoTime(seconds(video.current.currentTime))
                  }
                  return
                }
                if (video.current && video.current.readyState >= 1)
                  resumeVideo.current = seconds(video.current.currentTime)
                setVideoTime(resumeVideo.current)
                playback.report(scope, positionRef.current())
              }}
              onSeeked={(event) => {
                completeSeek(event.currentTarget)
              }}
              onEnded={(event) => {
                if (!playback.isCurrent(scope) || disposed.current.has(event.currentTarget)) return
                if (gallery && event.currentTarget === video.current) {
                  const lastImage = (media?.images.length ?? 0) - 1
                  if (
                    !slidePinned &&
                    lastImage > 0 &&
                    (imageRef.current < lastImage || !preferences.continuous)
                  ) {
                    changeSlide(imageRef.current < lastImage ? imageRef.current + 1 : 0)
                    return
                  }
                  liveHold.current = 0
                  lastTick.current = performance.now()
                  if (poster.current?.complete && poster.current.naturalWidth > 0) setLiveStill(true)
                  else event.currentTarget.currentTime = 0
                } else if (!gallery) {
                  if (videoPartCount > 1) {
                    if (videoPartRef.current + 1 < videoPartCount) {
                      changeVideoPart(videoPartRef.current + 1)
                      return
                    }
                    if (!preferences.continuous) {
                      changeVideoPart(0)
                      return
                    }
                  }
                  if (preferences.continuous) end()
                }
              }}
              onError={() => {
                resumeVideo.current = seconds(video.current?.currentTime ?? resumeVideo.current)
                if (media && !gallery && candidate + 1 < media.videos.length) {
                  setCandidate(candidate + 1)
                  setReady(false)
                } else if (
                  media &&
                  !gallery &&
                  videoPartCount > 1 &&
                  videoPartRef.current + 1 < videoPartCount
                ) {
                  changeVideoPart(videoPartRef.current + 1)
                } else {
                  setMediaError('媒体地址不可用或解码失败。请刷新地址重试。')
                  pause()
                }
              }}
            />
          )}
          {source && gallery && slide && (
            <img
              key={slideImageUrl}
              ref={poster}
              className={`gallery-image live-poster${liveStill ? ' is-visible' : ''}`}
              src={slideImageUrl}
              alt={`实况第 ${image + 1} 张静态照片`}
              aria-hidden={!liveStill}
              onClick={handleMediaClick}
              onLoad={() => {
                if (liveHold.current !== null) setLiveStill(true)
              }}
              onError={() => {
                setLiveStill(false)
                if (liveHold.current !== null && video.current) video.current.currentTime = 0
              }}
            />
          )}
          {gallery && backdropSrc && (
            <div
              className="gallery-backdrop"
              style={{ backgroundImage: `url("${backdropSrc}")` }}
              aria-hidden
            />
          )}
          {!article && !source && slide && (
            <img
              key={image}
              ref={stillImage}
              className="gallery-image"
              src={slideImageUrl}
              alt={`图集第 ${image + 1} 张`}
              onClick={handleMediaClick}
              onLoad={() => setReady(true)}
              onError={() => {
                setMediaError('图片未能加载，请刷新地址重试。')
                pause()
              }}
            />
          )}
          {musicSource && (gallery || article) && (
            <audio
              key={musicSource}
              ref={music}
              src={musicSource}
              preload="auto"
              autoPlay={playing && !queue.completed}
              loop={!preferences.continuous}
              onLoadedMetadata={(event) => {
                const element = event.currentTarget
                if (queue.position.musicSeconds > 0)
                  element.currentTime = Math.min(
                    queue.position.musicSeconds,
                    Number.isFinite(element.duration)
                      ? Math.max(0, element.duration - 0.05)
                      : queue.position.musicSeconds
                  )
                setMusicDuration(seconds(element.duration))
              }}
              onTimeUpdate={(event) => setMusicTime(seconds(event.currentTarget.currentTime))}
              onEnded={(event) => {
                musicEnded.current = true
                // Galleries often outlast their soundtrack. Keep the music
                // running while more slides remain; the last slide keeps the
                // ended state so continuous playback advances as before.
                if (
                  gallery &&
                  media &&
                  preferences.continuous &&
                  playingRef.current &&
                  image + 1 < media.images.length
                ) {
                  musicEnded.current = false
                  event.currentTarget.currentTime = 0
                  void event.currentTarget.play().catch(() => {})
                }
              }}
              onSeeked={(event) => {
                musicEnded.current =
                  Number.isFinite(event.currentTarget.duration) &&
                  event.currentTarget.currentTime >= event.currentTarget.duration - 0.05
                if (playingRef.current && !musicEnded.current) void event.currentTarget.play().catch(() => {})
              }}
              onError={() => {
                musicEnded.current = true
                setMusicWarning(gallery ? '图集音乐暂时不可用，仍可查看图片。' : '文字作品音乐暂时不可用。')
              }}
            />
          )}
          {danmakuEnabled && (
            <DanmakuLayer
              video={video}
              items={danmakuItems}
              opacity={preferences.danmakuOpacity}
              fontSize={preferences.danmakuFontSize}
              bold={preferences.danmakuBold}
              speed={preferences.danmakuSpeed}
              region={preferences.danmakuRegion}
              rotation={rotation}
            />
          )}
          {!article && !playing && hasContent && !queue.completed && !mediaError && (
            <button className="stage-play" aria-label="继续播放媒体" onClick={() => play()}>
              <Play size={52} fill="currentColor" />
            </button>
          )}
          {queue.completed && media && (
            <div className="playback-completed">
              <h2>本轮播放已结束</h2>
              <button title="从头重播" onClick={() => void playback.replay()}>
                <RotateCcw size={17} />
                重新播放当前作品
              </button>
            </div>
          )}
          {media && media.images.length > 1 && (
            <>
              <button
                className="gallery-arrow previous-image"
                aria-label="上一张"
                title={hint('seekBack', '上一张')}
                disabled={image === 0}
                onClick={() => changeSlide(image - 1, true)}
              >
                <ChevronLeft />
              </button>
              <button
                className="gallery-arrow next-image"
                aria-label="下一张"
                title={hint('seekForward', '下一张')}
                disabled={image === media.images.length - 1}
                onClick={() => changeSlide(image + 1, true)}
              >
                <ChevronRight />
              </button>
            </>
          )}
          {media && videoPartCount > 1 && (
            <>
              <button
                className="gallery-arrow previous-image"
                aria-label="上一段"
                title="上一段"
                disabled={videoPart === 0}
                onClick={() => changeVideoPart(videoPart - 1)}
              >
                <ChevronLeft />
              </button>
              <button
                className="gallery-arrow next-image"
                aria-label="下一段"
                title="下一段"
                disabled={videoPart === videoPartCount - 1}
                onClick={() => changeVideoPart(videoPart + 1)}
              >
                <ChevronRight />
              </button>
            </>
          )}
          {/* Author and caption stay readable even when the work itself can no
              longer be played; they come from the stored work when the detail
              request failed. */}
          {captionVisible && !captionReaderOpen && (
            <MediaCaption
              author={captionAuthor}
              authorId={captionAuthorId}
              authorUrl={captionAuthorUrl}
              workId={work.id}
              accountId={queue.accountId}
              title={captionTitle}
              publishedAt={captionPublishedAt}
              gallery={gallery}
              expanded={captionExpanded}
              overlayExpanded={captionExpanded && preferences.captionExpansionMode === 'overlay'}
              overlayWidth={preferences.captionOverlayWidth}
              overlayHeight={preferences.captionOverlayHeight}
              resizeOverlay={(patch) => updatePreferences(patch)}
              togglePlay={() => (playingRef.current ? pause() : play())}
              toggle={() => {
                if (captionExpanded) setCaptionExpanded(false)
                else if (preferences.captionExpansionMode === 'side') {
                  setTranscriptOpen(false)
                  setCaptionReaderOpen(true)
                } else setCaptionExpanded(true)
              }}
              hint="展开 / 收起文案"
              openAuthor={openAuthor}
              copyAuthor={copyAuthor}
              openLink={openLink}
              notice={noticeInCaption ? playbackNotice : undefined}
            />
          )}
          {gallery && media && (
            <div className="gallery-status">
              <span>
                {image + 1} / {media.images.length}
              </span>
            </div>
          )}
          {!gallery && media && videoPartCount > 1 && (
            <div className="gallery-status">
              <span>
                第 {videoPart + 1} / {videoPartCount} 段
              </span>
            </div>
          )}
          {stageZoom > 1 && (
            <button
              className="stage-zoom-reset"
              title="还原画面大小（双指捏合或 Ctrl+滚轮缩放）"
              onClick={resetStageZoom}
            >
              {Math.round(stageZoom * 100)}%
            </button>
          )}
        </div>
        {captionVisible && captionReaderOpen && (
          <aside
            className="caption-reader-panel"
            style={{ '--caption-reader-width': `${captionReaderWidth}%` } as CSSProperties}
          >
            <div
              className="caption-reader-resizer"
              role="separator"
              aria-label="调整文案栏宽度"
              aria-orientation="vertical"
              aria-valuemin={captionReaderSize().min}
              aria-valuemax={captionReaderSize().max}
              aria-valuenow={Math.round(captionReaderSize().current)}
              aria-valuetext={`${Math.round(captionReaderSize().current)} 像素`}
              tabIndex={0}
              title={`拖动调整宽度 · ${Math.round(captionReaderSize().current)}px`}
              onPointerDown={(event) => {
                if (event.button !== 0) return
                event.preventDefault()
                captionReaderDrag.current = event.pointerId
                event.currentTarget.setPointerCapture(event.pointerId)
                setCaptionReaderWidthFromClientX(event.clientX)
              }}
              onPointerMove={(event) => {
                if (captionReaderDrag.current === event.pointerId)
                  setCaptionReaderWidthFromClientX(event.clientX)
              }}
              onPointerUp={(event) => {
                if (captionReaderDrag.current === event.pointerId) captionReaderDrag.current = null
              }}
              onPointerCancel={(event) => {
                if (captionReaderDrag.current === event.pointerId) captionReaderDrag.current = null
              }}
              onKeyDown={(event) => {
                if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
                event.preventDefault()
                event.stopPropagation()
                const size = captionReaderSize()
                if (!size.width) return
                const next =
                  event.key === 'Home'
                    ? size.min
                    : event.key === 'End'
                      ? size.max
                      : size.current + (event.key === 'ArrowLeft' ? 16 : -16)
                setCaptionReaderWidth((Math.max(size.min, Math.min(size.max, next)) / size.width) * 100)
              }}
            />
            <MediaCaption
              author={captionAuthor}
              authorId={captionAuthorId}
              authorUrl={captionAuthorUrl}
              workId={work.id}
              accountId={queue.accountId}
              title={captionTitle}
              publishedAt={captionPublishedAt}
              gallery={gallery}
              expanded
              readerMode
              closeReader={() => setCaptionReaderOpen(false)}
              toggle={() => setCaptionExpanded(false)}
              hint="收起文案"
              openAuthor={openAuthor}
              copyAuthor={copyAuthor}
              openLink={openLink}
              notice={noticeInCaption ? playbackNotice : undefined}
            />
          </aside>
        )}
        {transcriptOpen && !clean && (
          <aside className="transcript-panel" aria-label="视频转写">
            <header className="transcript-toolbar">
              <span>
                视频文字 <small>字幕与语音本机交叉校验</small>
              </span>
              <button aria-label="关闭视频转写" title="关闭视频转写" onClick={() => setTranscriptOpen(false)}>
                <X size={15} />
              </button>
            </header>
            <div className="transcript-content" aria-live="polite" aria-busy={transcriptStatus === 'loading'}>
              {transcriptStatus === 'loading' && (
                <>
                  <p className="transcript-status">
                    <LoaderCircle className="spin" size={16} />
                    {transcriptProgress?.phase === 'queued' && '转写任务排队中……'}
                    {transcriptProgress?.phase === 'checking-subtitles' && '正在检查视频字幕……'}
                    {transcriptProgress?.phase === 'extracting-subtitles' && '发现字幕，正在提取……'}
                    {transcriptProgress?.phase === 'loading-subtitle-model' && '正在准备本机字幕与语音识别……'}
                    {transcriptProgress?.phase === 'recognizing-subtitles' &&
                      `正在识别画面下方字幕（已检查 ${transcriptProgress.currentChunk} 帧）……`}
                    {transcriptProgress?.phase === 'extracting' && '正在读取视频并提取音频……'}
                    {transcriptProgress?.phase === 'loading-model' && '正在加载本地模型……'}
                    {transcriptProgress?.phase === 'recognizing' &&
                      (transcriptProgress.totalChunks
                        ? `正在识别音频（第 ${transcriptProgress.currentChunk} / ${transcriptProgress.totalChunks} 段）……`
                        : `已处理 ${transcriptProgress.currentChunk} 个音频窗口，文字持续更新中……`)}
                    {!transcriptProgress && '正在准备本机转写……'}
                  </p>
                  {transcriptProgress?.phase === 'recognizing' && (
                    <div
                      className="transcript-progress"
                      role="progressbar"
                      aria-label="语音识别进度"
                      aria-valuemin={0}
                      aria-valuemax={transcriptProgress.totalChunks || undefined}
                      aria-valuenow={
                        transcriptProgress.totalChunks ? transcriptProgress.currentChunk : undefined
                      }
                    >
                      <span
                        className={transcriptProgress.totalChunks ? undefined : 'is-indeterminate'}
                        style={
                          transcriptProgress.totalChunks
                            ? {
                                width: `${(transcriptProgress.currentChunk / transcriptProgress.totalChunks) * 100}%`
                              }
                            : undefined
                        }
                      />
                    </div>
                  )}
                </>
              )}
              {(transcriptLeavingSegments || transcriptSegments.length > 0) && (
                <div className="transcript-segments-stack">
                  {transcriptLeavingSegments && (
                    <ol className="transcript-segments transcript-segments--leaving" aria-hidden="true">
                      {transcriptLeavingSegments.map((line, index) => (
                        <li key={`${index}:${line.text}`}>{line.text}</li>
                      ))}
                    </ol>
                  )}
                  {transcriptSegments.length > 0 && (
                    <ol
                      className={`transcript-segments${transcriptLeavingSegments ? ' transcript-segments--enter' : ''}`}
                    >
                      {transcriptSegments.map((line, index) => (
                        <li key={`${index}:${line.text}`}>
                          {line.timeSeconds === null ? (
                            line.text
                          ) : (
                            <button
                              type="button"
                              className="transcript-jump"
                              title="跳转到这一句"
                              onClick={() => jumpToTranscriptLine(line)}
                            >
                              {line.text}
                            </button>
                          )}
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              )}
              {transcriptStatus === 'error' && (
                <div className="transcript-error" role="alert">
                  <p>{transcriptError}</p>
                  <button onClick={() => void requestTranscription()}>重试</button>
                </div>
              )}
              {transcriptStatus === 'done' && !transcriptSegments.length && (
                <p className="transcript-status">没有识别到语音内容。</p>
              )}
            </div>
          </aside>
        )}
        {commentsOpen && !clean && (
          <CommentsPanel
            scope={{
              accountId: queue.accountId,
              queueId: queue.queueId,
              revision: queue.revision,
              workId: work.id
            }}
            isCurrent={() => playback.isCurrent(scope)}
            close={closeComments}
            login={login}
          />
        )}
      </div>
      <footer ref={footer} className="player-footer">
        {gallery && media && media.images.length > 0 && (
          <GalleryProgress
            count={media.images.length}
            active={image}
            progress={source ? (videoDuration > 0 ? galleryElapsed / videoDuration : 0) : galleryElapsed / 3}
            live={media.images.map(
              (item, index) => !!(media.local?.images?.[index]?.liveUrl || item.liveUrl)
            )}
            select={selectGallerySlide}
          />
        )}
        {!gallery && !article && (
          <SeekBar
            label="视频进度"
            duration={displayDuration}
            value={Math.min(seekPreview ?? videoTime, displayDuration || 1)}
            disabled={!ready || !displayDuration}
            chapters={media?.chapters}
            chapterOverview={media?.chapterOverview}
            step={preferences.seekStep}
            pointerDown={() => {
              seekPointer.current = true
              pendingSeek.current = null
            }}
            pointerUp={finishVideoSeek}
            change={(value) => {
              requestSeek(value)
            }}
          />
        )}
        <div className="playback-controls">
          <div className="player-main-controls">
            <button
              aria-label="上一条"
              title={hint('previous', '上一条')}
              disabled={queue.index === 0}
              onClick={() => move('previous')}
            >
              <SkipBack size={19} />
            </button>
            <button
              aria-label={playing ? '暂停播放' : '开始播放'}
              title={hint('playPause', playing ? '暂停播放' : '开始播放')}
              onClick={() => (playingRef.current ? pause() : play())}
            >
              {playing ? <Pause size={20} /> : <Play size={20} />}
            </button>
            <button
              aria-label="下一条"
              title={hint('next', '下一条')}
              disabled={queue.index + 1 >= queue.total}
              onClick={() => move('next')}
            >
              <SkipForward size={19} />
            </button>
            {!article && (!gallery || source) && (
              <span className="player-time">
                {clock(videoTime)} / {clock(displayDuration)}
              </span>
            )}
            {!article && !localWork && (
              <div className="danmaku-control-wrap" ref={danmakuControl}>
                <button
                  className="danmaku-control"
                  aria-label={preferences.danmaku ? '关闭弹幕' : '开启弹幕'}
                  aria-pressed={danmakuEnabled}
                  disabled={!danmakuAvailable}
                  title={
                    danmakuAvailable
                      ? `${preferences.danmaku ? '关闭' : '开启'}弹幕（${danmakuInfo!.count.toLocaleString('zh-CN')} 条）；右键调整字号、区域和速度`
                      : '当前作品暂无弹幕'
                  }
                  onClick={() => updatePreferences({ danmaku: !preferences.danmaku })}
                  onContextMenu={(event) => {
                    event.preventDefault()
                    event.stopPropagation()
                    if (danmakuAvailable) setDanmakuMenu((open) => !open)
                  }}
                >
                  弹
                </button>
                {danmakuMenu && danmakuAvailable && (
                  <div className="danmaku-menu" role="dialog" aria-label="弹幕设置">
                    <div className="danmaku-menu-item">
                      <div className="danmaku-menu-head">
                        <span>字号</span>
                        <span className="danmaku-menu-head-values">
                          <span className="danmaku-menu-value">{preferences.danmakuFontSize}</span>
                          <button
                            type="button"
                            className="danmaku-bold-toggle"
                            aria-pressed={preferences.danmakuBold}
                            onClick={() => updatePreferences({ danmakuBold: !preferences.danmakuBold })}
                          >
                            粗体
                          </button>
                        </span>
                      </div>
                      <input
                        type="range"
                        aria-label="弹幕字号"
                        min="12"
                        max="36"
                        step="1"
                        value={preferences.danmakuFontSize}
                        style={
                          {
                            '--fill': `${((preferences.danmakuFontSize - 12) / 24) * 100}%`
                          } as CSSProperties
                        }
                        onChange={(event) =>
                          updatePreferences({ danmakuFontSize: Number(event.target.value) })
                        }
                      />
                    </div>
                    <DanmakuSlider
                      label="不透明度"
                      display={`${Math.round(preferences.danmakuOpacity * 100)}%`}
                      value={preferences.danmakuOpacity}
                      min={0.2}
                      max={1}
                      step={0.05}
                      onChange={(danmakuOpacity) => updatePreferences({ danmakuOpacity })}
                    />
                    <DanmakuSlider
                      label="显示区域"
                      display={`${Math.round(preferences.danmakuRegion * 100)}%`}
                      value={preferences.danmakuRegion}
                      min={0.1}
                      max={1}
                      step={0.05}
                      onChange={(danmakuRegion) => updatePreferences({ danmakuRegion })}
                    />
                    <DanmakuSlider
                      label="速度"
                      display={`${preferences.danmakuSpeed}x`}
                      value={preferences.danmakuSpeed}
                      min={0.5}
                      max={2}
                      step={0.25}
                      onChange={(danmakuSpeed) => updatePreferences({ danmakuSpeed })}
                    />
                    <p className="danmaku-menu-hint">左键「弹」快速开关</p>
                  </div>
                )}
              </div>
            )}
            {currentChapter && !article && (!gallery || source) && (
              <span
                className="player-current-chapter"
                title={`${currentChapter.title} · ${currentChapter.detail}`}
              >
                第{currentChapterIndex + 1}章：{currentChapter.title}
              </span>
            )}
            {(gallery || article) && media?.music && (
              <>
                <div className="gallery-music-volume">
                  <button
                    aria-label={musicControlVolume === 0 ? '恢复背景音乐音量' : '静音背景音乐'}
                    aria-pressed={musicControlVolume === 0}
                    title={musicControlVolume === 0 ? '恢复背景音乐音量' : '静音背景音乐'}
                    onClick={toggleMusicMute}
                  >
                    {musicControlVolume === 0 ? <VolumeX size={17} /> : <Volume2 size={17} />}
                  </button>
                  <div className="gallery-music-volume-popover" role="group" aria-label="背景音乐音量">
                    <input
                      aria-label="背景音乐音量"
                      aria-orientation="vertical"
                      type="range"
                      min="0"
                      max="1"
                      step=".05"
                      value={musicControlVolume}
                      style={{ '--volume-progress': `${musicControlVolume * 100}%` } as CSSProperties}
                      onChange={(event) => {
                        const value = Number(event.target.value)
                        updatePreferences(sharedGalleryVolume ? { volume: value } : { musicVolume: value })
                      }}
                    />
                  </div>
                </div>
                <div className="gallery-music-seek">
                  <SeekBar
                    label="音乐进度"
                    duration={musicDuration}
                    value={Math.min(musicTime, musicDuration || 1)}
                    step={preferences.seekStep}
                    change={(value) => {
                      if (music.current) music.current.currentTime = value
                    }}
                  />
                  <span className="gallery-music-time">
                    {clock(musicTime)} / {clock(musicDuration)}
                  </span>
                </div>
              </>
            )}
          </div>
          <span
            className="player-queue-position"
            title={queue.mode === 'shuffle' ? '洗牌播放' : queue.mode === 'reverse' ? '倒序播放' : '顺序播放'}
          >
            {queue.index + 1} / {queue.total}
          </span>
          <div className="player-tools">
            {musicWarning && (
              <span className="music-warning" role="status">
                {musicWarning}
              </span>
            )}
            {gallery && (
              <label
                className="carousel-control"
                title={
                  slidePinned
                    ? '手动翻图后停留，已取消勾选；勾选后继续自动轮播'
                    : '取消勾选后停留，不自动翻页'
                }
              >
                <input type="checkbox" checked={!slidePinned} onChange={() => carousel()} />
                轮播
              </label>
            )}
            {!article && (
              <label className="continuous-control" title={hint('continuous', '关闭时循环当前作品')}>
                <input
                  type="checkbox"
                  checked={preferences.continuous}
                  onChange={(event) => updatePreferences({ continuous: event.target.checked })}
                />
                连播
              </label>
            )}
            <label className="clean-control" title={hint('clean', '清屏 / 退出清屏')}>
              <input
                type="checkbox"
                checked={clean}
                onChange={(event) => {
                  changeClean(event.target.checked)
                  event.target.blur()
                }}
              />
              清屏
            </label>
            {!article && (
              <button
                className="rotate-control"
                aria-label="顺时针旋转画面90度"
                title={`顺时针旋转画面90度（当前${rotation}度）`}
                aria-pressed={rotation !== 0}
                onClick={() => setRotation((angle) => (angle + 90) % 360)}
              >
                <RotateCw size={19} />
              </button>
            )}
            {(queue.source === 'likes' || queue.source === 'favorites') && media && !localWork && (
              <button
                className={`download-control${downloadStatus ? ' is-downloaded' : ''}${downloadBusy ? ' is-downloading' : ''}`}
                aria-label={
                  downloadBusy
                    ? downloadFraction === null
                      ? '正在下载'
                      : `正在下载 ${Math.round(downloadFraction * 100)}%`
                    : downloadStatus
                      ? `已导出：${downloadStatus}`
                      : '导出当前作品'
                }
                title={
                  downloadBusy
                    ? downloadFraction === null
                      ? '正在下载…'
                      : `正在下载 ${Math.round(downloadFraction * 100)}%`
                    : downloadStatus
                      ? `已导出：${downloadStatus}`
                      : '视频保存为 MP4；图集保存图片；下载目录可在设置中更改'
                }
                disabled={downloadBusy}
                onClick={() => void downloadCurrentWork()}
              >
                {downloadBusy ? (
                  <span className="download-progress" aria-hidden="true">
                    <svg className="download-progress-ring" viewBox="0 0 26 26">
                      <circle className="download-progress-track" cx="13" cy="13" r="11.5" />
                      <circle
                        className="download-progress-value"
                        cx="13"
                        cy="13"
                        r="11.5"
                        pathLength={100}
                        style={{ strokeDashoffset: 100 - (downloadFraction ?? 0) * 100 }}
                      />
                    </svg>
                    <span className="download-progress-icon">
                      <Download size={13} />
                    </span>
                  </span>
                ) : (
                  <Download size={19} />
                )}
              </button>
            )}
            {(!queue.source || queue.source === 'likes') && (
              <button
                className={`unlike-control${liked ? ' is-liked' : ''}`}
                aria-label="取消当前点赞"
                aria-pressed={liked}
                title={hint('unlike', '取消当前点赞（需确认）')}
                disabled={unlikeBusy}
                onClick={() => {
                  pause()
                  unlike()
                }}
              >
                <HeartOff size={19} />
              </button>
            )}
            {!localWork && (!queue.source || queue.source === 'likes' || queue.source === 'favorites') && (
              <button
                className={`favorite-control${collected ? ' is-collected' : ''}`}
                aria-label={collected ? '取消当前收藏' : '收藏当前作品'}
                aria-pressed={collected}
                title={hint(
                  'favorite',
                  collected ? '左键取消当前收藏，右键选择收藏夹' : '左键收藏，右键选择收藏夹'
                )}
                disabled={unlikeBusy || (!!queue.source && queue.source !== 'likes' && !collected)}
                onClick={openFavorite}
                onMouseDown={(event) => {
                  if (event.button !== 2) return
                  event.preventDefault()
                  event.stopPropagation()
                  openFavoriteFolders()
                }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  openFavoriteFolders()
                }}
              >
                <Star size={19} fill="currentColor" />
              </button>
            )}
            {!article && !gallery && source && !localWork && (
              <button
                className="transcript-control"
                aria-label={
                  transcriptTooShort
                    ? '仅支持 4 分钟以上的视频转写'
                    : transcriptOpen
                      ? '关闭视频转写'
                      : '转写视频'
                }
                aria-pressed={transcriptOpen}
                title={transcriptTooShort ? '仅支持 4 分钟以上的视频转写' : '转写视频（本机 SenseVoice）'}
                disabled={transcriptTooShort}
                onClick={toggleTranscript}
              >
                <FileText size={19} />
              </button>
            )}
            {!localWork && (
              <button
                ref={commentsButton}
                aria-label="查看评论"
                aria-pressed={commentsOpen}
                title={hint('original', '查看评论')}
                onClick={toggleComments}
              >
                <MessageCircle size={19} />
              </button>
            )}
            <button
              aria-label="显示播放队列"
              title={hint('queue', '播放队列')}
              aria-pressed={queueOpen}
              onClick={() => setQueueOpen(!queueOpen)}
            >
              <ListVideo size={19} />
            </button>
            {!article && (
              <SpeedMenu
                value={preferences.speed}
                hint={hint('rateCycle', '倍速循环（0.75x–2x）')}
                change={(speed) => updatePreferences({ speed })}
              />
            )}
            {!article && (
              <label title="音量">
                <button
                  aria-label={preferences.volume === 0 ? '恢复音量' : '静音'}
                  title={hint('mute', '静音 / 恢复音量')}
                  onClick={toggleMute}
                  onDoubleClick={() => updatePreferences({ volume: 0 })}
                >
                  {preferences.volume === 0 ? <VolumeX size={17} /> : <Volume2 size={17} />}
                </button>
                <input
                  aria-label="音量"
                  type="range"
                  min="0"
                  max="1"
                  step=".05"
                  value={preferences.volume}
                  onChange={(event) => updatePreferences({ volume: Number(event.target.value) })}
                />
              </label>
            )}
            <button
              aria-label={fullscreenActive ? '退出全屏' : '全屏'}
              title={hint('fullscreen', fullscreenActive ? '退出全屏' : '全屏')}
              onClick={fullscreen}
            >
              {fullscreenActive ? <Minimize size={19} /> : <Maximize size={19} />}
            </button>
          </div>
        </div>
      </footer>
      {favoriteOpen && (
        <FavoriteDialog
          scope={{
            accountId: queue.accountId,
            queueId: queue.queueId,
            revision: queue.revision,
            workId: work.id
          }}
          close={() => setFavoriteOpen(false)}
          login={login}
          saved={() => setCollected(true)}
          keepOpen={preferences.keepFavoritePanel}
          uncollect={() => unlike('favorites')}
        />
      )}
    </section>
  )
}
