/**
 * src/mechanical/rules/style.ts —— 体例类文本规则（CONTRACTS §3 冻结 ruleId）。
 *
 * R-SPACE-CJK-LATIN  中文与英文 / 数字之间空格（params.mode: 'on'|'off'，默认 on）
 * R-SPACE-REDUNDANT  行首行尾空白、句中连续多空格（不含段首缩进）
 * R-NUM-THOUSAND     四位以上数字千分位（排除年份 / 编号 / 页码 / 文号 / 电话 / 小数）
 * R-UNIT-SPACE       数字与单位间空格；℃ / % / ° 形态（单位表 lexicon/单位表.tsv）
 * R-SEQ-STYLE        序号层级统一（params.pattern 如 ['一、','（一）','1.','（1）']，默认 1、→1.）
 * R-DATE-FORMAT      2026.12.18 / 2026/12/18 → 2026年12月18日（排除版本号 / 编号 / 文号 / 页码）
 * R-REF-GBT7714      题录著录（轻量：标点与字段分隔；不够格不报）
 */
import type { Lexicon, RuleHit, RuleParams, TextRule, UnitEntry } from '../types.ts'
import { getDefaultLexicon } from '../lexicon.ts'
import {
  applyExcludes,
  escapeRegExp,
  finalizeHits,
  isAsciiAlnum,
  isAsciiLetter,
  isCjk,
  isDigit,
  mkHit,
  paramString,
  paramStringArray,
  protectedSpans,
  rangeTouchesSpans,
} from './shared.ts'

const CAT_STYLE = 'style'

// ---------------------------------------------------------------- R-SPACE-CJK-LATIN

function scanSpaceCjkLatin(text: string, params?: RuleParams): RuleHit[] {
  const mode = paramString(params, 'mode') === 'off' ? 'off' : 'on'
  const spans = protectedSpans(text)
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }

  if (mode === 'on') {
    // 找所有「汉字 ↔ ASCII 字母数字」直接相邻的边界；每个边界覆盖 [i-1, i+1) 两个字符；
    // 相邻边界（如「中A中」）合并为一个 hit，保证一遍应用后幂等。
    // 编号 / 日期习惯写法不拆：第3章、图1-1、2026年、12月
    const CJK_PREFIX = '第图表格式卷期页章节条款项版次'
    const CJK_SUFFIX = '年月日号章节页条卷期项版次倍'
    const boundaries: number[] = []
    for (let i = 1; i < text.length; i++) {
      const a = text[i - 1]!
      const b = text[i]!
      const cjkAlnum = (isCjk(a) && isAsciiAlnum(b)) || (isAsciiAlnum(a) && isCjk(b))
      if (!cjkAlnum) continue
      if (isCjk(a) && CJK_PREFIX.includes(a)) continue
      if (isCjk(a) && CJK_SUFFIX.includes(a)) continue
      if (isAsciiAlnum(a) && CJK_SUFFIX.includes(b)) continue
      if (rangeTouchesSpans(spans, i - 1, i + 1)) continue
      boundaries.push(i)
    }
    // 合并重叠的 [b-1, b+1) 区间
    const groups: Array<{ start: number; end: number; bs: number[] }> = []
    for (const b of boundaries) {
      const s = b - 1
      const e = b + 1
      const last = groups[groups.length - 1]
      if (last && s < last.end) {
        last.end = Math.max(last.end, e)
        last.bs.push(b)
      } else {
        groups.push({ start: s, end: e, bs: [b] })
      }
    }
    for (const g of groups) {
      const bs = new Set(g.bs)
      let nt = ''
      for (let x = g.start; x < g.end; x++) {
        if (x > g.start && bs.has(x)) nt += ' '
        nt += text[x]
      }
      hits.push(mkHit('R-SPACE-CJK-LATIN', text, g.start, g.end, nt, '中文与英文 / 数字之间应加一个空格', CAT_STYLE, d))
    }
  } else {
    // off：删除中文与英文 / 数字之间的空白（单行空格；跨行不动）
    const re = /[ \t]+/g
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      const s = m.index
      const e = s + m[0].length
      if (rangeTouchesSpans(spans, s, e)) continue
      const l = text[s - 1]
      const r = text[e]
      const oneSideCjkAlnum =
        (isCjk(l) && isAsciiAlnum(r)) || (isAsciiAlnum(l) && isCjk(r))
      if (!oneSideCjkAlnum) continue
      hits.push(mkHit('R-SPACE-CJK-LATIN', text, s, e, '', '中文与英文 / 数字之间不应留空格', CAT_STYLE, d))
    }
  }
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_SPACE_CJK_LATIN: TextRule = {
  ruleId: 'R-SPACE-CJK-LATIN',
  nameZh: '中英文空格',
  category: CAT_STYLE,
  scan: scanSpaceCjkLatin,
  describe: () => ({ params: ['mode', 'exclude'], defaultExclude: ['代码', '网址', '邮箱', '编号 / 日期习惯写法（第3章、图1-1、2026年）'] }),
}

