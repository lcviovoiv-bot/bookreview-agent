/**
 * src/mechanical/kb/era.ts —— M-K1 纪年（年号/干支→公元）与地名（行政区划/历史地名）字面检查（B2-04）。
 *
 * 依据：v1.7 §5（M-K1 行）、§7.1 定级表（纪年 / 地名 / 规范词 → 默认 **MAJOR**；**仅**两种程序可判的
 * `ruleTag` 可升 BLOCKER：`era_mismatch`（纪年换算与原文相差 ≥1 年）、`place_admin_error`
 * （地名层级 / 归属错误致指代错误）；其余一律 MAJOR）、§7.2 矩阵。
 *
 * 条目（kind）：
 *   - 'era'   纪年：text = 年号 / 干支表述（如「乾隆四十年」），pattern = 换算公元（如「1775年」）。
 *       命中后看命中点 ±16 字窗口里是否写了一个公元年份（「1775年」/「(1775)」）：
 *         · 有且与换算年相差 ≥1 年 → ruleTag 'era_mismatch'、confirmSeverity 'BLOCKER'；
 *         · 无或一致            → ruleTag 'era_convert'、confirmSeverity 'MAJOR'。
 *   - 'place' 地名：text = 地名（如「北平」），pattern = 说明。
 *       命中后看紧邻语境是否与条目给的行政归属 / 层级矛盾：
 *         · 条目 meta.parent 给了归属，窗口内有「属/隶属/属于/归/位于/地处 + 行政单位」且行政区不同 → 'place_admin_error'；
 *         · 条目 meta.level 给了层级，地名后紧跟的层级字（省/市/县/区/州）与之不符 → 'place_admin_error'；
 *         · 否则 → ruleTag 'place_mention'、confirmSeverity 'MAJOR'。
 *   - 规范词 / 异形词 / 辞书 definition 在 norms.ts（同属 M-K1）。
 *
 * 命中一律：origin 'rule_k'、confirmState 'pending'、triage 'suspected'、severity 'MAJOR'（pending 上限）、
 * confidence 'certain'、category 'compliance'、basis.pack 必带（M-K1 effectiveFrom = null + packBuiltAt）。
 */
import type { BookMap } from '../../contracts.ts'
import type { PackEntry } from '../../pack/types.ts'
import {
  basisOf,
  countEmptyLiteral,
  dedupeStrings,
  emptyPass,
  ruleKCandidate,
  scanLiterals,
  scannableBlocks,
  sortedEntries,
  supersedesOf,
} from './shared.ts'
import type { PackInfo } from './shared.ts'
import type { KbCtx, KbPassResult } from './types.ts'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** 纪年上下文窗口（命中点前后各多少 UTF-16 code unit）。 */
export const ERA_CONTEXT_WINDOW = 16

/** 已算出的公元年（从 pattern / meta 里取 3–4 位年份）。 */
export function convertedYear(entry: PackEntry): number | null {
  const meta = (entry.meta ?? {}) as Record<string, unknown>
  for (const cand of [meta.gregorianYear, meta.year, entry.pattern]) {
    if (typeof cand === 'number' && Number.isFinite(cand)) return Math.trunc(cand)
    if (typeof cand === 'string') {
      const m = /(\d{3,4})\s*年?/.exec(cand)
      if (m) return Number(m[1])
    }
  }
  return null
}

/** 句读边界（用于「同句」判定）。 */
const SENTENCE_BREAK_RE = /[。！？!?；;\n]/
/** 另一处纪年式表述（年号 + 年 / 元年）——同句回退时挡在中间即不认。 */
const OTHER_ERA_RE = /(?:[一二三四五六七八九十百千零〇]{2,5}(?:元年|[一二三四五六七八九十百千零〇\d]+年))/
/** 紧邻纪年的括号内年份：后置 / 前置（「乾隆四十年（1775年）」「（1775年）乾隆四十年」）。 */
const BRACKET_YEAR_AFTER_RE = /^\s*[（(]\s*(\d{3,4})\s*年?\s*[）)]/
const BRACKET_YEAR_BEFORE_RE = /[（(]\s*(\d{3,4})\s*年?\s*[）)]\s*$/
/** 同句回退认的公元年份写法。 */
const STATED_YEAR_RE = /(\d{3,4})\s*年/g

export interface StatedYearSpan {
  year: number
  start: number
  end: number
  hasUnit: boolean
}

/**
 * 纪年表述附近写出的公元年份及精确区间（D-3 收紧）。
 * 认可两种情形，其余一律视为「无公元年份」（按 era_convert）：
 *   1. **紧邻纪年的括号内年份**：纪年字面后（或前）紧跟（可隔空白）「（1775年）」「(1775)」；
 *   2. **同句年份**：与纪年同一句、且二者之间**没有**另一处纪年表述命中（blockers）或纪年式字样。
 * 返回第一处被认可的公元年及其在原文中的精确区间；没有则 null。
 */
