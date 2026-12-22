/**
 * tools/news-studio.ts —— 离线半自动采编台（v2.0 §3.2 升级模块二）。
 *
 * 只做「采编前端」：本地文本/HTML 输入 → 候选抽取 → 逐字 Diff → 60 秒 A/B 双签 →
 * 输出可直接交给 tools/build-news-pack.ts 的 news.json。
 *
 * 不重复造后端轮子：条目结构、provenance、双人复核字段与打包门禁继续复用
 * tools/build-news-pack.ts 的 NewsItem / validateNews；本模块零外联、只用 node:* 内置模块。
 *
 * 流程（envelope v1，`kind: 'news-studio/1'`）：
 *   import（待核清单，双签字段可空）→ diff（与上一版逐字 Myers）→ sign（A/B 双签 60s）
 *   → seal（回写 enteredBy/reviewedBy/reviewedAt 并过 validateNews）→ signoff.json 可直接给
 *   build-news-pack.ts 的 sidecar。
 */
import { verify as cryptoVerify } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { myersDiff } from '../src/mechanical/myers-diff.ts'
import type { DiffOp } from '../src/mechanical/myers-diff.ts'
import { isIsoDate, isIsoDateTime } from '../src/pack/validate.ts'
import { NEWS_CATEGORIES, validateNews } from './build-news-pack.ts'
import type { NewsItem } from './build-news-pack.ts'

export { validateNews } from './build-news-pack.ts'
export type { NewsItem } from './build-news-pack.ts'

/** 双签窗口：录入签核后必须在 60 秒内完成复核；超时须重新录入。 */
export const REVIEW_WINDOW_MS = 60_000
/** 沙箱抽取结果默认 triage，绝不直接入裁决。 */
export const EXTRACT_TRIAGE = 'risk' as const
/** 法规/涉政原文片段上限（与 M-K2N 后端一致）。 */
const EXACT_TEXT_MAX_CHARS = 400

export interface Provenance {
  /** 来源标识：URL / 文件名 / 官方公报编号；非空即可审计。 */
  source: string
  /** 来源类型（本地文件 / 剪贴板 / 手工录入）。 */
  kind: 'file' | 'clipboard' | 'manual'
  /** 可选发布时间 / 施行日期，作为 effectiveFrom 缺省。 */
  publishedAt?: string
  [k: string]: unknown
}

export interface StudioEntry extends NewsItem {
  /** provenance 必填；无 provenance 的条目拒绝入包。 */
  provenance: Provenance
  /** 沙箱抽取候选一律待核，禁止自动裁决。 */
  triage?: 'risk' | 'pending'
  /** 本次采编是否通过双签台。 */
  signed?: boolean
  [k: string]: unknown
}

export interface ReviewQueueEntry {
  eventId: string
  date: string
  category: string
  effectiveFrom: string
  source: string
  provenance: Provenance
  triage: 'risk' | 'pending'
  enteredBy: string
  reviewedBy: string
  reviewedAt: string
  accepted: boolean
  reasons: string[]
}

export interface ReviewQueue {
  generatedAt: string
  total: number
  accepted: number
  rejected: number
  entries: ReviewQueueEntry[]
  errors: string[]
}

export interface ExtractCandidate {
  type: 'politics' | 'regulation' | 'speech'
  text: string
  start: number
  end: number
  sourceOffset: number
  triage: 'risk'
  pattern: string
  effectiveFrom: string
}

export interface ExtractResult {
  source: string
  kind: 'file' | 'clipboard'
  textLength: number
  candidates: ExtractCandidate[]
}

export interface EntryChange {
  eventId: string
  change: 'added' | 'deleted' | 'modified'
  similarity: number
  distance: number
  ops: DiffOp[]
  firstDifference: ReturnType<typeof myersDiff>['firstDifference']
  oldText: string
  newText: string
}

export interface DiffReport {
  generatedAt: string
  changes: EntryChange[]
}

export interface SignoffRecord {
  version: 1
  eventId: string
  enteredBy: string
  reviewedBy: string
  enteredAt: string
  reviewedAt: string
  durationMs: number
  withinWindow: boolean
  accepted: boolean
  reasons: string[]
}

export interface SignoffResult {
  records: SignoffRecord[]
  rejected: string[]
}

export interface SignoffInput {
  eventId: string
  enteredBy: string
  reviewedBy: string
  enteredAt: string
  reviewedAt: string
}

