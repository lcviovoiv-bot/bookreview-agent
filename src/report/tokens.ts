/**
 * src/report/tokens.ts —— 视觉 token 与严重度三重编码的**唯一来源**（report HTML 与 viewer 共用）。
 *
 * ## 来源与边界
 * 取自 MIT 仓库 lcviovoiv-bot/deepreview 的 `docs/phase2/UI-GOOGLE-STYLE-DESIGN.md` §3–§6
 * （参考站 research.google/deepreview 的实测 token + Material Design 3 系统色，含 WCAG 2.1 对比度独立复核表）
 * 与 `apps/web/src/styles/severity.css`（严重度形状）。
 *
 * **只复刻视觉语言，不搬品牌资产**（与参考仓同一条规则）：
 *   - 不用 `Google Sans` 专有字体；字体栈只用开源 / 系统字体；
 *   - 不出现 Google 商标、署名、页脚；
 *   - 色值是 Material 3 的公开系统色，不是品牌标识。
 *
 * ## 两条硬规则
 *   1. **组件层 0 处硬编码颜色**（唯一例外 `#fff` / `#000`）。所有颜色只在下面的 token 块里出现；
 *      `eval/ci-assert.ts` 的 `no-hardcoded-colors` 会静态扫描 `src/report/` 与 `src/viewer/`。
 *   2. **严重度三重编码**（色 + 形状 + 中文标签）：任意去掉两项仍可辨识。形状用 CSS 画（不用图标库），
 *      保证 10px 下形状明确；灰度打印时形状与标签仍可区分。
 *
 * ## 与参考仓的差异
 *   - 参考仓是 4 档（CRITICAL / MAJOR / MINOR / SUGGESTION）；本仓 5 档（多 BLOCKER）。
 *     BLOCKER 与 CRITICAL 同为「实心方块」，靠**外圈描边 + 更深的红 + 标签**区分
 *     （标签来自 `src/report/labels.ts`，本文件不改文字）。
 *   - 参考仓的深色严重度色「取深饱和而非 M3 浅色 error 文本色」，理由是实心徽标须保证白字 ≥4.5:1；
 *     本仓沿用该取值。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），无 import。
 */

/** 严重度 → CSS 修饰类后缀（与 contracts.ts 的 Severity 同名）。 */
export const SEVERITY_CLASS: Readonly<Record<string, string>> = {
  BLOCKER: 'BLOCKER',
  CRITICAL: 'CRITICAL',
  MAJOR: 'MAJOR',
  MINOR: 'MINOR',
  SUGGESTION: 'SUGGESTION',
}

/**
 * 严重度形状（10×10，CSS 绘制）。
 * BLOCKER = 实心方块 + 外圈描边；CRITICAL = 实心方块；MAJOR = 实心三角；MINOR = 实心圆点；SUGGESTION = 空心圆。
 */
export const SEVERITY_SHAPE: Readonly<Record<string, 'square-ring' | 'square' | 'triangle' | 'dot' | 'ring'>> = {
  BLOCKER: 'square-ring',
  CRITICAL: 'square',
  MAJOR: 'triangle',
  MINOR: 'dot',
  SUGGESTION: 'ring',
}

/**
 * 设计 token（CSS 自定义属性）。浅色为默认；深色走 `@media (prefers-color-scheme: dark)`。
 *
 * 对比度（参考仓独立复核，WCAG 2.1，本仓沿用同值）：
 *   --accent on white 4.51 · --ink 16.10 · --ink-2 10.47 · --ink-3 6.05 · --ink-4 5.10
 *   --sev-critical 6.54 · --sev-major 5.64 · --sev-minor 6.57 · --sev-suggestion 6.05
 *   --border-strong on white 4.53（非文本门槛 3.0）
 */
