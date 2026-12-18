/**
 * Lightweight XML scanning for OOXML (`word/*.xml`), XHTML, OPF and NCX parts.
 * Zero dependencies on purpose (see AGENTS.md §3): a small, forgiving tree builder.
 *
 * - Names are kept exactly as written (namespace prefixes included, e.g. `w:p`, `dc:title`).
 * - Text nodes are children named `#text` (entity-decoded); element nodes carry `text: ''`.
 * - CDATA content is kept verbatim; comments / processing instructions / doctype are dropped.
 * - Closing tags are matched by name; a mismatched close tag pops up to the nearest same-named
 *   open element (good enough for slightly-broken XHTML), an unknown close tag is ignored.
 */

export interface XmlNode {
  name: string
  attrs: Record<string, string>
  children: XmlNode[]
  text: string
}

/** 最大嵌套深度（防恶意 / 畸形 XML 把递归遍历栈打爆）。真实 OOXML / XHTML 远小于此值。 */
export const MAX_XML_DEPTH = 300

/** 嵌套深度超限（parseXml 抛出；调用方应转 BrError，如 DOCX_INVALID / EPUB_INVALID）。 */
export class XmlDepthError extends Error {
  code = 'XML_TOO_DEEP'
  constructor(depth: number) {
    super(`xml nesting depth exceeds ${MAX_XML_DEPTH} (${depth})`)
    this.name = 'XmlDepthError'
  }
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  nbsp: '\u00A0', ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009',
  mdash: '\u2014', ndash: '\u2013', hellip: '\u2026', middot: '\u00B7',
  ldquo: '\u201C', rdquo: '\u201D', lsquo: '\u2018', rsquo: '\u2019',
  laquo: '\u00AB', raquo: '\u00BB', copy: '\u00A9', reg: '\u00AE', trade: '\u2122',
  times: '\u00D7', divide: '\u00F7', deg: '\u00B0', plusmn: '\u00B1', bull: '\u2022',
}

/** Decode the five XML entities plus numeric refs and a few common named (X)HTML entities. */
export function decodeXmlEntities(s: string): string {
  if (s.indexOf('&') < 0) return s
  return s.replace(/&(#[xX][0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (m: string, g: string): string => {
    if (g.charAt(0) === '#') {
      const hex = g.charAt(1) === 'x' || g.charAt(1) === 'X'
      const cp = hex ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10)
      if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff) {
        try { return String.fromCodePoint(cp) } catch { return m }
      }
      return m
    }
    const v = NAMED_ENTITIES[g]
    return v === undefined ? m : v
  })
}

function isWs(c: string): boolean {
  return c === ' ' || c === '\n' || c === '\t' || c === '\r'
}

/**
 * Parse an XML-ish document into a tree. The returned node is a synthetic `#document`
 * root whose children are the top-level nodes. Never throws on malformed input.
 */
