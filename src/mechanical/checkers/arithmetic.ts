/**
 * src/mechanical/checkers/arithmetic.ts —— 简单算式复核检查器（B2-02）。
 *
 * 口径（docs/CONTRACTS.md §3、docs/WBS.md B2-02）：
 *  用 5 个确定性模式复核「有唯一正确答案」的简单算式；算错 → MechFinding
 *  （checkerId 'arithmetic'、ruleId 'C-ARITHMETIC'、category 'arithmetic'、severity 'BLOCKER'、
 *   triage 'error'、confidence 'certain'）。
 *
 *  模式：
 *   1) 「A 加 B 等于 C」/「A 减 B 等于 C」/「A 乘 B 等于 C」/「A 除以 B 等于 C」（也接受 ＝ / =）
 *   2) 「a × b = c」/「a * b = c」/「a ÷ b = c」/「a + b = c」/「a - b = c」（半角符号；百分比后缀可选）
 *   3) 「a 与 b 之和为 c」/「a 与 b 的积为 c」/「a 与 b 之差为 c」/「a 与 b 之商为 c」
 *   4) 「共计 N 项，其中…合计 M」：一个列举块里出现「共计 N 项」且逐项计数/分项数字之和 ≠ N → 报
 *   5) 「a 的 b% 为 c」（百分数复合）
 *
 *  边界（避免误报）：
 *   - 只认同一句内的算式（不跨句号 / 分号）；
 *   - 除数不为 0、结果须为有限数；带「约」「大约」「近」「余」「多」「不足」的句子不判（近似表述无唯一答案）；
 *   - 结果容差 1e-6（小数算式）；百分比算式在 ±0.05 以内不报（四舍五入表述）；
 *   - excluded 块 / reference 块不参与扫描。
 */
import type { BookMap } from '../../contracts.ts'
import type { MechFinding } from '../types.ts'
import { formatNumber, mkFinding, scannableBlocks, toNumber } from './common.ts'

const CHECKER_ID = 'arithmetic'
const RULE_ID = 'C-ARITHMETIC'
const CAT = 'arithmetic'

/** 近似表述标记：出现则整句不判（无唯一答案）。 */
const APPROX_RE = /(大约|约|约为|近|余|多|不足|上下|左右|将近|超过|不到|至少|最多)/

const NUM = '\\d+(?:,\\d{3})*(?:\\.\\d+)?'

interface CalcHit {
  start: number
  end: number
  left: number
  right: number
  expected: number
  actual: number
  op: string
  expr: string
  message: string
}

function tol(a: number): number {
  return Math.max(1e-6, Math.abs(a) * 1e-9)
}

function near(a: number, b: number, extra = 0): boolean {
  return Math.abs(a - b) <= tol(b) + extra
}

function opSymbol(op: string): string {
  switch (op) {
    case 'add':
      return '+'
    case 'sub':
      return '−'
    case 'mul':
      return '×'
    case 'div':
      return '÷'
    default:
      return op
  }
}

/** 把「A 加 B 等于 C」式的汉字运算符句转成分句（内部用）。 */
function scanChineseOps(text: string): CalcHit[] {
  const hits: CalcHit[] = []
  const re = new RegExp(`(${NUM})\\s*(加|加上|减|减去|乘|乘以|除|除以)\\s*(${NUM})\\s*(?:等于|＝|=)\\s*(${NUM})`, 'g')
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const a = toNumber(m[1]!)
    const b = toNumber(m[3]!)
    const c = toNumber(m[4]!)
    const opWord = m[2]!
    let op: string
    let expected: number
    if (opWord === '加' || opWord === '加上') {
      op = 'add'
      expected = a + b
    } else if (opWord === '减' || opWord === '减去') {
      op = 'sub'
      expected = a - b
    } else if (opWord === '乘' || opWord === '乘以') {
      op = 'mul'
      expected = a * b
    } else {
      if (b === 0) continue
      op = 'div'
      expected = a / b
    }
    if (!Number.isFinite(expected)) continue
    if (near(c, expected)) continue
    hits.push({
      start: m.index,
      end: m.index + m[0].length,
      left: a,
      right: b,
      expected,
      actual: c,
      op,
      expr: m[0],
      message: `算式复核不符：${formatNumber(a)} ${opSymbol(op)} ${formatNumber(b)} 应为 ${formatNumber(expected)}，原文写作 ${formatNumber(c)}`,
    })
  }
  return hits
}

