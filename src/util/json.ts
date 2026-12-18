import { readFileSync, existsSync, appendFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

export function readJson<T = unknown>(p: string): T {
  return JSON.parse(readFileSync(p, 'utf8')) as T
}
export function readJsonOr<T = unknown>(p: string, fallback: T): T {
  if (!existsSync(p)) return fallback
  return readJson<T>(p)
}
export function writeJson(p: string, v: unknown): void {
  mkdirSync(dirname(p), { recursive: true })
  const tmp = `${p}.tmp-${process.pid}`
  writeFileSync(tmp, JSON.stringify(v, null, 2) + '\n', 'utf8')
  renameSync(tmp, p)
}
/** Stable-key JSON stringify (deterministic across runs; used for sha256 comparisons). */
export function canonical(v: unknown): string {
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']'
  const o = v as Record<string, unknown>
  return '{' + Object.keys(o).filter(k => o[k] !== undefined).sort().map(k => JSON.stringify(k) + ':' + canonical(o[k])).join(',') + '}'
}
export function appendJsonl(p: string, v: unknown): void {
  mkdirSync(dirname(p), { recursive: true })
  appendFileSync(p, JSON.stringify(v) + '\n', 'utf8')
}
export function readJsonl<T = unknown>(p: string): T[] {
  if (!existsSync(p)) return []
  const out: T[] = []
  for (const line of readFileSync(p, 'utf8').split('\n')) {
    const t = line.trim()
    if (!t) continue
    out.push(JSON.parse(t) as T)
  }
  return out
}
export function writeText(p: string, s: string): void {
  mkdirSync(dirname(p), { recursive: true })
  writeFileSync(p, s, 'utf8')
}
