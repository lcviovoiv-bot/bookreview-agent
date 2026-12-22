#!/usr/bin/env node
/**
 * eval/latechapter.ts —— Phase 1 验收①：S6 后半段跨章矛盾检出 ≥85%（v2.0 §3.9 Phase 1）。
 *
 * 目的：验证「60k 硬截断拆除 + S6 微摘要 100% 章节覆盖」之后，全书通道对**只出现在后半段章节**
 * 的跨章矛盾不再有盲区（改造前：前 60,000 字盲截 → 后半段章节根本不进 prompt，检出接近 0%）。
 *
 * 夹具（确定性生成，落在 eval/planted-book/ 下，**不改既有 expected.json 的 168 项**）：
 *   late-probes.md            8 章样书；前半段（ch01–ch04）≥60,000 字填充 + 基准事实；
 *                             后半段（ch05–ch08）每章首块内含 4 条与 ch01 冲突的数值陈述 = 16 条探针
 *   late-probes.expected.json 探针清单（quote / 期望所在章 / 是否后半段）
 *   late-probes.scenario.json mock-dsapi 场景：16 条候选（task = CHANNEL）
 *
 * 检出口径（确定性，不依赖真实模型）：
 *   跑真实 `runReview(arm B)` → 读 `<out>/global/C*.json` 的 S6 通道候选；
 *   候选 `quote` 与探针 quote 逐字相同且 `blockId` 落在后半段章节 → hit。
 *   探针 quote 必须原样出现在 S6 prompt 里 mock 才会回候选，因此「检出」=「后半段章节确实进了 S6 通道输入」。
 *
 * 对照口径（改造前）：统计探针所在块的 `bookStart` 是否 > 60,000 字；是则旧 60k 前部盲截必然漏检。
 *   夹具刻意让全部后半段章节起于 60,000 字之后，故「改造前」= 0/16（确定性，非实测）。
 *
 * 门槛：点估计 ≥85%，并同时披露 Wilson 95% 下限（n 较小时下限必然偏低，仅作披露不作门槛，
 *   与 eval.ts「点估计 + Wilson 下限」双门槛的区别在此写明，避免口径混淆）。
 *
 * 用法：node eval/latechapter.ts [--json] [--regen] [--out <dir>]
 * 退出码：0 = 达标；1 = 未达标；2 = 参数错误。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 与仓内相对导入（带 .ts）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { BookMap, ModelCandidate } from '../src/contracts.ts'
import { parseDocument } from '../src/doc/index.ts'
import { buildBookmap } from '../src/structure/bookmap.ts'
import { runReview } from '../src/agents/run-review.ts'
import { startMockDsapi } from '../tools/mock-dsapi.ts'
import { errMsg } from '../src/util/errors.ts'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const PLANTED_DIR = join(ROOT, 'eval', 'planted-book')
const BOOK = join(PLANTED_DIR, 'late-probes.md')
const EXPECTED = join(PLANTED_DIR, 'late-probes.expected.json')
const SCENARIO = join(PLANTED_DIR, 'late-probes.scenario.json')

/** Phase 1 验收门槛：S6 后半段跨章矛盾检出 ≥85%。 */
export const LATE_CHAPTER_RECALL_MIN = 0.85
/** 旧版 S6 前部盲截阈值（对照口径）。 */
export const LEGACY_TRUNCATION_CHARS = 60_000

export interface LateProbe {
  id: string
  chapterId: string
  /** 是否位于后半段章节（ch05–ch08） */
  late: boolean
  quote: string
  /** 与之冲突的基准事实（ch01） */
  baseFact: string
}

export interface LateProbeExpected {
  schema: 'bookreview/eval-late-probes/1'
  note: string
  baseFacts: string[]
  probes: LateProbe[]
}

