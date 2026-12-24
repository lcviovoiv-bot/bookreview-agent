/**
 * tests/report-tokens.test.ts —— 视觉 token 与严重度三重编码（src/report/tokens.ts）。
 *
 * 来源：MIT 仓库 lcviovoiv-bot/deepreview 的 UI-GOOGLE-STYLE-DESIGN §3–§6（参考站实测 token +
 * Material 3 系统色 + WCAG 对比度独立复核）与 apps/web/src/styles/severity.css。
 * 只复刻视觉语言，不搬品牌资产（不用 Google Sans、无商标、无署名）。
 *
 * 覆盖：
 *   1. 组件层 0 处硬编码颜色（token 唯一来源）；`#fff` / `#000` 只允许在 tokens.ts。
 *   2. 严重度三重编码：5 档各有独立形状 + 色变量；徽标同时含形状 span 与标签文本。
 *   3. 报告 HTML 的「级别」列渲染成徽标；认不出的级别原样输出纯文本（不猜、不丢）。
 *   4. 徽标规格：高 20px / 字号 11px / 字重 500 / 圆角 4px；形状 10×10。
 *   5. 深色模式存在且严重度取深饱和（实心徽标白字 ≥4.5:1 的前提）。
 *   6. 字体栈不含 Google Sans；HTML 无外链。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { BASE_CSS, DESIGN_TOKENS_CSS, SEVERITY_CLASS, SEVERITY_CSS, SEVERITY_SHAPE, severityBadgeHtml } from '../src/report/tokens.ts'
import { renderReportHtml } from '../src/report/render-html.ts'
import { renderWorkspaceHtml } from '../src/viewer/render.ts'
import { AUTHOR_SEVERITY_LABEL, EDITOR_SEVERITY_LABEL } from '../src/report/labels.ts'
import { SEVERITIES } from '../src/contracts.ts'
import type { BookBlock, BookMap, EffectiveDocument, ReviewComment } from '../src/contracts.ts'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const COLOR_RE = /#[0-9a-fA-F]{3,8}\b|rgba?\s*\([^)]*\)|hsla?\s*\([^)]*\)/

function srcFiles(dir: string): string[] {
  return readdirSync(join(ROOT, 'src', dir)).filter((f) => f.endsWith('.ts')).map((f) => join(ROOT, 'src', dir, f))
}

test('组件层 0 处硬编码颜色；token 唯一来源是 src/report/tokens.ts', () => {
  const files = [...srcFiles('report'), ...srcFiles('viewer')].filter((f) => !f.endsWith(join('report', 'tokens.ts')))
  const hits: string[] = []
  for (const f of files) {
    const lines = readFileSync(f, 'utf8').split('\n')
    lines.forEach((line, i) => {
      if (/^\s*\*/.test(line)) return // 注释里的示例不算
      const m = COLOR_RE.exec(line)
      if (m) hits.push(`${f.replace(ROOT + '/', '').replace(ROOT + '\\', '')}:${i + 1} ${m[0]}`)
    })
  }
  assert.deepEqual(hits, [], '组件层出现硬编码颜色（应走 tokens.ts 的 CSS 变量）')
})

test('tokens.ts 内只有 #fff / #000 两个字面颜色例外', () => {
  const code = readFileSync(join(ROOT, 'src', 'report', 'tokens.ts'), 'utf8')
  // 去掉注释后统计：除 #fff / #000 外不应有「裸字面量」出现在组件选择器里
  // （token 定义块里的色值是允许的——那是唯一来源）
  const badgeLines = code.split('\n').filter((l) => l.includes('.sev-badge--') || l.includes('.sev-shape--'))
  for (const l of badgeLines) {
    const m = COLOR_RE.exec(l)
    if (!m) continue
    assert.ok(m[0] === '#fff' || m[0] === '#000', `徽标 CSS 里出现非例外字面颜色：${m[0]}（${l.trim()}）`)
  }
})

