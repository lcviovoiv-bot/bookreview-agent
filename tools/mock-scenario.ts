/**
 * bookreview · mock 场景（mock-dsapi 的输入真源；配套 D-003 协议 `TASK: <NAME>`）
 *
 * 一个场景就是一个 JSON 对象（也接受裸候选数组）：
 *
 *   {
 *     "schema": "bookreview/mock-scenario/1",
 *     "meta":   { ... 任意说明 ... },
 *     "candidates": [ MockCandidate, ... ],      // 候选型任务（VERIFIER / COMPLETENESS / CHANNEL / PROOF / MERGE）的候选池
 *     "claimSuspects": [ MockCandidate, ... ],   // PROOF_BOOK 的 claim_suspect 候选池（可选）
 *     "answers": { "CHAPTER_CARD": {...}, ... }  // 按 TASK 名或 task kind 覆盖默认回答（可选）
 *   }
 *
 * MockCandidate = { quote: string, ...任意字段 }。
 *   - 选择规则：候选的 `quote` 必须**原样出现**在 prompt 文本（全部 messages 拼接）里，才被返回。
 *   - `task`（可选 mock 控制字段，不会回显到响应里）：把该候选**限定**到指定任务。
 *       省略 / '' / '*'   → 不限定：任何回 `{ candidates: [...] }` 的任务（VERIFIER / COMPLETENESS /
 *                          CHANNEL / PROOF / MERGE）只要 prompt 含它的 quote 就返回（缺省行为，最省心）
 *       'COMPLETENESS' …  → 只答该任务名或 kind（同 kind 的别名互认：VERIFIER ↔ VERIFIER_BOOK、
 *                          PROOF ↔ PROOF_BOOK、CHANNEL_C3 ↔ C3）
 *   - `debate` / `debateReason`（控制字段）：DEBATE 任务里该候选的辩论裁决，`'upheld' | 'rejected' | 'unadjudicated'`，缺省 `'upheld'`。
 *
 * 本文件只提供：场景类型、归一化、加载、选择、样例生成器与 CLI（`node tools/mock-scenario.ts --out <file> [--text <样书>]`）。
 * 真正起 HTTP 服务的是 tools/mock-dsapi.ts。仅用 node:* 内置模块。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isMainModule as isEntryModule } from '../src/util/platform.ts'

export const MOCK_SCENARIO_SCHEMA = 'bookreview/mock-scenario/1'

/** TASK 归一化后的任务族。`NONE` = prompt 里没有 TASK 标记；`UNKNOWN` = 有标记但不认识。 */
export type MockTaskKind =
  | 'VERIFIER'
  | 'DEBATE'
  | 'COMPLETENESS'
  | 'PROOF'
  | 'CHANNEL'
  | 'CHAPTER_CARD'
  | 'BOOK_CARD'
  | 'LEDGER'
  | 'MERGE'
  | 'PARSE_REF'
  | 'LEARN'
  | 'FORMAT_SPEC'
  | 'PROBE'
  | 'UNKNOWN'
  | 'NONE'

/** 候选型任务：默认回答 `{ candidates: [...] }`（MERGE / PROOF 多几个键），按 quote 过滤候选池。 */
export const CANDIDATE_TASK_KINDS: readonly MockTaskKind[] = ['VERIFIER', 'COMPLETENESS', 'CHANNEL', 'PROOF', 'MERGE']

export interface MockCandidate {
  /** 必须原样出现在 prompt 文本里才会被选中 */
  quote: string
  /** 可选 mock 控制字段：限定该候选只答哪些任务（省略 / '*' = 不限定，任何候选型任务都答） */
  task?: string
  /** mock 控制字段：DEBATE 的裁决 */
  debate?: 'upheld' | 'rejected' | 'unadjudicated' | string
  /** mock 控制字段：DEBATE 的理由 */
  debateReason?: string
  /** 其余字段原样回显（如 blockId / summary / bodyMarkdown / category / suggestedTriage / suggestedSeverity / confidence / evidence[] / suggestedEdit / authorNote …） */
  [k: string]: unknown
}

export interface MockScenario {
  schema?: string
  meta?: Record<string, unknown>
  candidates?: MockCandidate[]
  claimSuspects?: MockCandidate[]
  /** 键 = TASK 名（大写）或 task kind；值 = 该任务的完整回答对象（覆盖默认空结构） */
  answers?: Record<string, unknown>
}

