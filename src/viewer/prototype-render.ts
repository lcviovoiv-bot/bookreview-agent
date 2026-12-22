/**
 * src/viewer/prototype-render.ts —— 原型版编辑审校工作台（直连真实后端 API）。
 *
 * 100% 保留 docs/prototype/bookreview_workbench_prototype.html 的视觉设计、三页签导航、
 * 首页三栏上传卡片、严格两栏全文高亮 + 双向水平对齐 + 卡片处置（修改 / 全文修改 / 跳过）与导出页。
 *
 * 硬约束：
 *  - 零外部 CDN（纯原生 CSS + src/report/tokens.ts 变量，满足 ci-assert no-external-url / no-hardcoded-colors）；
 *  - 零 innerHTML（全部使用 DOM createElement / textContent / appendChild，杜绝 XSS）；
 *  - 全部操作直连真实后端：/api/workbench、/api/upload、/api/q0、/api/spec、/api/user-prompt、
 *    /api/review、/api/review/status、/api/open、/api/resume、/api/action、/api/batch_adopt、
 *    /api/undo、/api/download。
 */
import { BASE_CSS, DESIGN_TOKENS_CSS, SEVERITY_CSS } from '../report/tokens.ts'

const PROTO_CSS = `${DESIGN_TOKENS_CSS}${BASE_CSS}${SEVERITY_CSS}
*{box-sizing:border-box}
body{margin:0;padding:0;background:var(--paper-3);color:var(--ink);font-family:var(--font-sans);-webkit-font-smoothing:antialiased}
.wrap{max-width:1440px;margin:0 auto;padding:12px 16px;display:flex;flex-direction:column;gap:12px}
.panel{background:var(--paper);border:1px solid var(--line);border-radius:12px;padding:14px 16px}
.hdr{display:flex;flex-direction:column;gap:12px}
.hdr-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px}
.brand-box{display:flex;align-items:center;gap:10px;min-width:0;flex-wrap:wrap}
.brand-logo{width:32px;height:32px;border-radius:8px;background:var(--accent);color:var(--on-accent);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:13px;flex-shrink:0}
.brand-title{margin:0;font-size:16px;font-weight:700;color:var(--ink)}
.pill{font-size:12px;padding:2px 10px;border-radius:999px;background:var(--paper-3);color:var(--ink-2)}
.pill-outline{font-size:12px;padding:2px 10px;border-radius:999px;border:1px solid var(--line);color:var(--ink-3);background:var(--paper)}
.pill-ok{font-size:12px;padding:4px 10px;border-radius:999px;background:var(--success-container);color:var(--success-on-container);font-weight:500}
.nav-row{display:flex;flex-wrap:wrap;align-items:center;gap:8px;font-size:12px}
.nav-tabs{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.btn{font:inherit;font-size:12px;padding:6px 12px;border-radius:8px;border:1px solid var(--line);background:var(--paper);color:var(--ink);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:4px}
.btn:hover:not(:disabled){background:var(--paper-3)}
.btn:disabled{opacity:.45;cursor:not-allowed}
.btn-primary{background:var(--accent);border-color:var(--accent);color:var(--on-accent);font-weight:500}
.btn-primary:hover:not(:disabled){background:var(--accent-hover);border-color:var(--accent-hover)}
.btn-outline-accent{border-color:var(--accent);color:var(--accent);background:var(--paper)}
.btn-outline-accent:hover:not(:disabled){background:var(--accent-soft)}
.btn-sm{padding:4px 10px;font-size:12px;border-radius:6px}
.metrics{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px;padding-top:10px;border-top:1px solid var(--line);font-size:12px}
.metrics-items{display:flex;flex-wrap:wrap;align-items:center;gap:16px}
.m-val{font-weight:700}
.m-mono{font-family:var(--font-mono);font-variant-numeric:tabular-nums}
.m-ok{color:var(--success)}
.m-err{color:var(--danger)}
.m-warn{color:var(--notice-text)}
.m-muted{color:var(--ink-3)}
.filter-pills{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.fpill{padding:4px 10px;border-radius:999px;border:1px solid var(--line);background:var(--paper);color:var(--ink-2);font-size:12px;cursor:pointer}
.fpill.on{background:var(--accent);border-color:var(--accent);color:var(--on-accent);font-weight:500}
.hidden{display:none!important}
.toast{position:fixed;bottom:16px;right:16px;z-index:60;padding:10px 16px;border-radius:8px;border:1px solid var(--line);background:var(--paper);box-shadow:var(--sh-pop);font-size:12px;font-weight:500;max-width:420px}
/* Tab 1: Home */
.home-stack{display:flex;flex-direction:column;gap:12px}
.home-card{padding:20px 24px;display:flex;flex-direction:column;gap:16px}
.home-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px}
.home-h2{margin:0;font-size:16px;font-weight:700}
.home-sub{margin:4px 0 0;font-size:12px;color:var(--ink-3)}
.dropzone{border:2px dashed var(--accent);border-radius:12px;background:var(--paper-3);padding:26px 20px;text-align:center;cursor:pointer;display:flex;flex-direction:column;align-items:center;gap:8px;transition:background .15s}
.dropzone.dragover{background:var(--accent-container)}
.drop-ico{font-size:28px;line-height:1}
.drop-title{font-size:14px;font-weight:600;color:var(--ink)}
.drop-meta{font-size:12px;color:var(--ink-3)}
.drop-btns{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;padding-top:4px;align-items:center}
.home-grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:12px;font-size:12px}
.col-4{grid-column:span 4}
.col-5{grid-column:span 5}
.col-3{grid-column:span 3}
.col-6{grid-column:span 6}
.col-7{grid-column:span 7}
.col-12{grid-column:span 12}
@media(max-width:1024px){.col-4,.col-5,.col-3,.col-6,.col-7{grid-column:span 12}}
.subbox{padding:14px;border-radius:12px;background:var(--paper-3);border:1px solid var(--line);display:flex;flex-direction:column;gap:10px}
.subbox-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
.subbox-title{font-weight:700;color:var(--ink)}
.spec-drop{border:1px dashed var(--border-strong);border-radius:8px;background:var(--paper);padding:12px;text-align:center;display:flex;flex-direction:column;align-items:center;gap:6px;cursor:pointer}
.spec-drop.dragover{background:var(--accent-container);border-color:var(--accent)}
.checks-row{display:flex;flex-wrap:wrap;gap:14px;align-items:center}
.chk{display:inline-flex;align-items:center;gap:6px;cursor:pointer;color:var(--ink)}
.chk input{accent-color:var(--accent);width:14px;height:14px;cursor:pointer}
.prompt-ta{width:100%;background:var(--paper);border:1px solid var(--line);border-radius:8px;padding:8px 10px;font:inherit;font-size:12px;color:var(--ink);resize:vertical}
.chips{display:flex;flex-wrap:wrap;gap:6px}
.chip{padding:3px 8px;border-radius:999px;border:1px solid var(--line);background:var(--paper);color:var(--ink-2);font-size:12px;cursor:pointer}
.chip:hover{background:var(--accent-soft);border-color:var(--accent);color:var(--accent)}
.sel-label{display:flex;flex-direction:column;gap:4px;color:var(--ink-3);font-weight:500}
.sel-input{width:100%;background:var(--paper);border:1px solid var(--line);border-radius:8px;padding:6px 10px;font:inherit;font-size:12px;color:var(--ink)}
.q0-box{display:flex;flex-direction:column;gap:3px}
.q0-title{font-weight:600;color:var(--ink)}
.q0-warn{color:var(--notice-text);font-weight:500}
.cta-btn{width:100%;padding:10px 14px;border-radius:8px;border:1px solid var(--accent);background:var(--accent);color:var(--on-accent);font-weight:700;font-size:12px;cursor:pointer}
.cta-btn:hover:not(:disabled){background:var(--accent-hover)}
.cta-btn:disabled{opacity:.45;cursor:not-allowed}
.prog-box{padding:12px;border-radius:8px;background:var(--paper-3);border:1px solid var(--accent);display:flex;flex-direction:column;gap:8px;font-size:12px}
.prog-head{display:flex;justify-content:space-between;align-items:center}
.prog-track{width:100%;height:8px;background:var(--line-2);border-radius:999px;overflow:hidden}
.prog-fill{height:100%;background:var(--accent);width:0%;transition:width .25s}
.hist-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:10px}
.hist-item{text-align:left;padding:12px;border-radius:8px;background:var(--paper-3);border:1px solid var(--line);cursor:pointer;display:flex;flex-direction:column;gap:4px}
.hist-item:hover{border-color:var(--accent);background:var(--accent-soft)}
.hist-title{font-weight:700;color:var(--ink);font-size:13px}
.hist-go{color:var(--accent);font-weight:500;font-size:12px}
/* Tab 2: Collapsible TOC Sidebar + Two-Pane Workbench */
.wb-shell{display:flex;gap:12px;align-items:flex-start}
.toc-side{flex:0 0 220px;width:220px;background:var(--paper);border:1px solid var(--line);border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:8px;max-height:80vh;overflow-y:auto}
.toc-list{display:flex;flex-direction:column;gap:4px}
.toc-item{text-align:left;width:100%;padding:6px 8px;border-radius:6px;border:1px solid transparent;background:transparent;color:var(--ink-2);font-size:12px;cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:6px}
.toc-item:hover{background:var(--paper-3);border-color:var(--line);color:var(--ink)}
.toc-item.on{background:var(--accent-soft);border-color:var(--accent);color:var(--accent);font-weight:600}
.wb-grid{flex:1 1 auto;min-width:0;display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:12px;align-items:start}
@media(max-width:1024px){.wb-shell{flex-direction:column}.toc-side{width:100%;flex:none;max-height:220px}}
.pane-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding-bottom:10px;border-bottom:1px solid var(--line);margin-bottom:10px}
.pane-title{font-size:14px;font-weight:700}
.legend{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:12px}
.jump-bar{display:flex;align-items:center;gap:6px;overflow-x:auto;white-space:nowrap;font-size:12px;padding-bottom:8px;margin-bottom:6px}
.jump-btn{padding:3px 8px;border-radius:6px;border:1px solid var(--line);background:var(--paper);color:var(--ink-2);font-size:12px;cursor:pointer;flex-shrink:0}
.jump-btn:hover{background:var(--paper-3);border-color:var(--accent);color:var(--accent)}
.ms-scroll{max-height:72vh;overflow-y:auto;padding-right:8px;display:flex;flex-direction:column;gap:14px;font-size:14px;line-height:1.95}
.ch-h{margin:8px 0 4px;padding-bottom:6px;border-bottom:1px solid var(--line-2);font-size:15px;font-weight:700;color:var(--ink)}
.ms-p{margin:0;color:var(--ink);white-space:pre-wrap}
.mark-open{background:var(--mark-open);border-bottom:2px solid var(--notice-border);cursor:pointer;border-radius:3px;padding:1px 3px}
.mark-risk{background:var(--danger-container);border-bottom:2px dashed var(--danger);cursor:pointer;border-radius:3px;padding:1px 3px}
.mark-fixed{background:var(--mark-adopted);border-bottom:2px solid var(--success);cursor:pointer;border-radius:3px;padding:1px 3px}
.mark-skipped{background:var(--mark-dismissed);border-bottom:1px dotted var(--ink-3);color:var(--ink-3);cursor:pointer;border-radius:3px;padding:1px 3px}
.mark-active{outline:2px solid var(--accent);outline-offset:2px}
.std-pill{font-size:11px;padding:0 5px;margin-left:3px;border-radius:4px;border:1px solid var(--line);color:var(--ink-3);background:var(--paper);vertical-align:baseline}
.cards-scroll{max-height:72vh;overflow-y:auto;padding-right:4px;display:flex;flex-direction:column;gap:12px}
.ecard{border:1px solid var(--line);border-radius:12px;padding:12px 14px;background:var(--paper);display:flex;flex-direction:column;gap:8px;cursor:pointer;transition:border-color .15s}
.ecard.on{border-color:var(--accent);box-shadow:var(--sh-pop)}
.ecard-top{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:12px}
.ecard-badges{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.sev-chip{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:6px;font-size:12px;font-weight:600;border:1px solid var(--line)}
.sev-chip.s-BLOCKER,.sev-chip.s-CRITICAL{background:var(--danger-container);color:var(--danger-on-container);border-color:var(--danger)}
.sev-chip.s-MAJOR{background:var(--notice-bg);color:var(--notice-text);border-color:var(--notice-border)}
.sev-chip.s-MINOR,.sev-chip.s-SUGGESTION{background:var(--accent-container);color:var(--accent-on-container);border-color:var(--accent)}
.sev-dot{display:inline-block;width:8px;height:8px;border-radius:2px;background:currentColor}
.sev-dot.round{border-radius:999px}
.ecard-title{font-size:14px;font-weight:700;color:var(--ink)}
.ecard-loc{font-size:12px;color:var(--ink-3)}
.inner-box{padding:10px 12px;border-radius:8px;background:var(--paper-3);border:1px solid var(--line-2);display:flex;flex-direction:column;gap:4px;font-size:12px;line-height:1.6}
.inner-label{font-weight:600;color:var(--ink-3)}
.diff-del{background:var(--danger-container);color:var(--danger-on-container);text-decoration:line-through;padding:1px 4px;border-radius:3px}
.diff-ins{background:var(--success-container);color:var(--success-on-container);font-weight:600;padding:1px 4px;border-radius:3px}
.ecard-acts{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding-top:2px}
/* Tab 3: Export */
.export-btns{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:8px}
.jsonl-pre{font-family:var(--font-mono);font-size:11px;background:var(--paper-3);border:1px solid var(--line);border-radius:8px;padding:10px;overflow-x:auto;max-height:240px;color:var(--ink-2);margin:0;white-space:pre-wrap}
/* Modal */
.modal-bg{position:fixed;inset:0;z-index:80;background:var(--ink);opacity:.96;display:flex;align-items:center;justify-content:center;padding:16px}
.modal-card{background:var(--paper);border:1px solid var(--line);border-radius:12px;max-width:460px;width:100%;padding:16px;display:flex;flex-direction:column;gap:12px;font-size:12px;box-shadow:var(--sh-pop)}
`

