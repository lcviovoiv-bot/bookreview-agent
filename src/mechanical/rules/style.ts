/**
 * src/mechanical/rules/style.ts —— 体例类文本规则（CONTRACTS §3 冻结 ruleId）。
 *
 * R-SPACE-CJK-LATIN  中文与英文 / 数字之间空格（params.mode: 'on'|'off'，默认 on）
 * R-SPACE-REDUNDANT  行首行尾空白、句中连续多空格（不含段首缩进）
 * R-NUM-THOUSAND     四位以上数字千分位（排除年份 / 编号 / 页码 / 文号 / 电话 / 小数）
 * R-UNIT-SPACE       数字与单位间空格；℃ / % / ° 形态（单位表 lexicon/单位表.tsv）
 * R-SEQ-STYLE        序号层级统一（params.pattern 如 ['一、','（一）','1.','（1）']，默认 1、→1.）
 *                    含罗马数字序列（I/II/III/IV…、i/ii/iii…，etype 对照第 3 项）：非规范写法校验

 * R-DATE-FORMAT      2026.12.18 / 2026/12/18 → 2026年12月18日（排除版本号 / 编号 / 文号 / 页码）
 * R-REF-GBT7714      题录著录（轻量：标点与字段分隔；不够格不报）
 */
import type { Lexicon, RuleHit, RuleParams, TextRule, UnitEntry } from '../types.ts'
import { getDefaultLexicon } from '../lexicon.ts'
import {
  applyExcludes,
  escapeRegExp,
  finalizeHits,
  inAnySpan,
  isAsciiAlnum,
  isAsciiLetter,
  isCjk,
  isDigit,
  isWhitespace,
  mkHit,
  paramString,
  paramStringArray,
  protectedSpans,
  rangeTouchesSpans,
  looseRefLineSpans,
  REF_TYPE_RE,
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
    // 编号 / 日期习惯写法不拆：第3章、图1-1、2026年、12月、〔注1〕
    // 注意：前缀字（第/图/表/注…）只在「数字在右」方向豁免；后缀字只在「数字在左」方向豁免。
    const CJK_PREFIX = '共第图表格式卷期页章节条款项版次注式例稿题案'
    // 字母编号标签（B2）：第A章、表A.1、图A-1、附录A、式C、注D、卷E、第X节
    const LABEL_PREFIX = CJK_PREFIX + '附录录'
    /**
     * 位置 idx 是一个「标签字母」：idx-1 是编号前缀字（第/表/图/式/注/卷/录…）且 idx-2 不是数字。
     * 例：表A、图A-1、第A章、附录A 是标签；「第3章A」的 A 不是（章 前是数字 3 → 按 章A 报空格）。
     */
    const isLabelLetter = (idx: number): boolean => {
      const p = text[idx - 1]
      if (p === undefined || !LABEL_PREFIX.includes(p)) return false
      const pp = text[idx - 2]
      if (pp !== undefined && isDigit(pp)) return false
      return true
    }
    const CJK_SUFFIX = '年月日号章节页条卷期项版次倍'
    // D-102 量词与汉字数词位：数字 + 数词位/量词整体不拆（5万 / 3亿 / 近3十年 / 共12章 / 10个 / 3条）
    // D-106 量词与汉字数词位：数字 + 数词位/量词整体不拆（3120人 / 200辆 / 5段 / 7处 / 32场 / 晚8点 / 2例 / 1天）
    const CJK_MEASURE = CJK_SUFFIX + '十百千万亿人元米吨克天点场处段例辆棵座道笔起户员个份种类篇本部位家只台套组批块张佛像次层页册卷项条名开折成'
    // D-091：中文量词/词素续接（「公里/分钟/小时/多年/的/博士生」等），
    // 数字与这些常见名词性后缀在中文书稿中习惯连写，不按「中文↔数字加空格」拆分。
    const NUM_SUFFIX = CJK_MEASURE + '世纪年代时代周年级舱舰门余公理钟里分秒小时小時博班堂智荷件事岁句多后前初中末度'
    // 数量短语左侧常见词素（「建成」「某大学」「此后」「公司」「总数」…）：仅在数字串右侧
    // 紧跟 NUM_SUFFIX 时用于豁免串左端，不放宽独立数字串（「混排123数字」）口径。
    const NUM_QUANTIFIER_LEFT = '亡伤为在达于资目晚人約约近超逾至到自共成学后司数建课报天宫航师员团队伍名个件项场教指战车舰艇连营排班予短降立产量'
    const boundaries: number[] = []
    for (let i = 1; i < text.length; i++) {
      const a = text[i - 1]!
      const b = text[i]!
      const cjkAlnum = (isCjk(a) && isAsciiAlnum(b)) || (isAsciiAlnum(a) && isCjk(b))
      if (!cjkAlnum) continue
      // D-106：公文/新闻隐名脱敏占位符（如「xx市」「XX镇」「x月x日」：纯由 x/X 组成的 1..4 字符占位串紧邻汉字）不加空格
      if ((isCjk(a) && (b === 'x' || b === 'X')) || ((a === 'x' || a === 'X') && isCjk(b))) {
        let xs = isAsciiLetter(a) ? i - 1 : i
        while (xs > 0 && isAsciiAlnum(text[xs - 1]!)) xs--
        let xe = isAsciiLetter(b) ? i + 1 : i
        while (xe < text.length && isAsciiAlnum(text[xe]!)) xe++
        if (/^[xX]{1,4}$/.test(text.slice(xs, xe))) continue
      }
      // CJK 在左、数字在右：第3章 / 图1-1 / 注1
      if (isCjk(a) && isDigit(b) && CJK_PREFIX.includes(a)) continue
      // B2/M2：字母编号（第A章 / 表A.1 / 图A-1 / 附录A / 式C / 注D / 卷E / 第X节）不拆空格；
      // 标签字母两侧（表A→A与）都豁免，保证「表A与表B」对称、一遍收敛；「第3章A」的 A 不是标签字母 → 照报 章A。
      if (isCjk(a) && isAsciiLetter(b) && isLabelLetter(i)) continue
      if (isAsciiLetter(a) && isCjk(b) && isLabelLetter(i - 1)) continue
      // 数字在左、CJK 在右：2026年 / 12月 / 第3章 / 10个 / 55岁的
      if (isAsciiAlnum(a) && (NUM_SUFFIX + '的').includes(b)) continue
      // 汉字（日期单位）在左、数字在右：年12 / 月18
      if (isCjk(a) && isDigit(b) && CJK_SUFFIX.includes(a)) continue
      // D-088：连续多位数（长度≥2）与紧邻汉字/量词/编号的边界不拆：真实 111 页 .doc
      // 493 条 / 170 页方正 PDF 525 条 R-SPACE-CJK-LATIN 命中几乎全为「至20世纪」「不到10分钟」
      // 「826门」这类逐位碎片误报；多位数夹在两独立汉字之间（「混排12数字」）仍按原口径加空格，
      // 单数字、中文-英文混排口径不放宽。
      if (isDigit(b) || isDigit(a)) {
        // 同一数字串的所有「汉字↔数字」边界统一判定：只要串端紧邻中文量词/数量后缀
        // （「27岁」「69门」「2000余人」「20公里」），整段数字串（含逐位碎片边界）不拆；
        // 但「混排123数字」两侧不是量词 → 串端照常加空格。
        let ns = i
        while (ns > 0 && isDigit(text[ns - 1])) ns--
        let ne = i
        while (ne < text.length && isDigit(text[ne])) ne++
        const leftUnit = ns > 0 && NUM_SUFFIX.includes(text[ns - 1]) && ne - ns >= 2
        const rightUnit = ne < text.length && NUM_SUFFIX.includes(text[ne]) && ne - ns >= 2
        if (leftUnit || rightUnit) continue
        // 同一数量短语：「某大学27岁」「建成69门」「此后10多年」「公司253航班」——数字串右侧
        // 已是量词/数量后缀，左侧为常见搭配词素 → 串左端也不拆（避免「学 2」「成 6」碎片）
        if (ne - ns >= 2 && ne < text.length && NUM_SUFFIX.includes(text[ne]) && ns > 0 && NUM_QUANTIFIER_LEFT.includes(text[ns - 1])) continue
        // D-102：单数字右接汉字数词位（「近3十年」「约5万」「超3亿」「达2千」）属同一中文数量短语，不拆「近 3 十」
        if (ne - ns === 1 && ne < text.length && '十百千万亿'.includes(text[ne]!) && ns > 0 && NUM_QUANTIFIER_LEFT.includes(text[ns - 1]!)) continue
        // 百分比/千分比：「下降50%」「增长12.5％」——数字串右边是 % / ％，左侧为常见变化/占比词素 → 不拆
        if (ne < text.length && (text[ne] === '%' || text[ne] === '％') && ns > 0 && NUM_QUANTIFIER_LEFT.includes(text[ns - 1])) continue
        // D-106：左端为数值引导词（为/在/于/达/约…），右端紧跟年份区间符+数字（「在1994—2007年」）或空格+计量单位字母/百分号（「转化为220 V」「大于4 kW」「约为15%」）
        let ls = i
        while (ls > 0 && isDigit(text[ls - 1])) ls--
        let re = i
        while (re < text.length && isDigit(text[re])) re++
        const numStart = ls
        const numEnd = re
        if (ns > 0 && '为在于达超逾约約近到至共占产'.includes(text[ns - 1]!)) {
          const rightTail = text.slice(ne, ne + 8)
          if (/^(?:[—–\-~～]\d|%|\s?[A-Za-z°℃μ][\w·/°℃23]*)/.test(rightTail)) {
            // 右端为年份区间/百分号/空格+计量单位，且数字串左端为数值引导词 → 同一数量短语整体豁免
            continue
          }
        }
        // 数值引导词 + 单数字 + 空格 + 西文计量单位（「达3 300MW」「大于4 kW」）：整体不拆
        if (ns > 0 && '为在于达超逾约約近到至共占产'.includes(text[ns - 1]!) && ne - ns === 1 && /^\s*\d*\s*[A-Za-z°℃μ]/.test(text.slice(ne, ne + 6))) continue
        const multi = numEnd - numStart >= 2
        // 数字串紧邻量词（含单数字「3种」「1名」）：量词侧不拆，与既有 CJK_MEASURE 口径同源
        if (re > ls && re < text.length && (NUM_SUFFIX + '的').includes(text[re])) continue
        if (multi) {
          const leftUnit = numStart > 0 && NUM_SUFFIX.includes(text[numStart - 1])
          const rightUnit = numEnd < text.length && NUM_SUFFIX.includes(text[numEnd])
          // 多位数紧邻量词/编号字（10分钟 / 826门 / 27岁 / 2026年）→ 整段数字串的碎片边界全豁免
          if (leftUnit || rightUnit) continue
          // 多位数左端为常见「到/至/约/超/近/逾」等介词+数字（「不到10分钟」「至20世纪」）→ 同样豁免
          if (numStart > 0 && '到至约超近逾达自从小以上下余启动增加减少超过不足共'.includes(text[numStart - 1])) continue
          // 多位数左端为「某大学27岁」「210公里」等年龄/编号固定搭配，右侧紧跟量词/单位 → 同一数量短语不拆
          if (numStart > 0 && numEnd < text.length && NUM_SUFFIX.includes(text[numEnd])) continue
          // 多位数右端为「世纪/年代/时代/周年/多人/岁」等时段/数量后缀 → 同样豁免
          if (numEnd < text.length && NUM_SUFFIX.includes(text[numEnd])) continue
          // 多位数夹在两独立汉字短语之间：仅保留数字串两端边界（「混排123数字」→「混排 123 数字」）
          const insideNum = isDigit(a) && isDigit(b)
          if (insideNum) continue
        }
      }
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
  // 表格块：单元格内空白（含 \t 分列）是结构，不动
  if (paramString(params, 'blockType') === 'table') return []

  const lines = text.split('\n')
  let off = 0
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!
    const lineStart = off
    off += line.length + 1

    if (line.trim() === '') continue // 空行不算
    // 含制表符的行 = 纯文本表格 / 制表对齐，列结构靠 \t，不动
    if (line.includes('\t')) continue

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

    // D-100：中文全角标点后紧跟的半角空格（如「土瓜湾， 一条」「暗藏乾坤： 四面」「加工。 （本题）」）
    // D-117（F-12 非幂等修复）：多空格合并的新文按同一判据取「''」而不是「' '」——
    // 否则「，  中文」第 1 轮 →「， 中文」，第 2 轮又被单空格规则报一次（扫→改→再扫 ≠ 0 命中）。
    const FULLWIDTH_PUNCT = '，。；：！？、'
    const CJK_FOLLOW = '“‘（(《〈「『【〔'
    /** 该空白 run 的后一个字符是否满足「全角标点后删空格」的右邻条件 */
    const punctThenCjk = (runStart: number, runEnd: number): boolean => {
      if (runStart <= 0) return false
      if (!FULLWIDTH_PUNCT.includes(line[runStart - 1]!)) return false
      const nextCh = runEnd < tail ? line[runEnd]! : ''
      if (!isCjk(nextCh) && !CJK_FOLLOW.includes(nextCh)) return false
      if (nextCh === '〔' && !isCjk(line[runEnd + 1] ?? '')) return false
      return true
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
          const after = punctThenCjk(i, j)
          hits.push(mkHit('R-SPACE-REDUNDANT', text, s, e, after ? '' : ' ', after ? '中文全角标点后不应留半角空格' : '句中连续多空格应合并为一个', CAT_STYLE, d))
        }
      }
      i = j - 1
    }
    for (let i = contentStart + 1; i < tail - 1; i++) {
      if (line[i] !== ' ') continue
      if (line[i - 1] === ' ' || line[i + 1] === ' ' || line[i - 1] === '\t' || line[i + 1] === '\t') continue
      const prevCh = line[i - 1]!
      const nextCh = line[i + 1]!
      if (!FULLWIDTH_PUNCT.includes(prevCh)) continue
      if (!isCjk(nextCh) && !CJK_FOLLOW.includes(nextCh)) continue
      // 评测夹具的 `〔 M02001 〕` 编号标记前后留空格，不属中文正文开标点
      if (nextCh === '〔' && !isCjk(line[i + 2])) continue
      const s = lineStart + i
      const e = s + 1
      if (!rangeTouchesSpans(spans, s, e)) {
        hits.push(mkHit('R-SPACE-REDUNDANT', text, s, e, '', '中文全角标点后不应留半角空格', CAT_STYLE, d))
      }
    }
  }
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_SPACE_REDUNDANT: TextRule = {
  ruleId: 'R-SPACE-REDUNDANT',
  nameZh: '冗余空白',
  category: CAT_STYLE,
  scan: scanSpaceRedundant,
  describe: () => ({ params: ['exclude', 'blockType'], defaultExclude: ['段首缩进', '代码', '含制表符的表格行', '表格块（blockType=table）'] }),
}