export function parseXml(xml: string): XmlNode {
  const doc: XmlNode = { name: '#document', attrs: {}, children: [], text: '' }
  const stack: XmlNode[] = [doc]
  const n = xml.length
  let i = 0
  const pushText = (t: string, decoded: boolean): void => {
    if (!t) return
    stack[stack.length - 1]!.children.push({ name: '#text', attrs: {}, children: [], text: decoded ? t : decodeXmlEntities(t) })
  }
  while (i < n) {
    const lt = xml.indexOf('<', i)
    if (lt < 0) { pushText(xml.slice(i), false); break }
    if (lt > i) pushText(xml.slice(i, lt), false)
    if (xml.startsWith('<!--', lt)) {
      const e = xml.indexOf('-->', lt + 4)
      i = e < 0 ? n : e + 3
      continue
    }
    if (xml.startsWith('<![CDATA[', lt)) {
      const e = xml.indexOf(']]>', lt + 9)
      pushText(xml.slice(lt + 9, e < 0 ? n : e), true)
      i = e < 0 ? n : e + 3
      continue
    }
    if (xml.startsWith('<?', lt)) {
      const e = xml.indexOf('?>', lt + 2)
      i = e < 0 ? n : e + 2
      continue
    }
    if (xml.startsWith('<!', lt)) {
      const e = xml.indexOf('>', lt + 2)
      i = e < 0 ? n : e + 1
      continue
    }
    if (xml.charAt(lt + 1) === '/') {
      const e = xml.indexOf('>', lt + 2)
      const name = (e < 0 ? xml.slice(lt + 2) : xml.slice(lt + 2, e)).trim()
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k]!.name === name) { stack.length = k; break }
      }
      i = e < 0 ? n : e + 1
      continue
    }
    // start tag: find the terminating '>' outside quotes
    let j = lt + 1
    let quote = ''
    for (; j < n; j++) {
      const c = xml.charAt(j)
      if (quote) { if (c === quote) quote = '' }
      else if (c === '"' || c === "'") quote = c
      else if (c === '>') break
    }
    const raw = xml.slice(lt + 1, j)
    i = j + 1
    let p = 0
    while (p < raw.length && !isWs(raw.charAt(p)) && raw.charAt(p) !== '/' && raw.charAt(p) !== '>') p++
    const name = raw.slice(0, p)
    if (!name) continue
    const attrs: Record<string, string> = {}
    let selfClose = false
    let q = p
    while (q < raw.length) {
      const qStart = q
      while (q < raw.length && isWs(raw.charAt(q))) q++
      if (q >= raw.length) break
      if (raw.charAt(q) === '/') { selfClose = true; q++; continue }
      const s = q
      while (q < raw.length && !isWs(raw.charAt(q)) && raw.charAt(q) !== '=' && raw.charAt(q) !== '/' && raw.charAt(q) !== '>') q++
      const an = raw.slice(s, q)
      while (q < raw.length && isWs(raw.charAt(q))) q++
      let av = ''
      if (raw.charAt(q) === '=') {
        q++
        while (q < raw.length && isWs(raw.charAt(q))) q++
        const qc = raw.charAt(q)
        if (qc === '"' || qc === "'") {
          q++
          const e2 = raw.indexOf(qc, q)
          av = e2 < 0 ? raw.slice(q) : raw.slice(q, e2)
          q = e2 < 0 ? raw.length : e2 + 1
        } else {
          const s2 = q
          while (q < raw.length && !isWs(raw.charAt(q))) q++
          av = raw.slice(s2, q)
        }
      }
      if (an) attrs[an] = decodeXmlEntities(av)
      if (q === qStart) q++ // safety: always make progress
    }
    const node: XmlNode = { name, attrs, children: [], text: '' }
    stack[stack.length - 1]!.children.push(node)
    if (!selfClose) {
      if (stack.length >= MAX_XML_DEPTH) throw new XmlDepthError(stack.length)
      stack.push(node)
    }
  }
  return doc
}

/** Concatenate all text of a node (its own `#text` children and those of all descendants). 迭代实现，无递归栈风险。 */
export function textOf(node: XmlNode): string {
  if (node.name === '#text') return node.text
  let out = ''
  const st: XmlNode[] = [node]
  while (st.length > 0) {
    const cur = st.pop()!
    if (cur.name === '#text') { out += cur.text; continue }
    for (let k = cur.children.length - 1; k >= 0; k--) st.push(cur.children[k]!)
  }
  return out
}

/** Local name without namespace prefix (`w:p` → `p`, `p` → `p`). */
export function localName(name: string): string {
  const k = name.lastIndexOf(':')
  return k < 0 ? name : name.slice(k + 1)
}

export function findChild(node: XmlNode, name: string): XmlNode | undefined {
  for (const c of node.children) if (c.name === name) return c
  return undefined
}

export function findChildren(node: XmlNode, name: string): XmlNode[] {
  const out: XmlNode[] = []
  for (const c of node.children) if (c.name === name) out.push(c)
  return out
}

/** Depth-first document-order traversal (iterative: no recursion-stack risk on deep trees). */
function walkIter(root: XmlNode, visit: (n: XmlNode) => boolean | void): void {
  const st: XmlNode[] = []
  for (let k = root.children.length - 1; k >= 0; k--) st.push(root.children[k]!)
  while (st.length > 0) {
    const n = st.pop()!
    if (visit(n) === false) return
    for (let k = n.children.length - 1; k >= 0; k--) st.push(n.children[k]!)
  }
}

/** First descendant (depth-first, document order) with the exact name. */
export function findDescendant(node: XmlNode, name: string): XmlNode | undefined {
  let hit: XmlNode | undefined
  walkIter(node, (n) => { if (n.name === name) { hit = n; return false } })
  return hit
}

/** All descendants (depth-first, document order) with the exact name. */
export function collectDescendants(node: XmlNode, name: string, out: XmlNode[] = []): XmlNode[] {
  walkIter(node, (n) => { if (n.name === name) out.push(n) })
  return out
}

/** First descendant whose local name matches (namespace-prefix agnostic). */
export function findDescendantLocal(node: XmlNode, local: string): XmlNode | undefined {
  let hit: XmlNode | undefined
  walkIter(node, (n) => {
    if (n.name === '#text') return
    if (localName(n.name) === local) { hit = n; return false }
  })
  return hit
}

/** All descendants whose local name matches (namespace-prefix agnostic, document order). */
export function collectDescendantsLocal(node: XmlNode, local: string, out: XmlNode[] = []): XmlNode[] {
  walkIter(node, (n) => {
    if (n.name === '#text') return
    if (localName(n.name) === local) out.push(n)
  })
  return out
}
