/**
 * tests/viewer-workbench.test.ts —— v2.0 §3.5「单编辑两栏严审工作台」验收（模块四）。
 *
 * 权威依据：docs/plan/bookreview_v2_upgrade_plan.md §3.5（**不引入多角色三审审批流**）。
 *
 * 覆盖：
 *  ① 首页：书稿上传栏 + 格式规范上传栏 + userPrompt（2,000 字 + 快捷标签）+ 历史书稿 / 断点续跑入口；默认首屏；
 *  ② 审校结果页：严格纯两栏（左 62% / 右 38%）；顶栏红线与 CY/T 266 差错率**分立**；全书覆盖声明；
 *     按章分片（≥500 条 → 多片，首片直出、其余 data-lazy）；章节目录跳锚；
 *     「全文修改 (N处)」只出现在 A 类；**零 innerHTML**；
 *  ③ 双栏双向水平自动对齐：alignScrollTop 纯函数 + 脚本里点左栏 → 右栏 scrollTop 被改写；
 *  ④ server：/api/q0、/api/spec、/api/user-prompt（写入 runtime.json）、/api/workflow（format-before-fix 被拒）、
 *     /api/recheck、/api/delivery、/api/open。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BookBlock, BookMap, EffectiveDocument, ReviewComment, ReviewDocument } from '../src/contracts.ts'
import { renderWorkspaceHtml } from '../src/viewer/render.ts'
import type { ViewerState } from '../src/viewer/render.ts'
import { CARD_CHUNK_SIZE, alignScrollTop, chapterGroups, chunkIndexes, coverageStatement, redlineSummary } from '../src/viewer/state.ts'
import { VIEWER_SCRIPT, VIEWER_STYLE } from '../src/viewer/app.ts'
import {
  SPEC_UPLOAD_EXTS, UPLOAD_EXTS, USER_PROMPT_MAX_CHARS, USER_PROMPT_TAGS,
  compileSpecToFormatRequest, listHistory, normalizeUserPrompt, q0Summary, userPromptSection,
} from '../src/viewer/upload.ts'
import { createViewerServer } from '../src/viewer/server.ts'
import type { ViewerServer } from '../src/viewer/server.ts'
import { initWorkflowState, loadWorkflowState, markFixDone, saveWorkflowState } from '../src/store/workflow.ts'

// ---------------------------------------------------------------- 夹具

function mkComment(over: Partial<ReviewComment> & { commentId: string; policy: ReviewComment['actionPolicy'] }): ReviewComment {
  const { policy, ...rest } = over
  return {
    origin: 'rule',
    lane: 'proofreading',
    triage: 'error',
    severity: 'MAJOR',
    category: 'typo',
    confidence: 'certain',
    summary: '摘要',
    bodyMarkdown: '原因正文',
    location: { book: { chapterId: 'ch01', blockId: 'ch01.b001', charStart: 0, charEnd: 2, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } },
    evidence: [{ claim: '词表命中', support: '做为→作为' }],
    basis: { ruleId: 'R-TYPO' },
    suggestedEdit: policy === 'advice' || policy === 'risk' ? null : { kind: 'replace', text: '作为' },
    advice: null,
    actionPolicy: policy,
    confirmState: policy === 'confirm' ? 'pending' : undefined,
    editorState: 'open',
    ...rest,
  } as ReviewComment
}

/** N 章 × 每章 2 块；每块一条批注（用于 500+ 条分片断言）。 */
function mkState(commentCount: number, chapters = 12, loaded = true): ViewerState {
  const blocks: BookBlock[] = []
  const chs = []
  for (let c = 1; c <= chapters; c += 1) {
    const chapterId = `ch${String(c).padStart(2, '0')}`
    const blockIds: string[] = []
    for (let b = 1; b <= 2; b += 1) {
      const blockId = `${chapterId}.b${String(b).padStart(3, '0')}`
      blockIds.push(blockId)
      blocks.push({ blockId, chapterId, type: 'paragraph', text: `第${c}章第${b}段：做为示例文本。`, bookStart: 0, bookEnd: 12 })
    }
    chs.push({ chapterId, title: `第${c}章`, blockIds, charCount: 24 })
  }
  const bm: BookMap = {
    schemaVersion: 'bookreview/1.7', source: 'docx', sourcePath: '/tmp/x.docx', sourceSha256: 'x',
    bookId: 'book-wb', title: '工作台样书', chapters: chs, blocks, notes: [],
  }
  const comments: ReviewComment[] = []
  for (let i = 0; i < commentCount; i += 1) {
    const c = (i % chapters) + 1
    const chapterId = `ch${String(c).padStart(2, '0')}`
    const blockId = `${chapterId}.b00${(i % 2) + 1}`
    comments.push(mkComment({
      commentId: `c-${i}`,
      policy: i % 5 === 0 ? 'confirm' : 'auto',
      location: { book: { chapterId, blockId, charStart: 0, charEnd: 2, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } },
    }))
  }
  const effective = {
    schemaVersion: 'bookreview/1.7', bookId: 'book-wb', bookTitle: '工作台样书', asOf: '2026-12-21',
    dataAsOf: null, staleAtReview: false, asOfStale: false,
    verdict: { level: '小修', confidence: '低', basis: [] },
    comments, stats: { total: comments.length, byTriage: {}, bySeverity: {}, byPolicy: {} },
    effectiveOf: 'sha', appliedActions: 0, seen: {},
  } as unknown as EffectiveDocument
  return { bm, effective, actions: [], bookTitle: '工作台样书', bookId: 'book-wb', format: null, loaded }
}

