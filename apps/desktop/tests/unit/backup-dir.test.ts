import { afterEach, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { migrateBackups, resolveBackupDir } from '../../src/main/backup-dir'
import { Store } from '../../src/main/storage/database'

const roots: string[] = [],
  stores: Store[] = []
function setup() {
  const root = mkdtempSync(join(tmpdir(), 'mylike-backup-dir-test-'))
  roots.push(root)
  return root
}
afterEach(() => {
  for (const store of stores.splice(0))
    try {
      store.call('close', undefined)
    } catch {}
  for (const root of roots.splice(0)) {
    expect(dirname(resolve(root))).toBe(resolve(tmpdir()))
    expect(basename(root)).toMatch(/^mylike-backup-dir-test-/)
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
  }
})

it('resolves the backup directory and ignores relative preference values', () => {
  const userData = join('C:', 'data', 'MyLikeElectron')
  expect(resolveBackupDir('', userData)).toBe(join(userData, 'backups'))
  expect(resolveBackupDir('   ', userData)).toBe(join(userData, 'backups'))
  expect(resolveBackupDir('relative\\backups', userData)).toBe(join(userData, 'backups'))
  const custom = join('D:', 'MyLikeBackups')
  expect(resolveBackupDir(custom, userData)).toBe(custom)
})

it('migrates backup files and keeps existing destination copies', async () => {
  const root = setup(),
    source = join(root, 'old'),
    destination = join(root, 'new')
  const oldSource = join(root, 'old-src'),
    oldDestination = join(root, 'old-dst')
  mkdirSync(source)
  mkdirSync(destination)
  writeFileSync(join(source, 'manual-1.sqlite'), 'one')
  writeFileSync(join(source, 'manual-2.sqlite'), 'two')
  writeFileSync(join(source, 'manual-3.sqlite.tmp'), 'temp')
  writeFileSync(join(source, 'notes.txt'), 'keep')
  writeFileSync(join(destination, 'manual-2.sqlite'), 'existing')

  expect(await migrateBackups(source, destination)).toBe(1)
  expect(readdirSync(destination).sort()).toEqual(['manual-1.sqlite', 'manual-2.sqlite'])
  expect(readdirSync(source).sort()).toEqual(['manual-2.sqlite', 'manual-3.sqlite.tmp', 'notes.txt'])
  expect(await migrateBackups(source, source)).toBe(0)
  expect(await migrateBackups(oldSource, oldDestination)).toBe(0)
})

it('writes new database backups to the configured backup directory', () => {
  const root = setup(),
    file = join(root, 'db.sqlite'),
    store = new Store(file),
    destination = join(root, 'custom-backups')
  stores.push(store)
  store.call('appPreferences', { preferences: { backupPath: destination } })
  const { fileName } = store.call('backup', { reason: 'manual' })
  expect(existsSync(join(destination, fileName))).toBe(true)
  expect(existsSync(join(root, 'backups', fileName))).toBe(false)
})
