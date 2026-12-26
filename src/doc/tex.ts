/**
 * src/doc/tex.ts —— LaTeX (.tex) 理工专著解析 + .patch 导出（v2.0 Phase 3 / task-59）。
 *
 * 依据：v2.0 方案 §3.8.3（文内称 .tex 支持）：按 \chapter / \section / \subsection
 * 切三级 BookMap；数学环境（equation / align / \[...\] / $...$）只读保护；tabular、
 * \cite / \ref、% 注释均进结构。改稿动作导出为统一 diff 风格 .patch，确定性文本替换，
 * 绝不改数学环境结构（红线：fix 不替换公式块）。
 *
 * 本模块只依赖 node:* 内置模块 + src/util，遵循 Node 24 可擦除 TS 语法。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, relative, resolve } from 'node:path'
import { BrError } from '../util/errors.ts'
import { isReferenceHeading } from './assemble.ts'
import type { DocDiagnostics, DocParseResult, RawBlock } from './types.ts'

// ------------------------------------------------------------------ 公开类型

/** \cite / \ref 等引用出现（块级元数据，供引用审计）。 */
export interface TexCitation {
  kind: 'cite' | 'ref'
  key: string
}

/** 数学环境的种类（只读保护用）。 */
export type TexMathKind = 'equation' | 'align' | 'display' | 'inline'

/**
 * 额外可选字段：挂在 RawBlock 上（类型通过 TexBlock 交集暴露，不修改冻结的 RawBlock 接口）。
 *  - texKind: 块种类；texTag: 块标题；texMath: 数学环境种类（仅 math 块）；
 *  - texCitations: 块内 \cite / \ref 键；texSourceStart/End: 源文本字符偏移（半开区间）；
 *  - texProtected: 数学环境只读保护标记（与 excluded:'code' 同义，便于断言）；
 *  - texComment: % 注释块标记（注释不参与审读，但进结构以便定位）。
 */
export interface TexBlockMeta {
  texKind: 'preamble' | 'heading' | 'paragraph' | 'math' | 'table' | 'comment' | 'caption'
  texTag?: string
  texMath?: TexMathKind
  texCitations?: TexCitation[]
  texSourceStart?: number
  texSourceEnd?: number
  texProtected?: boolean
  texComment?: boolean
  /** BookMap 构建后回填的块 id（chNN.bNNN）；解析阶段为 undefined。 */
  blockId?: string
}

export type TexBlock = RawBlock & TexBlockMeta

/** 解析结果（DocParseResult 加 texBlocks 实测类型）。 */
export interface TexParseResult extends DocParseResult {
  texBlocks: TexBlock[]
  diagnostics: DocDiagnostics
}

/** 数学环境在 BookMap 中只读保护：excluded:'code' + texProtected:true，fix 系统不得替换。 */
export const TEX_MATH_EXCLUDED = 'code' as const

// ------------------------------------------------------------------ 词法工具

/** 转义美元符号 \$ 不参与数学匹配。 */
function isEscaped(src: string, pos: number): boolean {
  let n = 0
  for (let i = pos - 1; i >= 0 && src[i] === '\\'; i--) n++
  return n % 2 === 1
}

/** 找到 \begin{env}...\end{env} 的配对末端（支持同名嵌套，大小写不敏感）。 */
function findEnvEnd(src: string, bodyStart: number, env: string): number {
  const begin = new RegExp(`\\\\begin\\s*\\{\\s*${env}\\s*\\}`, 'gi')
  const end = new RegExp(`\\\\end\\s*\\{\\s*${env}\\s*\\}`, 'gi')
  begin.lastIndex = bodyStart
  end.lastIndex = bodyStart
  let depth = 1
  while (depth > 0) {
    const b = begin.exec(src)
    const e = end.exec(src)
    if (!e) return src.length // 未闭合 \begin：余下全文算环境（与 md 未闭合围栏同口径）
    if (b && b.index < e.index) {
      depth++
      begin.lastIndex = b.index + b[0].length
      end.lastIndex = e.index + e[0].length
    } else {
      depth--
      begin.lastIndex = e.index + e[0].length
      end.lastIndex = e.index + e[0].length
    }
  }
  return end.lastIndex
}

