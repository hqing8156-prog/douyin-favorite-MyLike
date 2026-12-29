import { afterEach, expect, it, vi } from 'vitest'

const defaults = {
  sort: 'published',
  directions: {
    published: 'desc',
    collected: 'desc',
    liked: 'desc',
    digg: 'desc',
    duration: 'desc',
    name: 'desc'
  }
}

function stubStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  vi.stubGlobal('window', {
    localStorage: {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => void values.set(key, value)
    }
  })
  return values
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.resetModules()
})

it('defaults to published descending when nothing is stored', async () => {
  stubStorage()
  const { readLibrarySortPreference } = await import('../../src/renderer/src/library-sort-preference')

  expect(readLibrarySortPreference('likes')).toEqual(defaults)
})

it('restores the stored sort and direction and fills missing fields with defaults', async () => {
  stubStorage({
    'mylike:librarySort:likes': JSON.stringify({ sort: 'liked', directions: { liked: 'asc', digg: 'asc' } })
  })
  const { readLibrarySortPreference } = await import('../../src/renderer/src/library-sort-preference')

  expect(readLibrarySortPreference('likes')).toEqual({
    sort: 'liked',
    directions: { ...defaults.directions, liked: 'asc', digg: 'asc' }
  })
})

it('ignores invalid stored values', async () => {
  stubStorage({
    'mylike:librarySort:likes': JSON.stringify({ sort: 'bogus', directions: { liked: 'sideways' } })
  })
  const { readLibrarySortPreference } = await import('../../src/renderer/src/library-sort-preference')

  expect(readLibrarySortPreference('likes')).toEqual(defaults)
})

it('persists sort and direction changes for the next launch', async () => {
  const values = stubStorage()
  const { updateLibrarySortPreference, readLibrarySortPreference } =
    await import('../../src/renderer/src/library-sort-preference')

  updateLibrarySortPreference('likes', (old) => ({
    sort: 'liked',
    directions: { ...old.directions, liked: 'asc' }
  }))

  expect(readLibrarySortPreference('likes')).toEqual({
    sort: 'liked',
    directions: { ...defaults.directions, liked: 'asc' }
  })
  expect(JSON.parse(values.get('mylike:librarySort:likes') ?? '{}')).toEqual(
    readLibrarySortPreference('likes')
  )
})

it('keeps each list scope separate', async () => {
  stubStorage()
  const { updateLibrarySortPreference, readLibrarySortPreference } =
    await import('../../src/renderer/src/library-sort-preference')

  updateLibrarySortPreference('likes', (old) => ({
    sort: 'digg',
    directions: { ...old.directions, digg: 'asc' }
  }))
  updateLibrarySortPreference('favorites', (old) => ({ ...old, sort: 'duration' }))

  expect(readLibrarySortPreference('likes').sort).toBe('digg')
  expect(readLibrarySortPreference('likes').directions.digg).toBe('asc')
  expect(readLibrarySortPreference('favorites').sort).toBe('duration')
  expect(readLibrarySortPreference('favorites').directions.digg).toBe('desc')
  expect(readLibrarySortPreference('drawer:abc').sort).toBe('published')
})
