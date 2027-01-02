import { describe, expect, it } from 'vitest'
import {
  findExternalLinks,
  matchExternalLinkAt,
  normaliseExternalLink
} from '../../src/shared/external-link'

describe('external links in work text', () => {
  it('finds bare https links in article text', () => {
    expect(
      findExternalLinks(
        '原文链接：\n\nhttps://cdn.jx3box.com/upload/post/2025/6/5/115555_7394854.pdf'
      )
    ).toEqual([
      {
        start: 7,
        end: 69,
        text: 'https://cdn.jx3box.com/upload/post/2025/6/5/115555_7394854.pdf',
        url: 'https://cdn.jx3box.com/upload/post/2025/6/5/115555_7394854.pdf'
      }
    ])
  })

  it('stops before full-width punctuation and sentence marks', () => {
    const text =
      '微博原文（https://mapp.api.weibo.cn/fx/50cbcb47c0a05aae501d8e8adebec9ef.html）见 https://example.com/a.'
    const links = findExternalLinks(text)
    expect(links.map((link) => link.text)).toEqual([
      'https://mapp.api.weibo.cn/fx/50cbcb47c0a05aae501d8e8adebec9ef.html',
      'https://example.com/a'
    ])
    expect(text.slice(links[0]!.start, links[0]!.end)).toBe(links[0]!.text)
    expect(text.slice(links[1]!.start, links[1]!.end)).toBe('https://example.com/a')
  })

  it('keeps balanced brackets and trims unmatched closing ones', () => {
    expect(
      findExternalLinks('(https://en.wikipedia.org/wiki/Foo_(bar))').map((link) => link.text)
    ).toEqual(['https://en.wikipedia.org/wiki/Foo_(bar)'])
    expect(
      findExternalLinks('https://example.com/a)，https://example.com/b、https://example.com/c；').map(
        (link) => link.text
      )
    ).toEqual(['https://example.com/a', 'https://example.com/b', 'https://example.com/c'])
  })

  it('accepts www. links as https and rejects other schemes or embedded credentials', () => {
    expect(findExternalLinks('www.example.com/path?q=1')).toEqual([
      {
        start: 0,
        end: 24,
        text: 'www.example.com/path?q=1',
        url: 'https://www.example.com/path?q=1'
      }
    ])
    expect(normaliseExternalLink('http://example.com/a')).toEqual({
      text: 'http://example.com/a',
      url: 'http://example.com/a'
    })
    expect(normaliseExternalLink('javascript:alert(1)')).toBeNull()
    expect(normaliseExternalLink('ftp://example.com/a')).toBeNull()
    expect(normaliseExternalLink('file:///C:/Windows/win.ini')).toBeNull()
    expect(normaliseExternalLink('https://user:pass@example.com/a')).toBeNull()
    expect(normaliseExternalLink('https://')).toBeNull()
  })

  it('does not match inside a longer token', () => {
    expect(findExternalLinks('xhttps://example.com/a')).toEqual([])
    expect(findExternalLinks('foo.https://example.com/a')).toEqual([])
    expect(matchExternalLinkAt('xhttps://example.com/a', 1)).toBeNull()
    expect(matchExternalLinkAt('https://example.com/a', 0)?.url).toBe('https://example.com/a')
  })
})
