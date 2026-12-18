/**
 * src/mechanical/kb/law.ts —— M-K3 法规：名称 / 文号 / 条款号 / 时效（B2-04）。
 *
 * 依据：v1.7 §5（M-K3 行）、§7.1 定级表（法规名称 / 文号 / 条款 / 时效 → 确认后 BLOCKER）、§7.2 矩阵。
 *
 * 只做字面可判定项（条目 kind='law'，meta：{ effectiveFrom, docNo, article, status, lawName, text, articles? }）：
 *   1. 法规名称（text / meta.lawName）命中 → KB-MK3-LAW-NAME，ruleTag 'law_name'。
 *   2. 文号（meta.docNo / pattern）命中 → KB-MK3-LAW-DOCNO，ruleTag 'law_docno'。
 *   3. 条款号（meta.article 的条号部分）命中 → KB-MK3-LAW-ARTICLE，ruleTag 'law_article'。
 *   4. 时效：meta.status 含「废止 / 失效」→ 命中同条时 ruleTag 'law_repealed'；
 *      meta.supersededBy / meta.supersedes 非空 → ruleTag 'law_superseded'（旧版本表述）。
 *   5. 条款号存在性：块内出现法规名称、且块内引用的「第…条」不在该条目已知条款集合（meta.articles，
 *      缺省 [meta.article]）里 → KB-MK3-LAW-ARTICLE-MISSING，ruleTag 'law_article_not_found'。
 *
 * 命中一律：origin 'rule_k'、confirmState 'pending'、triage 'suspected'、severity 'MAJOR'（pending 上限）、
 * confidence 'certain'、category 'compliance'、confirmSeverity 'BLOCKER'、basis.pack 必带。
 * 按包规则：M-K3 effectiveFrom 必填，缺失 / 非法 → 跳过该条目并计 entriesMissingDate；
 * effectiveFrom > asOf 的条目忽略并计 entriesAfterAsOf。
 */
import type { BookMap } from '../../contracts.ts'
import type { PackEntry } from '../../pack/types.ts'
import {
  basisOf,
  countAfterAsOf,
  countMissingDate,
  dedupeStrings,
  effectiveFromOf,
  emptyPass,
  findOccurrences,
  ruleKCandidate,
  scanLiterals,
  scannableBlocks,
  sortedEntries,
  supersedesOf,
} from './shared.ts'
import type { PackInfo } from './shared.ts'
import type { KbCtx, KbPassResult } from './types.ts'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** 条号部分：'第二十四条（合理使用）' → '第二十四条'；'第二百零一条之一' 保留整段。 */
export function articleNumber(text: string): string {
  const m = /第[一二三四五六七八九十百千零〇\d]+条(?:之[一二三四五六七八九十]+)?/.exec(text ?? '')
  return m ? m[0] : ''
}

/** 块内全部「第…条」引用（含条号与偏移）。 */
export function articlesInBlock(text: string): { start: number; end: number; value: string }[] {
  const out: { start: number; end: number; value: string }[] = []
  const re = /第[一二三四五六七八九十百千零〇\d]+条(?:之[一二三四五六七八九十]+)?/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) out.push({ start: m.index, end: m.index + m[0].length, value: m[0] })
  return out
}

/** 条目已知条款号集合（meta.articles[] + meta.article 的条号部分）。 */
function knownArticles(entry: PackEntry): string[] {
  const meta = (entry.meta ?? {}) as Record<string, unknown>
  const out: string[] = []
  if (Array.isArray(meta.articles)) {
    for (const a of meta.articles) if (typeof a === 'string' && a.trim() !== '') out.push(articleNumber(a) || a.trim())
  } else if (typeof meta.articles === 'string' && meta.articles !== '') {
    out.push(articleNumber(meta.articles) || meta.articles)
  }
  const art = articleNumber(str(meta.article))
  if (art !== '') out.push(art)
  return dedupeStrings(out)
}

/** 时效状态是否已废止 / 失效。 */
function isRepealed(entry: PackEntry): boolean {
  const meta = (entry.meta ?? {}) as Record<string, unknown>
  const status = `${str(meta.status)}${str(meta.validity)}${str(meta.state)}`
  return /废止|失效/.test(status)
}

/** 是否已被新版本取代（旧版本表述）。 */
function supersededBy(entry: PackEntry): string | null {
  const meta = (entry.meta ?? {}) as Record<string, unknown>
  for (const k of ['supersededBy', 'supersedes']) {
    const v = meta[k]
    if (typeof v === 'string' && v.trim() !== '') return v.trim()
    if (v === true) return 'superseded'
  }
  return null
}

