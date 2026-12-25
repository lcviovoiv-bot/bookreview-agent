/**
 * src/store/learned.ts —— 编辑部自我进化经验库（持久化本机 state/learned/，跨书稿自动生效）。
 *
 * 解决场景：系统漏检的问题经编辑在工作台补充或上传定稿反学确认后，持久化到本机 state/learned/：
 *   1. 词对替换规则（learned-lexicon.jsonl）：wrong → right + reason + severity，
 *      后续所有新书稿在 S3 机械层 100% 确定性零漏检命中（毫秒级，0 LLM 消耗）；
 *   2. 语义/体例经验（learned-guidelines.jsonl）：title + instruction + example，
 *      后续所有新书稿自动注入 S4/S6 审校提示词，让大模型重点查同类逻辑/事实/体例问题。
 *
 * 硬约束：
 *   - 绝不修改已签名的权威知识包（.bpkg），独立存放在 .gitignore 保护的 state/learned/；
 *   - 防毒样本门禁（炸弹#8）：严禁 wrong === right 或空错词入库；
 *   - 零第三方依赖，仅 node:* 内置模块，可擦除 TS 语法。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import type { Severity } from '../contracts.ts'
import { BrError } from '../util/errors.ts'
import { nowIso } from '../util/date.ts'

/**
 * 经验库目录 —— **锚定在仓库根（按本模块所在位置）**，不是按 cwd 的 `resolve('state','learned')`。
 *
 * 为什么：`resolve('state','learned')` 在模块加载时按 process.cwd() 求值 → 从别的 cwd 跑 CLI/viewer
 * 会读到 `<cwd>/state/learned`（读不到仓库里已有的词库，「教过的词」换目录就丢或重复；rev-cli #2 实测）。
 * 可用 `BOOKREVIEW_LEARNED_DIR` 环境变量覆盖（测试 / 隔离用）。
 */
const _MODULE_DIR = dirname(fileURLToPath(import.meta.url))          // <repo>/src/store
const _REPO_ROOT = dirname(dirname(_MODULE_DIR))                    // <repo>
export const DEFAULT_LEARNED_DIR =
  typeof process.env.BOOKREVIEW_LEARNED_DIR === 'string' && process.env.BOOKREVIEW_LEARNED_DIR.trim() !== ''
    ? resolve(process.env.BOOKREVIEW_LEARNED_DIR)
    : join(_REPO_ROOT, 'state', 'learned')
const LEXICON_FILE = 'learned-lexicon.jsonl'
const GUIDELINES_FILE = 'learned-guidelines.jsonl'
const CONFIG_FILE = 'config.json'

export type LearnedSource = 'manual' | 'auto-edit' | 'auto-adopt' | 'auto-diff'

export interface LearnedConfig {
  /** 是否开启全自动无感学习（默认 true）：编辑改稿/采纳AI修正/上传定稿时自动沉淀规则。 */
  autoLearn: boolean
}

export interface LearnedLexiconRule {
  id: string
  kind: 'lexicon'
  wrong: string
  right: string
  reason: string
  severity: Severity
  createdAt: string
  sourceBook?: string
  source?: LearnedSource
}

export interface LearnedGuidelineRule {
  id: string
  kind: 'guideline'
  title: string
  instruction: string
  example?: string
  createdAt: string
  sourceBook?: string
}

export interface LearnedStore {
  lexicon: LearnedLexiconRule[]
  guidelines: LearnedGuidelineRule[]
}

export interface AddLexiconInput {
  kind: 'lexicon'
  wrong: string
  right: string
  reason?: string
  severity?: Severity
  sourceBook?: string
  source?: LearnedSource
}

export interface AddGuidelineInput {
  kind: 'guideline'
  title: string
  instruction: string
  example?: string
  sourceBook?: string
}

export type AddLearnedInput = AddLexiconInput | AddGuidelineInput

function readJsonlSafe<T>(filePath: string): T[] {
  if (!existsSync(filePath)) return []
  const out: T[] = []
  try {
    const text = readFileSync(filePath, 'utf8')
    for (const line of text.split('\n')) {
      const t = line.trim()
      if (!t) continue
      try { out.push(JSON.parse(t) as T) } catch { /* skip malformed line */ }
    }
  } catch {
    return []
  }
  return out
}

function writeJsonlAtomic<T>(filePath: string, rows: readonly T[]): void {
  mkdirSync(resolve(filePath, '..'), { recursive: true })
  const content = rows.map((r) => JSON.stringify(r)).join('\n') + (rows.length > 0 ? '\n' : '')
  writeFileSync(filePath, content, 'utf8')
}

