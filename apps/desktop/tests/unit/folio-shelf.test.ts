import { afterEach, expect, it, vi } from 'vitest'
import { MAX_BATCH_SIZE, type Filter } from '../../src/shared/contracts'
import { loadFolioShelfWorks } from '../../src/renderer/src/folio-shelf'

const filter: Filter = {
  accountId: 'acc',
  search: '',
  mediaType: 'all',
  durationGreaterThanMs: null,
  year: null,
  month: null,
  sort: 'published',
  direction: 'desc',
  source: 'likes'
}

function fakeInvoke(items: { id: string; title: string; author: string }[]) {
  const calls: { command: string; input: Record<string, unknown> }[] = []
  const invoke = vi.fn((command: string, input: Record<string, unknown>) => {
    calls.push({ command, input })
    const offset = Number(input.offset) || 0
    const limit = Number(input.limit) || 60
    return Promise.resolve({
      ok: true,
      data: { items: items.slice(offset, offset + limit), total: items.length, years: [] }
    })
  })
  ;(globalThis as { window?: unknown }).window = { mylike: { invoke } }
  return calls
}

afterEach(() => {
  delete (globalThis as { window?: unknown }).window
})

it('pages through the scope’s text works and keeps the list order', async () => {
  const items = Array.from({ length: 125 }, (_, i) => ({
    id: `w${i}`,
    title: `标题 ${i}`,
    author: `作者 ${i}`
  }))
  const calls = fakeInvoke(items)
  const works = await loadFolioShelfWorks(filter)
  expect(works).toHaveLength(125)
  expect(works[0]).toEqual({ id: 'w0', title: '标题 0', author: '作者 0', addedAt: 0 })
  expect(works[124]).toEqual({ id: 'w124', title: '标题 124', author: '作者 124', addedAt: 124 })
  expect(calls.map((c) => c.command)).toEqual(['query', 'query'])
  // The scope's own filter is kept; only the format is forced to text.
  expect(calls[0]?.input).toMatchObject({ ...filter, mediaType: 'text', offset: 0, limit: 120 })
  expect(calls[1]?.input).toMatchObject({ mediaType: 'text', offset: 120, limit: 120 })
})

it('returns nothing for an empty scope without another request', async () => {
  const calls = fakeInvoke([])
  expect(await loadFolioShelfWorks(filter)).toEqual([])
  expect(calls).toHaveLength(1)
})

it('caps the shelf works at the batch limit', async () => {
  const items = Array.from({ length: MAX_BATCH_SIZE + 300 }, (_, i) => ({
    id: `w${i}`,
    title: `作品 ${i}`,
    author: ''
  }))
  const calls = fakeInvoke(items)
  const works = await loadFolioShelfWorks(filter)
  expect(works).toHaveLength(MAX_BATCH_SIZE)
  expect(works[works.length - 1]?.id).toBe(`w${MAX_BATCH_SIZE - 1}`)
  expect(calls.length).toBe(Math.ceil(MAX_BATCH_SIZE / 120))
})
