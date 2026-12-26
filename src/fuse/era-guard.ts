/**
 * src/fuse/era-guard.ts —— 确定性「年号 + 括注公元年份」换算护栏（D-075）。
 *
 * 背景：模型通道可能把确定的纪年换算错误（如「乾隆四十年（1776年）」，乾隆元年=1736 → 应为 1775）
 * 降级成 MINOR「可改可不改」，或把说明文字误填进 suggestedEdit。本模块按程序可判的纪年表
 * 对 review.json 的每条评论做后校验：
 *   · 模型 / rule_k 候选（待确认 B 类）：遵守红线 #3，快照仍为 suspected / 最高 MAJOR，
 *     但挂 `ruleTag:'era_mismatch'` + `confirmSeverity:'BLOCKER'`，确认后由 defaultConfirmSeverity 升 BLOCKER；
 *     同时强制修正 suggestedEdit 为只含换算后的公元年份，锚点收窄到写错的年份，依据留在说明栏。
 *   · 已确认（editorState: edited/adopted 或 confirmState: confirmed）的条目：不重复改写。
 * 与 M-K1 知识包 era_mismatch 同源（src/mechanical/kb/era.ts 的 confirmSeverity='BLOCKER'）。
 */
import type { BookMap, ReviewComment, Severity } from '../contracts.ts'

/** 年号 → 元年公元年（与知识包 M-K1 纪年条目一致；只收程序可判的确定换算）。 */
export const REIGN_START_YEAR: Readonly<Record<string, number>> = {
  乾隆: 1736,
  康熙: 1662,
  雍正: 1723,
  嘉庆: 1796,
  道光: 1821,
  咸丰: 1851,
  同治: 1862,
  光绪: 1875,
  宣统: 1909,
  顺治: 1644,
  崇祯: 1628,
  万历: 1573,
  嘉靖: 1522,
  洪武: 1368,
  永乐: 1403,
}

const CN_DIGIT: Readonly<Record<string, number>> = {
  〇: 0, 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9,
}
const CN_UNIT: Readonly<Record<string, number>> = { 十: 10, 百: 100, 千: 1000 }

/** 解析「四十」「二十三」「元年」「四十年」中的年序；元年 = 1。失败返回 null。 */
export function parseReignYear(s: string): number | null {
  if (s === '元') return 1
  let total = 0
  let cur = 0
  let matched = false
  for (const ch of s) {
    if (ch in CN_DIGIT) { cur = CN_DIGIT[ch]!; matched = true }
    else if (ch in CN_UNIT) { total += (cur === 0 ? 1 : cur) * CN_UNIT[ch]!; cur = 0; matched = true }
    else return null
  }
  if (!matched) return null
  return total + cur
}

/** 年号 + 年序 + 紧邻括注公元年份（后置或前置）；年号限定为表内年号，避免贪婪吞掉年序。 */
const REIGN_KEYS = Object.keys(REIGN_START_YEAR).sort((a, b) => b.length - a.length).join('|')
const REIGN_RE = new RegExp(`(${REIGN_KEYS})(元|[〇零一二两三四五六七八九十百千]{1,5})年?\\s*[（(]\\s*(\\d{3,4})\\s*(年)?\\s*[）)]`, 'g')
const REIGN_BEFORE_RE = new RegExp(`[（(]\\s*(\\d{3,4})\\s*(年)?\\s*[）)]\\s*(${REIGN_KEYS})(元|[〇零一二两三四五六七八九十百千]{1,5})年?`, 'g')

export interface EraMismatch {
  /** 写错的公元年份在块内的精确区间 */
  start: number
  end: number
  /** 文中所写年份 */
  stated: number
  /** 按年号换算应为的年份 */
  expected: number
  hasUnit: boolean
  reign: string
  reignYearText: string
}

/** 在块文本中找「年号N年（YYYY年）」且换算不一致的确定性错误（可多个）。 */
export function findEraMismatches(text: string): EraMismatch[] {
  const out: EraMismatch[] = []
  const push = (start: number, end: number, stated: number, expected: number, hasUnit: boolean, reign: string, reignYearText: string): void => {
    if (stated === expected || stated < 1000 || stated > 9999) return
    if (out.some(x => x.start === start && x.end === end)) return
    out.push({ start, end, stated, expected, hasUnit, reign, reignYearText })
  }
  REIGN_RE.lastIndex = 0
  let m: RegExpExecArray | null
  while ((m = REIGN_RE.exec(text)) !== null) {
    const base = REIGN_START_YEAR[m[1]!]
    if (base === undefined) continue
    const ord = parseReignYear(m[2]!)
    if (ord === null || ord < 1) continue
    const stated = Number(m[3]!)
    const bracketAt = m[0].indexOf('（') >= 0 ? m[0].indexOf('（') : m[0].indexOf('(')
    const innerStart = m.index + bracketAt + 1
    const ws = /^\s*/.exec(text.slice(innerStart))![0].length
    const g = innerStart + ws
    push(g, g + m[3]!.length + (m[4] ? m[4].length : 0), stated, base + ord - 1, Boolean(m[4]), m[1]!, m[2]!)
  }
  REIGN_BEFORE_RE.lastIndex = 0
  while ((m = REIGN_BEFORE_RE.exec(text)) !== null) {
    const base = REIGN_START_YEAR[m[3]!]
    if (base === undefined) continue
    const ord = parseReignYear(m[4]!)
    if (ord === null || ord < 1) continue
    const stated = Number(m[1]!)
    const g = m.index + (m[0].startsWith('（') || m[0].startsWith('(') ? 1 : 0) + /^\s*/.exec(text.slice(m.index + 1))![0].length
    push(g, g + m[1]!.length + (m[2] ? m[2].length : 0), stated, base + ord - 1, Boolean(m[2]), m[3]!, m[4]!)
  }
  return out.sort((a, b) => a.start - b.start)
}

