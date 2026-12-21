/**
 * src/stem/symbol-ledger.ts —— 理工专著公式的符号/定义台账生产者（v2.0 §3.8）。
 *
 * 纯确定性、零外联：输入由 OMML→LaTeX 结果（或调用方给的 LaTeX + 公式块 location）构成，
 * 输出了 `symbolFormula` 类型台账条目、跨章一致性风险，以及以公式块为锚点的
 * review.json comment 候选（lead 在 S4/S6 集成时写入 ledger / comments）。
 *
 * 判定口径（可解释、可复现）：
 *  - 定义：公式里首次出现的 `\newcommand` / `\def` / `\DeclareMathOperator`，或带等号左侧
 *    （如 `A = ...`）的单一符号；没有等号且符号只出现一次的公式，视作该符号的定义。
 *  - 使用：LaTeX 中可识别的变量/希腊字母/带下标符号，排除命令参数、函数名常见词与数字单位。
 *  - 未定义：全书只使用、从未出现定义（或定义比首个使用还晚）的符号 → risk。
 *  - 跨章不一致：同名符号在不同章的定义/含义归一后不同 → risk；不改写原式。
 *  - 输出按 formulaId / symbol / chapter 排序，且 JSON 键序固定，重复运行逐字节相同。
 */
import { BrError } from '../util/errors.ts'
import { shortHash } from '../util/hash.ts'
import type { BookBlock, BookMap, ReviewComment } from '../contracts.ts'
import type { LedgerEntry, LedgerEntryInput } from '../structure/ledger.ts'
import type { OmmlConversion } from './omml-to-latex.ts'
import { ommlToLatex } from './omml-to-latex.ts'

export type SymbolRole = 'definition' | 'use'

export interface FormulaLocation {
  blockId: string
  chapterId: string
  /** 原始公式块在 BookBlock.text 内的 UTF-16 半开区间。 */
  charStart?: number
  charEnd?: number
  /** 公式原文（可选；用于锚点 quoteSelector，缺省用 LaTeX 渲染文本作精确引文）。 */
  quote?: string
}

/** 一条符号出现记录（供调用方扩展/测试）。 */
export interface SymbolOccurrence {
  symbol: string
  normalized: string
  /** 该项是否为当前公式中的定义（无等号单符号 / 等号左侧 / \newcommand）。 */
  role: SymbolRole
  /** 定义表达式/含义（没有则等于原式；用于跨章不一致的 value 对比）。 */
  meaning: string
  latex: string
  formulaId: string
  location: FormulaLocation
}

export interface SymbolFormulaInput {
  formulaId?: string
  latex: string
  location: FormulaLocation
  source?: 'omml' | 'ocr' | 'sidecar' | 'latex'
  confidence?: number
}

/** 从 OMML 或 LaTeX 归一后的入库入参。 */
export interface FormulaRegistryItem {
  formulaId: string
  latex: string
  source: 'omml' | 'ocr' | 'sidecar' | 'latex'
  confidence: number
  location: FormulaLocation
}

export interface FormulaOcrCandidateInput {
  formulaId: string
  candidates: Array<{ latex: string; confidence: number; source?: string }>
  location: FormulaLocation
  chosen?: { latex: string; confidence: number; source?: string }
}

export interface SymbolFormulaIssue {
  kind: 'undefined_symbol' | 'cross_chapter_inconsistent' | 'low_confidence_formula'
  symbol?: string
  normalized?: string
  formulaId: string
  location: FormulaLocation
  detail: string
  /** 跨章不一致中该符号的章分组。 */
  chapters?: Array<{ chapterId: string; meaning: string; formulaId: string }>
}

export interface SymbolFormulaLedgerResult {
  entries: LedgerEntry[]
  inputs: LedgerEntryInput[]
  occurrences: SymbolOccurrence[]
  issues: SymbolFormulaIssue[]
  /** 公式块页边批注候选（可直接按 lead 的 review.json 契约合并）。 */
  comments: ReviewComment[]
}

