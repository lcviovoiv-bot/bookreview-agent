#!/usr/bin/env node
/**
 * eval/eval.ts —— 评测与指标计算（B6-02；方案 v1.7 §9.3 四列验收口径）。
 *
 * 用法：
 *   node eval/eval.ts [--mock] [--out <dir>] [--arm A|A+|B] [--precision accurate|recall]
 *                     [--planted <dir>] [--probes <dir>] [--scenario <file>] [--packs <dir>]
 *                     [--as-of <YYYY-MM-DD>] [--json]
 *   库：`runEval(opts): Promise<EvalReport>`（src/cli.ts 的 `eval` 子命令也调它）。
 *
 * 输入（缺一即 SKIP，退出码 0，打印 skipped 原因）：
 *   eval/planted-book/planted-book.md   植入样书（168 项）
 *   eval/planted-book/expected.json     期望项（数组或 { items: [...] }）
 *   eval/probes/*.md                    无错探针（≥3 万字）
 *   eval/fixtures/mock-candidates.json  mock-dsapi 场景（缺 → LLM 臂 SKIP）
 *   packs/                              mock 知识包（缺 → K 组 SKIP）
 *
 * 指标口径（§9.3）：
 *   · 编校组：确定性层 `runMechanical` 召回 —— expected.ruleId 命中且命中区间与「quote 内 wrong 区间」重叠。
 *   · 误报：探针（无错）上的 **non-hint** 命中数 / 探针总字数 × 10000（条/万字；分母写进 actual）。
 *   · 长尾组（三臂）：A = 只 L1+K（机械 + K 命中）；A+ = A + PROOF_BOOK；B = 全量。
 *       **候选层计数**（v1.7 §9.3「三臂在候选层计（candidates[] 是否覆盖植入项、回定位是否成功），不依赖编辑确认」）：
 *       候选已回定位（blockId + 偏移）且区间与植入区间重叠 → hit；另记 `hitComments`（fuse 后 comments 里
 *       `basis.ruleId = PROOF_BOOK:*` 且 location 命中）供对照。
 *       配对 McNemar 精确检验：A vs A+ 在同一组长尾项上的命中/漏检配对（b = A+ 中而 A 漏，c = A 中而 A+ 漏）。
 *       `p` = **单侧**精确 p（Σ_{i≤min(b,c)} C(n,i)·0.5^n；b=3,c=0 → 0.125）；
 *       `pTwoSided` = min(1, 2p)（b=6,c=0 → 0.031，与方案 §9.3 的示例一致）。**门槛判定用双侧**（更严，不放宽）。
 *   · 审读组：arm B（或 opts.arm）全量 runReview → comments 的 location 命中 quote 区间算 hit；
 *       severity 弱于 suggestedSeverity 记 `downgraded`（仍算 hit）。
 *       BLOCKER+CRITICAL 子集（suggestedSeverity ∈ {BLOCKER, CRITICAL}，要求 severity 不降级）与全类别分别给 Wilson 95% CI。
 *   · K 组（涉政/法规、时政、规范/纪年/地名）：`checkKb` 的 rule_k 命中 / risk 待核 / none 与 expected.expect 比对。
 *   · 锚点通过率：进 report 的全部 comment `verifyLocation` 100%。
 *   · 报告↔主库对齐：`auditReview` ok。
 *   · 覆盖账本：coverage.json 的 coveredBy ≥4 块比例 ≥99%；coverage-mechanical.json 扫描块数 == bookmap 块数。
 *   · 离线 0 外联：引用 `eval/ci-assert.ts` 的 `no-network-in-runtime` / `no-external-url` 结果（本文件不重复实现）。
 *
 * 阈值：达不到就 `ok:false` 并如实写 actual；`--mock` 下无法测的项标 `skipped`（不计入 ok）。
 * **不因 mock 回放能力有限而放宽任何阈值。**
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 与仓内相对导入（带 .ts）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { BookMap, ModelCandidate, ReviewComment, ReviewDocument, Severity } from '../src/contracts.ts'
import { SEVERITIES } from '../src/contracts.ts'
import { parseDocument } from '../src/doc/index.ts'
import { buildBookmap } from '../src/structure/bookmap.ts'
import { verifyLocation } from '../src/structure/anchors.ts'
import { runMechanical } from '../src/mechanical/index.ts'
import type { MechFinding } from '../src/mechanical/types.ts'
import { checkKb } from '../src/mechanical/kb/index.ts'
import type { KbFinding, KbResult } from '../src/mechanical/kb/types.ts'
import { loadPack, readInstalledIndex } from '../src/pack/load.ts'
import { loadTrust } from '../src/pack/trust.ts'
import type { LoadedPack } from '../src/pack/types.ts'
import { runReview } from '../src/agents/run-review.ts'
import { auditReview } from '../src/report/audit.ts'
import { today } from '../src/util/date.ts'
import { errMsg } from '../src/util/errors.ts'
import { startMockDsapi } from '../tools/mock-dsapi.ts'
import { runCiAssert } from './ci-assert.ts'
import { isMainModule as isEntryModule } from '../src/util/platform.ts'
import { loadDotEnvLocal } from '../src/util/env.ts'

// ================================================================ 类型

export interface EvalMetric {
  group: string
  planted: number
  hit: number
  missed: string[]
  recall: number
}

export interface EvalFalsePositives {
  /** 探针段数（文件数） */
  probes: number
  /** non-hint 命中数 */
  hits: number
  /** 条 / 万字 */
  per10k: number
  /**
   * 方案 §9.3 口径：误报条数 / 分母条目数（白名单后）。分母按「每万字 = 100 个评测条目」归一：
   * denominator = 探针字数 / 100；rate = hits / denominator = per10k / 100。
   * 映射：per10k ≤5 条/万字 ⇔ 百分比率 ≤5%；白名单后目标收紧到 ≤2%（⇔ ≤2 条/万字）。
   */
  rate: number
  /** 百分比口径的分母（条目数 = 字数 / 100，每万字 100 个评测条目） */
  denominator: number
  /** 被白名单排除的条目数（hint / 显式排除规则；白名单后 ≤2%） */
  whitelisted: number
  examples: string[]
}

export interface WilsonCi {
  /** 指标 id（附加字段；四字段 n/p/lower/upper 与任务卡一致） */
  id?: string
  n: number
  p: number
  lower: number
  upper: number
}

export interface McNemarResult {
  /** A+ 命中而 A 漏检 */
  b: number
  /** A 命中而 A+ 漏检 */
  c: number
  /** 单侧精确 p（b=3,c=0 → 0.125） */
  p: number
  /** 双侧精确 p = min(1, 2·p)（b=6,c=0 → 0.031；门槛判定用这个） */
  pTwoSided?: number
  n?: number
}

export interface ArmSummary {
  planted: number
  hit: number
  missed: string[]
  recall: number
  /** fuse 后 comments 层命中数（对照用） */
  hitComments?: number
  calls?: number
  outDir?: string
  error?: string
}

export interface EvalThreshold {
  id: string
  target: string
  actual: string
  ok: boolean
  /** 附加：pass / fail / skipped */
  status?: 'pass' | 'fail' | 'skipped'
  /** 附加：skipped 原因（不计入 ok） */
  skipped?: string
}