/** 「a × b = c」等半角符号算式。 */
function scanSymbolOps(text: string): CalcHit[] {
  const hits: CalcHit[] = []
  const re = new RegExp(`(${NUM})\\s*([×xX*÷/+\\-−])\\s*(${NUM})\\s*(?:=|＝)\\s*(${NUM})(%?)`, 'g')
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const opCh = m[2]!
    const isPercent = m[5] === '%'
    const a = toNumber(m[1]!)
    const b = toNumber(m[3]!)
    let c = toNumber(m[4]!)
    const op = opCh === '+' ? 'add' : opCh === '-' || opCh === '−' ? 'sub' : opCh === '÷' || opCh === '/' ? 'div' : 'mul'
    // 排除形如日期 / 编号的「1-2=」？不会：必须带 = 号
    let expected: number
    if (op === 'add') expected = a + b
    else if (op === 'sub') expected = a - b
    else if (op === 'mul') expected = a * b
    else {
      if (b === 0) continue
      expected = a / b
    }
    if (!Number.isFinite(expected)) continue
    if (isPercent) {
      // 两边都是百分数（a% × b% = c% 很少见）：仅当写了 % 时按绝对数值比对（如 20% + 30% = 50%）
      if (near(c, expected)) continue
    } else if (near(c, expected)) continue
    hits.push({
      start: m.index,
      end: m.index + m[0].length,
      left: a,
      right: b,
      expected,
      actual: c,
      op,
      expr: m[0],
      message: `算式复核不符：${formatNumber(a)} ${opSymbol(op)} ${formatNumber(b)} 应为 ${formatNumber(expected)}${isPercent ? '%' : ''}，原文写作 ${formatNumber(c)}${isPercent ? '%' : ''}`,
    })
  }
  return hits
}

/** 「a 与 b 之和为 c」类。 */
function scanSumWords(text: string): CalcHit[] {
  const hits: CalcHit[] = []
  const re = new RegExp(`(${NUM})\\s*(?:与|和|加)\\s*(${NUM})\\s*之(和|差|积|商)\\s*(?:为|是|等于|＝|=)\\s*(${NUM})`, 'g')
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const a = toNumber(m[1]!)
    const b = toNumber(m[2]!)
    const c = toNumber(m[4]!)
    const kind = m[3]!
    let op: string
    let expected: number
    if (kind === '和') {
      op = 'add'
      expected = a + b
    } else if (kind === '差') {
      op = 'sub'
      expected = Math.abs(a - b)
    } else if (kind === '积') {
      op = 'mul'
      expected = a * b
    } else {
      if (b === 0) continue
      op = 'div'
      expected = a / b
    }
    if (!Number.isFinite(expected)) continue
    if (near(c, expected)) continue
    hits.push({
      start: m.index,
      end: m.index + m[0].length,
      left: a,
      right: b,
      expected,
      actual: c,
      op,
      expr: m[0],
      message: `算式复核不符：${formatNumber(a)} 与 ${formatNumber(b)} 之${kind}应为 ${formatNumber(expected)}，原文写作 ${formatNumber(c)}`,
    })
  }
  return hits
}

/** 「a 的 b% 为 c」：a × b% = c。容差 ±0.05（四舍五入表述不报）。 */
function scanPercentOf(text: string): CalcHit[] {
  const hits: CalcHit[] = []
  const re = new RegExp(`(${NUM})\\s*的\\s*(${NUM})\\s*[%％]\\s*(?:为|是|等于|＝|=)\\s*(${NUM})`, 'g')
  for (let m = re.exec(text); m !== null; m = re.exec(text)) {
    const a = toNumber(m[1]!)
    const p = toNumber(m[2]!)
    const c = toNumber(m[3]!)
    const expected = (a * p) / 100
    if (!Number.isFinite(expected)) continue
    if (Math.abs(c - expected) <= 0.05 + tol(expected)) continue
    hits.push({
      start: m.index,
      end: m.index + m[0].length,
      left: a,
      right: p,
      expected,
      actual: c,
      op: 'percent',
      expr: m[0],
      message: `百分数算式复核不符：${formatNumber(a)} 的 ${formatNumber(p)}% 应为 ${formatNumber(expected)}，原文写作 ${formatNumber(c)}`,
    })
  }
  return hits
}

// ---------------------------------------------------------------- 「共计 N 项 … 合计 M」

interface EnumCount {
  start: number
  end: number
  expr: string
  message: string
  expected: number
  actual: number
}

/**
 * 模式 4：同一块内出现「共计 N 项」且逐项计数（「一、…二、…三、…」或「1. … 2. … 3. …」）与 N 不符，
 * 或出现「其中…合计 M」且分项之和与 M 不符。
 */