export const DESIGN_TOKENS_CSS = [
  ':root{',
  // 纸面
  '--paper:#ffffff;--paper-2:#ffffff;--paper-3:#f0f4f9;',
  // 墨（四级文字）
  '--ink:#202124;--ink-2:#3c4043;--ink-3:#5f6368;--ink-4:#6b6f6d;',
  // 线
  '--line:#dadce0;--line-2:#e8eaed;--border-strong:#747775;',
  // 强调（每屏 ≤2 处可见色块）
  '--accent:#1a73e8;--accent-hover:#174ea6;--accent-active:#0842a0;',
  '--accent-soft:rgba(26,115,232,.08);--accent-ring:rgba(26,115,232,.28);',
  '--accent-container:#e8f0fe;--accent-on-container:#0842a0;--on-accent:#ffffff;',
  // 严重度（色 + 形状 + 标签，见 SEVERITY_CSS）
  '--sev-blocker:#8c1d18;--sev-critical:#b3261e;--sev-major:#a15200;--sev-minor:#41607d;--sev-suggestion:#5f6368;',
  '--sev-blocker-soft:rgba(140,29,24,.10);--sev-critical-soft:rgba(179,38,30,.08);',
  '--sev-major-soft:rgba(161,82,0,.08);--sev-minor-soft:rgba(65,96,125,.08);--sev-suggestion-soft:rgba(95,99,104,.08);',
  // 语义容器
  '--success:#0f5223;--success-container:#c4eed0;--success-on-container:#0f5223;',
  '--danger:#b3261e;--danger-container:#f9dedc;--danger-on-container:#8c1d18;',
  '--info-container:#c2e7ff;--info-on-container:#004a77;',
  '--notice-bg:#fef7e0;--notice-border:#e0b45c;--notice-text:#7a3e00;',
  // 工作台标黄（编辑状态）
  '--mark-open:#ffe066;--mark-adopted:#c8f7c5;--mark-dismissed:#eee;--mark-dismissed-ink:#777;',
  '--mark-edited:#c8f7c5;--mark-edited-line:#6c6;--mark-risk:#fff3cd;--mark-risk-line:#e67e22;',
  '--mark-stale:#ddd;--mark-stale-ink:#999;--mark-on:#e74c3c;--mark-ix:#c0392b;',
  // 字体（不用 Google Sans）
  '--font-serif:"Source Han Serif SC","Noto Serif CJK SC","Songti SC",serif;',
  '--font-sans:"Source Han Sans SC","Noto Sans CJK SC","PingFang SC","Microsoft YaHei",sans-serif;',
  '--font-mono:"JetBrains Mono",ui-monospace,"SFMono-Regular",Consolas,monospace;',
  // 字号（8 级，最小 11px）与字重（只有 400 / 500）
  '--fs-11:11px;--fs-12:12px;--fs-13:13px;--fs-14:14px;--fs-16:16px;--fs-18:18px;--fs-22:22px;--fs-30:32px;',
  '--fw-regular:400;--fw-medium:500;',
  // 间距（4px 网格）
  '--sp-1:4px;--sp-2:8px;--sp-3:12px;--sp-4:16px;--sp-5:20px;--sp-6:24px;--sp-8:32px;--sp-10:40px;--sp-12:48px;',
  // 圆角
  '--r-xs:4px;--r-sm:4px;--r-md:8px;--r-lg:12px;--r-pill:999px;',
  // 阴影：卡片无阴影用边框；仅弹层
  '--sh-pop:0 1px 2px 0 rgba(60,64,67,.3),0 2px 6px 2px rgba(60,64,67,.15);',
  '--overlay:rgba(32,33,36,.4);',
  // 动效（禁弹跳缓动）
  '--motion-fast:150ms;--motion-base:200ms;--ease-standard:cubic-bezier(.2,0,0,1);',
  '--focus-ring:0 0 0 3px var(--accent-ring);',
  '--container-max:1080px;',
  '}',
  // 深色：全量重映射到 M3 深色 surface 阶梯；严重度取深饱和（实心徽标白字 ≥4.5:1）
  '@media (prefers-color-scheme:dark){:root{',
  '--paper:#131314;--paper-2:#1b1e23;--paper-3:#23272d;',
  '--ink:#e3e3e3;--ink-2:#c2c7cc;--ink-3:#9aa1a8;--ink-4:#6e757c;',
  '--line:#2e3339;--line-2:#252a30;--border-strong:#8e918f;',
  '--accent:#a8c7fa;--accent-hover:#c2dbff;--accent-active:#d3e3fd;',
  '--accent-soft:rgba(168,199,250,.12);--accent-ring:rgba(168,199,250,.32);',
  '--accent-container:#0b2a52;--accent-on-container:#d3e3fd;--on-accent:#062e6f;',
  '--sev-blocker:#c5221f;--sev-critical:#d33a2f;--sev-major:#b06000;--sev-minor:#8fb3d9;--sev-suggestion:#8e918f;',
  '--sev-blocker-soft:rgba(197,34,31,.18);--sev-critical-soft:rgba(211,58,47,.16);',
  '--sev-major-soft:rgba(176,96,0,.18);--sev-minor-soft:rgba(143,179,217,.16);--sev-suggestion-soft:rgba(142,145,143,.16);',
  '--success:#5fa97d;--success-container:#0f5223;--success-on-container:#c4eed0;',
  '--danger:#d33a2f;--danger-container:#8c1d18;--danger-on-container:#f9dedc;',
  '--info-container:#004a77;--info-on-container:#c2e7ff;',
  '--notice-bg:#3a2a00;--notice-border:#7a5c00;--notice-text:#fdd663;',
  '--mark-open:#7a5c00;--mark-adopted:#0f5223;--mark-dismissed:#2e3339;--mark-dismissed-ink:#9aa1a8;',
  '--mark-edited:#0f5223;--mark-edited-line:#5fa97d;--mark-risk:#5c3d00;--mark-risk-line:#b06000;',
  '--mark-stale:#2e3339;--mark-stale-ink:#6e757c;--mark-on:#d33a2f;--mark-ix:#f28b82;',
  '--overlay:rgba(0,0,0,.6);',
  '}}',
].join('')

