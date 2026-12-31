/**
 * tests/kb.test.ts —— B2-04 K 包字面检查器验收测试（node:test + node:assert）。
 *
 * 自造 BookMap 字面量与 LoadedPack 对象（不必真的签名加载）；不依赖 packs/ 下的构建产物。
 * 覆盖：
 *   1. M-K2 涉政：person / position / org / speech 正反例；命中形状（origin rule_k / pending / suspected / ≤ MAJOR /
 *      certain / compliance / basis.pack 必带 / confirmSeverity BLOCKER）；同日同一 position 多条记录按 asOf 择在位者；
 *      effectiveFrom > asOf 的条目不作为依据；缺 effectiveFrom 的 M-K2 条目跳过并计 entriesMissingDate。
 *   2. M-K3 法规：名称 / 文号 / 条款号（已记载）/ 条款号落空 / 废止 / 被取代。
 *   3. M-K1 规范词 / 异形词 / 辞书 definition 基线：definition → origin rule / 非确认 advice / suspected +
 *      MINOR + single_pass +「非权威释义，待核辞书」必现、不得 error/BLOCKER。
 *   4. M-K1 纪年 / 地名：era_mismatch（相差 ≥1 年 → confirmSeverity BLOCKER）正反例；
 *      place_admin_error（层级 / 归属矛盾 → BLOCKER）正反例；其余 MAJOR。
 *   5. M-K2N：P1 正例（可算且 holder != claim）、P1 反例（holder == claim 不命中）、任职链缺口（计 chainGaps、不命中）、
 *      claimsNotExtracted（有 appointments 无 claim → 不命中 P1、强制 risk、计 N）、P2 正例、P2 引述过滤（引号内 /
 *      引述标记+引号 → 只进 risk）、「原/以前/过去/曾」单独出现不触发过滤、exactText 不作裁决、
 *      supersedes 旧表述命中、未审签包不产出 rule_k 只进 risk、stale>14 天 → 涉政类 rule_k 降为 risk、
 *      >7 天 ≤14 天 warn 不降级、asOf < effectiveFrom 不命中。
 *   6. basis.pack 必带且 effectiveFrom 按包校验（M-K2/M-K2N/M-K3 非空；M-K1/M-K4 null）。
 *   7. 全局不变量：old === block.text.slice(charStart,charEnd)；excluded 块不扫；确定性（两次 JSON 相同）；
 *      rule_k 恒 confirmState pending / triage suspected / severity ≤ MAJOR（辞书 definition 为独立非确认 advice 例外）；
 *      stats 计数与 byRuleId / byPack 一致。
 *   8. 验收后加固（task-29 / D-1…D-7）：
 *      D-1 条款号就近归属（跨法规不再误报）；D-2 无条款元数据的条目不做存在性判定（不报落空，只 warn）；
 *      D-3 纪年只认紧邻括注年份或同句无其他纪年时的年份（相邻年份不再误报 era_mismatch）；
 *      D-4 P2 引述过滤收紧（引号区间须紧邻 oldPattern 且紧贴标记短语）；D-5 P1 no-data 也计 chainGaps 并 warn；
 *      D-6 kb 告警文案不含禁语「不存在」；D-7 position 命中后抑制同块被包含的 org 命中。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { BookBlock, BookMap, Severity } from '../src/contracts.ts'
import type { LoadedPack, PackEntry, PackManifest } from '../src/pack/types.ts'
import type { Claim } from '../src/structure/claims.ts'
import { extractClaims } from '../src/structure/claims.ts'
import { loadPack } from '../src/pack/load.ts'
import { loadTrust } from '../src/pack/trust.ts'
import { buildMockPacks } from '../tools/build-mock-packs.ts'
import {
  checkKb,
  holderOf,
  isQuoteFiltered,
  quotedRanges,
  attributeArticleToLaw,
  validateCandidates,
  DEFINITION_LABEL,
  KB_CHECKER_ID,
  KB_CATEGORY,
} from '../src/mechanical/kb/index.ts'
import type { KbFinding, KbResult } from '../src/mechanical/kb/index.ts'

// ---------------------------------------------------------------- fixture builders

const BUILT = '2026-01-15T00:00:00.000Z'

function mkBlock(i: number, text: string, extra: Partial<BookBlock> = {}): BookBlock {
  const id = `ch01.b${String(i + 1).padStart(3, '0')}`
  return { blockId: id, chapterId: 'ch01', type: 'paragraph', text, bookStart: 0, bookEnd: text.length, ...extra }
}

function mkBm(blocks: BookBlock[]): BookMap {
  return {
    schemaVersion: 'bookreview/1.7',
    source: 'md',
    sourcePath: 'x.md',
    sourceSha256: '0'.repeat(64),
    bookId: 'test-book',
    title: 'T',
    chapters: [{ chapterId: 'ch01', title: '一', blockIds: blocks.map((b) => b.blockId), charCount: blocks.reduce((n, b) => n + b.text.length, 0) }],
    blocks,
    notes: [],
  }
}

function mkEntry(entryId: string, packId: string, kind: string, text: string | undefined, pattern: string | undefined, meta: Record<string, unknown>): PackEntry {
  return { entryId, packId, kind, ...(text !== undefined ? { text } : {}), ...(pattern !== undefined ? { pattern } : {}), meta }
}

function mkPack(packId: string, entries: PackEntry[], opts: { version?: string; builtAt?: string; signedOff?: boolean } = {}): LoadedPack {
  const version = opts.version ?? '1.0.0'
  const builtAt = opts.builtAt ?? BUILT
  const manifest: PackManifest = {
    packId: packId as PackManifest['packId'],
    version,
    minPrevVersion: '0.0.0',
    builtAt,
    entries: entries.length,
    sha: {},
  }
  return {
    file: `/tmp/${packId}-${version}.bpkg`,
    manifest,
    entries,
    origins: [],
    signedOff: opts.signedOff ?? true,
    packId: packId as LoadedPack['packId'],
    version,
  }
}

/** M-K2 涉政小包。 */
function k2Pack(extra: { signedOff?: boolean } = {}): LoadedPack {
  return mkPack('M-K2', [
    mkEntry('mk2:person:001', 'M-K2', 'person', '张建国', undefined, { effectiveFrom: '2024-01-01', note: '现任' }),
    mkEntry('mk2:position:001', 'M-K2', 'position', '某大学·校长', undefined, {
      effectiveFrom: '2024-01-01', person: '张建国', org: '某大学', title: '校长', position: '某大学·校长', validFrom: '2024-01-01', validTo: null,
    }),
    mkEntry('mk2:position:002', 'M-K2', 'position', '某大学·校长', undefined, {
      effectiveFrom: '2020-01-01', person: '陈思远', org: '某大学', title: '校长', position: '某大学·校长', validFrom: '2020-01-01', validTo: '2024-01-01',
    }),
    mkEntry('mk2:org:001', 'M-K2', 'org', '全国高校教学工作会议', '全国高校教学工作会议', { effectiveFrom: '2024-01-01', short: '教学工作会议' }),
    mkEntry('mk2:speech:001', 'M-K2', 'speech', '坚持把立德树人作为根本任务', undefined, { effectiveFrom: '2024-09-01', source: '某大学 2024 年开学典礼讲话' }),
    mkEntry('mk2:future:001', 'M-K2', 'person', '未来人名', undefined, { effectiveFrom: '2030-01-01' }),
  ], { signedOff: extra.signedOff ?? true })
}

/** M-K3 法规小包。 */
function k3Pack(): LoadedPack {
  return mkPack('M-K3', [
    mkEntry('mk3:law:001', 'M-K3', 'law', '中华人民共和国著作权法', '中华人民共和国主席令第六十二号', {
      effectiveFrom: '2021-06-01', docNo: '中华人民共和国主席令第六十二号', article: '第二十四条（合理使用）',
      status: '现行有效', lawName: '中华人民共和国著作权法', articles: ['第二十四条', '第二十五条'],
    }),
    mkEntry('mk3:law:002', 'M-K3', 'law', '某废止条例', '国务院令第 1 号', {
      effectiveFrom: '2002-02-01', docNo: '国务院令第 1 号', article: '第十条', status: '已废止', lawName: '某废止条例',
    }),
    mkEntry('mk3:law:003', 'M-K3', 'law', '某旧版办法', '某部令第 9 号', {
      effectiveFrom: '2010-01-01', docNo: '某部令第 9 号', article: '第三条', status: '现行有效', lawName: '某旧版办法', supersededBy: '某新版办法',
    }),
  ])
}

/** M-K1 规范 / 纪年 / 地名 / 辞书小包。 */
function k1Pack(): LoadedPack {
  return mkPack('M-K1', [
    mkEntry('mk1:norm_word:001', 'M-K1', 'norm_word', '其它', '其他', { effectiveFrom: null, note: '推荐「其他」' }),
    mkEntry('mk1:heteronym:001', 'M-K1', 'heteronym', '惟一', '唯一', { effectiveFrom: null, note: '异形词' }),
    mkEntry('mk1:definition:001', 'M-K1', 'definition', '觊觎', '非分地希望得到（不应得到的东西）。', {
      effectiveFrom: null, source: 'non_authoritative', authority: 'non_authoritative', label: DEFINITION_LABEL,
      definition: '非分地希望得到（不应得到的东西）。', requireConfirm: true,
    }),
    mkEntry('mk1:era:001', 'M-K1', 'era', '乾隆四十年', '1775年', { effectiveFrom: null, note: '年号→公元（乾隆元年=1736）' }),
    mkEntry('mk1:place:001', 'M-K1', 'place', '北平', '北京（1928–1949 称北平；1949-09-27 复称北京）', { effectiveFrom: null }),
    mkEntry('mk1:place:002', 'M-K1', 'place', '浦东', '上海市浦东新区', { effectiveFrom: null, parent: '上海市', level: '区' }),
  ])
}

/** M-K2N 时政包（已审签）：ev1 = 某大学·校长 王明（2020-01-01 起，predecessor null）。 */
function k2nPack(opts: { signedOff?: boolean; builtAt?: string; entries?: PackEntry[] } = {}): LoadedPack {
  const entries = opts.entries ?? [
    mkEntry('mk2n:ev-1', 'M-K2N', 'affairs', '2026年1月15日，某大学召开干部大会，宣布王明任某大学校长。', undefined, {
      eventId: 'ev-1', date: '2026-01-15', category: '人事', effectiveFrom: '2020-01-01', sourceUrl: 'https://example.gov.cn/1',
      exactText: '2026年1月15日，某大学召开干部大会，宣布王明任某大学校长。',
      appointments: [{ person: '王明', position: '某大学·校长', org: '某大学', title: '校长', validFrom: '2020-01-01', validTo: null, predecessor: null }],
      formulations: [{ oldPattern: '某大学校长由王明担任', newPattern: '王明任某大学校长', effectiveFrom: '2020-01-01', sourceEventId: 'ev-1' }],
    }),
    mkEntry('mk2n:ev-2', 'M-K2N', 'affairs', '某研究院 2026 年工作会议强调坚持高质量发展。', undefined, {
      eventId: 'ev-2', date: '2026-01-15', category: '口径', effectiveFrom: '2026-01-15', sourceUrl: 'https://example.gov.cn/2',
      exactText: '某研究院 2026 年工作会议强调坚持高质量发展。',
      appointments: [{ person: '李海燕', position: '某研究院·院长', org: '某研究院', title: '院长', validFrom: '2026-01-15', validTo: null, predecessor: '王立新' }],
      formulations: [{ oldPattern: '又快又好发展', newPattern: '高质量发展', effectiveFrom: '2026-01-15', sourceEventId: 'ev-2' }],
    }),
  ]
  return mkPack('M-K2N', entries, { signedOff: opts.signedOff ?? true, builtAt: opts.builtAt ?? '2026-01-15T00:00:00.000Z' })
}

