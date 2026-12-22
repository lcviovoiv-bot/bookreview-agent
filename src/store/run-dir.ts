/**
 * store/run-dir.ts —— `out/<bookId>/` 运行目录布局、初始化、路径助手与 sha256 记录（B1-01）。
 *
 * 依据：docs/plan/bookreview建设方案_大模型替代版_v1.7.md §9.1（out 目录树）、§7.0（两层文件）、
 *       docs/CONTRACTS.md §8 / §0（所有产物写到 `--out <dir>`，默认 `out/<bookId>/`）。
 *
 * 约定：
 *  - 文件名/目录名只有一个来源：`OutLayout`（哨兵常量）。其它模块写路径一律走这里，不要散写字符串。
 *  - `initRunDir(outDir)` 只建目录，不建任何产物文件；**默认不创建 `format/`**（§8C.6：`review` / `fix`
 *    跑完 `format/` 不存在或为空）——`format` 支线自己按需 `mkdir`。
 *  - sha256 助手：`sha256File`（文件缺失返回 null，不抛错，便于审计脚本统一比对）、`digestFile`、
 *    `hashArtifacts(outDir)`（out 目录关键产物的 sha256 记录，写 `audit.json` 用）。
 */
import { existsSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { canonical } from '../util/json.ts'
import { sha256 } from '../util/hash.ts'

/** out 目录布局（相对 `--out` 目录）。键名与含义一一对应，禁止在别处硬编码这些文件名。 */
export const OutLayout = {
  // ---- 两层文件（§7.0：单一事实源不破） -----------------------------------
  /** 评审快照（S7 产出，只读） */
  review: 'review.json',
  /** 编辑操作日志（append-only，唯一用户写入口） */
  actions: 'actions.jsonl',
  /** 有效视图 = 快照 + actions 重放（唯一裁决输入） */
  effective: 'review.effective.json',
  // ---- 裁决与报告 ---------------------------------------------------------
  verdict: 'verdict.json',
  reportMd: 'report.md',
  reportHtml: 'report.html',
  audit: 'audit.json',
  disagreement: 'disagreement.json',
  unconfirmedList: 'unconfirmed-list.md',
  /** v2.0 §3.5：单编辑工作流状态（upload→review→fix→format→export→recheck；锁 format 必须在 fix 之后） */
  workflowState: 'workflow-state.json',
  runtime: 'runtime.json',
  // ---- 流水线阶段产物（§6 S0–S9） -----------------------------------------
  quality: 'quality.json',
  bookmap: 'bookmap.json',
  claims: 'claims.json',
  mechanicalFindings: 'mechanical-findings.json',
  mechanicalErrors: 'mechanical-errors.json',
  citationAudit: 'citation-audit.json',
  /** v2.0 §3.7 R2-03：PDF 离线原版校样的 blockId→bbox 坐标表 */
  pdfBbox: 'review.pdf-bbox.json',
  coverageMechanical: 'coverage-mechanical.json',
  unanchored: 'unanchored.json',
  windows: 'windows.json',
  coverage: 'coverage.json',
  chapterAffairsContext: 'chapter-affairs-context.json',
  windowAffairsContext: 'window-affairs-context.json',
  // ---- 改稿导出（§8 / §8A.4 双通道） --------------------------------------
  changes: 'changes.jsonl',
  skipped: 'skipped.jsonl',
  errata: '勘误表.xlsx',
  // ---- 子目录 -------------------------------------------------------------
  cardsDir: 'cards',
  ledgerDir: 'ledger',
  windowResultsDir: 'window-results',
  chapterReviewDir: 'chapter-review',
  globalDir: 'global',
  checkpointDir: 'checkpoint',
  // ---- format/ 支线（§8C，默认关闭；仅 `format --request` 时创建） ---------
  formatDir: 'format',
  formatRequest: 'format/request.json',
  formatRules: 'format/rules.json',
  formatOverrides: 'format/overrides.json',
  formatPlan: 'format/plan.json',
  formatCoverage: 'format/coverage.json',
  formatConflicts: 'format/conflicts.json',
  formatDecisions: 'format/decisions.jsonl',
  formatChanges: 'format/changes.jsonl',
  formatRun: 'format/run.json',
} as const

export type OutLayoutKey = keyof typeof OutLayout

/** `runPaths(outDir)` 的返回值：每个 OutLayout 键 → 绝对路径；`file(rel)` 取任意相对路径。 */
export type RunPaths = Readonly<{ root: string; file(rel: string): string } & { [K in OutLayoutKey]: string }>

/** out 目录关键产物（写 audit.json 的 sha256 记录时的默认清单，顺序固定）。 */
export const KEY_ARTIFACTS: readonly string[] = [
  OutLayout.review,
  OutLayout.actions,
  OutLayout.effective,
  OutLayout.reportMd,
  OutLayout.reportHtml,
  OutLayout.audit,
  OutLayout.disagreement,
  OutLayout.runtime,
]

/** 纯计算：`outDir` 的绝对根 + 全部布局路径（不碰磁盘）。 */
export function runPaths(outDir: string): RunPaths {
  const root = resolve(outDir)
  const p: Record<string, unknown> = { root, file: (rel: string) => join(root, rel) }
  for (const k of Object.keys(OutLayout) as OutLayoutKey[]) p[k] = join(root, OutLayout[k])
  return p as RunPaths
}

/** `runPaths(outDir).file(rel)` 的简写。 */
export function outFile(outDir: string, rel: string): string {
  return join(resolve(outDir), rel)
}

/**
 * 初始化运行目录：建 `outDir` 与固定子目录（cards / ledger / window-results / chapter-review / global /
 * checkpoint），幂等；**不创建 `format/`**（默认关闭），不写任何产物文件。
 */
export function initRunDir(outDir: string): RunPaths {
  const p = runPaths(outDir)
  mkdirSync(p.root, { recursive: true })
  for (const d of [p.cardsDir, p.ledgerDir, p.windowResultsDir, p.chapterReviewDir, p.globalDir, p.checkpointDir]) {
    mkdirSync(d, { recursive: true })
  }
  return p
}

/** 运行目录是否已初始化（以 `review.json` 或 `actions.jsonl` 存在为准）。 */
export function isRunDir(outDir: string): boolean {
  return existsSync(outFile(outDir, OutLayout.review)) || existsSync(outFile(outDir, OutLayout.actions))
}

/** 给任意文件建父目录（常用于写产物前）。不引入额外依赖，只包一层 mkdir -p。 */
export function ensureParentDir(file: string): string {
  const dir = file.replace(/[\\/][^\\/]*$/, '')
  if (dir && dir !== file) mkdirSync(dir, { recursive: true })
  return dir
}

// ---------------------------------------------------------------- sha256 记录

/** 文件 sha256（hex）；文件不存在返回 null（审计脚本据此如实披露「缺失」，不抛错）。 */
export function sha256File(path: string): string | null {
  if (!existsSync(path)) return null
  return sha256(readFileSync(path))
}

/** 文本 / 字节的 sha256（hex）。 */
export function sha256Data(data: string | Uint8Array): string {
  return sha256(data)
}

/** JSON 值的稳定 sha256（canonical：键排序，忽略 undefined 字段）。 */
export function sha256JsonValue(v: unknown): string {
  return sha256(canonical(v))
}

export interface FileDigest {
  path: string
  exists: boolean
  size: number
  sha256: string | null
}

/** 单个文件的 sha256 记录（缺失时 exists=false / size=0 / sha256=null）。 */
export function digestFile(path: string): FileDigest {
  if (!existsSync(path)) return { path, exists: false, size: 0, sha256: null }
  const buf = readFileSync(path)
  return { path, exists: true, size: statSync(path).size, sha256: sha256(buf) }
}

/**
 * out 目录关键产物的 sha256 记录：`{ [相对路径]: sha256 | null }`（缺失为 null）。
 * `rels` 缺省为 `KEY_ARTIFACTS`；也可传入自定义清单（如含 `buildBookmap` 后的 `bookmap.json`）。
 */
export function hashArtifacts(outDir: string, rels: readonly string[] = KEY_ARTIFACTS): Record<string, string | null> {
  const root = resolve(outDir)
  const out: Record<string, string | null> = {}
  for (const rel of rels) out[rel] = sha256File(join(root, rel))
  return out
}
