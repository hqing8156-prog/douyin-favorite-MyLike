import type { ReactNode } from 'react'
import { findExternalLinks } from '../../shared/external-link'
import { isOpenLinkClick, openExternalLink, openLinkTitle } from './open-link'

type Props = {
  text: string
  /** Open the link in the system browser; Ctrl+Click is the only gesture that does. */
  onOpenLink?: (url: string) => void
}

/**
 * Plain text with bare URLs turned into links: the app window never navigates,
 * Ctrl+Click hands the address to the system browser. Used for work captions
 * and titles, where a link can appear without any markdown markup.
 */
export function LinkifiedText({ text, onOpenLink }: Props) {
  const links = findExternalLinks(text)
  if (!links.length) return <>{text}</>
  const open = onOpenLink ?? ((url: string) => openExternalLink(url))
  const parts: ReactNode[] = []
  let at = 0
  links.forEach((link, index) => {
    if (link.start > at) parts.push(text.slice(at, link.start))
    const url = link.url
    parts.push(
      <a
        key={`link-${index}`}
        className="inline-link"
        href={url}
        title={openLinkTitle(url)}
        onClick={(event) => {
          event.preventDefault()
          event.stopPropagation()
          if (isOpenLinkClick(event)) open(url)
        }}
        onAuxClick={(event) => event.preventDefault()}
      >
        {link.text}
      </a>
    )
    at = link.end
  })
  if (at < text.length) parts.push(text.slice(at))
  return <>{parts}</>
}
