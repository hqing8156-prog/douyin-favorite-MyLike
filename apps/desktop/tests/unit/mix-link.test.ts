import { describe, expect, it } from 'vitest'
import { parseMixLink, resolveMixShortLink } from '../../src/main/douyin/mix-link'

const reply = (status: number, headers: Record<string, string> = {}, url = '') =>
  ({ status, headers: new Headers(headers), url, body: null }) as unknown as Response

describe('collection link parsing', () => {
  it('reads collection ids from collection pages, user collection pages and share links', () => {
    for (const link of [
      'https://www.douyin.com/collection/7300000000000000001',
      'https://www.douyin.com/user/MS4wLjABAAAAabc/collection/7300000000000000001?from_tab=collection',
      'https://www.iesdouyin.com/share/mix/detail/7300000000000000001/?region=CN',
      'https://www.douyin.com/share/collection/7300000000000000001/'
    ])
      expect(parseMixLink(link)).toEqual({ kind: 'mix', mixId: '7300000000000000001' })
  })
  it('finds the link inside pasted share text and reads explicit query ids', () => {
    expect(
      parseMixLink(
        '8.97 复制打开抖音，看看【他的合集】 https://www.douyin.com/collection/7300000000000000001 复制此链接'
      )
    ).toEqual({ kind: 'mix', mixId: '7300000000000000001' })
    expect(parseMixLink('https://www.douyin.com/collection?mix_id=7300000000000000001')).toEqual({
      kind: 'mix',
      mixId: '7300000000000000001'
    })
  })
  it('returns short links for separate resolution and rejects unrelated links', () => {
    expect(parseMixLink('https://v.douyin.com/iRNBho6u/')).toEqual({
      kind: 'short',
      url: 'https://v.douyin.com/iRNBho6u/'
    })
    for (const bad of ['', '没有链接的文本', 'https://example.com/collection/7300000000000000001']) {
      const result = parseMixLink(bad)
      expect(result.kind).toBe('invalid')
    }
  })
  it('recognizes the starred-collections page (收藏 → 合集) so the picker can list them', () => {
    expect(
      parseMixLink('https://www.douyin.com/user/self?showSubTab=compilation&showTab=favorite_collection')
    ).toEqual({ kind: 'favoriteMixes' })
    expect(
      parseMixLink('https://www.douyin.com/user/self?showTab=favorite_collection&showSubTab=compilation').kind
    ).toBe('favoriteMixes')
    // The address bar often drops showSubTab and other favorite tabs still belong to the page.
    expect(parseMixLink('https://www.douyin.com/user/self?showTab=favorite_collection')).toEqual({
      kind: 'favoriteMixes'
    })
    expect(
      parseMixLink('https://www.douyin.com/user/self?showSubTab=folders&showTab=favorite_collection').kind
    ).toBe('favoriteMixes')
    // Pasted address-bar text without the scheme is accepted for Douyin hosts only.
    expect(parseMixLink('www.douyin.com/user/self?showTab=favorite_collection')).toEqual({
      kind: 'favoriteMixes'
    })
    expect(
      parseMixLink('https://example.com/user/self?showSubTab=compilation&showTab=favorite_collection').kind
    ).toBe('invalid')
  })
  it('recognizes work links so the collection can be read from the work detail', () => {
    for (const link of [
      'https://www.douyin.com/video/7339921738781723958',
      'https://www.douyin.com/note/7339921738781723958?from=web',
      'https://www.douyin.com/user/self?modal_id=7339921738781723958&showSubTab=compilation',
      'https://www.iesdouyin.com/share/video/7339921738781723958/'
    ])
      expect(parseMixLink(link)).toEqual({ kind: 'work', workId: '7339921738781723958' })
    // An explicit collection id always wins over a work id in the same link.
    expect(
      parseMixLink('https://www.douyin.com/video/7339921738781723958?mix_id=7300000000000000001')
    ).toEqual({ kind: 'mix', mixId: '7300000000000000001' })
  })
})

describe('collection short link resolution', () => {
  it('follows Douyin redirects to the collection page', async () => {
    const visited: string[] = []
    const fetcher = (async (input: RequestInfo | URL) => {
      visited.push(String(input))
      if (visited.length === 1)
        return reply(302, { location: 'https://www.iesdouyin.com/share/collection/7300000000000000001/' })
      return reply(200)
    }) as typeof fetch
    expect(await resolveMixShortLink('https://v.douyin.com/iRNBho6u/', fetcher)).toEqual({
      kind: 'mix',
      mixId: '7300000000000000001'
    })
    expect(visited).toHaveLength(1)
  })
  it('stops when a short link redirects outside Douyin or never resolves', async () => {
    const external = (async () =>
      reply(302, { location: 'https://evil.example.com/collection/7300000000000000001' })) as typeof fetch
    expect((await resolveMixShortLink('https://v.douyin.com/x/', external)).kind).toBe('invalid')
    const video = (async () =>
      reply(302, { location: 'https://www.iesdouyin.com/share/video/7300000000000000002/' })) as typeof fetch
    expect(await resolveMixShortLink('https://v.douyin.com/x/', video)).toEqual({
      kind: 'work',
      workId: '7300000000000000002'
    })
    const loop = (async () => reply(302, { location: 'https://v.douyin.com/x/' })) as typeof fetch
    expect((await resolveMixShortLink('https://v.douyin.com/x/', loop)).kind).toBe('invalid')
  })
  it('uses the final response URL when redirects were followed by the network stack', async () => {
    const followed = (async () =>
      reply(200, {}, 'https://www.douyin.com/collection/7300000000000000001')) as typeof fetch
    expect(await resolveMixShortLink('https://v.douyin.com/x/', followed)).toEqual({
      kind: 'mix',
      mixId: '7300000000000000001'
    })
  })
})

it('falls back to a followed request when a manual redirect response has no location', async () => {
  let followCalls = 0
  const fetcher = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.redirect === 'follow') {
      followCalls++
      return reply(200, {}, 'https://www.douyin.com/collection/7300000000000000001')
    }
    return reply(302)
  }) as typeof fetch
  expect(await resolveMixShortLink('https://v.douyin.com/x/', fetcher)).toEqual({
    kind: 'mix',
    mixId: '7300000000000000001'
  })
  expect(followCalls).toBe(1)
})
