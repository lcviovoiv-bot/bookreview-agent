/**
 * src/report/audit.ts —— 评审后终检（auditReview）与改稿后终检（auditFix）。
 *
 * 依据：v1.7 §7（两层文件 / 两段式确认 / 定级表 / 硬规则）、§8（改稿引擎与双通道）、
 *       §9.3「audit-review」「audit-fix」「锚点 / 覆盖 / 对齐」「确认后定级」「fix 未确认跳过」行，
 *       docs/CONTRACTS.md §9（`report/audit.ts`：`auditReview(doc, artifacts)`、`auditFix`）。
 *
 * 设计口径：
 *  - 纯函数、确定性（无时间 / 无随机）；只读入参，不读盘。
 *  - 返回 `AuditResult { ok, checks[], failures[], warnings[], summary }`：
 *    `ok === true` 当且仅当 `failures.length === 0`；每条 check 有稳定 id（可被测试 / 门禁引用）。
 *  - 未提供的可选输入 → 跳过对应 check 并写一条 `warnings`（不把「没传」误判为「失败」）。
 *  - 检查项与 §9.3 一一对应（见各 check id 的注释）。
 *
 * 公开签名（任务卡 B4-03）：
 *   auditReview(input: AuditReviewInput): AuditResult
 *   auditReview(doc: ReviewDocument | EffectiveDocument, artifacts?): AuditResult   （CONTRACTS §9 的简写形式）
 *   auditFix(input: AuditFixInput): AuditResult
 *   auditFix(effective: EffectiveDocument, artifacts?): AuditResult
 */
import type { BookMap, EffectiveDocument, ReviewComment, ReviewDocument, Severity } from '../contracts.ts'
import { ACTION_POLICIES, SEVERITIES } from '../contracts.ts'
import { FORBIDDEN_ASSERTIONS } from '../config/constants.ts'
import type { Coverage } from '../agents/windows.ts'
import type { MechanicalCoverage } from '../mechanical/types.ts'
import type { ReportPackVersion } from './types.ts'
import { auditReportText } from './render-md.ts'
import { computeVerdict } from './verdict.ts'
import { isAuthorNoteValid } from './author-note.ts'
import { findForbiddenAssertions, findInternalEnums } from './labels.ts'
import { verifyLocation } from '../structure/anchors.ts'
import { severityRank } from './shared.ts'
import { isHintLegitQuote, isLongtailCandidate } from '../store/effective.ts'
import { complianceAuditDisclosure } from '../compliance/render.ts'

// ---------------------------------------------------------------- 结果类型

export interface AuditCheck {
  id: string
  ok: boolean
  detail?: string
}

export interface AuditResult {
  ok: boolean
  checks: AuditCheck[]
  failures: string[]
  warnings: string[]
  summary: Record<string, number>
  /** 出版国标合规补丁披露（v2.0 §3.7）：便于写 audit.json 的 compliance 字段；未提供合规结果时省略。 */
  compliance?: Record<string, unknown>
}

// ---------------------------------------------------------------- 小工具

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.trim().length > 0
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
}

