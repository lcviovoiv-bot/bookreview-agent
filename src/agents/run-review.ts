/**
 * src/agents/run-review.ts —— 审读编排：S0→S7 的 LLM 部分 + 与 mechanical / kb 的衔接（B3-02）。
 *
 * 对外入口：
 *   runReview(opts: RunReviewOptions): Promise<ReviewRunResult>
 *   runReviewFromBookMap(bm, opts: ReviewFromBmOptions): Promise<ReviewRunResult>   （测试 / 复用：直接给内存 BookMap）
 *
 * ── 与 B4 fuse 的接口（**原文**，B4-01 已按此落盘 src/fuse/index.ts；本文件用动态 import + try/catch 容错） ──
 *   // import { arbitrate } from '../fuse/index.ts'
 *   // arbitrate(input: FuseInput): FuseOutput
 *   export interface FuseInput {
 *     bm: BookMap
 *     mechanical: MechFinding[]
 *     kb?: KbFinding[]
 *     kbRisk?: KbFinding[]
 *     candidates: ModelCandidate[]
 *     asOf: string
 *     dataAsOf?: string | null
 *     staleAtReview?: boolean
 *     asOfStale?: boolean
 *     citationAudit?: CitationAudit
 *     coverage?: { coverage: Coverage; mechanical: MechanicalCoverage }
 *     bookTitle?: string
 *     bookId?: string
 *     unanchored?: ModelCandidate[]
 *   }
 *   export interface FuseOutput {
 *     doc: ReviewDocument
 *     disagreement: DisagreementRecord[]   // { disagreementId, anchor, commentId?, pathsYes[], pathsNo[], outcome, at }
 *     unanchored: ModelCandidate[]
 *   }
 *   实际调用：`const out = await arbitrate(fuseInput)` → `{ doc, disagreement, unanchored }`。
 *   容错：fuse 模块缺失 / arbitrate 抛错 → 用内置**最小 ReviewDocument 桩**（comments 只来自 mechanical findings）
 *   + warnings 记一条；`disagreement = []`；`unanchored = 候选里的未锚定项`。
 *   测试可用 `opts.arbitrate` 注入替身（避免依赖 B4 的落盘状态）。
 *
 * ── 阶段与调用账（**公式写在此处与 tests/agents-run.test.ts 文件头**） ──────────────────────────────
 *   N = 章数；W = 窗数（sliceWindows(bm).length）；
 *   S2  卡片 + 台账：  N 章卡 + 1 书卡 + N 台账 = 2N + 1        （runCards，见 cards.ts）
 *   S4  每窗 7 次：    4 VERIFIER + 1 DEBATE + 1 COMPLETENESS + 1 PROOF = 7   → 7W
 *   S5  章级归并：     每章 1 次 MERGE（src/agents/merge.ts；产出 chapter-review/<chapterId>.json + rejected.json
 *                      + 台账 stage:'S5' 增量；归并候选仍过 quote 回定位才进 fuse，**不产 suggestedEdit**）
 *                      → N（本章无 S4 候选时不发调用，故实际 ≤ N）
 *   S6  全书通道：     C1..C9 = 9 通道 + C1、C2 各多一次（正逆双序）= 11
 *   ∴ **arm B（全量）baseCalls = (2N + 1) + 7W + N + 11 = 3N + 7W + 12**（S5 章级归并 N 次已接入）
 *      12 章 / 40 窗 → 25 + 280 + 12 + 11 = **328**（与方案 §3 基准一致）
 *      样本书（fixtures/sample-book.md，N=12，W=12）：25 + 84 + 12 + 11 = **132**
 *   ∴ **arm A+  = 只 PROOF：baseCalls = W**（每窗 1 次；不跑 VERIFIER/DEBATE/COMPLETENESS、不跑 S2/S6）
 *   ∴ **arm A   = 只 L1+K：baseCalls = 0**（不调 LLM；只 parse/quality/bookmap/mechanical/kb → fuse）
 *   `calls.baseCalls` = 实际逻辑调用（不含重试）；`calls.retryCalls` = 单路失败重试次数；
 *   `calls.rerunCalls` = LlmClient.chatJson 的 JSON 重跑次数（llm.stats.reruns 增量）。
 *   硬上限：`CALL_BUDGET.hardCap = 492`（`opts.callBudgetHardCap` 可覆盖，测试用）。触顶 → 停止新增调用（不再开新窗 /
 *   新通道）、`hitCap = true`、warnings 记一条并披露未完成阶段。
 *
 * ── arm 开关（v1.7 §3 三臂） ──────────────────────────────────────────────────────────────────
 *   A  = L1 + K（关 L2 与 PROOF_BOOK）：只跑 mechanical + checkKb(+packs) → fuse；**0 次 LLM 调用**。
 *   A+ = A + PROOF_BOOK（关 L2）：S4 只跑 runProof（每窗 1 次）；不跑 VERIFIER/DEBATE/COMPLETENESS、不跑 S2/S6。
 *   B  = 全量（默认）：S2 cards → S4（4+1+1 + PROOF）→ S6 通道（C1/C2 正逆双序）。
 *   `runtime.json.arm` 写入所取臂；`runtime.json.precision` 写入 --precision 取值。
 *
 * ── 产物（outDir；layout 见 store/run-dir.ts OutLayout） ──────────────────────────────────────
 *   quality.json、bookmap.json、claims.json、mechanical-findings.json、mechanical-errors.json、citation-audit.json、
 *   coverage-mechanical.json、kb-findings.json（有 packs 时）、cards/（book-card.json + chapter-<id>.json + index.json）、
 *   ledger/{terms,claims,crossRefs}.json、windows.json、coverage.json、window-results/<windowId>.json、
 *   review.json、review.effective.json（无 actions 时 = replay(doc, [])）、report.md、report.html、
 *   disagreement.json、unanchored.json、audit.json、runtime.json。
 *
 * ── 续跑（--resume） ─────────────────────────────────────────────────────────────────────────
 *   检查点（store/checkpoint.ts，`<outDir>/checkpoint/`）：S2 = cards.ts 的 `S2/chapter-card/<ch>`、`S2/book-card`、
 *   `S2/ledger/<ch>`；S4 = `S4/window/<windowId>`（arm B）或 `S4/proof/<windowId>`（arm A+）；
 *   S6 = `S6/channel/<C1..C9>`。命中 → 复用上次结果、不计调用；日志与返回值给 `skipped N / ran M`
 *   （N = 本次命中的检查点数，M = 本次真正执行的调用批次）。
 *
 * ── 确定性 ────────────────────────────────────────────────────────────────────────────────────
 *   JSON 产物里没有 Date.now / 随机数（`asOf` 取 opts.asOf ?? today()，由调用方定；runtime.probedAt 除外）。
 *   同一输入两次运行：review.json / review.effective.json / disagreement.json / audit.json（除 artifacts 哈希链）逐字节相同。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 与仓内相对导入（带 .ts）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type {
  BookMap,
  ModelCandidate,
  ReviewComment,
  ReviewDocument,
  Severity,
} from '../contracts.ts'
import { SCHEMA_VERSION } from '../contracts.ts'
import { CALL_BUDGET, WINDOW_BUDGET } from '../config/constants.ts'
import { RUNTIME_DEFAULTS, defaultContextBudget, defaultRuntime, writeRuntime } from '../config/runtime.ts'
import { charsFitContext, estimateTokens } from '../config/tokens.ts'
import type { ContextBudget } from '../config/runtime.ts'
import { assessQuality, parseDocument } from '../doc/index.ts'
import type { QualityReport } from '../doc/index.ts'
import { LlmClient, detectSource, isAuthError } from '../llm/index.ts'
import { runMechanical } from '../mechanical/index.ts'
import { formatLearnedGuidelinesPrompt, loadLearnedRules } from '../store/learned.ts'
import { checkKb } from '../mechanical/kb/index.ts'
import type { KbResult } from '../mechanical/kb/index.ts'
import type { MechFinding } from '../mechanical/types.ts'
import { readInstalledIndex, loadPack } from '../pack/load.ts'
import { loadTrust } from '../pack/trust.ts'
import type { LoadedPack } from '../pack/types.ts'
import { CheckpointStore } from '../store/checkpoint.ts'
import { computeStats, computeVerdict, replay } from '../store/effective.ts'
import { hashArtifacts, initRunDir, runPaths } from '../store/run-dir.ts'
import { addClaimsFromLlm, claimsToLedgerEntries, extractClaims } from '../structure/claims.ts'
import type { Claim, ClaimSuspect } from '../structure/claims.ts'
import { buildBookmap } from '../structure/bookmap.ts'
import { makeBookLocation } from '../structure/anchors.ts'
import { appendEntries, createLedger, saveLedger } from '../structure/ledger.ts'
import type { LedgerStore } from '../structure/ledger.ts'
import { today } from '../util/date.ts'
import { BrError, errMsg } from '../util/errors.ts'
import { complianceAuditDisclosure } from '../compliance/render.ts'
import { writeJson, writeText } from '../util/json.ts'
import { logger } from '../util/logger.ts'
import { runCards } from './cards.ts'
import { buildAllWindowAffairs, buildChapterAffairs } from './affairs.ts'
import type { AffairsItem, ChapterAffairsContext, WindowAffairsContext } from './affairs.ts'
import { runChapterMerge } from './merge.ts'
import { parseRefWithLlmDetailed } from './parse-ref.ts'
import { PARSE_REF_LIMIT, buildRefLlmFindings, isDirtyRef, runRefLlmParse } from './ref-compare.ts'
import { parseReferences } from '../mechanical/checkers/refs.ts'
import type { BookCard, CardsResult, ChapterCard } from './cards.ts'
import { buildOtherChapterHits, mergeContextBudget } from './context.ts'
import type { WindowContextInput } from './context.ts'
import { CHANNEL_TASKS } from './prompts.ts'
import { runProof } from './proof.ts'
import type { ProofResult } from './proof.ts'
import { mapBounded, runWindowReview } from './verifier.ts'
import type { WindowReviewResult } from './verifier.ts'
import { buildCoverage, sliceWindows } from './windows.ts'
import type { Coverage, Window } from './windows.ts'
import { runChannelDetailed } from './channels/index.ts'
import type { ChannelContext, ChannelRunResult } from './channels/index.ts'

// ---------------------------------------------------------------- 类型

export type Arm = 'A' | 'A+' | 'B'
export type Precision = 'accurate' | 'recall'

/**
 * v2.0 Phase 1（§3.9 验收②）：阶段内有界并发度（S2 卡片 / S4 窗口间 / S5 章级归并 / S6 通道）。
 * 每窗内部的 4 路 VERIFIER 本来就并发（verifier.ts 的 mapBounded）→ 这里只补「项间」并发。
 * 并发只改变发出顺序 / 墙钟：结果合并、检查点与产物落盘一律仍按**输入序**（窗口序 / 章序 / 通道序），
 * 所以 review.json / report / audit 与串行逐字节一致。调用账按整段真实 HTTP 增量结算（settleDelta）。
 */
export const STAGE_CONCURRENCY = 6

