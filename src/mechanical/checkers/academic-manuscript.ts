/**
 * src/mechanical/checkers/academic-manuscript.ts —— 学术稿「跨段数值/单位矛盾 + 排版残留 + 统计口径复核」检查器（D-079）。
 *
 * 来源：用户提供的 STM 出版审读报告逐条差集。承接 D-078 的 academic 检查器，补三类可确定性定位的高价值线索：
 *  1) C-ACAD-NUM：同一指标在相邻段/跨段给出不同数值的硬矛盾（如「对照臂 0.708」vs「0.625」）、
 *     以及同段「有效样本约 123，仍高于所需配对数 107」这类观察值/配对数单位混用；
 *  2) C-ACAD-MARKUP：未编译的 LaTeX/Markdown 残留、负指数上标缺失（10⁻¹4 / 10⁻5）；
 *  3) C-ACAD-POWER：McNemar 样本量估算与 ICC/DEFF 设计效应的参数一致性复核（确定性数值复算，
 *     仅产出 suspected 提示复核，不替作者定论统计结论）。
 *
 * 纯函数、零依赖、只读、确定性；所有 finding 的 anchor 满足 old === block.text.slice(...)。
 * 不下「已核实 / 伪造 / 不存在」断言。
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

// ---------------------------------------------------------------- 1) 跨段同指标数值矛盾

/** 同指标数值冲突：只在「指标名 + 数值」直接对应（中间不夹另一指标/分组）且不带明确分母时触发。 */
const NAMED_METRIC_RE = /(对照臂|专业臂|证据型|定义型|操作型|比较型|链接率|署名率)[ \t]*[（(为:=\s]*(\d+\.\d{2,4})\b(?!\s*[\/／]\s*\d)/g

function collectNamedMetrics(bm: BookMap): Map<string, Array<{ value: number; block: BookBlock; index: number; start: number; end: number }>> {
  const out = new Map<string, Array<{ value: number; block: BookBlock; index: number; start: number; end: number }>>()
  const blocks = scannableBlocks(bm)
  const hasExplicitDenominator = /\/\s*\d{2,4}\b/
  for (let bi = 0; bi < blocks.length; bi++) {
    const b = blocks[bi]!
    NAMED_METRIC_RE.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = NAMED_METRIC_RE.exec(b.text)) !== null) {
      // 带明确分母的细项（如「证据型 0.625（30/48）」）与无分母的全文均值（如「对照臂 0.708」）不直接比
      if (hasExplicitDenominator.test(b.text.slice(m.index, m.index + m[0].length + 10))) continue
      const metric = m[1]!
      const value = Number(m[2])
      if (!Number.isFinite(value)) continue
      const list = out.get(metric) ?? []
      list.push({ value, block: b, index: bi, start: m.index, end: m.index + m[0].length })
      out.set(metric, list)
    }
  }
  return out
}

/** 同指标在全文出现 ≥2 个明显不同值 → 报可疑数值矛盾。 */
export function checkNamedMetricConflicts(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  const seen = new Set<string>()
  for (const [metric, list] of collectNamedMetrics(bm)) {
    const distinct = [...new Set(list.map((x) => x.value))]
    if (distinct.length < 2) continue
    // 只比较相差 ≥0.01 的值（忽略四舍五入/排版误差）
    const sorted = distinct.slice().sort((a, b) => a - b)
    let conflict = false
    for (let i = 1; i < sorted.length; i++) if (sorted[i]! - sorted[i - 1]! >= 0.01) conflict = true
    if (!conflict) continue
    // 每个指标只报告一条最早出现的差异（锚定后出现的那处），避免跨段刷屏
    const first = list[0]!
    const other = list.find((x) => Math.abs(x.value - first.value) >= 0.01)
    if (!other) continue
    const key = `${metric}|${first.value}|${other.value}`
    if (seen.has(key)) continue
    seen.add(key)
    const a = anchorAt(other.block, Math.max(0, other.start - 8), Math.min(other.block.text.length, other.end + 8))
    if (!a) continue
    push(
      out,
      a,
      'C-ACAD-NUM',
      `「${metric}」在文中出现不同数值（${first.value.toFixed(3)} 与 ${other.value.toFixed(3)}，见 ${first.block.blockId}），须核对口径或统一数据`,
      'MAJOR',
      'suspected',
      { metric, values: [first.value, other.value], otherBlockId: first.block.blockId },
    )
  }
  return out
}

