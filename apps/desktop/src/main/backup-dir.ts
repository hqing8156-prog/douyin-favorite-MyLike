import { existsSync } from 'node:fs'
import { copyFile, mkdir, readdir, rename, unlink } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'

/** A custom backup directory only counts when it is an absolute path. */
export function resolveBackupDir(value: string | null | undefined, userData: string): string {
  const trimmed = (value ?? '').trim()
  return trimmed && isAbsolute(trimmed) ? trimmed : join(userData, 'backups')
}

/**
 * Moves existing database backups to a new directory when the preference changes.
 * Files that already exist in the destination are left in the source directory
 * instead of being overwritten or discarded.
 */
export async function migrateBackups(source: string, destination: string): Promise<number> {
  if (resolve(source) === resolve(destination)) return 0
  let names: string[]
  try {
    names = await readdir(source)
  } catch {
    return 0
  }
  const backups = names.filter((name) => name.endsWith('.sqlite'))
  if (!backups.length) return 0
  await mkdir(destination, { recursive: true })
  let moved = 0
  for (const name of backups) {
    const from = join(source, name)
    const to = join(destination, name)
    try {
      if (existsSync(to)) {
        console.warn(`[backup] migrate ${name} skipped: destination already exists`)
        continue
      }
      try {
        await rename(from, to)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
        await copyFile(from, to)
        await unlink(from)
      }
      moved++
    } catch (error) {
      console.warn(
        `[backup] migrate ${name} failed: ${error instanceof Error ? error.message : String(error)}`
      )
    }
  }
  return moved
}