// ---------------------------------------------------------------- R-NUM-THOUSAND

const ID_BEFORE = /(?:第|编号|页码|文号|邮编|邮政编码|区号|传真|页|号|卷|期|条|图|表|式|注|版次|版|No\.?|ISBN|ISSN|DOI|pp?\.|P\.|QQ)\s*$/i
/** 标准号 / 规范号前缀（RFC 7231、ISO 9001、GB/T 7714、CY/T 266、GF 1001…）：其后数字是编号，不是数量。区分大小写。 */
const STD_BEFORE = /(?:^|[^A-Za-z])(?:GB(?:\/T|\/Z)?|CY(?:\/T|\/Z)?|GF|JJF|JJG|DB\d{0,2}(?:\/T)?|NY(?:\/T)?|HJ|SL|JR(?:\/T)?|GA(?:\/T)?|YD(?:\/T)?|SJ(?:\/T)?|JB(?:\/T)?|HG(?:\/T)?|DL(?:\/T)?|WS(?:\/T)?|JY(?:\/T)?|SB(?:\/T)?|NB(?:\/T)?|QX(?:\/T)?|LY(?:\/T)?|SH(?:\/T)?|ISO(?:\/IEC)?|IEC|IEEE|ANSI|RFC|UL|EN|DIN|JIS|ASTM|ITU(?:-T)?|W3C|OASIS|CSA)\s*$/
/**
 * 硬信号后缀（只有这些才豁免）：年 / 月 / 日 / 页 / 号 / 章 / 节 / 版 / 次 / 卷 / 期 / 编。
 * 「册 / 项 / 名 / 条」是量词 → 不豁免（「128000 册」「128000 项」必须报千分位；「第 N 条」由前置「第」覆盖）。
 */
