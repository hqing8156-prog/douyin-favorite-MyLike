import { useCallback, useSyncExternalStore } from 'react'
import type { Filter } from '../../shared/contracts'

type Sort = Filter['sort']
type Direction = Filter['direction']
export type LibrarySortPreference = {
  sort: Sort
  directions: Record<Sort, Direction>
}

/** Legacy cache/mirror key; the authoritative copy lives in AppPreferences (SQLite). */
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

function normalizePreference(input: unknown): LibrarySortPreference {
  const preference = defaultLibrarySortPreference()
  if (!input || typeof input !== 'object' || Array.isArray(input)) return preference
  const value = input as Record<string, unknown>
  if (isSort(value.sort)) preference.sort = value.sort
  if (value.directions && typeof value.directions === 'object' && !Array.isArray(value.directions)) {
    const stored = value.directions as Record<string, unknown>
    for (const sort of sorts) {
      if (isDirection(stored[sort])) preference.directions[sort] = stored[sort]
    }
  }
  return preference
}

/** Parse a stored preference, falling back to defaults for missing or unknown fields. */
export function parseLibrarySortPreference(raw: string | null): LibrarySortPreference {
  if (!raw) return defaultLibrarySortPreference()
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return defaultLibrarySortPreference()
  }
  return normalizePreference(parsed)
}

function samePreference(a: LibrarySortPreference, b: LibrarySortPreference): boolean {
  return a.sort === b.sort && sorts.every((sort) => a.directions[sort] === b.directions[sort])
}

function readLocalStorage(scope: string): LibrarySortPreference {
  try {
    return parseLibrarySortPreference(window.localStorage.getItem(`${STORAGE_PREFIX}${scope}`))
  } catch {
    return defaultLibrarySortPreference()
  }
}

function writeLocalStorage(scope: string, preference: LibrarySortPreference): void {
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${scope}`, JSON.stringify(preference))
  } catch {
    // Storage may be unavailable; SQLite persistence below still applies.
  }
}

/** Legacy localStorage entries, keyed by scope, used for one-time migration. */
function readLegacyEntries(): Record<string, string> {
  const entries: Record<string, string> = {}
  try {
    const storage = window.localStorage
    if (typeof storage?.key !== 'function' || typeof storage.length !== 'number') return entries
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index)
      if (!key?.startsWith(STORAGE_PREFIX)) continue
      const value = storage.getItem(key)
      if (value) entries[key.slice(STORAGE_PREFIX.length)] = value
    }
  } catch {
    // Ignore unavailable storage.
  }
  return entries
}

export function readLibrarySortPreference(scope: string): LibrarySortPreference {
  return readLocalStorage(scope)
}

const states = new Map<string, LibrarySortPreference>()
const listeners = new Set<() => void>()
/** Scopes changed in this session before the SQLite preferences were hydrated. */
const dirtyScopes = new Set<string>()
let hydrated = false
let writeQueue: Promise<unknown> = Promise.resolve()

function getSnapshot(scope: string): LibrarySortPreference {
  let state = states.get(scope)
  if (!state) {
    state = readLocalStorage(scope)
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

function notify(): void {
  for (const listener of [...listeners]) listener()
}

/**
 * Persist only the given scopes; the storage layer merges them into the stored
 * map. Sending the full in-memory map would erase scopes that have not been
 * loaded in this session (e.g. a drawer list the user has not opened yet).
 */
function persist(scopes: Iterable<string>): void {
  const invoke = window.mylike?.invoke
  if (typeof invoke !== 'function') return
  const librarySort: Record<string, LibrarySortPreference> = {}
  for (const scope of scopes) {
    const preference = states.get(scope)
    if (preference) librarySort[scope] = preference
  }
  if (!Object.keys(librarySort).length) return
  writeQueue = writeQueue
    .then(() => invoke('appPreferences', { preferences: { librarySort } }))
    .catch(() => {
      // Persistence is best-effort; the in-memory preference still applies for this session.
    })
}

/**
 * Adopt the sort preferences stored in SQLite once the startup snapshot arrives.
 * Older versions only kept them in localStorage, which differs between the Electron
 * and Tauri shells (origin/profile isolation), so any legacy entries missing from
 * SQLite are uploaded once and everything is mirrored back to localStorage.
 */
export function hydrateLibrarySortPreferences(stored: unknown): void {
  if (hydrated) return
  hydrated = true
  const remote: Record<string, unknown> =
    stored && typeof stored === 'object' && !Array.isArray(stored)
      ? (stored as Record<string, unknown>)
      : {}
  let changed = false
  /** Only scopes this session changed, or migrated from legacy localStorage, are uploaded. */
  const uploadScopes = new Set<string>(dirtyScopes)
  for (const [scope, value] of Object.entries(remote)) {
    if (dirtyScopes.has(scope)) continue
    const next = normalizePreference(value)
    const previous = states.get(scope)
    if (!previous || !samePreference(previous, next)) {
      states.set(scope, next)
      changed = true
    }
    writeLocalStorage(scope, next)
  }
  for (const [scope, raw] of Object.entries(readLegacyEntries())) {
    if (dirtyScopes.has(scope)) continue
    if (scope in remote) continue
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      continue
    }
    const next = normalizePreference(parsed)
    if (!states.has(scope)) {
      states.set(scope, next)
      changed = true
    }
    // Migrate the entry into SQLite so the other shell sees it too.
    uploadScopes.add(scope)
  }
  if (changed) notify()
  if (uploadScopes.size) persist(uploadScopes)
}

/** Update one list's sort choice and persist it so the next launch restores it. */
export function updateLibrarySortPreference(
  scope: string,
  change: (previous: LibrarySortPreference) => LibrarySortPreference
): void {
  const previous = getSnapshot(scope)
  const next = change(previous)
  if (samePreference(previous, next)) return
  states.set(scope, next)
  dirtyScopes.add(scope)
  writeLocalStorage(scope, next)
  persist([scope])
  notify()
}

/** Sort choice (which field and asc/desc) remembered separately for each list scope. */
export function useLibrarySortPreference(scope: string): LibrarySortPreference {
  const get = useCallback(() => getSnapshot(scope), [scope])
  return useSyncExternalStore(subscribe, get)
}
