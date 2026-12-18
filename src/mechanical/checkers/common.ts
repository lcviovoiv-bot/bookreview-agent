/**
 * src/mechanical/checkers/common.ts —— 机械检查器共用小工具（纯函数、零依赖，B2-02）。
 *
 * 约定（docs/CONTRACTS.md §0 / §3）：
 *  - 偏移一律 UTF-16 code unit、半开区间 [charStart, charEnd)，相对块原文 block.text；
 *  - 所有 MechFinding 必须满足 old === block.text.slice(charStart, charEnd)；
 *  - 检查器只读：不写盘、不调用模型、不依赖时间/随机数（同输入两次调用结果逐字段相同）。
 */
import type { BookBlock, BookMap } from '../../contracts.ts'
import type { Confidence, MechFinding, Severity, Triage } from '../types.ts'

/** 构造一条 MechFinding 的种子（缺少的 confidence 默认 'certain'）。 */
export interface FindingSeed {
  checkerId: string
  ruleId?: string
  blockId: string
  charStart: number
  charEnd: number
  old: string
  newText?: string
  message: string
  category: string
  severity: Severity
  triage: Triage
  confidence?: Confidence
  ruleTag?: string
  basisRef?: string
  secondAnchor?: { blockId: string; exact: string }
  detail?: Record<string, unknown>
}

/** 按固定键序构造 MechFinding（键序固定 → JSON 确定性）。 */
export function mkFinding(seed: FindingSeed): MechFinding {
  const f: MechFinding = {
    checkerId: seed.checkerId,
    blockId: seed.blockId,
    charStart: seed.charStart,
    charEnd: seed.charEnd,
    old: seed.old,
    message: seed.message,
    category: seed.category,
    severity: seed.severity,
    triage: seed.triage,
    confidence: seed.confidence ?? 'certain',
  }
  if (seed.ruleId !== undefined) f.ruleId = seed.ruleId
  if (seed.newText !== undefined) f.newText = seed.newText
  if (seed.ruleTag !== undefined) f.ruleTag = seed.ruleTag
  if (seed.basisRef !== undefined) f.basisRef = seed.basisRef
  if (seed.secondAnchor !== undefined) f.secondAnchor = seed.secondAnchor
  if (seed.detail !== undefined) f.detail = seed.detail
  return f
}

/** 可扫描块：有文本、且未被 excluded 标记（引文 / 古籍 / 代码 / 文本框 / 域代码 / 修订区）。 */
export function scannableBlocks(bm: BookMap): BookBlock[] {
  const all = Array.isArray(bm?.blocks) ? bm.blocks : []
  const out: BookBlock[] = []
  for (const b of all) {
    if (!b || typeof b.blockId !== 'string' || typeof b.text !== 'string') continue
    if (b.excluded !== undefined) continue
    if (b.text.length === 0) continue
    out.push(b)
  }
  return out
}

/** blockId → BookBlock 的索引（重复 blockId 取首个）。 */
export function blockIndexMap(bm: BookMap): Map<string, BookBlock> {
  const map = new Map<string, BookBlock>()
  for (const b of Array.isArray(bm?.blocks) ? bm.blocks : []) {
    if (!b || typeof b.blockId !== 'string') continue
    if (!map.has(b.blockId)) map.set(b.blockId, b)
  }
  return map
}

// ---------------------------------------------------------------- 数字解析

const CN_DIGITS: Record<string, number> = {
  零: 0,
  〇: 0,
  一: 1,
  二: 2,
  两: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  七: 7,
  八: 8,
  九: 9,
}

/**
 * 解析阿拉伯数字（半角/全角）或中文数字（≤ 999：一、十二、二十一、一百零二 …）。
 * 无法解析返回 null（不抛错）。
 */
export function parseCnOrArabicNumber(input: string): number | null {
  if (typeof input !== 'string') return null
  const s = input.trim()
  if (s.length === 0) return null
  const nf = s.normalize('NFKC')
  if (/^\d+$/.test(nf)) return Number.parseInt(nf, 10)
  let total = 0
  let digit = 0
  let sawAny = false
  for (const ch of s) {
    if (Object.prototype.hasOwnProperty.call(CN_DIGITS, ch)) {
      digit = CN_DIGITS[ch] as number
      sawAny = true
    } else if (ch === '十') {
      total += (digit === 0 ? 1 : digit) * 10
      digit = 0
      sawAny = true
    } else if (ch === '百') {
      total += (digit === 0 ? 1 : digit) * 100
      digit = 0
      sawAny = true
    } else if (ch === '千') {
      total += (digit === 0 ? 1 : digit) * 1000
      digit = 0
      sawAny = true
    } else {
      return null
    }
  }
  if (!sawAny) return null
  return total + digit
}

/** 编号 token 归一：去空白，把各种连字符/点（. ． － – —）统一成 '-'（用于图/表/式编号比较）。 */
export function normalizeNumberToken(s: string): string {
  return s.replace(/\s+/g, '').replace(/[－–—．.]/g, '-')
}

/** 解析带千分位的数字串（'4,002' → 4002）。 */
export function toNumber(s: string): number {
  return Number(String(s).replace(/,/g, ''))
}

/** 数字的可读格式（整数原样；小数最多 6 位并去尾零）。 */
export function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return String(n)
  if (Number.isInteger(n)) return String(n)
  return String(Number(n.toFixed(6)))
}
