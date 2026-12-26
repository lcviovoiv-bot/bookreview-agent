/**
 * src/mechanical/checkers/academic.ts —— 学术/理工科高价值缺口确定性检查器（D-078）。
 *
 * 来源：对照 GitHub `lcviovoiv-bot/deepreview` 黑盒解剖与《1绪论》96 页报告 vs 外部 DeepReview
 * 报告的逐条差集。本检查器只做**确定性、可回定位**的文本线索，不代替 LLM 语义判断，不下
 * 「已核实 / 伪造 / 不存在」断言，所有 finding 均为 suspected/error 候选，遵守红线。
 *
 * 覆盖 4 组：
 *  1) C-ACAD-STAT：统计方法声明缺口（有统计结论但无样本量/方法/检验统计量/显著性口径）；
 *  2) C-ACAD-TABLE：正文与表格数值/方向矛盾（同指标表中的方向词与正文叙述反号）；
 *  3) C-ACAD-FIG：图表/公式完整性（图题单位与坐标轴单位冲突、公式变量说明缺失/体例不一致）；
 *  4) C-ACAD-PDF：PDF 生产缺陷文本线索（字体嵌入损坏「■」乱码、内部修订备注未删）。
 * 以及：C-ACAD-SPACE-DENSITY（重复定式条目密度线索，提示编辑核验排版规则，不自动改）。
 *
 * 纯函数、零依赖、只读、确定性（同输入逐字段相同），所有 anchor 满足 old === block.text.slice(...)。
 */
import type { BookBlock, BookMap } from '../../contracts.ts'
import type { MechFinding } from '../types.ts'
import { mkFinding, scannableBlocks } from './common.ts'

const CHECKER_ID = 'academic'
const CAT = 'academic'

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

function push(
  out: MechFinding[],
  a: Anchor,
  ruleId: string,
  message: string,
  severity: MechFinding['severity'] = 'MINOR',
  triage: MechFinding['triage'] = 'suspected',
  detail?: Record<string, unknown>,
): void {
  out.push(
    mkFinding({
      checkerId: CHECKER_ID,
      ruleId,
      blockId: a.blockId,
      charStart: a.start,
      charEnd: a.end,
      old: a.old,
      message,
      category: CAT,
      severity,
      triage,
      confidence: 'certain',
      ruleTag: `academic_${ruleId.toLowerCase().replace(/^c-/, '')}`,
      detail,
    }),
  )
}

// ---------------------------------------------------------------- 1) 统计方法声明缺口

const STAT_RESULT_RE = /(?:显著高于|显著低于|显著相关|极显著|差异显著|差异不显著|p\s*[<≥<=]+\s*0?\.\d+|P\s*[<≥<=]+\s*0?\.\d+|R\s*2\s*[=＝]\s*-?\d)/i
const STAT_METHOD_RE = /(?:ANOVA|方差分析|Welch|t\s*检验|回归分析|相关分析|重复测量|裂区|随机区组|样本量|n\s*=|df\s*=|自由度|显著性水平|α\s*=|统计软件|SPSS|R\s*软件)/i
const STAT_BAD_NOISE_RE = /(?:显著|不显著|极显著)/

export function checkStatisticalReporting(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  const blocks = scannableBlocks(bm)
  // 按章聚合：某章出现统计结论句，但整章没有任何方法/样本量/检验统计量声明 → 一条章节级提示
  for (const ch of bm.chapters ?? []) {
    const ids = new Set(ch.blockIds ?? [])
    const chBlocks = blocks.filter((b) => ids.has(b.blockId))
    if (chBlocks.length === 0) continue
    const hasMethod = chBlocks.some((b) => STAT_METHOD_RE.test(b.text))
    if (hasMethod) continue
    for (const b of chBlocks) {
      const m = STAT_RESULT_RE.exec(b.text)
      if (!m) continue
      const s = Math.max(0, m.index - 24)
      const e = Math.min(b.text.length, m.index + m[0].length + 28)
      const a = anchorAt(b, s, e)
      if (!a) continue
      push(
        out,
        a,
        'C-ACAD-STAT',
        `统计结论附近未交代检验方法、样本量或显著性口径（${m[0].trim()}），须核对统计设计`,
        'MINOR',
        'suspected',
        { keyword: m[0].trim(), chapterId: ch.chapterId },
      )
      break // 每章最多一条，避免刷屏
    }
  }
  // 单块内：同时出现「显著」结论与负值 R² 等明显异常统计量 → 直接标可疑
  for (const b of blocks) {
    const m = /R\s*(?:2|²)\s*[=＝]\s*-\s*\d+(?:\.\d+)?/i.exec(b.text)
    if (!m) continue
    const a = anchorAt(b, Math.max(0, m.index - 20), Math.min(b.text.length, m.index + m[0].length + 30))
    if (!a) continue
    push(
      out,
      a,
      'C-ACAD-STAT',
      `拟合优度为负值（${m[0].trim()}），须核对零截距模型口径与基线模型对照`,
      'MAJOR',
      'suspected',
      { statistic: m[0].trim() },
    )
  }
  void STAT_BAD_NOISE_RE
  return out
}

