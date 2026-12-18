/**
 * src/mechanical/checkers/crosschapter.ts —— 跨章数字 / 日期 / 人名 / 术语机械比对检查器（B2-02）。
 *
 * 口径（docs/CONTRACTS.md §3、docs/WBS.md B2-02）：
 *  - 输入：ledger（LedgerStore，由调用方传入；可为空 / 未传）与 BookMap。
 *  - 比对实现复用 src/structure/ledger.ts 的 crossChapterMismatches(ledger, bm)（B1-02 已落盘）：
 *    同名的数字 / 日期 / 术语 / 人名在不同章出现不同取值 → CrossChapterMismatch { term, a, b, kind, book }。
 *  - 两处锚点必须原样存在：a.text / b.text 恒为 bm 原文 slice（不满足的锚点由 crossChapterMismatches 已忽略）。
 *  - 输出 MechFinding：checkerId 'crosschapter'、ruleId 'C-CROSSCHAPTER'、category 'consistency'、
 *    triage 'error'、confidence 'certain'、severity 默认 'MAJOR'（调用方可传 severity='CRITICAL' 或 severityFor）；
 *    主锚点在后出现处（b）；secondAnchor = { blockId: a.blockId, exact: a.text }；
 *    basisRef = `ledger:${claimId}`（取台账中该 term 的条目 claimId；找不到时回退 `ledger:${term}`）。
 *  - 只读、确定性；不调用模型。
 */
import type { BookMap } from '../../contracts.ts'
import type { LedgerBook, LedgerEntry, LedgerStore, CrossChapterMismatch } from '../../structure/ledger.ts'
import { LEDGER_BOOKS, crossChapterMismatches } from '../../structure/ledger.ts'
import type { MechFinding, Severity } from '../types.ts'
import { mkFinding } from './common.ts'

const CHECKER_ID = 'crosschapter'
const RULE_ID = 'C-CROSSCHAPTER'
const CAT = 'consistency'

export interface CrossChapterOptions {
  /** 默认 'MAJOR'；调用方可传 'CRITICAL'（如两处锚点矛盾且属关键数据）。 */
  severity?: Severity
  /** 逐条定级（优先于 severity）。 */
  severityFor?: (m: CrossChapterMismatch) => Severity
  /** 取值来源台账本（缺省 terms → claims → crossRefs 顺序找 claimId）。 */
  bookOf?: (m: CrossChapterMismatch) => LedgerBook | undefined
}

function isLedgerStore(v: unknown): v is LedgerStore {
  if (!v || typeof v !== 'object') return false
  const l = v as Partial<LedgerStore>
  return Array.isArray(l.terms) || Array.isArray(l.claims) || Array.isArray(l.crossRefs)
}

/** 在台账里找该 term 对应的条目（用于拿 claimId）。 */
function findClaimId(ledger: LedgerStore, m: CrossChapterMismatch, preferredBook?: LedgerBook): string | null {
  const key = m.term.normalize('NFKC').replace(/\s+/g, ' ').trim()
  const books: readonly LedgerBook[] = preferredBook ? [preferredBook, ...LEDGER_BOOKS] : LEDGER_BOOKS
  for (const book of books) {
    const list = ledger[book] ?? []
    for (const e of list) {
      if (!e || typeof e !== 'object') continue
      const eKey = String(e.normalized ?? e.text ?? '').normalize('NFKC').replace(/\s+/g, ' ').trim()
      if (eKey === key && typeof e.claimId === 'string' && e.claimId.length > 0) return e.claimId
    }
  }
  for (const book of books) {
    const list = ledger[book] ?? []
    for (const e of list as LedgerEntry[]) {
      if (e && typeof e.claimId === 'string' && e.claimId.length > 0 && typeof e.text === 'string') {
        const k2 = e.text.normalize('NFKC').replace(/\s+/g, ' ').trim()
        if (k2 === key) return e.claimId
      }
    }
  }
  return null
}

/**
 * 跨章机械比对入口：ledger 为空 / 未传 → 返回 []（不抛错）。
 */
export function checkCrossChapter(bm: BookMap, ledger?: LedgerStore | unknown, opts: CrossChapterOptions = {}): MechFinding[] {
  if (!bm) return []
  if (!isLedgerStore(ledger)) return []
  const mismatches = crossChapterMismatches(ledger, bm)
  const out: MechFinding[] = []
  for (const m of mismatches) {
    const sev: Severity = opts.severityFor ? opts.severityFor(m) : (opts.severity ?? 'MAJOR')
    const claimId = findClaimId(ledger, m, opts.bookOf ? opts.bookOf(m) : undefined)
    const basisRef = claimId ? `ledger:${claimId}` : `ledger:${m.term}`
    const kindZh = m.kind === 'mechanical' ? '数字/日期/术语/人名' : '解释性条目'
    out.push(
      mkFinding({
        checkerId: CHECKER_ID, ruleId: RULE_ID, blockId: m.b.blockId, charStart: m.b.charStart, charEnd: m.b.charEnd, old: m.b.text,
        message: `跨章不一致（${m.book}·${kindZh}）：「${m.term}」在 ${m.a.chapterId} 作「${m.a.text}」，在 ${m.b.chapterId} 作「${m.b.text}」`,
        category: CAT, severity: sev, triage: 'error', confidence: 'certain',
        basisRef,
        secondAnchor: { blockId: m.a.blockId, exact: m.a.text },
        detail: {
          term: m.term,
          kind: m.kind,
          book: m.book,
          a: { blockId: m.a.blockId, charStart: m.a.charStart, charEnd: m.a.charEnd, chapterId: m.a.chapterId, text: m.a.text },
          b: { blockId: m.b.blockId, charStart: m.b.charStart, charEnd: m.b.charEnd, chapterId: m.b.chapterId, text: m.b.text },
          claimId: claimId ?? null,
        },
      }),
    )
  }
  return out
}
