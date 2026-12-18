/**
 * src/report/verdict.ts —— §0 编辑判定（Verdict）块渲染 + §8B.2 四档重算。
 *
 * 口径（v1.7 §8B.2，逐条照抄）：
 *  - 未修 = `editorState ∈ {open, stale}` 且 `triage === 'error'`；
 *    `adopted`（系统替换已应用）/ `dismissed`（编辑判不修改）/ `edited`（编辑手改）三者视为已处理；
 *    `edited` 在报告中标「人工改（未确认）」（`confirmState` 不变）。
 *  - 四档：未修 BLOCKER ≥4 或 CRITICAL ≥10 → 需重构；BLOCKER 1–3 或 CRITICAL 6–9 → 大修；
 *    BLOCKER 0 且 CRITICAL 1–5 → 小修；0/0 → 可进入编校。
 *  - basis = 未修 error 条目按 severity 再 commentId 排序取前 3（不足 3 条如实列出并标「依据不足」）。
 *  - confidence：高 = 依据 ≥3 条且均为 multi_pass；中 = 依据 3 条但含 single_pass；低 = 依据 <3 条。
 *
 * 与 `src/store/effective.ts` 的 `computeVerdict` **同规则**（不 import fuse；报告层自带一份，
 * 保证「报告写的 = 报告算的」，不因模块加载顺序漂移）。
 */
import type { ReviewComment, ReviewDocument, Severity, Verdict, VerdictConfidence, VerdictLevel } from '../contracts.ts'
import type { ReportDoc } from './types.ts'
import { clip, compareBySeverity, isUnprocessedError, oneLine, safeText, severityRank } from './shared.ts'
import { authorLabel, editorLabel } from './labels.ts'

// ---------------------------------------------------------------- 判定表（单一来源）

/** 四档边界（§8B.2 表）。可被测试直接引用。 */
export const VERDICT_THRESHOLDS = {
  /** 需重构：未修 BLOCKER ≥ 4 或 未修 CRITICAL ≥ 10 */
  restructure: { blockers: 4, criticals: 10 },
  /** 大修：未修 BLOCKER 1–3 或 未修 CRITICAL 6–9 */
  major: { blockers: 1, criticals: 6 },
  /** 小修：未修 BLOCKER 0 且 未修 CRITICAL 1–5 */
  minor: { criticals: 1 },
} as const

export const VERDICT_LEVELS: readonly VerdictLevel[] = ['需重构', '大修', '小修', '可进入编校']
export const VERDICT_CONFIDENCES: readonly VerdictConfidence[] = ['高', '中', '低']

function basisNote(c: ReviewComment): string {
  const s = safeText(oneLine(c.summary))
  return clip(s || `条目 ${c.commentId}（${c.category || '未分类'}）`, 80)
}

/**
 * §8B.2 四档重算（报告层自带实现，规则与 store/effective 的 computeVerdict 相同）。
 * 输入只读 `comments`；`editorState` 缺省视为 `open`（快照）。
 */
export function computeVerdict(doc: Pick<ReviewDocument, 'comments'>): Verdict {
  const comments = doc?.comments ?? []
  const unprocessed = comments.filter(c =>
    isUnprocessedError({ editorState: c.editorState ?? 'open', triage: c.triage }),
  )
  const blockers = unprocessed.filter(c => c.severity === 'BLOCKER').length
  const criticals = unprocessed.filter(c => c.severity === 'CRITICAL').length

  let level: VerdictLevel
  if (blockers >= VERDICT_THRESHOLDS.restructure.blockers || criticals >= VERDICT_THRESHOLDS.restructure.criticals) {
    level = '需重构'
  } else if (blockers >= VERDICT_THRESHOLDS.major.blockers || criticals >= VERDICT_THRESHOLDS.major.criticals) {
    level = '大修'
  } else if (criticals >= VERDICT_THRESHOLDS.minor.criticals) {
    level = '小修'
  } else {
    level = '可进入编校'
  }

  const sorted = unprocessed.slice().sort(compareBySeverity)
  const key = sorted.slice(0, 3)
  const basis = key.map(c => ({ commentId: c.commentId, note: basisNote(c) }))

  let confidence: VerdictConfidence
  if (basis.length < 3) confidence = '低'
  else confidence = key.every(c => c.confidence === 'multi_pass') ? '高' : '中'

  return { level, confidence, basis }
}