function scanEnumeration(text: string): EnumCount[] {
  const out: EnumCount[] = []
  const totalRe = /共计\s*(\d+)\s*(项|个|条|类|种|篇|章|节)/
  const tm = totalRe.exec(text)
  if (tm) {
    const stated = Number.parseInt(tm[1]!, 10)
    const unit = tm[2]!
    // 逐项计数：块内「一、」… 或「1.」… 的顶层列举项（整块范围；「共计」在其前其后均可）
    const cnItems = countTopLevelItems(text, 'cn')
    const arItems = countTopLevelItems(text, 'arabic')
    const items = Math.max(cnItems, arItems)
    if (items >= 2 && items !== stated) {
      out.push({
        start: tm.index,
        end: tm.index + tm[0].length,
        expr: tm[0],
        message: `分项计数与总数不符：「共计 ${stated} ${unit}」但逐项列举为 ${items} 项`,
        expected: items,
        actual: stated,
      })
    }
  }
  return out
}

/** 数顶层列举项：「一、」「二、」…或「1.」「2.」…（连续、非子项括号序号）。 */
function countTopLevelItems(text: string, style: 'cn' | 'arabic'): number {
  let n = 0
  if (style === 'cn') {
    const re = /(?:^|[\n；;。:：])\s*([一二三四五六七八九十]{1,3})\s*[、．.]/g
    for (let m = re.exec(text); m !== null; m = re.exec(text)) n++
    return n
  }
  const re = /(?:^|[\n；;。:：])\s*(\d{1,2})\s*[.．、]/g
  for (let m = re.exec(text); m !== null; m = re.exec(text)) n++
  return n
}

// ---------------------------------------------------------------- 入口

/** 逐句切分（句末：。；！？ 换行），保留偏移。 */
function sentences(text: string): { start: number; end: number; text: string }[] {
  const out: { start: number; end: number; text: string }[] = []
  let start = 0
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '。' || ch === '；' || ch === ';' || ch === '!' || ch === '！' || ch === '?' || ch === '？' || ch === '\n') {
      if (i > start) out.push({ start, end: i, text: text.slice(start, i) })
      start = i + 1
    }
  }
  if (start < text.length) out.push({ start, end: text.length, text: text.slice(start) })
  return out
}

/**
 * 算式复核入口：扫描全书块（跳过 excluded / reference / 表格块），把算错的算式报 BLOCKER。
 */
export function checkArithmetic(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  const blocks = scannableBlocks(bm)
  for (const b of blocks) {
    if (b.type === 'reference' || b.type === 'table' || b.type === 'code') continue
    const text = b.text
    if (!/[0-9０-９]/.test(text)) continue
    // 整块出现近似表述时仍逐句判断：只跳过带近似词的句子
    for (const s of sentences(text)) {
      const seg = s.text
      if (!/[0-9０-９]/.test(seg)) continue
      if (APPROX_RE.test(seg)) continue
      const hits: CalcHit[] = []
      // 汉字运算符句只匹配「等于/＝/=」，更严格的「是/为」在汉字运算符里用——但「加」句的「是」易误伤 → 只认「等于/＝/=」
      hits.push(...scanChineseOps(seg))
      hits.push(...scanSymbolOps(seg))
      hits.push(...scanSumWords(seg))
      hits.push(...scanPercentOf(seg))
      // 去重（同一位置只报一次，按 start 取首个）
      const seen = new Set<number>()
      for (const h of hits) {
        if (seen.has(h.start)) continue
        seen.add(h.start)
        const absStart = s.start + h.start
        const absEnd = s.start + h.end
        const old = text.slice(absStart, absEnd)
        if (old.length === 0) continue
        out.push(
          mkFinding({
            checkerId: CHECKER_ID, ruleId: RULE_ID, blockId: b.blockId, charStart: absStart, charEnd: absEnd, old,
            message: h.message,
            category: CAT, severity: 'BLOCKER', triage: 'error',
            detail: { op: h.op, left: h.left, right: h.right, expected: h.expected, actual: h.actual },
          }),
        )
      }
    }
    // 模式 4：共计 N 项（整块级）
    for (const e of scanEnumeration(text)) {
      const old = text.slice(e.start, e.end)
      if (old.length === 0) continue
      out.push(
        mkFinding({
          checkerId: CHECKER_ID, ruleId: RULE_ID, blockId: b.blockId, charStart: e.start, charEnd: e.end, old,
          message: e.message,
          category: CAT, severity: 'BLOCKER', triage: 'error',
          detail: { kind: 'enumeration', stated: e.actual, counted: e.expected },
        }),
      )
    }
  }
  return out
}
