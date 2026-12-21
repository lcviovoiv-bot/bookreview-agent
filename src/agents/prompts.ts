/**
 * agents/prompts.ts —— 提示词模板渲染器（B3-01；CONTRACTS §6 / D-003）。
 *
 * 协议（D-003）：每条提示词的**首行**固定 `TASK: <NAME>`（mock-dsapi 按它分派），全文要求「只输出 JSON」。
 * 模板真源是 `src/agents/prompts/*.md` 与 `src/agents/prompts/channels/c1.md..c9.md`；
 * 本模块只负责：定位文件 → 校验 TASK 首行 → 把 `{{变量}}` 单趟替换 → 缺失变量抛 BrError('PROMPT_VAR_MISSING')。
 *
 * 任务键（PromptTask）：
 *   - 11 个命名任务：verifier / debate / completeness / proof / parse-ref / learn / format-spec /
 *     chapter-card / book-card / ledger / merge（也是模板文件名去掉 `.md`）；
 *   - 9 个全书通道：'C1'..'C9' → channels/c1.md..c9.md，并**强制注入** `{{channel}}` = 'C1'..'C9'；
 *   - 兼容别名：上述任务的 TASK 大写名（'VERIFIER' / 'CHAPTER_CARD' / …）；
 *   - 其余 → BrError('PROMPT_TASK_UNKNOWN')。
 *
 * 变量语义：`{{name}}`（name 为 [A-Za-z_][A-Za-z0-9_]*）。值可为 string | number（number 转字符串）；
 * `undefined` 与「没给」等价 → 缺失。传入但模板没用到的变量被忽略（调用方可以传一个共享上下文包）。
 * 替换是**单趟**的：值里若含 `{{x}}` 字样不会再被解析。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 内置模块。
 */
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

import { BrError, errMsg } from '../util/errors.ts'

// ---------------------------------------------------------------- 任务表

/** 命名任务模板（键、文件、首行 TASK 名）。顺序即 listPromptTasks() 的顺序。 */
const NAMED_TEMPLATES: readonly { key: string; file: string; task: string }[] = [
  { key: 'verifier', file: 'verifier.md', task: 'VERIFIER' },
  { key: 'debate', file: 'debate.md', task: 'DEBATE' },
  { key: 'completeness', file: 'completeness.md', task: 'COMPLETENESS' },
  { key: 'proof', file: 'proof.md', task: 'PROOF' },
  { key: 'parse-ref', file: 'parse-ref.md', task: 'PARSE_REF' },
  { key: 'learn', file: 'learn.md', task: 'LEARN' },
  { key: 'format-spec', file: 'format-spec.md', task: 'FORMAT_SPEC' },
  { key: 'chapter-card', file: 'chapter-card.md', task: 'CHAPTER_CARD' },
  { key: 'book-card', file: 'book-card.md', task: 'BOOK_CARD' },
  { key: 'ledger', file: 'ledger.md', task: 'LEDGER' },
  { key: 'merge', file: 'merge.md', task: 'MERGE' },
]

/** 全书 9 通道（C1..C9）的模板键；第一行都是 `TASK: CHANNEL`。 */
export const CHANNEL_TASKS = ['C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7', 'C8', 'C9'] as const
export type ChannelTask = (typeof CHANNEL_TASKS)[number]

/** 通道编号 → 中文名（与方案 §6 S6「C1 结构 … C9 图表数据」一致）。 */
export const CHANNEL_NAMES: Readonly<Record<ChannelTask, string>> = {
  C1: '结构',
  C2: '跨章一致',
  C3: '论证链',
  C4: '概念',
  C5: '引文',
  C6: '事实',
  C7: '证据',
  C8: '作者问题',
  C9: '图表数据',
}

/** 全部可渲染的任务键（listPromptTasks() 的返回值）。 */
export const PROMPT_TASKS: readonly string[] = [
  ...NAMED_TEMPLATES.map((t) => t.key),
  ...CHANNEL_TASKS,
]