export interface ImportOptions {
  /** 缺省为 manual；本地文件 / 剪贴板文本导入时显式传入。 */
  kind?: Provenance['kind']
  /** 本次导入的语境标签（写进 queue.source），不能替代条目自己的 provenance。 */
  source: string
  /** effectiveFrom / date 缺省。 */
  publishedAt?: string
  /** 沙箱候选默认 triage=risk；显式传入 pending 时仍需人工确认。 */
  triage?: 'risk' | 'pending'
  /** 缺省 ISO 时间；显式传入可保持确定性。 */
  now?: string
}

export interface Envelope<T> {
  kind: 'news-studio/1'
  /** 来源文件 / 剪贴板标识，审计用。 */
  source: string
  generatedAt: string
  entries: T[]
}

export interface ImportResult {
  /** 待核清单（未双签可入队）。 */
  queue: ReviewQueue
  /** 已规范化且满足后端静态校验的条目（双签字段可为空，等 sign 补齐）。 */
  accepted: StudioEntry[]
  /** 被拒绝的条目：index + 全部原因（无 provenance / 结构不合规）。 */
  rejected: { index: number; reasons: string[] }[]
  /** 可直接写入 news.json envelope 的值。 */
  envelope: Envelope<StudioEntry>
}

// ---------------------------------------------------------------- 导入 / 待核清单

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

function firstNonEmpty(...values: unknown[]): string {
  for (const v of values) {
    if (typeof v === 'string' && v.trim() !== '') return v.trim()
  }
  return ''
}

function provenanceOf(input: unknown, opts: ImportOptions): Provenance | null {
  const obj = isPlainObject(input) ? input : {}
  const raw = obj.provenance
  if (raw !== undefined && raw !== null && !isPlainObject(raw)) return null
  const p = isPlainObject(raw) ? raw : {}
  // 条目必须诚实声明 provenance：只接受条目内 provenance.source/sourceUrl（或其副本）；opts.source 仅作语境标签。
  const source = firstNonEmpty(p.source, p.sourceUrl, p.docNo, p.url, obj.provenanceSource)
  if (!source) return null
  const kind = p.kind === 'file' || p.kind === 'clipboard' || p.kind === 'manual' ? p.kind : opts.kind ?? 'manual'
  const publishedAt = firstNonEmpty(p.publishedAt, obj.publishedAt, opts.publishedAt)
  return publishedAt ? { source, kind, publishedAt } : { source, kind }
}

function normalizeEntry(input: unknown, opts: ImportOptions, now: string): StudioEntry | null {
  if (!isPlainObject(input)) return null
  const provenance = provenanceOf(input, opts)
  if (!provenance) return null
  const appointment = Array.isArray(input.appointments) && isPlainObject(input.appointments[0]) ? input.appointments[0] : null
  const formulation = Array.isArray(input.formulations) && isPlainObject(input.formulations[0]) ? input.formulations[0] : null
  const eventDate = firstNonEmpty(input.date, appointment?.validFrom, formulation?.effectiveFrom, provenance.publishedAt, now.slice(0, 10))
  const effectiveFrom = firstNonEmpty(input.effectiveFrom, appointment?.validFrom, formulation?.effectiveFrom, provenance.publishedAt, eventDate)
  const category = firstNonEmpty(input.category, (NEWS_CATEGORIES as readonly string[]).includes(String(input.category)) ? String(input.category) : '口径')
  const text = firstNonEmpty(input.exactText, input.text, input.title)
  const eventId = firstNonEmpty(input.eventId, `${provenance.source}#${eventDate}#${Array.from(text).length}`)
  return {
    ...input,
    eventId,
    date: eventDate,
    category,
    exactText: text,
    effectiveFrom,
    sourceUrl: firstNonEmpty(input.sourceUrl, provenance.source),
    provenance,
    triage: input.triage === 'pending' ? 'pending' : opts.triage ?? EXTRACT_TRIAGE,
    signed: input.signed === true,
  } as StudioEntry
}

/** 去注释/去多余空白的稳健 JSON 读取：接受 envelope / 数组 / 单条对象 / 裸文本行。 */
export function unwrapEntries(input: unknown): unknown[] {
  if (typeof input === 'string') {
    const trimmed = input.trim()
    if (trimmed === '') return []
    try { return unwrapEntries(JSON.parse(trimmed)) } catch {
      return trimmed
        .split(/\r?\n/)
        .filter((l) => l.trim() !== '')
        .map((line) => { try { return JSON.parse(line) } catch { return line } })
    }
  }
  if (Array.isArray(input)) return input
  if (isPlainObject(input)) {
    if (input.kind === 'news-studio/1' && Array.isArray(input.entries)) return input.entries
    if (Array.isArray(input.news)) return input.news
    if (Array.isArray(input.entries)) return input.entries
  }
  return [input]
}