export interface LateChapterReport {
  ok: boolean
  probes: number
  hit: number
  recall: number
  wilson: { n: number; p: number; lower: number; upper: number }
  /** 探针所在块全部起于 60,000 字之后 → 旧前部盲截必然 0 检出 */
  legacyTruncationWouldMiss: number
  lateChapterStartOffsets: Record<string, number>
  byChapter: Record<string, { planted: number; hit: number }>
  missed: string[]
  channelCandidates: number
  /** 诊断项：大上下文直读全书模式（maxBookChars>0）下的检出率；不作门槛 */
  fullReadDiagnostic: { hit: number; probes: number; recall: number } | null
  /** 主门槛模式下 S6 prompt 是否真的带上了后半段正文（FTS 精准调块 / 章首微摘要取正文） */
  lateBodyInS6Prompt: boolean
  thresholds: { id: string; target: string; actual: string; ok: boolean }[]
  warnings: string[]
}

// ================================================================ 夹具生成

const BASE_FACTS = [
  '本次普查共登记地方文献128000件。',
  '普查范围覆盖半径约10km的行政区域。',
  '整理流程共分三个阶段。',
  '项目组共有成员48人。',
]

/** 后半段每章 4 条与 ch01 基准事实冲突的陈述（每条 ≤24 字，保证 4 条都落在章首块前 120 字内）。 */
const LATE_CLAIMS: readonly { chapterId: string; claims: string[] }[] = [
  { chapterId: 'ch05', claims: ['本章称普查共登记地方文献96000件。', '本章称普查范围覆盖半径约25km的行政区域。', '本章称整理流程共分五个阶段。', '本章称项目组共有成员63人。'] },
  { chapterId: 'ch06', claims: ['本章称普查共登记地方文献64000件。', '本章称普查范围覆盖半径约40km的行政区域。', '本章称整理流程共分两个阶段。', '本章称项目组共有成员29人。'] },
  { chapterId: 'ch07', claims: ['本章称普查共登记地方文献32000件。', '本章称普查范围覆盖半径约5km的行政区域。', '本章称整理流程共分七个阶段。', '本章称项目组共有成员81人。'] },
  { chapterId: 'ch08', claims: ['本章称普查共登记地方文献16000件。', '本章称普查范围覆盖半径约80km的行政区域。', '本章称整理流程共分九个阶段。', '本章称项目组共有成员12人。'] },
]

/** 前半段填充段（确定性；每段 ~200 字；需要 ≥60,000 字才能把后半段推到 60k 之后）。 */
function filler(i: number): string {
  return `地方文献整理的第 ${i + 1} 条工作记录：普查阶段逐件核对文献的题名、责任者、出版地、出版者与出版年，并对复本、丛书本与单行本之间的关系作出说明。著录的准确性直接决定后续检索与引用的可靠性，因此这一阶段通常要求双人复核，并在工作底稿中保留核对痕迹，登记批次为 F-${String(i + 1).padStart(5, '0')}。`
}