/** 默认的任务键联合（11 个命名任务 + C1..C9）。 */
export type PromptTask =
  | 'verifier' | 'debate' | 'completeness' | 'proof' | 'parse-ref' | 'learn' | 'format-spec'
  | 'chapter-card' | 'book-card' | 'ledger' | 'merge'
  | ChannelTask

/** 兼容别名：模板第一行 TASK 的大写名（如 'VERIFIER' / 'CHAPTER_CARD'）。 */
export type PromptTaskAlias =
  | 'VERIFIER' | 'DEBATE' | 'COMPLETENESS' | 'PROOF' | 'PARSE_REF' | 'LEARN' | 'FORMAT_SPEC'
  | 'CHAPTER_CARD' | 'BOOK_CARD' | 'LEDGER' | 'MERGE'

/** v2.0 四路正交透镜模板（不进 PROMPT_TASKS，保持 20 个规范任务契约）。 */
export const VERIFIER_LENS_TASKS = ['verifier-lens1', 'verifier-lens2', 'verifier-lens3', 'verifier-lens4'] as const
export type VerifierLensTask = (typeof VERIFIER_LENS_TASKS)[number]

// ---------------------------------------------------------------- 任务键解析

interface PromptSpec {
  /** 规范键（= listPromptTasks() 里的值） */
  key: string
  /** 相对 src/agents/prompts/ 的文件路径 */
  file: string
  /** 首行 TASK 名（必须等于模板首行） */
  task: string
  /** 通道任务的编号（'C1'..'C9'），非通道任务为 undefined */
  channel?: ChannelTask
}

function specOfNamed(t: (typeof NAMED_TEMPLATES)[number]): PromptSpec {
  return { key: t.key, file: t.file, task: t.task }
}

function specOfChannel(token: ChannelTask): PromptSpec {
  const n = token.slice(1)
  return { key: token, file: `channels/c${n}.md`, task: 'CHANNEL', channel: token }
}

/** 任务键 → PromptSpec（接受规范键、TASK 大写别名、channel 变体）。未知 → BrError('PROMPT_TASK_UNKNOWN')。 */
export function resolvePromptTask(task: string): PromptSpec {
  const raw = typeof task === 'string' ? task.trim() : ''
  if (raw.length === 0) throw new BrError('PROMPT_TASK_UNKNOWN', 'prompt task is empty')
  const lower = raw.toLowerCase()
  for (const t of NAMED_TEMPLATES) {
    if (lower === t.key || raw.toUpperCase() === t.task) return specOfNamed(t)
  }
  // 通道：'C1'..'C9'（大小写不敏感）/ 'channel_c3' / 'CHANNEL_C3' / 'c3'
  const m = /^(?:channel[_-]?)?c([1-9])$/i.exec(raw)
  if (m) return specOfChannel(`C${m[1]}` as ChannelTask)
  // v2.0 透镜模板：走单独注册表，不进 PROMPT_TASKS
  if ((VERIFIER_LENS_TASKS as readonly string[]).includes(lower)) {
    return { key: lower, file: `lenses/${lower}.md`, task: 'VERIFIER' }
  }
  throw new BrError('PROMPT_TASK_UNKNOWN', `unknown prompt task: ${JSON.stringify(raw)}`)
}

// ---------------------------------------------------------------- 模板加载与缓存

interface LoadedTemplate {
  /** 模板全文（已归一化换行、去 BOM、去前置空行；首行是 `TASK: <NAME>`） */
  body: string
  /** 模板里声明的 TASK 名 */
  declaredTask: string
}

const cache = new Map<string, LoadedTemplate>()

/** 清空模板缓存（测试 / 热改模板用）。 */
export function clearPromptCache(): void {
  cache.clear()
}

/** 模板文件的绝对路径（未知任务抛 BrError('PROMPT_TASK_UNKNOWN')）。 */
export function templatePath(task: string): string {
  const spec = resolvePromptTask(task)
  return fileURLToPath(new URL(`./prompts/${spec.file}`, import.meta.url))
}