/**
 * 让事件循环转一圈（1 个 macrotask）。
 *
 * 为什么需要：S2.5 / S3.5 的时政检索（buildChapterAffairs / buildAllWindowAffairs）是**同步 CPU** 长任务
 * （大包全量扫描，秒级），期间事件循环完全阻塞——undici 连接池里 keep-alive 的空闲 socket
 * 会被服务端（默认 keepAliveTimeout 5s）先关掉，但关闭事件还没被处理。紧接着并发发一批请求时，
 * 池子会把这些「已被对端关闭」的 socket 发出去 → 一批 ECONNRESET → 白白重发（串行下只偶发 1 次，
 * 并发下 6 路一起踩中）。每次进并发阶段前让一轮，undici 就能把死 socket 清理掉，只重开新连接。
 */
async function yieldEventLoop(): Promise<void> {
  await new Promise<void>((r) => setTimeout(r, 0))
}

/** 与 src/fuse/types.ts 的 FuseInput 同形（结构化；这里独立声明以免静态依赖 fuse）。 */
export interface FuseInputLike {
  bm: BookMap
  mechanical: MechFinding[]
  kb?: unknown[]
  kbRisk?: unknown[]
  candidates: ModelCandidate[]
  asOf: string
  dataAsOf?: string | null
  staleAtReview?: boolean
  asOfStale?: boolean
  citationAudit?: unknown
  coverage?: unknown
  bookTitle?: string
  bookId?: string
  /** 已丢弃的未锚定候选（原样带入输出） */
  unanchored?: ModelCandidate[]
  /** B-9：K 包权威原文条目（M-K2 / M-K3），供 cite_suspect 做 Myers 近邻逐字比对 */
  citeAuthorities?: unknown[]
}

export interface DisagreementLike {
  disagreementId: string
  anchor: string
  commentId?: string
  pathsYes: string[]
  pathsNo: string[]
  outcome: 'downgraded' | 'upheld' | 'unadjudicated'
  at: string
}

export interface FuseOutputLike {
  doc: ReviewDocument
  disagreement: DisagreementLike[]
  unanchored: ModelCandidate[]
}

export interface RunCalls {
  baseCalls: number
  retryCalls: number
  rerunCalls: number
  hardCap: number
  hitCap: boolean
}

export interface ReviewRunResult {
  outDir: string
  bookId: string
  arm: Arm
  precision: Precision
  asOf: string
  calls: RunCalls
  /** 续跑命中的检查点数 / 本次真正执行的批次（B3-01 的 cards 结果里的 skipped/ran 也并入） */
  skipped: number
  ran: number
  warnings: string[]
  /** 本次写出的相对路径（相对 outDir） */
  written: string[]
  doc?: ReviewDocument
  quality?: QualityReport
  coverage?: Coverage
  /** 已丢弃的未锚定候选（原样带入输出） */
  unanchored?: ModelCandidate[]
  /** B-9：K 包权威原文条目（M-K2 / M-K3），供 cite_suspect 做 Myers 近邻逐字比对 */
  citeAuthorities?: unknown[]
  disagreement?: DisagreementLike[]
  /** 'ok' = fuse.arbitrate 成功；'fallback' = 用了最小 ReviewDocument 桩 */
  fuse?: 'ok' | 'fallback'
  /** 窗口数 / 章数（便于算调用账公式） */
  windows?: number
  chapters?: number
  /** 未完成通道（含因调用账触顶未跑的） */
  unfinishedChannels?: string[]
  /** 未完成窗口（因调用账触顶未评审的 windowId） */
  unfinishedWindows?: string[]
  /** 实际已评审窗口数 */
  reviewedWindows?: number
  /** true = 因 LLM 端点凭证失效（401 / 403）而提前中止；修复凭证后可用 --resume 续跑 */
  authAborted?: boolean
  /** PARSE_REF（脏题录模型抽取）调用数——**另计**，不进 baseCalls / 328 / 492 */
  parseRefCalls?: number
  /** S5 章级归并调用数（进 baseCalls；方案 §3「S5 | 12 章 × 1 | 12」） */
  mergeCalls?: number
  /** S5 未完成（失败 / 触顶 / 凭证失效）的章 id */
  unfinishedMergeChapters?: string[]
}

export interface RunReviewOptions {
  docPath: string
  outDir: string
  baseUrl: string
  model: string
  apiKey?: string
  asOf?: string
  /** 显式 --as-of 已经 CLI 闸门确认（方案 §5 行 268）；写入 audit.json.asOfConfirmed */
  asOfConfirmed?: boolean
  arm?: Arm
  precision?: Precision
  resume?: boolean
  packsDir?: string
  scanOnly?: boolean
  /** 测试 / 复用：直接注入 LlmClient */
  llm?: LlmClient
  /** 测试 / 复用：注入 arbitrate 替身（缺省 → 动态 import ../fuse/index.ts） */
  arbitrate?: (input: FuseInputLike) => FuseOutputLike
  /** 覆盖硬上限（缺省 CALL_BUDGET.hardCap = 492；测试触顶用） */
  callBudgetHardCap?: number
  /** 覆盖 bookId（缺省 bookIdFromPath） */
  bookId?: string
  /** 通道 bookContext 上限（缺省 60000 字符） */
  maxBookChars?: number
  /** 覆盖 contextWindow（token；缺省 RUNTIME_DEFAULTS.contextWindow = 32768）。只用于单窗 token 预检告警 */
  contextWindow?: number
  /** 覆盖 maxOutputTokens（token；缺省 RUNTIME_DEFAULTS.maxOutputTokens = 4096）。只用于单窗 token 预检告警 */
  maxOutputTokens?: number
  /** B-7：编辑额外要求（未传时自动回读 outDir/runtime.json 的 userPrompt），注入 S4/S6/合规提示词 */
  userPrompt?: string
  /** B-13：增量返稿复核范围（仅审这些 chapterId；未传或空数组则审全书） */
  chapterIds?: readonly string[]
  /** B-10：可选本地公式 OCR 只读侧车 JSON 路径（未传且环境变量 FORMULA_OCR_URL 存在时自动走回环 HTTP 侧车） */
  formulaOcrSidecar?: string
}

export interface ReviewFromBmOptions extends Omit<RunReviewOptions, 'docPath'> {
  /** 已解析的 quality（缺省 null：不写 quality.json） */
  quality?: QualityReport | null
}

const S6_VERBATIM_CHAR_THRESHOLD = 32_000

function str(v: unknown): string {
  return typeof v === 'string' ? v : ''
}

function bookCardText(bc: BookCard | undefined | null): string {
  if (!bc) return ''
  const bits: string[] = []
  if (bc.title) bits.push(`书名：${bc.title}`)
  if (bc.genre) bits.push(`体裁：${bc.genre}`)
  if (bc.thesis) bits.push(`主旨：${bc.thesis}`)
  if (bc.summary) bits.push(`摘要：${bc.summary}`)
  if (Array.isArray(bc.structure) && bc.structure.length > 0) bits.push(`结构：${bc.structure.join('；')}`)
  if (Array.isArray(bc.keyTerms) && bc.keyTerms.length > 0) bits.push(`术语：${bc.keyTerms.join('、')}`)
  return bits.join('\n')
}

function chapterCardText(cc: ChapterCard | undefined | null): string {
  if (!cc) return ''
  const bits: string[] = []
  if (cc.title) bits.push(`标题：${cc.title}`)
  if (cc.summary) bits.push(`摘要：${cc.summary}`)
  if (Array.isArray(cc.keyClaims) && cc.keyClaims.length > 0) bits.push(`要点：${cc.keyClaims.join('；')}`)
  if (Array.isArray(cc.structure) && cc.structure.length > 0) bits.push(`小节：${cc.structure.join('；')}`)
  if (cc.notes) bits.push(`备注：${cc.notes}`)
  return bits.join('\n')
}

/** 本章台账文本摘要（WindowContextInput.ledgerText）。 */
function chapterLedgerText(ledger: LedgerStore, chapterId: string): string {
  const hit = (e: { chapterId?: string; blockId?: string }): boolean =>
    e.chapterId === chapterId || (typeof e.blockId === 'string' && e.blockId.startsWith(`${chapterId}.`))
  const lines: string[] = []
  for (const book of ['terms', 'claims', 'crossRefs'] as const) {
    const arr = (ledger[book] ?? []).filter(hit).slice(0, 30)
    for (const e of arr) lines.push(`- [${e.claimId}] ${book} ${e.text}${e.value ? ` ⇒ ${e.value}` : ''}${e.blockId ? ` @${e.blockId}` : ''}`)
  }
  return lines.join('\n')
}

function mechanicalKnownText(mech: MechFinding[], win: Window): string {
  const ids = new Set(win.blockIds)
  return mech
    .filter((f) => ids.has(f.blockId))
    .slice(0, 30)
    .map((f) => `- ${f.blockId} [${f.checkerId}${f.ruleId ? `/${f.ruleId}` : ''}] ${f.message}｜原：${f.old}${f.newText ? ` → ${f.newText}` : ''}`)
    .join('\n')
}

/** 一窗的 WindowContextInput（书卡 / 前后章卡 / 本章台账 / 本窗机械已知项 / 本窗时政 top-k）。 */
function windowCtxInput(
  bm: BookMap,
  win: Window,
  cards: CardsResult | null,
  ledger: LedgerStore,
  mech: MechFinding[],
  windowAffairs: WindowAffairsContext | null,
): WindowContextInput {
  const affairs: AffairsItem[] = []
  const rec = windowAffairs?.windows?.find((w) => w.windowId === win.windowId)
  for (const e of rec?.entries ?? []) {
    affairs.push({
      eventId: e.eventId,
      date: e.date,
      effectiveFrom: e.effectiveFrom,
      exactText: e.exactText,
      ...(e.category ? { category: e.category } : {}),
    })
  }
  const otherChapterHits = buildOtherChapterHits(bm, win)
  if (!cards && affairs.length === 0 && otherChapterHits.length === 0) return {}
  const chapterCards: Record<string, string> = {}
  for (const [cid, cc] of Object.entries(cards?.chapterCards ?? {})) chapterCards[cid] = chapterCardText(cc)
  return {
    ...(cards ? { bookCard: bookCardText(cards.bookCard) } : {}),
    chapterCards,
    ledgerText: ledger ? chapterLedgerText(ledger, win.chapterId) : '',
    mechanicalKnown: mechanicalKnownText(mech, win),
    ...(affairs.length > 0 ? { affairs } : {}),
    ...(otherChapterHits.length > 0 ? { otherChapterHits } : {}),
  }
}