function strOf(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function listPreview(items: readonly string[], max = 8): string {
  const head = items.slice(0, max).join('、')
  return items.length > max ? `${head} 等 ${items.length} 项` : head
}

function makeResult(checks: AuditCheck[], warnings: string[], summary: Record<string, number>): AuditResult {
  const failures = checks.filter(c => !c.ok).map(c => (c.detail ? `${c.id}: ${c.detail}` : c.id))
  return {
    ok: failures.length === 0,
    checks,
    failures,
    warnings,
    summary: {
      ...summary,
      checks: checks.length,
      passed: checks.filter(c => c.ok).length,
      failed: checks.filter(c => !c.ok).length,
      warnings: warnings.length,
    },
  }
}

/** `basis.pack.effectiveFrom` 按包校验（v1.7 §7.0 / §9.3 依据完整率行）。 */
const PACK_EFFECTIVE_FROM_REQUIRED: readonly string[] = ['M-K2', 'M-K2N', 'M-K3']
const PACK_EFFECTIVE_FROM_NULL: readonly string[] = ['M-K1', 'M-K4']

/** K 包条目的必填 basis.pack 字段（§7.0：packId + packVersion + entryId + refText + packBuiltAt）。 */
const PACK_REQUIRED_FIELDS: readonly string[] = ['packId', 'packVersion', 'entryId', 'refText', 'packBuiltAt']

/** 锚点结构自检（无 BookMap 时）：exact 非空 + 0 ≤ charStart < charEnd（整数）+ blockId 非空。 */
function structuralAnchorProblem(c: ReviewComment): string | null {
  const loc = (c as { location?: unknown }).location as { book?: Record<string, unknown> } | undefined
  const book = loc?.book
  if (!book) return '缺 location.book'
  if (!isNonEmptyString(book.blockId)) return 'location.book.blockId 为空'
  const s = book.charStart
  const e = book.charEnd
  if (typeof s !== 'number' || !Number.isInteger(s) || s < 0) return `charStart 非法（${String(s)}）`
  if (typeof e !== 'number' || !Number.isInteger(e) || e <= s) return `charEnd 非法（${String(e)}）`
  const sel = book.quoteSelector as Record<string, unknown> | undefined
  if (!sel || !isNonEmptyString(sel.exact)) return 'quoteSelector.exact 为空'
  return null
}

/** 锚点校验：传了 bm → `anchors.verifyLocation`；否则结构自检。 */
function anchorProblems(comments: readonly ReviewComment[], bm?: BookMap): string[] {
  const bad: string[] = []
  for (const c of comments) {
    // 无锚点 risk 待核（如未审签时政包条目 / 任职链缺口风险）没有可回定位的原文区间：不参与锚点校验（只进待核清单披露）
    const book0 = (c as { location?: { book?: { blockId?: string } } }).location?.book
    if (c.actionPolicy === 'risk' && c.triage === 'risk' && (!book0 || !book0.blockId)) continue
    if (bm) {
      const book = (c as { location?: { book?: unknown } }).location?.book as Parameters<typeof verifyLocation>[1] | undefined
      if (!book || !verifyLocation(bm, book)) bad.push(c.commentId)
    } else {
      const problem = structuralAnchorProblem(c)
      if (problem) bad.push(`${c.commentId}（${problem}）`)
    }
  }
  return bad
}

// ---------------------------------------------------------------- auditReview

export interface AuditReviewInput {
  doc: ReviewDocument | EffectiveDocument
  reportMd?: string
  reportHtml?: string
  coverage?: Coverage
  mechanical?: MechanicalCoverage
  /** 未锚定候选（数组或计数）——用于披露检查的入参 */
  unanchored?: readonly unknown[]
  /** 被否决（编辑判不修改）候选 */
  rejected?: readonly unknown[]
  /** disagreement 记录 */
  disagreement?: readonly unknown[]
  /** 待核（K 风险）候选 */
  kbRisk?: readonly unknown[]
  unfinishedChannels?: readonly string[]
  chainGaps?: number
  claimsNotExtracted?: number
  unconfirmedLongtail?: number
  packVersions?: readonly ReportPackVersion[]
  asOf?: string
  dataAsOf?: string | null
  asOfStale?: boolean
  staleAtReview?: boolean
  /** 传入书稿 BookMap → 锚点按 `anchors.verifyLocation` 精确校验（可选） */
  bm?: BookMap
  /** 出版国标合规补丁结果（v2.0 §3.7；src/compliance → runCompliance）。缺省时跳过合规披露检查。 */
  compliance?: import('../compliance/types.ts').ComplianceResult
  /** v2.2 exhaustive 审计上下文（由 CLI 的 exhaustive-stats/audit 读取并传入） */
  exhaustive?: ExhaustiveAuditInput | null
}

/**
 * v2.2 穷尽审读 7 条审计的输入数据（plan v2.2 §6.2）。
 *
 * 约定：`coverage` 由 `coverage-file` / `exhaustive-stats.json` 的逐轮数组映射而来；
 * `candidates` 由 `candidate` 聚合（raw=total）而来，`dispositionsTotal` 为 dispositions 行数
 * （缺文件时由 CLI 以 stats 的候选总数回退）。`unds` 的 `disclosed` 为每轮已披露数。
 */
export interface ExhaustiveAuditCalls {
  hardCap: number | null
  hitCap: boolean
  used: number
}

export interface ExhaustiveCoverageRound {
  round: number
  blocks: number
  blocksWithCoverage: number
  blocksWithPass4: number
  windows: number
  windowsFinished: number
  channelsFinished: number
  /** 该轮未完成通道（由 audit.json / coverage-audit.json 提供；缺省视为未提供） */
  unfinishedChannels?: string[]
  /** 该轮未完成窗口 id（缺省视为未提供） */
  unfinishedWindows?: string[]
}

export interface ExhaustiveCandidateRound {
  round: number
  raw: number
  kept?: number
  rejected?: number
  unanchored?: number
  unknown?: number
  merged?: number
}

export interface ExhaustiveCandidates {
  raw: number
  kept: number
  rejected: number
  unanchored: number
  unknown: number
  merged: number
  /** 每轮候选账（若提供则要求每轮都在且 raw/kept 对平） */
  rounds?: ExhaustiveCandidateRound[]
  /** 合并候选的可追溯；merged>0 必填（长度>=merged） */
  mergedFrom?: string[]
}

export interface ExhaustiveUnknownRecord {
  /** 已披露的 unknown 数（unknowns=0 时也须显式给一个 disclosed:0 的记录） */
  disclosed: number
  scope?: string
  round?: number
}

export interface ExhaustiveTruncation {
  /** 展示截断的位置（可选，供人读） */
  position?: string
  /** 全量截断文件（相对 outDir）；存在 → 该展示截断可追溯 */
  fullFile?: string
  fullFileExists?: boolean
  [k: string]: unknown
}

export interface ExhaustiveAuditInput {
  mode: 'exhaustive'
  rounds: number
  roundsDone?: number[]
  calls: ExhaustiveAuditCalls
  coverage: ExhaustiveCoverageRound[]
  context: { contextWindow: number; anyOverflow: boolean; chunks: number }
  candidates: ExhaustiveCandidates
  dispositionsTotal: number
  unknowns: ExhaustiveUnknownRecord[] | number
  truncations: ExhaustiveTruncation[]
  files: { exhaustive?: boolean }
  /** audit.json 的顶层未完成（缺省视为未提供） */
  unfinishedChannels?: string[]
  /** audit.json 的顶层未完成窗口（缺省视为未提供） */
  unfinishedWindows?: string[]
  /** coverage-audit.json 的 ok 字段（缺省不评） */
  coverageAuditOk?: boolean
  /** CLI 读取 exhaustive 文件失败时的原因（存在时 7 条全部 FAIL） */
  error?: string
  /** 兼容旧草稿字段（运行时用） */
  candidate?: ExhaustiveCandidates
  unknown?: number
}

export type AuditArtifacts = Omit<AuditReviewInput, 'doc'>

export function auditReview(input: AuditReviewInput): AuditResult
export function auditReview(doc: ReviewDocument | EffectiveDocument, artifacts?: AuditArtifacts): AuditResult
export function auditReview(
  a: AuditReviewInput | ReviewDocument | EffectiveDocument,
  b?: AuditArtifacts,
): AuditResult {
  let input: AuditReviewInput
  if (a && typeof a === 'object' && 'doc' in (a as object) && (a as AuditReviewInput).doc) {
    input = a as AuditReviewInput
  } else {
    input = { ...(b ?? {}), doc: a as ReviewDocument }
  }
  return runAuditReview(input)
}

function runAuditReview(input: AuditReviewInput): AuditResult {
  const checks: AuditCheck[] = []
  const warnings: string[] = []
  const push = (id: string, ok: boolean, detail?: string): void => {
    const c: AuditCheck = { id, ok }
    if (detail) c.detail = detail
    checks.push(c)
  }

  const doc = input.doc as (ReviewDocument | EffectiveDocument) | undefined
  const comments: ReviewComment[] = Array.isArray(doc?.comments) ? doc!.comments : []

  // ---- 条目级（不依赖 reportMd）

  // 1) 每条 commentId 唯一
  {
    const seen = new Set<string>()
    const dups: string[] = []
    for (const c of comments) {
      if (seen.has(c.commentId)) dups.push(c.commentId)
      seen.add(c.commentId)
    }
    push('commentid-unique', dups.length === 0, dups.length ? `重复 commentId：${listPreview(dups)}` : undefined)
  }

  // 2) actionPolicy 缺失 0 条（每条必取 auto / confirm / advice / risk 之一）
  {
    const bad = comments
      .filter(c => !(ACTION_POLICIES as readonly string[]).includes(String(c.actionPolicy)))
      .map(c => `${c.commentId}(${String(c.actionPolicy)})`)
    push('action-policy-complete', bad.length === 0, bad.length ? `actionPolicy 缺失/非法 ${bad.length} 条：${listPreview(bad)}` : undefined)
  }

  // 3) 未确认的 confirm 条目（含全部 rule_k）不得为 error，级别 ≤ MAJOR
  {
    const bad: string[] = []
    for (const c of comments) {
      const inScope = c.actionPolicy === 'confirm' || c.origin === 'rule_k'
      if (!inScope) continue
      if (c.confirmState === 'confirmed') continue
      const sevOk = (SEVERITIES as readonly string[]).includes(String(c.severity)) && severityRank(c.severity) >= severityRank('MAJOR')
      if (c.triage === 'error' || !sevOk) {
        bad.push(`${c.commentId}(triage=${String(c.triage)},severity=${String(c.severity)},confirmState=${String(c.confirmState ?? 'pending')})`)
      }
    }
    push(
      'confirm-pending-not-error',
      bad.length === 0,
      bad.length ? `未确认 confirm 条目越权 ${bad.length} 条（应为 triage!=error 且 severity≤MAJOR）：${listPreview(bad)}` : undefined,
    )
  }

  // 4) authorNote：MINOR 及以上非空 100%
  {
    const need = comments.filter(c => severityRank(c.severity) <= severityRank('MINOR'))
    const missing = need.filter(c => !(typeof c.authorNote === 'string' && c.authorNote.trim().length > 0)).map(c => c.commentId)
    push(
      'author-note',
      missing.length === 0,
      missing.length ? `MINOR 及以上 authorNote 缺失 ${missing.length} 条：${listPreview(missing)}` : undefined,
    )
    for (const c of need) {
      if (typeof c.authorNote === 'string' && c.authorNote.trim().length > 0 && !isAuthorNoteValid(c)) {
        warnings.push(`authorNote 不合规（含内部术语 / 禁语 / 超 120 字）：${c.commentId}`)
      }
    }
  }

  // 5) K 类条目 basis.pack 必带 + effectiveFrom 按包校验（M-K2/M-K2N/M-K3 非空；M-K1/M-K4 为 null）
  let kbCount = 0
  {
    const bad: string[] = []
    for (const c of comments) {
      const pack = c.basis?.pack as unknown as Record<string, unknown> | undefined
      if (c.origin === 'rule_k') {
        kbCount += 1
        if (!pack) {
          bad.push(`${c.commentId}（rule_k 缺 basis.pack）`)
          continue
        }
      }
      if (!pack) continue
      for (const f of PACK_REQUIRED_FIELDS) {
        if (!isNonEmptyString(pack[f])) bad.push(`${c.commentId}（basis.pack.${f} 为空）`)
      }
      const pid = strOf(pack.packId)
      if (PACK_EFFECTIVE_FROM_REQUIRED.includes(pid)) {
        if (!isNonEmptyString(pack.effectiveFrom)) bad.push(`${c.commentId}（${pid} 缺 effectiveFrom）`)
      } else if (PACK_EFFECTIVE_FROM_NULL.includes(pid)) {
        if (pack.effectiveFrom !== null) bad.push(`${c.commentId}（${pid} 的 effectiveFrom 应为 null）`)
      }
    }
    push('rule-k-basis', bad.length === 0, bad.length ? `K 类依据不完整 ${bad.length} 处：${listPreview(bad)}` : undefined)
  }

  // 6) 进报告条目锚点 100%
  {
    const bad = anchorProblems(comments, input.bm)
    push('anchor-ok', bad.length === 0, bad.length ? `锚点校验失败 ${bad.length} 条：${listPreview(bad)}` : undefined)
  }

  // 6.5) D-116 P0-3：suggestedEdit 不得是「占位式假替换」（调换位置 / 删除 / 互换位置 …）
  // —— 这类文本是「指令式说明」不是「可回填原文的替换词」；编辑一键确认会把正文改坏（02 篇 c-001-465cee51 实例）。
  {
    const PLACEHOLDER_AUDIT_RE =
      /^(?:请)?(?:调换|互换|对调|移动|挪动|交换|颠倒|重排)(?:位置|次序|顺序|语序|段落)?$|^(?:请)?(?:删除|删去|删掉|去掉|划去)(?:此|该|本|这一)?(?:句|段|词|字|句号|标点)?$/
    const bad: string[] = []
    for (const c of comments) {
      const text = c.suggestedEdit?.text
      if (typeof text !== 'string') continue
      if (PLACEHOLDER_AUDIT_RE.test(text.trim())) bad.push(`${c.commentId}(${text})`)
    }
    push(
      'suggestedEdit-not-placeholder',
      bad.length === 0,
      bad.length ? `suggestedEdit.text 是占位式假替换 ${bad.length} 条（编辑确认会把正文改坏）：${listPreview(bad)}` : undefined,
    )
  }

  // 7) verdict 硬规则：存在未修 BLOCKER 时 verdict.level 不得为「可进入编校」
  const recomputed = computeVerdict(doc as Pick<ReviewDocument, 'comments'>)
  const unprocessed = comments.filter(c => {
    const es = c.editorState ?? 'open'
    return (es === 'open' || es === 'stale') && c.triage === 'error'
  })
  const unprocessedBlockers = unprocessed.filter(c => c.severity === 'BLOCKER').length
  {
    const level = doc?.verdict?.level
    const ok = !(unprocessedBlockers > 0 && level === '可进入编校')
    push(
      'verdict-hard-rule',
      ok,
      ok ? undefined : `存在未修 BLOCKER ${unprocessedBlockers} 条，但 verdict.level = 可进入编校`,
    )
  }

  // 8) verdict 与 computeVerdict(doc) 一致（level / confidence / basis 的 commentId 集合与顺序）
  {
    const issues: string[] = []
    const v = doc?.verdict
    if (!v) issues.push('doc.verdict 缺失')
    else {
      if (v.level !== recomputed.level) issues.push(`level 不一致（doc=${String(v.level)}，重算=${recomputed.level}）`)
      if (v.confidence !== recomputed.confidence) issues.push(`confidence 不一致（doc=${String(v.confidence)}，重算=${recomputed.confidence}）`)
      const expIds = recomputed.basis.map(b => b.commentId).join('|')
      const actIds = (Array.isArray(v.basis) ? v.basis : []).map(b => String(b?.commentId ?? '')).join('|')
      if (expIds !== actIds) issues.push(`basis 不一致（doc=${actIds || '（空）'}，重算=${expIds || '（空）'}）`)
    }
    push('verdict-consistent', issues.length === 0, issues.length ? issues.join('；') : undefined)
  }

  // 9) stats 与有效视图条目一致
  {
    const issues: string[] = []
    const st = doc?.stats as unknown as Record<string, unknown> | undefined
    if (!st) issues.push('doc.stats 缺失')
    else {
      const triExp: Record<string, number> = { error: 0, suspected: 0, hint: 0, risk: 0 }
      const sevExp: Record<string, number> = { BLOCKER: 0, CRITICAL: 0, MAJOR: 0, MINOR: 0, SUGGESTION: 0 }
      const polExp: Record<string, number> = { auto: 0, confirm: 0, advice: 0, risk: 0 }
      // r2 #7：用 Object.hasOwn 判枚举（`in` 会命中原型链上的 __proto__/constructor，`__proto__` 会被静默漏检）
      for (const c of comments) {
        if (Object.hasOwn(triExp, String(c.triage))) triExp[c.triage] += 1
        if (Object.hasOwn(sevExp, String(c.severity))) sevExp[c.severity] += 1
        if (Object.hasOwn(polExp, String(c.actionPolicy))) polExp[c.actionPolicy] += 1
      }
      // D-117（F-17）：stats 字段必须是真数字（旧实现 Number('33')===33 → 字符串数字也能过）；
      // 并且条目枚举（triage / severity / actionPolicy）必须是合法枚举值（非法值会让计数对不上却无人发现）。
      const isNumVal = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
      const cmpMap = (name: string, exp: Record<string, number>): void => {
        const got = (st[name] ?? {}) as Record<string, unknown>
        if (got === null || typeof got !== 'object' || Array.isArray(got)) { issues.push(`${name} 应为对象`); return }
        for (const k of Object.keys(exp)) {
          if (!isNumVal(got[k])) issues.push(`${name}.${k} 应为数字（实际 ${JSON.stringify(got[k])}）`)
          else if (got[k] !== exp[k]) issues.push(`${name}.${k} 应为 ${exp[k]} 实际 ${String(got[k])}`)
        }
      }
      if (!isNumVal(st.total)) issues.push(`stats.total 应为数字（实际 ${JSON.stringify(st.total)}）`)
      else if (st.total !== comments.length) issues.push(`stats.total 应为 ${comments.length} 实际 ${String(st.total)}`)
      for (const c of comments) {
        if (!Object.hasOwn(triExp, String(c.triage))) issues.push(`条目 ${String(c.commentId)} triage 非法：${String(c.triage)}`)
        if (!Object.hasOwn(sevExp, String(c.severity))) issues.push(`条目 ${String(c.commentId)} severity 非法：${String(c.severity)}`)
        if (!Object.hasOwn(polExp, String(c.actionPolicy))) issues.push(`条目 ${String(c.commentId)} actionPolicy 非法：${String(c.actionPolicy)}`)
      }
      cmpMap('byTriage', triExp)
      cmpMap('bySeverity', sevExp)
      cmpMap('byPolicy', polExp)
    }
    push('stats-consistent', issues.length === 0, issues.length ? listPreview(issues, 6) : undefined)
  }

  // ---- 报告级（仅当传了 reportMd）
  const reportMd = input.reportMd
  let reportCommentIds = 0
  let missingInReport = 0
  if (typeof reportMd !== 'string') {
    warnings.push('reportMd 未提供：跳过报告类检查（对齐 / 节齐全 / 禁语 / 内部枚举 / 披露）')
  } else {
    // 10) 报告里出现的每一个 commentId 都在 doc.comments（有效视图）
    const idsInReport = Array.from(new Set(Array.from(reportMd.matchAll(/`(c-[0-9A-Za-z_-]+)`/g)).map(m => m[1] as string)))
    reportCommentIds = idsInReport.length
    const known = new Set(comments.map(c => c.commentId))
    const unknownIds = idsInReport.filter(id => !known.has(id))
    push(
      'report-commentids-known',
      unknownIds.length === 0,
      unknownIds.length ? `报告出现有效视图里没有的 commentId ${unknownIds.length} 个：${listPreview(unknownIds)}` : undefined,
    )

    // 11) 每个条目（结论性 + 待核）在报告中有出现
    const missing = comments.map(c => c.commentId).filter(id => !reportMd.includes('`' + id + '`'))
    missingInReport = missing.length
    push(
      'report-all-comments-present',
      missing.length === 0,
      missing.length ? `报告缺少 ${missing.length} 个条目的引用：${listPreview(missing)}` : undefined,
    )

    // 12) 报告 12 节齐全（§1–§12 + §0 前置段 + §7A 加挂子节）
    const textAudit = auditReportText(reportMd)
    const missingSections = textAudit.sectionsMissing.map(no => `§${no}`)
    if (!/^## §0 /m.test(reportMd)) missingSections.unshift('§0')
    if (!/^### §7A /m.test(reportMd)) missingSections.push('§7A')
    push('report-sections', missingSections.length === 0, missingSections.length ? `报告缺节：${missingSections.join('、')}` : undefined)

    // 13) 报告禁语（FORBIDDEN_ASSERTIONS）0 次
    const forbiddenHits = findForbiddenAssertions(reportMd, FORBIDDEN_ASSERTIONS)
    push(
      'report-forbidden-assertions',
      forbiddenHits.length === 0,
      forbiddenHits.length ? `禁语 ${forbiddenHits.length} 处：${listPreview(Array.from(new Set(forbiddenHits.map(h => h.token))))}` : undefined,
    )

    // 14) 正文区（§12.9「内部审计字段（内部）」之前）内部枚举 0 次
    const internalAt = reportMd.indexOf('### 12.9 内部审计字段（内部）')
    const body = internalAt >= 0 ? reportMd.slice(0, internalAt) : reportMd
    const enumHits = findInternalEnums(body)
    push(
      'report-internal-enums',
      enumHits.length === 0,
      enumHits.length ? `正文出现内部枚举 ${enumHits.length} 处：${listPreview(Array.from(new Set(enumHits.map(h => h.token))))}` : undefined,
    )

    // 15) 披露项（未锚定 / 被否决 / 未完成 / 未覆盖 / 待核 / 未确认候选（长尾））
    push('disclosure-waitlist', reportMd.includes('待核清单'), reportMd.includes('待核清单') ? undefined : '报告未披露「待核清单」')
    push('disclosure-unanchored', reportMd.includes('未锚定'), reportMd.includes('未锚定') ? undefined : '报告未披露「未锚定」')
    {
      const channelsMissing = (input.unfinishedChannels ?? []).filter(ch => !reportMd.includes(String(ch)))
      const ok = reportMd.includes('未完成') && channelsMissing.length === 0
      push(
        'disclosure-unfinished',
        ok,
        ok ? undefined : (reportMd.includes('未完成') ? `未完成通道未逐项披露：${channelsMissing.join('、')}` : '报告未披露「未完成」'),
      )
    }
    push('disclosure-unconfirmed-longtail', reportMd.includes('未确认候选'), reportMd.includes('未确认候选') ? undefined : '报告未披露「未确认候选（长尾）」')
    push('disclosure-rejected', reportMd.includes('被否决'), reportMd.includes('被否决') ? undefined : '报告未披露「被否决」')
    {
      const ok = reportMd.includes('未覆盖') || reportMd.includes('未充分评审')
      push('disclosure-coverage', ok, ok ? undefined : '报告未披露「未覆盖 / 未充分评审」')
    }
    {
      const kws = ['任职链缺口', '职务声明未抽取', '基准日（asOf）', '时政资料基准日（dataAsOf）']
      const miss = kws.filter(k => !reportMd.includes(k))
      push('disclosure-degrade', miss.length === 0, miss.length ? `替代降级披露缺项：${miss.join('、')}` : undefined)
    }
    if (input.compliance) {
      // 合规披露：报告必须含合规小节；有 risk 项时必须出现「待核」；不得出现禁语（已由上方全面检查）。
      // rev-docedit #10：只在合规小节切片内检「待核」；全文检索会被 12.4「待核清单」字样
      // 恒真击穿（reportMd 总含「待核」→ 该断言近乎失效）。
      const secIdx = reportMd.indexOf('出版国标合规补丁')
      const hasSection = secIdx >= 0
      const secSlice = hasSection ? reportMd.slice(secIdx, secIdx + 6000) : ''
      const riskN = input.compliance.publishingRisks?.risks?.length ?? 0
      const riskDisclosed = riskN === 0 || secSlice.includes('待核')
      const ok = hasSection && riskDisclosed
      push(
        'disclosure-compliance',
        ok,
        ok ? undefined : (!hasSection ? '报告未披露「出版国标合规补丁」小节' : `合规待核 ${riskN} 项，但报告未出现「待核」披露`),
      )
    }
  }

  // ---- 可选产物 / 上下文检查
  if (typeof input.reportHtml === 'string') {
    const hits = findForbiddenAssertions(input.reportHtml, FORBIDDEN_ASSERTIONS)
    push('report-html-forbidden', hits.length === 0, hits.length ? `reportHtml 含禁语 ${hits.length} 处：${listPreview(Array.from(new Set(hits.map(h => h.token))))}` : undefined)
  } else if (input.reportMd !== undefined) {
    warnings.push('reportHtml 未提供：跳过 HTML 禁语检查')
  }

  if (input.mechanical) {
    const mu = input.mechanical
    const ok = mu.totalBlocks <= 0 ? true : mu.scannedBlocks === mu.totalBlocks
    push(
      'mechanical-coverage',
      ok,
      ok ? undefined : `机械层扫描块数 ${mu.scannedBlocks} ≠ 总块数 ${mu.totalBlocks}（应 100% 块扫描）`,
    )
  }

  if (input.coverage) {
    const s = input.coverage.summary
    if (s && typeof s.coveredRatio === 'number') {
      const ok = s.coveredRatio >= 0.99
      push('coverage-ratio', ok, ok ? undefined : `评审覆盖率 ${(s.coveredRatio * 100).toFixed(1)}% < 99%（覆盖目标未达）`)
    } else {
      warnings.push('coverage.summary 缺失：跳过覆盖率检查')
    }
  }

  // ---- v2.2 exhaustive（仅当传入 exhaustive 数据时追加 7 条；旧调用保持 21 项）
  if (input.exhaustive) {
    const ex = input.exhaustive as ExhaustiveAuditInput
    const readErr = typeof ex?.error === 'string' && ex.error.trim() ? ex.error.trim() : ''
    const err = (detail: string): string => (readErr ? `${readErr}：${detail}` : detail)
    const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)
    const nonNeg = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0

    // 1) exhaustive-no-hitcap：audit.calls.hardCap === null && hitCap === false（旧模式 hardCap 不受影响）
    const calls = ex?.calls
    const hitcapOk = !readErr && !!calls && calls.hardCap === null && calls.hitCap === false && nonNeg(calls.used)
    push(
      'exhaustive-no-hitcap',
      hitcapOk,
      hitcapOk ? undefined : err(`calls.hardCap=${String(calls?.hardCap)} hitCap=${String(calls?.hitCap)} used=${String(calls?.used)}（exhaustive 须 hardCap=null、hitCap=false、used 非负）`),
    )

    // 2) exhaustive-coverage：两轮；每轮 blocksWithCoverage === blocks 且 blocksWithPass4 === blocks；不检查 coveredBy>=2
    const coverageRaw = ex?.coverage
    const covList: ExhaustiveCoverageRound[] = Array.isArray(coverageRaw)
      ? coverageRaw
      : coverageRaw && Array.isArray((coverageRaw as { perRound?: unknown }).perRound)
        ? (coverageRaw as { perRound: ExhaustiveCoverageRound[] }).perRound
        : []
    const byRound = new Map<number, ExhaustiveCoverageRound>()
    for (const c of covList) {
      if (c && typeof c === 'object') {
        const r = num(c.round)
        if (r !== null) byRound.set(r, c)
      }
    }
    const round1 = byRound.get(1)
    const round2 = byRound.get(2)
    const roundsComplete = Array.isArray(covList) && covList.length === 2 && round1 !== undefined && round2 !== undefined
    const roundsDone = Array.isArray(ex?.roundsDone) ? ex.roundsDone : null
    const roundsFieldOk = ex?.rounds === 2 && (roundsDone === null || (roundsDone.includes(1) && roundsDone.includes(2)))
    const covAuditOk = ex?.coverageAuditOk !== false
    const covRoundOk = (p: ExhaustiveCoverageRound | undefined): boolean => {
      if (!p) return false
      return (
        nonNeg(p.blocks) && p.blocks > 0 &&
        nonNeg(p.blocksWithCoverage) && p.blocksWithCoverage === p.blocks &&
        nonNeg(p.blocksWithPass4) && p.blocksWithPass4 === p.blocks &&
        nonNeg(p.windows) && nonNeg(p.windowsFinished)
      )
    }
    const coverageOk = !readErr && roundsComplete && roundsFieldOk && covAuditOk && covRoundOk(round1) && covRoundOk(round2)
    push(
      'exhaustive-coverage',
      coverageOk,
      coverageOk
        ? undefined
        : err(`rounds=${String(ex?.rounds)} roundsDone=${JSON.stringify(roundsDone)} coverageAuditOk=${String(covAuditOk)}；逐轮覆盖=${JSON.stringify(covList)}`),
    )

    // 3) exhaustive-all-channels-finished：每轮 channelsFinished===9 且 unfinishedChannels=[]（逐轮）
    const topUnfinishedChannels = Array.isArray(ex?.unfinishedChannels) ? ex.unfinishedChannels : []
    const chRoundOk = (p: ExhaustiveCoverageRound | undefined): boolean =>
      !!p && p.channelsFinished === 9 && !(Array.isArray(p.unfinishedChannels) && p.unfinishedChannels.length > 0)
    const channelsOk = !readErr && roundsComplete && chRoundOk(round1) && chRoundOk(round2) && topUnfinishedChannels.length === 0
    push(
      'exhaustive-all-channels-finished',
      channelsOk,
      channelsOk
        ? undefined
        : err(`channelsFinished=${covList.map((p) => `r${String(p?.round)}:${String(p?.channelsFinished)}`).join(';')}；unfinishedChannels=${JSON.stringify(topUnfinishedChannels)}`),
    )

    // 4) exhaustive-all-windows-finished：每轮 windowsFinished === windows（并核对 audit.json 的 unfinishedWindows）
    const topUnfinishedWindows = Array.isArray(ex?.unfinishedWindows) ? ex.unfinishedWindows : []
    const winRoundOk = (p: ExhaustiveCoverageRound | undefined): boolean =>
      !!p && nonNeg(p.windows) && nonNeg(p.windowsFinished) && p.windowsFinished === p.windows &&
      !(Array.isArray(p.unfinishedWindows) && p.unfinishedWindows.length > 0)
    const windowsOk = !readErr && roundsComplete && winRoundOk(round1) && winRoundOk(round2) && topUnfinishedWindows.length === 0
    push(
      'exhaustive-all-windows-finished',
      windowsOk,
      windowsOk
        ? undefined
        : err(`windowsFinished=${covList.map((p) => `r${String(p?.round)}:${String(p?.windowsFinished)}/${String(p?.windows)}`).join(';')}；unfinishedWindows=${JSON.stringify(topUnfinishedWindows)}`),
    )

    // 5) exhaustive-candidates-retained：rawTotal===dispositionsTotal；kept+rejected+merged+unanchored+unknown===raw；
    //    每轮保留（rounds 提供时）；mergedFrom 可追溯（merged>0 时）
    const c = ((ex?.candidates ?? ex?.candidate) as ExhaustiveCandidates | undefined) as ExhaustiveCandidates | undefined
    const raw = c ? num(c.raw) : null
    const kept = c ? num(c.kept) : null
    const rejected = c ? num(c.rejected) : null
    const merged = c ? num(c.merged) : null
    const unanchored = c ? num(c.unanchored) : null
    const unknownN = c ? num(c.unknown) : null
    const dispoTotal = num(ex?.dispositionsTotal)
    const cFieldsOk = raw !== null && kept !== null && rejected !== null && merged !== null && unanchored !== null && unknownN !== null &&
      [raw, kept, rejected, merged, unanchored, unknownN].every((v) => (v as number) >= 0)
    const sumOk = cFieldsOk && raw === (kept as number) + (rejected as number) + (merged as number) + (unanchored as number) + (unknownN as number)
    const dispoOk = dispoTotal !== null && dispoTotal >= 0 && raw !== null && raw === dispoTotal
    let candRoundsOk = true
    let candRoundsDetail = ''
    if (c && Array.isArray(c.rounds)) {
      const cr = c.rounds
      const r1 = cr.find((x) => x && x.round === 1)
      const r2 = cr.find((x) => x && x.round === 2)
      if (cr.length !== 2 || !r1 || !r2) {
        candRoundsOk = false
        candRoundsDetail = `候选 rounds 须恰含 1/2 两轮：${JSON.stringify(cr.map((x) => x?.round))}`
      } else {
        const rawSum = (num(r1.raw) ?? -1) + (num(r2.raw) ?? -1)
        const keptSum = (num(r1.kept) ?? -1) + (num(r2.kept) ?? -1)
        const eachOk = [r1, r2].every((x) => nonNeg(x.raw) && nonNeg(x.kept) && x.kept <= x.raw)
        const sumToRaw = raw !== null && rawSum === raw
        const keptSumOk = merged === 0 ? keptSum === kept : true
        if (!eachOk || !sumToRaw || !keptSumOk) {
          candRoundsOk = false
          candRoundsDetail = `逐轮候选账：${JSON.stringify(cr)}（需每轮 raw>=kept>=0，且 raw 合计=raw）`
        }
      }
    }
    // mergedFrom 可追溯：输入携带 mergedFrom 时须长度 >= merged 且项非空；未携带（plan §6.2 形状不含该字段）不误判
    const mergedFromOk =
      merged === null || merged <= 0 || c?.mergedFrom === undefined ||
      (Array.isArray(c.mergedFrom) && c.mergedFrom.length >= merged && c.mergedFrom.every((x) => (typeof x === 'string' ? x.trim().length > 0 : !!x && typeof x === 'object')))
    const candidatesOk = !readErr && cFieldsOk && sumOk && dispoOk && candRoundsOk && mergedFromOk
    push(
      'exhaustive-candidates-retained',
      candidatesOk,
      candidatesOk
        ? undefined
        : err(
            `raw=${String(raw)} dispositionsTotal=${String(dispoTotal)} kept=${String(kept)} rejected=${String(rejected)} merged=${String(merged)} unanchored=${String(unanchored)} unknown=${String(unknownN)}；` +
            `${candRoundsDetail ? `${candRoundsDetail}；` : ''}${mergedFromOk ? '' : 'mergedFrom 不可追溯；'}`,
          ),
    )

    // 6) exhaustive-unknowns-disclosed：每个 unknown 有 disclosed 记录；unknowns=0 也须有显式记录；
    //    disclosed>0 的每条记录须带 scope/round（对应 unknowns.jsonl 的 scope/round）
    const unknownsRaw = ex?.unknowns
    const unknownCount = Math.max(num(c?.unknown) ?? 0, num(ex?.unknown) ?? 0)
    let unknownOk = false
    let unknownDetail = ''
    if (typeof unknownsRaw === 'number') {
      const n = num(unknownsRaw)
      unknownOk = n !== null && n >= 0 && n >= unknownCount
      if (!unknownOk) unknownDetail = `unknowns=${String(unknownsRaw)} unknown=${unknownCount}`
    } else if (Array.isArray(unknownsRaw)) {
      const recs = unknownsRaw.map((r) => (r && typeof r === 'object' ? (r as unknown as Record<string, unknown>) : null))
      const disclosed = recs.reduce((acc, r) => acc + (r ? (num(r.disclosed) ?? -1) : -1), 0)
      const allValid = recs.every((r) => r !== null && num(r.disclosed) !== null && (num(r.disclosed) as number) >= 0)
      const positiveDisclosed = recs.filter((r) => r !== null && (num(r.disclosed) ?? 0) > 0)
      const scopeOk = positiveDisclosed.every((r) => isNonEmptyString(r!.scope) && typeof r!.round === 'number' && Number.isFinite(r!.round as number))
      if (unknownCount === 0) {
        unknownOk = allValid && unknownsRaw.length > 0
        if (!unknownOk) unknownDetail = 'unknown=0 但仍须有显式披露记录（如 [{disclosed:0}]）'
      } else {
        unknownOk = allValid && disclosed >= unknownCount && scopeOk
        if (!unknownOk) unknownDetail = `unknown=${unknownCount} disclosed=${String(disclosed)} scopeOk=${String(scopeOk)}（每个 unknown 须有 scope/round 披露）`
      }
    } else {
      unknownDetail = `unknowns 缺失（unknown=${unknownCount}）`
    }
    push('exhaustive-unknowns-disclosed', !readErr && unknownOk, unknownOk ? undefined : err(unknownDetail))

    // 7) exhaustive-no-silent-truncation：anyOverflow=false；展示截断有全量截断文件；报告无未展开/不可控截断
    const ctx = ex?.context
    const ctxOk = !!ctx && ctx.anyOverflow === false && nonNeg(ctx.chunks) && nonNeg(ctx.contextWindow)
    const trs = ex?.truncations
    const filesComplete = ex?.files?.exhaustive === true
    const trTraceable = (t: unknown): boolean => {
      if (typeof t === 'string') return filesComplete || /\.(?:jsonl?|md|txt|csv)$/i.test(t.trim())
      const rec = asRecord(t)
      if (!rec) return false
      // 显式宣告全量文件不存在时，即使 files.exhaustive=true 也判失败
      if (rec.fullFileExists === false) return false
      if (filesComplete) return true
      const full = rec.fullFile ?? rec.fullFilePath ?? rec.file ?? rec.path
      if (isNonEmptyString(full)) return true
      return rec.fullFileExists === true
    }
    const trsOk = Array.isArray(trs) && trs.every(trTraceable)
    // 报告里未截断对应的「不显示 / 仅显示前 N 条」类展示截断：报告可有可追溯的“前 N 条（另见全量）”，
    // 但出现不可控的 / 不显示 的表述即失败。
    const reportTruncation =
      typeof reportMd === 'string' &&
      /(?:不显示|不再显示|仅显示前|只显示前|仅列前|只列前|仅展示前|只展示前|前\s*\d+\s*条[^。\n]{0,12}(?:不显示|未显示|略去|不再列出))/.test(reportMd)
    const truncOk = !readErr && ctxOk && trsOk && !reportTruncation
    push(
      'exhaustive-no-silent-truncation',
      truncOk,
      truncOk
        ? undefined
        : err(
            `${ctxOk ? '' : `context.anyOverflow=${String(ctx?.anyOverflow)} chunks=${String(ctx?.chunks)} contextWindow=${String(ctx?.contextWindow)}；`}` +
            `${Array.isArray(trs) ? (trsOk ? '' : 'truncations 缺少全量截断文件；') : 'truncations 缺失；'}` +
            `${reportTruncation ? '报告含不可控截断表述（不显示 / 仅显示前 N 条）；' : ''}`,
          ),
    )
  }

  // ---- summary
  const summary: Record<string, number> = {
    comments: comments.length,
    kbEntries: kbCount,
    unprocessedErrors: unprocessed.length,
    unprocessedBlockers,
    reportCommentIds,
    missingInReport,
    unfinishedChannels: (input.unfinishedChannels ?? []).length,
    unanchored: Array.isArray(input.unanchored) ? input.unanchored.length : Number(input.unanchored ?? 0) || 0,
    rejected: Array.isArray(input.rejected) ? input.rejected.length : Number(input.rejected ?? 0) || 0,
  }

  const reviewResult = makeResult(checks, warnings, summary)
  if (input.compliance) reviewResult.compliance = complianceAuditDisclosure(input.compliance)
  return reviewResult
}

// ---------------------------------------------------------------- auditFix

export interface AuditFixInput {
  effective: EffectiveDocument
  /** changes.jsonl 记录（读入后的对象数组） */
  changes?: readonly unknown[]
  /** skipped.jsonl 记录 */
  skipped?: readonly unknown[]
  /** unconfirmed-list.md 文本 */
  unconfirmedListMd?: string
  /** 传入 BookMap → 对有效视图条目做 verifyLocation 锚点校验（可选） */
  bm?: BookMap
}

export type AuditFixArtifacts = Omit<AuditFixInput, 'effective'>

export function auditFix(input: AuditFixInput): AuditResult
export function auditFix(effective: EffectiveDocument, artifacts?: AuditFixArtifacts): AuditResult
export function auditFix(a: AuditFixInput | EffectiveDocument, b?: AuditFixArtifacts): AuditResult {
  let input: AuditFixInput
  if (a && typeof a === 'object' && 'effective' in (a as object) && (a as AuditFixInput).effective) {
    input = a as AuditFixInput
  } else {
    input = { ...(b ?? {}), effective: a as EffectiveDocument }
  }
  return runAuditFix(input)
}

/** 确认后定级表默认值（§7.1；不含长尾候选 / hint 合理引用行——它们单独判）。 */
function confirmTableBase(c: ReviewComment): Severity {
  const packId = c.basis?.pack?.packId
  if (c.origin === 'rule_k' || packId) {
    if (packId === 'M-K1') return c.ruleTag === 'era_mismatch' || c.ruleTag === 'place_admin_error' ? 'BLOCKER' : 'MAJOR'
    if (packId === 'M-K2' || packId === 'M-K3') return 'BLOCKER'
    if (packId === 'M-K2N') return 'CRITICAL'
    return 'MAJOR'
  }
  if (c.actionPolicy === 'confirm') {
    if (c.ruleTag === 'gbt7714_hard') return 'BLOCKER'
    return 'MAJOR'
  }
  return c.severity
}

function runAuditFix(input: AuditFixInput): AuditResult {
  const checks: AuditCheck[] = []
  const warnings: string[] = []
  const push = (id: string, ok: boolean, detail?: string): void => {
    const c: AuditCheck = { id, ok }
    if (detail) c.detail = detail
    checks.push(c)
  }

  const doc = input.effective as EffectiveDocument | undefined
  const comments: ReviewComment[] = Array.isArray(doc?.comments) ? doc!.comments : []
  const byId = new Map<string, ReviewComment>(comments.map(c => [c.commentId, c]))

  const changeRecs: Record<string, unknown>[] = []
  for (const raw of input.changes ?? []) {
    const rec = asRecord(raw)
    if (rec) changeRecs.push(rec)
    else warnings.push('changes.jsonl 含非对象记录（已忽略）')
  }
  const skipRecs: Record<string, unknown>[] = []
  for (const raw of input.skipped ?? []) {
    const rec = asRecord(raw)
    if (rec) skipRecs.push(rec)
    else warnings.push('skipped.jsonl 含非对象记录（已忽略）')
  }
  const changesProvided = input.changes !== undefined
  const skippedProvided = input.skipped !== undefined
  if (!changesProvided) warnings.push('changes 未提供：跳过 changes 相关检查')
  if (!skippedProvided) warnings.push('skipped 未提供：跳过 skipped / unconfirmed-list 一致性检查')

  // 1) commentId 唯一
  {
    const seen = new Set<string>()
    const dups: string[] = []
    for (const c of comments) {
      if (seen.has(c.commentId)) dups.push(c.commentId)
      seen.add(c.commentId)
    }
    push('commentid-unique', dups.length === 0, dups.length ? `重复 commentId：${listPreview(dups)}` : undefined)
  }

  // 2) 已确认 B 类（confirmState=confirmed）triage / severity 符合 §7.1 定级表或合法 severityOverride
  let confirmedCount = 0
  {
    const bad: string[] = []
    for (const c of comments) {
      if (c.actionPolicy !== 'confirm' || c.confirmState !== 'confirmed') continue
      confirmedCount += 1
      // triage：确认后应为 error（§7.1 / §7.2：含 llm 字段题录确认后亦取 error；GB/T 7714 硬偏差取 error / BLOCKER）
      if (c.triage !== 'error') {
        bad.push(`${c.commentId}（已确认但 triage=${String(c.triage)}，应为 error）`)
      }
      // severity
      if (isHintLegitQuote(c)) {
        if (c.severity !== 'MINOR') bad.push(`${c.commentId}（hint 合理引用行确认后应为 MINOR，实际 ${String(c.severity)}）`)
        if (c.severityOverride != null) bad.push(`${c.commentId}（hint 合理引用行禁止调级）`)
        continue
      }
      if (isLongtailCandidate(c)) {
        if (c.severity !== 'MINOR' && c.severity !== 'MAJOR') {
          bad.push(`${c.commentId}（长尾候选确认后不得为 ${String(c.severity)}，只允许 MINOR / MAJOR）`)
        }
        if (c.severityOverride != null) {
          if (c.severityOverride !== 'MINOR' && c.severityOverride !== 'MAJOR') bad.push(`${c.commentId}（长尾候选 severityOverride=${String(c.severityOverride)} 非法）`)
          if (c.severity !== c.severityOverride) bad.push(`${c.commentId}（severity=${String(c.severity)} ≠ severityOverride=${String(c.severityOverride)}）`)
        }
        continue
      }
      const base = confirmTableBase(c)
      if (c.severityOverride == null) {
        if (c.severity !== base) bad.push(`${c.commentId}（确认后 severity=${String(c.severity)}，定级表应为 ${base}）`)
      } else {
        if (c.severity !== c.severityOverride) bad.push(`${c.commentId}（severity=${String(c.severity)} ≠ severityOverride=${String(c.severityOverride)}）`)
        const d = Math.abs(severityRank(c.severityOverride) - severityRank(base))
        if (d > 1) bad.push(`${c.commentId}（severityOverride=${String(c.severityOverride)} 相对定级表 ${base} 跨 ${d} 级）`)
      }
    }
    push(
      'confirmed-b-grading',
      bad.length === 0,
      bad.length ? `已确认 B 类定级不符 ${bad.length} 条：${listPreview(bad)}` : undefined,
    )
  }

  // 3) severityOverride 合法（仅已确认可调；±1 级；hint 行禁调；长尾仅 MINOR↔MAJOR；须附 reason）
  {
    const bad: string[] = []
    for (const c of comments) {
      const ov = c.severityOverride
      if (ov == null) continue
      const confirmed = c.editorState === 'adopted' || c.confirmState === 'confirmed'
      if (!confirmed) bad.push(`${c.commentId}（未确认即调级）`)
      if (c.actionPolicy === 'auto') bad.push(`${c.commentId}（A 类不适用 severityOverride）`)
      if (isHintLegitQuote(c)) bad.push(`${c.commentId}（初始 hint 行禁调级）`)
      if (!(SEVERITIES as readonly string[]).includes(String(ov))) bad.push(`${c.commentId}（severityOverride 非法值 ${String(ov)}）`)
      if (isLongtailCandidate(c)) {
        if (ov !== 'MINOR' && ov !== 'MAJOR') bad.push(`${c.commentId}（长尾候选仅允许 MINOR ↔ MAJOR）`)
      } else if (!isHintLegitQuote(c) && c.actionPolicy !== 'auto') {
        const base = confirmTableBase(c)
        const d = Math.abs(severityRank(ov) - severityRank(base))
        if (d > 1) bad.push(`${c.commentId}（severityOverride 相对定级表 ${base} 跨 ${d} 级）`)
      }
      if (c.severity !== ov) bad.push(`${c.commentId}（severity 未取 severityOverride）`)
      if (!isNonEmptyString(c.severityOverrideReason)) bad.push(`${c.commentId}（severityOverride 缺 reason）`)
    }
    push('severity-override-legal', bad.length === 0, bad.length ? `severityOverride 非法 ${bad.length} 条：${listPreview(bad)}` : undefined)
  }

  // 4) PROOF_BOOK 长尾候选一律不得 BLOCKER / CRITICAL（已确认 / 未确认均适用）
  {
    const bad: string[] = []
    for (const c of comments) {
      if (!isLongtailCandidate(c)) continue
      if (c.severity === 'BLOCKER' || c.severity === 'CRITICAL') bad.push(`${c.commentId}（${c.severity}）`)
      if (c.severityOverride != null && c.severityOverride !== 'MINOR' && c.severityOverride !== 'MAJOR') {
        bad.push(`${c.commentId}（override=${String(c.severityOverride)}）`)
      }
    }
    push('longtail-no-blocker', bad.length === 0, bad.length ? `长尾候选越级 ${bad.length} 条：${listPreview(bad)}` : undefined)
  }

  // 5) 未确认（confirmState !== confirmed）的 confirm 条目：triage != error，severity 不得 BLOCKER / CRITICAL
  {
    const bad: string[] = []
    for (const c of comments) {
      if (c.actionPolicy !== 'confirm' || c.confirmState === 'confirmed') continue
      const sevOk = (SEVERITIES as readonly string[]).includes(String(c.severity)) && severityRank(c.severity) >= severityRank('MAJOR')
      if (c.triage === 'error' || !sevOk) bad.push(`${c.commentId}(triage=${String(c.triage)},severity=${String(c.severity)})`)
    }
    push('unconfirmed-not-error', bad.length === 0, bad.length ? `未确认 confirm 条目越权 ${bad.length} 条：${listPreview(bad)}` : undefined)
  }

  // ---- changes / skipped 相关
  const isHumanRecord = (rec: Record<string, unknown>): boolean =>
    rec.source === 'human' || rec.channel === 'human' || rec.policy === 'manual'

  if (changesProvided) {
    // 6) changes 引用的 commentId 必须存在于有效视图
    {
      const bad: string[] = []
      for (const rec of changeRecs) {
        const cid = strOf(rec.commentId)
        if (!cid) continue // 空白处自由编辑（无 commentId）允许
        if (!byId.has(cid)) bad.push(cid)
      }
      push('changes-comment-known', bad.length === 0, bad.length ? `changes 引用未知 commentId ${bad.length} 个：${listPreview(bad)}` : undefined)
    }

    // 7) 系统替换通道（channel confirm / auto）：B 类须 confirmed；auto 只许 A 类
    {
      const bad: string[] = []
      for (const rec of changeRecs) {
        if (isHumanRecord(rec)) continue
        const channel = strOf(rec.channel)
        const cid = strOf(rec.commentId)
        if (channel !== 'confirm' && channel !== 'auto') {
          if (channel) warnings.push(`changes 记录 channel 未知：${channel}（${cid || rec.changeId || '?'}）`)
          continue
        }
        if (!cid) continue
        const c = byId.get(cid)
        if (!c) continue // 已由 changes-comment-known 报
        if (channel === 'auto') {
          if (c.actionPolicy !== 'auto') bad.push(`${cid}（channel=auto 但 actionPolicy=${c.actionPolicy}）`)
          continue
        }
        // channel === 'confirm'
        if (c.actionPolicy === 'confirm') {
          if (c.confirmState !== 'confirmed') bad.push(`${cid}（channel=confirm 但 confirmState=${String(c.confirmState)}）`)
        } else if (c.actionPolicy !== 'auto') {
          bad.push(`${cid}（channel=confirm 但 actionPolicy=${c.actionPolicy}，C/risk 不入系统替换）`)
        }
      }
      push(
        'changes-channel-confirm-state',
        bad.length === 0,
        bad.length ? `changes 系统替换通道越权 ${bad.length} 条：${listPreview(bad)}` : undefined,
      )
    }

    // 8) 人工手改记录（source: human / channel: human / policy: manual）不得被标为已确认
    {
      const bad: string[] = []
      for (const rec of changeRecs) {
        if (!isHumanRecord(rec)) continue
        const cid = strOf(rec.commentId) || strOf(rec.changeId) || '?'
        if (rec.channel === 'confirm' || rec.channel === 'auto') bad.push(`${cid}（human 记录 channel=${String(rec.channel)}）`)
        if (rec.confirmState === 'confirmed') bad.push(`${cid}（human 记录 confirmState=confirmed）`)
        if (isNonEmptyString(rec.confirmedBy)) bad.push(`${cid}（human 记录带 confirmedBy=${String(rec.confirmedBy)}）`)
      }
      push(
        'changes-human-not-confirmed',
        bad.length === 0,
        bad.length ? `人工手改记录被标为已确认 ${bad.length} 条：${listPreview(bad)}` : undefined,
      )
    }
  }

  if (skippedProvided) {
    // 9) skipped 记录结构：commentId 必填；reason 非空（应为 unconfirmed）
    {
      const bad: string[] = []
      for (const rec of skipRecs) {
        if (!isNonEmptyString(rec.commentId)) bad.push('（缺 commentId）')
        else if (!isNonEmptyString(rec.reason)) bad.push(`${String(rec.commentId)}（缺 reason）`)
        else if (rec.reason !== 'unconfirmed') warnings.push(`skipped 记录 reason=${String(rec.reason)}（预期 unconfirmed）：${String(rec.commentId)}`)
      }
      push('skipped-records', bad.length === 0, bad.length ? `skipped 记录不完整 ${bad.length} 条：${listPreview(bad)}` : undefined)
    }

    // 10) skipped.jsonl 与 unconfirmed-list.md 一致（skipped 里的 commentId 都出现在 md）
    if (typeof input.unconfirmedListMd === 'string') {
      const md = input.unconfirmedListMd
      const missing = skipRecs
        .map(r => strOf(r.commentId))
        .filter(id => id && !md.includes(id))
      push(
        'skipped-md-consistency',
        missing.length === 0,
        missing.length ? `unconfirmed-list.md 缺少 ${missing.length} 个 skipped 条目：${listPreview(missing)}` : undefined,
      )
    } else {
      warnings.push('unconfirmedListMd 未提供：跳过 skipped ↔ unconfirmed-list.md 一致性检查')
    }

    // 11) 保真统计不含 skipped：skipped 的 commentId 不得同时出现在 changes；changes 不得带 skipped 标记
    if (changesProvided) {
      const skipIds = new Set(skipRecs.map(r => strOf(r.commentId)).filter(Boolean))
      const overlap: string[] = []
      for (const rec of changeRecs) {
        // rev-docedit #4：human 通道手改与 skipped 里同 commentId 的未确认条目**允许共存**
        // （export-edits 恒 includeHumanEdits=true；fidelity.ts:56-63 已明确豁免 human）。
        // 旧版不豁免 → 每次 CLI export-edits 必 FAIL `fidelity-excludes-skipped`。
        if (isHumanRecord(rec) || rec.channel === 'human') continue
        const cid = strOf(rec.commentId)
        if (cid && skipIds.has(cid)) overlap.push(cid)
        if (rec.skipped === true) overlap.push(`${strOf(rec.commentId) || strOf(rec.changeId) || '?'}(skipped 标记)`)
      }
      push(
        'fidelity-excludes-skipped',
        overlap.length === 0,
        overlap.length ? `skipped 条目混入 changes / 保真统计：${listPreview(overlap)}` : undefined,
      )
    }
  }

  // 12) 可选：BookMap 锚点校验
  if (input.bm) {
    const bad = anchorProblems(comments, input.bm)
    push('anchor-ok', bad.length === 0, bad.length ? `有效视图锚点校验失败 ${bad.length} 条：${listPreview(bad)}` : undefined)
  }

  const summary: Record<string, number> = {
    comments: comments.length,
    confirmed: confirmedCount,
    changes: changeRecs.length,
    skipped: skipRecs.length,
    humanChanges: changeRecs.filter(isHumanRecord).length,
    systemChanges: changeRecs.filter(r => !isHumanRecord(r)).length,
  }
  return makeResult(checks, warnings, summary)
}