function loadTemplate(spec: PromptSpec): LoadedTemplate {
  const hit = cache.get(spec.key)
  if (hit) return hit
  const path = templatePath(spec.key)
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (e) {
    throw new BrError('PROMPT_TEMPLATE_MISSING', `prompt template not readable: ${path} (${errMsg(e)})`)
  }
  // 去 BOM、统一换行、去掉前置空行（模板正文第一行必须是 TASK 行）
  let body = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  body = body.replace(/^(?:[ \t]*\n)+/, '')
  const firstLine = body.split('\n', 1)[0] ?? ''
  const m = /^[ \t]*TASK[ \t]*:[ \t]*([A-Za-z0-9_]+)[ \t]*$/.exec(firstLine)
  if (!m) {
    throw new BrError('PROMPT_TEMPLATE_INVALID', `prompt template ${path} must start with a "TASK: <NAME>" line (got: ${JSON.stringify(firstLine.slice(0, 60))})`)
  }
  const declaredTask = m[1]!
  if (declaredTask !== spec.task) {
    throw new BrError('PROMPT_TEMPLATE_INVALID', `prompt template ${path} declares TASK: ${declaredTask}, expected TASK: ${spec.task}`)
  }
  const loaded: LoadedTemplate = { body, declaredTask }
  cache.set(spec.key, loaded)
  return loaded
}

// ---------------------------------------------------------------- 变量

const VAR_RE = /\{\{[ \t]*([A-Za-z_][A-Za-z0-9_]*)[ \t]*\}\}/g

/** 模板里用到的变量名（按出现顺序去重）。 */
export function promptVariables(task: string): string[] {
  const spec = resolvePromptTask(task)
  const tpl = loadTemplate(spec)
  const names: string[] = []
  const seen = new Set<string>()
  for (const m of tpl.body.matchAll(VAR_RE)) {
    const name = m[1]!
    if (!seen.has(name)) {
      seen.add(name)
      names.push(name)
    }
  }
  return names
}

/** 模板声明的 TASK 名（'VERIFIER' / 'CHAPTER_CARD' / 'CHANNEL' …）。 */
export function promptTaskName(task: string): string {
  return resolvePromptTask(task).task
}

function varString(v: string | number): string {
  return typeof v === 'number' ? String(v) : v
}

/**
 * 渲染提示词：读模板 → 校验首行 TASK → 单趟替换 {{var}} → 缺失变量抛 BrError('PROMPT_VAR_MISSING')。
 *
 * - 返回文本的第一行恒为 `TASK: <NAME>`（模板首行；对通道任务追加注入 `{{channel}}` = 'C1'..'C9'）。
 * - 值 `undefined` 视为缺失；number 转字符串；字符串里的 `{{x}}` 不会再被解析。
 *
 * v2.0 Prefix-First：三段式拆分的入口是 `renderPromptSegments()`；本函数保持整串返回值不变，
 * 以兼容 D-003「首行 TASK 分派」与全部既有调用点。
 */
export function renderPrompt(task: PromptTask | PromptTaskAlias, vars: Record<string, string | number | undefined> = {}): string {
  const spec = resolvePromptTask(String(task))
  const tpl = loadTemplate(spec)
  const eff: Record<string, string | number | undefined> = { ...(vars ?? {}) }
  if (spec.channel) eff.channel = spec.channel

  const missing: string[] = []
  const rendered = tpl.body.replace(VAR_RE, (whole, name: string) => {
    const v = eff[name]
    if (v === undefined || v === null) {
      if (!missing.includes(name)) missing.push(name)
      return whole
    }
    return varString(v)
  })
  if (missing.length > 0) {
    throw new BrError('PROMPT_VAR_MISSING', `prompt ${spec.key}: missing variable(s): ${missing.join(', ')}`)
  }

  return splitPromptSegments(rendered).full
}