// ---------------------------------------------------------------- R-SPACE-REDUNDANT

function scanSpaceRedundant(text: string, params?: RuleParams): RuleHit[] {
  const spans = protectedSpans(text)
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }

  const lines = text.split('\n')
  let off = 0
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!
    const lineStart = off
    off += line.length + 1

    if (line.trim() === '') continue // 空行不算

    // 行首空白：块首行（段首缩进）一律不报；其余行只报 ASCII 空格 / 制表符（全角缩进视为有意）
    let lead = 0
    while (lead < line.length && (line[lead] === ' ' || line[lead] === '\t')) lead++
    if (li > 0 && lead > 0 && !rangeTouchesSpans(spans, lineStart, lineStart + lead)) {
      hits.push(mkHit('R-SPACE-REDUNDANT', text, lineStart, lineStart + lead, '', '行首不应留空白', CAT_STYLE, d))
    }
    const contentStart = li > 0 ? lead : (() => {
      // 块首行：跳过已存在的前导空白（段首缩进），从正文开始找
      let i = 0
      while (i < line.length && (line[i] === ' ' || line[i] === '\t' || line[i] === '\u3000')) i++
      return i
    })()

    // 行尾空白
    let tail = line.length
    while (tail > contentStart && (line[tail - 1] === ' ' || line[tail - 1] === '\t' || line[tail - 1] === '\u3000')) tail--
    if (tail < line.length && tail >= contentStart) {
      const s = lineStart + tail
      const e = lineStart + line.length
      if (!rangeTouchesSpans(spans, s, e)) {
        hits.push(mkHit('R-SPACE-REDUNDANT', text, s, e, '', '行尾不应留空白', CAT_STYLE, d))
      }
    }

    // 行内连续空白（≥2 个空格，或含制表符）
    for (let i = contentStart; i < tail; i++) {
      const ch = line[i]!
      if (ch !== ' ' && ch !== '\t') continue
      let j = i
      while (j < tail && (line[j] === ' ' || line[j] === '\t')) j++
      const runLen = j - i
      const hasTab = line.slice(i, j).includes('\t')
      if (runLen >= 2 || hasTab) {
        const s = lineStart + i
        const e = lineStart + j
        if (!rangeTouchesSpans(spans, s, e)) {
          hits.push(mkHit('R-SPACE-REDUNDANT', text, s, e, ' ', '句中连续多空格应合并为一个', CAT_STYLE, d))
        }
      }
      i = j - 1
    }
  }
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_SPACE_REDUNDANT: TextRule = {
  ruleId: 'R-SPACE-REDUNDANT',
  nameZh: '冗余空白',
  category: CAT_STYLE,
  scan: scanSpaceRedundant,
  describe: () => ({ params: ['exclude'], defaultExclude: ['段首缩进', '代码'] }),
}

// ---------------------------------------------------------------- R-NUM-THOUSAND

const ID_BEFORE = /(?:第|编号|页码|文号|邮编|邮政编码|区号|传真|页|号|卷|期|条|图|表|式|注|版次|版|No\.?|ISBN|ISSN|DOI|pp?\.|P\.|QQ)\s*$/i
const ID_AFTER = /^\s*(?:年|月|日|页|号|条|章|节|版|次|卷|期|册|编|项|名)/

function isIdContext(text: string, s: number, e: number): boolean {
  const before = text.slice(Math.max(0, s - 8), s)
  if (ID_BEFORE.test(before)) return true
  const after = text.slice(e, e + 6)
  if (ID_AFTER.test(after)) return true
  return false
}

