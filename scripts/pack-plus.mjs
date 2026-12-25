import { execSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

// Preserve the canonical DSH installation id. Stage only named distribution files,
// never the checkout, a live profile, the source map or development dependencies.
const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = join(root, 'packages', 'plugin')
const output = join(root, 'artifacts', 'plus')
const manifest = JSON.parse(await readFile(join(source, 'package.json'), 'utf8'))
const component = JSON.parse(await readFile(join(source, 'dsh-plugin.json'), 'utf8'))
if (manifest.name !== 'ds-harness-remote' || manifest.version !== component.version
    || !/^\d+\.\d+\.\d+-plus\.\d+(?:\.ai\.\d+)?$/.test(manifest.version)) throw new Error('Expected a matching Plus version.')
const stage = await mkdtemp(join(tmpdir(), 'dsh-remote-plus-pack-'))
const files = [
  'bin/ds-harness-remote.js', 'dist/index.js', 'dist/client.js', 'dsh-plugin.json', 'cordis.patch.yml',
  'bin/dsh-ai.mjs', 'bin/ai-client.mjs', 'bin/ai-sessions.mjs', 'bin/ai-tools.json', 'AI-BRIDGE.zh.md',
  'public.d.ts', 'README.md', 'LICENSE', 'LICENSE-hostc', 'LICENSE-ears', 'icon.png',
  ...['zh', 'en', 'ja', 'ru', 'uk'].flatMap(language => ['locale/' + language + '.json', 'locale/README.' + language + '.md']),
]
for (const file of files) {
  await mkdir(dirname(join(stage, file)), { recursive: true })
  await copyFile(join(source, file), join(stage, file))
}
delete manifest.devDependencies
delete manifest.scripts
delete manifest.publishConfig
manifest.private = true
await writeFile(join(stage, 'package.json'), JSON.stringify(manifest, null, 2) + '\n')
const [result] = JSON.parse(execSync('npm pack --ignore-scripts --json', { cwd: stage, encoding: 'utf8' }))
const allowed = new Set([...files, 'package.json'])
if (result.files.length !== allowed.size || result.files.some(file => !allowed.has(file.path))) {
  throw new Error('Unexpected package contents.')
}
const bytes = await readFile(join(stage, result.filename))
const name = 'ds-harness-remote-plus-' + manifest.version + '.tgz'
const sums = createHash('sha256').update(bytes).digest('hex') + '  ' + name + '\n'
await mkdir(output, { recursive: true })
await writeFile(join(output, name), bytes)
await writeFile(join(output, 'SHA256SUMS.txt'), sums)
if (dirname(resolve(stage)) === resolve(tmpdir()) && /^dsh-remote-plus-pack-[A-Za-z0-9]{6}$/.test(basename(stage))) {
  await rm(stage, { recursive: true })
}
console.log(sums.trimEnd())