/** 由 mismatch 反查其年号文本（用于确认评论是否确指该纪年）。 */
function hitReign(m: EraMismatch, text: string): string {
  // 锚点前最近的表内年号
  const before = text.slice(Math.max(0, m.start - 12), m.start)
  for (const k of Object.keys(REIGN_START_YEAR).sort((a, b) => b.length - a.length)) {
    if (before.includes(k)) return k
  }
  return ''
}

/** 把块内偏移投影到评论的 book 锚点是否覆盖该错误年份区间。 */
function commentCovers(comment: ReviewComment, start: number, end: number): boolean {
  const loc = comment.location?.book
  if (!loc || typeof loc.charStart !== 'number' || typeof loc.charEnd !== 'number') return false
  return loc.charStart <= start && loc.charEnd >= end
}

/**
 * 对 review.json 的 comments 应用纪年换算护栏（原地修正并返回修正条数）。
 * 命中条件：评论锚点覆盖块内某处确定性 `era_mismatch`。
 * 已处理（resolutions 的 edited/adopted 等）不动；只修正仍开放的批注。
 */
export function applyEraGuard(doc: { comments: ReviewComment[] }, bm: BookMap | null | undefined): number {
  const blocks = new Map<string, string>()
  for (const b of bm?.blocks ?? []) {
    if (b && typeof b.blockId === 'string' && typeof b.text === 'string') blocks.set(b.blockId, b.text)
  }
  let fixed = 0
  for (const c of doc.comments ?? []) {
    const loc = c.location?.book
    if (!loc || typeof loc.blockId !== 'string') continue
    const text = blocks.get(loc.blockId)
    if (!text) continue
    const mismatches = findEraMismatches(text)
    // 严格限定：仅当评论锚点覆盖错误年份，或评论文本明确指向该年号/错误年份时才纠正。
    // 绝不能把同块内「地名 / 文献 / 机构」等无关批注误改成纪年问题（D-077 修复）。
    const words = `${c.summary ?? ''} ${c.bodyMarkdown ?? ''}`
    const covered = mismatches.find(m => commentCovers(c, m.start, m.end))
    const related = covered ?? (mismatches.length === 1 && (() => {
      const only = mismatches[0]!
      const reign = hitReign(only, text)
      return reign.length > 0 && words.includes(reign) && words.includes(String(only.stated))
    })() ? mismatches[0] : undefined)
    const hit = related
    if (!hit) continue
    const expectedText = hit.hasUnit ? `${hit.expected}年` : String(hit.expected)
    const basisNote = `${hit.reign}元年为${REIGN_START_YEAR[hit.reign]}年，${hit.reign}${hit.reignYearText === '元' ? '元年' : `${hit.reignYearText}年`}对应当为${hit.expected}年`
    const detail = `${hit.reign}${hit.reignYearText === '元' ? '元年' : `${hit.reignYearText}年`}（${hit.stated}年）纪年换算不一致：${basisNote}，文中写作${hit.stated}年。`
    // 红线 #3：未确认 B 类快照最高 MAJOR / suspected；确认后由 confirmSeverity 升 BLOCKER
    c.severity = 'MAJOR'
    c.triage = 'suspected'
    c.confidence = 'certain'
    c.actionPolicy = 'confirm'
    c.category = 'compliance'
    c.ruleTag = 'era_mismatch'
    ;(c as ReviewComment & { confirmSeverity?: Severity }).confirmSeverity = 'BLOCKER'
    c.summary = detail
    c.bodyMarkdown = `${detail}\n\n${basisNote}；建议将「${hit.stated}${hit.hasUnit ? '年' : ''}」改为「${expectedText}」。`
    c.suggestedEdit = { kind: 'replace', text: expectedText }
    loc.charStart = hit.start
    loc.charEnd = hit.end
    if (loc.quoteSelector) loc.quoteSelector.exact = text.slice(hit.start, hit.end)
    fixed++
  }
  return fixed
}
