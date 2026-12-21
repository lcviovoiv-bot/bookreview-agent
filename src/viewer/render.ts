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
import type { PaneBlock, ViewerState } from './state.ts'
import { counts, paneBlocks, visibleComments, workLoc } from './state.ts'
import { categoryLabel, editorLabel, editorOrigin, editorStateLabel, editorTriage } from '../report/labels.ts'
import { severityBadgeHtml } from '../report/tokens.ts'
import { VIEWER_SCRIPT as SCRIPT, VIEWER_STYLE as STYLE } from './app.ts'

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
    out += `<mark data-cid="c-${esc(m.commentId)}" class="${esc(m.state)}">${esc(text.slice(b.start, b.end))}<sup class="ix">${badge(m.index)}</sup></mark>`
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

function buttonsHtml(c: ReviewComment): string {
  const p = c.actionPolicy
  if (p === 'risk') return `<button class="btn" data-act="seen">标为已看</button>`
  if (p === 'advice') return `<button class="btn" disabled>修改（无替换文本）</button><button class="btn" data-act="dismiss">不修改</button>`
  if (p === 'confirm' && isHintLegit(c)) {
    return `<button class="btn" data-act="dismiss">确认无误（封案）</button><button class="btn" data-act="mark_needs_fix">改为需修改</button>`
  }
  if (!c.suggestedEdit) return `<button class="btn" disabled>修改（无替换文本）</button><button class="btn" data-act="dismiss">不修改</button>`
  return `<button class="btn" data-act="adopt">修改</button><button class="btn" data-act="dismiss">不修改</button>`
}