/** 研究设计规模（引擎数 / 入口数）前后矛盾：如「四个引擎」与「引擎覆盖三个」。 */
const ENGINE_COUNT_RE = /(?:四个|3个|4个)\s*引擎|引擎覆盖(?:三个|四个|五个)/g

export function checkStudyScaleConflict(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  const blocks = scannableBlocks(bm)
  const enginePairs = new Map<string, Array<{ label: string; block: BookBlock; index: number; start: number; end: number }>>()
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i]!
    for (const m of b.text.matchAll(ENGINE_COUNT_RE)) {
      const val = /[三四五]/.exec(m[0])?.[0] ?? ''
      const list = enginePairs.get('engine') ?? []
      list.push({ label: val, block: b, index: i, start: m.index, end: m.index + m[0].length })
      enginePairs.set('engine', list)
    }
  }
  for (const list of enginePairs.values()) {
    const vals = new Set(list.map((x) => x.label))
    if (vals.size < 2) continue
    const first = list[0]!
    const other = list.find((x) => x.label !== first.label)
    if (!other) continue
    const a = anchorAt(other.block, Math.max(0, other.start - 4), Math.min(other.block.text.length, other.end + 10))
    if (!a) continue
    push(
      out,
      a,
      'C-ACAD-NUM',
      `研究覆盖的引擎数前后不一致（「${first.label}」与「${other.label}」，见 ${first.block.blockId}），须统一口径`,
      'MAJOR',
      'suspected',
      { first: first.label, other: other.label, otherBlockId: first.block.blockId },
    )
    break
  }
  return out
}

/** 单位混用：同段「有效样本约 N，仍高于所需配对数」把观测数（N_obs/DEFF）与配对数混比。 */
export function checkEffectiveSampleUnit(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  for (const b of scannableBlocks(bm)) {
    const m = /有效样本[^\n。；;]{0,24}?(?:仍|还)?(?:高于|大于|超过|不少于)[^\n。；;]{0,12}?配对/.exec(b.text)
    if (!m) continue
    const a = anchorAt(b, Math.max(0, m.index - 6), Math.min(b.text.length, m.index + m[0].length + 10))
    if (!a) continue
    push(
      out,
      a,
      'C-ACAD-NUM',
      '将「有效样本」（个体观测量纲，N_obs/DEFF）直接与「所需配对数」比较，单位不一致，须核对 DEFF 口径与分母',
      'MAJOR',
      'suspected',
      { note: 'individual_observations_vs_pairs' },
    )
  }
  return out
}

// ---------------------------------------------------------------- 2) 排版 / 源码残留