function addThousands(digits: string): string {
  let out = ''
  for (let i = 0; i < digits.length; i++) {
    if (i > 0 && (digits.length - i) % 3 === 0) out += ','
    out += digits[i]
  }
  return out
}

function scanNumThousand(text: string, params?: RuleParams): RuleHit[] {
  const mode = paramString(params, 'mode') === 'off' ? 'off' : 'on'
  const spans = protectedSpans(text)
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }

  if (mode === 'on') {
    const re = /\d{4,}/g
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      const s = m.index
      const e = s + m[0].length
      const digits = m[0]
      if (rangeTouchesSpans(spans, s, e)) continue
      const prev = text[s - 1]
      const next = text[e]
      // 小数 / 千分位 / 版本号 / 编号 / 日期：邻接 . , - / : 等
      if (prev !== undefined && (isAsciiLetter(prev) || isDigit(prev) || prev === ',' || prev === '.' || prev === '-' || prev === '/' || prev === ':' || prev === '_')) continue
      if (next !== undefined && (isAsciiLetter(next) || isDigit(next) || next === ',' || next === '-' || next === '/' || next === ':' || next === '_' || next === '%' || next === '‰')) continue
      if (next === '.' && isDigit(text[e + 1])) continue
      if (prev === '.' && isDigit(text[s - 2])) continue
      if (digits.length === 4 && Number(digits) >= 1900 && Number(digits) <= 2100) continue // 年份
      if (digits[0] === '0') continue // 前导零：编号 / 页码
      if (digits.length === 11 && /^1[3-9]/.test(digits)) continue // 手机号
      if (digits.length >= 10 && digits[0] === '0') continue // 区号 / 座机
      if (isIdContext(text, s, e)) continue
      const nt = addThousands(digits)
      if (nt === digits) continue
      hits.push(mkHit('R-NUM-THOUSAND', text, s, e, nt, '四位以上数字应使用千分位分节', CAT_STYLE, d))
    }
  } else {
    const re = /\d{1,3}(?:,\d{3})+/g
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      const s = m.index
      const e = s + m[0].length
      if (rangeTouchesSpans(spans, s, e)) continue
      const prev = text[s - 1]
      const next = text[e]
      if (prev !== undefined && (isAsciiLetter(prev) || isDigit(prev) || prev === '.' || prev === '-' || prev === '/' || prev === ':' || prev === '_')) continue
      if (next !== undefined && (isAsciiLetter(next) || isDigit(next) || next === '.' || next === '-' || next === '/' || next === ':' || next === '_')) continue
      const nt = m[0].replace(/,/g, '')
      hits.push(mkHit('R-NUM-THOUSAND', text, s, e, nt, '数字不应使用千分位分节（按目标形态）', CAT_STYLE, d))
    }
  }
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_NUM_THOUSAND: TextRule = {
  ruleId: 'R-NUM-THOUSAND',
  nameZh: '千分位',
  category: CAT_STYLE,
  scan: scanNumThousand,
  describe: () => ({
    params: ['mode', 'exclude'],
    defaultExclude: ['年份 1900–2100', '编号', '页码', '文号', '电话', '小数'],
  }),
}

// ---------------------------------------------------------------- R-UNIT-SPACE

function unitRegex(symbol: string): RegExp {
  return new RegExp(`(\\d)([ \\u00a0]*)(${escapeRegExp(symbol)})(?![A-Za-z])`, 'g')
}

