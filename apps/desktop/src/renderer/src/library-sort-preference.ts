import { useCallback, useSyncExternalStore } from 'react'
import type { Filter } from '../../shared/contracts'

type Sort = Filter['sort']
type Direction = Filter['direction']
export type LibrarySortPreference = {
  sort: Sort
  directions: Record<Sort, Direction>
}

const STORAGE_PREFIX = 'mylike:librarySort:'
const sorts: readonly Sort[] = ['published', 'collected', 'liked', 'digg', 'duration', 'name']

export function defaultLibrarySortPreference(): LibrarySortPreference {
  return {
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
}

function isSort(value: unknown): value is Sort {
  return typeof value === 'string' && (sorts as readonly string[]).includes(value)
}

function isDirection(value: unknown): value is Direction {
  return value === 'asc' || value === 'desc'
}

/** Parse a stored preference, falling back to defaults for missing or unknown fields. */
export function parseLibrarySortPreference(raw: string | null): LibrarySortPreference {
  const preference = defaultLibrarySortPreference()
  if (!raw) return preference
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return preference
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return preference
  const value = parsed as Record<string, unknown>
  if (isSort(value.sort)) preference.sort = value.sort
  if (value.directions && typeof value.directions === 'object' && !Array.isArray(value.directions)) {
    const stored = value.directions as Record<string, unknown>
    for (const sort of sorts) {
      if (isDirection(stored[sort])) preference.directions[sort] = stored[sort]
    }
  }
  return preference
}

export function readLibrarySortPreference(scope: string): LibrarySortPreference {
  try {
    return parseLibrarySortPreference(window.localStorage.getItem(`${STORAGE_PREFIX}${scope}`))
  } catch {
    return parseLibrarySortPreference(null)
  }
}

const states = new Map<string, LibrarySortPreference>()
const listeners = new Set<() => void>()

function getSnapshot(scope: string): LibrarySortPreference {
  let state = states.get(scope)
  if (!state) {
    state = readLibrarySortPreference(scope)
    states.set(scope, state)
  }
  return state
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** Update one list's sort choice and persist it so the next launch restores it. */
export function updateLibrarySortPreference(
  scope: string,
  change: (previous: LibrarySortPreference) => LibrarySortPreference
): void {
  const previous = getSnapshot(scope)
  const next = change(previous)
  if (
    next.sort === previous.sort &&
    sorts.every((sort) => next.directions[sort] === previous.directions[sort])
  )
    return
  states.set(scope, next)
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${scope}`, JSON.stringify(next))
  } catch {
    // Storage may be unavailable; the in-memory preference still applies for this session.
  }
  for (const listener of [...listeners]) listener()
}

/** Sort choice (which field and asc/desc) remembered separately for each list scope. */
export function useLibrarySortPreference(scope: string): LibrarySortPreference {
  const get = useCallback(() => getSnapshot(scope), [scope])
  return useSyncExternalStore(subscribe, get)
}
