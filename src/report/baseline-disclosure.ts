/**
 * src/report/baseline-disclosure.ts —— 替代版知识基线降级披露（M-2）。
 *
 * 从运行产物读取事实，不依赖 `run-review.ts` 透传 reportCtx：
 *   outDir/audit.json         calls.retryCalls / rerunCalls、asOf
 *   outDir/runtime.json       contextBudget.cuts（上下文裁剪）、asOf / dataAsOf
 *   outDir/quality.json       字数（Q0 兜底）
 *   outDir/kb-findings.json   stats.entriesAfterAsOf、dataAsOf、staleAtReview、packs、risk/findings
 *   outDir/coverage-*.json    K 包条目统计（kind 覆盖 / 待核占比）
 *   packsDir/installed/index.json + *.bpkg    版本 / 构建日 / 条目数 / 审签
 *
 * 固定输出「未提供（非 mock 包）」占位（不输出空），报告 §1.2 与 §12 使用同一份结构。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { zipRead } from '../util/zip.ts'
import type { ReportPackVersion } from './types.ts'
import { packLabel } from './labels.ts'

const MISSING = '未提供（非 mock 包）'

export interface BaselinePackVersion extends ReportPackVersion {
  /** 包数据基准日（YYYY-MM-DD；mock 包固定 builtAt 日期） */
  dataAsOf: string
  entries: number
  entryCounts: Record<string, number>
  signedOff: boolean
  sha256?: string
}

export interface BaselineCoverageFive {
  label: string
  count: number
  target: number
  gap: number
}