/** packsDir → LoadedPack[]（packsDir/{trust.json, installed/index.json}）。读不到 → []（warnings 由调用方记）。 */
function loadPacksFrom(packsDir: string): { packs: LoadedPack[]; warnings: string[] } {
  const warnings: string[] = []
  const trustFile = join(packsDir, 'trust.json')
  const instDir = join(packsDir, 'installed')
  if (!existsSync(trustFile)) {
    warnings.push(`packs: 缺 ${trustFile}，跳过 K 字面检查`)
    return { packs: [], warnings }
  }
  let trust
  try {
    trust = loadTrust(trustFile)
  } catch (e) {
    warnings.push(`packs: loadTrust 失败: ${errMsg(e)}`)
    return { packs: [], warnings }
  }
  let recs: { file: string; packId: string }[] = []
  try {
    const idx = readInstalledIndex(instDir)
    recs = Object.keys(idx.installed)
      .sort()
      .map((k) => idx.installed[k]!)
      .filter((r) => !!r && typeof r.file === 'string')
  } catch (e) {
    warnings.push(`packs: 读 installed/index.json 失败: ${errMsg(e)}`)
    return { packs: [], warnings }
  }
  const packs: LoadedPack[] = []
  for (const rec of recs) {
    const f = join(instDir, rec.file)
    if (!existsSync(f)) {
      warnings.push(`packs: 缺包文件 ${f}`)
      continue
    }
    try {
      packs.push(loadPack(f, trust))
    } catch (e) {
      warnings.push(`packs: loadPack(${rec.packId}) 失败: ${errMsg(e)}`)
    }
  }
  return { packs, warnings }
}

/** 最小 ReviewDocument 桩（fuse 不可用时的兜底；comments 只来自 mechanical findings）。 */
function fallbackDoc(bm: BookMap, mech: MechFinding[], asOf: string): ReviewDocument {
  const comments: ReviewComment[] = []
  let n = 0
  for (const f of mech) {
    let loc
    try {
      loc = makeBookLocation(bm, f.blockId, f.charStart, f.charEnd)
    } catch {
      continue
    }
    n += 1
    const isHint = f.ruleTag === 'banned_word_legit_quote' && f.triage === 'hint'
    comments.push({
      commentId: `c-fb-${String(n).padStart(4, '0')}`,
      origin: f.checkerId === 'rules' ? 'rule' : 'mechanical',
      lane: 'proofreading',
      triage: f.triage,
      severity: f.severity,
      category: f.category,
      confidence: f.confidence,
      summary: f.message,
      bodyMarkdown: f.message,
      location: { book: loc },
      evidence: [],
      basis: { ...(f.ruleId ? { ruleId: f.ruleId } : {}) },
      suggestedEdit: f.newText !== undefined ? { kind: 'replace', text: f.newText } : null,
      actionPolicy: isHint ? 'confirm' : 'auto',
      ...(isHint ? { confirmState: 'pending' as const } : {}),
      editorState: 'open',
      ...(isHint ? { ruleTag: 'banned_word_legit_quote' } : {}),
    })
  }
  const stats = computeStats(comments)
  return {
    schemaVersion: SCHEMA_VERSION,
    bookId: bm.bookId,
    bookTitle: bm.title,
    asOf,
    dataAsOf: null,
    staleAtReview: false,
    asOfStale: false,
    verdict: computeVerdict({ comments }),
    comments,
    stats,
  }
}

function minimalReportMd(doc: ReviewDocument): string {
  const lines: string[] = []
  lines.push(`# 图书审读报告 · ${doc.bookTitle}`)
  lines.push('')
  lines.push(`- 基准日：${doc.asOf}`)
  lines.push(`- 条目数：${doc.comments.length}`)
  lines.push(`- 结论：${doc.verdict.level}`)
  lines.push('')
  lines.push('（报告渲染模块未可用，此为最小渲染。）')
  lines.push('')
  return lines.join('\n')
}

function minimalReportHtml(md: string): string {
  const body = md
    .split('\n')
    .map((l) => (l.startsWith('# ') ? `<h1>${l.slice(2)}</h1>` : l.trim() ? `<p>${l}</p>` : ''))
    .join('\n')
  return `<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n<title>图书审读报告</title>\n</head>\n<body>\n${body}\n</body>\n</html>\n`
}

// ---------------------------------------------------------------- 阶段编排（S3 → S7）

interface StagesOpts extends ReviewFromBmOptions {
  quality?: QualityReport | null
  /** 原始输入字节（仅 PDF 需要：v2.0 §3.8 R2-03 坐标高亮 sidecar）；其余格式不传。 */
  sourceBuf?: Buffer
}

