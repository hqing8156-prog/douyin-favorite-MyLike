import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Copies the MyLike-adapted Folio reader (src/renderer/public/folio) into the
// standalone repository MyLike downloads its reader files from. Commit, tag
// and push that repository, then set FOLIO_TAG in src/main/folio-resources.ts.
// Usage: node tools/sync-folio.mjs [targetDirectory]
const desktopRoot = fileURLToPath(new URL('../', import.meta.url))
const source = join(desktopRoot, 'src/renderer/public/folio')
const target = resolve(process.argv[2] ?? join(desktopRoot, '../../../mylike-folio'))
if (target.startsWith(resolve(desktopRoot)) || existsSync(join(target, 'package.json')))
  throw new Error(`Refusing to sync into ${target}`)

mkdirSync(target, { recursive: true })
for (const name of readdirSync(target)) {
  if (name === '.git') continue
  rmSync(join(target, name), { recursive: true, force: true })
}
cpSync(source, target, {
  recursive: true,
  filter: (path) => {
    const name = basename(path)
    return !name.startsWith('.') || name === basename(source)
  }
})

const readme = `# MyLike Folio

[Folio](https://github.com/proclus381/folio) 阅读器（GPL-3.0）的 MyLike 适配版，
供 [MyLike](https://github.com/hqing8156-prog/douyin-favorite-MyLike) 的文字作品与 3D 书架使用。

本仓库根目录就是 Folio 站点（\`index.html\`）。MyLike 下载本仓库某个 tag 的 GitHub 归档
（默认见 MyLike 的 \`apps/desktop/src/main/folio-resources.ts\` 中 \`FOLIO_TAG\`）到用户目录，
再由 \`mylike://ui/folio/*\` 提供页面。

## 相对上游的改动

- 移除 import map、Service Worker 与 manifest（应用页面的 CSP 不允许内联 import map）；
  \`js/\` 里对 \`three\` 的导入改为相对路径 \`../vendor/three/three.module.min.js\`。
- 新增 \`js/mylike-bridge.js\`：通过 postMessage 与宿主通信，用 Folio 自带的导入与排版
  （\`library.js\` → \`textbook.js\`）接收文字作品正文或本地文件，处理标题页（标题、作者、日期、封面）、
  正文图片、作者点击、书内 PDF 导出等。
- 新增 \`js/mylike-chrome.js\`：在 Folio 顶栏/底栏胶囊里加入上一个/下一个文字作品、播放、背景音乐、
  点赞、收藏、评论等宿主控件，以及书架上的滚轮/方向键切书。
- 新增 \`js/zh.js\`：中文界面词典与文本替换。
- 排版调整：默认 Modern 样式、\`head: false\`、\`front: 'title'\` 等（见 \`js/type/\`、\`js/md.js\`、
  \`js/load.js\` 等文件中的 MyLike 改动）。
- 清理未使用的部署文件与非中文/拉丁字体分片（\`assets/type/\` 保留中文字体、拉丁字体与符号字体），
  以及英语（en / en-gb）以外的 \`hyph-*.txt\` 断词词典（排版时缺失会静默跳过断词）。

## 许可证

- 本仓库按 GPL-3.0 发布，见 [LICENSE](LICENSE)；上游为 https://github.com/proclus381/folio 。
- 字体许可见 [assets/type/LICENSES.txt](assets/type/LICENSES.txt)。
- 第三方库许可：\`vendor/three\`（MIT）、\`vendor/pdf-lib\`（MIT）、\`vendor/pdfjs\`（Apache-2.0）。

## 更新

MyLike 仓库的 \`apps/desktop/src/renderer/public/folio\` 是开发副本。
在 MyLike 仓库运行 \`node apps/desktop/tools/sync-folio.mjs <本仓库目录>\` 同步文件，
提交并推送，打新 tag（如 \`folio-2\`），再把 \`FOLIO_TAG\` 改成新 tag。
`
writeFileSync(join(target, 'README.md'), readme, 'utf8')
const notice = [
  'MyLike Folio — an adapted version of the Folio reader (https://github.com/proclus381/folio).',
  'License: GNU General Public License v3.0 (see LICENSE and assets/type/LICENSES.txt).',
  'Vendored libraries keep their own notices (vendor/three MIT, vendor/pdf-lib MIT,',
  'vendor/pdfjs Apache-2.0).',
  'Modified for MyLike: three.js imports rewritten to relative paths; added',
  'js/mylike-bridge.js, js/mylike-chrome.js and js/zh.js, with MyLike integration',
  'changes in the Folio sources. Source: this repository;',
  'MyLike: https://github.com/hqing8156-prog/douyin-favorite-MyLike'
].join('\n')
writeFileSync(join(target, 'NOTICE.txt'), `${notice}\n`, 'utf8')
console.log(`Synced ${source} -> ${target}`)
