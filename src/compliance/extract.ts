/**
 * src/compliance/extract.ts —— 从 BookMap / 运行目录确定性抽取合规输入（B-2 接线适配层，零外联）。
 *
 * 目的：`runCompliance` 是纯函数；本文件只做「从 BookMap / outDir 里把实参找出来」的确定性映射，
 * 让 `src/agents/run-review.ts` 的 compliance 调用只需补一句 `complianceInputsFromBookMap({ bm, outDir })`：
 *   - manuscriptTexts：全书可扫描块文本（用于重大选题 / 地图审图号侦测）
 *   - frontMatter：从书名页 / 版权页 / 扉页块里确定性抽取的字段（抽不到就 {}，**不**因此判不合格）
 *   - coreBlockIds：封面 / 书名页 / 扉页 / 版权页 / 书脊等核心部位块 id（CY/T 266 双倍计错）
 *   - headers：页眉块文本（页眉书名 / 作者一致性校验）
 *   - editorFocus：运行目录 runtime.json 里的 userPrompt（编辑补充修改建议）
 */

/** 结构最小接口（不 import contracts，避免与主链耦合）。 */
export interface ComplianceBlockLike {
  blockId: string
  chapterId?: string
  type?: string
  text: string
}

export interface ComplianceBookMapLike {
  title?: string
  blocks?: readonly ComplianceBlockLike[]
  chapters?: readonly { chapterId: string; title?: string }[]
}

/** 需要抽取的版权页必备字段（与 FRONT_MATTER_REQUIRED 同口径）。 */
const FIELD_PATTERNS: readonly { key: string; re: RegExp }[] = [
  { key: 'ISBN', re: /ISBN[\s:：]*([0-9][0-9\-\s]{9,20}[0-9Xx])/ },
  { key: 'CIP', re: /(图书在版编目\s*[（(]?\s*CIP\s*[）)]?\s*数据|CIP\s*数据|CIP\s*核字)/ },
  { key: '出版社', re: /([\u4e00-\u9fa5]{1,20}出版社|出版社[\s:：]*([\u4e00-\u9fa5]{2,20}))/ },
  { key: '版次', re: /(\d{4}\s*年\s*\d{1,2}\s*月\s*第\s*\d+\s*版|第\s*\d+\s*版)/ },
  { key: '印次', re: /(第\s*\d+\s*次\s*印刷|\d{4}\s*年\s*\d{1,2}\s*月\s*第\s*\d+\s*次\s*印刷)/ },
  { key: '开本', re: /(开本[\s:：]*[^\s，。；]{2,12}|\d{3}\s*mm\s*[×xX*]\s*\d{3}\s*mm\s*1\/\d+|\d+\s*开)/ },
  { key: '印张', re: /印张[\s:：]*(\d+(?:\.\d+)?)/ },
  { key: '字数', re: /字数[\s:：]*(\d+(?:\.\d+)?\s*千?字?)/ },
  { key: '定价', re: /定价[\s:：]*([\d.]+\s*元)/ },
  { key: '印厂', re: /(印刷[\s:：]*[^\s，。；]{2,30}|印厂[\s:：]*[^\s，。；]{2,30})/ },
]

/** 抽出首个命中片段（确定性；不回溯重试）。 */
function firstMatch(text: string, re: RegExp): string {
  const m = re.exec(text)
  if (!m) return ''
  return (m[1] ?? m[0] ?? '').replace(/\s+/g, ' ').trim()
}

/** 前部块（书名页 / 版权页 / 扉页通常在最前若干块或前 2 章之内）。 */
function frontBlocks(bm: ComplianceBookMapLike): ComplianceBlockLike[] {
  const blocks = Array.isArray(bm.blocks) ? bm.blocks : []
  return blocks.filter(b => {
    const ch = b.chapterId ?? ''
    return ch === 'ch00' || ch === 'ch01' || ch === '' || /^(front|cover|title|copyright)/i.test(b.blockId)
  }).slice(0, 80)
}

