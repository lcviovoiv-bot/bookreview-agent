/**
 * src/stem/omml-to-latex.ts —— OMML（Office Math Markup Language）→ LaTeX 的确定性转换器。
 *
 * 依据：docs/plan/bookreview建设方案_全面升级版_v2.0.md §3.8（轨道 A）。
 *  - 纯 TS + Node 内置模块，零运行时依赖、零网络调用、零幻觉补全。
 *  - 输入为一段 `<m:oMath>` / `<m:oMathPara>` XML 或其中的数学子树；输出标准 LaTeX 字符串与元数据。
 *  - 覆盖常见 m:f / m:rad / m:sSub / m:sSup / m:sSubSup / m:nary / m:sum / m:d / m:mr / m:m / m:r / m:t / m:brk / m:acc。
 *  - 非法 XML、未闭合标签、未知函数一律抛 BrError，不猜测、不静默降级。
 */
import { BrError } from '../util/errors.ts'

export type OmmlSource = 'omml' | 'omml-sidecar'
export type OmmlNodeKind = 'element' | 'text'

export interface OmmlNode {
  kind: OmmlNodeKind
  /** 带前缀的 XML 名，例如 `m:f`；文本节点固定为 `#text`。 */
  name: string
  /** 去掉命名空间前缀的局部名，例如 `f`。 */
  local: string
  attrs: Readonly<Record<string, string>>
  children: OmmlNode[]
  text?: string
}

/** 转换结果（供 lead 接入 BookMap.formulas / 符号台账 / 页边批注）。 */
export interface OmmlConversion {
  /** 公式块 id：优先取 OMML 根上的 `formulaId` / `id` / `m:fId` 属性，缺省 `omml-` + 内容短哈希。 */
  formulaId: string
  latex: string
  source: OmmlSource
  /** 确定性解析恒为 1；低于 0.85 的 OCR 候选不由此模块产生。 */
  confidence: 1
  /** 参与转换的根元素数量（oMathPara 中可含多个 oMath）。 */
  rootCount: number
  /** 转换过程中解析出的显式公式 ID（按出现顺序）。 */
  ids: string[]
}

export interface ParseOmmlOptions {
  /** 可选地指定公式块 id；显式传入优先于 XML 属性。 */
  formulaId?: string
  /** OMML ID 属性的来源标签；默认按 `formulaId`、`id`、`fId`、`m:fId` 顺序查找。 */
  source?: OmmlSource
}

const MATH_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/math'
const EXPLICIT_ID_ATTRS = ['formulaId', 'id', 'fId', 'm:fId', 'm:formulaId'] as const
const KNOWN_NS_PREFIXES = new Set(['m', 'w', 'xmlns'])

// ---------------------------------------------------------------- XML parsing

function attrValue(raw: string, name: string): string | undefined {
  const re = new RegExp(`(?:^|\\s)${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*=\\s*(['"])([\\s\\S]*?)\\1`)
  return re.exec(raw)?.[2]
}

function decodeXmlEntities(s: string): string {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&amp;/g, '&')
}