/** 找 % 注释的结尾（跳过 \%）；返回行尾位置。 */
function commentEnd(src: string, pos: number): number {
  let i = pos
  while (i < src.length && src[i] !== '\n') i++
  return i
}

/** 从文本抽 \cite{...} / \ref{...}（\cite[opt]{a,b} 按逗号拆键）。 */
export function extractCitations(text: string): TexCitation[] {
  const out: TexCitation[] = []
  const re = /\\(cite|ref)\s*(?:\[[^\]]*\])?\s*\{([^{}]*)\}/g
  let m: RegExpExecArray | null
  while ((m = re.exec(text)) !== null) {
    const kind = m[1]!.toLowerCase() === 'ref' ? 'ref' : 'cite'
    for (const key of m[2]!.split(',')) {
      const k = key.trim()
      if (k) out.push({ kind, key: k })
    }
  }
  return out
}

/** 标题文本：去除 \label{...} 与行尾空白，保留其余 LaTeX（书名号等）。 */
function headingText(raw: string): string {
  return raw.replace(/\\label\s*\{[^{}]*\}/g, '').trim()
}

// ------------------------------------------------------------------ 主解析器

/**
 * 解析 LaTeX 文本 → DocParseResult（texBlocks 为实测 TexBlock[]，blocks 为同数组）。
 * 纯函数、确定性：同输入两次调用逐字段相同。
 */
