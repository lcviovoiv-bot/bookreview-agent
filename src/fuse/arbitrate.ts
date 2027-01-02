/**
 * src/fuse/arbitrate.ts —— 融合裁决主算法（B4-01，v1.7 §7.0 / §7.1 / §7.2 / §8B.6）。
 *
 * 输入（FuseInput）：bm / mechanical / kb / kbRisk / candidates / asOf / dataAsOf / staleAtReview /
 *   asOfStale / citationAudit / coverage / bookTitle / bookId / unanchored。
 *
 * 步骤（S7 融合裁决）：
 *   1. 归一化 + 锚点校验：机械 / 规则（G0）、K 命中（rule_k）；模型候选锚点校验失败 → unanchored（不进 comments）。
 *   2. 同锚点聚类（cluster.ts）：blockId + 区间重叠 或 exact 相同 → 同簇；机械/规则与模型同锚点 → origin 'both'；
 *      同簇既有 rule_k 又有长尾 / 语义 / G0 → rule_k 优先（其余被吸收为 evidence）。
 *   3. G0 机械/规则直判：
 *        - checkerId 'rules' → origin 'rule'；其它 checkerId → origin 'mechanical'；triage/severity/confidence 取 finding；
 *        - 初始 triage=hint 且 ruleTag=banned_word_legit_quote → 禁用词合理引用行：B 类 confirm / pending / hint / MINOR / human；
 *        - triage=error 且有确定性替换文本（newText ≠ old）→ A 类 auto + suggestedEdit（replace/insert/delete）；
 *        - 无替换文本（机械核验的算错 / 编号落空 / 跨章矛盾 / 重复 / 题录配对等）或规则 hint → C 类 advice：
 *          保留 finding 的 triage / severity，suggestedEdit null、advice = finding.message。
 *          （依据 v1.7 §8「A 类·可自动」封闭清单不含机械核验；task-33 第 8 条「A 类（auto）必须有 suggestedEdit」。）
 *   4. K 命中（kb rule_k）：origin 'rule_k'、confirmState 'pending'、triage 'suspected'、severity = min(MAJOR, kb.severity)、
 *      confidence kb.confidence、category kb.category || 'compliance'、basis.pack = kb.basis（必带，透传）、actionPolicy 'confirm'、
 *      ruleTag 透传；初始 hint 的禁用词合理引用行（ruleTag banned_word_legit_quote 且 kb.triage hint）triage 保持 'hint'、MINOR。
 *   5. PROOF_BOOK 长尾候选（candidateType ∈ typo|collocation|punct_ctx|concept）：B 类 confirm / pending / suspected / ≤ MAJOR
 *      （默认 MINOR；命中词表且影响语义 → MAJOR；一律不得 BLOCKER / CRITICAL）；命中词表 → origin 'rule' + certain，否则 model + single_pass。
 *   6. 语义候选（verifier#1..#4 / debate / completeness / 通道）：
 *        ≥3 路同锚点 + ≥1 路可复现证据 + 辩论存活 → triage 'error'、severity = 候选声称的最高级（BLOCKER / CRITICAL）、confidence 'multi_pass'；
 *        2 路或单路带证据 + 辩论存活 → suspected / MAJOR / single_pass；
 *        辩论未裁决 → suspected / MAJOR / human；辩论 rejected → 丢弃；
 *        风格 / 可选改进（suggestedTriage hint 或 suggestedSeverity SUGGESTION）→ hint / SUGGESTION（advice）。
 *        **声称 BLOCKER/CRITICAL 但支持路数 <3 或无可复现证据 → 降 suspected / MAJOR 并写 disagreement（outcome 'downgraded'）**；
 *        达阈值且声称 BLOCKER/CRITICAL → disagreement 'upheld'；未裁决 → 'unadjudicated'。
 *   7. risk 待核（kbRisk + 模型 risk 候选）→ actionPolicy 'risk' / triage 'risk' / severity 'SUGGESTION' / confidence 'human'；
 *      无锚点 risk 用合法空 location（blockId ''、charStart 0、charEnd 0、空 quoteSelector）。
 *   8. 每条 comment 的 location.book 用 anchors.makeBookLocation + verifyLocation 双检；不通过的不进 comments。
 *   9. verdict / stats / 顶层字段 / schemaVersion（'bookreview/1.7'）→ ReviewDocument。
 *
 * 纯函数、确定性：同输入两次调用 canonical sha256 相同（无随机 id、无 Date.now；`at` 取 input.asOf）。
 */
import type {
  Basis,
  BookLocation,
  BookMap,
  Confidence,
  ConfirmState,
  Evidence,
  Lane,
  ModelCandidate,
  Origin,
  ReviewComment,
  ReviewDocument,
  Severity,
  SourceInfo,
  SuggestedEdit,
  Triage,
} from '../contracts.ts'
import { SCHEMA_VERSION } from '../contracts.ts'
import type { MechFinding } from '../mechanical/types.ts'
import type { KbFinding } from '../mechanical/kb/types.ts'
import { blockById, makeBookLocation, resolveQuote, verifyLocation } from '../structure/anchors.ts'
import { makeCommentId } from '../util/ids.ts'
import { shortHash } from '../util/hash.ts'
import { clusterByAnchor, spansOverlap } from './cluster.ts'
import {
  authorityItemFromKbFinding,
  bestCiteDiffHit,
  citeDiffBodyMarkdown,
  citeDiffSuggestedEdit,
  citeDiffSummary,
  type AuthorityItem,
} from './cite-diff.ts'
import type { AnchorCluster, AnchorSpan } from './cluster.ts'
import {
  LONGTAIL_TYPES,
  REF_LLM_TAG,
  DEFINITION_ADVICE_TAG,
  clampMaxSeverity,
  isConfidenceValue,
  isHintLegitQuote,
  isLongtailCandidate,
  isSeverityValue,
  severityRank,
  strongerSeverity,
} from './matrix.ts'
import { computeStats, computeVerdict } from './triage.ts'
import type { DisagreementRecord, FuseInput, FuseOutput } from './types.ts'

// ---------------------------------------------------------------- 小工具

/** 与 config/constants.INTERNAL_TERMS 同口径 + 禁语：authorNote 里 0 次。 */
const AUTHOR_NOTE_FORBIDDEN: readonly string[] = [
  'BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'SUGGESTION', 'rule_k', 'PROOF_BOOK',
  'M-K1', 'M-K2', 'M-K3', 'M-K4', 'M-K5', 'M-K2N', 'PARSE_REF', 'FORMAT_SPEC',
  'FAIL', 'verifier', 'confirmState', 'severityOverride', 'actionPolicy',
  '已核实', '伪造', '不存在',
]

function oneLine(s: unknown): string {
  return typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : ''
}
function clip(s: string, max: number): string {
  if (s.length <= max) return s
  return max <= 1 ? s.slice(0, max) : s.slice(0, max - 1) + '…'
}
function uniq<T>(arr: readonly T[]): T[] {
  const out: T[] = []
  const seen = new Set<T>()
  for (const x of arr) {
    if (seen.has(x)) continue
    seen.add(x)
    out.push(x)
  }
  return out
}

/** 块 id → 书中章号（`ch01.b001` → 1；`ch100` → 100；其它 → 0）。 */
function chapterNoOf(blockId: string): number {
  const m = /^ch0*(\d+)/i.exec(blockId ?? '')
  if (!m) return 0
  const n = Number.parseInt(m[1] ?? '', 10)
  return Number.isFinite(n) ? n : 0
}

/** 模型候选的路径标签（`window:ch01-w01:verifier#1` → `verifier#1`；`channel:C3` → `C3`）。 */
function pathLabel(path: string | undefined): string {
  if (typeof path !== 'string' || path.length === 0) return 'unknown'
  const i = path.lastIndexOf(':')
  const tail = i >= 0 ? path.slice(i + 1) : path
  return tail.length > 0 ? tail : 'unknown'
}

/**
 * 该路是否为**再陈述**而非独立审读证据（S5 章级归并的 `chapter:<id>:merge`）。
 *
 * S5 归并是对本章 S4 各窗候选的**去重 / 统一严重度**（方案 §6 S5），不是又一路独立审读。
 * 若把它计入 `labels`，「2 路 + 可复现证据」的锚点会被推成「≥3 路」而升为 error / multi_pass
 * ——等于用一次归并凭空造出第三路证据，与方案 §7.1 硬规则「≥3 路同锚点 + 可复现证据」的意图相悖。
 *
 * 处理：`passes` / `agreed` / `≥3 路` 升级判定**只数独立路**；`pathsYes` 仍保留 `merge`
 * （它是真实表态的一路，留痕可核），只是不参与独立路计数。
 */
function isRestatementLabel(label: string): boolean {
  return label === 'merge'
}

/** 模型候选的来源通道（`channel:C3` → 'C3'；`window:…:proof` → 'proof'；`window:…` → 'window'）。 */
function channelOf(c: ModelCandidate): string | undefined {
  if (typeof c.channel === 'string' && c.channel.length > 0) return c.channel
  const p = typeof c.path === 'string' ? c.path : ''
  if (p.startsWith('channel:')) return p.slice('channel:'.length) || undefined
  if (p.startsWith('window:')) {
    const parts = p.split(':')
    const tail = parts[parts.length - 1] ?? ''
    if (tail === 'proof' || tail === 'debate' || tail === 'completeness') return tail
    return undefined // verifier#N 等 window 内路：无独立通道名（不写 source.channel）
  }
  return undefined
}

const ORIGIN_RANK: Record<Origin, number> = { rule: 0, mechanical: 1, rule_k: 2, model: 3, both: 4 }

// ---------------------------------------------------------------- 锚点 / 位置

/** 无锚点 risk 的合法占位 location（v1.7 §7.0：blockId ''、charStart 0、charEnd 0、空 quoteSelector）。 */
function emptyBookLocation(): BookLocation {
  return { chapterId: '', blockId: '', charStart: 0, charEnd: 0, quoteSelector: { exact: '', prefix: '', suffix: '' } }
}

/** 校验并生成 BookLocation（makeBookLocation + verifyLocation 双检）；失败返回 null。 */
function locateAnchor(bm: BookMap, blockId: string, start: number, end: number): BookLocation | null {
  if (typeof blockId !== 'string' || blockId.length === 0) return null
  try {
    const loc = makeBookLocation(bm, blockId, start, end)
    return verifyLocation(bm, loc) ? loc : null
  } catch {
    return null
  }
}

const HALF_TO_FULL_WIDTH_MAP: Readonly<Record<string, string>> = {
  '(': '（', ')': '）', ',': '，', '.': '。', ';': '；', ':': '：', '!': '！', '?': '？',
}

/**
 * D-104：若长尾候选跨度 ≥3 字，其 replace 相对于原文切片仅把半角标点/括号改为对应全角符号，
 * 且每个变更位均已被 G0（R-PUNCT-WIDTH / R-BRACKET-HALF2FULL）单字符确定性命中覆盖，
 * 则该宽幅长尾属冗余桥接（重复出卡并跨句吞没窄词校对），直接跳过。
 */
function isRedundantG0WidthLongtail(
  blockText: string,
  anchor: AnchorSpan,
  c: ModelCandidate,
  existingUnits: readonly Unit[],
): boolean {
  if (!isLongtailCandidate(c)) return false
  const spanLen = anchor.charEnd - anchor.charStart
  if (spanLen < 3) return false
  const se = validSuggestedEdit(c.suggestedEdit)
  if (!se || se.kind !== 'replace') return false
  const orig = blockText.slice(anchor.charStart, anchor.charEnd)
  if (orig.length !== se.text.length) return false
  let diffCount = 0
  for (let k = 0; k < orig.length; k++) {
    const oc = orig[k]!
    const nc = se.text[k]!
    if (oc === nc) continue
    if (HALF_TO_FULL_WIDTH_MAP[oc] !== nc) return false
    const pos = anchor.charStart + k
    const coveredByG0 = existingUnits.some(
      u => u.kind === 'g0' && u.blockId === anchor.blockId && u.charStart === pos && u.charEnd === pos + 1 && u.g0?.newText === nc,
    )
    if (!coveredByG0) return false
    diffCount++
  }
  return diffCount >= 1
}

/** 模型候选锚点：优先用已回定位的 blockId + 偏移（且 slice === quote），否则用 resolveQuote 在块内回定位。
 *  若候选携带局部替换 `suggestedEdit.note` 且 `note` 在锚定切片中唯一出现，则在聚类前即收缩至 `note` 子区间（全局规则 #3），
 *  防止未收缩的整句宽候选在 `clusterByAnchor` 阶段把同句其他位置的独立问题误聚合并吞并。
 */
/**
 * D-104：长尾候选的 suggestedEdit 相对原文切片仅增删空白字符（如「应为 “重写”」→「应为“重写”」）。
 */
function isWhitespaceOnlyLongtailUnit(u: Unit, blockText: string): boolean {
  const c = u.model
  if (!c || !isLongtailCandidate(c)) return false
  const se = validSuggestedEdit(c.suggestedEdit)
  if (!se || se.kind !== 'replace') return false
  const orig = typeof se.note === 'string' && se.note.length > 0 ? se.note : blockText.slice(u.charStart, u.charEnd)
  return orig.length > 0 && orig.replace(/\s+/g, '') === se.text.replace(/\s+/g, '')
}


/**
 * D-117（F-02）／r2-BLOCKER／r3-MAJOR 修正：判定 `suggestedEdit.text` 是「整句改写」还是「note 子串的替换文」。
 *
 * 设 slice = prefix + note + suffix（note 为 slice 内唯一子串）：
 *  - 整句改写（`{kind:'whole'}`，锚点保持整句、text 替换整句）：
 *      · text 以原文 prefix 开头（≥1 字，如 prefix=「他」→ text=「他广受…」）；或
 *      · text 以原文 suffix 结尾（≥2 字）；或
 *      · note 之后只剩句末标点（。！？）且 text 也以同标点结尾、但 text 与 note 不同起（改主语/整句换说法的整句改写）；
 *      · 或 text 直接替换 note 会拼出病句（重复标点「。。」「，，」/ 句号后接逗号）。
 *  - 局部替换（`{kind:'note', extend}`，锚点收缩到 note(+可选句末标点)，text 只替换该区间）：
 *      · 其余情况——包括 PROOF 的 right 只改 wrong 这个词（`深受读者欢迎。`→`广受读者欢迎。` 等句尾/句首局部改法）；
 *      · `extend=1`：note 后仅剩句末标点且 text 以同标点结尾、text 与 note 同起（≥2 字）→ 把句末标点并入锚点一起替换
 *        （如 `这一现象值得学术界进一步研究。` note=`值得学术界进一步研究` text=`值得学界进一步研究。`）。
 */
