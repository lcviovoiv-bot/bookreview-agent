/**
 * src/doc/epub.ts —— EPUB 解析（B0-02）。
 *
 * 口径（docs/CONTRACTS.md §1）：「zip 读 OPF + spine XHTML 去标签」。
 *  - zipRead 读包；META-INF/container.xml → rootfile 的 full-path → OPF。
 *  - OPF：dc:title → 书名候选；manifest（id → href / media-type）；spine（idref 序）= 阅读顺序。
 *  - 每个 spine 文档：XHTML 去标签 → 块。
 *      · h1..h6 → heading（headingLevel = 数字；h1 = 章边界，由 index.ts 切章）
 *      · p / div 直含文本 → paragraph；li → paragraph（`- ` 前缀）；blockquote → quote（excluded:'quote'）
 *      · pre → code（excluded:'code'）；table → table 块（行 \n、单元格 \t）
 *      · 其它容器（section/article/div 等）递归遍历子块元素
 *  - 无 h1 的 spine 文档：整篇文本作为 1 个 paragraph 块（不凭空造章）。
 *  - 文本空白归一：内部连续空白 → 单个空格（中文正文不受影响）；块 text trim。
 *  - 没有 OPF / 没有 spine → 抛 BrError('EPUB_INVALID')。
 */
import { BrError } from '../util/errors.ts'
import { zipRead } from '../util/zip.ts'
import { localName, parseXml, textOf } from './xml.ts'
import type { XmlNode } from './xml.ts'
import type { DocParseResult, RawBlock } from './types.ts'
import { cmpStr } from '../util/text.ts'

function attrLocal(node: XmlNode, local: string): string | undefined {
  for (const k of Object.keys(node.attrs)) if (localName(k) === local) return node.attrs[k]
  return undefined
}

function normInline(s: string): string {
  return s.replace(/[\s\u00A0\u3000]+/g, ' ').trim()
}

function resolveHref(baseDir: string, href: string): string {
  const clean = href.split('#')[0]!.split('?')[0]!
  let decoded = clean
  try { decoded = decodeURIComponent(clean) } catch { /* keep raw */ }
  const parts = (baseDir ? baseDir.split('/') : []).concat(decoded.split('/'))
  const out: string[] = []
  for (const p of parts) {
    if (!p || p === '.') continue
    if (p === '..') out.pop()
    else out.push(p)
  }
  return out.join('/')
}

function dirOf(path: string): string {
  const k = path.lastIndexOf('/')
  return k < 0 ? '' : path.slice(0, k)
}

const BLOCK_TAGS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'div', 'section', 'article', 'aside', 'header', 'footer', 'main', 'nav', 'figure', 'figcaption', 'blockquote', 'pre', 'ul', 'ol', 'li', 'table', 'dl', 'dt', 'dd'])

/** 元素是否只含行内内容（没有块级后代）。 */
function hasBlockDescendant(el: XmlNode): boolean {
  for (const c of el.children) {
    if (c.name === '#text') continue
    if (BLOCK_TAGS.has(localName(c.name))) return true
    if (hasBlockDescendant(c)) return true
  }
  return false
}

function cellText(tc: XmlNode): string {
  return normInline(textOf(tc))
}

function tableBlock(tbl: XmlNode): RawBlock | null {
  const rows: string[] = []
  const walkRows = (n: XmlNode): void => {
    for (const c of n.children) {
      if (c.name === '#text') continue
      const ln = localName(c.name)
      if (ln === 'tr') {
        const cells: string[] = []
        for (const td of c.children) {
          if (td.name === '#text') continue
          if (localName(td.name) === 'td' || localName(td.name) === 'th') cells.push(cellText(td))
        }
        rows.push(cells.join('\t'))
      } else if (ln === 'thead' || ln === 'tbody' || ln === 'tfoot') walkRows(c)
    }
  }
  walkRows(tbl)
  const t = rows.join('\n').trim()
  if (!t) return null
  return { type: 'table', text: t }
}

/** 把一个 XHTML 文档树拍成块（递归容器）。 */
function xhtmlBlocks(root: XmlNode, out: RawBlock[]): void {
  const body = findLocal(root, 'body') ?? root
  const walk = (el: XmlNode, inListDepth: number): void => {
    for (const c of el.children) {
      if (c.name === '#text') continue
      const ln = localName(c.name)
      if (ln === 'h1' || ln === 'h2' || ln === 'h3' || ln === 'h4' || ln === 'h5' || ln === 'h6') {
        const t = normInline(textOf(c))
        if (t) out.push({ type: 'heading', headingLevel: Number(ln.charAt(1)), text: t })
        continue
      }
      if (ln === 'blockquote') {
        const t = normInline(textOf(c))
        if (t) out.push({ type: 'quote', text: t, excluded: 'quote' })
        continue
      }
      if (ln === 'pre') {
        const t = textOf(c).replace(/\r\n?/g, '\n').replace(/^\n+|\s+$/g, '')
        if (t.trim()) out.push({ type: 'code', text: t.trim(), excluded: 'code' })
        continue
      }
      if (ln === 'table') {
        const tb = tableBlock(c)
        if (tb) out.push(tb)
        continue
      }
      if (ln === 'li') {
        if (hasBlockDescendant(c)) walk(c, inListDepth + 1)
        else {
          const t = normInline(textOf(c))
          if (t) out.push({ type: 'paragraph', text: '- ' + t })
        }
        continue
      }
      if (ln === 'figcaption') {
        const t = normInline(textOf(c))
        if (t) out.push({ type: 'figure_caption', text: t })
        continue
      }
      // 容器 / 段落类：有块级后代就递归，否则整块文本成一个 paragraph
      if (hasBlockDescendant(c)) { walk(c, inListDepth); continue }
      const t = normInline(textOf(c))
      if (t) out.push({ type: 'paragraph', text: t })
    }
  }
  walk(body, 0)
}