/** M-K3 法规检查：返回 rule_k 候选。 */
export function checkLaw(bm: BookMap, packs: PackInfo[], ctx: KbCtx): KbPassResult {
  const out = emptyPass()
  const blocks = scannableBlocks(bm).list

  for (const pack of packs) {
    if (pack.packId !== 'M-K3') continue
    for (const entry of sortedEntries(pack)) {
      if (str(entry.kind) !== 'law') continue
      const ef = effectiveFromOf('M-K3', entry)
      if (!ef.ok || ef.value === null) {
        countMissingDate(ctx, 'M-K3', entry)
        continue
      }
      if (ef.value > ctx.asOf) {
        countAfterAsOf(ctx, 'M-K3', entry, ef.value)
        continue
      }
      const meta = (entry.meta ?? {}) as Record<string, unknown>
      const lawName = dedupeStrings([str(meta.lawName), str(entry.text)])
      const docNo = dedupeStrings([str(meta.docNo), str(entry.pattern)])
      const artText = str(meta.article)
      const repealed = isRepealed(entry)
      const supBy = supersededBy(entry)
      const basis = basisOf(pack, entry, ef.value, supersedesOf(entry))
      const known = knownArticles(entry)

      // 1) 法规名称
      if (lawName.length > 0) {
        for (const { block } of blocks) {
          for (const hit of scanLiterals(block.text, lawName)) {
            const baseTag = repealed ? 'law_repealed' : supBy !== null ? 'law_superseded' : 'law_name'
            out.candidates.push(ruleKCandidate({
              packId: 'M-K3',
              basis,
              ruleId: 'KB-MK3-LAW-NAME',
              ruleTag: baseTag,
              blockId: block.blockId,
              charStart: hit.start,
              charEnd: hit.end,
              old: block.text.slice(hit.start, hit.end),
              message: repealed
                ? `法规名称命中 M-K3「${hit.literal}」：该条目状态为「${str(meta.status) || '已废止/失效'}」，引用已废止法规须编辑确认。`
                : supBy !== null
                  ? `法规名称命中 M-K3「${hit.literal}」：该条目已被 ${supBy} 取代，引用旧版本须编辑确认。`
                  : `法规名称命中 M-K3「${hit.literal}」（施行 ${ef.value ?? '—'}，${str(meta.status) || '状态未记'}）；须编辑确认名称全称与现行版本。`,
              confirmSeverity: 'BLOCKER',
              note: `effectiveFrom=${ef.value}`,
            }))
          }
        }
      }

      // 2) 文号
      if (docNo.length > 0) {
        for (const { block } of blocks) {
          for (const hit of scanLiterals(block.text, docNo)) {
            out.candidates.push(ruleKCandidate({
              packId: 'M-K3',
              basis,
              ruleId: 'KB-MK3-LAW-DOCNO',
              ruleTag: 'law_docno',
              blockId: block.blockId,
              charStart: hit.start,
              charEnd: hit.end,
              old: block.text.slice(hit.start, hit.end),
              message: `法规文号命中 M-K3「${hit.literal}」（对应 ${lawName[0] ?? str(entry.entryId)}）；须编辑核对文号与现行版本。`,
              confirmSeverity: 'BLOCKER',
            }))
          }
        }
      }

      // 3) 条款号（该条目记载的条款）
      //    口径：**条款号存在性**（「第…条」不属于该条目已知条款 → law_article_not_found）；
      //    「该条目记载的条款号」本身出现在稿件里只是合规提示（ruleTag 'law_article'），
      //    不与「条款号落空」重复计数（同一 (block, 条号) 只出 1 条：落空优先）。
      const knownLower = known.join('、')
      const artRe = /第[一二三四五六七八九十百千零〇\d]+条(?:之[一二三四五六七八九十]+)?/g
      for (const { block } of blocks) {
        const nameHits = scanLiterals(block.text, lawName)
        if (nameHits.length === 0) continue
        let m: RegExpExecArray | null
        artRe.lastIndex = 0
        while ((m = artRe.exec(block.text)) !== null) {
          const aStart = m.index
          const aEnd = m.index + m[0].length
          const value = m[0]
          const found = known.includes(value)
          out.candidates.push(ruleKCandidate({
            packId: 'M-K3',
            basis,
            ruleId: found ? 'KB-MK3-LAW-ARTICLE' : 'KB-MK3-LAW-ARTICLE-MISSING',
            ruleTag: found ? 'law_article' : 'law_article_not_found',
            blockId: block.blockId,
            charStart: aStart,
            charEnd: aEnd,
            old: block.text.slice(aStart, aEnd),
            message: found
              ? `条款号命中 M-K3「${value}」（${lawName[0] ?? ''} ${artText}）；须编辑确认条款号与条款原文。`
              : `条款号「${value}」未见于 M-K3 条目 ${String(entry.entryId ?? '')} 的已知条款（${knownLower}）；请编辑核对条款号是否落空。`,
            confirmSeverity: 'BLOCKER',
            note: found ? `article=${artText}` : `law=${lawName[0] ?? ''}`,
          }))
        }
      }
    }
  }
  return out
}

/** 供调试：找法规名称在块内的首次出现位置。 */
export function firstLawMention(bm: BookMap, lawName: string): { blockId: string; start: number; end: number } | null {
  for (const { block } of scannableBlocks(bm).list) {
    const occ = findOccurrences(block.text, lawName)
    if (occ.length > 0) return { blockId: block.blockId, start: occ[0]!.start, end: occ[0]!.end }
  }
  return null
}