// ---------------------------------------------------------------- ① 首页

test('首页默认首屏：书稿上传栏 + 格式规范上传栏 + userPrompt + 历史书稿 / 断点续跑', () => {
  const html = renderWorkspaceHtml(mkState(3, 2, false))
  assert.match(html, /<body class="home-mode">/, '未载入时进入极简铺满首页模式')
  assert.match(html, /<header>[\s\S]*BookReview 编辑审校工作台[\s\S]*<\/header>/, '首页顶栏展示 BookReview 编辑审校工作台')
  assert.match(html, /<div id="tab-new">/, '未载入时默认首屏展示首页上传面板')
  assert.match(html, /<div id="tab-review" hidden>/)
  // 书稿主上传栏：不限制扩展名（任意格式可传），内置完整解析 .docx/.doc/.tex 等
  assert.ok(html.includes('id="up-file"'), '应有书稿文件选择控件')
  assert.equal(/<input[^>]*id="up-file"[^>]*accept=/.test(html), false, '书稿上传栏不应限制扩展名')
  assert.ok(UPLOAD_EXTS.includes('.doc'), '应支持 .doc')
  assert.ok(UPLOAD_EXTS.includes('.tex'), '应支持 .tex')
  assert.ok(!html.includes('32 MB'), '已取消 32MB 单文件大小限制')
  // 格式规范上传栏
  assert.ok(html.includes('id="sp-file"'), '应有格式规范上传控件')
  for (const ext of SPEC_UPLOAD_EXTS) assert.ok(SPEC_UPLOAD_EXTS.includes(ext))
  // userPrompt
  assert.ok(html.includes('id="up-userprompt"'), '应有 userPrompt 文本框')
  assert.ok(html.includes(`maxlength="${USER_PROMPT_MAX_CHARS}"`), 'userPrompt 上限 2000 字')
  for (const tag of USER_PROMPT_TAGS) assert.ok(html.includes(`data-tag="${tag.id}"`), `缺快捷标签 ${tag.label}`)
  // 历史书稿 / 断点续跑入口
  assert.ok(html.includes('id="hist"'))
  // 首页不出现审校按钮
  const home = html.slice(html.indexOf('id="tab-new"'), html.indexOf('id="notice"'))
  assert.ok(!/data-act="adopt"/.test(home), '首页不出现审校按钮')
})

test('首页历史书稿列表：resumable → 断点续跑按钮；否则「打开」', () => {
  const st = mkState(2, 2, false)
  st.history = [
    { bookId: 'b1', title: '甲书', resumable: true, checkpoints: 17, stage: 'review' },
    { bookId: 'b2', title: '乙书', resumable: false, checkpoints: 0, stage: 'export' },
  ]
  const html = renderWorkspaceHtml(st)
  assert.ok(html.includes('data-resume="b1"') && html.includes('已落 17 个检查点'))
  assert.ok(html.includes('data-open="b2"'))
  assert.ok(html.includes('甲书') && html.includes('乙书'))
})