export function parseTexText(srcInput: string): TexParseResult {
  if (typeof srcInput !== 'string') throw new BrError('TEX_INVALID', 'tex 输入必须是文本')
  const src = srcInput.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const texBlocks: TexBlock[] = []

  const push = (b: TexBlock): void => {
    if (b.texSourceStart === undefined) b.texSourceStart = 0
    if (b.texSourceEnd === undefined) b.texSourceEnd = b.texSourceStart + b.text.length
    texBlocks.push(b)
  }

  // 正文区间：有 \begin{document} 时从其后开始（前置区 \documentclass/\usepackage/\title… 不成块），
  // 到 \end{document} 前结束（结束标记本身不成块）；无 \begin{document} → 扫全文。
  const docBegin = /\\begin\s*\{document\}/.exec(src)
  const docEndM = /\\end\s*\{document\}/.exec(src.slice(docBegin ? docBegin.index + docBegin[0].length : 0))
  const bodyStart = docBegin ? docBegin.index + docBegin[0].length : 0
  const bodyEnd = docEndM ? (docBegin ? docBegin.index + docBegin[0].length : 0) + docEndM.index : src.length

  // 线性扫描：识别 \begin{...} / \[ / $ / \chapter,\section,\subsection / % / tabular 行
  let i = bodyStart
  let paraStart = -1
  let refMode = false
  let seenChapter = false

  // 文档结构命令（\maketitle / \tableofcontents …）：不是正文，成段时整段跳过（仅首个 \chapter 前出现才整段判）。
  // 线性逐 token 判定（rev-docedit #1）：旧版 `^(?:\cmd\s*(?:\{[^{}]*\})?\s*)+$` 的嵌套量词
  // 在 `\noindent ` 重复 30 次时 27s / parseTexText >60s（指数回溯 ReDoS）。先粗筛（无花括号/反斜杠
  // 异常）再按空白切 token、逐 token 匹配固定命令白名单，严格 O(n)。
  const isDocCmdOnly = (text: string): boolean => {
    // 快速否定：必须全部由反斜杠命令 + 空白组成，且不含嵌套花括号
    if (!text.includes('\\')) return false
    const parts = text.split(/\s+/)
    if (parts.length === 0) return false
    for (const tk of parts) {
      if (!tk.startsWith('\\')) return false
      // 每个 token 形如 \cmd 或 \cmd{...}，花括号不得嵌套
      if (!/^\\[A-Za-z]+(?:\{[^{}]*\})?$/.test(tk)) return false
      if (!/^\\(?:maketitle|tableofcontents|listoffigures|listoftables|bigskip|medskip|smallskip|clearpage|newpage|pagebreak|vspace|hspace|centering|noindent)\b/.test(tk)) return false
    }
    return true
  }

  const flushParaFixed = (end: number): void => {
    if (paraStart < 0) return
    const start = paraStart
    const rawSlice = src.slice(start, end)
    const text = rawSlice.trim()
    paraStart = -1
    if (!text) return
    if (!seenChapter && isDocCmdOnly(text)) return
    const lead = rawSlice.indexOf(text)
    const citations = extractCitations(text)
    push({
      type: refMode ? 'reference' : 'paragraph',
      text,
      texKind: 'paragraph',
      texCitations: citations.length ? citations : undefined,
      texSourceStart: start + lead,
      texSourceEnd: start + lead + text.length,
    } as TexBlock)
  }

  while (i < bodyEnd) {
    const c = src[i]!

    // 1) % 注释 → comment 块（保留 % 原文，不参与审读）
    if (c === '%' && !isEscaped(src, i)) {
      flushParaFixed(i)
      const end = commentEnd(src, i)
      const text = src.slice(i, end).trim()
      push({ type: 'comment', text, texKind: 'comment', texComment: true, excluded: 'revision', texSourceStart: i, texSourceEnd: end } as TexBlock)
      i = end
      continue
    }

    // 2) \[ ... \] 显示数学
    if (c === '\\' && src[i + 1] === '[') {
      flushParaFixed(i)
      const start = i
      const close = src.indexOf('\\]', i + 2)
      const end = close >= 0 && close + 2 <= bodyEnd ? close + 2 : bodyEnd
      const text = src.slice(start, end)
      push({ type: 'paragraph', text, texKind: 'math', texMath: 'display', excluded: TEX_MATH_EXCLUDED, texProtected: true, texSourceStart: start, texSourceEnd: end } as TexBlock)
      i = end
      continue
    }

    // 3) \begin{env} ... \end{env}
    if (c === '\\' && /^\\begin\s*\{/i.test(src.slice(i, i + 12))) {
      const m = /^\\begin\s*\{([^{}]+)\}/.exec(src.slice(i))
      const env = m?.[1]?.trim().toLowerCase() ?? ''
      if (m) {
        // 文档级包装环境（\begin{document} / \begin{center} 等）：不做块级切分，只跳过标记本身，
        // 让文内正文/章节照常扫描（否则整篇会被吞成一个块）。
        const blockEnv =
          env === 'tabular' || env === 'tabularx' || env === 'longtable' || env === 'array' ||
          env === 'equation' || env === 'equation*' || env === 'align' || env === 'align*' ||
          env === 'gather' || env === 'gather*' || env === 'multline' || env === 'multline*' ||
          env === 'eqnarray' || env === 'eqnarray*' || env === 'displaymath' || env === 'math' ||
          env === 'figure' || env === 'figure*' || env === 'table' || env === 'table*' ||
          env === 'itemize' || env === 'enumerate' || env === 'description' ||
          env === 'theorem' || env === 'lemma' || env === 'proof' || env === 'abstract' || env === 'quote'
        if (!blockEnv) { i += m[0].length; continue }
        flushParaFixed(i)
        const start = i
        const bodyStart = i + m[0].length
        const end = Math.min(findEnvEnd(src, bodyStart, env), bodyEnd)
        const text = src.slice(start, end)
        if (env === 'tabular' || env === 'tabularx' || env === 'longtable' || env === 'array') {
          push({ type: 'table', text, texKind: 'table', texTag: env, texCitations: extractCitations(text).length ? extractCitations(text) : undefined, texSourceStart: start, texSourceEnd: end } as TexBlock)
        } else if (env === 'equation' || env === 'equation*' || env === 'align' || env === 'align*' || env === 'gather' || env === 'gather*' || env === 'multline' || env === 'multline*' || env === 'eqnarray' || env === 'eqnarray*' || env === 'displaymath' || env === 'math') {
          push({ type: 'paragraph', text, texKind: 'math', texMath: env.startsWith('align') ? 'align' : (env === 'math' ? 'inline' : 'equation'), texTag: env, excluded: TEX_MATH_EXCLUDED, texProtected: true, texSourceStart: start, texSourceEnd: end } as TexBlock)
        } else if (env === 'figure' || env === 'figure*' || env === 'table' || env === 'table*') {
          push({ type: 'paragraph', text, texKind: 'paragraph', texTag: env, texCitations: extractCitations(text).length ? extractCitations(text) : undefined, texSourceStart: start, texSourceEnd: end } as TexBlock)
        } else {
          // 列表 / 定理 / 证明 等正文环境：正文块，不保护（结构仍记录）
          push({ type: 'paragraph', text, texKind: 'paragraph', texTag: env, texCitations: extractCitations(text).length ? extractCitations(text) : undefined, texSourceStart: start, texSourceEnd: end } as TexBlock)
        }
        i = end
        continue
      }
    }

    // 4) $...$ 行内数学（转义 \$ 跳过）
    if (c === '$' && !isEscaped(src, i)) {
      const close = src.indexOf('$', i + 1)
      if (close > i + 1 && close < bodyEnd && !isEscaped(src, close)) {
        flushParaFixed(i)
        const end = close + 1
        const text = src.slice(i, end)
        push({ type: 'paragraph', text, texKind: 'math', texMath: 'inline', excluded: TEX_MATH_EXCLUDED, texProtected: true, texSourceStart: i, texSourceEnd: end } as TexBlock)
        i = end
        continue
      }
    }

    // 5) \chapter / \section / \subsection（\paragraph / \subparagraph 不切三级，归正文标题块）
    if (c === '\\') {
      const hm = /^\\(chapter|section|subsection)\s*\{/.exec(src.slice(i, i + 24))
      if (hm) {
        flushParaFixed(i)
        const cmd = hm[1]!
        const braceStart = i + hm[0].length - 1
        let depth = 0
        let j = braceStart
        for (; j < src.length; j++) {
          if (src[j] === '{' && !isEscaped(src, j)) depth++
          else if (src[j] === '}' && !isEscaped(src, j)) { depth--; if (depth === 0) { j++; break } }
        }
        const inner = src.slice(braceStart + 1, j - 1)
        const title = headingText(inner)
        const end = j
        if (title) {
          const level = cmd === 'chapter' ? 1 : cmd === 'section' ? 2 : 3
          // 块级锚点指向「标题文本本身」：texSourceStart/End 精确覆盖 title 原文（slice === text）
          const innerStart = braceStart + 1
          const lead = inner.indexOf(title)
          const ts = innerStart + (lead >= 0 ? lead : 0)
          push({ type: 'heading', headingLevel: level, text: title, texKind: 'heading', texTag: cmd, texSourceStart: ts, texSourceEnd: ts + title.length } as TexBlock)
          if (cmd === 'chapter') { refMode = isReferenceHeading(title); seenChapter = true }
        }
        i = end
        continue
      }
    }

    // 6) 前置区（\documentclass / \usepackage / \newcommand / \title / \author）：
    //    首个 \chapter 之前的控制序列不算正文；整合成 preamble 块（若非空）。
    //    这里不做特殊合并——前置控制序列按普通段落进块，但以 \ 开头的行不触发词法数学。

    // 7) 空白分隔段落：空行 flush；其它累积
    if (c === '\n' && src[i - 1] === '\n') {
      flushParaFixed(i - 1)
      i++
      continue
    }
    if (paraStart < 0) paraStart = i
    i++
  }
  flushParaFixed(bodyEnd)

  // 计算诊断：页数用 \newpage / \clearpage 数量 + 1；字体损坏看 U+FFFD
  const pageBreaks = (src.match(/\\(?:newpage|clearpage)/g) ?? []).length
  const notes: string[] = []
  if (texBlocks.some(b => b.texKind === 'math')) notes.push('数学环境已只读保护（excluded=code / texProtected）：fix 系统不得替换')
  if (texBlocks.some(b => b.texProtected && /(equation|align|gather)/.test(b.texTag ?? ''))) {
    notes.push('equation/align 等数学环境按 OMML 隔离口径跳过审读替换')
  }

  const result: TexParseResult = {
    blocks: texBlocks,
    texBlocks,
    diagnostics: {
      pages: pageBreaks + 1,
      scannedPages: 0,
      fontDamage: src.includes('\uFFFD'),
      notes,
    },
  }
  return result
}

/** 校验输入为字符串后解析。 */
export function parseTexTextOrThrow(src: string): TexParseResult {
  if (typeof src !== 'string') throw new BrError('TEX_INVALID', 'tex 输入必须是文本')
  return parseTexText(src)
}

/** 从文件读 .tex 并解析（返回源文件字节 sha256 供 BookMap 用）。 */
export function parseTexFile(path: string): { result: TexParseResult; sourceSha256: string; text: string } {
  let buf: Buffer
  try {
    buf = readFileSync(path)
  } catch (e) {
    throw new BrError('DOC_NOT_FOUND', `无法读取 tex 文件：${path}`, e)
  }
  const text = buf.toString('utf8')
  return {
    result: parseTexText(text),
    sourceSha256: createHash('sha256').update(buf).digest('hex'),
    text,
  }
}

// ================================================================== .patch 导出

/** 一行改稿记录（actions.jsonl 的 edit 动作子集；也接受手工构造的轻量格式）。 */
export interface TexEditAction {
  action?: string
  commentId?: string
  before?: { blockId: string; charStart: number; charEnd: number; text: string } | null
  after?: { blockId: string; charStart: number; charEnd: number; text: string } | null
  /** 可选：直接在源文本中定位的锚（old→new）；用于无 blockId 的轻量格式。 */
  oldText?: string
  newText?: string
}

export interface TexPatchOptions {
  /** 源 .tex 文本（用于把 blockId + 偏移解析为原文锚点；不传则要求每行动作带 oldText/newText）。 */
  sourceText?: string
  /** BookMap（由 buildBookmap 产出；用于 blockId → 源偏移反查）。 */
  bookmap?: {
    blocks: {
      blockId: string
      text: string
      type: string
      excluded?: string
      bookStart?: number
      bookEnd?: number
    }[]
  }
  /** 解析结果（texBlocks 的 texSourceStart/End 是块级源偏移，优先于 bookmap 的拼接偏移）。 */
  parsed?: TexParseResult
  /** patch 文件名（写入 --- / +++ 头，默认 'manuscript.tex'）。 */
  fileName?: string
}

export interface TexPatchResult {
  /** 统一 diff 风格 .patch 文本（可直接写文件）。 */
  patch: string
  /** 实际写入的替换（按顺序，供 applyTexPatch 确定性应用）。 */
  hunks: { start: number; end: number; before: string; after: string; commentId?: string }[]
  /** 被拒绝的动作（数学环境只读保护 / 定位失败 / 偏移不一致）。 */
  rejected: { index: number; reason: string; commentId?: string }[]
}

/** 判定块是否为数学保护块（按 texProtected 或 excluded:'code'）。 */
function isProtectedBlock(b: TexBlock | { excluded?: string; texProtected?: boolean }): boolean {
  return b.texProtected === true || b.excluded === TEX_MATH_EXCLUDED
}

/**
 * 把块内 (charStart,charEnd) 转成源文本偏移。
 * 优先用 parsed.texBlocks 的 texSourceStart（源偏移，含 LaTeX 语法原文）；
 * 其次用 bookmap 的 bookStart（拼接偏移，仅定位参考， tex 源含语法字符故不直接套用）。
 */
function resolveBlockOffsets(
  b: { blockId: string; charStart: number; charEnd: number; text: string },
  opts: TexPatchOptions,
): { start: number; end: number; sourceSlice: string; protected: boolean } | null {
  const tb = opts.parsed?.texBlocks.find(x => x.blockId === b.blockId)
  if (tb) {
    const s = tb.texSourceStart ?? 0
    // 块 text 是 heading 标题 / 段落 trim 后的文本；源偏移需找到 text 在源块中的实际起点。
    const rel = tb.text.indexOf(b.text)
    if (rel < 0) {
      // text 不一致（例如 bookmap 用的是标题去 \label 后的文本）→ 退回整块替换
      return { start: s, end: tb.texSourceEnd ?? s + tb.text.length, sourceSlice: tb.text, protected: isProtectedBlock(tb) }
    }
    const start = s + rel
    const end = start + b.text.length
    return { start, end, sourceSlice: b.text, protected: isProtectedBlock(tb) }
  }
  // 轻量格式：直接用 oldText 在源文本中定位（调用方在 exportTexPatch 里处理）
  return null
}

/**
 * 把 actions.jsonl（或兼容的 edit 动作数组）导出为统一 diff 风格 .patch。
 *
 * 规则：
 *  - 只有 `edit` 动作（含 before/after）产生替换；adopt/dismiss/seen 等跳过。
 *  - 数学保护块（texProtected / excluded:'code'）上的动作一律拒绝，reason='math-protected'。
 *  - 块内偏移超界 / 源文本与 before.text 不一致 → 拒绝，不静默改错位置（确定性）。
 *  - 生成 `@@ -a,b +c,d @@` 风格的 hunk；应用时按 start 从大到小替换（避免偏移漂移）。
 */
export function exportTexPatch(actions: TexEditAction[], opts: TexPatchOptions = {}): TexPatchResult {
  const fileName = opts.fileName ?? 'manuscript.tex'
  const sourceText = opts.sourceText ?? ''
  const hunks: TexPatchResult['hunks'] = []
  const rejected: TexPatchResult['rejected'] = []

  actions.forEach((a, index) => {
    if (a.action && a.action !== 'edit') return // 非 edit 动作不产生文本替换
    const commentId = a.commentId
    const before = a.before
    const after = a.after

    let start: number
    let end: number
    let oldText: string
    let newText: string

    if (before && after) {
      const located = before.blockId ? resolveBlockOffsets(before, opts) : null
      if (!located) {
        rejected.push({ index, reason: 'block-not-found', commentId })
        return
      }
      if (located.protected) {
        rejected.push({ index, reason: 'math-protected', commentId })
        return
      }
      if (before.charStart < 0 || before.charEnd > before.text.length || before.charStart > before.charEnd) {
        rejected.push({ index, reason: 'offset-out-of-range', commentId })
        return
      }
      start = located.start + before.charStart
      end = located.start + before.charEnd
      oldText = sourceText.slice(start, end)
      if (oldText !== before.text.slice(before.charStart, before.charEnd)) {
        rejected.push({ index, reason: 'source-mismatch', commentId })
        return
      }
      newText = after.text.slice(after.charStart, after.charEnd)
      if (after.blockId !== before.blockId) {
        rejected.push({ index, reason: 'cross-block-edit', commentId })
        return
      }
    } else if (typeof a.oldText === 'string' && typeof a.newText === 'string') {
      // 轻量格式：要求源文本中 oldText 唯一出现（确定性定位；多处命中视为定位失败）
      const first = sourceText.indexOf(a.oldText)
      const second = first >= 0 ? sourceText.indexOf(a.oldText, first + 1) : -1
      if (first < 0 || second >= 0) {
        rejected.push({ index, reason: first < 0 ? 'source-mismatch' : 'ambiguous-anchor', commentId })
        return
      }
      start = first
      end = first + a.oldText.length
      oldText = a.oldText
      newText = a.newText
      // 轻量格式也要防数学区：检查命中点是否落在任何数学块内
      const mathBlock = opts.parsed?.texBlocks.find(b => isProtectedBlock(b) && start >= (b.texSourceStart ?? 0) && start < (b.texSourceEnd ?? 0))
      if (mathBlock) {
        rejected.push({ index, reason: 'math-protected', commentId })
        return
      }
    } else {
      rejected.push({ index, reason: 'no-edit-side', commentId })
      return
    }

    // 拒绝空替换（无意义）；拒绝把数学语法写进 after（新文本不得含 \begin{equation} 等）
    if (oldText === newText) {
      rejected.push({ index, reason: 'no-op', commentId })
      return
    }
    if (/\\(?:begin|end)\s*\{(?:equation|align|gather|multline|eqnarray|math|displaymath)/i.test(newText)) {
      rejected.push({ index, reason: 'math-syntax-in-after', commentId })
      return
    }
    hunks.push({ start, end, before: oldText, after: newText, commentId })
  })

  // 检查 hunk 之间是否重叠（重叠 → 全部拒绝，避免应用顺序歧义）
  const sorted = [...hunks].sort((a, b) => a.start - b.start)
  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i]!.start < sorted[i - 1]!.end) {
      rejected.push({ index: i, reason: 'overlapping-hunks' })
      // 保守：有重叠就不导出任何 hunk
      return { patch: '', hunks: [], rejected }
    }
  }

  const patch = renderTexPatch(sorted, fileName, sourceText)
  return { patch, hunks: sorted, rejected }
}