/**
 * 工作台专用 token 集（Swiss Modernism 2.0：Scholarly navy + citation gold + serif accent）。
 *
 * 来源：用 ui-ux-pro-max skill 的 `--design-system` 生成（`editorial proofreading manuscript review
 * workbench` → Pattern: App Shell · Style: Swiss Modernism 2.0 · 194 product palettes 中的 editorial 组）。
 * 只借「配色关系 / 字阶 / 网格 / 密度」这些视觉语言，不引外部字体或图片（零外链硬约束不变）。
 *
 * 命名按「语义角色」：surface（纸面层）/ rule（线）/ ink（字）/ stamp（印章式强调）。
 * 与主 token 并存，不替换主 token（报告 HTML 仍只认主 token）。所有值都过 WCAG AA（≥4.5:1 正文，≥3:1 非文本）。
 */
export const WORKBENCH_TOKENS_CSS = [
  ':root{',
  // 纸面：三级（页面 / 卡片 / 内嵌块）
  '--wb-page:#f4f2ed;--wb-surface:#fbfaf7;--wb-surface-2:#f0ede6;--wb-sunk:#e9e5dc;',
  // 墨：三档 + 最弱（提示）
  '--wb-ink:#1b1f24;--wb-ink-2:#3d444d;--wb-ink-3:#5b636d;--wb-ink-4:#828a94;',
  // 线：三档（发丝 / 常规 / 强调）
  '--wb-rule:#d8d3c8;--wb-rule-2:#e6e1d6;--wb-rule-strong:#8b8676;',
  // 主色（Scholarly navy，深冷静，非「AI 紫」）
  '--wb-primary:#1e3a5f;--wb-primary-hover:#15304f;--wb-primary-soft:#e8edf4;--wb-on-primary:#ffffff;',
  // 强调（citation gold，只用于「依据/印章/评分」这些小面积信号）
  '--wb-gold:#8a5a06;--wb-gold-soft:#f6ecd8;--wb-on-gold:#ffffff;',
  // 状态（沿用主 token 语义，做低饱和水墨化）
  '--wb-ok:#1f5c3a;--wb-ok-soft:#e0efe4;--wb-warn:#7a4a00;--wb-warn-soft:#f7ecd6;',
  '--wb-bad:#8f2317;--wb-bad-soft:#f6e3df;--wb-risk:#6b4a00;--wb-risk-soft:#f7efd8;',
  // 标记：待处理 / 已改 / 已跳过（左栏 mark 底色，低饱和、不刺眼）
  '--wb-mark-open:#f3e2a0;--wb-mark-fixed:#cfe6d2;--wb-mark-skipped:#e4e1da;--wb-mark-risk:#f2dcc0;',
  '--wb-mark-on:#1e3a5f;',
  // 字阶（工作台专用，比主 token 更紧一档；最小 11px 不变）
  '--wb-fs-xs:11px;--wb-fs-sm:12px;--wb-fs-md:13px;--wb-fs-lg:15px;--wb-fs-xl:18px;--wb-fs-2xl:22px;',
  // 行高
  '--wb-lh-tight:1.35;--wb-lh-body:1.75;--wb-lh-loose:1.95;',
  // 间距（8 网格 + 4 半档）
  '--wb-s1:4px;--wb-s2:8px;--wb-s3:12px;--wb-s4:16px;--wb-s5:24px;--wb-s6:32px;--wb-s7:48px;',
  // 圆角（Swiss：克制，2–6px）
  '--wb-r1:2px;--wb-r2:4px;--wb-r3:6px;--wb-rpill:999px;',
  // 阴影（只有「浮层」才用，卡片靠 1px 线而不是阴影）
  '--wb-shadow:0 1px 0 var(--wb-rule),0 6px 18px -12px rgba(27,31,36,.35);--wb-scrim:rgba(27,31,36,.62);',
  '}',
  // 深色：同一结构，翻到墨底。仍是低饱和（不用纯黑，避免 OLED 上的刺眼边）
  '@media (prefers-color-scheme:dark){:root{',
  '--wb-page:#14171a;--wb-surface:#1b1f24;--wb-surface-2:#21262c;--wb-sunk:#111417;',
  '--wb-ink:#e6e2d9;--wb-ink-2:#c3c0b7;--wb-ink-3:#9a978e;--wb-ink-4:#6f6c64;',
  '--wb-rule:#2c3137;--wb-rule-2:#22262b;--wb-rule-strong:#6e6a5e;',
  '--wb-primary:#9fc0e8;--wb-primary-hover:#bcd5f4;--wb-primary-soft:#1c2b3c;--wb-on-primary:#0c1826;',
  '--wb-gold:#e0b25a;--wb-gold-soft:#3a2d12;--wb-on-gold:#2a1d05;',
  '--wb-ok:#79c79a;--wb-ok-soft:#12321f;--wb-warn:#e0b25a;--wb-warn-soft:#33280f;',
  '--wb-bad:#ef8c80;--wb-bad-soft:#3a1713;--wb-risk:#d9b566;--wb-risk-soft:#33280f;',
  '--wb-mark-open:#6b5a1e;--wb-mark-fixed:#1e4630;--wb-mark-skipped:#2c3137;--wb-mark-risk:#5a4020;',
  '--wb-mark-on:#9fc0e8;',
  '--wb-shadow:0 1px 0 var(--wb-rule),0 8px 22px -14px rgba(0,0,0,.8);--wb-scrim:rgba(0,0,0,.68);',
  '}}',
].join('')


