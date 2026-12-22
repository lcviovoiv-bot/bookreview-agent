/**
 * src/viewer/app.ts —— 工作台单文件 HTML 的可复用 CSS / JS 工件（方案 §4 行 226；m-2）。
 *
 * 从 viewer/render.ts 抽出的内联样式与前端脚本，作为独立导出供 render.ts 组合成单文件 HTML：
 *   - VIEWER_STYLE：内联 <style> 内容（token 来自 report/tokens.ts，零外链 / CDN）；
 *   - VIEWER_SCRIPT：内联 <script> 内容（原生 JS，零第三方依赖）；
 *   - VIEWER_HTML_TEMPLATE：<head>/<body> 骨架，占位符 %%STYLE%% / %%SCRIPT%% / %%TITLE%% / %%BODY%%。
 * render.ts 仍输出单文件、零外链 HTML（把本模块的字符串原样内联），行为与本文件抽取前一致。
 */
import { BASE_CSS, DESIGN_TOKENS_CSS, SEVERITY_CSS } from '../report/tokens.ts'

/** 工作台 HTML 骨架：只含占位符，不含外链；render.ts 用字符串替换生成最终页。 */
export const VIEWER_HTML_TEMPLATE = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>%%TITLE%%</title>
<style>%%STYLE%%</style>
</head>
<body>
%%BODY%%
<script id="cua-data" type="application/json">%%DATA%%</script>
<script>%%SCRIPT%%</script>
</body>
</html>
`

export const VIEWER_STYLE = `${DESIGN_TOKENS_CSS}${BASE_CSS}${SEVERITY_CSS}
 body{background:var(--paper-3);color:var(--ink)}
 header{padding:var(--sp-3) var(--sp-4);border-bottom:1px solid var(--line);background:var(--paper);display:flex;gap:var(--sp-3);align-items:center;justify-content:space-between;flex-wrap:wrap}
 .brand-bar{width:100%;max-width:1120px;margin:0 auto;display:flex;align-items:center;justify-content:space-between;gap:var(--sp-3);flex-wrap:wrap}
 .brand{display:flex;align-items:center;gap:var(--sp-2);flex-wrap:wrap}
 .brand-badge{display:inline-flex;align-items:center;justify-content:center;width:32px;height:32px;border-radius:var(--r-md);background:var(--accent);color:var(--on-accent);font-weight:var(--fw-medium);font-size:var(--fs-13);flex-shrink:0}
 .brand-name{font-weight:var(--fw-medium);font-size:var(--fs-16);color:var(--ink)}
 .pill-soft{font-size:var(--fs-12);padding:2px var(--sp-2);border-radius:var(--r-pill);border:1px solid var(--line);color:var(--ink-3);background:var(--paper-3)}
 .header-tools{display:flex;align-items:center;gap:var(--sp-2);flex-wrap:wrap}
 .title{font:var(--fw-medium) var(--fs-16)/1.4 var(--font-sans)}
 .counts,.note{font-size:var(--fs-12);color:var(--ink-3)}
 select,button{font:inherit;padding:4px var(--sp-2);border:1px solid var(--line);border-radius:var(--r-md);background:var(--paper);color:var(--ink);cursor:pointer}
 button:hover:not([disabled]){background:var(--paper-3)}
 .tabs{display:inline-flex;gap:var(--sp-1);align-items:center}
 .tabs button{border:1px solid var(--line);border-radius:var(--r-md);padding:6px var(--sp-3);font-size:var(--fs-12);font-weight:var(--fw-medium);background:var(--paper);color:var(--ink-2)}
 .tabs button.on{border-color:var(--accent);background:var(--accent);color:var(--on-accent)}
 main{display:flex;height:calc(100vh - 64px)}
 #left{flex:1 1 60%;overflow:auto;padding:var(--sp-4);border-right:1px solid var(--line);background:var(--paper)}
 #right{flex:1 1 40%;overflow:auto;padding:var(--sp-3);background:var(--paper-3)}
 .blk{margin:6px 0;padding:var(--sp-1) var(--sp-2);border:1px solid transparent;border-radius:var(--r-xs);line-height:1.85}
 .blk:focus{border-color:var(--accent);box-shadow:var(--focus-ring)}
 .hd{font-weight:var(--fw-medium)}.h1{font-size:var(--fs-18)}.h2{font-size:var(--fs-16)}.h3{font-size:var(--fs-14)}
 .tbl{background:var(--paper-3);padding:6px;white-space:pre-wrap;font-family:var(--font-mono)}
 .small{font-size:var(--fs-12);color:var(--ink-3)}
 mark{background:var(--mark-open);cursor:pointer;border-radius:3px;padding:1px 2px}
 mark.st-adopted{background:var(--mark-adopted)}
 mark.st-dismissed{background:var(--mark-dismissed);color:var(--mark-dismissed-ink)}
 mark.st-edited{background:var(--mark-edited);outline:1px dashed var(--mark-edited-line)}
 mark.st-risk{background:var(--mark-risk);outline:1px dashed var(--mark-risk-line)}
 mark.st-stale{background:var(--mark-stale);color:var(--mark-stale-ink);text-decoration:line-through}
 mark.on{outline:2px solid var(--mark-on);outline-offset:1px}
 sup.ix{font-size:var(--fs-11);color:var(--mark-ix)}
 .card{border:1px solid var(--line);border-radius:var(--r-md);padding:var(--sp-3);margin:var(--sp-2) 0;background:var(--paper)}
 .card.on{border-color:var(--accent);box-shadow:var(--sh-pop)}
 .seg{margin:3px 0}.seg.why{white-space:pre-wrap;color:var(--ink-2)}.seg.states{display:flex;gap:var(--sp-2);flex-wrap:wrap;margin-top:var(--sp-1)}.state{color:var(--ink-3);font-size:var(--fs-12)}
 .sev-line{display:flex;gap:var(--sp-2);align-items:center;flex-wrap:wrap;margin:var(--sp-1) 0}
 .btn[disabled]{color:var(--ink-4);border-color:var(--line);cursor:not-allowed;opacity:.6}
 .btn-primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent);font-weight:var(--fw-medium)}
 .btn-primary:hover:not([disabled]){background:var(--accent-hover);border-color:var(--accent-hover)}
 .empty{padding:var(--sp-4);color:var(--ink-3)}
 .fgroup{padding:6px;border-bottom:1px solid var(--line-2)}
 .fcount{margin:0 var(--sp-3);color:var(--ink-3)}
 #notice{position:fixed;bottom:var(--sp-3);right:var(--sp-3);background:var(--ink);color:var(--paper);padding:8px 14px;border-radius:var(--r-md);display:none;z-index:50;font-size:var(--fs-12)}
 /* 首页：原型卡片式布局（零硬编码色，全部走 tokens.ts） */
 .up{max-width:1120px;margin:0 auto;display:flex;flex-direction:column;gap:var(--sp-3);padding:var(--sp-2) 0 var(--sp-4)}
 .up-card{background:var(--paper);border:1px solid var(--line);border-radius:14px;padding:var(--sp-4);display:flex;flex-direction:column;gap:var(--sp-3)}
 .up-head{display:flex;align-items:flex-start;justify-content:space-between;gap:var(--sp-2);flex-wrap:wrap}
 .up-title{font-size:var(--fs-18);font-weight:var(--fw-medium);margin:0 0 4px}
 .up-hint{color:var(--ink-3);font-size:var(--fs-12);margin:0}
 .up-badge-ok{font-size:var(--fs-12);padding:4px var(--sp-3);border-radius:var(--r-pill);background:var(--success-container);color:var(--success-on-container);font-weight:var(--fw-medium)}
 .up-drop{border:2px dashed var(--accent);border-radius:12px;background:var(--paper-3);padding:28px var(--sp-4);text-align:center;display:flex;flex-direction:column;align-items:center;gap:var(--sp-2);transition:background .15s}
 .up-drop.dragover{background:var(--accent-container)}
 .up-drop-icon{font-size:28px;line-height:1}
 .up-drop-title{font-size:var(--fs-14);font-weight:var(--fw-medium);color:var(--ink)}
 .up-drop-sub{font-size:var(--fs-12);color:var(--ink-3)}
 .up-drop-actions{display:flex;align-items:center;justify-content:center;gap:var(--sp-2);flex-wrap:wrap;margin-top:4px}
 .up-file{border:1px solid var(--line);border-radius:var(--r-md);padding:7px 14px;cursor:pointer;background:var(--paper);color:var(--ink);font-size:var(--fs-12);font-weight:var(--fw-medium)}
 .up-file:hover{background:var(--paper-3)}
 .up-file-primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent)}
 .up-file-primary:hover{background:var(--accent-hover);border-color:var(--accent-hover)}
 .up-file input{display:none}
 .up-panel{background:var(--paper-3);border:1px solid var(--line);border-radius:12px;padding:var(--sp-3);display:flex;flex-direction:column;gap:var(--sp-2)}
 .up-panel-head{display:flex;align-items:center;justify-content:space-between;gap:var(--sp-2);flex-wrap:wrap}
 .up-sub-inline{font-size:var(--fs-14);font-weight:var(--fw-medium);color:var(--ink)}
 .up-spec-drop{border:1px dashed var(--border-strong);border-radius:var(--r-md);background:var(--paper);padding:var(--sp-3);text-align:center;display:flex;flex-direction:column;align-items:center;gap:6px}
 .up-spec-drop.dragover{background:var(--accent-container);border-color:var(--accent)}
 .up-spec-title{font-size:var(--fs-13);font-weight:var(--fw-medium);color:var(--ink)}
 .up-checks{display:flex;align-items:center;gap:var(--sp-4);flex-wrap:wrap;padding-top:4px}
 .up-check{display:inline-flex;align-items:center;gap:6px;font-size:var(--fs-12);color:var(--ink);cursor:pointer;user-select:none}
 .up-check input{accent-color:var(--accent);width:15px;height:15px;cursor:pointer}
 .up-row{display:flex;gap:var(--sp-2);align-items:center;flex-wrap:wrap}
 .up-row label{display:flex;gap:var(--sp-1);align-items:center;font-size:var(--fs-12)}
 .up-row input[type=text]{font:inherit;padding:5px var(--sp-2);border:1px solid var(--line);border-radius:var(--r-md);background:var(--paper);color:var(--ink)}
 .up-grid-3{display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:var(--sp-2)}
 .up-field{display:flex;flex-direction:column;gap:4px;font-size:var(--fs-12);color:var(--ink-2)}
 .up-field select{width:100%;padding:7px var(--sp-2);border-radius:var(--r-md);border:1px solid var(--line);background:var(--paper)}
 .up-adv{margin-top:2px}
 .up-adv summary{cursor:pointer;user-select:none}
 .up-cta-row{display:flex;align-items:center;gap:var(--sp-3);flex-wrap:wrap;margin-top:4px}
 .btn-cta{padding:10px 22px;border-radius:var(--r-md);border:1px solid var(--accent);background:var(--accent);color:var(--on-accent);font-size:var(--fs-13);font-weight:var(--fw-medium);cursor:pointer}
 .btn-cta:hover:not([disabled]){background:var(--accent-hover);border-color:var(--accent-hover)}
 .btn-cta[disabled]{opacity:.5;cursor:not-allowed}
 .up-err{color:var(--sev-critical)}
 .up-prog{margin:var(--sp-2) 0}
 .up-bar{height:8px;border:1px solid var(--line);border-radius:var(--r-pill);overflow:hidden;background:var(--paper)}
 #up-fill{height:100%;width:0;background:var(--accent);transition:width .2s}
 .up-sub{margin-top:var(--sp-3);font-weight:var(--fw-medium);font-size:var(--fs-14)}
 .up-tags{gap:var(--sp-2)}
 .up-tag{border:1px solid var(--line);border-radius:var(--r-pill);padding:4px 10px;cursor:pointer;background:var(--paper);font-size:var(--fs-12);color:var(--ink-2)}
 .up-tag:hover{border-color:var(--accent);color:var(--accent)}
 #up-userprompt{width:100%;box-sizing:border-box;font:inherit;font-size:var(--fs-13);padding:var(--sp-2) var(--sp-3);border:1px solid var(--line);border-radius:var(--r-md);background:var(--paper);color:var(--ink);resize:vertical}
 .q0{margin:var(--sp-1) 0;padding:var(--sp-2) var(--sp-3);border:1px solid var(--line);border-radius:var(--r-md);background:var(--paper-3);font-size:var(--fs-12)}
 .q0 .q0-warn{color:var(--notice-text);background:var(--notice-bg);border:1px solid var(--notice-border);border-radius:var(--r-xs);padding:2px var(--sp-1);margin:2px 0;display:block}
 .hist-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:var(--sp-2)}
 .hist-card{border:1px solid var(--line);border-radius:12px;padding:var(--sp-3);background:var(--paper-3);display:flex;flex-direction:column;gap:6px}
 .hist-card:hover{border-color:var(--accent)}
 .hist-card .hname{font-weight:var(--fw-medium);font-size:var(--fs-14);color:var(--ink)}
 .hist-act{margin-top:4px}
 .hist-row{display:flex;gap:var(--sp-2);align-items:center;padding:var(--sp-1) 0;border-bottom:1px solid var(--line-2)}
 /* v2.0 §3.5 ② 左侧可折叠概览与章节目录栏 */
 .ws-body{display:flex;height:calc(100vh - 60px);overflow:hidden}
 .ws-body>main{flex:1 1 auto;min-width:0;height:100%}
 .drawer{flex:0 0 280px;max-width:280px;overflow:auto;border-right:1px solid var(--line);background:var(--paper-3);padding:var(--sp-3);display:flex;flex-direction:column;gap:var(--sp-3)}
 .drawer[hidden]{display:none}
 .drawer-head{display:flex;align-items:center;justify-content:space-between;font-weight:var(--fw-medium);font-size:var(--fs-13);color:var(--ink-2);padding-bottom:var(--sp-1);border-bottom:1px solid var(--line)}
 .drawer-sec{display:flex;flex-direction:column;gap:var(--sp-2)}
 .drawer-label{font-size:var(--fs-12);font-weight:var(--fw-medium);color:var(--ink-3)}
 .btn-drawer{cursor:pointer;font-size:var(--fs-12);padding:4px var(--sp-2)}
 .topbar{display:flex;flex-direction:column;gap:var(--sp-2);width:100%;font-size:var(--fs-12)}
 .tb{border:1px solid var(--line);border-radius:var(--r-sm);padding:var(--sp-1) var(--sp-2);background:var(--paper);line-height:1.45}
 .tb-red{border-color:var(--danger);color:var(--danger-on-container);background:var(--danger-container)}
 .tb-ok{border-color:var(--success);color:var(--success-on-container);background:var(--success-container)}
 .tb-rate{border-color:var(--accent);color:var(--accent-on-container);background:var(--accent-container)}
 .chnav-bar{display:flex;flex-direction:column;gap:var(--sp-1);width:100%}
 .chnav{text-align:left;font-size:var(--fs-12);padding:var(--sp-1) var(--sp-2);border:1px solid var(--line);border-radius:var(--r-sm);background:var(--paper);color:var(--ink-2);cursor:pointer;line-height:1.4}
 .chnav:hover{border-color:var(--accent);color:var(--accent);background:var(--accent-soft)}
 /* v2.0 §3.5 ②：纯两栏（左 62% / 右 38%）+ 按章分片 */
 #left{flex:0 0 62%;max-width:62%}
 #right{flex:0 0 38%;max-width:38%}
 .chsec{margin:0 0 var(--sp-4) 0}
 .chtitle{font-size:var(--fs-16);font-weight:var(--fw-medium);margin:var(--sp-2) 0;padding-bottom:var(--sp-1);border-bottom:1px solid var(--line-2)}
 .cardchunk[data-lazy="1"]{display:none}
 .cardchunk.mounted{display:block}
 .btn-all{margin-left:var(--sp-1);border-color:var(--accent);color:var(--accent);background:var(--accent-soft);cursor:pointer}
 .card{scroll-margin-top:var(--sp-4)}
 mark{scroll-margin-top:35%}
 /* 首页（未载入书稿）：居中宽卡片，下方上传面板铺满整个页面 */
 body.home-mode .ws-body{height:calc(100vh - 60px)}
 body.home-mode main{height:100%}
 body.home-mode #left{display:none}
 body.home-mode #right{flex:1 1 100%;max-width:100%;padding:var(--sp-3) var(--sp-4)}`