function makeId(prefix: string, seed: string): string {
  const h = createHash('sha256').update(seed).digest('hex').slice(0, 10)
  return `${prefix}-${h}`
}

/** 读取自动学习开关配置（缺省默认开启 autoLearn: true）。 */
export function loadLearnedConfig(stateDir = DEFAULT_LEARNED_DIR): LearnedConfig {
  const filePath = join(resolve(stateDir), CONFIG_FILE)
  if (!existsSync(filePath)) return { autoLearn: true }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<LearnedConfig>
    return { autoLearn: raw.autoLearn !== false }
  } catch {
    return { autoLearn: true }
  }
}

/** 持久化自动学习开关配置。 */
export function saveLearnedConfig(cfg: LearnedConfig, stateDir = DEFAULT_LEARNED_DIR): LearnedConfig {
  const dir = resolve(stateDir)
  mkdirSync(dir, { recursive: true })
  const normalized: LearnedConfig = { autoLearn: cfg.autoLearn !== false }
  writeFileSync(join(dir, CONFIG_FILE), JSON.stringify(normalized, null, 2) + '\n', 'utf8')
  return normalized
}

/** 读取本机全部自进化规则（目录不存在时返回空数组，不抛错）。 */
export function loadLearnedRules(stateDir = DEFAULT_LEARNED_DIR): LearnedStore {
  const dir = resolve(stateDir)
  return {
    lexicon: readJsonlSafe<LearnedLexiconRule>(join(dir, LEXICON_FILE)),
    guidelines: readJsonlSafe<LearnedGuidelineRule>(join(dir, GUIDELINES_FILE)),
  }
}

/** 新增一条自进化规则（词对规则或语义/体例经验），同键去重覆盖，立即落盘。 */
export function addLearnedRule(input: AddLearnedInput, stateDir = DEFAULT_LEARNED_DIR): LearnedLexiconRule | LearnedGuidelineRule {
  const dir = resolve(stateDir)
  const store = loadLearnedRules(dir)
  const createdAt = nowIso()

  if (input.kind === 'lexicon') {
    const wrong = String(input.wrong ?? '').trim()
    const right = String(input.right ?? '').trim()
    if (!wrong) throw new BrError('LEARN_INVALID', '错词/原文片段不能为空')
    if (wrong.length < 2) throw new BrError('LEARN_INVALID', '为防单字误伤全文，词对规则的错词至少需 2 个字符')
    if (wrong.length > 80) throw new BrError('LEARN_INVALID', '词对规则的错词长度不得超过 80 字（长段逻辑问题请选「语义/体例经验」）')
    if (!right) throw new BrError('LEARN_INVALID', '正确写法不能为空')
    if (wrong === right) throw new BrError('LEARN_POISON', '错词与正确写法完全相同，拒绝入库（防毒样本）')
    const sev: Severity = input.severity === 'MINOR' ? 'MINOR' : 'MAJOR'
    const reason = String(input.reason ?? '').trim() || `编辑部自进化词库：建议将「${wrong}」改为「${right}」`
    const id = makeId('lx', `${wrong}=>${right}`)
    const rule: LearnedLexiconRule = {
      id,
      kind: 'lexicon',
      wrong,
      right,
      reason,
      severity: sev,
      createdAt,
      source: input.source ?? 'manual',
      ...(input.sourceBook ? { sourceBook: String(input.sourceBook).trim() } : {}),
    }
    const next = store.lexicon.filter((r) => r.id !== id && r.wrong !== wrong)
    next.unshift(rule)
    writeJsonlAtomic(join(dir, LEXICON_FILE), next)
    return rule
  }

  const title = String(input.title ?? '').trim()
  const instruction = String(input.instruction ?? '').trim()
  if (!title) throw new BrError('LEARN_INVALID', '经验标题不能为空')
  if (!instruction) throw new BrError('LEARN_INVALID', '审查规则说明不能为空')
  if (instruction.length > 500) throw new BrError('LEARN_INVALID', '单条经验说明不得超过 500 字')
  const id = makeId('gl', `${title}::${instruction}`)
  const rule: LearnedGuidelineRule = {
    id,
    kind: 'guideline',
    title,
    instruction,
    ...(input.example && String(input.example).trim() ? { example: String(input.example).trim() } : {}),
    createdAt,
    ...(input.sourceBook ? { sourceBook: String(input.sourceBook).trim() } : {}),
  }
  const next = store.guidelines.filter((r) => r.id !== id)
  next.unshift(rule)
  writeJsonlAtomic(join(dir, GUIDELINES_FILE), next)
  return rule
}

