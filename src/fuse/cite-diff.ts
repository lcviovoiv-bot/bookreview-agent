/**
 * src/fuse/cite-diff.ts —— v2.0 §3.3.3：cite_suspect 的 K 包近邻逐字比对（Myers 字符级 Diff）。
 *
 * 依据：docs/plan/bookreview_v2_upgrade_plan.md §3.3.3「补齐涉政/重要讲话/法条『错漏一字』近邻 Diff 检出器」：
 *   PROOF_BOOK 报出 cite_suspect（或窗口 trigram 与 M-K2 / M-K3 重叠度 ≥ 0.72）时，
 *   查 index.sqlite 取 Top-3 权威原文执行 **Myers 字符级 Diff**；
 *   相似度 ∈ [0.78, 1.0) 即由程序确定性生成 origin:'rule_k' / confirmState:'pending'
 *   的差异候选（逐字标红差异），交编辑在 L5 一键确认。
 *
 * 红线（方案 §2 / §7）：
 *   1. 确定性终判只由程序做：本模块**纯函数、零 I/O**（index.sqlite 由 pack/index-sqlite.ts 打开后
 *      以 `AuthoritativeIndex` 注入），无随机、无 Date.now；
 *   2. 涉政 / 重要讲话 / 法规「没有 K 包逐字 / 近邻证据不下结论」→ 命中产出 origin 'rule_k' +
 *      confirmState 'pending'（未确认前 triage suspected、severity ≤ MAJOR，不得 error、不得被 fix 自动替换）；
 *      未命中（相似度 < 0.78 / 无 K 条目）→ 本模块不产任何候选（LLM 的 cite_suspect 仍按 risk 待核走既有路径）；
 *   3. LLM 只出候选：候选文本来自 K 包权威原文，而不是模型臆测。
 */
import type { PackBasis } from '../contracts.ts'
import type { KbFinding } from '../mechanical/kb/types.ts'
import { myersDiff } from '../mechanical/myers-diff.ts'
import type { MyersDiffResult } from '../mechanical/myers-diff.ts'

export interface AuthorityItem {
  entryId: string
  packId: string
  /** 包内条目 kind（speech / law / person / position / org …；可选） */
  kind?: string
  /** 权威原文（逐字） */
  text: string
  packVersion: string
  effectiveFrom: string | null
  packBuiltAt: string
  supersedes?: string | null
}

/** 由 checkKb 的 rule_k finding 取出权威原文条目（basis.pack.refText 即权威原文）。 */
export function authorityItemFromKbFinding(f: KbFinding): AuthorityItem | null {
  const b = f.basis
  if (!b || typeof b !== 'object') return null
  const text = typeof b.refText === 'string' ? b.refText : ''
  if (!text.trim()) return null
  return {
    entryId: b.entryId ?? '',
    packId: b.packId ?? '',
    text,
    packVersion: b.packVersion ?? '',
    effectiveFrom: b.effectiveFrom ?? null,
    packBuiltAt: b.packBuiltAt ?? '',
    supersedes: b.supersedes ?? null,
  }
}

/** 相似度输出到 4 位小数（确定性、可复现）。 */
export function round4(x: number): number {
  return Math.round(x * 10000) / 10000
}

/** 取汉字 / 字母 / 数字的字符（不含标点空白），用于 trigram 重叠度。 */
function normalChars(s: string): string[] {
  const out: string[] = []
  for (const ch of s) if (/[\p{L}\p{N}]/u.test(ch)) out.push(ch)
  return out
}

/** 字符 trigram 集合（NFKC 归一后按码点切；不足 3 字时退化为 2 字 / 1 字集合）。 */
export function trigramSet(s: string): Set<string> {
  const chars = normalChars(typeof s === 'string' ? s.normalize('NFKC') : '')
  const out = new Set<string>()
  const n = chars.length
  const k = n >= 3 ? 3 : n
  if (k === 0) return out
  for (let i = 0; i + k <= n; i++) out.add(chars.slice(i, i + k).join(''))
  return out
}

/** 窗口 / 引文与权威原文的 trigram 重叠度：|A∩B| / |A|（A = 候选文本）。 */
export function trigramOverlap(candidate: string, authority: string): number {
  const a = trigramSet(candidate)
  if (a.size === 0) return 0
  const b = trigramSet(authority)
  let hit = 0
  for (const t of a) if (b.has(t)) hit++
  return hit / a.size
}

/** trigram 重叠度闸门（§3.3.3）。 */
export const CITE_OVERLAP_GATE = 0.72
/** Myers 相似度闸门（§3.3.3：[0.78, 1.0)）。 */
export const CITE_SIMILARITY_GATE = 0.78
/** Top-3 权威原文。 */
export const CITE_TOP_K = 3