// v2.0 R2-03：PDF 坐标高亮（离线原版校样视图）。颜色只用 design token（ci-assert no-hardcoded-colors）。
export const PDF_OVERLAY_CSS = `
 .viewtabs{display:flex;gap:var(--sp-1);margin:0 0 var(--sp-2) 0}
 .viewtabs button.on{border-color:var(--accent);color:var(--accent)}
 #pdfview[hidden],#left[hidden]{display:none}
 .pdfpage{position:relative;width:100%;max-width:680px;margin:0 auto var(--sp-3);background:var(--paper-2);border:1px solid var(--line);border-radius:var(--r-xs);box-shadow:var(--sh-pop)}
 .pdfpage .ph{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--ink-4);font-size:var(--fs-12);pointer-events:none}
 .pdfpage .pgno{position:absolute;right:var(--sp-1);bottom:var(--sp-1);font-size:var(--fs-11);color:var(--ink-4)}
 .pdfbox{position:absolute;box-sizing:border-box;border:1.5px solid var(--mark-open);background:var(--mark-open);opacity:.38;cursor:pointer;border-radius:2px}
 .pdfbox.st-adopted{border-color:var(--mark-adopted);background:var(--mark-adopted)}
 .pdfbox.st-dismissed{border-color:var(--mark-dismissed-ink);background:var(--mark-dismissed);opacity:.2}
 .pdfbox.st-edited{border-color:var(--mark-edited-line);background:var(--mark-edited)}
 .pdfbox.st-risk{border-color:var(--mark-risk-line);background:var(--mark-risk)}
 .pdfbox.st-stale{border-color:var(--mark-stale-ink);background:var(--mark-stale);opacity:.25}
 .pdfbox.on{outline:2px solid var(--mark-on);opacity:.6}
 .pdfbox .ix{position:absolute;left:0;top:-1.2em;font-size:var(--fs-11);color:var(--mark-ix);font-weight:var(--fw-medium)}
 .pdflink{margin-left:var(--sp-2)}
 .pdfempty{padding:var(--sp-4);color:var(--ink-3)}`

