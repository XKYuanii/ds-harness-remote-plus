#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

// Let the installed Remote package choose its own CLI layout.
const root = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'profiles', 'desktop', 'node_modules', 'ds-harness-remote')
try {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  const entry = pkg.bin?.['dsh-ai']
  if (pkg.name !== 'ds-harness-remote' || !['./bin/dsh-ai.mjs', './packages/plugin/bin/dsh-ai.mjs'].includes(entry)) {
    throw Error()
  }
  const result = spawnSync(process.execPath, [join(root, entry), ...process.argv.slice(2)],
    { stdio: 'inherit', windowsHide: true })
  if (result.error) throw result.error
  process.exitCode = result.status ?? 1
} catch {
  console.error(JSON.stringify({ error: 'DSH_AI_CLI_UNAVAILABLE' }))
  process.exitCode = 1
}