const OPTS = { asOf: '2026-01-20', effectiveNow: '2026-01-20' }

function run(blocks: BookBlock[], packs: LoadedPack[], extra: { asOf?: string; effectiveNow?: string; claims?: Claim[] } = {}): KbResult {
  return checkKb(mkBm(blocks), packs, { asOf: extra.asOf ?? OPTS.asOf, effectiveNow: extra.effectiveNow ?? OPTS.effectiveNow, ...(extra.claims ? { claims: extra.claims } : {}) })
}

function byRule(r: KbResult, ruleId: string): KbFinding[] {
  return r.findings.filter((f) => f.ruleId === ruleId)
}

function assertInvariants(bm: BookMap, r: KbResult): void {
  const textOf = new Map(bm.blocks.map((b) => [b.blockId, b.text]))
  for (const f of [...r.findings, ...r.riskItems]) {
    // M-5：辞书 definition 是独立非确认 advice 路径，不适用 rule_k 的 pending 不变量。
    const definitionAdvice = f.ruleTag === 'definition_non_authoritative'
    assert.equal(f.checkerId, KB_CHECKER_ID)
    assert.equal(f.category, KB_CATEGORY)
    if (f.blockId === '') {
      assert.equal(f.old, '')
      continue
    }
    const t = textOf.get(f.blockId)
    assert.ok(t !== undefined, `block ${f.blockId} must exist`)
    assert.ok(Number.isInteger(f.charStart) && Number.isInteger(f.charEnd))
    assert.ok(f.charStart >= 0 && f.charEnd <= t.length && f.charEnd > f.charStart, `range ok for ${f.ruleId}`)
    assert.equal(f.old, t.slice(f.charStart, f.charEnd), `old must equal slice (${f.ruleId} ${f.old})`)
    assert.ok(f.basis && typeof f.basis.packId === 'string' && f.basis.packId !== '')
    assert.ok(typeof f.basis.packVersion === 'string' && f.basis.packVersion !== '')
    assert.ok(typeof f.basis.entryId === 'string' && f.basis.entryId !== '')
    assert.ok(typeof f.basis.refText === 'string' && f.basis.refText !== '')
    assert.ok(typeof f.basis.packBuiltAt === 'string' && f.basis.packBuiltAt !== '')
    assert.ok('effectiveFrom' in f.basis && 'supersedes' in f.basis)
    if (['M-K2', 'M-K2N', 'M-K3'].includes(f.basis.packId)) assert.ok(typeof f.basis.effectiveFrom === 'string' && f.basis.effectiveFrom !== '', `${f.basis.packId} effectiveFrom must be non-empty`)
    if (['M-K1', 'M-K4'].includes(f.basis.packId)) assert.equal(f.basis.effectiveFrom, null)
  }
  for (const f of r.findings) {
    if (f.ruleTag === 'definition_non_authoritative') {
      assert.equal(f.origin, 'rule')
      assert.equal(f.confirmState, undefined)
      assert.equal(f.confirmSeverity, undefined)
      assert.equal(f.newText, undefined)
      assert.equal(f.severity, 'MINOR')
      continue
    }
    assert.equal(f.origin, 'rule_k')
    assert.equal(f.confirmState, 'pending')
    assert.equal(f.triage, 'suspected')
    const rank: Severity[] = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'SUGGESTION']
    assert.ok(rank.indexOf(f.severity) >= rank.indexOf('MAJOR'), `rule_k severity ≤ MAJOR (got ${f.severity})`)
    assert.ok(f.confirmSeverity !== undefined, 'confirmSeverity must be present on rule_k')
    assert.ok(f.note === undefined || typeof f.note === 'string')
  }
  for (const f of r.riskItems) {
    assert.equal(f.origin, 'model')
    assert.equal(f.triage, 'risk')
    assert.equal(f.confidence, 'human')
    assert.equal(f.severity, 'SUGGESTION')
    assert.equal(f.confirmState, undefined)
    assert.equal(f.confirmSeverity, undefined)
  }
}

// ================================================================ 1. M-K2 涉政

test('M-K2：person / position / org / speech 逐字命中 → rule_k 形状正确', () => {
  const blocks = [
    mkBlock(0, '张建国在某大学担任某大学校长。'),
    mkBlock(1, '他说：“坚持把立德树人作为根本任务。”'),
    mkBlock(2, '全国高校教学工作会议在京召开。'),
    mkBlock(3, '与涉政无关的一段普通文字，没有任何名录字面。'),
  ]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [k2Pack()], OPTS)
  assertInvariants(bm, r)

  const person = byRule(r, 'KB-MK2-PERSON')
  assert.equal(person.length, 1)
  assert.equal(person[0]!.ruleTag, 'person_mention')
  assert.equal(person[0]!.blockId, 'ch01.b001')
  assert.equal(person[0]!.old, '张建国')
  assert.equal(person[0]!.origin, 'rule_k')
  assert.equal(person[0]!.confirmState, 'pending')
  assert.equal(person[0]!.triage, 'suspected')
  assert.equal(person[0]!.severity, 'MAJOR')
  assert.equal(person[0]!.confirmSeverity, 'BLOCKER')
  assert.equal(person[0]!.confidence, 'certain')
  assert.equal(person[0]!.category, 'compliance')
  assert.equal(person[0]!.basis.packId, 'M-K2')
  assert.equal(person[0]!.basis.packVersion, '1.0.0')
  assert.equal(person[0]!.basis.entryId, 'mk2:person:001')
  assert.equal(person[0]!.basis.refText, '张建国')
  assert.equal(person[0]!.basis.effectiveFrom, '2024-01-01')
  assert.equal(person[0]!.basis.packBuiltAt, BUILT)
  assert.equal(person[0]!.basis.supersedes, null)

  // position：同一 position 两条记录 → asOf=2026-01-20 在位者 = 张建国（2024-01-01 起），只出 1 条
  const pos = byRule(r, 'KB-MK2-POSITION')
  assert.equal(pos.length, 1)
  assert.equal(pos[0]!.old, '某大学校长')
  assert.equal(pos[0]!.basis.entryId, 'mk2:position:001')
  assert.equal(pos[0]!.ruleTag, 'position_mention')

  // org：全称 + 别名都扫，同一位置只出 1 条（不重叠）
  const org = byRule(r, 'KB-MK2-ORG')
  assert.equal(org.length, 1)
  assert.equal(org[0]!.old, '全国高校教学工作会议')

  const speech = byRule(r, 'KB-MK2-SPEECH')
  assert.equal(speech.length, 1)
  assert.equal(speech[0]!.old, '坚持把立德树人作为根本任务')
  assert.equal(speech[0]!.ruleTag, 'speech_quote')
  assert.equal(speech[0]!.blockId, 'ch01.b002')
  assert.ok(speech[0]!.message.includes('某大学 2024 年开学典礼讲话'))

  // 普通段 0 命中
  assert.equal(r.findings.filter((f) => f.blockId === 'ch01.b004').length, 0)
})

test('M-K2：position 按 asOf 择在位者（asOf 在 陈思远 任期 → 命中 陈思远 那条）', () => {
  const blocks = [mkBlock(0, '他于2022年任某大学校长。')]
  const r = run(blocks, [k2Pack()], { asOf: '2022-06-01', effectiveNow: '2022-06-01' })
  const pos = byRule(r, 'KB-MK2-POSITION')
  assert.equal(pos.length, 1)
  assert.equal(pos[0]!.basis.entryId, 'mk2:position:002') // 陈思远 2020-01-01 → 2024-01-01
  assert.equal(pos[0]!.basis.effectiveFrom, '2020-01-01')
})

test('M-K2：effectiveFrom > asOf 的条目不作为依据（反例）', () => {
  const blocks = [mkBlock(0, '未来人名出现在这段话里。')]
  const r = run(blocks, [k2Pack()], { asOf: '2026-01-20' })
  assert.equal(r.findings.filter((f) => f.basis.entryId === 'mk2:future:001').length, 0)
  assert.equal(r.stats.entriesAfterAsOf, 1)
  // asOf 过了该日期后就命中
  const r2 = run(blocks, [k2Pack()], { asOf: '2030-06-01', effectiveNow: '2030-06-01' })
  assert.equal(r2.findings.filter((f) => f.basis.entryId === 'mk2:future:001').length, 1)
})

test('M-K2：缺 effectiveFrom 的条目跳过并计 entriesMissingDate（不出命中）', () => {
  const pack = mkPack('M-K2', [
    mkEntry('mk2:person:bad', 'M-K2', 'person', '无日期人名', undefined, {}),
  ])
  const blocks = [mkBlock(0, '无日期人名出现了。')]
  const r = run(blocks, [pack])
  assert.equal(r.findings.length, 0)
  assert.equal(r.stats.entriesMissingDate, 1)
  assert.ok(r.warnings.some((w) => w.includes('effectiveFrom')))
})

test('M-K2：未审签包（signedOff:false）只读不裁决 → 0 条 rule_k，全部进 risk', () => {
  const blocks = [mkBlock(0, '张建国在某大学。')]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [k2Pack({ signedOff: false })], OPTS)
  assert.equal(r.findings.length, 0)
  assert.ok(r.riskItems.length > 0)
  assert.ok(r.riskItems.every((f) => f.packId === 'M-K2' && f.triage === 'risk' && f.origin === 'model'))
  assert.ok(r.riskItems.some((f) => f.ruleTag === 'person_mention' && f.old === '张建国'))
  assert.ok(r.stats.downgraded > 0)
  assertInvariants(bm, r)
})

