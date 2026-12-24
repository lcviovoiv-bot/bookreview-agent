/**
 * tests/etype-map.test.ts —— task-48 m-2 / m-6 / i-1 验收：etype 对照表工件、路径映射、replace 入口、viewer 单文件。
 *
 * 覆盖：
 *  1. ETYPE_MAP 13 项；coverage() = 11/13 且 gaps = ['译文检查','不规范名词']（从表计算，不硬编码）；
 *  2. checkEtypeCoverage() 正例 ok:true；篡改表（少一项 / 覆盖率不足 / gap 变更）→ ok:false（供 lead 接入 ci-assert）；
 *  3. PATH_MAP 覆盖 m-6 列举的方案路径→实际路径映射；
 *  4. replaceFromActions 默认 requireAllConfirmed=true / autoAdoptA=false 的参数语义（用假 effective 触发 UNCONFIRMED_PENDING 前不写文件）；
 *  5. viewer render 生成单文件 HTML（零 <link> / src= / @import），app.ts 导出 STYLE/SCRIPT 内含 token 变量。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { ETYPE_MAP, coverage, checkEtypeCoverage } from '../src/mechanical/etype-map.ts'
import { PATH_MAP, findPathMapping, hasActualPath } from '../src/config/path-map.ts'
import { VIEWER_STYLE, VIEWER_SCRIPT, VIEWER_HTML_TEMPLATE } from '../src/viewer/app.ts'
import { renderWorkspaceHtml } from '../src/viewer/render.ts'
import type { ViewerState } from '../src/viewer/state.ts'

// ---------------------------------------------------------------- etype 对照表

test('etype-map：13 项对照表、coverage() 从表算得 11/13 与两项 gap', () => {
  assert.equal(ETYPE_MAP.length, 13)
  assert.deepEqual(ETYPE_MAP.map(e => e.no), Array.from({ length: 13 }, (_, i) => i + 1))
  const c = coverage()
  assert.equal(c.covered, 11)
  assert.equal(c.total, 13)
  assert.deepEqual(c.gaps, ['译文检查', '不规范名词'])
  assert.ok(Math.abs(c.ratio - 11 / 13) < 1e-12)
  // 罗马数字项真实落地到 R-SEQ-STYLE（m-3），不是无声的假覆盖
  const roman = ETYPE_MAP.find(e => e.no === 3)!
  assert.equal(roman.covered, true)
  assert.match(roman.implementation, /R-SEQ-STYLE/)
})

test('checkEtypeCoverage()：正例 ok；篡改项数 / 覆盖率 / gap 都判失败（供 ci 门禁）', () => {
  const ok = checkEtypeCoverage()
  assert.equal(ok.ok, true)
  assert.deepEqual(ok.reasons, [])

  const short = checkEtypeCoverage(ETYPE_MAP.slice(0, 12))
  assert.equal(short.ok, false)
  assert.ok(short.reasons.some(r => r.includes('13 项')))

  const degraded = checkEtypeCoverage(ETYPE_MAP.map(e => e.no === 7 ? { ...e, covered: false } : e))
  assert.equal(degraded.ok, false)
  assert.ok(degraded.reasons.some(r => r.includes('≥11/13')))

  const wrongGap = checkEtypeCoverage(ETYPE_MAP.map(e => e.no === 6 ? { ...e, covered: true } : e))
  assert.equal(wrongGap.ok, false)
  assert.ok(wrongGap.reasons.some(r => r.includes('待补项')))
})

// ---------------------------------------------------------------- 路径映射

test('path-map：m-6 列举的方案路径都有显式等价映射', () => {
  assert.ok(PATH_MAP.length >= 8)
  for (const p of [
    'src/config/genre.json',
    'src/config/context-budget.ts',
    'src/llm/parse-ref.ts',
    'src/llm/learn.ts',
    'src/mechanical/etype-map.ts',
    'src/edit/replace.ts',
  ]) {
    const m = findPathMapping(p)
    assert.ok(m, `${p} 应在 PATH_MAP 中`)
    assert.ok(m!.actualPaths.length > 0)
  }
  assert.equal(hasActualPath('src/mechanical/etype-map.ts'), true)
  assert.equal(findPathMapping('不存在/path.ts'), undefined)
})

// ---------------------------------------------------------------- viewer 工件

test('viewer/app.ts：提取的 CSS/JS 与 HTML 模板均零外链', () => {
  assert.match(VIEWER_STYLE, /--accent/) // token 变量来自 report/tokens.ts
  assert.match(VIEWER_SCRIPT, /cua-data/)
  assert.match(VIEWER_HTML_TEMPLATE, /%%STYLE%%/)
  assert.match(VIEWER_HTML_TEMPLATE, /%%SCRIPT%%/)
  for (const s of [VIEWER_STYLE, VIEWER_SCRIPT, VIEWER_HTML_TEMPLATE]) {
    assert.ok(!/<link\b/i.test(s), '不应有 <link>')
    assert.ok(!/\bsrc\s*=/.test(s), '不应有 src= 外链')
    assert.ok(!/@import/i.test(s), '不应有 @import')
    assert.ok(!/https?:\/\//.test(s), '不应有外部 URL')
  }
})

test('viewer/render.ts：仍输出单文件 HTML（内联 style/script、零外链），与 app.ts 抽取前等价', () => {
  // loaded: true —— v2.0 单编辑工作台改版后，未载入（home-mode）只出封面标题 BookReview，
  // 书名仅在载入后的工作台里渲染；此处要验证的正是「书名 HTML 转义」，故用载入态。
  const state: ViewerState = {
    bookTitle: '<script>注入</script>',
    bm: { bookId: 'b', chapters: [], blocks: [] },
    effective: { comments: [] },
    actions: [],
    loaded: true,
  } as unknown as ViewerState
  const html = renderWorkspaceHtml(state)
  assert.match(html, /^<!DOCTYPE html>/)
  assert.equal((html.match(/<script\b/g) ?? []).length, 2) // cua-data + 内联脚本
  assert.match(html, /<style>/)
  assert.ok(!/<link\b/i.test(html))
  assert.ok(!/\bsrc\s*=/.test(html))
  assert.ok(html.includes(VIEWER_STYLE.slice(0, 40)))
  assert.ok(html.includes('&lt;script&gt;注入&lt;/script&gt;'), '书名应 HTML 转义')
  // 模板工件与实际渲染骨架一致（占位符都被填掉）
  assert.ok(!html.includes('%%'))
})

// ---------------------------------------------------------------- replace 工件

test('edit/replace.ts：confirm-channel 入口文件存在且导出薄封装（签名由类型与实跑校验）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-replace-'))
  try {
    const mod = await import('../src/edit/replace.ts')
    assert.equal(typeof mod.replaceFromActions, 'function')
    // 未确认 B 类 + 默认 requireAllConfirmed=true → 抛 UNCONFIRMED_PENDING，且不写任何文件
    const effective = {
      schemaVersion: 'bookreview/1.7',
      bookId: 'b',
      comments: [{
        commentId: 'c1', origin: 'rule', lane: 'proofreading', triage: 'error', severity: 'MAJOR',
        category: 'typo', confidence: 'certain', summary: '待确认', bodyMarkdown: '', location: {},
        evidence: [], basis: {}, suggestedEdit: { kind: 'replace', text: 'x' }, advice: null,
        actionPolicy: 'confirm', confirmState: 'pending', editorState: 'open',
      }],
    }
    await assert.rejects(
      mod.replaceFromActions({ effective: effective as never, actions: [], bm: { bookId: 'b', blocks: [], chapters: [] } as never, sourcePath: join(dir, 'a.md'), outDir: join(dir, 'out'), mode: 'errata' }),
      (e: unknown) => String((e as { code?: string }).code) === 'UNCONFIRMED_PENDING',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})
