/**
 * src/report/render-html.ts —— 单文件 HTML 报告（内联 CSS、零外链、无 CDN / 无脚本外链）。
 *
 * 公开签名：
 *   renderReportHtml(input: string | ReviewDocument | EffectiveDocument, ctx?: ReportContext): string
 *   - 传字符串 → 视为已渲染的 report.md，直接转 HTML；
 *   - 传文档   → 先 `renderReport(doc, ctx)` 再转。
 *
 * 特性：
 *  - 简单自写 markdown → HTML（标题 / 表格 / 列表 / 段落 / 引用 / 分隔线 / 行内代码 / 粗体）；
 *  - 目录锚点：对每个 `## §…` / `### …` 标题生成 `id`（`sec-1`、`sec-7a`…），侧栏 TOC 直达；
 *  - 所有文本 HTML 转义（防注入）；
 *  - 确定性：同输入逐字节同输出（无时间 / 无随机）。
 *  - **零外链**：不写任何 `http(s)://` 资源引用；没有 `<script src>`、`<link href>`、`@import`、`url(http…)`。
 */
import type { ReviewDocument, EffectiveDocument } from '../contracts.ts'
import type { ReportContext } from './types.ts'
import { renderReport } from './render-md.ts'
import { BASE_CSS, DESIGN_TOKENS_CSS, SEVERITY_CSS, severityBadgeHtml } from './tokens.ts'
import { AUTHOR_SEVERITY_LABEL, EDITOR_SEVERITY_LABEL } from './labels.ts'
import type { Severity } from '../contracts.ts'

// ---------------------------------------------------------------- HTML 转义