const ID_AFTER = /^\s*(?:年|月|日|页|号|章|节|版|次|卷|期|编)/

function isIdContext(text: string, s: number, e: number): boolean {
  const before = text.slice(Math.max(0, s - 12), s)
  if (ID_BEFORE.test(before)) return true
  if (STD_BEFORE.test(before)) return true
  const after = text.slice(e, e + 6)
  if (ID_AFTER.test(after)) return true
  return false
}

/**
 * 年份语境判定（B1）：4 位 1900–2100 的数字，除「后接 年」外，下列写法也属年份，不得加千分位：
 *  - 括号/引号括起：（2020） (2020) 〈2020〉 “2020” "2020"
 *  - 作者-年份夹注：（陈思远，2021） （张三，2020） (2020, p. 45) （2020）：45
 *  - 年份语境词前置：于/自/起/至/截至/截止/届/级/年度/出版/发表/始于/结束于/在/从/到/由/约/公元
 *  - 年份区间两侧：2020—2026 / 1999 至 2005 / 2020年—2026年
 * 「共 1922 个」「共享 1922 辆」「128000 册」「1000000 名读者」不是年份语境 → 仍报千分位。
 */
const YEAR_BEFORE = /(?:于|自|起|至|截至|截止|届|级|年度|出版|发表|始于|结束于|在|从|到|由|约|公元)\s*$/
const MEASURE_AFTER = /^\s*(?:个|名|册|项|条|位|家|次|辆|份|种|类|篇|本|部|只|台|套|组|批|块|张|页|章|节|卷|期|版|次|倍|年(?!度)|名|人)/
const BR_OPEN = '（(<〈“"「『【[〔［〖'
const BR_CLOSE = '）)>〉”"」』】]〕］〗'

