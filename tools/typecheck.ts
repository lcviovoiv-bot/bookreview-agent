#!/usr/bin/env node
/** Typecheck gate: uses the local devDependency typescript if present; otherwise falls back to `node --check`-style import smoke. */
import { existsSync, readdirSync, statSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const tsc = join(root, 'node_modules', '.bin', 'tsc')
if (existsSync(tsc)) {
  const r = spawnSync(process.execPath, [tsc, '-p', join(root, 'tsconfig.json'), '--noEmit'], { stdio: 'inherit', cwd: root })
  process.exit(r.status ?? 1)
}
// Fallback: syntax check every .ts via node --check (type stripping parse only)
let bad = 0
function walk(d: string) {
  for (const f of readdirSync(d)) {
    if (f === 'node_modules' || f === 'out' || f === '.git') continue
    const p = join(d, f)
    if (statSync(p).isDirectory()) walk(p)
    else if (f.endsWith('.ts')) {
      const r = spawnSync(process.execPath, ['--check', p], { encoding: 'utf8' })
      if (r.status !== 0) { bad++; process.stderr.write(`typecheck(fallback) failed: ${p}\n${r.stderr}\n`) }
    }
  }
}
for (const d of ['src', 'tools', 'tests', 'eval']) if (existsSync(join(root, d))) walk(join(root, d))
process.stdout.write(bad === 0 ? 'typecheck(fallback): syntax ok\n' : `typecheck(fallback): ${bad} failed\n`)
process.exit(bad === 0 ? 0 : 1)