test('M-K2：时政包 stale（dataAsOf 距评审日 >14 天）→ 涉政类 rule_k 强制降为 risk；M-K1/M-K3 不受影响', () => {
  const blocks = [mkBlock(0, '张建国在某大学，其它说法见《中华人民共和国著作权法》第二十四条。')]
  // dataAsOf = 2026-01-15；评审日 2026-03-01（45 天）→ stale
  const r = run(blocks, [k2Pack(), k1Pack(), k3Pack(), k2nPack()], { asOf: '2026-03-01', effectiveNow: '2026-03-01' })
  assert.equal(r.staleAtReview, true)
  assert.equal(r.dataAsOf, '2026-01-15')
  assert.equal(r.findings.filter((f) => f.packId === 'M-K2').length, 0)
  assert.ok(r.riskItems.some((f) => f.packId === 'M-K2' && f.old === '张建国'))
  // M-K1 / M-K3 不受 stale 影响
  assert.ok(r.findings.some((f) => f.packId === 'M-K1' && f.old === '其它'))
  assert.ok(r.findings.some((f) => f.packId === 'M-K3' && f.old === '中华人民共和国著作权法'))
})

test('M-K2：dataAsOf 距评审日 7 < d ≤ 14 → warn 但不算 stale；dataAsOf 相同 → 无告警', () => {
  const blocks = [mkBlock(0, '张建国在某大学。')]
  const r10 = run(blocks, [k2Pack(), k2nPack()], { asOf: '2026-01-26', effectiveNow: '2026-01-26' }) // 11 天
  assert.equal(r10.staleAtReview, false)
  assert.equal(r10.stats.daysSinceDataAsOf, 11)
  assert.ok(r10.warnings.some((w) => w.includes('天未更新')))
  assert.ok(r10.findings.some((f) => f.packId === 'M-K2'))

  const r0 = run(blocks, [k2Pack(), k2nPack()], { asOf: '2026-01-15', effectiveNow: '2026-01-15' })
  assert.equal(r0.staleAtReview, false)
  assert.equal(r0.stats.daysSinceDataAsOf, 0)
  assert.ok(!r0.warnings.some((w) => w.includes('天未更新')))
})

// ================================================================ 2. M-K3 法规

test('M-K3：法规名称 / 文号 / 条款号（已记载）→ rule_k；条款号落空 → law_article_not_found', () => {
  const blocks = [
    mkBlock(0, '依据《中华人民共和国著作权法》第二十四条，作品可以合理使用。'),
    mkBlock(1, '《中华人民共和国著作权法》第五十七条另有规定。'), // 有法规名称 + 条款号不在已知条款集合
    mkBlock(2, '该文件由中华人民共和国主席令第六十二号公布。'),
    mkBlock(3, '普通文字不引用任何法规。'),
  ]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [k3Pack()], OPTS)
  assertInvariants(bm, r)

  const name = byRule(r, 'KB-MK3-LAW-NAME')
  // 两条块都写了法规全称 → 2 条（ch01.b001 与 ch01.b002）
  assert.equal(name.length, 2)
  assert.ok(name.some((f) => f.blockId === 'ch01.b001'))
  assert.ok(name.some((f) => f.blockId === 'ch01.b002'))
  assert.equal(name[0]!.old, '中华人民共和国著作权法')
  assert.equal(name[0]!.ruleTag, 'law_name')
  assert.equal(name[0]!.confirmSeverity, 'BLOCKER')
  assert.equal(name[0]!.severity, 'MAJOR')
  assert.equal(name[0]!.confidence, 'certain')
  assert.equal(name[0]!.basis.packId, 'M-K3')
  assert.equal(name[0]!.basis.effectiveFrom, '2021-06-01')

  const doc = byRule(r, 'KB-MK3-LAW-DOCNO')
  assert.equal(doc.length, 1)
  assert.equal(doc[0]!.old, '中华人民共和国主席令第六十二号')
  assert.equal(doc[0]!.ruleTag, 'law_docno')

  const art = byRule(r, 'KB-MK3-LAW-ARTICLE')
  assert.equal(art.length, 1)
  assert.equal(art[0]!.old, '第二十四条')
  assert.equal(art[0]!.ruleTag, 'law_article')

  const missing = byRule(r, 'KB-MK3-LAW-ARTICLE-MISSING')
  assert.equal(missing.length, 1)
  assert.equal(missing[0]!.old, '第五十七条')
  assert.equal(missing[0]!.ruleTag, 'law_article_not_found')
  assert.equal(missing[0]!.blockId, 'ch01.b002')
})

test('M-K3：废止法规 / 被取代（旧版本）→ 同命中但 ruleTag 可判', () => {
  const blocks = [mkBlock(0, '某废止条例第十条已不适用；某旧版办法第三条仍被引用。')]
  const r = run(blocks, [k3Pack()])
  const repealed = r.findings.filter((f) => f.basis.entryId === 'mk3:law:002')
  assert.ok(repealed.some((f) => f.ruleTag === 'law_repealed'), '已废止 → law_repealed')
  const sup = r.findings.filter((f) => f.basis.entryId === 'mk3:law:003')
  assert.ok(sup.some((f) => f.ruleTag === 'law_superseded'), '被取代 → law_superseded')
  assert.ok(repealed.concat(sup).every((f) => f.confirmSeverity === 'BLOCKER'))
})

// ================================================================ 3. M-K1 规范词 / 辞书 definition

test('M-K1 规范词 / 异形词：命中 → newText 为推荐写法，confirmSeverity MAJOR', () => {
  const blocks = [mkBlock(0, '这只是一个其它写法，也可写作惟一。')]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [k1Pack()], OPTS)
  assertInvariants(bm, r)
  const norm = r.findings.filter((f) => f.ruleId === 'KB-MK1-NORM')
  assert.equal(norm.length, 2)
  const qita = norm.find((f) => f.old === '其它')!
  assert.equal(qita.newText, '其他')
  assert.equal(qita.confirmSeverity, 'MAJOR')
  assert.equal(qita.ruleTag, 'norm_word')
  assert.equal(qita.basis.effectiveFrom, null)
  assert.equal(qita.basis.packId, 'M-K1')
  const weiyi = norm.find((f) => f.old === '惟一')!
  assert.equal(weiyi.newText, '唯一')
  assert.equal(weiyi.ruleTag, 'heteronym')
})

test('M-K1 辞书 definition 基线（按需点查）：显式定义句式 → suspected + MINOR + single_pass + 「非权威释义，待核辞书」强制，不得 error/BLOCKER', () => {
  const blocks = [mkBlock(0, '本章所谓觊觎，是指非分地希望得到不应得到的东西。')]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [k1Pack()], OPTS)
  assertInvariants(bm, r)
  const def = r.findings.filter((f) => f.ruleId === 'KB-MK1-DEFINITION')
  assert.equal(def.length, 1)
  const d = def[0]!
  assert.equal(d.old, '觊觎')
  assert.equal(d.triage, 'suspected')
  assert.equal(d.severity, 'MINOR')
  assert.equal(d.origin, 'rule')
  assert.equal(d.confirmState, undefined)
  assert.equal(d.confirmSeverity, undefined)
  assert.equal(d.confidence, 'single_pass')
  assert.equal(d.ruleTag, 'definition_non_authoritative')
  assert.ok(d.message.includes('非权威释义，待核辞书'), `message 必须含强制文案: ${d.message}`)
  assert.ok((d.note ?? '').includes('非权威释义，待核辞书'))
  assert.equal(d.origin, 'rule')
  assert.equal(d.confirmState, undefined)
  assert.equal(d.newText, undefined)
  const rank: Severity[] = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'SUGGESTION']
  assert.ok(rank.indexOf(d.severity) >= rank.indexOf('MINOR'))
  // 不进 error
  assert.equal(r.stats.byTriage.error, 0)
  // 非权威释义不作为 newText 建议
  assert.equal(d.newText, undefined)
})

test('M-K1 辞书 definition（按需点查）：反例（词条出现但无定义句式 / 无 concept 候选 → 0 命中）；非 non_authoritative 标仍带强制文案', () => {
  // 普通行文里出现词条：不再触发（这正是 5 万+ 噪音的来源）
  const r0 = run([mkBlock(0, '他对奖项觊觎已久。')], [k1Pack()])
  assert.equal(r0.findings.filter((f) => f.ruleId === 'KB-MK1-DEFINITION').length, 0)
  // 词条压根不出现：0 命中
  const r00 = run([mkBlock(0, '这里没有那个词。')], [k1Pack()])
  assert.equal(r00.findings.filter((f) => f.ruleId === 'KB-MK1-DEFINITION').length, 0)

  const pack = mkPack('M-K1', [
    mkEntry('mk1:definition:x', 'M-K1', 'definition', '踌躇', '犹豫不决。', { definition: '犹豫不决。' }), // 未标 non_authoritative
  ])
  const r1 = run([mkBlock(0, '“踌躇”指的是犹豫不决。')], [pack])
  const d = r1.findings.find((f) => f.ruleId === 'KB-MK1-DEFINITION')!
  assert.ok(d.message.includes('非权威释义，待核辞书'))
  assert.equal(d.severity, 'MINOR')
  assert.equal(d.confidence, 'single_pass')
})

test('M-5：辞书 definition 独立非确认路径（origin rule / suspected / MINOR / 无 confirmState / 无 suggestedEdit）', () => {
  const r = run([mkBlock(0, '版本学，即研究文献版本差异的学科。')], [k1Pack()])
  // 「版本学」不在 mock 包里 → 不出候选（点查落空）
  assert.equal(r.findings.filter((f) => f.ruleId === 'KB-MK1-DEFINITION').length, 0)
  const r2 = run([mkBlock(0, '觊觎，即非分地希望得到。')], [k1Pack()])
  const d = r2.findings.find((f) => f.ruleId === 'KB-MK1-DEFINITION')!
  assert.equal(d.origin, 'rule')
  assert.equal(d.triage, 'suspected')
  assert.equal(d.severity, 'MINOR')
  assert.ok(!('confirmState' in d))
  assert.ok(!('confirmSeverity' in d))
  assert.equal(d.newText, undefined)
  assert.ok(d.message.includes('非权威释义，待核辞书'))
  assert.equal(r2.stats.byTriage.error, 0)
})

