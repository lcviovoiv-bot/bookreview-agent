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
import { BASE_CSS, DESIGN_TOKENS_CSS, SEVERITY_CSS, WORKBENCH_TOKENS_CSS } from '../report/tokens.ts'

const PROTO_CSS = `${DESIGN_TOKENS_CSS}${SEVERITY_CSS}${WORKBENCH_TOKENS_CSS}${BASE_CSS}
/* ============================================================================
   BookReview workbench — Swiss Modernism 2.0（ui-ux-pro-max design system）
   Pattern: App Shell · Style: Swiss Modernism 2.0 · Scholarly navy + citation gold
   规则：全部走 wb-* / --sev-* / --wb-mark-* token；组件层 0 处硬编码色。
   网格：12 列；断点 1024（两栏 → 上下）/ 640（手机：单列堆叠、触控目标 ≥44px）。
   ============================================================================ */
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;padding:0;background:var(--wb-page);color:var(--wb-ink);font:var(--wb-fs-md)/var(--wb-lh-body) var(--font-sans);-webkit-font-smoothing:antialiased;text-rendering:optimizeLegibility}
.wrap{max-width:1400px;margin:0 auto;padding:var(--wb-s3) var(--wb-s4) var(--wb-s6);display:flex;flex-direction:column;gap:var(--wb-s3)}
.panel{background:var(--wb-surface);border:1px solid var(--wb-rule);border-radius:var(--wb-r3);padding:var(--wb-s4)}
.panel + .panel{margin-top:0}
.mono{font-family:var(--font-mono);font-variant-numeric:tabular-nums}
.muted{color:var(--wb-ink-3)}
.small{font-size:var(--wb-fs-sm)}
.hidden{display:none!important}
.sr-only{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}

/* ---- 顶栏折叠（手机/小屏省屏幕） ---- */
.hdr-collapsed-bar{display:none;align-items:center;gap:var(--wb-s2);min-width:0}
.hdr-mini-info{flex:1 1 auto;min-width:0;font-size:var(--wb-fs-xs);color:var(--wb-ink-3);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
body.hdr-collapsed .hdr-row,body.hdr-collapsed #metricsBar{display:none}
body.hdr-collapsed .hdr-collapsed-bar{display:flex}
body.hdr-collapsed .hdr{padding:6px var(--wb-s2);gap:0}
body.hdr-collapsed .hdr-collapsed-bar .brand-logo{width:22px;height:22px;font-size:10px}
body.hdr-collapsed .hdr-collapsed-bar .brand-title{font-size:var(--wb-fs-md)}
.hdr-collapse-btn{flex:none;white-space:nowrap}
.hdr-collapsed-bar .btn{white-space:nowrap;flex:none;min-height:26px;padding:3px 8px;font-size:11px}

/* ---- 顶栏（App Shell 的 Top Nav） ---- */
.hdr{position:sticky;top:0;z-index:30;background:var(--wb-surface);border:1px solid var(--wb-rule);border-radius:var(--wb-r3);padding:var(--wb-s3) var(--wb-s4);display:flex;flex-direction:column;gap:var(--wb-s3)}
.hdr-row{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--wb-s3)}
.brand-box{display:flex;align-items:center;gap:var(--wb-s2);min-width:0;flex-wrap:wrap}
.brand-logo{width:30px;height:30px;border-radius:var(--wb-r2);background:var(--wb-primary);color:var(--wb-on-primary);display:flex;align-items:center;justify-content:center;font-weight:700;font-size:var(--wb-fs-sm);letter-spacing:.02em;flex:none}
.brand-title{margin:0;font-size:var(--wb-fs-lg);font-weight:700;letter-spacing:-.01em;color:var(--wb-ink)}
.brand-sub{margin:0;font-size:var(--wb-fs-xs);color:var(--wb-ink-3);letter-spacing:.02em}
.nav-row{display:flex;flex-wrap:wrap;align-items:center;gap:var(--wb-s2)}
.nav-tabs{display:flex;align-items:center;gap:0;border:1px solid var(--wb-rule);border-radius:var(--wb-r2);overflow:hidden}
.nav-tabs .btn{border:0;border-right:1px solid var(--wb-rule);border-radius:0;background:transparent;color:var(--wb-ink-2);padding:7px 12px;font-size:var(--wb-fs-sm)}
.nav-tabs .btn:last-child{border-right:0}
.nav-tabs .btn.is-on{background:var(--wb-primary);color:var(--wb-on-primary);font-weight:600}

/* ---- 按钮（发丝线 + 4px 圆角，克制） ---- */
.btn{font:inherit;font-size:var(--wb-fs-sm);line-height:1.2;padding:7px 12px;border-radius:var(--wb-r2);border:1px solid var(--wb-rule-strong);background:var(--wb-surface);color:var(--wb-ink);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:32px}
.btn:hover:not(:disabled){background:var(--wb-surface-2);border-color:var(--wb-ink-3)}
.btn:active:not(:disabled){background:var(--wb-sunk)}
.btn:disabled{opacity:.42;cursor:not-allowed}
.btn:focus-visible{outline:2px solid var(--wb-primary);outline-offset:2px}
.btn-primary{background:var(--wb-primary);border-color:var(--wb-primary);color:var(--wb-on-primary);font-weight:600}
.btn-primary:hover:not(:disabled){background:var(--wb-primary-hover);border-color:var(--wb-primary-hover)}
.btn-outline-accent{border-color:var(--wb-primary);color:var(--wb-primary);background:var(--wb-surface)}
.btn-outline-accent:hover:not(:disabled){background:var(--wb-primary-soft)}
.btn-quiet{border-color:transparent;background:transparent;color:var(--wb-ink-2)}
.btn-quiet:hover:not(:disabled){background:var(--wb-surface-2);border-color:var(--wb-rule)}
.btn-sm{padding:5px 10px;font-size:var(--wb-fs-xs);min-height:28px}
.btn-block{width:100%}

/* ---- 状态条 / 指标（编辑站 KPI） ---- */
.metrics{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--wb-s3);padding-top:var(--wb-s3);border-top:1px solid var(--wb-rule-2);font-size:var(--wb-fs-sm)}
.metrics-items{display:flex;flex-wrap:wrap;align-items:center;gap:var(--wb-s4)}
.metric{display:flex;flex-direction:column;gap:2px;min-width:0}
.metric-k{font-size:var(--wb-fs-xs);color:var(--wb-ink-3);letter-spacing:.04em}
.metric-v{font-size:var(--wb-fs-md);font-weight:700;color:var(--wb-ink)}
.m-val{font-weight:700}
.m-ok{color:var(--wb-ok)}.m-err{color:var(--wb-bad)}.m-warn{color:var(--wb-warn)}.m-muted{color:var(--wb-ink-3)}
.filters{display:flex;flex-wrap:wrap;align-items:center;gap:4px}
.fpill{padding:4px 10px;border-radius:var(--wb-rpill);border:1px solid var(--wb-rule);background:transparent;color:var(--wb-ink-2);font-size:var(--wb-fs-xs);cursor:pointer;min-height:28px}
.fpill:hover{background:var(--wb-surface-2);border-color:var(--wb-ink-3);color:var(--wb-ink)}
.fpill.is-on{background:var(--wb-primary);border-color:var(--wb-primary);color:var(--wb-on-primary);font-weight:600}

/* ---- 冒泡提示 ---- */
.toast{position:fixed;left:50%;bottom:18px;transform:translateX(-50%);z-index:70;padding:9px 16px;border-radius:var(--wb-r2);border:1px solid var(--wb-rule-strong);background:var(--wb-ink);color:var(--wb-surface);font-size:var(--wb-fs-sm);font-weight:500;max-width:min(520px,92vw);box-shadow:var(--wb-shadow)}

/* ---- 统一表单控件（发丝线、紧凑） ---- */
input[type=text],input[type=url],input[type=search],select,textarea{font:inherit;font-size:var(--wb-fs-sm);color:var(--wb-ink);background:var(--wb-surface);border:1px solid var(--wb-rule);border-radius:var(--wb-r2);padding:7px 9px;min-height:32px;width:100%}
textarea{resize:vertical;line-height:var(--wb-lh-body)}
label{display:block;font-size:var(--wb-fs-xs);color:var(--wb-ink-3);letter-spacing:.02em}
input:focus-visible,select:focus-visible,textarea:focus-visible{outline:2px solid var(--wb-primary);outline-offset:1px;border-color:var(--wb-primary)}
input[type=checkbox]{width:16px;height:16px;accent-color:var(--wb-primary);margin:0}

/* ---- Tab 1 · 首页：上传（Swiss「内容即英雄」，不用大图案/渐变/emoji） ---- */
.home-stack{display:flex;flex-direction:column;gap:var(--wb-s3)}
.home-card{padding:var(--wb-s5) var(--wb-s5) var(--wb-s4);display:flex;flex-direction:column;gap:var(--wb-s4)}
.home-head{display:flex;flex-direction:column;gap:6px;border-bottom:1px solid var(--wb-rule);padding-bottom:var(--wb-s3)}
.home-h1{margin:0;font-size:var(--wb-fs-2xl);font-weight:700;letter-spacing:-.02em;line-height:1.25;color:var(--wb-ink)}
.home-sub{margin:0;font-size:var(--wb-fs-sm);color:var(--wb-ink-3);max-width:60ch}
.home-facts{display:flex;flex-wrap:wrap;gap:var(--wb-s4);font-size:var(--wb-fs-xs);color:var(--wb-ink-3)}
.home-fact{display:inline-flex;align-items:center;gap:5px}
.home-fact b{color:var(--wb-ink-2);font-weight:600}
.dropzone{border:1px dashed var(--wb-rule-strong);border-radius:var(--wb-r3);background:var(--wb-surface-2);padding:var(--wb-s5);display:flex;flex-direction:column;align-items:center;gap:var(--wb-s2);cursor:pointer;transition:background .15s,border-color .15s}
.dropzone:hover{border-color:var(--wb-primary);background:var(--wb-primary-soft)}
.dropzone.dragover{border-color:var(--wb-primary);background:var(--wb-primary-soft);border-style:solid}
.drop-mark{width:36px;height:36px;border:1px solid var(--wb-rule-strong);border-radius:var(--wb-r2);display:flex;align-items:center;justify-content:center;color:var(--wb-ink-3);font-size:var(--wb-fs-lg);font-weight:700}
.drop-title{font-size:var(--wb-fs-lg);font-weight:600;color:var(--wb-ink);text-align:center}
.drop-meta{font-size:var(--wb-fs-sm);color:var(--wb-ink-3);text-align:center}
.home-grid{display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:var(--wb-s3);align-items:stretch}
.col-3{grid-column:span 3}.col-4{grid-column:span 4}.col-5{grid-column:span 5}
.col-6{grid-column:span 6}.col-7{grid-column:span 7}.col-12{grid-column:span 12}
.subbox{padding:var(--wb-s3);border-radius:var(--wb-r2);background:var(--wb-surface-2);border:1px solid var(--wb-rule-2);display:flex;flex-direction:column;gap:var(--wb-s2);min-width:0}
.subbox-head{display:flex;align-items:baseline;justify-content:space-between;gap:var(--wb-s2)}
.subbox-title{font-size:var(--wb-fs-sm);font-weight:700;color:var(--wb-ink);letter-spacing:.02em}
.spec-drop{border:1px dashed var(--wb-rule);border-radius:var(--wb-r2);background:var(--wb-surface);padding:var(--wb-s3);display:flex;flex-direction:column;align-items:center;gap:6px;cursor:pointer}
.spec-drop.dragover{border-color:var(--wb-primary);background:var(--wb-primary-soft)}
.checks-row{display:flex;flex-wrap:wrap;gap:var(--wb-s3);align-items:center}
.chk{display:inline-flex;align-items:center;gap:6px;cursor:pointer;font-size:var(--wb-fs-sm);color:var(--wb-ink-2)}
.prompt-ta{min-height:84px}
.chips{display:flex;flex-wrap:wrap;gap:6px}
.chip{padding:4px 9px;border-radius:var(--wb-rpill);border:1px solid var(--wb-rule);background:var(--wb-surface);color:var(--wb-ink-2);font-size:var(--wb-fs-xs);cursor:pointer;min-height:28px}
.chip:hover{background:var(--wb-primary-soft);border-color:var(--wb-primary);color:var(--wb-primary)}
.sel-label{display:flex;flex-direction:column;gap:4px}
.q0-box{display:flex;flex-direction:column;gap:3px;font-size:var(--wb-fs-sm)}
.q0-title{font-weight:600;color:var(--wb-ink)}
.q0-warn{color:var(--wb-warn);font-size:var(--wb-fs-sm)}
.cta-btn{width:100%;padding:12px 16px;border-radius:var(--wb-r2);border:1px solid var(--wb-primary);background:var(--wb-primary);color:var(--wb-on-primary);font-weight:700;font-size:var(--wb-fs-md);cursor:pointer;min-height:44px}
.cta-btn:hover:not(:disabled){background:var(--wb-primary-hover)}
.cta-btn:disabled{opacity:.42;cursor:not-allowed}
.prog-box{padding:var(--wb-s3);border-radius:var(--wb-r2);background:var(--wb-surface-2);border:1px solid var(--wb-rule);display:flex;flex-direction:column;gap:8px;font-size:var(--wb-fs-sm)}
.prog-head{display:flex;justify-content:space-between;align-items:center}
.prog-track{width:100%;height:4px;background:var(--wb-rule);border-radius:var(--wb-rpill);overflow:hidden}
.prog-fill{height:100%;background:var(--wb-primary);width:0%;transition:width .25s}
.hist-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:var(--wb-s2)}
.hist-item{text-align:left;padding:var(--wb-s3);border-radius:var(--wb-r2);background:var(--wb-surface-2);border:1px solid var(--wb-rule-2);cursor:pointer;display:flex;flex-direction:column;gap:4px;min-height:64px}
.hist-item:hover{border-color:var(--wb-primary);background:var(--wb-primary-soft)}
.hist-title{font-weight:600;color:var(--wb-ink);font-size:var(--wb-fs-md);overflow-wrap:anywhere}
.hist-go{color:var(--wb-primary);font-weight:600;font-size:var(--wb-fs-xs)}

/* ---- Tab 2 · 审校结果：App Shell（目录侧栏 + 两栏） ---- */
.wb-shell{display:flex;gap:var(--wb-s3);align-items:flex-start}
.toc-side{flex:0 0 208px;width:208px;background:var(--wb-surface);border:1px solid var(--wb-rule);border-radius:var(--wb-r3);padding:var(--wb-s3);display:flex;flex-direction:column;gap:var(--wb-s2);max-height:calc(100vh - 210px);overflow-y:auto;position:sticky;top:132px}
.toc-list{display:flex;flex-direction:column;gap:2px}
.toc-item{text-align:left;width:100%;padding:6px 8px;border-radius:var(--wb-r2);border:0;border-left:2px solid transparent;background:transparent;color:var(--wb-ink-2);font-size:var(--wb-fs-sm);cursor:pointer;display:flex;justify-content:space-between;align-items:center;gap:6px;min-height:30px}
.toc-item:hover{background:var(--wb-surface-2);color:var(--wb-ink)}
.toc-item.is-on{background:var(--wb-primary-soft);border-left-color:var(--wb-primary);color:var(--wb-primary);font-weight:600}
.wb-grid{flex:1 1 auto;min-width:0;display:grid;grid-template-columns:repeat(12,minmax(0,1fr));gap:var(--wb-s3);align-items:start}
.pane-head{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:var(--wb-s2);padding-bottom:var(--wb-s2);border-bottom:1px solid var(--wb-rule);margin-bottom:var(--wb-s2)}
.pane-title{font-size:var(--wb-fs-md);font-weight:700;letter-spacing:.01em}
.legend{display:flex;flex-wrap:wrap;align-items:center;gap:6px;font-size:var(--wb-fs-xs)}
.legend .mark-open,.legend .mark-risk,.legend .mark-fixed,.legend .mark-skipped{cursor:default}
.ms-scroll{max-height:calc(100vh - 260px);overflow-y:auto;padding-right:8px;display:flex;flex-direction:column;gap:var(--wb-s3);font-size:var(--wb-fs-lg);line-height:var(--wb-lh-loose)}
.ch-sec{scroll-margin-top:140px}
.ch-h{margin:4px 0 2px;padding-bottom:5px;border-bottom:1px solid var(--wb-rule-2);font-size:var(--wb-fs-md);font-weight:700;color:var(--wb-ink-2);letter-spacing:.04em}
.ms-p{margin:0;color:var(--wb-ink);white-space:pre-wrap;overflow-wrap:anywhere}
mark{padding:1px 2px;border-radius:var(--wb-r1)}

/* 左栏 mark 状态（底色走 wb-mark-*，不刺眼） */
.mark-open{background:var(--wb-mark-open);border-bottom:2px solid var(--wb-warn);cursor:pointer}
.mark-risk{background:var(--wb-mark-risk);border-bottom:2px dashed var(--wb-bad);cursor:pointer}
.mark-fixed{background:var(--wb-mark-fixed);border-bottom:2px solid var(--wb-ok);cursor:pointer}
.mark-skipped{background:var(--wb-mark-skipped);border-bottom:1px dotted var(--wb-ink-4);color:var(--wb-ink-3);cursor:pointer}
.mark-active{outline:2px solid var(--wb-mark-on);outline-offset:2px}
/* 徽标 / 计数 / 严重度（与 report 同一套三重编码：色 + 形状 + 中文标签） */
.pill{font-size:var(--wb-fs-xs);padding:2px 9px;border-radius:var(--wb-rpill);background:var(--wb-surface-2);color:var(--wb-ink-2);border:1px solid var(--wb-rule)}
.pill-outline{font-size:var(--wb-fs-xs);padding:1px 8px;border-radius:var(--wb-rpill);border:1px solid var(--wb-rule);color:var(--wb-ink-3);background:var(--wb-surface)}
.filter-pills{display:flex;flex-wrap:wrap;align-items:center;gap:4px}
.drop-btns{display:flex;flex-wrap:wrap;justify-content:center;gap:8px;align-items:center;padding-top:2px}
.sel-input{width:100%}
.sev-chip{display:inline-flex;align-items:center;gap:5px;padding:1px 8px;border-radius:var(--wb-r2);font-size:var(--wb-fs-xs);font-weight:600;border:1px solid var(--wb-rule);background:var(--wb-surface)}
.sev-chip.s-BLOCKER,.sev-chip.s-CRITICAL{background:var(--sev-blocker-soft);color:var(--sev-blocker);border-color:var(--sev-blocker)}
.sev-chip.s-MAJOR{background:var(--sev-major-soft);color:var(--sev-major);border-color:var(--sev-major)}
.sev-chip.s-MINOR,.sev-chip.s-SUGGESTION{background:var(--sev-minor-soft);color:var(--sev-minor);border-color:var(--sev-minor)}
.sev-dot{display:inline-block;width:8px;height:8px;border-radius:2px;background:currentColor}
.sev-dot.round{border-radius:var(--wb-rpill)}
.std-pill{font-size:var(--wb-fs-xs);padding:0 5px;margin-left:3px;border-radius:var(--wb-r1);border:1px solid var(--wb-rule);color:var(--wb-ink-3);background:var(--wb-surface);vertical-align:baseline}
.mark-anchor{display:inline-block;min-width:6px;text-align:center;color:var(--wb-ok);font-weight:700;cursor:pointer;user-select:none;border-bottom:2px solid var(--wb-ok)}
.mark-anchor-fixed{color:var(--wb-ok)}

/* 右栏卡片（发丝线 + 无阴影；悬停只变线色） */
.cards-scroll{max-height:calc(100vh - 260px);overflow-y:auto;padding-right:4px;display:flex;flex-direction:column;gap:var(--wb-s2)}
.ecard{border:1px solid var(--wb-rule);border-left:3px solid var(--wb-rule-strong);border-radius:var(--wb-r2);padding:var(--wb-s3);background:var(--wb-surface);display:flex;flex-direction:column;gap:var(--wb-s2);cursor:pointer;transition:border-color .12s,background .12s}
.ecard:hover{border-color:var(--wb-ink-3)}
.ecard.is-on{border-color:var(--wb-primary);border-left-color:var(--wb-primary);background:var(--wb-primary-soft)}
.ecard-top{display:flex;align-items:center;justify-content:space-between;gap:var(--wb-s2);font-size:var(--wb-fs-xs)}
.ecard-badges{display:flex;align-items:center;gap:6px;flex-wrap:wrap}
.ecard-title{font-size:var(--wb-fs-md);font-weight:600;color:var(--wb-ink);line-height:1.5;overflow-wrap:anywhere}
.ecard-loc{font-size:var(--wb-fs-xs);color:var(--wb-ink-3);overflow-wrap:anywhere}
.inner-box{padding:8px 10px;border-radius:var(--wb-r2);background:var(--wb-surface-2);border:1px solid var(--wb-rule-2);display:flex;flex-direction:column;gap:3px;font-size:var(--wb-fs-sm);line-height:1.65}
.inner-label{font-size:var(--wb-fs-xs);font-weight:600;color:var(--wb-ink-3);letter-spacing:.04em}
.diff-del{background:var(--wb-bad-soft);color:var(--wb-bad);text-decoration:line-through;padding:1px 4px;border-radius:var(--wb-r1)}
.diff-ins{background:var(--wb-ok-soft);color:var(--wb-ok);font-weight:600;padding:1px 4px;border-radius:var(--wb-r1)}
.ecard-acts{display:flex;flex-wrap:wrap;align-items:center;gap:6px;padding-top:2px}
.ecard-acts .btn{flex:1 1 auto}

/* ---- Tab 3 · 导出 ---- */
.export-btns{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:var(--wb-s2)}
.export-btns .btn{min-height:40px}
.jsonl-pre{font-family:var(--font-mono);font-size:var(--wb-fs-xs);background:var(--wb-surface-2);border:1px solid var(--wb-rule-2);border-radius:var(--wb-r2);padding:10px;overflow-x:auto;max-height:260px;color:var(--wb-ink-2);margin:0;white-space:pre-wrap;overflow-wrap:anywhere}

/* ---- 弹层 ---- */
.modal-bg{position:fixed;inset:0;z-index:60;background:var(--wb-scrim);display:flex;align-items:center;justify-content:center;padding:var(--wb-s4)}
.modal-card{background:var(--wb-surface);border:1px solid var(--wb-rule-strong);border-radius:var(--wb-r3);max-width:460px;width:100%;padding:var(--wb-s4);display:flex;flex-direction:column;gap:var(--wb-s3);font-size:var(--wb-fs-sm);box-shadow:var(--wb-shadow)}

/* ============================================================================
   响应式：1024 → 两栏堆叠；640 → 手机（上半原稿 / 下半结果，逐条同步对齐）
   ============================================================================ */
@media(max-width:1024px){
  .col-3,.col-4,.col-5,.col-6,.col-7{grid-column:span 12}
  .wb-shell{flex-direction:column}
  .toc-side{width:100%;flex:none;max-height:180px;position:static}
  .toc-list{flex-direction:row;flex-wrap:wrap}
  .toc-item{width:auto;flex:none}
  .ms-scroll,.cards-scroll{max-height:none}
}
/* ── 折叠屏展开态（641~1024 且触屏）：也走「固定上下两栏」──────────────────────
   华为 Mate X 竖屏 ~740 / Pura X ~660–740 / iPhone Fold 展开 ~700–900 / 三星 Fold ~690–900。
   判据是 pointer:coarse → 触屏设备一律 mobile 化的固定两栏（同样锁屏 + 两栏各自内滚）。 */
@media(max-width:1024px) and (pointer:coarse){
  body.wb-fixed{height:100dvh;overflow:hidden}
  body.wb-fixed .wrap{height:100dvh;max-height:100dvh;overflow:hidden;padding:0;gap:0;display:flex;flex-direction:column}
  body.wb-fixed .hdr{flex:0 0 auto;border-radius:0;border-left:0;border-right:0;border-top:0;padding:var(--wb-s2) var(--wb-s3);gap:6px}
  body.wb-fixed #tab-workbench{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:var(--wb-s2);padding:0 var(--wb-s2) var(--wb-s2);overflow:hidden}
  body.wb-fixed #tocSidebar{display:none}
  body.wb-fixed #tocSidebar.toc-open{display:flex;flex:0 0 auto;max-height:18vh;overflow-y:auto;width:100%;border-radius:var(--wb-r2);overflow-x:hidden}
  body.wb-fixed #expandTocBtn{display:inline-flex}
  body.wb-fixed #tab-workbench .wb-grid{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:var(--wb-s2);align-items:stretch}
  #leftManuscriptPane{order:1}
  #rightCardsPane{order:2}
  body.wb-fixed #leftManuscriptPane,body.wb-fixed #rightCardsPane{flex:1 1 0;min-height:0;display:flex;flex-direction:column;overflow:hidden;padding:var(--wb-s2) var(--wb-s3)}
  body.wb-fixed .ms-scroll,body.wb-fixed .cards-scroll{flex:1 1 auto;height:100%;min-height:0;max-height:none;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch}
  body.wb-fixed .hdr-collapse-btn{display:inline-flex}
  body.wb-fixed .btn,body.wb-fixed .fpill,body.wb-fixed .chip{min-height:40px}
  body.wb-fixed .ecard-acts .btn{flex:1 1 100%}
  body.wb-fixed #tocSidebar.toc-open .toc-list{flex-direction:column;flex-wrap:nowrap}
  body.wb-fixed .toc-item{width:100%;flex:none;white-space:normal;overflow-wrap:anywhere;text-align:left}
}
/* ── 手机/折叠屏**横屏**：改为**左右两栏**（原稿左 / 结果右），不再上下堆叠 ──────────
   判据：触屏 且 orientation:landscape 且宽 ≤1024（手机横屏 844×390、折叠屏展开横屏 1100×740）。
   注意：仍需 body.wb-fixed 的锁屏 + 两栏各自内滚；只把 flex 方向从 column 改成 row。 */
@media(max-width:1024px) and (pointer:coarse) and (orientation:landscape){
  body.wb-fixed #tab-workbench .wb-grid{display:flex;flex-direction:row;gap:var(--wb-s2);align-items:stretch}
  body.wb-fixed #leftManuscriptPane,body.wb-fixed #rightCardsPane{flex:1 1 0;min-width:0;width:50%}
  #leftManuscriptPane{order:0}
  #rightCardsPane{order:1}
  body.wb-fixed #leftManuscriptPane .pane-head,body.wb-fixed #rightCardsPane .pane-head{flex:0 0 auto}
  body.wb-fixed .ecard-acts .btn{flex:1 1 auto}
  body.wb-fixed .hdr{padding:4px var(--wb-s3);gap:4px}
  body.wb-fixed .hdr-row{gap:var(--wb-s2)}
  body.wb-fixed .metrics{padding-top:4px}
}
@media(max-width:640px){
  body{font-size:var(--wb-fs-md)}
  .wrap{padding:var(--wb-s2) var(--wb-s2) var(--wb-s6);gap:var(--wb-s2)}
  .panel{padding:var(--wb-s3);border-radius:var(--wb-r2)}
  .hdr{padding:var(--wb-s2) var(--wb-s3);gap:var(--wb-s2);position:static}
  .brand-title{font-size:var(--wb-fs-md)}
  .brand-sub{display:none}
  .home-card{padding:var(--wb-s3)}
  .home-h1{font-size:var(--wb-fs-xl)}
  .dropzone{padding:var(--wb-s4) var(--wb-s3)}
  .btn,.fpill,.chip{min-height:40px}
  .nav-tabs .btn{padding:9px 10px;font-size:var(--wb-fs-xs)}
  .metrics{font-size:var(--wb-fs-xs)}
  .metrics-items{gap:var(--wb-s3)}
  /* ── 手机：固定上下两栏（用户指定）────────────────────────────────────────
     原稿占上半屏、结果占下半屏，**两栏各自在容器内滚动**，整页不滚（不再靠整体页面滚动对齐）。
     只在审校页生效：body.wb-fixed 由 setTab('workbench') 打上。做法：
       · body.wb-fixed → 100dvh + overflow hidden（锁屏）
       · #tab-workbench 满高 flex column；#leftManuscriptPane / #rightCardsPane 各 flex:1 1 0 + min-height:0
       · 两个滚动容器 .ms-scroll / .cards-scroll 一律 height:100% + overflow-y:auto（各自滚） */
  body.wb-fixed{height:100dvh;overflow:hidden}
  body.wb-fixed .wrap{height:100dvh;max-height:100dvh;overflow:hidden;padding:0;gap:0}
  body.wb-fixed .hdr{flex:0 0 auto;border-radius:0;border-left:0;border-right:0;border-top:0;padding:var(--wb-s2) var(--wb-s3);gap:6px}
  body.wb-fixed .wrap{display:flex;flex-direction:column}
  body.wb-fixed #tab-workbench{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:var(--wb-s2);padding:0 var(--wb-s2) var(--wb-s2);overflow:hidden}
  /* 手机：目录默认收起（点「▶ 书稿目录」展开）——把屏全让给原稿/结果两栏 */
  body.wb-fixed #tocSidebar{display:none}
  body.wb-fixed #tocSidebar.toc-open{display:flex;flex:0 0 auto;max-height:18vh;overflow-y:auto;width:100%;border-radius:var(--wb-r2);overflow-x:hidden}
  body.wb-fixed #expandTocBtn{display:inline-flex;min-height:26px;padding:2px 8px;font-size:11px}
  /* 手机：顶栏压缩（hdr 从 223px → 约 100px，把屏留给两栏）——指标/筛选各压成一行可横滑 */
  body.wb-fixed .hdr{padding:6px var(--wb-s2);gap:4px}
  body.wb-fixed .hdr-collapse-btn{display:inline-flex}
  body.wb-fixed .hdr-collapsed-bar .brand-title{display:inline}
  .hdr-collapse-btn{display:none}
  body.wb-fixed.hdr-collapsed .hdr{padding:4px var(--wb-s2)}
  body.wb-fixed .brand-logo{width:22px;height:22px;font-size:10px}
  body.wb-fixed .brand-title{font-size:var(--wb-fs-md)}
  body.wb-fixed .nav-tabs .btn{padding:6px 8px;font-size:11px;min-height:30px}
  body.wb-fixed .btn{min-height:30px;padding:5px 9px;font-size:11px}
  body.wb-fixed #undoBtn{padding:5px 8px;font-size:11px}
  body.wb-fixed .metrics{padding-top:6px;gap:0}
  body.wb-fixed .metrics-items{flex-wrap:nowrap;overflow-x:auto;-webkit-overflow-scrolling:touch;gap:var(--wb-s3);font-size:11px;scrollbar-width:none}
  body.wb-fixed .metrics-items::-webkit-scrollbar{display:none}
  body.wb-fixed .filter-pills{flex-wrap:nowrap;overflow-x:auto;-webkit-overflow-scrolling:touch;scrollbar-width:none}
  body.wb-fixed .filter-pills::-webkit-scrollbar{display:none}
  body.wb-fixed .fpill{flex:none;min-height:26px;padding:2px 8px;font-size:11px}
  /* 手机：目录竖排（横向 wrap 的宽条目会撑出横向滚动） */
  body.wb-fixed .toc-list{flex-direction:column;flex-wrap:nowrap}
  body.wb-fixed .toc-item{width:100%;flex:none;white-space:normal;overflow-wrap:anywhere;text-align:left}
  /* 手机：禁横向溢出（长串/长标题） */
  body.wb-fixed{overflow-x:hidden}
  body.wb-fixed .wrap{overflow-x:hidden}
  body.wb-fixed .ms-scroll,body.wb-fixed .cards-scroll{overflow-x:hidden}
  body.wb-fixed .ecard,body.wb-fixed .ecard-title,body.wb-fixed .ecard-loc,body.wb-fixed .inner-box{overflow-wrap:anywhere;word-break:break-word;min-width:0}
  body.wb-fixed .pane-head{flex-wrap:wrap}
  body.wb-fixed #tab-workbench .wb-grid{flex:1 1 auto;min-height:0;display:flex;flex-direction:column;gap:var(--wb-s2);align-items:stretch}
  #leftManuscriptPane{order:1}
  #rightCardsPane{order:2}
  body.wb-fixed #leftManuscriptPane,body.wb-fixed #rightCardsPane{flex:1 1 0;min-height:0;display:flex;flex-direction:column;overflow:hidden;padding:var(--wb-s2) var(--wb-s3)}
  body.wb-fixed #leftManuscriptPane .pane-head,body.wb-fixed #rightCardsPane .pane-head{flex:0 0 auto;margin-bottom:var(--wb-s2);padding-bottom:6px}
  body.wb-fixed .ms-scroll,body.wb-fixed .cards-scroll{flex:1 1 auto;height:100%;min-height:0;max-height:none;overflow-y:auto;overscroll-behavior:contain;-webkit-overflow-scrolling:touch;font-size:var(--wb-fs-md);line-height:var(--wb-lh-body)}
  .ecard-acts .btn{flex:1 1 100%}
  .toast{left:8px;right:8px;bottom:8px;transform:none;max-width:none}
  .modal-card{max-width:none}
}
@media(prefers-reduced-motion:reduce){
  *{transition:none!important;scroll-behavior:auto!important}
}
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
    ['home','workbench','export','evolve'].forEach(function(k){
      var sec = $('tab-'+k); if(sec) sec.classList.toggle('hidden', k!==t);
      var btn = document.querySelector('[data-tab="'+k+'"]');
      if(btn){ btn.classList.toggle('is-on', k===t); }
    });
    // 手机版：审校页锁屏 → 固定上下两栏（原稿上半 / 结果下半，各自内滚）。首页/导出/自进化仍整页滚。
    try { document.body.classList.toggle('wb-fixed', t === 'workbench' && isMobile()); } catch(e){}
    if(t === 'workbench') { try { bindPaneScroll(); } catch(e){} try { syncTocMobile(); } catch(e){} }
    var loaded = !!(S.data && S.data.loaded);
    var mb = $('metricsBar');
    if(mb) mb.classList.toggle('hidden', !loaded || t==='home' || t==='evolve');
    var pill = $('currentBookPill');
    if(pill) pill.classList.toggle('hidden', !loaded || t==='home' || t==='evolve');
    if(t === 'evolve') loadLearned();
  }

  function renderHeader(){
    var d = S.data || {};
    var loaded = !!d.loaded;
    try { updateHdrMini(); } catch(e){}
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
        var b = el('button', 'fpill' + (S.filter===pair[0] ? ' is-on' : ''), pair[1]);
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

  /**
   * 「手机/触屏」判定 —— 用于固定上下两栏 + 逐条同步。
   *
   * 不只按宽度：折叠屏**展开态**常落在 641~1024（华为 Mate X 竖屏 ~740、Pura X 阔屏 ~ 660–740、
   * iPhone Fold 展开 ~ 700–900、三星 Fold 展开 ~ 690–900）→ 只写 max-width:640 会漏掉它们。
   * 口径：窄屏（≤640）**或** 触屏设备（pointer:coarse）→ 都走后固定两栏（touch-first 交互就按手机来）。
   * 桌面（pointer:fine 且宽 >640）→ 正常双栏。
   */
  /** 按 data-cid 找元素：**不把 cid 拼进 querySelector 选择器**（cid 含引号/反斜杠 → SyntaxError 崩）。 */
  function byCid(root, cid, cls){
    if(!root) return null;
    var sel = cls ? ('.' + cls) : '[data-cid]';
    var els = root.querySelectorAll('[data-cid]');
    for (var i = 0; i < els.length; i++) { if (els[i].dataset && els[i].dataset.cid === cid) return els[i]; }
    return null;
  }

  function isMobile(){
    if(!window.matchMedia) return window.innerWidth <= 640;
    if(window.matchMedia('(max-width:640px)').matches) return true;
    if(window.matchMedia('(pointer:coarse)').matches) return true;
    return false;
  }

  /**
   * 「触屏横屏 → 左右两栏」：手机横屏（844×390）、折叠屏展开横屏（1100×740）→ 两栏**左右并排**。
   * 判据与 css 的 @media(max-width:1024px) and (pointer:coarse) and (orientation:landscape) 同源。
   */
  function isLandscapeTwoCol(){
    if(!isMobile()) return false;
    if(!window.matchMedia) return false;
    return window.matchMedia('(orientation:landscape)').matches && window.innerWidth <= 1024;
  }

  /** 横屏两栏：对侧那条滚到同一条的**同一高度**（水平并排时的 alignPanes 口径，与桌面一致）。 */
  function alignPanesAcross(srcBox, srcEl, dstBox, dstEl){
    var srcY = srcEl.getBoundingClientRect().top - srcBox.getBoundingClientRect().top;
    var dstTop = dstEl.getBoundingClientRect().top - dstBox.getBoundingClientRect().top + dstBox.scrollTop;
    dstBox.scrollTo({ top: Math.max(0, dstTop - srcY), behavior: 'smooth' });
  }

  /** 手机版：把目标条滚到**它所在滚动容器的顶部**（固定上下两栏，各自内滚 → 只滚容器，不滚整页）。 */
  function scrollIntoViewMobile(el){
    if(!el) return;
    var box = el.closest ? (el.closest('.ms-scroll') || el.closest('.cards-scroll')) : null;
    if(!box) return;
    var top = el.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop - 8;
    try { box.scrollTo({ top: Math.max(0, top), behavior: 'smooth' }); }
    catch(e){ box.scrollTop = Math.max(0, top); }
  }

  function alignPanes(sourceSide, cid){
    var leftBox = $('manuscriptTextView');
    var rightBox = $('cardsContainer');
    if(!leftBox || !rightBox) return;
    var markEl = byCid(leftBox, cid);
    var cardEl = byCid(rightBox, cid);
    if(!markEl || !cardEl) return;
    // 手机（≤640px）：固定上下两栏、各自内滚 → 滚「对侧容器」把它那一条滚到容器顶部（不滚整页）。
    const srcBox = sourceSide === 'left' ? leftBox : rightBox;
    const dstBox = sourceSide === 'left' ? rightBox : leftBox;
    const srcEl  = sourceSide === 'left' ? markEl : cardEl;
    const dstEl  = sourceSide === 'left' ? cardEl : markEl;
    if(isLandscapeTwoCol()){
      // 横屏两栏并排：对侧滚到同一条的同一高度（与桌面口径一致）
      return alignPanesAcross(srcBox, srcEl, dstBox, dstEl);
    }
    const srcY = srcEl.getBoundingClientRect().top - srcBox.getBoundingClientRect().top;
    const dstTop = dstEl.getBoundingClientRect().top - dstBox.getBoundingClientRect().top + dstBox.scrollTop;
    dstBox.scrollTo({ top: Math.max(0, dstTop - srcY), behavior: 'smooth' });
  }

  /**
   * 从容器里挑「最靠顶」的条目（卡片或 mark 都认 data-cid）。
   *
   * 关键：**不要求可见**。左栏 mark 之间可能隔着几百 px 正文（一条 mark 在 833、下一条 1190），
   * 滚到中间时视口里可能一个 mark 都没有 → 若「可见才算」就会返回 null、退回右栏兜底 → 把左栏拉回去（弹回）。
   * 改为：取「中心离视口中心最近」的那一条（最近邻，永远有解）。可见的那条优先（可见里取 top 最近）。
   */
  function topVisibleCid(box, sel){
    if(!box) return null;
    var els = box.querySelectorAll(sel);
    if(!els.length) return null;
    var boxRect = box.getBoundingClientRect();
    var boxTop = boxRect.top, boxBottom = boxRect.bottom;
    var vis = null, visD = 1e9;
    var near = null, nearD = 1e9;
    var mid = (boxTop + boxBottom) / 2;
    els.forEach(function(el){
      var r = el.getBoundingClientRect();
      var c = (r.top + r.bottom) / 2;
      var dn = Math.abs(c - mid);
      if(r.bottom > boxTop && r.top < boxBottom){
        var dv = Math.abs(r.top - boxTop);
        if(dv < visD){ visD = dv; vis = el; }
      }
      if(dn < nearD){ nearD = dn; near = el; }
    });
    var pick = vis || near;
    return pick && pick.dataset && pick.dataset.cid ? pick.dataset.cid : null;
  }

  /**
   * 手机版「逐条同步对齐」（固定上下两栏 → 两栏**各自内滚**）：
   * 哪一栏在滚，就按「该栏最靠顶的那一条」把**另一栏**也滚到同一条 → 上下始终指向同一条。
   * 同时给这条打上 .is-on / .mark-active（高亮一致）。
   */
  function syncActiveOnScroll(sourceSide){
    if(!S.data || !S.data.loaded) return;
    if(!isMobile()) return;
    var leftBox = $('manuscriptTextView'), rightBox = $('cardsContainer');
    if(!leftBox || !rightBox) return;
    var srcBox = sourceSide === 'left' ? leftBox : (sourceSide === 'right' ? rightBox : null);
    var cid = srcBox ? (sourceSide === 'left' ? topVisibleCid(leftBox, '[data-cid]') : topVisibleCid(rightBox, '.ecard')) : null;
    if(!cid){
      // 兜底：不知道哪边在滚 → 用右栏（结果）为准
      cid = topVisibleCid(rightBox, '.ecard');
      sourceSide = 'right';
    }
    if(!cid) return;
    if(S.activeId !== cid){
      S.activeId = cid;
      document.querySelectorAll('.ecard.is-on').forEach(function(n){ n.classList.remove('is-on'); });
      document.querySelectorAll('.mark-active').forEach(function(n){ n.classList.remove('mark-active'); });
      var c = byCid(rightBox, cid);
      if(c) c.classList.add('is-on');
      var m = byCid(leftBox, cid);
      if(m) m.classList.add('mark-active');
    }
    // 把「另一栏」同步滚到同一条（避免互相打架：只滚非来源那一栏）
    var dstEl = sourceSide === 'left' ? byCid(rightBox, cid) : byCid(leftBox, cid);
    if(!dstEl) return;
    if(isLandscapeTwoCol()){
      // 横屏两栏并排：跟桌面一样「水平对齐」（对侧滚到同一条同高）
      var dstBox = sourceSide === 'left' ? rightBox : leftBox;
      var srcEl = sourceSide === 'left' ? byCid(leftBox, cid) : byCid(rightBox, cid);
      if(srcEl) alignPanesAcross(sourceSide === 'left' ? leftBox : rightBox, srcEl, dstBox, dstEl);
      return;
    }
    scrollIntoViewMobile(dstEl);
  }
  var _scrollT = null;
  function onPaneScroll(side){
    if(_scrollT) return;
    _scrollT = setTimeout(function(){ _scrollT = null; syncActiveOnScroll(side); }, 80);
  }
  // 固定上下两栏后：滚的是两个容器本身（不是 window）→ 监听容器 scroll（手机版两栏都要听）
  function bindPaneScroll(){
    var lb = $('manuscriptTextView'), rb = $('cardsContainer');
    if(lb && !lb.dataset.scBound){ lb.dataset.scBound = '1'; lb.addEventListener('scroll', function(){ if(isMobile()) onPaneScroll('left'); }, { passive: true }); }
    if(rb && !rb.dataset.scBound){ rb.dataset.scBound = '1'; rb.addEventListener('scroll', function(){ if(isMobile()) onPaneScroll('right'); }, { passive: true }); }
  }
  window.addEventListener('resize', function(){ if(!isMobile()) S.scrollLock = null; try { document.body.classList.toggle('wb-fixed', S.tab === 'workbench' && isMobile()); } catch(e){} try { syncTocMobile(); } catch(e){} });

  function setActive(cid, sourceSide){
    S.activeId = cid;
    document.querySelectorAll('.mark-active').forEach(function(n){ n.classList.remove('mark-active'); });
    document.querySelectorAll('.ecard.is-on').forEach(function(n){ n.classList.remove('is-on'); });
    var m = document.querySelector('#manuscriptTextView [data-cid="'+cid+'"]');
    var c = document.querySelector('#cardsContainer [data-cid="'+cid+'"]');
    if(m) m.classList.add('mark-active');
    if(c) c.classList.add('is-on');
    if(sourceSide) alignPanes(sourceSide, cid);
  }

  /**
   * 操作（修改 / 确认修改 / 跳过 / 全文修改）完成后 → **自动滑到下一条**（desktop + 手机都生效）。
   *
   * 口径：以「操作前那份可见列表」的**下一条**为准（filteredComments() 是派生的，操作后它的成员会变，
   * 所以先把操作前的顺序存进 S.prevVis，再取 done 之后的 next）。若 done 已是最后一条 → 回卷到第一条；
   * 没有再下一条（列表空）→ 什么都不做。滚到那一条：卡片容器滚到卡片顶，原稿容器滚到它对应的 mark 顶。
   */
  function advanceAfterAction(doneCid){
    var prev = S.opVis || S.prevVis || [];
    var nextCid = null;
    var at = prev.indexOf(doneCid);
    if(at >= 0){
      for(var i = at + 1; i < prev.length; i++){
        // 找下一个「还没处理掉」的（这次操作后它可能还在；若已被处理就继续向后找）
        var c = prev[i];
        if(c && c !== doneCid) { nextCid = c; break; }
      }
      if(!nextCid && at > 0) nextCid = prev[0] || null; // 末尾 → 回卷到第一条
    }
    if(!nextCid){
      var vis = filteredComments();
      if(vis.length) nextCid = vis[0].commentId;
    }
    S.opVis = null;                     // 用掉就清（下次操作会重新 snapshot）
    if(!nextCid) return;
    S.activeId = nextCid;
    setActive(nextCid, null);            // 高亮（两栏）
    scrollToActive();                    // 滚到它（桌面：两栏各自滚；手机：两栏容器各自滚）
  }

  /** 把 active 那一条滚进两条栏的视口：桌面两栏各自的 scroll 容器；手机（固定上下两栏）同容器内滚。 */
  function scrollToActive(){
    if(!S.activeId) return;
    var leftBox = $('manuscriptTextView'), rightBox = $('cardsContainer');
    if(leftBox){
      var m = byCid(leftBox, S.activeId);
      if(m) scrollIntoViewMobile(m);
    }
    if(rightBox){
      var c = byCid(rightBox, S.activeId);
      if(c) scrollIntoViewMobile(c);
    }
  }

  function renderWorkbench(){
    var d = S.data; if(!d || !d.loaded) return;
    var bm = d.bm || { chapters: [], blocks: [] };
    var allComments = (d.effective && d.effective.comments) || [];
    var vis = filteredComments();
    // 记「操作前的可见列表」：由调用方（advanceAfterAction）在发动作前 snapshot 到 S.opVis；
    // 这里只在没有 opVis 时兜底记一份当前可见列表（保持旧行为）。
    if(!S.opVis) S.opVis = vis.map(function(c){ return c.commentId; });
    S.prevVis = vis.map(function(c){ return c.commentId; });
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
        var b = el('button','toc-item' + (i===0 ? ' is-on' : ''));
        b.appendChild(el('span','', ch.title || ch.chapterId));
        var n = cntByCh[ch.chapterId] || 0;
        if(n > 0) b.appendChild(el('span','pill-outline', String(n)));
        b.addEventListener('click', function(){
          tocList.querySelectorAll('.toc-item.is-on').forEach(function(x){ x.classList.remove('is-on'); });
          b.classList.add('is-on');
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
      // 已采纳/已确认/手改后的块文本 + 锚点（左栏「原稿」即时显示改后文字；两栏仍逐条对齐）
      var rv = d.revisedView || { text: {}, anchors: {} };
      var rvText = rv.text || {};
      var rvAnchors = rv.anchors || {};
      chOrder.forEach(function(chId){
        var sec = el('div','ch-sec'); sec.id = 'sec-' + chId;
        var chObj = chMap[chId];
        sec.appendChild(el('h3','ch-h', (chObj && chObj.title) || chId));
        (blocksByCh[chId] || []).forEach(function(blk){
          var p = el('p','ms-p');
          p.dataset.blockId = blk.blockId;
          // 块文本：有改后文本（已采纳条目应用过，含整块删除置空）就用改后文本；否则用原块文本。
          var text = Object.prototype.hasOwnProperty.call(rvText, blk.blockId) ? String(rvText[blk.blockId]) : String(blk.text || '');
          var hits = (byBlock[blk.blockId] || []).map(function(h){
            var a = rvAnchors[h.c.commentId];
            var hs = (a && a.blockId === blk.blockId) ? a.start : h.start;
            var he = (a && a.blockId === blk.blockId) ? a.end : h.end;
            return { c: h.c, hs: hs, he: he };
          }).sort(function(x, y){ return x.hs - y.hs || x.he - y.he; });
          var cur = 0;
          hits.forEach(function(h){
            var hs = h.hs;
            var he = h.he;
            var s = Math.max(cur, Math.min(text.length, hs));
            var e = Math.max(s, Math.min(text.length, he));
            if(e <= s){
              // 零宽（删除类修改 / 越界）：仍挂一个可点的零宽锚，保证「逐条对齐」不断线
              var zw = el('span','mark-anchor' + (isFixed(h.c) ? ' mark-anchor-fixed' : ''), '');
              zw.dataset.cid = h.c.commentId;
              zw.textContent = '·';
              zw.title = '已修改的锚点';
              zw.addEventListener('click', function(){ setActive(h.c.commentId, 'left'); });
              p.appendChild(zw);
              return;
            }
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
        var card = el('div', 'ecard' + (S.activeId === c.commentId ? ' is-on' : ''));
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
          // ActionKind 里没有 'confirm'（只有 adopt/dismiss/edit/batch_adopt/undo/override_severity/seen/mark_needs_fix）；
          // doAdopt 对 actionPolicy==='confirm' 的条目会把 confirmState 置 confirmed。所以一律发 'adopt'。
          var actType = 'adopt';
          var fixBtn = el('button','btn btn-primary btn-sm', c.confirmState === 'pending' ? '确认修改' : '修改');
          fixBtn.addEventListener('click', function(){
            var doneCid = c.commentId;
            S.opVis = filteredComments().map(function(x){ return x.commentId; }); // 操作前的可见列表（advance 用它取「下一条」）
            jpost('/api/action', { commentId: doneCid, action: actType }).then(function(r){
              var al = r && r.autoLearned;
              toast(al ? ('已修改，系统已自动学会「'+al.wrong+' → '+al.right+'」') : (c.confirmState === 'pending' ? '已确认修改，书稿已同步' : '已修改，书稿已同步'));
              if(al) loadLearned();
              if(r && r.effective) applyServerPatch(r);
              return loadWorkbench(false).then(function(){ try { advanceAfterAction(doneCid); } catch(e){} });
            }).catch(function(e){ toast('操作失败：'+e.message); });
          });
          acts.appendChild(fixBtn);

          var bg = batchMap[c.commentId];
          if(bg && bg.count >= 2){
            var allBtn = el('button','btn btn-sm','全文修改 ('+bg.count+'处)');
            allBtn.addEventListener('click', function(){
              S.pendingBatch = { c: c, ids: bg.commentIds, count: bg.count, oldTxt: oldTxt, newTxt: newTxt };
              $('applyAllDesc').textContent = '将全书中与本条完全相同的 '+bg.count+' 处「'+oldTxt+'」一次性修改为「'+newTxt+'」？';
              $('applyAllModal').classList.remove('hidden');
            });
            acts.appendChild(allBtn);
          }

          var skipBtn = el('button','btn btn-sm','跳过');
          skipBtn.addEventListener('click', function(){
            var doneCid = c.commentId;
            S.opVis = filteredComments().map(function(x){ return x.commentId; });
            jpost('/api/action', { commentId: doneCid, action: 'dismiss' }).then(function(r){
              toast('已跳过');
              if(r && r.effective) applyServerPatch(r);
              return loadWorkbench(false).then(function(){ try { advanceAfterAction(doneCid); } catch(e){} });
            }).catch(function(e){ toast('操作失败：'+e.message); });
          });
          acts.appendChild(skipBtn);
          card.appendChild(acts);
        }
        cc.appendChild(card);
      });
    }
    // 渲染完：重新绑容器内 scroll 监听（dataset 去重）+ 手机版首屏同步一次
    try { bindPaneScroll(); } catch(e){}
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

  /** 把动作响应（effective / revisedView / actions / lastActionId）并进 S.data —— 不重新全量拉取。 */
  function applyServerPatch(r){
    if(!S.data || !r) return;
    if(r.effective) S.data.effective = r.effective;
    if(r.revisedView) S.data.revisedView = r.revisedView;
    if(r.seq) { /* actions 由 loadWorkbench 补齐 */ }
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
      if(window._brPollTimer){ clearInterval(window._brPollTimer); window._brPollTimer = null; }
      var pollErrs = 0;
      var timer = setInterval(function(){
        jpost('/api/review/status', {}).then(function(st){
          pollErrs = 0;
          var job = st.job;
          if(!job) return;
          var doneCnt = typeof job.done === 'number' ? job.done : 0;
          var pct = job.total > 0 ? Math.min(99, Math.round((doneCnt / job.total) * 100)) : 15;
          $('progressStageText').textContent = job.phase || '正在审校…';
          $('progressPct').textContent = pct + '%';
          $('progressBar').style.width = pct + '%';
          if(job.status === 'done'){
            clearInterval(timer); window._brPollTimer = null;
            $('progressPct').textContent = '100%';
            $('progressBar').style.width = '100%';
            loadWorkbench(true).then(function(){
              setTab('workbench');
              toast('全书审校完成！');
              $('startReviewBtn').disabled = false;
            }).catch(function(e){
              $('progressStageText').textContent = '载入结果失败：' + e.message;
              toast('载入结果失败：' + e.message);
              $('startReviewBtn').disabled = false;
            });
          } else if(job.status === 'error'){
            clearInterval(timer); window._brPollTimer = null;
            $('progressStageText').textContent = '审校失败：' + (job.error || '未知错误');
            toast('审校失败：' + (job.error || '未知错误'));
            $('startReviewBtn').disabled = false;
          }
        }).catch(function(e){
          pollErrs++;
          if(pollErrs >= 5){
            clearInterval(timer); window._brPollTimer = null;
            $('progressStageText').textContent = '轮询连接中断：' + (e && e.message ? e.message : '网络错误');
            toast('审校进度轮询中断，请刷新页面查看');
            $('startReviewBtn').disabled = false;
          }
        });
      }, 1500);
      window._brPollTimer = timer;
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
    var doneCid = S.pendingBatch.c && S.pendingBatch.c.commentId ? S.pendingBatch.c.commentId : (ids && ids[0]);
    closeModal();
    S.opVis = filteredComments().map(function(x){ return x.commentId; });
    jpost('/api/batch_adopt', { commentIds: ids, batchId: 'batch-' + Date.now() }).then(function(r){
      toast('已全文批量修改 ' + ids.length + ' 处');
      if(r && r.effective) applyServerPatch(r);
      return loadWorkbench(false).then(function(){ try { advanceAfterAction(doneCid); } catch(e){} });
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

  // ── 顶栏折叠（手机省屏）：点「▴ 收起顶栏」→ body.hdr-collapsed（只剩一条细条 + ▾ 展开）──
  // 选择记忆在 localStorage（同一台手机下次打开仍收起）。
  var HDR_KEY = 'br.hdrCollapsed';
  function setHdrCollapsed(v){
    try { document.body.classList.toggle('hdr-collapsed', !!v); } catch(e){}
    try { localStorage.setItem(HDR_KEY, v ? '1' : '0'); } catch(e){}
    updateHdrMini();
  }
  function updateHdrMini(){
    var el = $('hdrMiniInfo'); if(!el) return;
    var d = S.data || {};
    var parts = [];
    if(d.bookTitle) parts.push('《'+d.bookTitle+'》');
    var ps = $('progressSummary'); if(ps && ps.textContent) parts.push(ps.textContent);
    el.textContent = parts.join(' · ');
  }
  try {
    if($('hdrCollapseBtn')) $('hdrCollapseBtn').addEventListener('click', function(){ setHdrCollapsed(true); });
    if($('hdrExpandBtn')) $('hdrExpandBtn').addEventListener('click', function(){ setHdrCollapsed(false); });
    // **桌面端不能套用 hdr-collapsed**：.hdr-collapsed-bar{display:none} 是全局样式 + .hdr-collapse-btn 只在
    // wb-fixed（手机）显示 → 桌面上被收起来后既看不到展开条、也看不到「▴ 收起顶栏」按钮。（rev-viewer #10）
    // 只在 isMobile() 恢复折叠态；resize 到桌面时去掉。
    if(isMobile() && localStorage.getItem(HDR_KEY) === '1') document.body.classList.add('hdr-collapsed');
    window.addEventListener('resize', function(){ if(!isMobile()) { try { document.body.classList.remove('hdr-collapsed'); } catch(e){} } });
  } catch(e){}

  // Collapsible left Book TOC sidebar
  // 手机版（固定上下两栏）：目录默认收起（css body.wb-fixed #tocSidebar{display:none}），
  // 点「▶ 书稿目录」展开（加 .toc-open）；桌面版行为不变（still .hidden 切换）。
  function setTocCollapsed(collapsed){
    var toc = $('tocSidebar'), showBtn = $('expandTocBtn');
    if(!toc) return;
    if(isMobile()){
      toc.classList.toggle('toc-open', !collapsed);
      if(showBtn) showBtn.classList.toggle('hidden', !collapsed);
      return;
    }
    toc.classList.toggle('hidden', collapsed);
    if(showBtn) showBtn.classList.toggle('hidden', !collapsed);
  }
  $('collapseTocBtn').addEventListener('click', function(){ setTocCollapsed(true); });
  $('expandTocBtn').addEventListener('click', function(){ setTocCollapsed(false); });
  // 手机上「▶ 书稿目录」按钮（在左栏 legend 里）默认要可见（目录被 css 默认隐藏）
  function syncTocMobile(){ try { var sb=$('expandTocBtn'); if(sb){ if(isMobile()) sb.classList.remove('hidden'); else if(!$('tocSidebar').classList.contains('hidden')) sb.classList.add('hidden'); } } catch(e){} }

  // 自进化经验库（全自动无感学习 + 列表管理 + 定稿反学 Diff 自动入库）
  var learnedData = { lexicon: [], guidelines: [], config: { autoLearn: true } };
  function syncAutoLearnUI(){
    var on = !(learnedData.config && learnedData.config.autoLearn === false);
    var chk = $('autoLearnToggle');
    if(chk) chk.checked = on;
    var badge = $('autoLearnBadge');
    if(badge){
      badge.textContent = on ? '● 自动学习中（划词改稿自动学会）' : '○ 自动学习已暂停';
    }
  }
  function sourceLabel(origin){
    if(origin === 'auto-edit') return '自动学会·改稿';
    if(origin === 'auto-adopt') return '自动学会·确认';
    if(origin === 'auto-diff') return '自动学会·定稿';
    return '手动添加';
  }
  function renderLearnedList(){
    syncAutoLearnUI();
    var lxBox = $('learnedLexiconList'), glBox = $('learnedGuidelineList');
    var cEl = $('evolveCounts');
    if(cEl) cEl.textContent = '词对规则 ' + learnedData.lexicon.length + ' 条 · 语义/体例经验 ' + learnedData.guidelines.length + ' 条';
    if(lxBox){
      clear(lxBox);
      if(!learnedData.lexicon.length){ lxBox.appendChild(el('div','m-muted','暂无词对替换规则。在审校页直接划选原稿改稿，或点击「修改」确认 AI 检出项，系统都会自动学会。')); }
      learnedData.lexicon.forEach(function(r){
        var row = el('div','inner-box');
        var top = el('div','subbox-head');
        var pair = el('div','');
        pair.appendChild(el('span','diff-del', r.wrong));
        pair.appendChild(document.createTextNode(' → '));
        pair.appendChild(el('span','diff-ins', r.right));
        var tag = el('span','pill-outline', sourceLabel(r.source));
        tag.style.marginLeft = '8px';
        pair.appendChild(tag);
        top.appendChild(pair);
        var del = el('button','btn btn-sm','删除');
        del.addEventListener('click', function(){
          jpost('/api/learned/delete', { id: r.id }).then(function(res){
            learnedData = { lexicon: (res.store && res.store.lexicon) || [], guidelines: (res.store && res.store.guidelines) || [], config: res.config || learnedData.config };
            renderLearnedList(); toast('已删除规则');
          }).catch(function(e){ toast('删除失败：'+e.message); });
        });
        top.appendChild(del);
        row.appendChild(top);
        row.appendChild(el('div','m-muted', (r.reason || '') + (r.sourceBook ? ' · 来源《'+r.sourceBook+'》' : '')));
        lxBox.appendChild(row);
      });
    }
    if(glBox){
      clear(glBox);
      if(!learnedData.guidelines.length){ glBox.appendChild(el('div','m-muted','暂无语义/体例经验。教给系统的经验会自动注入后续所有新书稿的大模型审查。')); }
      learnedData.guidelines.forEach(function(g){
        var row = el('div','inner-box');
        var top = el('div','subbox-head');
        top.appendChild(el('span','subbox-title', g.title));
        var del = el('button','btn btn-sm','删除');
        del.addEventListener('click', function(){
          jpost('/api/learned/delete', { id: g.id }).then(function(res){
            learnedData = { lexicon: (res.store && res.store.lexicon) || [], guidelines: (res.store && res.store.guidelines) || [], config: res.config || learnedData.config };
            renderLearnedList(); toast('已删除经验');
          }).catch(function(e){ toast('删除失败：'+e.message); });
        });
        top.appendChild(del);
        row.appendChild(top);
        row.appendChild(el('div','', g.instruction));
        if(g.example) row.appendChild(el('div','m-muted','例：'+g.example));
        glBox.appendChild(row);
      });
    }
  }
  function loadLearned(){
    return jget('/api/learned').then(function(d){
      learnedData = { lexicon: d.lexicon || [], guidelines: d.guidelines || [], config: d.config || { autoLearn: true } };
      renderLearnedList();
    }).catch(function(){});
  }
  if($('autoLearnToggle')){
    $('autoLearnToggle').addEventListener('change', function(){
      var nextOn = !!$('autoLearnToggle').checked;
      jpost('/api/learned/config', { autoLearn: nextOn }).then(function(res){
        learnedData.config = res.config || { autoLearn: nextOn };
        syncAutoLearnUI();
        toast(nextOn ? '已开启全自动学习：改稿与确认修正将自动沉淀' : '已暂停自动学习（仍可手动管理规则）');
      }).catch(function(e){ toast('设置失败：'+e.message); });
    });
  }
  if($('autoLearnBadge')){
    $('autoLearnBadge').addEventListener('click', function(){ setTab('evolve'); loadLearned(); });
  }

  // 左栏原稿「划词即改 + 自动学习」
  var pendingInlineEdit = null;
  function hideInlineEditBar(){
    pendingInlineEdit = null;
    if($('inlineEditBar')) $('inlineEditBar').classList.add('hidden');
  }
  if($('manuscriptTextView')){
    $('manuscriptTextView').addEventListener('mouseup', function(){
      var sel = window.getSelection ? window.getSelection() : null;
      if(!sel || sel.isCollapsed || !sel.rangeCount) return;
      var txt = String(sel).trim();
      if(txt.length < 2 || txt.length > 30 || txt.indexOf('\\n') >= 0) return;
      var range = sel.getRangeAt(0);
      var node = range.commonAncestorContainer;
      var pEl = (node.nodeType === 1 ? node : node.parentElement);
      while(pEl && pEl !== $('manuscriptTextView') && !(pEl.dataset && pEl.dataset.blockId)){
        pEl = pEl.parentElement;
      }
      if(!pEl || !pEl.dataset || !pEl.dataset.blockId) return;
      var blockId = pEl.dataset.blockId;
      var d = S.data || {};
      var bm = d.bm || {};
      var blk = (bm.blocks || []).find(function(b){ return b.blockId === blockId; });
      if(!blk) return;
      var origText = String(blk.text || '');
      var idx = origText.indexOf(txt);
      if(idx < 0) return;
      pendingInlineEdit = { blockId: blockId, charStart: idx, charEnd: idx + txt.length, before: txt };
      $('inlineEditOld').textContent = txt;
      $('inlineEditInput').value = txt;
      $('inlineEditBar').classList.remove('hidden');
      $('inlineEditInput').focus();
      $('inlineEditInput').select();
    });
  }
  function submitInlineEdit(){
    if(!pendingInlineEdit) return;
    var after = $('inlineEditInput').value;
    if(!after || after === pendingInlineEdit.before){ toast('请输入修改后的正确文字'); return; }
    // 后端 /api/edit（editInputFrom）要求：anchor.blockId + before/after 都是 {blockId,charStart,charEnd,text} 对象，
    // 且 after.charStart === before.charStart、after.charEnd === before.charStart + after.text.length。
    // （antigravity 原版本发的是扁平 {blockId,charStart,charEnd,before:string,after:string} → 400 ACTION_INVALID）
    var bid = pendingInlineEdit.blockId;
    var cs = pendingInlineEdit.charStart;
    var ce = pendingInlineEdit.charEnd;
    var req = {
      anchor: { blockId: bid },
      before: { blockId: bid, charStart: cs, charEnd: ce, text: pendingInlineEdit.before },
      after: { blockId: bid, charStart: cs, charEnd: cs + after.length, text: after },
      // 给「自动学习」用的原文/改后文本（server 侧读 body.before.text 会走 editInputFrom，这里另给 autoLearnText 不会冲突）
      autoLearnBefore: pendingInlineEdit.before,
      autoLearnAfter: after,
    };
    jpost('/api/edit', req).then(function(r){
      hideInlineEditBar();
      var al = r && r.autoLearned;
      toast(al ? ('已修改原稿，并自动学会「'+al.wrong+' → '+al.right+'」') : '已修改原稿');
      if(al) loadLearned();
      if(r && r.effective) applyServerPatch(r);
      return loadWorkbench(false);
    }).catch(function(e){ toast('修改失败：'+e.message); });
  }
  if($('inlineEditSaveBtn')) $('inlineEditSaveBtn').addEventListener('click', submitInlineEdit);
  if($('inlineEditCancelBtn')) $('inlineEditCancelBtn').addEventListener('click', hideInlineEditBar);
  if($('inlineEditInput')){
    $('inlineEditInput').addEventListener('keydown', function(ev){
      if(ev.key === 'Enter'){ ev.preventDefault(); submitInlineEdit(); }
      if(ev.key === 'Escape'){ hideInlineEditBar(); }
    });
  }
  function openTeachModal(prefillWrong){
    $('teachWrong').value = prefillWrong || '';
    $('teachRight').value = '';
    $('teachReason').value = '';
    $('teachTitle').value = '';
    $('teachInstruction').value = '';
    $('teachExample').value = prefillWrong || '';
    $('teachKind').value = (prefillWrong && prefillWrong.length > 20) ? 'guideline' : 'lexicon';
    syncTeachKind();
    $('teachModal').classList.remove('hidden');
  }
  function syncTeachKind(){
    var isGl = $('teachKind').value === 'guideline';
    $('teachLexFields').classList.toggle('hidden', isGl);
    $('teachGlFields').classList.toggle('hidden', !isGl);
  }
  $('teachKind').addEventListener('change', syncTeachKind);
  if($('openTeachFromWbBtn')){
    $('openTeachFromWbBtn').addEventListener('click', function(){
      var sel = '';
      try { sel = String(window.getSelection() || '').trim(); } catch(_){}
      openTeachModal(sel);
    });
  }
  $('openTeachFromTabBtn').addEventListener('click', function(){ openTeachModal(''); });
  $('closeTeachBtn').addEventListener('click', function(){ $('teachModal').classList.add('hidden'); });
  $('cancelTeachBtn').addEventListener('click', function(){ $('teachModal').classList.add('hidden'); });
  $('saveTeachBtn').addEventListener('click', function(){
    var kind = $('teachKind').value;
    var payload = kind === 'lexicon'
      ? { kind: 'lexicon', wrong: $('teachWrong').value.trim(), right: $('teachRight').value.trim(), reason: $('teachReason').value.trim(), severity: 'MAJOR' }
      : { kind: 'guideline', title: $('teachTitle').value.trim(), instruction: $('teachInstruction').value.trim(), example: $('teachExample').value.trim() };
    jpost('/api/learned/add', payload).then(function(res){
      learnedData = res.store;
      renderLearnedList();
      $('teachModal').classList.add('hidden');
      toast('已加入自进化库！后续所有新书稿将自动检查该问题');
    }).catch(function(e){ toast('保存失败：'+e.message); });
  });

  // 上传定稿反学漏检（diff-mine）
  var minedPairs = [];
  $('mineFileInput').addEventListener('change', function(){
    var f = $('mineFileInput').files && $('mineFileInput').files[0];
    if(!f) return;
    $('mineStatusText').textContent = '正在与当前原稿比对挖掘手工改动：' + f.name + '…';
    b64(f).then(function(data){
      return jpost('/api/learned/mine-diff', { fileName: f.name, contentBase64: data });
    }).then(function(res){
      minedPairs = res.pairs || [];
      var imported = res.autoImported || [];
      if(res.store){
        learnedData = { lexicon: res.store.lexicon || [], guidelines: res.store.guidelines || [], config: res.config || learnedData.config };
        renderLearnedList();
      }
      if(imported.length){
        $('mineStatusText').textContent = '已自动学会 ' + imported.length + ' 组手工改动并入库（左侧随时可删）';
        toast('定稿比对完成，已自动学会 ' + imported.length + ' 条新规则！');
        clear($('minePairsList'));
        $('importMinedBtn').classList.add('hidden');
        return;
      }
      $('mineStatusText').textContent = minedPairs.length ? '共挖出 ' + minedPairs.length + ' 组手工改动候选（自动学习暂停时可手动勾选入库）' : '未发现新的可学习词对差异。';
      var list = $('minePairsList'); clear(list);
      minedPairs.forEach(function(p, idx){
        var row = el('label','chk');
        var cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = true; cb.dataset.midx = String(idx);
        row.appendChild(cb);
        row.appendChild(el('span','diff-del', p.wrong));
        row.appendChild(document.createTextNode(' → '));
        row.appendChild(el('span','diff-ins', p.right));
        row.appendChild(el('span','m-muted','（出现 '+p.count+' 次）'));
        list.appendChild(row);
      });
      $('importMinedBtn').classList.toggle('hidden', !minedPairs.length);
    }).catch(function(e){
      $('mineStatusText').textContent = '挖掘失败：' + e.message;
      toast('挖掘失败：' + e.message);
    });
  });
  $('importMinedBtn').addEventListener('click', function(){
    var checks = $('minePairsList').querySelectorAll('input[type="checkbox"]:checked');
    var todo = [];
    checks.forEach(function(cb){ var p = minedPairs[Number(cb.dataset.midx)]; if(p) todo.push(p); });
    if(!todo.length){ toast('请至少勾选一条'); return; }
    Promise.all(todo.map(function(p){
      return jpost('/api/learned/add', { kind: 'lexicon', wrong: p.wrong, right: p.right, reason: '定稿反学自动挖掘（原稿→定稿出现 '+p.count+' 次）' });
    })).then(function(){
      toast('已批量入库 ' + todo.length + ' 条词对规则！');
      $('importMinedBtn').classList.add('hidden');
      clear($('minePairsList'));
      return loadLearned();
    }).catch(function(e){ toast('入库失败：'+e.message); });
  });

  loadWorkbench(true).then(function(d){
    loadLearned();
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
    <!-- 折叠后的细条（只显示这一行）：书名 + 进度 + 「展开」 -->
    <div class="hdr-collapsed-bar" id="hdrCollapsedBar">
      <span class="brand-logo" aria-hidden="true">BR</span>
      <span class="brand-title">BookReview</span>
      <span id="hdrMiniInfo" class="hdr-mini-info"></span>
      <button id="hdrExpandBtn" class="btn btn-sm" title="展开顶栏">▾ 展开</button>
    </div>
    <div class="hdr-row">
      <div class="brand-box">
        <div class="brand-logo" aria-hidden="true">BR</div>
        <div>
          <h1 class="brand-title">BookReview</h1>
          <p class="brand-sub">书稿审校工作台</p>
        </div>
        <span id="currentBookPill" class="pill hidden"></span>
      </div>
      <div class="nav-row">
        <nav aria-label="主导航" class="nav-tabs">
          <button data-tab="home" class="btn">上传书稿</button>
          <button data-tab="workbench" class="btn" disabled>审校结果</button>
          <button data-tab="export" class="btn" disabled>导出与返稿</button>
          <button data-tab="evolve" class="btn">自进化库</button>
        </nav>
        <button id="undoBtn" class="btn" disabled title="撤销上一步操作">↩ 撤销 (<span id="actionCount">0</span>)</button>
        <button id="hdrCollapseBtn" class="btn btn-sm hdr-collapse-btn" title="收起顶栏，把屏幕让给原稿/结果">▴ 收起顶栏</button>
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
          <h2 class="home-h1">书稿审校</h2>
          <p class="home-sub">全量通读 + 机械层核验 + 知识包字面检查。原稿只留在本机，不覆盖原稿。</p>
        </div>
        <div class="home-facts">
          <span class="home-fact"><b>.docx</b> / .pdf / .epub / .md / .txt / .tex</span>
          <span class="home-fact">本机离线</span>
        </div>
      </div>

      <div id="dropZone" class="dropzone">
        <div class="drop-mark" aria-hidden="true">↑</div>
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
          <button id="startReviewBtn" class="cta-btn" disabled>开始审校</button>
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
          <button id="autoLearnBadge" class="btn btn-outline-accent btn-sm" title="点击查看或配置自动学习经验库">● 自动学习中（划词改稿自动学会）</button>
        </div>
        <div id="inlineEditBar" class="inner-box hidden" style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:8px">
          <span class="m-muted">选中漏检「<strong id="inlineEditOld"></strong>」→ 改为</span>
          <input id="inlineEditInput" class="sel-input" style="flex:1 1 160px;padding:4px 8px" placeholder="输入正确写法，回车即改并自动学会">
          <button id="inlineEditSaveBtn" class="btn btn-primary btn-sm">直接修改（自动学习）</button>
          <button id="inlineEditCancelBtn" class="btn btn-sm">取消</button>
        </div>
        <div id="manuscriptTextView" class="ms-scroll"></div>
      </main>
      <aside id="rightCardsPane" class="col-5 panel">
        <div class="pane-head">
          <span class="pane-title">审校意见与处置 (<span id="visibleCount">0</span>)</span>
          <span class="m-muted small" id="alignHint">点左侧或右侧任一处，另一栏自动对齐到同一条</span>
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
  <!-- TAB 4: 自进化经验库 -->
  <section id="tab-evolve" class="wb-grid hidden">
    <div class="col-7 panel home-stack">
      <div class="subbox-head">
        <div>
          <span class="pane-title">编辑部自进化经验库</span>
          <span id="evolveCounts" class="m-muted" style="margin-left:8px;font-size:12px"></span>
        </div>
        <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap">
          <label class="chk" style="margin:0"><input id="autoLearnToggle" type="checkbox" checked> 开启全自动学习</label>
          <button id="openTeachFromTabBtn" class="btn btn-sm">+ 手动补充规则</button>
        </div>
      </div>
      <div class="m-muted" style="font-size:12px">已开启全自动学习：你在左栏划词改稿、在右栏点击「修改」确认 AI 检出项、或上传手工定稿时，系统会自动提炼词对并持久保存到本机 <code>state/learned/</code>，后续所有新书稿自动查出，无需手动录入。</div>
      <div class="subbox">
        <span class="subbox-title">一、词对替换规则（100% 离线精准抓错，零漏检）</span>
        <div id="learnedLexiconList" class="home-stack"></div>
      </div>
      <div class="subbox">
        <span class="subbox-title">二、语义 / 体例审查经验（自动注入后续所有新稿的大模型审查）</span>
        <div id="learnedGuidelineList" class="home-stack"></div>
      </div>
    </div>
    <div class="col-5 panel home-stack">
      <span class="pane-title">上传最终定稿 · 自动反学漏检</span>
      <div class="m-muted" style="font-size:12px">如果你在 Word / 文本中手工修改了一批系统没查出的错误，把修改后的定稿传到这里，系统会自动对比原稿与定稿，挖出你手工改过的词对，勾选即可批量入库。</div>
      <div class="spec-drop">
        <div class="subbox-title">选择你手工改完的定稿文件（.docx / .md / .txt）</div>
        <label class="btn btn-primary btn-sm">
          上传定稿并挖掘漏检
          <input id="mineFileInput" type="file" accept=".docx,.md,.txt" class="hidden">
        </label>
        <div id="mineStatusText" class="m-muted" style="font-size:12px">需先在工作台载入对应的原稿审校记录</div>
      </div>
      <div id="minePairsList" class="home-stack" style="font-size:12px"></div>
      <button id="importMinedBtn" class="btn btn-primary hidden">将勾选项批量入库（后续新稿自动检出）</button>
    </div>
  </section>
</div>

<!-- 补充漏检并教给系统弹窗 -->
<div id="teachModal" class="modal-bg hidden">
  <div class="modal-card">
    <div class="subbox-head">
      <span class="pane-title">补充漏检并教给系统</span>
      <button id="closeTeachBtn" class="btn btn-sm">✕</button>
    </div>
    <label class="sel-label">
      <span>规则类型</span>
      <select id="teachKind" class="sel-input">
        <option value="lexicon">词对替换规则（精确字词/专名/标点，后续新稿 100% 离线检出）</option>
        <option value="guideline">语义/体例经验（逻辑/格式/风格规律，自动注入后续大模型审查）</option>
      </select>
    </label>
    <div id="teachLexFields" class="home-stack">
      <label class="sel-label"><span>错词 / 原文片段</span><input id="teachWrong" class="sel-input" placeholder="如：某易错专名或错别字"></label>
      <label class="sel-label"><span>正确写法</span><input id="teachRight" class="sel-input" placeholder="如：规范写法"></label>
      <label class="sel-label"><span>错误原因（可选）</span><input id="teachReason" class="sel-input" placeholder="如：本社统一译名 / 易混词"></label>
    </div>
    <div id="teachGlFields" class="home-stack hidden">
      <label class="sel-label"><span>经验标题</span><input id="teachTitle" class="sel-input" placeholder="如：表格单位与正文口径核对"></label>
      <label class="sel-label"><span>审查要求说明</span><textarea id="teachInstruction" rows="3" class="prompt-ta" placeholder="描述希望系统在后续书稿中重点发现哪类问题"></textarea></label>
      <label class="sel-label"><span>典型示例（可选）</span><input id="teachExample" class="sel-input" placeholder="粘贴本次漏检的原句"></label>
    </div>
    <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:8px;border-top:1px solid var(--wb-rule)">
      <button id="cancelTeachBtn" class="btn">取消</button>
      <button id="saveTeachBtn" class="btn btn-primary">保存并全局生效</button>
    </div>
  </div>
</div>

<!-- 全文修改二次确认弹窗 -->
<div id="applyAllModal" class="modal-bg hidden">
  <div class="modal-card">
    <div class="subbox-head">
      <span class="pane-title">确认「全文修改」</span>
      <button id="closeApplyAllBtn" class="btn btn-sm">✕</button>
    </div>
    <div id="applyAllDesc"></div>
    <div style="display:flex;justify-content:flex-end;gap:8px;padding-top:8px;border-top:1px solid var(--wb-rule)">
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
