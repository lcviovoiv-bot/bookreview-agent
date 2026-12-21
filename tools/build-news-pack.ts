/**
 * tools/build-news-pack.ts —— M-K2N 时政增量包：校验 + 审签 + 打包（B2-03；v1.7 §5 / §5.1 / §5.2）。
 *
 * 输入（news.json）：数组，每条
 *   { eventId, date, category(会议|文件|讲话|人事|口径), entityRefs?, exactText, effectiveFrom,
 *     supersedes?, sourceUrl,
 *     appointments?: [{ person, position?, org, title, validFrom, validTo?, predecessor }],
 *     formulations?: [{ oldPattern, newPattern, effectiveFrom, sourceEventId }] }
 *   至少一项结构化字段（appointments 或 formulations 非空）。
 *
 * 校验（任一不过 → 拒打包，退出码 1 + stderr 列全部问题；不写任何文件）：
 *   0. 数组非空（至少一条事件）
 *   1. eventId 唯一；date / effectiveFrom 是合法 YYYY-MM-DD；category ∈ 五类；exactText 非空且 ≤400 字（AFFAIRS.entryMaxChars）；sourceUrl 非空
 *   2. appointments：person 非空；org、title 均非空（position 归一 = org·title，不能为空）；
 *      validFrom 合法、validTo 可选但须 ≥ validFrom；
 *      **重大职务变动必带 predecessor**：字段必须存在；可为 null（首任显式 null）或非空人名；
 *      缺字段（undefined）或空串 → 拒
 *   3. formulations：oldPattern / newPattern 非空且不同；effectiveFrom 合法；sourceEventId 非空
 *   4. 每日条目量 ≤40：按 date 分组 appointments + formulations 合计 ≤40 条/日（AFFAIRS.dailyEntryLimit）
 *   4a. 结构化字段双人复核：每条必须带 enteredBy / reviewedBy / reviewedAt，二人不同且 reviewedAt ≥ 事件 date；
 *       缺失 / 同人 / 复核早于录入日期 → error（拒打包）。
 *   5. 审签（A/B 角双签，全必填）：
 *        signedOffBy（A 角）、countersignedBy（B 角，必须与 A 角不同）、signedOffAt（ISO 时间）、
 *        signedOffSha256 === 内容 sha256（= packContentSha256(entriesText, originsText)，与审签人无关；
 *        可用 --dump-sha 预先算出）
 *      审签字段可在 CLI 传入（--signed-by / --countersigned-by / --signed-at / --sha）；
 *      或写在 sidecar 文件（默认 <news.json 去 .json>.signoff.json）：{ signedOffBy, countersignedBy, signedOffAt, signedOffSha256? }；
 *      给了 signedOffSha256 就必须与计算值一致。
 *
 * CLI：
 *   node tools/build-news-pack.ts <news.json> --out <file.bpkg> --key <priv.pem> --key-id <id>
 *        --version <v> --pack-id M-K2N --built-at <iso> [--min-prev-version <v>]
 *        [--signed-by A] [--countersigned-by B] [--signed-at iso] [--sha hex] [--signoff <file>] [--verify-only] [--dump-sha]
 *   --dump-sha：只打印 contentSha256（= packContentSha256(entriesText, originsText)；**与审签人无关**，
 *               只由 news.json 每条自带的 enteredBy/reviewedBy/reviewedAt 决定）并退出（校验有错则 exit 1）。
 *   --verify-only <file.bpkg> [--trust packs/trust.json]：只验签并打印 { ok, reason, packId, version, signedOff, … }，exit 0/1。
 *   --pack-id 只接受 M-K2N（news 包即 M-K2N；其它值 exit 2）。
 *
 * 也导出 buildNewsPack(opts) / validateNews(...) 给测试与 build-mock-packs 用。
 */
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BrError } from '../src/util/errors.ts'
import { PACK_IDS } from '../src/pack/types.ts'
import type { PackEntry, PackOrigin, PackId } from '../src/pack/types.ts'
import { isValidVersion } from '../src/pack/version.ts'
import { isIsoDate, isIsoDateTime, isPlainObject } from '../src/pack/validate.ts'
import { packContentSha256, verifyPack } from '../src/pack/verify.ts'
import { loadTrust } from '../src/pack/trust.ts'
import { buildPack, entriesToJsonl, originsToJsonl } from '../src/tools/build-pack.ts'
import { AFFAIRS } from '../src/config/constants.ts'
import { countChars } from '../src/util/text.ts'

