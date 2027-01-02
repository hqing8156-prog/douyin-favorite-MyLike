import { call } from './api'

/**
 * Opens a link found in a work (article body, caption) in the system browser.
 * Ctrl+Click is the only gesture that calls this; the main process accepts
 * http/https addresses only.
 */
export function openExternalLink(url: string, onError?: (message: string) => void): void {
  void call(window.mylike.invoke('openExternalUrl', { url })).catch((error) => {
    const message = `打开链接失败：${error instanceof Error ? error.message : String(error)}`
    if (onError) onError(message)
    else console.error(message)
  })
}

/** Ctrl+Click (or ⌘+Click) on a link: the gesture that opens it in the browser. */
export function isOpenLinkClick(event: { ctrlKey: boolean; metaKey: boolean }): boolean {
  return event.ctrlKey || event.metaKey
}

/** A link's tooltip: plain hover does nothing, Ctrl+Click opens it. */
export function openLinkTitle(url: string): string {
  return `Ctrl+点击打开链接：${url}`
}
