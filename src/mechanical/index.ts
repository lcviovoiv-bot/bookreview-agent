/**
 * src/mechanical/index.ts —— 机械层（S3 确定性编校）统一入口：runMechanical(bm, opts): MechResult（B2-02）。
 *
 * 口径（docs/CONTRACTS.md §3、docs/WBS.md B2-02、方案 v1.7 §6 S3）：
 *  - 0 次模型调用；只读 BookMap；同输入两次调用结果逐字段相同（确定性）。
 *  - 逐块跑 16 条 R-* 文本规则（RULES；跳过 excluded 块：引文 / 古籍 / 代码 / 文本框 / 域代码 / 修订区），
 *    再把 RuleHit 转成 MechFinding：
 *      · triage / severity / ruleTag 取 RuleHit 自带值，缺省回退 RULE_DEFAULTS（R-LEXICON-BANNED → hint / MINOR /
 *        ruleTag 'banned_word_legit_quote'；其余确定性体例命中 → error / MINOR）；
 *      · actionPolicy 不进 MechFinding（types.ts 冻结，无此字段）——按 §7.2 矩阵由裁决层按 origin='rule' 定 auto。
 *  - 再跑 5 个机械检查器：numbering（C-NUMBERING / C-CROSSREF）、arithmetic（C-ARITHMETIC，BLOCKER）、
 *    duplicate（C-DUPLICATE，suspected）、refs（C-REF-CITE / UNCITED / DUP / FORMAT / SELF + CitationAudit）、
 *    crosschapter（C-CROSSCHAPTER，读 opts.ledger）。
 *  - **单个检查器抛错不中断**：异常记入 errors: {checkerId, message}[]，其它检查器照常运行；
 *    调用方把 errors 写 mechanical-errors.json 并在首页披露「未完成」。
 *  - 返回 { findings, citationAudit, coverage, errors }（MechResult）。
 *  - 覆盖账本：runMechanicalCoverage(bm, findings, errors) → scannedBlocks === totalBlocks（100% 块扫描）。
 */
import type { BookMap } from '../contracts.ts'
import type {
  CitationAudit,
  MechError,
  MechFinding,
  MechResult,
  MechRunOptions,
  RefEntry,
  RuleHit,
  Severity,
  TextRule,
} from './types.ts'
import { RULES, RULE_DEFAULTS } from './rules/index.ts'
import { errMsg } from '../util/errors.ts'
import { scannableBlocks } from './checkers/common.ts'
import { checkNumberingAll } from './checkers/numbering.ts'
import { checkArithmetic } from './checkers/arithmetic.ts'
import { checkDuplicate } from './checkers/duplicate.ts'
import { runRefsAudit } from './checkers/refs.ts'
import type { RefAuditOptions, RefAuditResult } from './checkers/refs.ts'
import { checkCrossChapter } from './checkers/crosschapter.ts'
import { checkAcademicIntegrity } from './checkers/academic.ts'
import { checkAcademicManuscript } from './checkers/academic-manuscript.ts'
import { checkFormulaFormat } from './checkers/formula.ts'
import { runMechanicalCoverage } from './coverage-mech.ts'
import { loadLearnedRules } from '../store/learned.ts'

/** 机械层检查器 id（checkerId 冻结；与 MechError.checkerId 同表）。 */
export const MECHANICAL_CHECKER_IDS = ['rules', 'numbering', 'arithmetic', 'duplicate', 'refs', 'crosschapter', 'academic'] as const
export type MechanicalCheckerId = (typeof MECHANICAL_CHECKER_IDS)[number]

/** 测试注入点（可选；生产调用不传）。 */
export interface MechanicalOverrides {
  numbering?: (bm: BookMap) => MechFinding[]
  arithmetic?: (bm: BookMap) => MechFinding[]
  duplicate?: (bm: BookMap) => MechFinding[]
  crosschapter?: (bm: BookMap) => MechFinding[]
  academic?: (bm: BookMap) => MechFinding[]
  refs?: (bm: BookMap, opts: RefAuditOptions) => RefAuditResult
}

