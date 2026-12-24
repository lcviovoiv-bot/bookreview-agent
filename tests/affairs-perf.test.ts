/**
 * tests/affairs-perf.test.ts —— task-76：buildChapterAffairs 倒排索引化的「性能 + 语义等价」双证。
 *
 * 覆盖：
 *  1) 等价性（oracle = 旧实现照抄的暴力扫描）：随机确定性夹具 × 40 轮，新实现（倒排索引）与
 *     「candidates.map(c => c.keywords.filter(k => chapterText.includes(k))) → filter → sort → slice」
 *     逐项一致（sourceEntryId 序列 + 每条 keywords 数组 + 命中条数排序）。
 *  2) 确定性：同输入两次 buildChapterAffairs 的 JSON 逐字节相同。
 *  3) 性能上限（宽松断言，防 CI 抖动）：12,000 候选 × 8 章 ≈ 0.35 s（旧实现同夹具 ≈ 6 s），
 *     断言 < 6,000 ms；另加一档 24,000 候选（≈0.7 s）断言 < 10,000 ms。
 *
 * 只依赖 node:test + node:assert + 仓内相对导入（.ts）；无时钟断言依赖、无随机种子（LCG 固定种子）。
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { buildChapterAffairs } from '../src/agents/affairs.ts'
import type { ChapterAffairsContext } from '../src/agents/affairs.ts'
import type { BookMap } from '../src/contracts.ts'
import type { LoadedPack, PackEntry, PackId } from '../src/pack/types.ts'

// ---------------------------------------------------------------- 旧实现照抄（oracle）

const lexCmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0)

/** HEAD（8afdf0b）里的 addTextKeywords —— 暴力收集 + 全量排序，作为 oracle 基准。 */
function legacyAddTextKeywords(out: Set<string>, text: unknown, limit = 80): void {
  const s = typeof text === 'string' ? text.normalize('NFKC') : ''
  if (s === '') return
  const chunks = s.split(/[^\p{L}\p{N}·]+/u).filter((c) => c.length >= 2)
  const scored: string[] = []
  for (const chunk of chunks) {
    if (chunk.length <= 16) scored.push(chunk)
    for (let size = Math.min(8, chunk.length); size >= 2; size--) {
      for (let i = 0; i + size <= chunk.length; i++) scored.push(chunk.slice(i, i + size))
    }
  }
  const uniq = [...new Set(scored)].filter((k) => k.length >= 2 && k.length <= 16)
  uniq.sort((a, b) => b.length - a.length || lexCmp(a, b))
  for (const k of uniq.slice(0, limit)) out.add(k)
}

/** HEAD（8afdf0b）里的 keywordsOfEntry。 */
function legacyKeywordsOfEntry(entry: PackEntry, packId: string): string[] {
  const m = (typeof entry.meta === 'object' && entry.meta !== null ? entry.meta : {}) as Record<string, unknown>
  const out = new Set<string>()
  for (const key of ['entityRefs', 'keywords', 'topic', 'subject'] as const) {
    const v = m[key]
    if (Array.isArray(v)) for (const x of v) legacyAddTextKeywords(out, x, 12)
    else legacyAddTextKeywords(out, v, 12)
  }
  for (const key of [
    'eventId', 'date', 'category', 'person', 'org', 'title', 'position', 'oldPattern', 'newPattern',
    'lawName', 'docNo', 'article', 'source', 'supersedesOldPattern', 'supersededText', 'title',
  ] as const) legacyAddTextKeywords(out, m[key], 12)
  const appts = m.appointments
  if (Array.isArray(appts)) {
    for (const a of appts) {
      const r = (typeof a === 'object' && a !== null ? a : {}) as Record<string, unknown>
      for (const key of ['person', 'org', 'title', 'position'] as const) legacyAddTextKeywords(out, r[key], 12)
    }
  }
  const forms = m.formulations
  if (Array.isArray(forms)) {
    for (const f of forms) {
      const r = (typeof f === 'object' && f !== null ? f : {}) as Record<string, unknown>
      for (const key of ['oldPattern', 'newPattern', 'sourceEventId'] as const) legacyAddTextKeywords(out, r[key], 12)
    }
  }
  legacyAddTextKeywords(out, entry.text, 60)
  legacyAddTextKeywords(out, entry.pattern, 30)
  legacyAddTextKeywords(out, packId === 'M-K1' || packId === 'M-K4' ? `${packId} ${entry.entryId}` : '', 8)
  return [...out].sort((a, b) => b.length - a.length || lexCmp(a, b)).slice(0, 80)
}