/** 从 BookMap 前部块 + 章标题确定性抽取书名页 / 版权页字段（抽不到就返回 {}）。 */
export function extractFrontMatter(bm: ComplianceBookMapLike): Record<string, string> {
  const out: Record<string, string> = {}
  const blocks = frontBlocks(bm)
  const texts = blocks.map(b => b.text ?? '')
  const chapterTitles = (Array.isArray(bm.chapters) ? bm.chapters : [])
    .filter(ch => ch.chapterId === 'ch00' || ch.chapterId === 'ch01')
    .map(ch => ch.title ?? '')
  const hay = [...texts, ...chapterTitles].join('\n')
  for (const { key, re } of FIELD_PATTERNS) {
    const v = firstMatch(hay, re)
    if (v && v.length <= 120) out[key] = v
  }
  // 书名：优先 Copyright 页里「书名：」字段，否则用 BookMap.title。
  // rev-docedit #11：旧正则 `[\s:：]*` 在 1 字书名（「书名：T」）时会把冒号收进捕获 → 剥掉前导冒号/空白。
  const titleHit = /书名[\s:：]*([^\n，。；]{2,60})/.exec(hay)
  const title = (titleHit?.[1] ?? '').trim().replace(/^[：:]\s*/, '') || (typeof bm.title === 'string' ? bm.title.trim() : '')
  if (title) out['书名'] = title
  // 作者：版权页「作者：」字段或独立署名的「XXX 著」（排除「显著/专著/名著/论著/原著/编著/译著/昭著/土著」误匹配）
  const authorHit = /(?:作者[\s:：]*([^\n，。；]{2,40})|(?:^|\n|\s)([\u4e00-\u9fa5]{2,5})\s+著(?:\s|$|[，。；]))/.exec(hay)
  let rawAuthor = (authorHit?.[1] ?? authorHit?.[2] ?? '').trim().replace(/^[：:]\s*/, '')
  // rev-docedit #2：剥署名后缀（「张三 著」/「张三 主编」/「张三 等 著」）→ 存纯名，
  // 否则下游页眉/封面一致性把「张三」vs「张三 著」误报、且 core×2 变成 2 分（0 条批注也 FAIL）。
  rawAuthor = rawAuthor.replace(/(?:\s*(?:等|合著|编著|主编|副主编|译者|译|撰|著))+$/, '').trim()
  const author = rawAuthor && !/(?:显著|专著|名著|论著|原著|昭著|土著)$/.test(rawAuthor) ? rawAuthor : ''
  if (author) out['作者'] = author
  return out
}

/** 核心部位块 id（封面 / 书名页 / 扉页 / 版权页 / 书脊）：CY/T 266 双倍计错。 */
export function extractCoreBlockIds(bm: ComplianceBookMapLike): string[] {
  const blocks = Array.isArray(bm.blocks) ? bm.blocks : []
  const ids: string[] = []
  const re = /封面|书名页|扉页|版权页|书脊|图书在版编目|CIP\s*数据|ISBN/
  for (const b of blocks) {
    if (ids.length >= 50) break
    const id = String(b.blockId ?? '')
    const text = (b.text ?? '').slice(0, 300)
    if (re.test(id) || re.test(text)) ids.push(id)
  }
  return ids
}

/** 页眉块文本（type === 'header'）。 */
export function extractHeaderTexts(bm: ComplianceBookMapLike): string[] {
  const blocks = Array.isArray(bm.blocks) ? bm.blocks : []
  return blocks.filter(b => b.type === 'header').map(b => (b.text ?? '').trim()).filter(t => t.length > 0)
}

/** 全书可扫描块文本（用于重大选题 / 地图审图号侦测；跳过 code / field）。 */
export function extractManuscriptTexts(bm: ComplianceBookMapLike): string[] {
  const blocks = Array.isArray(bm.blocks) ? bm.blocks : []
  const out: string[] = []
  for (const b of blocks) {
    if (b.type === 'code' || b.type === 'field') continue
    const t = typeof b.text === 'string' ? b.text : ''
    if (t.trim().length > 0) out.push(t)
  }
  return out
}

/** 从 runtime.json 的原始对象里取 userPrompt 的编辑重点（缺省 ''）。 */
export function editorFocusFromRuntime(rt: unknown): string {
  if (!rt || typeof rt !== 'object') return ''
  const v = (rt as Record<string, unknown>).userPrompt
  return typeof v === 'string' ? v.trim() : ''
}

/**
 * 一次性产出 `runCompliance` 的实参（B-2）。
 * `readRuntimeJson` 由调用方注入（避免本模块读盘；调用方传 outDir 里 runtime.json 的解析结果）。
 */
export function complianceInputsFromBookMap(input: {
  bm: ComplianceBookMapLike
  runtime?: unknown
}): {
  manuscriptTexts: string[]
  frontMatter: Record<string, string>
  coreBlockIds: string[]
  headers: string[]
  editorFocus: string
} {
  const bm = input?.bm ?? {}
  return {
    manuscriptTexts: extractManuscriptTexts(bm),
    frontMatter: extractFrontMatter(bm),
    coreBlockIds: extractCoreBlockIds(bm),
    headers: extractHeaderTexts(bm),
    editorFocus: editorFocusFromRuntime(input?.runtime),
  }
}
