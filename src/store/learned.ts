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
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import type { Severity } from '../contracts.ts'
import { BrError } from '../util/errors.ts'
import { nowIso } from '../util/date.ts'

export const DEFAULT_LEARNED_DIR = resolve('state', 'learned')
const LEXICON_FILE = 'learned-lexicon.jsonl'
const GUIDELINES_FILE = 'learned-guidelines.jsonl'

export interface LearnedLexiconRule {
  id: string
  kind: 'lexicon'
  wrong: string
  right: string
  reason: string
  severity: Severity
  createdAt: string
  sourceBook?: string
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