/** runMechanical 的可选参数（在 types.MechRunOptions 之上只增可选字段）。 */
export interface RunMechanicalOptions extends MechRunOptions {
  /** 本书作者名（自引判定用；不给则按「同一第一作者占比」） */
  authorNames?: string[]
  /** 跨章不一致的默认 severity（'MAJOR' | 'CRITICAL'；默认 'MAJOR'） */
  crossChapterSeverity?: Severity
  /** 自定义规则集（缺省 RULES；测试用） */
  rules?: TextRule[]
  /** 检查器注入（缺省用内置实现；测试「单检查器抛错不中断」用） */
  overrides?: MechanicalOverrides
  /** 自进化经验库目录（缺省读取本机 state/learned/；目录为空时零开销） */
  learnedStateDir?: string
}

/** 空引文审计（refs 检查器抛错时的兜底）。 */
export function emptyCitationAudit(): CitationAudit {
  return { entries: [], citedIds: [], missingRefs: [], uncited: [], duplicates: [], selfCitationRatio: 0, selfCitationFlag: false }
}

/** RuleHit → MechFinding（键序固定；actionPolicy / editorState 留给裁决层）。 */
export function ruleHitToFinding(blockId: string, hit: RuleHit): MechFinding {
  const d = RULE_DEFAULTS[hit.ruleId]
  const f: MechFinding = {
    checkerId: 'rules',
    ruleId: hit.ruleId,
    blockId,
    charStart: hit.charStart,
    charEnd: hit.charEnd,
    old: hit.old,
    newText: hit.newText,
    message: hit.message,
    category: hit.category,
    severity: hit.severity ?? d?.severity ?? 'MINOR',
    triage: hit.triage ?? d?.triage ?? 'error',
    confidence: hit.confidence ?? 'certain',
  }
  const ruleTag = hit.ruleTag ?? d?.ruleTag
  if (ruleTag !== undefined) f.ruleTag = ruleTag
  if (hit.basisRef !== undefined) f.basisRef = hit.basisRef
  if (hit.detail !== undefined) f.detail = hit.detail
  return f
}

/** 逐块跑 RULES（跳过 excluded / 空块），单条规则抛错只记 errors 不中断其它规则。 */
export function scanRules(bm: BookMap, rules: TextRule[], errors: MechError[] = []): MechFinding[] {
  const out: MechFinding[] = []
  const blocks = scannableBlocks(bm)
  for (const rule of rules) {
    try {
      for (const b of blocks) {
        const hits = rule.scan(b.text)
        if (!Array.isArray(hits)) continue
        for (const h of hits) {
          if (!h || typeof h !== 'object') continue
          if (!Number.isInteger(h.charStart) || !Number.isInteger(h.charEnd)) continue
          if (h.charStart < 0 || h.charEnd > b.text.length || h.charEnd <= h.charStart) continue
          if (b.text.slice(h.charStart, h.charEnd) !== h.old) continue // 不变量防御：old 必须 === slice
          out.push(ruleHitToFinding(b.blockId, h))
        }
      }
    } catch (e) {
      errors.push({ checkerId: 'rules', message: `${rule.ruleId}: ${errMsg(e)}` })
    }
  }
  return out
}

function blockOrderMap(bm: BookMap): Map<string, number> {
  const m = new Map<string, number>()
  const all = Array.isArray(bm?.blocks) ? bm.blocks : []
  for (let i = 0; i < all.length; i++) {
    const b = all[i]!
    if (b && typeof b.blockId === 'string' && !m.has(b.blockId)) m.set(b.blockId, i)
  }
  return m
}

/** 公式格式纠偏重叠去重：同一块内 `C-FORMAT-DELIM`（整段括注）与 `C-FORMAT-OP`（段内单个运算符）
 *  会重叠；保留覆盖面最大的定界符建议，避免两处 auto 替换互相打架 / 二次替换错位。纯确定性。 */
function dedupeFormulaOverlaps(bm: BookMap, findings: MechFinding[]): MechFinding[] {
  const delim = findings.filter(f => f.checkerId === 'formula' && f.ruleId === 'C-FORMAT-DELIM')
  if (delim.length === 0) return findings
  const out: MechFinding[] = []
  for (const f of findings) {
    if (f.checkerId === 'formula' && f.ruleId === 'C-FORMAT-OP' &&
        delim.some(d => d.blockId === f.blockId && d.charStart <= f.charStart && d.charEnd >= f.charEnd)) continue
    out.push(f)
  }
  return out
}