const PROTO_SCRIPT = `(function(){
  var S = { tab: 'home', filter: 'all', activeId: null, data: null, uploadedFile: null, pendingBatch: null };
  function $(id){ return document.getElementById(id); }
  function el(tag, cls, txt){ var n=document.createElement(tag); if(cls)n.className=cls; if(txt!==undefined&&txt!==null)n.textContent=String(txt); return n; }
  function clear(n){ while(n&&n.firstChild)n.removeChild(n.firstChild); }
  function toast(msg){ var t=$('toast'); if(!t)return; t.textContent=msg; t.classList.remove('hidden'); clearTimeout(window._pt); window._pt=setTimeout(function(){ t.classList.add('hidden'); }, 2800); }
  function jget(u){ return fetch(u).then(function(r){ return r.json().then(function(j){ if(!r.ok)throw new Error((j.error&&j.error.message)||('HTTP '+r.status)); return j; }); }); }
  function jpost(u,b){ return fetch(u,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(b)}).then(function(r){ return r.json().then(function(j){ if(!r.ok)throw new Error((j.error&&j.error.message)||('HTTP '+r.status)); return j; }); }); }
  function b64(f){ return new Promise(function(res,rej){ var r=new FileReader(); r.onload=function(){ res(String(r.result).split(',')[1]||''); }; r.onerror=function(){ rej(new Error('读取文件失败')); }; r.readAsDataURL(f); }); }

  function sevLabel(sev){
    return {BLOCKER:'必须改·阻断',CRITICAL:'必须改·重大',MAJOR:'应改',MINOR:'建议改',SUGGESTION:'可选优化'}[sev] || sev;
  }
  function stateLabel(st){
    return {open:'待处理',adopted:'已修改',confirmed:'已修改',edited:'已修改',dismissed:'已跳过',stale:'已失效'}[st] || st;
  }
  function isFixed(c){ return c.editorState==='adopted'||c.editorState==='confirmed'||c.editorState==='edited'; }
  function isSkipped(c){ return c.editorState==='dismissed'; }
  function isRedline(c){ return c.severity==='BLOCKER'||c.severity==='CRITICAL'||c.triage==='risk'; }

  function setTab(t){
    S.tab = t;
    ['home','workbench','export'].forEach(function(k){
      var sec = $('tab-'+k); if(sec) sec.classList.toggle('hidden', k!==t);
      var btn = document.querySelector('[data-tab="'+k+'"]');
      if(btn){ btn.classList.toggle('btn-primary', k===t); }
    });
    var loaded = !!(S.data && S.data.loaded);
    var mb = $('metricsBar');
    if(mb) mb.classList.toggle('hidden', !loaded || t==='home');
    var pill = $('currentBookPill');
    if(pill) pill.classList.toggle('hidden', !loaded || t==='home');
  }

  function renderHeader(){
    var d = S.data || {};
    var loaded = !!d.loaded;
    var pill = $('currentBookPill');
    if(pill){
      if(loaded){
        var chars = d.stats && d.stats.totalChars ? (d.stats.totalChars>=10000 ? (d.stats.totalChars/10000).toFixed(1)+'万字' : d.stats.totalChars+'字') : '';
        pill.textContent = '《'+(d.bookTitle||'未命名书稿')+'》'+(chars ? ' · '+chars : '');
        pill.classList.toggle('hidden', S.tab === 'home');
      } else {
        pill.classList.add('hidden');
      }
    }
    var acts = (d.actions || []).length;
    var ac = $('actionCount'); if(ac) ac.textContent = String(acts);
    var ub = $('undoBtn'); if(ub) ub.disabled = !loaded || !d.lastActionId;
    var wbBtn = document.querySelector('[data-tab="workbench"]');
    var exBtn = document.querySelector('[data-tab="export"]');
    if(wbBtn) wbBtn.disabled = !loaded;
    if(exBtn) exBtn.disabled = !loaded;
    if(!loaded) return;

    var comments = (d.effective && d.effective.comments) || [];
    var openRed = comments.filter(function(c){ return isRedline(c) && !isFixed(c) && !isSkipped(c); }).length;
    var fixedOrSkip = comments.filter(function(c){ return isFixed(c) || isSkipped(c); }).length;
    var rl = $('contentRedlineVal');
    if(rl){
      rl.textContent = openRed > 0 ? openRed+' 项未处理' : '全部清零';
      rl.className = 'm-val ' + (openRed > 0 ? 'm-err' : 'm-ok');
    }
    var er = $('errorRateVal');
    if(er){
      var rate = d.stats && typeof d.stats.errorRate === 'number' ? d.stats.errorRate.toFixed(2)+'‱' : '0.00‱';
      er.textContent = rate;
    }
    var ps = $('progressSummary');
    if(ps) ps.textContent = fixedOrSkip + ' / ' + comments.length + ' 已处置';

    var fp = $('filterPills');
    if(fp){
      clear(fp);
      var openCnt = comments.filter(function(c){ return !isFixed(c) && !isSkipped(c); }).length;
      var defs = [
        ['all', '全部 ('+comments.length+')'],
        ['open', '待处理 ('+openCnt+')'],
        ['redline', '内容红线'],
        ['proof', '国标编校']
      ];
      defs.forEach(function(pair){
        var b = el('button', 'fpill' + (S.filter===pair[0] ? ' on' : ''), pair[1]);
        b.addEventListener('click', function(){ S.filter = pair[0]; renderHeader(); renderWorkbench(); });
        fp.appendChild(b);
      });
    }
  }

  function renderHistory(){
    var box = $('historyGrid'); if(!box) return;
    clear(box);
    var list = (S.data && S.data.history) || [];
    if(!list.length){
      box.appendChild(el('div','m-muted','本机还没有审过的书稿，可在上方上传第一份书稿开始审校。'));
      return;
    }
    list.forEach(function(h){
      var btn = el('button','hist-item');
      btn.appendChild(el('div','hist-title','《'+(h.title||h.bookId)+'》'));
      btn.appendChild(el('div','m-muted',(h.stage||'已完成审校')+(h.checkpoints ? ' · '+h.checkpoints+' 个检查点' : '')));
      btn.appendChild(el('div','hist-go', h.resumable ? '断点续跑 / 查看结果 →' : '点击进入两栏审校结果 →'));
      btn.addEventListener('click', function(){
        jpost('/api/open', { bookId: h.bookId }).then(function(){
          return loadWorkbench(true);
        }).then(function(){
          setTab('workbench');
          toast('已载入《'+(h.title||h.bookId)+'》');
        }).catch(function(e){ toast('打开失败：'+e.message); });
      });
      box.appendChild(btn);
    });
  }

  function filteredComments(){
    var comments = (S.data && S.data.effective && S.data.effective.comments) || [];
    return comments.filter(function(c){
      if(S.filter==='open') return !isFixed(c) && !isSkipped(c);
      if(S.filter==='redline') return isRedline(c);
      if(S.filter==='proof') return !isRedline(c);
      return true;
    });
  }

  function alignPanes(sourceSide, cid){
    var leftBox = $('manuscriptTextView');
    var rightBox = $('cardsContainer');
    if(!leftBox || !rightBox) return;
    var markEl = leftBox.querySelector('[data-cid="'+cid+'"]');
    var cardEl = rightBox.querySelector('[data-cid="'+cid+'"]');
    if(!markEl || !cardEl) return;
    var srcBox = sourceSide === 'left' ? leftBox : rightBox;
    var dstBox = sourceSide === 'left' ? rightBox : leftBox;
    var srcEl  = sourceSide === 'left' ? markEl : cardEl;
    var dstEl  = sourceSide === 'left' ? cardEl : markEl;
    var srcY = srcEl.getBoundingClientRect().top - srcBox.getBoundingClientRect().top;
    var dstTop = dstEl.getBoundingClientRect().top - dstBox.getBoundingClientRect().top + dstBox.scrollTop;
    dstBox.scrollTo({ top: Math.max(0, dstTop - srcY), behavior: 'smooth' });
  }

  function setActive(cid, sourceSide){
    S.activeId = cid;
    document.querySelectorAll('.mark-active').forEach(function(n){ n.classList.remove('mark-active'); });
    document.querySelectorAll('.ecard.on').forEach(function(n){ n.classList.remove('on'); });
    var m = document.querySelector('#manuscriptTextView [data-cid="'+cid+'"]');
    var c = document.querySelector('#cardsContainer [data-cid="'+cid+'"]');
    if(m) m.classList.add('mark-active');
    if(c) c.classList.add('on');
    if(sourceSide) alignPanes(sourceSide, cid);
  }

  function renderWorkbench(){
    var d = S.data; if(!d || !d.loaded) return;
    var bm = d.bm || { chapters: [], blocks: [] };
    var allComments = (d.effective && d.effective.comments) || [];
    var vis = filteredComments();
    var vc = $('visibleCount'); if(vc) vc.textContent = String(vis.length);

    // Left collapsible Book TOC sidebar
    var tocList = $('tocList');
    if(tocList){
      clear(tocList);
      var cntByCh = {};
      allComments.forEach(function(c){
        var ch = (c.location && (c.location.work || c.location.book) && (c.location.work || c.location.book).chapterId) || '';
        if(ch) cntByCh[ch] = (cntByCh[ch] || 0) + 1;
      });
      var chs = (bm.chapters || []);
      if(!chs.length){
        tocList.appendChild(el('div','m-muted','暂无章节目录'));
      }
      chs.forEach(function(ch, i){
        var b = el('button','toc-item' + (i===0 ? ' on' : ''));
        b.appendChild(el('span','', ch.title || ch.chapterId));
        var n = cntByCh[ch.chapterId] || 0;
        if(n > 0) b.appendChild(el('span','pill-outline', String(n)));
        b.addEventListener('click', function(){
          tocList.querySelectorAll('.toc-item.on').forEach(function(x){ x.classList.remove('on'); });
          b.classList.add('on');
          var sec = $('sec-' + ch.chapterId);
          if(sec) sec.scrollIntoView({ behavior: 'smooth', block: 'start' });
        });
        tocList.appendChild(b);
      });
    }

    // Index comments by blockId
    var byBlock = {};
    allComments.forEach(function(c){
      var loc = (c.location && (c.location.work || c.location.book)) || null;
      if(!loc || !loc.blockId) return;
      if(!byBlock[loc.blockId]) byBlock[loc.blockId] = [];
      byBlock[loc.blockId].push({ c: c, start: loc.charStart || 0, end: loc.charEnd || 0 });
    });

    // Left full manuscript
    var ms = $('manuscriptTextView');
    if(ms){
      clear(ms);
      var chMap = {};
      (bm.chapters || []).forEach(function(ch){ chMap[ch.chapterId] = ch; });
      var blocksByCh = {};
      (bm.blocks || []).forEach(function(b){
        var k = b.chapterId || 'ch01';
        if(!blocksByCh[k]) blocksByCh[k] = [];
        blocksByCh[k].push(b);
      });
      var chOrder = (bm.chapters && bm.chapters.length) ? bm.chapters.map(function(x){ return x.chapterId; }) : Object.keys(blocksByCh);
      chOrder.forEach(function(chId){
        var sec = el('div','ch-sec'); sec.id = 'sec-' + chId;
        var chObj = chMap[chId];
        sec.appendChild(el('h3','ch-h', (chObj && chObj.title) || chId));
        (blocksByCh[chId] || []).forEach(function(blk){
          var p = el('p','ms-p');
          var text = String(blk.text || '');
          var hits = (byBlock[blk.blockId] || []).slice().sort(function(a,b){ return a.start - b.start; });
          var cur = 0;
          hits.forEach(function(h){
            var s = Math.max(cur, Math.min(text.length, h.start));
            var e = Math.max(s, Math.min(text.length, h.end));
            if(e <= s) return;
            if(s > cur) p.appendChild(document.createTextNode(text.slice(cur, s)));
            var cls = isFixed(h.c) ? 'mark-fixed' : isSkipped(h.c) ? 'mark-skipped' : isRedline(h.c) ? 'mark-risk' : 'mark-open';
            if(S.activeId === h.c.commentId) cls += ' mark-active';
            var mk = el('span', cls, text.slice(s, e));
            mk.dataset.cid = h.c.commentId;
            mk.addEventListener('click', function(){ setActive(h.c.commentId, 'left'); });
            p.appendChild(mk);
            var std = (h.c.basis && h.c.basis.ruleId) || '';
            if(std){ p.appendChild(el('span','std-pill', std)); }
            cur = e;
          });
          if(cur < text.length) p.appendChild(document.createTextNode(text.slice(cur)));
          sec.appendChild(p);
        });
        ms.appendChild(sec);
      });
    }

    // Right cards
    var cc = $('cardsContainer');
    if(cc){
      clear(cc);
      if(!vis.length){
        cc.appendChild(el('div','m-muted','当前筛选条件下暂无待处理条目。'));
      }
      var batchMap = (d.batchGroups || {});
      vis.forEach(function(c, idx){
        var card = el('div', 'ecard' + (S.activeId === c.commentId ? ' on' : ''));
        card.dataset.cid = c.commentId;
        card.addEventListener('click', function(ev){
          if(ev.target && ev.target.tagName === 'BUTTON') return;
          setActive(c.commentId, 'right');
        });
        var top = el('div','ecard-top');
        var badges = el('div','ecard-badges');
        var chip = el('span','sev-chip s-'+c.severity);
        chip.appendChild(el('span','sev-dot' + (c.severity==='MINOR'||c.severity==='SUGGESTION' ? ' round' : '')));
        chip.appendChild(document.createTextNode(sevLabel(c.severity)));
        badges.appendChild(chip);
        badges.appendChild(el('span','m-mono m-muted','#'+(idx+1)));
        top.appendChild(badges);
        top.appendChild(el('span','pill-outline', stateLabel(c.editorState)));
        card.appendChild(top);

        var locObj = (c.location && (c.location.work || c.location.book)) || {};
        var oldTxt = (c.location && c.location.book && c.location.book.quoteSelector && c.location.book.quoteSelector.exact) || '';
        var newTxt = (c.suggestedEdit && c.suggestedEdit.text) || '';
        var titleTxt = c.summary || (oldTxt ? '问题片段「'+oldTxt.slice(0,24)+'」' : '审校意见 #'+(idx+1));
        card.appendChild(el('div','ecard-title', titleTxt));
        var ruleTxt = (c.basis && c.basis.ruleId) ? ' | 依据：'+c.basis.ruleId : '';
        card.appendChild(el('div','ecard-loc','位置：'+(locObj.chapterId||'正文')+' · '+(locObj.blockId||'')+ruleTxt));

        var reasonBox = el('div','inner-box');
        reasonBox.appendChild(el('div','inner-label','错误原因'));
        reasonBox.appendChild(el('div','', c.authorNote || c.reason || c.advice || '请结合上下文核对。'));
        card.appendChild(reasonBox);

        var sugBox = el('div','inner-box');
        sugBox.appendChild(el('div','inner-label','修改意见'));
        sugBox.appendChild(el('div','', newTxt ? '建议修改为「'+newTxt+'」' : (c.advice || '请编辑人工核对确认。')));
        if(oldTxt && newTxt && oldTxt !== newTxt){
          var diffLine = el('div','');
          diffLine.appendChild(el('span','diff-del', oldTxt));
          diffLine.appendChild(document.createTextNode(' → '));
          diffLine.appendChild(el('span','diff-ins', newTxt));
          sugBox.appendChild(diffLine);
        }
        card.appendChild(sugBox);

        if(!isFixed(c) && !isSkipped(c)){
          var acts = el('div','ecard-acts');
          var actType = c.confirmState === 'pending' ? 'confirm' : 'adopt';
          var fixBtn = el('button','btn btn-primary btn-sm', c.confirmState === 'pending' ? '确认修改' : '修改');
          fixBtn.addEventListener('click', function(){
            jpost('/api/action', { commentId: c.commentId, action: actType }).then(function(){
              toast('已标记修改');
              return loadWorkbench(false);
            }).catch(function(e){ toast('操作失败：'+e.message); });
          });
          acts.appendChild(fixBtn);

          var bg = batchMap[c.commentId];
          if(bg && bg.count >= 2){
            var allBtn = el('button','btn btn-outline-accent btn-sm','全文修改 ('+bg.count+'处)');
            allBtn.addEventListener('click', function(){
              S.pendingBatch = { c: c, ids: bg.commentIds, count: bg.count, oldTxt: oldTxt, newTxt: newTxt };
              $('applyAllDesc').textContent = '将全书中与本条完全相同的 '+bg.count+' 处「'+oldTxt+'」一次性修改为「'+newTxt+'」？';
              $('applyAllModal').classList.remove('hidden');
            });
            acts.appendChild(allBtn);
          }

          var skipBtn = el('button','btn btn-sm','跳过');
          skipBtn.addEventListener('click', function(){
            jpost('/api/action', { commentId: c.commentId, action: 'dismiss' }).then(function(){
              toast('已跳过');
              return loadWorkbench(false);
            }).catch(function(e){ toast('操作失败：'+e.message); });
          });
          acts.appendChild(skipBtn);
          card.appendChild(acts);
        }
        cc.appendChild(card);
      });
    }
  }

  function renderExport(){
    var d = S.data || {};
    var loaded = !!d.loaded;
    var gate = $('exportGateHint');
    if(gate){
      if(!loaded){ gate.textContent = '请先在首页上传书稿并完成审校。'; }
      else {
        var comments = (d.effective && d.effective.comments) || [];
        var openRed = comments.filter(function(c){ return isRedline(c) && !isFixed(c) && !isSkipped(c); }).length;
        gate.textContent = openRed > 0
          ? '提示：当前仍有 '+openRed+' 项内容红线待处理，建议在两栏工作台逐条确认后再正式返稿。'
          : '全部内容红线已清零，可直接导出报告与操作审计流。';
      }
    }
    var pre = $('actionsJsonlView');
    if(pre){
      var acts = (d.actions || []);
      pre.textContent = acts.length ? acts.map(function(a){ return JSON.stringify(a); }).join('\\n') : '// 暂无操作记录（在两栏审校结果中点击「修改」或「跳过」后实时写入 actions.jsonl）';
    }
  }

  function loadWorkbench(autoPick){
    return jget('/api/workbench').then(function(d){
      S.data = d;
      if(autoPick && d.loaded && d.effective && d.effective.comments && d.effective.comments.length){
        S.activeId = d.effective.comments[0].commentId;
      }
      renderHeader();
      renderHistory();
      renderWorkbench();
      renderExport();
      return d;
    });
  }

  // Bind top tabs & undo
  document.querySelectorAll('[data-tab]').forEach(function(b){
    b.addEventListener('click', function(){ if(!b.disabled) setTab(b.dataset.tab); });
  });
  $('undoBtn').addEventListener('click', function(){
    var tid = S.data && S.data.lastActionId;
    if(!tid) return;
    jpost('/api/undo', { targetActionId: tid }).then(function(){
      toast('已撤销上一步操作');
      return loadWorkbench(false);
    }).catch(function(e){ toast('撤销失败：'+e.message); });
  });

  // Bind manuscript upload & drag-drop
  var fi = $('up-file'), dz = $('dropZone');
  function onPickBook(f){
    if(!f) return;
    S.uploadedFile = null;
    $('uploadFileName').textContent = '正在上传并体检：' + f.name + '（' + Math.round(f.size/1024) + ' KB）…';
    $('startReviewBtn').disabled = true;
    b64(f).then(function(data){
      return jpost('/api/upload', { fileName: f.name, contentBase64: data });
    }).then(function(up){
      S.uploadedFile = up.fileName;
      $('uploadFileName').textContent = '已就绪：' + up.fileName + '（' + Math.round(up.bytes/1024) + ' KB）';
      return jpost('/api/q0', { fileName: up.fileName });
    }).then(function(q){
      $('q0SummaryText').textContent = '乱码率 '+(q.garbledRate*100).toFixed(2)+'% · '+q.chapters+'章 / '+q.chars+'字 · '+q.tables+'表 / '+q.footnotes+'注 / '+q.formulas+'公式';
      $('q0WarnText').textContent = (q.warnings && q.warnings.length) ? '⚠ ' + q.warnings.join('；') : '✓ Q0 体检通过，可启动全书审查';
      $('startReviewBtn').disabled = (q.acceptable === false);
      toast('书稿上传与 Q0 体检完成');
    }).catch(function(e){
      $('uploadFileName').textContent = '上传失败：' + e.message;
      toast('上传失败：' + e.message);
    });
  }
  fi.addEventListener('change', function(){ if(fi.files && fi.files[0]) onPickBook(fi.files[0]); });
  ['dragenter','dragover'].forEach(function(ev){ dz.addEventListener(ev, function(e){ e.preventDefault(); dz.classList.add('dragover'); }); });
  ['dragleave','drop'].forEach(function(ev){ dz.addEventListener(ev, function(e){ e.preventDefault(); dz.classList.remove('dragover'); }); });
  dz.addEventListener('drop', function(e){ var fs=e.dataTransfer&&e.dataTransfer.files; if(fs&&fs[0]) onPickBook(fs[0]); });

  // Spec upload
  var sfi = $('specFileInput'), sdz = $('specDropZone');
  function onPickSpec(f){
    if(!f) return;
    $('specFileName').textContent = '正在编译规范：' + f.name + '…';
    b64(f).then(function(data){ return jpost('/api/spec', { fileName: f.name, contentBase64: data }); })
      .then(function(r){
        $('specFileName').textContent = '已编译：' + f.name;
        $('specFileMeta').textContent = '已生成同源规则：' + (r.ruleIds||[]).join('、');
        toast('格式修改规范编译成功');
      }).catch(function(e){
        $('specFileName').textContent = '编译失败：' + e.message;
        toast('规范编译失败：' + e.message);
      });
  }
  sfi.addEventListener('change', function(){ if(sfi.files && sfi.files[0]) onPickSpec(sfi.files[0]); });
  ['dragenter','dragover'].forEach(function(ev){ sdz.addEventListener(ev, function(e){ e.preventDefault(); sdz.classList.add('dragover'); }); });
  ['dragleave','drop'].forEach(function(ev){ sdz.addEventListener(ev, function(e){ e.preventDefault(); sdz.classList.remove('dragover'); }); });
  sdz.addEventListener('drop', function(e){ var fs=e.dataTransfer&&e.dataTransfer.files; if(fs&&fs[0]) onPickSpec(fs[0]); });

  // Extra prompt & quick chips
  var ta = $('extraPromptInput');
  function updCount(){ $('promptCharCount').textContent = ta.value.length + ' / 2000'; }
  ta.addEventListener('input', updCount); updCount();
  document.querySelectorAll('[data-chip]').forEach(function(ch){
    ch.addEventListener('click', function(){
      var v = ch.dataset.chip || '';
      if(ta.value.indexOf(v) < 0){ ta.value = (ta.value ? ta.value + '\\n' : '') + v; updCount(); }
    });
  });

  // Start real review
  $('startReviewBtn').addEventListener('click', function(){
    if(!S.uploadedFile){ toast('请先选择并上传书稿文件'); return; }
    $('startReviewBtn').disabled = true;
    var pbox = $('reviewProgressBox'); pbox.classList.remove('hidden');
    $('progressStageText').textContent = '正在保存补充指令并启动真实审校流水线…';
    $('progressPct').textContent = '5%';
    $('progressBar').style.width = '5%';
    var saveP = ta.value.trim() ? jpost('/api/user-prompt', { text: ta.value.trim(), tags: [] }).catch(function(){}) : Promise.resolve();
    saveP.then(function(){
      return jpost('/api/review', {
        fileName: S.uploadedFile,
        arm: 'B',
        precision: 'recall',
        enableStemOcr: $('optStemOcr').checked,
        enableCompliance: $('optCompliance').checked
      });
    }).then(function(){
      var timer = setInterval(function(){
        jpost('/api/review/status', {}).then(function(st){
          var job = st.job;
          if(!job) return;
          var pct = job.total > 0 ? Math.min(99, Math.round((job.completed / job.total) * 100)) : 15;
          $('progressStageText').textContent = job.phase || '正在审校…';
          $('progressPct').textContent = pct + '%';
          $('progressBar').style.width = pct + '%';
          if(job.status === 'done'){
            clearInterval(timer);
            $('progressPct').textContent = '100%';
            $('progressBar').style.width = '100%';
            loadWorkbench(true).then(function(){
              setTab('workbench');
              toast('全书审校完成！');
              $('startReviewBtn').disabled = false;
            });
          } else if(job.status === 'error'){
            clearInterval(timer);
            $('progressStageText').textContent = '审校失败：' + (job.error || '未知错误');
            toast('审校失败：' + (job.error || '未知错误'));
            $('startReviewBtn').disabled = false;
          }
        }).catch(function(){});
      }, 1500);
    }).catch(function(e){
      toast('启动失败：' + e.message);
      $('startReviewBtn').disabled = false;
    });
  });

  // Apply-all modal
  function closeModal(){ $('applyAllModal').classList.add('hidden'); S.pendingBatch = null; }
  $('closeApplyAllBtn').addEventListener('click', closeModal);
  $('cancelApplyAllBtn').addEventListener('click', closeModal);
  $('confirmApplyAllBtn').addEventListener('click', function(){
    if(!S.pendingBatch) return;
    var ids = S.pendingBatch.ids;
    closeModal();
    jpost('/api/batch_adopt', { commentIds: ids }).then(function(){
      toast('已全文批量修改 ' + ids.length + ' 处');
      return loadWorkbench(false);
    }).catch(function(e){ toast('批量修改失败：' + e.message); });
  });

  // Export downloads
  $('exportManuscriptBtn').addEventListener('click', function(){
    var fmt = ($('exportFormatSelect') && $('exportFormatSelect').value) || 'docx';
    var url = '/api/download-manuscript?format=' + encodeURIComponent(fmt);
    if(fmt === 'pdf'){ window.open(url, '_blank'); toast('已打开 A4 PDF 导出视图，请选择「存储为 PDF」'); }
    else { window.location.href = url; toast('正在生成并下载修改后书稿（.' + (fmt==='errata'?'xlsx':fmt) + '）…'); }
  });
  $('exportReportBtn').addEventListener('click', function(){ window.open('/api/download?file=report.html', '_blank'); });
  $('exportMdBtn').addEventListener('click', function(){ window.open('/api/download?file=report.md', '_blank'); });
  $('exportActionsBtn').addEventListener('click', function(){ window.open('/api/download?file=actions.jsonl', '_blank'); });

  // Collapsible left Book TOC sidebar
  function setTocCollapsed(collapsed){
    var toc = $('tocSidebar'), showBtn = $('expandTocBtn');
    if(!toc) return;
    toc.classList.toggle('hidden', collapsed);
    if(showBtn) showBtn.classList.toggle('hidden', !collapsed);
  }
  $('collapseTocBtn').addEventListener('click', function(){ setTocCollapsed(true); });
  $('expandTocBtn').addEventListener('click', function(){ setTocCollapsed(false); });

  loadWorkbench(true).then(function(d){
    setTab(d && d.loaded ? 'workbench' : 'home');
  });
})();`

