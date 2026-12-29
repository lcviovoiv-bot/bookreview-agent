/**
 * src/util/env.ts —— 零依赖 `.env.local` 加载器（仅填充未显式设置的环境变量）。
 *
 * 护栏：
 *  1. 处于 `node --test` 单测环境（`NODE_TEST_CONTEXT` 存在）或 `BOOKREVIEW_IGNORE_DOTENV=1` 时自动跳过，
 *     确保全部单测与评测夹具 100% 密封可复现、不受本机 `.env.local` 影响。
 *  2. 已在 `process.env` 中显式存在的键绝不覆盖（CLI 参数与调用方传入的环境变量优先级最高）。
 */
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export function parseDotEnv(content: string): Record<string, string> {
  const out: Record<string, string> = {}
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line
    const eq = cleaned.indexOf('=')
    if (eq <= 0) continue
    const key = cleaned.slice(0, eq).trim()
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue
    let val = cleaned.slice(eq + 1).trim()
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1)
    }
    out[key] = val
  }
  return out
}

export function loadDotEnvLocal(repoRoot: string): void {
  if (process.env.NODE_TEST_CONTEXT || process.env.BOOKREVIEW_IGNORE_DOTENV === '1') return
  const envFile = join(repoRoot, '.env.local')
  if (!existsSync(envFile)) return
  try {
    const parsed = parseDotEnv(readFileSync(envFile, 'utf8'))
    for (const [k, v] of Object.entries(parsed)) {
      if (process.env[k] === undefined) process.env[k] = v
    }
  } catch {
    // 忽略读取异常，交由下游默认配置处理
  }
}