function isYearBracketContext(text: string, s: number, e: number): boolean {
  const p = text[s - 1]
  const n = text[e]
  // 直接括起：（2020） (2020) 〈2020〉 “2020” "2020"
  if (p !== undefined && BR_OPEN.includes(p) && n !== undefined && BR_CLOSE.includes(n)) return true
  // （2020, p. 45） / （2020）：45 —— 开括号后直接是年份，右邻是序号页码 + 闭括号
  if (p !== undefined && BR_OPEN.includes(p)) {
    const right = text.slice(e, e + 16)
    if (/^\s*[,，:：]\s*(?:pp?\.\s*|第)?\s*\d{1,4}\s*[）)〉”"」』】]?/.test(right)) return true
  }
  // 作者-年份夹注：（陈思远，2021） （张三，2020） （陈思远，2021；林若谷，2022） (2020, p. 45)
  const left = text.slice(Math.max(0, s - 24), s)
  if (/[（(][^（）()]{1,20}[，,]\s*$/.test(left)) {
    const right = text.slice(e, e + 30)
    if (/^\s*[）)]/.test(right)) return true // 单条夹注关闭
    if (/^\s*[,，]\s*(?:pp?\.\s*)?\d+\s*[）)]?/.test(right)) return true // 页码
    if (/^\s*[；;]\s*[^（）()]{1,24}?[）)]/.test(right)) return true // 多条夹注：；作者，年）
    if (/^\s*[，,]\s*[^（）()]{1,24}?[）)]/.test(right)) return true
  }
  return false
}