function findLocal(node: XmlNode, local: string): XmlNode | undefined {
  for (const c of node.children) {
    if (c.name === '#text') continue
    if (localName(c.name) === local) return c
    const r = findLocal(c, local)
    if (r) return r
  }
  return undefined
}

function findDescendantsLocal(node: XmlNode, local: string, out: XmlNode[] = []): XmlNode[] {
  for (const c of node.children) {
    if (c.name === '#text') continue
    if (localName(c.name) === local) out.push(c)
    findDescendantsLocal(c, local, out)
  }
  return out
}

/** 解析 epub 包（Buffer 来自 zip）。 */
export function parseEpub(buf: Buffer): DocParseResult {
  try {
    return parseEpubInner(buf)
  } catch (e) {
    if (e instanceof BrError) throw e
    // 深层嵌套 XHTML（XmlDepthError）等意外 → 统一 BrError，不把堆栈漏给调用方
    throw new BrError('EPUB_INVALID', `epub 解析失败：${e instanceof Error ? e.message : String(e)}`, e)
  }
}

function parseEpubInner(buf: Buffer): DocParseResult {
  let entries: { name: string; data: Buffer }[]
  try {
    entries = zipRead(buf)
  } catch (e) {
    throw new BrError('EPUB_INVALID', 'epub 不是有效的 zip 包', e)
  }
  const files = new Map<string, Buffer>()
  const lower = new Map<string, string>()
  for (const e of entries) {
    const name = e.name.replace(/^\/+/, '')
    files.set(name, e.data)
    lower.set(name.toLowerCase(), name)
  }
  const get = (name: string): Buffer | undefined => files.get(name) ?? files.get(lower.get(name.toLowerCase()) ?? '')

  // container.xml → OPF 路径
  let opfPath = ''
  const container = get('META-INF/container.xml')
  if (container) {
    const croot = parseXml(container.toString('utf8'))
    for (const rf of findDescendantsLocal(croot, 'rootfile')) {
      const fp = attrLocal(rf, 'full-path')
      if (fp) { opfPath = fp.replace(/^\/+/, ''); break }
    }
  }
  if (!opfPath) {
    const guess = entries.map(e => e.name.replace(/^\/+/, '')).find(n => n.toLowerCase().endsWith('.opf'))
    if (guess) opfPath = guess
  }
  const opfBuf = opfPath ? get(opfPath) : undefined
  if (!opfBuf) throw new BrError('EPUB_INVALID', 'epub 中找不到 OPF（content.opf）')
  const opf = parseXml(opfBuf.toString('utf8'))
  const opfDir = dirOf(opfPath)

  let title: string | undefined
  const titleEls = findDescendantsLocal(opf, 'title')
  for (const t of titleEls) {
    const s = normInline(textOf(t))
    if (s) { title = s; break }
  }

  const manifest = new Map<string, { href: string; mediaType: string }>()
  for (const item of findDescendantsLocal(opf, 'item')) {
    const id = attrLocal(item, 'id')
    const href = attrLocal(item, 'href')
    if (!id || !href) continue
    manifest.set(id, { href, mediaType: attrLocal(item, 'media-type') ?? '' })
  }

  const spineEls = findDescendantsLocal(opf, 'itemref')
  const orderedHrefs: string[] = []
  for (const ref of spineEls) {
    const idref = attrLocal(ref, 'idref')
    if (!idref) continue
    const item = manifest.get(idref)
    if (item) orderedHrefs.push(resolveHref(opfDir, item.href))
  }
  if (orderedHrefs.length === 0) {
    // spine 缺失：退回 manifest 中所有 XHTML，按名字排序（确定性）
    for (const it of [...manifest.values()].filter(v => /html|xml/i.test(v.mediaType) || /\.x?html?$/i.test(v.href))) orderedHrefs.push(resolveHref(opfDir, it.href))
    orderedHrefs.sort((a, b) => cmpStr(a, b))
  }
  if (orderedHrefs.length === 0) throw new BrError('EPUB_INVALID', 'epub 的 OPF 中没有 spine 文档')

  const blocks: RawBlock[] = []
  let docsFound = 0
  for (const href of orderedHrefs) {
    const b = get(href)
    if (!b) continue
    docsFound++
    const root = parseXml(b.toString('utf8'))
    xhtmlBlocks(root, blocks)
  }
  if (docsFound === 0) throw new BrError('EPUB_INVALID', 'epub 的 spine 文档在包内均不存在')

  const result: DocParseResult = { blocks }
  if (title) result.title = title
  return result
}
