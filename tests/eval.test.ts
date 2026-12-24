/**
 * tests/eval.test.ts —— eval/eval.ts 单测（B6-02）。
 *
 * 口径：**不依赖 eval/planted-book / eval/probes / eval/fixtures / packs 是否落盘**——
 * 全部用自造的小型植入数据（系统临时目录：planted-book.md + expected.json + probes + mock 场景 + 临时 K 包）。
 *
 * 覆盖：
 *   1. 统计工具：wilson(n,p) 手算核对；mcnemarExact(b=3,c=0) → p=0.125；mcnemarExact(b=6,c=0) → pTwoSided≈0.031。
 *   2. 缺 planted-book → skipped 且 ok:true（退出 0 口径）。
 *   3. 自造小数据（编校 4 + 长尾 2 + 审读 2 + kb 2）跑 runEval({mock:true, outDir})：
 *        · metrics 分组齐全、编校 4/4；
 *        · wilson 与手算一致；
 *        · probes 误报率 0；
 *        · 三臂 A/A+ 与 McNemar 字段结构；
 *        · thresholds 结构（id/target/actual/ok/status）。
 *   4. 编校漏检 → 对应 threshold ok:false、report.ok:false（不因 mock 放宽）。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'node:test'

import { mcnemarExact, runEval, wilson } from '../eval/eval.ts'
import type { EvalReport } from '../eval/eval.ts'
import { generateKeyPair, saveTrust } from '../src/pack/trust.ts'
import { installPack } from '../src/pack/load.ts'
import { buildPack } from '../src/tools/build-pack.ts'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

// ---------------------------------------------------------------- 统计工具

describe('eval 统计工具', () => {
  it('wilson(n,p) 与手算一致', () => {
    const z = 1.959963984540054
    for (const [n, hits] of [
      [40, 34],
      [40, 33],
      [16, 16],
      [4, 4],
      [60, 30],
    ] as const) {
      const p = hits / n
      const ci = wilson(n, p)
      const z2 = z * z
      const denom = 1 + z2 / n
      const center = (p + z2 / (2 * n)) / denom
      const half = (z * Math.sqrt((p * (1 - p)) / n + z2 / (4 * n * n))) / denom
      assert.equal(ci.n, n)
      assert.ok(Math.abs(ci.p - p) < 1e-12)
      assert.ok(Math.abs(ci.lower - Math.max(0, center - half)) < 1e-12)
      assert.ok(Math.abs(ci.upper - Math.min(1, center + half)) < 1e-12)
      assert.ok(ci.lower <= ci.p + 1e-12 && ci.p <= ci.upper + 1e-12)
    }
    // 方案 §9.3 给的两个锚点：34/40 下限 ≥70%；33/40 下限 <70%
    assert.ok(wilson(40, 34 / 40).lower >= 0.7)
    assert.ok(wilson(40, 33 / 40).lower < 0.7)
    // n=0 → [0,1]
    const empty = wilson(0, 0)
    assert.equal(empty.lower, 0)
    assert.equal(empty.upper, 1)
  })

  it('mcnemarExact：b=3,c=0 → p=0.125；b=6,c=0 → 双侧 p≈0.031', () => {
    const a = mcnemarExact(3, 0)
    assert.equal(a.b, 3)
    assert.equal(a.c, 0)
    assert.ok(Math.abs(a.p - 0.125) < 1e-12)
    assert.ok(Math.abs((a.pTwoSided ?? 0) - 0.25) < 1e-12)

    const b = mcnemarExact(6, 0)
    assert.ok(Math.abs(b.p - 0.015625) < 1e-12)
    assert.ok(Math.abs((b.pTwoSided ?? 0) - 0.03125) < 1e-12)
    assert.ok((b.pTwoSided ?? 1) < 0.05)

    // 对称：b/c 互换 p 不变
    assert.ok(Math.abs(mcnemarExact(0, 3).p - 0.125) < 1e-12)
    // b=c=0 → p=1
    assert.equal(mcnemarExact(0, 0).p, 1)
  })
})

// ---------------------------------------------------------------- 自造小数据

const PLANTED_MD = `# 第一章 导论

把地方文献的整理做为一项长期任务来抓。

全省共整理地方文献 128000 册。

研究表明,这一方法在多数情形下有效。

截至 2026.12.18，全省共整理地方文献。

# 第二章 考证

这部书稿的论述略显单簿，需要补充材料。

作者的脉博与时代同频，值得肯定。

# 第三章 其它

其它材料留待日后考订。
`

const EXPECTED = [
  { id: 'p1', group: 'proofreading', ruleId: 'R-TYPO-PAIR', quote: '把地方文献的整理做为一项长期任务来抓', wrong: '做为', right: '作为' },
  { id: 'p2', group: 'proofreading', ruleId: 'R-NUM-THOUSAND', quote: '全省共整理地方文献 128000 册', wrong: '128000', right: '128,000' },
  { id: 'p3', group: 'proofreading', ruleId: 'R-PUNCT-WIDTH', quote: '研究表明,这一方法在多数情形下有效', wrong: ',', right: '，' },
  { id: 'p4', group: 'proofreading', ruleId: 'R-DATE-FORMAT', quote: '截至 2026.12.18，全省共整理地方文献', wrong: '2026.12.18', right: '2026年12月18日' },
  { id: 'l1', group: 'longtail', ruleId: 'PROOF_BOOK:typo', quote: '这部书稿的论述略显单簿，需要补充材料', wrong: '单簿', right: '单薄', reason: '「簿」误作「薄」' },
  { id: 'l2', group: 'longtail', ruleId: 'PROOF_BOOK:typo', quote: '作者的脉博与时代同频，值得肯定', wrong: '脉博', right: '脉搏', reason: '「博」误作「搏」' },
  { id: 'r1', group: 'review', quote: '其它材料留待日后考订', suggestedSeverity: 'MAJOR', reason: '论证不足' },
  { id: 'r2', group: 'review', quote: '这部书稿的论述略显单簿，需要补充材料', suggestedSeverity: 'BLOCKER', reason: '关键论断缺证据' },
  { id: 'k1', group: 'norms', quote: '其它材料留待日后考订', wrong: '其它', expect: 'rule_k' },
  { id: 'k2', group: 'political', quote: '全书未见任何需要核对的人名', expect: 'none' },
]

const SCENARIO = {
  schema: 'bookreview/mock-scenario/1',
  candidates: [
    {
      task: 'PROOF',
      quote: '这部书稿的论述略显单簿，需要补充材料',
      type: 'typo',
      wrong: '单簿',
      right: '单薄',
      reason: '「簿」误作「薄」',
      summary: '「单簿」应为「单薄」',
      bodyMarkdown: '原文「单簿」为「单薄」之误。',
      category: 'typo',
      suggestedTriage: 'suspected',
      suggestedSeverity: 'MINOR',
      confidence: 0.9,
    },
    {
      task: 'PROOF',
      quote: '作者的脉博与时代同频，值得肯定',
      type: 'typo',
      wrong: '脉博',
      right: '脉搏',
      reason: '「博」误作「搏」',
      summary: '「脉博」应为「脉搏」',
      bodyMarkdown: '原文「脉博」为「脉搏」之误。',
      category: 'typo',
      suggestedTriage: 'suspected',
      suggestedSeverity: 'MINOR',
      confidence: 0.88,
    },
    {
      task: 'VERIFIER',
      quote: '其它材料留待日后考订',
      summary: '论证不足，缺少出处',
      bodyMarkdown: '此处结论缺少可复核的出处。',
      category: 'evidence',
      suggestedTriage: 'suspected',
      suggestedSeverity: 'MAJOR',
      confidence: 0.8,
      evidence: [{ claim: '缺出处', support: '原文未给出任何来源' }],
    },
    {
      task: 'VERIFIER',
      quote: '这部书稿的论述略显单簿，需要补充材料',
      summary: '关键论断缺证据',
      bodyMarkdown: '该论断直接影响全书结论，但未给出证据。',
      category: 'evidence',
      suggestedTriage: 'error',
      suggestedSeverity: 'BLOCKER',
      confidence: 0.85,
      evidence: [{ claim: '缺证据', support: '原文第 2 章未给出数据' }],
    },
  ],
  claimSuspects: [],
  answers: {},
}

const PROBE_MD = `# 探针一

这是一段完全正常的学术文字，用来充当无错探针。段落之间用全角标点，数字写作 1,200 册，单位与数值之间留空格，如 10 km。

# 探针二

第二段同样没有任何编校错误。引号使用全角“引号”，括号使用全角（括号），连接号使用破折号——如此。
`

interface Fixture {
  root: string
  plantedDir: string
  probesDir: string
  scenario: string
  packsDir: string
  outDir: string
}

async function makeFixture(): Promise<Fixture> {
  const root = mkdtempSync(join(tmpdir(), 'br-eval-test-'))
  const plantedDir = join(root, 'planted-book')
  const probesDir = join(root, 'probes')
  const packsDir = join(root, 'packs')
  mkdirSync(plantedDir, { recursive: true })
  mkdirSync(probesDir, { recursive: true })
  mkdirSync(packsDir, { recursive: true })
  writeFileSync(join(plantedDir, 'planted-book.md'), PLANTED_MD, 'utf8')
  writeFileSync(join(plantedDir, 'expected.json'), JSON.stringify(EXPECTED, null, 2) + '\n', 'utf8')
  writeFileSync(join(probesDir, 'probe-01.md'), PROBE_MD, 'utf8')
  const scenario = join(root, 'mock-candidates.json')
  writeFileSync(scenario, JSON.stringify(SCENARIO, null, 2) + '\n', 'utf8')

  // 临时 K 包：M-K1 规范词「其它 → 其他」+ M-K2 一个名字（让 k2 期望 none 成立）
  const kp = generateKeyPair('eval-test-key')
  const trust = { keys: { 'eval-test-key': kp.publicKeyPem }, current: 'eval-test-key' }
  saveTrust(join(packsDir, 'trust.json'), trust)
  const built = await buildPack(root, {
    outFile: join(packsDir, 'M-K1-1.0.0.bpkg'),
    keyId: 'eval-test-key',
    privateKeyPem: kp.privateKeyPem,
    version: '1.0.0',
    minPrevVersion: '0.0.0',
    packId: 'M-K1',
    builtAt: '2026-01-15T00:00:00.000Z',
    kind: 'mock',
    entries: [
      {
        entryId: 'mk1:norm_word:001',
        packId: 'M-K1',
        kind: 'norm_word',
        text: '其它',
        pattern: '其他',
        meta: { effectiveFrom: null, note: '规范词：推荐「其他」' },
      },
    ],
  })
  assert.ok(existsSync(built.file))
  installPack(built.file, join(packsDir, 'installed'), trust, { installedAt: '2026-01-15T00:00:00.000Z' })

  return { root, plantedDir, probesDir, scenario, packsDir, outDir: join(root, 'out') }
}

function thresholdOf(r: EvalReport, id: string): EvalReport['thresholds'][number] | undefined {
  return r.thresholds.find((t) => t.id === id)
}

function metricOf(r: EvalReport, group: string): EvalReport['metrics'][number] | undefined {
  return r.metrics.find((m) => m.group === group)
}

// ---------------------------------------------------------------- 用例

describe('runEval：缺植入数据', () => {
  it('缺 planted-book.md → skipped 且 ok:true', async () => {
    const root = mkdtempSync(join(tmpdir(), 'br-eval-empty-'))
    try {
      const r = await runEval({
        plantedDir: join(root, 'nope'),
        probesDir: join(root, 'nope-probes'),
        packsDir: join(root, 'nope-packs'),
        outDir: join(root, 'out'),
        mock: true,
        quiet: true,
      })
      assert.equal(r.ok, true)
      assert.ok(typeof r.skipped === 'string' && r.skipped.length > 0)
      assert.deepEqual(r.metrics, [])
      assert.deepEqual(r.thresholds, [])
      assert.equal(r.falsePositives.hits, 0)
      assert.equal(r.falsePositives.per10k, 0)
      assert.deepEqual(r.wilson, [])
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
    }
  })
})

describe('runEval：自造小数据（mock 回放）', () => {
  let fx: Fixture
  let report: EvalReport

  before(async () => {
    fx = await makeFixture()
    report = await runEval({
      plantedDir: fx.plantedDir,
      probesDir: fx.probesDir,
      packsDir: fx.packsDir,
      scenarioPath: fx.scenario,
      outDir: fx.outDir,
      mock: true,
      asOf: '2026-12-18',
      quiet: true,
    })
  })

  after(() => {
    try {
      rmSync(fx.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
    } catch {
      /* ignore */
    }
  })

  it('不 skipped，且写出 eval-report.json', () => {
    assert.equal(report.skipped, undefined)
    assert.ok(existsSync(join(fx.outDir, 'eval-report.json')))
  })

  it('metrics 分组：编校 / 长尾 / 审读 / norms（political 期望 none 也计入）', () => {
    const groups = report.metrics.map((m) => m.group).sort()
    assert.deepEqual(groups, ['longtail', 'norms', 'political', 'proofreading', 'review'].sort())
    const pr = metricOf(report, 'proofreading')
    assert.ok(pr)
    assert.equal(pr.planted, 4)
    assert.equal(pr.hit, 4)
    assert.deepEqual(pr.missed, [])
    assert.equal(pr.recall, 1)
    for (const m of report.metrics) {
      assert.ok(Array.isArray(m.missed))
      assert.equal(m.hit + m.missed.length, m.planted)
    }
  })

  it('K 组：norms 的「其它」rule_k 命中；political 的 none 期望成立', () => {
    const norms = metricOf(report, 'norms')
    assert.ok(norms)
    assert.equal(norms.planted, 1)
    assert.equal(norms.hit, 1)
    const political = metricOf(report, 'political')
    assert.ok(political)
    assert.equal(political.planted, 1)
    assert.equal(political.hit, 1)
    const got = report.details['kb_norms_got'] as Record<string, string> | undefined
    assert.equal(got?.k1, 'rule_k')
  })

  it('wilson 与手算一致（proofreading n=4 p=1；norms n=1）', () => {
    const z = 1.959963984540054
    const wp = report.wilson.find((w) => w.id === 'proofreading')
    assert.ok(wp, '应含 proofreading 的 Wilson CI')
    assert.equal(wp.n, 4)
    assert.equal(wp.p, 1)
    const z2 = z * z
    const denom = 1 + z2 / 4
    const center = (1 + z2 / 8) / denom
    const half = (z * Math.sqrt(z2 / 64)) / denom
    assert.ok(Math.abs(wp.lower - (center - half)) < 1e-9)
    assert.equal(wp.upper, 1)

    const wn = report.wilson.find((w) => w.id === 'kb-norms')
    assert.ok(wn)
    assert.equal(wn.n, 1)
    assert.equal(wn.p, 1)
    for (const w of report.wilson) {
      assert.ok(w.lower >= 0 && w.upper <= 1 && w.lower <= w.upper)
    }
  })

  it('probes 误报率 0', () => {
    assert.equal(report.falsePositives.probes, 1)
    assert.equal(report.falsePositives.hits, 0)
    assert.equal(report.falsePositives.per10k, 0)
    assert.deepEqual(report.falsePositives.examples, [])
    const t = thresholdOf(report, 'proofreading-false-positive')
    assert.ok(t)
    assert.equal(t.ok, true)
  })

  it('三臂：A / A+ / McNemar 结构；A+ 候选层覆盖两条长尾', () => {
    assert.ok(report.arms, '应给出三臂摘要')
    const { A, 'A+': Aplus, mcnemar } = report.arms!
    assert.equal(A.planted, 2)
    assert.equal(Aplus.planted, 2)
    assert.equal(A.hit, 0, 'A 臂只有 L1+K，不应命中长尾项')
    assert.equal(Aplus.hit, 2, 'A+ 的 PROOF 候选应覆盖两条长尾项')
    assert.ok(mcnemar)
    assert.equal(mcnemar.b, 2)
    assert.equal(mcnemar.c, 0)
    // b=2,c=0：单侧精确 p = Σ_{i=0..0} C(2,i)·0.5² = 0.25；双侧 = 0.5
    assert.ok(Math.abs(mcnemar.p - 0.25) < 1e-12)
    assert.ok(Math.abs((mcnemar.pTwoSided ?? 0) - 0.5) < 1e-12)
  })

  it('thresholds 结构齐全，且 skipped 项不拉低 ok', () => {
    assert.ok(report.thresholds.length > 0)
    for (const t of report.thresholds) {
      assert.equal(typeof t.id, 'string')
      assert.ok(t.id.length > 0)
      assert.equal(typeof t.target, 'string')
      assert.equal(typeof t.actual, 'string')
      assert.equal(typeof t.ok, 'boolean')
      assert.ok(['pass', 'fail', 'skipped'].includes(String(t.status)))
    }
    for (const id of ['proofreading-recall', 'mechanical-coverage', 'proofreading-false-positive', 'anchor-pass-rate', 'report-alignment']) {
      assert.ok(thresholdOf(report, id), `应含阈值 ${id}`)
    }
    // 样本只有 2 条长尾项，提升 100pt 但 n 太小 → McNemar 不显著 → 如实 FAIL（不因 mock 放宽）
    const gain = thresholdOf(report, 'longtail-a-plus-gain')
    assert.ok(gain)
    assert.equal(gain.ok, false)
    assert.equal(report.ok, false)
  })

  it('details 记录臂产物与锚点统计', () => {
    assert.equal(typeof report.details, 'object')
    assert.ok(report.details['arm_A_run'])
    assert.ok(report.details['arm_A+_run'])
    assert.ok(report.details['arm_B_run'])
    const anchor = report.details.anchor as { checked: number; anchored: number } | undefined
    assert.ok(anchor)
    assert.equal(anchor.checked, anchor.anchored)
  })
})