export function renderPrototypeHtml(): string {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>BookReview · 编辑审校工作台</title>
<style>${PROTO_CSS}</style>
</head>
<body class="home-mode">
<div class="wrap">
  <header class="panel hdr">
    <div class="hdr-row">
      <div class="brand-box">
        <div class="brand-logo">BR</div>
        <h1 class="brand-title">BookReview 编辑审校工作台</h1>
        <span id="currentBookPill" class="pill hidden"></span>
      </div>
      <div class="nav-row">
        <nav aria-label="主导航" class="nav-tabs">
          <button data-tab="home" class="btn btn-primary">① 首页 · 上传书稿</button>
          <button data-tab="workbench" class="btn" disabled>② 审校结果（两栏）</button>
          <button data-tab="export" class="btn" disabled>③ 导出与返稿</button>
        </nav>
        <button id="undoBtn" class="btn" disabled title="撤销上一步操作">↩ 撤销 (<span id="actionCount">0</span>)</button>
      </div>
    </div>
    <div id="metricsBar" class="metrics hidden">
      <div class="metrics-items">
        <div>内容红线：<span id="contentRedlineVal" class="m-val"></span></div>
        <div>CY/T 266 编校差错率：<span id="errorRateVal" class="m-val m-mono"></span> <span class="m-muted">(合格线 ≤1.00‱)</span></div>
        <div>全书覆盖：<span class="m-val m-ok">100%</span> <span class="m-muted">(含附录/表/注/公式)</span></div>
        <div>进度：<span id="progressSummary" class="m-val m-mono"></span></div>
      </div>
      <div id="filterPills" class="filter-pills"></div>
    </div>
  </header>

  <div id="toast" role="status" aria-live="polite" class="toast hidden"></div>

  <!-- TAB 1: 首页 · 上传书稿 -->
  <section id="tab-home" class="home-stack">
    <div class="panel home-card">
      <div class="home-head">
        <div>
          <h2 class="home-h2">上传书稿，全面严格审查整本书</h2>
          <p class="home-sub">支持 .docx / .pdf / .epub / .md / .txt / .tex · 固定最高深度，零截断、全书覆盖</p>
        </div>
        <span class="pill-ok">● 离线知识包就绪（12.1万+真库）</span>
      </div>

      <div id="dropZone" class="dropzone">
        <div class="drop-ico" aria-hidden="true">📄</div>
        <div id="uploadFileName" class="drop-title">将书稿文件拖拽到此处，或点击选择本地文件</div>
        <div id="uploadFileMeta" class="drop-meta">原稿仅保存在本机，永不上传外网、永不覆盖原稿</div>
        <div class="drop-btns">
          <label class="btn btn-primary">
            选择书稿文件
            <input id="up-file" type="file" accept=".docx,.pdf,.epub,.md,.markdown,.txt,.tex" class="hidden">
          </label>
        </div>
      </div>

      <div class="home-grid">
        <div class="col-4 subbox">
          <div class="subbox-head">
            <span class="subbox-title">格式修改规范上传栏（可选）</span>
            <span class="m-muted">.md / .txt / .docx / .json</span>
          </div>
          <div id="specDropZone" class="spec-drop">
            <div id="specFileName" class="subbox-title">拖入社内体例 / 格式修改规范文件</div>
            <div id="specFileMeta" class="m-muted">自动编译为同源格式规则（§8C），仅改字符体例不碰版式</div>
            <label class="btn btn-sm">
              选择规范文件
              <input id="specFileInput" type="file" accept=".md,.txt,.docx,.json" class="hidden">
            </label>
          </div>
          <div class="checks-row">
            <label class="chk"><input id="optStemOcr" type="checkbox" checked><span>公式解析/OCR</span></label>
            <label class="chk"><input id="optCompliance" type="checkbox" checked><span>版权页/ISBN/地图审图号</span></label>
          </div>
        </div>

        <div class="col-5 subbox">
          <div class="subbox-head">
            <span class="subbox-title">对文稿的额外修改建议</span>
            <span id="promptCharCount" class="m-mono m-muted">0 / 2000</span>
          </div>
          <textarea id="extraPromptInput" rows="3" maxlength="2000" class="prompt-ta" placeholder="输入你希望系统额外重点关注或遵循的审校/修改要求，例如：重点核查第3章与第9章统计口径、古籍原文引号不自动替换、全书译名以社科院标准为准……"></textarea>
          <div class="chips">
            <button type="button" data-chip="重点核查跨章统计数据与表格合计一致性；" class="chip">+ 跨章数据与表格</button>
            <button type="button" data-chip="全书专名与外文译名保持前后统一；" class="chip">+ 译名与专名统一</button>
            <button type="button" data-chip="古籍与文献原话引文保留原貌，不做标点自动替换；" class="chip">+ 古籍引文豁免</button>
            <button type="button" data-chip="严格按 GB/T 7714 核查参考文献著录缺项；" class="chip">+ 严查 GB/T 7714</button>
          </div>
        </div>

        <div class="col-3 subbox" style="justify-content:space-between">
          <div style="display:flex;flex-direction:column;gap:8px">
            <label class="sel-label">
              <span>书稿体裁预设</span>
              <select id="genreSelect" class="sel-input">
                <option value="academic">学术专著（GB/T 国标）</option>
                <option value="textbook">高校教材（理工标点/公式）</option>
                <option value="nonfiction">大众社科非虚构</option>
                <option value="translation">译著</option>
              </select>
            </label>
            <div class="q0-box">
              <div class="q0-title">Q0 预检摘要</div>
              <div id="q0SummaryText" class="m-muted">上传书稿后自动执行 Q0 体检</div>
              <div id="q0WarnText" class="q0-warn"></div>
            </div>
          </div>
          <button id="startReviewBtn" class="cta-btn" disabled>开始全书严格审查 →</button>
        </div>
      </div>

      <div id="reviewProgressBox" class="prog-box hidden">
        <div class="prog-head">
          <span id="progressStageText" class="m-val">准备中…</span>
          <span id="progressPct" class="m-mono m-val">0%</span>
        </div>
        <div class="prog-track"><div id="progressBar" class="prog-fill"></div></div>
      </div>
    </div>

    <div class="panel home-stack">
      <div class="subbox-head">
        <span class="pane-title">本机最近审阅书稿</span>
        <span class="m-muted" style="font-size:12px">点击直接打开两栏审校结果</span>
      </div>
      <div id="historyGrid" class="hist-grid"></div>
    </div>
  </section>

  <!-- TAB 2: 审校结果（左侧可收起书稿目录 + 严格两栏原稿与意见） -->
  <section id="tab-workbench" class="wb-shell hidden">
    <aside id="tocSidebar" class="toc-side" aria-label="书稿目录">
      <div class="pane-head" style="margin-bottom:4px;padding-bottom:8px">
        <span class="pane-title">书稿目录</span>
        <button id="collapseTocBtn" class="btn btn-sm" title="收起书稿目录">◀ 收起</button>
      </div>
      <nav id="tocList" class="toc-list"></nav>
    </aside>
    <div class="wb-grid">
      <main id="leftManuscriptPane" class="col-7 panel">
        <div class="pane-head">
          <div class="legend">
            <button id="expandTocBtn" class="btn btn-sm hidden" title="展开书稿目录">▶ 书稿目录</button>
            <span class="pane-title">原稿与错误高亮</span>
            <span class="mark-open">待处理</span>
            <span class="mark-risk">内容红线</span>
            <span class="mark-fixed">已修改</span>
            <span class="mark-skipped">已跳过</span>
          </div>
        </div>
        <div id="manuscriptTextView" class="ms-scroll"></div>
      </main>
      <aside id="rightCardsPane" class="col-5 panel">
        <div class="pane-head">
          <span class="pane-title">审校意见与处置 (<span id="visibleCount">0</span>)</span>
          <span class="m-muted" style="font-size:12px">点击左/右任一处双栏自动水平对齐</span>
        </div>
        <div id="cardsContainer" class="cards-scroll"></div>
      </aside>
    </div>
  </section>

  <!-- TAB 3: 导出与返稿 -->
  <section id="tab-export" class="wb-grid hidden">
    <div class="col-6 panel home-stack">
      <span class="pane-title">一键导出交付物</span>
      <div id="exportGateHint" class="inner-box"></div>
      <div class="subbox">
        <div class="subbox-head">
          <span class="subbox-title">下载修改后的书稿</span>
          <span class="m-muted">支持选择导出格式</span>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;align-items:center">
          <select id="exportFormatSelect" class="sel-input" style="flex:1 1 220px">
            <option value="docx">Word 书稿（.docx，原稿为 Word 时带修订痕迹）</option>
            <option value="pdf">PDF 排版版（.pdf，A4 图书版式）</option>
            <option value="md">Markdown 清洁版（.md）</option>
            <option value="txt">纯文本清洁版（.txt）</option>
            <option value="errata">编校勘误表（.xlsx）</option>
          </select>
          <button id="exportManuscriptBtn" class="btn btn-primary">下载修改后书稿</button>
        </div>
      </div>
      <div class="export-btns">
        <button id="exportReportBtn" class="btn">查看全书审校报告 (.html)</button>
        <button id="exportMdBtn" class="btn">下载 Markdown 报告 (.md)</button>
        <button id="exportActionsBtn" class="btn">下载操作审计流 (.jsonl)</button>
      </div>
    </div>
    <div class="col-6 panel home-stack">
      <span class="pane-title">实时操作审计流 (actions.jsonl)</span>
      <pre id="actionsJsonlView" class="jsonl-pre"></pre>
    </div>
  </section>
</div>

<!-- 全文修改二次确认弹窗 -->
<div id="applyAllModal" class="modal-bg hidden">
  <div class="modal-card">
    <div class="subbox-head">
      <span class="pane-title">确认「全文修改」</span>
      <button id="closeApplyAllBtn" class="btn btn-sm">✕</button>
    </div>
    <div id="applyAllDesc"></div>
    <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:8px;border-top:1px solid var(--line)">
      <button id="cancelApplyAllBtn" class="btn">取消</button>
      <button id="confirmApplyAllBtn" class="btn btn-primary">确认全文应用</button>
    </div>
  </div>
</div>

<script>${PROTO_SCRIPT}</script>
</body>
</html>
`
}