test('normalizeUserPrompt：标签 + 自由文本合并；超 2000 字裁剪并告警；未知标签告警', () => {
  const a = normalizeUserPrompt({ tags: ['proper-nouns', 'gbt7714'], text: '  另外请核查第三章表格  ' })
  assert.deepEqual(a.tagIds, ['proper-nouns', 'gbt7714'])
  assert.ok(a.text.includes('译名与专名') && a.text.includes('GB/T 7714'))
  assert.ok(a.text.endsWith('另外请核查第三章表格'))
  assert.equal(a.truncated, 0)

  const long = normalizeUserPrompt({ text: '甲'.repeat(2500) })
  assert.equal(long.chars, USER_PROMPT_MAX_CHARS)
  assert.equal(long.truncated, 500)
  assert.ok(long.warnings.some(w => w.includes('2000')))

  const bad = normalizeUserPrompt({ tags: ['nope'] })
  assert.deepEqual(bad.tagIds, [])
  assert.ok(bad.warnings.some(w => w.includes('未知快捷标签')))

  // 空 → 空段（调用方据此不注入）
  assert.equal(userPromptSection(normalizeUserPrompt({})), '')
  assert.ok(userPromptSection(a).startsWith('【编辑补充指令（userPrompt）】'))
})

test('q0Summary：乱码率 / 扫描页 / 表格 / 脚注 / 公式 / 地图图注预警（只预警不下结论）', () => {
  const parsed = {
    source: 'docx',
    title: '样书',
    chapters: [{ blocks: [] }],
    blocks: [
      { type: 'paragraph', text: '正文一段。' },
      { type: 'table', text: '列A\t列B' },
      { type: 'footnote', text: '脚注一' },
      { type: 'paragraph', text: '公式 $E=mc^2$ 出现在正文。' },
      { type: 'figure_caption', text: '图 1-1 中国政区示意图' },
      { type: 'paragraph', text: '本章涉及党史与国界问题。' },
    ],
    diagnostics: { pages: 10, scannedPages: 1, fontDamage: false, notes: [] },
  }
  const q = q0Summary(parsed as never, 'x.docx')
  assert.equal(q.fileName, 'x.docx')
  assert.equal(q.blocks, 6)
  assert.equal(q.tables, 1)
  assert.equal(q.footnotes, 1)
  assert.ok(q.formulas >= 1, '应识别公式块')
  assert.equal(q.scannedRatio, 0.1)
  assert.ok(q.mapCaptions.includes('政区') && q.mapCaptions.includes('示意图'))
  assert.ok(q.majorTopics.includes('党史') && q.majorTopics.includes('国界'))
  assert.ok(q.warnings.some(w => w.includes('审图号')), '地图图注应触发审图号预警')
  assert.ok(q.warnings.some(w => w.includes('备案')), '重大选题应触发备案预警')
  // 预警文案不下结论
  assert.ok(!/已核实|伪造|不存在/.test(q.warnings.join('')))
  // 确定性
  assert.deepEqual(q0Summary(parsed as never, 'x.docx'), q)
})

test('compileSpecToFormatRequest：关键词 → F-* 同源规则；显式规则号优先；未知规则告警；空规范被拒', () => {
  const a = compileSpecToFormatRequest('本社体例：引号统一为中文弯引号；数字加千分位。', { requestId: 'r1', sourceFile: 'spec.md' })
  assert.ok(a.ruleIds.includes('F-QUOTE-CURLY') && a.ruleIds.includes('F-NUM-THOUSAND'))
  assert.equal(a.sourceFile, 'spec.md')

  const b = compileSpecToFormatRequest('只做 F-DATE-FORMAT 与 F-ELLIPSIS。', { requestId: 'r2', sourceFile: 'spec.txt' })
  assert.deepEqual(b.ruleIds, ['F-DATE-FORMAT', 'F-ELLIPSIS'])

  const c = compileSpecToFormatRequest('F-NOT-A-RULE 与引号统一', { requestId: 'r3', sourceFile: 's.md' })
  assert.ok(c.warnings.some(w => w.includes('F-NOT-A-RULE')))
  assert.ok(c.ruleIds.includes('F-QUOTE-CURLY'))

  assert.throws(() => compileSpecToFormatRequest('这份规范什么规则都没说。', { requestId: 'r4', sourceFile: 's.md' }),
    (e: any) => e.code === 'FORMAT_REQUEST_INVALID')
})

// ---------------------------------------------------------------- ② 审校结果页