test('炸弹#6：definition 按需触发——三种显式定义句式 + concept 候选，各自出 1 条 advice；普通提及不出', () => {
  const blocks = [
    mkBlock(0, '“觊觎”是指非分地希望得到不应得到的东西。'), // 句式①
    mkBlock(1, '斡旋，即调解争端。'), // 句式②（包内无此词条 → 点查落空，不出）
    mkBlock(2, '所谓踌躇，指犹豫不决。'), // 句式③（包内无此词条 → 不出）
    mkBlock(3, '他在两种方案间踌躇，对奖项觊觎已久。'), // 普通提及 → 0
  ]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [k1Pack()], { ...OPTS, conceptCandidates: [] } as never)
  assertInvariants(bm, r)
  const def = r.findings.filter((f) => f.ruleId === 'KB-MK1-DEFINITION')
  assert.equal(def.length, 1)
  assert.equal(def[0]!.blockId, 'ch01.b001')
  assert.equal(def[0]!.old, '觊觎')
  assert.equal(def[0]!.charStart, blocks[0]!.text.indexOf('觊觎'))

  // concept 候选（S4/PROOF）触发：词条全书首次出现处出 1 条；包内没有的词条点查落空不出
  const r2 = checkKb(mkBm(blocks), [k1Pack()], { ...OPTS, conceptCandidates: ['觊觎', '觊觎', '  ', '踌躇'] } as never)
  assertInvariants(mkBm(blocks), r2)
  const def2 = r2.findings.filter((f) => f.ruleId === 'KB-MK1-DEFINITION')
  assert.equal(def2.length, 1) // 觊觎：句式①与 concept 同锚点去重；踌躇不在包内 → 点查落空
  assert.equal(def2[0]!.old, '觊觎')
  assert.ok(def2.every((f) => f.origin === 'rule' && f.severity === 'MINOR' && f.confirmState === undefined))

  // 包内含踌躇时：concept 候选在**普通提及**处（无任何定义句式）触发 1 条
  const pack2 = mkPack('M-K1', [
    mkEntry('mk1:definition:c1', 'M-K1', 'definition', '踌躇', '犹豫不决。', { definition: '犹豫不决。', source: 'non_authoritative' }),
  ])
  const plain = [mkBlock(0, '他在两种方案间踌躇不前。'), mkBlock(1, '他又踌躇了一次。')]
  const r3 = checkKb(mkBm(plain), [pack2], { ...OPTS, conceptCandidates: ['踌躇'] } as never)
  const def3 = r3.findings.filter((f) => f.ruleId === 'KB-MK1-DEFINITION')
  assert.equal(def3.length, 1)
  assert.equal(def3[0]!.old, '踌躇')
  assert.equal(def3[0]!.blockId, 'ch01.b001') // 全书首次出现
  assert.ok((def3[0]!.note ?? '').includes('trigger=concept'))
  assert.ok(def3[0]!.message.includes('非权威释义，待核辞书'))
  // 不给 concept 候选 → 普通提及 0 条（按需，不做全书扫描）
  const r4 = checkKb(mkBm(plain), [pack2], OPTS)
  assert.equal(r4.findings.filter((f) => f.ruleId === 'KB-MK1-DEFINITION').length, 0)
})

test('炸弹#6 噪音硬门禁：200 definition × 100 块 —— 按需模式 < 50 条，线性扫描 > 1000 条', async () => {
  const { buildIndexSqlite, openIndexSqlite } = await import('../src/pack/index-sqlite.ts')
  const N = 200
  const BLOCKS = 100
  const entries: PackEntry[] = []
  for (let i = 1; i <= N; i++) {
    const word = `词条${String(i).padStart(3, '0')}`
    entries.push(mkEntry(`mk1:definition:${i}`, 'M-K1', 'definition', word, `释义 ${i}。`, { definition: `释义 ${i}。`, source: 'non_authoritative', authority: 'non_authoritative' }))
  }
  // 100 块，每块都把 200 个词条全部普通提及一遍（无任何定义句式）
  const blocks: BookBlock[] = []
  for (let b = 0; b < BLOCKS; b++) blocks.push(mkBlock(b, entries.map((e) => e.text).join('、') + '，皆为普通行文提及。'))
  const pack = mkPack('M-K1', entries)
  pack.index = openIndexSqlite(buildIndexSqlite(entries)) // 走 index.sqlite 点查（不暴力遍历）

  const bm = mkBm(blocks)
  const r = checkKb(bm, [pack], OPTS)
  assertInvariants(bm, r)
  const defCount = r.findings.filter((f) => f.ruleId === 'KB-MK1-DEFINITION').length
  assert.ok(defCount < 50, `按需模式批注数必须 < 50，实测 ${defCount}`)
  assert.equal(defCount, 0, '无定义句式 / 无 concept 候选 → 0 条噪音')

  // 对照：旧的全书无条件字面扫描 = N × BLOCKS
  let linear = 0
  for (const { block } of bm.blocks.map((block, index) => ({ block, index }))) {
    for (const e of entries) linear += block.text.split(e.text!).length - 1
  }
  assert.ok(linear > 1000, `线性扫描基线应 > 1000，实测 ${linear}`)

  // 按需点查走 SQLite：2 个定义句式 → 恰好 2 条（与词条总数 / 块数无关）
  const b2 = [mkBlock(0, '“词条007”是指某个概念。'), mkBlock(1, '词条123，即某个概念。'), mkBlock(2, '其余词条照常普通提及词条001与词条200。')]
  const r2 = checkKb(mkBm(b2), [pack], OPTS)
  assertInvariants(mkBm(b2), r2)
  const def2 = r2.findings.filter((f) => f.ruleId === 'KB-MK1-DEFINITION')
  assert.equal(def2.length, 2)
  assert.deepEqual(def2.map((f) => f.old).sort(), ['词条007', '词条123'].sort())
  assert.ok(def2.every((f) => f.origin === 'rule' && f.severity === 'MINOR' && f.ruleTag === 'definition_non_authoritative' && f.confirmState === undefined))
})

// ================================================================ 4. M-K1 纪年 / 地名

test('M-K1 纪年：era_mismatch（换算与原文相差 ≥1 年）→ confirmSeverity BLOCKER、severity 仍 MAJOR；一致/无量 → MAJOR', () => {
  const blocks = [
    mkBlock(0, '乾隆四十年（1770年），该地已有记载。'), // 相差 5 年 → era_mismatch
    mkBlock(1, '乾隆四十年（1775年），该地已有记载。'), // 一致 → era_convert
    mkBlock(2, '乾隆四十年间，他写下这段话。'), // 无公元年份 → era_convert
  ]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [k1Pack()], OPTS)
  assertInvariants(bm, r)
  const era = byRule(r, 'KB-MK1-ERA')
  assert.equal(era.length, 3)
  const mismatch = era.find((f) => f.blockId === 'ch01.b001')!
  assert.equal(mismatch.ruleTag, 'era_mismatch')
  assert.equal(mismatch.confirmSeverity, 'BLOCKER')
  assert.equal(mismatch.severity, 'MAJOR')
  assert.equal(mismatch.confidence, 'certain')
  assert.equal(mismatch.basis.packId, 'M-K1')
  assert.equal(mismatch.basis.effectiveFrom, null)
  assert.equal(mismatch.old, '1770年')
  assert.equal(mismatch.newText, '1775年')

  const consistent = era.find((f) => f.blockId === 'ch01.b002')!
  assert.equal(consistent.ruleTag, 'era_convert')
  assert.equal(consistent.confirmSeverity, 'MAJOR')

  const noYear = era.find((f) => f.blockId === 'ch01.b003')!
  assert.equal(noYear.ruleTag, 'era_convert')
  assert.equal(noYear.confirmSeverity, 'MAJOR')
})

test('M-K1 纪年：相差 1 年也升 BLOCKER；差 0 年不升', () => {
  const r = run([mkBlock(0, '乾隆四十年（1776年）变法。'), mkBlock(1, '乾隆四十年（1775年）变法。')], [k1Pack()])
  const era = byRule(r, 'KB-MK1-ERA')
  assert.equal(era.length, 2)
  const diff1 = era.find((f) => f.blockId === 'ch01.b001')!
  assert.equal(diff1.ruleTag, 'era_mismatch')
  assert.equal(diff1.confirmSeverity, 'BLOCKER')
  const diff0 = era.find((f) => f.blockId === 'ch01.b002')!
  assert.equal(diff0.ruleTag, 'era_convert')
  assert.equal(diff0.confirmSeverity, 'MAJOR')
})

test('M-K1 地名：place_admin_error（层级矛盾 / 归属矛盾）→ BLOCKER；无矛盾 → MAJOR', () => {
  const blocks = [
    mkBlock(0, '浦东的旧址在上海市。'), // 紧随 浦东 后是「的」→ 无层级字；窗口内无「属…」→ 不升
    mkBlock(1, '浦东省一带物产丰富。'), // 条目 level=区，紧跟「省」→ 层级矛盾
    mkBlock(2, '浦东属江苏省管辖。'), // 条目 parent=上海市，窗口内「属江苏省」→ 归属矛盾
  ]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [k1Pack()], OPTS)
  assertInvariants(bm, r)
  const place = r.findings.filter((f) => f.ruleId === 'KB-MK1-PLACE' && f.old === '浦东')
  assert.equal(place.length, 3)
  const ok = place.find((f) => f.blockId === 'ch01.b001')!
  assert.equal(ok.ruleTag, 'place_mention')
  assert.equal(ok.confirmSeverity, 'MAJOR')

  const lvl = place.find((f) => f.blockId === 'ch01.b002')!
  assert.equal(lvl.ruleTag, 'place_admin_error')
  assert.equal(lvl.confirmSeverity, 'BLOCKER')

  const belong = place.find((f) => f.blockId === 'ch01.b003')!
  assert.equal(belong.ruleTag, 'place_admin_error')
  assert.equal(belong.confirmSeverity, 'BLOCKER')
})

test('M-K1 地名：普通历史地名（无 admin 信息）→ place_mention + MAJOR', () => {
  const r = run([mkBlock(0, '北平的秋天最美。')], [k1Pack()])
  const p = r.findings.find((f) => f.ruleId === 'KB-MK1-PLACE' && f.old === '北平')!
  assert.equal(p.ruleTag, 'place_mention')
  assert.equal(p.confirmSeverity, 'MAJOR')
  assert.equal(p.severity, 'MAJOR')
})

// ================================================================ 5. M-K2N

test('holderOf：完整优先链可算；首条 predecessor=null 且唯一的现任也可算；缺口/不连续/前任不符/多条在位 → gap', () => {
  const e = (person: string, validFrom: string, validTo: string | null, predecessor: string | null | undefined) => ({
    person, position: '某大学·校长', validFrom, validTo, predecessor,
  })
  const holderName = (r: ReturnType<typeof holderOf>): string | null => (r.status === 'ok' ? r.holder.person : null)
  // 连续链 甲 → 乙 → 丙(现任)
  const chain = [e('甲', '2010-01-01', '2015-01-01', null), e('乙', '2015-01-01', '2020-01-01', '甲'), e('丙', '2020-01-01', null, '乙')]
  assert.equal(holderOf(chain, '2026-01-20').status, 'ok')
  assert.equal(holderName(holderOf(chain, '2026-01-20')), '丙')
  assert.equal(holderOf(chain, '2016-01-01').status, 'ok')
  assert.equal(holderName(holderOf(chain, '2016-01-01')), '乙')
  assert.equal(holderName(holderOf(chain, '2012-01-01')), '甲')
  // 首任 predecessor 非 null → gap
  assert.equal(holderOf([e('甲', '2010-01-01', null, '某人')], '2026-01-20').status, 'gap')
  // 缺 predecessor 字段 → gap
  assert.equal(holderOf([e('甲', '2010-01-01', null, undefined)], '2026-01-20').status, 'gap')
  // 不连续（validTo != 下条 validFrom）→ gap
  assert.equal(holderOf([e('甲', '2010-01-01', '2014-01-01', null), e('乙', '2015-01-01', null, '甲')], '2026-01-20').status, 'gap')
  // predecessor 不符 → gap
  assert.equal(holderOf([e('甲', '2010-01-01', '2015-01-01', null), e('乙', '2015-01-01', null, '张')], '2026-01-20').status, 'gap')
  // 前一任 validTo=null 却存在更晚记录 → gap
  assert.equal(holderOf([e('甲', '2010-01-01', null, null), e('乙', '2015-01-01', null, '甲')], '2026-01-20').status, 'gap')
  // 首任 predecessor=null 且唯一现任 → ok
  assert.equal(holderName(holderOf([e('甲', '2010-01-01', null, null)], '2026-01-20')), '甲')
  // 无 asOf 可用记录 → no-data
  assert.equal(holderOf([], '2026-01-20').status, 'no-data')
  assert.equal(holderOf([e('甲', '2030-01-01', null, null)], '2026-01-20').status, 'no-data')
})