export function escapeHtml(s: string): string {
  return (s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

// ---------------------------------------------------------------- 行内 markdown

function inline(text: string): string {
  let s = escapeHtml(text)
  // 行内代码 `x`
  s = s.replace(/`([^`]+)`/g, '<code>$1</code>')
  // 粗体 **x**
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
  return s
}

// ---------------------------------------------------------------- 目录锚点

function slugFor(headingText: string, used: Map<string, number>): string {
  // `§1 书稿画像…` → `sec-1`；`§7A 合规…` → `sec-7a`；其它 → 基于序号
  const m = /^§\s*([0-9]+[A-Za-z]?)/.exec(headingText.trim())
  let base = m ? `sec-${m[1].toLowerCase()}` : `h-${headingText.trim().slice(0, 24).replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '') || 'x'}`
  const n = used.get(base) ?? 0
  used.set(base, n + 1)
  if (n > 0) base = `${base}-${n + 1}`
  return base
}

interface TocEntry { level: number; id: string; text: string }

// ---------------------------------------------------------------- 严重度单元格（色 + 形状 + 标签）

/**
 * 「级别」列的单元格文本 → 三重编码徽标。
 * 文本形如「必须改 · 阻断」/「建议修改」等（来自 labels.ts）；按已知编辑语反查 severity，
 * 认不出就原样输出纯文本（不猜、不丢信息）。
 */
const SEVERITY_BY_LABEL: ReadonlyMap<string, Severity> = new Map<string, Severity>([
  ...Object.entries(EDITOR_SEVERITY_LABEL).map(([k, v]) => [v, k as Severity] as [string, Severity]),
  ...Object.entries(AUTHOR_SEVERITY_LABEL).map(([k, v]) => [v, k as Severity] as [string, Severity]),
])

function severityCell(text: string): string {
  const raw = text.trim()
  if (raw.length === 0) return ''
  // 「级别 / 判定」形态：拆成两半，只给前半（级别）套徽标
  const slash = raw.indexOf(' / ')
  if (slash > 0) {
    const sevPart = raw.slice(0, slash).trim()
    const rest = raw.slice(slash + 3)
    const sev = SEVERITY_BY_LABEL.get(sevPart)
    return (sev ? severityBadgeHtml(sev, escapeHtml(sevPart)) : inline(sevPart)) + ' / ' + inline(rest)
  }
  const sev = SEVERITY_BY_LABEL.get(raw)
  if (!sev) return inline(raw)
  return severityBadgeHtml(sev, escapeHtml(raw))
}

// ---------------------------------------------------------------- markdown → html

export interface MdToHtmlResult {
  html: string
  toc: TocEntry[]
}

/** 轻量 markdown → HTML 片段（含 TOC 收集）。只支持报告里会用到的子集。 */
export function markdownToHtml(markdown: string): MdToHtmlResult {
  const lines = (markdown ?? '').replace(/\r\n/g, '\n').split('\n')
  const out: string[] = []
  const toc: TocEntry[] = []
  const usedIds = new Map<string, number>()
  let i = 0

  const isTableSep = (ln: string): boolean => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(ln) && ln.includes('|')

  const splitRow = (ln: string): string[] => {
    let s = ln.trim()
    if (s.startsWith('|')) s = s.slice(1)
    if (s.endsWith('|')) s = s.slice(0, -1)
    // 处理转义竖线 \|
    const cells: string[] = []
    let cur = ''
    for (let k = 0; k < s.length; k += 1) {
      const ch = s[k]
      if (ch === '\\' && s[k + 1] === '|') { cur += '\\|'; k += 1; continue }
      if (ch === '|') { cells.push(cur.trim()); cur = ''; continue }
      cur += ch
    }
    cells.push(cur.trim())
    return cells.map(c => c.replace(/\\\|/g, '|'))
  }

  while (i < lines.length) {
    const ln = lines[i]

    // 空行
    if (ln.trim() === '') { i += 1; continue }

    // 围栏代码块（P1 #6：正确渲染合规提示词等 ``` 代码块）
    const fm = /^\s*```(\S*)\s*$/.exec(ln)
    if (fm) {
      i += 1
      const codeLines: string[] = []
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i]!)) {
        codeLines.push(lines[i]!)
        i += 1
      }
      if (i < lines.length) i += 1
      const langCls = fm[1] ? ` class="lang-${escapeHtml(fm[1])}"` : ''
      out.push(`<pre><code${langCls}>${escapeHtml(codeLines.join('\n'))}</code></pre>`)
      continue
    }

    // 分隔线
    if (/^\s*---+\s*$/.test(ln)) { out.push('<hr>'); i += 1; continue }

    // 标题
    const hm = /^(#{1,4})\s+(.*)$/.exec(ln)
    if (hm) {
      const level = hm[1].length
      const text = hm[2].trim()
      const id = slugFor(text, usedIds)
      if (level >= 2) toc.push({ level, id, text })
      out.push(`<h${level} id="${escapeHtml(id)}">${inline(text)}</h${level}>`)
      i += 1
      continue
    }

    // 表格（「级别」列升级为严重度三重编码徽标：色 + 形状 + 标签）
    if (ln.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      const headers = splitRow(ln)
      i += 2
      const rows: string[][] = []
      while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
        rows.push(splitRow(lines[i]))
        i += 1
      }
      // 「级别」列升级为三重编码徽标。表头可能是「级别」或「级别 / 判定」（路线图）：
      // 后者的单元格形如「建议改 / 提示」——只把「级别」那一半做成徽标，「判定」保留纯文本。
      const sevCols = headers.map((h, k) => (/级别/.test(h.trim()) ? k : -1)).filter(k => k >= 0)
      out.push('<div class="table-wrap"><table>')
      out.push('<thead><tr>' + headers.map(h => `<th>${inline(h)}</th>`).join('') + '</tr></thead>')
      out.push('<tbody>')
      for (const r of rows) {
        out.push('<tr>' + r.map((c, k) => (sevCols.includes(k) ? `<td>${severityCell(c)}</td>` : `<td>${inline(c)}</td>`)).join('') + '</tr>')
      }
      out.push('</tbody></table></div>')
      continue
    }

    // 有序列表 / 无序列表（含缩进子项）
    const isOl = (s: string): boolean => /^\s*\d+\.\s+/.test(s)
    const isUl = (s: string): boolean => /^\s*[-*]\s+/.test(s)
    if (isOl(ln) || isUl(ln)) {
      const ordered = isOl(ln)
      out.push(ordered ? '<ol>' : '<ul>')
      while (i < lines.length && lines[i].trim() !== '' && (isOl(lines[i]) || isUl(lines[i]) || /^\s{2,}\S/.test(lines[i]))) {
        const cur = lines[i]
        if (isOl(cur) || isUl(cur)) {
          const body = cur.replace(/^\s*(?:\d+\.|[-*])\s+/, '')
          out.push(`<li>${inline(body)}</li>`)
        }
        i += 1
      }
      out.push(ordered ? '</ol>' : '</ul>')
      continue
    }

    // 引用块
    if (/^\s*>\s?/.test(ln)) {
      const q: string[] = []
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        q.push(lines[i].replace(/^\s*>\s?/, ''))
        i += 1
      }
      out.push('<blockquote>' + q.map(x => inline(x)).join('<br>') + '</blockquote>')
      continue
    }

    // 段落：连续非空、非特殊行
    const para: string[] = []
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^(#{1,4})\s+/.test(lines[i]) &&
      !/^\s*---+\s*$/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !isOl(lines[i]) &&
      !isUl(lines[i]) &&
      !(lines[i].includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1]))
    ) {
      para.push(lines[i])
      i += 1
    }
    if (para.length) out.push('<p>' + inline(para.join(' ')) + '</p>')
  }

  return { html: out.join('\n'), toc }
}

// ---------------------------------------------------------------- 样式

const CSS = [
  DESIGN_TOKENS_CSS,
  BASE_CSS,
  SEVERITY_CSS,
  '.layout{display:flex;gap:var(--sp-6);max-width:1280px;margin:0 auto;padding:var(--sp-6)}',
  'nav.toc{position:sticky;top:var(--sp-4);align-self:flex-start;flex:0 0 220px;max-height:calc(100vh - 32px);overflow:auto;border:1px solid var(--line);border-radius:var(--r-md);padding:var(--sp-3) 14px;background:var(--paper-3);font-size:var(--fs-13)}',
  'nav.toc h2{font-size:var(--fs-14);margin:0 0 var(--sp-2);color:var(--ink-2);font-weight:var(--fw-medium)}',
  'nav.toc ul{list-style:none;margin:0;padding:0}',
  'nav.toc li{margin:2px 0}',
  'nav.toc li.l3{padding-left:var(--sp-3)}',
  'nav.toc a{color:var(--accent);text-decoration:none}',
  'nav.toc a:hover{color:var(--accent-hover);text-decoration:underline}',
  'main{flex:1;min-width:0}',
  'h1{font:var(--fw-medium) var(--fs-30)/1.3 var(--font-serif);border-bottom:2px solid var(--line);padding-bottom:var(--sp-2)}',
  'h2{font:var(--fw-medium) var(--fs-22)/1.4 var(--font-serif);margin-top:var(--sp-8);border-bottom:1px solid var(--line);padding-bottom:var(--sp-1)}',
  'h3{font-size:var(--fs-18);margin-top:var(--sp-6);font-weight:var(--fw-medium)}',
  'h4{font-size:var(--fs-16);margin-top:var(--sp-5);font-weight:var(--fw-medium)}',
  '.table-wrap{overflow-x:auto;margin:var(--sp-2) 0 14px}',
  'blockquote{margin:var(--sp-2) 0;padding:6px var(--sp-3);border-left:4px solid var(--accent);background:var(--paper-3);color:var(--ink-2)}',
  'ol,ul{padding-left:22px}',
  '@media print{nav.toc{display:none}.layout{padding:0}}',
].join('\n')

// ---------------------------------------------------------------- 入口

export interface RenderHtmlOptions {
  /** HTML `<title>`（缺省取 markdown 首个 `# ` 标题） */
  title?: string
  /** 是否包含侧栏目录（默认 true） */
  toc?: boolean
}