test('严格纯两栏：左 62% / 右 38%；无第三栏容器', () => {
  const html = renderWorkspaceHtml(mkState(6))
  assert.ok(VIEWER_STYLE.includes('#left{flex:0 0 62%;max-width:62%}'))
  assert.ok(VIEWER_STYLE.includes('#right{flex:0 0 38%;max-width:38%}'))
  assert.ok(html.includes('<section id="left"') && html.includes('<section id="right"'))
  // 顶层 main 下只有 left / right 两个 section
  const main = html.slice(html.indexOf('<main>'), html.indexOf('</main>'))
  assert.equal((main.match(/<section id=/g) ?? []).length, 2, 'main 下只有 left / right 两个栏容器')
  assert.ok(main.includes('<section id="left"') && main.includes('<section id="right"'))
})

test('顶栏：内容质量红线与 CY/T 266 差错率**分立展示**；全书覆盖声明；待核单列', () => {
  const st = mkState(4)
  st.effective.comments[0]!.severity = 'BLOCKER'
  st.effective.comments[1]!.severity = 'CRITICAL'
  st.effective.comments[2]!.triage = 'risk'
  st.effective.comments[2]!.actionPolicy = 'risk'
  st.effective.comments[2]!.suggestedEdit = null
  const html = renderWorkspaceHtml(st)
  const red = html.slice(html.indexOf('id="tb-redline"'), html.indexOf('id="tb-errorrate"'))
  const rate = html.slice(html.indexOf('id="tb-errorrate"'), html.indexOf('id="tb-coverage"'))
  assert.ok(red.includes('内容质量红线') && red.includes('一票否决'), '红线区应独立且触发一票否决')
  assert.ok(!red.includes('差错率'), '红线区不得混入差错率')
  assert.ok(rate.includes('CY/T 266') && rate.includes('‱'), '差错率区应独立展示 ‱')
  assert.ok(!rate.includes('红线'), '差错率区不得混入红线')
  assert.ok(html.includes('id="tb-coverage"') && html.includes('100% 全文呈现'))
  assert.ok(html.includes('待核 1 条（只进待核清单，不计入差错率）'))
  // 纯函数口径
  const r = redlineSummary(st)
  assert.equal(r.blockers, 1)
  assert.equal(r.criticals, 1)
  assert.equal(r.veto, true)
  assert.equal(r.risk, 1)
  assert.equal(coverageStatement(st).complete, true)
})

