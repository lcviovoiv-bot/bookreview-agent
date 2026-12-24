/**
 * tests/tokens.test.ts —— 本地 token 估算与单窗上下文预检（src/config/tokens.ts）。
 *
 * 系数与误差方向来自 MIT 仓库 lcviovoiv-bot/deepreview 的 LOCAL-ESTIMATE-DESIGN §1.5；
 * 本仓只借算法与系数，不引其依赖（零第三方、只用 node:*）。
 *
 * 覆盖：
 *   1. 系数：CJK 1.0 / Latin 3.0（均为上界）；空白不计；代理对按码点计（不劈成 2 个）。
 *   2. textFitsContext / charsFitContext：边界（ratio === 1 算放得下）、available=0 → ratio=Infinity。
 *   3. runReview 落 runtime.json.tokenEstimate，且 contextWindow 不足时出告警（不阻断）。
 *   4. normalizeRuntime 保留 / 归一化 tokenEstimate（只增可选字段）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  CHARS_PER_TOKEN_CJK, CHARS_PER_TOKEN_LATIN,
  charsFitContext, estimateTokens, isCjkCodePoint, textFitsContext, tokensFromText,
} from '../src/config/tokens.ts'
import { RUNTIME_DEFAULTS, normalizeRuntime, defaultRuntime } from '../src/config/runtime.ts'
import { WINDOW_BUDGET } from '../src/config/constants.ts'
import { runReview } from '../src/agents/run-review.ts'
import { startMockDsapi } from '../tools/mock-dsapi.ts'

test('系数：CJK 1.0 / Latin 3.0（都是上界）', () => {
  assert.equal(CHARS_PER_TOKEN_CJK, 1.0)
  assert.equal(CHARS_PER_TOKEN_LATIN, 3.0)
  assert.equal(tokensFromText('中'.repeat(100)), 100, '每个汉字 1 token')
  assert.equal(tokensFromText('a'.repeat(300)), 100, '每 3 个拉丁字符 1 token')
  assert.equal(tokensFromText('中文abc'), 2 + 1, '分开计再相加')
})

test('空白不计；代理对按码点计（不劈成 2 个）', () => {
  assert.equal(tokensFromText('   \n\r\t'), 0)
  assert.equal(tokensFromText('a b\tc\nd'), Math.ceil(4 / 3), '4 个字母（空白不计）→ ceil(4/3) = 2')
  // 😀 是代理对（2 个 UTF-16 code unit，1 个码点）→ 按 1 个拉丁字符计
  const one = estimateTokens('\u{1F600}')
  assert.equal(one.latin, 1, '代理对算 1 个字符')
  assert.equal(one.tokens, 1)
})

test('isCjkCodePoint：汉字 / 扩展 A / CJK 标点 / 全角 / 谚文；拉丁与 emoji 不算', () => {
  for (const cp of [0x4e00, 0x9fff, 0x3400, 0x4dbf, 0x3000, 0x303f, 0xff00, 0xffef, 0xac00, 0xd7af]) {
    assert.equal(isCjkCodePoint(cp), true, `0x${cp.toString(16)} 应为 CJK`)
  }
  for (const cp of [0x41, 0x7a, 0x20, 0x1f600, 0x3040]) {
    assert.equal(isCjkCodePoint(cp), false, `0x${cp.toString(16)} 不应为 CJK`)
  }
})

test('textFitsContext / charsFitContext：边界与 available=0', () => {
  // ratio === 1 → 刚好放得下（fits=true）
  const exact = charsFitContext(1000, 1000 + 0, 0)
  assert.equal(exact.fits, true)
  assert.equal(exact.ratio, 1)
  const over = charsFitContext(1001, 1000, 0)
  assert.equal(over.fits, false)
  assert.ok(over.ratio > 1)
  // 预留输出后可用变少
  const reserved = charsFitContext(19600, 32768, 8192)
  assert.equal(reserved.available, 32768 - 8192)
  assert.equal(reserved.needed, 19600)
  assert.equal(reserved.fits, true)
  // available = 0 → ratio = Infinity、fits=false
  const zero = charsFitContext(10, 100, 200)
  assert.equal(zero.available, 0)
  assert.equal(zero.fits, false)
  assert.equal(zero.ratio, Number.POSITIVE_INFINITY)
  // textFitsContext 走真实文本
  const t = textFitsContext('中'.repeat(500), 1000, 0)
  assert.equal(t.needed, 500)
  assert.equal(t.fits, true)
})

test('normalizeRuntime：tokenEstimate 归一化 / 缺省 / 未知字段保留', () => {
  const base = defaultRuntime('http://127.0.0.1:1/v1', 'mock')
  assert.equal(base.tokenEstimate, undefined, '默认不带 tokenEstimate')
  const withTok = normalizeRuntime({
    ...base,
    tokenEstimate: {
      manuscriptChars: 24704, manuscriptTokens: 24289, cjkChars: 24146, latinChars: 428,
      windowBudgetChars: WINDOW_BUDGET.total, windowTokensUpperBound: 19600,
      contextWindow: 8192, reserveOutputTokens: 2048, windowFitsContext: false, windowRatio: 3.19,
      unknownExtra: 'kept',
    },
  })
  assert.ok(withTok.tokenEstimate)
  assert.equal(withTok.tokenEstimate!.windowFitsContext, false)
  assert.equal(withTok.tokenEstimate!.windowRatio, 3.19)
  // 坏值归一化
  const bad = normalizeRuntime({ ...base, tokenEstimate: { manuscriptChars: 'x', windowRatio: 'y', windowFitsContext: 'yes' } })
  assert.equal(bad.tokenEstimate!.manuscriptChars, 0)
  assert.equal(bad.tokenEstimate!.windowRatio, null)
  assert.equal(bad.tokenEstimate!.windowFitsContext, false)
  assert.equal(bad.tokenEstimate!.contextWindow, RUNTIME_DEFAULTS.contextWindow)
  // 未知附加字段原样保留（向前兼容）
  const extra = normalizeRuntime({ ...base, someFutureField: 42 })
  assert.equal((extra as unknown as Record<string, unknown>).someFutureField, 42)
})

test('runReview：runtime.json 落 tokenEstimate；contextWindow 不足出告警且不阻断', async () => {
  const mock = await startMockDsapi({ port: 0, quiet: true } as never)
  const dir = mkdtempSync(join(tmpdir(), 'br-tokens-'))
  try {
    // 足够大：不告警
    const ok = await runReview({
      docPath: 'fixtures/sample-book.md', outDir: join(dir, 'big'),
      baseUrl: mock.baseUrl, model: 'mock', asOf: '2026-12-18', arm: 'A',
      contextWindow: 32768, maxOutputTokens: 2048,
    })
    const rtBig = JSON.parse(readFileSync(join(dir, 'big', 'runtime.json'), 'utf8'))
    assert.ok(rtBig.tokenEstimate, 'runtime.json 应带 tokenEstimate')
    assert.equal(rtBig.tokenEstimate.windowBudgetChars, WINDOW_BUDGET.total)
    assert.equal(rtBig.tokenEstimate.windowFitsContext, true)
    assert.ok(rtBig.tokenEstimate.manuscriptChars > 0)
    assert.equal(ok.warnings.filter((w) => w.includes('单窗输入预算')).length, 0)

    // 太小：告警但照常完成（不阻断、不改预算）
    const small = await runReview({
      docPath: 'fixtures/sample-book.md', outDir: join(dir, 'small'),
      baseUrl: mock.baseUrl, model: 'mock', asOf: '2026-12-18', arm: 'A',
      contextWindow: 8192, maxOutputTokens: 2048,
    })
    const rtSmall = JSON.parse(readFileSync(join(dir, 'small', 'runtime.json'), 'utf8'))
    assert.equal(rtSmall.tokenEstimate.windowFitsContext, false)
    assert.ok(rtSmall.tokenEstimate.windowRatio > 1)
    const warn = small.warnings.filter((w) => w.includes('单窗输入预算'))
    assert.equal(warn.length, 1, '应恰好一条告警')
    assert.match(warn[0]!, /超出可用上下文/)
    // 告警不阻断：仍产出 review.json
    assert.ok(small.doc && small.doc.comments.length >= 0)
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})
