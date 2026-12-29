/**
 * src/mechanical/checkers/formula.ts —— 公式格式识别与确定性排版纠偏（D-082）。
 *
 * 目标（用户口径）：「识别格式、公式错误，提出修改建议，调整成正确格式」。
 * 范围：纯确定性、零外联、只处理**有唯一正确排版**的常见格式错误，不改数学语义：
 *  1) C-FORMAT-SCI：科学计数法负指数上标破损（10⁻¹4 / 10⁻5 / 10^-14 / 10^{-5}）→ 10⁻¹⁴ / 10⁻⁵；
 *  2) C-FORMAT-REL：关系/运算符号全角误排（x＝y、a＋b、a－b、a×b、a÷b、x≤y、x≥y、x≠y）
 *     → 半角数学符号（仅当符号紧邻数学原子，避免误改中文正文里的全角标点）；
 *  3) C-FORMAT-DELIM：公式定界符全半角误配（如 `（x＋1）＝2` 中成对全角圆括号包住数学表达式）
 *     → 半角圆括号（仅当括号内含数学运算符/关系符，且两侧无中文文字）；
 *  4) C-FORMAT-SCRIPT：纯上下标字符夹杂普通数字（如 `x² + 3` 正常、`x²3` 不判），仅对明确破损的
 *     Unicode 上下标连续串（如 `¹4`、`⁻¹4`）给建议；这类与 (1) 合并处理。
 *
 * 所有 finding 满足：
 *  - anchor 精确落在待改片段，`old === block.text.slice(charStart, charEnd)`；
 *  - `newText` 是唯一正确格式，triage='error'、severity='MINOR'、confidence='certain' → 裁决层生成 A 类
 *    auto 与 suggestedEdit，工作台确认即可一键调整成正确格式（经 fix / export 通道同源写回，不覆盖原稿）；
 *  - 不改块级 `excluded`（如 .tex 数学环境 texProtected）内容——那些由 M-10 只读保护，另走符号台账与 OCR 侧车。
 */
import type { BookBlock, BookMap } from '../../contracts.ts'
import type { MechFinding } from '../types.ts'
import { mkFinding, scannableBlocks } from './common.ts'

const CHECKER_ID = 'formula'
const CAT = 'format'

interface Anchor {
  blockId: string
  start: number
  end: number
  old: string
}

function anchorAt(b: BookBlock, start: number, end: number): Anchor | null {
  if (start < 0 || end > b.text.length || end <= start) return null
  const old = b.text.slice(start, end)
  if (!old.trim()) return null
  return { blockId: b.blockId, start, end, old }
}

function push(out: MechFinding[], a: Anchor, ruleId: string, message: string, newText: string): void {
  if (newText === a.old) return
  out.push(
    mkFinding({
      checkerId: CHECKER_ID,
      ruleId,
      blockId: a.blockId,
      charStart: a.start,
      charEnd: a.end,
      old: a.old,
      newText,
      message,
      category: CAT,
      severity: 'MINOR',
      triage: 'error',
      confidence: 'certain',
      ruleTag: `formula_${ruleId.toLowerCase().replace(/^c-/, '')}`,
    }),
  )
}

// ---------------------------------------------------------------- 1) 科学计数法负指数上标

const SUP_DIGIT: Record<string, string> = {
  '⁰': '0', '¹': '1', '²': '2', '³': '3', '⁴': '4', '⁵': '5', '⁶': '6', '⁷': '7', '⁸': '8', '⁹': '9',
  '⁻': '-', '⁃': '-', '⁺': '+',
}
const SUP_CHARS = new Set(Object.keys(SUP_DIGIT))
/** 10⁻¹4 / 10⁻5 / 10^-14 / 10^{-5}：底数 10 后跟破损的负指数上标（末位数字未进上标，或 ^ 写法未排版）。 */
const SCI_BAD_RE = /10(?:[⁻⁃⁺][⁰¹²³⁴⁵⁶⁷⁸⁹]{0,2}[0-9]|[⁰¹²³⁴⁵⁶⁷⁸⁹]{0,2}[⁻⁃][0-9⁰¹²³⁴⁵⁶⁷⁸⁹]+|\^\{?-[0-9]+\}?)/g