function scanUnitSpace(text: string, params?: RuleParams): RuleHit[] {
  const lex = (params?.lexicon as Lexicon | undefined) ?? getDefaultLexicon()
  const spans = protectedSpans(text)
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }
  const units: UnitEntry[] = lex.units.slice().sort((a, b) => b.symbol.length - a.symbol.length)

  for (const u of units) {
    if (!u.symbol) continue
    const re = unitRegex(u.symbol)
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      const digitIdx = m.index
      const spaces = m[2] ?? ''
      const unitStart = m.index + 1 + spaces.length
      const unitEnd = unitStart + u.symbol.length
      if (rangeTouchesSpans(spans, digitIdx, unitEnd)) continue
      // 数字前紧贴 ASCII 字母（如 x10m、v2m）→ 变量名，不是量值
      const before = text[digitIdx - 1]
      if (before !== undefined && isAsciiLetter(before)) continue
      // 数字前是「数字 + 字母」的变量名尾部（如 v2 中的 2m）：回溯到数字串开头看前一字符
      let k = digitIdx
      while (k > 0 && isDigit(text[k - 1])) k--
      if (k > 0 && isAsciiLetter(text[k - 1])) continue
      const digit = m[1]!
      let nt: string | null = null
      let msg = ''
      if (u.space === 'space') {
        if (spaces.length !== 1) {
          nt = digit + ' ' + u.symbol
          msg = `数字与单位「${u.symbol}」之间应留一个空格`
        }
      } else if (u.space === 'none') {
        if (spaces.length > 0) {
          nt = digit + u.symbol
          msg = `数字与「${u.symbol}」之间不应留空格`
        }
      } else {
        // thin：只要有一个空白即可，不强制形态
        if (spaces.length === 0) {
          nt = digit + '\u2009' + u.symbol
          msg = `数字与单位「${u.symbol}」之间应留窄空格`
        }
      }
      if (nt === null) continue
      hits.push(mkHit('R-UNIT-SPACE', text, digitIdx, unitEnd, nt, msg, 'unit', d))
    }
  }
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_UNIT_SPACE: TextRule = {
  ruleId: 'R-UNIT-SPACE',
  nameZh: '单位与符号',
  category: 'unit',
  scan: scanUnitSpace,
  describe: () => ({
    params: ['lexicon', 'exclude'],
    defaultExclude: ['代码', '网址', '百分号 / 摄氏度 / 度符号为无空格形态'],
  }),
}

// ---------------------------------------------------------------- R-SEQ-STYLE

const SEQ_PATTERNS_DEFAULT: string[] = ['一、', '（一）', '1.', '（1）']

const CN_NUM = '零一二三四五六七八九十百千两'

interface SeqMatch {
  level: number
  numText: string
  cn: boolean
}

function detectSeq(line: string): { m: SeqMatch; len: number } | null {
  let mm: RegExpMatchArray | null
  mm = /^([一二三四五六七八九十百千两]+)、/.exec(line)
  if (mm) return { m: { level: 0, numText: mm[1]!, cn: true }, len: mm[0].length }
  mm = /^（([一二三四五六七八九十百千两]+)）/.exec(line)
  if (mm) return { m: { level: 1, numText: mm[1]!, cn: true }, len: mm[0].length }
  mm = /^（(\d+)）/.exec(line)
  if (mm) return { m: { level: 3, numText: mm[1]!, cn: false }, len: mm[0].length }
  mm = /^(\d+)、/.exec(line)
  if (mm) return { m: { level: 2, numText: mm[1]!, cn: false }, len: mm[0].length }
  mm = /^(\d+)\.(?!\d)/.exec(line)
  if (mm) return { m: { level: 2, numText: mm[1]!, cn: false }, len: mm[0].length }
  mm = /^(\d+)）/.exec(line)
  if (mm) return { m: { level: 2, numText: mm[1]!, cn: false }, len: mm[0].length }
  mm = /^([①-⑳])/.exec(line)
  if (mm) return { m: { level: 4, numText: mm[1]!, cn: false }, len: mm[0].length }
  return null
}

/** 按目标样式（如 '1.' / '（一）' / '一、' / '（1）'）生成使用 numText 的序号前缀。 */
function renderSeq(style: string, numText: string, cn: boolean): string | null {
  if (!style) return null
  // 识别样式里的数字位（中文数字 或 阿拉伯数字）
  const cnM = /[一二三四五六七八九十百千两]+/.exec(style)
  const arM = /\d+/.exec(style)
  if (cnM && !arM) {
    if (!cn) return null // 层级数字体系不同（阿拉伯 ↔ 中文），不硬改
    return style.replace(cnM[0], numText)
  }
  if (arM && !cnM) {
    if (cn) return null
    return style.replace(arM[0], numText)
  }
  return null
}