test('严重度三重编码：5 档各有独立形状 + 独立色变量', () => {
  assert.deepEqual(Object.keys(SEVERITY_CLASS).sort(), [...SEVERITIES].sort())
  assert.deepEqual(Object.keys(SEVERITY_SHAPE).sort(), [...SEVERITIES].sort())
  // 形状两两不同
  const shapes = Object.values(SEVERITY_SHAPE)
  assert.equal(new Set(shapes).size, shapes.length, '每档形状必须唯一（灰度下仍可辨识）')
  // 每档有对应色变量
  for (const sev of SEVERITIES) {
    const varName = `--sev-${sev.toLowerCase()}`
    assert.ok(DESIGN_TOKENS_CSS.includes(varName), `缺色变量 ${varName}`)
    assert.ok(DESIGN_TOKENS_CSS.includes(`${varName}-soft`), `缺浅底变量 ${varName}-soft`)
    // 徽标 CSS 里有该档
    assert.ok(SEVERITY_CSS.includes(`.sev-badge--${sev}`), `缺徽标样式 .sev-badge--${sev}`)
    assert.ok(SEVERITY_CSS.includes(`.sev-shape--${SEVERITY_SHAPE[sev]}`), `缺形状样式 .sev-shape--${SEVERITY_SHAPE[sev]}`)
  }
})

test('徽标规格：高 20px / 字号 11px / 字重 500 / 圆角 4px；形状 10×10', () => {
  assert.match(SEVERITY_CSS, /\.sev-badge\{[^}]*height:20px/)
  assert.match(SEVERITY_CSS, /\.sev-badge\{[^}]*font-size:var\(--fs-11\)/)
  assert.match(SEVERITY_CSS, /\.sev-badge\{[^}]*font-weight:var\(--fw-medium\)/)
  assert.match(SEVERITY_CSS, /\.sev-badge\{[^}]*border-radius:var\(--r-xs\)/)
  assert.match(SEVERITY_CSS, /\.sev-shape\{[^}]*width:10px/)
  assert.match(SEVERITY_CSS, /\.sev-shape\{[^}]*height:10px/)
  // 字号阶梯最小 11px
  assert.match(DESIGN_TOKENS_CSS, /--fs-11:11px/)
  assert.equal(/--fs-(?:[0-9]|10):/.test(DESIGN_TOKENS_CSS), false, '不应有小于 11px 的字号')
})

test('severityBadgeHtml：同时含形状 span 与标签文本；未知级别退化为未定位样式', () => {
  for (const sev of SEVERITIES) {
    const html = severityBadgeHtml(sev, EDITOR_SEVERITY_LABEL[sev])
    assert.ok(html.includes(`sev-badge--${sev}`), `${sev} 徽标类`)
    assert.ok(html.includes(`sev-shape--${SEVERITY_SHAPE[sev]}`), `${sev} 形状类`)
    assert.ok(html.includes('aria-hidden="true"'), '形状对读屏隐藏（标签已表达语义）')
    assert.ok(html.includes(EDITOR_SEVERITY_LABEL[sev]), `${sev} 标签文本`)
  }
  const unknown = severityBadgeHtml('NOPE', '未知')
  assert.ok(unknown.includes('sev-badge--UNLOCATED'), '未知级别 → 未定位样式（不隐藏不伪装）')
  const withCount = severityBadgeHtml('MAJOR', '应改', 12)
  assert.ok(withCount.includes('sev-badge__count'), '计数后缀')
  assert.ok(withCount.includes('>12<'), '计数值')
})

