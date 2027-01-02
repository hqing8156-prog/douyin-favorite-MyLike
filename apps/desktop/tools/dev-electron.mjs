// 开发模式启动 electron-vite 时，用一份改过版本资源的 MyLike.exe 代替
// node_modules/electron/dist/electron.exe，这样任务管理器里进程显示 “MyLike”
// 而不是 “Electron”。Windows 任务管理器读取的是 exe 版本资源里的
// FileDescription / ProductName。
import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Data, NtExecutable, NtExecutableResource, Resource } from 'resedit'

const desktopDir = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const electronExe = require('electron')
const electronDir = dirname(electronExe)
const electronVersion = require('electron/package.json').version
const cacheDir = join(desktopDir, '.dev-electron')
const myLikeExe = join(cacheDir, 'MyLike.exe')
const stampFile = join(cacheDir, '.stamp')

function stamp() {
  const stats = statSync(electronExe)
  return `${electronVersion}:${stats.size}:${stats.mtimeMs}`
}

/** 在缓存目录里为 electron/dist 建立硬链接镜像，跳过 electron.exe。 */
function mirrorElectronDir(source, target) {
  mkdirSync(target, { recursive: true })
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.name.toLowerCase() === 'electron.exe') continue
    const from = join(source, entry.name)
    const to = join(target, entry.name)
    if (entry.isDirectory()) {
      mirrorElectronDir(from, to)
    } else if (entry.isFile()) {
      // 日志文件会被 Electron 写入，复制而不硬链接，避免改动 node_modules。
      if (entry.name.toLowerCase().endsWith('.log')) copyFileSync(from, to)
      else {
        try {
          linkSync(from, to)
        } catch {
          copyFileSync(from, to)
        }
      }
    }
  }
}

/** 把 MyLike.exe 副本的版本资源改成应用自己的名字和图标。 */
function patchVersionResources(file) {
  const executable = NtExecutable.from(readFileSync(file))
  const resources = NtExecutableResource.from(executable)
  const versions = Resource.VersionInfo.fromEntries(resources.entries)
  const info = versions.length > 0 ? versions[0] : Resource.VersionInfo.createEmpty()
  const languages = info.getAllLanguagesForStringValues()
  const language = languages.length > 0 ? languages[0] : { lang: 0x0409, codepage: 1200 }
  info.setStringValues(language, {
    ProductName: 'MyLike',
    FileDescription: 'MyLike',
    InternalName: 'MyLike.exe',
    OriginalFilename: 'MyLike.exe',
    CompanyName: 'MyLike contributors'
  })
  info.outputToResourceEntries(resources.entries)
  try {
    const iconPath = join(desktopDir, 'assets', 'icon.ico')
    if (existsSync(iconPath)) {
      const iconFile = Data.IconFile.from(readFileSync(iconPath))
      Resource.IconGroupEntry.replaceIconsForResource(
        resources.entries,
        1,
        language.lang,
        iconFile.icons.map((icon) => icon.data)
      )
    }
  } catch (error) {
    console.warn(
      '[dev-electron] 图标写入失败，沿用 Electron 图标：',
      error instanceof Error ? error.message : error
    )
  }
  resources.outputResource(executable)
  writeFileSync(file, Buffer.from(executable.generate()))
}

/** 返回开发模式应使用的 Electron 可执行文件路径。 */
function prepareElectronExecutable() {
  if (process.platform !== 'win32') return electronExe
  const expected = stamp()
  if (existsSync(myLikeExe) && existsSync(stampFile) && readFileSync(stampFile, 'utf8') === expected)
    return myLikeExe
  rmSync(cacheDir, { recursive: true, force: true })
  mirrorElectronDir(electronDir, cacheDir)
  copyFileSync(electronExe, myLikeExe)
  patchVersionResources(myLikeExe)
  writeFileSync(stampFile, expected)
  return myLikeExe
}

function main() {
  const executable = prepareElectronExecutable()
  const [command = 'dev', ...rest] = process.argv.slice(2)
  if (command === '--print-exe') {
    console.log(executable)
    return
  }
  const electronViteBin = join(
    dirname(require.resolve('electron-vite/package.json')),
    'bin',
    'electron-vite.js'
  )
  // Electron 宿主（IDE、代理终端等）注入的这两个变量会让 electron.exe 以 Node
  // 模式启动而打不开窗口；启动 electron-vite 前从子进程环境里清掉。
  const childEnv = { ...process.env, ELECTRON_EXEC_PATH: executable }
  delete childEnv.ELECTRON_RUN_AS_NODE
  delete childEnv.NODE_OPTIONS
  const child = spawn(process.execPath, [electronViteBin, command, ...rest], {
    cwd: process.cwd(),
    stdio: 'inherit',
    env: childEnv
  })
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)))
}

main()