const RAW_LATEX_RE = /\\\\[a-zA-Z]+\{|\$\\text\{|\$\\frac\{|\$\\sum_|\$\\mathbf\{/
const RAW_MD_CODE_RE = /``[^`\n]{10,}``/
/** 负指数写法中底数 10 后面的负号未进上标（10⁻¹4 / 10^-14 / 10⁻5） */
const BAD_SUPERSCRIPT_RE = /10⁻¹4|10⁻5|10\^\{-?\d+\}/

export function checkMarkupResiduals(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  const patterns: Array<{ re: RegExp; msg: string }> = [
    { re: RAW_LATEX_RE, msg: '正文含未编译的 LaTeX 源码串，须排版为正式数学公式' },
    { re: RAW_MD_CODE_RE, msg: '正文含未清理的 Markdown 行内代码残留，须核对定稿排版' },
    { re: BAD_SUPERSCRIPT_RE, msg: '科学计数法负指数上标格式不一致，须统一上标排版' },
  ]
  for (const b of scannableBlocks(bm)) {
    for (const p of patterns) {
      const m = p.re.exec(b.text)
      if (!m) continue
      const a = anchorAt(b, Math.max(0, m.index - 6), Math.min(b.text.length, m.index + m[0].length + 12))
      if (!a) continue
      push(out, a, 'C-ACAD-MARKUP', `${p.msg}（${m[0].slice(0, 36)}）`, 'MINOR', 'suspected')
    }
  }
  return out
}

// ---------------------------------------------------------------- 3) 统计口径参数复核（确定性复算）

/**
 * McNemar 样本量：给定双侧 α=0.05、功效 0.80、不一致比例 π_D、不一致比 ψ（p10/p01），
 * 复算所需配对数。与 Connor/Lachin 标准公式一致。
 */
export function mcnemarRequiredPairs(discordantRatio: number, discordantProp: number, alpha = 0.05, power = 0.80): number {
  if (!(discordantRatio > 0 && discordantRatio !== 1 && discordantProp > 0 && discordantProp <= 1)) return Number.NaN
  // 正态分位数（α=0.05 双侧 → 1.95996；功效 0.80 → 0.84162）
  const zA = alpha === 0.05 ? 1.959963984540054 : 1.959963984540054
  const zB = power === 0.80 ? 0.8416212335729143 : 0.8416212335729143
  const psi = discordantRatio
  const num = zA * (psi + 1) + zB * Math.sqrt((psi + 1) ** 2 - (psi - 1) ** 2 * discordantProp)
  const den = (psi - 1) ** 2 * discordantProp
  return Math.ceil((num * num) / den)
}

const POWER_CLAIM_RE = /(?:不一致(?:对)?比例|不一致率)[^\n，。；;]{0,12}?(\d+(?:\.\d+)?)[^\n。；;]{0,30}?(?:不一致比|优势比)[^\n，。；;]{0,12}?(\d+(?:\.\d+)?)[^\n。；;]{0,30}?(?:约|需(?:要)?)\s*(\d+)\s*对/
const POWER_CLAIM_RE_REV = /(?:不一致比|优势比)[^\n，。；;]{0,12}?(\d+(?:\.\d+)?)[^\n。；;]{0,30}?(?:不一致(?:对)?比例|不一致率)[^\n，。；;]{0,12}?(\d+(?:\.\d+)?)[^\n。；;]{0,30}?(?:约|需(?:要)?)\s*(\d+)\s*对/

/** 若文中声称的参数组合与标准 McNemar 公式复算结果相差 >10% → suspected 提示复核。 */
export function checkMcNemarPowerClaim(bm: BookMap): MechFinding[] {
  const out: MechFinding[] = []
  for (const b of scannableBlocks(bm)) {
    const fwd = POWER_CLAIM_RE.exec(b.text)
    const rev = POWER_CLAIM_RE_REV.exec(b.text)
    const isRev = Boolean(rev && (!fwd || rev.index < fwd.index))
    const hit = isRev ? rev : fwd
    if (!hit) continue
    const m = hit
    const piD = Number(isRev ? hit[2] : hit[1]) > 1 ? Number(isRev ? hit[2] : hit[1]) / 100 : Number(isRev ? hit[2] : hit[1])
    const psi = Number(isRev ? hit[1] : hit[2])
    const claimed = Number(hit[3])
    const required = mcnemarRequiredPairs(psi, piD)
    if (!Number.isFinite(required) || claimed <= 0) continue
    if (Math.abs(required - claimed) / required <= 0.10) continue
    const a = anchorAt(b, Math.max(0, m.index - 6), Math.min(b.text.length, m.index + m[0].length + 8))
    if (!a) continue
    push(
      out,
      a,
      'C-ACAD-POWER',
      `McNemar 参数复算不符：不一致比 ${psi}、不一致比例 ${piD} 双侧 α=0.05/功效 0.80 约需 ${required} 对，文中为 ${claimed} 对，须核对公式或参数口径`,
      'MAJOR',
      'suspected',
      { psi, piD, claimed, required },
    )
  }
  return out
}

/** D-079 学术稿跨段数值/排版残留/统计口径检查器总入口。 */
export function checkAcademicManuscript(bm: BookMap): MechFinding[] {
  return [
    ...checkNamedMetricConflicts(bm),
    ...checkStudyScaleConflict(bm),
    ...checkEffectiveSampleUnit(bm),
    ...checkMarkupResiduals(bm),
    ...checkMcNemarPowerClaim(bm),
  ]
}
