/**
 * src/viewer/render.ts —— 双栏编辑工作台的单文件 HTML 渲染（v1.7 §8A）。
 *
 * 硬约束：
 *  - 单文件：内联 `<style>` + 内联 `<script>`，**无任何外链 / CDN / 外部字体**；
 *  - 所有文本一律 HTML 转义（注入 `<script>` 的摘要不得产生第二个 script 标签）；
 *  - 左栏块容器 `div.blk[data-block][contenteditable=true]`，前端 JS 拦截跨块 / 结构级操作并提示「结构级修改请用 Word」；
 *  - 右栏按钮严格按 actionPolicy 渲染（hint 禁用词行不出现「修改」；advice 置灰；risk 只有「标为已看」）；
 *  - 「格式调整」页签不出现 severity / confirmState / 审校三按钮，唯一写入口 POST /api/format/decision；
 *  - 提交体只含 ActionRecord 字段（source:'ui', actor:'editor'），成功后 `location.reload()`。
 */
import type { BookBlock, ReviewComment } from '../contracts.ts'
import type { PaneBlock, ViewerState as BaseViewerState } from './state.ts'
import type { PdfBboxSidecar } from '../doc/pdf-annotate.ts'

/**
 * v2.0 R2-03：工作台状态 + 可选的 PDF 坐标表。
 * 不修改 `state.ts`（契约冻结），由 render.ts 在消费端扩展类型；server.ts 传入时结构兼容即可。
 */
export type ViewerState = BaseViewerState & {
  pdfBbox?: PdfBboxSidecar | null
  /** v2.0 §3.5 ①：首页「本机历史书稿」列表（server 注入；缺省空） */
  history?: readonly { bookId: string; title: string; resumable: boolean; checkpoints: number; stage: string | null }[]
}
import { CARD_CHUNK_SIZE, chapterGroups, chunkIndexes, counts, coverageStatement, paneBlocks, redlineSummary, visibleComments, workLoc } from './state.ts'
import { batchGroups, lastUndoTarget, statsTexts, uiSnapshot, viewerStats } from './state.ts'
import type { ViewerStats } from './state.ts'
import { computeErrorRate } from '../compliance/rules.ts'
import { USER_PROMPT_MAX_CHARS, USER_PROMPT_TAGS } from './upload.ts'
import { categoryLabel, editorLabel, editorOrigin, editorStateLabel, editorTriage } from '../report/labels.ts'
import { severityBadgeHtml } from '../report/tokens.ts'
import { VIEWER_SCRIPT as SCRIPT, VIEWER_STYLE as STYLE, PDF_OVERLAY_CSS } from './app.ts'
import { myersDiff } from '../mechanical/myers-diff.ts'

const CIRCLED = '①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳'

