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

function stubStorage(initial: Record<string, string> = {}, invoke?: (command: string, input: unknown) => Promise<unknown>) {
  const values = new Map(Object.entries(initial))
  const localStorage = {
    get length() {
      return values.size
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value)
  }
  vi.stubGlobal('window', { localStorage, mylike: invoke ? { invoke } : undefined })
  return values
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))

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

it('writes sort changes through appPreferences so both shells share them', async () => {
  const invoke = vi.fn(async () => ({ ok: true, data: {} }))
  stubStorage({}, invoke)
  const { updateLibrarySortPreference, readLibrarySortPreference } =
    await import('../../src/renderer/src/library-sort-preference')

  updateLibrarySortPreference('drawer:local-a', (old) => ({
    sort: 'collected',
    directions: { ...old.directions, collected: 'asc' }
  }))
  await flush()

  expect(invoke).toHaveBeenCalledWith('appPreferences', {
    preferences: {
      librarySort: {
        'drawer:local-a': {
          sort: 'collected',
          directions: { ...defaults.directions, collected: 'asc' }
        }
      }
    }
  })
  expect(readLibrarySortPreference('drawer:local-a').sort).toBe('collected')
})

it('hydrates from SQLite and uploads legacy localStorage entries missing there', async () => {
  const invoke = vi.fn(async () => ({ ok: true, data: {} }))
  stubStorage(
    {
      'mylike:librarySort:drawer:local-a': JSON.stringify({
        sort: 'collected',
        directions: { ...defaults.directions, collected: 'asc' }
      }),
      'mylike:librarySort:drawer:local-legacy': JSON.stringify({
        sort: 'liked',
        directions: { ...defaults.directions, liked: 'asc' }
      })
    },
    invoke
  )
  const { hydrateLibrarySortPreferences, readLibrarySortPreference } =
    await import('../../src/renderer/src/library-sort-preference')

  hydrateLibrarySortPreferences({
    'drawer:local-a': { sort: 'digg', directions: { ...defaults.directions, digg: 'asc' } },
    'drawer:local-b': { sort: 'name', directions: { ...defaults.directions, name: 'asc' } }
  })
  await flush()

  // SQLite wins for scopes present in both, and missing scopes come from either side.
  expect(readLibrarySortPreference('drawer:local-a').sort).toBe('digg')
  expect(readLibrarySortPreference('drawer:local-b').sort).toBe('name')
  expect(readLibrarySortPreference('drawer:local-legacy').sort).toBe('liked')
  // Only the scope migrated from legacy storage is uploaded; scopes already in
  // SQLite stay untouched, so a slow startup cannot clobber other drawers.
  expect(invoke).toHaveBeenCalledWith('appPreferences', {
    preferences: {
      librarySort: {
        'drawer:local-legacy': {
          sort: 'liked',
          directions: { ...defaults.directions, liked: 'asc' }
        }
      }
    }
  })

  // Later snapshots must not undo changes made after hydration.
  hydrateLibrarySortPreferences({ 'drawer:local-a': { sort: 'published' } })
  expect(readLibrarySortPreference('drawer:local-a').sort).toBe('digg')
})

it('keeps a change made before hydration and uploads it', async () => {
  const invoke = vi.fn(async () => ({ ok: true, data: {} }))
  stubStorage({}, invoke)
  const { hydrateLibrarySortPreferences, readLibrarySortPreference, updateLibrarySortPreference } =
    await import('../../src/renderer/src/library-sort-preference')

  updateLibrarySortPreference('likes', (old) => ({
    sort: 'duration',
    directions: { ...old.directions, duration: 'asc' }
  }))
  hydrateLibrarySortPreferences({
    likes: { sort: 'digg', directions: { ...defaults.directions, digg: 'asc' } }
  })
  await flush()

  expect(readLibrarySortPreference('likes').sort).toBe('duration')
  expect(invoke).toHaveBeenLastCalledWith('appPreferences', {
    preferences: {
      librarySort: {
        likes: { sort: 'duration', directions: { ...defaults.directions, duration: 'asc' } }
      }
    }
  })
})

it('only uploads the scope that changed so unvisited drawer scopes are never erased', async () => {
  const invoke = vi.fn(async (_command: string, _input: unknown) => ({ ok: true, data: {} }))
  stubStorage({}, invoke)
  const { hydrateLibrarySortPreferences, readLibrarySortPreference, updateLibrarySortPreference } =
    await import('../../src/renderer/src/library-sort-preference')

  hydrateLibrarySortPreferences({
    likes: { sort: 'published', directions: { ...defaults.directions } },
    favorites: { sort: 'published', directions: { ...defaults.directions } },
    'drawer:local-50d32430': { sort: 'digg', directions: { ...defaults.directions, digg: 'asc' } }
  })
  await flush()
  invoke.mockClear()

  // The drawer list has not been opened this session; its scope is not in memory as
  // a "changed" entry, yet toggling likes must still leave it intact in SQLite.
  updateLibrarySortPreference('likes', (old) => ({
    ...old,
    directions: { ...old.directions, published: 'asc' }
  }))
  await flush()

  const last = invoke.mock.calls.at(-1)
  expect(last?.[0]).toBe('appPreferences')
  const payload = last?.[1] as { preferences: { librarySort: Record<string, unknown> } }
  expect(Object.keys(payload.preferences.librarySort)).toEqual(['likes'])
  expect(readLibrarySortPreference('drawer:local-50d32430').sort).toBe('digg')
})
