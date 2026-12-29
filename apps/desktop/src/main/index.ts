import { app, BrowserWindow, dialog, ipcMain, net, protocol, session, screen } from 'electron'
import { createWriteStream, mkdirSync, existsSync } from 'node:fs'
import {
  mkdir,
  mkdtemp,
  access,
  open,
  readFile,
  rename,
  writeFile,
  appendFile,
  stat,
  unlink,
  rm
} from 'node:fs/promises'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { randomUUID } from 'node:crypto'
import { resolve, join, sep, isAbsolute } from 'node:path'
import { tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { commands, type Command, type TopControlsVisibility } from '../shared/contracts'
import { stepAppZoom } from '../shared/preferences'
import {
  CHANNEL,
  CHANGED,
  BEFORE_QUIT,
  DOWNLOAD_PROGRESS,
  DRAWER_IMPORT_PROGRESS,
  FOLIO_PROGRESS,
  QUIT_READY,
  SENSE_VOICE_PROGRESS,
  TOP_CONTROLS_VISIBILITY,
  TRANSCRIPTION_PROGRESS,
  UPDATE_PROGRESS,
  WINDOW_CONTROL
} from '../shared/channels'
import type { DownloadProgress } from '../shared/download'
import type { TranscriptionProgress } from '../shared/transcription'
import type {
  DrawerImportProgress,
  FolioDownloadProgress,
  SenseVoiceDownloadProgress,
  UpdateDownloadProgress
} from '../shared/contracts'
import { Database } from './storage/client'
import { DouyinEngine } from './douyin/engine'
import { normaliseArticleCaption, unescapeArticleMarkdown } from './article-export'
import { safeMediaUrl } from './douyin/parse'
import { mediaUrlExpired } from '../shared/media-url'
import { Application } from './application'
import { AppError, publicError } from './errors'
import {
  COVER_CACHE_MAX_BYTES,
  coverCacheName,
  coverCacheNames,
  imageContentType,
  legacyCoverCacheName,
  resolveCoverCacheDir
} from './cover-cache'
import { MIN_WINDOW_HEIGHT, MIN_WINDOW_WIDTH, restoreWindowState } from './window-state'
import { inspectFolioResources, resolveFolioDirectory } from './folio-resources'
import { cleanupOldPortableExecutables } from './update-install'
import { MediaCache, serveFileRange } from './media-cache'
import { version } from '../../package.json'

// corsEnabled: the Folio iframe (mylike://ui/folio) reads app://cover pictures
// (the article cover and body pictures, sent with Access-Control-Allow-Origin)
// through fetch / a CORS image, to typeset them into the book.
protocol.registerSchemesAsPrivileged([
  {
    scheme: 'mylike',
    privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
  }
])
// DComp can retain a stale video presentation rectangle after clean-mode
// relayout on Windows; resizing the native window clears it. Use Chromium's
// regular presentation path while retaining GPU rendering and video decoding.
if (process.platform === 'win32') app.commandLine.appendSwitch('disable-direct-composition')
app.setName('MyLike')
const data = process.env.MYLIKE_USER_DATA
if (data && isAbsolute(data)) app.setPath('userData', data)
else app.setPath('userData', join(app.getPath('appData'), 'MyLikeElectron'))
let mainWindow: BrowserWindow | null = null
let service: Application | null = null
let quitting = false
let closePrompt = false
let backgroundRestored = false
function isUiUrl(value: string): boolean {
  try {
    const url = new URL(value)
    if (url.protocol === 'mylike:' && url.hostname === 'ui' && !url.username && !url.password) return true
    return (
      !app.isPackaged &&
      !!process.env.ELECTRON_RENDERER_URL &&
      url.origin === new URL(process.env.ELECTRON_RENDERER_URL).origin
    )
  } catch {
    return false
  }
}
let quitFlush: { nonce: string; resolve: () => void } | null = null
ipcMain.on(QUIT_READY, (event, nonce: unknown) => {
  if (
    mainWindow &&
    event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame &&
    nonce === quitFlush?.nonce
  )
    quitFlush?.resolve()
})
async function flushRenderer(): Promise<void> {
  const win = mainWindow
  if (!win || win.isDestroyed()) return
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer)
      quitFlush = null
      resolve()
    }
    const timer = setTimeout(done, 1200),
      nonce = randomUUID()
    quitFlush = { nonce, resolve: done }
    win.webContents.send(BEFORE_QUIT, nonce)
  })
}
/**
 * A writeback may still be walking the platform queue when the user closes the
 * window. Closing the window would stop the main process, so ask first: keep
 * running hidden until the current queue finishes, or stop this sync and quit.
 */
