import {
  readFileSync,
  readdirSync,
  existsSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  copyFileSync
} from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
const packages = new Map()

// Some packages publish a lowercase alias instead of the SPDX identifier.
const licenseFileNames = { 'apache-2.0': 'Apache-2.0', boost: 'BSL-1.0', 'bsl-1.0': 'BSL-1.0' }

function locate(name, parent) {
  const require = createRequire(join(parent, 'package.json'))
  for (const base of require.resolve.paths(name) ?? []) {
    const folder = join(base, name)
    if (existsSync(join(folder, 'package.json'))) return realpathSync(folder)
  }
  throw new Error(`Cannot locate production dependency: ${name}`)
}

function visit(name, parent) {
  const folder = locate(name, parent)
  if (packages.has(folder)) return
  const pkg = JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8'))
  const files = readdirSync(folder).filter((file) => /^(licen[cs]e|copying|notice)([.-]|$)/i.test(file))
  const texts = files.map((file) => readFileSync(join(folder, file), 'utf8'))
  const license = String(pkg.license ?? '')
  const licenseFile = join(root, 'licenses', `${licenseFileNames[license.toLowerCase()] ?? license}.txt`)
  if (!texts.length && existsSync(licenseFile)) {
    texts.push(`Package author: ${pkg.author ?? 'Not specified'}\n\n`)
    texts.push(readFileSync(licenseFile, 'utf8'))
  }
  if (!texts.length && pkg.license === 'MIT') {
    texts.push(
      `Package author: ${pkg.author ?? 'Not specified'}\n` +
        'The published package metadata declares the MIT license but includes no standalone license file.\n'
    )
  }
  if (!texts.length) throw new Error(`Missing license notice: ${pkg.name}@${pkg.version}`)
  packages.set(folder, { pkg, texts })
  for (const dependency of Object.keys(pkg.dependencies ?? {})) visit(dependency, folder)
  for (const dependency of new Set([
    ...Object.keys(pkg.optionalDependencies ?? {}),
    ...Object.keys(pkg.peerDependencies ?? {})
  ])) {
    try {
      locate(dependency, folder)
    } catch {
      continue
    }
    visit(dependency, folder)
  }
}

for (const name of Object.keys(manifest.dependencies)) visit(name, root)
const notices = [...packages.values()]
  .sort((a, b) => a.pkg.name.localeCompare(b.pkg.name))
  .map(
    ({ pkg, texts }) =>
      `${pkg.name}@${pkg.version}\nLicense: ${pkg.license ?? 'See below'}\n\n${texts.join('\n\n')}`
  )
const output = join(root, 'out/legal')
mkdirSync(output, { recursive: true })
copyFileSync(resolve(root, '../../LICENSE'), join(output, 'MyLike-LICENSE.txt'))
const folioNotice = [
  'Folio reader (proclus381/folio) — https://github.com/proclus381/folio',
  'License: GNU General Public License v3.0',
  'The reader files (downloaded on demand, or bundled in development builds) include',
  'LICENSE and assets/type/LICENSES.txt; vendored libraries keep their own notices',
  '(vendor/three: MIT, vendor/pdf-lib: MIT, vendor/pdfjs: Apache-2.0).',
  'Modified for MyLike: three.js imports rewritten to relative paths; added',
  'js/mylike-bridge.js, js/mylike-chrome.js and js/zh.js, with MyLike integration',
  'changes in the Folio sources. Source of the adapted reader:',
  'https://github.com/hqing8156-prog/mylike-folio',
  '(MyLike: https://github.com/hqing8156-prog/douyin-favorite-MyLike).'
].join('\n')
writeFileSync(
  join(output, 'THIRD-PARTY-NOTICES.txt'),
  'Third-party components retain their own copyrights and licenses.\n' +
    'Electron and Chromium notices are distributed alongside the application.\n\n' +
    folioNotice +
    '\n\n' +
    notices.join('\n\n' + '='.repeat(72) + '\n\n') +
    '\n'
)
console.log(`Collected license notices for ${packages.size} production packages.`)