export interface MockDebateVerdict {
  index: number
  quote: string
  blockId?: string
  verdict: string
  reason: string
}

export interface LoadScenarioResult {
  scenario: MockScenario
  /** true = 从文件读到了合法场景；false = 文件缺失/损坏，回退内置空表 */
  loaded: boolean
  path: string
  reason?: string
}

export interface SampleScenarioOptions {
  /** 候选 quote 列表（一般从样书正文里取）；省略用内置样例句子 */
  quotes?: string[]
  /** 是否带一条 claim_suspect（默认 true） */
  includeClaimSuspect?: boolean
  answers?: Record<string, unknown>
  meta?: Record<string, unknown>
}

const CONTROL_FIELDS: ReadonlySet<string> = new Set(['task', 'debate', 'debateReason'])

/** 行锚定（首行语义）：TASK 标记必须占据一行的行首（允许前置空白），multiline。 */
const TASK_LINE_RE = /^[ \t]*TASK[ \t]*[:：][ \t]*(\S+)/im
/** 宽松回退：文本任意位置出现 `TASK: <NAME>`（只在找不到行锚定标记时用）。 */
const TASK_ANY_RE = /\bTASK[ \t]*[:：][ \t]*(\S+)/i

const CHANNEL_TOKEN_RE = /^C[1-9]$/