test('500+ 批注按章分片：首片直出、其余 data-lazy；块与卡片总数不丢（不截断）', () => {
  const st = mkState(520, 12)
  const html = bodyOnly(renderWorkspaceHtml(st))
  const chunks = html.match(/class="cardchunk"/g) ?? []
  const lazy = html.match(/data-lazy="1"/g) ?? []
  assert.equal(chunks.length, 12, `应按章分片（实际 ${chunks.length} 片）`)
  // 43~44 条/章 < 100 → 每章 1 片，无需懒挂载；分片数 = 章数
  assert.equal(lazy.length, 0)
  // 每章 43~44 条 → 每章 1 片（< CARD_CHUNK_SIZE）；条数不丢
  assert.equal((html.match(/class="card"/g) ?? []).length, 520, '520 条卡片必须全部在 HTML 里（分片 ≠ 截断）')
  assert.equal((html.match(/<mark /g) ?? []).length, 520)
  // 左栏全文完整（24 块）
  assert.equal((html.match(/class="blk/g) ?? []).length, st.bm.blocks.length)
  // 分片纯函数
  assert.deepEqual(chunkIndexes([1, 2, 3, 4, 5], 2), [[1, 2], [3, 4], [5]])
  assert.deepEqual(chunkIndexes([], 100), [])
  assert.equal(CARD_CHUNK_SIZE, 100)
})

test('单章超 500 条 → 该章切成多片（分片按章内 100 条）', () => {
  const st = mkState(0, 1)
  const comments: ReviewComment[] = []
  for (let i = 0; i < 520; i += 1) {
    comments.push(mkComment({
      commentId: `c-${i}`, policy: 'auto',
      location: { book: { chapterId: 'ch01', blockId: `ch01.b00${(i % 2) + 1}`, charStart: 0, charEnd: 2, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } },
    }))
  }
  st.effective.comments = comments
  const groups = chapterGroups(st, comments)
  assert.equal(groups.length, 1)
  assert.equal(groups[0]!.cardIndexes.length, 520)
  const html = bodyOnly(renderWorkspaceHtml(st))
  assert.equal((html.match(/class="cardchunk"/g) ?? []).length, 6, '520 条 → 6 片')
  assert.equal((html.match(/data-lazy="1"/g) ?? []).length, 5)
  assert.equal((html.match(/class="card"/g) ?? []).length, 520)
})

test('章节目录跳锚：每章一个 .chnav + 左栏 .chsec[data-chapter]', () => {
  const st = mkState(6, 3)
  const html = renderWorkspaceHtml(st)
  for (const id of ['ch01', 'ch02', 'ch03']) {
    assert.ok(html.includes(`data-jump="${id}"`), `缺章节目录 ${id}`)
    assert.ok(html.includes(`class="chsec" data-chapter="${id}"`), `缺左栏章容器 ${id}`)
  }
  assert.ok(VIEWER_SCRIPT.includes('function jumpChapter'))
})

test('「全文修改 (3处)」只出现在 A 类（auto + 有替换文本）；B/C/risk 不出现；N 为真实同规则同 old→new 计数', () => {
  const st = mkState(0, 1)
  st.effective.comments = [
    mkComment({ commentId: 'c-auto', policy: 'auto' }),
    mkComment({ commentId: 'c-auto2', policy: 'auto' }),
    mkComment({ commentId: 'c-auto3', policy: 'auto', location: { book: { chapterId: 'ch01', blockId: 'ch01.b002', charStart: 0, charEnd: 2, quoteSelector: { exact: '做为', prefix: '', suffix: '' } } } }),
    mkComment({ commentId: 'c-confirm', policy: 'confirm' }),
    mkComment({ commentId: 'c-advice', policy: 'advice' }),
    mkComment({ commentId: 'c-risk', policy: 'risk', triage: 'risk', suggestedEdit: null }),
  ]
  const html = renderWorkspaceHtml(st)
  const card = (id: string) => html.slice(html.indexOf(`id="card-c-${id}"`), html.indexOf('</div></div>', html.indexOf(`id="card-c-${id}"`)) + 12)
  // M-1：真实 N（同 ruleId + 同 old→new 的可批量条目=3）而不是字面 N处
  assert.ok(card('c-auto').includes('全文修改 (3处)'), '应显示真实统计 3 处')
  assert.ok(card('c-auto2').includes('全文修改 (3处)'))
  assert.ok(card('c-auto3').includes('全文修改 (3处)'))
  assert.ok(!html.includes('全文修改 (N处)'), '不得再出现字面 N处')
  assert.ok(!card('c-confirm').includes('全文修改'), 'B 类不得全文替换')
  assert.ok(!card('c-advice').includes('全文修改'))
  assert.ok(!card('c-risk').includes('全文修改'))
  assert.ok(VIEWER_SCRIPT.includes('function batchSame'))
  // 数据里 batchIds 是整组 3 条
  const m = /"batchIds":(\[[^\]]*\])/.exec(html)
  assert.ok(m, 'DATA 应带 batchIds')
  assert.equal((JSON.parse(m![1]!) as string[]).length, 3)
})

test('零 innerHTML：脚本与样式里不出现 innerHTML / outerHTML / insertAdjacentHTML / document.write', () => {
  for (const src of [VIEWER_SCRIPT, VIEWER_STYLE]) {
    assert.ok(!/innerHTML/.test(src), '不得用 innerHTML')
    assert.ok(!/outerHTML/.test(src))
    assert.ok(!/insertAdjacentHTML/.test(src))
    assert.ok(!/document\.write/.test(src))
  }
  const html = renderWorkspaceHtml(mkState(4))
  assert.equal((html.match(/<script\b/g) ?? []).length, 2)
  assert.ok(!/<link\b/i.test(html))
  assert.ok(!/https?:\/\//.test(html))
})

// ---------------------------------------------------------------- ③ 双栏对齐

test('alignScrollTop：两侧对应项落在同一水平线；下限 0；非法输入不乱滚', () => {
  const r = alignScrollTop({ sourceTop: 1000, sourceScrollTop: 0, targetTop: 800, targetScrollTop: 0, viewportHeight: 1000 })
  // M-5：只滚对侧（target），被点击侧（source）原样不动 → 不抖
  assert.equal(r.source, 0, '被点击侧 scrollTop 不得被改写')
  assert.equal(r.target, 800 - 300)
  // 下限 0
  assert.equal(alignScrollTop({ sourceTop: 10, sourceScrollTop: 0, targetTop: 5, targetScrollTop: 0, viewportHeight: 1000 }).target, 0)
  // 自定义 anchorRatio
  assert.equal(alignScrollTop({ sourceTop: 500, sourceScrollTop: 0, targetTop: 500, targetScrollTop: 0, viewportHeight: 1000, anchorRatio: 0.5 }).target, 0)
  // 非法输入 → 保持当前 scrollTop
  assert.deepEqual(
    alignScrollTop({ sourceTop: NaN, sourceScrollTop: 12, targetTop: 3, targetScrollTop: 34, viewportHeight: 100 }),
    { source: 12, target: 34 },
  )
})

test('双栏对齐接线：点左栏 mark → 右栏 scrollTop 被改写（脚本含 alignPanes + contentTop + scrollTop 赋值）', () => {
  assert.ok(VIEWER_SCRIPT.includes('function alignPanes'))
  assert.ok(VIEWER_SCRIPT.includes('function contentTop'))
  assert.ok(/tgtPane\.scrollTop=/.test(VIEWER_SCRIPT), '必须写对侧栏 scrollTop')
  // M-5 不抖：alignPanes 只写对侧栏，不得写被点击侧
  assert.ok(!/srcPane\.scrollTop\s*=/.test(VIEWER_SCRIPT), '不得重滚被点击侧（视觉抖动）')
  assert.ok(/tgtPane\.scrollTop\s*=/.test(VIEWER_SCRIPT))
  assert.ok(VIEWER_SCRIPT.includes("closest('mark')"), '点左栏高亮要触发对齐')
  assert.ok(VIEWER_SCRIPT.includes('ensureCardMounted'), '点左栏时若卡片在懒挂载片里要先挂载')
  // 脚本仍可解析
  new Function(VIEWER_SCRIPT)
})

test('分片懒挂载：脚本含 mountNextChunk，且滚动到末尾时挂下一片', () => {
  assert.ok(VIEWER_SCRIPT.includes('function mountNextChunk'))
  assert.ok(VIEWER_SCRIPT.includes("querySelector('.cardchunk[data-lazy=\"1\"]')"))
  new Function(VIEWER_SCRIPT)
})

// ---------------------------------------------------------------- ④ server 路由

async function withServer(
  opts: { outDir?: string; allowEmpty?: boolean } = {},
  fn: (srv: ViewerServer, dir: string, post: (p: string, b: unknown) => Promise<{ status: number; json: any }>) => Promise<void>,
): Promise<void> {
  const dir = opts.outDir ?? mkdtempSync(join(tmpdir(), 'br-wb-'))
  const srv = await createViewerServer({ outDir: dir, allowEmpty: opts.allowEmpty ?? true })
  const base = srv.url.replace(/\/$/, '')
  const post = async (p: string, b: unknown) => {
    const r = await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) })
    return { status: r.status, json: await r.json() as any }
  }
  try {
    await fn(srv, dir, post)
  } finally {
    await srv.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
}

function mkOutDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'br-wb-out-'))
  const bm = mkState(2, 1).bm
  const review = {
    schemaVersion: 'bookreview/1.7', bookId: 'book-wb', bookTitle: '工作台样书', asOf: '2026-12-21',
    dataAsOf: null, staleAtReview: false, asOfStale: false,
    verdict: { level: '小修', confidence: '低', basis: [] },
    comments: [mkComment({ commentId: 'c-1', policy: 'auto' })],
    stats: {}, effectiveOf: null, appliedActions: 0,
  } as unknown as ReviewDocument
  writeFileSync(join(dir, 'review.json'), JSON.stringify(review, null, 2), 'utf8')
  writeFileSync(join(dir, 'bookmap.json'), JSON.stringify(bm, null, 2), 'utf8')
  writeFileSync(join(dir, 'actions.jsonl'), '', 'utf8')
  return dir
}