function isYearRangeSide(text: string, s: number, e: number): boolean {
  // 左/右邻（跳过空白与一个 年/月/日 后缀）后紧跟区间符 + 另一 4 位年份（1000–2199）
  const right = text.slice(e, e + 16)
  if (/^\s*[年月日]?\s*(?:[—–\-~～－]|至|到)\s*(?:1\d|20|21)\d{2}/.test(right)) return true
  const left = text.slice(Math.max(0, s - 16), s)
  if (/(?:1\d|20|21)\d{2}\s*[年月日]?\s*[—–\-~～－至到]\s*$/.test(left)) return true
  return false
}

function isYearContext(text: string, s: number, e: number): boolean {
  const after = text.slice(e, e + 6)
  if (/^\s*(?:年|年度|年代|届|级)/.test(after)) return true
  // D-092：GB/T 7714 题录年份（期号 / 出版年）：
  //  期刊「新闻战线，1983（1）39」/ 专著「北京：人民日报出版社，1988.」——
  //  数字处于 19xx/20xx 且左邻题录标点、右邻（期号）或句点，均是著录年份，不是数量。
  if (/^[（(]\d{1,2}[上中下旬]*[）)]/.test(after)) {
    const before = text.slice(Math.max(0, s - 12), s)
    if (/[，,：:［\[]|^\s*$/.test(before.slice(-1))) return true
  }
  if (/^\s*\./.test(after)) {
    const before = text.slice(Math.max(0, s - 16), s)
    if (/[，,]/.test(before) && /(?:出版社|报社|大学|学院|编辑部)/.test(before)) return true
  }
  if (isYearBracketContext(text, s, e)) return true
  if (isYearRangeSide(text, s, e)) return true
  // D-106：英文月份日期与介词年份（如 "June 15, 2020" / "May 2020" / "in 2020"）
  const enBefore = text.slice(Math.max(0, s - 24), s)
  if (/\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?\s+(?:\d{1,2},\s*)?$/i.test(enBefore)) return true
  if (/\b(?:in|of|since|from|until|by)\s+$/i.test(enBefore) && !MEASURE_AFTER.test(after)) return true
  // 年份语境词前置：但若后接量词（个/名/册…）则不算（「在 1922 个样本中」）
  const before = text.slice(Math.max(0, s - 8), s)
  if (YEAR_BEFORE.test(before) && !MEASURE_AFTER.test(after)) return true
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
  const refSpans = looseRefLineSpans(text)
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
      // 题录行（[1] 作者. 题名[M]. … 2021.）的年份 / 序号不按千分位处理
      if (inAnySpan(refSpans, s)) continue
      const prev = text[s - 1]
      const next = text[e]
      // 小数 / 千分位 / 版本号 / 编号 / 日期：邻接 . , - / : 等
      if (prev !== undefined && (isAsciiLetter(prev) || isDigit(prev) || prev === ',' || prev === '.' || prev === '-' || prev === '/' || prev === ':' || prev === '_')) continue
      if (next !== undefined && (isAsciiLetter(next) || isDigit(next) || next === ',' || next === '-' || next === '/' || next === ':' || next === '_' || next === '%' || next === '‰')) continue
      if (next === '.' && isDigit(text[e + 1])) continue
      if (prev === '.' && isDigit(text[s - 2])) continue
      // D-117（F-12）：概数 / 约数（「共 1500 多人」「2500 余人」「3000 来字」）习惯不加千分位，不报
      // r2 #6 修正：概数词须后接量词/单位/标点/句末才算概数——避免把「1500 多米诺骨牌」「3000 几何题」「5000 来稿」「3000 余杭区」误豁免
      // r3 #3：量词/单位白名单补齐（米/万/亿/斤/克/升/平方米/立方米/毫升/千瓦…）；「多米诺」单独排除（米诺 ≠ 概数+米）
      {
        const tail = text.slice(e, e + 10)
        const approxOk = /^\s*(?:多|余|来|几|左右|上下)(?=$|[\s，。；：、！？]|(?:人|个|名|位|次|年|月|日|天|小时|元|册|项|条|本|部|篇|种|类|件|台|套|组|张|页|字|吨|公斤|公里|%|％|岁|周|期|届|章|节|卷|份|家|只|块|颗|辆|间|层|句|段|倍|度|级|左右|上下|余|多|米|万|亿|斤|克|升|平方米|立方米|毫升|千瓦))/.test(tail) && !/^\s*多\s*米诺/.test(tail)
        if (approxOk) continue
      }
      // 年份豁免（B1）：4 位 1000–2100（含历史年份），且处于年份语境（后接 年/届/级、括号夹注、年份区间、于/自/在… 前导）
      const yearLike = digits.length === 4 && Number(digits) >= 1000 && Number(digits) <= 2100
      if (yearLike && isYearContext(text, s, e)) continue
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
      if (inAnySpan(refSpans, s)) continue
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
    defaultExclude: [
      '年份 1000–2100（后接 年/届/级、括号与作者-年份夹注、年份区间、于/自/在… 前导）',
      '编号 / 页码 / 文号 / 标准号（RFC、ISO、GB/T、CY/T、GF…）', '电话', '小数', '题录行',
    ],
  }),
}