/**
 * M-11：安全展开本地 `\input{...}` / `\include{...}`（仅限 baseDir 内部，防路径穿越、防循环引用、最大深度 8）。
 * 未找到目标文件时保留原指令并记录在 warnings。
 */
export function expandTexIncludes(
  sourceText: string,
  baseDir: string,
  opts: { maxDepth?: number } = {},
): { text: string; includedFiles: string[]; warnings: string[] } {
  const root = resolve(baseDir)
  const maxDepth = opts.maxDepth ?? 8
  const includedFiles: string[] = []
  const warnings: string[] = []

  const walk = (src: string, curDir: string, stack: Set<string>, depth: number): string => {
    if (depth > maxDepth) {
      warnings.push(`\\input/\\include 嵌套深度超过 ${maxDepth}，已停止展开`)
      return src
    }
    return src.replace(/(^|\n)([ \t]*)\\(input|include)\s*\{([^}\n]+)\}/g, (full, nl, indent, cmd, rawTarget) => {
      const target = String(rawTarget).trim()
      if (!target || target.includes('..')) {
        warnings.push(`跳过不安全的 \\${cmd}{${target}}`)
        return full
      }
      const candidates = target.endsWith('.tex')
        ? [resolve(curDir, target)]
        : [resolve(curDir, `${target}.tex`), resolve(curDir, target)]
      const hit = candidates.find((p) => {
        const rel = relative(root, p)
        return rel !== '' && !rel.startsWith('..') && existsSync(p)
      })
      if (!hit) {
        warnings.push(`未找到 \\${cmd}{${target}} 对应的本地文件`)
        return full
      }
      if (stack.has(hit)) {
        warnings.push(`检测到循环引用 \\${cmd}{${target}}，已跳过`)
        return full
      }
      const nextStack = new Set(stack)
      nextStack.add(hit)
      includedFiles.push(relative(root, hit))
      const body = readFileSync(hit, 'utf8')
      const expanded = walk(body, dirname(hit), nextStack, depth + 1)
      return `${nl}${indent}% [expanded \\${cmd}{${target}}]\n${expanded}`
    })
  }

  return { text: walk(sourceText, root, new Set(), 0), includedFiles, warnings }
}