test('/api/user-prompt：写入 runtime.json（含文本与标签）；超限裁剪在响应里如实披露', async () => {
  await withServer({}, async (_srv, dir, post) => {
    const r = await post('/api/user-prompt', { text: '请重点核查第三章表格', tags: ['cross-chapter-data'] })
    assert.equal(r.status, 200)
    assert.ok(r.json.chars > 0)
    assert.deepEqual(r.json.tagIds, ['cross-chapter-data'])
    const rt = JSON.parse(readFileSync(join(dir, '.workspace', 'runtime.json'), 'utf8'))
    assert.ok(rt.userPrompt.includes('跨章数据与表格'))
    assert.ok(rt.userPrompt.includes('请重点核查第三章表格'))
    assert.deepEqual(rt.userPromptTags, ['cross-chapter-data'])
    assert.ok(typeof rt.userPromptAt === 'string')
    // 第二次写入覆盖
    const r2 = await post('/api/user-prompt', { text: '改用新指令', tags: [] })
    assert.equal(r2.status, 200)
    const rt2 = JSON.parse(readFileSync(join(dir, '.workspace', 'runtime.json'), 'utf8'))
    assert.equal(rt2.userPrompt, '改用新指令')
  })
})

test('/api/spec：上传规范 → 编译为 F-* 规则 + 落 request.json；空规范 400', async () => {
  await withServer({}, async (_srv, dir, post) => {
    const text = '本社体例：引号统一；千分位。'
    const r = await post('/api/spec', { fileName: '体例.md', contentBase64: Buffer.from(text, 'utf8').toString('base64') })
    assert.equal(r.status, 200)
    assert.ok(r.json.ruleIds.includes('F-QUOTE-CURLY') && r.json.ruleIds.includes('F-NUM-THOUSAND'))
    assert.ok(existsSyncSafe(join(dir, '.workspace', 'specs', `${r.json.requestId}.request.json`)))
    // 不支持的扩展名
    const bad = await post('/api/spec', { fileName: 'x.exe', contentBase64: Buffer.from('x').toString('base64') })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.error.code, 'UPLOAD_BAD_EXT')
    // 规范里没有任何规则 → 400
    const empty = await post('/api/spec', { fileName: 'x.md', contentBase64: Buffer.from('这份规范什么都没说。', 'utf8').toString('base64') })
    assert.equal(empty.status, 400)
    assert.equal(empty.json.error.code, 'FORMAT_REQUEST_INVALID')
  })
})