test('M-K2N P1：可算且 holder != claim → rule_k（confirmSeverity CRITICAL，锚 = claim 区间）', () => {
  const claimText = '王明任某大学校长。'
  const blocks = [mkBlock(0, claimText)]
  const bm = mkBm(blocks)
  // 包内 某大学·校长 在职 = 赵六（由链 甲 → 赵六）
  const pack = k2nPack({
    entries: [
      mkEntry('mk2n:ev-p1', 'M-K2N', 'affairs', 'exactText 不参与裁决', undefined, {
        eventId: 'ev-p1', date: '2026-01-15', category: '人事', effectiveFrom: '2018-01-01',
        appointments: [
          { person: '甲', position: '某大学·校长', org: '某大学', title: '校长', validFrom: '2010-01-01', validTo: '2018-01-01', predecessor: null },
          { person: '赵六', position: '某大学·校长', org: '某大学', title: '校长', validFrom: '2018-01-01', validTo: null, predecessor: '甲' },
        ],
        formulations: [],
      }),
    ],
  })
  const claims: Claim[] = [{
    claimId: 'clm-00000001', person: '王明', position: '某大学·校长', org: '某大学', title: '校长',
    asOfQuote: claimText, blockId: 'ch01.b001', charStart: 0, charEnd: claimText.length, source: 'rule',
  }]
  const r = checkKb(bm, [pack], { ...OPTS, claims })
  assertInvariants(bm, r)
  const p1 = byRule(r, 'KB-MK2N-P1')
  assert.equal(p1.length, 1)
  const f = p1[0]!
  assert.equal(f.old, claimText)
  assert.equal(f.charStart, 0)
  assert.equal(f.charEnd, claimText.length)
  assert.equal(f.ruleTag, 'affairs_p1')
  assert.equal(f.confirmSeverity, 'CRITICAL')
  assert.equal(f.severity, 'MAJOR')
  assert.equal(f.confidence, 'certain')
  assert.equal(f.confirmState, 'pending')
  assert.equal(f.basis.packId, 'M-K2N')
  assert.equal(f.basis.effectiveFrom, '2018-01-01')
  assert.equal(f.basis.entryId, 'mk2n:ev-p1')
  assert.ok(f.message.includes('赵六'))
  assert.equal(r.chainGaps, 0)
  assert.equal(r.claimsNotExtracted, 0)
})

test('M-K2N P1 反例：holder == claim（现任一致）→ 0 命中；claims 有该 position → claimsNotExtracted=0', () => {
  const claimText = '甲任某大学校长。'
  const blocks = [mkBlock(0, claimText)]
  const pack = k2nPack({
    entries: [mkEntry('mk2n:ev-p1', 'M-K2N', 'affairs', '...', undefined, {
      eventId: 'ev-p1', date: '2026-01-15', category: '人事', effectiveFrom: '2010-01-01',
      appointments: [{ person: '甲', position: '某大学·校长', org: '某大学', title: '校长', validFrom: '2010-01-01', validTo: null, predecessor: null }],
    })],
  })
  const claims: Claim[] = [{
    claimId: 'clm-00000002', person: '甲', position: '某大学·校长', asOfQuote: claimText,
    blockId: 'ch01.b001', charStart: 0, charEnd: claimText.length, source: 'rule',
  }]
  const r = checkKb(mkBm(blocks), [pack], { ...OPTS, claims })
  assert.equal(byRule(r, 'KB-MK2N-P1').length, 0)
  assert.equal(r.chainGaps, 0)
  assert.equal(r.claimsNotExtracted, 0)
})

test('M-K2N P1：任职链缺口 → 不命中（0 rule_k），计 chainGaps（与 claim 是否一致无关）', () => {
  const blocks = [mkBlock(0, '王明任某大学校长。')]
  // 前任缺失（后继 predecessor=null 但已有更早记录 → 缺口）
  const pack = k2nPack({
    entries: [mkEntry('mk2n:ev-gap', 'M-K2N', 'affairs', '...', undefined, {
      eventId: 'ev-gap', date: '2026-01-15', category: '人事', effectiveFrom: '2010-01-01',
      appointments: [
        { person: '甲', position: '某大学·校长', org: '某大学', title: '校长', validFrom: '2010-01-01', validTo: '2018-01-01', predecessor: null },
        { person: '乙', position: '某大学·校长', org: '某大学', title: '校长', validFrom: '2018-01-01', validTo: null, predecessor: null }, // 前任应为 甲
      ],
    })],
  })
  const claims: Claim[] = [{
    claimId: 'clm-00000003', person: '王明', position: '某大学·校长', asOfQuote: '王明任某大学校长。',
    blockId: 'ch01.b001', charStart: 0, charEnd: '王明任某大学校长。'.length, source: 'rule',
  }]
  const r = checkKb(mkBm(blocks), [pack], { ...OPTS, claims })
  assert.equal(byRule(r, 'KB-MK2N-P1').length, 0)
  assert.equal(r.chainGaps, 1)
  assert.equal(r.claimsNotExtracted, 0) // claims 有该 position → 不算未抽取
})

test('M-K2N：抽不到声明 ≠ 无问题 —— 有 appointments 无 claim → 不命中 P1，强制 risk 待核并计 claimsNotExtracted', () => {
  const blocks = [mkBlock(0, '某大学校长向新生致辞。')] // 有「某大学校长」字样，但 claims 为空
  const bm = mkBm(blocks)
  const r = checkKb(bm, [k2nPack()], { ...OPTS, claims: [] })
  assertInvariants(bm, r)
  // 包内 2 个 position（某大学·校长 / 某研究院·院长）在 claims 里都没有对应声明 → claimsNotExtracted = 2；
  // 其中 某研究院·院长 的 appointments（李海燕 predecessor=王立新，包内无更早记录）构不成链 → chainGaps = 1
  assert.equal(r.claimsNotExtracted, 2)
  assert.equal(r.chainGaps, 1)
  assert.equal(byRule(r, 'KB-MK2N-P1').length, 0)
  const miss = r.riskItems.filter((f) => f.ruleId === 'KB-MK2N-CLAIM-MISSING')
  assert.equal(miss.length, 2)
  assert.ok(miss.every((f) => f.ruleTag === 'claim_not_extracted' && f.triage === 'risk' && f.message.includes('职务声明未抽取')))
  const anchored = miss.find((f) => f.blockId === 'ch01.b001')!
  assert.equal(anchored.old, '某大学校长')
  // 另一个 position 在稿件里没有字面锚点 → 无锚点 risk（blockId ''）
  assert.ok(miss.some((f) => f.blockId === '' && f.old === ''))
  assert.ok(r.stats.unanchoredRisk >= 1)
})

test('M-K2N P2：oldPattern 在稿件中且 asOf ≥ effectiveFrom → rule_k（CRITICAL，newText=newPattern）', () => {
  const blocks = [mkBlock(0, '我们要实现又快又好发展。')]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [k2nPack()], OPTS)
  assertInvariants(bm, r)
  const p2 = byRule(r, 'KB-MK2N-P2')
  assert.equal(p2.length, 1)
  assert.equal(p2[0]!.old, '又快又好发展')
  assert.equal(p2[0]!.newText, '高质量发展')
  assert.equal(p2[0]!.ruleTag, 'affairs_p2_quote_old')
  assert.equal(p2[0]!.confirmSeverity, 'CRITICAL')
  assert.equal(p2[0]!.severity, 'MAJOR')
  assert.equal(p2[0]!.basis.effectiveFrom, '2026-01-15')
  assert.equal(r.stats.quoteFiltered, 0)
})

test('M-K2N P2 引述过滤：引号内 → 不命中只进 risk；带引号 + 引述/否定标记 → 只进 risk；「以前/曾」单独出现不触发', () => {
  const blocks = [
    mkBlock(0, '报告指出“又快又好发展”已不再提及。'), // 引号内 → 过滤
    mkBlock(1, '过去曾称『又快又好发展』，如今已改。'), // 带引号 + 引述标记 → 过滤
    mkBlock(2, '文件明确不再使用「又快又好发展」这一提法。'), // 带引号 + 否定标记 → 过滤
    mkBlock(3, '以前我们提又快又好发展，现在不尽然。'), // 「以前」单独 + 无引号 → 不过滤 → P2 命中
    mkBlock(4, '他曾说又快又好发展很重要。'), // 「曾」单独 + 无引号 → 不过滤 → P2 命中
    mkBlock(5, '「又快又好发展」这一提法曾在小范围使用。'), // 引号内 → 过滤（即便无标记）
  ]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [k2nPack()], OPTS)
  assertInvariants(bm, r)
  const p2 = byRule(r, 'KB-MK2N-P2')
  assert.equal(p2.length, 2, JSON.stringify(p2.map((f) => f.blockId)))
  assert.deepEqual(p2.map((f) => f.blockId).sort(), ['ch01.b004', 'ch01.b005'])
  assert.equal(r.stats.quoteFiltered, 4)
  const filtered = r.riskItems.filter((f) => f.ruleId === 'KB-MK2N-P2' && f.ruleTag === 'affairs_p2_quoted')
  assert.equal(filtered.length, 4)
  assert.ok(filtered.every((f) => f.triage === 'risk' && f.confirmState === undefined))
})

test('isQuoteFiltered / quotedRanges 单元：四种引号、嵌套、半角双引号、窗口标记', () => {
  const t = '他说：“这‘所谓’的「旧提法」。”'
  const rs = quotedRanges(t)
  assert.ok(rs.length >= 2)
  const inner = t.indexOf('旧提法')
  assert.equal(isQuoteFiltered(t, inner, inner + 3), true)
  const plain = '以前的旧提法很多。'
  const i = plain.indexOf('旧提法')
  assert.equal(isQuoteFiltered(plain, i, i + 3), false)
  const marked = '所谓「旧提法」不再使用。'
  const j = marked.indexOf('旧提法')
  assert.equal(isQuoteFiltered(marked, j, j + 3), true)
  const halfQuote = '文中写着"旧提法"一词。'
  const k = halfQuote.indexOf('旧提法')
  assert.equal(isQuoteFiltered(halfQuote, k, k + 3), true)
})