async function promptWritebackClose(win: BrowserWindow): Promise<void> {
  if (closePrompt) return
  closePrompt = true
  try {
    if (process.env.MYLIKE_HEADLESS === '1') {
      app.quit()
      return
    }
    const pending = service ? await service.pendingFavoriteWrites().catch(() => 0) : 0
    const { response } = await dialog.showMessageBox(win, {
      type: 'question',
      title: '写回仍在进行',
      message: '写回仍在进行',
      detail: `${pending ? `还有约 ${pending} 项待写回。` : '平台写回尚未结束。'}请选择本次执行的操作：\n\n· 后台继续进行：隐藏应用，写回结束后自动退出。\n· 关闭本次同步：停止写回并退出，未完成的操作会保留在队列中。`,
      buttons: ['后台继续进行', '关闭本次同步'],
      defaultId: 0,
      cancelId: 0,
      noLink: true
    })
    if (response === 1) {
      app.quit()
      return
    }
    backgroundRestored = false
    win.hide()
    const idle = service?.whenFavoriteSyncIdle()
    if (!idle) {
      app.quit()
      return
    }
    void idle.then(() => {
      if (!quitting && !backgroundRestored) app.quit()
    })
  } finally {
    closePrompt = false
  }
}
const changed = () => {
  if (!quitting && mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(CHANGED)
}

async function bootstrap(): Promise<void> {
  const db = new Database(join(app.getPath('userData'), 'mylike.sqlite'))
  await db.ready
  const preferences = await db.call('appPreferences', {})
  const remembered = preferences.rememberWindow
    ? restoreWindowState(
        await db.call('windowState', {}),
        screen.getAllDisplays().map((d) => d.workArea)
      )
    : null
  const root = resolve(__dirname, '../renderer')
  const uiSession = session.fromPartition('persist:mylike-ui')
  const coverInflight = new Map<string, Promise<Buffer>>()
  /** Repeated renders of the same broken cover must not flood the console. */
  const reportedCoverFailures = new Set<string>()
  const accountIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  /**
   * Article images are signed CDN URLs that only answer to the logged-in
   * Douyin session; public covers load without it. The renderer passes the
   * queue's account id so those downloads can use that account's partition.
   */
  const coverSession = (accountId: string | null): Electron.Session | null => {
    if (!accountId || !accountIdPattern.test(accountId)) return null
    const partition = `persist:mylike-${accountId}`
    if (!existsSync(join(app.getPath('userData'), 'Partitions', `mylike-${accountId}`))) return null
    return session.fromPartition(partition)
  }
  let coverDirectoryCache: string | null = null
  const coverDirectory = async (): Promise<string> => {
    if (coverDirectoryCache) return coverDirectoryCache
    const current = await db.call('appPreferences', {})
    coverDirectoryCache = resolveCoverCacheDir(current.coverCachePath, app.getPath('userData'))
    return coverDirectoryCache
  }
  // Folio reader files: the downloaded copy in the configured (or userData)
  // directory wins; development builds and tests fall back to the copy shipped
  // in out/renderer, which packaged builds leave out.
  let folioServeRoot: string | null | undefined
  const folioRoot = async (): Promise<string | null> => {
    if (folioServeRoot !== undefined) return folioServeRoot
    const current = await db.call('appPreferences', {})
    const directory = resolveFolioDirectory(current.folioPath, app.getPath('userData'))
    const { installed } = await inspectFolioResources(directory)
    if (installed) folioServeRoot = directory
    else {
      const bundled = resolve(root, 'folio')
      folioServeRoot = existsSync(join(bundled, 'index.html')) ? bundled : null
    }
    return folioServeRoot
  }
  /** The refresh task skips works whose image is already on disk. */
  const cachedCover = async (remote: string): Promise<boolean> => {
    const directory = await coverDirectory()
    for (const name of [...coverCacheNames(remote), legacyCoverCacheName(remote)]) {
      try {
        await access(join(directory, name))
        return true
      } catch {
        // Try the next name.
      }
    }
    return false
  }
  /**
   * Errors meaning the CDN no longer serves the image even though its
   * signature is still valid. The stored address is dropped so the cover
   * refresh can fetch a replacement from the detail endpoint.
   */
  const coverUrlGone = (message: string): boolean =>
    /^HTTP (400|403|404|410)$/.test(message) ||
    message.startsWith('not an image') ||
    message === 'unsupported image'
  /** A small on-disk trail makes CDN refusals diagnosable after the fact. */
  const logCoverFailure = async (message: string) => {
    try {
      const logs = join(app.getPath('userData'), 'logs')
      await mkdir(logs, { recursive: true })
      await appendFile(join(logs, 'covers.log'), `${new Date().toISOString()} ${message}\n`)
    } catch {
      // Diagnostics must never stop a cover from rendering.
    }
  }
  const fetchCover = async (
    fetcher: Electron.Session,
    remote: string,
    referer: string | null
  ): Promise<Buffer> => {
    const response = await fetcher.fetch(remote, {
      headers: referer ? { Referer: referer } : {}
    })
    if (!response.ok) throw new Error(`HTTP ${response.status}`)
    const type = response.headers.get('content-type') ?? ''
    if (!type.startsWith('image/')) throw new Error(`not an image (${type || 'unknown'})`)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (!bytes.length || bytes.length > COVER_CACHE_MAX_BYTES) throw new Error('image too large')
    if (!imageContentType(bytes).startsWith('image/')) throw new Error('unsupported image')
    return bytes
  }
  const downloadCover = async (remote: string, accountId: string | null): Promise<Buffer> => {
    // An expired signature is refused by the CDN no matter which session or
    // referer is used, so fail before spending requests on it.
    if (mediaUrlExpired(remote)) throw new Error('signed URL expired')
    const key = `${accountId ?? 'ui'}:${remote}`
    const inflight = coverInflight.get(key)
    if (inflight) return inflight
    const task = (async () => {
      const accountSession = coverSession(accountId)
      // Signed-in session first; the UI session keeps public covers working.
      // The CDN's hotlink check varies per URL, so both a same-site Referer
      // and no Referer at all are tried before giving up.
      const attempts: { fetcher: Electron.Session; referer: string | null }[] = []
      if (accountSession)
        attempts.push(
          { fetcher: accountSession, referer: 'https://www.douyin.com/' },
          { fetcher: accountSession, referer: null }
        )
      attempts.push(
        { fetcher: uiSession, referer: 'https://www.douyin.com/' },
        { fetcher: uiSession, referer: null }
      )
      let bytes: Buffer | null = null,
        failure: unknown = null
      for (const attempt of attempts) {
        try {
          bytes = await fetchCover(attempt.fetcher, remote, attempt.referer)
          break
        } catch (error) {
          failure = error
        }
      }
      if (!bytes) throw failure instanceof Error ? failure : new Error('image unavailable')
      try {
        const directory = await coverDirectory()
        await mkdir(directory, { recursive: true })
        const file = join(directory, coverCacheName(remote, bytes))
        const temporary = `${file}.${randomUUID()}.tmp`
        await writeFile(temporary, bytes)
        await rename(temporary, file)
      } catch (error) {
        // A broken custom directory must not stop covers from rendering.
        console.warn(`[cover] cache write failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      return bytes
    })()
    coverInflight.set(key, task)
    void task
      .catch(() => {})
      .finally(() => {
        if (coverInflight.get(key) === task) coverInflight.delete(key)
      })
    return task
  }
  /** Fetches a Douyin CDN media URL with the account session and referer retries. */
  const fetchMediaResponse = async (remote: string, accountId: string | null): Promise<Response> => {
    if (mediaUrlExpired(remote)) throw new Error('signed URL expired')
    const accountSession = coverSession(accountId)
    const fetchers = accountSession ? [accountSession, uiSession] : [uiSession]
    let failure: unknown = new Error('media unavailable')
    for (const fetcher of fetchers) {
      for (const referer of ['https://www.douyin.com/', '']) {
        try {
          const response = await fetcher.fetch(remote, {
            headers: referer ? { Referer: referer } : {}
          })
          if (!response.ok) {
            failure = new Error(`HTTP ${response.status}`)
            await response.body?.cancel().catch(() => {})
            continue
          }
          return response
        } catch (error) {
          failure = error
        }
      }
    }
    throw failure instanceof Error ? failure : new Error('media unavailable')
  }
  const mediaCache = new MediaCache({
    userData: app.getPath('userData'),
    getPreferences: () => db.call('appPreferences', {}),
    fetchMedia: (remote, accountId) => fetchMediaResponse(remote, accountId),
    cacheImage: (remote, accountId) => downloadCover(remote, accountId)
  })
  mediaCache.updatePreferences(preferences)
  type DownloadTaskControl = {
    controller: AbortController
    paused: boolean
    waiters: Array<() => void>
  }
  // Tasks are keyed by the renderer's taskId so a running transfer can be
  // paused between chunks or aborted with cleanup.
  const downloadTasks = new Map<string, DownloadTaskControl>()
  const downloadCancelled = () => new AppError('DOWNLOAD_CANCELLED', '下载已终止。')
  const waitForDownload = async (control: DownloadTaskControl | null) => {
    if (!control) return
    while (control.paused && !control.controller.signal.aborted) {
      await new Promise<void>((resolve) => control.waiters.push(resolve))
    }
    if (control.controller.signal.aborted) throw downloadCancelled()
  }
  const sanitizePathSegment = (value: string) =>
    value
      .normalize('NFKC')
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
      .replace(/[. ]+$/g, '')
      .trim()
      .slice(0, 100)
      .replace(/[. ]+$/g, '')
  const downloadDirectory = async (folder?: string) => {
    const preferences = await db.call('appPreferences', {})
    const base = resolve(preferences.downloadPath || join(app.getPath('downloads'), 'MyLike'))
    if (!folder) {
      await mkdir(base, { recursive: true })
      return base
    }
    const name = sanitizePathSegment(folder)
    if (!name || name === '.' || name === '..')
      throw new AppError('INVALID_INPUT', '收藏夹名称无法用作文件夹名。')
    const directory = join(base, name)
    if (!directory.startsWith(base + sep)) throw new AppError('INVALID_INPUT', '收藏夹名称无法用作文件夹名。')
    await mkdir(directory, { recursive: true })
    return directory
  }
  const downloadVideo = async (
    input: {
      accountId: string
      workId: string
      title: string
      url: string
      folder?: string
    },
    report?: (receivedBytes: number, totalBytes: number | null) => void,
    control: DownloadTaskControl | null = null
  ): Promise<{ fileName: string }> => {
    const remote = safeMediaUrl(input.url)
    if (!remote) throw new AppError('INVALID_MEDIA_URL', '视频地址无效。')
    if (mediaUrlExpired(remote))
      throw new AppError('MEDIA_URL_EXPIRED', '视频地址已过期，请重新打开作品后再试。')
    const directory = await downloadDirectory(input.folder)
    const accountSession = coverSession(input.accountId)
    const fetchers = accountSession ? [accountSession, uiSession] : [uiSession]
    let response: Response | null = null
    let failure = '无法从抖音 CDN 获取视频。'
    for (const fetcher of fetchers) {
      for (const referer of ['https://www.douyin.com/', '']) {
        if (control?.controller.signal.aborted) throw downloadCancelled()
        try {
          const current = await fetcher.fetch(remote, {
            headers: referer ? { Referer: referer } : {},
            ...(control ? { signal: control.controller.signal } : {})
          })
          if (!current.ok) {
            failure = `视频下载失败：HTTP ${current.status}。`
            await current.body?.cancel()
            continue
          }
          const contentType = current.headers.get('content-type')?.toLowerCase() ?? ''
          if (
            contentType &&
            !contentType.startsWith('video/') &&
            !contentType.startsWith('application/octet-stream')
          ) {
            failure = '抖音返回的内容不是视频文件，请刷新作品后重试。'
            await current.body?.cancel()
            continue
          }
          response = current
          break
        } catch (error) {
          if (control?.controller.signal.aborted) throw downloadCancelled()
          failure = `视频下载失败：${error instanceof Error ? error.message : String(error)}`
        }
      }
      if (response) break
    }
    if (!response?.body) throw new AppError('MEDIA_DOWNLOAD_FAILED', failure)
    const body = response.body
    const contentLength = Number(response.headers.get('content-length'))
    const totalBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : null
    let receivedBytes = 0
    let lastReport = 0
    const tracked = (async function* () {
      for await (const chunk of body as AsyncIterable<Uint8Array>) {
        await waitForDownload(control)
        receivedBytes += chunk.byteLength
        const now = Date.now()
        if (now - lastReport >= 100 || (totalBytes !== null && receivedBytes >= totalBytes)) {
          lastReport = now
          report?.(receivedBytes, totalBytes)
        }
        yield chunk
      }
    })()
    let title = input.title
      .normalize('NFKC')
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
      .replace(/[. ]+$/g, '')
      .slice(0, 100)
      .replace(/[. ]+$/g, '')
    if (!title || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(title)) title = `Douyin-${input.workId}`
    const stem = `${title}-${input.workId}`
    for (let suffix = 0; suffix < 10_000; suffix++) {
      const fileName = `${stem}${suffix ? ` (${suffix})` : ''}.mp4`
      const file = join(directory, fileName)
      let handle
      try {
        handle = await open(file, 'wx')
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') continue
        throw error
      }
      try {
        await handle.close()
        await pipeline(Readable.from(tracked), createWriteStream(file, { flags: 'w' }))
        if (control?.controller.signal.aborted) throw downloadCancelled()
        report?.(receivedBytes, totalBytes ?? receivedBytes)
        if ((await stat(file)).size === 0) throw new Error('下载到的视频文件为空。')
        return { fileName }
      } catch (error) {
        await unlink(file).catch(() => {})
        if (error instanceof AppError && error.code === 'DOWNLOAD_CANCELLED') throw error
        if (control?.controller.signal.aborted) throw downloadCancelled()
        throw new AppError(
          'MEDIA_DOWNLOAD_FAILED',
          `视频保存失败：${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
    throw new AppError('MEDIA_DOWNLOAD_FAILED', '同名下载文件过多，请整理下载目录后重试。')
  }
  const downloadWork = async (
    input: {
      accountId: string
      workId: string
      mediaType: 'video' | 'gallery' | 'text'
      title: string
      author: string
      publishedAt: number
      caption: string
      videos: string[]
      images: { url: string; liveUrl: string | null }[]
      folder?: string
      galleryLayout?: 'folder' | 'flat'
    },
    onProgress?: (progress: DownloadProgress) => void,
    control: DownloadTaskControl | null = null
  ): Promise<{ fileNames: string[] }> => {
    const emit = (update: Omit<DownloadProgress, 'accountId' | 'workId'>) =>
      onProgress?.({ accountId: input.accountId, workId: input.workId, ...update })
    const title = input.title
      .normalize('NFKC')
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
      .replace(/[. ]+$/g, '')
      .slice(0, 100)
      .replace(/[. ]+$/g, '')
    const stem =
      !title || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(title)
        ? `Douyin-${input.workId}`
        : `${title}-${input.workId}`
    if (input.mediaType === 'video') {
      const url = input.videos[0]
      if (!url) throw new AppError('MEDIA_DOWNLOAD_FAILED', '作品没有可下载的视频地址。')
      const result = await downloadVideo(
        {
          accountId: input.accountId,
          workId: input.workId,
          title: input.title,
          url,
          folder: input.folder
        },
        (receivedBytes, totalBytes) => emit({ current: 1, total: 1, receivedBytes, totalBytes }),
        control
      )
      return { fileNames: [result.fileName] }
    }

    const directory = await downloadDirectory(input.folder)
    const accountSession = coverSession(input.accountId)
    const fetchers = accountSession ? [accountSession, uiSession] : [uiSession]
    const getImage = async (
      remoteValue: string,
      report?: (receivedBytes: number, totalBytes: number | null) => void
    ): Promise<{ bytes: Buffer; type: string }> => {
      const remote = safeMediaUrl(remoteValue)
      if (!remote) throw new AppError('INVALID_MEDIA_URL', '图片地址无效。')
      if (mediaUrlExpired(remote))
        throw new AppError('MEDIA_URL_EXPIRED', '图片地址已过期，请重新打开作品后再试。')
      let failure = '无法从抖音 CDN 获取图片。'
      for (const fetcher of fetchers) {
        for (const referer of ['https://www.douyin.com/', '']) {
          if (control?.controller.signal.aborted) throw downloadCancelled()
          let response: Response | undefined
          try {
            response = await fetcher.fetch(remote, {
              headers: referer ? { Referer: referer } : {},
              ...(control ? { signal: control.controller.signal } : {})
            })
            if (!response.ok) {
              failure = `图片下载失败：HTTP ${response.status}。`
              await response.body?.cancel()
              continue
            }
            const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
            if (contentType && !contentType.startsWith('image/')) {
              failure = '抖音返回的内容不是图片。'
              await response.body?.cancel()
              continue
            }
            const reader = response.body?.getReader()
            if (!reader) {
              failure = '抖音返回了空图片。'
              continue
            }
            const chunks: Uint8Array[] = []
            const contentLength = Number(response.headers.get('content-length'))
            const totalBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : null
            let size = 0
            let lastReport = 0
            while (true) {
              await waitForDownload(control)
              const { done, value } = await reader.read()
              if (done) break
              size += value.byteLength
              if (size > 8_000_000) {
                await reader.cancel()
                throw new AppError('MEDIA_DOWNLOAD_FAILED', '单张图片超过 8 MB，无法导出。')
              }
              const now = Date.now()
              if (now - lastReport >= 100) {
                lastReport = now
                report?.(size, totalBytes)
              }
              chunks.push(value)
            }
            report?.(size, totalBytes ?? size)
            const bytes = Buffer.concat(chunks)
            const type = imageContentType(bytes)
            if (!type.startsWith('image/')) {
              failure = '下载内容无法识别为图片。'
              continue
            }
            return { bytes, type }
          } catch (error) {
            if (error instanceof AppError) throw error
            if (control?.controller.signal.aborted) throw downloadCancelled()
            failure = `图片下载失败：${error instanceof Error ? error.message : String(error)}`
            await response?.body?.cancel().catch(() => {})
          }
        }
      }
      throw new AppError('MEDIA_DOWNLOAD_FAILED', failure)
    }
    const saveLiveVideo = async (
      remoteValue: string,
      targetDirectory: string,
      baseName: (extension: string) => string,
      report?: (receivedBytes: number, totalBytes: number | null) => void
    ): Promise<{ file: string; fileName: string }> => {
      const remote = safeMediaUrl(remoteValue)
      if (!remote) throw new AppError('INVALID_MEDIA_URL', '实况视频地址无效。')
      if (mediaUrlExpired(remote))
        throw new AppError('MEDIA_URL_EXPIRED', '实况视频地址已过期，请重新打开作品后再试。')
      let failure = '无法从抖音 CDN 获取实况视频。'
      for (const fetcher of fetchers) {
        for (const referer of ['https://www.douyin.com/', '']) {
          if (control?.controller.signal.aborted) throw downloadCancelled()
          let response: Response | undefined
          try {
            response = await fetcher.fetch(remote, {
              headers: referer ? { Referer: referer } : {},
              ...(control ? { signal: control.controller.signal } : {})
            })
            if (!response.ok) {
              failure = `实况视频下载失败：HTTP ${response.status}。`
              await response.body?.cancel()
              continue
            }
            const contentType = response.headers.get('content-type')?.toLowerCase() ?? ''
            if (
              contentType &&
              !contentType.startsWith('video/') &&
              !contentType.startsWith('application/octet-stream')
            ) {
              failure = '抖音返回的内容不是实况视频，请刷新作品后重试。'
              await response.body?.cancel()
              continue
            }
            const body = response.body
            if (!body) {
              failure = '抖音返回了空实况视频。'
              continue
            }
            const extension = contentType.includes('webm')
              ? 'webm'
              : contentType.includes('quicktime')
                ? 'mov'
                : 'mp4'
            const base = baseName(extension)
            let file: string | null = null
            let fileName: string | null = null
            for (let attempt = 0; attempt < 10_000 && !file; attempt++) {
              const candidate = `${base}${attempt ? ` (${attempt})` : ''}.${extension}`
              const path = join(targetDirectory, candidate)
              let handle
              try {
                handle = await open(path, 'wx')
              } catch (error) {
                if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') continue
                throw error
              }
              await handle.close()
              file = path
              fileName = candidate
            }
            if (!file || !fileName)
              throw new AppError('MEDIA_DOWNLOAD_FAILED', '同名下载文件过多，请整理下载目录后重试。')
            const contentLength = Number(response.headers.get('content-length'))
            const totalBytes = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : null
            let receivedBytes = 0
            let lastReport = 0
            try {
              const tracked = (async function* () {
                for await (const chunk of body as AsyncIterable<Uint8Array>) {
                  await waitForDownload(control)
                  receivedBytes += chunk.byteLength
                  const now = Date.now()
                  if (now - lastReport >= 100 || (totalBytes !== null && receivedBytes >= totalBytes)) {
                    lastReport = now
                    report?.(receivedBytes, totalBytes)
                  }
                  yield chunk
                }
              })()
              await pipeline(Readable.from(tracked), createWriteStream(file, { flags: 'w' }))
              if (control?.controller.signal.aborted) throw downloadCancelled()
              report?.(receivedBytes, totalBytes ?? receivedBytes)
              if ((await stat(file)).size === 0) throw new Error('下载到的实况视频为空。')
              return { file, fileName }
            } catch (error) {
              await unlink(file).catch(() => {})
              if (error instanceof AppError && error.code === 'DOWNLOAD_CANCELLED') throw error
              if (control?.controller.signal.aborted) throw downloadCancelled()
              throw new AppError(
                'MEDIA_DOWNLOAD_FAILED',
                `实况视频保存失败：${error instanceof Error ? error.message : String(error)}`
              )
            }
          } catch (error) {
            if (error instanceof AppError) throw error
            if (control?.controller.signal.aborted) throw downloadCancelled()
            failure = `实况视频下载失败：${error instanceof Error ? error.message : String(error)}`
            await response?.body?.cancel().catch(() => {})
          }
        }
      }
      throw new AppError('MEDIA_DOWNLOAD_FAILED', failure)
    }
    const extension = (type: string) =>
      ({
        'image/jpeg': 'jpg',
        'image/png': 'png',
        'image/webp': 'webp',
        'image/gif': 'gif',
        'image/avif': 'avif',
        'image/svg+xml': 'svg'
      })[type] ?? 'img'
    const createUniqueDirectory = async (base: string) => {
      for (let suffix = 0; suffix < 10_000; suffix++) {
        const name = `${base}${suffix ? ` (${suffix})` : ''}`
        try {
          await mkdir(join(directory, name))
          return name
        } catch (error) {
          if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') continue
          throw error
        }
      }
      throw new AppError('MEDIA_DOWNLOAD_FAILED', '同名下载目录过多，请整理下载目录后重试。')
    }

    if (input.mediaType === 'gallery') {
      if (!input.images.length) throw new AppError('MEDIA_DOWNLOAD_FAILED', '图集中没有可下载的图片。')
      if (input.galleryLayout === 'flat') {
        const single = input.images.length === 1
        const created: string[] = []
        try {
          for (const [index, image] of input.images.entries()) {
            const report = (receivedBytes: number, totalBytes: number | null) =>
              emit({
                current: index + 1,
                total: input.images.length,
                receivedBytes,
                totalBytes
              })
            const suffix = single ? '' : `_${String(index + 1).padStart(2, '0')}`
            // Live photos are exported as their original clip only; the still
            // image would duplicate what the clip already shows.
            if (image.liveUrl) {
              const saved = await saveLiveVideo(image.liveUrl, directory, () => `${stem}${suffix}`, report)
              created.push(saved.file)
              continue
            }
            const { bytes, type } = await getImage(image.url, report)
            if (control?.controller.signal.aborted) throw downloadCancelled()
            let saved: string | null = null
            for (let attempt = 0; attempt < 10_000 && !saved; attempt++) {
              const fileName = `${stem}${suffix}${attempt ? ` (${attempt})` : ''}.${extension(type)}`
              const file = join(directory, fileName)
              let handle
              try {
                handle = await open(file, 'wx')
              } catch (error) {
                if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') continue
                throw error
              }
              try {
                await handle.writeFile(bytes)
                await handle.close()
                created.push(file)
                saved = fileName
              } catch (error) {
                await handle.close().catch(() => {})
                await unlink(file).catch(() => {})
                throw error
              }
            }
            if (!saved)
              throw new AppError('MEDIA_DOWNLOAD_FAILED', '同名下载文件过多，请整理下载目录后重试。')
          }
          return { fileNames: created.map((file) => file.slice(directory.length + 1)) }
        } catch (error) {
          await Promise.all(created.map((file) => unlink(file).catch(() => {})))
          throw error
        }
      }
      const folderName = await createUniqueDirectory(stem)
      const created: string[] = []
      try {
        for (const [index, image] of input.images.entries()) {
          const report = (receivedBytes: number, totalBytes: number | null) =>
            emit({
              current: index + 1,
              total: input.images.length,
              receivedBytes,
              totalBytes
            })
          const base = String(index + 1).padStart(2, '0')
          if (image.liveUrl) {
            const saved = await saveLiveVideo(image.liveUrl, join(directory, folderName), () => base, report)
            created.push(saved.file)
            continue
          }
          const { bytes, type } = await getImage(image.url, report)
          const fileName = `${base}.${extension(type)}`
          const file = join(directory, folderName, fileName)
          await writeFile(file, bytes, { flag: 'wx' })
          created.push(file)
        }
        return { fileNames: [folderName] }
      } catch (error) {
        await Promise.all(created.map((file) => unlink(file).catch(() => {})))
        await rm(join(directory, folderName), { recursive: true, force: true })
        throw error
      }
    }

    // 抖音文字作品的换行写成字面量 `<br/>`，markdown 转义（如 `\*`）也原样
    // 留在 caption 里；导出前把 `<br>` 还原成换行，避免 PDF 里出现标签文字。
    const caption = normaliseArticleCaption(input.caption)
    if (!caption.trim() && !input.images.length)
      throw new AppError('MEDIA_DOWNLOAD_FAILED', '文字作品没有可导出的正文或图片。')
    const markdownImages = [...caption.matchAll(/!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)]
      .map((match) => match[1]!)
      .filter((url) => safeMediaUrl(url) !== null)
    if (markdownImages.length > 100)
      throw new AppError('MEDIA_DOWNLOAD_FAILED', '正文图片超过 100 张，无法生成 PDF。')
    const imageUrls = [...new Set([...input.images.map((image) => image.url), ...markdownImages])]
    // PDF 导出只有正文图片的字节可测；加载页面、解码、打印没有中间数据。
    // 给每段分配进度区间：图片按字节走完占一半，打印阶段按经过时间缓动、
    // 渐近逼近满圈，每一步真实完成后才进入下一段，写盘成功才到 100%。
    const imageShare = imageUrls.length ? 0.5 : 0
    const tail = 1 - imageShare
    const loadDone = imageShare + tail * 0.2
    const decodeDone = imageShare + tail * 0.3
    const reportStage = (fraction: number) =>
      emit({ current: 1, total: 1, receivedBytes: 0, totalBytes: null, fraction })
    reportStage(0)
    const embeddedImages = new Map<string, { bytes: Buffer; type: string }>()
    let totalImageBytes = 0
    for (const [index, url] of imageUrls.entries()) {
      const image = await getImage(url, (receivedBytes, totalBytes) => {
        const item = totalBytes && totalBytes > 0 ? Math.min(1, receivedBytes / totalBytes) : 0
        emit({
          current: index + 1,
          total: imageUrls.length,
          receivedBytes,
          totalBytes,
          fraction: ((index + item) / imageUrls.length) * imageShare
        })
      })
      totalImageBytes += image.bytes.length
      if (totalImageBytes > 40_000_000)
        throw new AppError('MEDIA_DOWNLOAD_FAILED', '正文图片总量超过 40 MB，无法生成 PDF。')
      embeddedImages.set(url, image)
    }
    const escapeHtml = (value: string) =>
      value.replace(
        /[&<>"']/g,
        (character) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character]!
      )
    const renderText = (value: string) => escapeHtml(unescapeArticleMarkdown(value))
    let renderedImageBytes = 0
    const renderLine = (line: string) => {
      const pattern = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g
      let result = '',
        offset = 0
      for (const match of line.matchAll(pattern)) {
        const index = match.index!
        result += renderText(line.slice(offset, index))
        const url = match[2]!,
          image = embeddedImages.get(url)
        if (image && renderedImageBytes + image.bytes.length <= 40_000_000) {
          renderedImageBytes += image.bytes.length
          result += `<img alt="${renderText(match[1] ?? '')}" src="data:${image.type};base64,${image.bytes.toString('base64')}">`
        } else result += renderText(match[1] ?? '')
        offset = index + match[0].length
      }
      return result + renderText(line.slice(offset))
    }
    const body = caption
      .split('\n')
      .map((line) => {
        if (!line.trim()) return ''
        const heading = /^(#{1,6})\s+(.+)$/.exec(line)
        if (heading) return `<h${heading[1]!.length}>${renderLine(heading[2]!)}</h${heading[1]!.length}>`
        return `<p>${renderLine(line)}</p>`
      })
      .join('\n')
    const linkedImages = new Set(markdownImages)
    const extraImages = input.images
      .filter((image) => !linkedImages.has(image.url))
      .map((image) => {
        const embedded = embeddedImages.get(image.url)!
        if (renderedImageBytes + embedded.bytes.length > 40_000_000) return ''
        renderedImageBytes += embedded.bytes.length
        return `<figure><img alt="正文图片" src="data:${embedded.type};base64,${embedded.bytes.toString('base64')}"></figure>`
      })
      .join('\n')
    const date = input.publishedAt > 0 ? new Date(input.publishedAt * 1000).toLocaleDateString('zh-CN') : ''
    const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
      @page { size: A4; margin: 18mm 16mm; }
      body { color: #202124; font-family: "Microsoft YaHei", "Noto Sans CJK SC", sans-serif; font-size: 11pt; line-height: 1.8; }
      h1 { font-size: 22pt; line-height: 1.35; margin: 0 0 8mm; }
      h2, h3, h4, h5, h6 { line-height: 1.4; margin: 7mm 0 3mm; }
      .meta { color: #666; font-size: 9pt; margin-bottom: 10mm; }
      p { margin: 0 0 4mm; white-space: pre-wrap; overflow-wrap: anywhere; }
      img { display: block; max-width: 100%; max-height: 230mm; object-fit: contain; margin: 5mm auto; break-inside: avoid; }
      figure { margin: 0 0 6mm; break-inside: avoid; }
    </style></head><body><h1>${escapeHtml(input.title || '未命名作品')}</h1>
      <div class="meta">${escapeHtml(input.author)}${input.author && date ? ' · ' : ''}${escapeHtml(date)}</div>
      ${body}${extraImages}</body></html>`
    const temporaryDirectory = await mkdtemp(join(tmpdir(), 'mylike-article-pdf-'))
    reportStage(imageShare)
    const htmlFile = join(temporaryDirectory, 'article.html')
    let pdfWindow: BrowserWindow | null = null
    let pdf: Buffer
    try {
      pdfWindow = new BrowserWindow({
        show: false,
        width: 900,
        height: 1200,
        webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false }
      })
      await writeFile(htmlFile, html)
      await pdfWindow.loadURL(pathToFileURL(htmlFile).toString())
      reportStage(loadDone)
      await pdfWindow.webContents.executeJavaScript(
        'Promise.all([document.fonts.ready, ...Array.from(document.images, image => image.decode().catch(() => undefined))])'
      )
      reportStage(decodeDone)
      // printToPDF 没有细分进度可拿：在打印期间按经过时间缓动，渐近逼近满圈，
      // 打印真正结束、写盘成功才上报 100%。
      const printStartedAt = Date.now()
      const printTimer = setInterval(() => {
        const elapsed = Date.now() - printStartedAt
        reportStage(decodeDone + (1 - decodeDone) * (1 - Math.exp(-elapsed / 900)))
      }, 120)
      try {
        pdf = await pdfWindow.webContents.printToPDF({
          pageSize: 'A4',
          printBackground: true,
          margins: { top: 0.7, bottom: 0.7, left: 0.63, right: 0.63 }
        })
      } finally {
        clearInterval(printTimer)
      }
    } finally {
      if (pdfWindow && !pdfWindow.isDestroyed()) pdfWindow.close()
      await rm(temporaryDirectory, { recursive: true, force: true })
    }
    if (control?.controller.signal.aborted) throw downloadCancelled()
    for (let suffix = 0; suffix < 10_000; suffix++) {
      const fileName = `${stem}${suffix ? ` (${suffix})` : ''}.pdf`
      const file = join(directory, fileName)
      let handle
      try {
        handle = await open(file, 'wx')
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && error.code === 'EEXIST') continue
        throw error
      }
      try {
        await handle.writeFile(pdf)
        await handle.close()
        emit({ current: 1, total: 1, receivedBytes: 1, totalBytes: 1, fraction: 1 })
        return { fileNames: [fileName] }
      } catch (error) {
        await handle.close().catch(() => {})
        await unlink(file).catch(() => {})
        throw new AppError(
          'MEDIA_DOWNLOAD_FAILED',
          `PDF 保存失败：${error instanceof Error ? error.message : String(error)}`
        )
      }
    }
    throw new AppError('MEDIA_DOWNLOAD_FAILED', '同名 PDF 过多，请整理下载目录后重试。')
  }
  const coverResponse = async (url: URL): Promise<Response> => {
    const remote = safeMediaUrl(url.searchParams.get('url'))
    if (!remote) return new Response('Forbidden', { status: 403 })
    const directory = await coverDirectory()
    // Covers are looked up by every known extension; older builds stored them
    // as `.img` regardless of their bytes.
    const candidates = [...coverCacheNames(remote), legacyCoverCacheName(remote)]
    let bytes: Buffer | null = null
    let storedName: string | null = null
    for (const name of candidates) {
      try {
        bytes = await readFile(join(directory, name))
        storedName = name
        break
      } catch {
        // Try the next extension.
      }
    }
    if (bytes && storedName) {
      const preferred = coverCacheName(remote, bytes)
      if (storedName !== preferred) {
        // Rename so cached files carry the extension matching their image type.
        const from = join(directory, storedName),
          to = join(directory, preferred)
        try {
          if (existsSync(to)) await unlink(from)
          else await rename(from, to)
        } catch {
          // The cover still renders; a later request retries the rename.
        }
      }
    } else {
      bytes = await downloadCover(remote, url.searchParams.get('account'))
    }
    const type = imageContentType(bytes)
    if (!type.startsWith('image/')) return new Response('Not an image', { status: 502 })
    return new Response(new Uint8Array(bytes), {
      headers: {
        'Content-Type': type,
        // The Folio iframe (mylike://ui/folio) prints the cover onto the book's
        // boards, which needs the pixels on a canvas: allow that cross-origin read.
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'private, max-age=31536000, immutable'
      }
    })
  }
  const localFileContentType = (file: string): string => {
    const lower = file.toLowerCase()
    if (lower.endsWith('.mp4') || lower.endsWith('.m4v')) return 'video/mp4'
    if (lower.endsWith('.mov')) return 'video/quicktime'
    if (lower.endsWith('.mkv')) return 'video/x-matroska'
    if (lower.endsWith('.webm')) return 'video/webm'
    if (lower.endsWith('.avi')) return 'video/x-msvideo'
    if (lower.endsWith('.ts')) return 'video/mp2t'
    if (lower.endsWith('.flv')) return 'video/x-flv'
    if (lower.endsWith('.wmv')) return 'video/x-ms-wmv'
    if (lower.endsWith('.mpeg') || lower.endsWith('.mpg')) return 'video/mpeg'
    if (lower.endsWith('.3gp')) return 'video/3gpp'
    if (lower.endsWith('.png')) return 'image/png'
    if (lower.endsWith('.gif')) return 'image/gif'
    if (lower.endsWith('.webp')) return 'image/webp'
    if (lower.endsWith('.bmp')) return 'image/bmp'
    if (lower.endsWith('.avif')) return 'image/avif'
    if (lower.endsWith('.heic') || lower.endsWith('.heif')) return 'image/heic'
    if (lower.endsWith('.tif') || lower.endsWith('.tiff')) return 'image/tiff'
    // Text works read by Folio (PDF books, EPUB, plain text, markdown, TEI XML, reading files).
    if (lower.endsWith('.pdf')) return 'application/pdf'
    if (lower.endsWith('.epub')) return 'application/epub+zip'
    if (lower.endsWith('.md') || lower.endsWith('.markdown')) return 'text/markdown; charset=utf-8'
    if (lower.endsWith('.txt') || lower.endsWith('.text')) return 'text/plain; charset=utf-8'
    if (lower.endsWith('.xml') || lower.endsWith('.tei')) return 'text/xml; charset=utf-8'
    if (lower.endsWith('.json') || lower.endsWith('.json.gz')) return 'application/json'
    if (lower.endsWith('.gz')) return 'application/gzip'
    return 'image/jpeg'
  }
  /** Serves only the files recorded for local works, so the protocol never exposes arbitrary paths. */
  const localMediaResponse = async (url: URL, headers: Headers): Promise<Response> => {
    const parts = url.pathname
      .split('/')
      .filter(Boolean)
      .map((part) => {
        try {
          return decodeURIComponent(part)
        } catch {
          return ''
        }
      })
    const [kind, workId, indexRaw] = parts
    if (!kind || !workId || !/^local-[0-9a-fA-F-]{36}$/.test(workId))
      return new Response('Not found', { status: 404 })
    const media = await db.call('localWorkMedia', { workId })
    if (!media) return new Response('Not found', { status: 404 })
    let file: string | null = null
    if (kind === 'cover') {
      file = media.coverPath
      if (!file && media.kind === 'gallery') file = media.imagePaths[0] ?? null
      if (!file && media.kind === 'video') {
        // Cards request covers only as they scroll into view, so a video's
        // thumbnail is produced on its first request instead of at import.
        const sourcePath = media.videoPaths[0] ?? null
        if (sourcePath && service) file = await service.localCover(workId, sourcePath)
      }
    } else if (kind === 'video') {
      const index = indexRaw === undefined ? 0 : Number(indexRaw)
      if (media.kind === 'video' && Number.isInteger(index) && index >= 0)
        file = media.videoPaths[index] ?? null
    } else if (kind === 'image') {
      const index = Number(indexRaw)
      if (Number.isInteger(index) && index >= 0) file = media.imagePaths[index] ?? null
    } else if (kind === 'book') {
      // The source file of a local-folder text work: the Folio iframe reads it
      // to set the book (EPUB, text, markdown, XML...).
      if (media.kind === 'text') file = media.textPath
    }
    if (!file) return new Response('Not found', { status: 404 })
    const response = await serveFileRange(file, localFileContentType(file), headers)
    if (!response) return new Response('Not found', { status: 404 })
    // mylike://ui/folio is another origin than mylike://local: allow the fetch.
    response.headers.set('Access-Control-Allow-Origin', '*')
    return response
  }
  uiSession.protocol.handle('mylike', async (request) => {
    try {
      const url = new URL(request.url)
      if (url.hostname === 'cover') {
        try {
          return await coverResponse(url)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error),
            remote = url.searchParams.get('url') ?? '',
            failure = `${message}|${remote}`
          if (!reportedCoverFailures.has(failure)) {
            if (reportedCoverFailures.size > 2_000) reportedCoverFailures.clear()
            reportedCoverFailures.add(failure)
            console.warn(`[cover] ${remote}: ${message}`)
            void logCoverFailure(
              `${url.searchParams.get('account') ?? '-'} ${message} ${remote.slice(0, 400)}`
            )
            if (remote && coverUrlGone(message)) {
              void db.call('invalidateCoverUrl', { url: remote }).catch(() => {})
            }
          }
          return new Response('Cover unavailable', { status: 502 })
        }
      }
      if (url.hostname === 'media') {
        return (await mediaCache.serve(url, request.headers)) ?? new Response('Not found', { status: 404 })
      }
      if (url.hostname === 'local') {
        return await localMediaResponse(url, request.headers)
      }
      if (url.hostname !== 'ui') return new Response('Not found', { status: 404 })
      const pathname = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
      if (pathname === '/folio' || pathname.startsWith('/folio/')) {
        const base = await folioRoot()
        if (!base) return new Response('Not found', { status: 404 })
        const relative = pathname.slice('/folio'.length) || '/'
        const file = resolve(base, '.' + (relative === '/' ? '/index.html' : relative))
        if (!file.startsWith(base + sep)) return new Response('Forbidden', { status: 403 })
        if (!existsSync(file)) return new Response('Not found', { status: 404 })
        return net.fetch(pathToFileURL(file).toString())
      }
      const file = resolve(root, '.' + pathname)
      if (!file.startsWith(root + sep)) return new Response('Forbidden', { status: 403 })
      return net.fetch(pathToFileURL(file).toString())
    } catch {
      return new Response('Invalid path', { status: 400 })
    }
  })
  uiSession.setPermissionRequestHandler((contents, permission, callback, details) => {
    callback(
      permission === 'fullscreen' &&
        contents === mainWindow?.webContents &&
        'isMainFrame' in details &&
        details.isMainFrame &&
        isUiUrl(details.requestingUrl)
    )
  })
  uiSession.setPermissionCheckHandler(
    (contents, permission, _origin, details) =>
      permission === 'fullscreen' &&
      contents === mainWindow?.webContents &&
      details.isMainFrame &&
      isUiUrl(details.requestingUrl ?? contents.getURL())
  )
  uiSession.webRequest.onBeforeSendHeaders((details, callback) => {
    if (['image', 'media'].includes(details.resourceType) && safeMediaUrl(details.url))
      details.requestHeaders.Referer = 'https://www.douyin.com/'
    callback({ requestHeaders: details.requestHeaders })
  })
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 880,
    minWidth: MIN_WINDOW_WIDTH,
    minHeight: MIN_WINDOW_HEIGHT,
    ...(remembered
      ? { x: remembered.x, y: remembered.y, width: remembered.width, height: remembered.height }
      : {}),
    show: false,
    title: 'MyLike',
    icon: join(app.getAppPath(), 'assets/icon.png'),
    backgroundColor: '#101014',
    ...(process.platform === 'win32'
      ? {
          titleBarStyle: 'hidden' as const
        }
      : {}),
    webPreferences: {
      session: uiSession,
      preload: join(__dirname, '../preload/index.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  })
  const win = mainWindow
  let titleBarTimer: ReturnType<typeof setInterval> | null = null
  let topControlsVisibility: TopControlsVisibility | null = null
  win.webContents.setZoomFactor(preferences.zoom)
  // Electron's default menu only matches Zoom In on the numpad plus key; the
  // main keyboard's Ctrl+= (Ctrl++) does nothing. Handle all zoom keys here
  // instead, stepping through the same persisted levels as the settings page.
  let pendingZoom: number | null = null
  let zoomStep = Promise.resolve()
  const changeZoom = (direction: 'in' | 'out' | 'reset') => {
    const next = stepAppZoom(pendingZoom ?? win.webContents.getZoomFactor(), direction)
    pendingZoom = next
    zoomStep = zoomStep
      .then(async () => {
        if (service) await service.execute('appPreferences', { preferences: { zoom: next } })
      })
      .catch((error) =>
        console.warn('[zoom] failed to apply zoom:', error instanceof Error ? error.message : String(error))
      )
      .finally(() => {
        if (pendingZoom === next) pendingZoom = null
      })
  }
  win.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isAutoRepeat) return
    const modifier = process.platform === 'darwin' ? input.meta : input.control
    if (!modifier || input.alt) return
    const direction =
      input.code === 'Equal' || input.code === 'NumpadAdd' || input.key === '+' || input.key === '='
        ? 'in'
        : input.code === 'Minus' || input.code === 'NumpadSubtract' || input.key === '-' || input.key === '_'
          ? 'out'
          : (input.code === 'Digit0' || input.code === 'Numpad0' || input.key === '0') && !input.shift
            ? 'reset'
            : null
    if (!direction) return
    event.preventDefault()
    changeZoom(direction)
  })
  if (remembered?.maximized) win.maximize()
  win.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    if (service?.favoriteSyncRunning) {
      void promptWritebackClose(win)
      return
    }
    app.quit()
  })
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => event.preventDefault())
  win.on('closed', () => {
    if (titleBarTimer) clearInterval(titleBarTimer)
    mainWindow = null
  })
  service = new Application(
    db,
    new DouyinEngine(changed, () => mainWindow),
    changed,
    () => mainWindow,
    // Cover refresh keeps the downloaded image, not just the new address, and
    // skips works whose cover is already on disk.
    (remote, accountId) => downloadCover(remote, accountId),
    (remote) => cachedCover(remote),
    (progress: TranscriptionProgress) => {
      if (!quitting && !win.isDestroyed()) win.webContents.send(TRANSCRIPTION_PROGRESS, progress)
    },
    (progress: UpdateDownloadProgress) => {
      if (!quitting && !win.isDestroyed()) win.webContents.send(UPDATE_PROGRESS, progress)
    },
    (progress: SenseVoiceDownloadProgress) => {
      if (!quitting && !win.isDestroyed()) win.webContents.send(SENSE_VOICE_PROGRESS, progress)
    },
    mediaCache,
    (progress: DrawerImportProgress) => {
      if (!quitting && !win.isDestroyed()) win.webContents.send(DRAWER_IMPORT_PROGRESS, progress)
    },
    (progress: FolioDownloadProgress) => {
      if (progress.state === 'done' || progress.state === 'failed') folioServeRoot = undefined
      if (!quitting && !win.isDestroyed()) win.webContents.send(FOLIO_PROGRESS, progress)
    },
    // Development with the Vite server serves public/folio directly; built and
    // unpackaged e2e runs serve the copy electron-vite copied to out/renderer.
    // Packaged installers ship no reader files and download them on demand.
    () =>
      (!app.isPackaged && !!process.env.ELECTRON_RENDERER_URL) ||
      existsSync(join(root, 'folio', 'index.html'))
  )
  const sendDownloadProgress = (progress: DownloadProgress) => {
    if (!quitting && !win.isDestroyed()) win.webContents.send(DOWNLOAD_PROGRESS, progress)
  }
  ipcMain.handle(CHANNEL, async (event, command: unknown, input: unknown) => {
    try {
      const frameUrl = event.senderFrame?.url
      const trusted = frameUrl && isUiUrl(frameUrl)
      if (event.sender !== win.webContents || event.senderFrame !== win.webContents.mainFrame || !trusted)
        throw new AppError('FORBIDDEN', '此页面无权调用应用能力。')
      if (typeof command !== 'string' || !Object.hasOwn(commands, command))
        throw new AppError('INVALID_COMMAND', '不支持的操作。')
      const parsed = commands[command as Command].safeParse(input)
      if (!parsed.success) throw new AppError('INVALID_INPUT', '操作参数无效。')
      if (command === 'downloadVideo') {
        const download = commands.downloadVideo.parse(parsed.data)
        return {
          ok: true,
          data: await downloadVideo(download, (receivedBytes, totalBytes) =>
            sendDownloadProgress({
              accountId: download.accountId,
              workId: download.workId,
              current: 1,
              total: 1,
              receivedBytes,
              totalBytes
            })
          )
        }
      }
      if (command === 'downloadWork') {
        const download = commands.downloadWork.parse(parsed.data)
        let task: DownloadTaskControl | null = null
        if (download.taskId) {
          task = downloadTasks.get(download.taskId) ?? null
          if (!task) {
            task = { controller: new AbortController(), paused: false, waiters: [] }
            downloadTasks.set(download.taskId, task)
          }
          if (task.controller.signal.aborted) throw downloadCancelled()
        }
        try {
          return {
            ok: true,
            data: await downloadWork(download, sendDownloadProgress, task)
          }
        } finally {
          if (download.taskId && downloadTasks.get(download.taskId) === task)
            downloadTasks.delete(download.taskId)
        }
      }
      if (command === 'setDownloadTaskPaused') {
        const input = commands.setDownloadTaskPaused.parse(parsed.data)
        const task = downloadTasks.get(input.taskId)
        if (task) {
          task.paused = input.paused
          if (!input.paused) task.waiters.splice(0).forEach((resolve) => resolve())
        }
        return { ok: true, data: null }
      }
      if (command === 'cancelDownloadTask') {
        const input = commands.cancelDownloadTask.parse(parsed.data)
        const task = downloadTasks.get(input.taskId)
        if (task) {
          downloadTasks.delete(input.taskId)
          task.paused = false
          task.waiters.splice(0).forEach((resolve) => resolve())
          task.controller.abort()
        }
        return { ok: true, data: null }
      }
      const result = await service!.execute(command as Command, parsed.data)
      // Saving preferences may move the cover cache or the Folio resources; drop
      // the cached paths so the next request resolves the new directories.
      if (command === 'appPreferences') {
        coverDirectoryCache = null
        folioServeRoot = undefined
      }
      return { ok: true, data: result }
    } catch (error) {
      return { ok: false, error: publicError(error) }
    }
  })
  mkdirSync(app.getPath('userData'), { recursive: true })
  await service.applyAppearance()
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL)
    await win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else await win.loadURL('mylike://ui/index.html')
  if (process.platform === 'win32' && process.env.MYLIKE_HEADLESS === '1')
    win.webContents.send(TOP_CONTROLS_VISIBILITY, {
      player: true,
      window: false,
      maximized: win.isMaximized()
    } satisfies TopControlsVisibility)
  if (process.env.MYLIKE_HEADLESS !== '1') win.show()
  if (app.isPackaged && process.env.MYLIKE_HEADLESS !== '1') {
    // Check for a newer release shortly after startup without delaying it.
    setTimeout(() => {
      void service?.checkUpdate(true).catch(() => {})
    }, 4_000).unref()
  }
  if (process.platform === 'win32' && process.env.MYLIKE_HEADLESS !== '1') {
    const updateTopControls = () => {
      if (win.isDestroyed()) return
      const bounds = win.getBounds()
      const cursor = screen.getCursorScreenPoint()
      const zoom = win.webContents.getZoomFactor()
      const inTopBand = win.isVisible() && cursor.y >= bounds.y && cursor.y < bounds.y + 30 * zoom
      const visibility = {
        player: inTopBand && cursor.x >= bounds.x && cursor.x < bounds.x + 96 * zoom,
        window:
          inTopBand && cursor.x >= bounds.x + bounds.width - 138 * zoom && cursor.x < bounds.x + bounds.width,
        maximized: win.isMaximized()
      }
      if (
        visibility.player === topControlsVisibility?.player &&
        visibility.window === topControlsVisibility?.window &&
        visibility.maximized === topControlsVisibility?.maximized
      )
        return
      topControlsVisibility = visibility
      win.webContents.send(TOP_CONTROLS_VISIBILITY, visibility)
    }
    updateTopControls()
    titleBarTimer = setInterval(updateTopControls, 100)
  }
  ipcMain.handle(WINDOW_CONTROL, (event, action: unknown) => {
    const frameUrl = event.senderFrame?.url
    if (
      event.sender !== win.webContents ||
      event.senderFrame !== win.webContents.mainFrame ||
      !isUiUrl(frameUrl ?? '')
    )
      throw new AppError('FORBIDDEN', '此页面无权控制应用窗口。')
    if (action === 'minimize') win.minimize()
    else if (action === 'toggle-maximize') {
      if (win.isMaximized()) win.unmaximize()
      else win.maximize()
    } else if (action === 'close') win.close()
    else throw new AppError('INVALID_INPUT', '窗口操作无效。')
  })
}

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', () => {
    // Relaunching the app while a background writeback is running restores the
    // window instead of leaving the user with an invisible process.
    backgroundRestored = true
    mainWindow?.show()
    mainWindow?.focus()
  })
  void app
    .whenReady()
    .then(() => {
      mkdirSync(app.getPath('userData'), { recursive: true })
      // A freshly started portable copy removes older portable executables
      // that earlier updates left beside it.
      const portableDirectory = process.env.PORTABLE_EXECUTABLE_DIR
      if (portableDirectory)
        void cleanupOldPortableExecutables({
          directory: portableDirectory,
          currentVersion: version,
          arch: process.arch,
          currentExecutable: process.env.PORTABLE_EXECUTABLE_FILE || null
        }).catch(() => {})
      return bootstrap()
    })
    .catch((error) => {
      if (process.env.MYLIKE_HEADLESS !== '1')
        dialog.showErrorBox(
          'MyLike 未能启动',
          '无法加载应用资源或数据库。原数据未重置，请检查文件权限、磁盘与版本。'
        )
      console.error(
        '[MyLike] Startup failed; user data was not reset.',
        error instanceof Error ? error.message : 'unknown error'
      )
      app.exit(1)
    })
  app.on('window-all-closed', () => app.quit())
  app.on('before-quit', (event) => {
    if (quitting) return
    event.preventDefault()
    quitting = true
    void flushRenderer()
      .then(() => service?.close())
      .catch(() => console.error('[MyLike] Shutdown persistence failure.'))
      .finally(() => app.quit())
  })
}