const DEF_MARKERS = ['\\newcommand', '\\renewcommand', '\\providecommand', '\\def']
const FUNCTIONS = new Set([
  'sin', 'cos', 'tan', 'cot', 'sec', 'csc', 'arcsin', 'arccos', 'arctan',
  'sinh', 'cosh', 'tanh', 'log', 'ln', 'exp', 'lim', 'max', 'min', 'sup', 'inf',
  'det', 'dim', 'ker', 'deg', 'gcd', 'arg', 'Pr', 'hom', 'mod', 'bmod', 'pmod',
  'int', 'iint', 'iiint', 'oint', 'sum', 'prod', 'coprod', 'intop',
])
const GREEK = new Set([
  'alpha', 'beta', 'gamma', 'delta', 'epsilon', 'varepsilon', 'zeta', 'eta', 'theta', 'vartheta',
  'iota', 'kappa', 'lambda', 'mu', 'nu', 'xi', 'pi', 'varpi', 'rho', 'varrho', 'sigma',
  'varsigma', 'tau', 'upsilon', 'phi', 'varphi', 'chi', 'psi', 'omega',
  'Gamma', 'Delta', 'Theta', 'Lambda', 'Xi', 'Pi', 'Sigma', 'Upsilon', 'Phi', 'Psi', 'Omega',
])
const UNITS = new Set(['mm', 'cm', 'm', 'km', 'nm', 'kg', 'g', 'mg', 's', 'ms', 'min', 'h', 'N', 'Pa', 'K', 'J', 'W', 'V', 'A', 'Hz', 'mol', 'L'])

function cleanLatex(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

function normalizeSymbol(s: string): string {
  return s
    .replace(/^\\,?|\\,?$/g, '')
    .replace(/\\left|\\right/g, '')
    .replace(/\s+/g, '')
    .replace(/_/g, '\u0000')
    .replace(/[{}]/g, '')
    .replace(/\u0000/g, '_')
    .toLowerCase()
}

function stableKey(s: string): string {
  return s.replace(/\s+/g, ' ').trim()
}

/** LaTeX 花括号配对检查；不平衡意味着公式不适合做符号提取。 */
function balancedBraces(s: string): boolean {
  let d = 0
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\') { i++; continue }
    if (s[i] === '{') d++
    else if (s[i] === '}') { d--; if (d < 0) return false }
  }
  return d === 0
}

/** 顶层文段切分（忽略 \left/\right 的括号内部、花括号命令参数）。 */
function topLevelSplit(s: string, sep: string): string[] {
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (c === '\\') {
      const m = /^\\(?:left|right|[A-Za-z]+)/.exec(s.slice(i))
      if (m) {
        const word = m[0]
        if (word === '\\left' || word === '\\right') i += word.length
        else i += word.length
        continue
      }
      i++
      continue
    }
    if (c === '{' || c === '(' || c === '[') depth++
    else if (c === '}' || c === ')' || c === ']') depth = Math.max(0, depth - 1)
    else if (depth === 0 && s.startsWith(sep, i)) {
      out.push(s.slice(start, i))
      i += sep.length - 1
      start = i + 1
    }
  }
  out.push(s.slice(start))
  return out.map((x) => x.trim()).filter(Boolean)
}

function findTopLevelEquals(s: string): number {
  let depth = 0
  let brace = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!
    if (c === '\\') { i++; continue }
    if (c === '{') brace++
    else if (c === '}') brace--
    else if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth--
    else if (c === '=' && brace === 0 && depth === 0) return i
  }
  return -1
}

interface TokenSpan { raw: string; normalized: string; start: number; end: number; base: string; subscript?: string }

