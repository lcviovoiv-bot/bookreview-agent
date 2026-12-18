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
import { BASE_CSS, DESIGN_TOKENS_CSS, SEVERITY_CSS, severityBadgeHtml } from '../report/tokens.ts'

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

const STYLE = `${DESIGN_TOKENS_CSS}${BASE_CSS}${SEVERITY_CSS}
 header{padding:var(--sp-2) var(--sp-3);border-bottom:1px solid var(--line);background:var(--paper-3);display:flex;gap:var(--sp-3);align-items:center;flex-wrap:wrap}
 .title{font:var(--fw-medium) var(--fs-16)/1.4 var(--font-serif)}
 .counts,.note{font-size:var(--fs-12);color:var(--ink-3)}
 select,button{font:inherit;padding:2px var(--sp-2);border:1px solid var(--border-strong);border-radius:var(--r-sm);background:var(--paper);color:var(--ink)}
 .tabs button{border:0;border-bottom:2px solid transparent;border-radius:0;background:transparent}
 .tabs button.on{font-weight:var(--fw-medium);border-bottom-color:var(--accent);color:var(--accent)}
 main{display:flex;height:calc(100vh - 60px)}
 #left{flex:1 1 60%;overflow:auto;padding:var(--sp-3);border-right:1px solid var(--line)}
 #right{flex:1 1 40%;overflow:auto;padding:var(--sp-3)}
 .blk{margin:6px 0;padding:var(--sp-1);border:1px solid transparent;border-radius:var(--r-xs)}
 .blk:focus{border-color:var(--accent);box-shadow:var(--focus-ring)}
 .hd{font-weight:var(--fw-medium)}.h1{font-size:var(--fs-18)}.h2{font-size:var(--fs-16)}.h3{font-size:var(--fs-14)}
 .tbl{background:var(--paper-3);padding:6px;white-space:pre-wrap;font-family:var(--font-mono)}
 .small{font-size:var(--fs-12);color:var(--ink-3)}
 mark{background:var(--mark-open);cursor:pointer}
 mark.st-adopted{background:var(--mark-adopted)}
 mark.st-dismissed{background:var(--mark-dismissed);color:var(--mark-dismissed-ink)}
 mark.st-edited{background:var(--mark-edited);outline:1px dashed var(--mark-edited-line)}
 mark.st-risk{background:var(--mark-risk);outline:1px dashed var(--mark-risk-line)}
 mark.st-stale{background:var(--mark-stale);color:var(--mark-stale-ink);text-decoration:line-through}
 mark.on{outline:2px solid var(--mark-on)}
 sup.ix{font-size:var(--fs-11);color:var(--mark-ix)}
 .card{border:1px solid var(--line);border-radius:var(--r-md);padding:var(--sp-2);margin:var(--sp-2) 0;background:var(--paper-2)}
 .card.on{border-color:var(--accent);box-shadow:var(--sh-pop)}
 .seg{margin:2px 0}.seg.why{white-space:pre-wrap;color:var(--ink-2)}.state{color:var(--ink-3);font-size:var(--fs-12)}
 .sev-line{display:flex;gap:var(--sp-2);align-items:center;flex-wrap:wrap;margin:var(--sp-1) 0}
 .btn[disabled]{color:var(--ink-4);border-color:var(--line);cursor:not-allowed}
 .empty{padding:var(--sp-4);color:var(--ink-3)}
 .fgroup{padding:6px;border-bottom:1px solid var(--line-2)}
 .fcount{margin:0 var(--sp-3);color:var(--ink-3)}
 #notice{position:fixed;bottom:var(--sp-2);left:var(--sp-2);background:var(--ink);color:var(--paper);padding:6px 10px;border-radius:var(--r-sm);display:none}
 .up{padding:var(--sp-3);max-width:760px}
 .up-title{font-size:var(--fs-18);font-weight:var(--fw-medium);margin-bottom:var(--sp-2)}
 .up-hint{color:var(--ink-3);font-size:var(--fs-12);margin-bottom:var(--sp-3)}
 .up-row{display:flex;gap:var(--sp-3);align-items:center;flex-wrap:wrap;margin:var(--sp-2) 0}
 .up-row label{display:flex;gap:var(--sp-1);align-items:center;font-size:var(--fs-12)}
 .up-row input[type=text]{font:inherit;padding:2px var(--sp-2);border:1px solid var(--border-strong);border-radius:var(--r-sm);background:var(--paper);color:var(--ink)}
 .up-file{border:1px dashed var(--border-strong);border-radius:var(--r-sm);padding:var(--sp-2) var(--sp-3);cursor:pointer;background:var(--paper-3)}
 .up-file input{display:none}
 .up-err{color:var(--sev-critical)}
 .up-prog{margin:var(--sp-3) 0}
 .up-bar{height:var(--sp-2);border:1px solid var(--line);border-radius:var(--r-pill);overflow:hidden;background:var(--paper-3)}
 #up-fill{height:100%;width:0;background:var(--accent)}
 .up-note{margin-top:var(--sp-3);color:var(--ink-3)}`