function normalizeSuperscriptDigits(s: string): string {
  let out = ''
  for (const ch of s) out += SUP_DIGIT[ch] ?? ch
  return out
}

/** 把纯数字（允许前导负号）转成 Unicode 上标；0-9 与 - → ⁰-⁹ / ⁻。 */
const SUP_FROM_ASCII: Record<string, string> = {
  '0': '⁰', '1': '¹', '2': '²', '3': '³', '4': '⁴', '5': '⁵', '6': '⁶', '7': '⁷', '8': '⁸', '9': '⁹', '-': '⁻', '+': '⁺',
}

function toSuperscript(s: string): string {
  let out = ''
  for (const ch of s) out += SUP_FROM_ASCII[ch] ?? ch
  return out
}

/** 判定「紧邻全角关系符左侧」的数学表达式（如 `f(x)＝（x＋1）÷2` 中的 `f(x)＝`），
 *  避免把中文句子里的全角等号误判为公式。 */
function isMathRelationContext(text: string, pos: number): boolean {
  const left = text.slice(0, pos)
  const right = text.slice(pos + 1)
  const l = left.slice(-1)
  const r = right.charAt(0)
  return MATH_ATOM.test(l) && MATH_ATOM.test(r) && !/[\u4e00-\u9fff]/.test(l + r)
}

/** 仅当 `10⁻¹4` 这类「上标串 + 尾部普通数字」或 `10^-14` 这类 caret 写法时产出唯一正确上标。 */
export function checkScientificNotation(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  for (const b of scannableBlocks(bm)) {
    for (const m of b.text.matchAll(SCI_BAD_RE)) {
      const raw = m[0]
      // 已全部为上标（10⁻¹⁴）不在此列；正则保证至少含一个普通数字或 ^ 写法
      let exp: string | null = null
      const caret = /^10\^\{?(-?\d+)\}?$/.exec(raw)
      if (caret) {
        exp = caret[1]!.replace(/^-/, '')
      } else {
        const after10 = raw.slice(2)
        // 支持 10⁻¹4（⁻¹ 为上标，4 为普通数字）与 10⁻14（⁻ 上标，14 普通数字）
        const normalized = normalizeSuperscriptDigits(after10)
        if (/^-\d+$/.test(normalized)) exp = normalized.slice(1)
      }
      if (!exp || exp.length === 0) continue
      // 不误判 10⁻（无数字）
      const a = anchorAt(b, m.index, m.index + raw.length)
      if (!a) continue
      push(out, a, 'C-FORMAT-SCI', `科学计数法负指数上标排版破损（${raw}），应统一为上标 10${toSuperscript('-' + exp)}`, `10${toSuperscript('-' + exp)}`)
    }
  }
  return out
}

// ---------------------------------------------------------------- 2) 公式内全角关系/运算符

/** 数学原子：数字、拉丁/希腊字母、常见变量符号、右括号、上标/下标数字。 */
const MATH_ATOM = /[0-9A-Za-zα-ωΑ-Ω()[\]⁰¹²³⁴⁵⁶⁷⁸⁹⁻⁺_＝＋－×÷≤≥≠≈=<>+\-]/
const FULL_MATH_OP: Record<string, string> = {
  '＝': '=', '＋': '+', '－': '-', '×': '×', '÷': '÷',
  '≤': '≤', '≥': '≥', '≠': '≠', '≈': '≈', '＜': '<', '＞': '>',
}
const NEEDS_HALF = new Set(['＝', '＋', '－', '＜', '＞'])
const FULL_OP_RE = /[＝＋－＜＞≤≥≠≈×÷]/g