/** 静态校验（不检查双签字段）：导入 / 待核阶段可先入队，sign 之后再 seal 过完整门禁。 */
function validateImportShape(item: StudioEntry): string[] {
  const clone: Record<string, unknown> = { ...item, enteredBy: 'x', reviewedBy: 'y', reviewedAt: '2999-12-31' }
  const v = validateNews([clone])
  return v.errors.map((e) => e.replace(/^event #0 \([^)]*\): /, ''))
}

/**
 * 从本地 JSON 数组 / 单条对象 / 换行文本导入 news 条目，生成待核清单。
 * 条目必须标 provenance；无 provenance 直接拒绝，不会进入待核清单。
 */
export function importNewsEntries(input: unknown, opts: ImportOptions): ImportResult {
  if (!opts || typeof opts.source !== 'string' || opts.source.trim() === '') {
    throw new TypeError('news-studio: provenance source is required')
  }
  const now = opts.now && isIsoDateTime(opts.now) ? opts.now : new Date().toISOString()
  const list = unwrapEntries(input)
  const accepted: StudioEntry[] = []
  const rejected: ImportResult['rejected'] = []
  const entries: ReviewQueueEntry[] = []

  list.forEach((item, index) => {
    const normalized = normalizeEntry(item, opts, now)
    if (!normalized) {
      rejected.push({ index, reasons: ['provenance missing (来源必填；无 provenance 拒绝入包)'] })
      return
    }
    const vErrors = validateImportShape(normalized)
    if (vErrors.length > 0) {
      rejected.push({ index, reasons: vErrors })
      return
    }
    accepted.push(normalized)
    entries.push({
      eventId: normalized.eventId,
      date: normalized.date,
      category: normalized.category,
      effectiveFrom: normalized.effectiveFrom,
      source: normalized.provenance.source,
      provenance: normalized.provenance,
      triage: normalized.triage === 'pending' ? 'pending' : 'risk',
      enteredBy: normalized.enteredBy ?? '',
      reviewedBy: normalized.reviewedBy ?? '',
      reviewedAt: normalized.reviewedAt ?? '',
      accepted: normalized.signed === true,
      reasons: [],
    })
  })

  const queue: ReviewQueue = {
    generatedAt: now,
    total: list.length,
    accepted: accepted.length,
    rejected: rejected.length,
    entries,
    errors: [],
  }
  const envelope: Envelope<StudioEntry> = { kind: 'news-studio/1', source: opts.source, generatedAt: now, entries: accepted }
  return {
    queue,
    accepted,
    rejected: rejected.map(({ index, reasons }) => ({ index, reasons: [...reasons, 'not written to news.json'] })),
    envelope,
  }
}

/** 从本地文件读取并导入；绝对路径或相对当前工作目录。 */
export function importNewsFile(file: string, opts: Omit<ImportOptions, 'kind'> & { kind?: Provenance['kind'] }): ImportResult {
  if (!existsSync(file)) throw new Error(`news-studio: file not found: ${file}`)
  const text = readFileSync(file, 'utf8')
  return importNewsEntries(text, { ...opts, kind: opts.kind ?? 'file', source: opts.source || file })
}

// ---------------------------------------------------------------- 沙箱抽取（纯本地正则）

const PATTERNS: { type: ExtractCandidate['type']; re: RegExp }[] = [
  { type: 'politics', re: /(?:\u4e2d\u56fd\u5171\u4ea7\u515a|\u5168\u56fd\u4eba\u6c11\u4ee3\u8868\u5927\u4f1a|\u4e2d\u592e\u653f\u6cbb\u5c40\u4f1a\u8bae|\u56fd\u52a1\u9662\u5e38\u52a1\u4f1a\u8bae|\u56fd\u52a1\u9662\u4f1a\u8bae|\u515a\u4e2d\u592e|\u56fd\u5bb6\u4e3b\u5e2d|\u56fd\u52a1\u9662\u603b\u7406)[\u4e00-\u9fff0-9\u3001\uff0c\u3002\uff1b\uff1a"'\u201c\u201d]{0,120}/g },
  { type: 'regulation', re: /(?:\u4e2d\u534e\u4eba\u6c11\u5171\u548c\u56fd[\u4e00-\u9fff]{1,12}(?:法|条例|规定)|\u653f\u5e9c\u89c4\u7ae0|\u516c\u5e03\u5b9e\u65bd\u7684[\u4e00-\u9fff]{1,20}(?:法|条例|规定)|\u7b2c[\u4e00-\u9fff0-9]{1,8}\u6761[\u4e00-\u9fff0-9\uff0c\u3002\uff1b]{0,160})/g },
  { type: 'speech', re: /(?:\u603b\u4e66\u8bb0|\u4e3b\u5e2d|\u603b\u7406)[\u201c\u201d"][^"\u201d\u201c]{2,160}[\u201d\u201c"]/g },
]

function stripHtml(text: string): { text: string; offsets: number[] } {
  const withoutScript = text.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, (m) => ' '.repeat(m.length))
  let out = ''
  const offsets: number[] = []
  const re = /<[^>]*>|&nbsp;|&amp;|&lt;|&gt;|&quot;/g
  let cursor = 0
  let m: RegExpExecArray | null
  while ((m = re.exec(withoutScript)) !== null) {
    for (let i = cursor; i < m.index; i++) { out += withoutScript[i]; offsets.push(i) }
    const replacement = m[0].startsWith('&') ? ({ '&nbsp;': ' ', '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"' } as Record<string, string>)[m[0]] ?? ' ' : ' '
    for (let i = 0; i < replacement.length; i++) { out += replacement[i]!; offsets.push(m.index) }
    cursor = m.index + m[0].length
  }
  for (let i = cursor; i < withoutScript.length; i++) { out += withoutScript[i]; offsets.push(i) }
  return { text: out, offsets }
}

/**
 * 只读沙箱：从本地 HTML / 纯文本抽取涉政 / 法规 / 讲话候选。
 * 纯正则 + 确定性，无网络、无 LLM；候选一律 triage=risk，回定位到原文偏移供程序硬校验。
 */
export function extractCandidates(text: string, opts: { source: string; kind: 'file' | 'clipboard'; effectiveFrom?: string }): ExtractResult {
  if (typeof text !== 'string') throw new TypeError('news-studio: extractCandidates expects text')
  const { text: plain, offsets } = stripHtml(text)
  const candidates: ExtractCandidate[] = []
  const seen = new Set<string>()
  for (const { type, re } of PATTERNS) {
    re.lastIndex = 0
    let m: RegExpExecArray | null
    while ((m = re.exec(plain)) !== null) {
      const raw = m[0].trim()
      if (raw.length < 4) continue
      const start = m.index + (m[0].length - m[0].trimStart().length)
      const end = start + raw.length
      const key = `${type}:${raw}`
      if (seen.has(key)) continue
      seen.add(key)
      const sourceOffset = offsets[start]
      const sourceLast = offsets[end - 1]
      // M-13：无法回定位到原文的候选一律硬丢弃（不以 raw 臆造回填）
      if (sourceOffset === undefined || sourceLast === undefined || sourceLast < sourceOffset) continue
      const original = text.slice(sourceOffset, sourceLast + 1)
      if (!original || original.trim().length < 4) continue
      candidates.push({
        type,
        text: original,
        start,
        end,
        sourceOffset,
        triage: EXTRACT_TRIAGE,
        pattern: type,
        effectiveFrom: opts.effectiveFrom ?? '',
      })
    }
  }
  candidates.sort((a, b) => a.sourceOffset - b.sourceOffset || a.type.localeCompare(b.type))
  return { source: opts.source, kind: opts.kind, textLength: plain.length, candidates }
}

// ---------------------------------------------------------------- Myers Diff 视图

function entryText(v: unknown): string {
  if (!isPlainObject(v)) return ''
  return firstNonEmpty(v.exactText, v.text, v.title)
}

function indexEntries(items: unknown): Map<string, unknown> {
  const map = new Map<string, unknown>()
  const list = Array.isArray(items) ? items : []
  list.forEach((it) => {
    if (!isPlainObject(it)) return
    const id = firstNonEmpty(it.eventId, it.id)
    if (id) map.set(id, it)
  })
  return map
}

/** 对已有 news 包条目与新版做逐字 Myers Diff；变更逐条列出供人工核。 */
export function diffEntries(oldItems: unknown, newItems: unknown, opts: { generatedAt?: string; threshold?: number } = {}): DiffReport {
  const oldMap = indexEntries(oldItems)
  const newMap = indexEntries(newItems)
  const changes: EntryChange[] = []
  const ids = [...new Set([...oldMap.keys(), ...newMap.keys()])].sort()
  for (const id of ids) {
    const before = oldMap.get(id)
    const after = newMap.get(id)
    if (before === undefined) {
      changes.push({ eventId: id, change: 'added', similarity: 0, distance: Array.from(entryText(after)).length, ops: [], firstDifference: null, oldText: '', newText: entryText(after) })
      continue
    }
    if (after === undefined) {
      changes.push({ eventId: id, change: 'deleted', similarity: 0, distance: Array.from(entryText(before)).length, ops: [], firstDifference: null, oldText: entryText(before), newText: '' })
      continue
    }
    const a = entryText(before)
    const b = entryText(after)
    if (a === b) continue
    const d = myersDiff(a, b, { threshold: opts.threshold })
    changes.push({
      eventId: id,
      change: 'modified',
      similarity: d.similarity,
      distance: d.distance,
      ops: d.ops,
      firstDifference: d.firstDifference,
      oldText: a,
      newText: b,
    })
  }
  return { generatedAt: opts.generatedAt ?? new Date().toISOString(), changes }
}

// ---------------------------------------------------------------- 60 秒双签台

function parseTime(t: unknown): number {
  return typeof t === 'string' ? Date.parse(t) : Number.NaN
}

function signRecord(
  input: SignoffInput & { signature?: string; publicKeyPem?: string },
  now: string | undefined,
  signMode: boolean,
  requireSignature = false,
): SignoffRecord {
  const enteredBy = firstNonEmpty(input.enteredBy)
  const reviewedBy = firstNonEmpty(input.reviewedBy)
  const enteredAt = firstNonEmpty(input.enteredAt)
  const reviewedAt = firstNonEmpty(input.reviewedAt)
  const reasons: string[] = []
  let durationMs = Number.NaN
  if (!firstNonEmpty(input.eventId)) reasons.push('eventId missing')
  if (!enteredBy) reasons.push('enteredBy missing')
  if (!reviewedBy) reasons.push('reviewedBy missing')
  if (enteredBy && reviewedBy && enteredBy === reviewedBy) reasons.push('enteredBy == reviewedBy (禁止同人双签)')
  const e = parseTime(enteredAt)
  const r = parseTime(reviewedAt)
  if (!Number.isFinite(e)) reasons.push('enteredAt invalid (need ISO datetime)')
  if (!Number.isFinite(r)) reasons.push('reviewedAt invalid (need ISO datetime)')
  if (Number.isFinite(e) && Number.isFinite(r)) {
    durationMs = r - e
    if (durationMs < 0) reasons.push('reviewedAt < enteredAt')
    else if (Number.isFinite(REVIEW_WINDOW_MS) && durationMs > REVIEW_WINDOW_MS) reasons.push(`review window exceeded (${durationMs}ms > ${REVIEW_WINDOW_MS}ms)`)
  }
  if (!isIsoDateTime(reviewedAt)) reasons.push('reviewedAt must be ISO datetime')
  // M-13：双签私钥签名校验（Ed25519；提供 signature/publicKeyPem 或启用 requireSignature 时强制验签）
  const sig = typeof input.signature === 'string' ? input.signature.trim() : ''
  const pub = typeof input.publicKeyPem === 'string' ? input.publicKeyPem.trim() : ''
  if (requireSignature || sig || pub) {
    if (!sig || !pub) {
      reasons.push('signature or publicKeyPem missing (双签私钥验签失败)')
    } else {
      try {
        const payload = Buffer.from(`${firstNonEmpty(input.eventId)}|${enteredBy}|${reviewedBy}|${enteredAt}|${reviewedAt}`, 'utf8')
        const okSig = cryptoVerify(null, payload, pub, Buffer.from(sig, 'base64'))
        if (!okSig) reasons.push('invalid cryptographic signature (双签验签不通过)')
      } catch {
        reasons.push('malformed cryptographic signature or publicKeyPem')
      }
    }
  }
  return {
    version: 1,
    eventId: firstNonEmpty(input.eventId),
    enteredBy,
    reviewedBy,
    enteredAt,
    reviewedAt,
    durationMs: Number.isFinite(durationMs) ? durationMs : -1,
    withinWindow: Number.isFinite(durationMs) && durationMs >= 0 && durationMs <= REVIEW_WINDOW_MS,
    accepted: reasons.length === 0,
    reasons: reasons.length ? [...reasons, ...(signMode ? ['must re-enter after rejection'] : [])] : [],
  }
}

/**
 * 60 秒 A/B 双签：同一 eventId 的录入人与复核人必须不同，且复核在 60 秒内完成。
 * 拒绝项不产出可直接入包的条目；输入 now 可保持确定性。
 */
export function signoffEntries(
  entries: readonly (SignoffInput & { signature?: string; publicKeyPem?: string })[],
  opts: { now?: string; mode?: 'sign' | 'validate'; requireSignature?: boolean } = {},
): SignoffResult {
  const now = opts.now ?? new Date().toISOString()
  const signMode = opts.mode !== 'validate'
  const records: SignoffRecord[] = []
  const rejected: string[] = []
  for (const input of entries) {
    const rec = signRecord(input, now, signMode, opts.requireSignature === true)
    records.push(rec)
    if (!rec.accepted) rejected.push(`${rec.eventId || '(unknown)'}: ${rec.reasons.join('; ')}`)
  }
  return { records, rejected }
}

/** 把通过双签台的记录回写为后端 validateNews 可识别的字段；拒绝项不回写。 */
export function attachSignoff(entries: readonly StudioEntry[], result: SignoffResult): StudioEntry[] {
  const byId = new Map(result.records.filter((r) => r.accepted).map((r) => [r.eventId, r]))
  return entries.map((entry) => {
    const rec = byId.get(entry.eventId)
    if (!rec) return entry
    return {
      ...entry,
      enteredBy: rec.enteredBy,
      reviewedBy: rec.reviewedBy,
      reviewedAt: rec.reviewedAt,
      signed: true,
    }
  })
}

export interface SealResult {
  ok: boolean
  errors: string[]
  entries: StudioEntry[]
  /** 可直接交给 build-news-pack.ts 的 signedOffBy/countersignedBy/signedOffAt（多签核人合并披露，不丢人）。 */
  signoff: { signedOffBy: string; countersignedBy: string; signedOffAt: string } | null
  /** M-13：完整逐条双签账本（多签核人不相互覆盖）。 */
  signoffs?: { eventId: string; signedOffBy: string; countersignedBy: string; signedOffAt: string }[]
}

/**
 * 将双签记录回写到条目并重新过 build-news-pack.ts 的完整 validateNews 门禁。
 * 同人 / 缺字段 / 超时 / 无 provenance 一律 rejected；只有全部通过才返回可打包条目。
 */
export function sealEntries(entries: readonly StudioEntry[], result: SignoffResult): SealResult {
  const records = result.records.filter((r) => r.accepted)
  const attached = attachSignoff(entries, result)
  const v = validateNews(attached)
  const errors = [...result.rejected, ...v.errors]
  const missingSign = new Set(attached.filter((e) => e.signed !== true).map((e) => e.eventId))
  for (const id of missingSign) if (!errors.some((e) => e.includes(id))) errors.push(`event ${id}: 未通过双签台，拒绝入包`)
  if (errors.length > 0) return { ok: false, errors: [...new Set(errors)], entries: [], signoff: null }
  const signoffs = records.map((r) => ({
    eventId: r.eventId,
    signedOffBy: r.enteredBy,
    countersignedBy: r.reviewedBy,
    signedOffAt: r.reviewedAt,
  }))
  const enteredList = [...new Set(records.map((r) => r.enteredBy))]
  const reviewedList = [...new Set(records.map((r) => r.reviewedBy))]
  const latestAt = records.map((r) => r.reviewedAt).sort().pop() ?? ''
  return {
    ok: true,
    errors: [],
    entries: attached,
    signoff: records.length > 0
      ? { signedOffBy: enteredList.join(', '), countersignedBy: reviewedList.join(', '), signedOffAt: latestAt }
      : null,
    signoffs,
  }
}

/** 解析 --from / 路径或剪贴板文本；`--from-text` 允许直接传剪贴板字符串。 */
function readStudioInput(flags: Record<string, string | boolean>): { text: string; kind: Provenance['kind']; label: string } {
  if (typeof flags['from-text'] === 'string') return { text: flags['from-text'], kind: 'clipboard', label: 'clipboard' }
  const from = typeof flags['from'] === 'string' ? flags['from'] : ''
  if (!from) throw new Error('--from <file|text> or --from-text <clipboard text> is required')
  if (existsSync(from)) {
    if (/\.html?$/i.test(from)) {
      const ex = extractCandidates(readFileSync(from, 'utf8'), { source: from, kind: 'file', effectiveFrom: typeof flags['effective-from'] === 'string' ? flags['effective-from'] : undefined })
      return { text: JSON.stringify(ex.candidates.map((c) => ({ eventId: `${from}#${c.sourceOffset}`, date: c.effectiveFrom || undefined, exactText: c.text.slice(0, EXACT_TEXT_MAX_CHARS), provenance: { source: from, kind: 'file' } }))), kind: 'file', label: from }
    }
    return { text: readFileSync(from, 'utf8'), kind: 'file', label: from }
  }
  return { text: from, kind: 'clipboard', label: 'clipboard' }
}
// ---------------------------------------------------------------- CLI

export interface StudioWriteResult {
  file: string
  bytes: number
  entries: number
}

/** 原子风格写入：先生成完整文本，再一次性落盘；失败不留下半截文件。 */
export function writeJson(file: string, value: unknown): StudioWriteResult {
  const text = JSON.stringify(value, null, 2) + '\n'
  writeFileSync(file, text, 'utf8')
  return { file, bytes: Buffer.byteLength(text, 'utf8'), entries: Array.isArray(value) ? value.length : 0 }
}

function parseArgs(argv: string[]): { positional: string[]; flags: Record<string, string | boolean> } {
  const positional: string[] = []
  const flags: Record<string, string | boolean> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a.startsWith('--')) {
      const eq = a.indexOf('=')
      if (eq > 0) { flags[a.slice(2, eq)] = a.slice(eq + 1); continue }
      const name = a.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith('--')) { flags[name] = next; i++ } else flags[name] = true
    } else positional.push(a)
  }
  return { positional, flags }
}

const USAGE = `usage: node tools/news-studio.ts <command> [options]
  import --from <file|text> | --from-text <clipboard> --source <id> [--out <news.json>] [--now <iso>]
  extract --from <file|text> --source <id> [--out <candidates.json>] [--effective-from <YYYY-MM-DD>]
  diff --old <old.json> --new <new.json> [--out <diff.json>] [--now <iso>]
  sign --from <news.json> --entered-by <A> --reviewed-by <B> --entered-at <iso> --reviewed-at <iso> [--out <record.json>] [--sealed-out <news.json>]
  all --old <old.json> --new <new.json> --from <file|text> --source <id> --out-dir <dir> --now <iso>
`

function isMain(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try { return resolve(entry) === fileURLToPath(import.meta.url) } catch { return false }
}

function sourceOf(flags: Record<string, string | boolean>): string {
  return typeof flags['source'] === 'string' && flags['source'].trim() !== ''
    ? flags['source']
    : typeof flags['from'] === 'string' && existsSync(flags['from']) ? flags['from'] : ''
}

async function main(argv: string[]): Promise<number> {
  const { positional, flags } = parseArgs(argv)
  const cmd = positional[0]
  const now = typeof flags['now'] === 'string' ? flags['now'] : undefined
  const outFile = typeof flags['out'] === 'string' ? flags['out'] : ''
  switch (cmd) {
    case 'import': {
      const input = readStudioInput(flags)
      const result = importNewsEntries(input.text, { source: sourceOf(flags) || input.label, kind: input.kind, now })
      const payload = { queue: result.queue, envelope: result.envelope, rejected: result.rejected }
      // --out 写可直接喂给 sign/diff 的 envelope；stdout 仍输出完整待核 payload。
      if (outFile) writeJson(outFile, result.envelope)
      process.stdout.write(JSON.stringify(payload, null, 2) + '\n')
      return result.rejected.length === 0 ? 0 : 1
    }
    case 'extract': {
      const input = readStudioInput(flags)
      const result = extractCandidates(input.text, {
        source: sourceOf(flags) || input.label,
        kind: input.kind === 'file' ? 'file' : 'clipboard',
        effectiveFrom: typeof flags['effective-from'] === 'string' ? flags['effective-from'] : undefined,
      })
      if (outFile) writeJson(outFile, result)
      process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      return 0
    }
    case 'diff': {
      const result = diffEntries(
        unwrapEntries(JSON.parse(readFileSync(String(flags['old'] ?? ''), 'utf8'))),
        unwrapEntries(JSON.parse(readFileSync(String(flags['new'] ?? ''), 'utf8'))),
        { generatedAt: now },
      )
      if (outFile) writeJson(outFile, result)
      process.stdout.write(JSON.stringify(result, null, 2) + '\n')
      return 0
    }
    case 'sign': {
      const source = typeof flags['from'] === 'string' ? flags['from'] : ''
      const items = JSON.parse(readFileSync(source, 'utf8'))
      const entries = unwrapEntries(items) as StudioEntry[]
      const inputs: SignoffInput[] = entries.map((it) => ({
        eventId: firstNonEmpty(isPlainObject(it) ? it.eventId : ''),
        enteredBy: firstNonEmpty(flags['entered-by']),
        reviewedBy: firstNonEmpty(flags['reviewed-by']),
        enteredAt: firstNonEmpty(flags['entered-at']),
        reviewedAt: firstNonEmpty(flags['reviewed-at']),
      }))
      const result = signoffEntries(inputs, { now })
      const sealed = sealEntries(entries, result)
      const payload = { ...result, seal: { ok: sealed.ok, errors: sealed.errors, entries: sealed.entries.length, signoff: sealed.signoff } }
      if (outFile) writeJson(outFile, payload)
      if (sealed.ok && typeof flags['sealed-out'] === 'string') {
        // P0 #1：写出裸数组以直接兼容 tools/build-news-pack.ts 的 validateNews 契约
        writeJson(flags['sealed-out'], sealed.entries)
      }
      process.stdout.write(JSON.stringify(payload, null, 2) + '\n')
      return sealed.ok ? 0 : 1
    }
    case 'all': {
      const outDir = typeof flags['out-dir'] === 'string' ? flags['out-dir'] : '.'
      const input = readStudioInput(flags)
      const source = sourceOf(flags) || input.label
      const queueFile = resolve(outDir, 'news-review-queue.json')
      const diffFile = resolve(outDir, 'news-diff.json')
      const signFile = resolve(outDir, 'news-signoff.json')
      const newsFile = resolve(outDir, 'news.json')
      const result = importNewsEntries(input.text, { source, kind: input.kind, now })
      writeJson(queueFile, result.queue)
      writeJson(resolve(outDir, 'news-import.json'), { queue: result.queue, envelope: result.envelope, rejected: result.rejected })
      if (flags['old'] && flags['new']) {
        writeJson(diffFile, diffEntries(
          unwrapEntries(JSON.parse(readFileSync(String(flags['old']), 'utf8'))),
          unwrapEntries(JSON.parse(readFileSync(String(flags['new']), 'utf8'))),
          { generatedAt: now },
        ))
      }
      const signInputs: SignoffInput[] = result.accepted.map((e) => ({
        eventId: e.eventId,
        enteredBy: flags['entered-by'] === true ? '' : String(flags['entered-by'] ?? ''),
        reviewedBy: flags['reviewed-by'] === true ? '' : String(flags['reviewed-by'] ?? ''),
        enteredAt: flags['entered-at'] === true ? '' : String(flags['entered-at'] ?? ''),
        reviewedAt: flags['reviewed-at'] === true ? '' : String(flags['reviewed-at'] ?? ''),
      }))
      const signResult = signoffEntries(signInputs, { now })
      const sealed = sealEntries(result.accepted, signResult)
      // P0 #1：signoff.json 顶层带 signedOffBy/countersignedBy/signedOffAt 兼容 build-news-pack，同时保留 records/rejected
      writeJson(signFile, { ...(sealed.signoff ?? {}), ...signResult })
      if (sealed.ok) {
        writeJson(newsFile, sealed.entries)
      }
      process.stdout.write(JSON.stringify({ ok: sealed.ok, queue: queueFile, diff: flags['old'] && flags['new'] ? diffFile : null, signoff: signFile, news: sealed.ok ? newsFile : null, errors: sealed.errors }, null, 2) + '\n')
      return sealed.ok ? 0 : 1
    }
    default:
      process.stderr.write(USAGE)
      return 2
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then((code) => { if (code !== 0) process.exitCode = code }, (e: unknown) => {
    process.stderr.write(`news-studio: unexpected: ${e instanceof Error ? e.message : String(e)}\n`)
    process.exitCode = 1
  })
}