export interface BaselineDisclosure {
  available: boolean
  asOf: string
  dataAsOf: string
  dataAsOfAgeDays: number | null
  dataAsOfWarn: boolean
  dataAsOfStale: boolean
  packVersions: BaselinePackVersion[]
  k2Five: BaselineCoverageFive[]
  /** 待核 / 涉政条目总数（0–1；无数据 → null） */
  k2PendingRatio: number | null
  k2PendingText: string
  dictionaryEntries: number
  dictionaryPending: number
  dictionaryText: string
  entriesAfterAsOf: number
  retryCalls: number
  rerunCalls: number
  contextCuts: number
  contextCutChars: number
  contextBudgetText: string
  /** 替代版基线缺口摘要（≤6 条） */
  gaps: string[]
  procurementAdvice: string
  warnings: string[]
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    if (!existsSync(path)) return null
    const v: unknown = JSON.parse(readFileSync(path, 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null
  } catch { return null }
}

function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function str(v: unknown): string {
  return typeof v === 'string' && v.trim() !== '' ? v : ''
}

function firstNum(obj: Record<string, unknown>, keys: string[]): number | null {
  for (const k of keys) {
    const v = num(obj[k])
    if (v !== null) return v
  }
  return null
}

function firstStr(obj: Record<string, unknown>, keys: string[]): string {
  for (const k of keys) {
    const v = str(obj[k])
    if (v !== '') return v
  }
  return ''
}

/** 从 bpkg 的 entries.jsonl.gz 统计 kind（只读 zip 成员，不落盘）。 */
function packEntryCounts(file: string): Record<string, number> {
  const counts: Record<string, number> = {}
  try {
    const buf = readFileSync(file)
    const member = zipRead(buf).find((e) => e.name === 'entries.jsonl.gz')
    if (!member) return counts
    const text = gunzipSync(member.data).toString('utf8')
    for (const line of text.split('\n')) {
      if (!line.trim()) continue
      const row: unknown = JSON.parse(line)
      if (!row || typeof row !== 'object') continue
      const kind = String((row as Record<string, unknown>)['kind'] ?? '?')
      counts[kind] = (counts[kind] ?? 0) + 1
    }
  } catch { /* 坏包不抛，按缺字段披露 */ }
  return counts
}

/** K2 五类覆盖率：kind → 首版目标（v1.7 §5）。 */
const K2_TARGETS: readonly [string, string, number][] = [
  ['person', '领导人姓名', 500],
  ['position', '领导人职务', 300],
  ['ordering', '排序组', 50],
  ['org', '机构 / 会议 / 文件全称', 2_000],
  ['speech', '讲话 / 文献片段', 300],
]

function locatePack(packsDir: string, packId: string, file: string, sha256: string): string {
  const candidates = [join(packsDir, file), join(packsDir, 'installed', file)]
  for (const p of candidates) if (existsSync(p)) return p
  if (packsDir) {
    try {
      for (const name of readdirSync(packsDir).sort()) {
        if (name.startsWith(`${packId}-`) && name.endsWith('.bpkg')) return join(packsDir, name)
      }
    } catch { /* ignore */ }
    try {
      for (const name of readdirSync(join(packsDir, 'installed')).sort()) {
        if (name.startsWith(`${packId}-`) && name.endsWith('.bpkg')) return join(packsDir, 'installed', name)
      }
    } catch { /* ignore */ }
  }
  void sha256
  return ''
}

function collectPackVersions(packsDir: string, kbPacks: Record<string, unknown>[]): BaselinePackVersion[] {
  const index = readJson(join(packsDir, 'installed', 'index.json'))
  const installed = index && typeof index.installed === 'object' && index.installed !== null
    ? index.installed as Record<string, Record<string, unknown>>
    : {}
  const out: BaselinePackVersion[] = []
  const ids = [...new Set([...Object.keys(installed).sort(), ...kbPacks.map((p) => str(p['packId'])).filter(Boolean)])]
  for (const packId of ids) {
    const rec = installed[packId] ?? {}
    const kb = kbPacks.find((p) => str(p['packId']) === packId) ?? {}
    const builtAt = firstStr(rec, ['builtAt']) || firstStr(kb, ['builtAt']) || MISSING
    const version = firstStr(rec, ['version']) || firstStr(kb, ['version']) || MISSING
    const sha256 = firstStr(rec, ['sha256'])
    const file = firstStr(rec, ['file'])
    const bpkg = locatePack(packsDir, packId, file, sha256)
    const counts = bpkg ? packEntryCounts(bpkg) : {}
    const entries = firstNum(rec, ['entries']) ?? firstNum(kb, ['entries']) ?? (Object.keys(counts).length ? Object.values(counts).reduce((a, b) => a + b, 0) : null)
    out.push({
      packId,
      version,
      builtAt,
      signedOff: typeof rec['signedOff'] === 'boolean' ? rec['signedOff'] : kb['signedOff'] === true,
      dataAsOf: builtAt === MISSING ? MISSING : builtAt.slice(0, 10),
      entries: entries ?? 0,
      entryCounts: counts,
      sha256: sha256 || undefined,
    })
  }
  return out
}

/** 从产物文件读取替代版知识基线披露（缺字段显式标「未提供（非 mock 包）」）。 */
export function collectBaselineDisclosure(outDir: string, packsDir: string): BaselineDisclosure {
  const audit = readJson(join(outDir, 'audit.json')) ?? {}
  const runtime = readJson(join(outDir, 'runtime.json')) ?? {}
  const quality = readJson(join(outDir, 'quality.json')) ?? {}
  const kb = readJson(join(outDir, 'kb-findings.json')) ?? {}
  const stats = (kb.stats && typeof kb.stats === 'object' && !Array.isArray(kb.stats)) ? kb.stats as Record<string, unknown> : {}
  const kbPacks = Array.isArray(stats['packs']) ? stats['packs'].filter((p): p is Record<string, unknown> => !!p && typeof p === 'object') : []
  const warnings: string[] = []

  const asOf = firstStr(audit, ['asOf']) || firstStr(stats, ['asOf']) || MISSING
  const dataAsOfRaw = firstStr(kb, ['dataAsOf']) || firstStr(stats, ['dataAsOf']) || firstStr(runtime, ['dataAsOf'])
  const dataAsOf = dataAsOfRaw !== '' ? dataAsOfRaw.slice(0, 10) : MISSING
  const effectiveNow = firstStr(stats, ['effectiveNow']) || asOf
  let dataAsOfAgeDays: number | null = null
  if (/^\d{4}-\d{2}-\d{2}$/.test(dataAsOf) && /^\d{4}-\d{2}-\d{2}$/.test(effectiveNow)) {
    const a = Date.parse(dataAsOf + 'T00:00:00Z'), b = Date.parse(effectiveNow + 'T00:00:00Z')
    if (!Number.isNaN(a) && !Number.isNaN(b)) dataAsOfAgeDays = Math.round((b - a) / 86400000)
  }
  const dataAsOfWarn = dataAsOfAgeDays !== null && dataAsOfAgeDays > 7
  const dataAsOfStale = dataAsOfAgeDays !== null && dataAsOfAgeDays > 14
  if (dataAsOfStale) warnings.push(`dataAsOf 距今 ${dataAsOfAgeDays} 天（>14 天）：时政基线 stale，涉政结论强制待核`)
  else if (dataAsOfWarn) warnings.push(`dataAsOf 距今 ${dataAsOfAgeDays} 天（>7 天）：首页告警，建议刷新 ${packLabel('M-K2N')}`)

  const packVersions = collectPackVersions(packsDir, kbPacks)
  const k2 = packVersions.find((p) => p.packId === 'M-K2')
  const k2Counts = k2?.entryCounts ?? {}
  const k2Five = K2_TARGETS.map(([kind, label, target]) => {
    const count = k2Counts[kind] ?? 0
    return { label, count, target, gap: Math.max(0, target - count) }
  })
  const allKbItems = [
    ...(Array.isArray(kb['findings']) ? kb['findings'] : []),
    ...(Array.isArray(kb['riskItems']) ? kb['riskItems'] : []),
  ].filter((f): f is Record<string, unknown> => !!f && typeof f === 'object')
  const isK2 = (f: Record<string, unknown>): boolean => {
    const id = String(f['packId'] ?? '')
    const basis = f['basis']
    const basisPack = basis && typeof basis === 'object' ? String((basis as Record<string, unknown>)['packId'] ?? '') : ''
    return id === 'M-K2' || basisPack === 'M-K2'
  }
  const k2Items = allKbItems.filter(isK2)
  const k2Total = k2Items.length
  const k2All = k2Items.length > 0 ? Math.max(...k2Items.map((f) => Math.max(num(f['entriesScanned']) ?? 0, num(f['entriesTotal']) ?? 0)), k2Total) : 0
  const k2PendingRatio = k2All > 0 ? k2Total / k2All : null
  const k2PendingText = k2All > 0
    ? `${k2Total} / ${k2All}（${k2PendingRatio === null ? '0.0' : (k2PendingRatio * 100).toFixed(1)}%）`
    : MISSING

  const k1 = packVersions.find((p) => p.packId === 'M-K1')
  const dictionaryEntries = k1?.entryCounts['definition'] ?? 0
  const dictionaryPending = allKbItems.filter((f) => String(f['packId'] ?? '') === 'M-K1' && String(f['ruleTag'] ?? '') === 'definition_non_authoritative').length
  const dictionaryText = dictionaryEntries > 0 ? `${dictionaryEntries} 条（非权威待核 ${dictionaryPending} 条）` : MISSING

  const entriesAfterAsOf = firstNum(stats, ['entriesAfterAsOf']) ?? 0
  const calls = audit['calls'] && typeof audit['calls'] === 'object' && !Array.isArray(audit['calls'])
    ? audit['calls'] as Record<string, unknown>
    : {}
  const retryCalls = firstNum(calls, ['retryCalls']) ?? firstNum(audit, ['realHttpRetries']) ?? 0
  const rerunCalls = firstNum(calls, ['rerunCalls']) ?? 0

  const budget = runtime['contextBudget'] && typeof runtime['contextBudget'] === 'object' && !Array.isArray(runtime['contextBudget'])
    ? runtime['contextBudget'] as Record<string, unknown>
    : {}
  const cuts = Array.isArray(budget['cuts']) ? budget['cuts'] : []
  let contextCutChars = 0
  for (const c of cuts) {
    if (!c || typeof c !== 'object') continue
    const r = c as Record<string, unknown>
    contextCutChars += firstNum(r, ['chars', 'cutChars', 'removedChars']) ?? 0
  }
  const total = num(budget['totalChars'])
  const contextBudgetText = cuts.length === 0 && total === null
    ? MISSING
    : `预算 ${total ?? MISSING} 字符；裁剪 ${cuts.length} 次 / ${contextCutChars} 字符`

  const gaps: string[] = []

  if (k1 && dictionaryEntries < 30_000) gaps.push(`辞书 definition 覆盖 ${dictionaryEntries}/30,000`)
  if (dataAsOfStale) gaps.push(`时政 dataAsOf 超期 ${dataAsOfAgeDays} 天（>14）`)
  if (k2PendingRatio !== null && k2PendingRatio > 0.30) gaps.push(`待核占比 ${(k2PendingRatio * 100).toFixed(1)}% 超过 30%`)
  if (gaps.length === 0) gaps.push('替代版基线覆盖达标（开发期合成条目仅用于机制拟合，非权威数据）')

  const procurementAdvice = gaps.some((g) => g.includes('缺口') || g.includes('超期') || g.includes('超过 30%'))
    ? `建议采购 ${packLabel('M-K2')} 增强包或补社内规范；未覆盖条目一律进待核，不改变红线。`
    : '当前替代版基线达首版计数底线；权威语料仍需采购 / 人审入库后方可用于终判。'

  return {
    available: packVersions.length > 0,
    asOf,
    dataAsOf,
    dataAsOfAgeDays,
    dataAsOfWarn,
    dataAsOfStale,
    packVersions,
    k2Five,
    k2PendingRatio,
    k2PendingText,
    dictionaryEntries,
    dictionaryPending,
    dictionaryText,
    entriesAfterAsOf,
    retryCalls,
    rerunCalls,
    contextCuts: cuts.length,
    contextCutChars,
    contextBudgetText,
    gaps,
    procurementAdvice,
    warnings,
  }
}

/** 稳定序列化为表格行（render-md / render-html 共用）。 */
export function baselineDisclosureRows(d: BaselineDisclosure): [string, string][] {
  const rows: [string, string][] = [
    ['基准日（asOf）', d.asOf],
    ['时政资料基准日（dataAsOf）', d.dataAsOf],
    ['dataAsOf 距评审日', d.dataAsOfAgeDays === null ? MISSING : `${d.dataAsOfAgeDays} 天${d.dataAsOfStale ? '（>14 天，stale）' : d.dataAsOfWarn ? '（>7 天，告警）' : ''}`],
    [`${packLabel('M-K2')} 待核 / 涉政条目`, d.k2PendingText],
    ['辞书基线覆盖 / 待核', d.dictionaryText],
    ['晚于基准日条目数', String(d.entriesAfterAsOf)],
    ['调用重试 / 补跑次数', `${d.retryCalls} / ${d.rerunCalls}`],
    ['上下文裁剪', d.contextBudgetText],
  ]
  for (const p of d.packVersions) {
    rows.push([`知识包 ${packLabel(p.packId)}`, `版本 ${p.version}；builtAt ${p.builtAt}；dataAsOf ${p.dataAsOf}；条目 ${p.entries}${p.signedOff ? '；已审签' : '；未审签'}`])
  }
  return rows
}
