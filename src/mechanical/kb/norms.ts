/**
 * src/mechanical/kb/norms.ts —— M-K1 规范词 / 异形词 / 辞书 definition 基线（B2-04；definition 触发方式见 task-65）。
 *
 * 依据：v1.7 §5（M-K1 行：释义字段 `definition` 来源标 non_authoritative，命中一律 triage suspected、
 * confidence single_pass、强制标「非权威释义，待核辞书」，不进 error）、§7.1 定级表、§7.2 矩阵；
 * v2.0 升级方案 §2.2 炸弹#6 / §3.3.4 M-5（**辞书 definition 禁止全书无条件字面扫描**，改按需语义触发点查）。
 *
 * 处理 M-K1 的三种条目（kind）：
 *   - 'typo_pair' / 'heteronym' / 'norm_word'（及 meta.kind 同值）→ 规范词形命中：
 *       literal = entry.text（错词 / 异形词）；newText = entry.pattern（推荐写法);
 *       KB-MK1-NORM，ruleTag 'norm_word'，confirmSeverity 'MAJOR'（§7.1 M-K1 行默认）。
 *       **行为不变**：精确字面纠错，命中即真错候选，保留全书字面扫描。
 *   - 'definition' → 辞书释义基线命中（**非权威**）：
 *       **只按需点查**（task-65 / 炸弹#6）：不再对每条 definition 词条做「词条 × 全书块」的无条件字面扫描
 *       （3 万词条 × 30 万字书稿 = 5 万+ 噪音）。仅在两类触发源出现时才对该词条点查 index.sqlite：
 *         ① 显式定义句式：「“X”是指/指的是/定义为/意指/系指…」「X，即…」「所谓 X」（块内抽取，锚点 = 句式里的 X）；
 *         ② S4 / PROOF 报出的 `concept` 候选词（由 checkKb 的 opts.conceptCandidates 传入，锚点 = 全书首次出现）。
 *       点查走 SQLite（FTS5 ftsMatch + entries 主键窄化），命中且 `entries.text === 触发词` 才出候选；
 *       无 index 的手工夹具包回退到 entries 精确过滤（只过滤 definition kind，不扫全书）。
 *       裁决口径**完全不变**：只给「非权威释义，待核辞书」候选，不对释义正确性下结论；
 *       triage 'suspected'、severity 'MINOR'、confidence 'single_pass'、ruleTag 'definition_non_authoritative'、
 *       origin 'rule' / 无 confirmState / 无 confirmSeverity（不得 BLOCKER / CRITICAL，不进 error，不进系统替换）；
 *       文案**强制**含「非权威释义，待核辞书」。
 *   - 其它 kind 由 era.ts 处理（era / place）。
 *
 * 规范词命中：origin 'rule_k'、confirmState 'pending'、triage 'suspected'、severity ≤ MAJOR、category 'compliance'；
 * 辞书 definition 命中：origin 'rule'、triage 'suspected'、severity MINOR、无 confirmState/confirmSeverity/newText、
 * 文案强制含「非权威释义，待核辞书」（§7.2），走非确认 advice 路径。basis.pack 恒必带（M-K1：effectiveFrom = null + packBuiltAt）。
 *
 * 噪音上界：按需模式的批注数 ≤ O(定义句式数 + concept 候选数)（每条触发点最多出 1 条 / 词条），
 * 与包内 definition 词条总数、书稿块数**无关**。
 */
import type { BookMap } from '../../contracts.ts'
import type { LoadedPack, PackEntry } from '../../pack/types.ts'
import { ftsMatch } from '../../pack/index-sqlite.ts'
import {
  adviceCandidate,
  basisOf,
  countEmptyLiteral,
  emptyPass,
  ruleKCandidate,
  scanLiterals,
  scannableBlocks,
  sortedEntries,
  supersedesOf,
} from './shared.ts'
import type { PackInfo, ScannableBlock } from './shared.ts'
import type { KbCtx, KbPassResult } from './types.ts'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** 辞书 definition 的强制文案。 */
export const DEFINITION_LABEL = '非权威释义，待核辞书'

/** 规范词 / 异形词类 kind。 */
export const NORM_KINDS: readonly string[] = ['typo_pair', 'heteronym', 'norm_word']

/** M-K1 的 kind 是否由本模块处理（definition 或规范词）。 */
export function isNormKind(kind: string): boolean {
  return kind === 'definition' || NORM_KINDS.includes(kind)
}

/** definition 条目是否被包标为 non_authoritative（meta.source / meta.authority）。 */
function isNonAuthoritative(entry: PackEntry): boolean {
  const m = (entry.meta ?? {}) as Record<string, unknown>
  return str(m.source) === 'non_authoritative' || str(m.authority) === 'non_authoritative'
}