export function statedYearSpanNear(
  text: string,
  start: number,
  end: number,
  window = ERA_CONTEXT_WINDOW,
  blockers: { start: number; end: number }[] = [],
): StatedYearSpan | null {
  // 1) 紧邻括注
  const afterSlice = text.slice(end)
  const afterAdjacent = BRACKET_YEAR_AFTER_RE.exec(afterSlice)
  if (afterAdjacent) {
    const inner = /(\d{3,4})(\s*年)?/.exec(afterAdjacent[0])
    if (inner) {
      const s = end + afterAdjacent.index + inner.index
      return { year: Number(inner[1]), start: s, end: s + inner[0].length, hasUnit: Boolean(inner[2]) }
    }
  }
  const beforeBase = Math.max(0, start - 16)
  const beforeSlice = text.slice(beforeBase, start)
  const beforeAdjacent = BRACKET_YEAR_BEFORE_RE.exec(beforeSlice)
  if (beforeAdjacent) {
    const inner = /(\d{3,4})(\s*年)?/.exec(beforeAdjacent[0])
    if (inner) {
      const s = beforeBase + beforeAdjacent.index + inner.index
      return { year: Number(inner[1]), start: s, end: s + inner[0].length, hasUnit: Boolean(inner[2]) }
    }
  }

  // 2) 同句、中间无其他纪年
  const lo = Math.max(0, start - window)
  const hi = Math.min(text.length, end + window)
  const spans: { from: number; to: number; year: number }[] = []
  STATED_YEAR_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = STATED_YEAR_RE.exec(text)) !== null) {
    if (m.index >= lo && m.index + m[0].length <= hi) {
      spans.push({ from: m.index, to: m.index + m[0].length, year: Number(m[1]) })
    }
  }
  for (const s of spans) {
    const after = s.from >= end
    const between = after ? text.slice(end, s.from) : text.slice(s.to, start)
    if (SENTENCE_BREAK_RE.test(between)) continue
    const betweenStart = after ? end : s.to
    const betweenEnd = after ? s.from : start
    if (blockers.some((b) => b.start >= betweenStart && b.end <= betweenEnd)) continue
    if (OTHER_ERA_RE.test(between)) continue
    return { year: s.year, start: s.from, end: s.to, hasUnit: true }
  }
  return null
}

/** 纪年表述附近写出的公元年份（向后兼容便捷封装）。 */
export function statedYearNear(
  text: string,
  start: number,
  end: number,
  window = ERA_CONTEXT_WINDOW,
  blockers: { start: number; end: number }[] = [],
): number | null {
  return statedYearSpanNear(text, start, end, window, blockers)?.year ?? null
}

const ADMIN_UNIT_RE = /(?:属于|隶属|属|归|位于|地处)([\u4e00-\u9fff]{2,10}?(?:自治区|自治州|省|市|地区|盟|县|区))/
const ADMIN_SUFFIXES = ['省', '市', '县', '区', '州']

function normalizeAdmin(s: string): string {
  return s.replace(/\s+/g, '').replace(/[（）()]/g, '').trim()
}

/**
 * 地名归属 / 层级是否与该条目给的行政信息矛盾（只看紧邻字面，程序可判）。
 * 返回矛盾说明；无矛盾返回 null。
 */
export function placeAdminConflict(entry: PackEntry, text: string, start: number, end: number): string | null {
  const meta = (entry.meta ?? {}) as Record<string, unknown>
  const parentRaw = str(meta.parent) || str(meta.adminParent) || str(meta.belongsTo)
  const levelRaw = str(meta.level)

  if (parentRaw !== '') {
    const parent = normalizeAdmin(parentRaw)
    const windowText = text.slice(end, Math.min(text.length, end + 16))
    const m = ADMIN_UNIT_RE.exec(windowText)
    if (m) {
      const got = normalizeAdmin(m[1] ?? '')
      if (got !== '' && got !== parent && !parent.includes(got) && !got.includes(parent)) {
        return `地名归属与该条目记载的行政归属矛盾（条目：${parentRaw}；文中：${m[0]}）`
      }
    }
  }
  if (levelRaw !== '') {
    const nextCh = text[end] ?? ''
    if (ADMIN_SUFFIXES.includes(nextCh) && nextCh !== levelRaw) {
      return `地名层级与该条目记载的层级矛盾（条目层级：${levelRaw}；文中：${str(entry.text)}${nextCh}）`
    }
  }
  return null
}