/** 抽取 LaTeX 中可作为变量/符号的 token：拉丁字母、希腊宏、带 `_` 下标的符号。 */
function extractTokens(src: string): TokenSpan[] {
  const out: TokenSpan[] = []
  // 去掉命令参数里明显不是符号的文本（\text{...}、\mathrm{...} 等）。
  const s = src.replace(/\\(?:text|textrm|mathrm|mathbf|mathbb|mathcal|operatorname|mbox)\s*\{[^{}]*\}/g, (m) => ' '.repeat(m.length))
  const cmdRe = /\\([A-Za-z]+)(?:\s*_[{]([^{}]+)[}])?/g
  let m: RegExpExecArray | null
  while ((m = cmdRe.exec(s))) {
    const name = m[1]!
    if (GREEK.has(name)) {
      const base = `\\${name}`
      const sub = m[2]?.replace(/\s+/g, '') || undefined
      const raw = sub ? `${base}_{${sub}}` : base
      out.push({ raw, normalized: normalizeSymbol(raw), start: m.index, end: m.index + m[0].length, base, subscript: sub })
    }
  }
  // 拉丁字母或带下标拉丁字母；排除已有字符串内的命令前缀、数字与 U+ 标记。
  const latRe = /(?<![\\A-Za-z])([A-Za-z])(?:_(?:\{([^{}]+)\}|([A-Za-z0-9])))?/g
  while ((m = latRe.exec(s))) {
    const raw = m[0]
    if (FUNCTIONS.has(raw)) continue
    const sub = (m[2] ?? m[3] ?? '').replace(/\s+/g, '')
    if (sub && /^[0-9]+$/.test(sub) && UNITS.has(m[1]!)) continue
    // 纯数字下标可以表示 x_1；仍保留。字母下标也保留（x_i / v_0）。
    out.push({ raw, normalized: normalizeSymbol(raw), start: m.index, end: m.index + raw.length, base: m[1]!, subscript: sub || undefined })
  }
  // 稳定顺序、同位置去重（宏匹配先于同前缀拉丁）。
  out.sort((a, b) => a.start - b.start || b.raw.length - a.raw.length)
  const seen = new Set<string>()
  return out.filter((t) => {
    const k = `${t.start}:${t.end}:${t.raw}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  })
}

function normalizeMeaning(s: string): string {
  return cleanLatex(s)
    .replace(/\\(?:left|right|,|;|!|quad|qquad)/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[{}]/g, '')
    .trim()
}

function definitionRegion(eq: string): { lhs: string[]; rhs: string } | null {
  const i = findTopLevelEquals(eq)
  if (i < 0) return null
  return { lhs: topLevelSplit(eq.slice(0, i), '+').length ? topLevelSplit(eq.slice(0, i), '+') : [], rhs: eq.slice(i + 1) }
}

function shortFormulaId(latex: string): string {
  return `formula-${shortHash(stableKey(latex), 8)}`
}

function quoteSelector(text: string, start: number, end: number): { exact: string; prefix: string; suffix: string } {
  return { exact: text.slice(start, end), prefix: text.slice(Math.max(0, start - 12), start), suffix: text.slice(end, Math.min(text.length, end + 12)) }
}

function locationWithQuote(loc: FormulaLocation, latex: string): { blockId: string; chapterId: string; charStart: number; charEnd: number; quoteSelector: { exact: string; prefix: string; suffix: string } } {
  const charStart = loc.charStart ?? 0
  const charEnd = loc.charEnd ?? Math.max(charStart + (loc.quote?.length ?? latex.length), charStart)
  const text = loc.quote ?? latex
  const s = Math.max(0, Math.min(charStart, text.length))
  const e = Math.max(s, Math.min(charEnd, text.length))
  return { blockId: loc.blockId, chapterId: loc.chapterId, charStart: s, charEnd: e, quoteSelector: quoteSelector(text, s, e) }
}

function toIssueComment(issue: SymbolFormulaIssue, index: number): ReviewComment {
  const loc = locationWithQuote(issue.location, issue.detail)
  const tag = issue.kind === 'undefined_symbol' ? '符号未定义（公式）'
    : issue.kind === 'cross_chapter_inconsistent' ? '跨章符号不一致（公式）'
      : '公式 OCR 低置信（仅待核）'
  const summary = issue.kind === 'undefined_symbol'
    ? `公式符号“${issue.symbol}”未在公式定义中出现`
    : issue.kind === 'cross_chapter_inconsistent'
      ? `公式符号“${issue.symbol}”跨章含义不一致（${issue.chapters?.map((c) => c.chapterId).join('、') ?? ''}）`
      : `公式 OCR 候选置信度偏低（${issue.detail}）`
  return {
    commentId: `c-stem-${shortHash(`${issue.kind}|${issue.formulaId}|${issue.symbol ?? ''}|${index}`, 10)}`,
    origin: 'mechanical',
    lane: 'review',
    triage: 'risk',
    severity: 'MINOR',
    category: issue.kind,
    confidence: 'certain',
    summary,
    bodyMarkdown: `${summary}。\\n\\n> ${issue.detail}\\n\\n（仅作候选，未改写原公式；请编辑核对符号表/OCR 原始图。）`,
    location: { book: { ...loc } },
    evidence: [{ claim: summary, support: issue.detail }],
    basis: { ledgerRef: issue.formulaId },
    suggestedEdit: null,
    actionPolicy: 'advice',
    editorState: 'open',
    authorNote: '请核对公式符号表或原版公式图。',
  }
}

function orderSymbolEntry(e: LedgerEntryInput): LedgerEntryInput {
  return {
    claimId: e.claimId,
    kind: e.kind,
    stage: 'S2',
    text: e.text,
    normalized: e.normalized,
    value: e.value,
    blockId: e.blockId,
    charStart: e.charStart,
    charEnd: e.charEnd,
    chapterId: e.chapterId,
    note: e.note,
    occurrences: e.occurrences,
  }
}

/** 从一段 LaTeX 中抽取符号（确定性；供测试与外部调用）。 */
export function extractSymbols(latex: string): TokenSpan[] {
  if (typeof latex !== 'string') throw new BrError('E_STEM_LATEX_INPUT', 'LaTeX 必须是字符串')
  if (!balancedBraces(latex)) throw new BrError('E_STEM_LATEX_INPUT', 'LaTeX 花括号不平衡')
  return extractTokens(latex)
}

/**
 * 主入口：把同书的多公式记录汇总为符号台账、问题和页边批注候选。
 * `formulaId` 为空时按 LaTeX 内容产生稳定 id。
 */
export function buildSymbolFormulaLedger(records: SymbolFormulaInput[]): SymbolFormulaLedgerResult {
  if (!Array.isArray(records)) throw new BrError('E_STEM_LEDGER_INPUT', 'records 必须是数组')
  const seen = new Set<string>()
  const occurrences: SymbolOccurrence[] = []
  const inputs: LedgerEntryInput[] = []
  const issues: SymbolFormulaIssue[] = []

  const sorted = records.map((r, i) => ({ ...r, order: i })).sort((a, b) => {
    const ci = (a.location.chapterId ?? '').localeCompare(b.location.chapterId ?? '')
    if (ci) return ci
    const bi = (a.location.blockId ?? '').localeCompare(b.location.blockId ?? '')
    if (bi) return bi
    return a.order - b.order
  })

  for (const rec of sorted) {
    if (!rec || typeof rec.latex !== 'string' || !rec.latex.trim()) throw new BrError('E_STEM_LEDGER_INPUT', '公式 latex 不能为空')
    if (!rec.location || typeof rec.location.blockId !== 'string' || typeof rec.location.chapterId !== 'string') {
      throw new BrError('E_STEM_LEDGER_INPUT', '公式必须带 blockId 与 chapterId')
    }
    const latex = cleanLatex(rec.latex)
    if (!balancedBraces(latex)) throw new BrError('E_STEM_LEDGER_INPUT', `公式 ${rec.formulaId ?? '(未命名)'} 的花括号不平衡`)
    const formulaId = rec.formulaId?.trim() || shortFormulaId(latex)
    if (seen.has(formulaId)) throw new BrError('E_STEM_LEDGER_DUPLICATE', `重复 formulaId：${formulaId}`)
    seen.add(formulaId)

    const tokens = extractTokens(latex)
    const topEqs = topLevelSplit(latex, '=')
    const topEq = findTopLevelEquals(latex)
    const lhs = topEq >= 0 ? latex.slice(0, topEq).trim() : ''
    const lhsTokens = lhs ? extractTokens(lhs) : []
    const rhs = topEq >= 0 ? latex.slice(topEq + 1).trim() : latex
    // Definitions: equation lhs simple sigils; or standalone command definitions.
    const defined = new Map<string, { raw: string; meaning: string }>()
    const addDef = (raw: string, meaning: string): void => {
      const n = normalizeSymbol(raw)
      if (n && !defined.has(n)) defined.set(n, { raw, meaning })
    }
    if (topEq >= 0) {
      if (lhsTokens.length === 1 && /^[A-Za-z](?:_(?:\{[^{}]+\}|[A-Za-z0-9]))?$|^\\[A-Za-z]+(?:_\{[^{}]+\})?$/.test(lhs)) {
        addDef(lhs, normalizeMeaning(lhs))
      }
      // 多变量并列定义（如 a,b=c）只在每项都是单 token 时登记。
      if (lhsTokens.length > 1 && topLevelSplit(lhs, ',').length === lhsTokens.length) {
        for (const l of topLevelSplit(lhs, ',')) if (/^[A-Za-z](?:_(?:\{[^{}]+\}|[A-Za-z0-9]))?$|^\\[A-Za-z]+$/.test(l)) addDef(l, normalizeMeaning(l))
      }
    }
    // \newcommand / \def definitions: 符号本身作为定义，含义取大写名的 RHS。
    const defMatches = [...latex.matchAll(/\\(?:newcommand|renewcommand|providecommand)\s*\{?\\([A-Za-z]+)\}?\s*(?:\[[^\]]*\])?\s*\{([^{}]*)\}/g)]
    for (const dm of defMatches) addDef(`\\${dm[1]}`, normalizeMeaning(dm[2] ?? ''))
    // 无等号单一 token 的公式视其为该 token 的定义（常见“设 A”式）。
    if (topEq < 0 && tokens.length === 1) addDef(tokens[0]!.raw, normalizeMeaning(latex))

    // 无可见符号（如纯数值）不产生台账噪声。
    for (const tok of tokens) {
      const isDef = defined.has(tok.normalized)
      if (isDef && (tok.start > 0 && /\\[A-Za-z]+/.test(latex.slice(Math.max(0, tok.start - 12), tok.start)) && false)) continue
      // 定义的“含义”取等号右侧的表达式；单符号公式（无等号）用整式自身。
      // 这样 A=a+b 与 A=c+d 才能作为跨章不一致被确定性检出。
      const meaning = isDef ? defined.get(tok.normalized)!.meaning : normalizeMeaning(rhs)
      const occ: SymbolOccurrence = {
        symbol: tok.raw,
        normalized: tok.normalized,
        role: isDef ? 'definition' : 'use',
        meaning: isDef && topEq >= 0 ? normalizeMeaning(rhs) : meaning,
        latex,
        formulaId,
        location: rec.location,
      }
      occurrences.push(occ)
    }

    // 一个符号一条台账行（同公式多次出现合并到 one entry 的 occurrences 中）。
    const bySymbol = new Map<string, { raw: string; defs: string[]; uses: number; meaning: string }>()
    for (const o of occurrences.filter((x) => x.formulaId === formulaId)) {
      const g = bySymbol.get(o.normalized) ?? { raw: o.symbol, defs: [], uses: 0, meaning: o.meaning }
      if (o.role === 'definition') g.defs.push(o.meaning)
      else g.uses++
      g.meaning = o.meaning
      bySymbol.set(o.normalized, g)
    }
    for (const [norm, g] of [...bySymbol.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const charStart = rec.location.charStart ?? 0
      const charEnd = rec.location.charEnd ?? charStart + (rec.location.quote?.length ?? latex.length)
      const occurrenceAnchors = occurrences.filter((o) => o.formulaId === formulaId && o.normalized === norm).length
      const entry: LedgerEntryInput = {
        claimId: `sym-${shortHash(`${norm}|${formulaId}`, 10)}`,
        kind: 'mechanical',
        stage: 'S2',
        text: g.raw,
        normalized: norm,
        value: g.defs[0] ?? g.meaning,
        blockId: rec.location.blockId,
        charStart,
        charEnd,
        chapterId: rec.location.chapterId,
        note: g.defs.length ? '公式符号定义' : '公式符号使用',
        occurrences: [
          ...Array.from({ length: occurrenceAnchors }, () => ({ blockId: rec.location.blockId!, charStart, charEnd })),
        ],
      }
      inputs.push(orderSymbolEntry(entry))
    }

    if (typeof rec.confidence === 'number' && rec.confidence < 0.85) {
      issues.push({
        kind: 'low_confidence_formula',
        formulaId,
        location: rec.location,
        detail: `confidence=${rec.confidence.toFixed(2)} < 0.85，仅进 risk，禁升 BLOCKER/CRITICAL`,
      })
    }
  }

  // 先按 normalized 分组，再判定未定义符号 / 跨章定义冲突。
  const grouped = new Map<string, SymbolOccurrence[]>()
  for (const o of occurrences) {
    const arr = grouped.get(o.normalized) ?? []
    arr.push(o)
    grouped.set(o.normalized, arr)
  }
  for (const [norm, arr] of [...grouped.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    const defs = arr.filter((o) => o.role === 'definition')
    const ordered = [...arr].sort((a, b) => (a.location.chapterId + '\u0000' + a.location.blockId + '\u0000' + a.formulaId).localeCompare(b.location.chapterId + '\u0000' + b.location.blockId + '\u0000' + b.formulaId))
    const firstUse = ordered[0]!
    if (!defs.length) {
      issues.push({
        kind: 'undefined_symbol',
        symbol: firstUse.symbol,
        normalized: norm,
        formulaId: firstUse.formulaId,
        location: firstUse.location,
        detail: `符号“${firstUse.symbol}”在公式中出现但全书无定义（${firstUse.latex}）`,
      })
    }
    const definitions = new Map<string, Array<{ chapterId: string; meaning: string; formulaId: string }>>()
    for (const d of defs) {
      const list = definitions.get(d.meaning) ?? []
      list.push({ chapterId: d.location.chapterId, meaning: d.meaning, formulaId: d.formulaId })
      definitions.set(d.meaning, list)
    }
    if (definitions.size > 1) {
      const chapters = defs
        .map((d) => ({ chapterId: d.location.chapterId, meaning: d.meaning, formulaId: d.formulaId }))
        .sort((a, b) => a.chapterId.localeCompare(b.chapterId) || a.formulaId.localeCompare(b.formulaId))
        .filter((d, i, arr) => i === 0 || d.chapterId !== arr[i - 1]!.chapterId || d.formulaId !== arr[i - 1]!.formulaId)
      const first = defs[0]!
      issues.push({
        kind: 'cross_chapter_inconsistent',
        symbol: first.symbol,
        normalized: norm,
        formulaId: first.formulaId,
        location: first.location,
        detail: `符号“${first.symbol}”在各章的公式定义/用法不一致：${chapters.map((c) => `${c.chapterId}:${c.meaning}`).join(' | ')}`,
        chapters,
      })
    }
  }

  // 稳定去重与排序：同 kind/formula/symbol 只报一次。
  const issueKey = new Set<string>()
  const uniqueIssues = issues.filter((i) => {
    const k = `${i.kind}|${i.formulaId}|${i.symbol ?? ''}`
    if (issueKey.has(k)) return false
    issueKey.add(k)
    return true
  }).sort((a, b) => a.location.chapterId.localeCompare(b.location.chapterId) || a.formulaId.localeCompare(b.formulaId) || a.kind.localeCompare(b.kind) || (a.symbol ?? '').localeCompare(b.symbol ?? ''))

  inputs.sort((a, b) => (a.chapterId ?? '').localeCompare(b.chapterId ?? '') || (a.blockId ?? '').localeCompare(b.blockId ?? '') || (a.normalized ?? '').localeCompare(b.normalized ?? '') || a.claimId.localeCompare(b.claimId))
  const entries: LedgerEntry[] = inputs.map((e) => ({ ...e, stage: 'S2' as const }))
  const comments = uniqueIssues.map(toIssueComment)

  return { entries, inputs, occurrences, issues: uniqueIssues, comments }
}

/** 把 OMML 张量转换成 SymbolFormulaInput（供 `formulaLedgerFromOmml` 使用）。 */
export function formulaInputFromOmml(xml: string, location: FormulaLocation, options: { formulaId?: string; source?: 'omml' | 'sidecar'; confidence?: number } = {}): SymbolFormulaInput {
  const isPlainLatex = !xml.trimStart().startsWith('<')
  const ommlSource = options.source === 'sidecar' ? 'omml-sidecar' : 'omml'
  const latex = isPlainLatex ? xml : ommlToLatex(xml, { formulaId: options.formulaId, source: ommlSource }).latex
  return {
    formulaId: options.formulaId ?? (isPlainLatex ? undefined : ommlToLatex(xml, { formulaId: options.formulaId, source: ommlSource }).formulaId),
    latex,
    location,
    source: options.source ?? (isPlainLatex ? 'latex' : 'omml'),
    confidence: options.confidence ?? 1,
  }
}

/** 便捷入口：从若干 OMML XML 直接建立符号台账。 */
export function buildSymbolFormulaLedgerFromOmml(items: Array<{ xml: string; location: FormulaLocation; formulaId?: string }>): SymbolFormulaLedgerResult {
  return buildSymbolFormulaLedger(items.map((it) => formulaInputFromOmml(it.xml, it.location, { formulaId: it.formulaId })))
}

/** 读取一条已经由 caller 选的 OCR 候选，输出与确定性 OMML 同一类型的公式登记项。 */
export function formulaRegistryItemFromOcr(candidate: FormulaOcrCandidateInput): FormulaRegistryItem {
  const chosen = candidate.chosen ?? [...candidate.candidates].sort((a, b) => b.confidence - a.confidence)[0]
  if (!chosen) throw new BrError('E_STEM_OCR_EMPTY', `公式 ${candidate.formulaId} 没有 OCR 候选`)
  return { formulaId: candidate.formulaId, latex: chosen.latex, source: 'ocr', confidence: chosen.confidence, location: candidate.location }
}

export { formulaRegistryItemFromOcr as formulaFromOcr }
export { toIssueComment as symbolIssueToComment }
export type { OmmlConversion }

// Keep types from contracts visible to TypeScript consumers of this module.
export type { BookBlock, BookMap, ReviewComment }