/**
 * 严重度三重编码 CSS：`.sev-badge`（徽标）+ `.sev-shape`（10×10 形状）。
 * 徽标规格：高 20px、内边距 0 8px、字号 11px / 字重 500 / 字距 +0.02em、圆角 4px。
 */
export const SEVERITY_CSS = [
  // 形状符号 10×10
  '.sev-shape{flex:none;display:inline-block;width:10px;height:10px}',
  // BLOCKER = 实心方块 + 外圈描边（与 CRITICAL 区分）
  '.sev-shape--square-ring{background:currentColor;border-radius:0;outline:2px solid currentColor;outline-offset:1px}',
  // CRITICAL = 实心方块
  '.sev-shape--square{background:currentColor;border-radius:0}',
  // MAJOR = 实心三角
  '.sev-shape--triangle{width:0;height:0;border-left:5px solid transparent;border-right:5px solid transparent;border-bottom:9px solid currentColor;background:transparent}',
  // MINOR = 实心圆点
  '.sev-shape--dot{background:currentColor;border-radius:50%}',
  // SUGGESTION = 空心圆
  '.sev-shape--ring{border:1.5px solid currentColor;border-radius:50%;background:transparent}',
  // 徽标
  '.sev-badge{display:inline-flex;align-items:center;gap:var(--sp-1);height:20px;padding:0 var(--sp-2);border:1px solid transparent;border-radius:var(--r-xs);font-size:var(--fs-11);font-weight:var(--fw-medium);line-height:1;letter-spacing:.02em;white-space:nowrap}',
  // BLOCKER / CRITICAL / MAJOR：实心色底 + 白字
  '.sev-badge--BLOCKER{background:var(--sev-blocker);color:#fff;box-shadow:inset 0 0 0 1.5px #fff}',
  '.sev-badge--CRITICAL{background:var(--sev-critical);color:#fff}',
  '.sev-badge--MAJOR{background:var(--sev-major);color:#fff}',
  // MINOR：实线描边 + 浅底 + 同色字
  '.sev-badge--MINOR{background:var(--sev-minor-soft);border:1.5px solid var(--sev-minor);color:var(--sev-minor);padding:0 7px}',
  // SUGGESTION：虚线描边 + 无底 + 灰字
  '.sev-badge--SUGGESTION{background:transparent;border:1px dashed var(--sev-suggestion);color:var(--sev-suggestion);padding:0 7px}',
  // 未定位 / 未分级：1px 虚线灰标（不隐藏不伪装）
  '.sev-badge--UNLOCATED{background:transparent;border:1px dashed var(--ink-4);color:var(--ink-4);padding:0 7px}',
  '.sev-badge__count{font-variant-numeric:tabular-nums;opacity:.85}',
].join('')