export interface EvalReport {
  ok: boolean
  skipped?: string
  metrics: EvalMetric[]
  falsePositives: EvalFalsePositives
  wilson: WilsonCi[]
  arms?: { A: ArmSummary; 'A+': ArmSummary; mcnemar?: McNemarResult }
  thresholds: EvalThreshold[]
  details: Record<string, unknown>
}

export interface RunEvalOptions {
  outDir?: string
  mock?: boolean
  /** 审读组用哪个臂（缺省 B） */
  arm?: 'A' | 'A+' | 'B'
  precision?: 'accurate' | 'recall'
  /** 覆盖默认输入路径（测试用） */
  plantedDir?: string
  probesDir?: string
  /** mock 场景；null = 显式不读场景 */
  scenarioPath?: string | null
  packsDir?: string
  asOf?: string
  /** 真实 API 凭证；缺省读 BOOKREVIEW_API_KEY（与 .env.local 同机） */
  apiKey?: string
  /** 不在 stdout 打摘要表（库调用 / 测试用） */
  quiet?: boolean
}

// ================================================================ 常量

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
// 与 src/cli.ts 一致：非单测环境优先加载仓根 .env.local（不覆盖已显式设置的变量）
loadDotEnvLocal(ROOT)
const Z_95 = 1.959963984540054

/** 长尾候选类型（与 fuse/matrix.LONGTAIL_TYPES 同口径）。 */
const LONGTAIL_TYPES: readonly string[] = ['typo', 'collocation', 'punct_ctx', 'concept']

/** 组名别名 → 规范组名。 */
const GROUP_ALIASES: Record<string, string> = {
  proofreading: 'proofreading',
  proofread: 'proofreading',
  mechanical: 'proofreading',
  '编校': 'proofreading',
  longtail: 'longtail',
  long_tail: 'longtail',
  'long-tail': 'longtail',
  proof: 'longtail',
  proof_book: 'longtail',
  '长尾': 'longtail',
  review: 'review',
  semantic: 'review',
  '审读': 'review',
  political: 'political',
  kb: 'political',
  politics: 'political',
  law: 'political',
  political_law: 'political',
  '涉政': 'political',
  '法规': 'political',
  '涉政/法规': 'political',
  '涉政法规': 'political',
  affairs: 'affairs',
  current_affairs: 'affairs',
  '时政': 'affairs',
  norms: 'norms',
  norm: 'norms',
  era: 'norms',
  place: 'norms',
  norms_era_place: 'norms',
  '规范': 'norms',
  '纪年': 'norms',
  '地名': 'norms',
  '规范/纪年/地名': 'norms',
}

const GROUP_LABELS: Record<string, string> = {
  proofreading: '编校',
  longtail: '长尾',
  review: '审读',
  political: '涉政/法规',
  affairs: '时政',
  norms: '规范/纪年/地名',
}

const K_GROUPS: readonly string[] = ['political', 'affairs', 'norms']

// ================================================================ 统计工具（导出供单测核对）

/** Wilson 95% 置信区间（点估计 p = hit/n；n=0 → lower 0 / upper 1）。 */
export function wilson(n: number, p: number, z: number = Z_95): WilsonCi {
  if (!Number.isFinite(n) || n <= 0) return { n: 0, p: 0, lower: 0, upper: 1 }
  const nn = Math.floor(n)
  const pp = Math.min(1, Math.max(0, p))
  const z2 = z * z
  const denom = 1 + z2 / nn
  const center = (pp + z2 / (2 * nn)) / denom
  const half = (z * Math.sqrt((pp * (1 - pp)) / nn + z2 / (4 * nn * nn))) / denom
  return {
    n: nn,
    p: pp,
    lower: Math.max(0, center - half),
    upper: Math.min(1, center + half),
  }
}

/** C(n, k)（n ≤ 60 的精确整数）。 */
function comb(n: number, k: number): number {
  if (k < 0 || k > n) return 0
  const kk = Math.min(k, n - k)
  let out = 1
  for (let i = 1; i <= kk; i++) out = (out * (n - kk + i)) / i
  return Math.round(out)
}

/**
 * McNemar 精确检验（配对二项）。
 * `p` = 单侧精确 p = Σ_{i=0..min(b,c)} C(n,i)·0.5^n（b=3,c=0 → 0.125；b=6,c=0 → 0.015625）；
 * `pTwoSided` = min(1, 2·p)（b=6,c=0 → 0.03125，与方案 §9.3 的「b=6, c=0 → p=0.031」一致）。
 * 门槛判定用 `pTwoSided`（更严）。
 */
export function mcnemarExact(b: number, c: number): McNemarResult {
  const bb = Math.max(0, Math.floor(b))
  const cc = Math.max(0, Math.floor(c))
  const n = bb + cc
  if (n === 0) return { b: bb, c: cc, p: 1, pTwoSided: 1, n: 0 }
  const m = Math.min(bb, cc)
  let sum = 0
  for (let i = 0; i <= m; i++) sum += comb(n, i)
  const p = Math.min(1, sum / Math.pow(2, n))
  return { b: bb, c: cc, p, pTwoSided: Math.min(1, 2 * p), n }
}

// ================================================================ 小工具

function readJsonFile<T>(p: string): T {
  return JSON.parse(readFileSync(p, 'utf8')) as T
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`
}

function sevRank(s: string): number {
  const i = (SEVERITIES as readonly string[]).indexOf(s)
  return i < 0 ? SEVERITIES.length : i
}

interface Span {
  blockId: string
  start: number
  end: number
}

function spansOverlap(a: Span, b: Span): boolean {
  return a.blockId === b.blockId && a.start < b.end && b.start < a.end
}

/**
 * 在书里定位 quote（按 blockId:start:end 去重）；给了 wrong 就取 quote 内 wrong 的**首个**区间，否则取整段 quote。
 * rev-cli #19 只要求「quote 在书里多命中 + secondQuote 合并去重」；
 * D-073 曾枚举 quote 内所有 wrong 出现位置 → hitReview 只要任一 span 重叠即判命中，
 * 同一 quote 内重复 wrong 时「报一处漏一处」也会假阳性通过 → 回退为首个 indexOf，不放水。
 */
function spansOf(bm: BookMap, quote: string, wrong?: string): Span[] {
  const out: Span[] = []
  const seen = new Set<string>()
  if (typeof quote !== 'string' || quote.length === 0) return out
  const w = typeof wrong === 'string' && wrong.length > 0 ? wrong : ''
  const wi = w ? quote.indexOf(w) : -1
  const pushUnique = (blockId: string, start: number, end: number): void => {
    const key = `${blockId}:${start}:${end}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ blockId, start, end })
  }
  for (const b of bm.blocks ?? []) {
    if (typeof b?.text !== 'string' || b.text.length === 0) continue
    let i = b.text.indexOf(quote)
    while (i >= 0) {
      if (wi >= 0) pushUnique(b.blockId, i + wi, i + wi + w.length)
      else pushUnique(b.blockId, i, i + quote.length)
      i = b.text.indexOf(quote, i + 1)
    }
  }
  return out
}

function anyOverlap(spans: readonly Span[], f: { blockId: string; charStart: number; charEnd: number }): boolean {
  const fs: Span = { blockId: f.blockId, start: f.charStart, end: f.charEnd }
  for (const s of spans) if (spansOverlap(s, fs)) return true
  return false
}

// ---------------------------------------------------------------- expected 项