/** 去重 + 排序（确定性）：按块序 → charStart → charEnd → checkerId → ruleId。 */
export function finalizeFindings(bm: BookMap, findings: MechFinding[]): MechFinding[] {
  const order = blockOrderMap(bm)
  const blocks = new Map<string, { text: string }>()
  for (const b of Array.isArray(bm?.blocks) ? bm.blocks : []) if (b && typeof b.blockId === 'string' && !blocks.has(b.blockId)) blocks.set(b.blockId, b)
  const seen = new Set<string>()
  const kept: MechFinding[] = []
  for (const f of findings) {
    if (!f || typeof f.blockId !== 'string') continue
    const b = blocks.get(f.blockId)
    if (!b) continue
    if (!Number.isInteger(f.charStart) || !Number.isInteger(f.charEnd) || f.charStart < 0 || f.charEnd > b.text.length || f.charEnd <= f.charStart) continue
    if (b.text.slice(f.charStart, f.charEnd) !== f.old) continue
    const key = `${f.checkerId}\u0000${f.ruleId ?? ''}\u0000${f.blockId}\u0000${f.charStart}\u0000${f.charEnd}\u0000${f.ruleTag ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    kept.push(f)
  }
  const idx = (id: string) => order.get(id) ?? Number.MAX_SAFE_INTEGER
  kept.sort(
    (x, y) =>
      idx(x.blockId) - idx(y.blockId) ||
      x.charStart - y.charStart ||
      x.charEnd - y.charEnd ||
      (x.checkerId < y.checkerId ? -1 : x.checkerId > y.checkerId ? 1 : 0) ||
      ((x.ruleId ?? '') < (y.ruleId ?? '') ? -1 : (x.ruleId ?? '') > (y.ruleId ?? '') ? 1 : 0),
  )
  return kept
}

/**
 * 机械层统一入口。
 * @param bm BookMap
 * @param opts { ledger?: LedgerStore; refs?: RefEntry[]; authorNames?: string[]; crossChapterSeverity?: Severity; ... }
 */
export function runMechanical(bm: BookMap, opts: RunMechanicalOptions = {}): MechResult {
  const errors: MechError[] = []
  const findings: MechFinding[] = []
  let citationAudit: CitationAudit = emptyCitationAudit()

  const safe = <T>(checkerId: string, fn: () => T, fallback: T): T => {
    try {
      return fn()
    } catch (e) {
      errors.push({ checkerId, message: errMsg(e) })
      return fallback
    }
  }

  // ---- 1) R-* 文本规则（逐块） ----
  const rules = opts.rules ?? RULES
  findings.push(...safe<MechFinding[]>('rules', () => scanRules(bm, rules, errors), []))

  // ---- 1b) 编辑部自进化词库（跨书稿自动生效，零模型消耗） ----
  findings.push(...safe<MechFinding[]>('rules', () => {
    const learned = loadLearnedRules(opts.learnedStateDir).lexicon
    if (learned.length === 0) return []
    const hits: MechFinding[] = []
    const blocks = scannableBlocks(bm)
    for (const rule of learned) {
      if (!rule.wrong || !rule.right || rule.wrong === rule.right) continue
      for (const b of blocks) {
        let from = 0
        while (from <= b.text.length - rule.wrong.length) {
          const idx = b.text.indexOf(rule.wrong, from)
          if (idx < 0) break
          hits.push({
            checkerId: 'rules',
            ruleId: 'R-LEARNED-LEXICON',
            blockId: b.blockId,
            charStart: idx,
            charEnd: idx + rule.wrong.length,
            old: rule.wrong,
            newText: rule.right,
            message: `【自进化词库】${rule.reason}`,
            category: 'typo',
            severity: rule.severity === 'MINOR' ? 'MINOR' : 'MAJOR',
            triage: 'suspected',
            confidence: 'certain',
            basisRef: rule.id,
          })
          from = idx + rule.wrong.length
        }
      }
    }
    return hits
  }, []))

  // ---- 2) numbering：C-NUMBERING + C-CROSSREF ----
  const numberingFn = opts.overrides?.numbering ?? checkNumberingAll
  findings.push(...safe<MechFinding[]>('numbering', () => numberingFn(bm) ?? [], []))

  // ---- 3) arithmetic：C-ARITHMETIC（BLOCKER）----
  const arithmeticFn = opts.overrides?.arithmetic ?? checkArithmetic
  findings.push(...safe<MechFinding[]>('arithmetic', () => arithmeticFn(bm) ?? [], []))

  // ---- 4) duplicate：C-DUPLICATE（13 字 shingle + SimHash）----
  const duplicateFn = opts.overrides?.duplicate ?? checkDuplicate
  findings.push(...safe<MechFinding[]>('duplicate', () => duplicateFn(bm) ?? [], []))

  // ---- 5) refs：题录解析 + 引用配对 + 自引集中度 + CitationAudit ----
  const refsOpts: RefAuditOptions = { refs: opts.refs as RefEntry[] | undefined, authorNames: opts.authorNames }
  const refsFn = opts.overrides?.refs ?? runRefsAudit
  const refResult = safe<RefAuditResult>('refs', () => refsFn(bm, refsOpts), { findings: [], audit: emptyCitationAudit() })
  if (refResult && Array.isArray(refResult.findings)) findings.push(...refResult.findings)
  if (refResult && refResult.audit) citationAudit = refResult.audit

  // ---- 6) crosschapter：读 ledger（可空）----
  const crossFn = opts.overrides?.crosschapter ?? ((b: BookMap) => checkCrossChapter(b, opts.ledger, { severity: opts.crossChapterSeverity ?? 'MAJOR' }))
  findings.push(...safe<MechFinding[]>('crosschapter', () => crossFn(bm) ?? [], []))

  // ---- 7) academic：统计/图表/公式/PDF 生产线索 + 跨段数值/排版残留/统计口径（D-078/079）----
  const academicFn = opts.overrides?.academic ?? ((b: BookMap) => [...checkAcademicIntegrity(b), ...checkAcademicManuscript(b), ...checkFormulaFormat(b)])
  findings.push(...safe<MechFinding[]>('academic', () => academicFn(bm) ?? [], []))

  // ---- 8) 收尾：去重 + 排序（确定性；公式格式纠偏与运算符/定界符可能有重叠区间，按来源优先级留唯一建议）----
  const finalFindings = dedupeFormulaOverlaps(bm, finalizeFindings(bm, findings))

  // ---- 9) 覆盖账本（100% 块扫描；有检查器抛错 → failedCheckers 记入，本次标「未完成」）----
  const failedCheckers = [...new Set(errors.map((e) => e.checkerId))]
  const coverage = safe('coverage', () => runMechanicalCoverage(bm, finalFindings, errors), {
    scannedBlocks: 0,
    totalBlocks: Array.isArray(bm?.blocks) ? bm.blocks.length : 0,
    scannedRatio: 0,
    errors: errors.slice(),
    failedCheckers,
  })

  return { findings: finalFindings, citationAudit, coverage, errors }
}

// ---------------------------------------------------------------- 便捷再导出（供 fuse / CLI 直接引用）

export { runMechanicalCoverage, coverageComplete } from './coverage-mech.ts'
export type { MechanicalCoverageDetail } from './coverage-mech.ts'
export { checkNumbering, checkCrossrefs, checkNumberingAll, parseCaption, parseChapterNumber } from './checkers/numbering.ts'
export { checkArithmetic } from './checkers/arithmetic.ts'
export { checkDuplicate, simhash64, hamming64, SHINGLE_SIZE, MIN_EXACT_CHARS } from './checkers/duplicate.ts'
export { runRefsAudit, checkRefs, parseReferences, parseRefEntry, scanCitations } from './checkers/refs.ts'
export type { RefAuditOptions, RefAuditResult } from './checkers/refs.ts'
export { checkCrossChapter } from './checkers/crosschapter.ts'
export type { CrossChapterOptions } from './checkers/crosschapter.ts'
export {
  checkAcademicIntegrity,
  checkStatisticalReporting,
  checkTableTextContradiction,
  checkFigureFormulaIntegrity,
  checkPdfProductionSignals,
  checkFormulaicDensity,
} from './checkers/academic.ts'
export {
  checkAcademicManuscript,
  checkNamedMetricConflicts,
  checkStudyScaleConflict,
  checkEffectiveSampleUnit,
  checkMarkupResiduals,
  checkMcNemarPowerClaim,
  mcnemarRequiredPairs,
} from './checkers/academic-manuscript.ts'
export {
  checkFormulaFormat,
  checkScientificNotation,
  checkFormulaOperators,
  checkFormulaDelimiters,
} from './checkers/formula.ts'
export { mkFinding, scannableBlocks, blockIndexMap, parseCnOrArabicNumber, normalizeNumberToken } from './checkers/common.ts'
export type { FindingSeed } from './checkers/common.ts'