async function runStages(bmInput: BookMap, o: StagesOpts): Promise<ReviewRunResult> {
  const p = initRunDir(o.outDir)
  const outDir = p.root
  const asOf = typeof o.asOf === 'string' && o.asOf.trim() !== '' ? o.asOf.trim() : today()
  // scanOnly = 只做确定性层（S0-S3：parse/quality/bookmap/mechanical/kb）→ 不发任何 LLM 调用（等价 arm A）
  const arm: Arm = o.scanOnly === true ? 'A' : o.arm === 'A' || o.arm === 'A+' ? o.arm : 'B'
  const precision: Precision = o.precision === 'recall' ? 'recall' : 'accurate'
  const hardCap =
    typeof o.callBudgetHardCap === 'number' && o.callBudgetHardCap > 0 ? Math.floor(o.callBudgetHardCap) : CALL_BUDGET.hardCap

  const warnings: string[] = []
  // B-13：显式传 chapterIds 时，仅对受影响章节执行增量审阅（S2/S3/S4/S6/S7 真实按章裁剪）
  const scopedIds = Array.isArray(o.chapterIds)
    ? [...new Set(o.chapterIds.filter((x): x is string => typeof x === 'string' && x.trim() !== ''))]
    : []
  let bm: BookMap = bmInput
  if (scopedIds.length > 0) {
    const allow = new Set(scopedIds)
    const chapters = bmInput.chapters.filter((c) => allow.has(c.chapterId))
    const blocks = bmInput.blocks.filter((b) => allow.has(b.chapterId))
    if (chapters.length === 0) {
      throw new BrError('REVIEW_SCOPE_EMPTY', `增量复核指定的 chapterIds 在书稿中无一匹配：${scopedIds.join(', ')}`)
    }
    bm = { ...bmInput, chapters, blocks }
    warnings.push(`增量返稿复核：仅审受影响章节 ${chapters.map((c) => c.chapterId).join(', ')}（共 ${chapters.length}/${bmInput.chapters.length} 章）`)
  }
  const written: string[] = []
  const put = (rel: string): void => {
    if (!written.includes(rel)) written.push(rel)
  }

  // rev-cli #5：把 doctor 探到的 runtime.reasoningEffort 交给 client —— 显式 null（端点不接受）→ 不发 effort 字段。
  // （此前 doctor 探了不消费 → chatJsonForRole 每次照发 roleConfig.effort → 首次必 400 多花一次 + 整体降档无提示）
  let runtimeReasoningEffort: string | null | undefined = undefined
  try {
    const rtPath = join(outDir, 'runtime.json')
    if (existsSync(rtPath)) {
      const rt = JSON.parse(readFileSync(rtPath, 'utf8')) as { reasoningEffort?: unknown }
      if (rt && rt.reasoningEffort === null) runtimeReasoningEffort = null
      else if (rt && typeof rt.reasoningEffort === 'string' && rt.reasoningEffort.trim() !== '') runtimeReasoningEffort = rt.reasoningEffort.trim()
    }
  } catch { /* runtime.json 不可读 → 按缺省（router 的 per-role effort） */ }
  const llm = o.llm ?? new LlmClient({ baseUrl: o.baseUrl, model: o.model, apiKey: o.apiKey, ...(runtimeReasoningEffort !== undefined ? { reasoningEffort: runtimeReasoningEffort } : {}) })
  const rerunStart = llm.stats.reruns

  // ---- 调用账 ----
  let baseCalls = 0
  let retryCalls = 0
  let hitCap = false
  const reruns = (): number => Math.max(0, llm.stats.reruns - rerunStart)
  const used = (): number => baseCalls + retryCalls + reruns()
  /**
   * 整段调用账（v2.0 Phase 1 并发口径）：块开始记一次基线（calls / retries / reruns），块结束一次性结算。
   *
   * 并发下**不能**再按 `llm.stats.calls` 的 per-item 快照记账——同一批在途调用会互相计入对方的 delta，
   * 账要虚高；agent 层的 `res.calls` 是「计划的 attempt 数」，凭证失效被短路时请求并未发出，照它记账也虚高
   * （rev-dr D-2：实测真实 40 次 HTTP，账上 46+7）。改为整段 delta 后：**账上总数 === 真实发出的 HTTP 数**
   * （无重试/无 JSON 重跑时 baseCalls 精确等于 agent 层口径 3N+7W+12）。
   *
   * 分解：真实 HTTP = baseCalls + retryCalls（HTTP 级重试）+ rerunCalls（JSON 重跑，`reruns()` 已是全局增量）。
   */
  const deltaStart = (): { calls: number; retries: number; reruns: number } => ({
    calls: llm.stats.calls,
    retries: llm.stats.retries,
    reruns: llm.stats.reruns,
  })
  const settleDelta = (b: { calls: number; retries: number; reruns: number }): { calls: number; retries: number; reruns: number } => {
    const real = Math.max(0, llm.stats.calls - b.calls)
    const retryDelta = Math.max(0, llm.stats.retries - b.retries)
    const rerunDelta = Math.max(0, llm.stats.reruns - b.reruns)
    baseCalls += Math.max(0, real - retryDelta - rerunDelta)
    retryCalls += retryDelta
    if (used() >= hardCap) hitCap = true
    return { calls: real, retries: retryDelta, reruns: rerunDelta }
  }
  const capWarning = (stage: string): boolean => {
    if (used() < hardCap) return false
    hitCap = true
    warnings.push(`调用账触顶（硬上限 ${hardCap}）：已达 ${used()} 次，停止新增调用（${stage} 未完成）`)
    return true
  }

  // ---- 凭证失效快速中止（借鉴 MIT 仓库 lcviovoiv-bot/deepreview 的 AUTH_HOLD）----
  // 端点返回 401 / 403 时 LlmClient 抛 LLM_AUTH 并置 authFailed（粘性，后续请求不再发 HTTP）。
  // 这里**立刻停止新增调用**，把剩余窗口 / 通道记入未完成清单——不逐窗降级耗完调用账。
  let authAborted = false
  const authFailedNow = (): boolean => authAborted || (llm as { authFailed?: boolean }).authFailed === true
  const authAbort = (stage: string): void => {
    if (authAborted) return
    authAborted = true
    warnings.push(`LLM 端点凭证失效（401 / 403）：${stage} 起停止新增调用（已完成的阶段产物照常落盘；请修复凭证后用 --resume 续跑）`)
  }

  // ---- B-7：解析编辑额外要求（opts.userPrompt 优先，否则回读 outDir/runtime.json），注入 S4/S6 与合规模块 ----
  let resolvedUserPrompt = typeof o.userPrompt === 'string' ? o.userPrompt.trim() : ''
  if (!resolvedUserPrompt) {
    try {
      const prevRt = JSON.parse(readFileSync(join(outDir, 'runtime.json'), 'utf8')) as { userPrompt?: unknown }
      if (typeof prevRt?.userPrompt === 'string') resolvedUserPrompt = prevRt.userPrompt.trim()
    } catch { /* no prior runtime.json */ }
  }
  let userPromptBlock = ''
  if (resolvedUserPrompt) {
    try {
      const upMod = (await import('../viewer/upload.ts')) as unknown as {
        normalizeUserPrompt?: (x: { text: string }) => unknown
        userPromptSection?: (p: unknown) => string
      }
      if (typeof upMod.normalizeUserPrompt === 'function' && typeof upMod.userPromptSection === 'function') {
        userPromptBlock = upMod.userPromptSection(upMod.normalizeUserPrompt({ text: resolvedUserPrompt }))
      } else {
        userPromptBlock = `## 编辑重点与额外要求\n${resolvedUserPrompt}`
      }
    } catch {
      userPromptBlock = `## 编辑重点与额外要求\n${resolvedUserPrompt}`
    }
  }
  // ---- 自进化语义/体例经验（state/learned/）：跨书稿自动注入 S4/S6 提示词 ----
  try {
    const learnedGl = formatLearnedGuidelinesPrompt(loadLearnedRules().guidelines)
    if (learnedGl) userPromptBlock = userPromptBlock ? `${userPromptBlock}\n\n${learnedGl}` : learnedGl
  } catch { /* 自进化目录读取失败不阻断审校 */ }

  // ---- S3 机械层（0 次调用） ----
  let mech = runMechanical(bm)

  // ---- S3 脏题录 PARSE_REF（方案 §6 S3「脏题录走 PARSE_REF → 程序 GB/T 7714 复核」）----
  // 只在 arm B（LLM 可用）且存在脏题录（regex 缺 title / authors / year）时跑；每本 ≤ PARSE_REF_LIMIT 条，
  // **另计**（parseRefCalls，不进 328 / 492 调用账）。arm A / A+ / scanOnly 不跑 → 「arm A = 0 次调用」不变。
  // 模型抽出的字段只**补空**（不覆盖程序已解析的非空字段），冲突只记入 fieldComparisons；
  // 任何字段来自 llm → 条目 provenance='llm' → fuse 的 isLlmRefFinding 归 B 类 confirm / pending / suspected / MAJOR。
  let parseRefCalls = 0
  let refLlmComparisons: { refId: number; raw: string; fields: { fieldKey: string; match: boolean; detail: string; source: string }[] }[] = []
  if (arm === 'B' && !authFailedNow()) {
    const parsed = parseReferences(bm)
    const dirty = parsed.filter((a) => isDirtyRef(a.entry))
    if (dirty.length > 0) {
      const parseCallsBefore = llm.stats.calls
      const audit = await runRefLlmParse(
        llm,
        parsed.map((a) => a.entry),
        async (raw) => {
          // 凭证失效：立刻停止逐条循环（否则每条都白跑一次短路请求，虚增 parseRefCalls）
          if ((llm as { authFailed?: boolean }).authFailed === true) {
            return { value: null, calls: 0, warning: 'LLM 端点凭证已失效，PARSE_REF 中止' }
          }
          const r = await parseRefWithLlmDetailed(llm, raw, { quiet: true })
          return { value: r.value, calls: r.calls, warning: r.warning }
        },
        { limit: PARSE_REF_LIMIT },
      )
      // parseRefCalls 按**真实 HTTP** 计（各条 attempts 累加会虚高）
      audit.parseRefCalls = Math.max(0, llm.stats.calls - parseCallsBefore)
      parseRefCalls = audit.parseRefCalls
      if (authFailedNow()) authAbort('S3 PARSE_REF')
      refLlmComparisons = audit.comparisons
      warnings.push(...audit.warnings)
      if (audit.attempted > 0) {
        // 用合并后的题录重跑机械层（其它检查器与 refs 无关，结果确定不变），并补上 ref_llm findings
        const merged = runMechanical(bm, { refs: audit.entries })
        const llmFindings = buildRefLlmFindings(bm, audit.entries, audit.comparisons)
        mech = { ...merged, findings: [...merged.findings, ...llmFindings] }
        warnings.push(`PARSE_REF：${audit.attempted} 条脏题录送模型抽取（调用 ${audit.parseRefCalls} 次，另计），${llmFindings.length} 条含模型字段须编辑确认`)
      }
    }
  }
  writeJson(p.mechanicalFindings, mech.findings)
  writeJson(p.citationAudit, mech.citationAudit)
  writeJson(p.coverageMechanical, mech.coverage)
  writeJson(p.mechanicalErrors, mech.errors)
  for (const rel of ['mechanical-findings.json', 'citation-audit.json', 'coverage-mechanical.json', 'mechanical-errors.json']) put(rel)

  // ---- 书稿规模 / 单窗上下文预检（0 次调用；token 上界估算，来源见 config/tokens.ts）----
  // 方案 §3 的预算是**字符**（单窗 19,600 字），本地 dsapi 的硬约束是 **contextWindow（token）**。
  // 二者之间原本没有换算：30 万字书稿在 32k 上下文的小模型上会「每窗都超」而无人知道。
  // 这里只做**披露 + 告警**（不阻断、不改预算——改预算会动 §3 的裁剪口径，须另立决策）。
  const manuscriptChars = (bm.blocks ?? []).reduce((n, b) => n + (typeof b.text === 'string' ? b.text.length : 0), 0)
  const manuscriptTokens = estimateTokens((bm.blocks ?? []).map((b) => (typeof b.text === 'string' ? b.text : '')).join('\n'))
  const ctxWindow = typeof o.contextWindow === 'number' && o.contextWindow > 0 ? Math.floor(o.contextWindow) : RUNTIME_DEFAULTS.contextWindow
  const reserveOut = typeof o.maxOutputTokens === 'number' && o.maxOutputTokens > 0 ? Math.floor(o.maxOutputTokens) : RUNTIME_DEFAULTS.maxOutputTokens
  const windowFit = charsFitContext(WINDOW_BUDGET.total, ctxWindow, reserveOut)
  if (!windowFit.fits) {
    warnings.push(
      `单窗输入预算 ${WINDOW_BUDGET.total} 字按 token 上界约 ${windowFit.needed} token，` +
      `超出可用上下文 ${windowFit.available}（contextWindow ${ctxWindow} − 预留输出 ${reserveOut}）；` +
      `本地模型可能每窗截断或报错——建议换更大上下文的模型，或分段送审`,
    )
  }

  // ---- 职务声明 claims（S2.5 的确定性部分；PROOF 的 claim_suspect 在 S4 后追加） ----
  let claims: Claim[] = extractClaims(bm)
  writeJson(p.claims, claims)
  put('claims.json')

  // ---- K 字面检查（有 packsDir 才跑；0 次调用） ----
  let kbRes: KbResult | null = null
  let loadedPacks: LoadedPack[] = []
  if (typeof o.packsDir === 'string' && o.packsDir.trim() !== '') {
    const lp = loadPacksFrom(o.packsDir)
    warnings.push(...lp.warnings)
    loadedPacks = lp.packs
    if (lp.packs.length > 0) {
      try {
        kbRes = checkKb(bm, lp.packs, { asOf, claims, effectiveNow: today() })
        writeJson(join(outDir, 'kb-findings.json'), kbRes)
        put('kb-findings.json')
        warnings.push(...(kbRes.warnings ?? []))
        if (kbRes.staleAtReview) warnings.push(`kb: 时政包 dataAsOf=${String(kbRes.dataAsOf)} 距评审日 > 14 天（staleAtReview）`)
      } catch (e) {
        warnings.push(`checkKb 失败: ${errMsg(e)}`)
      }
    } else {
      warnings.push('packsDir 已给但未装载到任何 K 包（跳过 checkKb）')
    }
  }

  // ---- S3.5 切片 + 覆盖 ----
  const windows = sliceWindows(bm)
  const coverage = buildCoverage(bm, windows)
  writeJson(p.windows, windows)
  writeJson(p.coverage, coverage)
  put('windows.json')
  put('coverage.json')

  // ---- checkpoint ----
  const cp = new CheckpointStore(p.checkpointDir, { resume: o.resume === true })
  let skipped = 0
  let ran = 0

  // ---- S2 卡片 + 台账（arm B） ----
  let cards: CardsResult | null = null
  let ledger: LedgerStore = createLedger()
  if (arm === 'B' && !authFailedNow()) {
    let cr: CardsResult
    // S2 起点快照：整段 delta 记账（并发下 per-item 快照会互相干扰）；**不含** S3 PARSE_REF 的调用
    // （那些另计，见 rev-dr2 R-2）
    const s2Before = deltaStart()
    try {
      cr = await runCards(llm, bm, { resume: cp, concurrency: STAGE_CONCURRENCY })
    } catch (e) {
      // 凭证失效：中止整轮（cards 保持 null → S4/S6 的上下文降级为空），不抛
      if (!isAuthError(e)) throw e
      authAbort('S2')
      cr = { bookCard: { title: bm.title }, chapterCards: {}, ledger: createLedger(), calls: 0, skipped: 0, ran: 0, warnings: [] }
    }
    // 整段真实 HTTP 结算（成功 / 凭证失效同一条路：账上 === 实际发出的 HTTP，不按 agent 层「计划 attempt 数」）
    settleDelta(s2Before)
    cards = cr
    ledger = cr.ledger
    skipped += cr.skipped ?? 0
    ran += cr.ran ?? 0
    warnings.push(...(cr.warnings ?? []))
    put('cards/book-card.json')
    writeJson(join(p.cardsDir, 'book-card.json'), cr.bookCard)
    for (const [cid, cc] of Object.entries(cr.chapterCards)) {
      writeJson(join(p.cardsDir, `chapter-${cid}.json`), cc)
    }
    writeJson(join(p.cardsDir, 'index.json'), {
      chapterIds: Object.keys(cr.chapterCards).slice().sort(),
      bookCard: 'book-card.json',
      chapterCardPattern: 'chapter-<chapterId>.json',
    })
    put('cards/index.json')
    try {
      saveLedger(outDir, ledger)
      put('ledger/terms.json')
      put('ledger/claims.json')
      put('ledger/crossRefs.json')
    } catch (e) {
      warnings.push(`saveLedger 失败: ${errMsg(e)}`)
    }
  }

  // ---- S2.5 章级时政检索（0 次调用；依赖 S2 的书卡 / 章卡 / 台账） ----
  let chapterAffairs: ChapterAffairsContext | null = null
  try {
    chapterAffairs = buildChapterAffairs({
      bm,
      cards,
      ledger,
      claims,
      packs: loadedPacks,
      asOf,
      effectiveNow: today(),
    })
    writeJson(p.chapterAffairsContext, chapterAffairs)
    put('chapter-affairs-context.json')
    warnings.push(...chapterAffairs.warnings)
  } catch (e) {
    warnings.push(`buildChapterAffairs 失败: ${errMsg(e)}`)
  }

  if (arm === 'B' && used() >= hardCap) {
    hitCap = true
    warnings.push(`调用账触顶（硬上限 ${hardCap}）：S2 后已达 ${used()} 次，停止新增调用（S4 / S6 未完成）`)
  }

  // ---- S3.5 窗口时政裁剪（0 次调用；≤8 条 / 单条 ≤400 字 / no-affairs / 孤块并入） ----
  let windowAffairs: WindowAffairsContext | null = null
  try {
    windowAffairs = buildAllWindowAffairs({ chapterContext: chapterAffairs, windows })
    writeJson(p.windowAffairsContext, windowAffairs)
    put('window-affairs-context.json')
    if (windowAffairs.summary.noAffairsWindows > 0) {
      warnings.push(`S3.5 时政裁剪：${windowAffairs.summary.noAffairsWindows}/${windowAffairs.summary.totalWindows} 窗无时政命中（no-affairs）`)
    }
  } catch (e) {
    warnings.push(`buildAllWindowAffairs 失败: ${errMsg(e)}`)
  }

  // ---- S4 窗口评审 ----
  const candidates: ModelCandidate[] = []
  const unanchored: ModelCandidate[] = []
  const rejected: ModelCandidate[] = []
  const suspectAgg: ClaimSuspect[] = []
  let ctxBudget: ContextBudget | null = null
  let s4Stopped = false
  /** 本次真正评审完成的窗口 key（命中检查点或跑完），用于区分「上次的产物」与「本次的成果」 */
  const windowKeysReviewed = new Set<string>()

  if (arm === 'B' || arm === 'A+') {
    // S3.5 的时政检索是同步 CPU 长任务（秒级）→ 先进让一轮，让 undici 清掉已被服务端关掉的空闲 socket
    // （否则并发第一批会踩 ECONNRESET，见 yieldEventLoop 注释）
    await yieldEventLoop()
    const s4Before = deltaStart()
    type S4Outcome =
      | { kind: 'review'; win: Window; key: string; res: WindowReviewResult }
      | { kind: 'proof'; win: Window; key: string; res: ProofResult }
      | { kind: 'reviewHit'; win: Window; key: string; res: WindowReviewResult }
      | { kind: 'proofHit'; win: Window; key: string; res: ProofResult }

    if (authFailedNow()) {
      authAbort('S4')
      s4Stopped = true
    } else if (capWarning('S4')) {
      s4Stopped = true
    } else {
      // v2.0 Phase 1：窗口**间**有界并发（每窗内部 4 路 VERIFIER 本来已并发）。
      // worker 只负责「跑 / 读检查点 + 落检查点」，合并与落盘一律等 mapBounded 返回后按**窗口序**做
      // → candidates / unanchored / rejected / warnings / suspectAgg / ctxBudget / window-results 与串行逐序一致。
      const outcomes = await mapBounded(windows, STAGE_CONCURRENCY, async (win): Promise<S4Outcome | null> => {
        // 凭证失效后不再开新窗（在途窗各自收尾）。
        // 注：触顶（hardCap）在**整块入口**判一次（capWarning('S4') → 整块跳过，见上方）；
        // 段内不再逐窗判——整段 delta 结算意味着段内 used() 不变，逐窗判是死代码。
        // 代价：并发 6 时最多 6 个在途窗越过 hardCap 边界（有界过冲），与「有界并发」的取舍一致。
        if (s4Stopped || authFailedNow()) return null
        const key = arm === 'B' ? `S4/window/${win.windowId}` : `S4/proof/${win.windowId}`
        const hit = cp.resume ? cp.load(key) : ({ hit: false } as const)
        if (hit.hit) {
          return arm === 'B'
            ? { kind: 'reviewHit', win, key, res: hit.value as WindowReviewResult }
            : { kind: 'proofHit', win, key, res: hit.value as ProofResult }
        }
        try {
          if (arm === 'B') {
            const res = await runWindowReview(llm, bm, win, windowCtxInput(bm, win, cards, ledger, mech.findings, windowAffairs), {
              precision,
              includeProof: true,
              ...(userPromptBlock ? { userPrompt: userPromptBlock } : {}),
            })
            cp.save(key, res)
            return { kind: 'review', win, key, res }
          }
          // arm A+：只 PROOF（每窗 1 次）
          const res = await runProof(llm, bm, win, windowCtxInput(bm, win, cards, ledger, mech.findings, windowAffairs), {
            precision,
            ...(userPromptBlock ? { userPrompt: userPromptBlock } : {}),
          })
          cp.save(key, res)
          return { kind: 'proof', win, key, res }
        } catch (e) {
          // 凭证失效（rev-dr D-1）：**不落检查点、不写 window-results**——
          // 否则 --resume 永不再跑这个窗口，报告却声称「已评审 12/12」。
          if (!isAuthError(e)) throw e
          authAbort('S4')
          s4Stopped = true
          return null
        }
      })
      for (const oc of outcomes) {
        if (oc === null) continue
        windowKeysReviewed.add(oc.key)
        if (oc.kind === 'reviewHit' || oc.kind === 'proofHit') skipped += 1
        else ran += 1
        if (oc.kind === 'review' || oc.kind === 'reviewHit') {
          const res = oc.res
          candidates.push(...res.candidates)
          unanchored.push(...res.unanchored)
          rejected.push(...res.rejected)
          warnings.push(...res.warnings)
          if (Array.isArray(res.claimSuspects)) suspectAgg.push(...(res.claimSuspects as ClaimSuspect[]))
          if (res.contextBudget) ctxBudget = mergeContextBudget(ctxBudget, res.contextBudget)
          writeJson(join(p.windowResultsDir, `${oc.win.windowId}.json`), {
            windowId: oc.win.windowId,
            calls: res.calls,
            retries: res.retries,
            partial: res.partial,
            candidates: res.candidates,
            rejected: res.rejected,
            unanchored: res.unanchored,
          })
        } else {
          const res = oc.res
          candidates.push(...res.candidates)
          unanchored.push(...res.unanchored)
          warnings.push(...res.warnings)
          suspectAgg.push(...res.claimSuspects)
          if (res.contextBudget) ctxBudget = mergeContextBudget(ctxBudget, res.contextBudget)
          writeJson(join(p.windowResultsDir, `${oc.win.windowId}.json`), {
            windowId: oc.win.windowId,
            calls: res.calls,
            retries: res.retries,
            candidates: res.candidates,
            claimSuspects: res.claimSuspects,
          })
        }
      }
    }
    // 整段 delta 结算：S4 的真实 HTTP = baseCalls + retryCalls + rerunCalls（含凭证失效时已发出的那部分）
    settleDelta(s4Before)
  }

  // ---- S5 章级归并（方案 §6 S5 / §3「12 章 × 1」；arm B）----
  // 产出 chapter-review/<chapterId>.json（章评 + rejected）+ 台账 stage:'S5' 增量；
  // 归并出的候选仍要过 quote 回定位才进 fuse。**不产 suggestedEdit**（S5 不新造替换文本）。
  // 失败 / 触顶 / 凭证失效都不阻断：失败的章记入 unfinishedMergeChapters 并披露。
  const unfinishedMergeChapters: string[] = []
  /** 本次真正归并完成的章（命中检查点或跑完）；未完成的章按它判定（与窗口的 R-1 同口径） */
  const mergeChaptersDone = new Set<string>()
  let mergeCalls = 0
  let mergeRetries = 0
  if (arm === 'B') {
    const s5Before = deltaStart()
    if (authFailedNow()) {
      authAbort('S5')
      unfinishedMergeChapters.push(...(bm.chapters ?? []).map((c) => c.chapterId))
    } else if (capWarning('S5')) {
      unfinishedMergeChapters.push(...(bm.chapters ?? []).map((c) => c.chapterId))
    } else {
      // 机械层已知项按章给（与 S4 的 mechanicalKnownText 同口径，但按整章）
      const mechTextByChapter: Record<string, string> = {}
      for (const ch of bm.chapters ?? []) {
        const ids = new Set(ch.blockIds ?? [])
        mechTextByChapter[ch.chapterId] = mech.findings
          .filter((f) => ids.has(f.blockId))
          .slice(0, 30)
          .map((f) => `- ${f.blockId} [${f.checkerId}${f.ruleId ? `/${f.ruleId}` : ''}] ${f.message}｜原：${f.old}${f.newText ? ` → ${f.newText}` : ''}`)
          .join('\n')
      }
      // S5 也走检查点（`S5/merge/<chapterId>`）：否则 --resume 会重发 12 次 MERGE
      // （S2/S4/S6 都有检查点，S5 漏了会让续跑多花 N 次调用）。
      const s5Pending = (bm.chapters ?? []).map((c) => c.chapterId)
      /** 归并候选（进 fuse）与 rejected 汇总——声明在 try 之前，catch（凭证失效）也要落盘 */
      const mergeCandidates: ModelCandidate[] = []
      const allRejected: { chapterId: string; reason: string; quote: unknown }[] = []
      try {
        /** 落单章 S5 产物（chapter-review/<chapterId>.json）+ 收集归并候选 / rejected */
        const persistChapter = (ch: import('./merge.ts').ChapterMergeResult): void => {
          mergeCandidates.push(...ch.candidates)
          unanchored.push(...ch.unanchored)
          writeJson(join(outDir, 'chapter-review', `${ch.chapterId}.json`), {
            chapterId: ch.chapterId,
            title: ch.title,
            calls: ch.calls,
            retries: ch.retries,
            failed: ch.failed,
            candidateCount: ch.candidates.length,
            unanchoredCount: ch.unanchored.length,
            rejected: ch.rejected.map((r) => ({ reason: r.reason, quote: (r.raw as { quote?: unknown })?.quote ?? null })),
            chapterComment: ch.chapterComment,
            windows: ch.windows,
          })
          put(`chapter-review/${ch.chapterId}.json`)
          for (const r of ch.rejected) allRejected.push({ chapterId: ch.chapterId, reason: r.reason, quote: (r.raw as { quote?: unknown })?.quote ?? null })
        }
        const mr = await runChapterMerge(llm, bm, candidates, windows, mechTextByChapter, {
          onChapter: persistChapter,
          // 逐章检查点：命中的章直接复用，不再发调用
          loadChapter: (chapterId) => {
            if (!cp.resume) return null
            const hit = cp.load(`S5/merge/${chapterId}`)
            if (!hit.hit) return null
            skipped += 1
            mergeChaptersDone.add(chapterId)
            // 命中的章必须同步从 s5Pending 里删（rev-s5b R-1）：
            // 否则 --resume 会把「已完成并命中检查点」的章误报成未完成。
            const at = s5Pending.indexOf(chapterId)
            if (at >= 0) s5Pending.splice(at, 1)
            return hit.value as import('./merge.ts').ChapterMergeResult
          },
          saveChapter: (chapterId, result) => {
            cp.save(`S5/merge/${chapterId}`, result)
            ran += 1
            mergeChaptersDone.add(chapterId)
            const at = s5Pending.indexOf(chapterId)
            if (at >= 0) s5Pending.splice(at, 1)
          },
          concurrency: STAGE_CONCURRENCY,
        })
        mergeCalls = mr.calls
        mergeRetries = mr.retries
        warnings.push(...mr.warnings)
        if (mr.failed.length > 0) unfinishedMergeChapters.push(...mr.failed)
        // 归并候选进 fuse（path = chapter:<id>:merge，会被 fuse 计为独立一路）
        if (allRejected.length > 0) {
          writeJson(join(outDir, 'chapter-review', 'rejected.json'), { schema: 'bookreview/chapter-rejected/1', rejected: allRejected })
          put('chapter-review/rejected.json')
        }
        candidates.push(...mergeCandidates)
        if (mr.failed.length > 0) {
          warnings.push(`S5 章级归并：${mr.failed.length} 章失败（${mr.failed.join('、')}），这些章的候选按 S4 原样进裁决`)
        }
        // 未完成 = 失败 + 仍未落检查点的（本次真正归并完成的已在 mergeChaptersDone）
        for (const cid of s5Pending) {
          if (!mergeChaptersDone.has(cid) && !unfinishedMergeChapters.includes(cid)) unfinishedMergeChapters.push(cid)
        }
      } catch (e) {
        // 凭证失效：**已完成的章照常落产物与检查点**（--resume 只补未完成的），
        // 未完成的章记入 unfinishedMergeChapters。runChapterMerge 抛出时已完成章的结果在
        // `mergePartial` 里（下方 try 之前已挂上 onChapter 回调）。
        if (!isAuthError(e)) throw e
        authAbort('S5')
        // 凭证失效前已发出的 S5 调用要如实记账（不能因为抛错就报 0）。
        // S5 段末尾的 settleDelta 按真实 HTTP 整段结算（rev-s5b R-2：不得重复记账）。
        mergeCalls = Math.max(0, llm.stats.calls - s5Before.calls)
        // 已完成的章已通过 onChapter 落盘；rejected 汇总也要落
        if (allRejected.length > 0) {
          writeJson(join(outDir, 'chapter-review', 'rejected.json'), { schema: 'bookreview/chapter-rejected/1', rejected: allRejected })
          put('chapter-review/rejected.json')
        }
        candidates.push(...mergeCandidates)
        // 只报本次没归并成的章（已完成的在 mergeChaptersDone）
        for (const ch of bm.chapters ?? []) {
          if (!mergeChaptersDone.has(ch.chapterId) && !unfinishedMergeChapters.includes(ch.chapterId)) {
            unfinishedMergeChapters.push(ch.chapterId)
          }
        }
      }
    }
    // 整段 delta 结算（成功 / 凭证失效同一条路 → 账上 === 真实 HTTP，天然不重复记账）
    settleDelta(s5Before)
  }

  // ---- S6 全书 9 通道（arm B） ----
  const unfinishedChannels: string[] = []
  const unfinishedWindows: string[] = []
  // S4：因触顶未评审的窗口（s4Stopped）与 S6：因触顶未跑的通道，一并披露（§12.3）
  if (s4Stopped || authAborted || (arm === 'B' && used() >= hardCap)) {
    // 未完成 = **本次运行**没有评审的窗口：既没跑完、也没有命中检查点（`windowKeysReviewed`）。
    // 刻意**不**用 `window-results/` 目录兜底——那里可能是**上一次运行**（凭证失效前）留下的，
    // 会把「本次中途失效的窗口」误判成已完成（rev-dr D-1 / rev-dr2 R-1）。
    for (const win of windows) {
      const key = arm === 'B' ? `S4/window/${win.windowId}` : `S4/proof/${win.windowId}`
      if (!windowKeysReviewed.has(key)) unfinishedWindows.push(win.windowId)
    }
  }
  if (arm === 'B') {
    const channelCtx: ChannelContext = {
      bookCard: cards?.bookCard ?? { title: bm.title },
      chapterCards: cards?.chapterCards ?? {},
      ledger,
      citationAudit: mech.citationAudit,
      mechanicalFindings: mech.findings,
    }
    // v2.0 Phase 1：通道**间**有界并发（并发度 6）；合并 / 落盘仍按 CHANNEL_TASKS 序（确定性）。
    const s6Before = deltaStart()
    const channelDone = new Set<string>()
    if (authFailedNow()) {
      authAbort('S6')
      for (const ch of CHANNEL_TASKS) unfinishedChannels.push(ch)
    } else if (capWarning('S6')) {
      // 触顶：整块跳过（与 S4 同口径）→ 全部通道记未完成
      for (const ch of CHANNEL_TASKS) unfinishedChannels.push(ch)
    } else {
      const chOutcomes = await mapBounded(
        Array.from(CHANNEL_TASKS),
        STAGE_CONCURRENCY,
        async (ch): Promise<{ ch: string; res: ChannelRunResult; hit: boolean } | null> => {
          // 凭证失效 / 触顶后不再开新通道（在途通道各自收尾）
          if (authFailedNow()) return null
          const key = `S6/channel/${ch}`
          const hit = cp.resume ? cp.load(key) : ({ hit: false } as const)
          if (hit.hit) return { ch, res: hit.value as ChannelRunResult, hit: true }
          try {
            const totalBookChars = (bm.blocks ?? []).reduce((acc, b) => acc + (typeof b?.text === 'string' ? b.text.length : 0), 0)
            const effMaxBookChars = o.maxBookChars !== undefined
              ? o.maxBookChars
              : (totalBookChars > 0 && totalBookChars <= S6_VERBATIM_CHAR_THRESHOLD ? S6_VERBATIM_CHAR_THRESHOLD : undefined)
            const res = await runChannelDetailed(ch, llm, bm, channelCtx, {
              maxBookChars: effMaxBookChars,
              ...(userPromptBlock ? { userPrompt: userPromptBlock } : {}),
            })
            cp.save(key, res)
            return { ch, res, hit: false }
          } catch (e) {
            // 凭证失效：不落检查点（--resume 会重跑该通道），该通道记未完成
            if (!isAuthError(e)) throw e
            authAbort('S6')
            return null
          }
        },
      )
      for (let ci = 0; ci < CHANNEL_TASKS.length; ci++) {
        const ch = CHANNEL_TASKS[ci]!
        const oc = chOutcomes[ci] ?? null
        if (oc === null) {
          unfinishedChannels.push(ch)
          continue
        }
        const res = oc.res
        channelDone.add(ch)
        if (oc.hit) skipped += 1
        else ran += 1
        candidates.push(...res.candidates)
        unanchored.push(...res.unanchored)
        warnings.push(...res.warnings)
        if (res.failed) unfinishedChannels.push(ch)
        writeJson(join(p.globalDir, `${ch}.json`), {
          channel: ch,
          calls: res.calls,
          retries: res.retries,
          failed: res.failed,
          candidates: res.candidates,
        })
      }
    }
    if (authFailedNow()) {
      // 中止后未完成的通道（本次没跑完、也没命中检查点的）全部披露
      for (const ch of CHANNEL_TASKS) if (!channelDone.has(ch) && !unfinishedChannels.includes(ch)) unfinishedChannels.push(ch)
    }
    // 整段 delta 结算（S6 的真实 HTTP 计入 baseCalls / retryCalls，与 S4 同口径）
    settleDelta(s6Before)
    if (unfinishedChannels.length > 0) warnings.push(`未完成通道: ${unfinishedChannels.join(', ')}`)
  }
  if (unfinishedWindows.length > 0) {
    warnings.push(`未完成窗口（触顶，未评审）: ${unfinishedWindows.length} / ${windows.length}（${unfinishedWindows.slice(0, 8).join(', ')}${unfinishedWindows.length > 8 ? ' …' : ''}）`)
  }

  // ---- claims：并入 PROOF 的 claim_suspect；台账增量写回（方案 §4 P3「S4 各窗追加候选 stage:'S4'」）----
  if (suspectAgg.length > 0) {
    try {
      const before = claims.length
      claims = addClaimsFromLlm(claims, suspectAgg, bm)
      writeJson(p.claims, claims)
      // 新增的声明进台账 claims 分册（stage:'S4'；按 claimId 去重，重复的不重复追加）
      const added = claims.slice(before)
      if (added.length > 0) {
        const n = appendEntries(ledger, 'S4', { claims: claimsToLedgerEntries(added, 'S4') })
        if (n > 0) warnings.push(`台账 S4 增量：claims 分册新增 ${n} 条（PROOF 的 claim_suspect）`)
      }
    } catch (e) {
      warnings.push(`addClaimsFromLlm 失败: ${errMsg(e)}`)
    }
  }

  // ---- S5 台账增量写回（方案 §4 P3 / §6 S5「stage:'S5'，kind: mechanical / interpretive 分列」）----
  // 归并后新增的 claim 进 claims 分册（stage:'S5'）；S4 候选里带 candidateType='claim_suspect' 的
  // 同样按 S5 归并结果回写。追加失败只记 warning（不阻断；台账是辅助材料，不是裁决输入）。
  if (arm === 'B' && mergeChaptersDone.size > 0) {
    try {
      const s5Claims = claims.filter((c) => !ledger.claims.some((e) => e.claimId === c.claimId))
      if (s5Claims.length > 0) {
        const n = appendEntries(ledger, 'S5', { claims: claimsToLedgerEntries(s5Claims, 'S5') })
        if (n > 0) warnings.push(`台账 S5 增量：claims 分册新增 ${n} 条`)
      }
    } catch (e) {
      warnings.push(`台账 S5 增量写回失败: ${errMsg(e)}`)
    }
    try {
      saveLedger(outDir, ledger)
    } catch (e) {
      warnings.push(`saveLedger（S5 后）失败: ${errMsg(e)}`)
    }
  }

  // ---- B-10 + P0-4：STEM 公式抽取 + 符号一致性台账（OMML / LaTeX / 只读 OCR 侧车；纯确定性、零外联） ----
  let stemComments: ReviewDocument['comments'] = []
  try {
    const stemInputs: import('../stem/symbol-ledger.ts').SymbolFormulaInput[] = []
    if (bm.source === 'docx' && typeof bm.sourcePath === 'string' && existsSync(bm.sourcePath)) {
      const { extractDocxOmmlFormulas } = await import('../doc/docx.ts')
      const ommls = extractDocxOmmlFormulas(readFileSync(bm.sourcePath))
      for (const f of ommls) {
        const blk = bm.blocks.find((b) => b.docxParagraph === f.paraIndex) ?? bm.blocks[0]
        if (!blk) continue
        stemInputs.push({
          formulaId: f.formulaId,
          latex: f.latex,
          source: 'omml',
          location: { chapterId: blk.chapterId, blockId: blk.blockId, charStart: 0, charEnd: Math.min(blk.text.length, 32) },
        })
      }
    }
    const pushSidecarEntries = (sidecar: import('../stem/ocr-sidecar.ts').LoadedOcrSidecar): void => {
      for (const e of sidecar.entries) {
        const best = e.chosen ?? e.candidates[0]
        const blk = bm.blocks.find((b) => b.blockId === e.blockId)
        if (!blk || !best?.latex) continue
        stemInputs.push({
          formulaId: `ocr-${e.blockId}`,
          latex: best.latex,
          source: 'sidecar',
          confidence: best.confidence,
          location: {
            chapterId: blk.chapterId,
            blockId: blk.blockId,
            charStart: e.charStart ?? 0,
            charEnd: e.charEnd ?? Math.min(blk.text.length, 32),
          },
        })
      }
    }
    let ocrDisclosure: unknown = null
    if (typeof o.formulaOcrSidecar === 'string' && o.formulaOcrSidecar.trim() !== '') {
      const { loadOcrSidecar, ocrSidecarDisclosure } = await import('../stem/ocr-sidecar.ts')
      const sidecar = loadOcrSidecar(o.formulaOcrSidecar.trim())
      ocrDisclosure = ocrSidecarDisclosure(sidecar)
      if (sidecar) pushSidecarEntries(sidecar)
    } else if (process.env.FORMULA_OCR_URL) {
      const { loadOcrSidecarViaHttp } = await import('../stem/ocr-sidecar.ts')
      const httpRes = await loadOcrSidecarViaHttp({
        url: process.env.FORMULA_OCR_URL,
        blockIds: bm.blocks.slice(0, 200).map((b) => b.blockId),
      })
      ocrDisclosure = httpRes.disclosure
      if (httpRes.sidecar) pushSidecarEntries(httpRes.sidecar)
      else if (httpRes.reason) warnings.push(`STEM OCR 回环侧车不可用（已跳过）：${httpRes.reason}`)
    }
    if (stemInputs.length > 0 || ocrDisclosure) {
      const { buildSymbolFormulaLedger } = await import('../stem/symbol-ledger.ts')
      const stemLedger = buildSymbolFormulaLedger(stemInputs)
      writeJson(join(outDir, 'stem-ledger.json'), {
        schemaVersion: 'bookreview/stem-ledger/1',
        formulaCount: stemInputs.length,
        ocrDisclosure,
        ...stemLedger,
      })
      put('stem-ledger.json')
      if (stemLedger.issues.length > 0) {
        warnings.push(`STEM 符号台账检出 ${stemLedger.issues.length} 处公式符号一致性待核项（详见 stem-ledger.json）`)
      }
      if (Array.isArray(stemLedger.comments) && stemLedger.comments.length > 0) {
        stemComments = stemLedger.comments as ReviewDocument['comments']
      }
    }
  } catch (e) {
    warnings.push(`STEM 公式台账跳过: ${errMsg(e)}`)
  }

  // ---- B-9 + P0-3：从已装载且已审签的 M-K2 / M-K3 知识包抽取权威原文池（严格守 asOf / signedOff / staleAtReview 红线） ----
  const citeAuthorities: {
    entryId: string; packId: string; kind?: string; text: string; packVersion: string; effectiveFrom: string | null; packBuiltAt: string; supersedes?: string | null
  }[] = []
  const isStaleAffairs = Boolean(kbRes?.staleAtReview)
  for (const lp of loadedPacks) {
    const pid = lp.manifest.packId
    if (!pid.startsWith('M-K2') && !pid.startsWith('M-K3')) continue
    if (!lp.signedOff) continue // 红线：未审签包只读不裁决，严禁升格 rule_k
    if (isStaleAffairs && pid.startsWith('M-K2')) continue // 红线：超期时政包（>14天）严禁产出 rule_k
    for (const e of lp.entries) {
      if (pid.startsWith('M-K2') && e.kind !== 'speech' && e.kind !== 'affairs' && e.kind !== 'org') continue
      const txt = typeof e.text === 'string' ? e.text.trim() : ''
      if (txt.length < 6) continue
      const meta = (e.meta ?? {}) as Record<string, unknown>
      const efRaw = typeof meta.effectiveFrom === 'string' ? meta.effectiveFrom.trim()
        : (typeof meta.validFrom === 'string' ? meta.validFrom.trim() : '')
      // 红线：M-K2/M-K2N/M-K3 必带有效 effectiveFrom 且 ≤ asOf（永不取晚于 asOf 的条目）
      if (!/^\d{4}-\d{2}-\d{2}$/.test(efRaw) || efRaw > asOf) continue
      const sup = typeof meta.supersedes === 'string' && meta.supersedes.trim() ? meta.supersedes.trim() : null
      citeAuthorities.push({
        entryId: e.entryId,
        packId: pid,
        kind: e.kind,
        text: txt,
        packVersion: lp.manifest.version,
        effectiveFrom: efRaw,
        packBuiltAt: lp.manifest.builtAt,
        supersedes: sup,
      })
    }
  }

  // ---- S7 融合裁决（fuse；动态 import + 容错） ----
  const fuseInput: FuseInputLike = {
    bm,
    mechanical: mech.findings,
    kb: kbRes ? kbRes.findings : [],
    kbRisk: kbRes ? kbRes.riskItems : [],
    candidates,
    asOf,
    dataAsOf: kbRes ? kbRes.dataAsOf : null,
    staleAtReview: kbRes ? kbRes.staleAtReview : false,
    asOfStale: asOfStaleOf(asOf),
    citationAudit: mech.citationAudit,
    coverage: { coverage, mechanical: mech.coverage },
    bookTitle: bm.title,
    bookId: bm.bookId,
    unanchored,
    ...(citeAuthorities.length > 0 ? { citeAuthorities } : {}),
  }

  let fuseOut: FuseOutputLike | null = null
  let fuseStatus: 'ok' | 'fallback' = 'fallback'
  try {
    if (typeof o.arbitrate === 'function') {
      fuseOut = o.arbitrate(fuseInput)
    } else {
      const mod = (await import('../fuse/index.ts')) as unknown as {
        arbitrate?: (input: unknown) => FuseOutputLike
      }
      if (typeof mod?.arbitrate === 'function') fuseOut = mod.arbitrate(fuseInput)
    }
  } catch (e) {
    warnings.push(`fuse.arbitrate 调用失败，回退最小 ReviewDocument 桩: ${errMsg(e)}`)
    fuseOut = null
  }
  if (fuseOut) fuseStatus = 'ok'
  else warnings.push('fuse 不可用：review.json 为最小桩（comments 只含 mechanical findings）')

  const doc: ReviewDocument = fuseOut ? fuseOut.doc : fallbackDoc(bm, mech.findings, asOf)
  // P0-4：把 STEM 符号一致性待核项（triage:'risk' / 禁升 BLOCKER/CRITICAL）去重并入 review.json，使工作台与报告可见
  if (stemComments.length > 0) {
    const existingIds = new Set(doc.comments.map((c) => c.commentId))
    for (const sc of stemComments) {
      if (existingIds.has(sc.commentId)) continue
      existingIds.add(sc.commentId)
      doc.comments.push(sc)
      doc.stats.total = doc.comments.length
      doc.stats.byTriage[sc.triage] = (doc.stats.byTriage[sc.triage] ?? 0) + 1
      doc.stats.bySeverity[sc.severity] = (doc.stats.bySeverity[sc.severity] ?? 0) + 1
      doc.stats.byPolicy[sc.actionPolicy] = (doc.stats.byPolicy[sc.actionPolicy] ?? 0) + 1
    }
  }
  // D-075：确定性年号→公元换算护栏（纠正模型通道 MINOR 降级与说明文字误填 suggestedEdit）
  try {
    const { applyEraGuard } = await import('../fuse/era-guard.ts')
    if (applyEraGuard(doc, bm) > 0) {
      const { computeStats, computeVerdict } = await import('../fuse/triage.ts')
      doc.stats = computeStats(doc)
      doc.verdict = computeVerdict(doc)
    }
  } catch { /* 护栏异常不影响主链 */ }

  const disagreement: DisagreementLike[] = fuseOut ? fuseOut.disagreement ?? [] : []
  const unanchoredOut: ModelCandidate[] = fuseOut ? fuseOut.unanchored ?? unanchored : unanchored

  writeJson(p.review, doc)
  put('review.json')

  // v2.0 §3.8 R2-03：PDF 坐标高亮 sidecar（review.pdf-bbox.json）。仅 PDF 输入落盘；失败不影响主链。
  if (o.sourceBuf && bm.source === 'pdf') {
    try {
      const pdfMod = (await import('../doc/pdf-annotate.ts')) as unknown as {
        annotatePdfReview?: (i: unknown) => unknown
      }
      if (typeof pdfMod.annotatePdfReview === 'function') {
        const sidecar = pdfMod.annotatePdfReview({ pdf: o.sourceBuf, bookmap: bm, comments: doc.comments, bookId: bm.bookId, sourceSha256: bm.sourceSha256 })
        writeJson(p.pdfBbox, sidecar)
        put('review.pdf-bbox.json')
      }
    } catch (e) {
      warnings.push(`PDF 坐标高亮 sidecar 生成失败（已跳过）：${errMsg(e)}`)
    }
  }
  const effective = replay(doc, [])
  writeJson(p.effective, effective)
  put('review.effective.json')
  writeJson(p.disagreement, disagreement)
  put('disagreement.json')
  writeJson(p.unanchored, unanchoredOut)
  put('unanchored.json')

  // ---- 报告（report 模块；动态 import + 容错） ----
  let md = ''
  let html = ''
  // v2.0 §3.7：出版国标合规补丁（纯程序、零外联）。总字数用 BookMap 全书字符数（版面检查字数口径）。
  // B-2：补齐实参（manuscriptTexts / frontMatter / coreBlockIds / headers / editorFocus）——
  // 由 src/compliance/extract.ts 从 BookMap 与既有 runtime.json 确定性抽取（抽不到不传，不据此降级）。
  let compliance: import('../compliance/types.ts').ComplianceResult | null = null
  try {
    const compMod = (await import('../compliance/index.ts')) as unknown as {
      runCompliance?: (i: unknown) => import('../compliance/types.ts').ComplianceResult
    }
    const extMod = (await import('../compliance/extract.ts')) as unknown as {
      complianceInputsFromBookMap?: (i: unknown) => {
        manuscriptTexts: string[]; frontMatter: Record<string, string>; coreBlockIds: string[]; headers: string[]; editorFocus: string
      }
    }
    if (typeof compMod.runCompliance === 'function') {
      const totalChars = bm.chapters.reduce((n, c) => n + (c.charCount ?? 0), 0)
      let runtimePrev: unknown = null
      try { runtimePrev = JSON.parse(readFileSync(join(outDir, 'runtime.json'), 'utf8')) } catch { runtimePrev = null }
      const compIn = typeof extMod.complianceInputsFromBookMap === 'function'
        ? extMod.complianceInputsFromBookMap({ bm, runtime: runtimePrev })
        : { manuscriptTexts: [], frontMatter: {}, coreBlockIds: [], headers: [], editorFocus: '' }
      // 编辑重点：runtime.json 的 userPrompt（若调用方以 opts 显式传入则优先）。
      const focusOpt = (o as unknown as { userPrompt?: unknown }).userPrompt
      const editorFocus = typeof focusOpt === 'string' && focusOpt.trim() !== '' ? focusOpt.trim() : compIn.editorFocus
      // reportText：本次调用点位于报告渲染**之前**，尚无独立报告文本；历史 report.md 内含合规小节自身的
      // 「地图审图号」等表头字面，回灌会自触发关键词预警（误报），故不传（有输入依据才判）。
      compliance = compMod.runCompliance({
        comments: doc.comments,
        totalChars,
        manuscriptTexts: compIn.manuscriptTexts,
        frontMatter: compIn.frontMatter,
        coreBlockIds: compIn.coreBlockIds,
        headers: compIn.headers,
        ...(editorFocus ? { editorFocus } : {}),
      })
    }
  } catch (e) {
    warnings.push(`出版国标合规补丁运行失败（已降级跳过）: ${errMsg(e)}`)
    compliance = null
  }

  const reportCtx = {
    // 方案 §5/§9.2：报告层从产物与包目录读取基线披露（M-2）；缺字段时渲染为「未提供（非 mock 包）」
    outDir,
    packsDir: typeof o.packsDir === 'string' && o.packsDir.trim() !== '' ? o.packsDir : '',
    quality: o.quality ?? null,
    coverage,
    mechanical: mech.coverage,
    citationAudit: mech.citationAudit,
    disagreement,
    unanchored: unanchoredOut.length,
    unfinishedChannels,
    unfinishedWindows,
    unfinishedMergeChapters,
    reviewedWindows: windows.length - unfinishedWindows.length,
    totalWindows: windows.length,
    authAborted,
    hitCap,
    hardCap,
    chapterCards: cards ? cards.chapterCards : null,
    bookCard: cards ? cards.bookCard : null,
    asOf: doc.asOf,
    dataAsOf: doc.dataAsOf,
    asOfStale: doc.asOfStale,
    staleAtReview: doc.staleAtReview,
    chainGaps: chapterAffairs?.chainGaps ?? kbRes?.chainGaps ?? 0,
    claimsNotExtracted: kbRes?.claimsNotExtracted ?? 0,
    noAffairsWindows: windowAffairs?.summary?.noAffairsWindows ?? 0,
    affairsEntries: windowAffairs?.summary?.entries ?? 0,
    compliance,
  }
  try {
    const rep = (await import('../report/index.ts')) as unknown as {
      renderReport?: (d: unknown, c: unknown) => string
      renderReportHtml?: (s: unknown, c: unknown) => string
    }
    if (typeof rep.renderReport === 'function') md = rep.renderReport(doc, reportCtx)
    if (!md) md = minimalReportMd(doc)
    if (typeof rep.renderReportHtml === 'function') html = rep.renderReportHtml(md, reportCtx)
    if (!html) html = minimalReportHtml(md)
  } catch (e) {
    warnings.push(`report 渲染模块不可用，使用内置最小渲染: ${errMsg(e)}`)
    md = minimalReportMd(doc)
    html = minimalReportHtml(md)
  }
  writeText(p.reportMd, md)
  writeText(p.reportHtml, html)
  put('report.md')
  put('report.html')

  // ---- runtime.json（P0-5：保留 outDir 既有 userPrompt / doctor 探测字段，写回 userPrompt 与 prefixCache） ----
  let prevRtObj: Record<string, unknown> = {}
  try {
    const rawPrev = JSON.parse(readFileSync(join(outDir, 'runtime.json'), 'utf8'))
    if (rawPrev && typeof rawPrev === 'object') prevRtObj = rawPrev as Record<string, unknown>
  } catch { /* no prior runtime.json */ }
  const rt = { ...prevRtObj, ...defaultRuntime(o.baseUrl, o.model) } as ReturnType<typeof defaultRuntime> & Record<string, unknown>
  rt.arm = arm
  rt.precision = precision
  rt.source = detectSource(o.baseUrl)
  rt.contextBudget = ctxBudget ?? defaultContextBudget()
  // 顶层写回**本次实际用于预检的**值（rev-dr D-3）：否则第二次 run 会用默认值覆盖 CLI 传入 / doctor 探测的值，
  // 使 token 告警在同 outDir 的第二次运行里静默消失。
  rt.contextWindow = ctxWindow
  rt.maxOutputTokens = reserveOut
  // PARSE_REF 调用数**另计**（方案 §3「PARSE_REF ≤10/本（另计）」），不进 baseCalls / 328 / 492
  rt.parseRefCalls = parseRefCalls
  if (resolvedUserPrompt) rt.userPrompt = resolvedUserPrompt
  const prefixCache = (llm as { prefixCache?: typeof rt.prefixCache }).prefixCache
  if (prefixCache) rt.prefixCache = prefixCache
  // 追加可选字段（CONTRACTS 允许「只增可选」）：书稿规模与单窗 token 预检（本地估算上界，非实测）
  rt.tokenEstimate = {
    manuscriptChars,
    manuscriptTokens: manuscriptTokens.tokens,
    cjkChars: manuscriptTokens.cjk,
    latinChars: manuscriptTokens.latin,
    windowBudgetChars: WINDOW_BUDGET.total,
    windowTokensUpperBound: windowFit.needed,
    contextWindow: ctxWindow,
    reserveOutputTokens: reserveOut,
    windowFitsContext: windowFit.fits,
    windowRatio: Number.isFinite(windowFit.ratio) ? Math.round(windowFit.ratio * 1000) / 1000 : null,
  }
  if (warnings.length > 0) rt.warnings = warnings.slice()
  writeRuntime(outDir, rt)
  put('runtime.json')

  // ---- audit.json ----
  const artifacts = hashArtifacts(outDir, [
    'review.json',
    'review.effective.json',
    'report.md',
    'report.html',
    'disagreement.json',
    'unanchored.json',
    'runtime.json',
    'bookmap.json',
    'quality.json',
    'mechanical-findings.json',
    'citation-audit.json',
    'coverage-mechanical.json',
    'windows.json',
    'coverage.json',
    'chapter-affairs-context.json',
    'window-affairs-context.json',
    'claims.json',
  ])
  const calls: RunCalls = { baseCalls, retryCalls, rerunCalls: reruns(), hardCap, hitCap }
  // 方案 §8C.8 行 779：format 白话草案调用单独披露（不计入 328/492；D-025 仅豁免 runtime.json 与预算）
  const { readFormatCalls } = await import('../format/draft.ts')
  const formatCalls = readFormatCalls(outDir)
  writeJson(p.audit, {
    schema: 'bookreview/audit-run/1',
    bookId: bm.bookId,
    bookTitle: bm.title,
    arm,
    precision,
    ...(o.scanOnly === true ? { scanOnly: true } : {}),
    asOf,
    asOfConfirmed: o.asOfConfirmed === true,
    chapters: bm.chapters?.length ?? 0,
    windows: windows.length,
    calls,
    skipped,
    ran,
    fuse: fuseStatus,
    authAborted,
    parseRefCalls,
    mergeCalls,
    unfinishedMergeChapters,
    // 真实发出的 HTTP 请求数（`llm.stats.calls`）。各 agent 层上报的 `calls` 是「计划 attempt 数」，
    // client 内部的透明重试（503 / 429 / 超时）不在其中——两者都记，便于核对（rev-dr2 R-3）。
    realHttpCalls: llm.stats.calls,
    realHttpRetries: llm.stats.retries,
    // 未发出 HTTP 的失败次数（连接被拒 / DNS 失败 / TLS 握手失败）。超时**已发出** HTTP 故计 calls。
    // 与 realHttpCalls 分开记（rev-b0-01c 缺陷 1）：原先 fetchImpl 之前就 calls++，端点不可达会虚高。
    realHttpFailed: llm.stats.failed,
    // 方案 §8C.8：format 白话草案调用（独立账，不计入 calls.baseCalls / 328 / 492）
    formatCalls: formatCalls.formatCalls,
    formatCallLimit: formatCalls.formatCallLimit,
    refLlmComparisons,
    unfinishedChannels,
    unfinishedWindows,
    reviewedWindows: windows.length - unfinishedWindows.length,
    totalWindows: windows.length,
    artifacts,
    warnings,
    ...(compliance ? { compliance: complianceAuditDisclosure(compliance) } : {}),
  })
  put('audit.json')

  logger.info(`S7 done: arm=${arm} baseCalls=${baseCalls} retryCalls=${retryCalls} skipped ${skipped} / ran ${ran}`)

  return {
    outDir,
    bookId: bm.bookId,
    arm,
    precision,
    asOf,
    calls,
    skipped,
    ran,
    warnings,
    written,
    doc,
    quality: o.quality ?? undefined,
    coverage,
    unanchored: unanchoredOut,
    disagreement,
    fuse: fuseStatus,
    windows: windows.length,
    chapters: bm.chapters?.length ?? 0,
    unfinishedChannels,
    unfinishedWindows,
    unfinishedMergeChapters,
    authAborted,
    parseRefCalls,
    mergeCalls,
    reviewedWindows: windows.length - unfinishedWindows.length,
  }
}