test('M-K2N：exactText 永不作为裁决输入（exactText 含稿件文字但无结构化命中 → 0 命中）', () => {
  const exact = '这是一段放在 exactText 里的文字，稿件也写了。'
  const blocks = [mkBlock(0, exact)]
  const pack = k2nPack({
    entries: [mkEntry('mk2n:ev-exact', 'M-K2N', 'affairs', exact, undefined, {
      eventId: 'ev-exact', date: '2026-01-15', category: '讲话', effectiveFrom: '2020-01-01', exactText: exact,
      appointments: [], formulations: [],
    })],
  })
  const r = checkKb(mkBm(blocks), [pack], { ...OPTS, claims: [] })
  assert.equal(r.findings.length, 0)
  assert.equal(r.riskItems.length, 0)
})

test('M-K2N：asOf < effectiveFrom 的 formulation 不命中（旧提法在新口径生效前用不算错）', () => {
  const blocks = [mkBlock(0, '我们要实现又快又好发展。')]
  const r = run(blocks, [k2nPack()], { asOf: '2026-01-14', effectiveNow: '2026-01-14' })
  assert.equal(byRule(r, 'KB-MK2N-P2').length, 0)
})

test('M-K2N supersedes：旧版表述命中 → rule_k（CRITICAL），旧字面取自被取代条目 / meta.supersedesOldPattern', () => {
  const pack = mkPack('M-K2N', [
    mkEntry('mk2n:ev-old', 'M-K2N', 'affairs', '旧表述', undefined, {
      eventId: 'ev-old', date: '2025-01-01', category: '口径', effectiveFrom: '2025-01-01',
      formulations: [{ oldPattern: '旧的提法甲', newPattern: '新的提法乙', effectiveFrom: '2025-01-01', sourceEventId: 'ev-old' }],
    }),
    mkEntry('mk2n:ev-new', 'M-K2N', 'affairs', '新表述', undefined, {
      eventId: 'ev-new', date: '2026-01-15', category: '口径', effectiveFrom: '2026-01-15',
      supersedes: 'ev-old',
      formulations: [{ oldPattern: '旧提法丙', newPattern: '新提法丁', effectiveFrom: '2026-01-15', sourceEventId: 'ev-new' }],
    }),
  ])
  const blocks = [mkBlock(0, '文中仍用旧的提法甲，并提及旧提法丙。'), mkBlock(1, '也被「旧的提法甲」的引述包围。')]
  const r = checkKb(mkBm(blocks), [pack], { ...OPTS, claims: [] })
  const sup = r.findings.filter((f) => f.ruleId === 'KB-MK2N-SUPERSEDES')
  assert.equal(sup.length, 1, JSON.stringify(sup.map((f) => [f.blockId, f.old, f.ruleTag])))
  assert.equal(sup[0]!.ruleTag, 'affairs_supersedes')
  assert.equal(sup[0]!.old, '旧的提法甲') // 旧字面取自被取代条目 ev-old 的 formulation.oldPattern
  assert.equal(sup[0]!.confirmSeverity, 'CRITICAL')
  assert.equal(sup[0]!.basis.supersedes, 'ev-old')
  assert.equal(sup[0]!.basis.entryId, 'mk2n:ev-new')
  // ev-new 自己的 formulation（旧提法丙）走 P2；ev-old 的 formulation（旧的提法甲）也走 P2（两条相互独立）
  const p2 = byRule(r, 'KB-MK2N-P2')
  assert.equal(p2.length, 2, JSON.stringify(p2.map((f) => f.old)))
  assert.ok(p2.some((f) => f.old === '旧提法丙' && f.basis.entryId === 'mk2n:ev-new'))
  assert.ok(p2.some((f) => f.old === '旧的提法甲' && f.basis.entryId === 'mk2n:ev-old'))
  // 引号内的那条被引述过滤 → 只进 risk
  const q = r.riskItems.filter((f) => f.ruleId === 'KB-MK2N-SUPERSEDES')
  assert.equal(q.length, 1)
  assert.equal(q[0]!.ruleTag, 'affairs_supersedes_quoted')
  assert.equal(q[0]!.blockId, 'ch01.b002')
  // 引述过滤命中 2 条：supersedes 的引号内命中 + P2 对「旧的提法甲」在 ch01.b002 的引号内命中
  assert.equal(r.stats.quoteFiltered, 2)
})

test('M-K2N：未审签包（signedOff:false）→ P1 / P2 / supersedes 均不产出 rule_k，只进 risk 提示', () => {
  const blocks = [mkBlock(0, '王明任某大学校长，我们要实现又快又好发展。')]
  const bm = mkBm(blocks)
  const claims: Claim[] = [{
    claimId: 'clm-00000004', person: '王明', position: '某大学·校长', asOfQuote: '王明任某大学校长',
    blockId: 'ch01.b001', charStart: 0, charEnd: '王明任某大学校长'.length, source: 'rule',
  }]
  const r = checkKb(bm, [k2nPack({ signedOff: false })], { ...OPTS, claims })
  assert.equal(r.findings.length, 0)
  assert.ok(r.stats.downgraded > 0)
  // P2 命中被降级为 risk（保留 ruleId）
  assert.ok(r.riskItems.some((f) => f.ruleId === 'KB-MK2N-P2' && f.old === '又快又好发展'))
  assert.ok(r.riskItems.every((f) => f.triage === 'risk' && f.origin === 'model'))
  assert.ok(r.warnings.some((w) => w.includes('未审签')))
  assertInvariants(bm, r)
})

test('M-K2N P1：未审签时 P1 也被降级为 risk；同样计 chainGaps / claimsNotExtracted', () => {
  const claimText = '王明任某大学校长。'
  const blocks = [mkBlock(0, claimText)]
  const pack = k2nPack({
    signedOff: false,
    entries: [mkEntry('mk2n:ev-p1', 'M-K2N', 'affairs', '...', undefined, {
      eventId: 'ev-p1', date: '2026-01-15', category: '人事', effectiveFrom: '2018-01-01',
      appointments: [{ person: '赵六', position: '某大学·校长', org: '某大学', title: '校长', validFrom: '2018-01-01', validTo: null, predecessor: null }],
    })],
  })
  const claims: Claim[] = [{
    claimId: 'clm-00000005', person: '王明', position: '某大学·校长', asOfQuote: claimText,
    blockId: 'ch01.b001', charStart: 0, charEnd: claimText.length, source: 'rule',
  }]
  const r = checkKb(mkBm(blocks), [pack], { ...OPTS, claims })
  assert.equal(r.findings.length, 0)
  assert.ok(r.riskItems.some((f) => f.ruleId === 'KB-MK2N-P1' && f.old === claimText))
})

test('M-K2N：包内条目全部 effectiveFrom > asOf → 不命中且 entriesAfterAsOf 计数', () => {
  const blocks = [mkBlock(0, '我们要实现又快又好发展。')]
  const r = run(blocks, [k2nPack()], { asOf: '2019-06-01', effectiveNow: '2019-06-01' })
  assert.equal(r.findings.length, 0)
  assert.equal(r.riskItems.length, 0)
  assert.equal(r.stats.entriesAfterAsOf, 2)
})

// ================================================================ 6. 全局不变量

test('确定性：同输入两次 JSON 逐字节相同', () => {
  const blocks = [
    mkBlock(0, '张建国在某大学，其它说法见《中华人民共和国著作权法》第二十四条，乾隆四十年（1770年）。'),
    mkBlock(1, '李海燕在某研究院。'),
  ]
  const packs = [k1Pack(), k2Pack(), k3Pack(), k2nPack()]
  const a = checkKb(mkBm(blocks), packs, OPTS)
  const b = checkKb(mkBm(blocks), packs, OPTS)
  assert.equal(JSON.stringify(a), JSON.stringify(b))
})

test('stats 与 findings / riskItems 一致；空 packs / 空 blocks 不抛', () => {
  const bm = mkBm([mkBlock(0, '张建国在某大学。')])
  const r = checkKb(bm, [k1Pack(), k2Pack(), k3Pack(), k2nPack()], OPTS)
  assert.equal(r.stats.ruleK, r.findings.length)
  assert.equal(r.stats.risk, r.riskItems.length)
  assert.equal(r.stats.byTriage.suspected, r.findings.length)
  assert.equal(r.stats.byTriage.risk, 0)
  let sum = 0
  for (const v of Object.values(r.stats.byRuleId)) sum += v
  assert.equal(sum, r.findings.length)
  let psum = 0
  for (const v of Object.values(r.stats.byPack)) psum += v
  assert.equal(psum, r.findings.length)
  assert.equal(r.stats.blocksScanned, 1)

  const empty = checkKb(mkBm([]), [], OPTS)
  assert.equal(empty.findings.length, 0)
  assert.equal(empty.riskItems.length, 0)
  assert.equal(empty.dataAsOf, null)
  assert.equal(empty.staleAtReview, false)
  assert.ok(empty.warnings.some((w) => w.includes('M-K2N')))
  assert.equal(empty.stats.blocksScanned, 0)
})

test('多份同 packId 的 LoadedPack：只取版本最高者（不重复命中）', () => {
  const blocks = [mkBlock(0, '张建国在某大学。')]
  const old = mkPack('M-K2', [mkEntry('mk2:person:old', 'M-K2', 'person', '张建国', undefined, { effectiveFrom: '2024-01-01' })], { version: '1.0.0' })
  const cur = mkPack('M-K2', [mkEntry('mk2:person:cur', 'M-K2', 'person', '张建国', undefined, { effectiveFrom: '2024-01-01' })], { version: '1.1.0' })
  const r = checkKb(mkBm(blocks), [old, cur], OPTS)
  const p = r.findings.filter((f) => f.ruleId === 'KB-MK2-PERSON')
  assert.equal(p.length, 1)
  assert.equal(p[0]!.basis.packVersion, '1.1.0')
  assert.equal(p[0]!.basis.entryId, 'mk2:person:cur')
})

test('默认 claims：未传 claims 时内部用 structure/claims.ts 的 extractClaims(bm)', () => {
  const blocks = [mkBlock(0, '王明任复旦大学校长。')]
  const bm = mkBm(blocks)
  const extracted = extractClaims(bm)
  assert.ok(extracted.some((c) => c.person === '王明' && c.position === '复旦大学·校长'), JSON.stringify(extracted))
  // 包内 holder = 赵六 → 默认抽取即 P1 命中
  const pack = k2nPack({
    entries: [mkEntry('mk2n:ev-p1', 'M-K2N', 'affairs', '...', undefined, {
      eventId: 'ev-p1', date: '2026-01-15', category: '人事', effectiveFrom: '2018-01-01',
      appointments: [{ person: '赵六', position: '复旦大学·校长', org: '复旦大学', title: '校长', validFrom: '2018-01-01', validTo: null, predecessor: null }],
    })],
  })
  const r = checkKb(bm, [pack], OPTS)
  const p1 = byRule(r, 'KB-MK2N-P1')
  assert.equal(p1.length, 1)
  assert.equal(p1[0]!.old, '王明任复旦大学校长')
  assert.equal(r.chainGaps, 0)
  assert.equal(r.claimsNotExtracted, 0)
})