export const NEWS_CATEGORIES = ['会议', '文件', '讲话', '人事', '口径'] as const
export const DAILY_ENTRY_LIMIT = AFFAIRS.dailyEntryLimit
/** exactText 单条上限（v1.7 §5.1「只存必要片段，默认 ≤400 字 / 条」） */
export const EXACT_TEXT_MAX_CHARS = AFFAIRS.entryMaxChars

export interface NewsAppointment {
  person: string
  position?: string
  org: string
  title: string
  validFrom: string
  validTo?: string | null
  /** 前任人名；首任显式 null */
  predecessor: string | null
}

export interface NewsFormulation {
  oldPattern: string
  newPattern: string
  effectiveFrom: string
  sourceEventId: string
}

export interface NewsItem {
  eventId: string
  date: string
  category: string
  entityRefs?: string[]
  exactText: string
  effectiveFrom: string
  supersedes?: string | null
  sourceUrl: string
  appointments?: NewsAppointment[]
  formulations?: NewsFormulation[]
  /** 录入人 / 复核人（A/B 角必须不同；写入 origins） */
  enteredBy?: string
  reviewedBy?: string
  /** 复核时间（ISO 8601 日期或日期时间；不得早于事件 date） */
  reviewedAt?: string
  [k: string]: unknown
}

/** position 归一：NFKC + 去空白 + 全半角统一后 `org·title`。 */
export function normalizePosition(org: unknown, title: unknown): string {
  const norm = (s: unknown): string =>
    typeof s === 'string'
      ? s.normalize('NFKC').replace(/\s+/g, '').replace(/[・•･]/g, '·').trim()
      : ''
  const o = norm(org)
  const t = norm(title)
  if (!o || !t) return ''
  return `${o}·${t}`
}

export interface NewsValidation {
  ok: boolean
  errors: string[]
  warnings: string[]
  items: NewsItem[]
}