/** 全角关系/运算符夹在两个数学原子之间 → 半角数学符号；避免误改中文正文标点。 */
export function checkFormulaOperators(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  for (const b of scannableBlocks(bm)) {
    for (const m of b.text.matchAll(FULL_OP_RE)) {
      const ch = m[0]
      if (!NEEDS_HALF.has(ch)) continue
      const i = m.index
      const before = i > 0 ? b.text.slice(0, i) : ''
      const after = b.text.slice(i + 1)
      const left = before.slice(-1)
      const right = after.charAt(0)
      if (!MATH_ATOM.test(left) || !MATH_ATOM.test(right)) continue
      // 中文文字紧邻 → 视为中文标点语境，不判
      if (/[\u4e00-\u9fff]/.test(left) || /[\u4e00-\u9fff]/.test(right)) continue
      const a = anchorAt(b, i, i + 1)
      if (!a) continue
      push(out, a, 'C-FORMAT-OP', `公式中的全角运算符「${ch}」应排版为半角「${FULL_MATH_OP[ch]}」`, FULL_MATH_OP[ch]!)
    }
    // 关系符后紧跟全角括号（如 `f(x)＝（x＋1）÷2`）：左侧为数学原子、右侧为「（」，
    // 此时全角＝属公式关系符而非中文标点，归一为半角 =，与定界符纠偏衔接。
    for (const m of b.text.matchAll(/＝(?=（)/g)) {
      const i = m.index
      const left = i > 0 ? b.text.slice(0, i).slice(-1) : ''
      if (!MATH_ATOM.test(left) || /[\u4e00-\u9fff]/.test(left)) continue
      const a = anchorAt(b, i, i + 1)
      if (a) push(out, a, 'C-FORMAT-OP', '公式中的全角等号「＝」应排版为半角「=」', '=')
    }
  }
  return out
}

// ---------------------------------------------------------------- 3) 公式定界符全半角误配

/** 成对全角圆括号包住纯数学表达式（含 = + - × ÷ 等），且括号外紧邻数学原子 → 半角括号。 */
const FULL_PAREN_MATH_RE = /（([^（）]*[＝＋－×÷≤≥≠≈<>+-=][^（）]*)）/g

export function checkFormulaDelimiters(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  for (const b of scannableBlocks(bm)) {
    for (const m of b.text.matchAll(FULL_PAREN_MATH_RE)) {
      const inner = m[1]!
      // 内含中文 → 中文括注，不判
      if (/[\u4e00-\u9fff]/.test(inner)) continue
      const i = m.index
      // D-087：题录「年份（期号）」（如 1983（1））是 GB/T 7714 中文期号体例，不是数学括号；
      // 仅在整对括号前紧邻年份数字时豁免（含负号/小数点等数学运算符的表达式不受影响）。
      if (i >= 4 && /\d{4}$/.test(b.text.slice(0, i))) continue
      const left = i > 0 ? b.text.slice(0, i).slice(-1) : ''
      const right = b.text.slice(i + m[0].length).charAt(0)
      // 两侧：中文标点/空白/行首行尾、数学运算符或数学原子（避免把中文正文括注误判）
      const sideOk = (ch: string): boolean =>
        ch === '' || /[\s，。；：、,.;:!?＝＋－×÷≤≥≠≈=<>+\-]/.test(ch) || MATH_ATOM.test(ch)
      if (!sideOk(left) || !sideOk(right)) continue
      // 定界符内全角运算符由 C-FORMAT-OP 逐项纠偏，此处只改「（ ）」→「( )」，避免区间重叠。
      const a = anchorAt(b, i, i + 1)
      if (a) push(out, a, 'C-FORMAT-DELIM', '数学表达式的左圆括号应排版为半角「(」', '(')
      const a2 = anchorAt(b, i + m[0].length - 1, i + m[0].length)
      if (a2) push(out, a2, 'C-FORMAT-DELIM', '数学表达式的右圆括号应排版为半角「)」', ')')
    }
  }
  return out
}

/** D-082 公式格式识别与纠偏总入口。 */
export function checkFormulaFormat(bm: BookMap): MechFinding[] {
  return [
    ...checkScientificNotation(bm),
    ...checkFormulaOperators(bm),
    ...checkFormulaDelimiters(bm),
  ]
}