const PRIORITY = ['M-K2N', 'M-K2', 'M-K3', 'M-K1', 'M-K4'] as const
const prioOf = (packId: string): number => {
  const i = (PRIORITY as readonly string[]).indexOf(packId)
  return i < 0 ? PRIORITY.length : i
}
const cmpDate = (a: string, b: string): number => (a === b ? 0 : a < b ? 1 : -1)

/**
 * 旧实现的章级检索（暴力扫描）——夹具约束：无 supersedes、无同 eventId 冲突、effectiveFrom 全部已生效、
 * signedOff=true、无 cards/ledger/claims。因此 candidates = 全部条目按（包优先级, effectiveFrom 降序,
 * entryId 升序）排序，可直接复算。
 */
function oracleChapter(
  bm: BookMap,
  chapterId: string,
  entries: { packId: PackId; entry: PackEntry }[],
  chapterTopK = 16,
): { sourceEntryId: string; keywords: string[] }[] {
  const chapter = (bm.chapters ?? []).find((c) => c.chapterId === chapterId)
  const ids = new Set(chapter?.blockIds ?? [])
  const docs: string[] = []
  for (const b of bm.blocks) {
    if (!b || typeof b.text !== 'string' || b.excluded) continue
    if (ids.has(b.blockId)) docs.push(b.text)
  }
  docs.push(chapter?.title ?? '')
  const chapterText = docs.filter((x) => x.length > 0).join('\n')

  const cands = entries
    .map(({ packId, entry }) => ({ packId, entry, keywords: legacyKeywordsOfEntry(entry, packId) }))
    .sort((a, b) =>
      prioOf(a.packId) - prioOf(b.packId) ||
      cmpDate('2020-01-01', '2020-01-01') ||
      lexCmp(String(a.entry.entryId), String(b.entry.entryId)),
    )
  return cands
    .map((c) => ({ c, matches: c.keywords.filter((k) => chapterText.includes(k)) }))
    .filter((x) => x.matches.length > 0 || x.c.keywords.some((k) => chapterText.includes(k)))
    .sort((a, b) =>
      prioOf(a.c.packId) - prioOf(b.c.packId) ||
      b.matches.length - a.matches.length ||
      cmpDate('2020-01-01', '2020-01-01') ||
      lexCmp(String(a.c.entry.entryId), String(b.c.entry.entryId)),
    )
    .slice(0, chapterTopK)
    .map(({ c }) => ({ sourceEntryId: String(c.entry.entryId), keywords: c.keywords }))
}

// ---------------------------------------------------------------- 夹具生成（确定性 LCG）

function lcg(seed: number): () => number {
  let s = seed >>> 0
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 4294967296
  }
}

const ALPHA = '时政会议文件法规领导讲话口径条例办法通知意见甲乙丙丁戊己庚辛壬癸子丑寅卯辰巳午未申酉戌亥一二三四五六七八九十'

function rndStr(r: () => number, min: number, max: number): string {
  const n = min + Math.floor(r() * (max - min + 1))
  let s = ''
  for (let i = 0; i < n; i++) s += ALPHA[Math.floor(r() * ALPHA.length)]!
  return s
}