test('/api/q0：未上传 → 400；已上传 → 200 + Q0 摘要字段', async () => {
  await withServer({}, async (_srv, _dir, post) => {
    const miss = await post('/api/q0', { fileName: 'nope.docx' })
    assert.equal(miss.status, 400)
    assert.equal(miss.json.error.code, 'UPLOAD_NOT_FOUND')

    const up = await post('/api/upload', { fileName: 's.md', contentBase64: Buffer.from('# 第一章\n\n正文一段。\n', 'utf8').toString('base64') })
    assert.equal(up.status, 200)
    const q = await post('/api/q0', { fileName: up.json.fileName })
    assert.equal(q.status, 200)
    assert.equal(q.json.fileName, 's.md')
    assert.ok(q.json.blocks >= 1 && q.json.chars > 0)
    assert.equal(typeof q.json.garbledRate, 'number')
    assert.ok(Array.isArray(q.json.warnings))
  })
})

test('/api/workflow：format-before-fix 被状态机拒（FORMAT_BEFORE_FIX）；fix 之后才放行', async () => {
  const dir = mkOutDir()
  await withServer({ outDir: dir, allowEmpty: false }, async (_srv, d, post) => {
    const a = await post('/api/workflow', {})
    assert.equal(a.status, 200)
    assert.equal(a.json.workflow.currentStage, 'upload')

    // 直接进 format → 拒
    const bad = await post('/api/workflow', { stage: 'format', formatEnabled: true })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.error.code, 'FORMAT_BEFORE_FIX', '未 fix 进 format 必须报 FORMAT_BEFORE_FIX')

    await post('/api/workflow', { stage: 'review' })
    await post('/api/workflow', { stage: 'fix' })
    // fix 之后但未显式开启 → 开关拒绝
    const off = await post('/api/workflow', { stage: 'format' })
    assert.equal(off.status, 400)
    assert.equal(off.json.error.code, 'WORKFLOW_FORMAT_DISABLED')
    const ok = await post('/api/workflow', { stage: 'format', formatEnabled: true })
    assert.equal(ok.status, 200)
    assert.equal(ok.json.workflow.formatDone, true)
    // 落盘状态一致
    assert.equal(loadWorkflowState(d)!.currentStage, 'format')
  })
})

