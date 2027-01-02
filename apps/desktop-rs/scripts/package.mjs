// Builds the NSIS installer and a single-file portable executable.
// Run from any directory: node apps/desktop-rs/scripts/package.mjs
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { cp, mkdir, readdir, rename, rm, stat } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const manifest = join(root, 'src-tauri/tauri.conf.json')
const config = JSON.parse(await (await import('node:fs/promises')).readFile(manifest, 'utf8'))
const target = process.env.CARGO_TARGET_DIR || join(root, 'target')
if (!/^[a-z]:[\\/]/i.test(target)) throw new Error('CARGO_TARGET_DIR must be an absolute path')

const stage = spawnSync(process.execPath, [join(root, 'scripts/stage-frontend.mjs')], { stdio: 'inherit' })
if (stage.status !== 0) process.exit(stage.status || 1)
const stagedEntries = await readdir(join(root, 'src-tauri/dist'))
if (stagedEntries.includes('folio')) throw new Error('staging must not contain folio')

const built = spawnSync('cargo', ['tauri', 'build', '--config', join(root, 'src-tauri/tauri.bundle.conf.json')], {
  cwd: join(root, 'src-tauri'),
  stdio: 'inherit',
  env: process.env
})
if (built.status !== 0) process.exit(built.status || 1)

const bundle = join(target, 'release/bundle')
const portableName = `MyLike-${config.version}-win-x64-portable.exe`
const portable = join(bundle, portableName)
const setupName = `MyLike-${config.version}-win-x64-setup.exe`
const setup = join(bundle, 'nsis', setupName)
await mkdir(bundle, { recursive: true })
await cp(join(target, 'release/MyLike.exe'), portable)
const defaultName = `${config.productName}_${config.version}_x64-setup.exe`
const builtSetup = join(bundle, 'nsis', defaultName)
if (!existsSync(builtSetup)) throw new Error(`Missing NSIS installer: ${builtSetup}`)
// Replace only our own previously renamed artifact; never touch unrelated files.
if (existsSync(setup) && setup !== builtSetup) await rm(setup)
if (builtSetup !== setup) await rename(builtSetup, setup)
for (const artifact of [setup, portable]) {
  const info = await stat(artifact)
  console.log(`[package] ${artifact} (${(info.size / 1024 / 1024).toFixed(1)} MiB)`)
}