export function esc(s: unknown): string {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/** 偏移落在代理对中间时向内收 1（UTF-16 边界保护）。 */
function safeBounds(text: string, start: number, end: number): { start: number; end: number } {
  let s = Math.max(0, Math.min(text.length, Math.floor(start)))
  let e = Math.max(s, Math.min(text.length, Math.floor(end)))
  if (s > 0 && s < text.length) {
    const c = text.charCodeAt(s), p = text.charCodeAt(s - 1)
    if (c >= 0xdc00 && c <= 0xdfff && p >= 0xd800 && p <= 0xdbff) s += 1 // start 在低代理 → 向内收
  }
  if (e > 0 && e < text.length) {
    const c = text.charCodeAt(e - 1), n = text.charCodeAt(e)
    if (c >= 0xd800 && c <= 0xdbff && n >= 0xdc00 && n <= 0xdfff) e -= 1 // end 在低代理中间 → 向内收
  }
  if (e < s) e = s
  return { start: s, end: e }
}

function badge(index: number): string {
  return index >= 1 && index <= CIRCLED.length ? CIRCLED[index - 1]! : `(${index})`
}

function blockInner(block: BookBlock, marks: PaneBlock['marks']): string {
  const text = block.text ?? ''
  let out = ''
  let cursor = 0
  for (const m of marks) {
    const b = safeBounds(text, Math.max(cursor, m.start), m.end)
    if (b.start < cursor) continue
    out += esc(text.slice(cursor, b.start))
    // M-4：mark 上带依据标准标签（ruleId / 依据标准），title 放完整依据说明
    out += `<mark data-cid="c-${esc(m.commentId)}" class="${esc(m.state)}" data-basis="${esc(m.basisTag)}" title="${esc(m.basisFull)}">` +
      `${esc(text.slice(b.start, b.end))}<sup class="ix">${badge(m.index)}</sup><span class="basis">${esc(m.basisTag)}</span></mark>`
    cursor = b.end
  }
  out += esc(text.slice(cursor))
  return out
}

function blockHtml(pb: PaneBlock): string {
  const b = pb.block
  const inner = blockInner(b, pb.marks)
  let body: string
  if (b.type === 'heading') {
    const lvl = Math.max(1, Math.min(6, b.headingLevel ?? 1))
    body = `<div class="hd h${lvl}">${inner}</div>`
  } else if (b.type === 'table') {
    body = `<pre class="tbl">${inner}</pre>`
  } else if (b.type === 'footnote' || b.type === 'reference') {
    body = `<div class="small">${inner}</div>`
  } else {
    body = `<div class="para">${inner}</div>`
  }
  const cls = b.excluded ? `blk ex-${esc(b.excluded)}` : 'blk'
  return `<div class="${cls}" data-block="${esc(b.blockId)}" data-type="${esc(b.type)}" contenteditable="true">${body}</div>`
}

function isHintLegit(c: ReviewComment): boolean {
  return c.ruleTag === 'banned_word_legit_quote' && c.triage === 'hint'
}

function basisText(c: ReviewComment): string {
  const parts: string[] = []
  const b = c.basis ?? {}
  if (b.ruleId) parts.push(`规则 ${b.ruleId}`)
  if (b.lexiconEntry) parts.push(`词表 ${b.lexiconEntry}`)
  if (b.ledgerRef) parts.push(`账本 ${b.ledgerRef}`)
  if (b.pack) parts.push(`知识包条目 ${b.pack.refText ?? b.pack.entryId ?? ''}`)
  if (parts.length === 0) parts.push('无依据')
  return parts.join(' · ')
}

/** M-3：confirmState 的编辑语（两层正交状态里的「确认态」）。 */
function confirmLabel(c: ReviewComment): string {
  if (c.actionPolicy !== 'confirm') return ''
  if (c.confirmState === 'confirmed') return '已确认'
  if (c.confirmState === 'rejected') return '已否'
  return '待确认'
}

function buttonsHtml(c: ReviewComment): string {
  const p = c.actionPolicy
  // M-4：按钮文案「不修改」→「跳过」（v2.0 §3.5 ②）
  if (p === 'risk') return `<button class="btn" data-act="seen">标为已看</button>`
  if (p === 'advice') return `<button class="btn" disabled>修改（无替换文本）</button><button class="btn" data-act="dismiss">跳过</button>`
  if (p === 'confirm' && isHintLegit(c)) {
    return `<button class="btn" data-act="dismiss">确认无误（封案）</button><button class="btn" data-act="mark_needs_fix">改为需修改</button>`
  }
  if (!c.suggestedEdit) return `<button class="btn" disabled>修改（无替换文本）</button><button class="btn" data-act="dismiss">跳过</button>`
  return `<button class="btn" data-act="adopt">修改</button><button class="btn" data-act="dismiss">跳过</button>`
}

/**
 * M-4：右栏 Myers 红绿逐字 Diff（复用 src/mechanical/myers-diff.ts，零独立 diff 实现）。
 * 旧文本 = 条目锚定的原文引文（quoteSelector.exact）；新文本 = suggestedEdit.text。
 * 返回 null 表示没有可比较的文本（不出 Diff）。
 */
export function myersDiffHtml(oldText: string, newText: string): string | null {
  const a = String(oldText ?? '')
  const b = String(newText ?? '')
  if (a === '' && b === '') return null
  if (a === b) return `<span class="d-eq">${esc(a)}</span>`
  if (a.length > 600 || b.length > 600) {
    // 长段落不做逐字 diff（避免 O(n*m) 卡渲染）；只列旧→新
    return `<span class="d-del">${esc(a)}</span><span class="d-ins">${esc(b)}</span>`
  }
  const d = myersDiff(a, b)
  let out = ''
  for (const op of d.ops) {
    if (op.kind === 'equal') out += `<span class="d-eq">${esc(op.text)}</span>`
    else if (op.kind === 'delete') out += `<span class="d-del">${esc(op.text)}</span>`
    else out += `<span class="d-ins">${esc(op.text)}</span>`
  }
  return out
}

function cardHtml(state: ViewerState, c: ReviewComment, index: number, batchCount = 0): string {
  const book = c.location?.book
  const chapter = state.bm.chapters.find(ch => ch.chapterId === book?.chapterId)
  const pos = `${chapter ? chapter.title : book?.chapterId ?? '未知章'} · ${book?.blockId ?? ''}`
  const issue = (c.summary ?? '').trim()
  const basisStr = basisText(c)
  // 去重：剥离 bodyMarkdown 开头与 summary 完全相同的首段，跳过与 summary/依据 完全冗余的 evidence
  let bodyRest = (c.bodyMarkdown ?? '').trim()
  if (issue && bodyRest === issue) {
    bodyRest = ''
  } else if (issue && bodyRest.startsWith(issue)) {
    bodyRest = bodyRest.slice(issue.length).replace(/^[\s\n：:；;。]+/, '').trim()
  }
  const extraEv = (c.evidence ?? []).flatMap((e) => {
    const cl = (e.claim ?? '').trim()
    const sup = (e.support ?? '').trim()
    if (!cl && !sup) return []
    if (cl === issue && (!sup || basisStr.includes(sup))) return []
    if (cl === issue) return [`证据：${sup}`]
    return [sup ? `证据：${cl} ← ${sup}` : `证据：${cl}`]
  })
  const why = [bodyRest, basisStr ? `依据：${basisStr}` : '', ...extraEv].filter(Boolean).join('\n')
  const sug = c.suggestedEdit
    ? (c.suggestedEdit.kind === 'delete'
        ? '建议：删除此处文本'
        : c.suggestedEdit.kind === 'insert'
          ? `建议插入：${c.suggestedEdit.text}`
          : `建议改为：${c.suggestedEdit.text}`)
    : c.advice ? `修改方向：${c.advice}` : '建议：无直接替换文本'
  const pending = c.editorState === 'open' || c.editorState === 'stale'
  // M-1：全文修改只在「A 类 + 有替换文本 + 非核心部位 + 非涉政」时出现（batchGroups 判定），
  // 括号里是真实统计出的同规则同 old→new 可批量条目的 N 处，不是字面 N处。
  const canBatch = batchCount >= 1
  // M-4 + P1-5：Myers 红绿逐字 Diff（insert 保留原文并标绿插入；无 suggestedEdit 的 KB-CITE-DIFF 用权威原文对照）
  const exactTxt = book?.quoteSelector?.exact ?? ''
  const diff = c.suggestedEdit
    ? (c.suggestedEdit.kind === 'insert'
        ? `<span class="d-eq">${esc(exactTxt)}</span><span class="d-ins">${esc(c.suggestedEdit.text)}</span>`
        : myersDiffHtml(exactTxt, c.suggestedEdit.text))
    : (c.basis?.ruleId === 'KB-CITE-DIFF' && c.basis.pack?.refText ? myersDiffHtml(exactTxt, c.basis.pack.refText) : null)
  // M-3：两层正交状态（判定 × 处置）+ confirmState
  const confirm = confirmLabel(c)
  const stateLine = `<span class="state s-verdict">判定：${esc(editorLabel(c.severity))} · ${esc(editorTriage(c.triage))}</span>` +
    `<span class="state s-dispose">处置：${esc(editorStateLabel(c.editorState))}${confirm ? ` · ${esc(confirm)}` : ''}</span>` +
    `<span class="state s-origin">${esc(editorOrigin(c.origin))}</span>`
  return [
    `<div class="card" id="card-c-${esc(c.commentId)}" data-cid="c-${esc(c.commentId)}" data-chapter="${esc(book?.chapterId ?? '')}" data-triage="${esc(c.triage)}" data-sev="${esc(c.severity)}" data-cat="${esc(c.category)}" data-ix="${index}" data-state="${esc(c.editorState)}"${canBatch ? ` data-batchable="1" data-batchcount="${batchCount}"` : ''}>`,
    `<div class="seg pos"><span class="no">${badge(index)}</span> 位置：${esc(pos)}</div>`,
    // 严重度三重编码（色 + 形状 + 标签），与报告 HTML 同一套 token / CSS
    `<div class="sev-line">${severityBadgeHtml(c.severity, esc(editorLabel(c.severity)))}<span class="state">${esc(editorTriage(c.triage))} · ${esc(categoryLabel(c.category))}</span></div>`,
    `<div class="seg issue">问题：${esc(issue)}</div>`,
    why ? `<div class="seg why">原因与依据：${esc(why)}</div>` : '',
    diff ? `<div class="seg diff">逐字 Diff：<span class="diff-body">${diff}</span></div>` : '',
    `<div class="seg sug">${esc(sug)}`,
    `<div class="seg states" data-dual="1">${stateLine}</div>`,
    pending ? `<span class="btns">${buttonsHtml(c)}${canBatch ? `<button class="btn btn-all" data-act="batch_same" data-cid="c-${esc(c.commentId)}" data-batchcount="${batchCount}" title="将全书中与本条完全相同的 ${batchCount} 处同类问题一次性批量修改">同类批量·全文修改 (${batchCount}处)</button>` : ''}</span>` : '',
    `</div></div>`,
  ].join('')
}

/**
 * 「新建审阅」页签（方案 §8A 未定义，属新增；见 DECISIONS D-049）。
 *
 * 只做三件事：选文件 → 选 arm / 精度 / 端点 → 发起。**不显示任何审校按钮**（本页无 severity /
 * confirmState），唯一写入口是 `POST /api/upload` + `POST /api/review`。
 * apiKey 只走服务端环境变量，**不提供输入框**（避免经浏览器泄露）。
 */
/**
 * 首页 · 书稿与格式规范上传栏（v2.0 §3.5 ①，**默认首屏**）。
 *
 * 三块：
 *  ① 书稿主上传栏（.docx/.pdf/.epub/.md/.txt/.tex，≤32MB）→ 上传后出 Q0 体检摘要；
 *  ② 可选「格式修改规范上传栏」（.md/.txt/.docx/.json → 编译为 §8C 同源格式规则）；
 *  ③ userPrompt「对文稿的额外修改建议」：2,000 字文本框 + 快捷标签（记入 runtime.json，注入 S4/S6）。
 * 下方：历史书稿列表 + 断点续跑入口（由 server 注入 `history`）。
 *
 * 本页**不显示任何审校按钮**（无 severity / confirmState）；唯一写入口是 /api/upload、/api/spec、
 * /api/user-prompt 与 /api/review。API Key 只走服务端环境变量，**不提供输入框**。
 */
function homeHtml(history: readonly { bookId: string; title: string; resumable: boolean; checkpoints: number; stage: string | null }[]): string {
  const tags = USER_PROMPT_TAGS.map(t =>
    `<label class="up-tag"><input type="checkbox" data-tag="${esc(t.id)}"> + ${esc(t.label)}</label>`).join('')
  const rows = history.length === 0
    ? '<div class="small">本机还没有审过的书稿。</div>'
    : `<div class="hist-grid">${history.map(h =>
      `<div class="hist-card" data-book="${esc(h.bookId)}">` +
      `<div class="hname">${esc(h.title)}</div>` +
      `<div class="small">${esc(h.stage ?? '已完成审校')}</div>` +
      `<div class="hist-act">` +
      (h.resumable
        ? `<button class="btn btn-primary" data-resume="${esc(h.bookId)}">断点续跑（已落 ${h.checkpoints} 个检查点）</button>`
        : `<button class="btn btn-primary" data-open="${esc(h.bookId)}">进入两栏审校结果 →</button>`) +
      `</div></div>`).join('')}</div>`
  return [
    '<div class="up">',
    '<div class="up-card">',
    '<div class="up-head">',
    '<div>',
    '<div class="up-title">上传书稿，全面严格审查整本书</div>',
    '<div class="up-hint">支持 .docx / .pdf / .epub / .md / .txt / .tex · 固定最高深度，零截断、全书覆盖</div>',
    '</div>',
    '<span class="up-badge-ok">● 离线知识包就绪</span>',
    '</div>',
    '<div id="up-drop" class="up-drop">',
    '<div class="up-drop-icon" aria-hidden="true">📄</div>',
    '<div class="up-drop-title">将书稿文件拖拽到此处，或点击选择本地文件</div>',
    '<div class="up-drop-sub">原稿仅保存在本机，永不上传外网、永不覆盖原稿</div>',
    '<div class="up-drop-actions">',
    '<label class="up-file up-file-primary"><input type="file" id="up-file" accept=".docx,.epub,.pdf,.md,.markdown,.txt,.tex"> 选择书稿文件</label>',
    '<span id="up-name" class="small">未选择文件</span>',
    '</div>',
    '</div>',
    '<div id="q0" class="q0" hidden></div>',
    '<div class="up-panel">',
    '<div class="up-panel-head"><span class="up-sub-inline">格式修改规范上传栏（可选）</span><span class="small">.md / .txt / .docx / .json</span></div>',
    '<div id="sp-drop" class="up-spec-drop">',
    '<div class="up-spec-title">拖入社内体例 / 格式修改规范文件</div>',
    '<div class="small">自动编译为同源格式规则（§8C），仅改字符体例不碰版式</div>',
    '<div class="up-drop-actions">',
    '<label class="up-file"><input type="file" id="sp-file" accept=".md,.txt,.docx,.json"> 选择规范文件</label>',
    '<span id="sp-name" class="small">未选择文件</span>',
    '<button id="sp-go" class="btn" disabled>上传并解析</button>',
    '</div>',
    '<div id="sp-msg" class="small"></div>',
    '</div>',
    '<div class="up-checks">',
    '<label class="up-check"><input type="checkbox" id="opt-stem-ocr" checked> <span>公式解析/OCR</span></label>',
    '<label class="up-check"><input type="checkbox" id="opt-compliance" checked> <span>版权页/ISBN/地图审图号</span></label>',
    '</div>',
    '</div>',
    '<div class="up-panel">',
    '<div class="up-panel-head"><span class="up-sub-inline">对文稿的额外修改建议</span><span id="up-count" class="small">0 / ' + USER_PROMPT_MAX_CHARS + '</span></div>',
    `<textarea id="up-userprompt" maxlength="${USER_PROMPT_MAX_CHARS}" rows="3" placeholder="输入你希望系统额外重点关注或遵循的审校/修改要求，例如：重点核查第3章与第9章统计口径、古籍原文引号不自动替换、全书译名以社科院标准为准……"></textarea>`,
    '<div class="up-row up-tags">' + tags + '</div>',
    '<div class="up-row"><button id="up-prompt-save" class="btn">保存补充指令</button><span id="up-prompt-msg" class="small"></span></div>',
    '</div>',
    '<div class="up-panel">',
    '<div class="up-panel-head"><span class="up-sub-inline">审校参数与启动</span><span class="small">本地离线规则 + 大模型深度审校</span></div>',
    '<div class="up-grid-3">',
    '<label class="up-field"><span>审校深度</span><select id="up-arm"><option value="B">全量深度审校（全书通读 + 逻辑事实核查 + 编校精校）</option><option value="A+">常规编校精校（字词句病 + 标点规范 + 词库核对）</option><option value="A">快速基础校对（离线规则 + 权威词库，零模型耗时）</option></select></label>',
    '<label class="up-field"><span>检出倾向</span><select id="up-precision"><option value="accurate">精准模式（默认，少误报）</option><option value="recall">全面模式（宁可多提示，减少漏检）</option></select></label>',
    '<label class="up-field"><span>核查基准日</span><select id="up-asof"><option value="">当天（默认）</option><option value="2026-01-20">2026-01-20（历史基准日）</option></select></label>',
    '</div>',
    '<details class="up-adv"><summary class="small">高级模型端点设置（默认已使用服务端配置）</summary>',
    '<div class="up-row">',
    '<label>模型服务地址<input type="text" id="up-baseurl" placeholder="默认使用系统配置" size="28"></label>',
    '<label>模型名称<input type="text" id="up-model" placeholder="默认使用系统模型" size="16"></label>',
    '</div>',
    '</details>',
    '<div class="up-cta-row"><button id="up-go" class="btn-cta" disabled>开始全书严格审查 →</button><span id="up-msg" class="small"></span></div>',
    '<div id="up-prog" class="up-prog" hidden><div class="up-bar"><div id="up-fill"></div></div><div id="up-phase" class="small"></div></div>',
    '</div>',
    '</div>',
    '<div class="up-card">',
    '<div class="up-panel-head"><span class="up-sub-inline">本机历史书稿</span><span class="small">点击直接打开两栏审校结果</span></div>',
    `<div id="hist">${rows}</div>`,
    '</div>',
    '</div>',
  ].join('')
}

function optionsHtml(label: string, key: string, values: string[], text: (v: string) => string): string {
  return `<label>${esc(label)}<select data-filter="${key}"><option value="">全部</option>${values.map(v => `<option value="${esc(v)}">${esc(text(v))}</option>`).join('')}</select></label>`
}

function formatTabHtml(state: ViewerState): string {
  const fmt = state.format ?? null
  if (!fmt || fmt.request == null) return `<div class="empty">未提供格式需求单，本页不做任何修改</div>`
  const plan = fmt.plan as Record<string, unknown> | null | undefined
  const raw = plan && (Array.isArray(plan) ? (plan as unknown[]) : (plan.items ?? plan.hits ?? plan.entries ?? plan.changes)) as unknown[] | undefined
  if (!plan || !Array.isArray(raw)) return `<div class="empty">已上传体例规范，尚未生成待调整清单</div>`
  const groups = new Map<string, { n: number; ids: string[] }>()
  for (const it of raw as Record<string, unknown>[]) {
    const rid = String(it?.ruleId ?? it?.rule ?? '未分组')
    const g = groups.get(rid) ?? { n: 0, ids: [] }
    g.n += 1
    if (it?.fmtId != null) g.ids.push(String(it.fmtId))
    groups.set(rid, g)
  }
  const reqId = String((fmt.request as Record<string, unknown>)?.requestId ?? '')
  const decided = new Map<string, string>()
  for (const d of (fmt.decisions ?? []) as Record<string, unknown>[]) if (d?.fmtId != null) decided.set(String(d.fmtId), String(d.decision ?? ''))
  const rows = [...groups.entries()].map(([rid, g]) => {
    const first = g.ids[0] ?? ''
    // B-4③：整组勾选必须传**整组全部 ids**（此前只传 g.ids[0]，同规则其余命中永远无法被
    // apply/skip）。data-fmtids 是逗号分隔的整组 id；data-fmtid 保留首 id 供旧断言/单条决策。
    const all = g.ids.length ? g.ids : [first]
    const cur = all.every(id => decided.get(id) === 'apply') && all.length > 0 ? 'apply'
      : all.every(id => decided.get(id) === 'skip') && all.length > 0 ? 'skip' : ''
    return `<div class="fgroup" data-rule="${esc(rid)}" data-fmtid="${esc(first)}" data-fmtids="${esc(all.join(','))}" data-reqid="${esc(reqId)}">` +
      `<span class="fname">${esc(rid)}</span><span class="fcount">命中 ${g.n}</span>` +
      `<label><input type="checkbox" data-decision="apply"${cur === 'apply' ? ' checked' : ''}> 执行修改</label>` +
      `<label><input type="checkbox" data-decision="skip"${cur === 'skip' ? ' checked' : ''}> 跳过</label></div>`
  }).join('')
  return `<div class="fmt">${rows}</div>`
}


// ---------------------------------------------------------------- v2.0 R2-03：PDF 坐标高亮叠加层（离线原版校样视图）

/** PDF 页视图里的一条叠加框：commentId + 归一化 bbox（sidecar.comments 的条目）。 */
export interface PdfOverlayBox {
  commentId: string
  stateClass: string
  index: number
  bbox: { page: number; x: number; y: number; w: number; h: number }
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

/**
 * 生成「原版 PDF 校样」页视图的 HTML：每页一个 0.773（US Letter 比例）的占位画布
 * + 绝对定位的 CSS 矩形框（x/y/w/h 为 0..1 归一化坐标，直接映射为百分比 left/top/width/height）。
 *
 * 设计口径（R2-03）：
 *  - **不嵌入 PDF.js**（离线单文件，零外联）：画布是纯 CSS 占位；「原版页面图片」走同源
 *    `GET /api/pdf-page?page=N` 的手动链接（`data-pdfpage`），或由 `/api/pdf-bbox.json` 自行取坐标表；
 *  - 框的颜色 / 形状 / 角标与左栏 mark 同源（stateClass 与 markStateClass 相同）；
 *    点击框 → 右栏对应 `#card-c-<commentId>` 卡片高亮；点右栏卡片 → 叠加层对应框 `.on` 并滚动到位。
 */
export function pdfOverlayHtml(state: ViewerState): string {
  return pdfSection(state).html
}

/** 内部：叠加层 HTML + meta（是否启用、框数）—— 供 renderWorkspaceHtml 判断是否输出视图切换。 */
export function pdfSection(state: ViewerState): { html: string; enabled: boolean; boxes: number } {
  const sidecar = state.pdfBbox
  const loaded = state.loaded !== false
  if (!loaded) return { html: '<div class="pdfempty">尚未载入审阅结果</div>', enabled: false, boxes: 0 }
  if (!sidecar) return { html: '<div class="pdfempty">当前书稿暂无原版 PDF 校样视图，请使用纯文本流审校。</div>', enabled: false, boxes: 0 }
  const all = state.effective?.comments ?? []
  const pageCount = Math.max(1, sidecar.pages?.length ? sidecar.pages.length : 1)
  const boxes: PdfOverlayBox[] = []
  for (const c of all) {
    const b = (sidecar.comments ?? {})[c.commentId]
    if (!b) continue
    const idx = Number(documentIndex(all, c.commentId)) + 1
    boxes.push({ commentId: c.commentId, stateClass: markStateClassSafe(c), index: idx, bbox: { page: b.page, x: clamp01(b.x), y: clamp01(b.y), w: clamp01(b.w), h: clamp01(b.h) } })
  }
  // 页面容器的 data-page 从 1 起；容器用 data-pdfpage 与导出链接的 data-pdfpage 同口径
  const pages: string[] = []
  for (let p = 1; p <= pageCount; p++) {
    const pg = sidecar.pages?.[p - 1]
    // 画布宽高比：用 sidecar.pages 的旋转后宽高（MediaBox 已归一化）；缺省 US Letter
    const pw = pg && pg.width > 0 ? pg.width : 612
    const ph = pg && pg.height > 0 ? pg.height : 792
    const pboxes = boxes.filter(b => b.bbox.page === p)
    const inner = pboxes.map(b => {
      const st = `left:${(b.bbox.x * 100).toFixed(3)}%;top:${(b.bbox.y * 100).toFixed(3)}%;width:${(b.bbox.w * 100).toFixed(3)}%;height:${(b.bbox.h * 100).toFixed(3)}%`
      return `<div class="pdfbox ${esc(b.stateClass)}" data-cid="${esc(b.commentId)}" data-page="${p}" style="${st}"><span class="ix">${badge(b.index)}</span></div>`
    }).join('')
    pages.push(`<div class="pdfpage" data-page="${p}" style="aspect-ratio:${Math.round(pw)}/${Math.round(ph)}">` +
      `<div class="ph">第 ${p} 页 · 原版校样占位（离线）<a class="pdflink" href="/api/pdf-page?page=${p}" data-pdfpage="${p}" target="_blank" rel="noopener">打开原版页面图片</a></div>` +
      `${inner}<span class="pgno">第 ${p} 页</span></div>`)
  }
  const missing = sidecar.missing?.length ?? 0
  const html = `<div class="viewtabs"><button data-pdfview="raw" class="on">原版 PDF 校样</button><button data-pdfview="text">纯文本流</button>` +
    `<span class="note">坐标高亮 ${boxes.length} 条 · 未命中 ${missing} 条</span></div><div id="pdfpages">${pages.join('')}</div>`
  return { html, enabled: true, boxes: boxes.length }
}

// ---------------------------------------------------------------- v2.0 AUDIT-B：B-6 局部增量更新 patch

/** 比较两条有效视图评论的关键字段（判断「这条卡片是否需要重渲染」）。 */
function commentFingerprint(c: ReviewComment): string {
  const w = workLoc(c)
  return JSON.stringify([
    c.editorState, c.triage, c.severity, c.confirmState ?? null,
    w ? [w.blockId, w.charStart, w.charEnd] : null,
    c.severityOverride ?? null, c.actionPolicy, c.suggestedEdit?.text ?? null,
  ])
}

/** 两次有效视图之间「变了」的 commentId（按当前顺序）。 */
export function changedCommentIds(prev: readonly ReviewComment[], next: readonly ReviewComment[]): string[] {
  const before = new Map(prev.map(c => [c.commentId, commentFingerprint(c)] as const))
  const out: string[] = []
  for (const c of next) {
    if (before.get(c.commentId) !== commentFingerprint(c)) out.push(c.commentId)
  }
  return out
}

/**
 * B-6：为「局部增量更新」生成受影响的右栏卡片 HTML 与左栏块 HTML（不重载整页）。
 * - cards：commentId → `.card` 元素 HTML（index 与首屏同口径：effective.comments 中的位置 + 1）
 * - blocks：blockId → `.blk` 元素 HTML（含该条 mark 的块 / 该条原先标黄的块）
 */
export function localPatchHtml(state: ViewerState, changedIds: readonly string[]): { cards: Record<string, string>; blocks: Record<string, string> } {
  const cards: Record<string, string> = {}
  const blocks: Record<string, string> = {}
  const all = state.effective?.comments ?? []
  const ids = new Set(changedIds)
  if (ids.size === 0) return { cards, blocks }
  const groups = batchGroups(all, state.coreBlockIds)
  const batchCountOf = new Map<string, number>()
  for (const g of groups.values()) for (const id of g.commentIds) batchCountOf.set(id, g.count)
  const pane = paneBlocks(state)
  const blockById = new Map(pane.map(pb => [pb.block.blockId, pb] as const))
  const blockIds = new Set<string>()
  all.forEach((c, i) => {
    if (!ids.has(c.commentId)) return
    cards[c.commentId] = cardHtml(state, c, i + 1, batchCountOf.get(c.commentId) ?? 0)
    const w = workLoc(c)
    if (w) blockIds.add(w.blockId)
    const bid = c.location?.book?.blockId
    if (typeof bid === 'string') blockIds.add(bid)
  })
  for (const bid of blockIds) {
    const pb = blockById.get(bid)
    if (pb) blocks[bid] = blockHtml(pb)
  }
  return { cards, blocks }
}

/** 局部更新的完整载荷：ui 快照 + 受影响的卡片/块（server 每个写动作响应里一起返回）。 */
export function localUpdatePayload(state: ViewerState, changedIds: readonly string[]): {
  ui: ReturnType<typeof uiSnapshot>
  cards: Record<string, string>
  blocks: Record<string, string>
} {
  return { ui: uiSnapshot(state), ...localPatchHtml(state, changedIds) }
}

/** `document` 不可用时（Node 端渲染）→ 用评论列表的位置做 index（与 cardHtml 的 index 一致）。 */
function documentIndex(all: ReviewComment[], commentId: string): number {
  return all.findIndex(c => c.commentId === commentId)
}

/** stateClass：与左栏 mark 同口径（markStateClass），但这里避免循环依赖，直接按字段推导。 */
function markStateClassSafe(c: ReviewComment): string {
  if (c.editorState === 'stale') return 'st-stale'
  if (c.editorState === 'adopted') return 'st-adopted'
  if (c.editorState === 'dismissed') return 'st-dismissed'
  if (c.editorState === 'edited') return 'st-edited'
  if (c.triage === 'risk') return 'st-risk'
  return 'st-open'
}

/** 渲染整页 HTML（单文件、离线可用）。 */
export function renderWorkspaceHtml(state: ViewerState): string {
  // 未载入（服务起在空目录上）：默认打开「新建审阅」页签，审校/格式页签内容为空
  const loaded = state.loaded !== false
  const c = counts(state)
  const panes = paneBlocks(state)
  const unlocatable = panes.unlocatable
  const visible = visibleComments(state)
  const all = state.effective?.comments ?? []
  const openIds = all.filter(x => x.editorState === 'open' || x.editorState === 'stale')
  const batchIds = openIds.filter(x => x.actionPolicy === 'auto' && x.suggestedEdit).map(x => x.commentId)
  const bCount = openIds.filter(x => x.actionPolicy === 'confirm').length
  const chapters = state.bm.chapters.map(ch => ch.chapterId)
  const chapterText = (id: string) => state.bm.chapters.find(ch => ch.chapterId === id)?.title ?? id
  const uniq = (xs: string[]) => [...new Set(xs)]
  // M-1：可批量条目 = 同 ruleId + 同 old→new 的可批量 A 类条目（显式排除版权页/核心部位 + 涉政/法规）
  const groups = batchGroups(all, state.coreBlockIds)
  const batchIdsAll: string[] = []
  for (const g of groups.values()) for (const id of g.commentIds) if (!batchIdsAll.includes(id)) batchIdsAll.push(id)
  // M-1：每条可批量条目的真实「全文修改 (N处)」组大小（< 2 → 不显示按钮）
  const batchCountOf = new Map<string, number>()
  for (const g of groups.values()) for (const id of g.commentIds) batchCountOf.set(id, g.count)
  // B-4②：最后一次可撤销的动作（跳过 undo 与被撤销的动作）
  const lastActionId = lastUndoTarget(state.actions ?? [])
  const stats = viewerStats(state)
  const statsTxt = statsTexts(stats)
  // B-6：局部增量更新快照（与 server 每个 action 响应的 `ui` 同形）
  const ui = uiSnapshot(state)
  const data = {
    lastActionId,
    batchIds: batchIdsAll,
    // 防御式取偏移（workLoc 可能返回 null：location / book / 偏移字段缺键或为 null）。
    // 取不到就写 null，前端 JS 的重定位逻辑跳过该条目（不崩页）。
    comments: all.map(x => {
      const w = workLoc(x)
      const exact = x.location?.book?.quoteSelector?.exact
      return {
        id: x.commentId,
        blockId: w ? w.blockId : null,
        start: w ? w.charStart : null,
        end: w ? w.charEnd : null,
        exact: typeof exact === 'string' ? exact : '',
      }
    }),
    // B-6：局部增量更新用快照（action 响应里的 ui 同形；前端 applyUi 据此重渲染卡片/mark/统计）
    ui,
  }
  const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
  // ---- v2.0 §3.5 ②：按章分片渲染（30 万字 / ≥500 条不卡；**不做条数截断**，只做分片）----
  // 左栏：每章一个 <section data-chapter>（章节目录跳锚 + 按章虚拟滚动的挂载单元）；
  // 右栏：每章的卡片按 CARD_CHUNK_SIZE 切片，首片直出，其余片由前端滚动到片尾时再挂载。
  const chapterList = chapterGroups(state, visible)
  const blockById = new Map(panes.map(pb => [pb.block.blockId, pb] as const))
  const cardByIndex = visible
  const sections: string[] = []
  const cardChunks: string[] = []
  for (const g of chapterList) {
    const blocks = g.blocks.map(b => blockById.get(b.blockId)).filter((x): x is NonNullable<typeof x> => !!x)
    const body = blocks.map(blockHtml).join('\n')
    sections.push(`<section class="chsec" data-chapter="${esc(g.chapterId)}" data-cards="${g.cardIndexes.length}"><h2 class="chtitle">${esc(g.title)}</h2>${body}</section>`)
    const chunks = chunkIndexes(g.cardIndexes, CARD_CHUNK_SIZE)
    chunks.forEach((idxs, ci) => {
      const inner = idxs.map(i => cardHtml(state, cardByIndex[i]!, i + 1, batchCountOf.get(cardByIndex[i]!.commentId) ?? 0)).join('\n')
      cardChunks.push(`<div class="cardchunk" data-chapter="${esc(g.chapterId)}" data-chunk="${ci}"${ci === 0 ? '' : ' data-lazy="1"'}>${inner}</div>`)
    })
  }
  const left = sections.join('\n')
  const cards = cardChunks.join('\n')
  const chapterNav = chapterList.map(g =>
    `<button class="chnav" data-jump="${esc(g.chapterId)}">${esc(g.title)}<span class="small">（${g.commentCount}）</span></button>`).join('')
  // ---- v2.0 §3.5 ② 顶栏：内容质量红线（一票否决）与 CY/T 266 差错率**分立展示** ----
  const red = redlineSummary(state)
  const cover = coverageStatement(state)
  const errRate = computeErrorRate({ comments: all, totalChars: cover.chars })
  // 左侧可折叠概览与章节目录栏（含红线 / CY/T 266 差错率 / 全书覆盖 / 待核 + 章节目录）
  const drawer = loaded ? [
    '<aside id="drawer" class="drawer" aria-label="概览与章节目录">',
    '<div class="drawer-head"><span>概览与目录</span><button id="drawer-close" class="btn-drawer" title="收起侧栏">收起</button></div>',
    '<div class="drawer-sec"><div class="drawer-label">审校概览</div><div class="topbar">',
    `<span class="tb ${statsTxt.redline.includes('未触发') ? 'tb-ok' : 'tb-red'}" id="tb-redline">${esc(statsTxt.redline)}</span>`,
    `<span class="tb tb-rate" id="tb-errorrate">${esc(statsTxt.errorrate)}</span>`,
    `<span class="tb tb-cov" id="tb-coverage">全书覆盖：${cover.chapters} 章 / ${cover.blocks} 块 / ${cover.chars} 字 · 100% 全文呈现</span>`,
    `<span class="tb tb-risk" id="tb-risk">${esc(statsTxt.risk)}</span>`,
    '</div></div>',
    `<div class="drawer-sec"><div class="drawer-label">章节目录</div><nav class="chnav-bar" aria-label="章节目录">${chapterNav}</nav></div>`,
    '</aside>',
  ].join('') : ''
  // v2.0 R2-03：PDF 坐标叠加层（仅在 state.pdfBbox 存在且载入时输出视图切换 + 页视图）
  const pdfSec = pdfSection(state)
  const pdfHtml = pdfSec.html
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${loaded ? `${esc(state.bookTitle)} · BookReview 编辑工作台` : 'BookReview'}</title>
<style>${STYLE}${PDF_OVERLAY_CSS}</style>
</head>
<body${loaded ? '' : ' class="home-mode"'}>
<header>
${loaded ? [
  `<div class="brand"><span class="brand-badge">BR</span><span class="brand-name">BookReview 编辑审校工作台</span><span class="title">《${esc(state.bookTitle)}》</span><span class="pill-soft">离线零外联</span></div>`,
  `<div class="header-tools">`,
  `<button id="drawer-toggle" class="btn-drawer" aria-expanded="true" title="展开/收起左侧概览与目录">☰ 概览与目录</button>`,
  `<span class="counts" id="counts">${esc(statsTxt.counts)}</span>`,
  `<span class="filters">${optionsHtml('章', 'chapter', chapters, chapterText)}${optionsHtml('分流', 'triage', uniq(all.map(x => x.triage)), editorTriage)}${optionsHtml('级别', 'sev', uniq(all.map(x => x.severity)), editorLabel)}${optionsHtml('类别', 'cat', uniq(all.map(x => x.category)), categoryLabel)}</span>`,
  `<span class="tabs"><button data-tab="new">① 首页 · 上传书稿</button><button data-tab="review" class="on">② 审校结果（两栏）</button><button data-tab="format">③ 格式调整</button></span>`,
  `</div>`,
].join('\n') : [
  `<div class="brand-bar">`,
  `<div class="brand"><span class="brand-badge">BR</span><span class="title">BookReview 编辑审校工作台</span><span class="pill-soft">离线零外联</span></div>`,
  `<nav class="tabs" aria-label="主导航"><button data-tab="new" class="on">① 首页 · 上传书稿</button></nav>`,
  `</div>`,
].join('\n')}
</header>
<div class="ws-body">
${drawer}
<main>
<section id="left" aria-label="原稿"${loaded ? '' : ' hidden'}><div id="pdfview"${pdfSec.enabled ? '' : ' hidden'}>${pdfHtml}</div><div id="textview"${pdfSec.enabled ? ' hidden' : ''}>${left}</div></section>
<section id="right" aria-label="问题">
<div id="tab-review"${loaded ? '' : ' hidden'}>${cards}</div>
<div id="tab-format" hidden>${formatTabHtml(state)}</div>
<div id="tab-new"${loaded ? ' hidden' : ''}>${homeHtml(state.history ?? [])}</div>
</section>
</main>
</div>
<div id="notice"></div>
<script id="cua-data" type="application/json">${json}</script>
<script>${SCRIPT}</script>
</body>
</html>
`
}
