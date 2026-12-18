/**
 * src/mechanical/rules/punctuation.ts —— 标点类文本规则（CONTRACTS §3 冻结 ruleId）。
 *
 * R-QUOTE-CURLY      直引号 → 中文弯引号（按语境配对；配不上不报）
 * R-BRACKET-HALF2FULL 中文语境 () → （）
 * R-ELLIPSIS         ... / … → ……
 * R-DASH             -- / — → ——（排除已配对 ——）
 * R-PUNCT-WIDTH      中文句内 , . ; : ! ? → 全角（不动小数点 / 英文缩写 / 网址 / 千分位）
 * R-HALF-FULL-ALNUM  全角字母数字 → 半角
 *
 * 全部纯函数：只读 text，不改外部状态；返回的 charStart/charEnd 为块内 UTF-16 偏移，old === text.slice(start, end)。
 */
import type { RuleHit, RuleParams, TextRule } from '../types.ts'
import {
  applyExcludes,
  finalizeHits,
  hasCjk,
  inSpans,
  isAsciiAlnum,
  isAsciiLetter,
  isCjk,
  isCjkPunct,
  isDigit,
  mkHit,
  nextNonSpace,
  prevNonSpace,
  protectedSpans,
} from './shared.ts'

const CAT = 'punctuation'

// ---------------------------------------------------------------- R-QUOTE-CURLY

function isEnglishQuote(text: string, open: number, close: number, content: string): boolean {
  if (hasCjk(content)) return false
  const prev = prevNonSpace(text, open)
  const next = nextNonSpace(text, close)
  if (isCjk(prev) || isCjk(next)) return false
  return true
}

function scanQuoteCurly(text: string, params?: RuleParams): RuleHit[] {
  const spans = protectedSpans(text)
  const excludeEnglish = params?.excludeEnglishQuotes !== false
  const hits: RuleHit[] = []
  const msgOpen = '直引号应改为中文弯引号（开引号）'
  const msgClose = '直引号应改为中文弯引号（闭引号）'
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }

  // 引号紧贴受保护区（如 URL 前后）→ 视为英文引文，不改
  const touchesProtected = (i: number): boolean =>
    spans.some((sp) => sp.end === i || sp.start === i + 1)

  // ---- 双引号 " → “ ”
  const dq: number[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '"') continue
    if (inSpans(spans, i) || touchesProtected(i)) continue
    if (isDigit(text[i - 1])) continue // 5" 英寸
    dq.push(i)
  }
  for (let k = 0; k + 1 < dq.length; k += 2) {
    const o = dq[k]!
    const c = dq[k + 1]!
    const content = text.slice(o + 1, c)
    if (content.length === 0) continue
    if (excludeEnglish && isEnglishQuote(text, o, c, content)) continue
    hits.push(mkHit('R-QUOTE-CURLY', text, o, o + 1, '“', msgOpen, CAT, d))
    hits.push(mkHit('R-QUOTE-CURLY', text, c, c + 1, '”', msgClose, CAT, d))
  }

  // ---- 单引号 ' → ‘ ’（排除英文撇号 don't / students' / '90s）
  const sq: number[] = []
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== "'") continue
    if (inSpans(spans, i) || touchesProtected(i)) continue
    const l = text[i - 1]
    const r = text[i + 1]
    if (isAsciiAlnum(l) || isAsciiAlnum(r)) continue
    sq.push(i)
  }
  for (let k = 0; k + 1 < sq.length; k += 2) {
    const o = sq[k]!
    const c = sq[k + 1]!
    const content = text.slice(o + 1, c)
    if (content.length === 0) continue
    if (excludeEnglish && isEnglishQuote(text, o, c, content)) continue
    hits.push(mkHit('R-QUOTE-CURLY', text, o, o + 1, '‘', msgOpen, CAT, d))
    hits.push(mkHit('R-QUOTE-CURLY', text, c, c + 1, '’', msgClose, CAT, d))
  }
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_QUOTE_CURLY: TextRule = {
  ruleId: 'R-QUOTE-CURLY',
  nameZh: '引号统一',
  category: CAT,
  scan: scanQuoteCurly,
  describe: () => ({
    params: ['excludeEnglishQuotes', 'exclude'],
    defaultExclude: ['英文引文', '代码', '网址', '缩略语'],
  }),
}

// ---------------------------------------------------------------- R-BRACKET-HALF2FULL