// ---------------------------------------------------------------- R-UNIT-SPACE

/**
 * 单字母弱单位：与常见非量值写法相撞（4K 视频、5A 级景区、1990s、10a），
 * 按「宁可不报，不可改错」不自动加空格（真量值如 10 s 仍可人工改）。
 */
const WEAK_UNIT_SYMBOLS = new Set(['K', 'A', 'a', 's'])

function unitRegex(symbol: string): RegExp {
  // 完整数字串（含小数，B8：3.14m 的 old 是 '3.14m' 不是 '14m'）+ 可选空格 + 单位；
  // 单位后不能紧跟字母或数字（100m2、4Km 不算）
  return new RegExp(`(\\d+(?:\\.\\d+)?)([ \\u00a0]*)(${escapeRegExp(symbol)})(?![A-Za-z0-9])`, 'g')
}

function scanUnitSpace(text: string, params?: RuleParams): RuleHit[] {
  const lex = (params?.lexicon as Lexicon | undefined) ?? getDefaultLexicon()
  const spans = protectedSpans(text)
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }
  const units: UnitEntry[] = lex.units.slice().sort((a, b) => b.symbol.length - a.symbol.length)

  for (const u of units) {
    if (!u.symbol) continue
    if (WEAK_UNIT_SYMBOLS.has(u.symbol)) continue
    if (!u.symbol || u.symbol.length === 0) continue
    const re = unitRegex(u.symbol)
    let m: RegExpExecArray | null
    while ((m = re.exec(text)) !== null) {
      const digits = m[1]!
      const spaces = m[2] ?? ''
      const digitStart = m.index
      const unitEnd = digitStart + digits.length + spaces.length + u.symbol.length
      if (rangeTouchesSpans(spans, digitStart, unitEnd)) continue
      // 数字前紧贴 ASCII 字母（如 x10m、v2m）→ 变量名，不是量值
      const before = text[digitStart - 1]
      if (before !== undefined && isAsciiLetter(before)) continue
      let nt: string | null = null
      let msg = ''
      if (u.space === 'space') {
        if (spaces.length !== 1) {
          nt = digits + ' ' + u.symbol
          msg = `数字与单位「${u.symbol}」之间应留一个空格`
        }
      } else if (u.space === 'none') {
        if (spaces.length > 0) {
          nt = digits + u.symbol
          msg = `数字与「${u.symbol}」之间不应留空格`
        }
      } else {
        // thin：只要有一个空白即可，不强制形态
        if (spaces.length === 0) {
          nt = digits + '\u2009' + u.symbol
          msg = `数字与单位「${u.symbol}」之间应留窄空格`
        }
      }
      if (nt === null) continue
      hits.push(mkHit('R-UNIT-SPACE', text, digitStart, unitEnd, nt, msg, 'unit', d))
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
    defaultExclude: [
      '代码', '网址',
      '百分号 / 摄氏度 / 度符号为无空格形态',
      '单字母弱单位 K/A/a/s（4K、5A、1990s 歧义，不自动加空格）',
      '紧跟字母数字的（100m2、4Km）',
    ],
  }),
}

// ---------------------------------------------------------------- R-SEQ-STYLE

const SEQ_PATTERNS_DEFAULT: string[] = ['一、', '（一）', '1.', '（1）']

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

// ---------------------------------------------------------------- R-SEQ-STYLE 罗马数字序列（etype 第 3 项）

/** 罗马数字字符（大写 / 小写），仅用于行首序号 token，不碰正文里的英文单词。 */
const ROMAN_UPPER = /^[IVXLCDM]+$/
const ROMAN_LOWER = /^[ivxlcdm]+$/

/** 罗马数字 → 数值（标准减法规则；非规范写法如 IIII 仍可解析为 4，再与规范形式对比）。 */
function romanValue(s: string): number {
  const table: Record<string, number> = { I: 1, V: 5, X: 10, L: 50, C: 100, D: 500, M: 1000 }
  let total = 0
  for (let i = 0; i < s.length; i++) {
    const v = table[s[i]!.toUpperCase()] ?? 0
    const next = i + 1 < s.length ? (table[s[i + 1]!.toUpperCase()] ?? 0) : 0
    total += next > v ? -v : v
  }
  return total
}