/** 生成标准整行 unified diff patch（M-11 + P0 #3：扩展到完整行边界并合并同行改动，兼容 git apply / patch）。 */
function renderTexPatch(hunks: TexPatchResult['hunks'], fileName: string, sourceText?: string): string {
  if (hunks.length === 0) return ''
  const lines: string[] = [`--- a/${fileName}`, `+++ b/${fileName}`]
  if (typeof sourceText !== 'string') {
    let lineDelta = 0
    for (const h of hunks) {
      const oldLines = h.before.split('\n')
      const newLines = h.after.split('\n')
      const oldStart = h.start + 1
      const newStart = Math.max(1, oldStart + lineDelta)
      lines.push(`@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`)
      for (const l of oldLines) lines.push(`-${l}`)
      for (const l of newLines) lines.push(`+${l}`)
      lineDelta += newLines.length - oldLines.length
    }
    return lines.join('\n') + '\n'
  }
  // 将每个字符级 hunk 扩展到完整行边界，并合并重叠/同行 hunk
  const lineStartOf = (pos: number): number => {
    const idx = sourceText.lastIndexOf('\n', Math.max(0, pos - 1))
    return idx < 0 ? 0 : idx + 1
  }
  const lineEndOf = (pos: number): number => {
    const idx = sourceText.indexOf('\n', pos)
    return idx < 0 ? sourceText.length : idx
  }
  const groups: { spanStart: number; spanEnd: number; items: TexPatchResult['hunks'] }[] = []
  for (const h of hunks) {
    const ls = lineStartOf(h.start)
    const le = lineEndOf(h.end)
    const last = groups[groups.length - 1]
    if (last && ls <= last.spanEnd) {
      last.spanEnd = Math.max(last.spanEnd, le)
      last.items.push(h)
    } else {
      groups.push({ spanStart: ls, spanEnd: le, items: [h] })
    }
  }
  let lineDelta = 0
  for (const g of groups) {
    const oldChunk = sourceText.slice(g.spanStart, g.spanEnd)
    let newChunk = oldChunk
    for (const h of [...g.items].sort((a, b) => b.start - a.start)) {
      const relS = h.start - g.spanStart
      const relE = h.end - g.spanStart
      newChunk = newChunk.slice(0, relS) + h.after + newChunk.slice(relE)
    }
    const oldLines = oldChunk.split('\n')
    const newLines = newChunk.split('\n')
    const oldStart = sourceText.slice(0, g.spanStart).split('\n').length
    const newStart = Math.max(1, oldStart + lineDelta)
    lines.push(`@@ -${oldStart},${oldLines.length} +${newStart},${newLines.length} @@`)
    for (const l of oldLines) lines.push(`-${l}`)
    for (const l of newLines) lines.push(`+${l}`)
    lineDelta += newLines.length - oldLines.length
  }
  return lines.join('\n') + '\n'
}

