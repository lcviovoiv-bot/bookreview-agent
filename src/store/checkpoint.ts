/**
 * store/checkpoint.ts —— `--resume` 断点续跑检查点（B1-01）。
 *
 * 依据：v1.7 §4「底座冻结」/ §9.2 B0「`--resume` 续跑检查点：续跑批注集合与全量跑一致 100%，日志记 `skipped N / ran M`」、
 *       docs/CONTRACTS.md §8（`checkpoint.ts`：`--resume` 检查点，已完成调用结果落盘，重跑一致）。
 *
 * 语义：
 *  - 每个「stage key」（如 `S4/window/ch01-w01`）的结果以 JSON 文件落盘在 `<dir>/<sanitized-key>--<hash8>.json`：
 *    `{ key, value, at, sha256 }`（sha256 = `canonical(value)` 的 sha256，用于发现被人手改过的检查点）。
 *  - `load(key)`：命中且校验通过 → `{ hit: true, value }`；缺失 / 不可解析 / sha256 不符 → `{ hit: false }`。
 *  - `save(key, value)`：原子写（tmp → rename）。
 *  - `run(key, fn)`：`resume=true` 且已命中 → 直接复用（记 skipped）；否则执行 `fn()` 并落盘（记 ran）。
 *    `stats` = `{ skipped, ran }` → 日志文案 `skipped N / ran M`。
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { BrError } from '../util/errors.ts'
import { sha256 } from '../util/hash.ts'
import { canonical } from '../util/json.ts'

export interface CheckpointRecord {
  key: string
  value: unknown
  at: string
  sha256: string
}

export interface CheckpointStats {
  skipped: number
  ran: number
}

export interface CheckpointOptions {
  /** 是否启用续跑（`--resume`）。false → run() 每次都执行 fn（但仍落盘，供下次续跑）。 */
  resume?: boolean
  /** `at` 字段的时间源（测试注入用；默认 `new Date().toISOString()`）。 */
  now?: () => string
}

/**
 * 文件名 = `<sanitized-key>--<hash8>.json`：sanitize 会把不同 key 折叠成同一个可读前缀
 * （`S4/window/ch01-w01` 与 `S4_window_ch01-w01` 都变 `S4_window_ch01-w01`）→ 追加 `sha256(key)` 前 8 位消除碰撞（F9）。
 */
function sanitizeKey(key: string): string {
  if (typeof key !== 'string' || key.trim().length === 0) throw new BrError('CHECKPOINT_INVALID', 'checkpoint key 必须是非空字符串')
  const s = key.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^_+|_+$/g, '')
  const readable = s.length > 0 ? s.slice(0, 120) : 'key'
  return `${readable}--${sha256(key).slice(0, 8)}`
}

/** value 必须是可 JSON 序列化的确定性数据；undefined 不可（会变成缺字段，重读后无法区分）→ CHECKPOINT_INVALID。 */
function assertStorableValue(key: string, value: unknown): void {
  if (value === undefined) throw new BrError('CHECKPOINT_INVALID', `checkpoint save(${JSON.stringify(key)}): value 不能是 undefined（传 null 表示空结果）`)
  try {
    JSON.stringify(value)
  } catch (e) {
    throw new BrError('CHECKPOINT_INVALID', `checkpoint save(${JSON.stringify(key)}): value 不可 JSON 序列化`, e)
  }
}

function valueHash(v: unknown): string {
  return sha256(canonical(v))
}

export class CheckpointStore {
  readonly dir: string
  readonly resume: boolean
  private readonly now: () => string
  readonly stats: CheckpointStats = { skipped: 0, ran: 0 }

  constructor(dir: string, opts: CheckpointOptions = {}) {
    this.dir = resolve(dir)
    this.resume = opts.resume === true
    this.now = opts.now ?? (() => new Date().toISOString())
    mkdirSync(this.dir, { recursive: true })
  }

  /** 该 key 的检查点文件路径（确定性：同一 key 同一路径；不同 key 因 hash 后缀不同 → 同一路径）。 */
  fileFor(key: string): string {
    return join(this.dir, `${sanitizeKey(key)}.json`)
  }

  /** 读取一条检查点：命中且校验通过返回 value，否则 undefined。 */
  get(key: string): unknown | undefined {
    const r = this.load(key)
    return r.hit ? r.value : undefined
  }

  /** 命中判定：文件存在、JSON 合法、`key` 一致、sha256 吻合。损坏一律视为未命中（不抛错，按「需重跑」处理）。 */
  load(key: string): { hit: true; value: unknown } | { hit: false } {
    const f = this.fileFor(key)
    if (!existsSync(f)) return { hit: false }
    try {
      const rec = JSON.parse(readFileSync(f, 'utf8')) as CheckpointRecord
      if (!rec || typeof rec !== 'object' || rec.key !== key) return { hit: false }
      if (typeof rec.sha256 !== 'string' || rec.sha256 !== valueHash(rec.value)) return { hit: false }
      return { hit: true, value: rec.value }
    } catch {
      return { hit: false }
    }
  }

  /** 写入一条检查点（原子写：tmp → rename）。返回落盘记录。 */
  save(key: string, value: unknown): CheckpointRecord {
    assertStorableValue(key, value)
    mkdirSync(this.dir, { recursive: true })
    const rec: CheckpointRecord = { key, value, at: this.now(), sha256: valueHash(value) }
    const f = this.fileFor(key)
    const tmp = `${f}.tmp-${process.pid}`
    writeFileSync(tmp, JSON.stringify(rec, null, 2) + '\n', 'utf8')
    renameSync(tmp, f)
    return rec
  }

  /**
   * 续跑入口：`resume=true` 且已命中 → 直接复用（`stats.skipped++`），否则执行 `fn()` 并落盘（`stats.ran++`）。
   * `fn` 可返回 Promise；同步返回也接受（返回值为 Promise 时整体 awaited 均可）。
   */
  async run<T>(key: string, fn: () => T | Promise<T>): Promise<T> {
    if (this.resume) {
      const r = this.load(key)
      if (r.hit) {
        this.stats.skipped += 1
        return r.value as T
      }
    }
    const value = await fn()
    this.save(key, value)
    this.stats.ran += 1
    return value
  }

  /** 同步版 `run`（纯同步阶段用）。 */
  runSync<T>(key: string, fn: () => T): T {
    if (this.resume) {
      const r = this.load(key)
      if (r.hit) {
        this.stats.skipped += 1
        return r.value as T
      }
    }
    const value = fn()
    this.save(key, value)
    this.stats.ran += 1
    return value
  }

  /** `skipped N / ran M` 汇总文案（日志用；v1.7 §9.2 / §9.3 要求日志记此格式）。 */
  summary(): string {
    return `skipped ${this.stats.skipped} / ran ${this.stats.ran}`
  }

  /** 清空全部检查点文件（测试 / `--fresh` 用）；返回删除的文件数。 */
  clear(): number {
    if (!existsSync(this.dir)) return 0
    let n = 0
    for (const f of readdirSync(this.dir)) {
      if (f.endsWith('.json')) { unlinkSync(join(this.dir, f)); n += 1 }
    }
    return n
  }
}
