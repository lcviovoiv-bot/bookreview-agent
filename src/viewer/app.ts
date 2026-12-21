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
function post(u,b){return fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(function(r){if(!r.ok)throw new Error('HTTP '+r.status);location.reload()}).catch(function(e){notice(String(e))})}
function notice(t){var n=document.getElementById('notice');n.textContent=t;n.style.display='block';setTimeout(function(){n.style.display='none'},3000)}
function send(cid,action){var id=cid.indexOf('c-')===0?cid.slice(2):cid;return post('/api/action',{commentId:id,action:action,source:'ui',actor:'editor'})}
function cur(){return document.querySelector('.card.on')}
function focusCard(el){if(!el)return;var p=cur();if(p)p.classList.remove('on');el.classList.add('on');el.scrollIntoView({block:'nearest'});
  var m=document.querySelector('mark[data-cid="'+el.dataset.cid+'"]');if(m){m.classList.add('on');m.scrollIntoView({block:'center'})}
  focusPdf(el.dataset.cid)}
/* v2.0 R2-03：PDF 坐标叠加层 —— 点击右栏卡片 → 切到原版校样并高亮对应框；点框 → 回右栏卡片 */
function pdfEnabled(){var v=document.getElementById('pdfview');return !!(v&&!v.hidden&&document.querySelector('.pdfbox'))}
function pdfShow(raw){var v=document.getElementById('pdfview'),t=document.getElementById('textview');if(!v||!t)return;
  v.hidden=!raw;t.hidden=raw;
  [].forEach.call(document.querySelectorAll('.viewtabs button'),function(b){b.classList.toggle('on',b.dataset.pdfview===(raw?'raw':'text'))})}
function focusPdf(cid){if(!cid)return;var v=document.getElementById('pdfview'),t=document.getElementById('textview');if(!v||!t)return;
  if(!v.querySelector('.pdfbox'))return; /* 无坐标表 / 无框 → 不切视图 */
  if(v.hidden)pdfShow(true);
  var all=v.querySelectorAll('.pdfbox'),o=null;
  for(var i=0;i<all.length;i++){all[i].classList.remove('on');if(all[i].dataset.cid===cid)o=all[i]}
  if(o){o.classList.add('on');o.scrollIntoView({block:'center'})}}
function move(d){var cs=[].slice.call(document.querySelectorAll('.card:not([hidden])'));var c=cur();var i=cs.indexOf(c);var n=cs[Math.max(0,Math.min(cs.length-1,(i<0?0:i)+d))];focusCard(n)}
document.addEventListener('click',function(e){var b=e.target.closest?e.target.closest('button[data-act]'):null;
  if(b){var card=b.closest('.card');send(card.dataset.cid,b.dataset.act);return}
  var t=e.target.closest?e.target.closest('.tabs button'):null;if(t){show(t.dataset.tab);return}
  var m=e.target.closest?e.target.closest('mark'):null;if(m){var c=document.getElementById('card-'+m.dataset.cid);if(c)focusCard(c);return}
  var x=e.target.closest?e.target.closest('.pdfbox'):null;if(x){var c2=document.getElementById('card-'+x.dataset.cid);if(c2)focusCard(c2);return}
  var vt=e.target.closest?e.target.closest('.viewtabs button'):null;if(vt){pdfShow(vt.dataset.pdfview==='raw');return}});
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