/**
 * 把 exportTexPatch 产出的 hunks 确定性应用到源文本（从后往前替换，避免偏移漂移）。
 * 不使用外部 diff 工具；仅做精确文本替换，返回的应用结果可再用 parseTexText 解析验证可编译性。
 */
export function applyTexPatch(sourceText: string, hunks: TexPatchResult['hunks']): string {
  let out = sourceText
  for (const h of [...hunks].sort((a, b) => b.start - a.start)) {
    if (out.slice(h.start, h.start + h.before.length) !== h.before) {
      throw new BrError('TEX_PATCH_CONFLICT', `patch 锚点与源文本不一致：offset ${h.start}`)
    }
    out = out.slice(0, h.start) + h.after + out.slice(h.start + h.before.length)
  }
  return out
}

/**
 * 可编译性确定性断言（不调用 pdflatex，避免外部依赖）：
 *  - \begin / \end 数量按环境名配对一致；
 *  - $...$ 与 \[...\] 成对出现；
 *  - 每个 \begin{env} 都有对应 \end{env}。
 * 通过返回 true，否则返回第一个错误描述。
 */
export function checkTexCompilable(text: string): { ok: boolean; reason?: string } {
  const beginRe = /\\begin\s*\{([^{}]+)\}/g
  const endRe = /\\end\s*\{([^{}]+)\}/g
  const count = (re: RegExp): Map<string, number> => {
    const m = new Map<string, number>()
    let x: RegExpExecArray | null
    while ((x = re.exec(text)) !== null) {
      const k = x[1]!.trim()
      m.set(k, (m.get(k) ?? 0) + 1)
    }
    return m
  }
  const begins = count(beginRe)
  const ends = count(endRe)
  for (const [k, n] of begins) {
    if ((ends.get(k) ?? 0) !== n) return { ok: false, reason: `环境 ${k} 的 \\begin (${n}) 与 \\end (${ends.get(k) ?? 0}) 不配对` }
  }
  for (const [k, n] of ends) if (!begins.has(k)) return { ok: false, reason: `环境 ${k} 有多余的 \\end` }
  // \[ 与 \] 计数
  const opens = (text.match(/\\\[/g) ?? []).length
  const closes = (text.match(/\\\]/g) ?? []).length
  if (opens !== closes) return { ok: false, reason: `\\[ (${opens}) 与 \\] (${closes}) 不配对` }
  // 非转义 $ 数量须为偶数（行内数学成对）
  let dollars = 0
  for (let i = 0; i < text.length; i++) if (text[i] === '$' && !isEscaped(text, i)) dollars++
  if (dollars % 2 !== 0) return { ok: false, reason: `行内数学 $ 数量为奇数 (${dollars})` }
  return { ok: true }
}

/** 写 .patch 文件的便利入口（不覆盖已有文件：存在则抛 BrError）。 */
export function writeTexPatch(path: string, patch: string): void {
  if (existsSync(path)) throw new BrError('TEX_PATCH_EXISTS', `目标 .patch 文件已存在，拒绝覆盖：${path}`)
  writeFileSync(path, patch, 'utf8')
}