/** 数值 → 规范罗马数字（减法式：4=IV、9=IX、40=XL…，上限 3999，超出原样保留不报）。 */
function toRoman(n: number): string {
  if (!Number.isInteger(n) || n < 1 || n > 3999) return ''
  const pairs: [number, string][] = [
    [1000, 'M'], [900, 'CM'], [500, 'D'], [400, 'CD'], [100, 'C'], [90, 'XC'],
    [50, 'L'], [40, 'XL'], [10, 'X'], [9, 'IX'], [5, 'V'], [4, 'IV'], [1, 'I'],
  ]
  let out = ''
  let rest = n
  for (const [v, sym] of pairs) {
    while (rest >= v) { out += sym; rest -= v }
  }
  return out
}

interface RomanMark {
  lineIdx: number
  start: number
  end: number
  token: string
  canonical: string
  upper: boolean
}

/**
 * 扫描行首罗马数字序号（I. / （II） / III、…）：
 *  - 仅在同一块文本里出现 ≥2 个同大小写罗马序号时认定为「罗马序列」（避免把作者首字母 / 英文缩写误判）；
 *  - 非规范写法（IIII / VX / IIV / iiii…）给出规范替换；规范写法不报；
 *  - 与 R-SEQ-STYLE 的中文 / 阿拉伯序号共用 ruleId 'R-SEQ-STYLE'，不新增冻结 R-* id。
 */
function scanRomanSeq(text: string, spans: ReturnType<typeof protectedSpans>, hits: RuleHit[], d: { triage: 'error'; severity: 'MINOR'; confidence: 'certain' }): void {
  const lines = text.split('\n')
  const marks: RomanMark[] = []
  let off = 0
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!
    const lineStart = off
    off += line.length + 1
    let lead = 0
    while (lead < line.length && (line[lead] === ' ' || line[lead] === '\t' || line[lead] === '\u3000')) lead++
    const body = line.slice(lead)
    // 行首 token + 序号分隔符：I. / I、/ （II） / III） / IV:
    const m = /^([IVXLCDMivxlcdm]+)(?:[.、）):：]|\s+(?=[^\s]))/.exec(body)
    if (!m) continue
    const token = m[1]!
    const upper = ROMAN_UPPER.test(token)
    if (!upper && !ROMAN_LOWER.test(token)) continue
    const value = romanValue(token)
    if (value < 1 || value > 3999) continue
    const canonBase = toRoman(value)
    if (!canonBase) continue
    const canonical = upper ? canonBase : canonBase.toLowerCase()
    const s = lineStart + lead
    const e = s + token.length
    if (rangeTouchesSpans(spans, s, e)) continue
    marks.push({ lineIdx: li, start: s, end: e, token, canonical, upper })
  }
  // 同大小写至少 2 个序号才认定为序列（保守、不误报首字母）
  for (const upper of [true, false]) {
    const group = marks.filter(x => x.upper === upper)
    if (group.length < 2) continue
    for (const g of group) {
      if (g.token === g.canonical) continue // 规范写法不报
      hits.push(mkHit('R-SEQ-STYLE', text, g.start, g.end, g.canonical, `罗马数字序号应写作规范形式「${g.canonical}」（第 ${g.lineIdx + 1} 项）`, 'numbering', d))
    }
  }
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
  // etype 第 3 项：罗马数字序列规范性（与中文 / 阿拉伯序号共用本 ruleId，不新增冻结 id）
  scanRomanSeq(text, spans, hits, d)
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_SEQ_STYLE: TextRule = {
  ruleId: 'R-SEQ-STYLE',
  nameZh: '序号层级',
  category: 'numbering',
  scan: scanSeqStyle,
  describe: () => ({
    params: ['pattern', 'exclude'],
    defaultExclude: ['代码', '表格单元格', '正文英文首字母缩写（同块同大小写罗马序号 <2 不判序列）'],
  }),
}

// ---------------------------------------------------------------- R-DATE-FORMAT

const DATE_BAD_BEFORE = /(?:版本|编号|文号|第|第\s*|页|卷|期|条|版|No\.?|v|V)\s*$/
const DATE_BAD_AFTER = /^\s*(?:版|版本|号|页|年|月|日)/

/** D-117（F-12）：日期必须真实存在（2000.02.30 / 2026.04.31 不报「确定错误」，静默）。 */
function isValidCalendarDate(y: number, mo: number, dd: number): boolean {
  if (!Number.isInteger(y) || !Number.isInteger(mo) || !Number.isInteger(dd)) return false
  if (mo < 1 || mo > 12 || dd < 1) return false
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return dd <= days[mo - 1]!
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
    if (!isValidCalendarDate(Number(y), moN, ddN)) continue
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
    defaultExclude: ['版本号', '编号', '文号', '页码', '表格日期列', '已带 年/月/日 后缀的（2026.12.18日）'],
  }),
}

// ---------------------------------------------------------------- R-REF-GBT7714

const REF_TYPE_AT = /\[(?:M|J|D|C|N|R|S|G|Z|A|P|EB|DB|CP)(?:\/[A-Z]{2})?\]/g
/** 题录内全角标点 → 半角（含全角句点 ． U+FF0E）。 */
const REF_FULL_TO_HALF: Record<string, string> = {
  '，': ',',
  '；': ';',
  '：': ':',
  '。': '.',
  '．': '.',
  '、': ',',
}
/** 出版年前面已经可以是这些分隔符（半角或全角）——不再补逗号。 */
const YEAR_PRE_OK = ',;.）（()，；：。．'