const SCRIPT = `var DATA=JSON.parse(document.getElementById('cua-data').textContent);
function post(u,b){return fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);location.reload()}).catch(function(e){notice(String(e))})}
function notice(t){var n=document.getElementById('notice');n.textContent=t;n.style.display='block';setTimeout(function(){n.style.display='none'},3000)}
function send(cid,action){var id=cid.indexOf('c-')===0?cid.slice(2):cid;return post('/api/action',{commentId:id,action:action,source:'ui',actor:'editor'})}
function cur(){return document.querySelector('.card.on')}
function focusCard(el){if(!el)return;var p=cur();if(p)p.classList.remove('on');el.classList.add('on');el.scrollIntoView({block:'nearest'});
  var m=document.querySelector('mark[data-cid="'+el.dataset.cid+'"]');if(m){m.classList.add('on');m.scrollIntoView({block:'center'})}}
function move(d){var cs=[].slice.call(document.querySelectorAll('.card:not([hidden])'));var c=cur();var i=cs.indexOf(c);var n=cs[Math.max(0,Math.min(cs.length-1,(i<0?0:i)+d))];focusCard(n)}
document.addEventListener('click',function(e){var b=e.target.closest?e.target.closest('button[data-act]'):null;
  if(b){var card=b.closest('.card');send(card.dataset.cid,b.dataset.act);return}
  var t=e.target.closest?e.target.closest('.tabs button'):null;if(t){show(t.dataset.tab);return}
  var m=e.target.closest?e.target.closest('mark'):null;if(m){var c=document.getElementById('card-'+m.dataset.cid);if(c)focusCard(c)}});
function show(tab){document.getElementById('tab-review').hidden=tab!=='review';document.getElementById('tab-format').hidden=tab!=='format';
  var tn=document.getElementById('tab-new');if(tn)tn.hidden=tab!=='new';
  [].forEach.call(document.querySelectorAll('.tabs button'),function(b){b.classList.toggle('on',b.dataset.tab===tab)})}
[].forEach.call(document.querySelectorAll('select[data-filter]'),function(s){s.addEventListener('change',applyFilter)});
function applyFilter(){var f={};[].forEach.call(document.querySelectorAll('select[data-filter]'),function(s){f[s.dataset.filter]=s.value});
  [].forEach.call(document.querySelectorAll('.card'),function(c){var ok=(!f.chapter||c.dataset.chapter===f.chapter)&&(!f.triage||c.dataset.triage===f.triage)&&(!f.sev||c.dataset.sev===f.sev)&&(!f.cat||c.dataset.cat===f.cat);c.hidden=!ok});
  [].forEach.call(document.querySelectorAll('mark'),function(m){var c=document.getElementById('card-'+m.dataset.cid);m.hidden=!!(c&&c.hidden)})}
document.getElementById('batch').addEventListener('click',function(){post('/api/batch_adopt',{action:'batch_adopt',batchId:'ui-'+Date.now(),commentIds:DATA.batchIds,source:'ui',actor:'editor'})});
document.addEventListener('keydown',function(e){var k=e.key;
  if((e.ctrlKey||e.metaKey)&&(k==='z'||k==='Z')){e.preventDefault();if(DATA.lastActionId)post('/api/undo',{action:'undo',targetActionId:DATA.lastActionId,source:'ui',actor:'editor'});return}
  if(e.target&&/INPUT|SELECT|TEXTAREA/.test(e.target.tagName))return;
  if(e.target&&e.target.isContentEditable)return;
  if(k==='j'||k==='J'||k==='ArrowRight')move(1);else if(k==='k'||k==='K'||k==='ArrowLeft')move(-1);
  else if(k==='Enter'){var c=cur();if(c){var b=c.querySelector('button[data-act="adopt"]');if(b)send(c.dataset.cid,'adopt')}}
  else if(k==='x'||k==='X'){var c2=cur();if(c2){var b2=c2.querySelector('button[data-act="dismiss"]');if(b2)send(c2.dataset.cid,'dismiss')}}
  else if(k==='u'||k==='U'){if(DATA.lastActionId)post('/api/undo',{action:'undo',targetActionId:DATA.lastActionId,source:'ui',actor:'editor'})}});
function structural(){notice('结构级修改请用 Word');return false}
/* ---- 新建审阅：选文件 → base64 上传 → 发起 → 轮询进度 → 完成后刷新进工作台 ---- */
(function(){
  var fi=document.getElementById('up-file'),nm=document.getElementById('up-name'),go=document.getElementById('up-go'),msg=document.getElementById('up-msg');
  var prog=document.getElementById('up-prog'),fill=document.getElementById('up-fill'),phase=document.getElementById('up-phase');
  if(!fi)return;
  function say(t,isErr){msg.textContent=t;msg.className=isErr?'small up-err':'small'}
  fi.addEventListener('change',function(){var f=fi.files&&fi.files[0];if(!f){nm.textContent='未选择文件';go.disabled=true;return}
    nm.textContent=f.name+'（'+Math.round(f.size/1024)+' KB）';go.disabled=false;say('')});
  function b64(f){return new Promise(function(res,rej){var r=new FileReader();r.onload=function(){res(String(r.result).split(',')[1]||'')};r.onerror=function(){rej(new Error('读取文件失败'))};r.readAsDataURL(f)})}
  function jpost(u,b){return fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error((j.error&&j.error.message)||('HTTP '+r.status));return j})})}
  go.addEventListener('click',function(){
    var f=fi.files&&fi.files[0];if(!f)return;
    go.disabled=true;say('读取文件…');
    b64(f).then(function(data){
      say('上传中…');
      return jpost('/api/upload',{fileName:f.name,contentBase64:data});
    }).then(function(up){
      say('已上传 '+up.fileName+'（'+up.bytes+' 字节），发起审阅…');
      return jpost('/api/review',{fileName:up.fileName,
        arm:document.getElementById('up-arm').value,
        precision:document.getElementById('up-precision').value,
        asOf:document.getElementById('up-asof').value,
        baseUrl:document.getElementById('up-baseurl').value,
        model:document.getElementById('up-model').value});
    }).then(function(r){
      prog.hidden=false;say('');
      var job=r.job,total=job.total||0;
      function tick(){
        fetch('/api/review/status',{method:'POST',headers:{'content-type':'application/json'},body:'{}'}).then(function(x){return x.json()}).then(function(s){
          var j=s.job;if(!j){say('作业丢失',true);return}
          var pct=total>0?Math.round(100*j.done/total):(j.status==='done'?100:0);
          fill.style.width=pct+'%';
          phase.textContent=j.phase+' · '+j.done+'/'+total+(total===0?'（本臂无 LLM 检查点）':'')+' · '+pct+'%';
          if(j.status==='running'){setTimeout(tick,1200);return}
          if(j.status==='done'){say('审阅完成，正在进入工作台…');setTimeout(function(){location.reload()},600);return}
          say('审阅失败：'+(j.error||'未知错误'),true);go.disabled=false;
        }).catch(function(e){say('轮询失败：'+e.message,true);go.disabled=false});
      }
      tick();
    }).catch(function(e){say(String(e.message||e),true);go.disabled=false;prog.hidden=true});
  });
})();
document.addEventListener('paste',function(e){var t=e.target.closest?e.target.closest('.blk'):null;if(!t)return;
  var txt=(e.clipboardData||window.clipboardData).getData('text');
  if(txt.indexOf('\\n')>=0||txt.indexOf('\\t')>=0||/<[a-z]/i.test(txt)){e.preventDefault();structural()}});
document.addEventListener('input',function(e){var t=e.target.closest?e.target.closest('.blk'):null;if(!t)return;
  if(t.querySelector('div,p,table,ul,ol,br,hr')||/[\\n\\t]/.test(t.textContent||'')){t.textContent=t.dataset.orig||'';structural()}});
[].forEach.call(document.querySelectorAll('.blk'),function(b){b.dataset.orig=b.textContent;
  b.addEventListener('blur',function(){var o=b.dataset.orig,n=b.textContent;if(o===n)return;
    var p=0,m=Math.min(o.length,n.length);while(p<m&&o[p]===n[p])p++;var s=0;while(s<m-p&&o[o.length-1-s]===n[n.length-1-s])s++;
    var es=p,ee=o.length-s,ne=n.length-s-p;var off={};
    DATA.comments.forEach(function(c){if(c.blockId!==b.dataset.block)return;if(c.start===null||c.end===null)return;
      if(ee<=c.start)off[c.id]={blockId:c.blockId,charStart:c.start+(ne-(ee-es)),charEnd:c.end+(ne-(ee-es))};
      else if(es>=c.end)off[c.id]={blockId:c.blockId,charStart:c.start,charEnd:c.end};
      else{var i=n.indexOf(c.exact,Math.max(0,c.start+(ne-(ee-es))));off[c.id]=i<0?null:{blockId:c.blockId,charStart:i,charEnd:i+c.exact.length}}});
    post('/api/action',{action:'edit',anchor:{blockId:b.dataset.block,charStart:es,charEnd:ee,quoteSelector:{exact:o.slice(es,ee),prefix:o.slice(Math.max(0,es-24),es),suffix:o.slice(ee,ee+24)}},
      before:{blockId:b.dataset.block,charStart:es,charEnd:ee,text:o.slice(es,ee)},after:{blockId:b.dataset.block,charStart:es,charEnd:ee,text:n.slice(es,ne)},
      offsetsAfter:off,source:'ui',actor:'editor'})})});
[].forEach.call(document.querySelectorAll('.fgroup input[type=checkbox]'),function(cb){cb.addEventListener('change',function(){var g=cb.closest('.fgroup');
  post('/api/format/decision',{fmtId:g.dataset.fmtid,requestId:g.dataset.reqid,decision:cb.dataset.decision,actor:'editor'})})});`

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
