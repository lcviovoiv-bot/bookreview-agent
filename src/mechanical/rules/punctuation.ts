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
 *
 * 审校要点（rev-b2-01 修复）：
 *  - D1  R-QUOTE-CURLY 用状态机配对（无开启引号时才判英寸 5"），避免数字内容丢引号后全部错配。
 *  - D4  R-PUNCT-WIDTH 跳过题录行（`[n] … [M]`，交给 R-REF-GBT7714）与 markdown 脚注标签 `[^1]:`。
 *  - D5  R-PUNCT-WIDTH 的中文语境判定允许跨过相邻半角标点（`中文!;` 一次改完，幂等）。
 *  - D9  R-DASH 不动数字区间（2020—2026 / 20—30% / 3—5 个）。
 *  - D12 R-BRACKET-HALF2FULL 嵌套括号一次解决（外层中文语境 → 内层一并转）；英文作者-年份夹注 (2020) 豁免。
 *  - D14 R-DASH 不动 markdown 表格分隔行 `| --- | --- |`。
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
  isMdTableSeparator,
  isWhitespace,
  mkHit,
  nextNonSpace,
  prevNonSpace,
  protectedSpans,
  rangeTouchesSpans,
  looseRefLineSpans,
  inAnySpan,
  paramString,
} from './shared.ts'

const CAT = 'punctuation'

/** 散文体例规则遇到题录块（params.blockType === 'reference'）直接让位给 R-REF-GBT7714。 */
function isReferenceBlock(params?: RuleParams): boolean {
  return paramString(params, 'blockType') === 'reference'
}

// ---------------------------------------------------------------- R-QUOTE-CURLY