export interface CiteDiffInput {
  /** 窗口 / 片段文本：用于 trigram 重叠度闸门与候选排序 */
  windowText: string
  /** 候选引文（cite_suspect 的 quote；缺省用窗口文本） */
  quote?: string
  /** 权威原文候选（已从 index.sqlite 取出 / 或 checkKb finding 映射） */
  authorities: readonly AuthorityItem[]
}

export interface CiteDiffHit {
  /** 与该片段最相近的权威原文条目 */
  authority: AuthorityItem
  /** 权威原文的 pack basis（落到 comment.basis.pack） */
  basis: PackBasis
  /** Myers 相似度（0..1，4 位小数） */
  similarity: number
  /** 编辑距离（字符数） */
  distance: number
  /** 窗口片段（被判定的原文） */
  quote: string
  /** 「逐字标红差异」：权威原文与片段的 op 列表（equal/insert/delete；前端可红绿高亮） */
  diff: { kind: 'equal' | 'insert' | 'delete'; text: string }[]
  /** 首个差异的一句人读说明 */
  diffNote: string
}

export interface CiteDiffResult {
  /** 通过闸门的（Top-3 内）命中（按 similarity 降序、entryId 升序确定性排序） */
  hits: CiteDiffHit[]
  /** 诊断：每条权威原文的相似度（Top-3），供审计 / 测试 */
  scored: { entryId: string; similarity: number; overlap: number }[]
  /** 是否通过 trigram 重叠度或 cite_suspect 触发 */
  triggered: boolean
  /** 触发原因（'cite_suspect' | 'trigram' | ''） */
  triggerReason: string
}

/** 相似度 → 候选的简短确定性文案（不含任何「已核实 / 伪造」类断言）。 */
export function citeDiffSummary(hit: CiteDiffHit): string {
  const a = hit.authority
  return `引文与 K 包权威原文（${a.packId} · ${a.entryId}）不完全一致：相似度 ${(hit.similarity * 100).toFixed(0)}%，编辑距离 ${hit.distance} 字`
}

export function citeDiffBodyMarkdown(hit: CiteDiffHit): string {
  const a = hit.authority
  const lines: string[] = []
  lines.push(`**权威原文**（${a.packId} · ${a.entryId}）：`)
  lines.push('')
  lines.push(a.text)
  lines.push('')
  lines.push('**稿件片段**：')
  lines.push('')
  lines.push(hit.quote)
  lines.push('')
  lines.push('**Myers 字符级差异**（`[-…-]` 为稿件多出 / 有误，`{+…+}` 为权威原文）：')
  lines.push('')
  const diffStr = hit.diff.map((d) => (d.kind === 'equal' ? d.text : d.kind === 'delete' ? `[-${d.text}-]` : `{+${d.text}+}`)).join('')
  lines.push('`' + diffStr + '`')
  lines.push('')
  lines.push(hit.diffNote)
  lines.push('')
  lines.push('（程序逐字比对，仅作候选；须编辑在 L5 一键确认，未确认前不得作为结论。）')
  return lines.join('\n')
}

/**
 * 由权威原文产生一个确定性替换建议：
 * 仅当片段与权威原文「等长且为若干处替换（无 insert/delete）」时才给 replace（逐字修正），
 * 其余（有缺漏 / 多字）→ null，只作待核候选交编辑确认。
 */
export function citeDiffSuggestedEdit(hit: CiteDiffHit): { kind: 'replace'; text: string } | null {
  if (hit.quote.length !== hit.authority.text.length) return null
  if (hit.diff.some((d) => d.kind !== 'equal')) {
    const hasIndel = hit.diff.some((d) => d.kind === 'insert' || d.kind === 'delete')
    if (hasIndel) return null
  }
  return { kind: 'replace', text: hit.authority.text }
}

export interface CiteDiffOptions {
  /** Myers 相似度闸门（默认 0.78） */
  similarityGate?: number
  /** trigram 重叠度闸门（默认 0.72） */
  overlapGate?: number
  /** Top-K 权威原文（默认 3） */
  topK?: number
  /** 强制触发（cite_suspect 候选已由 PROOF 报出 → 直接算，不必过 trigram 闸门） */
  force?: boolean
}

const DIFF_CACHE = new Map<string, MyersDiffResult>()
function myersDiffCached(a: string, b: string): MyersDiffResult {
  const k = `${a}\u0000${b}`
  const hit = DIFF_CACHE.get(k)
  if (hit) return hit
  const r = myersDiff(a, b, { threshold: CITE_SIMILARITY_GATE })
  if (DIFF_CACHE.size < 500) DIFF_CACHE.set(k, r)
  return r
}

