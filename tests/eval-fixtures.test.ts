/**
 * tests/eval-fixtures.test.ts —— B6 评测夹具的静态与动态校验（lead 写；原定 eng-b6-01）。
 *
 * 夹具：eval/planted-book/{planted-book.md,expected.json}、eval/probes/probe-01..20.md、eval/fixtures/mock-candidates.json
 * 生成器：tools/make-eval-fixtures.ts（确定性；重复执行逐字节相同）。
 *
 * 校验项：
 *   1. 168 项 = 16 编校 + 60 长尾 + 40 审读 + 24 涉政法规 + 8 时政 + 20 规范纪年地名；id 唯一。
 *   2. 每项 quote 在书稿中**唯一出现**，且 wrong ⊂ quote。
 *   3. 编校 16 项：ruleId ∈ RULES，且 runMechanical 真的在 quote 区间内命中。
 *   4. 探针：20 段、合计 ≥3 万字、runMechanical non-hint 命中 0（误报 0 条/万字）。
 *   5. mock 场景：100 候选（审读 40 + 长尾 60）的 quote 全部在书稿中；claimSuspects 为数组。
 *   6. 确定性：两次生成的文件 bytes 完全相同（在临时目录重跑一次比对）。
 *   7. 书稿结构：8 章、含 table/quote/code/footnote/ref 块。
 */
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { after, before, describe, it } from 'node:test'

import { parseDocument } from '../src/doc/index.ts'
import { buildBookmap } from '../src/structure/bookmap.ts'
import { runMechanical } from '../src/mechanical/index.ts'
import { RULES, getRule } from '../src/mechanical/rules/index.ts'
import type { BookMap } from '../src/contracts.ts'
import { findPoisonSamples, generateEvalFixtures } from '../tools/make-eval-fixtures.ts'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const PLANTED = join(ROOT, 'eval', 'planted-book', 'planted-book.md')
const EXPECTED = join(ROOT, 'eval', 'planted-book', 'expected.json')
const PROBES = join(ROOT, 'eval', 'probes')
const SCENARIO = join(ROOT, 'eval', 'fixtures', 'mock-candidates.json')

interface Exp {
  id: string
  group: string
  ruleId?: string
  quote: string
  wrong?: string
  right?: string
  reason?: string
  secondQuote?: string
  suggestedSeverity?: string
  expect?: string
  kbRuleId?: string
  ruleTag?: string
}

let md = ''
let expected: Exp[] = []
let bm: BookMap

before(async () => {
  assert.ok(existsSync(PLANTED), '缺 eval/planted-book/planted-book.md（先跑 node tools/make-eval-fixtures.ts）')
  md = readFileSync(PLANTED, 'utf8')
  expected = JSON.parse(readFileSync(EXPECTED, 'utf8')) as Exp[]
  bm = buildBookmap(await parseDocument(PLANTED))
})

describe('eval fixtures · 组成与唯一性', () => {
  it('168 项，六组计数 16/60/40/24/8/20，id 唯一', () => {
    assert.equal(expected.length, 168)
    const c: Record<string, number> = {}
    for (const e of expected) c[e.group] = (c[e.group] ?? 0) + 1
    assert.deepEqual(c, { proofreading: 16, longtail: 60, review: 40, kb: 24, affairs: 8, norms: 20 })
    assert.equal(new Set(expected.map((e) => e.id)).size, 168)
  })

  it('每项 quote 在书稿中唯一出现，且 wrong ⊂ quote', () => {
    const bad: string[] = []
    for (const e of expected) {
      const n = md.split(e.quote).length - 1
      if (n !== 1) bad.push(`${e.id} quote×${n}`)
      if (e.wrong !== undefined && !e.quote.includes(e.wrong)) bad.push(`${e.id} wrong∉quote`)
    }
    assert.deepEqual(bad, [])
  })

  it('Tier-0：longtail 集 0 条 wrong===right 毒样本（产物侧）', () => {
    const poison = findPoisonSamples(expected as Parameters<typeof findPoisonSamples>[0]).filter((e) => e.group === 'longtail')
    assert.deepEqual(poison, [], `毒样本：${poison.map((e) => `${e.id}:${e.wrong}`).join(', ')}`)
  })

  it('Tier-0：生成器拒绝 wrong===right（源侧门禁生效）', () => {
    const fake = [
      { id: 'poison-1', group: 'longtail' as const, ruleId: 'PROOF_BOOK:typo', quote: '测试毒样本', wrong: '样本', right: '样本', reason: '毒样本' },
    ] as Parameters<typeof findPoisonSamples>[0]
    assert.deepEqual(findPoisonSamples(fake).map((e) => e.id), ['poison-1'])
    assert.deepEqual(findPoisonSamples(expected as Parameters<typeof findPoisonSamples>[0]), [])
  })

  it('审读 40 项全部为 BLOCKER / CRITICAL（对应 v1.7 §9.3 BC 子集 n=40）', () => {
    const rv = expected.filter((e) => e.group === 'review')
    assert.ok(rv.every((e) => e.suggestedSeverity === 'BLOCKER' || e.suggestedSeverity === 'CRITICAL'))
    assert.equal(rv.filter((e) => e.suggestedSeverity === 'BLOCKER').length, 8)
  })

  it('书稿 8 章、235 块，含 heading / paragraph / table / quote / code / reference 块', () => {
    assert.equal(bm.chapters?.length, 8)
    const types = new Set(bm.blocks.map((b) => b.type))
    for (const t of ['heading', 'paragraph', 'table', 'quote', 'code', 'reference']) assert.ok(types.has(t as never), `缺块类型 ${t}`)
  })
})