export function generateLateProbeFixtures(dir: string = PLANTED_DIR): LateProbeExpected {
  mkdirSync(dir, { recursive: true })
  const lines: string[] = []
  lines.push('# 第一章 绪论与基准事实')
  lines.push('')
  lines.push(BASE_FACTS.join(''))
  lines.push('')
  for (let i = 0; i < 400; i++) {
    lines.push(filler(i))
    lines.push('')
  }
  for (const ch of ['第二章', '第三章', '第四章']) {
    lines.push(`# ${ch} 整理流程通论`)
    lines.push('')
    for (let i = 0; i < 60; i++) {
      lines.push(filler(1000 + i))
      lines.push('')
    }
  }
  const probes: LateProbe[] = []
  const chapterTitles: Record<string, string> = { ch05: '第五章', ch06: '第六章', ch07: '第七章', ch08: '第八章' }
  for (const { chapterId, claims } of LATE_CLAIMS) {
    lines.push(`# ${chapterTitles[chapterId]!} 后半段跨章陈述`)
    lines.push('')
    // 章首块：4 条冲突陈述连写（合计 < 120 字），保证整段进入 S6 章首微摘要
    lines.push(claims.join(''))
    lines.push('')
    for (let i = 0; i < 40; i++) {
      lines.push(filler(5000 + i))
      lines.push('')
    }
    claims.forEach((quote, k) => {
      probes.push({
        id: `late-${chapterId}-${k + 1}`,
        chapterId,
        late: true,
        quote,
        baseFact: BASE_FACTS[k]!,
      })
    })
  }
  writeFileSync(join(dir, 'late-probes.md'), lines.join('\n'), 'utf8')

  const expected: LateProbeExpected = {
    schema: 'bookreview/eval-late-probes/1',
    note: 'Phase 1 验收①：只出现在后半段章节（ch05–ch08）的跨章矛盾探针；ch01 给出基准事实。',
    baseFacts: BASE_FACTS,
    probes,
  }
  writeFileSync(join(dir, 'late-probes.expected.json'), JSON.stringify(expected, null, 2) + '\n', 'utf8')

  const scenario = {
    schema: 'bookreview/mock-scenario/1',
    meta: { note: 'late-probes：S6 通道回放（quote 必须逐字出现在通道 prompt 里才会被返回）' },
    candidates: probes.map((p) => ({
      quote: p.quote,
      task: 'CHANNEL',
      summary: `与第一章基准事实冲突：${p.baseFact}`,
      bodyMarkdown: `本章陈述与第一章「${p.baseFact}」不一致，请核对。`,
      category: 'consistency',
      suggestedTriage: 'suspected',
      suggestedSeverity: 'MAJOR',
      confidence: 0.9,
      evidence: [{ claim: '另一处原文', support: p.baseFact }],
    })),
    claimSuspects: [],
    answers: {},
  }
  writeFileSync(join(dir, 'late-probes.scenario.json'), JSON.stringify(scenario, null, 2) + '\n', 'utf8')
  return expected
}

// ================================================================ 统计

function wilson(n: number, p: number): { n: number; p: number; lower: number; upper: number } {
  if (n <= 0) return { n: 0, p: 0, lower: 0, upper: 1 }
  const z = 1.959963984540054
  const z2 = z * z
  const denom = 1 + z2 / n
  const center = (p + z2 / (2 * n)) / denom
  const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom
  return { n, p, lower: Math.max(0, center - half), upper: Math.min(1, center + half) }
}

function pct(x: number): string {
  return `${(x * 100).toFixed(1)}%`
}

// ================================================================ 评测

export interface RunLateChapterOptions {
  outDir?: string
  regen?: boolean
  asOf?: string
  packsDir?: string
}

