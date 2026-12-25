/**
 * tests/viewer-mobile-sync.test.ts —— 手机版布局 + 「点击修改→书稿同步」的回归测试。
 *
 * 覆盖用户点名的三件事：
 *   1) 手机版：审校页**上半原稿、下半结果**（CSS 顺序 + 窄屏断点）；每一条**同步对齐**（isMobile + scrollIntoView）。
 *   2) 点击「修改」→ 书稿文本**真的变成改后的文字**（revisedView.text），且该条锚点按改后位置重算（revisedView.anchors）。
 *   3) 反例：未采纳的条目不进 revisedView（不许提前「假改」）。
 *
 * 还顺带锁住 Windows 兼容的两条：
 *   - isMainModule（src/util/platform.ts）在大小写/分隔符不同的路径下仍判 true；
 *   - cmpStr 不受系统 locale 影响（同输入任何平台同序）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { revisedView, revisedBlockTexts } from '../src/viewer/state.ts'
import { renderPrototypeHtml } from '../src/viewer/prototype-render.ts'
import { fileURLToPath } from 'node:url'

import { isMainModule, toPosixPath, samePath } from '../src/util/platform.ts'
import { cmpStr } from '../src/util/text.ts'
import type { ActionRecord, BookBlock, BookMap, EffectiveDocument, ReviewComment } from '../src/contracts.ts'

function comment(over: Partial<ReviewComment> & { commentId: string }): ReviewComment {
  return {
    origin: 'rule', lane: 'proofreading', triage: 'error', severity: 'MAJOR', category: 'typo',
    confidence: 'certain', summary: 's', bodyMarkdown: 'b',
    location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: 1, charEnd: 3, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } },
    evidence: [], basis: {}, suggestedEdit: { kind: 'replace', text: '作为' },
    actionPolicy: 'auto', editorState: 'open', confirmState: 'pending',
    ...over,
  } as ReviewComment
}

function stateOf(comments: ReviewComment[]): any {
  const bm: BookMap = {
    schemaVersion: '1', source: 'md', sourcePath: '/x', sourceSha256: '', bookId: 'b', title: 't',
    chapters: [{ chapterId: 'ch01', title: '第一章', blockIds: ['ch01.b001'], charCount: 20 }],
    blocks: [{ blockId: 'ch01.b001', chapterId: 'ch01', type: 'paragraph', text: '他做为编辑，认真核对。', bookStart: 0, bookEnd: 20 } as BookBlock],
    notes: [],
  } as unknown as BookMap
  const effective = { schemaVersion: 'bookreview/1.7', effectiveOf: 'x', appliedActions: 0, comments } as unknown as EffectiveDocument
  return { bm, effective, actions: [] as ActionRecord[], bookTitle: 't', bookId: 'b', loaded: true }
}

test('revisedView：已采纳（adopted）的条目 → 块文本变成改后文字，锚点落在改后区间', () => {
  const c = comment({ commentId: 'c1', editorState: 'adopted' })
  const st = stateOf([c])
  const rv = revisedView(st)
  assert.equal(rv.text['ch01.b001'], '他作为编辑，认真核对。', 'block text 应为改后文字')
  const a = rv.anchors['c1']!
  assert.equal(a.blockId, 'ch01.b001')
  assert.equal(rv.text['ch01.b001']!.slice(a.start, a.end), '作为', '锚点区间应正好覆盖改后文字')
  assert.equal(revisedBlockTexts(st)['ch01.b001'], '他作为编辑，认真核对。', '兼容入口一致')
})

test('revisedView：confirmState=confirmed 也算已确认（B 类确认修改后同样同步）', () => {
  const c = comment({ commentId: 'c2', editorState: 'open', confirmState: 'confirmed' })
  const rv = revisedView(stateOf([c]))
  assert.equal(rv.text['ch01.b001'], '他作为编辑，认真核对。')
})

test('revisedView：未采纳（open / dismissed）的条目不进表——不许提前「假改」', () => {
  for (const es of ['open', 'dismissed', 'stale'] as const) {
    const c = comment({ commentId: 'c3', editorState: es })
    const rv = revisedView(stateOf([c]))
    assert.equal(Object.keys(rv.text).length, 0, `${es} 不该改文本`)
    assert.equal(Object.keys(rv.anchors).length, 0, `${es} 不该有锚点`)
  }
})

test('revisedView：删除类修改 → 文本里该片段被删掉，锚点为零宽', () => {
  const c = comment({ commentId: 'c4', editorState: 'adopted', suggestedEdit: { kind: 'delete', text: '' } as never })
  const rv = revisedView(stateOf([c]))
  // 原块「他做为编辑，认真核对。」去掉 [1,3) 的「做为」→「他编辑，认真核对。」
  assert.equal(rv.text['ch01.b001'], '他编辑，认真核对。', '删除后文本')
  const a = rv.anchors['c4']!
  assert.equal(a.start, a.end, '删除的锚点应是零宽')
  assert.equal(a.start, 1, '零宽锚点落在被删处')
})

test('renderPrototypeHtml：手机版媒体查询存在（≤640px），且审校页两栏按「原稿在上、结果在下」排', () => {
  const html = renderPrototypeHtml()
  assert.match(html, /@media\(max-width:640px\)/, '应有手机断点')
  // 手机断点里把 wb-grid 改 flex 列，并显式 order：左栏 1、右栏 2
  assert.match(html, /#leftManuscriptPane\{order:1\}/, '手机版原稿在上')
  assert.match(html, /#rightCardsPane\{order:2\}/, '手机版结果在下')
  // 触控目标 ≥40px（手机断点里给按钮最小高度）
  assert.match(html, /\.btn,\.fpill,\.chip\{min-height:40px\}/, '触控目标放大')
  // 逐条同步：isMobile 判断 + 滚动时 syncActiveOnScroll
  assert.match(html, /function isMobile\(\)/, '应有 isMobile')
  assert.match(html, /syncActiveOnScroll/, '应有滚动逐条同步')
  assert.match(html, /scrollIntoViewMobile/, '手机版把对侧那一条滚进视口')
})

test('手机版固定上下两栏：wb-fixed 锁屏 + 两栏各自内滚（不再靠整页滚动）', () => {
  const html = renderPrototypeHtml()
  // 锁屏（只在审校页生效，由 setTab 打 body.wb-fixed）
  assert.match(html, /body\.wb-fixed\{height:100dvh;overflow:hidden\}/, '审校页锁屏（100dvh + overflow hidden）')
  assert.match(html, /body\.wb-fixed #tab-workbench\{flex:1 1 auto;min-height:0/, '#tab-workbench 满高 flex column')
  assert.match(html, /body\.wb-fixed #leftManuscriptPane,body\.wb-fixed #rightCardsPane\{flex:1 1 0;min-height:0/, '两栏各占一半 + min-height:0（否则撑破不会内滚）')
  assert.match(html, /body\.wb-fixed \.ms-scroll,body\.wb-fixed \.cards-scroll\{flex:1 1 auto;height:100%;min-height:0;max-height:none;overflow-y:auto/, '两栏各自内滚（overflow-y:auto）')
  assert.match(html, /#leftManuscriptPane\{order:1\}/, '原稿在上（第一格）')
  assert.match(html, /#rightCardsPane\{order:2\}/, '结果在下（第二格）')
  // setTab 里给 body 打 wb-fixed（仅 workbench 且手机）
  assert.match(html, /classList\.toggle\('wb-fixed', t === 'workbench' && isMobile\(\)\)/, 'setTab 按 tab/手机切 wb-fixed')
  // 容器内 scroll 监听（不再用 window scroll）
  assert.match(html, /addEventListener\('scroll', function\(\)\{ if\(isMobile\(\)\) onPaneScroll\(/, '两栏容器各自 scroll 监听')
  assert.match(html, /function syncActiveOnScroll\(sourceSide\)/, '逐条同步按来源栏驱动对侧栏')
  // scrollIntoViewMobile 只滚容器（不再 window.scrollTo）
  assert.match(html, /box\.getBoundingClientRect\(\)\.top \+ box\.scrollTop/, '滚的是滚动容器不是整页')
  assert.equal(/window\.scrollTo\(/.test(html), false, '手机版不再滚整页')
})

test('手机版顶栏可折叠：收起后只剩 39px 细条（书名 + 进度 + ▾ 展开），把屏让给两栏', () => {
  const html = renderPrototypeHtml()
  assert.match(html, /id="hdrCollapsedBar"/, '有折叠后的细条')
  assert.match(html, /id="hdrExpandBtn"[^>]*>▾ 展开</, '细条上有「▾ 展开」')
  assert.match(html, /id="hdrCollapseBtn"[^>]*>▴ 收起顶栏</, '顶栏上有「▴ 收起顶栏」')
  // 折叠态样式：隐藏 hdr-row 与 metricsBar，只显示细条
  assert.match(html, /body\.hdr-collapsed \.hdr-row,body\.hdr-collapsed #metricsBar\{display:none\}/, '收起后隐藏主行与指标行')
  assert.match(html, /body\.hdr-collapsed \.hdr-collapsed-bar\{display:flex\}/, '收起后显示细条')
  assert.match(html, /body\.hdr-collapsed \.hdr\{padding:6px var\(--wb-s2\);gap:0\}/, '收起后顶栏内边距收紧')
  // 折叠按钮在手机上才出现（桌面不占地方）；细条里 mini 信息（书名+进度）
  assert.match(html, /body\.wb-fixed \.hdr-collapse-btn\{display:inline-flex\}/, '手机显示折叠按钮')
  assert.match(html, /id="hdrMiniInfo"/, '细条有 mini 信息位')
  // localStorage 记忆 + 两个按钮的绑定
  assert.match(html, /br\.hdrCollapsed/, '折叠状态记忆在 localStorage')
  assert.match(html, /hdrCollapseBtn'\).addEventListener\('click', function\(\)\{ setHdrCollapsed\(true\)/, '收起按钮绑定')
  assert.match(html, /hdrExpandBtn'\).addEventListener\('click', function\(\)\{ setHdrCollapsed\(false\)/, '展开按钮绑定')
})

test('renderPrototypeHtml：零 innerHTML / 零外链 / 单文件（沿用既有硬约束）', () => {
  const html = renderPrototypeHtml()
  assert.equal(/\.innerHTML\s*=|\bouterHTML\s*=|insertAdjacentHTML|document\.write/.test(html), false, '不得用 innerHTML 类 API')
  assert.equal(/<link\b/i.test(html), false, '不得有 <link>')
  assert.equal(/\bsrc\s*=/.test(html), false, '不得有 src= 外链')
  assert.equal(/https?:\/\//.test(html), false, '不得出现外部 URL')
})

test('renderPrototypeHtml：字体/配色走 wb-* token（Swiss 设计系统），且无 emoji 图标', () => {
  const html = renderPrototypeHtml()
  assert.match(html, /--wb-primary:#1e3a5f/, 'Scholarly navy 主色 token')
  assert.match(html, /--wb-page:#f4f2ed/, '暖纸面 token')
  assert.equal(/📄|✨|🚀|🎉/.test(html), false, '不应用 emoji 当图标')
})

test('isMainModule：argv[1] 是文件系统路径（不是 URL）；大小写差异在 Windows 下仍判 true', () => {
  // argv[1] 真实形态：文件系统路径（process.argv[1]），不是 file:// URL。
  const selfPath = fileURLToPath(import.meta.url)
  assert.equal(isMainModule(import.meta.url, selfPath), true, '同一文件（路径 vs URL）应判 true')
  const r = isMainModule(import.meta.url, selfPath.toUpperCase())
  if (process.platform === 'win32') assert.equal(r, true, 'Windows 下大小写差异应判 true')
  assert.equal(isMainModule(import.meta.url, '/definitely/not/this/file.ts'), false, '不同文件判 false')
  assert.equal(isMainModule(import.meta.url, ''), false, '空 argv[1] 判 false')
  // 关键：把 file:// URL 当作 argv[1]（node -e 调脚本时会出现）**不能**误判为主模块
  // （gen_docx.py 曾因此把 make-fixtures.ts 误当主模块执行 CLI → --check 断链）。
  assert.equal(isMainModule(import.meta.url, import.meta.url), false, 'URL 形态的 argv[1] 不判主模块')
})

test('toPosixPath / samePath：反斜杠归一化与同一路径比较', () => {
  assert.equal(toPosixPath('a\\b\\c'), 'a/b/c')
  assert.equal(toPosixPath('a/b/c'), 'a/b/c')
  assert.equal(samePath('a/b', 'a/b'), true)
})

test('cmpStr：与 locale 无关的码元序比较（跨平台一致）', () => {
  const arr = ['乙', '甲', 'a', 'B', '1']
  const sorted = arr.slice().sort(cmpStr)
  assert.deepEqual(sorted, ['1', 'B', 'a', '乙', '甲'], '按 UTF-16 码元序（与 localeCompare 不同，但平台间一致）')
  assert.equal(cmpStr('a', 'a'), 0)
  assert.ok(cmpStr('a', 'b') < 0)
})