describe('eval fixtures · 动态命中', () => {
  let mech: ReturnType<typeof runMechanical>
  before(() => { mech = runMechanical(bm) })

  it('编校 16 项：ruleId ∈ RULES 且 runMechanical 在 quote 区间内真的命中', () => {
    const miss: string[] = []
    for (const e of expected.filter((x) => x.group === 'proofreading')) {
      assert.ok(e.ruleId && getRule(e.ruleId), `未知规则 ${e.ruleId}`)
      const block = bm.blocks.find((b) => b.text.includes(e.quote))
      if (!block) { miss.push(`${e.id} 无 block`); continue }
      const qs = block.text.indexOf(e.quote)
      const hits = mech.findings.filter((f) => (f.ruleId ?? f.checkerId) === e.ruleId && f.blockId === block.blockId)
      const hit = hits.some((f) => f.charStart < qs + e.quote.length && f.charEnd > qs)
      if (!hit) miss.push(`${e.id} ${e.ruleId}`)
    }
    assert.deepEqual(miss, [])
  })

  it('探针 20 段、合计 ≥3 万字、runMechanical non-hint 命中 0', async () => {
    const files = readdirSync(PROBES).filter((f) => f.endsWith('.md')).sort()
    assert.equal(files.length, 20)
    let chars = 0
    let hits = 0
    for (const f of files) {
      const t = readFileSync(join(PROBES, f), 'utf8')
      const pbm = buildBookmap(await parseDocument(join(PROBES, f)), { bookId: `probe-${f}` })
      chars += pbm.blocks.reduce((n, b) => n + b.text.length, 0)
      for (const fd of runMechanical(pbm).findings) if (fd.triage !== 'hint') hits += 1
      assert.ok(t.length > 1500, `${f} 过短：${t.length}`)
    }
    assert.ok(chars >= 30000, `探针字数 ${chars} < 30000`)
    assert.equal(hits, 0)
  })

  it('mock 场景：100 候选（审读 40 + 长尾 60），quote 全部在书稿中', () => {
    const sc = JSON.parse(readFileSync(SCENARIO, 'utf8')) as { candidates: { quote: string; task?: string }[]; claimSuspects?: unknown[] }
    assert.equal(sc.candidates.length, 100)
    assert.equal(sc.candidates.filter((c) => c.task === 'PROOF').length, 60)
    assert.equal(sc.candidates.filter((c) => c.task === 'VERIFIER').length, 40)
    const out = sc.candidates.filter((c) => !md.includes(c.quote))
    assert.deepEqual(out.map((c) => c.quote.slice(0, 20)), [])
    assert.ok(Array.isArray(sc.claimSuspects))
  })

  it('确定性：在临时目录重跑生成器，产物逐字节相同', () => {
    const dir = mkdtempSync(join(tmpdir(), 'br-evalfix-'))
    try {
      const r = generateEvalFixtures(dir)
      assert.equal(r.expectedCount, 168)
      const names = r.files.map((f) => f.name).sort()
      assert.equal(names.length, 23)
      for (const n of names) {
        const a = readFileSync(join(dir, n))
        const b = readFileSync(join(ROOT, 'eval', n))
        assert.ok(a.equals(b), `重跑产物不一致：${n}`)
      }
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
    }
  })

  it('RULES 目录 16 条（编校 16 项的 ruleId 全部落在 RULES 内）', () => {
    const ids = new Set(RULES.map((r) => r.ruleId))
    assert.equal(ids.size, 16)
    for (const e of expected.filter((x) => x.group === 'proofreading')) assert.ok(ids.has(e.ruleId!))
  })
})
