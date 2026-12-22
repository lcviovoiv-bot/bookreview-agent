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
 *      · D-1：条款号**就近归属**到最近的法规名称（仅当归属结果 === 本条目法规名称时才判）；
 *        归属不明（与任何法规名称的距离都超过 LAW_ARTICLE_WINDOW，或中间夹着另一部《…》书名号）→ 跳过。
 *      · D-2：条目没有任何条款元数据（knownArticles 为空）→ 不做条款号存在性判定（不报落空），只 warn。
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
  warnOnce,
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

/** 「第…条」归属窗口：条款号与法规名称字面之间的距离上限（UTF-16 code unit）。 */
export const LAW_ARTICLE_WINDOW = 20

/**
 * 把块内一个条款号就近归属到法规名称字面（D-1）：
 *  - 取**最近的前置**法规名称字面，且条款号须落在它之后的 window 字窗口内；
 *  - 若二者之间出现另一个「《」（夹着别的书名的法规）→ 归属不明 → null；
 *  - 归属不明 → null（调用方跳过，不报 law_article_not_found）。
 * 只认「名称之后的条款号」（不向后回退找名称），避免「第五十七条……见《某法》」被错挂。
 */
export function attributeArticleToLaw(
  text: string,
  aStart: number,
  mentions: { start: number; end: number; literal: string }[],
  window = LAW_ARTICLE_WINDOW,
): string | null {
  let prev: { start: number; end: number; literal: string } | null = null
  for (const m of mentions) {
    if (m.end <= aStart && (prev === null || m.end > prev.end)) prev = m
  }
  if (prev === null) return null
  if (aStart - prev.end > window) return null
  if (text.slice(prev.end, aStart).includes('《')) return null
  return prev.literal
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
    // 全包法规名称字面（含缺日期 / 晚于 asOf 的条目）：只用于把「第…条」就近归属到正确的法规（D-1）。
    const allLawNames = dedupeStrings(pack.entries.flatMap((e) => {
      if (str(e.kind) !== 'law') return []
      const em = (e.meta ?? {}) as Record<string, unknown>
      return [str(em.lawName), str(e.text)]
    }))
    for (const entry of sortedEntries(pack)) {
      if (str(entry.kind) !== 'law') continue
      const ef = effectiveFromOf('M-K3', entry)
      if (!ef.ok || ef.value === null) {
        countMissingDate(ctx, 'M-K3', entry)
        continue
      }
      if (ef.value > ctx.asOf) {
        countAfterAsOf(ctx)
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
      let lawNameMatched = false
      if (lawName.length > 0) {
        for (const { block } of blocks) {
          for (const hit of scanLiterals(block.text, lawName)) {
            lawNameMatched = true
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
      //    D-1：条款号就近归属（只判归属到本条目法规名称的「第…条」；归属不明跳过）。
      //    D-2：known 为空（条目无条款元数据）→ 不做存在性判定，只 warn。
      if (known.length === 0) {
        // 仅当稿件实际命中该法规名称时才告警，避免 3 万+ 条全量 M-K3 包对未提及法规刷屏告警
        if (lawNameMatched) {
          warnOnce(ctx, `M-K3 ${String(entry.entryId ?? '')}: 条目没有条款元数据（meta.articles / meta.article 为空）→ 跳过条款号存在性判定`)
        }
        continue
      }
      const knownLower = known.join('、')
      for (const { block } of blocks) {
        const nameHits = scanLiterals(block.text, lawName)
        if (nameHits.length === 0) continue
        const mentions = scanLiterals(block.text, allLawNames)
        for (const art of articlesInBlock(block.text)) {
          const owner = attributeArticleToLaw(block.text, art.start, mentions)
          if (owner === null || !lawName.includes(owner)) continue
          const aStart = art.start
          const aEnd = art.end
          const value = art.value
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