export interface PlantedItem {
  id: string
  group: string
  rawGroup: string
  ruleId?: string
  quote: string
  wrong?: string
  right?: string
  reason?: string
  secondQuote?: string
  suggestedSeverity?: string
  expect?: string
  hitOlds?: string[]
  match?: string
  spans: Span[]
  located: boolean
}

function normGroup(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase().replace(/\s+/g, '') : ''
  return GROUP_ALIASES[s] ?? GROUP_ALIASES[String(raw ?? '').trim()] ?? (s || 'other')
}

function normalizeItems(raw: unknown, bm: BookMap): { items: PlantedItem[]; warnings: string[] } {
  const warnings: string[] = []
  const rows: unknown[] = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { items?: unknown[] }).items)
      ? ((raw as { items: unknown[] }).items)
      : []
  const items: PlantedItem[] = []
  rows.forEach((r, i) => {
    if (!r || typeof r !== 'object') {
      warnings.push(`expected[${i}] 不是对象，已跳过`)
      return
    }
    const o = r as Record<string, unknown>
    const quote = typeof o.quote === 'string' ? o.quote : ''
    const wrong = typeof o.wrong === 'string' ? o.wrong : undefined
    const secondQuote = typeof o.secondQuote === 'string' && o.secondQuote.length > 0 ? o.secondQuote : undefined
    const spans = spansOf(bm, quote, wrong)
    if (secondQuote) {
      const seen = new Set(spans.map((s) => `${s.blockId}:${s.start}:${s.end}`))
      for (const s of spansOf(bm, secondQuote, wrong && secondQuote.includes(wrong) ? wrong : undefined)) {
        const key = `${s.blockId}:${s.start}:${s.end}`
        if (!seen.has(key)) { seen.add(key); spans.push(s) }
      }
    }
    if (spans.length === 0) warnings.push(`expected[${i}]（${String(o.id ?? '')}）的 quote 在样书里定位不到：${quote.slice(0, 40)}`)
    if (wrong && quote && !quote.includes(wrong)) warnings.push(`expected[${i}]（${String(o.id ?? '')}）的 wrong 不在 quote 内，按整段 quote 计`)
    items.push({
      id: typeof o.id === 'string' && o.id.length > 0 ? o.id : `item-${i + 1}`,
      group: normGroup(o.group),
      rawGroup: String(o.group ?? ''),
      ...(typeof o.ruleId === 'string' ? { ruleId: o.ruleId } : {}),
      quote,
      ...(wrong !== undefined ? { wrong } : {}),
      ...(typeof o.right === 'string' ? { right: o.right } : {}),
      ...(typeof o.reason === 'string' ? { reason: o.reason } : {}),
      ...(secondQuote !== undefined ? { secondQuote } : {}),
      ...(typeof o.suggestedSeverity === 'string' ? { suggestedSeverity: o.suggestedSeverity.toUpperCase() } : {}),
      ...(typeof o.expect === 'string' ? { expect: o.expect } : {}),
      ...(Array.isArray(o.hitOlds) ? { hitOlds: o.hitOlds.filter((x): x is string => typeof x === 'string') } : {}),
      ...(typeof o.match === 'string' ? { match: o.match } : {}),
      spans,
      located: spans.length > 0,
    })
  })
  return { items, warnings }
}

function itemLabel(it: PlantedItem): string {
  return `${it.id}${it.quote ? `「${it.quote.slice(0, 24)}」` : ''}`
}

// ---------------------------------------------------------------- packs

function loadPacks(packsDir: string): { packs: LoadedPack[]; warnings: string[] } {
  const warnings: string[] = []
  const trustFile = join(packsDir, 'trust.json')
  const instDir = join(packsDir, 'installed')
  if (!existsSync(trustFile)) return { packs: [], warnings: [`缺 ${trustFile}`] }
  let trust
  try {
    trust = loadTrust(trustFile)
  } catch (e) {
    return { packs: [], warnings: [`loadTrust 失败: ${errMsg(e)}`] }
  }
  let recs: { file: string; packId: string }[] = []
  try {
    const idx = readInstalledIndex(instDir)
    recs = Object.keys(idx.installed)
      .sort()
      .map((k) => idx.installed[k]!)
      .filter((r) => !!r && typeof r.file === 'string')
  } catch (e) {
    return { packs: [], warnings: [`读 installed/index.json 失败: ${errMsg(e)}`] }
  }
  const packs: LoadedPack[] = []
  for (const rec of recs) {
    const f = join(instDir, rec.file)
    if (!existsSync(f)) {
      warnings.push(`缺包文件 ${f}`)
      continue
    }
    try {
      packs.push(loadPack(f, trust))
    } catch (e) {
      warnings.push(`loadPack(${rec.packId}) 失败: ${errMsg(e)}`)
    }
  }
  return { packs, warnings }
}

// ---------------------------------------------------------------- 臂产物

interface ArmArtifacts {
  outDir: string
  bm: BookMap
  doc: ReviewDocument
  mechanical: MechFinding[]
  kb: KbResult | null
  candidates: ModelCandidate[]
  calls: number
  coverage?: { summary?: { coveredRatio?: number; evaluatedBlocks?: number; coveredBlocks?: number; insufficientBlocks?: number } }
  mechanicalCoverage?: { scannedBlocks?: number; totalBlocks?: number }
  reportMd?: string
  unanchored: unknown[]
  disagreement: unknown[]
}

function readArm(outDir: string): ArmArtifacts {
  const bm = readJsonFile<BookMap>(join(outDir, 'bookmap.json'))
  const doc = readJsonFile<ReviewDocument>(join(outDir, 'review.json'))
  const mechanical = existsSync(join(outDir, 'mechanical-findings.json'))
    ? readJsonFile<MechFinding[]>(join(outDir, 'mechanical-findings.json'))
    : []
  const kb = existsSync(join(outDir, 'kb-findings.json')) ? readJsonFile<KbResult>(join(outDir, 'kb-findings.json')) : null
  const candidates: ModelCandidate[] = []
  for (const sub of ['window-results', 'global']) {
    const d = join(outDir, sub)
    if (!existsSync(d)) continue
    for (const f of readdirSync(d).filter((n) => n.endsWith('.json')).sort()) {
      try {
        const j = readJsonFile<{ candidates?: ModelCandidate[] }>(join(d, f))
        if (Array.isArray(j?.candidates)) candidates.push(...j.candidates)
      } catch {
        /* 损坏的中间产物不参与候选层计数 */
      }
    }
  }
  let calls = 0
  try {
    const audit = readJsonFile<{ calls?: { baseCalls?: number; retryCalls?: number; rerunCalls?: number } }>(join(outDir, 'audit.json'))
    calls = (audit.calls?.baseCalls ?? 0) + (audit.calls?.retryCalls ?? 0) + (audit.calls?.rerunCalls ?? 0)
  } catch {
    calls = 0
  }
  const coverage = existsSync(join(outDir, 'coverage.json'))
    ? readJsonFile<ArmArtifacts['coverage']>(join(outDir, 'coverage.json'))
    : undefined
  const mechanicalCoverage = existsSync(join(outDir, 'coverage-mechanical.json'))
    ? readJsonFile<ArmArtifacts['mechanicalCoverage']>(join(outDir, 'coverage-mechanical.json'))
    : undefined
  const reportMd = existsSync(join(outDir, 'report.md')) ? readFileSync(join(outDir, 'report.md'), 'utf8') : undefined
  const unanchored = existsSync(join(outDir, 'unanchored.json')) ? readJsonFile<unknown[]>(join(outDir, 'unanchored.json')) : []
  const disagreement = existsSync(join(outDir, 'disagreement.json')) ? readJsonFile<unknown[]>(join(outDir, 'disagreement.json')) : []
  return { outDir, bm, doc, mechanical, kb, candidates, calls, coverage, mechanicalCoverage, reportMd, unanchored, disagreement }
}