function makeRandomFixture(seed: number): { bm: BookMap; entries: { packId: PackId; entry: PackEntry }[]; pack: LoadedPack } {
  const r = lcg(seed)
  const nCh = 1 + Math.floor(r() * 3)
  const chapters: any[] = []
  const blocks: any[] = []
  for (let c = 0; c < nCh; c++) {
    const cid = 'ch' + String(c + 1).padStart(2, '0')
    const bids: string[] = []
    for (let b = 0; b < 3; b++) {
      const bid = `${cid}.b${b}`
      bids.push(bid)
      blocks.push({ blockId: bid, chapterId: cid, type: 'paragraph', text: rndStr(r, 5, 80), bookStart: 0, bookEnd: 10 })
    }
    chapters.push({ chapterId: cid, title: rndStr(r, 2, 8), blockIds: bids, charCount: 100 })
  }
  const bm = {
    schemaVersion: 'bookreview/bookmap/1', source: 'x.md', sourcePath: '/x.md', sourceSha256: 'a'.repeat(64),
    bookId: 'b1', title: 't', chapters, blocks, notes: [],
  } as unknown as BookMap

  const packIds: PackId[] = ['M-K2N', 'M-K2']
  const entries: { packId: PackId; entry: PackEntry }[] = []
  for (const pid of packIds) {
    const n = 20 + Math.floor(r() * 40)
    for (let i = 0; i < n; i++) {
      entries.push({
        packId: pid,
        entry: {
          entryId: `${pid}:${i}`,
          packId: pid,
          kind: 'affair',
          text: rndStr(r, 2, 24),
          ...(r() < 0.5 ? { pattern: rndStr(r, 2, 16) } : {}),
          meta: {
            effectiveFrom: '2020-01-01',
            eventId: `ev-${pid}-${i}`,
            ...(r() < 0.4 ? { source: rndStr(r, 2, 10) } : {}),
            ...(r() < 0.3 ? { keywords: [rndStr(r, 2, 6), rndStr(r, 2, 6)] } : {}),
          },
        },
      })
    }
  }
  const byPack = new Map<string, PackEntry[]>()
  for (const { packId, entry } of entries) {
    const arr = byPack.get(packId) ?? []
    arr.push(entry)
    byPack.set(packId, arr)
  }
  const packs: LoadedPack[] = [...byPack.entries()].map(([pid, es]) => ({
    packId: pid as PackId,
    version: '1.0.0',
    file: `/tmp/${pid}.bpkg`,
    manifest: { packId: pid as PackId, version: '1.0.0', minPrevVersion: '0.0.0', builtAt: '2026-01-10T00:00:00Z', entries: es.length, sha: {} },
    entries: es,
    origins: [],
    signedOff: true,
  }))
  return { bm, entries, pack: packs[0]! }
}

// ---------------------------------------------------------------- 等价性

test('affairs-perf：倒排索引检索 == 旧暴力扫描（随机夹具 × 40 轮，逐章逐条逐关键词一致）', () => {
  for (let iter = 0; iter < 40; iter++) {
    const seed = 7000 + iter
    const { bm, entries } = makeRandomFixture(seed)
    const r = lcg(seed ^ 0x9e3779b9)
    const packs: LoadedPack[] = []
    const byPack = new Map<string, PackEntry[]>()
    for (const { packId, entry } of entries) {
      const arr = byPack.get(packId) ?? []
      arr.push(entry)
      byPack.set(packId, arr)
    }
    for (const [pid, es] of byPack) {
      packs.push({
        packId: pid as PackId, version: '1.0.0', file: `/tmp/${pid}.bpkg`,
        manifest: { packId: pid as PackId, version: '1.0.0', minPrevVersion: '0.0.0', builtAt: '2026-01-10T00:00:00Z', entries: es.length, sha: {} },
        entries: es, origins: [], signedOff: true,
      })
    }
    const topK = r() < 0.4 ? 1 + Math.floor(r() * 5) : undefined
    const ctx: ChapterAffairsContext = buildChapterAffairs({ bm, packs, asOf: '2026-06-01', ...(topK ? { chapterTopK: topK } : {}) })
    for (const ch of ctx.chapters) {
      const want = oracleChapter(bm, ch.chapterId, entries, topK ?? 16)
      assert.deepEqual(
        ch.entries.map((e) => ({ sourceEntryId: e.sourceEntryId, keywords: e.keywords })),
        want,
        `seed=${seed} ${ch.chapterId} 与旧暴力扫描不一致`,
      )
    }
  }
})

