/**
 * tests/eval-adversarial.test.ts —— Tier-1 对抗误报陷阱集 + Phase 1 两项验收评测的自测。
 *
 * 覆盖：
 *   · eval/adversarial.ts：12 类齐全、语料 ≥5 万字、误报 ≤0.8 条/万字、K 层参与、确定性生成
 *   · eval/latechapter.ts：夹具确定性、后半段章节起于 60k 之后、探针全部锚定在后半段
 *   · eval/perf.ts：代理指标口径（轮次 / 重复 Prefill 字节）与包壳 LLM 不改变调用语义
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:test + node:assert。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { before, test } from 'node:test'
import { fileURLToPath } from 'node:url'

import { buildMockPacks } from '../tools/build-mock-packs.ts'

import {
  ADVERSARIAL_FP_PER_10K_MAX,
  ADVERSARIAL_MIN_CHARS,
  CATEGORIES,
  generateAdversarialFixtures,
  runAdversarial,
} from '../eval/adversarial.ts'
import {
  LEGACY_TRUNCATION_CHARS,
  generateLateProbeFixtures,
  runLateChapter,
} from '../eval/latechapter.ts'
import { PERF_REDUCTION_MIN, instrumentLlm, reusablePrefixBytes } from '../eval/perf.ts'
import { findPoisonSamples } from '../tools/make-eval-fixtures.ts'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

// packs/ 是 gitignored 运行时产物；新检出/部署环境缺 trust.json 时先幂等生成开发期小样包，
// 保证 Tier-1 的 K 层参与校验不依赖手工预置步骤（与 eval/gate.ts 的构建顺序一致）。
before(async () => {
  if (!existsSync(join(ROOT, 'packs', 'trust.json'))) await buildMockPacks(join(ROOT, 'packs'))
})

test('Tier-1：12 类高误报语料齐全且每类都有语料', () => {
  assert.equal(CATEGORIES.length, 12)
  const names = CATEGORIES.map((c) => c.nameZh)
  for (const need of ['嵌套引号', '西文缩写', '统计记号', '古籍异体引文', '双字人名接动词', '英文缩写', '小数', '网址', '年份', '电话号码', '版本号', '罗马数字章节号']) {
    assert.ok(names.some((n) => n.includes(need)), `缺类别：${need}`)
  }
})

test('Tier-1：语料生成确定性（两次生成逐字节相同）', () => {
  const a = mkdtempSync(join(tmpdir(), 'br-adv-a-'))
  const b = mkdtempSync(join(tmpdir(), 'br-adv-b-'))
  try {
    const ma = generateAdversarialFixtures(a)
    const mb = generateAdversarialFixtures(b)
    assert.deepEqual(ma, mb)
    for (const c of ma.categories) {
      assert.equal(readFileSync(join(a, c.file), 'utf8'), readFileSync(join(b, c.file), 'utf8'))
    }
  } finally {
    rmSync(a, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
    rmSync(b, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('Tier-1：机械 + K 误报 ≤0.8 条/万字（硬门槛）', async () => {
  const r = await runAdversarial({})
  assert.equal(r.categories, 12, `类别数 ${r.categories} ≠ 12`)
  assert.ok(r.chars >= ADVERSARIAL_MIN_CHARS, `语料字数 ${r.chars} < ${ADVERSARIAL_MIN_CHARS}`)
  assert.ok(r.per10k <= ADVERSARIAL_FP_PER_10K_MAX, `误报 ${r.per10k.toFixed(3)} 条/万字 > ${ADVERSARIAL_FP_PER_10K_MAX}：${JSON.stringify(r.byRule)}`)
  assert.ok(r.thresholds.every((t) => t.ok), JSON.stringify(r.thresholds, null, 2))
  assert.equal(r.ok, true)
})

test('Tier-1：K 层真实参与（packs 已装载），且未锚定的全书级 risk 单列不计入', async () => {
  const r = await runAdversarial({})
  const k = r.thresholds.find((t) => t.id === 'tier1-k-layer-ran')
  assert.ok(k?.ok, 'K 层未参与评测')
  assert.ok(r.byLayer.kb + r.byLayer.kbRisk + r.unanchoredRisk >= 0)
  // 未锚定 risk 不得混进条/万字的分子
  assert.equal(r.hits, r.byLayer.mechanical + r.byLayer.kb + r.byLayer.kbRisk)
})

test('Tier-0 回归：expected.json 无 wrong===right 毒样本', () => {
  const expected = JSON.parse(readFileSync(join(ROOT, 'eval', 'planted-book', 'expected.json'), 'utf8')) as unknown[]
  const poison = findPoisonSamples(expected as Parameters<typeof findPoisonSamples>[0])
  assert.deepEqual(poison.map((p) => p.id), [])
})

test('Phase 1①：后半段探针夹具确定性，且全部起于 60k 之后（旧前部盲截必然全漏）', async () => {
  const before = readFileSync(join(ROOT, 'eval', 'planted-book', 'late-probes.md'), 'utf8')
  generateLateProbeFixtures()
  const after = readFileSync(join(ROOT, 'eval', 'planted-book', 'late-probes.md'), 'utf8')
  assert.equal(before, after, '夹具生成不确定')
  const r = await runLateChapter({ outDir: mkdtempSync(join(tmpdir(), 'br-late-')) })
  assert.equal(r.probes, 16)
  assert.equal(r.legacyTruncationWouldMiss, 4, `后半段章节起点：${JSON.stringify(r.lateChapterStartOffsets)}`)
  for (const off of Object.values(r.lateChapterStartOffsets)) assert.ok(off > LEGACY_TRUNCATION_CHARS)
  assert.ok(r.thresholds.find((t) => t.id === 's6-late-chapter-probes-located')?.ok)
  assert.ok(r.thresholds.find((t) => t.id === 's6-late-chapter-legacy-blind')?.ok)
})

test('Phase 1②：代理指标口径自洽（轮次 ≤ 调用数；重复 Prefill ≤ 总量）', async () => {
  const { state, llm } = instrumentLlm({
    stats: { calls: 0, retries: 0, reruns: 0, failed: 0 },
    chatJson: async () => ({ value: {}, result: { content: '{}', calls: 1, continued: 0 } }),
    chat: async () => ({ content: '{}', calls: 1, continued: 0 }),
    chatJsonForRole: async () => ({ value: {}, result: { content: '{}', calls: 1, continued: 0 } }),
  } as never)
  // 3 个并发 = 1 轮；串行 1 个 = 1 轮
  await Promise.all([
    llm.chatJson([{ role: 'user', content: 'A' }]),
    llm.chatJson([{ role: 'user', content: 'A' }]),
    llm.chatJson([{ role: 'user', content: 'B' }]),
  ])
  await llm.chatJson([{ role: 'user', content: 'C' }])
  assert.equal(state.calls, 4)
  assert.equal(state.rounds, 2)
  assert.equal(state.maxInflight, 3)

  const prompts = ['TASK: X\nAAA', 'TASK: X\nAAB', 'TASK: X\nAAA']
  const reuse = reusablePrefixBytes(prompts)
  // 第 2 个与第 1 个公共前缀 10（'TASK: X\nAA'）；第 3 个与第 1 个公共前缀 11（整串）
  assert.equal(reuse, 21)
  const total = prompts.reduce((n, p) => n + p.length, 0)
  assert.ok(reuse <= total)
  assert.ok(PERF_REDUCTION_MIN > 0 && PERF_REDUCTION_MIN <= 1)
})

test('Phase 1②：perf 报告结构（阈值 id 与门槛常量一致）', async () => {
  const { runPerf } = await import('../eval/perf.ts')
  const out = mkdtempSync(join(tmpdir(), 'br-perf-'))
  const r = await runPerf({ outDir: out, docPath: join(ROOT, 'eval', 'planted-book', 'planted-book.md') })
  rmSync(out, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  assert.ok(r.calls > 0, '一次调用都没有')
  assert.ok(r.rounds <= r.roundsBaseline, `轮次 ${r.rounds} > 基线 ${r.roundsBaseline}`)
  assert.ok(r.reusablePrefixBytes <= r.prefillBaselineBytes)
  assert.ok(r.thresholds.some((t) => t.id === 'perf-round-reduction'))
  assert.ok(existsSync(join(ROOT, 'eval', 'perf.ts')))
})