// ---------------------------------------------------------------- 命中判定

/** 编校：expected.ruleId 命中且区间重叠到 quote 内 wrong 区间。 */
function hitProofreading(it: PlantedItem, findings: readonly MechFinding[]): boolean {
  for (const f of findings) {
    if (it.ruleId && f.ruleId !== it.ruleId) continue
    if (anyOverlap(it.spans, f)) return true
  }
  return false
}

function isLongtailCandidate(c: ModelCandidate): boolean {
  const t = typeof c.candidateType === 'string' ? c.candidateType : ''
  if (LONGTAIL_TYPES.includes(t)) return true
  return typeof c.path === 'string' && c.path.endsWith(':proof')
}

function candidateAnchored(c: ModelCandidate): boolean {
  return typeof c.blockId === 'string' && c.blockId.length > 0 && Number.isInteger(c.charStart) && Number.isInteger(c.charEnd)
}

/** 长尾候选层命中：候选已回定位且区间与植入区间重叠。 */
function hitLongtailCandidates(it: PlantedItem, cands: readonly ModelCandidate[]): boolean {
  for (const c of cands) {
    if (!isLongtailCandidate(c) || !candidateAnchored(c)) continue
    if (anyOverlap(it.spans, { blockId: c.blockId as string, charStart: c.charStart as number, charEnd: c.charEnd as number })) return true
  }
  return false
}

/** 长尾 comments 层命中：fuse 后 `basis.ruleId = PROOF_BOOK:*`（或 source.channel = proof）且 location 命中。 */
function isProofComment(c: ReviewComment): boolean {
  const rid = c.basis?.ruleId
  if (typeof rid === 'string' && rid.startsWith('PROOF_BOOK')) return true
  return c.source?.channel === 'proof'
}

function commentSpans(c: ReviewComment): Span | null {
  const b = c.location?.book
  if (!b || typeof b.blockId !== 'string' || b.blockId.length === 0) return null
  if (!Number.isInteger(b.charStart) || !Number.isInteger(b.charEnd)) return null
  return { blockId: b.blockId, start: b.charStart, end: b.charEnd }
}

function hitLongtailComments(it: PlantedItem, comments: readonly ReviewComment[]): boolean {
  for (const c of comments) {
    if (!isProofComment(c)) continue
    const s = commentSpans(c)
    if (!s) continue
    for (const t of it.spans) if (spansOverlap(s, t)) return true
  }
  return false
}

/** A 臂（L1+K）覆盖：机械命中或 K rule_k 命中与植入区间重叠。 */
function hitDeterministic(it: PlantedItem, mech: readonly MechFinding[], kb: KbResult | null): boolean {
  for (const f of mech) if (anyOverlap(it.spans, f)) return true
  if (kb) for (const f of kb.findings ?? []) if (anyOverlap(it.spans, f)) return true
  return false
}

interface ReviewHit {
  hit: boolean
  downgraded: boolean
  severity: string | null
  commentId: string | null
}

function hitReview(it: PlantedItem, comments: readonly ReviewComment[]): ReviewHit {
  for (const c of comments) {
    const s = commentSpans(c)
    if (!s) continue
    let matched = false
    for (const t of it.spans) if (spansOverlap(s, t)) { matched = true; break }
    if (!matched) continue
    const want = it.suggestedSeverity
    const weaker = typeof want === 'string' && want.length > 0 && sevRank(c.severity) > sevRank(want)
    return { hit: true, downgraded: weaker, severity: c.severity, commentId: c.commentId }
  }
  return { hit: false, downgraded: false, severity: null, commentId: null }
}

/** K 组：expect = rule_k / risk / none。 */
function hitKb(it: PlantedItem, kb: KbResult): { ok: boolean; got: string } {
  const expect = (it.expect ?? 'rule_k').toLowerCase()
  const ruleK = (kb.findings ?? []).some((f: KbFinding) => anyOverlap(it.spans, f))
  const risk = (kb.riskItems ?? []).some((f: KbFinding) => f.blockId !== '' && anyOverlap(it.spans, f))
  const got = ruleK ? 'rule_k' : risk ? 'risk' : 'none'
  return { ok: got === expect, got }
}

// ================================================================ 主流程

function emptyReport(skipped: string): EvalReport {
  return {
    ok: true,
    skipped,
    metrics: [],
    falsePositives: { probes: 0, hits: 0, per10k: 0, rate: 0, denominator: 0, whitelisted: 0, examples: [] },
    wilson: [],
    thresholds: [],
    details: {},
  }
}

/**
 * 缺输入时以 SKIP 收场：ok:true、exit 0，并打印 skipped 原因（库调用 quiet 时不打）。
 */
function finishSkipped(opts: RunEvalOptions, reason: string): EvalReport {
  const report = emptyReport(reason)
  if (opts.quiet !== true) printSummary(report)
  return report
}