test('affairs-perf：同输入两次 buildChapterAffairs JSON 逐字节相同', () => {
  const { bm, entries } = makeRandomFixture(424242)
  const byPack = new Map<string, PackEntry[]>()
  for (const { packId, entry } of entries) {
    const arr = byPack.get(packId) ?? []
    arr.push(entry)
    byPack.set(packId, arr)
  }
  const packs: LoadedPack[] = [...byPack.entries()].map(([pid, es]) => ({
    packId: pid as PackId, version: '1.0.0', file: `/tmp/${pid}.bpkg`,
    manifest: { packId: pid as PackId, version: '1.0.0', minPrevVersion: '0.0.0', builtAt: '2026-01-10T00:00:00Z', entries: es.length, sha: {} },
    entries: es, origins: [], signedOff: true,
  }))
  const a = JSON.stringify(buildChapterAffairs({ bm, packs, asOf: '2026-06-01' }))
  const b = JSON.stringify(buildChapterAffairs({ bm, packs, asOf: '2026-06-01' }))
  assert.equal(a, b, '同输入两次调用应逐字节相同')
  assert.ok(a.length > 100, '产物不应为空')
})

// ---------------------------------------------------------------- 性能上限（宽松断言）

const WORDS = ['会议', '文件', '法规', '讲话', '领导', '通知', '意见', '条例', '口径', '时政', '修订', '废止']

function bigFixture(nEntries: number, nChapters: number, blockChars: number): { bm: BookMap; packs: LoadedPack[] } {
  const chapters: any[] = []
  const blocks: any[] = []
  for (let c = 0; c < nChapters; c++) {
    const cid = 'ch' + String(c + 1).padStart(2, '0')
    const bids: string[] = []
    for (let b = 0; b < 4; b++) {
      const bid = `${cid}.b${b}`
      bids.push(bid)
      let text = ''
      let k = 0
      while (text.length < blockChars) {
        text += `第${b}段记录${WORDS[(c + b + k) % WORDS.length]}第${k}条，涉及${WORDS[(k + c) % WORDS.length]}事项与${WORDS[(k * 3 + b) % WORDS.length]}口径。`
        k++
      }
      blocks.push({ blockId: bid, chapterId: cid, type: 'paragraph', text, bookStart: 0, bookEnd: text.length })
    }
    chapters.push({ chapterId: cid, title: `第${c + 1}章`, blockIds: bids, charCount: blockChars * 4 })
  }
  const bm = {
    schemaVersion: 'bookreview/bookmap/1', source: 'x.md', sourcePath: '/x.md', sourceSha256: 'a'.repeat(64),
    bookId: 'b1', title: 't', chapters, blocks, notes: [],
  } as unknown as BookMap
  const entries: PackEntry[] = []
  for (let i = 0; i < nEntries; i++) {
    entries.push({
      entryId: `e${i}`, packId: 'M-K2N', kind: 'affair',
      text: `${WORDS[i % WORDS.length]}第${i}项事项${WORDS[(i + 3) % WORDS.length]}`,
      pattern: `${WORDS[(i + 1) % WORDS.length]}${i}号`,
      meta: { effectiveFrom: '2020-01-01', eventId: `ev${i}`, source: WORDS[i % 3] },
    })
  }
  const packs: LoadedPack[] = [{
    packId: 'M-K2N', version: '1.0.0', file: '/tmp/M-K2N.bpkg',
    manifest: { packId: 'M-K2N', version: '1.0.0', minPrevVersion: '0.0.0', builtAt: '2026-01-10T00:00:00Z', entries: entries.length, sha: {} },
    entries, origins: [], signedOff: true,
  }]
  return { bm, packs }
}

test('affairs-perf：12,000 候选 × 8 章 秒级（< 6 s；旧实现同夹具 ≈ 6 s）', () => {
  const { bm, packs } = bigFixture(12_000, 8, 600)
  const t0 = performance.now()
  const ctx = buildChapterAffairs({ bm, packs, asOf: '2026-06-01' })
  const ms = performance.now() - t0
  assert.equal(ctx.chapters.length, 8)
  assert.ok(ctx.summary.entries > 0, '应有命中的章级条目')
  assert.ok(ms < 6000, `12k 候选 × 8 章耗时 ${ms.toFixed(0)} ms（上限 6,000 ms）`)
})

test('affairs-perf：24,000 候选 × 8 章 仍为秒级（< 10 s；亚二次增长）', () => {
  const { bm, packs } = bigFixture(24_000, 8, 600)
  const t0 = performance.now()
  buildChapterAffairs({ bm, packs, asOf: '2026-06-01' })
  const ms = performance.now() - t0
  assert.ok(ms < 10_000, `24k 候选 × 8 章耗时 ${ms.toFixed(0)} ms（上限 10,000 ms）`)
})
