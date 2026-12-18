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

/** 窗口内写出的公元年份（第一处）。 */
export function statedYearNear(text: string, start: number, end: number, window = ERA_CONTEXT_WINDOW): number | null {
  const before = text.slice(Math.max(0, start - window), start)
  const after = text.slice(end, Math.min(text.length, end + window))
  for (const part of [after, before]) {
    const m = /(\d{3,4})\s*年/.exec(part)
    if (m) return Number(m[1])
  }
  return null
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
        for (const { block } of blocks) {
          for (const hit of scanLiterals(block.text, [literal])) {
            const stated = statedYearNear(block.text, hit.start, hit.end)
            const mismatch = stated !== null && greg !== null && Math.abs(stated - greg) >= 1
            out.candidates.push(ruleKCandidate({
              packId: 'M-K1',
              basis,
              ruleId: 'KB-MK1-ERA',
              ruleTag: mismatch ? 'era_mismatch' : 'era_convert',
              blockId: block.blockId,
              charStart: hit.start,
              charEnd: hit.end,
              old: block.text.slice(hit.start, hit.end),
              ...(greg !== null && mismatch ? { newText: `${greg}年` } : {}),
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
      for (const { block } of blocks) {
        for (const hit of scanLiterals(block.text, [literal])) {
          const conflict = placeAdminConflict(entry, block.text, hit.start, hit.end)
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