export const VIEWER_SCRIPT = `var DATA=JSON.parse(document.getElementById('cua-data').textContent);
/* 局部增量更新（B-6）：所有写操作成功后用后端返回的 ui 快照更新统计/卡片/左栏块，不重载整页 */
function notice(t){var n=document.getElementById('notice');if(!n)return;n.textContent=t;n.style.display='block';setTimeout(function(){n.style.display='none'},3000)}
function parseHtml(h){try{var d=new DOMParser().parseFromString(String(h||''),'text/html');return d.body?d.body.firstElementChild:null}catch(e){return null}}
function normCid(c){c=String(c||'');return c.indexOf('c-')===0?c:'c-'+c}
function rawCid(c){c=String(c||'');return c.indexOf('c-')===0?c.slice(2):c}
function patchDom(cards,blocks){
  if(cards){Object.keys(cards).forEach(function(cid){
    var old=document.getElementById('card-'+normCid(cid))||document.getElementById('card-'+cid);
    if(!old||!old.parentNode)return;
    var wasOn=old.classList.contains('on');
    var n=parseHtml(cards[cid]);
    if(n){if(wasOn)n.classList.add('on');old.parentNode.replaceChild(n,old)}
  })}
  if(blocks){Object.keys(blocks).forEach(function(bid){
    var blks=document.querySelectorAll('.blk'),old=null;for(var i=0;i<blks.length;i++){if(blks[i].dataset.block===bid){old=blks[i];break}}
    if(!old)return;var frag=parseHtml(blocks[bid]);if(!frag)return;
    while(old.firstChild)old.removeChild(old.firstChild);
    while(frag.firstChild)old.appendChild(frag.firstChild);
    old.dataset.orig=blkText(old);
  })}
  applyFilter();
}
function applyUi(u){
  if(!u)return;
  DATA.ui=u;
  if(u.lastActionId!==undefined)DATA.lastActionId=u.lastActionId;
  if(typeof u.batchIds!=='undefined')DATA.batchIds=u.batchIds;
  if(u.countsText){var e=document.getElementById('counts');if(e)e.textContent=u.countsText}
  if(u.redlineText){var e2=document.getElementById('tb-redline');if(e2){e2.textContent=u.redlineText;var trig=u.redlineText.indexOf('未触发')<0;e2.classList.toggle('tb-red',trig);e2.classList.toggle('tb-ok',!trig)}}
  if(u.errorrateText){var e3=document.getElementById('tb-errorrate');if(e3)e3.textContent=u.errorrateText}
  if(u.riskText){var e4=document.getElementById('tb-risk');if(e4)e4.textContent=u.riskText}
  if(u.batchButtonText){var e5=document.getElementById('batch');if(e5)e5.textContent=u.batchButtonText}
  if(u.cards||u.blocks)patchDom(u.cards,u.blocks);else applyFilter();
}
function applyPatches(j){if(!j)return;if(j.cards||j.blocks)patchDom(j.cards,j.blocks)}
function post(u,b){return fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error((j&&j.error&&j.error.message)||('HTTP '+r.status));if(j&&j.ui)applyUi(j.ui);applyPatches(j);return j})}).catch(function(e){notice(String(e&&e.message||e));return null})}
function send(cid,action){var id=cid.indexOf('c-')===0?cid.slice(2):cid;return post('/api/action',{commentId:id,action:action,source:'ui',actor:'editor'})}
function cur(){return document.querySelector('.card.on')}
/* B-4② 连续撤销：DATA.ui.lastActionId 由后端按「跳过 undo + 跳过已被撤销的动作」计算 */
function undoLast(){var id=(DATA.ui&&DATA.ui.lastActionId)||DATA.lastActionId;if(!id){notice('没有可撤销的动作');return null}return post('/api/undo',{action:'undo',targetActionId:id,source:'ui',actor:'editor'})}
/* v2.0 R2-03：PDF 坐标叠加层 —— 点击右栏卡片 → 切到原版校样并高亮对应框；点框 → 回右栏卡片 */
function pdfEnabled(){var v=document.getElementById('pdfview');return !!(v&&!v.hidden&&document.querySelector('.pdfbox'))}
function pdfShow(raw){var v=document.getElementById('pdfview'),t=document.getElementById('textview');if(!v||!t)return;
  v.hidden=!raw;t.hidden=raw;
  [].forEach.call(document.querySelectorAll('.viewtabs button'),function(b){b.classList.toggle('on',b.dataset.pdfview===(raw?'raw':'text'))})}
function focusPdf(cid){if(!cid)return;var v=document.getElementById('pdfview'),t=document.getElementById('textview');if(!v||!t)return;
  if(!v.querySelector('.pdfbox'))return; /* 无坐标表 / 无框 → 不切视图 */
  if(v.hidden)pdfShow(true);
  var all=v.querySelectorAll('.pdfbox'),o=null,wantRaw=rawCid(cid),wantNorm=normCid(cid);
  for(var i=0;i<all.length;i++){all[i].classList.remove('on');var dc=all[i].dataset.cid||'';if(dc===cid||dc===wantRaw||dc===wantNorm)o=all[i]}
  if(o){o.classList.add('on');o.scrollIntoView({block:'center'})}}
/* ---- v2.0 §3.5 ②：双栏双向水平自动对齐（点击 + 滚动均只滚对侧栏，精确对齐到同一水平线） ---- */
var ALIGN_RATIO=0.3;
var SYNC_LOCK=0;
function contentTop(el,pane){var t=0,n=el;while(n&&n!==pane){t+=n.offsetTop||0;n=n.offsetParent}return t}
function alignPanes(sourceEl,targetEl){
  var L=document.getElementById('left'),R=document.getElementById('right');
  if(!L||!R||!sourceEl||!targetEl||sourceEl===targetEl)return;
  var srcPane=sourceEl.closest('#left')?L:R,tgtPane=srcPane===L?R:L;
  var relY;
  if(sourceEl.getBoundingClientRect&&srcPane.getBoundingClientRect&&targetEl.getBoundingClientRect&&tgtPane.getBoundingClientRect){
    relY=sourceEl.getBoundingClientRect().top-srcPane.getBoundingClientRect().top;
    var curTgtY=targetEl.getBoundingClientRect().top-tgtPane.getBoundingClientRect().top;
    var nextTop=Math.max(0,tgtPane.scrollTop+(curTgtY-relY));
    SYNC_LOCK=Date.now()+220;
    tgtPane.scrollTop=nextTop;
    return;
  }
  var vh=tgtPane.clientHeight||window.innerHeight||0;
  var tgtTop=contentTop(targetEl,tgtPane);
  SYNC_LOCK=Date.now()+220;
  tgtPane.scrollTop=Math.max(0,tgtTop-ALIGN_RATIO*vh);
}
function syncScrollFrom(side){
  if(Date.now()<SYNC_LOCK)return;
  var L=document.getElementById('left'),R=document.getElementById('right');
  if(!L||!R||L.hidden)return;
  var pane=side==='left'?L:R,pRect=pane.getBoundingClientRect();
  var anchorY=pRect.top+Math.min(120,pRect.height*0.25);
  var sel=side==='left'?'mark[data-cid]:not([hidden])':'.card:not([hidden])';
  var els=pane.querySelectorAll(sel),best=null,bestDist=1e9;
  for(var i=0;i<els.length;i++){
    var r=els[i].getBoundingClientRect();
    if(r.bottom<pRect.top||r.top>pRect.bottom)continue;
    var d=Math.abs(r.top-anchorY);
    if(d<bestDist){bestDist=d;best=els[i]}
  }
  if(!best)return;
  var cid=best.dataset.cid;
  var target=side==='left'?ensureCardMounted(cid):document.querySelector('mark[data-cid="'+normCid(cid)+'"]');
  if(!target)return;
  var pm=document.querySelector('mark.on');if(pm)pm.classList.remove('on');
  var pc=cur();if(pc)pc.classList.remove('on');
  if(side==='left'){best.classList.add('on');target.classList.add('on')}
  else{best.classList.add('on');target.classList.add('on')}
  alignPanes(best,target);
}
/* 右栏按章分片：滚到已挂载片的末尾时挂下一片（不做条数截断，只是延后挂载） */
function mountChunk(chunk){if(!chunk)return;chunk.dataset.lazy='';chunk.classList.add('mounted')}
function mountNextChunk(chunk){
  var next=chunk.nextElementSibling;
  while(next&&!next.classList.contains('cardchunk'))next=next.nextElementSibling;
  if(!next||!next.dataset.lazy)return null;
  mountChunk(next);
  return next;
}
/* M-2：从卡片容器侧找（左栏 <mark> 的 closest('.cardchunk') 恒 null，旧的懒挂载路径是死代码） */
function ensureCardMounted(cid){
  var want=normCid(cid);
  var c=document.getElementById('card-'+want)||document.getElementById('card-'+cid);
  if(c)return c;
  var lazy=document.querySelectorAll('.cardchunk[data-lazy="1"]');
  for(var i=0;i<lazy.length;i++){mountChunk(lazy[i]);c=document.getElementById('card-'+want)||document.getElementById('card-'+cid);if(c)return c}
  return document.getElementById('card-'+want)||document.getElementById('card-'+cid);
}
function focusCard(el,fromEl){if(!el)return;var p=cur();if(p)p.classList.remove('on');el.classList.add('on');
  var pm=document.querySelector('mark.on');if(pm)pm.classList.remove('on');
  var m=document.querySelector('mark[data-cid="'+el.dataset.cid+'"]');
  if(m){m.classList.add('on')}
  if(fromEl&&fromEl.closest&&fromEl.closest('#left')){alignPanes(fromEl,el)}
  else if(m){alignPanes(el,m)}
  focusPdf(el.dataset.cid)}
function move(d){var cs=[].slice.call(document.querySelectorAll('.card:not([hidden])'));var c=cur();var i=cs.indexOf(c);var n=cs[Math.max(0,Math.min(cs.length-1,(i<0?0:i)+d))];if(n)ensureCardMounted(n.dataset.cid);focusCard(n)}
/* M-1：全文修改 — 按后端统计的真实 N 处（同 ruleId + 同 old→new 的可批量 A 类条目）整组提交 */
function batchIdsOf(cid){var id=cid.indexOf('c-')===0?cid.slice(2):cid,cs=(DATA.ui&&DATA.ui.comments)||[],out=[];
  for(var i=0;i<cs.length;i++){if(cs[i].id===id)return cs[i].batchIds||[]}
  return out}
function batchSame(cid){
  var ids=batchIdsOf(cid);
  if(!ids.length){notice('该条不属于可全文替换的 A 类（或属版权页/书名页/涉政类，已排除）');return}
  if(!window.confirm('将按同一替换规则修改全书 '+ids.length+' 处，确定继续？'))return;
  post('/api/batch_adopt',{action:'batch_adopt',batchId:'ui-same-'+Date.now(),commentIds:ids,source:'ui',actor:'editor'})}
function jumpChapter(chapterId){
  var sec=document.querySelector('.chsec[data-chapter="'+chapterId+'"]');
  var pane=document.getElementById('left');
  if(sec&&pane)pane.scrollTop=Math.max(0,contentTop(sec,pane)-ALIGN_RATIO*(pane.clientHeight||0));
  var first=document.querySelector('.cardchunk[data-chapter="'+chapterId+'"]');
  while(first&&first.dataset.lazy){mountChunk(first);first=first.nextElementSibling;while(first&&!first.classList.contains('cardchunk'))first=first.nextElementSibling}
  var card=first?first.querySelector('.card'):null;
  if(card)focusCard(card)}
function openHistory(bookId,resume){
  post(resume?'/api/resume':'/api/open',{bookId:bookId,source:'ui',actor:'editor'}).then(function(j){if(j&&j.ok)return swapPage()})}
/* B-6：进入工作台（上传审阅完成 / 打开历史书稿）不整页重载：取新页 HTML 后局部替换 header+main+数据，再重绑事件 */
function swapPage(){return fetch('/').then(function(r){return r.text()}).then(function(html){
  try{
    var doc=new DOMParser().parseFromString(html,'text/html');
    if(doc.body)document.body.className=doc.body.className||'';
    var nh=doc.querySelector('header'),nb=doc.querySelector('.ws-body'),nd=doc.getElementById('cua-data');
    var oh=document.querySelector('header'),ob=document.querySelector('.ws-body');
    if(nh&&oh&&oh.parentNode)oh.parentNode.replaceChild(document.importNode(nh,true),oh);
    if(nb&&ob&&ob.parentNode)ob.parentNode.replaceChild(document.importNode(nb,true),ob);
    if(nd){var cd=document.getElementById('cua-data');if(cd)cd.textContent=nd.textContent;DATA=JSON.parse(cd.textContent)}
    bindAll();
    return true;
  }catch(e){notice('切换工作台失败：'+e.message);return false}
})}
function bindAll(){bindBlocks();bindFilters();bindScroll();bindFormat()}
/* 右栏懒挂载 + 左右双栏滚动自动水平对齐 */
function bindScroll(){
  var L=document.getElementById('left'),R=document.getElementById('right');
  var rafL=0,rafR=0;
  if(L){L.addEventListener('scroll',function(){
    if(rafL)return;rafL=requestAnimationFrame(function(){rafL=0;syncScrollFrom('left')});
  },{passive:true})}
  if(R){R.addEventListener('scroll',function(){
    if(R.scrollTop+R.clientHeight>=R.scrollHeight-200){
      var lazy=document.querySelector('.cardchunk[data-lazy="1"]');
      if(lazy)mountNextChunk(lazy);
    }
    if(rafR)return;rafR=requestAnimationFrame(function(){rafR=0;syncScrollFrom('right')});
  },{passive:true})}
}
function bindFilters(){[].forEach.call(document.querySelectorAll('select[data-filter]'),function(s){s.addEventListener('change',applyFilter)})}
/* B-4③：format 组勾选 → 整组全部 ids 各发一条 decision（不再只传首条 id） */
function bindFormat(){[].forEach.call(document.querySelectorAll('.fgroup input[type=checkbox]'),function(cb){cb.addEventListener('change',function(){
  var g=cb.closest('.fgroup');if(!g)return;
  [].forEach.call(g.querySelectorAll('input[type=checkbox]'),function(o){if(o!==cb)o.checked=false});
  if(!cb.checked)return;
  var ids=String(g.dataset.fmtids||g.dataset.fmtid||'').split(',').filter(function(x){return x});
  ids.forEach(function(id){post('/api/format/decision',{fmtId:id,requestId:g.dataset.reqid,decision:cb.dataset.decision,actor:'editor'})});
})})}
document.addEventListener('click',function(e){var b=e.target.closest?e.target.closest('button[data-act]'):null;
  if(b){var card=b.closest('.card');
    if(b.dataset.act==='batch_same'){batchSame(b.dataset.cid||(card&&card.dataset.cid));return}
    send(card.dataset.cid,b.dataset.act);return}
  var nav=e.target.closest?e.target.closest('.chnav'):null;
  if(nav){jumpChapter(nav.dataset.jump);return}
  var hb=e.target.closest?e.target.closest('button[data-open],button[data-resume]'):null;
  if(hb){openHistory(hb.dataset.open||hb.dataset.resume,!!hb.dataset.resume);return}
  var t=e.target.closest?e.target.closest('.tabs button'):null;if(t){show(t.dataset.tab);return}
  var m=e.target.closest?e.target.closest('mark'):null;if(m){var c=ensureCardMounted(m.dataset.cid);if(c)focusCard(c,m);return}
  var x=e.target.closest?e.target.closest('.pdfbox'):null;if(x){var c2=ensureCardMounted(x.dataset.cid);if(c2)focusCard(c2,x);return}
  var vt=e.target.closest?e.target.closest('.viewtabs button'):null;if(vt){pdfShow(vt.dataset.pdfview==='raw');return}});
function show(tab){document.getElementById('tab-review').hidden=tab!=='review';document.getElementById('tab-format').hidden=tab!=='format';
  var tn=document.getElementById('tab-new');if(tn)tn.hidden=tab!=='new';
  [].forEach.call(document.querySelectorAll('.tabs button'),function(b){b.classList.toggle('on',b.dataset.tab===tab)})}
function applyFilter(){var f={};[].forEach.call(document.querySelectorAll('select[data-filter]'),function(s){f[s.dataset.filter]=s.value});
  [].forEach.call(document.querySelectorAll('.card'),function(c){var ok=(!f.chapter||c.dataset.chapter===f.chapter)&&(!f.triage||c.dataset.triage===f.triage)&&(!f.sev||c.dataset.sev===f.sev)&&(!f.cat||c.dataset.cat===f.cat);c.hidden=!ok});
  [].forEach.call(document.querySelectorAll('mark'),function(m){var c=document.getElementById('card-'+normCid(m.dataset.cid));m.hidden=!!(c&&c.hidden)});
  [].forEach.call(document.querySelectorAll('.pdfbox'),function(pb){var c=document.getElementById('card-'+normCid(pb.dataset.cid));pb.hidden=!!(c&&c.hidden)})}
document.addEventListener('click',function(e){
  var dt=e.target&&e.target.closest?e.target.closest('#drawer-toggle,#drawer-close'):null;
  if(dt){var dr=document.getElementById('drawer'),tg=document.getElementById('drawer-toggle');if(dr){var open=dr.hidden;dr.hidden=!open;if(tg)tg.setAttribute('aria-expanded',open?'true':'false')}return}
  var b=e.target&&e.target.closest?e.target.closest('#batch'):null;if(!b||b.disabled)return;
  var ids=(DATA.ui&&DATA.ui.batchIds)||DATA.batchIds||[];if(!ids.length){notice('当前没有可批量修改的 A 类条目');return}
  post('/api/batch_adopt',{action:'batch_adopt',batchId:'ui-'+Date.now(),commentIds:ids,source:'ui',actor:'editor'})});
document.addEventListener('keydown',function(e){var k=e.key;
  if((e.ctrlKey||e.metaKey)&&(k==='z'||k==='Z')){e.preventDefault();undoLast();return}
  if(e.target&&/INPUT|SELECT|TEXTAREA/.test(e.target.tagName))return;
  if(e.target&&e.target.isContentEditable)return;
  if(k==='j'||k==='J'||k==='ArrowRight')move(1);else if(k==='k'||k==='K'||k==='ArrowLeft')move(-1);
  else if(k==='Enter'){var c=cur();if(c){var b=c.querySelector('button[data-act="adopt"]');if(b)send(c.dataset.cid,'adopt')}}
  else if(k==='x'||k==='X'){var c2=cur();if(c2){var b2=c2.querySelector('button[data-act="dismiss"]');if(b2)send(c2.dataset.cid,'dismiss')}}
  else if(k==='u'||k==='U'){undoLast()}});
function structural(){notice('结构级修改请用 Word');return false}
/* ---- v2.0 §3.5 ① 首页：Q0 体检摘要 / 格式规范编译 / userPrompt ---- */
(function(){
  function jpost(u,b){return fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error((j.error&&j.error.message)||('HTTP '+r.status));return j})})}
  function b64(f){return new Promise(function(res,rej){var r=new FileReader();r.onload=function(){res(String(r.result).split(',')[1]||'')};r.onerror=function(){rej(new Error('读取文件失败'))};r.readAsDataURL(f)})}
  /* 文本一律走 textContent（不拼 HTML 字符串） */
  function el(tag,cls,text){var n=document.createElement(tag);if(cls)n.className=cls;if(text!==undefined)n.textContent=text;return n}

  /* Q0 摘要：上传后先调 /api/q0（只解析不审阅） */
  var q0=document.getElementById('q0');
  function showQ0(s){
    if(!q0)return;q0.hidden=false;q0.textContent='';
    q0.appendChild(el('div','q0-line','《'+(s.title||s.fileName)+'》 · '+s.source+' · '+s.chapters+' 章 / '+s.blocks+' 块 / '+s.chars+' 字'));
    q0.appendChild(el('div','q0-line','乱码率 '+(s.garbledRate*100).toFixed(2)+'% · 扫描页 '+(s.scannedRatio*100).toFixed(2)+'% · 表格 '+s.tables+' · 脚注 '+s.footnotes+' · 公式 '+s.formulas));
    q0.appendChild(el('div','q0-line','地图/疆域类表述：'+(s.mapCaptions.length?s.mapCaptions.join('、'):'未检出')+' · 重大选题关键词：'+(s.majorTopics.length?s.majorTopics.join('、'):'未检出')));
    q0.appendChild(el('div','q0-line',s.acceptable?'Q0 质检通过，可以开始审阅':'Q0 质检未通过：'+s.warnings.join('；')));
    (s.warnings||[]).forEach(function(w){q0.appendChild(el('span','q0-warn',w))});
  }
  window.__brShowQ0=showQ0;

  /* 格式规范上传栏 */
  var sp=document.getElementById('sp-file'),spn=document.getElementById('sp-name'),spg=document.getElementById('sp-go'),spm=document.getElementById('sp-msg');
  if(sp&&spg){
    sp.addEventListener('change',function(){var f=sp.files&&sp.files[0];spn.textContent=f?f.name+'（'+Math.round(f.size/1024)+' KB）':'未选择文件';spg.disabled=!f;spm.textContent=''});
    spg.addEventListener('click',function(){
      var f=sp.files&&sp.files[0];if(!f)return;spg.disabled=true;spm.textContent='读取规范…';
      b64(f).then(function(d){return jpost('/api/spec',{fileName:f.name,contentBase64:d})})
        .then(function(r){spm.textContent='已编译为格式规则：'+(r.ruleIds||[]).join('、')+(r.warnings&&r.warnings.length?'（'+r.warnings.join('；')+'）':'')})
        .catch(function(e){spm.textContent='编译失败：'+String(e.message||e)})
        .then(function(){spg.disabled=false});
    });
  }

  /* userPrompt：2,000 字 + 快捷标签 → POST /api/user-prompt（记入 runtime.json） */
  var ta=document.getElementById('up-userprompt'),cnt=document.getElementById('up-count'),save=document.getElementById('up-prompt-save'),pm=document.getElementById('up-prompt-msg');
  if(ta&&save){
    var MAX=Number(ta.getAttribute('maxlength'))||2000;
    var upd=function(){if(cnt)cnt.textContent=ta.value.length+' / '+MAX};
    ta.addEventListener('input',upd);upd();
    save.addEventListener('click',function(){
      var tags=[];[].forEach.call(document.querySelectorAll('input[data-tag]'),function(c){if(c.checked)tags.push(c.dataset.tag)});
      save.disabled=true;pm.textContent='保存中…';
      jpost('/api/user-prompt',{text:ta.value,tags:tags})
        .then(function(r){pm.textContent='已保存（'+r.chars+' 字'+(r.truncated?'，超限已裁 '+r.truncated+' 字':'')+'），将注入 S4/S6 提示词'})
        .catch(function(e){pm.textContent='保存失败：'+String(e.message||e)})
        .then(function(){save.disabled=false});
    });
  }
})();
/* ---- 首页上传：选文件 → base64 上传 → Q0 摘要 → 发起 → 轮询进度 → 完成后进入工作台（局部替换，不整页重载） ---- */
(function(){
  var fi=document.getElementById('up-file'),nm=document.getElementById('up-name'),go=document.getElementById('up-go'),msg=document.getElementById('up-msg');
  var prog=document.getElementById('up-prog'),fill=document.getElementById('up-fill'),phase=document.getElementById('up-phase');
  if(!fi)return;
  function say(t,isErr){msg.textContent=t;msg.className=isErr?'small up-err':'small'}
  fi.addEventListener('change',function(){var f=fi.files&&fi.files[0];if(!f){nm.textContent='未选择文件';go.disabled=true;return}
    nm.textContent=f.name+'（'+Math.round(f.size/1024)+' KB）';go.disabled=false;say('')});
  /* 拖拽上传支持（书稿与格式规范） */
  function bindDrop(zoneId,inputEl){var z=document.getElementById(zoneId);if(!z||!inputEl)return;
    ['dragenter','dragover'].forEach(function(ev){z.addEventListener(ev,function(e){e.preventDefault();z.classList.add('dragover')})});
    ['dragleave','drop'].forEach(function(ev){z.addEventListener(ev,function(e){e.preventDefault();z.classList.remove('dragover')})});
    z.addEventListener('drop',function(e){var fs=e.dataTransfer&&e.dataTransfer.files;if(!fs||!fs.length)return;
      try{var dt=new DataTransfer();dt.items.add(fs[0]);inputEl.files=dt.files;inputEl.dispatchEvent(new Event('change'))}catch(_){}});
  }
  bindDrop('up-drop',fi);bindDrop('sp-drop',document.getElementById('sp-file'));
  function b64(f){return new Promise(function(res,rej){var r=new FileReader();r.onload=function(){res(String(r.result).split(',')[1]||'')};r.onerror=function(){rej(new Error('读取文件失败'))};r.readAsDataURL(f)})}
  function jpost(u,b){return fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error((j.error&&j.error.message)||('HTTP '+r.status));return j})})}
  go.addEventListener('click',function(){
    var f=fi.files&&fi.files[0];if(!f)return;
    go.disabled=true;say('读取文件…');
    b64(f).then(function(data){
      say('上传中…');
      return jpost('/api/upload',{fileName:f.name,contentBase64:data});
    }).then(function(up){
      say('已上传 '+up.fileName+'（'+up.bytes+' 字节），正在做 Q0 体检…');
      return jpost('/api/q0',{fileName:up.fileName}).then(function(q){
        if(window.__brShowQ0)window.__brShowQ0(q);
        if(q.acceptable===false){say('Q0 质检未通过，未发起审阅',true);go.disabled=false;throw new Error('Q0_GATE')}
        return up});
    }).then(function(up){
      say('Q0 通过，发起审阅…');
      return jpost('/api/review',{fileName:up.fileName,
        arm:document.getElementById('up-arm').value,
        precision:document.getElementById('up-precision').value,
        asOf:document.getElementById('up-asof').value,
        baseUrl:document.getElementById('up-baseurl').value,
        model:document.getElementById('up-model').value,
        enableStemOcr:!!(document.getElementById('opt-stem-ocr')&&document.getElementById('opt-stem-ocr').checked),
        enableCompliance:!!(document.getElementById('opt-compliance')&&document.getElementById('opt-compliance').checked)});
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
          if(j.status==='done'){say('审阅完成，正在进入工作台…');setTimeout(function(){swapPage()},300);return}
          say('审阅失败：'+(j.error||'未知错误'),true);go.disabled=false;
        }).catch(function(e){say('轮询失败：'+e.message,true);go.disabled=false});
      }
      tick();
    }).catch(function(e){say(String(e.message||e),true);go.disabled=false;prog.hidden=true});
  });
})();
/* ---- B-5：contenteditable 块 —— 取「纯文本」比较（剥掉角标 sup.ix / 依据标签 .basis），不再因块内含 <div class="para"> 而回滚 ---- */
function blkWrap(el){return el?el.firstElementChild:null}
function blkText(el){var w=blkWrap(el);if(!w)return '';var c=w.cloneNode(true);
  [].forEach.call(c.querySelectorAll('sup.ix,.basis'),function(n){if(n.parentNode)n.parentNode.removeChild(n)});
  return c.textContent||''}
function blkPlain(el){var w=blkWrap(el);if(!w||el.children.length!==1)return false;
  if(!w.matches||!w.matches('.para,pre,.hd,.small'))return false;
  if(w.querySelector('div,p,table,ul,ol,br,hr'))return false;
  return true}
function blkRestore(el){var w=blkWrap(el);if(!w)return;while(w.firstChild)w.removeChild(w.firstChild);w.appendChild(document.createTextNode(el.dataset.orig||''))}
function bindBlocks(){[].forEach.call(document.querySelectorAll('.blk'),function(b){
  b.dataset.orig=blkText(b);
  b.addEventListener('blur',function(){var o=b.dataset.orig||'',n=blkText(b);if(o===n)return;
    var p=0,m=Math.min(o.length,n.length);while(p<m&&o[p]===n[p])p++;var s=0;while(s<m-p&&o[o.length-1-s]===n[n.length-1-s])s++;
    var es=p,ee=o.length-s,ne=n.length-s; /* B-4①：ne 应为 n.length - s（原 n.length - s - p 错） */
    var newText=n.slice(es,ne);
    var offsets={};
    (DATA.comments||[]).forEach(function(c){if(c.blockId!==b.dataset.block)return;if(c.start===null||c.end===null)return;
      var d=newText.length-(ee-es);
      if(ee<=c.start)offsets[c.id]={blockId:c.blockId,charStart:c.start+d,charEnd:c.end+d};
      else if(es>=c.end)offsets[c.id]={blockId:c.blockId,charStart:c.start,charEnd:c.end};
      else{var i=n.indexOf(c.exact,Math.max(0,c.start+d));offsets[c.id]=i<0?null:{blockId:c.blockId,charStart:i,charEnd:i+c.exact.length}}});
    post('/api/action',{action:'edit',
      anchor:{blockId:b.dataset.block,charStart:es,charEnd:ee,quoteSelector:{exact:o.slice(es,ee),prefix:o.slice(Math.max(0,es-24),es),suffix:o.slice(ee,ee+24)}},
      before:{blockId:b.dataset.block,charStart:es,charEnd:ee,text:o.slice(es,ee)},
      after:{blockId:b.dataset.block,charStart:es,charEnd:es+newText.length,text:newText},
      offsetsAfter:offsets,source:'ui',actor:'editor'}).then(function(j){
      if(!j)return;
      b.dataset.orig=n;
      (DATA.comments||[]).forEach(function(c){
        if(!Object.prototype.hasOwnProperty.call(offsets,c.id))return;
        var next=offsets[c.id];
        if(next===null){c.start=null;c.end=null}
        else{c.start=next.charStart;c.end=next.charEnd}
      });
    });
  });
})}
document.addEventListener('input',function(e){var t=e.target.closest?e.target.closest('.blk'):null;if(!t)return;
  if(!blkPlain(t)||/[\\n\\t]/.test(blkText(t))){blkRestore(t);structural()}});
document.addEventListener('paste',function(e){var t=e.target.closest?e.target.closest('.blk'):null;if(!t)return;
  var txt=(e.clipboardData||window.clipboardData).getData('text');
  if(txt.indexOf('\\n')>=0||txt.indexOf('\\t')>=0||/<[a-z]/i.test(txt)){e.preventDefault();structural()}});
bindBlocks();bindFilters();bindScroll();bindFormat();`