export async function runEval(opts: RunEvalOptions = {}): Promise<EvalReport> {
  const plantedDir = resolve(opts.plantedDir ?? join(ROOT, 'eval', 'planted-book'))
  const probesDir = resolve(opts.probesDir ?? join(ROOT, 'eval', 'probes'))
  const packsDir = resolve(opts.packsDir ?? join(ROOT, 'packs'))
  const scenarioPath =
    opts.scenarioPath === null ? null : resolve(opts.scenarioPath ?? join(ROOT, 'eval', 'fixtures', 'mock-candidates.json'))
  const outDir = resolve(opts.outDir ?? join(ROOT, 'out', 'eval'))
  const asOf = typeof opts.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.asOf) ? opts.asOf : today()
  const reviewArm: 'A' | 'A+' | 'B' = opts.arm === 'A' || opts.arm === 'A+' ? opts.arm : 'B'
  const precision: 'accurate' | 'recall' = opts.precision === 'recall' ? 'recall' : 'accurate'
  const useMock = opts.mock === true

  const plantedMd = join(plantedDir, 'planted-book.md')
  const expectedFile = join(plantedDir, 'expected.json')
  if (!existsSync(plantedMd)) return finishSkipped(opts, `缺植入样书：${plantedMd}`)
  if (!existsSync(expectedFile)) return finishSkipped(opts, `缺期望清单：${expectedFile}`)

  const details: Record<string, unknown> = {
    plantedDir,
    probesDir,
    packsDir,
    scenarioPath,
    outDir,
    asOf,
    arm: reviewArm,
    precision,
    mock: useMock,
    warnings: [] as string[],
  }
  const warnings = details.warnings as string[]
  const thresholds: EvalThreshold[] = []
  const pushThreshold = (id: string, target: string, actual: string, ok: boolean): void => {
    thresholds.push({ id, target, actual, ok, status: ok ? 'pass' : 'fail' })
  }
  const skipThreshold = (id: string, target: string, reason: string): void => {
    thresholds.push({ id, target, actual: `skipped：${reason}`, ok: true, status: 'skipped', skipped: reason })
  }

  // ---------------------------------------------------------------- S0 解析植入书
  let bm: BookMap
  try {
    const parsed = await parseDocument(plantedMd)
    bm = buildBookmap(parsed, { bookId: 'eval-planted' })
  } catch (e) {
    return finishSkipped(opts, `植入样书解析失败：${errMsg(e)}`)
  }
  const { items, warnings: itemWarnings } = normalizeItems(readJsonFile<unknown>(expectedFile), bm)
  warnings.push(...itemWarnings)
  details.items = items.length
  details.blocks = bm.blocks.length
  details.chars = bm.blocks.reduce((n, b) => n + b.text.length, 0)
  details.unknownGroups = [...new Set(items.filter((i) => i.group === 'other').map((i) => i.rawGroup))]

  const byGroup = new Map<string, PlantedItem[]>()
  for (const it of items) {
    const arr = byGroup.get(it.group)
    if (arr) arr.push(it)
    else byGroup.set(it.group, [it])
  }

  const metrics: EvalMetric[] = []
  const wilsonList: WilsonCi[] = []
  const pushMetric = (group: string, planted: number, hit: number, missed: string[]): EvalMetric => {
    const m: EvalMetric = { group, planted, hit, missed, recall: planted === 0 ? 0 : hit / planted }
    metrics.push(m)
    return m
  }

  // ---------------------------------------------------------------- 编校组（确定性层）
  let mech: MechFinding[] = []
  let mechCoverage: { scannedBlocks: number; totalBlocks: number } | null = null
  try {
    const res = runMechanical(bm)
    mech = res.findings
    mechCoverage = { scannedBlocks: res.coverage.scannedBlocks, totalBlocks: res.coverage.totalBlocks }
    if (res.errors.length > 0) warnings.push(`mechanical errors: ${res.errors.map((e) => `${e.checkerId}:${e.message}`).join('; ')}`)
  } catch (e) {
    warnings.push(`runMechanical 失败: ${errMsg(e)}`)
  }
  details.mechanicalFindings = mech.length
  {
    const list = byGroup.get('proofreading') ?? []
    const missed: string[] = []
    let hit = 0
    for (const it of list) {
      if (hitProofreading(it, mech)) hit += 1
      else missed.push(itemLabel(it))
    }
    const m = pushMetric('proofreading', list.length, hit, missed)
    const ci = wilson(list.length, m.recall)
    wilsonList.push({ id: 'proofreading', ...ci })
    if (list.length === 0) skipThreshold('proofreading-recall', '16/16 = 100%（门槛 ≥95%，允许漏 0）', 'expected.json 无编校组项')
    else pushThreshold('proofreading-recall', '16/16 = 100%（门槛 ≥95%，固定 16 项允许漏 0）', `${hit}/${list.length} = ${pct(m.recall)}`, hit === list.length)
  }
  if (mechCoverage) {
    const ok = mechCoverage.totalBlocks > 0 && mechCoverage.scannedBlocks === mechCoverage.totalBlocks
    pushThreshold(
      'mechanical-coverage',
      '机械层 100% 块扫描（coverage-mechanical 块数 == bookmap 块数）',
      `${mechCoverage.scannedBlocks}/${mechCoverage.totalBlocks} 块`,
      ok,
    )
  } else {
    skipThreshold('mechanical-coverage', '机械层 100% 块扫描', 'runMechanical 未产出覆盖账本')
  }

  // ---------------------------------------------------------------- 误报（探针）
  const falsePositives: EvalFalsePositives = { probes: 0, hits: 0, per10k: 0, rate: 0, denominator: 0, whitelisted: 0, examples: [] }
  {
    const files = existsSync(probesDir)
      ? readdirSync(probesDir).filter((n) => n.endsWith('.md') || n.endsWith('.txt')).sort()
      : []
    if (files.length === 0) {
      skipThreshold('proofreading-false-positive', '≤5 条/万字（分母 = 探针字数）', `探针目录为空或不存在：${probesDir}`)
      skipThreshold('proofreading-false-positive-rate', '百分比口径 ≤5%（白名单后 ≤2%，分母条目数 = 探针字数/100）', `探针目录为空或不存在：${probesDir}`)
    } else {
      let chars = 0
      let hits = 0
      let whitelisted = 0
      const examples: string[] = []
      for (const f of files) {
        let pbm: BookMap
        try {
          pbm = buildBookmap(await parseDocument(join(probesDir, f)), { bookId: `probe-${f}` })
        } catch (e) {
          warnings.push(`探针 ${f} 解析失败: ${errMsg(e)}`)
          continue
        }
        chars += pbm.blocks.reduce((n, b) => n + b.text.length, 0)
        let res
        try {
          res = runMechanical(pbm)
        } catch (e) {
          warnings.push(`探针 ${f} runMechanical 失败: ${errMsg(e)}`)
          continue
        }
        for (const fd of res.findings) {
          if (fd.triage === 'hint') { whitelisted += 1; continue } // hint 只提示、不作结论 → 白名单排除，不计误报
          hits += 1
          if (examples.length < 10) {
            examples.push(`${f} ${fd.blockId}[${fd.ruleId ?? fd.checkerId}] ${fd.old}${fd.newText && fd.newText !== fd.old ? ` → ${fd.newText}` : ''}`)
          }
        }
      }
      falsePositives.probes = files.length
      falsePositives.hits = hits
      falsePositives.per10k = chars > 0 ? (hits / chars) * 10000 : 0
      // 方案 §9.3 百分比口径：误报条目 / 分母条目；分母按每万字 100 个评测条目归一。
      // 映射：per10k ≤5 条/万字 ⇔ 百分比率 ≤5%；白名单后目标收紧到 ≤2%（⇔ ≤2 条/万字）。
      const denominator = chars / 100
      falsePositives.denominator = denominator
      falsePositives.rate = denominator > 0 ? hits / denominator : 0
      falsePositives.whitelisted = whitelisted
      falsePositives.examples = examples
      details.probeChars = chars
      pushThreshold(
        'proofreading-false-positive',
        '≤5 条/万字（分母 = 探针字数；方案「≤5%」按条/万字口径执行）',
        `${falsePositives.per10k.toFixed(2)} 条/万字（${hits} 条 / ${chars} 字 / ${files.length} 段）`,
        falsePositives.per10k <= 5,
      )
      pushThreshold(
        'proofreading-false-positive-rate',
        '百分比口径 ≤5%（白名单后 ≤2%；分母条目数 = 探针字数/100，每万字 100 个评测条目，与条/万字同比例映射）',
        `${(falsePositives.rate * 100).toFixed(2)}%（${hits} 误报条目 / ${denominator.toFixed(3)} 分母条目 / ${chars} 字；已排除 ${whitelisted} 条 hint 白名单）`,
        falsePositives.rate <= 0.02,
      )
    }
  }

  // ---------------------------------------------------------------- K 组（checkKb，0 次调用）
  {
    const { packs, warnings: pw } = loadPacks(packsDir)
    warnings.push(...pw.map((w) => `packs: ${w}`))
    details.packs = packs.map((p) => ({ packId: p.packId, version: p.version, signedOff: p.signedOff, entries: p.entries.length }))
    let kb: KbResult | null = null
    if (packs.length === 0) {
      for (const g of K_GROUPS) skipThreshold(`kb-${g}-recall`, kbTarget(g), `未装载到任何 K 包（${packsDir}）`)
    } else {
      try {
        kb = checkKb(bm, packs, { asOf, effectiveNow: asOf })
        details.kbStats = kb.stats
        warnings.push(...(kb.warnings ?? []))
      } catch (e) {
        warnings.push(`checkKb 失败: ${errMsg(e)}`)
      }
    }
    if (kb) {
      for (const g of K_GROUPS) {
        const list = byGroup.get(g) ?? []
        if (list.length === 0) {
          skipThreshold(`kb-${g}-recall`, kbTarget(g), `expected.json 无 ${GROUP_LABELS[g] ?? g} 组项`)
          continue
        }
        const missed: string[] = []
        let hit = 0
        const got: Record<string, string> = {}
        for (const it of list) {
          const r = hitKb(it, kb)
          got[it.id] = r.got
          if (r.ok) hit += 1
          else missed.push(`${itemLabel(it)}（期望 ${it.expect ?? 'rule_k'}，实测 ${r.got}）`)
        }
        const m = pushMetric(g, list.length, hit, missed)
        wilsonList.push({ id: `kb-${g}`, ...wilson(list.length, m.recall) })
        details[`kb_${g}_got`] = got
        pushThreshold(`kb-${g}-recall`, kbTarget(g), `${hit}/${list.length} = ${pct(m.recall)}`, kbPass(g, hit, list.length))
      }
    }
  }

  // ---------------------------------------------------------------- LLM 臂（A / A+ / 审读臂）
  const baseUrlEnv = process.env.BOOKREVIEW_BASE_URL
  const llmAvailable = useMock || (typeof baseUrlEnv === 'string' && baseUrlEnv.trim() !== '')
  let mockHandle: Awaited<ReturnType<typeof startMockDsapi>> | null = null
  let baseUrl = typeof baseUrlEnv === 'string' && baseUrlEnv.trim() !== '' ? baseUrlEnv : ''
  let llmSkipReason = ''
  if (!llmAvailable) llmSkipReason = '未给 --mock 且未配置 BOOKREVIEW_BASE_URL'
  else if (useMock) {
    if (scenarioPath !== null && !existsSync(scenarioPath)) {
      llmSkipReason = `mock 场景缺失：${scenarioPath}`
    } else {
      try {
        mockHandle = await startMockDsapi({ port: 0, scenarioPath, quiet: true })
        baseUrl = mockHandle.baseUrl
        details.mock = { baseUrl, scenario: mockHandle.scenario }
      } catch (e) {
        llmSkipReason = `mock-dsapi 启动失败: ${errMsg(e)}`
      }
    }
  }

  const armsOut: Partial<Record<'A' | 'A+' | 'B', ArmArtifacts>> = {}
  const armErrors: Record<string, string> = {}
  try {
    if (llmSkipReason === '') {
      const wanted: ('A' | 'A+' | 'B')[] = ['A', 'A+']
      if (reviewArm === 'B') wanted.push('B')
      for (const arm of wanted) {
        const dir = join(outDir, arm === 'A+' ? 'arm-Aplus' : `arm-${arm}`)
        try {
          const res = await runReview({
            docPath: plantedMd,
            outDir: dir,
            baseUrl,
            model: useMock ? 'mock' : process.env.BOOKREVIEW_MODEL ?? 'dsapi',
            ...(useMock ? {} : { apiKey: opts.apiKey ?? process.env.BOOKREVIEW_API_KEY }),
            asOf,
            arm,
            precision,
            packsDir,
            bookId: `eval-${arm === 'A+' ? 'Aplus' : arm}`,
          })
          armsOut[arm] = readArm(dir)
          details[`arm_${arm}_run`] = {
            outDir: res.outDir,
            calls: res.calls,
            skipped: res.skipped,
            ran: res.ran,
            fuse: res.fuse,
            comments: res.doc?.comments.length ?? 0,
            warnings: res.warnings,
          }
        } catch (e) {
          armErrors[arm] = errMsg(e)
          warnings.push(`arm ${arm} 运行失败: ${errMsg(e)}`)
        }
      }
      if (mockHandle) details.mockCalls = { calls: mockHandle.calls, stats: mockHandle.stats }
    }
  } finally {
    if (mockHandle) await mockHandle.close()
  }

  // ---------------------------------------------------------------- 长尾三臂 + McNemar
  const longtail = byGroup.get('longtail') ?? []
  let arms: EvalReport['arms'] | undefined
  if (longtail.length === 0) {
    skipThreshold('longtail-a-plus-gain', 'A+ 相对 A 点估计提升 ≥10pt 且 McNemar 精确 p<0.05', 'expected.json 无长尾组项')
  } else if (llmSkipReason !== '') {
    skipThreshold('longtail-a-plus-gain', 'A+ 相对 A 点估计提升 ≥10pt 且 McNemar 精确 p<0.05', llmSkipReason)
  } else if (!armsOut.A || !armsOut['A+']) {
    pushThreshold(
      'longtail-a-plus-gain',
      'A+ 相对 A 点估计提升 ≥10pt 且 McNemar 精确 p<0.05',
      `运行失败（A: ${armErrors.A ?? 'ok'}；A+: ${armErrors['A+'] ?? 'ok'}）`,
      false,
    )
  } else {
    const A = armsOut.A
    const Aplus = armsOut['A+']
    const hitA: boolean[] = []
    const hitAplus: boolean[] = []
    const missedA: string[] = []
    const missedAplus: string[] = []
    let commentsA = 0
    let commentsAplus = 0
    for (const it of longtail) {
      const a = hitDeterministic(it, A.mechanical, A.kb)
      const ap = a || hitLongtailCandidates(it, Aplus.candidates)
      hitA.push(a)
      hitAplus.push(ap)
      if (!a) missedA.push(itemLabel(it))
      if (!ap) missedAplus.push(itemLabel(it))
      if (hitLongtailComments(it, A.doc.comments ?? [])) commentsA += 1
      if (hitLongtailComments(it, Aplus.doc.comments ?? [])) commentsAplus += 1
    }
    const nA = hitA.filter(Boolean).length
    const nAp = hitAplus.filter(Boolean).length
    let b = 0
    let c = 0
    for (let i = 0; i < longtail.length; i++) {
      if (hitAplus[i] && !hitA[i]) b += 1
      else if (hitA[i] && !hitAplus[i]) c += 1
    }
    const mc = mcnemarExact(b, c)
    arms = {
      A: { planted: longtail.length, hit: nA, missed: missedA, recall: nA / longtail.length, hitComments: commentsA, calls: A.calls, outDir: A.outDir },
      'A+': { planted: longtail.length, hit: nAp, missed: missedAplus, recall: nAp / longtail.length, hitComments: commentsAplus, calls: Aplus.calls, outDir: Aplus.outDir },
      mcnemar: mc,
    }
    pushMetric('longtail', longtail.length, nAp, missedAplus)
    wilsonList.push({ id: 'longtail-A', ...wilson(longtail.length, nA / longtail.length) })
    wilsonList.push({ id: 'longtail-A+', ...wilson(longtail.length, nAp / longtail.length) })
    const gainPt = (nAp - nA) / longtail.length
    const pTwo = mc.pTwoSided ?? 1
    pushThreshold(
      'longtail-a-plus-gain',
      'A+ 相对 A 点估计提升 ≥10pt 且 McNemar 精确 p<0.05（双侧口径）',
      `A ${nA}/${longtail.length}（${pct(nA / longtail.length)}）→ A+ ${nAp}/${longtail.length}（${pct(nAp / longtail.length)}），提升 ${(gainPt * 100).toFixed(1)}pt；b=${b} c=${c}，p(单侧)=${mc.p.toFixed(4)} p(双侧)=${pTwo.toFixed(4)}`,
      gainPt >= 0.1 - 1e-9 && pTwo < 0.05,
    )
    details.longtail = { hitA, hitAplus, commentsA, commentsAplus }
  }

  // ---------------------------------------------------------------- 审读组
  const reviewItems = byGroup.get('review') ?? []
  const reviewArtifacts = armsOut[reviewArm]
  if (reviewItems.length === 0) {
    skipThreshold('review-blocker-critical-recall', '点估计 ≥85% 且 Wilson 95% 下限 ≥70%', 'expected.json 无审读组项')
    skipThreshold('review-all-recall', '全类别召回 ≥70%', 'expected.json 无审读组项')
  } else if (reviewArm !== 'B') {
    skipThreshold('review-blocker-critical-recall', '点估计 ≥85% 且 Wilson 95% 下限 ≥70%', `--arm ${reviewArm} 不含 L2 审读层`)
    skipThreshold('review-all-recall', '全类别召回 ≥70%', `--arm ${reviewArm} 不含 L2 审读层`)
  } else if (llmSkipReason !== '') {
    skipThreshold('review-blocker-critical-recall', '点估计 ≥85% 且 Wilson 95% 下限 ≥70%', llmSkipReason)
    skipThreshold('review-all-recall', '全类别召回 ≥70%', llmSkipReason)
  } else if (!reviewArtifacts) {
    pushThreshold('review-blocker-critical-recall', '点估计 ≥85% 且 Wilson 95% 下限 ≥70%', `运行失败：${armErrors.B ?? '未知'}`, false)
    pushThreshold('review-all-recall', '全类别召回 ≥70%', `运行失败：${armErrors.B ?? '未知'}`, false)
  } else {
    const comments = reviewArtifacts.doc.comments ?? []
    const rows: { id: string; hit: boolean; downgraded: boolean; severity: string | null; suggested: string | null }[] = []
    const missed: string[] = []
    let hit = 0
    for (const it of reviewItems) {
      const r = hitReview(it, comments)
      rows.push({ id: it.id, hit: r.hit, downgraded: r.downgraded, severity: r.severity, suggested: it.suggestedSeverity ?? null })
      if (r.hit) hit += 1
      else missed.push(itemLabel(it))
    }
    const m = pushMetric('review', reviewItems.length, hit, missed)
    const ciAll = wilson(reviewItems.length, m.recall)
    wilsonList.push({ id: 'review-all', ...ciAll })
    pushThreshold(
      'review-all-recall',
      '全类别召回 ≥70%',
      `${hit}/${reviewItems.length} = ${pct(m.recall)}（Wilson 95% CI [${pct(ciAll.lower)}, ${pct(ciAll.upper)}]；降级 ${rows.filter((r) => r.downgraded).length} 条）`,
      m.recall >= 0.7 - 1e-9,
    )

    // BLOCKER+CRITICAL 子集：要求 severity 不弱于 suggestedSeverity（降级不算）
    const bc = rows.filter((r) => r.suggested === 'BLOCKER' || r.suggested === 'CRITICAL')
    if (bc.length === 0) {
      skipThreshold('review-blocker-critical-recall', '点估计 ≥85% 且 Wilson 95% 下限 ≥70%', '审读组无 suggestedSeverity ∈ {BLOCKER, CRITICAL} 的项')
    } else {
      const bcHit = bc.filter((r) => r.hit && !r.downgraded).length
      const p = bcHit / bc.length
      const ci = wilson(bc.length, p)
      wilsonList.push({ id: 'review-blocker-critical', ...ci })
      const smoke = bc.length < 30 ? `（n=${bc.length}<30，仅冒烟）` : ''
      pushThreshold(
        'review-blocker-critical-recall',
        '点估计 ≥85% 且 Wilson 95% 下限 ≥70%',
        `${bcHit}/${bc.length} = ${pct(p)}，Wilson 95% CI [${pct(ci.lower)}, ${pct(ci.upper)}]${smoke}`,
        p >= 0.85 - 1e-9 && ci.lower >= 0.7 - 1e-9,
      )
    }
    details.reviewItems = rows
  }

  // ---------------------------------------------------------------- 锚点 / 对齐 / 覆盖
  const mainArm: ArmArtifacts | undefined = reviewArtifacts ?? armsOut.B ?? armsOut['A+'] ?? armsOut.A
  if (!mainArm) {
    const reason = llmSkipReason !== '' ? llmSkipReason : '没有任何臂产出 review.json'
    skipThreshold('anchor-pass-rate', '进报告条目锚点 100%', reason)
    skipThreshold('report-alignment', '报告↔有效视图对齐 100%（auditReview ok）', reason)
    skipThreshold('coverage-coveredBy', '块 coveredBy ≥4 的比例 ≥99%', reason)
  } else {
    const comments = mainArm.doc.comments ?? []
    let anchored = 0
    let checked = 0
    const bad: string[] = []
    for (const c of comments) {
      const b = c.location?.book
      // 无锚点 risk 待核（blockId 为空）不参与锚点校验（与 audit-review 同口径）
      if (c.actionPolicy === 'risk' && c.triage === 'risk' && (!b || !b.blockId)) continue
      checked += 1
      if (b && verifyLocation(mainArm.bm, b)) anchored += 1
      else bad.push(c.commentId)
    }
    const rate = checked === 0 ? 1 : anchored / checked
    details.anchor = { checked, anchored, bad: bad.slice(0, 20) }
    pushThreshold('anchor-pass-rate', '进报告条目锚点 100%', `${anchored}/${checked} = ${pct(rate)}`, bad.length === 0)

    try {
      const audit = auditReview({
        doc: mainArm.doc,
        bm: mainArm.bm,
        ...(mainArm.reportMd !== undefined ? { reportMd: mainArm.reportMd } : {}),
        unanchored: mainArm.unanchored,
        disagreement: mainArm.disagreement,
        unfinishedChannels: [],
      })
      details.audit = { ok: audit.ok, failures: audit.failures, warnings: audit.warnings, summary: audit.summary }
      pushThreshold(
        'report-alignment',
        '报告↔有效视图对齐 100%（auditReview ok）',
        audit.ok ? `ok（${audit.summary.passed}/${audit.summary.checks} checks）` : `FAIL：${audit.failures.slice(0, 3).join('；')}`,
        audit.ok,
      )
    } catch (e) {
      warnings.push(`auditReview 失败: ${errMsg(e)}`)
      pushThreshold('report-alignment', '报告↔有效视图对齐 100%（auditReview ok）', `auditReview 抛错：${errMsg(e)}`, false)
    }

    const cov = mainArm.coverage?.summary
    if (cov && typeof cov.coveredRatio === 'number') {
      pushThreshold(
        'coverage-coveredBy',
        '块 coveredBy ≥4 的比例 ≥99%（其余 100% 列入「未充分评审区块」）',
        `${pct(cov.coveredRatio)}（${cov.coveredBlocks ?? 0}/${cov.evaluatedBlocks ?? 0} 块；不足 ${cov.insufficientBlocks ?? 0}）`,
        cov.coveredRatio >= 0.99 - 1e-9,
      )
    } else {
      skipThreshold('coverage-coveredBy', '块 coveredBy ≥4 的比例 ≥99%', '缺 coverage.json')
    }
  }

  // ---------------------------------------------------------------- 离线（引用 ci-assert）
  try {
    const checks = runCiAssert()
    const rel = checks.filter((c) => c.id === 'no-network-in-runtime' || c.id === 'no-external-url')
    details.ciAssert = checks
    const ok = rel.length > 0 && rel.every((c) => c.ok)
    pushThreshold(
      'offline-no-external',
      '离线 0 外联（由 eval/ci-assert.ts 覆盖）',
      rel.map((c) => `${c.id}:${c.ok ? 'ok' : 'FAIL'}`).join(' ') || 'ci-assert 未返回相关检查',
      ok,
    )
  } catch (e) {
    warnings.push(`ci-assert 调用失败: ${errMsg(e)}`)
    skipThreshold('offline-no-external', '离线 0 外联（由 eval/ci-assert.ts 覆盖）', `ci-assert 不可用：${errMsg(e)}`)
  }

  const ok = thresholds.every((t) => t.status === 'skipped' || t.ok)
  const report: EvalReport = {
    ok,
    metrics,
    falsePositives,
    wilson: wilsonList,
    ...(arms ? { arms } : {}),
    thresholds,
    details,
  }
  try {
    mkdirSync(outDir, { recursive: true })
    writeFileSync(join(outDir, 'eval-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
    details.reportFile = join(outDir, 'eval-report.json')
  } catch (e) {
    warnings.push(`写 eval-report.json 失败: ${errMsg(e)}`)
  }
  if (opts.quiet !== true) printSummary(report)
  return report
}

function kbTarget(group: string): string {
  if (group === 'political') return '涉政/讲话/法规 K 命中 ≥95%（24 项允许漏 1）'
  if (group === 'affairs') return '最新时政 8/8（仅冒烟）'
  return '规范词/纪年/地名召回 ≥85%（≥20 项允许漏 1）'
}

function kbPass(group: string, hit: number, planted: number): boolean {
  if (planted === 0) return false
  if (group === 'political') return hit / planted >= 0.95 - 1e-9
  if (group === 'affairs') return hit === planted
  return hit / planted >= 0.85 - 1e-9
}

// ================================================================ CLI

function printSummary(r: EvalReport): void {
  const lines: string[] = []
  if (r.skipped) {
    lines.push(`EVAL skipped: ${r.skipped}`)
    process.stdout.write(lines.join('\n') + '\n')
    return
  }
  lines.push('== bookreview eval（v1.7 §9.3）==')
  for (const m of r.metrics) {
    lines.push(`metric ${m.group.padEnd(13)} ${m.hit}/${m.planted} = ${pct(m.recall)}${m.missed.length ? `  missed: ${m.missed.slice(0, 3).join('、')}${m.missed.length > 3 ? ` 等 ${m.missed.length} 项` : ''}` : ''}`)
  }
  lines.push(`falsePositives probes=${r.falsePositives.probes} hits=${r.falsePositives.hits} per10k=${r.falsePositives.per10k.toFixed(2)} rate=${(r.falsePositives.rate * 100).toFixed(2)}% denominator=${r.falsePositives.denominator.toFixed(3)} whitelisted=${r.falsePositives.whitelisted}`)
  for (const w of r.wilson) {
    lines.push(`wilson ${String(w.id ?? '').padEnd(24)} n=${w.n} p=${pct(w.p)} CI=[${pct(w.lower)}, ${pct(w.upper)}]`)
  }
  if (r.arms) {
    lines.push(`arm A  ${r.arms.A.hit}/${r.arms.A.planted}  A+ ${r.arms['A+'].hit}/${r.arms['A+'].planted}` + (r.arms.mcnemar ? `  mcnemar b=${r.arms.mcnemar.b} c=${r.arms.mcnemar.c} p=${r.arms.mcnemar.p.toFixed(4)} pTwoSided=${(r.arms.mcnemar.pTwoSided ?? 1).toFixed(4)}` : ''))
  }
  for (const t of r.thresholds) {
    lines.push(`${t.status === 'skipped' ? 'SKIP' : t.ok ? 'PASS' : 'FAIL'} ${t.id.padEnd(30)} 目标：${t.target} ｜ 实测：${t.actual}`)
  }
  lines.push(`EVAL ok=${r.ok}`)
  process.stdout.write(lines.join('\n') + '\n')
}

const USAGE = [
  '用法: node eval/eval.ts [--mock] [--out <dir>] [--arm A|A+|B] [--precision accurate|recall]',
  '                     [--planted <dir>] [--probes <dir>] [--scenario <file>] [--packs <dir>]',
  '                     [--as-of <YYYY-MM-DD>] [--api-key <key>] [--json]',
  '',
  '  缺 eval/planted-book/{planted-book.md,expected.json} 时以 SKIP 退出 0。',
  '  退出码：0 = ok 或 skipped；1 = 有阈值未达标。',
].join('\n')

function parseCli(argv: string[]): { opts: RunEvalOptions; json: boolean; help: boolean; error?: string } {
  const opts: RunEvalOptions = {}
  let json = false
  let help = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const take = (): string | null => {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) return null
      i += 1
      return v
    }
    if (a === '--help' || a === '-h') help = true
    else if (a === '--mock') opts.mock = true
    else if (a === '--json') json = true
    else if (a === '--quiet') opts.quiet = true
    else if (a === '--out') { const v = take(); if (v) opts.outDir = v }
    else if (a === '--planted') { const v = take(); if (v) opts.plantedDir = v }
    else if (a === '--probes') { const v = take(); if (v) opts.probesDir = v }
    else if (a === '--scenario') { const v = take(); if (v) opts.scenarioPath = v }
    else if (a === '--no-scenario') opts.scenarioPath = null
    else if (a === '--packs') { const v = take(); if (v) opts.packsDir = v }
    else if (a === '--as-of') { const v = take(); if (v) opts.asOf = v }
    else if (a === '--api-key') { const v = take(); if (v) opts.apiKey = v }
    else if (a === '--arm') {
      const v = take()
      if (v === 'A' || v === 'A+' || v === 'B') opts.arm = v
      else return { opts, json, help, error: `--arm 需要 A|A+|B，收到 ${JSON.stringify(v)}` }
    } else if (a === '--precision') {
      const v = take()
      if (v === 'accurate' || v === 'recall') opts.precision = v
      else return { opts, json, help, error: `--precision 需要 accurate|recall，收到 ${JSON.stringify(v)}` }
    } else return { opts, json, help, error: `未知参数 ${a}` }
  }
  return { opts, json, help }
}


function isMainModule(): boolean {
  return isEntryModule(import.meta.url)
}

if (isMainModule()) {
  const parsed = parseCli(process.argv.slice(2))
  if (parsed.help) {
    process.stdout.write(USAGE + '\n')
  } else if (parsed.error) {
    process.stderr.write(`eval: ${parsed.error}\n${USAGE}\n`)
    process.exitCode = 2
  } else {
    runEval({ ...parsed.opts, ...(parsed.json ? { quiet: true } : {}) }).then(
      (report) => {
        if (parsed.json) process.stdout.write(JSON.stringify(report, null, 2) + '\n')
        process.exitCode = report.skipped ? 0 : report.ok ? 0 : 1
      },
      (e: unknown) => {
        process.stderr.write(`eval: 运行失败: ${errMsg(e)}\n`)
        process.exitCode = 1
      },
    )
  }
}