function scanSeqStyle(text: string, params?: RuleParams): RuleHit[] {
  const pattern = paramStringArray(params, 'pattern') ?? SEQ_PATTERNS_DEFAULT
  const spans = protectedSpans(text)
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }

  const lines = text.split('\n')
  let off = 0
  for (const line of lines) {
    const lineStart = off
    off += line.length + 1
    // 跳过行首空白（缩进）
    let lead = 0
    while (lead < line.length && (line[lead] === ' ' || line[lead] === '\t' || line[lead] === '\u3000')) lead++
    const body = line.slice(lead)
    if (!body) continue
    const det = detectSeq(body)
    if (!det) continue
    const style = pattern[det.m.level]
    if (style === undefined) continue
    const expected = renderSeq(style, det.m.numText, det.m.cn)
    if (expected === null || expected === body.slice(0, det.len)) continue
    const s = lineStart + lead
    const e = s + det.len
    if (rangeTouchesSpans(spans, s, e)) continue
    hits.push(mkHit('R-SEQ-STYLE', text, s, e, expected, `序号层级样式应统一为「${style}」`, 'numbering', d))
  }
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_SEQ_STYLE: TextRule = {
  ruleId: 'R-SEQ-STYLE',
  nameZh: '序号层级',
  category: 'numbering',
  scan: scanSeqStyle,
  describe: () => ({
    params: ['pattern', 'exclude'],
    defaultExclude: ['代码', '表格单元格'],
  }),
}

// ---------------------------------------------------------------- R-DATE-FORMAT

const DATE_BAD_BEFORE = /(?:版本|编号|文号|第|第\s*|页|卷|期|条|版|No\.?|v|V)\s*$/
const DATE_BAD_AFTER = /^\s*(?:版|版本|号|页)/

function pad2(n: string): string {
  return n.length === 1 ? '0' + n : n
}

function scanDateFormat(text: string, params?: RuleParams): RuleHit[] {
  const spans = protectedSpans(text)
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }
  const re = /(\d{4})([./])(\d{1,2})\2(\d{1,2})(?![\d])/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const s = m.index
    const e = s + m[0].length
    if (rangeTouchesSpans(spans, s, e)) continue
    const y = m[1]!
    const mo = m[3]!
    const dd = m[4]!
    const moN = Number(mo)
    const ddN = Number(dd)
    if (moN < 1 || moN > 12 || ddN < 1 || ddN > 31) continue
    // 前后不能紧贴数字 / 字母 / 点 / 斜杠（版本号 1.2.3、2026.12.18.1 等）
    const prev = text[s - 1]
    const next = text[e]
    if (prev !== undefined && (isDigit(prev) || isAsciiLetter(prev) || prev === '.' || prev === '/' || prev === '-')) continue
    if (next !== undefined && (isDigit(next) || isAsciiLetter(next) || next === '.' || next === '/' || next === '-')) continue
    const before = text.slice(Math.max(0, s - 8), s)
    if (DATE_BAD_BEFORE.test(before)) continue
    const after = text.slice(e, e + 4)
    if (DATE_BAD_AFTER.test(after)) continue
    const nt = `${y}年${Number(mo)}月${Number(dd)}日`
    hits.push(mkHit('R-DATE-FORMAT', text, s, e, nt, '日期格式应写作「YYYY年M月D日」', CAT_STYLE, d))
  }
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_DATE_FORMAT: TextRule = {
  ruleId: 'R-DATE-FORMAT',
  nameZh: '日期格式',
  category: CAT_STYLE,
  scan: scanDateFormat,
  describe: () => ({
    params: ['exclude'],
    defaultExclude: ['版本号', '编号', '文号', '页码', '表格日期列'],
  }),
}

// ---------------------------------------------------------------- R-REF-GBT7714

const REF_TYPE_RE = /\[(?:M|J|D|C|N|R|S|G|Z|A|P|EB|DB|CP)(?:\/[A-Z]{2})?\]/
const REF_TYPE_AT = /\[(?:M|J|D|C|N|R|S|G|Z|A|P|EB|DB|CP)(?:\/[A-Z]{2})?\]/g
const REF_FULL_TO_HALF: Record<string, string> = {
  '，': ', ',
  '；': '; ',
  '：': ': ',
  '。': '. ',
  '、': ', ',
}