/** M-K1 纪年 / 地名检查：返回 rule_k 候选。 */
export function checkEra(bm: BookMap, packs: PackInfo[], ctx: KbCtx): KbPassResult {
  const out = emptyPass()
  const blocks = scannableBlocks(bm).list

  for (const pack of packs) {
    if (pack.packId !== 'M-K1') continue
    for (const entry of sortedEntries(pack)) {
      const kind = str(entry.kind)
      if (kind !== 'era' && kind !== 'place') continue
      const literal = str(entry.text)
      if (literal === '') {
        countEmptyLiteral(ctx)
        continue
      }
      const basis = basisOf(pack, entry, null, supersedesOf(entry))

      if (kind === 'era') {
        const greg = convertedYear(entry)
        const note = str((entry.meta ?? {}).note)
        // 同包全部纪年字面（含本条目）：同句回退时用来判断「二者间是否夹着另一处纪年命中」（D-3）。
        const allEraLits = dedupeStrings(pack.entries.filter((e) => str(e.kind) === 'era').map((e) => str(e.text)))
        for (const { block } of blocks) {
          const allEraHits = allEraLits.length > 0 ? scanLiterals(block.text, allEraLits) : []
          for (const hit of scanLiterals(block.text, [literal])) {
            const blockers = allEraHits.filter((h) => !(h.start === hit.start && h.end === hit.end))
            const statedSpan = statedYearSpanNear(block.text, hit.start, hit.end, ERA_CONTEXT_WINDOW, blockers)
            const stated = statedSpan?.year ?? null
            const mismatch = statedSpan !== null && greg !== null && Math.abs(statedSpan.year - greg) >= 1
            // 纪年错配时，把锚点和替换目标精准落在写错的公元年份（如「1776年」→「1775年」），绝不覆盖「乾隆四十年」本身
            const anchorStart = mismatch ? statedSpan.start : hit.start
            const anchorEnd = mismatch ? statedSpan.end : hit.end
            const replacement = mismatch && greg !== null ? (statedSpan.hasUnit ? `${greg}年` : String(greg)) : undefined
            out.candidates.push(ruleKCandidate({
              packId: 'M-K1',
              basis,
              ruleId: 'KB-MK1-ERA',
              ruleTag: mismatch ? 'era_mismatch' : 'era_convert',
              blockId: block.blockId,
              charStart: anchorStart,
              charEnd: anchorEnd,
              old: block.text.slice(anchorStart, anchorEnd),
              ...(replacement !== undefined ? { newText: replacement } : {}),
              message: mismatch
                ? `纪年换算与原文相差 ${Math.abs((stated as number) - (greg as number))} 年：「${hit.literal}」对应公元 ${greg} 年，文中写作 ${stated} 年${note ? `（${note}）` : ''}。`
                : `纪年表述命中 M-K1「${hit.literal}」${greg !== null ? `（对应公元 ${greg} 年）` : ''}${note ? `；${note}` : ''}；须编辑核对纪年换算。`,
              severity: 'MAJOR',
              confidence: 'certain',
              confirmSeverity: mismatch ? 'BLOCKER' : 'MAJOR',
              ...(mismatch ? { note: `era_mismatch：stated=${stated} converted=${greg}` } : {}),
            }))
          }
        }
        continue
      }

      // place
      const expectedModern = /^([^\s（(，,；;]+)/.exec(str(entry.pattern).trim())?.[1] ?? ''
      for (const { block } of blocks) {
        for (const hit of scanLiterals(block.text, [literal])) {
          const conflict = placeAdminConflict(entry, block.text, hit.start, hit.end)
          // D-106：若无行政层级冲突，且原文紧随旧地名后已规范括注「（今××）」并与条目现名一致（如「北平（今北京）」），则不重复告警；
          // 若未加括注（「北平的秋天最美。」）或括注现名与条目不符（「北平（今南京）」），仍照常产出 place_mention 供核对
          if (conflict === null) {
            const tail = block.text.slice(hit.end, hit.end + 16)
            const mNow = /^[（(]今([^）)\s]+)[）)]/.exec(tail)
            if (mNow && mNow[1] && (!expectedModern || mNow[1] === expectedModern)) continue
          }
          out.candidates.push(ruleKCandidate({
            packId: 'M-K1',
            basis,
            ruleId: 'KB-MK1-PLACE',
            ruleTag: conflict !== null ? 'place_admin_error' : 'place_mention',
            blockId: block.blockId,
            charStart: hit.start,
            charEnd: hit.end,
            old: block.text.slice(hit.start, hit.end),
            message: conflict !== null
              ? `地名层级 / 归属错误：「${hit.literal}」——${conflict}。`
              : `地名表述命中 M-K1「${hit.literal}」（${str(entry.pattern) || '条目未给说明'}）；须编辑核对地名层级与归属。`,
            severity: 'MAJOR',
            confidence: 'certain',
            confirmSeverity: conflict !== null ? 'BLOCKER' : 'MAJOR',
            ...(conflict !== null ? { note: 'place_admin_error' } : {}),
          }))
        }
      }
    }
  }
  return out
}