function definitionGloss(entry: PackEntry): string {
  const m = (entry.meta ?? {}) as Record<string, unknown>
  const d = str(m.definition) || str(entry.pattern)
  return d
}

// ---------------------------------------------------------------- 触发源（task-65）

/** 被定义词条的字面构成：CJK / 字母 / 数字，2–16 字（排除标点、空白、引号）。 */
const TERM = '[\\u3400-\\u9fffA-Za-z0-9]{2,16}'
/** 句式 ②③ 用的短词条：2–8 字（避免把整句吞成一个"词条"）。 */
const SHORT_TERM = '[\\u3400-\\u9fffA-Za-z0-9]{2,8}'
/** 词条右边界：句读 / 空白 / 段末 / 多字定义动词（禁用裸单字 是/指/为 防止截断「实事求是」「市场行为」）。 */
const TERM_END = '(?=[，。；：、,.;:!?！？\\s]|$|是指|指的是|定义为|意指|系指|指称)'

/**
 * 显式定义句式（v2.0 §3.3.4 M-5 口径），全部带 `d`（hasIndices）取被定义词条在块内的精确区间：
 *   ① 「“X”是指 / 指的是 / 定义为 / 意指 / 系指 …」——引号内是被定义词条；
 *   ② 「X，即 …」——紧邻「即」的前置**独立语段**词条（2–8 字，且左侧不是词条字符，即段首 / 句读之后）；
 *   ③ 「所谓 X」——「所谓」后的 2–8 字词条（右侧须到句读 / 段末 / 定义动词为止）。
 * 只认这三种句式；普通行文里出现的词条**不触发**（这正是噪音的来源）。
 */
const DEFINITION_PATTERNS: readonly RegExp[] = [
  new RegExp(`[“"「『](${TERM})[”"」』]\\s*(?:是指|指的是|定义为|意指|系指)`, 'gd'),
  new RegExp(`(?<![\\u3400-\\u9fffA-Za-z0-9])(${SHORT_TERM})\\s*[,，]\\s*即`, 'gd'),
  new RegExp(`所谓\\s*(${SHORT_TERM}?)${TERM_END}`, 'gd'),
]

/** 一处 definition 触发点。 */
export interface DefinitionTrigger {
  /** 被定义 / 待核的词条字面 */
  term: string
  /** 触发来源：显式定义句式 | S4/PROOF 的 concept 候选 */
  source: 'phrase' | 'concept'
  /** 锚点（块内 UTF-16 偏移，半开区间；old === block.text.slice(charStart, charEnd)） */
  blockId: string
  charStart: number
  charEnd: number
}

/** 从单个可扫描块里抽取显式定义句式的触发点（按块内偏移升序，句式间确定性排序）。 */
function phraseTriggersInBlock(block: ScannableBlock): DefinitionTrigger[] {
  const text = block.block.text
  const out: DefinitionTrigger[] = []
  for (const re of DEFINITION_PATTERNS) {
    re.lastIndex = 0
    for (let m = re.exec(text); m !== null; m = re.exec(text)) {
      const term = m[1] ?? ''
      const range = m.indices?.[1]
      if (term === '' || !range) continue
      out.push({
        term,
        source: 'phrase',
        blockId: block.block.blockId,
        charStart: range[0]!,
        charEnd: range[1]!,
      })
      if (m[0].length === 0) re.lastIndex += 1
    }
  }
  out.sort((a, b) => a.charStart - b.charStart || a.charEnd - b.charEnd || (a.term < b.term ? -1 : a.term > b.term ? 1 : 0))
  return out
}

/** 规范化 concept 候选：去空白、去空串、去重（保首次出现序，确定性）。 */
export function normalizeConceptCandidates(list: unknown): string[] {
  if (!Array.isArray(list)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const raw of list) {
    if (typeof raw !== 'string') continue
    const t = raw.trim()
    if (t === '' || seen.has(t)) continue
    seen.add(t)
    out.push(t)
  }
  return out
}

/** concept 候选的锚点：全书（可扫描块顺序）首次出现处；不出现 → 无触发点（不点查、不出候选）。 */
function conceptTriggers(blocks: ScannableBlock[], terms: readonly string[]): DefinitionTrigger[] {
  const out: DefinitionTrigger[] = []
  for (const term of terms) {
    for (const { block } of blocks) {
      const hits = scanLiterals(block.text, [term])
      const first = hits[0]
      if (!first) continue
      out.push({ term, source: 'concept', blockId: block.blockId, charStart: first.start, charEnd: first.end })
      break
    }
  }
  return out
}

// ---------------------------------------------------------------- 按需点查（index.sqlite）