export function renderReportHtml(
  input: string | ReviewDocument | EffectiveDocument,
  ctx: ReportContext = {},
  opts: RenderHtmlOptions = {},
): string {
  const md = typeof input === 'string' ? input : renderReport(input, ctx)
  const { html, toc } = markdownToHtml(md)
  let title = opts.title ?? ''
  if (!title) {
    const m = /^#\s+(.+)$/m.exec(md)
    title = m ? m[1].trim() : '图书审读报告'
  }
  const tocHtml = opts.toc === false || toc.length === 0
    ? ''
    : '<nav class="toc" aria-label="目录"><h2>目录</h2><ul>' +
      toc.map(t => `<li class="l${t.level}"><a href="#${escapeHtml(t.id)}">${escapeHtml(t.text)}</a></li>`).join('\n') +
      '</ul></nav>'

  const parts: string[] = []
  parts.push('<!DOCTYPE html>')
  parts.push('<html lang="zh-CN">')
  parts.push('<head>')
  parts.push('<meta charset="utf-8">')
  parts.push('<meta name="viewport" content="width=device-width, initial-scale=1">')
  parts.push(`<title>${escapeHtml(title)}</title>`)
  parts.push(`<style>\n${CSS}\n</style>`)
  parts.push('</head>')
  parts.push('<body>')
  parts.push('<div class="layout">')
  if (tocHtml) parts.push(tocHtml)
  parts.push('<main>')
  parts.push(html)
  parts.push('</main>')
  parts.push('</div>')
  parts.push('</body>')
  parts.push('</html>')
  return parts.join('\n') + '\n'
}

/** 目录条目（供测试 / 复用）：返回 markdown 里 h2/h3 的 id 与文本。 */
export function reportTableOfContents(markdown: string): TocEntry[] {
  return markdownToHtml(markdown).toc
}