test('claims 引用不存在的 block 或非法区间 → 不产出坏锚点（计入 unanchoredRisk）', () => {
  const blocks = [mkBlock(0, '一段普通文字。')]
  const pack = k2nPack({
    entries: [mkEntry('mk2n:ev-p1', 'M-K2N', 'affairs', '...', undefined, {
      eventId: 'ev-p1', date: '2026-01-15', category: '人事', effectiveFrom: '2018-01-01',
      appointments: [{ person: '赵六', position: '某大学·校长', org: '某大学', title: '校长', validFrom: '2018-01-01', validTo: null, predecessor: null }],
    })],
  })
  const claims: Claim[] = [{
    claimId: 'clm-bad', person: '王明', position: '某大学·校长', asOfQuote: 'x',
    blockId: 'ch01.b999', charStart: 0, charEnd: 3, source: 'rule',
  }]
  const r = checkKb(mkBm(blocks), [pack], { ...OPTS, claims })
  assert.equal(r.findings.length, 0)
  assert.ok(r.stats.unanchoredRisk >= 1)
})

test('excluded 块：只扫非 excluded（补正上一条用例）', () => {
  const blocks = [
    mkBlock(0, '张建国在某大学。', { excluded: 'quote' }),
    mkBlock(1, '张建国在某大学。'),
  ]
  const r = checkKb(mkBm(blocks), [k2Pack()], OPTS)
  assert.equal(r.findings.filter((f) => f.ruleId === 'KB-MK2-PERSON').length, 1)
  assert.equal(r.findings.filter((f) => f.ruleId === 'KB-MK2-PERSON')[0]!.blockId, 'ch01.b002')
  assert.equal(r.stats.blocksScanned, 1)
  assert.equal(r.stats.blocksSkipped, 1)
})

test('全量：混合 4 个包 + 各类条目 → 逐条不变量成立（old === slice、rule_k 形状、basis 按包）', () => {
  const blocks = [
    mkBlock(0, '张建国在某大学担任某大学校长，他强调“坚持把立德树人作为根本任务”。'),
    mkBlock(1, '依据《中华人民共和国著作权法》第二十四条，这属于其它情形，见第五十七条。'),
    mkBlock(2, '乾隆四十年（1770年）与光绪二十四年（1898年）的北平，还有浦东省。'),
    mkBlock(3, '所谓觊觎，指非分地希望得到；并写出「又快又好发展」。'),
  ]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [k1Pack(), k2Pack(), k3Pack(), k2nPack()], { asOf: '2026-01-20', effectiveNow: '2026-01-20', claims: [] })
  assertInvariants(bm, r)
  assert.ok(r.findings.length >= 10)
  // 每条 rule_k 的 confirmSeverity 在 §7.1 表内
  for (const f of r.findings) {
    if (f.ruleTag === 'definition_non_authoritative') {
      // M-5：辞书 definition 是非确认 advice 路径，不参与 confirmSeverity 矩阵。
      assert.equal(f.confirmSeverity, undefined)
      continue
    }
    assert.ok(['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR'].includes(f.confirmSeverity as string))
  }
  // 序列化后确定性
  assert.equal(JSON.stringify(checkKb(bm, [k1Pack(), k2Pack(), k3Pack(), k2nPack()], { asOf: '2026-01-20', effectiveNow: '2026-01-20', claims: [] })), JSON.stringify(r))
})

test('非法 / 缺省 asOf：不抛，带 effectiveFrom 的条目全被当作晚于基准日（并给 warning）', () => {
  const blocks = [mkBlock(0, '张建国在某大学。')]
  const r = checkKb(mkBm(blocks), [k2Pack()], { asOf: 'not-a-date', effectiveNow: '2026-01-20' })
  assert.equal(r.findings.length, 0)
  assert.equal(r.stats.entriesAfterAsOf, 6) // k2Pack 的 6 条带 effectiveFrom 条目（person / 2×position / org / speech / future）全部跳过
  assert.ok(r.warnings.some((w) => w.includes('asOf')))
})

// ================================================================ 7. 真包冒烟（packs/ 存在才跑；否则 skip）

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

test('真包冒烟：buildMockPacks(临时目录) → loadPack → checkKb 不变量成立、dataAsOf 来自 M-K2N manifest', async () => {
  // packs/ 是 gitignored 的开发产物：这里在临时目录自建，不依赖仓库里是否已生成（干净树上也能跑）
  const dir = mkdtempSync(join(tmpdir(), 'br-kb-realpacks-'))
  let packs: LoadedPack[]
  try {
    await buildMockPacks(dir)
    const trust = loadTrust(join(dir, 'trust.json'))
    packs = ['M-K1', 'M-K2', 'M-K2N', 'M-K3', 'M-K4'].map((id) => loadPack(join(dir, `${id}-1.0.0.bpkg`), trust))
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  }
  assert.ok(packs.every((p) => p.signedOff), 'mock packs 应为已审签')
  const blocks = [
    mkBlock(0, '张建国在某大学担任某大学校长，他强调“坚持把立德树人作为根本任务”。'),
    mkBlock(1, '依据《中华人民共和国著作权法》第二十四条，这属于其它情形。'),
    mkBlock(2, '乾隆四十年（1770年）的北平，还有觊觎一词。'),
    mkBlock(3, '王明任某大学校长，文章仍用「又快又好发展」。'),
    mkBlock(4, '所谓觊觎，是指非分地希望得到不应得到的东西。'),
  ]
  const bm = mkBm(blocks)
  const r = checkKb(bm, packs, { asOf: '2026-01-20', effectiveNow: '2026-01-20', claims: [] })
  assertInvariants(bm, r)
  assert.equal(r.dataAsOf, '2026-01-15')
  assert.equal(r.staleAtReview, false)
  assert.ok(r.findings.some((f) => f.packId === 'M-K2'))
  assert.ok(r.findings.some((f) => f.packId === 'M-K3'))
  assert.ok(r.findings.some((f) => f.packId === 'M-K1'))
  assert.ok(r.findings.some((f) => f.ruleId === 'KB-MK1-DEFINITION' && f.old === '觊觎'))
  assert.ok(r.findings.some((f) => f.ruleId === 'KB-MK1-ERA' && f.ruleTag === 'era_mismatch'))
  // 确定性（两次 JSON 相同）
  assert.equal(JSON.stringify(checkKb(bm, packs, { asOf: '2026-01-20', effectiveNow: '2026-01-20', claims: [] })), JSON.stringify(r))
})

// ================================================================ 8. 验收后加固（task-29 / D-1…D-7）

test('D-1 条款号就近归属：跨法规并列引用不再把另一条的条款号挂到本文法规（不报 law_article_not_found）', () => {
  const pack = mkPack('M-K3', [
    mkEntry('mk3:law:cp', 'M-K3', 'law', '中华人民共和国著作权法', undefined, {
      effectiveFrom: '2021-06-01', lawName: '中华人民共和国著作权法', article: '第二十四条', articles: ['第二十四条', '第二十五条'],
    }),
    mkEntry('mk3:law:pub', 'M-K3', 'law', '出版管理条例', undefined, {
      effectiveFrom: '2020-01-01', lawName: '出版管理条例', article: '第二十五条', articles: ['第二十五条'],
    }),
  ])
  const blocks = [
    // 两条法规各带自己的条款号：著作权法→第二十四条（已知），出版管理条例→第二十五条（已知）
    mkBlock(0, '《中华人民共和国著作权法》第二十四条和《出版管理条例》第二十五条都作了规定。'),
    // 归属不明的条款号（与任何法规名称距离 > 窗口）→ 跳过不报落空
    mkBlock(1, '《中华人民共和国著作权法》已作规定，另见某处所述。此时再补一句与正文无关的话，第十条并不指向任何法规名称。'),
  ]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [pack], OPTS)
  assertInvariants(bm, r)
  const missing = byRule(r, 'KB-MK3-LAW-ARTICLE-MISSING')
  assert.equal(missing.length, 0, JSON.stringify(missing.map((f) => [f.blockId, f.old])))
  const art = byRule(r, 'KB-MK3-LAW-ARTICLE')
  assert.deepEqual(art.map((f) => [f.blockId, f.old]), [['ch01.b001', '第二十四条'], ['ch01.b001', '第二十五条']])
  // 归属结果：第二十四条 → 著作权法；第二十五条 → 出版管理条例；第十条（超窗口）→ null
  const mentions = [
    { start: 1, end: 12, literal: '中华人民共和国著作权法' },
    { start: 16, end: 22, literal: '出版管理条例' },
  ]
  assert.equal(attributeArticleToLaw('《中华人民共和国著作权法》第二十四条和《出版管理条例》第二十五条都作了规定。', 13, mentions), '中华人民共和国著作权法')
  const t2 = '《中华人民共和国著作权法》已作规定，另见某处所述。此时再补一句与正文无关的话，第十条并不指向任何法规名称。'
  assert.equal(attributeArticleToLaw(t2, t2.indexOf('第十条'), [{ start: 1, end: 12, literal: '中华人民共和国著作权法' }]), null)
})

test('D-1 反例：条款号确实属于该法规但不在已知集合 → 仍报 law_article_not_found；相邻条款号不串条目', () => {
  const r = run([mkBlock(0, '《中华人民共和国著作权法》第五十七条另有规定。')], [k3Pack()])
  const missing = r.findings.filter((f) => f.ruleId === 'KB-MK3-LAW-ARTICLE-MISSING')
  assert.equal(missing.length, 1)
  assert.equal(missing[0]!.old, '第五十七条')
  assert.equal(missing[0]!.basis.entryId, 'mk3:law:001')
})

test('D-2 条目无条款元数据 → 不做存在性判定（不报 law_article_not_found，只 warn）', () => {
  const pack = mkPack('M-K3', [
    mkEntry('mk3:law:noart', 'M-K3', 'law', '无条款条例', undefined, { effectiveFrom: '2020-01-01', lawName: '无条款条例' }),
  ])
  const bm = mkBm([mkBlock(0, '无条款条例第九十九条与第九十八条都很重要。')])
  const r = checkKb(bm, [pack], OPTS)
  assertInvariants(bm, r)
  assert.equal(byRule(r, 'KB-MK3-LAW-ARTICLE-MISSING').length, 0)
  assert.equal(byRule(r, 'KB-MK3-LAW-ARTICLE').length, 0)
  assert.ok(byRule(r, 'KB-MK3-LAW-NAME').length === 1, '法规名称仍照常命中')
  assert.ok(r.warnings.some((w) => w.includes('条款') && w.includes('mk3:law:noart')), JSON.stringify(r.warnings))
})