test('/api/delivery：内外双交付物登记进 workflow-state.json', async () => {
  const dir = mkOutDir()
  await withServer({ outDir: dir, allowEmpty: false }, async (_srv, d, post) => {
    const i = await post('/api/delivery', { kind: 'internal', artifacts: ['全书严审报告.md', 'audit.json'] })
    assert.equal(i.status, 200)
    assert.equal(i.json.workflow.deliveries.internal.includesInternal, true)
    const e = await post('/api/delivery', { kind: 'external', artifacts: ['作者退改沟通清单.zip'] })
    assert.equal(e.json.workflow.deliveries.external.includesInternal, false)
    const wf = loadWorkflowState(d)!
    assert.deepEqual(wf.deliveries.external!.artifacts, ['作者退改沟通清单.zip'])
    assert.ok(e.json.summary.includes('internal+external'))
  })
})

test('/api/recheck：incremental 未填 reason → 400；填了才出计划', async () => {
  const dir = mkOutDir()
  await withServer({ outDir: dir, allowEmpty: false }, async (_srv, _d, post) => {
    const bad = await post('/api/recheck', { mode: 'incremental', scope: 'all' })
    assert.equal(bad.status, 400)
    assert.equal(bad.json.error.code, 'RECHECK_REASON_REQUIRED')
    const ok = await post('/api/recheck', { mode: 'incremental', scope: 'all', reason: '未改动章节豁免' })
    assert.equal(ok.status, 200)
    assert.ok(Array.isArray(ok.json.plan.reviewChapterIds))
    assert.ok(Array.isArray(ok.json.plan.exemptions))
  })
})

test('/api/open：历史书稿打开；不存在的 bookId → 400 NO_REVIEW', async () => {
  const dir = mkOutDir()
  mkdirSync(join(dir, '.workspace', 'runs'), { recursive: true })
  await withServer({ outDir: dir, allowEmpty: false }, async (_srv, d, post) => {
    const miss = await post('/api/open', { bookId: 'nope' })
    assert.equal(miss.status, 400)
    assert.equal(miss.json.error.code, 'NO_REVIEW')
  })
})

test('listHistory：runs/ 下的书稿按 bookId 升序；resumable = 有检查点；坏目录 → 空数组', () => {
  const dir = mkdtempSync(join(tmpdir(), 'br-hist-'))
  try {
    assert.deepEqual(listHistory(dir), [])
    mkdirSync(join(dir, 'runs', 'b2'), { recursive: true })
    mkdirSync(join(dir, 'runs', 'b1', 'checkpoint'), { recursive: true })
    writeFileSync(join(dir, 'runs', 'b1', 'bookmap.json'), JSON.stringify({ title: '甲书', sourcePath: '/x.docx' }), 'utf8')
    writeFileSync(join(dir, 'runs', 'b1', 'checkpoint', 'S2_x.json'), '{}', 'utf8')
    writeFileSync(join(dir, 'runs', 'b1', 'workflow-state.json'), JSON.stringify({ currentStage: 'fix' }), 'utf8')
    const h = listHistory(dir)
    assert.deepEqual(h.map(x => x.bookId), ['b1', 'b2'])
    assert.equal(h[0]!.title, '甲书')
    assert.equal(h[0]!.resumable, true)
    assert.equal(h[0]!.checkpoints, 1)
    assert.equal(h[0]!.stage, 'fix')
    assert.equal(h[0]!.hasReview, false)
    assert.equal(h[1]!.resumable, false)
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
})

test('无「三审 / 签核 / 审批」角色与流程：工作台与状态机只有单编辑直线流程', () => {
  const html = renderWorkspaceHtml(mkState(3))
  // 页面上不出现审批动作按钮（只有 修改 / 全文修改 / 跳过 / 标为已看 / 批量修改）
  assert.ok(!/data-act="approve"|data-act="sign"|data-act="signoff"/.test(html))
  const wf = initWorkflowState('b', '2026-12-21T00:00:00.000Z')
  assert.deepEqual(Object.keys(wf).sort(), ['bookId', 'completed', 'currentStage', 'deliveries', 'fixDone', 'formatDone', 'rechecks', 'updatedAt', 'version'])
  const fixedState = markFixDone(wf, '2026-12-21T00:00:00.000Z')
  assert.equal(fixedState.fixDone, true)
})

/** 去掉 <style> / <script>（内联 CSS / JS 里也含 data-lazy="1" 等字面量，计数前必须剥离）。 */
function bodyOnly(html: string): string {
  return html.replace(/<style>[\s\S]*?<\/style>/g, '').replace(/<script[\s\S]*?<\/script>/g, '')
}

function existsSyncSafe(p: string): boolean {
  try {
    return readFileSync(p, 'utf8').length >= 0
  } catch {
    return false
  }
}