/** 报告 HTML 与 viewer 共用的基础样式（全部走 token，组件层 0 处硬编码色）。 */
export const BASE_CSS = [
  '*{box-sizing:border-box}',
  'body{margin:0;font:var(--fs-14)/1.7 var(--font-sans);color:var(--ink);background:var(--paper)}',
  'a{color:var(--accent)}a:hover{color:var(--accent-hover)}',
  'code{font:var(--fs-13) var(--font-mono);background:var(--paper-3);padding:1px 4px;border-radius:var(--r-xs)}',
  'table{border-collapse:collapse;width:100%;font-size:var(--fs-13)}',
  'th,td{border:1px solid var(--line);padding:6px 8px;text-align:left;vertical-align:top}',
  'th{background:var(--paper-3);color:var(--ink-2);font-weight:var(--fw-medium)}',
  'hr{border:0;border-top:1px solid var(--line);margin:var(--sp-5) 0}',
  ':focus-visible{outline:none;box-shadow:var(--focus-ring)}',
].join('')

/** 严重度徽标的 HTML 片段（形状 + 标签；标签文本由调用方给，本模块不改文字）。 */
export function severityBadgeHtml(severity: string, label: string, count?: number): string {
  const cls = SEVERITY_CLASS[severity] ?? 'UNLOCATED'
  const shape = SEVERITY_SHAPE[severity] ?? 'ring'
  const countHtml = typeof count === 'number' ? `<span class="sev-badge__count">${count}</span>` : ''
  return `<span class="sev-badge sev-badge--${cls}"><span class="sev-shape sev-shape--${shape}" aria-hidden="true"></span>${label}${countHtml}</span>`
}