describe('runEval：编校漏检不放宽阈值', () => {
  it('植入一条规则层抓不到的编校项 → proofreading-recall FAIL、ok:false', async () => {
    const root = mkdtempSync(join(tmpdir(), 'br-eval-miss-'))
    try {
      const plantedDir = join(root, 'planted-book')
      const probesDir = join(root, 'probes')
      mkdirSync(plantedDir, { recursive: true })
      mkdirSync(probesDir, { recursive: true })
      writeFileSync(join(plantedDir, 'planted-book.md'), '# 第一章\n\n把地方文献的整理做为一项长期任务来抓。\n', 'utf8')
      writeFileSync(
        join(plantedDir, 'expected.json'),
        JSON.stringify([
          { id: 'p1', group: 'proofreading', ruleId: 'R-TYPO-PAIR', quote: '把地方文献的整理做为一项长期任务来抓', wrong: '做为' },
          { id: 'p2', group: 'proofreading', ruleId: 'R-DASH', quote: '把地方文献的整理做为一项长期任务来抓', wrong: '做为' },
        ]),
        'utf8',
      )
      writeFileSync(join(probesDir, 'probe-01.md'), PROBE_MD, 'utf8')
      const r = await runEval({
        plantedDir,
        probesDir,
        packsDir: join(root, 'nopacks'),
        scenarioPath: null,
        outDir: join(root, 'out'),
        mock: true,
        quiet: true,
      })
      const pr = metricOf(r, 'proofreading')
      assert.ok(pr)
      assert.equal(pr.planted, 2)
      assert.equal(pr.hit, 1)
      assert.equal(pr.missed.length, 1)
      const t = thresholdOf(r, 'proofreading-recall')
      assert.ok(t)
      assert.equal(t.ok, false)
      assert.equal(t.status, 'fail')
      assert.equal(r.ok, false)
    } finally {
      rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
    }
  })
})

describe('eval 默认路径', () => {
  it('仓库默认路径缺数据时 skipped（不依赖 eval/planted-book 已落盘）', async () => {
    const planted = join(ROOT, 'eval', 'planted-book', 'planted-book.md')
    if (existsSync(planted)) return // B6-01 已落盘：此时本用例不适用（真实指标由门禁验证）
    const r = await runEval({ mock: true, quiet: true, outDir: mkdtempSync(join(tmpdir(), 'br-eval-def-')) })
    assert.equal(r.ok, true)
    assert.ok(typeof r.skipped === 'string')
  })
})