export async function runLateChapter(opts: RunLateChapterOptions = {}): Promise<LateChapterReport> {
  const outDir = resolve(opts.outDir ?? join(ROOT, 'out', 'eval-late'))
  const asOf = typeof opts.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.asOf) ? opts.asOf : '2026-01-20'
  const packsDir = resolve(opts.packsDir ?? join(ROOT, 'packs'))
  const warnings: string[] = []

  if (opts.regen === true || !existsSync(BOOK) || !existsSync(EXPECTED) || !existsSync(SCENARIO)) {
    generateLateProbeFixtures()
  }
  const expected = JSON.parse(readFileSync(EXPECTED, 'utf8')) as LateProbeExpected

  const bm: BookMap = buildBookmap(await parseDocument(BOOK), { bookId: 'late-probes' })

  // 探针所在块的 bookStart：用于「旧 60k 前部盲截必然漏检」的对照口径
  const lateChapterStartOffsets: Record<string, number> = {}
  for (const ch of bm.chapters ?? []) {
    if (!/^ch0[5-8]$/.test(ch.chapterId)) continue
    const firstId = (ch.blockIds ?? [])[0]
    const blk = (bm.blocks ?? []).find((b) => b.blockId === firstId)
    if (blk) lateChapterStartOffsets[ch.chapterId] = blk.bookStart ?? 0
  }
  const legacyTruncationWouldMiss = Object.values(lateChapterStartOffsets).filter((o) => o > LEGACY_TRUNCATION_CHARS).length

  // 跑真实 runReview（arm B），S6 通道走 mock 回放。
  // 主门槛 = **生产默认模式**（maxBookChars 不传 → 微摘要模式）；诊断项 = 大上下文直读全书。
  const readChannelCandidates = (dir: string): ModelCandidate[] => {
    const out: ModelCandidate[] = []
    const gdir = join(dir, 'global')
    if (!existsSync(gdir)) {
      warnings.push(`缺 S6 通道产物目录：${gdir}`)
      return out
    }
    for (const f of readdirSync(gdir).filter((n) => /^C\d\.json$/.test(n)).sort()) {
      try {
        const j = JSON.parse(readFileSync(join(gdir, f), 'utf8')) as { candidates?: ModelCandidate[] }
        if (Array.isArray(j.candidates)) out.push(...j.candidates)
      } catch (e) {
        warnings.push(`${f} 读取失败: ${errMsg(e)}`)
      }
    }
    return out
  }

  const runOnce = async (dir: string, maxBookChars: number | undefined): Promise<ModelCandidate[]> => {
    const mock = await startMockDsapi({ port: 0, scenarioPath: SCENARIO, quiet: true })
    try {
      await runReview({
        docPath: BOOK,
        outDir: dir,
        baseUrl: mock.baseUrl,
        model: 'mock',
        asOf,
        arm: 'B',
        packsDir,
        bookId: 'late-probes',
        ...(maxBookChars !== undefined ? { maxBookChars } : {}),
      })
    } catch (e) {
      warnings.push(`runReview(maxBookChars=${String(maxBookChars)}) 失败: ${errMsg(e)}`)
    } finally {
      await mock.close()
    }
    return readChannelCandidates(dir)
  }

  const countHits = (cands: readonly ModelCandidate[]): number =>
    expected.probes.filter((p) =>
      cands.some((c) => c.quote === p.quote && typeof c.blockId === 'string' && c.blockId.startsWith(`${p.chapterId}.`)),
    ).length

  // 主门槛：生产默认模式
  const channelCandidates = await runOnce(outDir, undefined)
  // 诊断项：大上下文直读（maxBookChars 足够大，绕过微摘要）
  const fullDir = `${outDir}-fullread`
  const fullCands = await runOnce(fullDir, 1_000_000)
  const fullHit = countHits(fullCands)

  // S6 prompt 是否真的带上了后半段正文：探测默认模式通道 prompt 的原样回放候选里
  // 是否出现了**只存在于后半段正文**的 quote。mock 只在 quote 逐字出现在 prompt 时才回候选，
  // 因此「默认模式有候选命中」⇔「后半段正文确实进了 S6 prompt」。
  const lateBodyInS6Prompt = countHits(channelCandidates) > 0

  const byChapter: Record<string, { planted: number; hit: number }> = {}
  const missed: string[] = []
  let hit = 0
  for (const p of expected.probes) {
    const row = (byChapter[p.chapterId] ??= { planted: 0, hit: 0 })
    row.planted += 1
    const found = channelCandidates.some((c) => c.quote === p.quote && typeof c.blockId === 'string' && c.blockId.startsWith(`${p.chapterId}.`))
    if (found) {
      hit += 1
      row.hit += 1
    } else {
      missed.push(`${p.id}「${p.quote}」`)
    }
  }

  const n = expected.probes.length
  const recall = n === 0 ? 0 : hit / n
  const ci = wilson(n, recall)

  const thresholds = [
    {
      id: 's6-late-chapter-crosschapter-recall',
      target: `S6 后半段跨章矛盾检出 ≥${(LATE_CHAPTER_RECALL_MIN * 100).toFixed(0)}%（点估计；Wilson 下限仅披露）`,
      actual: `${hit}/${n} = ${pct(recall)}，Wilson 95% CI [${pct(ci.lower)}, ${pct(ci.upper)}]`,
      ok: recall >= LATE_CHAPTER_RECALL_MIN - 1e-9,
    },
    {
      id: 's6-late-chapter-probes-located',
      target: '全部探针都锚定在后半段章节（ch05–ch08）',
      actual: `${Object.keys(lateChapterStartOffsets).length} 个后半段章节，起始全书偏移 ${Object.entries(lateChapterStartOffsets).map(([k, v]) => `${k}@${v}`).join(' ')}`,
      ok: Object.keys(lateChapterStartOffsets).length === 4,
    },
    {
      id: 's6-late-chapter-body-in-prompt',
      target: '默认模式下后半段正文确实进入 S6 通道输入（微摘要取正文块 / FTS 精准调块已接线）',
      actual: lateBodyInS6Prompt ? '是（默认模式通道回放出后半段候选）' : '否：默认模式 S6 prompt 不含后半段正文 → 仍有盲区',
      ok: lateBodyInS6Prompt,
    },
    {
      id: 's6-late-chapter-fullread-diagnostic',
      target: '诊断项（不作门槛）：大上下文直读全书模式下的检出率，用于区分「截断盲区」与「通道本身失效」',
      actual: `${fullHit}/${n} = ${pct(n === 0 ? 0 : fullHit / n)}`,
      ok: true,
    },
    {
      id: 's6-late-chapter-legacy-blind',
      target: `对照：全部后半段章节都起于 ${LEGACY_TRUNCATION_CHARS} 字之后（旧 60k 前部盲截必然全漏）`,
      actual: `${legacyTruncationWouldMiss}/4 个后半段章节在 ${LEGACY_TRUNCATION_CHARS} 字之后`,
      ok: legacyTruncationWouldMiss === 4,
    },
  ]

  return {
    ok: thresholds.every((t) => t.ok),
    probes: n,
    hit,
    recall,
    wilson: ci,
    legacyTruncationWouldMiss,
    lateChapterStartOffsets,
    byChapter,
    missed,
    channelCandidates: channelCandidates.length,
    fullReadDiagnostic: { hit: fullHit, probes: n, recall: n === 0 ? 0 : fullHit / n },
    lateBodyInS6Prompt,
    thresholds,
    warnings,
  }
}