function decideNoteEdit(slice: string, note: string, idx: number, text: string): { kind: 'whole' } | { kind: 'note'; extend: number } {
  if (typeof text !== 'string' || text.length === 0 || text === slice) return { kind: 'note', extend: 0 }
  const prefix = slice.slice(0, idx)
  const suffix = slice.slice(idx + note.length)
  if (prefix.length >= 1 && text.startsWith(prefix)) return { kind: 'whole' }
  if (suffix.length >= 2 && text.endsWith(suffix)) return { kind: 'whole' }
  if (suffix.length === 1 && '。！？'.includes(suffix) && text.endsWith(suffix)) {
    let common = 0
    while (common < Math.min(text.length, note.length) && text[common] === note[common]) common++
    if (common >= 2 || (common >= 1 && note.length <= 2)) return { kind: 'note', extend: 1 }
    return { kind: 'whole' }
  }
  const merged = prefix + text + suffix
  if (/([。！？；，、])\1/.test(merged) || /[。！？][，、；]/.test(merged)) return { kind: 'whole' }
  return { kind: 'note', extend: 0 }
}

function narrowAnchorToEditNote(blockText: string, span: AnchorSpan, c: ModelCandidate): AnchorSpan {
  const se = c.suggestedEdit
  if (!se || typeof se !== 'object' || se.kind !== 'replace') return span
  const slice = blockText.slice(span.charStart, span.charEnd)
  const note = typeof se.note === 'string' ? se.note : ''
  if (note) {
    if (slice === note) return span
    const idx = slice.indexOf(note)
    if (idx < 0 || slice.indexOf(note, idx + 1) >= 0) return span
    const d = decideNoteEdit(slice, note, idx, typeof se.text === 'string' ? se.text : '')
    if (d.kind === 'whole') return span
    return { blockId: span.blockId, charStart: span.charStart + idx, charEnd: span.charStart + idx + note.length + d.extend }
  }
  // D-104：非长尾候选（如 VERIFIER / DEBATE）引用了较长分句（≥6 字）但 replace 实际只改了其中 1..6 字时，
  // 按最长公共前后缀把聚类锚点收缩至真实差异子区间，防止宽引文跨词桥接同句无关规则或串味升 CRITICAL。
  if (!isLongtailCandidate(c) && typeof se.text === 'string' && se.text.length > 0 && se.text !== slice && slice.length >= 6) {
    let pfx = 0
    const maxPfx = Math.min(slice.length, se.text.length)
    while (pfx < maxPfx && slice[pfx] === se.text[pfx]) pfx++
    let sfx = 0
    const maxSfx = Math.min(slice.length - pfx, se.text.length - pfx)
    while (sfx < maxSfx && slice[slice.length - 1 - sfx] === se.text[se.text.length - 1 - sfx]) sfx++
    const diffOldLen = slice.length - pfx - sfx
    const diffNewLen = se.text.length - pfx - sfx
    if (diffOldLen >= 1 && diffOldLen <= 6 && diffNewLen <= 8) {
      const diffOld = slice.slice(pfx, slice.length - sfx)
      const diffNew = se.text.slice(pfx, se.text.length - sfx)
      // (a) 半角标点转全角单字符差异（如「之处要抄清;稿面上」→「;」）：直接缩至该标点单字符
      if (diffOldLen === 1 && diffNewLen === 1 && HALF_TO_FULL_WIDTH_MAP[diffOld] === diffNew && pfx + sfx >= 4) {
        return { blockId: span.blockId, charStart: span.charStart + pfx, charEnd: span.charEnd - sfx }
      }
      // (b) 句级汉字词语局部替换（原引文 ≥9 字且公共上下文 ≥6 字，不切碎 ≤8 字固定专名如「抗日民主统一战线」）：
      //     若差异仅 1 字（如「既把稿件…→即把稿件…」），顺带保留 1 个紧邻汉字构成双字词锚点（「既把」），避免裸单字高亮
      if (slice.length >= 9 && pfx + sfx >= 6) {
        let st = span.charStart + pfx
        let en = span.charEnd - sfx
        if (en - st === 1) {
          if (en < span.charEnd) en += 1
          else if (st > span.charStart) st -= 1
        }
        return { blockId: span.blockId, charStart: st, charEnd: en }
      }
    }
  }
  return span
}

function resolveCandidateAnchor(bm: BookMap, blockMap: Map<string, { text: string }>, c: ModelCandidate): AnchorSpan | null {
  if (!c || typeof c !== 'object') return null
  const blockId = c.blockId
  if (typeof blockId !== 'string' || blockId.length === 0) return null
  const b = blockMap.get(blockId)
  if (!b) return null
  const s = c.charStart
  const e = c.charEnd
  if (typeof s === 'number' && typeof e === 'number' && Number.isInteger(s) && Number.isInteger(e) && s >= 0 && e > s && e <= b.text.length) {
    const quote = typeof c.quote === 'string' ? c.quote : ''
    if (quote.length === 0 || b.text.slice(s, e) === quote) {
      return narrowAnchorToEditNote(b.text, { blockId, charStart: s, charEnd: e }, c)
    }
  }
  if (typeof c.quote === 'string' && c.quote.length > 0) {
    const hit = resolveQuote(b.text, c.quote, undefined, undefined, typeof s === 'number' ? s : undefined)
    if (hit && hit.end > hit.start) {
      return narrowAnchorToEditNote(b.text, { blockId, charStart: hit.start, charEnd: hit.end }, c)
    }
  }
  return null
}

// ---------------------------------------------------------------- 证据 / 依据

function validEvidenceList(list: unknown): Evidence[] {
  if (!Array.isArray(list)) return []
  const out: Evidence[] = []
  for (const e of list) {
    if (!e || typeof e !== 'object') continue
    const r = e as Record<string, unknown>
    const claim = typeof r.claim === 'string' ? r.claim : ''
    const support = typeof r.support === 'string' ? r.support : ''
    if (claim.length === 0 && support.length === 0) continue
    out.push({ claim, support })
  }
  return out
}