function cardHtml(state: ViewerState, c: ReviewComment, index: number): string {
  const book = c.location?.book
  const chapter = state.bm.chapters.find(ch => ch.chapterId === book?.chapterId)
  const pos = `${chapter ? chapter.title : book?.chapterId ?? '未知章'} · ${book?.blockId ?? ''}`
  const issue = c.summary
  const why = [c.bodyMarkdown ?? '', `依据：${basisText(c)}`, ...(c.evidence ?? []).map(e => `证据：${e.claim} ← ${e.support}`)].filter(Boolean).join('\n')
  const sug = c.suggestedEdit
    ? `建议：${c.suggestedEdit.kind} → ${c.suggestedEdit.text}`
    : c.advice ? `方向：${c.advice}` : '建议：无替换文本'
  const pending = c.editorState === 'open' || c.editorState === 'stale'
  return [
    `<div class="card" id="card-c-${esc(c.commentId)}" data-cid="c-${esc(c.commentId)}" data-chapter="${esc(book?.chapterId ?? '')}" data-triage="${esc(c.triage)}" data-sev="${esc(c.severity)}" data-cat="${esc(c.category)}" data-ix="${index}">`,
    `<div class="seg pos"><span class="no">${badge(index)}</span> 位置：${esc(pos)}</div>`,
    // 严重度三重编码（色 + 形状 + 标签），与报告 HTML 同一套 token / CSS
    `<div class="sev-line">${severityBadgeHtml(c.severity, esc(editorLabel(c.severity)))}<span class="state">${esc(editorTriage(c.triage))} · ${esc(categoryLabel(c.category))}</span></div>`,
    `<div class="seg issue">问题：${esc(issue)}</div>`,
    `<div class="seg why">原因与依据：${esc(why)}</div>`,
    `<div class="seg sug">${esc(sug)} <span class="state">${esc(editorStateLabel(c.editorState))} · ${esc(editorOrigin(c.origin))}</span>`,
    pending ? `<span class="btns">${buttonsHtml(c)}</span>` : '',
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
function newTabHtml(): string {
  return [
    '<div class="up">',
    '<div class="up-title">新建审阅</div>',
    '<div class="up-hint">支持 .docx / .epub / .pdf / .md / .txt，单文件 ≤ 32 MB。审阅在本机跑，不上传到任何外部服务。</div>',
    '<div class="up-row"><label class="up-file"><input type="file" id="up-file" accept=".docx,.epub,.pdf,.md,.markdown,.txt"> 选择书稿</label><span id="up-name" class="small">未选择文件</span></div>',
    '<div class="up-row">',
    '<label>臂<select id="up-arm"><option value="B">B 全量（4 路审读 + 辩论 + 9 通道 + 章级归并）</option><option value="A+">A+ 只长尾（PROOF，0 机械层）</option><option value="A">A 只机械层 + K 包（0 次 LLM 调用）</option></select></label>',
    '<label>精度<select id="up-precision"><option value="accurate">accurate（默认）</option><option value="recall">recall（更全，易多报）</option></select></label>',
    '<label>评审日<select id="up-asof"><option value="">今天</option><option value="2026-01-20">2026-01-20（评测夹具口径）</option></select></label>',
    '</div>',
    '<div class="up-row">',
    '<label>端点<input type="text" id="up-baseurl" placeholder="缺省读 BOOKREVIEW_BASE_URL" size="28"></label>',
    '<label>模型<input type="text" id="up-model" placeholder="缺省读 BOOKREVIEW_MODEL" size="16"></label>',
    '</div>',
    '<div class="up-row"><button id="up-go" disabled>上传并开始审阅</button><span id="up-msg" class="small"></span></div>',
    '<div id="up-prog" class="up-prog" hidden><div class="up-bar"><div id="up-fill"></div></div><div id="up-phase" class="small"></div></div>',
    '<div class="up-note small">API Key 只从服务端环境变量 <code>BOOKREVIEW_API_KEY</code> 读取，不在浏览器里输入。',
    'B 类条目仍须逐条确认；未确认不会被 <code>fix</code> 执行。</div>',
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
  if (!plan || !Array.isArray(raw)) return `<div class="empty">已提供格式需求单，尚无影响清单（plan），本页不做任何修改</div>`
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
    const cur = decided.get(first) ?? ''
    return `<div class="fgroup" data-rule="${esc(rid)}" data-fmtid="${esc(first)}" data-reqid="${esc(reqId)}">` +
      `<span class="fname">${esc(rid)}</span><span class="fcount">命中 ${g.n}</span>` +
      `<label><input type="checkbox" data-decision="apply"${cur === 'apply' ? ' checked' : ''}> apply</label>` +
      `<label><input type="checkbox" data-decision="skip"${cur === 'skip' ? ' checked' : ''}> skip</label></div>`
  }).join('')
  return `<div class="fmt">${rows}</div>`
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
  const data = {
    lastActionId: state.actions.length ? state.actions[state.actions.length - 1]!.actionId : null,
    batchIds,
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
  }
  const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026')
  const cards = visible.map((cm, i) => cardHtml(state, cm, i + 1)).join('\n')
  const left = panes.map(blockHtml).join('\n')
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(state.bookTitle)} · bookreview 编辑工作台</title>
<style>${STYLE}</style>
</head>
<body>
<header>
<span class="title">${loaded ? `《${esc(state.bookTitle)}》` : 'bookreview · 新建审阅'}</span>
<span class="counts">${loaded ? `已处理 ${c.handled} / 待处理 ${c.open} / 待核 ${c.risk}` : '尚未载入审阅结果'}</span>
<span class="filters">${optionsHtml('章', 'chapter', chapters, chapterText)}${optionsHtml('分流', 'triage', uniq(all.map(x => x.triage)), editorTriage)}${optionsHtml('级别', 'sev', uniq(all.map(x => x.severity)), editorLabel)}${optionsHtml('类别', 'cat', uniq(all.map(x => x.category)), categoryLabel)}</span>
<span class="tabs"><button data-tab="review"${loaded ? ' class="on"' : ''}>审校</button><button data-tab="format">格式调整</button><button data-tab="new"${loaded ? '' : ' class="on"'}>新建审阅</button></span>
<button id="batch">批量修改 (${batchIds.length})</button>
<span class="note">${loaded
    ? `B 类 ${bCount} 条须逐条确认 · 导出请用命令行 <code>bookreview export</code>${unlocatable > 0 ? ` · <b>未定位 ${unlocatable} 条</b>（偏移不合法，右栏可见但无法标黄）` : ''}`
    : '上传书稿并发起审阅后，这里会显示审校双栏'}</span>
</header>
<main>
<section id="left" aria-label="原稿">${left}</section>
<section id="right" aria-label="问题">
<div id="tab-review"${loaded ? '' : ' hidden'}>${cards}</div>
<div id="tab-format" hidden>${formatTabHtml(state)}</div>
<div id="tab-new"${loaded ? ' hidden' : ''}>${newTabHtml()}</div>
</section>
</main>
<div id="notice"></div>
<script id="cua-data" type="application/json">${json}</script>
<script>${SCRIPT}</script>
</body>
</html>
`
}