function isEnglishQuote(text: string, open: number, close: number, content: string): boolean {
  if (hasCjk(content)) return false
  // D-117（F-12）：引号内是纯英文单词（字母/空格，如 "hello" / "in situ"）→ 英文引文；即使出现在中文句子里
  // （他说 "hello" 这个词）也不改成弯引号。含数字/斜杠的编号式引文（"GB/T 7714" / "1.44MB"）仍按中文语境改弯引号。
  // 纯英文单词/短句（字母（含重音）、撇号、连字符、常见标点；不含数字/斜杠等编号式）→ 英文引语。
  // r2 #7 修正：旧口径只认「字母+空格」→ "don't" / "e-mail" / "Hello, world" / "café" 仍被改弯引号。
  if (!/[0-9]/.test(content) && /^[A-Za-z\u00c0-\u024f][\p{L}\p{M}'\u2019\-,.!?;: ]*$/u.test(content)) return true
  const prev = prevNonSpace(text, open)
  const next = nextNonSpace(text, close)
  if (isCjk(prev) || isCjk(next)) return false
  return true
}

/** 英寸符号 5" 的右邻：空白 / 标点 / 行尾 / 右括号 / 汉字（B5：5"和7"的屏幕）/ 乘号（M3：5"×7"）。 */
function isInchTail(ch: string | undefined): boolean {
  if (ch === undefined) return true
  if (isWhitespace(ch)) return true
  if (isCjk(ch) || isCjkPunct(ch)) return true
  return '，。；：、！？）】》」』”’,.;:!?)]}×'.includes(ch)
}

/**
 * 英寸符号 vs 开引号（Q3/Q4 最终确定算法，rev-b2-01b 指定）：
 *  1) 取 i 之前紧邻的数字 token（连续 [0-9]+，可带一个小数部分如 3.5）；i-1 不是数字 → false。
 *  2) token 是「4 位整数且在 1900..2100」→ false（年份永不当英寸；2016"十三五" 走开引号）。
 *  3) !isInchTail(text[i+1]) → false。
 *  4) nextQ = 下一个 `"`；不存在 → true（默认英寸，如 `5"和7"的屏幕`）。
 *  5) between = text.slice(i+1, nextQ)：
 *     a. 含数字 → true（5"和7" / 5"×7" / 1"、2"）；
 *     b. 枚举形态 → false：nextQ 之后（跳空格）以 [、，,和与及] 开头且其后（跳空格）是 /\d{1,2}(\.\d)?\s*"/
 *        （`1"甲"、2"乙"、3"丙"` / `1"甲"和2"乙"`）；枚举的**末项**（`3"丙"。` 后面没有下一项）用同一形态的
 *        前置镜像判定：本 token 前的正文以 `N"字"` + 枚举符 结尾（`2"乙"、`）；
 *     c. 否则 → true（默认英寸；`5"的屏幕另称"小屏"。`、`125" 屏幕的投影，宣传为"巨幕"。` 都走这里）。
 * 调用处语义不变：looksLikeInch → continue（open 保持 -1，不消耗后续配对）。
 */
function looksLikeInch(text: string, i: number): boolean {
  // 1) 数字 token（含可选小数部分）
  if (!isDigit(text[i - 1])) return false
  let k = i - 1
  while (k >= 0 && isDigit(text[k]!)) k--
  let tokStart = k + 1
  if (text[k] === '.' && isDigit(text[k - 1])) {
    let j = k - 1
    while (j >= 0 && isDigit(text[j]!)) j--
    tokStart = j + 1
  }
  const token = text.slice(tokStart, i)
  // 2) 4 位年份永不英寸
  if (/^\d{4}$/.test(token)) {
    const n = Number(token)
    if (n >= 1900 && n <= 2100) return false
  }
  // 3) 右邻
  if (!isInchTail(text[i + 1])) return false
  // 4) 没有下一个 " → 默认英寸
  const nextQ = text.indexOf('"', i + 1)
  if (nextQ < 0) return true
  // 5a) between 含数字
  const between = text.slice(i + 1, nextQ)
  if (/\d/.test(between)) return true
  // 5b) 枚举（后续项）：nextQ 之后 `、2"` 形态
  if (/^\s*[、，,和与及]\s*\d{1,2}(?:\.\d)?\s*"/.test(text.slice(nextQ + 1))) return false
  // 5b') 枚举（末项）：本 token 前是 `、"上一项"` 形态
  const beforeTok = text.slice(0, tokStart)
  if (/\d{1,2}(?:\.\d)?\s*"[^"]{1,2}"\s*[、，,和与及]\s*$/.test(beforeTok)) return false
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

  // ---- 双引号 " → “ ”（状态机：open = 当前开启引号的位置，-1 = 无）
  // 按位配对（Q1）：`"A""B"` 的中间两枚是「闭 + 开」，各走一次状态机即可正确配对；
  //   只有真正相邻、中间无内容的 `""`（content.length === 0）不产出 hit —— 两枚一起跳过并把 open 复位，
  //   这样 `他说""你好""` / `甲""乙""丙` 不会产出半对，重扫也是 0 命中（幂等）。
  let open = -1
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '"') continue
    if (inSpans(spans, i) || touchesProtected(i)) {
      open = -1
      continue
    }
    if (open < 0) {
      // 无开启引号：只有短数字后的英寸符号（5"、7"×）才跳过；2016"十三五"、1"甲" 按开引号走（Q3）
      if (looksLikeInch(text, i)) continue
      open = i
      continue
    }
    // 闭合候选
    const content = text.slice(open + 1, i)
    if (content.length === 0) {
      // 空引号 "" → 两枚一起跳过（不产出半对）；下一枚仍是新开启
      open = -1
      continue
    }
    if (excludeEnglish && isEnglishQuote(text, open, i, content)) {
      open = -1
      continue
    }
    hits.push(mkHit('R-QUOTE-CURLY', text, open, open + 1, '“', msgOpen, CAT, d))
    hits.push(mkHit('R-QUOTE-CURLY', text, i, i + 1, '”', msgClose, CAT, d))
    open = -1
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

interface BrPair {
  o: number
  c: number
  convert: boolean
}

function scanBracketHalf2Full(text: string, params?: RuleParams): RuleHit[] {
  const spans = protectedSpans(text)
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }

  // 1) 配对（栈）
  const pairs: BrPair[] = []
  const stack: number[] = []
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (ch === '(') {
      if (!inSpans(spans, i)) stack.push(i)
    } else if (ch === ')') {
      if (inSpans(spans, i)) continue
      const o = stack.pop()
      if (o === undefined) continue
      pairs.push({ o, c: i, convert: false })
    }
  }
  if (pairs.length === 0) return []

  // D-117（r2 #4）：parentOf 原为每个配对 O(P) 扫全部配对（O(P²)，3 万层括号 4.5s）→ 改一次栈扫描 O(P log P)。
  // pairs 由括号栈配对生成（properly nested）；按 `o` 升序、`c` 降序处理：栈顶即最近的外层包含对。
  const parentIdx = new Array<number>(pairs.length).fill(-1)
  {
    const ord = pairs.map((_, i) => i).sort((a, b) => pairs[a]!.o - pairs[b]!.o || pairs[b]!.c - pairs[a]!.c)
    const st: number[] = []
    for (const idx of ord) {
      const p = pairs[idx]!
      while (st.length > 0 && pairs[st[st.length - 1]!]!.c <= p.o) st.pop()
      parentIdx[idx] = st.length > 0 ? st[st.length - 1]! : -1
      st.push(idx)
    }
  }
  const parentOf = (idx: number): number => parentIdx[idx] ?? -1

  // 2) 外层优先判定（父级为中文语境时内层一并转 → 一遍收敛）
  const order = pairs.map((_, i) => i).sort((a, b) => pairs[a]!.o - pairs[b]!.o || pairs[b]!.c - pairs[a]!.c)
  // D-117（r3 #5）：contentHasCjk / authorYear 改用前缀和 O(1) 查询，不再对每对括号 slice 整段 content（嵌套 3 万层 O(P²)→线性）。
  const cjkPrefix = new Int32Array(text.length + 1)
  const nonDigitPrefix = new Int32Array(text.length + 1)
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    cjkPrefix[i + 1] = cjkPrefix[i]! + (isCjk(ch) || isCjkPunct(ch) ? 1 : 0)
    const plain = isDigit(ch) || isWhitespace(ch) || ch === ',' || ch === '，' || ch === '-' || ch === '–' || ch === '—'
    nonDigitPrefix[i + 1] = nonDigitPrefix[i]! + (plain ? 0 : 1)
  }
  for (const idx of order) {
    const p = pairs[idx]!
    // 括号包住受保护区（如 markdown 链接 URL）→ 不动
    if (rangeTouchesSpans(spans, p.o, p.c + 1)) continue
    const prev = prevNonSpace(text, p.o)
    const next = nextNonSpace(text, p.c)
    const contentHasCjk = cjkPrefix[p.c]! - cjkPrefix[p.o + 1]! > 0
    const prevCh = text[p.o - 1]
    // 函数调用 f(x) / g(1)：紧贴 ASCII 字母或数字且内部无汉字 → 不报
    const fnCall = !contentHasCjk && prevCh !== undefined && (isAsciiLetter(prevCh) || isDigit(prevCh))
    // 英文作者-年份夹注：内容纯数字（可含空格 / 逗号 / 连字符），左邻为英文姓氏 → 不报
    const authorYear = p.c > p.o + 1 && nonDigitPrefix[p.c]! - nonDigitPrefix[p.o + 1]! === 0 && prev !== undefined && isAsciiLetter(prev)

    let convert = contentHasCjk || isCjk(prev) || isCjk(next) || isCjkPunct(prev) || isCjkPunct(next)
    if (fnCall || authorYear) convert = false
    else {
      const pidx = parentOf(idx)
      if (pidx >= 0 && pairs[pidx]!.convert) convert = true
    }
    p.convert = convert
    if (!convert) continue
    hits.push(mkHit('R-BRACKET-HALF2FULL', text, p.o, p.o + 1, '（', '中文语境下圆括号应使用全角（', CAT, d))
    hits.push(mkHit('R-BRACKET-HALF2FULL', text, p.c, p.c + 1, '）', '中文语境下圆括号应使用全角）', CAT, d))
  }
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_BRACKET_HALF2FULL: TextRule = {
  ruleId: 'R-BRACKET-HALF2FULL',
  nameZh: '括号全半角',
  category: CAT,
  scan: scanBracketHalf2Full,
  describe: () => ({
    params: ['exclude'],
    defaultExclude: ['英文语境', '公式与函数调用', '英文作者-年份夹注 (2020)'],
  }),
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
      hits.push(mkHit('R-ELLIPSIS', text, i, j, '……', '省略号应为六个点（……）', CAT, d))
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

  const lineBounds = (pos: number): { lineStart: number; lineEnd: number } => {
    const lineStart = text.lastIndexOf('\n', pos - 1) + 1
    const nl = text.indexOf('\n', pos)
    return { lineStart, lineEnd: nl < 0 ? text.length : nl }
  }
  /** 数字区间（2020—2026 / 20—30% / 3—5 个）：两侧均数字 → 不是破折号。 */
  const isNumericRange = (s: number, e: number): boolean => {
    // B6：2020年—2026年 这类带 年/月/日 的区间同样算数字区间
    let l = s - 1
    while (l >= 0 && (isWhitespace(text[l]) || '年月日'.includes(text[l]!))) l--
    let r = e
    while (r < text.length && (isWhitespace(text[r]) || '年月日'.includes(text[r]!))) r++
    return l >= 0 && r < text.length && isDigit(text[l]) && isDigit(text[r])
  }
  /**
   * D-100：收紧名称/事名连接号（一字线 `—`，GB/T 15834）豁免，恢复 R-DASH 对解释性单破折号检出。
   * 仅豁免两类：① 专名/代号 + 一字线 + 2..6 位纯数字编号（「先锋—2011」）；
   * ② 同行 ≥2 处单「—」且右侧 2..8 字对称名词链（「情况预知—过程评价—效果反馈」）；
   * ③ 单处连接号要求左 ≤6 字、右 2..5 字，且排除解释/数量结构起头。
   */
  const isNameConnector = (s: number, e: number): boolean => {
    if (e - s !== 1) return false
    const l = text[s - 1]
    const r = text[e]
    if (l === undefined || r === undefined) return false
    const alnum = (ch: string): boolean => isCjk(ch) || isDigit(ch) || isAsciiLetter(ch)
    if (!alnum(l) || !alnum(r)) return false
    let ls = s - 1
    while (ls > 0 && alnum(text[ls - 1]!)) ls--
    let re = e
    while (re < text.length && alnum(text[re]!)) re++
    const leftLen = s - ls
    const rightLen = re - e
    if (leftLen < 2) return false
    const rightToken = text.slice(e, re)
    if (/^\d{2,6}$/.test(rightToken)) return true
    const { lineStart, lineEnd } = lineBounds(s)
    const lineSlice = text.slice(lineStart, lineEnd)
    const singleDashesInLine = (lineSlice.match(/(?<!—)—(?!—)/g) ?? []).length
    if (/^(?:是|即|如|这|那|此|其|有|在|为|由|把|被|让|使|但|而|却|更|最|正|都|也|又)/.test(rightToken)) return false
    if (/^[一二三四五六七八九十百千万两][个支条种名位家对双副套批块张次层步项类篇本部只台]/.test(rightToken)) return false
    if (rightToken.length >= 2 && text[e + 1] === '是') return false
    if (singleDashesInLine >= 2 && rightLen >= 2 && rightLen <= 8) return true
    return leftLen <= 6 && rightLen >= 2 && rightLen <= 5
  }

  // ---- 连字符 -- （≥2 个）→ ——
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '-') continue
    let j = i
    while (j < text.length && text[j] === '-') j++
    const run = j - i
    if (run >= 2 && !inSpans(spans, i)) {
      const { lineStart, lineEnd } = lineBounds(i)
      const line = text.slice(lineStart, lineEnd)
      // markdown 表格分隔行 / 水平线 | --- | --- | / ---- 不动
      if (isMdTableSeparator(line) || /^-+$/.test(line.trim())) {
        i = j - 1
        continue
      }
      // HTML 注释 / 箭头 --> 不动
      if (text[j] === '>' || text[i - 1] === '<') {
        i = j - 1
        continue
      }
      // 数字区间 2020--2026 不动
      if (isNumericRange(i, j)) {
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
      if (isNumericRange(i, j) || isNameConnector(i, j)) {
        i = j - 1
        continue
      }
      // D-106：西文/双语标题排版中两侧均留半角空格且至少一侧紧邻英文/数字的单个 em-dash（如 "Part 1 — Title"）不改为中文双破折号
      if (
        run === 1 &&
        i > 0 && j < text.length &&
        text[i - 1] === ' ' && text[j] === ' ' &&
        (isAsciiAlnum(prevNonSpace(text, i - 1)) || isAsciiAlnum(nextNonSpace(text, j)))
      ) {
        i = j - 1
        continue
      }
      hits.push(mkHit('R-DASH', text, i, j, '——', '破折号应为「——」（占两个汉字位）', CAT, d))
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
  describe: () => ({
    params: ['exclude'],
    defaultExclude: ['代码', '网址', 'markdown 分隔线', '数字区间（2020—2026、20—30%）'],
  }),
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
const HALF_PUNCT_CHARS = ',.;:!?'

/**
 * 中文语境判定（D-117 / r2 #4 / r3 #4：严格 O(n)）：对每个位置 i，从 i 往左 / 往右跳过空白与相邻的半角标点，
 * 遇到汉字 / 中文标点即算中文语境。
 * 预计算「最近的非空白位置」（prevNS / nextNS）→ 空白跳转 O(1)（旧版每位置内层 while 跳空白 → 长空白段 O(n²)，3 万空格 1.9s）；
 * left[i] / right[i] 对相邻半角标点复用已算结果，整体一次线性扫描。
 */
function chineseNearbyFlags(text: string): boolean[] {
  const n = text.length
  const isSpace = (ch: string): boolean => ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\u00a0'
  const prevNS = new Int32Array(n + 1).fill(-1)
  {
    let last = -1
    for (let i = 0; i < n; i++) {
      prevNS[i] = last
      if (!isSpace(text[i]!)) last = i
    }
  }
  const nextNS = new Int32Array(n + 1).fill(n)
  {
    let nxt = n
    for (let i = n - 1; i >= 0; i--) {
      nextNS[i] = nxt
      if (!isSpace(text[i]!)) nxt = i
    }
  }
  const left = new Array<boolean>(n + 1).fill(false)
  for (let i = 0; i < n; i++) {
    const j = prevNS[i]!
    if (j < 0) { left[i] = false; continue }
    const ch = text[j]!
    if (isCjk(ch) || isCjkPunct(ch)) left[i] = true
    else if (HALF_PUNCT_CHARS.includes(ch)) left[i] = left[j]!
    else left[i] = false
  }
  const right = new Array<boolean>(n + 1).fill(false)
  for (let i = n - 1; i >= 0; i--) {
    const k = nextNS[i]!
    if (k >= n) { right[i] = false; continue }
    const ch = text[k]!
    if (isCjk(ch) || isCjkPunct(ch)) right[i] = true
    else if (HALF_PUNCT_CHARS.includes(ch)) right[i] = right[k]!
    else right[i] = false
  }
  const flags = new Array<boolean>(n).fill(false)
  for (let i = 0; i < n; i++) flags[i] = left[i]! || right[i]!
  return flags
}

function scanPunctWidth(text: string, params?: RuleParams): RuleHit[] {
  if (isReferenceBlock(params)) return []
  const spans = protectedSpans(text)
  const refSpans = looseRefLineSpans(text)
  const nearCjk = chineseNearbyFlags(text)
  // D-117（r3 #7）：对每个位置 i，`nextNonChain[i]` = 从 i 起跳过空白与半角标点后的第一个下标（n = 到结尾）——O(n) 预计算，
  // 替代旧的逐位置前瞻 + 256 上限（超长标点链会被截断只转前半 → 混合标点）。
  const nextNonChain = new Int32Array(text.length + 1).fill(text.length)
  for (let k = text.length - 1; k >= 0; k--) {
    const ch = text[k]!
    if (!isWhitespace(ch) && HALF_TO_FULL[ch] === undefined) nextNonChain[k] = k
    else nextNonChain[k] = nextNonChain[k + 1]!
  }
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }

  const isFootnoteColon = (i: number): boolean => {
    const ls = text.lastIndexOf('\n', i - 1) + 1
    return /^\s*\[\^?\d+\]:$/.test(text.slice(ls, i + 1))
  }

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    const full = HALF_TO_FULL[ch]
    if (!full) continue
    if (inSpans(spans, i)) continue
    // 题录行交给 R-REF-GBT7714（GB/T 7714 著录用半角标点，不能按散文全角化）
    if (inAnySpan(refSpans, i)) continue
    // markdown 脚注定义 `[^1]: …` 的冒号不动
    if (ch === ':' && isFootnoteColon(i)) continue

    const l = prevNonSpace(text, i)
    const r = nextNonSpace(text, i)
    if (l === undefined && r === undefined) continue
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
    // D-117（F-12）：中英双语混排的标点（右侧紧跟/隔空格接 ASCII 字母，如 中文:English / 中文, English / 中文! English）
    // 保持半角，不判为中文句内标点（避免把双语写法的排版约定误改）。
    // r2 #8 修正：右邻是一串半角标点（,! / !? / ;?）时，看整条链之后的第一个非标点字符——是 ASCII 字母则
    // 整条链都保留半角（旧实现只跳过第一个 → 链上其余仍被转全角 → 混合标点 `中文，!English`）。
    {
      const j = nextNonChain[i + 1] ?? text.length
      if (j < text.length && isAsciiLetter(text[j]!)) continue
    }
    // 中文语境（可跨过相邻半角标点；O(1) 预计算表）
    if (!nearCjk[i]) continue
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
    params: ['exclude', 'blockType'],
    defaultExclude: ['数字小数点 / 千分位', '英文缩写', '网址', '代码', '题录行（交给 R-REF-GBT7714）'],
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