/** 按 id 删除一条自进化规则（返回是否命中删除）。 */
export function deleteLearnedRule(id: string, stateDir = DEFAULT_LEARNED_DIR): boolean {
  const dir = resolve(stateDir)
  const target = String(id ?? '').trim()
  if (!target) return false
  const store = loadLearnedRules(dir)
  const nextLex = store.lexicon.filter((r) => r.id !== target)
  if (nextLex.length !== store.lexicon.length) {
    writeJsonlAtomic(join(dir, LEXICON_FILE), nextLex)
    return true
  }
  const nextGl = store.guidelines.filter((r) => r.id !== target)
  if (nextGl.length !== store.guidelines.length) {
    writeJsonlAtomic(join(dir, GUIDELINES_FILE), nextGl)
    return true
  }
  return false
}

/** 把全部语义/体例自进化经验格式化为可注入 S4/S6 提示词的段落（无经验时返回空串）。 */
export function formatLearnedGuidelinesPrompt(guidelines: readonly LearnedGuidelineRule[]): string {
  if (!guidelines.length) return ''
  const lines = ['## 编辑部自进化审查经验（历史漏检沉淀，须重点核查）']
  guidelines.slice(0, 30).forEach((g, i) => {
    lines.push(`${i + 1}. 【${g.title}】${g.instruction}${g.example ? `（例：${g.example}）` : ''}`)
  })
  return lines.join('\n')
}

