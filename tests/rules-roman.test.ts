/**
 * tests/rules-roman.test.ts —— task-48 m-3 / m-1 / m-5 验收：
 *  - R-SEQ-STYLE 罗马数字序列规范性（正例 / 反例 / 幂等 / 不误报英文首字母）；
 *  - doctor THINKING_HIGH 优先探测 reasoning_effort='high'，端点不支持时降级并记 warning；
 *  - eval 误报率百分比口径：rate = hits/(chars/10000)，白名单 hint 排除，阈值 ≤2%。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { getRule } from '../src/mechanical/rules/index.ts'
import { applyRuleHits } from '../src/mechanical/rules/shared.ts'
import type { RuleHit } from '../src/mechanical/types.ts'
import { THINKING_HIGH } from '../src/config/constants.ts'
import { runDoctor } from '../src/llm/doctor.ts'
import { runEval } from '../eval/eval.ts'
import type { EvalReport } from '../eval/eval.ts'

// ---------------------------------------------------------------- m-3 罗马数字

const romanRule = getRule('R-SEQ-STYLE')!

function hits(text: string): RuleHit[] {
  return romanRule.scan(text)
}

test('R-SEQ-STYLE：规范罗马序列不报（I/II/III/IV 与 i/ii/iii/iv）', () => {
  for (const text of [
    'I. 第一章\nII. 第二章\nIII. 第三章\nIV. 第四章',
    'i. 引言\nii. 方法\niii. 结果\niv. 讨论',
    '（I）甲\n（II）乙\n（III）丙',
  ]) {
    assert.deepEqual(hits(text), [], `规范序列不应报：${JSON.stringify(text)}`)
  }
})

test('R-SEQ-STYLE：非规范罗马序号报出规范替换（IIII→IV、iiii→iv、VIV→IX）', () => {
  const cases: [string, string, string][] = [
    ['IIII. 第一节\nV. 第二节', 'IIII', 'IV'],
    ['i. 引言\niiii. 错误\nv. 结论', 'iiii', 'iv'],
    ['VIV. 第一节\nX. 第二节', 'VIV', 'IX'],
  ]
  for (const [text, old, next] of cases) {
    const hs = hits(text)
    assert.equal(hs.length, 1, `应恰好 1 条：${text}`)
    assert.equal(hs[0]!.old, old)
    assert.equal(hs[0]!.newText, next)
    assert.equal(hs[0]!.ruleId, 'R-SEQ-STYLE')
    assert.equal(hs[0]!.category, 'numbering')
  }
})

test('R-SEQ-STYLE：罗马检查幂等；英文首字母 / 第I章 不误报', () => {
  for (const text of ['IIII. 甲\nV. 乙', 'i. 甲\niiii. 乙\nv. 丙']) {
    const applied = applyRuleHits(text, hits(text))
    assert.equal(hits(applied).length, 0, '应用替换后再扫应为 0')
  }
  for (const text of [
    'J. R. R. Tolkien 是作家。',
    '第I章 绪论\n第II章 方法',
    'I. 只有一个罗马序号时可能是英文首字母，不报',
  ]) {
    assert.deepEqual(hits(text), [], `不应误报：${text}`)
  }
})

// ---------------------------------------------------------------- m-1 THINKING_HIGH doctor

interface StubRes { status?: number; json?: unknown }
function stubFetch(handler: (body: Record<string, unknown> | undefined, url: string) => StubRes): typeof fetch {
  return (async (input: unknown, init?: { body?: string }) => {
    const url = String(typeof input === 'string' ? input : (input as { url: string }).url)
    const raw = init?.body ?? (typeof input === 'string' ? undefined : (input as { body?: string }).body)
    const body = typeof raw === 'string' ? JSON.parse(raw) as Record<string, unknown> : undefined
    const r = handler(body, url)
    const text = JSON.stringify(r.json ?? {})
    return new Response(text, { status: r.status ?? 200, headers: { 'content-type': 'application/json' } })
  }) as typeof fetch
}
const completion = (content: string) => ({ choices: [{ message: { role: 'assistant', content } }], usage: { prompt_tokens: 10, completion_tokens: 5 } })

test('THINKING_HIGH 常量与 doctor 优先档：端点接受 high → reasoningEffort=high，无降级 warning', async () => {
  assert.equal(THINKING_HIGH.name, 'THINKING_HIGH')
  assert.equal(THINKING_HIGH.preferredEfforts[0], 'high')
  const seen: string[] = []
  const fetchImpl = stubFetch((body, url) => {
    if (url.includes('/models')) return { json: { data: [{ id: 'm', max_output_tokens: 4096, context_window: 65536 }] } }
    if (body?.reasoning_effort !== undefined) {
      seen.push(String(body.reasoning_effort))
      return { json: completion('好') }
    }
    return { json: completion('这是一段用于测吞吐的中文说明文字。') }
  })
  const info = await runDoctor('http://127.0.0.1:1/v1', 'm', undefined, { fetchImpl, disable: { throughput: true } })
  assert.equal(info.reasoningEffort, 'high')
  assert.ok(seen.includes('high'), '应探测 THINKING_HIGH 优先档 high')
  assert.equal(seen[0], 'high', '首个 reasoning_effort 探测档必须是 high（jsonMode 探针不带该参数）')
  assert.ok(!(info.warnings ?? []).some(w => w.includes('降级')), '接受优先档时不应记降级 warning')
})

test('doctor 降级：high 被拒、medium 接受 → reasoningEffort=medium 且记 THINKING_HIGH 降级 warning', async () => {
  const fetchImpl = stubFetch((body, url) => {
    if (url.includes('/models')) return { json: { data: [{ id: 'm' }] } }
    if (body?.reasoning_effort !== undefined) {
      if (body.reasoning_effort === 'high') return { status: 400, json: { error: { message: 'unsupported high' } } }
      return { json: completion('好') }
    }
    return { json: completion('这是一段用于测吞吐的中文说明文字。') }
  })
  const info = await runDoctor('http://127.0.0.1:1/v1', 'm', undefined, { fetchImpl, disable: { throughput: true } })
  assert.equal(info.reasoningEffort, 'medium')
  assert.ok(info.warnings!.some(w => w.includes('THINKING_HIGH') && w.includes('降级')))
})

// ---------------------------------------------------------------- m-5 百分比误报率

test('eval 误报百分比口径：rate = hits / (chars/100)，hint 白名单排除，阈值 ≤2%', async () => {
  const root = mkdtempSync(join(tmpdir(), 'br-eval-rate-'))
  try {
    const plantedDir = join(root, 'planted')
    const probesDir = join(root, 'probes')
    mkdirSync(plantedDir, { recursive: true })
    mkdirSync(probesDir, { recursive: true })
    writeFileSync(join(plantedDir, 'planted-book.md'), '# 第一章\n\n这是一段正常文字。\n', 'utf8')
    writeFileSync(join(plantedDir, 'expected.json'), '[]', 'utf8')
    // 探针含 1 条确定性误报（半角逗号）→ hits=1；无 hint（机械规则不含可排除的 hint 时 whitelisted=0）
    writeFileSync(join(probesDir, 'p1.md'), '# 探针\n\n研究表明,这一方法有效。\n', 'utf8')
    const r: EvalReport = await runEval({
      plantedDir, probesDir, packsDir: join(root, 'empty-packs'),
      scenarioPath: null, outDir: join(root, 'out'), quiet: true,
    })
    const fp = r.falsePositives
    assert.equal(fp.probes, 1)
    assert.ok(fp.hits >= 1, '半角逗号应计 1 条误报')
    assert.ok(fp.denominator > 0)
    assert.ok(Math.abs(fp.rate - fp.hits / fp.denominator) < 1e-12)
    assert.ok(Math.abs(fp.per10k - fp.rate * 100) < 1e-9, '条/万字 ÷100 = 百分比率（同比例映射）')
    const t = r.thresholds.find(x => x.id === 'proofreading-false-positive-rate')
    assert.ok(t, '应输出百分比口径阈值')
    assert.match(t!.target, /白名单后 ≤2%/)
    assert.equal(t!.ok, fp.rate <= 0.02)
    assert.ok(typeof fp.whitelisted === 'number' && fp.whitelisted >= 0)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})