/** 未修 `triage: error` 的计数（Verdict 依据；报告 §0 / §12 都引用）。 */
export function unprocessedCounts(doc: Pick<ReviewDocument, 'comments'>): {
  blockers: number
  criticals: number
  total: number
  basisInsufficient: boolean
} {
  const unprocessed = (doc?.comments ?? []).filter(c =>
    isUnprocessedError({ editorState: c.editorState ?? 'open', triage: c.triage }),
  )
  const blockers = unprocessed.filter(c => c.severity === 'BLOCKER').length
  const criticals = unprocessed.filter(c => c.severity === 'CRITICAL').length
  return { blockers, criticals, total: unprocessed.length, basisInsufficient: unprocessed.length < 3 }
}

export interface VerdictBlockResult {
  /** §0 前置段 markdown（以 `## §0 编辑判定` 开头） */
  markdown: string
  level: VerdictLevel
  confidence: VerdictConfidence
  /** 依据条数（0–3） */
  basisCount: number
  /** 依据不足（<3 条） */
  basisInsufficient: boolean
}

/**
 * §0 编辑判定（前置段；不计入 §1–§12 的 12 节）。
 * 含：四档 + 置信 + 3 条带 commentId 依据；不足 3 条如实列出并标「依据不足」。
 */
export function renderVerdictBlock(
  doc: Pick<ReviewDocument, 'comments' | 'verdict'>,
  opts: { variant?: 'editor' | 'author' } = {},
): VerdictBlockResult {
  const recomputed = computeVerdict(doc)
  const level = recomputed.level
  const confidence = recomputed.confidence
  const basis = recomputed.basis
  const counts = unprocessedCounts(doc)
  const author = opts.variant === 'author'
  const lbl = (s: Severity): string => (author ? authorLabel(s) : editorLabel(s))

  const lines: string[] = []
  lines.push('## §0 编辑判定')
  lines.push('')
  if (author) {
    lines.push(`**编辑判定：${level}**`)
  } else {
    lines.push(`**编辑判定：${level}**　置信：${confidence}`)
  }
  lines.push('')
  lines.push(
    `判定依据：未处理的「错误」级条目中，${lbl('BLOCKER')} ${counts.blockers} 条、${lbl('CRITICAL')} ${counts.criticals} 条`
      + (author
        ? '（已按编辑意见处理完的条目不再计入）。'
        : `（已采纳 / 已判不修改 / 人工改的条目视为已处理；手改条目另行标「人工改（未确认）」）。`),
  )
  lines.push('')
  if (basis.length === 0) {
    lines.push('**关键依据：依据不足**（当前没有未处理的「错误」级条目，列为空）。')
  } else {
    lines.push('**关键依据**：')
    for (let i = 0; i < basis.length; i += 1) {
      const b = basis[i]
      lines.push(`${i + 1}. \`${b.commentId}\` — ${safeText(b.note)}`)
    }
    if (counts.basisInsufficient) {
      lines.push('')
      lines.push(`**依据不足**：仅 ${basis.length} 条（不足 3 条），已如实列出全部关键条目。`)
    }
  }
  lines.push('')
  if (author) {
    lines.push(`> 四档口径：需重构（${lbl('BLOCKER')} ≥4 条，或 ${lbl('CRITICAL')} ≥10 条）→ 大修（${lbl('BLOCKER')} 1–3 条，或 ${lbl('CRITICAL')} 6–9 条）→ 小修（${lbl('CRITICAL')} 1–5 条）→ 可进入编校（均为 0 条）。`)
  } else {
    lines.push(`> 四档口径：需重构（${lbl('BLOCKER')} ≥4 条，或 ${lbl('CRITICAL')} ≥10 条）→ 大修（${lbl('BLOCKER')} 1–3 条，或 ${lbl('CRITICAL')} 6–9 条）→ 小修（${lbl('CRITICAL')} 1–5 条）→ 可进入编校（均为 0 条）。`)
  }
  lines.push('')
  return { markdown: lines.join('\n'), level, confidence, basisCount: basis.length, basisInsufficient: counts.basisInsufficient }
}

/** 纯文本摘编之「三行依据」（作者版 / export 用；同样带 commentId）。 */
export function verdictBasisLines(doc: Pick<ReviewDocument, 'comments'>): string[] {
  const v = computeVerdict(doc)
  return v.basis.map((b, i) => `${i + 1}. \`${b.commentId}\` — ${safeText(b.note)}`)
}

/** 判断 doc 是否带 verdict 字段（ReviewDocument 必带）。 */
export function verdictOf(doc: ReportDoc): Verdict {
  return computeVerdict(doc)
}

export { severityRank }