/**
 * 主入口：在 Top-K 权威原文中做 Myers 字符级 Diff，相似度 ∈ [gate, 1.0) → 命中。
 *
 * 判定：① 若 `force` 或 trigram 重叠度 ≥ 0.72 → 取重叠度 Top-3；② 对每条做 myersDiff；
 * ③ similarity ∈ [0.78, 1.0) → 记 hit（完全相同 1.0 不算差异；< 0.78 不算近邻）。
 */
export function buildCiteDiff(input: CiteDiffInput, opts: CiteDiffOptions = {}): CiteDiffResult {
  const simGate = typeof opts.similarityGate === 'number' ? opts.similarityGate : CITE_SIMILARITY_GATE
  const ovGate = typeof opts.overlapGate === 'number' ? opts.overlapGate : CITE_OVERLAP_GATE
  const topK = Math.max(1, Math.floor(opts.topK ?? CITE_TOP_K))
  const quote = (typeof input.quote === 'string' && input.quote.trim() ? input.quote : input.windowText) ?? ''
  const windowText = typeof input.windowText === 'string' ? input.windowText : ''
  const scored: { entryId: string; similarity: number; overlap: number }[] = []
  if (!quote.trim() || !Array.isArray(input.authorities) || input.authorities.length === 0) {
    return { hits: [], scored, triggered: false, triggerReason: '' }
  }
  // 去重（同 entryId + 同 text 只留一条）
  const auths: AuthorityItem[] = []
  const seen = new Set<string>()
  for (const a of input.authorities) {
    if (!a || typeof a.text !== 'string' || !a.text.trim()) continue
    const k = `${a.entryId}\u0000${a.text}`
    if (seen.has(k)) continue
    seen.add(k)
    auths.push(a)
  }
  // 每条重叠度 → Top-K（重叠度降序 → entryId 升序，确定性）
  const withOverlap = auths.map((a) => ({ a, overlap: Math.max(trigramOverlap(quote, a.text), trigramOverlap(windowText, a.text)) }))
  withOverlap.sort((x, y) => y.overlap - x.overlap || (x.a.entryId < y.a.entryId ? -1 : x.a.entryId > y.a.entryId ? 1 : 0))
  const top = withOverlap.slice(0, topK)
  const maxOverlap = top.length > 0 ? top[0]!.overlap : 0
  const triggered = opts.force === true || maxOverlap >= ovGate
  if (!triggered) return { hits: [], scored, triggered: false, triggerReason: '' }

  const hits: CiteDiffHit[] = []
  for (const { a, overlap } of top) {
    const d = myersDiffCached(quote, a.text)
    scored.push({ entryId: a.entryId, similarity: round4(d.similarity), overlap: round4(overlap) })
    if (!d.firstDifference) continue // 完全相同（相似度 1）不算差异候选
    if (d.similarity < simGate || d.similarity >= 1) continue
    const diff = d.ops.map((op) => ({ kind: op.kind, text: op.text }))
    const f = d.firstDifference
    const diffNote = `首个差异在第 ${f.charStart + 1} 字：稿件「${f.oldText || '∅'}」≠ 权威「${f.newText || '∅'}」（…${f.before}【${f.oldText || '∅'}→${f.newText || '∅'}】${f.after}…）`
    hits.push({
      authority: a,
      basis: {
        packId: a.packId,
        packVersion: a.packVersion,
        entryId: a.entryId,
        refText: a.text,
        effectiveFrom: a.effectiveFrom,
        packBuiltAt: a.packBuiltAt,
        supersedes: a.supersedes ?? null,
      },
      similarity: round4(d.similarity),
      distance: d.distance,
      quote,
      diff,
      diffNote,
    })
  }
  hits.sort((x, y) => y.similarity - x.similarity || (x.authority.entryId < y.authority.entryId ? -1 : x.authority.entryId > y.authority.entryId ? 1 : 0))
  scored.sort((x, y) => y.similarity - x.similarity || (x.entryId < y.entryId ? -1 : x.entryId > y.entryId ? 1 : 0))
  return { hits, scored, triggered: true, triggerReason: opts.force === true ? 'cite_suspect' : 'trigram' }
}

/** 仅取最相近的一条（供「一键确认」单条候选）。 */
export function bestCiteDiffHit(input: CiteDiffInput, opts: CiteDiffOptions = {}): CiteDiffHit | null {
  return buildCiteDiff(input, opts).hits[0] ?? null
}