function asOfStaleOf(asOf: string): boolean {
  // asOf 距评审日（今天）> 90 天 → asOfStale（v1.7 §7.0）
  const t = Date.parse(`${asOf}T00:00:00Z`)
  const now = Date.parse(`${today()}T00:00:00Z`)
  if (Number.isNaN(t) || Number.isNaN(now)) return false
  return Math.abs(now - t) / 86400000 > 90
}

// ---------------------------------------------------------------- 对外入口

/**
 * 全链：parseDocument → assessQuality → buildBookmap → runStages。
 * quality 不可接受 → 写 quality.json 后抛 BrError('QUALITY_GATE')。
 */
export async function runReview(opts: RunReviewOptions): Promise<ReviewRunResult> {
  const parsed = await parseDocument(opts.docPath)
  const quality = assessQuality(parsed)

  // 目录先建好，quality.json / bookmap.json 即便 quality gate 不过也留档
  const p = initRunDir(opts.outDir)
  writeJson(p.quality, quality)
  if (!quality.acceptable) {
    throw new BrError(
      'QUALITY_GATE',
      `输入质检未过（garbledRate=${quality.garbledRate}, scannedRatio=${quality.scannedRatio}）：${quality.warnings.join('；') || '见 quality.json'}`,
    )
  }

  const bm = buildBookmap(parsed, opts.bookId ? { bookId: opts.bookId } : {})
  writeJson(p.bookmap, bm)

  // v2.0 §3.8 R2-03：PDF 原文缓冲传给阶段编排，落盘 review.pdf-bbox.json（坐标高亮 sidecar）
  let sourceBuf: Buffer | undefined
  if (parsed.source === 'pdf') {
    try { sourceBuf = readFileSync(opts.docPath) } catch { sourceBuf = undefined }
  }
  return await runStages(bm, { ...opts, quality, ...(sourceBuf ? { sourceBuf } : {}) })
}

/**
 * 从内存 BookMap 直接进入阶段编排（测试注入用；不重跑 parseDocument）。
 * 仍会写 bookmap.json / quality.json（quality 可传 null → 写 null）。
 */
export async function runReviewFromBookMap(bm: BookMap, opts: ReviewFromBmOptions): Promise<ReviewRunResult> {
  const p = initRunDir(opts.outDir)
  writeJson(p.quality, opts.quality ?? null)
  writeJson(p.bookmap, bm)
  return await runStages(bm, opts)
}

export { runPaths }