// ---------------------------------------------------------------- 2) 正文 ↔ 表格数值/方向矛盾（保守线索）

const DIR_UP = /(?:上升|增加|升高|增大|提高|递增|正相关|成正比)/
const DIR_DOWN = /(?:下降|减少|降低|减小|递减|负相关|成反比)/
const TABLE_METRIC_RE = /(?:含量|密度|生物量|质量|残留率|分解率|养分|有机碳|全氮|全磷|全钾|Ca|Mg|Fe|Mn|Zn|Cu)/i

function hasOppositeDirection(a: string, b: string): boolean {
  const upA = DIR_UP.test(a)
  const downA = DIR_DOWN.test(a)
  const upB = DIR_UP.test(b)
  const downB = DIR_DOWN.test(b)
  return (upA && downB) || (downA && upB)
}

/** 同章内「表格/图题」与「正文叙述」对同一指标给出相反方向词 → suspected 待核。 */
export function checkTableTextContradiction(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  const blocks = scannableBlocks(bm)
  const reportPairs: Array<{ caption: BookBlock; body: BookBlock; metric: string }> = []
  for (const ch of bm.chapters ?? []) {
    const ids = new Set(ch.blockIds ?? [])
    const chBlocks = blocks.filter((b) => ids.has(b.blockId))
    const captions = chBlocks.filter((b) => /^(?:表|图)\s*\d/.test(b.text.trim()) && TABLE_METRIC_RE.test(b.text))
    const bodies = chBlocks.filter((b) => !/^(?:表|图)\s*\d/.test(b.text.trim()) && TABLE_METRIC_RE.test(b.text) && (DIR_UP.test(b.text) || DIR_DOWN.test(b.text)))
    for (const cap of captions) {
      const cm = TABLE_METRIC_RE.exec(cap.text)
      if (!cm) continue
      const metric = cm[0]
      for (const body of bodies) {
        if (!body.text.includes(metric)) continue
        if (!hasOppositeDirection(cap.text, body.text)) continue
        // 排除「先升后降」「不升反降」这类本身含双向描述的自然表达
        if ((DIR_UP.test(cap.text) && DIR_DOWN.test(cap.text)) || (DIR_UP.test(body.text) && DIR_DOWN.test(body.text))) continue
        reportPairs.push({ caption: cap, body, metric })
        break
      }
    }
  }
  const seen = new Set<string>()
  for (const p of reportPairs) {
    const key = `${p.caption.blockId}|${p.body.blockId}|${p.metric}`
    if (seen.has(key)) continue
    seen.add(key)
    const m = TABLE_METRIC_RE.exec(p.body.text)!
    const a = anchorAt(p.body, Math.max(0, m.index - 16), Math.min(p.body.text.length, m.index + 90))
    if (!a) continue
    push(
      out,
      a,
      'C-ACAD-TABLE',
      `正文对「${p.metric}」的变化方向与同章图表题（${p.caption.blockId}）表述相反，须核对数值与结论`,
      'MAJOR',
      'suspected',
      { captionBlockId: p.caption.blockId, metric: p.metric },
    )
  }
  return out
}

// ---------------------------------------------------------------- 3) 图表/公式完整性

const CAPTION_RE = /^\s*(图|表)\s*\d+(?:[-.]\d+)?\s*(.+)$/
const UNIT_IN_TEXT_RE = /(?:%|％|mg\/kg|g\/kg|kg\/hm2|kg·hm|mm|cm|℃|mol\/L|μmol|hPa|kPa)/i