interface IndexRow {
  entryId?: unknown
  text?: unknown
  n?: unknown
}

function indexOf(pack: PackInfo): LoadedPack['index'] {
  const db = pack.pack?.index
  return db ?? undefined
}

/**
 * 点查：包内 kind='definition' 且 text === term 的 entryId 列表（升序）。
 *  - 有 index.sqlite：先走 FTS5（ftsMatch，Phase 1 已激活的索引）取候选 id，再用 entries 主键窄化到
 *    `kind='definition' AND text = ?`（精确字面），**不遍历全量 entries**；
 *    FTS 查询串含 FTS 语法字符而抛错时，退回 entries 表的精确等值查询（仍是索引表查询，不扫全书）。
 *  - 无 index（手工构造的测试夹具）：回退到 entries 精确过滤（definition kind + 字面等值）。
 */
export function lookupDefinitionIds(pack: PackInfo, term: string): string[] {
  const db = indexOf(pack)
  if (db) {
    let candidateIds: string[] = []
    try {
      candidateIds = ftsMatch(db, term)
    } catch {
      candidateIds = []
    }
    const stmt = db.prepare("SELECT entryId, text FROM entries WHERE entryId = ? AND kind = 'definition'")
    const exact = db.prepare("SELECT entryId FROM entries WHERE kind = 'definition' AND text = ? ORDER BY entryId")
    const out = new Set<string>()
    for (const id of candidateIds) {
      const row = stmt.get(id) as IndexRow | undefined
      if (row && typeof row.text === 'string' && row.text === term) out.add(String(row.entryId ?? id))
    }
    if (out.size === 0) {
      // FTS 未覆盖（短词 / 分词边界 / 含 FTS 语法字符）→ 精确等值兜底
      for (const row of exact.all(term) as IndexRow[]) out.add(String(row.entryId))
    }
    return [...out].sort()
  }
  const out: string[] = []
  for (const e of pack.entries) {
    if (str(e.kind) !== 'definition') continue
    if (str(e.text) !== term) continue
    out.push(String(e.entryId ?? ''))
  }
  return out.filter((id) => id !== '').sort()
}

/**
 * 从 entries 里只取需要的 entryId（O(entries) 时间、O(命中数) 内存；不建全量 id→entry 映射）。
 * 有 index.sqlite 时直接走 entries 主键点查，**不遍历全量 entries**（task-65 性能口径 4）。
 */
function pickEntries(pack: PackInfo, ids: ReadonlySet<string>): Map<string, PackEntry> {
  const out = new Map<string, PackEntry>()
  if (ids.size === 0) return out
  const db = indexOf(pack)
  if (db) {
    const stmt = db.prepare('SELECT entryId, packId, kind, text, pattern FROM entries WHERE entryId = ?')
    for (const id of ids) {
      const row = stmt.get(id) as Record<string, unknown> | undefined
      if (!row) continue
      out.set(id, {
        entryId: String(row.entryId ?? id),
        packId: String(row.packId ?? pack.packId),
        kind: String(row.kind ?? ''),
        ...(typeof row.text === 'string' ? { text: row.text } : {}),
        ...(typeof row.pattern === 'string' ? { pattern: row.pattern } : {}),
        meta: {},
      })
    }
    // index 只存字面 / 释义；meta（source / authority / definition / supersedes）回填自 entries（按需，只取命中的 id）
    for (const e of pack.entries) {
      const id = String(e.entryId ?? '')
      const hit = out.get(id)
      if (hit) hit.meta = e.meta ?? {}
    }
    return out
  }
  for (const e of pack.entries) {
    const id = String(e.entryId ?? '')
    if (ids.has(id) && !out.has(id)) out.set(id, e)
  }
  return out
}

/** 空字面 definition 条目计数（有 index 走 SQL 计数，不把 entries 全量搬进 JS 堆）。 */
function countEmptyDefinitions(pack: PackInfo): number {
  const db = indexOf(pack)
  if (db) {
    try {
      const row = db.prepare("SELECT COUNT(*) AS n FROM entries WHERE kind = 'definition' AND (text IS NULL OR text = '')").get() as IndexRow | undefined
      const n = Number(row?.n ?? 0)
      return Number.isFinite(n) ? n : 0
    } catch {
      // 表结构不符（不该发生）：回退到内存计数
    }
  }
  let n = 0
  for (const e of pack.entries) if (str(e.kind) === 'definition' && str(e.text) === '') n++
  return n
}

// ---------------------------------------------------------------- definition pass