// ================================================================ CLI

function printReport(r: LateChapterReport): void {
  const lines: string[] = []
  lines.push('== Phase 1 验收①：S6 后半段跨章矛盾检出（v2.0 §3.9）==')
  lines.push(`探针 ${r.hit}/${r.probes} = ${pct(r.recall)}；S6 通道候选 ${r.channelCandidates} 条`)
  for (const t of r.thresholds) lines.push(`${t.ok ? 'PASS' : 'FAIL'} ${t.id.padEnd(38)} 目标：${t.target} ｜ 实测：${t.actual}`)
  for (const m of r.missed.slice(0, 10)) lines.push(`  漏检：${m}`)
  for (const w of r.warnings.slice(0, 10)) lines.push(`  warn: ${w}`)
  lines.push(`LATECHAPTER ok=${r.ok}`)
  process.stdout.write(lines.join('\n') + '\n')
}

const USAGE = '用法: node eval/latechapter.ts [--json] [--regen] [--out <dir>] [--as-of <YYYY-MM-DD>] [--packs <dir>]'

const ENTRY = fileURLToPath(import.meta.url)
if (process.argv[1] && resolve(process.argv[1]) === ENTRY) {
  const argv = process.argv.slice(2)
  let json = false
  let regen = false
  const opts: RunLateChapterOptions = {}
  let bad = ''
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const take = (): string | null => {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) return null
      i += 1
      return v
    }
    if (a === '--help' || a === '-h') { process.stdout.write(USAGE + '\n'); process.exit(0) }
    else if (a === '--json') json = true
    else if (a === '--regen') regen = true
    else if (a === '--out') { const v = take(); if (v) opts.outDir = v }
    else if (a === '--as-of') { const v = take(); if (v) opts.asOf = v }
    else if (a === '--packs') { const v = take(); if (v) opts.packsDir = v }
    else bad = `未知参数 ${a}`
  }
  if (bad !== '') {
    process.stderr.write(`latechapter: ${bad}\n${USAGE}\n`)
    process.exitCode = 2
  } else {
    runLateChapter({ ...opts, regen }).then(
      (r) => {
        if (json) process.stdout.write(JSON.stringify(r, null, 2) + '\n')
        else printReport(r)
        process.exitCode = r.ok ? 0 : 1
      },
      (e: unknown) => {
        process.stderr.write(`latechapter: 运行失败: ${errMsg(e)}\n`)
        process.exitCode = 1
      },
    )
  }
}