function scanRefGbt7714(text: string, params?: RuleParams): RuleHit[] {
  if (!REF_TYPE_RE.test(text)) return []
  const spans = protectedSpans(text)
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }

  const lines = text.split('\n')
  let off = 0
  for (const line of lines) {
    const lineStart = off
    off += line.length + 1
    if (!REF_TYPE_RE.test(line)) continue
    if (rangeTouchesSpans(spans, lineStart, lineStart + line.length)) continue

    // 1) 题录内全角标点应为半角（GB/T 7714 著录用半角标点）
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!
      const full = REF_FULL_TO_HALF[ch]
      if (!full) continue
      // 中文题名内部的顿号 / 句号（题名本身）不动：只查 [X] 之后（出版项）及 [X] 前的字段分隔
      const before = line.slice(0, i)
      const afterMarker = before.lastIndexOf(']') >= 0
      if (!afterMarker && ch === '、') continue
      if (!afterMarker && ch === '。') continue
      // 著录项要求空格：半角后带空格（行尾 / 紧跟下一段标点除外）
      let nt = full.trimEnd()
      if (ch === '。') nt = '.'
      if (ch === '，' || ch === '；' || ch === '：') {
        nt = full.trimEnd() + (i + 1 < line.length ? ' ' : '')
      }
      const s = lineStart + i
      hits.push(mkHit('R-REF-GBT7714', text, s, s + 1, nt, `题录著录应使用半角标点「${full.trim()}」`, 'citation', d))
    }

    // 2) 文献类型标识后必须紧跟 ". "（半角句点 + 空格）
    REF_TYPE_AT.lastIndex = 0
    let mm: RegExpExecArray | null
    while ((mm = REF_TYPE_AT.exec(line)) !== null) {
      const s = lineStart + mm.index
      const e = s + mm[0].length
      const rest = line.slice(mm.index + mm[0].length)
      const okDot = /^\.(\s|$)/.test(rest)
      if (okDot) continue
      // 允许后接 "："（如 [M]：）？GB/T 7714 一律为 ". "
      const trimmed = rest.replace(/^[ \t]+/, '')
      if (trimmed.startsWith('.') && !/^\.\s/.test(trimmed)) {
        // 有句点但没空格 → 补空格
        const dotIdx = line.indexOf('.', mm.index + mm[0].length)
        if (dotIdx >= 0) {
          hits.push(mkHit('R-REF-GBT7714', text, lineStart + dotIdx, lineStart + dotIdx + 1, '. ', '题录著录「[X]. 」之后应空一格', 'citation', d))
        }
        continue
      }
      // 缺 ". " → 在 [X] 位置给出替换
      hits.push(mkHit('R-REF-GBT7714', text, s, e, mm[0] + '. ', '文献类型标识后应接「. 」', 'citation', d))
    }

    // 3) 出版项「出版社, 年.」里的逗号缺失（如「出版社 2020.」）
    const yearM = /(\d{4})(?=\s*[.。]?\s*$)/.exec(line)
    if (yearM) {
      const ys = lineStart + yearM.index
      let k = ys - 1
      while (k >= lineStart && (text[k] === ' ' || text[k] === '\t')) k--
      const pc = text[k]
      if (pc !== undefined && pc !== ',' && pc !== ';' && pc !== '.' && pc !== ')' && pc !== '（' && pc !== '(') {
        const s = k + 1
        hits.push(mkHit('R-REF-GBT7714', text, s, ys, ', ', '出版年之前应有逗号分隔', 'citation', d))
      }
    }
  }
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_REF_GBT7714: TextRule = {
  ruleId: 'R-REF-GBT7714',
  nameZh: '题录著录',
  category: 'citation',
  scan: scanRefGbt7714,
  describe: () => ({
    params: ['exclude'],
    defaultExclude: ['正文叙述（仅题录行）', '含 llm 字段的题录（由裁决层 needsReview）'],
  }),
}

export const STYLE_RULES: TextRule[] = [
  R_SPACE_CJK_LATIN,
  R_SPACE_REDUNDANT,
  R_NUM_THOUSAND,
  R_UNIT_SPACE,
  R_SEQ_STYLE,
  R_DATE_FORMAT,
  R_REF_GBT7714,
]