function emitDefinitionCandidates(
  blocks: ScannableBlock[],
  pack: PackInfo,
  ctx: KbCtx,
  conceptCandidates: readonly string[],
  out: KbPassResult,
): void {
  // 空字面 definition 条目：仍按计数器口径登记（不再逐条进循环）
  const empty = countEmptyDefinitions(pack)
  for (let i = 0; i < empty; i++) countEmptyLiteral(ctx)

  const triggers: DefinitionTrigger[] = []
  for (const sb of blocks) triggers.push(...phraseTriggersInBlock(sb))
  triggers.push(...conceptTriggers(blocks, conceptCandidates))
  if (triggers.length === 0) return

  // 触发词 → entryId（按需点查；每个触发词只查一次）
  const terms = [...new Set(triggers.map((t) => t.term))].sort()
  const idsByTerm = new Map<string, string[]>()
  const wanted = new Set<string>()
  for (const term of terms) {
    const ids = lookupDefinitionIds(pack, term)
    idsByTerm.set(term, ids)
    for (const id of ids) wanted.add(id)
  }
  if (wanted.size === 0) return
  const entryById = pickEntries(pack, wanted)

  const seen = new Set<string>()
  for (const t of triggers) {
    for (const id of idsByTerm.get(t.term) ?? []) {
      const entry = entryById.get(id)
      if (!entry) continue
      const key = `${id}\u0001${t.blockId}\u0001${t.charStart}\u0001${t.charEnd}`
      if (seen.has(key)) continue
      seen.add(key)
      const block = blocks.find((b) => b.block.blockId === t.blockId)?.block
      if (!block) continue
      const old = block.text.slice(t.charStart, t.charEnd)
      if (old !== t.term) continue // 防御：锚点必须是触发词本身
      const basis = basisOf(pack, entry, null, supersedesOf(entry))
      const gloss = definitionGloss(entry)
      const nonAuth = isNonAuthoritative(entry)
      const via = t.source === 'phrase' ? '显式定义句式' : 'S4/PROOF concept 候选'
      out.candidates.push(adviceCandidate({
        packId: 'M-K1',
        basis,
        ruleId: 'KB-MK1-DEFINITION',
        ruleTag: 'definition_non_authoritative',
        blockId: t.blockId,
        charStart: t.charStart,
        charEnd: t.charEnd,
        old,
        message: `${DEFINITION_LABEL}：词条「${old}」命中 M-K1 辞书释义基线（非权威${nonAuth ? '' : '；包未标 non_authoritative'}；触发：${via}）${gloss ? `；基线释义：${gloss}` : ''}。须编辑对照授权辞书后再定。`,
        severity: 'MINOR',
        confidence: 'single_pass',
        note: `${DEFINITION_LABEL}；source=${nonAuth ? 'non_authoritative' : 'unspecified'}；trigger=${t.source}`,
      }))
    }
  }
}

/** M-K1 规范词 / 异形词 / 辞书 definition 检查：规范词返回 rule_k 候选，definition 返回非确认 advice 候选。 */
export function checkNorms(bm: BookMap, packs: PackInfo[], ctx: KbCtx, conceptCandidates: readonly string[] = []): KbPassResult {
  const out = emptyPass()
  const blocks = scannableBlocks(bm).list

  for (const pack of packs) {
    if (pack.packId !== 'M-K1') continue

    // 辞书 definition：按需点查（task-65 / 炸弹#6）——不再对每条词条做全书字面扫描
    emitDefinitionCandidates(blocks, pack, ctx, normalizeConceptCandidates(conceptCandidates), out)

    // 规范词 / 异形词：行为不变（精确字面纠错，保留全书扫描）
    for (const entry of sortedEntries(pack)) {
      const kind = str(entry.kind)
      if (!NORM_KINDS.includes(kind)) continue

      const wrong = str(entry.text)
      if (wrong === '') {
        countEmptyLiteral(ctx)
        continue
      }
      const right = str(entry.pattern)
      const basis = basisOf(pack, entry, null, supersedesOf(entry))
      for (const { block } of blocks) {
        for (const hit of scanLiterals(block.text, [wrong])) {
          out.candidates.push(ruleKCandidate({
            packId: 'M-K1',
            basis,
            ruleId: 'KB-MK1-NORM',
            ruleTag: kind === 'heteronym' ? 'heteronym' : 'norm_word',
            blockId: block.blockId,
            charStart: hit.start,
            charEnd: hit.end,
            old: block.text.slice(hit.start, hit.end),
            ...(right !== '' && right !== wrong ? { newText: right } : {}),
            message: `规范词命中 M-K1「${hit.literal}」${right && right !== wrong ? ` → 推荐写法「${right}」` : ''}；须编辑确认语境后采用。`,
            confirmSeverity: 'MAJOR',
            note: kind,
          }))
        }
      }
    }
  }
  return out
}