/** Prefix-First 三段式消息（v2.0 §3.2）：稳定前缀 / 稳定上下文 / 本窗动态问题。 */
export interface PromptSegments {
  /** messages[0]（system）：TASK 契约行 + 角色/输出协议；跨窗口逐字节稳定。 */
  system: string
  /** messages[1]（user）：书稿稳定上下文（{{context}} 等大段内容）；同窗各路调用逐字节一致。 */
  shared: string
  /** messages[2]（user）：本窗动态问题/路号（pass/候选池等短指令）。 */
  task: string
  /** 三段拼接的等价整串（= renderPrompt 的返回值；首行 TASK 不变）。 */
  full: string
}

/**
 * 把渲染结果拆成 Prefix-First 三段。
 *
 * 拆法对模板结构的最小假设：模板首行 `TASK:` + 角色说明属固定前缀；`## 上下文` 到下一个 `## `
 * 标题之间属稳定上下文；其余段落（含输出规则/schema）归前缀，以保证跨窗口稳定。
 * 没有 `## 上下文` 段的模板把整篇归入 system，shared 为空。
 */
export function renderPromptSegments(task: PromptTask | PromptTaskAlias, vars: Record<string, string | number | undefined> = {}): PromptSegments {
  const spec = resolvePromptTask(String(task))
  const tpl = loadTemplate(spec)
  const eff: Record<string, string | number | undefined> = { ...(vars ?? {}) }
  if (spec.channel) eff.channel = spec.channel

  const missing: string[] = []
  const rendered = tpl.body.replace(VAR_RE, (whole, name: string) => {
    const v = eff[name]
    if (v === undefined || v === null) {
      if (!missing.includes(name)) missing.push(name)
      return whole
    }
    return varString(v)
  })
  if (missing.length > 0) {
    throw new BrError('PROMPT_VAR_MISSING', `prompt ${spec.key}: missing variable(s): ${missing.join(', ')}`)
  }

  return splitPromptSegments(rendered)
}

/** 纯函数：整串提示词 → 三段；首行 TASK 始终落在 system 段（mock-dsapi 逐段扫描仍认）。 */
export function splitPromptSegments(full: string): PromptSegments {
  const body = String(full ?? '').replace(/\r\n?/g, '\n')
  const lines = body.split('\n')
  const first = lines[0] ?? ''
  if (!/^TASK:/.test(first)) return { system: body, shared: '', task: '', full }
  let contextStart = -1
  let contextEnd = lines.length
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!
    if (contextStart < 0 && /^##\s*上下文\s*$/.test(line)) { contextStart = i + 1; continue }
    if (contextStart >= 0 && contextEnd === lines.length && /^##\s+/.test(line)) { contextEnd = i; break }
  }
  if (contextStart < 0) return { system: body, shared: '', task: '', full }
  // 模板里 `## 上下文` 后可能紧跟 `## 任务` 等固定小节；跳过它们之间的空行/固定标题，
  // 真正的稳定上下文从第一个非空且非 `## ` 标题的行开始，直到下一个非空 `## ` 标题结束。
  while (contextStart < lines.length && (lines[contextStart]!.trim() === '' || /^##\s+/.test(lines[contextStart]!))) contextStart++
  contextEnd = lines.length
  for (let i = contextStart; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i]!)) { contextEnd = i; break }
  }
  const system = [...lines.slice(0, contextStart), ...lines.slice(contextEnd)].join('\n')
  const shared = lines.slice(contextStart, contextEnd).join('\n')
  return { system, shared, task: '', full }
}

/** 全部可渲染的任务键（11 个命名任务 + C1..C9）。 */
export function listPromptTasks(): string[] {
  return [...PROMPT_TASKS]
}

/** 渲染后首行 `TASK: <NAME>` 的名称（不读模板；由任务键推出）。 */
export function taskNameFor(task: string): string {
  return resolvePromptTask(task).task
}