function uniqByEvidence(list: readonly Evidence[]): Evidence[] {
  const out: Evidence[] = []
  const seen = new Set<string>()
  for (const e of list) {
    const k = `${e.claim}\u0000${e.support}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push(e)
  }
  return out
}

/**
 * D-116 P0-3：占位式「假替换」守卫。
 *
 * 长尾候选（PROOF_BOOK 长尾）偶尔会给出「调换位置」「互换位置」「删除该句」这类**指令式占位文**：
 * 它们不是可以直接回填原文的替换文本；若照此 apply，会把原文改坏。
 * 例：02 篇 `c-001-465cee51` 的 `{kind:'replace', text:'调换位置', note:'而另一个谚语'}` ——
 * 编辑一键确认就会把「而另一个谚语」替换成「调换位置」。
 *
 * 判定（纯确定性、闭集、只对 replace 生效）：
 *  - 文本形如 `<动词><位置/句子/词>` 的指令短语（调换位置 / 互换位置 / 删除 / 删去 / 删除该句 / 移动…）；
 *  - 或整段是「删除/删去/去掉 + 东西」的说明；
 *  - 或文本与原文切片的**公共字符数 = 0**（如 而另一个谚语 → 调换位置）且文本长度 ≤ 8 字、
 *    且不含标点/数字（真替换一般与原词共享汉字或为标点单字）。
 * 命中 → validSuggestedEdit 返回 null（该条退化为无替换文本的 advice / 仅留 body 说明）。
 */
const PLACEHOLDER_EDIT_RE = /^(?:请)?(?:调换|互换|对调|互换|移动|挪动|交换|颠倒|重排)(?:位置|次序|顺序|语序|段落)?$|^(?:请)?(?:删除|删去|删掉|去掉|划去)(?:此|该|本|这一)?(?:句|段|词|字|句号|标点)?$/

export function isPlaceholderEditText(text: string, _note?: string): boolean {
  const t = text.trim()
  if (t.length === 0) return false
  // 闭集：只认「指令式占位」的固定说法；**不**用「与原文零共享字」这类统计启发式
  // —— 实测 01–06 的真实替换里有「第一←首先」「陈独秀←胡适」「顺应←调理」「要想←能够」「即←既」
  //    都是零共享字（会误杀），故只保留闭集词表。
  return PLACEHOLDER_EDIT_RE.test(t)
}

function validSuggestedEdit(se: unknown): SuggestedEdit | null {
  if (!se || typeof se !== 'object') return null
  const r = se as Record<string, unknown>
  if (r.kind !== 'replace' && r.kind !== 'insert' && r.kind !== 'delete') return null
  if (typeof r.text !== 'string') return null
  if (isPlaceholderEditText(r.text, typeof r.note === 'string' ? r.note : undefined)) return null
  const out: SuggestedEdit = { kind: r.kind, text: r.text }
  if (typeof r.note === 'string') out.note = r.note
  return out
}

/** old → newText 的确定性替换：replace / insert / delete；无可用替换返回 null。 */
function editFromNewText(old: string, newText: unknown): SuggestedEdit | null {
  if (typeof newText !== 'string') return null
  if (newText === old) return null
  if (old.length === 0) return newText.length > 0 ? { kind: 'insert', text: newText } : null
  if (newText.length === 0) return { kind: 'delete', text: '' }
  return { kind: 'replace', text: newText }
}

function fmtNum(v: unknown): string {
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n)) return ''
  if (Number.isInteger(n)) return String(n)
  return String(Number(n.toFixed(6)))
}

/**
 * 机械核验可推导的确定性替换文本（仅算术类：detail 里带 expected / actual）：
 *  - 算式：`{ op, left, right, expected, actual }` → 把 old 里最后一个 actual 换成 expected；
 *  - 分项计数：`{ kind: 'enumeration', stated, counted }` → 把 stated 换成 counted。
 * 推不出（编号 / 参见落空 / 跨章矛盾 / 重复 / 题录配对等）→ null（这些没有「确定性替换文本」，走 C 类 advice）。
 */
function deriveMechanicalEdit(f: MechFinding): SuggestedEdit | null {
  const d = (f.detail ?? {}) as Record<string, unknown>
  const old = typeof f.old === 'string' ? f.old : ''
  if (old.length === 0) return null
  if (d.kind === 'enumeration') {
    const st = fmtNum(d.stated)
    const ct = fmtNum(d.counted)
    if (st && ct && st !== ct) {
      const i = old.lastIndexOf(st)
      if (i >= 0) {
        const text = old.slice(0, i) + ct + old.slice(i + st.length)
        if (text !== old) return { kind: 'replace', text }
      }
    }
  }
  if (d.expected !== undefined && d.actual !== undefined) {
    const exp = fmtNum(d.expected)
    const act = fmtNum(d.actual)
    if (exp && act && exp !== act) {
      const i = old.lastIndexOf(act)
      if (i >= 0) {
        const text = old.slice(0, i) + exp + old.slice(i + act.length)
        if (text !== old) return { kind: 'replace', text }
      }
    }
  }
  return null
}

/** 由 MechFinding 构造 basis（至少含 ruleId / lexiconEntry / ledgerRef / secondAnchor 之一）。 */
function basisOfMech(f: MechFinding): Basis {
  const b: Basis = {}
  const ruleId = f.ruleId ?? (f.checkerId !== 'rules' ? `C-${f.checkerId}` : undefined)
  if (ruleId) b.ruleId = ruleId
  const detail = (f.detail ?? {}) as Record<string, unknown>
  const lex = detail.lexiconEntry ?? detail.word
  if (typeof lex === 'string' && lex.length > 0) b.lexiconEntry = lex
  if (typeof f.basisRef === 'string' && f.basisRef.length > 0) {
    if (f.basisRef.startsWith('ledger:')) b.ledgerRef = f.basisRef
    else if (!b.ruleId) b.ruleId = f.basisRef
  }
  if (f.secondAnchor && typeof f.secondAnchor.blockId === 'string' && typeof f.secondAnchor.exact === 'string') {
    b.secondAnchor = { blockId: f.secondAnchor.blockId, exact: f.secondAnchor.exact }
  }
  return b
}

function evidenceOfMech(f: MechFinding): Evidence[] {
  const claim = oneLine(f.message)
  if (!claim) return []
  return [{ claim, support: String(f.basisRef ?? f.ruleId ?? f.checkerId) }]
}

// ---------------------------------------------------------------- authorNote（面向作者，≤120 字、无内部术语 / 禁语）

const AUTHOR_SEVERITY_LABEL: Record<Severity, string> = {
  BLOCKER: '必须修改（影响出版）',
  CRITICAL: '必须修改',
  MAJOR: '建议修改',
  MINOR: '可改可不改',
  SUGGESTION: '可选优化',
}

const AUTHOR_NOTE_MAX = 120

function authorNoteHasForbidden(text: string): boolean {
  for (const t of AUTHOR_NOTE_FORBIDDEN) if (text.includes(t)) return true
  return false
}

/** 清洗一段面向作者的文字：折叠空白 + 中性化禁语 + 去内部术语。 */
function cleanAuthorText(text: string): string {
  let out = oneLine(text)
  if (!out) return ''
  out = out
    .split('已核实').join('已比对')
    .split('伪造').join('存疑')
    .split('不存在').join('未找到')
  for (const t of AUTHOR_NOTE_FORBIDDEN) {
    if (out.includes(t)) out = out.split(t).join('')
  }
  return oneLine(out)
}

export interface AuthorNoteSource {
  severity: Severity
  summary: string
  suggestedEdit: SuggestedEdit | null
  advice?: string | null
  authorNote?: string | null
}

/**
 * authorNote 兜底：模型给的合规稿优先，否则程序模板（模板保证非空、≤120 字、0 内部术语 / 禁语）。
 */
export function buildAuthorNote(src: AuthorNoteSource): string {
  const given = typeof src.authorNote === 'string' ? oneLine(src.authorNote) : ''
  if (given.length >= 4 && given.length <= AUTHOR_NOTE_MAX && !authorNoteHasForbidden(given)) return given

  const label = `【${AUTHOR_SEVERITY_LABEL[src.severity] ?? '请核对'}】`
  const sum = clip(cleanAuthorText(src.summary) || '请核对相关表述', 60)
  let action = '请按意见核对修改。'
  const se = src.suggestedEdit
  if (se && se.kind === 'replace' && se.text) action = `建议改为「${clip(cleanAuthorText(se.text), 24)}」。`
  else if (se && se.kind === 'delete') action = '建议酌删。'
  else if (se && se.kind === 'insert') action = '建议酌补。'
  else if (src.advice) {
    const adv = clip(cleanAuthorText(src.advice), 40)
    if (adv && adv !== sum) action = adv
  }
  const room = Math.max(12, AUTHOR_NOTE_MAX - label.length - action.length)
  const text = `${label}${clip(sum, room)}${action}`
  const cleaned = cleanAuthorText(text)
  return cleaned.length > AUTHOR_NOTE_MAX ? cleaned.slice(0, AUTHOR_NOTE_MAX - 1) + '…' : cleaned
}

// ---------------------------------------------------------------- 草稿 → ReviewComment

interface CommentDraft {
  /** 锚点（null = 无锚点 risk 的合法空 location） */
  anchor: AnchorSpan | null
  origin: Origin
  lane: Lane
  triage: Triage
  severity: Severity
  category: string
  confidence: Confidence
  summary: string
  bodyMarkdown: string
  evidence: Evidence[]
  basis: Basis
  suggestedEdit: SuggestedEdit | null
  advice: string | null
  actionPolicy: ReviewComment['actionPolicy']
  confirmState?: ConfirmState
  ruleTag?: string
  authorNote?: string | null
  relatedCommentIds: string[]
  source: SourceInfo
}

interface BuiltComment {
  comment: ReviewComment
  unanchoredRisk: boolean
}

function buildComment(draft: CommentDraft, bm: BookMap, taken: Set<string>): BuiltComment | null {
  let book: BookLocation
  let unanchoredRisk = false
  if (draft.anchor) {
    const loc = locateAnchor(bm, draft.anchor.blockId, draft.anchor.charStart, draft.anchor.charEnd)
    if (!loc) return null
    book = loc
  } else {
    if (draft.actionPolicy !== 'risk') return null
    book = emptyBookLocation()
    unanchoredRisk = true
  }

  const chapterNo = chapterNoOf(book.blockId)
  const seed = `${book.blockId}|${book.charStart}|${book.charEnd}|${draft.origin}|${draft.category}|${draft.ruleTag ?? ''}|${draft.summary}`
  const commentId = makeCommentId(seed, chapterNo, taken)

  const authorNote = buildAuthorNote({
    severity: draft.severity,
    summary: draft.summary,
    suggestedEdit: draft.suggestedEdit,
    advice: draft.advice,
    authorNote: draft.authorNote ?? null,
  })

  const comment: ReviewComment = {
    commentId,
    origin: draft.origin,
    lane: draft.lane,
    triage: draft.triage,
    severity: draft.severity,
    category: draft.category || 'style',
    confidence: draft.confidence,
    summary: draft.summary,
    bodyMarkdown: draft.bodyMarkdown,
    location: { book },
    evidence: draft.evidence,
    basis: draft.basis,
    suggestedEdit: draft.suggestedEdit,
    advice: draft.advice,
    actionPolicy: draft.actionPolicy,
    editorState: 'open',
    severityOverride: null,
    severityOverrideReason: null,
    authorNote,
    relatedCommentIds: draft.relatedCommentIds,
    source: draft.source,
  }
  if (draft.confirmState !== undefined) comment.confirmState = draft.confirmState
  if (draft.ruleTag !== undefined) comment.ruleTag = draft.ruleTag
  return { comment, unanchoredRisk }
}

// ---------------------------------------------------------------- 单元（聚类输入）

type UnitKind = 'g0' | 'k' | 'model' | 'krisk' | 'mrisk' | 'cite'

interface Unit extends AnchorSpan {
  kind: UnitKind
  g0?: MechFinding
  k?: KbFinding
  model?: ModelCandidate
}

// ---------------------------------------------------------------- G0：机械 / 规则直判

interface G0Plan extends CommentDraft {
  primaryFinding: MechFinding
  origin: Origin
}

/** 含 llm 字段的题录判定（detail.provenance === 'llm' / detail.fieldsProvenance 任一 llm / ruleTag ref_llm / gbt7714_hard）。 */
function isLlmRefFinding(f: MechFinding): boolean {
  if (f.ruleTag === REF_LLM_TAG || f.ruleTag === 'gbt7714_hard') return true
  const d = (f.detail ?? {}) as Record<string, unknown>
  if (d.provenance === 'llm') return true
  const fp = d.fieldsProvenance
  if (fp && typeof fp === 'object') {
    for (const v of Object.values(fp as Record<string, unknown>)) if (v === 'llm') return true
  }
  return false
}

function planG0(f: MechFinding): G0Plan {
  const origin: 'rule' | 'mechanical' = f.checkerId === 'rules' ? 'rule' : 'mechanical'
  const triage: Triage = f.triage === 'error' || f.triage === 'suspected' || f.triage === 'hint' || f.triage === 'risk' ? f.triage : 'error'
  const severity: Severity = isSeverityValue(f.severity) ? f.severity : 'MINOR'
  const confidence: Confidence = isConfidenceValue(f.confidence) ? f.confidence : 'certain'
  const ruleTag = f.ruleTag
  const summary = oneLine(f.message) || `${f.ruleId ?? f.checkerId} 命中`
  const basis = basisOfMech(f)
  const evidence = evidenceOfMech(f)
  const edit = editFromNewText(f.old ?? '', f.newText) ?? deriveMechanicalEdit(f)
  const anchor: AnchorSpan = { blockId: f.blockId, charStart: f.charStart, charEnd: f.charEnd }
  const source: SourceInfo = { passes: 1, agreed: 1, channel: origin === 'rule' ? 'rule' : 'mechanical' }

  // 1) 禁用词合理引用行（ruleTag banned_word_legit_quote 且初始 hint）→ B 类 confirm / pending / hint / MINOR / human
  if (isHintLegitQuote({ ruleTag, triage })) {
    const draft: G0Plan = {
      anchor,
      origin,
      lane: 'proofreading',
      triage: 'hint',
      severity: 'MINOR',
      category: f.category || 'compliance',
      confidence: 'human',
      summary,
      bodyMarkdown: `${summary}\n\n该词属合理引用 / 转述语境（词表命中仅作提示，须编辑确认）。`,
      evidence,
      basis,
      suggestedEdit: null,
      advice: null,
      actionPolicy: 'confirm',
      confirmState: 'pending',
      ruleTag: ruleTag ?? 'banned_word_legit_quote',
      relatedCommentIds: [],
      source,
      primaryFinding: f,
    }
    return draft
  }

  // 2) 含 llm 字段的题录（detail.provenance === 'llm' 或 ruleTag === 'ref_llm' / 'gbt7714_hard'）→ B 类 confirm / pending / suspected / MAJOR
  if (isLlmRefFinding(f)) {
    const draft: G0Plan = {
      anchor,
      origin,
      lane: 'proofreading',
      triage: 'suspected',
      severity: 'MAJOR',
      category: f.category || 'citation',
      confidence: 'single_pass',
      summary,
      bodyMarkdown: `${summary}\n\n题录字段含模型抽取结果，须编辑逐条确认后采用。`,
      evidence,
      basis,
      suggestedEdit: edit,
      advice: edit ? null : oneLine(f.message) || summary,
      actionPolicy: 'confirm',
      confirmState: 'pending',
      relatedCommentIds: [],
      source,
      primaryFinding: f,
    }
    draft.ruleTag = ruleTag ?? REF_LLM_TAG
    return draft
  }

  // 3) 规则 / 机械确定错且带确定性替换文本 → A 类 auto（必须有 suggestedEdit）
  if (triage === 'error' && edit) {
    const draft: G0Plan = {
      anchor,
      origin,
      lane: 'proofreading',
      triage: 'error',
      severity,
      category: f.category || 'typo',
      confidence,
      summary,
      bodyMarkdown: `${summary}${edit.kind === 'replace' ? `\n\n建议改为「${edit.text}」。` : edit.kind === 'delete' ? '\n\n建议删除。' : `\n\n建议补入「${edit.text}」。`}`,
      evidence,
      basis,
      suggestedEdit: edit,
      advice: null,
      actionPolicy: 'auto',
      relatedCommentIds: [],
      source,
      primaryFinding: f,
    }
    if (ruleTag !== undefined) draft.ruleTag = ruleTag
    return draft
  }

  // 3) 其余（机械核验无替换文本 / 规则 hint）→ C 类 advice：保留 triage / severity，只给方向
  const draft: G0Plan = {
    anchor,
    origin,
    lane: 'proofreading',
    triage,
    severity,
    category: f.category || 'style',
    confidence,
    summary,
    bodyMarkdown: summary,
    evidence,
    basis,
    suggestedEdit: null,
    advice: oneLine(f.message) || summary,
    actionPolicy: 'advice',
    relatedCommentIds: [],
    source,
    primaryFinding: f,
  }
  if (ruleTag !== undefined) draft.ruleTag = ruleTag
  return draft
}

/** 同簇多条 G0：取最强 severity 者为主（同级 rule 优先、再按 ruleId / checkerId 字典序），合并 evidence。 */
function mergeG0Plans(plans: G0Plan[]): G0Plan {
  const sorted = plans.slice().sort((a, b) => {
    const sa = severityRank(a.severity) - severityRank(b.severity)
    if (sa !== 0) return sa
    const oa = ORIGIN_RANK[a.origin] - ORIGIN_RANK[b.origin]
    if (oa !== 0) return oa
    const ra = a.primaryFinding.ruleId ?? a.primaryFinding.checkerId
    const rb = b.primaryFinding.ruleId ?? b.primaryFinding.checkerId
    return ra < rb ? -1 : ra > rb ? 1 : 0
  })
  const primary = sorted[0]!
  if (sorted.length === 1) return primary
  let severity = primary.severity
  for (const p of sorted) severity = strongerSeverity(severity, p.severity)
  const evidence: Evidence[] = []
  for (const p of sorted) evidence.push(...p.evidence)
  const bodyParts = uniq(sorted.map(p => p.bodyMarkdown).filter(s => s.length > 0))
  return { ...primary, severity, evidence: uniqByEvidence(evidence), bodyMarkdown: bodyParts.join('\n\n') }
}

// ---------------------------------------------------------------- K 命中（rule_k）

/** 辞书 definition（非权威）→ 独立非确认 advice 路径：origin rule / suspected / MINOR / 无 suggestedEdit / 无 confirmState。 */
function planDefinitionAdvice(kb: KbFinding): CommentDraft {
  const summary = oneLine(kb.message) || '非权威释义，待核辞书'
  const evidence: Evidence[] = [{ claim: summary, support: kb.basis?.refText || kb.basis?.entryId || kb.packId || 'pack' }]
  const body = `${summary}${kb.note ? `\n\n${kb.note}` : ''}\n\n知识包条目：${kb.basis?.refText ?? ''}（${kb.basis?.packId ?? ''} ${kb.basis?.packVersion ?? ''} / ${kb.basis?.entryId ?? ''}）`
  const draft: CommentDraft = {
    anchor: kb.blockId ? { blockId: kb.blockId, charStart: kb.charStart, charEnd: kb.charEnd } : null,
    origin: 'rule',
    lane: 'proofreading',
    triage: 'suspected',
    severity: 'MINOR',
    category: kb.category || 'compliance',
    confidence: isConfidenceValue(kb.confidence) ? kb.confidence : 'single_pass',
    summary,
    bodyMarkdown: body,
    evidence,
    basis: { pack: { ...kb.basis } },
    suggestedEdit: null,
    advice: '非权威释义，待核辞书',
    actionPolicy: 'advice',
    confirmState: undefined,
    relatedCommentIds: [],
    source: { passes: 1, agreed: 1, channel: 'kb' },
  }
  if (kb.ruleTag !== undefined) draft.ruleTag = kb.ruleTag
  return draft
}

function planK(kb: KbFinding): CommentDraft {
  // KbTriage 只有 'suspected' | 'risk'；hint 行的 rule_k 禁用词合理引用行（若上游给出）也按 hint 行口径处理
  const hintRow = kb.ruleTag === 'banned_word_legit_quote' && (kb as { triage?: string }).triage === 'hint'
  const triage: Triage = hintRow ? 'hint' : 'suspected'
  const rawSev: Severity = isSeverityValue(kb.severity) ? kb.severity : 'MAJOR'
  const severity: Severity = hintRow ? 'MINOR' : clampMaxSeverity(rawSev, 'MAJOR')
  const confidence: Confidence = isConfidenceValue(kb.confidence) ? kb.confidence : 'certain'
  const summary = oneLine(kb.message) || '知识包字面命中'
  const evidence: Evidence[] = [{ claim: summary, support: kb.basis?.refText || kb.basis?.entryId || kb.packId || 'pack' }]
  const edit = hintRow ? null : editFromNewText(kb.old ?? '', kb.newText)
  const body = `${summary}${kb.note ? `\n\n${kb.note}` : ''}\n\n知识包条目：${kb.basis?.refText ?? ''}（${kb.basis?.packId ?? ''} ${kb.basis?.packVersion ?? ''} / ${kb.basis?.entryId ?? ''}）`
  const draft: CommentDraft = {
    anchor: kb.blockId ? { blockId: kb.blockId, charStart: kb.charStart, charEnd: kb.charEnd } : null,
    origin: 'rule_k',
    lane: 'proofreading',
    triage,
    severity,
    category: kb.category || 'compliance',
    confidence,
    summary,
    bodyMarkdown: body,
    evidence,
    basis: { pack: { ...kb.basis } },
    suggestedEdit: edit,
    advice: null,
    actionPolicy: 'confirm',
    confirmState: 'pending',
    relatedCommentIds: [],
    source: { passes: 1, agreed: 1, channel: 'kb' },
  }
  if (kb.ruleTag !== undefined) draft.ruleTag = kb.ruleTag
  return draft
}

// ---------------------------------------------------------------- 模型候选

const LONGTAIL_CATEGORY: Record<string, string> = {
  typo: 'typo',
  collocation: 'typo',
  punct_ctx: 'punctuation',
  concept: 'style',
}

function candidateEvidence(c: ModelCandidate): Evidence[] {
  const ev = validEvidenceList(c.evidence)
  if (ev.length > 0) return ev
  const sum = oneLine(c.summary)
  if (sum || c.quote) return [{ claim: sum || '原文引文', support: typeof c.quote === 'string' ? c.quote : '' }]
  return []
}

/** 长尾候选是否「命中词表 / 规范表」（LLM 召回 + 词表确认）。 */
function longtailHitsWordlist(c: ModelCandidate): boolean {
  const b = c.basis
  if (b && typeof b.lexiconEntry === 'string' && b.lexiconEntry.trim().length > 0) return true
  if (c.ruleTag === 'wordlist' || c.ruleTag === 'lexicon_hit') return true
  for (const e of c.evidence ?? []) {
    const t = `${e?.claim ?? ''} ${e?.support ?? ''}`
    if (/词表|规范表|lexicon/i.test(t)) return true
  }
  return false
}

/** 命中的长尾候选是否「影响语义」（简单化：score ≥ 0.85，或声称 MAJOR，或 evidence 提及语义影响）。 */
function longtailAffectsSemantics(c: ModelCandidate): boolean {
  if (typeof c.score === 'number' && Number.isFinite(c.score)) return c.score >= 0.85
  if (c.suggestedSeverity === 'MAJOR') return true
  for (const e of c.evidence ?? []) {
    if (/影响语义|语义|歧义|误读|影响理解/.test(`${e?.claim ?? ''} ${e?.support ?? ''}`)) return true
  }
  return false
}

function planLongtail(c: ModelCandidate): CommentDraft {
  const type = typeof c.candidateType === 'string' && c.candidateType.length > 0 ? c.candidateType : 'typo'
  const hit = longtailHitsWordlist(c)
  const origin: Origin = hit ? 'rule' : 'model'
  const confidence: Confidence = hit ? 'certain' : 'single_pass'
  const severity: Severity = hit && longtailAffectsSemantics(c) ? 'MAJOR' : 'MINOR'
  // basis：去 pack（长尾候选不是 K 包依据），至少带 ruleId = PROOF_BOOK:<type>
  const b: Basis = { ...(c.basis ?? {}) }
  delete b.pack
  if (!b.ruleId) b.ruleId = `PROOF_BOOK:${type}`
  const summary = oneLine(c.summary) || `疑似${LONGTAIL_CATEGORY[type] ?? '用词'}问题`
  const draft: CommentDraft = {
    anchor: null, // 由调用方填簇锚点
    origin,
    lane: 'proofreading',
    triage: 'suspected',
    severity,
    category: c.category || LONGTAIL_CATEGORY[type] || 'typo',
    confidence,
    summary,
    bodyMarkdown: typeof c.bodyMarkdown === 'string' && c.bodyMarkdown.trim().length > 0 ? c.bodyMarkdown : summary,
    evidence: candidateEvidence(c),
    basis: b,
    suggestedEdit: validSuggestedEdit(c.suggestedEdit),
    advice: null,
    actionPolicy: 'confirm',
    confirmState: 'pending',
    relatedCommentIds: [],
    source: { passes: 1, agreed: 1, channel: channelOf(c) ?? 'proof' },
  }
  if (typeof c.ruleTag === 'string' && c.ruleTag.length > 0) draft.ruleTag = c.ruleTag
  return draft
}

/**
 * 「≥1 路可复现证据」判定（§7.2 硬规则；封堵自由文本正则后门）：
 *
 * 只认**程序已验证**的依据，evidence[].claim/support 与自由文本一律不算：
 *  - `basis.ruleId`：规则 / 词表 / 机械命中的稳定 id；
 *  - `basis.ledgerRef`：台账条目引用；
 *  - `basis.secondAnchor`：第二锚点必须在 BookMap 中经 `resolveQuote` 回定位成功。
 *
 * 候选自带的 `reproducibleEvidence === true` 只是模型声称，不能单独放行；
 * 仅当它同时带有上述至少一种程序依据时才接受。上一版用自由文本正则扫
 * evidence 自由文本，任何候选只要在 support 里写「原文 / 引文 / 见第 N 章」即可
 * 击穿门槛（mock 回声拿满分、真模型越准越危险），已整体删除。
 */
function clusterHasReproducibleEvidence(models: readonly ModelCandidate[], bm: BookMap): boolean {
  for (const c of models) {
    const b = c.basis
    const ruleId = typeof b?.ruleId === 'string' ? b.ruleId.trim() : ''
    const ledgerRef = typeof b?.ledgerRef === 'string' ? b.ledgerRef.trim() : ''
    if (ruleId.length > 0 || ledgerRef.length > 0) return true
    const sa = b?.secondAnchor
    if (sa && typeof sa.blockId === 'string' && typeof sa.exact === 'string' && sa.exact.length > 0) {
      const block = blockById(bm, sa.blockId)
      if (block && resolveQuote(block.text, sa.exact)) return true
    }
    // 显式标志只是模型声称，不能单独制造可复现证据；程序依据已在上方返回。
  }
  return false
}

interface ModelPlan extends CommentDraft {
  kind: 'longtail' | 'semantic' | 'advice'
  pathsYes: string[]
  pathsNo: string[]
  disagreementOutcome?: 'upheld' | 'downgraded' | 'unadjudicated'
  /** 仅当原候选 quote 与簇锚点逐字全等时携带，专供 Step 6.2 与同锚点 2 字词表 hint 合并，绝不落入 advice 评论的 suggestedEdit */
  semanticExactEdit?: SuggestedEdit | null
}

/**
 * 拆分被「整句宽锚点」跨词连坐桥接的簇：
 * 当同一段落内存在 ≥2 个互不重叠的窄问题（如前半句「胡适」史实有误、后半句「“新青年丛书”」标点有误），
 * 若另有一条整句级候选同时覆盖二者，`clusterByAnchor` 会把三者传递合并为同一簇，导致其中一个窄问题被吞并。
 *
 * 规则（纯确定性）：
 *  - 若簇内任意两项均两两重叠 → 原样返回 `[cl]`（零行为变更）；
 *  - 否则找出同时与 ≥2 个互不重叠且更窄项发生重叠的「桥接宽项（bridge）」；
 *  - 移除桥接宽项后若剩余项可拆为 ≥2 个互不重叠子簇：
 *      * 非长尾语义宽项（如整句句式杂糅评述）独立保留为句级簇；
 *      * 其余桥接项（G0/K/risk/长尾）并入与其重叠字符最多的子簇；
 *    最后按 `(charStart, charEnd)` 稳定排序返回。
 */
function overlapChars(a: AnchorSpan, b: AnchorSpan): number {
  if (a.blockId !== b.blockId) return 0
  return Math.max(0, Math.min(a.charEnd, b.charEnd) - Math.max(a.charStart, b.charStart))
}

function splitBridgedCluster(cl: AnchorCluster<Unit>): AnchorCluster<Unit>[] {
  if (!cl.blockId || cl.items.length <= 2) return [cl]
  let hasDisjoint = false
  for (let i = 0; i < cl.items.length && !hasDisjoint; i++) {
    for (let j = i + 1; j < cl.items.length; j++) {
      if (!spansOverlap(cl.items[i]!, cl.items[j]!)) { hasDisjoint = true; break }
    }
  }
  if (!hasDisjoint) return [cl]

  const bridges = new Set<Unit>()
  for (const w of cl.items) {
    const wLen = w.charEnd - w.charStart
    const overlapped = cl.items.filter(u => u !== w && (u.charEnd - u.charStart) < wLen && spansOverlap(w, u))
    let bridgesTwoDisjoint = false
    for (let i = 0; i < overlapped.length && !bridgesTwoDisjoint; i++) {
      for (let j = i + 1; j < overlapped.length; j++) {
        if (!spansOverlap(overlapped[i]!, overlapped[j]!)) { bridgesTwoDisjoint = true; break }
      }
    }
    if (bridgesTwoDisjoint) bridges.add(w)
  }
  if (bridges.size === 0) return [cl]

  const core = cl.items.filter(u => !bridges.has(u))
  const subClusters = clusterByAnchor(core)
  if (subClusters.length <= 1) return [cl]

  const sentenceSemanticBridges: Unit[] = []
  for (const w of cl.items) {
    if (!bridges.has(w)) continue
    if (w.kind === 'model' && w.model && (!isLongtailCandidate(w.model) || (w.charEnd - w.charStart) > 16)) {
      sentenceSemanticBridges.push(w)
      continue
    }
    let best = subClusters[0]!
    let bestOv = -1
    for (const sc of subClusters) {
      const ov = Math.max(...sc.items.map(it => overlapChars(w, it)))
      if (ov > bestOv) { bestOv = ov; best = sc }
    }
    best.items.push(w)
  }
  // D-100：跨句语义宽桥接项与窄子簇跨度几乎等价（双向高重合 ≥0.8）时才并入；
  // 否则保持独立簇，严禁把跨句摘要（如「皇帝/皇后主体不一致」）串味污染窄词「制 作」并虚增路数。
  const bridgeClusters = clusterByAnchor(sentenceSemanticBridges)
  const attached: AnchorCluster<Unit>[] = []
  for (const bc of bridgeClusters) {
    const bcEnd = Math.max(...bc.items.map(it => it.charEnd))
    const bcStart = Math.min(...bc.items.map(it => it.charStart))
    const bcLen = Math.max(1, bcEnd - bcStart)
    let best = subClusters[0]!
    let bestOv = -1
    for (const sc of subClusters) {
      const ov = Math.max(...bc.items.map(it => Math.max(...sc.items.map(sit => overlapChars(it, sit)))))
      if (ov > bestOv) { bestOv = ov; best = sc }
    }
    if (bestOv > 0 && bestOv / bcLen >= 0.8) best.items.push(...bc.items)
    else attached.push(bc)
  }
  const out: AnchorCluster<Unit>[] = [...subClusters, ...attached]
  out.sort((a, b) => (a.charStart - b.charStart) || (a.charEnd - b.charEnd))
  return out
}

/** D-100：同块内核心区间相同/双向高重合（≥0.85）的子簇在进 planModelCluster 前重新合并，
 *  恢复 D-098 之前 verifier#1 / debate 同锚点自然聚合，又不让宽桥接污染窄词簇。 */
function remergeSameCoreClusters(clusters: AnchorCluster<Unit>[]): AnchorCluster<Unit>[] {
  const out: AnchorCluster<Unit>[] = []
  for (const cl of clusters) {
    if (!cl.blockId) { out.push(cl); continue }
    const clStart = Math.min(...cl.items.map(i => i.charStart))
    const clEnd = Math.max(...cl.items.map(i => i.charEnd))
    const clLen = Math.max(1, clEnd - clStart)
    const hit = out.find(prev => {
      if (prev.blockId !== cl.blockId) return false
      const pStart = Math.min(...prev.items.map(i => i.charStart))
      const pEnd = Math.max(...prev.items.map(i => i.charEnd))
      const pLen = Math.max(1, pEnd - pStart)
      const ov = Math.max(0, Math.min(clEnd, pEnd) - Math.max(clStart, pStart))
      return ov / Math.max(clLen, pLen) >= 0.85
    })
    if (hit) hit.items.push(...cl.items)
    else out.push({ blockId: cl.blockId, charStart: clStart, charEnd: clEnd, items: [...cl.items] })
  }
  return out
}

/** D-098：判定同锚点两条已裁决评论是否属近重复（同议题、不误并不同问题）。 */
function isPunctuationLongtail(c: ModelCandidate): boolean {
  return (c.candidateType ?? '') === 'punct_ctx' || (c.category ?? '') === 'punctuation'
}

function isNearDuplicateComment(a: ReviewComment, b: ReviewComment): boolean {
  // 确定性机械/规则的独立单点命中不参与近重复合并（如公式逐符号 C-FORMAT 纠偏）
  if ((a.origin === 'rule' || a.origin === 'mechanical') && (b.origin === 'rule' || b.origin === 'mechanical')) return false
  const la = a.location.book
  const lb = b.location.book
  if (!la || !lb || la.blockId !== lb.blockId) return false
  if (a.origin !== b.origin || a.lane !== b.lane || a.triage !== b.triage || a.severity !== b.severity) return false
  if (a.actionPolicy !== b.actionPolicy) return false
  // 同一议题的近似严重度（如 MAJOR 与 SUGGESTION 篇名标点）也算重复；只放行跨类正式/待核不同动作
  const similarSeverity = Math.abs(severityRank(a.severity) - severityRank(b.severity)) <= 1
  // 同一议题的近似严重度（同簇内 advice，如 MAJOR 与 SUGGESTION 篇名标点）也算重复
  if (!similarSeverity && a.actionPolicy === 'advice' && a.category === b.category) return false
  const qa = la.quoteSelector?.exact ?? ''
  const qb = lb.quoteSelector?.exact ?? ''
  if (qa === qb && qa.length > 0) return true
  const s = Math.max(la.charStart, lb.charStart)
  const e = Math.min(la.charEnd, lb.charEnd)
  const ov = Math.max(0, e - s)
  if (ov < 2) return false
  const maxLen = Math.max(1, la.charEnd - la.charStart, lb.charEnd - lb.charStart)
  if (ov / maxLen < 0.8 || !(qa.length > 0 && qb.length > 0 && (qa.includes(qb) || qb.includes(qa)))) return false
  // 不同维度（如 logic vs coherence）即使锚点相同也是独立议题，不得误并
  if (a.category !== b.category) {
    const bodyOverlap = uniq([a.bodyMarkdown.trim(), b.bodyMarkdown.trim()].filter(s => s.length > 0)).length === 1
    if (!bodyOverlap) return false
  }
  return true
}

/** D-098：合并同锚点近重复评论，聚合来源/证据/说明，不丢失四路诊断留痕。 */
function mergeNearDuplicateComments(built: BuiltComment[]): BuiltComment[] {
  const out: BuiltComment[] = []
  for (const cur of built) {
    if (cur.unanchoredRisk) { out.push(cur); continue }
    const dupIdx = out.findIndex(prev => !prev.unanchoredRisk && (
      isNearDuplicateComment(prev.comment, cur.comment) || isAdviceRestatement(prev.comment, cur.comment)
      || isTemplateQuestionRestatement(prev.comment, cur.comment)
    ))
    if (dupIdx < 0) { out.push(cur); continue }
    const prev = out[dupIdx]!
    const p = prev.comment
    const c = cur.comment
    const pBody = p.bodyMarkdown.trim()
    const cBody = c.bodyMarkdown.trim()
    const bodyParts = uniq([pBody, cBody].filter(s => s.length > 0))
    // 保留更具体的诊断摘要（信息量更高者）
    const summary = c.summary.length > p.summary.length ? c.summary : p.summary
    const channels = uniq([p.source?.channel, c.source?.channel].filter((v): v is string => typeof v === 'string' && v.length > 0))
    const channel = channels.length === 0 ? undefined : channels.length === 1 ? channels[0] : channels.join('+')
    const merged: ReviewComment = {
      ...p,
      summary,
      bodyMarkdown: bodyParts.join('\n\n') || p.bodyMarkdown,
      evidence: uniqByEvidence([...p.evidence, ...c.evidence]),
      relatedCommentIds: uniq([...(p.relatedCommentIds ?? []), ...(c.relatedCommentIds ?? [])]),
      source: {
        ...p.source,
        passes: Math.max(p.source?.passes ?? 0, c.source?.passes ?? 0),
        agreed: Math.max(p.source?.agreed ?? 0, c.source?.agreed ?? 0),
        ...(p.source?.debate || c.source?.debate ? { debate: p.source?.debate ?? c.source?.debate } : {}),
        ...(channel ? { channel } : {}),
      },
      authorNote: buildAuthorNote({
        severity: mergedSeverity(p.severity, c.severity),
        summary,
        suggestedEdit: p.suggestedEdit,
        advice: p.advice,
        authorNote: null,
      }) ?? p.authorNote,
    }
    out[dupIdx] = { comment: merged, unanchoredRisk: false }
  }
  return out
}

function mergedSeverity(a: Severity, b: Severity): Severity {
  return severityRank(a) >= severityRank(b) ? a : b
}

/** D-114 O6：模板问句（「请说明…」「请补充…」）同块同类时只留一条（hint 噪声限产）。 */
const TEMPLATE_QUESTION_RE = /^(请说明|请补充|请界定|请明确|请交代|请核对)/

function isTemplateQuestionRestatement(a: ReviewComment, b: ReviewComment): boolean {
  if (a.origin !== 'model' || b.origin !== 'model') return false
  if (a.actionPolicy !== 'advice' || b.actionPolicy !== 'advice') return false
  if (a.triage !== 'hint' || b.triage !== 'hint') return false
  const la = a.location.book
  const lb = b.location.book
  if (!la || !lb || la.blockId !== lb.blockId) return false
  if (a.category !== b.category) return false
  // 只在「同块同类同为模板问句」时合并（避免误并实质不同的问句）
  return TEMPLATE_QUESTION_RE.test(a.summary.trim()) && TEMPLATE_QUESTION_RE.test(b.summary.trim())
}

/** D-098：同锚点 advice 路径的轻微摘要变体（如「篇名/题名标点体例不当」）不单独出卡。 */
function isAdviceRestatement(a: ReviewComment, b: ReviewComment): boolean {
  if (a.origin !== 'model' || b.origin !== 'model') return false
  if (a.actionPolicy !== 'advice' || b.actionPolicy !== 'advice') return false
  const la = a.location.book
  const lb = b.location.book
  if (la.blockId !== lb.blockId || la.charStart !== lb.charStart || la.charEnd !== lb.charEnd) return false
  if (a.category !== b.category) return false
  const sa = a.summary.replace(/篇名|题名|标点|体例|不当/g, '')
  const sb = b.summary.replace(/篇名|题名|标点|体例|不当/g, '')
  return sa.length > 0 && sa === sb
}

/** 模型候选簇（同锚点）→ 裁决草稿；辩论 rejected → null（丢弃）。 */
function planModelCluster(
  models: ModelCandidate[],
  anchor: AnchorSpan,
  bm: BookMap,
  modelUnits?: readonly Unit[],
): ModelPlan | null {
  if (models.length === 0) return null

  // —— 长尾候选：B 类 confirm（严守全局规则 #3：必须用被选长尾自身的精确锚点，禁止嫁接到他项锚点）
  const longtails = models.filter(c => isLongtailCandidate(c))
  if (longtails.length > 0) {
    const ltUnits = (modelUnits ?? []).filter(u => u.model && isLongtailCandidate(u.model))
    let chosenModel = longtails[0]!
    let ownAnchor: AnchorSpan = { blockId: anchor.blockId, charStart: anchor.charStart, charEnd: anchor.charEnd }
    if (ltUnits.length > 0) {
      // D-116 P0-2：同一 tier 内，先看「suggestedEdit 是否像真替换」（非占位 / 非指令文），
      // 再比 score。此前只看 score → 「调换位置」(0.95) 压过「另一些…」(0.94)，把对的替换词挤掉。
      const ltReplacementGood = (u: Unit): number => {
        const se = validSuggestedEdit(u.model!.suggestedEdit)
        if (!se) return 1 // 没有 suggestedEdit 的候选不优先
        if (se.kind === 'replace' && isPlaceholderEditText(se.text, se.note)) return 0
        // 有可回填的替换文本（replace 且不与原文切片相同）→ 最好
        const slice = (() => {
          const blk = blockById(bm, u.blockId)
          return blk ? blk.text.slice(u.charStart, u.charEnd) : ''
        })()
        if (se.kind === 'replace' && se.text.trim().length > 0 && se.text !== slice) return 2
        return 1
      }
      const ranked = ltUnits.slice().sort((a, b) => {
        const wa = longtailHitsWordlist(a.model!) ? 1 : 0
        const wb = longtailHitsWordlist(b.model!) ? 1 : 0
        if (wa !== wb) return wb - wa
        const ga = ltReplacementGood(a)
        const gb = ltReplacementGood(b)
        if (ga !== gb) return gb - ga
        const lenA = a.charEnd - a.charStart
        const lenB = b.charEnd - b.charStart
        if (lenA * 3 <= lenB) return -1
        if (lenB * 3 <= lenA) return 1
        const sa = typeof a.model!.score === 'number' ? a.model!.score : 0
        const sb = typeof b.model!.score === 'number' ? b.model!.score : 0
        if (Math.abs(sa - sb) > 1e-6) return sb - sa
        return lenA - lenB
      })
      const pick = ranked[0]!
      chosenModel = pick.model!
      ownAnchor = { blockId: pick.blockId, charStart: pick.charStart, charEnd: pick.charEnd }
    } else if (typeof chosenModel.blockId === 'string' && typeof chosenModel.charStart === 'number' && typeof chosenModel.charEnd === 'number') {
      ownAnchor = { blockId: chosenModel.blockId, charStart: chosenModel.charStart, charEnd: chosenModel.charEnd }
    }

    const base = planLongtail(chosenModel)
    const blk = blockById(bm, ownAnchor.blockId)
    if (blk && base.suggestedEdit && base.suggestedEdit.kind === 'replace') {
      const slice = blk.text.slice(ownAnchor.charStart, ownAnchor.charEnd)
      const note = base.suggestedEdit.note
      if (typeof note === 'string' && note.length > 0 && note !== slice) {
        const idx = slice.indexOf(note)
        const uniqueNote = idx >= 0 && slice.indexOf(note, idx + 1) < 0
        if (uniqueNote) {
          const d = decideNoteEdit(slice, note, idx, base.suggestedEdit.text)
          if (d.kind === 'whole') {
            // 整句改写：锚点保持整句，note 与锚点同源
            if (base.suggestedEdit.note !== slice) base.suggestedEdit = { ...base.suggestedEdit, note: slice }
          } else {
            ownAnchor = { blockId: ownAnchor.blockId, charStart: ownAnchor.charStart + idx, charEnd: ownAnchor.charStart + idx + note.length + d.extend }
            const anchorSlice = blk.text.slice(ownAnchor.charStart, ownAnchor.charEnd)
            if (base.suggestedEdit.note !== anchorSlice) base.suggestedEdit = { ...base.suggestedEdit, note: anchorSlice }
          }
        } else {
          base.suggestedEdit = null
        }
      }
    }

    // 吸收同簇多路语义审读的详细解释与同跨度多数派替换词（不丢失四路审读员的具体诊断）
    const semantics = models.filter(c => !isLongtailCandidate(c) && c.debate !== 'rejected')
    if (semantics.length > 0) {
      const bodies = uniq([
        base.bodyMarkdown,
        ...semantics.map(c => (typeof c.bodyMarkdown === 'string' ? c.bodyMarkdown.trim() : '')).filter(s => s.length > 0),
      ])
      if (bodies.length > 0) base.bodyMarkdown = bodies.join('\n\n')
      const GENERIC_LT_SUMMARY_RE = /^(?:疑似.{1,8}|错别字|同音词误用|异体字|程序语序|专业术语误用)$/
      if (GENERIC_LT_SUMMARY_RE.test(base.summary)) {
        const informative = semantics
          .map(c => oneLine(c.summary))
          .find(s => s.length >= 5 && !GENERIC_LT_SUMMARY_RE.test(s))
        if (informative) base.summary = informative
      }
      if (blk) {
        const exactText = blk.text.slice(ownAnchor.charStart, ownAnchor.charEnd)
        // D-116 P0-1：同簇同锚点「多数派替换词」投票不再要求 quote 逐字等于 ownAnchor 切片——
        // 只要候选的替换文本落在本簇锚点区间内（或 quote 与之重叠），一并计票（含长尾候选）。
        // 此前：s.quote === exactText 硬等 → 03 篇「传女不传男」的 quote 是 484–490（4 字），
        // ownAnchor 是 474–502 → 投不出来，好词被静默丢弃。
        // D-117（F-01）：「多数派替换词」投票只对「text 就是用来替换该候选自身锚点」的候选计票；
        // 得票文本确定后把锚点收到**得票候选自己的（已收窄）锚点区间**，不再沿用更宽的 ownAnchor——
        // 否则宽句替换词贴到窄锚点会重复上下文（`参见参见第 11 节`）。
        interface VoteSpan { start: number; end: number; count: number }
        const votes = new Map<string, { labels: Set<string>; minSpan: number; bestScore: number; wsOnly: boolean; spans: Map<string, VoteSpan> }>()
        const unitOf = (s: ModelCandidate): { start: number; end: number } | null => {
          const u = (modelUnits ?? []).find(x => x.model === s)
          if (u) return { start: u.charStart, end: u.charEnd }
          if (typeof s.charStart === 'number' && typeof s.charEnd === 'number' && Number.isInteger(s.charStart) && Number.isInteger(s.charEnd)) {
            return { start: s.charStart, end: s.charEnd }
          }
          return null
        }
        const inCluster = (s: ModelCandidate, sp: { start: number; end: number }): boolean => {
          if (s.debate === 'rejected') return false
          if (s.blockId !== ownAnchor.blockId) return false
          if (sp.end <= ownAnchor.charStart || sp.start >= ownAnchor.charEnd) return false // 无重叠
          return true
        }
        for (const s of models) {
          if (s.debate === 'rejected') continue
          let sp = unitOf(s)
          const se = validSuggestedEdit(s.suggestedEdit)
          // D-117（r3-BLOCKER）：非长尾（verifier/debate）候选的 suggestedEdit.text 按契约替换**整个 quote**；
          // D-104 只把 unit 锚点收到差异子串（用于聚类），不能拿收缩后的 unit span 当「text 替换的区间」——
          // 否则整句替换文会贴到 2 字窄锚点上（确认后正文重复）。除非该候选带 note 且 unit 已收窄到 note（局部替换）。
          if (!isLongtailCandidate(s) && se && se.kind === 'replace') {
            const cs = typeof s.charStart === 'number' ? s.charStart : null
            const ce = typeof s.charEnd === 'number' ? s.charEnd : null
            const rawOk = cs !== null && ce !== null && Number.isInteger(cs) && Number.isInteger(ce) && ce > cs && cs >= 0 && ce <= blk.text.length && s.blockId === ownAnchor.blockId
            if (rawOk) {
              const u = unitOf(s)
              const rawSlice = blk.text.slice(cs!, ce!)
              const noteNarrowed = typeof se.note === 'string' && se.note.length > 0 && u !== null && !(u.start === cs && u.end === ce) && rawSlice.includes(se.note)
              if (!noteNarrowed) sp = { start: cs!, end: ce! }
            }
          }
          if (!sp || !(sp.end > sp.start) || sp.start < 0 || sp.end > blk.text.length) continue
          if (!inCluster(s, sp)) continue
          const lbl = pathLabel(s.path)
          if (isRestatementLabel(lbl)) continue
          if (!se || se.kind !== 'replace' || !se.text.trim()) continue
          const spanSlice = blk.text.slice(sp.start, sp.end)
          if (se.text === spanSlice) continue // 同文替换：无意义
          // 只改空白（「传男不传 女」→「传男不传女」）的替换：去空格 ≠ 改语义。
          // 同票时优先「有语义差异」的替换词（D-116 实测：03 重跑 传男不传女 与 传女不传男 打平）。
          const wsOnly = se.text.replace(/\s+/g, '') === spanSlice.replace(/\s+/g, '')
          const cur = votes.get(se.text) ?? { labels: new Set<string>(), minSpan: Number.POSITIVE_INFINITY, bestScore: 0, wsOnly: true, spans: new Map<string, VoteSpan>() }
          cur.labels.add(lbl)
          cur.minSpan = Math.min(cur.minSpan, sp.end - sp.start)
          cur.bestScore = Math.max(cur.bestScore, typeof s.score === 'number' ? s.score : 0)
          if (!wsOnly) cur.wsOnly = false
          const sk = `${sp.start}:${sp.end}`
          const rec = cur.spans.get(sk) ?? { start: sp.start, end: sp.end, count: 0 }
          rec.count++
          cur.spans.set(sk, rec)
          votes.set(se.text, cur)
        }
        let bestText = ''
        let bestCount = 0
        let bestSpan = Number.POSITIVE_INFINITY
        let bestWs = true
        let bestScore = 0
        // 排序键（确定性）：labels 多 → 非空白替换优先 → 更窄 span → 更高 score → 先到者
        // 注意：不要用 `new Set(Array.from({length: bestCount}))` 造「假 labels 集」来比 size ——
        // 全是 undefined 的 Set 去重后 size=1，会把 tie-break 比反（D-116 修复时踩过）。
        for (const [txt, v] of votes) {
          const isBetter =
            bestCount === 0 ? true
            : v.labels.size !== bestCount ? v.labels.size > bestCount
            : v.wsOnly !== bestWs ? !v.wsOnly
            : v.minSpan !== bestSpan ? v.minSpan < bestSpan
            : v.bestScore > bestScore
          if (isBetter) {
            bestCount = v.labels.size
            bestText = txt
            bestSpan = v.minSpan
            bestWs = v.wsOnly
            bestScore = v.bestScore
          }
        }
        if (bestCount >= 2 && bestText) {
          // D-117：锚点 = 得票候选自己的锚点区间（同文本多区间时：票多 → 更窄 → 更靠前）。
          const win = votes.get(bestText)!
          let target: VoteSpan | null = null
          for (const sp of win.spans.values()) {
            const len = sp.end - sp.start
            const tlen = target ? target.end - target.start : 0
            const better = !target
              || sp.count > target.count
              || (sp.count === target.count && len < tlen)
              || (sp.count === target.count && len === tlen && sp.start < target.start)
            if (better) target = sp
          }
          if (target) {
            const targetSlice = blk.text.slice(target.start, target.end)
            if (bestText !== targetSlice) {
              ownAnchor = { blockId: ownAnchor.blockId, charStart: target.start, charEnd: target.end }
              // suggestedEdit.text 替换的就是 ownAnchor 区间；note = 该区间原文（与 location.book 的 span 同源）
              base.suggestedEdit = { kind: 'replace', text: bestText, note: targetSlice }
            }
          }
        }
      }
    }

    const ev: Evidence[] = []
    for (const c of models) ev.push(...candidateEvidence(c))
    const related = models.flatMap(c => (Array.isArray(c.relatedCommentIds) ? c.relatedCommentIds : []))
    return {
      ...base,
      anchor: ownAnchor,
      evidence: uniqByEvidence(ev),
      relatedCommentIds: uniq(related),
      kind: 'longtail',
      pathsYes: uniq(models.map(c => pathLabel(c.path))),
      pathsNo: [],
    }
  }

  // —— 语义 / 风格候选：辩论 rejected → 丢弃
  if (models.some(c => c.debate === 'rejected')) return null

  const labels = uniq(models.map(c => pathLabel(c.path)))
  /**
   * 独立审读路数：排除 S5 再陈述（见 isRestatementLabel）与无 path 的 unknown。
   * D-117（F-11）：通道候选（`channel:C1..C9`）是全书级单次调用，可计一路，但 BLOCKER/CRITICAL 升级
   * 还须 **≥2 路窗口级审读**（verifier#N / debate / completeness / proof）——防「1 路 verifier 带
   * ruleId + 2 路通道候选」击穿「≥3 路同锚点 + ≥1 路可复现证据」门槛。
   */
  const channelLabels = new Set(models.filter(c => typeof c.path === 'string' && c.path.startsWith('channel:')).map(c => pathLabel(c.path)))
  // D-117（r2 #9 / r3 #6）：无 path 的候选（pathLabel='unknown'）不算独立审读路（不计 passes/agreed，也不算窗口级路）
  const independent = labels.filter(l => !isRestatementLabel(l) && l !== 'unknown')
  const windowLaneCount = independent.filter(l => !channelLabels.has(l)).length
  const nonRestatementModels = models.filter(c => !isRestatementLabel(pathLabel(c.path)))
  /**
   * **独立路候选**（排除 path 末段为 `merge` 的再陈述）。
   *
   * D-042 只把「路数」改成只数独立路；这里把**证据**与**严重度**也一并只取独立路
   * （rev-b4-recheck3 缺陷 1）：merge 候选由 `candidateFromRaw` 从模型自由 JSON 生成，
   * `evidence` 是自由文本——旧版自由文本正则会把「原文」「见第 N 章」这类字样判为可复现证据，
   * 而回定位闸门只保证 `quote` 逐字来自原文、**不校验 evidence**。若不排除，一次非独立归并
   * 可以同时提供 (a) 升级门槛的「证据」那一半、(b) 最终严重度（strongestClaim）——
   * 与 D-042 修掉的「凭空造出第三路」是同一类问题（换成了证据/严重度两半）。
   *
   * `pathsYes` / `evidence` 展示仍保留 merge（留痕可核），只是不参与**判级**。
   */
  const independentModels = models.filter(c => !isRestatementLabel(pathLabel(c.path)))
  /** 判级用的候选集合：有独立路时只用独立路；纯再陈述簇（merge-only）退化为全部候选 */
  const judged = independentModels.length > 0 ? independentModels : models
  const reproducible = clusterHasReproducibleEvidence(judged, bm)
  const unadjudicated = models.some(c => c.debate === 'unadjudicated')
  const adviceOnly = models.every(c => c.suggestedTriage === 'hint' || c.suggestedSeverity === 'SUGGESTION')
  // 判级只认独立路的声称严重度（merge 的 CRITICAL 不能单独把 MAJOR 抬成 CRITICAL）
  const claimedSevere = judged.some(c => c.suggestedSeverity === 'BLOCKER' || c.suggestedSeverity === 'CRITICAL')

  const quoteSupport = new Map<string, number>()
  for (const c of judged) {
    const q = typeof c.quote === 'string' ? c.quote : ''
    quoteSupport.set(q, (quoteSupport.get(q) ?? 0) + 1)
  }
  const sorted = judged.slice().sort((a, b) => {
    const sa = severityRank(isSeverityValue(a.suggestedSeverity) ? a.suggestedSeverity : 'MAJOR')
    const sb = severityRank(isSeverityValue(b.suggestedSeverity) ? b.suggestedSeverity : 'MAJOR')
    if (sa !== sb) return sa - sb
    const qa = typeof a.quote === 'string' ? a.quote : ''
    const qb = typeof b.quote === 'string' ? b.quote : ''
    const fa = quoteSupport.get(qa) ?? 0
    const fb = quoteSupport.get(qb) ?? 0
    if (fa !== fb) return fb - fa
    if (qa.length !== qb.length && qa.length > 0 && qb.length > 0) return qa.length - qb.length
    return pathLabel(a.path) < pathLabel(b.path) ? -1 : pathLabel(a.path) > pathLabel(b.path) ? 1 : 0
  })
  const primary = sorted[0]!
  const strongestClaim: Severity = isSeverityValue(primary.suggestedSeverity) ? primary.suggestedSeverity : 'MAJOR'

  const ev: Evidence[] = []
  for (const c of models) ev.push(...candidateEvidence(c))
  const evidence = uniqByEvidence(ev)
  const bodies = uniq(models.map(c => (typeof c.bodyMarkdown === 'string' ? c.bodyMarkdown.trim() : '')).filter(s => s.length > 0))
  const summary = oneLine(primary.summary) || clip(oneLine(primary.bodyMarkdown), 120) || '语义问题候选'
  const bodyMarkdown = bodies.length > 0 ? bodies.join('\n\n') : summary
  const adviceText = oneLine(primary.advice) || summary
  const related = models.flatMap(c => (Array.isArray(c.relatedCommentIds) ? c.relatedCommentIds : []))
  const ch = channelOf(primary)
  // D-117（F-10 / r2 #3）：passes = 独立审读路数（按 pathLabel 去重）；agreed = 与「最强声称」（primary 的
  // 声称严重度）一致的**路数**（同样按 pathLabel 去重，绝不按候选条数——同一路多吐几条候选不得把 agreed 抬高）。
  const claimLabels = new Set<string>()
  for (const c of nonRestatementModels) {
    const lbl = pathLabel(c.path)
    if (lbl === 'unknown') continue
    if (isSeverityValue(c.suggestedSeverity) && c.suggestedSeverity === strongestClaim) claimLabels.add(lbl)
  }
  const agreedForClaim = claimLabels.size
  const source: SourceInfo = {
    passes: independent.length,
    agreed: Math.min(agreedForClaim, independent.length),
    // D-117（r2 #9）：窗口级独立路数（排除通道候选与无 path 的 unknown）——≥3 路升级还需 ≥2 路窗口级，留痕可核
    windowPasses: windowLaneCount,
    debate: unadjudicated ? 'unadjudicated' : 'upheld',
    ...(ch ? { channel: ch } : {}),
  }
  // 仅当 primary 候选原始 quote 与当前簇锚点切片逐字全等时，才把 replace 存入内部字段 semanticExactEdit，
  // 专供 Step 6.2 与同跨度 2 字词表 hint 合并；advice 评论自身的 suggestedEdit 必须恒为 null（严守 §7.2 矩阵与护栏 #3）
  const pSe = validSuggestedEdit(primary.suggestedEdit)
  const pSlice = blockById(bm, anchor.blockId)?.text.slice(anchor.charStart, anchor.charEnd)
  const exactQuoteMatchesSlice = Boolean(
    pSlice &&
    typeof primary.quote === 'string' &&
    (typeof pSe?.note === 'string' && pSe.note.length > 0 ? pSe.note === pSlice : primary.quote === pSlice),
  )
  const semanticExactEdit = pSe && pSe.kind === 'replace' && exactQuoteMatchesSlice ? pSe : null

  const base = {
    anchor: { blockId: anchor.blockId, charStart: anchor.charStart, charEnd: anchor.charEnd },
    origin: 'model' as Origin,
    lane: 'review' as Lane,
    category: primary.category || 'logic',
    summary,
    bodyMarkdown,
    evidence,
    basis: primary.basis && typeof primary.basis === 'object' ? { ...primary.basis } : {},
    suggestedEdit: null,
    semanticExactEdit,
    advice: adviceText,
    relatedCommentIds: uniq(related),
    source,
    kind: (adviceOnly ? 'advice' : 'semantic') as ModelPlan['kind'],
    pathsYes: labels,
    pathsNo: [] as string[],
  }

  if (adviceOnly) {
    return { ...base, triage: 'hint', severity: 'SUGGESTION', confidence: 'single_pass', actionPolicy: 'advice' }
  }
  if (unadjudicated) {
    return {
      ...base,
      triage: 'suspected',
      severity: 'MAJOR',
      confidence: 'human',
      actionPolicy: 'advice',
      disagreementOutcome: 'unadjudicated',
    }
  }
  if (independent.length >= 3 && windowLaneCount >= 2 && reproducible) {
    const plan: ModelPlan = { ...base, triage: 'error', severity: strongestClaim, confidence: 'multi_pass', actionPolicy: 'advice' }
    if (claimedSevere) plan.disagreementOutcome = 'upheld'
    return plan
  }
  const plan: ModelPlan = { ...base, triage: 'suspected', severity: 'MAJOR', confidence: 'single_pass', actionPolicy: 'advice' }
  if (claimedSevere) plan.disagreementOutcome = 'downgraded'
  return plan
}

// ---------------------------------------------------------------- risk 待核

function planKbRisk(kb: KbFinding, anchor: AnchorSpan | null): CommentDraft {
  const summary = oneLine(kb.message) || '知识包待核提示'
  const basis: Basis = kb.basis ? { pack: { ...kb.basis } } : {}
  return {
    anchor,
    origin: 'model',
    lane: 'review',
    triage: 'risk',
    severity: 'SUGGESTION',
    category: kb.category || 'compliance',
    confidence: 'human',
    summary,
    bodyMarkdown: `${summary}${kb.note ? `\n\n${kb.note}` : ''}`,
    evidence: [{ claim: summary, support: kb.basis?.refText || kb.basis?.entryId || kb.packId || 'pack' }],
    basis,
    suggestedEdit: null,
    advice: kb.note || summary,
    actionPolicy: 'risk',
    relatedCommentIds: [],
    source: { passes: 0, agreed: 0, channel: 'kb' },
  }
}

function planModelRisk(c: ModelCandidate, anchor: AnchorSpan | null): CommentDraft {
  const summary = oneLine(c.summary) || '待核候选'
  const ch = channelOf(c)
  return {
    anchor,
    origin: 'model',
    lane: 'review',
    triage: 'risk',
    severity: 'SUGGESTION',
    category: c.category || 'compliance',
    confidence: 'human',
    summary,
    bodyMarkdown: typeof c.bodyMarkdown === 'string' && c.bodyMarkdown.trim().length > 0 ? c.bodyMarkdown : summary,
    evidence: candidateEvidence(c),
    basis: c.basis && typeof c.basis === 'object' ? { ...c.basis } : {},
    suggestedEdit: null,
    advice: oneLine(c.advice) || summary,
    actionPolicy: 'risk',
    relatedCommentIds: [],
    source: { passes: 1, agreed: 1, ...(ch ? { channel: ch } : {}) },
  }
}

// ---------------------------------------------------------------- disagreement

function anchorKey(a: AnchorSpan): string {
  return `${a.blockId}:${a.charStart}-${a.charEnd}`
}

function pushDisagreement(
  md: { disagreementOutcome?: 'upheld' | 'downgraded' | 'unadjudicated'; pathsYes: string[]; pathsNo: string[] },
  cl: { blockId: string; charStart: number; charEnd: number },
  at: string,
  taken: Set<string>,
  out: DisagreementRecord[],
  commentId?: string,
): DisagreementRecord | null {
  if (!md.disagreementOutcome) return null
  const anchor = anchorKey({ blockId: cl.blockId, charStart: cl.charStart, charEnd: cl.charEnd })
  const seed = `${anchor}|${md.disagreementOutcome}|${md.pathsYes.join('+')}|${md.pathsNo.join('+')}`
  let id = `dg-${shortHash(seed, 8)}`
  let n = 0
  while (taken.has(id)) {
    n += 1
    id = `dg-${shortHash(`${seed}|${n}`, 8)}`
  }
  taken.add(id)
  const rec: DisagreementRecord = {
    disagreementId: id,
    anchor,
    pathsYes: md.pathsYes.slice(),
    pathsNo: md.pathsNo.slice(),
    outcome: md.disagreementOutcome,
    at,
  }
  if (commentId) rec.commentId = commentId
  out.push(rec)
  return rec
}

// ---------------------------------------------------------------- 仲裁（主入口）

interface Ctx {
  bm: BookMap
  blockMap: Map<string, { text: string }>
  blockIndex: Map<string, number>
  taken: Set<string>
  dgTaken: Set<string>
  disagreement: DisagreementRecord[]
  at: string
}

/** risk 簇 → 草稿列表（主风险取首条，其余合并 evidence）。 */
function planCiteDiff(
  c: ModelCandidate,
  anchor: AnchorSpan | null,
  blockMap: Map<string, { text: string }>,
  authorities: readonly AuthorityItem[],
): CommentDraft | null {
  if (authorities.length === 0) return null
  let quote = ''
  if (anchor) {
    const blk = blockMap.get(anchor.blockId)
    if (blk) quote = blk.text.slice(anchor.charStart, anchor.charEnd)
  }
  if (!quote && typeof c.quote === 'string') quote = c.quote
  if (quote.trim().length < 4) return null
  const blkText = anchor ? (blockMap.get(anchor.blockId)?.text ?? '') : ''
  const hit = bestCiteDiffHit({ windowText: blkText || quote, quote, authorities }, { force: true })
  if (!hit) return null
  const ch = channelOf(c)
  const summary = citeDiffSummary(hit)
  return {
    anchor,
    origin: 'rule_k',
    lane: 'proofreading',
    triage: 'suspected',
    severity: 'MAJOR',
    category: c.category || 'compliance',
    confidence: 'certain',
    summary,
    bodyMarkdown: citeDiffBodyMarkdown(hit),
    evidence: [{ claim: summary, support: hit.authority.text }],
    basis: { pack: hit.basis, ruleId: 'KB-CITE-DIFF' },
    suggestedEdit: citeDiffSuggestedEdit(hit),
    advice: null,
    actionPolicy: 'confirm',
    confirmState: 'pending',
    relatedCommentIds: [],
    source: { passes: 1, agreed: 1, ...(ch ? { channel: ch } : {}) },
  }
}

function buildRiskDrafts(
  risks: Unit[],
  _anchor: AnchorSpan | null,
  blockMap: Map<string, { text: string }>,
  citeAuthorities: readonly AuthorityItem[],
  suppressAnchor?: AnchorSpan,
): CommentDraft[] {
  const drafts: CommentDraft[] = []
  // 每条 risk 用自身精确 anchor（第一章 252 字案例：合同法 risk 不再借用簇首「国家数据局」坐标）。
  // 无锚点 kbRisk（blockId=''）也独立出条，保持 §7.2 行 12 契约。
  for (const u of risks) {
    // D-098：同锚点已有规则/主评论时，抑制同源 mrisk 及窄标点长尾 confirm 重复出卡
    if (suppressAnchor && u.blockId === suppressAnchor.blockId &&
        u.charStart >= suppressAnchor.charStart && u.charEnd <= suppressAnchor.charEnd &&
        (u.kind === 'mrisk' || (u.kind === 'model' && u.model && isLongtailCandidate(u.model) && isPunctuationLongtail(u.model)))) continue
    const ownAnchor: AnchorSpan | null = u.blockId.length > 0
      ? { blockId: u.blockId, charStart: u.charStart, charEnd: u.charEnd }
      : null
    if (u.kind === 'cite' && u.model) {
      const diffPlan = planCiteDiff(u.model, ownAnchor, blockMap, citeAuthorities)
      if (diffPlan) { drafts.push(diffPlan); continue }
    }
    let plan: CommentDraft | null = null
    if (u.kind === 'krisk' && u.k) plan = planKbRisk(u.k, ownAnchor)
    else if ((u.kind === 'mrisk' || u.kind === 'cite') && u.model) plan = planModelRisk(u.model, ownAnchor)
    if (plan) drafts.push(plan)
  }
  return drafts
}

/**
 * 融合裁决：FuseInput → FuseOutput（ReviewDocument + disagreement 记录 + unanchored 候选）。
 * 纯函数、确定性。
 */
export function arbitrate(input: FuseInput): FuseOutput {
  const bm = input.bm
  const blocks = Array.isArray(bm?.blocks) ? bm.blocks : []
  const blockMap = new Map<string, { text: string }>()
  for (const b of blocks) {
    if (b && typeof b.blockId === 'string' && !blockMap.has(b.blockId)) {
      blockMap.set(b.blockId, { text: typeof b.text === 'string' ? b.text : '' })
    }
  }
  const blockIndex = new Map<string, number>()
  blocks.forEach((b, i) => {
    if (b && typeof b.blockId === 'string' && !blockIndex.has(b.blockId)) blockIndex.set(b.blockId, i)
  })

  const ctx: Ctx = {
    bm,
    blockMap,
    blockIndex,
    taken: new Set<string>(),
    dgTaken: new Set<string>(),
    disagreement: [],
    at: typeof input.asOf === 'string' ? input.asOf : '',
  }
  const units: Unit[] = []
  const unanchored: ModelCandidate[] = [...(input.unanchored ?? [])]
  const built: BuiltComment[] = []
  // P0-3：汇总 K 包权威原文池（严禁吸收已降级的 input.kbRisk 与 M-K1 辞书词条，只认已过红线的 M-K2/M-K3 rule_k）
  const citeAuthorityPool: AuthorityItem[] = [...(input.citeAuthorities ?? [])]
  const seenAuth = new Set(citeAuthorityPool.map(a => `${a.packId}::${a.entryId}::${a.text}`))
  for (const kb of input.kb ?? []) {
    if (!kb) continue
    if (!kb.packId.startsWith('M-K2') && !kb.packId.startsWith('M-K3')) continue
    const item = authorityItemFromKbFinding(kb)
    if (!item) continue
    const k = `${item.packId}::${item.entryId}::${item.text}`
    if (!seenAuth.has(k)) { seenAuth.add(k); citeAuthorityPool.push(item) }
  }

  // ---- 1) 机械 / 规则（G0）
  for (const f of input.mechanical ?? []) {
    if (!f || typeof f.blockId !== 'string' || f.blockId.length === 0) continue
    const block = blockMap.get(f.blockId)
    if (!block) continue
    if (!Number.isInteger(f.charStart) || !Number.isInteger(f.charEnd)) continue
    if (f.charStart < 0 || f.charEnd > block.text.length || f.charEnd <= f.charStart) continue
    if (block.text.slice(f.charStart, f.charEnd) !== f.old) continue
    units.push({ kind: 'g0', blockId: f.blockId, charStart: f.charStart, charEnd: f.charEnd, g0: f })
  }

  // ---- 1b) 非权威辞书释义（rule origin, advice）：走独立非确认路径，不与 rule_k / G0 争同簇优先级。
  for (const kb of input.kb ?? []) {
    if (!kb || kb.ruleTag !== DEFINITION_ADVICE_TAG || kb.blockId === '') continue
    const block = blockMap.get(kb.blockId)
    if (!block) continue
    if (!Number.isInteger(kb.charStart) || !Number.isInteger(kb.charEnd)) continue
    if (kb.charStart < 0 || kb.charEnd > block.text.length || kb.charEnd <= kb.charStart) continue
    if (block.text.slice(kb.charStart, kb.charEnd) !== kb.old) continue
    const plan = planDefinitionAdvice(kb)
    const c = buildComment(plan, bm, ctx.taken)
    if (c) built.push(c)
  }

  // ---- 2) K 命中（rule_k）
  for (const kb of input.kb ?? []) {
    if (!kb) continue
    if (kb.origin !== 'rule_k') continue
    if (typeof kb.blockId !== 'string' || kb.blockId.length === 0) continue
    const block = blockMap.get(kb.blockId)
    if (!block) continue
    if (!Number.isInteger(kb.charStart) || !Number.isInteger(kb.charEnd)) continue
    if (kb.charStart < 0 || kb.charEnd > block.text.length || kb.charEnd <= kb.charStart) continue
    if (block.text.slice(kb.charStart, kb.charEnd) !== kb.old) continue
    units.push({ kind: 'k', blockId: kb.blockId, charStart: kb.charStart, charEnd: kb.charEnd, k: kb })
  }

  // ---- 3) 模型候选（锚点校验失败 → unanchored）
  for (const c of input.candidates ?? []) {
    if (!c || typeof c !== 'object') continue
    const anchor = resolveCandidateAnchor(bm, blockMap, c)
    if (!anchor || !locateAnchor(bm, anchor.blockId, anchor.charStart, anchor.charEnd)) {
      unanchored.push(c)
      continue
    }
    const blk = blockMap.get(anchor.blockId)
    if (blk && isRedundantG0WidthLongtail(blk.text, anchor, c, units)) continue
    const kind: UnitKind = c.candidateType === 'cite_suspect' ? 'cite' : c.suggestedTriage === 'risk' ? 'mrisk' : 'model'
    units.push({ kind, ...anchor, model: c })
  }

  // ---- 4) kbRisk（risk 待核；允许无锚点 blockId ''）
  for (const kb of input.kbRisk ?? []) {
    if (!kb) continue
    if (typeof kb.blockId === 'string' && kb.blockId.length > 0) {
      const block = blockMap.get(kb.blockId)
      if (block && Number.isInteger(kb.charStart) && Number.isInteger(kb.charEnd) && kb.charStart >= 0 && kb.charEnd > kb.charStart && kb.charEnd <= block.text.length && block.text.slice(kb.charStart, kb.charEnd) === kb.old) {
        units.push({ kind: 'krisk', blockId: kb.blockId, charStart: kb.charStart, charEnd: kb.charEnd, k: kb })
        continue
      }
    }
    // 无锚点（或锚点不合法）risk：合法空 location，不参与聚类
    units.push({ kind: 'krisk', blockId: '', charStart: 0, charEnd: 0, k: kb })
  }

  // ---- 5) 聚类（blockId + 区间重叠 或 exact 相同 → 同簇；空锚点 risk 各自成簇）
  const clusterable = units.filter(u => u.blockId.length > 0)
  const floating = units.filter(u => u.blockId.length === 0)
  // P0-4：严格按区间重叠聚类，并对被整句宽候选跨词桥接的互不重叠窄锚点做确定性解耦
  const clusters: AnchorCluster<Unit>[] = remergeSameCoreClusters(
    clusterByAnchor(clusterable).flatMap(splitBridgedCluster),
  )
  for (const u of floating) clusters.push({ blockId: '', charStart: 0, charEnd: 0, items: [u] })

  // ---- 6) 逐簇裁决
  for (const cl of clusters) {
    const items = cl.items
    const ks = items.filter(u => u.kind === 'k' && u.k)
    const g0s = items.filter(u => u.kind === 'g0' && u.g0)
    const modelUnits = items.filter(u => u.kind === 'model' && u.model)
    const models = modelUnits.map(u => u.model!)
    const risks = items.filter(u => u.kind === 'krisk' || u.kind === 'mrisk' || u.kind === 'cite')
    const clAnchor: AnchorSpan = { blockId: cl.blockId, charStart: cl.charStart, charEnd: cl.charEnd }
    // 空锚点簇（无锚点 risk）→ 传 null 给 risk 草稿（走合法空 location）
    const clRiskAnchor: AnchorSpan | null = cl.blockId.length > 0 ? clAnchor : null

    // 6.1 rule_k 优先（同区间既有 rule_k 又有长尾 / 语义 / G0 → rule_k 胜出；其余吸收为 evidence）
    if (ks.length > 0) {
      const sortedKs = ks.map(u => u.k!).slice().sort((a, b) => {
        const sa = severityRank(isSeverityValue(a.severity) ? a.severity : 'MAJOR') - severityRank(isSeverityValue(b.severity) ? b.severity : 'MAJOR')
        if (sa !== 0) return sa
        const ra = a.ruleId ?? ''
        const rb = b.ruleId ?? ''
        return ra < rb ? -1 : ra > rb ? 1 : 0
      })
      const plan = planK(sortedKs[0]!)
      const extraEv: Evidence[] = []
      for (const kb of sortedKs.slice(1)) extraEv.push(...planK(kb).evidence)
      for (const u of g0s) extraEv.push(...evidenceOfMech(u.g0!))
      for (const c of models) extraEv.push(...candidateEvidence(c))
      if (extraEv.length > 0) plan.evidence = uniqByEvidence([...plan.evidence, ...extraEv])
      plan.relatedCommentIds = uniq(models.flatMap(c => (Array.isArray(c.relatedCommentIds) ? c.relatedCommentIds : [])))
      const b = buildComment(plan, bm, ctx.taken)
      if (b) built.push(b)
      // P1-2：仅当 rule_k 区间完整覆盖 cite_suspect 时才抑制 cite（防止人名/法规名命中吞掉后半句引文错字）
      const unsubsumedRisks = risks.filter((u) => {
        if (u.kind !== 'cite') return true
        return !ks.some((ku) => ku.charStart <= u.charStart && ku.charEnd >= u.charEnd)
      })
      for (const d of buildRiskDrafts(unsubsumedRisks, clRiskAnchor, blockMap, citeAuthorityPool)) {
        const rb = buildComment(d, bm, ctx.taken)
        if (rb) built.push(rb)
      }
      continue
    }

// D-102：结构化空格/宽度类 G0 与模型校对候选正交性判定（严禁正则猜中文文案）
const SPACE_ONLY_G0_RULES = new Set(['R-SPACE-CJK-LATIN', 'R-SPACE-REDUNDANT'])
const WIDTH_ONLY_G0_RULES = new Set(['R-PUNCT-WIDTH', 'R-BRACKET-HALF2FULL', 'R-HALF-FULL-ALNUM'])

function isOrthogonalModelToG0(plan: G0Plan, md: ModelPlan): boolean {
  if ((md.severity === 'BLOCKER' || md.severity === 'CRITICAL') && plan.actionPolicy === 'auto') return true
  const ruleId = plan.primaryFinding.ruleId ?? ''
  const pa = plan.anchor
  const ma = md.anchor
  const sameSpan = Boolean(pa && ma && pa.blockId === ma.blockId && pa.charStart === ma.charStart && pa.charEnd === ma.charEnd)
  if (SPACE_ONLY_G0_RULES.has(ruleId)) {
    if (md.suggestedEdit && md.suggestedEdit.kind === 'replace') {
      const oldNoWs = (md.suggestedEdit.note ?? '').replace(/\s+/g, '')
      const newNoWs = md.suggestedEdit.text.replace(/\s+/g, '')
      if (oldNoWs !== newNoWs) return true
    }
    if (md.category !== 'style') return true
    if (!sameSpan) return true
  }
  if (WIDTH_ONLY_G0_RULES.has(ruleId)) {
    if (!sameSpan && md.category !== 'punctuation') return true
  }
  if (!sameSpan && plan.suggestedEdit?.kind === 'replace' && md.suggestedEdit?.kind === 'replace') {
    if (plan.suggestedEdit.text.replace(/\s+/g, '') !== md.suggestedEdit.text.replace(/\s+/g, '')) return true
  }
  return false
}

    // 6.2 G0 机械 / 规则直判（可与模型合并 origin both）
    const buildSuppressedRisks = (b: BuiltComment | null) => {
      const sup = b ? { blockId: b.comment.location.book.blockId, charStart: b.comment.location.book.charStart, charEnd: b.comment.location.book.charEnd } : undefined
      for (const d of buildRiskDrafts(risks, clRiskAnchor, blockMap, citeAuthorityPool, sup)) {
        const rb = buildComment(d, bm, ctx.taken)
        if (rb) built.push(rb)
      }
    }
    if (g0s.length > 0) {
      const g0SubClusters = clusterByAnchor(g0s)
      const g0Plans = g0SubClusters.map(sc => mergeG0Plans(sc.items.map(u => planG0(u.g0!))))
      const md = models.length > 0 ? planModelCluster(models, clAnchor, bm, modelUnits) : null

      let mergedTargetIdx = -1
      if (md) mergedTargetIdx = g0Plans.findIndex(gp => !isOrthogonalModelToG0(gp, md))

      let independentModelBuilt: BuiltComment | null = null
      if (md && mergedTargetIdx < 0) {
        independentModelBuilt = buildComment(md, bm, ctx.taken)
        if (independentModelBuilt) {
          pushDisagreement(md, cl, ctx.at, ctx.dgTaken, ctx.disagreement, independentModelBuilt.comment.commentId)
          built.push(independentModelBuilt)
        }
      }

      let primaryBuilt: BuiltComment | null = independentModelBuilt
      for (let gi = 0; gi < g0Plans.length; gi++) {
        const plan = g0Plans[gi]!
        let bothModelPlan: ModelPlan | null = null
        if (md && gi === mergedTargetIdx) {
          bothModelPlan = md
          plan.origin = 'both'
          const isPendingConfirm = plan.actionPolicy === 'confirm' && plan.confirmState === 'pending'
          const nextSev = strongerSeverity(plan.severity, md.severity)
          plan.severity = (isPendingConfirm || plan.actionPolicy === 'auto') && (nextSev === 'BLOCKER' || nextSev === 'CRITICAL')
            ? 'MAJOR'
            : nextSev
          if (!isPendingConfirm && plan.triage !== 'error' && md.triage === 'error') {
            plan.triage = 'error'
            plan.confidence = md.confidence
          }
          plan.evidence = uniqByEvidence([...plan.evidence, ...md.evidence])
          plan.source = md.source
          plan.relatedCommentIds = uniq([...plan.relatedCommentIds, ...md.relatedCommentIds])
          if (!plan.advice && md.advice) plan.advice = md.advice
          // 同锚点合并时以模型的语境确认替换文本为准（仅 advice 且无替换文本的提示行不覆盖）
          const mdEdit = md.suggestedEdit ?? md.semanticExactEdit ?? null
          if (!plan.suggestedEdit && mdEdit && plan.ruleTag !== 'banned_word_legit_quote') {
            plan.suggestedEdit = mdEdit
          }
          // D-104：词表 2 字 hint（单独命中为 advice / 无 suggestedEdit）一旦获得同锚点模型语境确认给出替换文本，
          // 合并后升为 B 类 confirm 并保留替换建议，避免「词表+模型双命中反而丢失替换词」（禁用词提示行除外）
          if (
            plan.actionPolicy === 'advice' &&
            plan.triage === 'hint' &&
            plan.ruleTag !== 'banned_word_legit_quote' &&
            plan.suggestedEdit !== null &&
            mdEdit !== null &&
            plan.suggestedEdit.text === mdEdit.text
          ) {
            plan.actionPolicy = 'confirm'
            plan.confirmState = 'pending'
            plan.triage = 'suspected'
            plan.advice = null
          }
        }
        const b = buildComment(plan, bm, ctx.taken)
        if (b) {
          built.push(b)
          if (!primaryBuilt) primaryBuilt = b
          if (bothModelPlan) pushDisagreement(bothModelPlan, cl, ctx.at, ctx.dgTaken, ctx.disagreement, b.comment.commentId)
        }
      }
      buildSuppressedRisks(primaryBuilt)
      continue
    }

    // 6.3 模型候选（长尾 / 语义 / 风格）
    if (models.length > 0) {
      const blkText = blockMap.get(cl.blockId)?.text ?? ''
      const ltInCluster = modelUnits.filter(u => u.model && isLongtailCandidate(u.model))
      const allLtWhitespaceOnly = ltInCluster.length > 0 && ltInCluster.every(u => isWhitespaceOnlyLongtailUnit(u, blkText))
      const orthogonalSemUnits = allLtWhitespaceOnly
        ? modelUnits.filter(u => u.model && (
          !isLongtailCandidate(u.model) ||
          !isWhitespaceOnlyLongtailUnit(u, blkText)
        ) && u.model.category !== 'style' && u.model.category !== 'punctuation')
        : []
      // D-104：纯空白长尾 + 实质语义候选 → 两组分别独立出卡，防「应为 “重写” → 应为“重写”」吞没「退稿」意见
      if (allLtWhitespaceOnly && orthogonalSemUnits.length > 0) {
        for (const grpUnits of [modelUnits.filter(u => !orthogonalSemUnits.includes(u)), orthogonalSemUnits]) {
          const grpAnchor: AnchorSpan = {
            blockId: cl.blockId,
            charStart: Math.min(...grpUnits.map(u => u.charStart)),
            charEnd: Math.max(...grpUnits.map(u => u.charEnd)),
          }
          const grpModels = grpUnits.map(u => u.model!)
          const md = planModelCluster(grpModels, grpAnchor, bm, grpUnits)
          if (!md) continue
          const b = buildComment(md, bm, ctx.taken)
          if (!b) {
            for (const c of grpModels) unanchored.push(c)
          } else {
            pushDisagreement(md, grpAnchor, ctx.at, ctx.dgTaken, ctx.disagreement, b.comment.commentId)
            built.push(b)
          }
        }
        buildSuppressedRisks(null)
        continue
      }

      const md = planModelCluster(models, clAnchor, bm, modelUnits)
      let b: BuiltComment | null = null
      if (md) {
        b = buildComment(md, bm, ctx.taken)
        if (!b) {
          for (const c of models) unanchored.push(c)
        } else {
          pushDisagreement(md, cl, ctx.at, ctx.dgTaken, ctx.disagreement, b.comment.commentId)
          built.push(b)
        }
      }
      buildSuppressedRisks(b)
      continue
    }

    // 6.4 risk 待核
    if (risks.length > 0) {
      for (const d of buildRiskDrafts(risks, clRiskAnchor, blockMap, citeAuthorityPool)) {
        const b = buildComment(d, bm, ctx.taken)
        if (b) built.push(b)
      }
    }
  }

/**
 * D-104：同一精确锚点、同一替换目标已由 A 类确定性规则（auto）出卡时，
 * 模型 B 类 confirm 的重复建议只作证据吸收，不重复出卡（保证同块重复锚点 0）。
 */
function absorbAutoDuplicateConfirm(list: BuiltComment[]): BuiltComment[] {
  const absorbed = new Set<number>()
  const out = list.map(item => ({ ...item, comment: { ...item.comment } }))
  for (let mi = 0; mi < out.length; mi++) {
    const m = out[mi]!.comment
    if (out[mi]!.unanchoredRisk || (m.actionPolicy !== 'confirm' && m.actionPolicy !== 'advice') || !m.suggestedEdit) continue
    const ml = m.location.book
    const ai = out.findIndex((cand, i) => {
      if (i === mi || absorbed.has(i) || cand.unanchoredRisk) return false
      const a = cand.comment
      if (!a.suggestedEdit || a.suggestedEdit.text !== m.suggestedEdit!.text) return false
      const al = a.location.book
      if (al.blockId !== ml.blockId || al.charStart !== ml.charStart || al.charEnd !== ml.charEnd) return false
      if (a.actionPolicy === 'auto') return a.origin === 'rule' || a.origin === 'mechanical'
      // 同锚点同替换文本的 B 类 confirm：保留更高质量的一条，另一条吸收说明与证据
      return a.actionPolicy === 'confirm' && mi > i
    })
    if (ai < 0) continue
    absorbed.add(mi)
    const a = out[ai]!.comment
    a.bodyMarkdown = uniq([a.bodyMarkdown.trim(), m.bodyMarkdown.trim()].filter(Boolean)).join('\n\n')
    a.evidence = uniqByEvidence([...a.evidence, ...m.evidence])
    a.relatedCommentIds = uniq([...(a.relatedCommentIds ?? []), ...(m.relatedCommentIds ?? [])])
  }
  return out.filter((_, i) => !absorbed.has(i))
}

/**
 * D-102：同块已有精确落点的窄替换卡 N（confirm/auto，带 replace）时，
 * 若另有一条模型宽句非正式 advice 卡 W（suggestedEdit === null && triage !== 'error'），
 * 且 W 包含/左邻 N 区间并点名 N 的原词与目标词，则 W 属 N 的宽泛复述：吸收说明与证据，不重复出卡。
 */
function absorbRedundantWideAdvice(list: BuiltComment[]): BuiltComment[] {
  const absorbed = new Set<number>()
  const out = list.map(item => ({ ...item, comment: { ...item.comment } }))

  for (let wi = 0; wi < out.length; wi++) {
    const w = out[wi]!.comment
    if (out[wi]!.unanchoredRisk) continue
    if (w.origin !== 'model' || w.actionPolicy !== 'advice' || w.suggestedEdit !== null) continue
    if (w.triage === 'error') continue
    const wl = w.location.book
    if (!wl.blockId) continue

    const targetIdx = out.findIndex((cand, ni) => {
      if (ni === wi || absorbed.has(ni) || cand.unanchoredRisk) return false
      const n = cand.comment
      if (n.actionPolicy !== 'confirm' && n.actionPolicy !== 'auto') return false
      if (!n.suggestedEdit || n.suggestedEdit.kind !== 'replace') return false
      const nl = n.location.book
      if (nl.blockId !== wl.blockId) return false
      const contains = wl.charStart <= nl.charStart && wl.charEnd >= nl.charEnd && (wl.charEnd - wl.charStart) > (nl.charEnd - nl.charStart)
      const adjacentLeft = wl.charEnd === nl.charStart
      if (!contains && !adjacentLeft) return false

      const oldTok = (nl.quoteSelector?.exact ?? '').trim()
      const newTok = n.suggestedEdit.text.trim()
      const wText = `${w.summary}\n${w.bodyMarkdown}`

      const strippedOld = oldTok.replace(/^[“"《（(]|[”"》）)]$/g, '')
      if (contains && strippedOld.length >= 2 && newTok.length >= 2 && wText.includes(strippedOld) && wText.includes(newTok)) return true
      if (adjacentLeft && oldTok.length >= 2 && wText.includes(oldTok)) return true
      if (contains && wl.charEnd === nl.charEnd && w.category === 'punctuation' && /[？?。！!；;]/.test(newTok)) return true
      const nRuleId = n.basis?.ruleId ?? ''
      if (
        contains &&
        w.category === 'punctuation' &&
        (nRuleId === 'R-PUNCT-WIDTH' || nRuleId === 'R-BRACKET-HALF2FULL') &&
        !/移|括号外|括号后|主谓|割裂/.test(wText)
      ) {
        return true
      }
      return false
    })

    if (targetIdx >= 0) {
      absorbed.add(wi)
      const n = out[targetIdx]!.comment
      const bodyParts = uniq([n.bodyMarkdown.trim(), w.bodyMarkdown.trim()].filter(s => s.length > 0))
      const richerSummary = n.summary.length < 8 && w.summary.length >= 6 ? w.summary : n.summary
      out[targetIdx] = {
        comment: {
          ...n,
          summary: richerSummary,
          bodyMarkdown: bodyParts.join('\n\n') || n.bodyMarkdown,
          evidence: uniqByEvidence([...n.evidence, ...w.evidence]),
          relatedCommentIds: uniq([...(n.relatedCommentIds ?? []), ...(w.relatedCommentIds ?? [])]),
        },
        unanchoredRisk: false,
      }
    }
  }
  return out.filter((_, idx) => !absorbed.has(idx))
}

  // ---- 7) D-098：同锚点近重复合并（保留证据/来源/说明，避免桥接拆分导致同源重复出卡）
  const deduped = absorbAutoDuplicateConfirm(absorbRedundantWideAdvice(mergeNearDuplicateComments(built)))
  // ---- 8) relatedCommentIds / disagreement 过滤（只保留最终有效视图里的 commentId，去重、保序）
  // D-106：Step 7 近重复 / 宽 advice / A类同锚点吸收会删除原建卡；若分歧表仍引用被吸收的 commentId，
  // 会导致 report.md 出现 review.effective.json 外的孤立编号，触发 report-commentids-known 审计失败。
  const allIds = new Set(deduped.map(b => b.comment.commentId))
  for (const d of ctx.disagreement) {
    if (d.commentId && !allIds.has(d.commentId)) {
      // 若该分歧记录原指向的卡已被 Step 7 吸收，尝试重绑到同锚点最终保留卡；否则移除失效引用
      const rebound = deduped.find(b => {
        const l = b.comment.location.book
        return l.blockId && anchorKey(l) === d.anchor
      })
      if (rebound) d.commentId = rebound.comment.commentId
      else delete d.commentId
    }
  }
  for (const b of deduped) {
    b.comment.relatedCommentIds = uniq(
      (b.comment.relatedCommentIds ?? []).filter(id => typeof id === 'string' && allIds.has(id) && id !== b.comment.commentId),
    )
  }

  // ---- 9) 排序（确定性：块序 → 块内起止 → origin → commentId）；无锚点 risk 排最后
  const maxIdx = blocks.length + 1
  deduped.sort((x, y) => {
    const ix = blockIndex.get(x.comment.location.book.blockId) ?? maxIdx
    const iy = blockIndex.get(y.comment.location.book.blockId) ?? maxIdx
    if (ix !== iy) return ix - iy
    const bs = x.comment.location.book
    const bt = y.comment.location.book
    if (bs.charStart !== bt.charStart) return bs.charStart - bt.charStart
    if (bs.charEnd !== bt.charEnd) return bs.charEnd - bt.charEnd
    const ro = ORIGIN_RANK[x.comment.origin] - ORIGIN_RANK[y.comment.origin]
    if (ro !== 0) return ro
    return x.comment.commentId < y.comment.commentId ? -1 : x.comment.commentId > y.comment.commentId ? 1 : 0
  })
  const comments = deduped.map(b => b.comment)

  // ---- 10) 文档（review.json 快照）
  const doc: ReviewDocument = {
    schemaVersion: SCHEMA_VERSION,
    bookId: typeof input.bookId === 'string' && input.bookId.length > 0 ? input.bookId : (bm?.bookId ?? ''),
    bookTitle: typeof input.bookTitle === 'string' && input.bookTitle.length > 0 ? input.bookTitle : (bm?.title ?? ''),
    asOf: typeof input.asOf === 'string' ? input.asOf : '',
    dataAsOf: input.dataAsOf ?? null,
    staleAtReview: input.staleAtReview === true,
    asOfStale: input.asOfStale === true,
    verdict: { level: '可进入编校', confidence: '低', basis: [] },
    comments,
    stats: computeStats(comments),
  }
  doc.verdict = computeVerdict(doc)
  doc.stats = computeStats(doc)

  return { doc, disagreement: ctx.disagreement, unanchored }
}

export { LONGTAIL_TYPES }