/** 逐条校验 news.json 的数组（返回全部错误，不抛）。 */
export function validateNews(input: unknown): NewsValidation {
  const errors: string[] = []
  const warnings: string[] = []
  if (!Array.isArray(input)) return { ok: false, errors: ['news.json: root must be an array of events'], warnings, items: [] }
  if (input.length === 0) return { ok: false, errors: ['news.json: at least one event required (empty array)'], warnings, items: [] }
  const items: NewsItem[] = []
  const seenEvent = new Set<string>()
  const perDay = new Map<string, { count: number; fields: { eventId: string; field: string; index: number }[] }>()

  input.forEach((raw, i) => {
    const where = `event #${i}${isPlainObject(raw) && typeof raw.eventId === 'string' ? ` (${raw.eventId})` : ''}`
    if (!isPlainObject(raw)) { errors.push(`${where}: not an object`); return }
    const item = raw as unknown as NewsItem
    if (typeof raw.eventId !== 'string' || raw.eventId.trim() === '') errors.push(`${where}: eventId missing`)
    else if (seenEvent.has(raw.eventId)) errors.push(`${where}: duplicate eventId '${raw.eventId}'`)
    else seenEvent.add(raw.eventId)

    if (!isIsoDate(raw.date)) errors.push(`${where}: date invalid ('${String(raw.date)}', need YYYY-MM-DD)`)
    if (!(NEWS_CATEGORIES as readonly string[]).includes(String(raw.category))) {
      errors.push(`${where}: category invalid ('${String(raw.category)}', must be one of ${NEWS_CATEGORIES.join('/')})`)
    }
    if (typeof raw.exactText !== 'string' || raw.exactText.trim() === '') errors.push(`${where}: exactText missing`)
    else if (countChars(raw.exactText) > EXACT_TEXT_MAX_CHARS) {
      errors.push(`${where}: exactText too long (${countChars(raw.exactText)} chars > ${EXACT_TEXT_MAX_CHARS}; keep only the necessary excerpt — v1.7 §5.1)`)
    }
    if (!isIsoDate(raw.effectiveFrom)) errors.push(`${where}: effectiveFrom invalid ('${String(raw.effectiveFrom)}', need YYYY-MM-DD)`)
    if (typeof raw.sourceUrl !== 'string' || raw.sourceUrl.trim() === '') errors.push(`${where}: sourceUrl missing`)
    if (raw.supersedes !== undefined && raw.supersedes !== null && typeof raw.supersedes !== 'string') errors.push(`${where}: supersedes must be a string or null`)
    if (raw.entityRefs !== undefined && (!Array.isArray(raw.entityRefs) || raw.entityRefs.some((x) => typeof x !== 'string'))) errors.push(`${where}: entityRefs must be string[]`)

    const appointments = raw.appointments === undefined ? [] : raw.appointments
    const formulations = raw.formulations === undefined ? [] : raw.formulations
    if (!Array.isArray(appointments)) { errors.push(`${where}: appointments must be an array`); }
    if (!Array.isArray(formulations)) { errors.push(`${where}: formulations must be an array`) }

    if (Array.isArray(appointments)) {
      appointments.forEach((a, j) => {
        const w = `${where} appointments[${j}]`
        if (!isPlainObject(a)) { errors.push(`${w}: not an object`); return }
        const ap = a as unknown as NewsAppointment
        if (typeof ap.person !== 'string' || ap.person.trim() === '') errors.push(`${w}: person missing`)
        if (typeof ap.org !== 'string' || ap.org.trim() === '') errors.push(`${w}: org missing (position = org·title)`)
        if (typeof ap.title !== 'string' || ap.title.trim() === '') errors.push(`${w}: title missing (position = org·title)`)
        if (normalizePosition(ap.org, ap.title) === '') errors.push(`${w}: position (org·title) is empty`)
        if (ap.position !== undefined) {
          const want = normalizePosition(ap.org, ap.title)
          const given = typeof ap.position === 'string' ? ap.position.normalize('NFKC').replace(/\s+/g, '').replace(/[・•･]/g, '·').trim() : ''
          if (typeof ap.position !== 'string' || given === '') errors.push(`${w}: position must be a non-empty string when given`)
          else if (want !== '' && given !== want) errors.push(`${w}: position '${ap.position}' != org·title '${want}'`)
        }
        if (!isIsoDate(ap.validFrom)) errors.push(`${w}: validFrom invalid ('${String(ap.validFrom)}')`)
        if (ap.validTo !== undefined && ap.validTo !== null) {
          if (!isIsoDate(ap.validTo)) errors.push(`${w}: validTo invalid ('${String(ap.validTo)}')`)
          else if (isIsoDate(ap.validFrom) && ap.validTo < ap.validFrom) errors.push(`${w}: validTo ${ap.validTo} < validFrom ${ap.validFrom}`)
        }
        // 重大职务变动必带 predecessor：字段必须存在；首任显式 null；非首任给非空人名
        if (!Object.prototype.hasOwnProperty.call(a, 'predecessor') || ap.predecessor === undefined) {
          errors.push(`${w}: missing predecessor — major appointment must carry predecessor (first holder: explicit null)`)
        } else if (ap.predecessor !== null && (typeof ap.predecessor !== 'string' || ap.predecessor.trim() === '')) {
          errors.push(`${w}: predecessor must be a non-empty name or explicit null (first holder)`)
        }
      })
    }
    if (Array.isArray(formulations)) {
      formulations.forEach((f, j) => {
        const w = `${where} formulations[${j}]`
        if (!isPlainObject(f)) { errors.push(`${w}: not an object`); return }
        const fo = f as unknown as NewsFormulation
        if (typeof fo.oldPattern !== 'string' || fo.oldPattern.trim() === '') errors.push(`${w}: oldPattern missing`)
        if (typeof fo.newPattern !== 'string' || fo.newPattern.trim() === '') errors.push(`${w}: newPattern missing`)
        if (typeof fo.oldPattern === 'string' && typeof fo.newPattern === 'string' && fo.oldPattern === fo.newPattern) errors.push(`${w}: oldPattern == newPattern (no change)`)
        if (!isIsoDate(fo.effectiveFrom)) errors.push(`${w}: effectiveFrom invalid ('${String(fo.effectiveFrom)}')`)
        if (typeof fo.sourceEventId !== 'string' || fo.sourceEventId.trim() === '') errors.push(`${w}: sourceEventId missing`)
      })
    }

    const nStructured = (Array.isArray(appointments) ? appointments.length : 0) + (Array.isArray(formulations) ? formulations.length : 0)
    if (nStructured === 0) errors.push(`${where}: needs at least one structured field (appointments[] or formulations[])`)

    if (isIsoDate(raw.date) && nStructured > 0) {
      const d = perDay.get(raw.date) ?? { count: 0, fields: [] }
      d.count += nStructured
      d.fields.push({ eventId: String(raw.eventId), field: 'structured', index: nStructured })
      perDay.set(raw.date, d)
    }
    items.push(item)
  })

  for (const [day, v] of [...perDay.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (v.count > DAILY_ENTRY_LIMIT) {
      errors.push(`daily entry limit exceeded on ${day}: ${v.count} appointments+formulations > ${DAILY_ENTRY_LIMIT} (defer the rest to the next day)`)
    }
  }
  for (const it of items) {
    const who = `event ${it.eventId}`
    const enteredBy = typeof it.enteredBy === 'string' ? it.enteredBy.trim() : ''
    const reviewedBy = typeof it.reviewedBy === 'string' ? it.reviewedBy.trim() : ''
    if (enteredBy === '') errors.push(`${who}: enteredBy missing (A/B 角双人复核必填；origins.jsonl 应记录入人)`)
    if (reviewedBy === '') errors.push(`${who}: reviewedBy missing (A/B 角双人复核必填；origins.jsonl 应记复核人)`)
    if (enteredBy !== '' && reviewedBy !== '' && enteredBy === reviewedBy) errors.push(`${who}: enteredBy == reviewedBy (录入 / 复核必须不同人)`)
    if (typeof it.reviewedAt !== 'string' || it.reviewedAt.trim() === '') {
      errors.push(`${who}: reviewedAt missing (origins.jsonl 应记复核时间)`)
    } else {
      const t = it.reviewedAt.trim()
      const day = /^\d{4}-\d{2}-\d{2}$/.test(t) ? t : (isIsoDateTime(t) ? t.slice(0, 10) : '')
      if (day === '') errors.push(`${who}: reviewedAt invalid ('${it.reviewedAt}', need ISO date / datetime)`)
      else if (isIsoDate(it.date) && day < it.date) errors.push(`${who}: reviewedAt ${day} < date ${it.date} (复核早于录入日期)`)
    }
  }
  return { ok: errors.length === 0, errors, warnings, items }
}

/** news.json 数组 → 条目数组（每条事件一个 PackEntry，kind='affairs'，结构化字段放 meta 与顶层字段）。 */
export function newsToEntries(items: NewsItem[]): PackEntry[] {
  return items.map((it) => {
    const meta: Record<string, unknown> = {
      eventId: it.eventId,
      date: it.date,
      category: it.category,
      effectiveFrom: it.effectiveFrom,
      sourceUrl: it.sourceUrl,
      exactText: it.exactText,
    }
    if (it.entityRefs !== undefined) meta.entityRefs = it.entityRefs
    if (it.supersedes !== undefined) meta.supersedes = it.supersedes
    if (Array.isArray(it.appointments) && it.appointments.length > 0) {
      meta.appointments = it.appointments.map((a) => ({
        person: a.person,
        position: normalizePosition(a.org, a.title),
        org: a.org,
        title: a.title,
        validFrom: a.validFrom,
        validTo: a.validTo ?? null,
        predecessor: a.predecessor,
      }))
    }
    if (Array.isArray(it.formulations) && it.formulations.length > 0) {
      meta.formulations = it.formulations.map((f) => ({
        oldPattern: f.oldPattern,
        newPattern: f.newPattern,
        effectiveFrom: f.effectiveFrom,
        sourceEventId: f.sourceEventId,
      }))
    }
    const entry: PackEntry = {
      entryId: `mk2n:${it.eventId}`,
      packId: 'M-K2N',
      kind: 'affairs',
      text: it.exactText,
      meta,
    }
    return entry
  })
}

/** news 数组 → origins.jsonl 行（每事件一行：enteredBy / reviewedBy / reviewedAt / sourceUrl）。 */
export function newsToOrigins(items: NewsItem[], fallback: { enteredBy?: string; reviewedBy?: string; reviewedAt?: string } = {}): PackOrigin[] {
  return items.map((it) => {
    const o: PackOrigin = { entryId: `mk2n:${it.eventId}`, packId: 'M-K2N' }
    if (it.sourceUrl) o.sourceUrl = it.sourceUrl
    const enteredBy = (typeof it.enteredBy === 'string' && it.enteredBy) || fallback.enteredBy
    const reviewedBy = (typeof it.reviewedBy === 'string' && it.reviewedBy) || fallback.reviewedBy
    const reviewedAt = (typeof it.reviewedAt === 'string' && it.reviewedAt) || fallback.reviewedAt
    if (enteredBy) o.enteredBy = enteredBy
    if (reviewedBy) o.reviewedBy = reviewedBy
    if (reviewedAt) o.reviewedAt = reviewedAt
    return o
  })
}

export interface Signoff {
  signedOffBy: string
  countersignedBy: string
  signedOffAt: string
  signedOffSha256?: string
}

/** 审签校验（A/B 角双签 + 时间 + 内容 sha）。返回错误列表。 */
export function validateSignoff(signoff: Partial<Signoff> | undefined | null, contentSha256: string): string[] {
  const errors: string[] = []
  const s = (signoff ?? {}) as Partial<Signoff>
  const by = typeof s.signedOffBy === 'string' ? s.signedOffBy.trim() : ''
  const co = typeof s.countersignedBy === 'string' ? s.countersignedBy.trim() : ''
  if (!by) errors.push('signoff: signedOffBy missing (A 角审签人必填)')
  if (!co) errors.push('signoff: countersignedBy missing (B 角复核人必填，A/B 角双签)')
  if (by && co && by === co) errors.push('signoff: countersignedBy must differ from signedOffBy (A/B 角不能是同一人)')
  if (!isIsoDateTime(s.signedOffAt)) errors.push(`signoff: signedOffAt invalid ('${String(s.signedOffAt)}', need ISO datetime)`)
  if (s.signedOffSha256 !== undefined && s.signedOffSha256 !== contentSha256) {
    errors.push(`signoff: signedOffSha256 mismatch (given ${String(s.signedOffSha256)} != content ${contentSha256})`)
  }
  return errors
}

export interface BuildNewsPackOptions {
  /** news.json 路径（或已读入的数组，用 items） */
  newsFile?: string
  items?: unknown
  outFile: string
  privateKeyPem: string
  keyId: string
  version: string
  minPrevVersion?: string
  /** 仅 M-K2N（news 包固定 M-K2N；传别的值 → BrError('PACK_NEWS')） */
  packId?: PackId
  builtAt: string
  signoff?: Partial<Signoff>
  /**
   * origins 的录入/复核回退值（**内容级**，与 signoff 无关）。
   * 内容 sha256 = packContentSha256(entriesText, originsText) 只由 items 的逐条 enteredBy/reviewedBy/reviewedAt
   * 与此回退值决定，**不含任何审签字段** —— 所以先 --dump-sha 再签、再打包得到同一个 sha。
   */
  originsFallback?: { enteredBy?: string; reviewedBy?: string; reviewedAt?: string }
}

export interface BuildNewsPackResult {
  file: string
  sha256: string
  contentSha256: string
  entries: number
  manifest: unknown
}

/**
 * 校验 + 审签校验 + 打包。任何校验失败抛 BrError('PACK_NEWS'), message 内含全部问题（以 '; ' 连接）。
 * 通过则返回 { file, sha256, contentSha256, entries, manifest }。
 */
export async function buildNewsPack(opts: BuildNewsPackOptions): Promise<BuildNewsPackResult> {
  const input = opts.items !== undefined ? opts.items : JSON.parse(readFileSync(opts.newsFile!, 'utf8'))
  const v = validateNews(input)
  const items = v.items
  const packId = opts.packId ?? 'M-K2N'
  const entries = newsToEntries(items)
  const entriesText = entriesToJsonl(entries)
  // 内容 sha 与审签人无关：origins 只取 items 的逐条字段 + 内容级回退（不使用 signoff）
  const originsText = originsToJsonl(newsToOrigins(items, opts.originsFallback ?? {}))
  const contentSha = packContentSha256(entriesText, originsText)
  const signErrors = validateSignoff(opts.signoff, contentSha)
  const all = [...v.errors, ...signErrors]
  if (all.length > 0) {
    throw new BrError('PACK_NEWS', `news pack rejected (${all.length} problem(s)): ${all.join('; ')}`)
  }
  if (packId !== 'M-K2N') throw new BrError('PACK_NEWS', `buildNewsPack only builds M-K2N news packs (got packId '${String(packId)}')`)
  const signoff = opts.signoff as Signoff
  if (!isValidVersion(opts.version)) throw new BrError('PACK_NEWS', `invalid version '${opts.version}'`)
  const built = await buildPack('', {
    outFile: opts.outFile,
    keyId: opts.keyId,
    privateKeyPem: opts.privateKeyPem,
    version: opts.version,
    minPrevVersion: opts.minPrevVersion ?? '0.0.0',
    packId,
    builtAt: opts.builtAt,
    entries,
    origins: originsText,
    kind: 'affairs',
    signedOffBy: signoff.signedOffBy.trim(),
    countersignedBy: signoff.countersignedBy.trim(),
    signedOffAt: signoff.signedOffAt,
    signedOffSha256: contentSha,
  })
  return { file: built.file, sha256: built.sha256, contentSha256: contentSha, entries: entries.length, manifest: built.manifest }
}

// ---------------------------------------------------------------- CLI
/** 读私钥文件：接受裸 PEM，也接受 build-mock-packs 写的 keys/<keyId>.json（{ privateKeyPem }）。 */
export function readPrivateKeyFile(file: string): string {
  const text = readFileSync(file, 'utf8')
  if (text.trimStart().startsWith('{')) {
    const j = JSON.parse(text) as { privateKeyPem?: unknown }
    if (typeof j.privateKeyPem !== 'string') throw new BrError('PACK_NEWS', `${file}: JSON key file has no privateKeyPem`)
    return j.privateKeyPem
  }
  return text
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

function isMain(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try { return resolve(entry) === fileURLToPath(import.meta.url) } catch { return false }
}

/** 内容 sha256（与审签人无关；只由 items 的逐条 enteredBy/reviewedBy/reviewedAt 决定）。 */
export function newsContentSha256(items: NewsItem[]): { contentSha256: string; entriesText: string; originsText: string } {
  const entriesText = entriesToJsonl(newsToEntries(items))
  const originsText = originsToJsonl(newsToOrigins(items, {}))
  return { contentSha256: packContentSha256(entriesText, originsText), entriesText, originsText }
}

/** 验签一份 .bpkg（--verify-only）：返回 { ok, exitCode, report }。 */
export function verifyOnly(packFile: string, trustFile: string): { ok: boolean; report: Record<string, unknown> } {
  let trust
  try {
    trust = loadTrust(trustFile)
  } catch (e) {
    return { ok: false, report: { ok: false, reason: e instanceof Error ? e.message : String(e) } }
  }
  const r = verifyPack(packFile, trust)
  return {
    ok: r.ok,
    report: {
      ok: r.ok,
      reason: r.reason,
      code: r.code,
      packId: r.manifest?.packId,
      version: r.manifest?.version,
      signedOff: r.signedOff,
      entries: r.entries?.length,
      sha256: r.sha256,
    },
  }
}

async function main(argv: string[]): Promise<number> {
  const { positional, flags } = parseArgs(argv)

  // --verify-only <file.bpkg> [--trust <trust.json>]：只验签并打印结果（exit 0 / 1），不打包
  const verifyOnlyArg = typeof flags['verify-only'] === 'string' ? flags['verify-only'] : null
  if (verifyOnlyArg !== null || flags['verify-only'] === true) {
    const packFile = verifyOnlyArg ?? positional[0]
    if (!packFile) {
      process.stderr.write('usage: node tools/build-news-pack.ts --verify-only <file.bpkg> [--trust <trust.json>]\n')
      return 2
    }
    const trustFile = typeof flags['trust'] === 'string' ? flags['trust'] : 'packs/trust.json'
    const r = verifyOnly(packFile, trustFile)
    process.stdout.write(JSON.stringify(r.report, null, 2) + '\n')
    if (!r.ok) process.stderr.write(`build-news-pack: verify-only FAILED: ${String(r.report.reason ?? 'unknown')}\n`)
    return r.ok ? 0 : 1
  }

  const newsFile = typeof flags['news'] === 'string' ? flags['news'] : positional[0]
  if (!newsFile) {
    process.stderr.write('usage: node tools/build-news-pack.ts <news.json> --out <file.bpkg> --key <priv.pem> --key-id <id> --version <v> --built-at <iso> [--signoff <file>] [--signed-by A --countersigned-by B --signed-at iso] [--dump-sha]\n       node tools/build-news-pack.ts --verify-only <file.bpkg> [--trust packs/trust.json]\n')
    return 2
  }
  const items = JSON.parse(readFileSync(newsFile, 'utf8'))
  const v = validateNews(items)
  let signoff: Partial<Signoff> = {}
  if (typeof flags['signoff'] === 'string') {
    signoff = JSON.parse(readFileSync(flags['signoff'], 'utf8')) as Partial<Signoff>
  } else if (flags['no-signoff-sidecar'] !== true) {
    const sidecar = newsFile.replace(/\.json$/, '.signoff.json')
    if (existsSync(sidecar)) signoff = { ...(JSON.parse(readFileSync(sidecar, 'utf8')) as object), ...signoff }
  }
  for (const [k, f] of [['signedOffBy', 'signed-by'], ['countersignedBy', 'countersigned-by'], ['signedOffAt', 'signed-at'], ['signedOffSha256', 'sha']] as const) {
    if (typeof flags[f] === 'string') (signoff as Record<string, unknown>)[k] = flags[f]
  }
  // 内容 sha 与审签人无关（origins 不再回退 signedOffBy）；同一 news.json 先 --dump-sha 再打包必得同一个值
  const entries = newsToEntries(v.items)
  const entriesText = entriesToJsonl(entries)
  const originsText = originsToJsonl(newsToOrigins(v.items, {}))
  const contentSha = packContentSha256(entriesText, originsText)

  if (flags['dump-sha'] === true) {
    process.stdout.write(JSON.stringify({ contentSha256: contentSha, validationErrors: v.errors, warnings: v.warnings }, null, 2) + '\n')
    process.stderr.write('build-news-pack: contentSha256 is independent of signers (enteredBy/reviewedBy 逐条写在 news.json 里时也已计入)；直接用它做 signedOffSha256 即可，无需重复带审签 flags。\n')
    return v.errors.length === 0 ? 0 : 1
  }

  const signErrors = validateSignoff(signoff, contentSha)
  const all = [...v.errors, ...signErrors]
  if (all.length > 0) {
    process.stderr.write(`build-news-pack: REJECTED (${all.length} problem(s)):\n` + all.map((e) => `  - ${e}`).join('\n') + '\n')
    return 1
  }

  const outFile = typeof flags['out'] === 'string' ? flags['out'] : null
  const keyFile = typeof flags['key'] === 'string' ? flags['key'] : null
  if (!outFile || !keyFile) {
    process.stderr.write('build-news-pack: --out and --key are required when packing\n')
    return 2
  }
  const version = typeof flags['version'] === 'string' ? flags['version'] : '1.0.0'
  const builtAt = typeof flags['built-at'] === 'string' ? flags['built-at'] : new Date().toISOString()
  const keyId = typeof flags['key-id'] === 'string' ? flags['key-id'] : 'release-key-1'
  const minPrevVersion = typeof flags['min-prev-version'] === 'string' ? flags['min-prev-version'] : '0.0.0'
  const packId = (typeof flags['pack-id'] === 'string' ? flags['pack-id'] : 'M-K2N') as PackId
  if (!(PACK_IDS as readonly string[]).includes(packId)) {
    process.stderr.write(`build-news-pack: invalid --pack-id '${packId}'\n`)
    return 2
  }
  if (packId !== 'M-K2N') {
    process.stderr.write(`build-news-pack: --pack-id must be M-K2N (news pack) — got '${packId}'\n`)
    return 2
  }
  try {
    const r = await buildNewsPack({
      newsFile,
      outFile,
      privateKeyPem: readPrivateKeyFile(keyFile),
      keyId,
      version,
      minPrevVersion,
      packId,
      builtAt,
      signoff: signoff as Signoff,
    })
    process.stdout.write(JSON.stringify({ ok: true, file: r.file, sha256: r.sha256, contentSha256: r.contentSha256, entries: r.entries }, null, 2) + '\n')
    return 0
  } catch (e) {
    process.stderr.write(`build-news-pack: ${e instanceof Error ? e.message : String(e)}\n`)
    return 1
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then((code) => { if (code !== 0) process.exitCode = code }, (e: unknown) => {
    process.stderr.write(`build-news-pack: unexpected: ${e instanceof Error ? e.message : String(e)}\n`)
    process.exitCode = 1
  })
}
