import { app, shell } from 'electron'
import { spawn } from 'node:child_process'
import { access, mkdir, readdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { DataInfo } from '../shared/contracts'
import { AppError } from './errors'
import { metadataBytes } from './storage/usage'

export class DataMaintenance {
  async info(
    backupFolder: string
  ): Promise<Omit<DataInfo, 'coverCacheBytes' | 'mediaCache' | 'unfillableLikes'>> {
    const folder = app.getPath('userData')
    const size = async (file: string) => {
      try {
        return (await stat(file)).size
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
        throw error
      }
    }
    try {
      let entries: string[] = []
      try {
        entries = await readdir(backupFolder)
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      }
      const backups = entries.filter((file) => file.endsWith('.sqlite'))
      const [metadata, backupsSizes] = await Promise.all([
        metadataBytes(folder),
        Promise.all(backups.map((file) => size(join(backupFolder, file))))
      ])
      return {
        folder,
        backupsFolder: backupFolder,
        metadataBytes: metadata,
        backupsCount: backups.length,
        backupsBytes: backupsSizes.reduce((a, b) => a + b, 0)
      }
    } catch {
      throw new AppError('DATA_INFO_FAILED', '无法读取数据占用信息，请检查数据目录权限。')
    }
  }
  async open(folder: string): Promise<null> {
    await mkdir(folder, { recursive: true })
    if (await shell.openPath(folder))
      throw new AppError('OPEN_FOLDER_FAILED', '无法打开数据目录，请稍后重试。')
    return null
  }
  async openLog(
    name: 'cover-refresh' | 'duration-refresh' | 'author-id-refresh' | 'like-order' | 'unavailable-refresh'
  ): Promise<null> {
    const folder = join(app.getPath('userData'), 'logs')
    await mkdir(folder, { recursive: true })
    const file = join(folder, `${name}.log`)
    try {
      await access(file)
    } catch {
      await writeFile(file, '', 'utf8')
    }
    if (process.platform === 'win32') {
      try {
        const child = spawn('notepad.exe', [file], { detached: true, stdio: 'ignore' })
        await new Promise<void>((resolve, reject) => {
          const settle = (error?: Error) => {
            child.removeListener('spawn', onSpawn)
            child.removeListener('error', onError)
            if (error) reject(error)
            else resolve()
          }
          const onSpawn = () => settle()
          const onError = (error: Error) => settle(error)
          child.once('spawn', onSpawn)
          child.once('error', onError)
        })
        child.unref()
        return null
      } catch {
        // Fall back to the system association when notepad.exe is unavailable.
      }
    }
    if (await shell.openPath(file)) throw new AppError('OPEN_LOG_FAILED', '无法打开日志文件，请稍后重试。')
    return null
  }
}
