// Stages the renderer for packaging: `apps/desktop/out/renderer` without the
// Folio reader (33 MB, downloaded on demand), copied into `src-tauri/dist`.
//
//   node scripts/stage-frontend.mjs
//
// The dev build keeps `frontendDist: ../../desktop/out/renderer`; only
// `tauri.bundle.conf.json` points at the staged copy.
import { cp, mkdir, readdir } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const source = resolve(root, '../desktop/out/renderer')
const target = resolve(root, 'src-tauri/dist')

const entries = await readdir(source)
if (!entries.includes('index.html')) {
  console.error(`[stage] ${source} 没有 index.html，请先构建前端（pnpm exec electron-vite build）`)
  process.exit(1)
}

await mkdir(target, { recursive: true })
const excluded = `${sep}folio`
await cp(source, target, {
  recursive: true,
  force: true,
  filter: (from) => !from.split(sep).includes('folio') && !from.endsWith(excluded)
})
const staged = await readdir(target)
if (staged.includes('folio') || staged.includes('main')) {
  console.error('[stage] staging contains folio/main; refusing to package')
  process.exit(1)
}
console.log(`[stage] ${source} -> ${target}（已排除 folio 与 main）`)