function scanBracketHalf2Full(text: string, params?: RuleParams): RuleHit[] {
  const spans = protectedSpans(text)
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }
  const stack: number[] = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '(') {
      if (!inSpans(spans, i)) stack.push(i)
    } else if (ch === ')') {
      if (inSpans(spans, i)) continue
      const o = stack.pop()
      if (o === undefined) continue
      const content = text.slice(o + 1, i)
      const prev = prevNonSpace(text, o)
      const next = nextNonSpace(text, i)
      const contentHasCjk = hasCjk(content)
      // 英文语境（无汉字、邻字也不是中文）不报
      const chineseContext =
        contentHasCjk || isCjk(prev) || isCjk(next) || isCjkPunct(prev) || isCjkPunct(next)
      if (!chineseContext) continue
      // f(x) / g(1) 这类函数调用：紧贴 ASCII 字母且内部无汉字 → 不报
      if (!contentHasCjk && text[o - 1] !== undefined && isAsciiLetter(text[o - 1])) continue
      if (!contentHasCjk && text[o - 1] !== undefined && isDigit(text[o - 1])) continue
      hits.push(mkHit('R-BRACKET-HALF2FULL', text, o, o + 1, '（', '中文语境下圆括号应使用全角（', CAT, d))
      hits.push(mkHit('R-BRACKET-HALF2FULL', text, i, i + 1, '）', '中文语境下圆括号应使用全角）', CAT, d))
    }
  }
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_BRACKET_HALF2FULL: TextRule = {
  ruleId: 'R-BRACKET-HALF2FULL',
  nameZh: '括号全半角',
  category: CAT,
  scan: scanBracketHalf2Full,
  describe: () => ({ params: ['exclude'], defaultExclude: ['英文语境', '公式与函数调用'] }),
}

// ---------------------------------------------------------------- R-ELLIPSIS

function scanEllipsis(text: string, params?: RuleParams): RuleHit[] {
  const spans = protectedSpans(text)
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }

  // 三点及以上连续英文句点 → ……
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '.') continue
    let j = i
    while (j < text.length && text[j] === '.') j++
    const run = j - i
    if (run >= 3) {
      if (!inSpans(spans, i)) {
        hits.push(mkHit('R-ELLIPSIS', text, i, j, '……', '省略号应使用「……」', CAT, d))
      }
      i = j - 1
    } else {
      i = j - 1
    }
  }

  // 单个 … → ……（连续偶数个已配对的不报）
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '…') continue
    let j = i
    while (j < text.length && text[j] === '…') j++
    const run = j - i
    if (run % 2 === 1 && !inSpans(spans, i)) {
      hits.push(mkHit('R-ELLIPSIS', text, i, j, '…'.repeat(run + 1), '省略号应为六个点（……）', CAT, d))
    }
    i = j - 1
  }
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_ELLIPSIS: TextRule = {
  ruleId: 'R-ELLIPSIS',
  nameZh: '省略号统一',
  category: CAT,
  scan: scanEllipsis,
  describe: () => ({ params: ['exclude'], defaultExclude: ['代码', '网址'] }),
}

// ---------------------------------------------------------------- R-DASH

function scanDash(text: string, params?: RuleParams): RuleHit[] {
  const spans = protectedSpans(text)
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }

  // ---- 连字符 -- （≥2 个）→ ——
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '-') continue
    let j = i
    while (j < text.length && text[j] === '-') j++
    const run = j - i
    if (run >= 2 && !inSpans(spans, i)) {
      // 整行只有连字符（分隔线）不动
      const lineStart = text.lastIndexOf('\n', i - 1) + 1
      const nl = text.indexOf('\n', j)
      const lineEnd = nl < 0 ? text.length : nl
      const lineTrim = text.slice(lineStart, lineEnd).trim()
      if (/^-+$/.test(lineTrim)) {
        i = j - 1
        continue
      }
      // HTML 注释 / 箭头 --> 不动
      if (text[j] === '>' || text[i - 1] === '<') {
        i = j - 1
        continue
      }
      hits.push(mkHit('R-DASH', text, i, j, '——', '破折号应使用两个占两个汉字位的「——」', CAT, d))
    }
    i = j - 1
  }

  // ---- 单个 —（奇数个）→ ——；偶数个（已配对）不报
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '—') continue
    let j = i
    while (j < text.length && text[j] === '—') j++
    const run = j - i
    if (run % 2 === 1 && !inSpans(spans, i)) {
      hits.push(mkHit('R-DASH', text, i, j, '—'.repeat(run + 1), '破折号应为「——」（占两个汉字位）', CAT, d))
    }
    i = j - 1
  }
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_DASH: TextRule = {
  ruleId: 'R-DASH',
  nameZh: '破折号统一',
  category: CAT,
  scan: scanDash,
  describe: () => ({ params: ['exclude'], defaultExclude: ['代码', '网址', 'markdown 分隔线'] }),
}