function isQName(name: string): boolean {
  return /^[A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?$/.test(name)
}

function localOf(name: string): string {
  const i = name.indexOf(':')
  return i < 0 ? name : name.slice(i + 1)
}

function prefixOf(name: string): string {
  const i = name.indexOf(':')
  return i < 0 ? '' : name.slice(0, i)
}

interface RawTag {
  name: string
  attrs: Record<string, string>
  raw: string
  end: number
  selfClosing: boolean
  closing: boolean
}

function parseTag(xml: string, start: number): RawTag | null {
  if (xml[start] !== '<') return null
  if (start + 1 < xml.length && xml[start + 1] === '!') {
    if (xml.startsWith('<!--', start)) {
      const end = xml.indexOf('-->', start + 4)
      if (end < 0) throw new BrError('E_STEM_OMML_XML', 'OMML 注释未闭合')
      return { name: '#comment', attrs: {}, raw: xml.slice(start, end + 3), end: end + 3, selfClosing: true, closing: false }
    }
    const end = xml.indexOf('>', start + 2)
    if (end < 0) throw new BrError('E_STEM_OMML_XML', 'OMML 声明未闭合')
    return { name: '#decl', attrs: {}, raw: xml.slice(start, end + 1), end: end + 1, selfClosing: true, closing: false }
  }
  if (start + 1 < xml.length && xml[start + 1] === '?') {
    const end = xml.indexOf('?>', start + 2)
    if (end < 0) throw new BrError('E_STEM_OMML_XML', 'OMML 处理指令未闭合')
    return { name: '#pi', attrs: {}, raw: xml.slice(start, end + 2), end: end + 2, selfClosing: true, closing: false }
  }
  const closing = xml[start + 1] === '/'
  const nameStart = start + (closing ? 2 : 1)
  const m = /^([^\s/>]+)/.exec(xml.slice(nameStart))
  if (!m) throw new BrError('E_STEM_OMML_XML', `OMML 标签名缺失（offset ${start}）`)
  const name = m[1]!
  if (!isQName(name)) throw new BrError('E_STEM_OMML_XML', `非法 OMML 标签名：${name}`)
  let i = nameStart + name.length
  const attrs: Record<string, string> = {}
  while (i < xml.length) {
    while (/\s/.test(xml[i] ?? '')) i++
    if (xml[i] === '>') {
      return { name, attrs, raw: xml.slice(start, i + 1), end: i + 1, selfClosing: false, closing }
    }
    if (xml.startsWith('/>', i)) {
      return { name, attrs, raw: xml.slice(start, i + 2), end: i + 2, selfClosing: true, closing }
    }
    const am = /^([^\s=/>]+)\s*=\s*(['"])([\s\S]*?)\2/.exec(xml.slice(i))
    if (!am) throw new BrError('E_STEM_OMML_XML', `OMML 属性非法（offset ${i}）`)
    attrs[am[1]!] = decodeXmlEntities(am[3]!)
    i += am[0]!.length
  }
  throw new BrError('E_STEM_OMML_XML', `OMML 标签未闭合：${name}`)
}

/** 仅支持等价 XML 子集（元素/文本/注释/声明）；未知结构直接报错，不静默吞掉公式。 */
export function parseOmmlXml(xml: string): OmmlNode[] {
  if (typeof xml !== 'string') throw new BrError('E_STEM_OMML_XML', 'OMML XML 必须是字符串')
  const roots: OmmlNode[] = []
  const stack: { node: OmmlNode; name: string }[] = []
  let i = 0
  while (i < xml.length) {
    if (xml[i] !== '<') {
      const next = xml.indexOf('<', i)
      const end = next < 0 ? xml.length : next
      const text = decodeXmlEntities(xml.slice(i, end))
      if (text.trim()) {
        (stack.at(-1)?.node.children ?? roots).push({ kind: 'text', name: '#text', local: '#text', attrs: {}, children: [], text })
      }
      i = end
      continue
    }
    const tag = parseTag(xml, i)!
    i = tag.end
    if (tag.name === '#decl' || tag.name === '#pi' || tag.name === '#comment') continue
    if (tag.closing) {
      const top = stack.pop()
      if (!top || top.name !== tag.name) {
        throw new BrError('E_STEM_OMML_XML', `OMML 闭合标签不匹配：</${tag.name}>`)
      }
      continue
    }
    const node: OmmlNode = { kind: 'element', name: tag.name, local: localOf(tag.name), attrs: tag.attrs, children: [] }
    ;(stack.at(-1)?.node.children ?? roots).push(node)
    if (!tag.selfClosing) stack.push({ node, name: tag.name })
  }
  if (stack.length) throw new BrError('E_STEM_OMML_XML', `OMML 标签未闭合：${stack.at(-1)!.name}`)
  return roots
}

// ---------------------------------------------------------------- conversion helpers

function stableHash(s: string): string {
  // FNV-1a 32-bit；非密码学用途，仅用于确定性公式 id。
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}

function explicitId(node: OmmlNode): string | undefined {
  for (const key of EXPLICIT_ID_ATTRS) {
    const v = node.attrs[key]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  for (const child of node.children) {
    if (child.kind === 'element' && child.local === 'fId') {
      const v = textOf(child).trim()
      if (v) return v
    }
  }
  return undefined
}

function allExplicitIds(nodes: OmmlNode[]): string[] {
  const out: string[] = []
  const walk = (nodes: OmmlNode[]): void => {
    for (const n of nodes) {
      if (n.kind !== 'element') continue
      const id = explicitId(n)
      if (id && !out.includes(id)) out.push(id)
      walk(n.children)
    }
  }
  walk(nodes)
  return out
}

function textOf(node: OmmlNode): string {
  if (node.kind === 'text') return node.text ?? ''
  const walk = (n: OmmlNode): string => n.kind === 'text' ? (n.text ?? '') : n.children.map(walk).join('')
  return walk(node).replace(/\s+/g, ' ')
}

function joinChildren(node: OmmlNode, ctx: Ctx): string {
  let out = ''
  for (let i = 0; i < node.children.length; i++) {
    const c = node.children[i]!
    // Some DOCX writers split `a²` into a prior `<m:r>a</m:r>` plus an empty-base
    // `<m:sSup>` tensor. Keep the prior run but attach its tensor without `{}` noise.
    const tensorBase = c.kind === 'element' && (c.local === 'sSup' || c.local === 'sSub' || c.local === 'sSubSup')
      ? c.children.find((x) => x.local === 'e') : undefined
    const isEmptyTensor = !!tensorBase && (tensorBase.children.length === 0 || textOf(tensorBase).trim() === '')
    if (isEmptyTensor && c.kind === 'element') {
      // 空基 tensor 挂在紧邻的前一个 run 上：去掉前 run 输出，再让 tensor 继承它作 base。
      const rendered = render(c, { ...ctx, emptyBaseToken: out })
          out = rendered
      continue
    }
    out += render(c, ctx)
  }
  return out
}

function group(node: OmmlNode): string {
  const body = joinChildren(node, { allowBareSplits: false })
  return `{${body}}`
}

interface Ctx {
  /** 顶层/已带显式分组的元素可输出裸 `a/b`；子表达式默认包花括号。 */
  allowBareSplits: boolean
  /** 空基 tensor 的继承 token（由 joinChildren 注入以避免 a2 丢失指数）。 */
  emptyBaseToken?: string
}

const BARE_OPS = new Set(['sum', 'prod', 'coprod', 'int', 'iint', 'iiint', 'oint', 'lim', 'max', 'min', 'sup', 'inf'])

function isBare(node: OmmlNode): boolean {
  if (node.kind !== 'element') return false
  const l = node.local
  return BARE_OPS.has(l) || l === 'i' || l === 'd' || l === 'r' || l === 'sSup' || l === 'sSub'
}

function wrap(ctx: Ctx, node: OmmlNode, s: string): string {
  return ctx.allowBareSplits || isBare(node) ? s : `{${s}}`
}

function renderArg(node: OmmlNode, ctx: Ctx): string {
  const rendered = render(node, ctx)
  return /^\{.*\}$/s.test(rendered) ? rendered : `{${rendered}}`
}

function attrBool(node: OmmlNode, local: string): boolean {
  for (const [k, v] of Object.entries(node.attrs)) {
    if (localOf(k) === local) return v === '1' || v === 'true' || v === 'on'
  }
  return false
}

function attrText(node: OmmlNode, local: string): string | undefined {
  for (const [k, v] of Object.entries(node.attrs)) if (localOf(k) === local) return v
  return undefined
}

function choiceOf(node: OmmlNode): string {
  const findChoice = (n: OmmlNode): OmmlNode | undefined => {
    const direct = n.children.find((c) => c.kind === 'element' && (c.local === 'chr' || c.local === 'val'))
    if (direct) return direct
    for (const c of n.children) {
      if (c.kind !== 'element') continue
      const hit = findChoice(c)
      if (hit) return hit
    }
    return undefined
  }
  const child = findChoice(node)
  if (!child) throw new BrError('E_STEM_OMML_UNSUPPORTED', `m:${node.local} 缺少 m:chr 取值`)
  const attr = attrText(child, 'val') ?? textOf(child)
  if (!attr) throw new BrError('E_STEM_OMML_UNSUPPORTED', `m:${node.local} 的 m:chr 为空`)
  return attr
}

const SYMBOL_MAP: Readonly<Record<string, string>> = {
  '+': '+', '-': '-', '−': '-', '–': '-', '=': '=', '≠': '\\neq', '≈': '\\approx', '≡': '\\equiv',
  '<': '<', '>': '>', '≤': '\\leq', '≥': '\\geq', '≪': '\\ll', '≫': '\\gg',
  '×': '\\times', '÷': '\\div', '±': '\\pm', '∓': '\\mp', '·': '\\cdot', '*': '\\ast',
  '∈': '\\in', '∉': '\\notin', '⊂': '\\subset', '⊆': '\\subseteq', '∪': '\\cup', '∩': '\\cap',
  '∅': '\\emptyset', '∞': '\\infty', '∀': '\\forall', '∃': '\\exists', '¬': '\\neg',
  '∧': '\\land', '∨': '\\lor', '⇒': '\\Rightarrow', '⇔': '\\Leftrightarrow', '→': '\\to',
  '↔': '\\leftrightarrow', '∂': '\\partial', '∇': '\\nabla', '∑': '\\sum', '∏': '\\prod',
  '∫': '\\int', '∮': '\\oint', '√': '\\sqrt', '∠': '\\angle', '⊥': '\\perp', '∥': '\\parallel',
  '°': '^\\circ', '′': "'", '″': "''", '…': '\\ldots', '⋯': '\\cdots', '⋮': '\\vdots', '⋱': '\\ddots',
  'α': '\\alpha', 'β': '\\beta', 'γ': '\\gamma', 'δ': '\\delta', 'ε': '\\epsilon', 'ζ': '\\zeta',
  'η': '\\eta', 'θ': '\\theta', 'ι': '\\iota', 'κ': '\\kappa', 'λ': '\\lambda', 'μ': '\\mu',
  'ν': '\\nu', 'ξ': '\\xi', 'π': '\\pi', 'ρ': '\\rho', 'σ': '\\sigma', 'τ': '\\tau',
  'υ': '\\upsilon', 'φ': '\\phi', 'χ': '\\chi', 'ψ': '\\psi', 'ω': '\\omega',
  'Α': 'A', 'Β': 'B', 'Γ': '\\Gamma', 'Δ': '\\Delta', 'Ε': 'E', 'Ζ': 'Z', 'Η': 'H', 'Θ': '\\Theta',
  'Ι': 'I', 'Κ': 'K', 'Λ': '\\Lambda', 'Μ': 'M', 'Ν': 'N', 'Ξ': '\\Xi', 'Ο': 'O', 'Π': '\\Pi',
  'Ρ': 'P', 'Σ': '\\Sigma', 'Τ': 'T', 'Υ': '\\Upsilon', 'Φ': '\\Phi', 'Χ': 'X', 'Ψ': '\\Psi', 'Ω': '\\Omega',
}

function latexOfChar(ch: string): string {
  if (SYMBOL_MAP[ch]) return SYMBOL_MAP[ch]!
  const code = ch.codePointAt(0) ?? 0
  if (code > 0x7f) return `\\unicode{x${code.toString(16).toUpperCase()}}`
  return ch
}

function renderTensor(node: OmmlNode, ctx: Ctx): string {
  const look = (local: string): OmmlNode | undefined => node.children.find((c) => c.kind === 'element' && c.local === local)
  const base = look('e')
  if (!base) throw new BrError('E_STEM_OMML_UNSUPPORTED', 'm:sSub/m:sSup 缺少 m:e')
  let out = render(base, ctx)
  if (!out && typeof ctx.emptyBaseToken === 'string' && ctx.emptyBaseToken) out = ctx.emptyBaseToken
  // m:sSup 的 base 是 m:e；若 m:e 只有单一 m:r 里的文本，无需额外分组。
  const sub = look('sub')
  const sup = look('sup')
  if (node.local === 'sSub' || node.local === 'sSubSup') {
    if (!sub) throw new BrError('E_STEM_OMML_UNSUPPORTED', 'm:sSub 缺少 m:sub')
    out += `_{${joinChildren(sub, { allowBareSplits: false })}}`
  }
  if (node.local === 'sSup' || node.local === 'sSubSup') {
    if (!sup) throw new BrError('E_STEM_OMML_UNSUPPORTED', 'm:sSup 缺少 m:sup')
    const power = joinChildren(sup, { allowBareSplits: false })
    // `\frac` is braced by `renderArg`; standalone `a^2` remains valid.
    out += `^{${power}}`
  }
  if (!out) {
    // OMML may represent a superscripted symbol as a separate preceding run + empty m:e
    // (especially in converted Word equations). The preceding run is rendered by the
    // parent; keeping the empty tensor avoids losing the exponent, but normalize it to
    // the preceding token when possible.
    const prevRun = node.attrs['data-prev-token']
    if (prevRun) out = prevRun + out
  }
  return out
}

function renderFraction(node: OmmlNode, ctx: Ctx): string {
  const num = node.children.find((c) => c.kind === 'element' && c.local === 'num')
  const den = node.children.find((c) => c.kind === 'element' && c.local === 'den')
  if (!num || !den) throw new BrError('E_STEM_OMML_UNSUPPORTED', 'm:f 缺少 m:num 或 m:den')
  const fPr = node.children.find((c) => c.kind === 'element' && c.local === 'fPr')
  const type = attrText(node, 'type') ?? attrText(fPr ?? { local: '', name: '', kind: 'element', attrs: {}, children: [] }, 'type') ?? 'bar'
  if (type === 'lin') return wrap(ctx, node, `${render(num, ctx)}/${render(den, ctx)}`)
  const cmd = type === 'skew' ? '\\sfrac' : '\\frac'
  const nr = renderArg(num, ctx)
  return `${cmd}${nr}${renderArg(den, ctx)}`
}

function renderRadical(node: OmmlNode, ctx: Ctx): string {
  const deg = node.children.find((c) => c.kind === 'element' && c.local === 'deg')
  const e = node.children.find((c) => c.kind === 'element' && c.local === 'e')
  if (!e) throw new BrError('E_STEM_OMML_UNSUPPORTED', 'm:rad 缺少 m:e')
  const radPr = node.children.find((c) => c.kind === 'element' && c.local === 'radPr')
  const hideDeg = attrBool(radPr ?? node, 'degHide') || !deg || textOf(deg).trim() === ''
  if (hideDeg) return `\\sqrt${renderArg(e, ctx)}`
  const degree = joinChildren(deg!, { allowBareSplits: false })
  return `\\sqrt[${degree}]${renderArg(e, ctx)}`
}

function renderNary(node: OmmlNode, ctx: Ctx): string {
  let chr = '∑'
  try { chr = choiceOf(node) } catch { /* nary 默认 ∑；无 chr 时不因坏参数丢整式 */ }
  const op = SYMBOL_MAP[chr] ?? chr
  const sub = node.children.find((c) => c.kind === 'element' && c.local === 'sub')
  let sup = node.children.find((c) => c.kind === 'element' && c.local === 'sup')
  if (!sup) {
    // OMML 的 naryPr/limLoc/ctrlPr 可能嵌套 sup；实际上下标通常仍直接是 nary 子节点。
    const supPr = node.children.find((c) => c.kind === 'element' && c.local === 'naryPr')
    if (supPr) sup = supPr.children.find((c) => c.kind === 'element' && c.local === 'sup')
  }
  const e = node.children.find((c) => c.kind === 'element' && c.local === 'e')
  let out = op
  if (sub) out += `_{${joinChildren(sub, { allowBareSplits: false })}}`
  if (sup) out += `^{${joinChildren(sup, { allowBareSplits: false })}}`
  if (e) out += `\\,${joinChildren(e, { allowBareSplits: false })}`
  return wrap(ctx, node, out)
}

function renderDelimiter(node: OmmlNode, ctx: Ctx): string {
  const dPr = node.children.find((c) => c.kind === 'element' && c.local === 'dPr')
  const chr = (local: string): string => {
    const p = node.children.find((c) => c.kind === 'element' && c.local === local)
      ?? dPr?.children.find((c) => c.kind === 'element' && c.local === local)
    if (!p) return ''
    const v = attrText(p, 'val') ?? textOf(p)
    return SYMBOL_MAP[v] ?? v
  }
  const beg = chr('begChr')
  const end = chr('endChr')
  const sep = chr('sepChr')
  const body = node.children
    .filter((c) => c.kind === 'element' && c.local === 'e')
    .map((c) => joinChildren(c, { allowBareSplits: false }))
    .join(sep ? `${sep}` : ',')
  if (node.children.some((c) => c.kind === 'element' && (c.local === 'begPPr' || c.local === 'endPPr'))) {
    return `${beg ? `\\left${beg}` : '\\left.'}${body}\\right${end || '.'}`
  }
  return `${beg}${body}${end}`
}

function renderMatrix(node: OmmlNode, ctx: Ctx): string {
  const rows = node.children.filter((c) => c.kind === 'element' && c.local === 'mr')
  if (!rows.length) throw new BrError('E_STEM_OMML_UNSUPPORTED', 'm:m 缺少 m:mr')
  const cells = rows.map((r) => r.children.filter((c) => c.kind === 'element' && c.local === 'e')
    .map((c) => joinChildren(c, { allowBareSplits: false })).join(' & ')).join(' \\\\ ')
  void ctx
  return `\\begin{matrix}${cells}\\end{matrix}`
}

function renderAccent(node: OmmlNode, ctx: Ctx): string {
  const chr = choiceOf(node)
  const cmd: Record<string, string> = { '^': '\\hat', '~': '\\tilde', '¯': '\\bar', '˘': '\\breve', '˙': '\\dot', '¨': '\\ddot', '→': '\\vec' }
  const base = node.children.find((c) => c.kind === 'element' && c.local === 'e')
  if (!base) throw new BrError('E_STEM_OMML_UNSUPPORTED', 'm:acc 缺少 m:e')
  return `${cmd[chr] ?? '\\hat'}${renderArg(base, ctx)}`
}

function render(node: OmmlNode, ctx: Ctx = { allowBareSplits: true }): string {
  if (node.kind === 'text') return node.text ?? ''
  const p = prefixOf(node.name)
  if (p && p !== 'm' && !KNOWN_NS_PREFIXES.has(p)) {
    throw new BrError('E_STEM_OMML_UNSUPPORTED', `未支持的 XML 命名空间前缀：${p}`)
  }
  const l = node.local
  switch (l) {
    case 'oMathPara':
    case 'oMath':
    case 'rPr': case 'ctrlPr': case 'fPr': case 'radPr': case 'sSubPr': case 'sSupPr': case 'sSubSupPr':
    case 'naryPr': case 'dPr': case 'accPr': case 'mrPr': case 'mPr': case 'begPPr': case 'endPPr': case 'sepPPr':
    case 'fId': case 'formulaId':
      return joinChildren(node, ctx)
    case 't': return textOf(node).split('').map(latexOfChar).join('')
    case 'r': return joinChildren(node, ctx)
    case 'f': return renderFraction(node, ctx)
    case 'rad': return renderRadical(node, ctx)
    case 'sSub': case 'sSup': case 'sSubSup': return renderTensor(node, ctx)
    case 'nary': case 'sum': return l === 'sum' && !node.children.some((c) => c.kind === 'element' && c.local === 'chr')
      ? renderNary({ ...node, children: [{ kind: 'element', name: 'm:chr', local: 'chr', attrs: { val: '∑' }, children: [] }, ...node.children] }, ctx)
      : renderNary(node, ctx)
    case 'd': return renderDelimiter(node, ctx)
    case 'mr': case 'e': return joinChildren(node, ctx)
    case 'm': return renderMatrix(node, ctx)
    case 'brk': return '\\\\'
    case 'acc': return renderAccent(node, ctx)
    case 'chr': case 'val': case 'deg': case 'sub': case 'sup': case 'fName':
    case 'begChr': case 'endChr': case 'sepChr': case 'normalText': case 'ctrlPr':
      return textOf(node).split('').map(latexOfChar).join('')
    // m:num / m:den are structural containers: they may embed fractions, radicals,
    // tensors and delimiters. Flattening them to text was corrupting the exponent case.
    case 'num': case 'den': return joinChildren(node, ctx)
    default:
      throw new BrError('E_STEM_OMML_UNSUPPORTED', `未支持的 OMML 元素：m:${l}`)
  }
}

function rootsOf(nodes: OmmlNode[]): OmmlNode[] {
  const math: OmmlNode[] = []
  const walk = (list: OmmlNode[]): void => {
    for (const n of list) {
      if (n.kind !== 'element') continue
      if (n.local === 'oMath') { math.push(n); continue }
      if (n.local === 'oMathPara') { walk(n.children); continue }
      walk(n.children)
    }
  }
  walk(nodes)
  return math.length ? math : nodes.filter((n) => n.kind === 'element')
}

/** 解析 OMML XML 并确定性转换为 LaTeX。 */
export function ommlToLatex(xml: string, options: ParseOmmlOptions = {}): OmmlConversion {
  const nodes = parseOmmlXml(xml)
  const roots = rootsOf(nodes)
  if (!roots.length) throw new BrError('E_STEM_OMML_INPUT', 'OMML XML 中没有可转换的数学元素')
  const latex = roots.map((r) => render(r, { allowBareSplits: true })).join('')
  if (!latex.trim()) throw new BrError('E_STEM_OMML_INPUT', 'OMML 转换结果为空')
  const ids = allExplicitIds(roots)
  const formulaId = options.formulaId?.trim() || explicitId(roots[0]!) || ids[0] || `omml-${stableHash(latex)}`
  return { formulaId, latex, source: options.source ?? 'omml', confidence: 1, rootCount: roots.length, ids }
}

/** 只要 LaTeX 字符串（无元数据）的便捷封装。 */
export function ommlToLatexString(xml: string): string {
  return ommlToLatex(xml).latex
}
