import { contextBridge, ipcRenderer } from 'electron'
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
import type {
  DesktopAPI,
  DrawerImportProgress,
  FolioDownloadProgress,
  SenseVoiceDownloadProgress,
  TopControlsVisibility,
  UpdateDownloadProgress
} from '../shared/contracts'
import type { DownloadProgress } from '../shared/download'
import type { TranscriptionProgress } from '../shared/transcription'

const closingCallbacks = new Set<() => Promise<void>>()
const topControlsCallbacks = new Set<(visibility: TopControlsVisibility) => void>()
let topControlsVisibility: TopControlsVisibility | null = null
ipcRenderer.on(BEFORE_QUIT, async (_event, nonce: string) => {
  await Promise.allSettled([...closingCallbacks].map((callback) => Promise.resolve().then(callback)))
  ipcRenderer.send(QUIT_READY, nonce)
})
ipcRenderer.on(TOP_CONTROLS_VISIBILITY, (_event, visibility: TopControlsVisibility) => {
  topControlsVisibility = visibility
  for (const callback of topControlsCallbacks) callback(visibility)
})

const api: DesktopAPI = {
  invoke: (command, input) => ipcRenderer.invoke(CHANNEL, command, input),
  controlWindow: (action) => ipcRenderer.invoke(WINDOW_CONTROL, action),
  onChanged(callback) {
    const listener = () => callback()
    ipcRenderer.on(CHANGED, listener)
    return () => ipcRenderer.removeListener(CHANGED, listener)
  },
  onTopControlsVisibility(callback) {
    topControlsCallbacks.add(callback)
    if (topControlsVisibility !== null) callback(topControlsVisibility)
    return () => {
      topControlsCallbacks.delete(callback)
    }
  },
  onTranscriptionProgress(callback) {
    const listener = (_event: Electron.IpcRendererEvent, progress: TranscriptionProgress) =>
      callback(progress)
    ipcRenderer.on(TRANSCRIPTION_PROGRESS, listener)
    return () => ipcRenderer.removeListener(TRANSCRIPTION_PROGRESS, listener)
  },
  onDownloadProgress(callback) {
    const listener = (_event: Electron.IpcRendererEvent, progress: DownloadProgress) => callback(progress)
    ipcRenderer.on(DOWNLOAD_PROGRESS, listener)
    return () => ipcRenderer.removeListener(DOWNLOAD_PROGRESS, listener)
  },
  onDrawerImportProgress(callback) {
    const listener = (_event: Electron.IpcRendererEvent, progress: DrawerImportProgress) => callback(progress)
    ipcRenderer.on(DRAWER_IMPORT_PROGRESS, listener)
    return () => ipcRenderer.removeListener(DRAWER_IMPORT_PROGRESS, listener)
  },
  onUpdateProgress(callback) {
    const listener = (_event: Electron.IpcRendererEvent, progress: UpdateDownloadProgress) =>
      callback(progress)
    ipcRenderer.on(UPDATE_PROGRESS, listener)
    return () => ipcRenderer.removeListener(UPDATE_PROGRESS, listener)
  },
  onSenseVoiceProgress(callback) {
    const listener = (_event: Electron.IpcRendererEvent, progress: SenseVoiceDownloadProgress) =>
      callback(progress)
    ipcRenderer.on(SENSE_VOICE_PROGRESS, listener)
    return () => ipcRenderer.removeListener(SENSE_VOICE_PROGRESS, listener)
  },
  onFolioProgress(callback) {
    const listener = (_event: Electron.IpcRendererEvent, progress: FolioDownloadProgress) =>
      callback(progress)
    ipcRenderer.on(FOLIO_PROGRESS, listener)
    return () => ipcRenderer.removeListener(FOLIO_PROGRESS, listener)
  },
  onBeforeQuit(callback) {
    closingCallbacks.add(callback)
    return () => {
      closingCallbacks.delete(callback)
    }
  }
}
contextBridge.exposeInMainWorld('mylike', api)