// ---------------------------------------------------------------- R-PUNCT-WIDTH

const HALF_TO_FULL: Record<string, string> = {
  ',': '，',
  '.': '。',
  ';': '；',
  ':': '：',
  '!': '！',
  '?': '？',
}

function scanPunctWidth(text: string, params?: RuleParams): RuleHit[] {
  const spans = protectedSpans(text)
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    const full = HALF_TO_FULL[ch]
    if (!full) continue
    if (inSpans(spans, i)) continue
    const l = prevNonSpace(text, i)
    const r = nextNonSpace(text, i)
    if (l === undefined && r === undefined) continue
    // 必须是中文语境（左或右非空白字符是汉字 / 中文标点）
    if (!isCjk(l) && !isCjk(r) && !isCjkPunct(l) && !isCjkPunct(r)) continue
    // 省略号（连续句点）归 R-ELLIPSIS
    if (ch === '.' && (text[i - 1] === '.' || text[i + 1] === '.')) continue
    // 数字：小数点 / 千分位 / 时间 / 版本号都不动
    if (ch === '.' || ch === ',') {
      if (isDigit(l) || isDigit(r)) continue
    }
    if (ch === ':') {
      if (isDigit(l) && isDigit(r)) continue
    }
    if (ch === ',' && isDigit(r)) continue
    // 英文缩写 e.g. / i.e. / et al. / U.S.；域名 a.b
    if (ch === '.' && (isAsciiLetter(l) || isAsciiLetter(r))) continue
    if (ch === ':' && isAsciiLetter(l) && isAsciiLetter(r)) continue
    hits.push(mkHit('R-PUNCT-WIDTH', text, i, i + 1, full, `中文句内标点「${ch}」应使用全角「${full}」`, CAT, d))
  }
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_PUNCT_WIDTH: TextRule = {
  ruleId: 'R-PUNCT-WIDTH',
  nameZh: '标点全半角',
  category: CAT,
  scan: scanPunctWidth,
  describe: () => ({
    params: ['exclude'],
    defaultExclude: ['数字小数点 / 千分位', '英文缩写', '网址', '代码'],
  }),
}

// ---------------------------------------------------------------- R-HALF-FULL-ALNUM

function fullToHalf(ch: string): string | null {
  const c = ch.charCodeAt(0)
  if ((c >= 0xff10 && c <= 0xff19) || (c >= 0xff21 && c <= 0xff3a) || (c >= 0xff41 && c <= 0xff5a)) {
    return String.fromCharCode(c - 0xfee0)
  }
  return null
}

function scanHalfFullAlnum(text: string, params?: RuleParams): RuleHit[] {
  const spans = protectedSpans(text)
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }
  for (let i = 0; i < text.length; i++) {
    let j = i
    let conv = ''
    while (j < text.length) {
      const h = fullToHalf(text[j]!)
      if (h === null) break
      conv += h
      j++
    }
    if (j > i) {
      if (!inSpans(spans, i)) {
        hits.push(mkHit('R-HALF-FULL-ALNUM', text, i, j, conv, '全角字母数字应改为半角', CAT, d))
      }
      i = j - 1
    }
  }
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_HALF_FULL_ALNUM: TextRule = {
  ruleId: 'R-HALF-FULL-ALNUM',
  nameZh: '全角字母数字转半角',
  category: CAT,
  scan: scanHalfFullAlnum,
  describe: () => ({ params: ['exclude'], defaultExclude: ['代码', '网址'] }),
}

export const PUNCTUATION_RULES: TextRule[] = [
  R_QUOTE_CURLY,
  R_BRACKET_HALF2FULL,
  R_ELLIPSIS,
  R_DASH,
  R_PUNCT_WIDTH,
  R_HALF_FULL_ALNUM,
]