const PURE_NON_WORD_RE = /^[\s\d.,;:!?()[\]{}<>'"`~@#$%^&*+=|\\/\-—–…，。；：！？（）【】《》“”‘’、·]+$/

/**
 * 自动学习的**防污染护栏**（rev-cli #3）：`extractMinimalEditPair` 只按长度差判，会把普通改稿
 * （「这个问题很严重→这个问题很关键」/「他不…」）当「错词」学进全局库 → 之后所有书稿凡出现该词
 * 就报 MAJOR。自动学习是「无人工确认静默入库」，必须更保守：
 *  - the wrong 含 **高频虚词/功能词**（的/了/是/不/这/那/很/更/太…）→ 不像 typo 词对，拒绝；
 *  - the wrong 是 **常见词**（在「常见词表」里）→ 拒绝；
 *  - 两边长度差 > 2 → 不像错别字 → 拒绝（自动通道专用，比手填的宽松阈值更严）。
 */
const AUTO_LEARN_STOPWORDS = ['的', '了', '是', '不', '在', '有', '和', '与', '就', '这', '那', '也', '都', '很', '更', '太', '被', '把', '为', '他', '她', '它', '我', '你', '们', '着', '过', '吗', '呢', '吧', '啊']
/** 用来挡「常见短语改稿」（不是 typo）。命中任一即认为不是错别字对。 */
const AUTO_LEARN_COMMON_PHRASES = new Set(['这个问题', '这个问题很', '他说', '我们', '可以', '已经', '因为', '所以', '但是', '如果', '然后', '时候', '地方', '东西', '事情', '问题', '方法', '方面', '工作', '情况', '研究'])

function looksLikeAutoLearnableTypo(wrong: string, right: string): boolean {
  const w = wrong.trim()
  const r = right.trim()
  if (w.length < 2 || r.length < 1) return false
  if (w === r) return false
  if (Math.abs(w.length - r.length) > 2) return false               // 自动通道：长度差只接受 ≤2
  // 只看「差异字符」是否虚词（不是看全串）：否则「按步就班」「他做为编辑」都被误拒
  let pre = 0
  while (pre < w.length && pre < r.length && w[pre] === r[pre]) pre++
  let suf = 0
  while (suf < w.length - pre && suf < r.length - pre && w[w.length - 1 - suf] === r[r.length - 1 - suf]) suf++
  const dw = w.slice(pre, w.length - suf)
  const dr = r.slice(pre, r.length - suf)
  if (dw === '' || dr === '') return false
  if (dw === dr) return false
  // 差异片段含虚词 → 不像 typo（是被重写的句子片段）
  for (const sw of AUTO_LEARN_STOPWORDS) if (dw.includes(sw)) return false
  // 常见短语开头（整词） → 拒绝
  for (const ph of AUTO_LEARN_COMMON_PHRASES) if (w === ph || w.startsWith(ph)) return false
  // 数字改数字（含「2019年3月」这种）/ 单字重复 → 自动通道拒绝（会误伤全书年份、批号等）
  if (/^[0-9]+$/.test(w) || /^(.)\1+$/.test(w)) return false
  if (/[0-9]/.test(dw) && /[0-9]/.test(dr)) return false
  return true
}

/**
 * 从一次编辑前后文本（before → after）中裁剪公共前后缀，抽出最小改动词对。
 * 若裁剪后只剩 1 字（例如把「按步就班」改成「按部就班」，差异仅「步→部」），
 * 尝试向左右各扩回 1 个汉字/字母形成 2–4 字上下文词组，避免单字误伤全文。
 */
export function extractMinimalEditPair(before: string, after: string): { wrong: string; right: string } | null {
  const a = String(before ?? '').trim()
  const b = String(after ?? '').trim()
  if (!a || !b || a === b) return null
  if (a.includes('\n') || b.includes('\n')) return null

  const aChars = Array.from(a)
  const bChars = Array.from(b)
  const isWordCh = (ch: string | undefined): boolean =>
    Boolean(ch && /[\u4e00-\u9fffA-Za-z0-9]/.test(ch))
  // 若本身已是 2–8 字的纯词/成语（如「按步就班 → 按部就班」），直接保留整词避免截短误伤（如误伤「按步骤」）
  if (aChars.length >= 2 && aChars.length <= 8 && bChars.length >= 1 && bChars.length <= 8 && aChars.every((ch) => isWordCh(ch))) {
    if (PURE_NON_WORD_RE.test(a) || Math.abs(aChars.length - bChars.length) > 6) return null
    return { wrong: a, right: b }
  }

  let pre = 0
  while (pre < aChars.length && pre < bChars.length && aChars[pre] === bChars[pre]) pre++
  let suf = 0
  while (
    suf < aChars.length - pre &&
    suf < bChars.length - pre &&
    aChars[aChars.length - 1 - suf] === bChars[bChars.length - 1 - suf]
  ) suf++

  let sA = pre
  let eA = aChars.length - suf
  let sB = pre
  let eB = bChars.length - suf

  // 若差异仅 0–1 字，向两侧各扩展 1 个非空白非标点字符，构造成稳定词组
  while (eA - sA < 2 && (sA > 0 || eA < aChars.length)) {
    const canL = sA > 0 && sB > 0 && isWordCh(aChars[sA - 1]) && aChars[sA - 1] === bChars[sB - 1]
    const canR = eA < aChars.length && eB < bChars.length && isWordCh(aChars[eA]) && aChars[eA] === bChars[eB]
    if (!canL && !canR) break
    if (canL) { sA--; sB-- }
    if (eA - sA < 2 && canR) { eA++; eB++ }
  }

  const wrong = aChars.slice(sA, eA).join('').trim()
  const right = bChars.slice(sB, eB).join('').trim()
  if (wrong.length < 2 || wrong.length > 20) return null
  if (right.length < 1 || right.length > 20) return null
  if (wrong === right) return null
  if (PURE_NON_WORD_RE.test(wrong)) return null
  // 防止整句大幅改写污染词库：新旧长度差过大时跳过
  if (Math.abs(wrong.length - right.length) > 6) return null
  return { wrong, right }
}

export interface AutoLearnOptions {
  source: Exclude<LearnedSource, 'manual'>
  reason?: string
  sourceBook?: string
  severity?: Severity
}

/**
 * 自动学习入口：仅当 autoLearn 开启且通过防污染护栏时静默写入 learned-lexicon.jsonl。
 * 若未满足条件或已存在完全相同的规则，返回 null（永不抛错，不阻塞编辑正常操作）。
 */
export function maybeAutoLearnPair(
  before: string,
  after: string,
  opts: AutoLearnOptions,
  stateDir = DEFAULT_LEARNED_DIR,
): LearnedLexiconRule | null {
  try {
    if (!loadLearnedConfig(stateDir).autoLearn) return null
    const pair = extractMinimalEditPair(before, after)
    if (!pair) return null
    if (!looksLikeAutoLearnableTypo(pair.wrong, pair.right)) return null   // 自动通道额外护栏（rev-cli #3）
    const existing = loadLearnedRules(stateDir).lexicon.find((r) => r.wrong === pair.wrong && r.right === pair.right)
    if (existing) return null
    const rule = addLearnedRule({
      kind: 'lexicon',
      wrong: pair.wrong,
      right: pair.right,
      reason: opts.reason ?? `自动学习（${opts.source === 'auto-edit' ? '编辑人工改稿' : opts.source === 'auto-adopt' ? 'AI 检出经编辑确认' : '定稿差异比对'}）：「${pair.wrong}」→「${pair.right}」`,
      severity: opts.severity ?? 'MAJOR',
      source: opts.source,
      sourceBook: opts.sourceBook,
    }, stateDir)
    return rule.kind === 'lexicon' ? rule : null
  } catch {
    return null
  }
}