export function checkFigureFormulaIntegrity(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  const blocks = scannableBlocks(bm)
  for (const b of blocks) {
    const cm = CAPTION_RE.exec(b.text)
    if (cm) {
      const kind = cm[1] ?? ''
      const tail = cm[2] ?? ''
      // 图题只有编号没有实质标题（≤2 字）或含单位冲突线索
      if (tail.trim().length <= 2) {
        const a = anchorAt(b, 0, Math.min(b.text.length, cm[0].length))
        if (a) push(out, a, 'C-ACAD-FIG', `${kind}题缺少实质题名，须补全图/表内容说明`, 'MINOR', 'hint')
      }
      // 图/表题中出现「单位：」但正文/题内百分比与小数范围相冲突（0.0–0.6 配 %）
      const range = /0\.0\s*[-–—~]\s*0\.\d+/.exec(tail)
      if (kind === '图' && range && UNIT_IN_TEXT_RE.test(tail) && /%|％/.test(tail)) {
        const a = anchorAt(b, Math.max(0, range.index - 20), Math.min(b.text.length, range.index + range[0].length + 20))
        if (a) push(out, a, 'C-ACAD-FIG', '图题小数范围与百分号单位疑似冲突（如 0.0–0.6 与 %），须核对坐标轴刻度', 'MINOR', 'suspected')
      }
    }
    // 公式变量说明缺失线索：「公式（2.4）」后紧跟「未给出/未交代/含义、取值与量纲」类表述
    const fm = /公式\s*[（(]\s*(\d+(?:[.－-]\d+)?)\s*[）)]/.exec(b.text)
    if (fm && /(?:未给出|未交代|未说明|未定义).{0,25}(?:变量|含义|量纲|符号)/.test(b.text)) {
      const a = anchorAt(b, fm.index, Math.min(b.text.length, fm.index + 120))
      if (a) push(out, a, 'C-ACAD-FIG', `公式（${fm[1]}）变量释义缺失或体例不一致，须补全式中符号含义、取值与量纲`, 'MINOR', 'suspected')
    }
  }
  return out
}

// ---------------------------------------------------------------- 4) PDF 生产缺陷文本线索

const PDF_GLYPH_RE = /[■□▯\uFFFD]{2,}/
const INTERNAL_REVIEW_NOTE_RE = /(?:内部修订|改稿备注|待作者确认|此处待改|删除此段|2021[-/年]\d{1,2}[-/月]\d{1,2}\s*(?:修订|批注|改))/

export function checkPdfProductionSignals(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  for (const b of scannableBlocks(bm)) {
    const g = PDF_GLYPH_RE.exec(b.text)
    if (g) {
      const a = anchorAt(b, Math.max(0, g.index - 12), Math.min(b.text.length, g.index + g[0].length + 16))
      if (a) push(out, a, 'C-ACAD-PDF', '正文出现连续缺字/替代方框，须核对 PDF 字体嵌入与文本提取层', 'MAJOR', 'suspected')
    }
    const n = INTERNAL_REVIEW_NOTE_RE.exec(b.text)
    if (n) {
      const a = anchorAt(b, Math.max(0, n.index - 10), Math.min(b.text.length, n.index + n[0].length + 24))
      if (a) push(out, a, 'C-ACAD-PDF', `正文含内部修订/改稿备注（${n[0].trim()}），正式出版前须删除`, 'MINOR', 'suspected')
    }
  }
  return out
}

// ---------------------------------------------------------------- 5) 重复定式条目密度线索

export function checkFormulaicDensity(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  const FORMULAIC_RE = /中文与英文\s*\/\s*数字之间应加一个空格/
  for (const ch of bm.chapters ?? []) {
    const ids = new Set(ch.blockIds ?? [])
    let count = 0
    let sample: Anchor | null = null
    for (const b of scannableBlocks(bm)) {
      if (!ids.has(b.blockId)) continue
      const m = FORMULAIC_RE.exec(b.text)
      if (m) {
        count++
        if (!sample) sample = anchorAt(b, Math.max(0, m.index - 12), Math.min(b.text.length, m.index + m[0].length + 12))
      }
    }
    if (count >= 20 && sample) {
      push(
        out,
        sample,
        'C-ACAD-DENSITY',
        `本章出现 ≥${count} 处同一定式空格提示，建议按章节聚合处理或核对中英文空格排版口径`,
        'MINOR',
        'hint',
        { chapterId: ch.chapterId, count },
      )
    }
  }
  return out
}

/** 学术/理工科高价值缺口检查器总入口。 */
export function checkAcademicIntegrity(bm: BookMap): MechFinding[] {
  return [
    ...checkStatisticalReporting(bm),
    ...checkTableTextContradiction(bm),
    ...checkFigureFormulaIntegrity(bm),
    ...checkPdfProductionSignals(bm),
    ...checkFormulaicDensity(bm),
  ]
}