/** 名称清洗：去包裹引号、去尾部标点（`.` `:` 等），归一化为大写。`VERIFIER:` → `VERIFIER`。 */
function cleanTaskName(raw: string): string {
  let n = String(raw ?? '').trim()
  n = n.replace(/^["'`“”‘’]+/, '').replace(/["'`“”‘’]+$/, '')
  n = n.replace(/[.,;:!?，。；：！？]+$/g, '')
  n = n.replace(/^["'`“”‘’]+/, '').replace(/["'`“”‘’]+$/, '')
  return n.toUpperCase()
}

// ---------------------------------------------------------------- 基础工具

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

export function normalizeTaskName(name: unknown): string {
  return typeof name === 'string' ? name.trim().toUpperCase() : ''
}

/** `TASK: <NAME>` → 任务族。 */
export function taskKindOf(taskName: unknown): MockTaskKind {
  const n = normalizeTaskName(taskName)
  if (!n) return 'NONE'
  if (n === 'VERIFIER' || n.startsWith('VERIFIER_')) return 'VERIFIER'
  if (n === 'DEBATE' || n.startsWith('DEBATE_')) return 'DEBATE'
  if (n === 'COMPLETENESS' || n.startsWith('COMPLETENESS_')) return 'COMPLETENESS'
  if (n === 'PROOF' || n.startsWith('PROOF_')) return 'PROOF'
  if (n === 'CHANNEL' || n.startsWith('CHANNEL_') || CHANNEL_TOKEN_RE.test(n)) return 'CHANNEL'
  if (n === 'CHAPTER_CARD' || n.startsWith('CHAPTER_CARD_')) return 'CHAPTER_CARD'
  if (n === 'BOOK_CARD' || n.startsWith('BOOK_CARD_')) return 'BOOK_CARD'
  if (n === 'LEDGER' || n.startsWith('LEDGER_')) return 'LEDGER'
  if (n === 'MERGE' || n.startsWith('MERGE_')) return 'MERGE'
  if (n === 'PARSE_REF' || n.startsWith('PARSE_REF_')) return 'PARSE_REF'
  if (n === 'LEARN' || n.startsWith('LEARN_')) return 'LEARN'
  if (n === 'FORMAT_SPEC' || n.startsWith('FORMAT_SPEC_')) return 'FORMAT_SPEC'
  if (n === 'PROBE' || n.startsWith('PROBE_')) return 'PROBE'
  // 宽松兜底：按「词元」匹配而不是裸子串（VERIFIER_BOOK_PASS1 / PROOF-BOOK / my-verifier 认；
  // VERIFIERX / NOTAVERIFIER 不认）。
  const tokens = n.split(/[^A-Z0-9]+/).filter(Boolean)
  const has = (t: string): boolean => tokens.includes(t)
  if (has('VERIFIER')) return 'VERIFIER'
  if (has('DEBATE')) return 'DEBATE'
  if (has('COMPLETENESS')) return 'COMPLETENESS'
  if (has('PROOF')) return 'PROOF'
  if (has('PROBE')) return 'PROBE'
  if (has('MERGE')) return 'MERGE'
  if (has('LEDGER')) return 'LEDGER'
  if (has('LEARN')) return 'LEARN'
  if (n === 'CHAPTERCARD' || (has('CHAPTER') && has('CARD'))) return 'CHAPTER_CARD'
  if (n === 'BOOKCARD' || (has('BOOK') && has('CARD'))) return 'BOOK_CARD'
  if (n === 'PARSEREF' || (has('PARSE') && has('REF'))) return 'PARSE_REF'
  if (n === 'FORMATSPEC' || (has('FORMAT') && has('SPEC'))) return 'FORMAT_SPEC'
  return 'UNKNOWN'
}

function findTaskMarkerLine(text: string): string | null {
  if (typeof text !== 'string' || text.length === 0) return null
  const m = TASK_LINE_RE.exec(text)
  if (!m) return null
  const name = cleanTaskName(m[1])
  return name || null
}

function findTaskMarkerLoose(text: string): string | null {
  if (typeof text !== 'string' || text.length === 0) return null
  const m = TASK_ANY_RE.exec(text)
  if (!m) return null
  const name = cleanTaskName(m[1])
  return name || null
}

/**
 * 单段文本里找 `TASK: <NAME>` 标记：**先找行锚定的 TASK 行**（D-003「每条提示词首行固定 TASK: <NAME>」），
 * 找不到才做宽松回退（任意位置）。返回归一化大写名；名称尾部 `.`/`:` 等标点会被去掉。
 */
export function findTaskMarker(text: string): string | null {
  return findTaskMarkerLine(text) ?? findTaskMarkerLoose(text)
}

/**
 * 多条 message 文本（按消息顺序）里找任务标记：
 *   1) 行锚定的 TASK 行（messages[0] 优先，按消息顺序；正文里出现的 `task:` 因为不在行首不会劫持）
 *   2) 都找不到才做宽松回退（任意位置 `TASK: <NAME>`）
 */
export function findTaskMarkerInMessages(texts: readonly string[]): string | null {
  if (!Array.isArray(texts) || texts.length === 0) return null
  for (const t of texts) {
    const a = findTaskMarkerLine(t)
    if (a) return a
  }
  for (const t of texts) {
    const l = findTaskMarkerLoose(t)
    if (l) return l
  }
  return null
}

function channelToken(name: string): string {
  if (CHANNEL_TOKEN_RE.test(name)) return name
  if (name.startsWith('CHANNEL_')) return name.slice('CHANNEL_'.length)
  return ''
}

/** 候选是否该答这个 TASK（不看 quote，只看 task 归属）。 */
export function candidateAppliesToTask(candidate: MockCandidate, taskName: unknown): boolean {
  const task = normalizeTaskName(taskName)
  const kind = taskKindOf(task)
  if (!CANDIDATE_TASK_KINDS.includes(kind)) return false
  const tag = normalizeTaskName(candidate.task)
  if (!tag || tag === '*') return true
  if (tag === task || tag === kind) return true
  if (taskKindOf(tag) !== kind) return false
  // 同 kind 的别名互认：VERIFIER_BOOK ↔ VERIFIER、PROOF_BOOK ↔ PROOF、CHANNEL_C3 ↔ C3
  if (kind === 'CHANNEL') {
    const a = channelToken(tag)
    return a !== '' && a === channelToken(task)
  }
  return true
}

/** 去掉 mock 控制字段（task / debate / debateReason），得到可回显给调用方的候选对象。 */
export function stripControlFields(candidate: MockCandidate): MockCandidate {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(candidate)) {
    if (!CONTROL_FIELDS.has(k)) out[k] = v
  }
  return out as MockCandidate
}

/**
 * mock-dsapi 对每个候选型任务默认回的对象**顶层键**（提示词作者按这个写「输出 JSON 对象」的字段名）。
 * 这是一张只读的协议说明表：mock-dsapi 实际产出见 tools/mock-dsapi.ts 的 buildAnswer()。
 *   - 候选型任务（VERIFIER / COMPLETENESS / CHANNEL / PROOF / MERGE）的候选对象字段 = MockCandidate 去掉控制字段；
 *     常见字段：blockId / quote / summary / bodyMarkdown / category / suggestedTriage / suggestedSeverity /
 *     confidence / evidence[] / suggestedEdit / authorNote；PROOF 另有 type / wrong / right / reason。
 *   - 任何任务都可用场景 `answers[<TASK>]` 整段覆盖，不受此表约束。
 */
export const MOCK_TASK_SHAPES: Readonly<Record<string, readonly string[]>> = {
  VERIFIER: ['candidates'],
  COMPLETENESS: ['candidates'],
  CHANNEL: ['candidates'],
  PROOF: ['candidates', 'claim_suspect'],
  MERGE: ['candidates', 'chapterComment', 'rejected'],
  DEBATE: ['verdicts'],
  CHAPTER_CARD: ['chapterId', 'title', 'summary', 'keyClaims', 'structure', 'notes'],
  BOOK_CARD: ['title', 'genre', 'thesis', 'summary', 'structure', 'keyTerms'],
  LEDGER: ['terms', 'claims', 'crossRefs'],
  PARSE_REF: ['author', 'title', 'year', 'journal', 'pages', 'type', 'provenance'],
  LEARN: ['patch'],
  FORMAT_SPEC: ['rules'],
  PROBE: ['questions', 'confirmed_no_issue', 'reason', 'unknowns'],
}

export function emptyScenario(): MockScenario {
  return { schema: MOCK_SCENARIO_SCHEMA, candidates: [], claimSuspects: [], answers: {} }
}

/** 宽松归一化：接受完整场景对象 / 裸候选数组 / null。结构不可识别时抛错。 */
export function normalizeScenario(raw: unknown): MockScenario {
  if (raw === null || raw === undefined) return emptyScenario()
  if (Array.isArray(raw)) {
    return { schema: MOCK_SCENARIO_SCHEMA, candidates: raw.filter(isRecord) as MockCandidate[], claimSuspects: [], answers: {} }
  }
  if (!isRecord(raw)) throw new Error('mock-scenario: 场景必须是 JSON 对象或候选数组')
  const candidates = Array.isArray(raw.candidates) ? (raw.candidates.filter(isRecord) as MockCandidate[]) : []
  const claimSuspects = Array.isArray(raw.claimSuspects) ? (raw.claimSuspects.filter(isRecord) as MockCandidate[]) : []
  const out: MockScenario = {
    schema: typeof raw.schema === 'string' ? raw.schema : MOCK_SCENARIO_SCHEMA,
    candidates,
    claimSuspects,
    answers: isRecord(raw.answers) ? raw.answers : {},
  }
  if (isRecord(raw.meta)) out.meta = raw.meta
  return out
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}

/** 读场景文件；缺失 / JSON 损坏 → 返回内置空表（loaded=false，不抛错）。 */
export function loadScenarioFile(file: string): LoadScenarioResult {
  const p = file || ''
  if (!p || !existsSync(p)) return { scenario: emptyScenario(), loaded: false, path: p, reason: 'missing' }
  try {
    const raw: unknown = JSON.parse(readFileSync(p, 'utf8'))
    return { scenario: normalizeScenario(raw), loaded: true, path: p }
  } catch (e) {
    return { scenario: emptyScenario(), loaded: false, path: p, reason: `invalid: ${errText(e)}` }
  }
}

// ---------------------------------------------------------------- 选择

/** 选候选：quote 原样出现在 promptText 里 && 任务归属匹配。返回去掉控制字段的副本（保持场景顺序）。 */
export function selectCandidates(scenario: MockScenario, promptText: string, taskName?: string | null): MockCandidate[] {
  const out: MockCandidate[] = []
  const text = typeof promptText === 'string' ? promptText : ''
  const list = Array.isArray(scenario?.candidates) ? scenario.candidates : []
  for (const c of list) {
    if (!isRecord(c) || typeof c.quote !== 'string' || c.quote.length === 0) continue
    if (!text.includes(c.quote)) continue
    if (!candidateAppliesToTask(c as MockCandidate, taskName)) continue
    out.push(stripControlFields(c as MockCandidate))
  }
  return out
}

/** PROOF_BOOK 的 claim_suspect 候选：quote 出现在 prompt 里就返回。 */
export function selectClaimSuspects(scenario: MockScenario, promptText: string): MockCandidate[] {
  const out: MockCandidate[] = []
  const text = typeof promptText === 'string' ? promptText : ''
  const list = Array.isArray(scenario?.claimSuspects) ? scenario.claimSuspects : []
  for (const c of list) {
    if (!isRecord(c) || typeof c.quote !== 'string' || c.quote.length === 0) continue
    if (!text.includes(c.quote)) continue
    out.push(stripControlFields(c as MockCandidate))
  }
  return out
}

/** DEBATE：prompt 里出现 quote 的每个候选给一条裁决（candidate.debate 缺省 'upheld'）。 */
export function selectDebateVerdicts(scenario: MockScenario, promptText: string): MockDebateVerdict[] {
  const out: MockDebateVerdict[] = []
  const text = typeof promptText === 'string' ? promptText : ''
  const list = Array.isArray(scenario?.candidates) ? scenario.candidates : []
  for (const c of list) {
    if (!isRecord(c) || typeof c.quote !== 'string' || c.quote.length === 0) continue
    if (!text.includes(c.quote)) continue
    const v: MockDebateVerdict = {
      index: out.length,
      quote: c.quote,
      verdict: typeof c.debate === 'string' && c.debate ? c.debate : 'upheld',
      reason: typeof c.debateReason === 'string' ? c.debateReason : '',
    }
    if (typeof c.blockId === 'string') v.blockId = c.blockId
    out.push(v)
  }
  return out
}

// ---------------------------------------------------------------- 样例生成器

const SAMPLE_QUOTES: readonly string[] = [
  '本书做为一部学术专著，重视材料与论证的结合。',
  '研究表明,这一方法在多数情形下有效。',
  '该结论仍有待进一步检验。',
  '作者指出，语言是思想的直接现实。',
]

const SAMPLE_TEMPLATES: readonly Omit<MockCandidate, 'quote'>[] = [
  {
    task: 'VERIFIER',
    blockId: 'ch01.b002',
    summary: '“做为”应为“作为”',
    bodyMarkdown: '原文“做为”是“作为”的常见误写，建议改为“作为”。',
    category: 'typo',
    suggestedTriage: 'suspected',
    suggestedSeverity: 'MINOR',
    confidence: 0.82,
    evidence: [{ claim: '“做为”为误写', support: '原文写作“做为”，规范写法为“作为”' }],
    suggestedEdit: { kind: 'replace', text: '作为' },
    authorNote: '此处词语疑似别字，建议改为“作为”。',
  },
  {
    task: 'VERIFIER',
    blockId: 'ch01.b004',
    summary: '中文句内用了半角逗号',
    bodyMarkdown: '中文句内逗号应使用全角“，”。',
    category: 'punctuation',
    suggestedTriage: 'hint',
    suggestedSeverity: 'SUGGESTION',
    confidence: 0.66,
    evidence: [{ claim: '中文句内标点应为全角', support: '原文此处为半角逗号“,”' }],
    suggestedEdit: { kind: 'replace', text: '，' },
    authorNote: '此处标点建议改为中文全角逗号。',
  },
  {
    task: 'VERIFIER',
    blockId: 'ch02.b001',
    summary: '论断缺少直接证据支撑',
    bodyMarkdown: '该论断给出了结论，但未给出可复核的证据或出处。',
    category: 'evidence',
    suggestedTriage: 'suspected',
    suggestedSeverity: 'MAJOR',
    confidence: 0.58,
    evidence: [],
    authorNote: '该论断建议补充依据或出处。',
  },
  {
    task: 'VERIFIER',
    blockId: 'ch03.b006',
    summary: '引文未给出出处',
    bodyMarkdown: '此处直接引用他人观点，但未标注来源。',
    category: 'citation',
    suggestedTriage: 'suspected',
    suggestedSeverity: 'MINOR',
    confidence: 0.61,
    evidence: [],
    authorNote: '此处引用建议补充出处。',
  },
]

const SAMPLE_PROOF_TEMPLATE: Omit<MockCandidate, 'quote'> = {
  task: 'PROOF',
  type: 'collocation',
  blockId: 'ch01.b002',
  wrong: '做为',
  right: '作为',
  reason: '“做为”与“作为”搭配混淆',
  confidence: 0.74,
}

/** 样例场景生成器：quotes 省略时用内置 4 句样例；确定性（无时间戳、无随机）。 */
export function sampleScenario(opts: SampleScenarioOptions = {}): MockScenario {
  const src = Array.isArray(opts.quotes) && opts.quotes.length > 0 ? opts.quotes : [...SAMPLE_QUOTES]
  const quotes = src.filter((q): q is string => typeof q === 'string' && q.length > 0)
  const candidates: MockCandidate[] = quotes.map((quote, i) => ({ ...SAMPLE_TEMPLATES[i % SAMPLE_TEMPLATES.length], quote }))
  if (quotes.length > 0) candidates.push({ ...SAMPLE_PROOF_TEMPLATE, quote: quotes[0] })
  const claimSuspects: MockCandidate[] = []
  if (opts.includeClaimSuspect !== false && quotes.length > 0) {
    claimSuspects.push({
      quote: quotes[quotes.length - 1],
      person: '张三',
      position: '某大学文学院教授',
      asOfQuote: quotes[quotes.length - 1],
      confidence: 0.6,
    })
  }
  return {
    schema: MOCK_SCENARIO_SCHEMA,
    meta: { ...(opts.meta ?? {}), generatedBy: 'tools/mock-scenario.ts', sample: true },
    candidates,
    claimSuspects,
    answers: opts.answers ?? {},
  }
}

/** 写样例场景到文件（确定性 JSON：2 空格缩进 + 末尾换行）。 */
export function writeSampleScenario(file: string, opts: SampleScenarioOptions = {}): MockScenario {
  const scenario = sampleScenario(opts)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify(scenario, null, 2) + '\n', 'utf8')
  return scenario
}

/** 从样书纯文本里挑可用作 quote 的句子（去重、按出现顺序、长度 8–60）。 */
export function quotesFromText(text: string, max = 6): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const s = line.trim()
    if (s.length < 8 || s.length > 60) continue
    if (seen.has(s)) continue
    seen.add(s)
    out.push(s)
    if (out.length >= max) break
  }
  return out
}