test('D-3 纪年：相邻纪年的括号年份不再误报 era_mismatch（只认紧邻括注 / 同句无其他纪年）', () => {
  const pack = mkPack('M-K1', [
    mkEntry('mk1:era:qianlong', 'M-K1', 'era', '乾隆四十年', '1775年', { effectiveFrom: null }),
    mkEntry('mk1:era:guangxu', 'M-K1', 'era', '光绪二十四年', '1898年', { effectiveFrom: null }),
  ])
  const blocks = [
    // 相邻纪年：乾隆四十年 后面跟着的是 光绪 的括号年份 → 乾隆 按 era_convert（不升 BLOCKER），光绪 一致
    mkBlock(0, '乾隆四十年与光绪二十四年（1898年）均有记载。'),
    // 紧邻括注：乾隆四十年（1770年）→ 仍差 5 年 → era_mismatch
    mkBlock(1, '乾隆四十年（1770年）的记载。'),
    // 同句、中间无其他纪年 → 仍认年份（差 1 年 → era_mismatch）
    mkBlock(2, '乾隆四十年，即公元 1776 年的事。'),
    // 同句但中间夹着另一处纪年 → 不认（era_convert）
    mkBlock(3, '乾隆四十年与光绪二十四年相距一世纪，光绪二十四年（1898年）更晚。'),
  ]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [pack], OPTS)
  assertInvariants(bm, r)
  const era = byRule(r, 'KB-MK1-ERA')
  const at = (b: string, old: string) => era.find((f) => f.blockId === b && f.old === old)!
  assert.equal(at('ch01.b001', '乾隆四十年').ruleTag, 'era_convert')
  assert.equal(at('ch01.b001', '乾隆四十年').confirmSeverity, 'MAJOR')
  assert.equal(at('ch01.b001', '光绪二十四年').ruleTag, 'era_convert') // 紧邻括注 1898 vs 1898 → 一致
  // 紧邻括注：乾隆四十年（1770年）差 5 年 → 仍 era_mismatch（锚点落在写错的公元年份「1770年」，不覆写「乾隆四十年」）
  assert.equal(at('ch01.b002', '1770年').ruleTag, 'era_mismatch')
  assert.equal(at('ch01.b002', '1770年').confirmSeverity, 'BLOCKER')
  assert.equal(at('ch01.b002', '1770年').newText, '1775年')
  // 同句、无其他纪年 → 认年份 → 差 1 年 → era_mismatch
  assert.equal(at('ch01.b003', '1776 年').ruleTag, 'era_mismatch')
  assert.equal(at('ch01.b003', '1776 年').confirmSeverity, 'BLOCKER')
  // 同句但夹着另一处纪年（光绪二十四年）→ 不认 → era_convert；光绪那条紧邻括注一致
  assert.equal(at('ch01.b004', '乾隆四十年').ruleTag, 'era_convert')
  assert.equal(at('ch01.b004', '光绪二十四年').ruleTag, 'era_convert')
  // 「（1770年）乾隆四十年」前置括注也认
  const pre = run([mkBlock(0, '（1770年）乾隆四十年事。')], [pack], { asOf: '2026-01-20' })
  assert.equal(byRule(pre, 'KB-MK1-ERA')[0]!.ruleTag, 'era_mismatch')
})

test('D-4 P2 引述过滤收紧：「文件明确不再使用「高质量发展」，但以前常说又快又好发展。」→ 仍判 P2（不再被窗口内任意引号+标记过滤）', () => {
  const blocks = [
    mkBlock(0, '文件明确不再使用「高质量发展」，但以前常说又快又好发展。'), // 引号区间不在 oldPattern 处、也不紧邻 → 不过滤 → P2 命中
    mkBlock(1, '所谓「高质量发展」又叫又快又好发展。'), // 引号紧邻 oldPattern 且紧贴标记「所谓」→ 过滤（只进 risk）
    mkBlock(2, '文件不再使用「高质量发展」这一提法，也少提又快又好发展。'), // 引号与 oldPattern 间距超限 → 不过滤 → P2 命中
  ]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [k2nPack()], OPTS)
  assertInvariants(bm, r)
  const p2 = byRule(r, 'KB-MK2N-P2')
  assert.deepEqual(p2.map((f) => f.blockId).sort(), ['ch01.b001', 'ch01.b003'], JSON.stringify(p2.map((f) => f.blockId)))
  assert.ok(p2.every((f) => f.ruleTag === 'affairs_p2_quote_old' && f.old === '又快又好发展' && f.newText === '高质量发展'))
  const filtered = r.riskItems.filter((f) => f.ruleId === 'KB-MK2N-P2' && f.ruleTag === 'affairs_p2_quoted')
  assert.equal(filtered.length, 1)
  assert.equal(filtered[0]!.blockId, 'ch01.b002')
  assert.equal(r.stats.quoteFiltered, 1)
})

test('D-4 isQuoteFiltered 单元：引号须紧邻 oldPattern 且紧贴标记；窗口内任意引号+任意标记不触发', () => {
  const loose = '文件明确不再使用「高质量发展」，但以前常说又快又好发展。'
  const i = loose.indexOf('又快又好发展')
  assert.equal(isQuoteFiltered(loose, i, i + 6), false)
  const tight = '所谓「高质量发展」又叫又快又好发展。'
  const j = tight.indexOf('又快又好发展')
  assert.equal(isQuoteFiltered(tight, j, j + 6), true)
  const inside = '不再使用「又快又好发展」这一提法。'
  const k = inside.indexOf('又快又好发展')
  assert.equal(isQuoteFiltered(inside, k, k + 6), true)
  const far = '不再使用某一旧说法，但以前常说又快又好发展。'
  const m = far.indexOf('又快又好发展')
  assert.equal(isQuoteFiltered(far, m, m + 6), false)
})

test('D-5 P1 任职链 no-data（appointments 全部 validFrom > asOf）→ 计 chainGaps 并 warn，不判 P1', () => {
  const claimText = '王明任某大学校长。'
  const blocks = [mkBlock(0, claimText)]
  const pack = k2nPack({
    entries: [mkEntry('mk2n:ev-nodata', 'M-K2N', 'affairs', '...', undefined, {
      eventId: 'ev-nodata', date: '2026-01-15', category: '人事', effectiveFrom: '2020-01-01',
      appointments: [{ person: '赵六', position: '某大学·校长', org: '某大学', title: '校长', validFrom: '2027-01-01', validTo: null, predecessor: null }],
    })],
  })
  const claims: Claim[] = [{
    claimId: 'clm-d5', person: '王明', position: '某大学·校长', asOfQuote: claimText,
    blockId: 'ch01.b001', charStart: 0, charEnd: claimText.length, source: 'rule',
  }]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [pack], { ...OPTS, claims })
  assertInvariants(bm, r)
  assert.equal(byRule(r, 'KB-MK2N-P1').length, 0)
  assert.equal(r.chainGaps, 1)
  assert.equal(r.claimsNotExtracted, 0)
  assert.ok(r.warnings.some((w) => w.includes('no-data')), JSON.stringify(r.warnings))
})

test('D-6 kb 告警文案不含禁语「不存在」：validateCandidates 对坏 blockId 用「找不到」', () => {
  const bm = mkBm([mkBlock(0, '普通文字。')])
  const base = {
    checkerId: 'kb' as const, origin: 'rule_k' as const, packId: 'M-K3', basis: { packId: 'M-K3', packVersion: '1.0.0', entryId: 'e1', refText: 'r', effectiveFrom: '2020-01-01', packBuiltAt: BUILT, supersedes: null },
    blockId: 'ch01.b999', charStart: 0, charEnd: 1, old: '普', message: 'm', category: 'compliance', triage: 'suspected' as const,
    severity: 'MAJOR' as const, confidence: 'certain' as const, confirmState: 'pending' as const, confirmSeverity: 'BLOCKER' as const,
  }
  const warnings: string[] = []
  const out = validateCandidates([base as unknown as KbFinding], bm, warnings)
  assert.equal(out.length, 0)
  assert.equal(warnings.length, 1)
  assert.ok(warnings[0]!.includes('找不到'), warnings[0])
  for (const bad of ['已核实', '伪造', '不存在']) assert.ok(!warnings[0]!.includes(bad), `禁用断言 ${bad} 出现在告警里`)
  // 源码级：kb/ 全部文件不含禁语
  const dir = join(REPO_ROOT, 'src', 'mechanical', 'kb')
  for (const name of readdirSync(dir)) {
    const src = readFileSync(join(dir, name), 'utf8')
    for (const bad of ['已核实', '伪造', '不存在']) assert.ok(!src.includes(bad), `${name} 含禁语「${bad}」`)
  }
})

test('D-7 M-K2：position 命中后抑制同块被包含的 org 命中（某大学 / 某大学校长 只出 position 一条）', () => {
  const pack = mkPack('M-K2', [
    mkEntry('mk2:org:uni', 'M-K2', 'org', '某大学', undefined, { effectiveFrom: '2024-01-01' }),
    mkEntry('mk2:position:uni', 'M-K2', 'position', '某大学·校长', undefined, {
      effectiveFrom: '2024-01-01', person: '张建国', org: '某大学', title: '校长', position: '某大学·校长', validFrom: '2024-01-01', validTo: null,
    }),
  ])
  const blocks = [
    mkBlock(0, '张建国任某大学校长。'), // 「某大学」被「某大学校长」包住 → org 抑制
    mkBlock(1, '某大学召开会议。'), // 无 position 命中 → org 照出
  ]
  const bm = mkBm(blocks)
  const r = checkKb(bm, [pack], OPTS)
  assertInvariants(bm, r)
  const pos = byRule(r, 'KB-MK2-POSITION')
  assert.equal(pos.length, 1)
  assert.equal(pos[0]!.old, '某大学校长')
  const org = byRule(r, 'KB-MK2-ORG')
  assert.equal(org.length, 1)
  assert.equal(org[0]!.blockId, 'ch01.b002')
  assert.equal(org[0]!.old, '某大学')
})

test('D-106 M-K1 地名：已规范括注「古地名（今现名）」不重复告警，未括注/错括注仍报 place_mention', () => {
  const ok = run([mkBlock(0, '1937年7月7日，日军向北平（今北京）西南卢沟桥发动进攻。')], [k1Pack()])
  assert.equal(ok.findings.filter(f => f.ruleId === 'KB-MK1-PLACE').length, 0)

  const noNote = run([mkBlock(0, '北平的秋天最美。')], [k1Pack()])
  const p1 = noNote.findings.find(f => f.ruleId === 'KB-MK1-PLACE')!
  assert.equal(p1.ruleTag, 'place_mention')
  assert.equal(p1.severity, 'MAJOR')

  const wrongNote = run([mkBlock(0, '北平（今南京）的秋天。')], [k1Pack()])
  const p2 = wrongNote.findings.find(f => f.ruleId === 'KB-MK1-PLACE')!
  assert.equal(p2.ruleTag, 'place_mention')
})