test('no-hardcoded-colors 覆盖现代色彩函数与具名色（rev-dr D-5）', async () => {
  // 真跑 eval/ci-assert.ts 的 runCiAssert：把 src/ eval/ tests/ 复制到临时目录当仓库根，
  // 逐个注入 5 种颜色形态，断言守卫**真的**拦下（不是把正则抄一遍自证）。
  const { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { pathToFileURL } = await import('node:url')

  const dir = mkdtempSync(join(tmpdir(), 'br-colorguard-'))
  try {
    for (const sub of ['src', 'eval', 'tests']) cpSync(join(ROOT, sub), join(dir, sub), { recursive: true })
    const target = join(dir, 'src', 'viewer', 'render.ts')
    const original = readFileSync(target, 'utf8')
    const mod = (await import(pathToFileURL(join(dir, 'eval', 'ci-assert.ts')).href)) as {
      runCiAssert: () => { id: string; ok: boolean; hits?: string[] }[]
    }
    const colorCheck = (): { ok: boolean; hits: string[] } => {
      const c = mod.runCiAssert().find((x) => x.id === 'no-hardcoded-colors')!
      return { ok: c.ok, hits: c.hits ?? [] }
    }

    // 0) 未改动的副本必须通过（守卫对真实仓库成立）
    const clean = colorCheck()
    assert.equal(clean.ok, true, `未改动的副本不应有硬编码色：${clean.hits.join('; ')}`)

    // 1) 5 种形态逐一注入 → 全部必须被拦
    const forms = [
      'background:red',
      'color:oklch(60% 0.2 30)',
      'border-color:color-mix(in srgb, white 50%, black)',
      'background:#ff0000',
      'color:rgba(1,2,3,.5)',
    ]
    for (const form of forms) {
      writeFileSync(target, `${original}\nconst INJECTED = '.x{${form}}'\n`, 'utf8')
      const r = colorCheck()
      assert.equal(r.ok, false, `${form} 应被拦下`)
      assert.ok(r.hits.some((h) => h.includes('INJECTED') || h.includes('硬编码')), `${form} 应给出命中位置：${r.hits.join('; ')}`)
    }

    // 2) 关键字豁免：transparent / currentcolor 不是硬编码色值
    for (const kw of ['background:transparent', 'color:currentcolor']) {
      writeFileSync(target, `${original}\nconst INJECTED = '.x{${kw}}'\n`, 'utf8')
      assert.equal(colorCheck().ok, true, `${kw} 不应被判为硬编码色`)
    }

    // 3) 还原后必须恢复通过
    writeFileSync(target, original, 'utf8')
    assert.equal(colorCheck().ok, true, '还原后应通过')
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('路线图「级别 / 判定」列也做三重编码（rev-dr D-6）', () => {
  const md = [
    '# r',
    '',
    '| # | 条目编号 | 位置 | 级别 / 判定 | 类别 |',
    '| --- | --- | --- | --- | --- |',
    `| 1 | c-1 | 第一章 | ${EDITOR_SEVERITY_LABEL.MINOR} / 提示 | 字词 |`,
    `| 2 | c-2 | 第二章 | ${EDITOR_SEVERITY_LABEL.BLOCKER} / 错误 | 结构 |`,
    '',
  ].join('\n')
  const html = renderReportHtml(md)
  const tbody = html.slice(html.indexOf('<tbody>'), html.indexOf('</tbody>'))
  assert.ok(tbody.includes('sev-badge--MINOR'), 'MINOR 徽标')
  assert.ok(tbody.includes('sev-shape--dot'), 'MINOR 形状')
  assert.ok(tbody.includes('sev-badge--BLOCKER'), 'BLOCKER 徽标')
  assert.ok(tbody.includes('sev-shape--square-ring'), 'BLOCKER 形状')
  // 「判定」那一半保留纯文本
  assert.ok(tbody.includes(' / 提示'), '判定部分保留文本')
  assert.ok(tbody.includes(' / 错误'), '判定部分保留文本')
})

test('报告 HTML：「级别」列渲染成三重编码徽标；认不出的级别原样输出', () => {
  const md = [
    '# 报告',
    '',
    '| 条目编号 | 级别 |',
    '| --- | --- |',
    `| c-1 | ${EDITOR_SEVERITY_LABEL.BLOCKER} |`,
    `| c-2 | ${AUTHOR_SEVERITY_LABEL.MINOR} |`,
    '| c-3 | 某种没见过的说法 |',
    '',
  ].join('\n')
  const html = renderReportHtml(md)
  assert.ok(html.includes('sev-badge--BLOCKER'), 'BLOCKER 徽标')
  assert.ok(html.includes('sev-shape--square-ring'), 'BLOCKER 形状（实心方块 + 外圈）')
  assert.ok(html.includes('sev-badge--MINOR'), 'MINOR 徽标（作者版标签也能反查）')
  assert.ok(html.includes('sev-shape--dot'), 'MINOR 形状（实心圆点）')
  assert.ok(html.includes('某种没见过的说法'), '认不出的级别原样保留')
  // 只看「认不出」那一行（c-3）：CSS 定义块里本来就有 .sev-badge--UNLOCATED 规则，
  // tbody 里前两行也各有徽标，所以必须按行切片判断。
  const tbody = html.slice(html.indexOf('<tbody>'), html.indexOf('</tbody>'))
  const row3 = tbody.split('<tr>').find((r) => r.includes('c-3')) ?? ''
  assert.ok(row3.length > 0, '应能找到 c-3 行')
  assert.equal(row3.includes('sev-badge'), false, '认不出的单元格不套任何徽标（含 UNLOCATED）')
  // token 块与严重度 CSS 都在
  assert.ok(html.includes('--sev-critical'))
  assert.ok(html.includes('.sev-shape--triangle'))
  // 无外链
  assert.equal(/<script[^>]*src=/i.test(html), false)
  assert.equal(/<link[^>]*href=/i.test(html), false)
  assert.equal(/url\(\s*['"]?https?:/i.test(html), false)
})

test('深色模式：存在且严重度取深饱和（不是 M3 浅色 error 文本色）', () => {
  assert.match(DESIGN_TOKENS_CSS, /@media \(prefers-color-scheme:dark\)/)
  const dark = DESIGN_TOKENS_CSS.slice(DESIGN_TOKENS_CSS.indexOf('prefers-color-scheme:dark'))
  assert.ok(dark.includes('--paper:#131314'), '深色纸面')
  assert.ok(dark.includes('--sev-critical:#d33a2f'), '深色 CRITICAL 取深饱和（白字 ≥4.5:1）')
  assert.ok(dark.includes('--sev-major:#b06000'), '深色 MAJOR 取深饱和')
})

test('不搬品牌资产：字体栈不含 Google Sans；无商标 / 署名', () => {
  const all = DESIGN_TOKENS_CSS + BASE_CSS + SEVERITY_CSS
  assert.equal(/Google Sans/i.test(all), false, '不得使用 Google Sans 专有字体')
  assert.equal(/Google Research/i.test(all), false)
  assert.ok(DESIGN_TOKENS_CSS.includes('--font-sans:"Source Han Sans SC"'), '开源中文无衬线栈')
  assert.ok(DESIGN_TOKENS_CSS.includes('--font-serif:"Source Han Serif SC"'), '衬线仅给报告正文')
})

test('工作台渲染：卡片带严重度徽标；CSS 走 token（0 处硬编码色）', () => {
  const comment: ReviewComment = {
    commentId: 'c1', origin: 'rule', lane: 'proofreading', triage: 'error', severity: 'MAJOR', category: 'typo',
    confidence: 'certain', summary: '摘要', bodyMarkdown: '原因',
    location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: 0, charEnd: 2, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } },
    evidence: [], basis: {}, suggestedEdit: { kind: 'replace', text: '作为' }, actionPolicy: 'auto', editorState: 'open',
  }
  const bm: BookMap = {
    schemaVersion: '1', source: 'md', sourcePath: '/x', sourceSha256: '', bookId: 'b', title: 't',
    chapters: [{ chapterId: 'ch01', title: '第一章', blockIds: ['ch01.b001'], charCount: 4 }],
    blocks: [{ blockId: 'ch01.b001', chapterId: 'ch01', type: 'paragraph', text: '做为编辑', bookStart: 0, bookEnd: 4 } as BookBlock],
    notes: [],
  }
  const eff: EffectiveDocument = {
    schemaVersion: 'bookreview/1.7', bookId: 'b', bookTitle: 't', asOf: '2026-12-18', dataAsOf: null,
    staleAtReview: false, asOfStale: false, verdict: { level: '小修', confidence: '中', basis: [] },
    comments: [comment],
    stats: { total: 1, byTriage: { error: 1, suspected: 0, hint: 0, risk: 0 }, bySeverity: { BLOCKER: 0, CRITICAL: 0, MAJOR: 1, MINOR: 0, SUGGESTION: 0 }, byPolicy: { auto: 1, confirm: 0, advice: 0, risk: 0 } },
    effectiveOf: 'review.json', appliedActions: 0,
  }
  const html = renderWorkspaceHtml({ bm, effective: eff, actions: [], bookTitle: 't', bookId: 'b' })
  assert.ok(html.includes('sev-badge--MAJOR'), '卡片带 MAJOR 徽标')
  assert.ok(html.includes('sev-shape--triangle'), 'MAJOR 形状')
  assert.ok(html.includes(EDITOR_SEVERITY_LABEL.MAJOR), '徽标标签文本')
  assert.ok(html.includes('--sev-major'), 'CSS 走 token')
  assert.equal(/<script[^>]*src=/i.test(html), false)
})