// ---------------------------------------------------------------- CLI

const USAGE = [
  '用法: node tools/mock-scenario.ts [--out <file>] [--text <样书文本>] [--max <n>]',
  '',
  '  生成 mock-dsapi 的样例场景 JSON（bookreview/mock-scenario/1）。',
  '  --out <file>   写入文件（缺省只打印到 stdout）',
  '  --text <file>  从该纯文本里挑 quote（缺省用内置样例句）',
  '  --max <n>      --text 最多挑几句（默认 6）',
  '  --help         显示帮助',
].join('\n')

export function runScenarioCli(argv: string[]): number {
  let outFile = ''
  let textFile = ''
  let max = 6
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--help' || a === '-h') {
      process.stdout.write(USAGE + '\n')
      return 0
    } else if (a === '--out') {
      outFile = argv[++i] ?? ''
    } else if (a.startsWith('--out=')) {
      outFile = a.slice('--out='.length)
    } else if (a === '--text') {
      textFile = argv[++i] ?? ''
    } else if (a.startsWith('--text=')) {
      textFile = a.slice('--text='.length)
    } else if (a === '--max') {
      max = Number.parseInt(argv[++i] ?? '6', 10) || 6
    } else if (a.startsWith('--max=')) {
      max = Number.parseInt(a.slice('--max='.length), 10) || 6
    } else {
      process.stderr.write(`mock-scenario: 未知参数 ${a}\n${USAGE}\n`)
      return 2
    }
  }
  const quotes = textFile && existsSync(textFile) ? quotesFromText(readFileSync(textFile, 'utf8'), max) : undefined
  const scenario = sampleScenario({ quotes })
  const text = JSON.stringify(scenario, null, 2) + '\n'
  if (outFile) {
    mkdirSync(dirname(resolve(outFile)), { recursive: true })
    writeFileSync(resolve(outFile), text, 'utf8')
    process.stdout.write(`${resolve(outFile)}\n`)
  } else {
    process.stdout.write(text)
  }
  return 0
}


function isMainModule(): boolean {
  return isEntryModule(import.meta.url)
}

if (isMainModule()) {
  const code = runScenarioCli(process.argv.slice(2))
  if (code !== 0) process.exitCode = code
}