function scanRefGbt7714(text: string, params?: RuleParams): RuleHit[] {
  if (!REF_TYPE_RE.test(text)) return []
  const spans = protectedSpans(text)
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }
  const isSpaceCh = (ch: string | undefined): boolean => ch === ' ' || ch === '\t'
  // v2.0 已知缺口 #5 修复：`edition` 参数此前「仅记录」未消费。
  // 现按版本切换两项可验证的差异（GB/T 7714-2015 为默认；更早的 2005 版不要求出版年逗号分隔）：
  //   - `yearComma: false`（edition 含 2005 / 旧版）→ 跳过「出版年之前应有逗号分隔」这一条；
  //   - 其余（缺省 / 2015 / 未识别）→ 保持 2015 版现行口径（不变）。
  // 口径来源：GB/T 7714-2015 第 8 章「出版项」示例均作「北京: 出版社, 2015.」；2005 版容许「北京: 出版社. 2015.」。
  const editionRaw = typeof params?.['edition'] === 'string' ? String(params['edition']) : ''
  const editionLegacy = editionRaw !== '' && /2005|1987/.test(editionRaw)

  const lines = text.split('\n')
  let off = 0
  for (const line of lines) {
    const lineStart = off
    off += line.length + 1
    const typeM = REF_TYPE_RE.exec(line)
    if (!typeM) continue
    if (rangeTouchesSpans(spans, lineStart, lineStart + line.length)) continue
    const typeIdx = typeM.index // 文献类型标识起点：之前是作者 / 题名区，之后是出版项

    // 1) 题录内全角标点应为半角（GB/T 7714 著录用半角标点）
    //    题名区（typeIdx 之前）只改全角句点「．」；「：」「，」「、」「。」是中文题名原貌，不动
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!
      const half = REF_FULL_TO_HALF[ch]
      if (!half) continue
      if (i < typeIdx && ch !== '．') continue
      if (rangeTouchesSpans(spans, lineStart + i, lineStart + i + 1)) continue
      const next = line[i + 1]
      // 后面已是空白（或行尾）→ 只换字符不补空格，避免 ",  " 双空格
      const nt = next === undefined || isSpaceCh(next) ? half : half + ' '
      hits.push(mkHit('R-REF-GBT7714', text, lineStart + i, lineStart + i + 1, nt, `题录著录应使用半角标点「${half}」`, 'citation', d))
    }

    // 2) 文献类型标识后必须紧跟 ". "（半角句点 + 空格）
    REF_TYPE_AT.lastIndex = typeIdx
    let mm: RegExpExecArray | null
    while ((mm = REF_TYPE_AT.exec(line)) !== null) {
      const s = lineStart + mm.index
      const e = s + mm[0].length
      let k = mm.index + mm[0].length
      while (k < line.length && isSpaceCh(line[k])) k++
      const nextCh = line[k]
      if (nextCh === '.') {
        const after = line[k + 1]
        if (after !== undefined && !isSpaceCh(after)) {
          // 有句点但没空格 → 补空格
          hits.push(mkHit('R-REF-GBT7714', text, lineStart + k, lineStart + k + 1, '. ', '题录著录「[X]. 」之后应空一格', 'citation', d))
        }
        continue
      }
      if (nextCh === '．') continue // 全角句点由步骤 1 转成 ". "，不重复报
      // 缺 ". " → 在 [X] 位置给出替换
      hits.push(mkHit('R-REF-GBT7714', text, s, e, mm[0] + '. ', '文献类型标识后应接「. 」', 'citation', d))
    }

    // 3) 出版项「出版社, 年.」里的逗号缺失（如「出版社 2020.」「出版社2020.」）
    //    edition 为 2005 旧版时不判（GB/T 7714-2005 允许「出版社. 2015.」）。
    const yearM = editionLegacy ? null : /(\d{4})(?=\s*[.。．]?\s*$)/.exec(line)
    if (yearM) {
      const ys = lineStart + yearM.index
      let k = ys - 1
      while (k >= lineStart && (text[k] === ' ' || text[k] === '\t')) k--
      const pc = text[k]
      if (pc !== undefined && !YEAR_PRE_OK.includes(pc)) {
        const s = k + 1
        if (s < ys) {
          // 「出版社 2020」：空格或空白带 → 换成 ", "
          hits.push(mkHit('R-REF-GBT7714', text, s, ys, ', ', '出版年之前应有逗号分隔', 'citation', d))
        } else {
          // 「出版社2020」：无空格，空区间不行 → 带上前一个字符作 old（社 → 社, ）
          hits.push(mkHit('R-REF-GBT7714', text, k, ys, pc + ', ', '出版年之前应有逗号分隔', 'citation', d))
        }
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
