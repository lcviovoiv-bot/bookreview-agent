/**
 * agents/prompts.ts —— 提示词模板渲染器（B3-01；CONTRACTS §6 / D-003）。
 *
 * 协议（D-003）：每条提示词的**首行**固定 `TASK: <NAME>`（mock-dsapi 按它分派），全文要求「只输出 JSON」。
 * 模板真源是 `src/agents/prompts/*.md` 与 `src/agents/prompts/channels/c1.md..c9.md`；
 * 本模块只负责：定位文件 → 校验 TASK 首行 → 把 `{{变量}}` 单趟替换 → 缺失变量抛 BrError('PROMPT_VAR_MISSING')。
 *
 * 任务键（PromptTask）：
 *   - 12 个命名任务：verifier / debate / completeness / proof / parse-ref / learn / format-spec /
 *     chapter-card / book-card / ledger / merge / probe（也是模板文件名去掉 `.md`）；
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
  { key: 'probe', file: 'probe.md', task: 'PROBE' },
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

/** 默认的任务键联合（12 个命名任务 + C1..C9）。 */
export type PromptTask =
  | 'verifier' | 'debate' | 'completeness' | 'proof' | 'parse-ref' | 'learn' | 'format-spec'
  | 'chapter-card' | 'book-card' | 'ledger' | 'merge' | 'probe'
  | ChannelTask

/** 兼容别名：模板第一行 TASK 的大写名（如 'VERIFIER' / 'CHAPTER_CARD'）。 */
export type PromptTaskAlias =
  | 'VERIFIER' | 'DEBATE' | 'COMPLETENESS' | 'PROOF' | 'PARSE_REF' | 'LEARN' | 'FORMAT_SPEC'
  | 'CHAPTER_CARD' | 'BOOK_CARD' | 'LEDGER' | 'MERGE' | 'PROBE'

/** v2.0 四路正交透镜模板（不进 PROMPT_TASKS，保持 21 个规范任务契约）。 */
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
/** 行内是否含 {{变量}}（非全局副本：全局正则的 .test() 会改 lastIndex，逐行判断会漏行）。 */
const VAR_LINE_RE = /\{\{[ \t]*[A-Za-z_][A-Za-z0-9_]*[ \t]*\}\}/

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

/** 单趟替换（不解析值里的 {{x}}）；缺失变量名收集到 missing。 */
function substitute(body: string, eff: Record<string, string | number | undefined>, missing: string[]): string {
  return body.replace(VAR_RE, (whole, name: string) => {
    const v = eff[name]
    if (v === undefined || v === null) {
      if (!missing.includes(name)) missing.push(name)
      return whole
    }
    return varString(v)
  })
}

/**
 * 渲染提示词：读模板 → 校验首行 TASK → 单趟替换 {{var}} → 缺失变量抛 BrError('PROMPT_VAR_MISSING')。
 *
 * - 返回文本的第一行恒为 `TASK: <NAME>`（模板首行；对通道任务追加注入 `{{channel}}` = 'C1'..'C9'）。
 * - 值 `undefined` 视为缺失；number 转字符串；字符串里的 `{{x}}` 不会再被解析。
 *
 * v2.0 Prefix-First：本函数返回**整串**（= `renderPromptSegments(...).full`），以兼容 D-003
 * 「首行 TASK 分派」与全部既有调用点；三段式消息请用 `renderPromptSegments()`。
 */
export function renderPrompt(task: PromptTask | PromptTaskAlias, vars: Record<string, string | number | undefined> = {}): string {
  return renderPromptSegments(task, vars).full
}

/** Prefix-First 三段式消息（v2.0 §3.2）：稳定前缀 / 稳定上下文 / 本窗动态问题。 */
export interface PromptSegments {
  /**
   * messages[0]（system）：**全书静态总宪章**——与任务键 / 窗口 / 路号都无关的常量，
   * 所有调用逐字节相同。这是 KV-Cache / Prefix Cache 能命中的根。
   */
  system: string
  /**
   * messages[1]（user）：**跨调用逐字节一致**的那部分模板字节（KV-Cache 前缀的主体），两种模式：
   *   - context 模式：`## 上下文` / `## 全书材料` 小节正文 —— 同窗 7 次调用（4 路 VERIFIER +
   *     DEBATE + COMPLETENESS + PROOF）逐字节一致；9 条全书通道共用同一份 bookContext；
   *   - static 模式（无上述小节的模板：chapter-card / ledger / book-card / merge / parse-ref /
   *     learn / format-spec）：模板里不含 {{变量}} 的静态小节（`## 字段` / `## 输出规则` /
   *     `## 输出 schema` …）—— 同任务每次调用逐字节一致（同任务多样本也能命中）。
   */
  shared: string
  /**
   * messages[2]（user）：**本调用独有的动态段**——`TASK:` 契约行 + 任务专属角色说明
   * + 含 {{变量}} 的动态小节（本章正文 / 候选池 JSON / 路号 / 章号 / 方向 …）。
   * 每次调用都可能不同，故放在最后，不破坏前缀。
   * 注意：`TASK:` 首行落在本段首行仍满足 D-003（mock-dsapi 逐条消息按 `^TASK:` 行锚定扫描）。
   */
  task: string
  /** 三段拼接的等价整串（= renderPrompt 的返回值；首行 TASK 不变）。 */
  full: string
}

/**
 * 全书静态总宪章（v2.0 §3.2.1「messages[0] 放全书静态总宪章」）。
 *
 * **必须逐字节恒定**：不随任务键 / 窗口 / 路号 / 时间变化——它与随后的 shared 段一起构成
 * 同窗 7 次调用（4 VERIFIER + DEBATE + COMPLETENESS + PROOF）完全相同的缓存前缀。
 * 改这个字符串会让全量缓存失效，只能在版本升级时改。
 */
export const GLOBAL_CONSTITUTION = [
  '你是图书审读智能体 bookreview，面向出版社编辑离线运行。',
  '总则：',
  '- 你只产出**候选**，确定性终判由程序完成；不要自行下「已核实 / 伪造 / 不存在」类断言。',
  '- 涉政、重要讲话、法规、辞书类内容：没有逐字依据就只作候选待核，不下结论。',
  '- quote 必须逐字来自给定材料，禁止编造、改写、拼接或补字；无法逐字引用就不要报。',
  '- 只输出一个 JSON 对象（可带 ```json 围栏），围栏外不要任何解释文字。',
].join('\n')

/**
 * 「共享上下文」小节的标题（其正文进 shared 段）——**只收「同窗 / 同书跨调用逐字节一致」的大段上下文**：
 * `## 上下文`（S4 同窗 7 次调用：4 路 VERIFIER + DEBATE + COMPLETENESS + PROOF）、
 * `## 全书材料`（9 条全书通道共用同一份 bookContext）。
 *
 * 其余「一次调用一份」的输入素材（`## 正文` 每章各一份 / `## 题录原文` 每条一份 / `## 需求原文` /
 * `## 反馈摘要`）**不算**共享上下文：它们每章/每条都不同，放进 shared 会让每次调用的前缀都不同
 * （0% 命中）。这些模板没有上面的共享上下文小节 → 走 static 模式（见 splitTemplateLines ②）。
 */
const SHARED_SECTION_RE = /^##[ \t]*(?:上下文|全书材料)[ \t]*$/

/**
 * 模板按行分类（两种模式，都只是**同一批字节的重排**：不丢字、不改语义）：
 *
 * ① **context 模式**（模板有「共享上下文」小节：`## 上下文` / `## 全书材料`）：shared = 该小节正文
 *    （同窗 7 次调用逐字节一致的大段上下文），task = 其余全部行（保持原顺序，TASK 行仍在最前）。
 *    用于 S4 同窗调用（verifier / debate / completeness / proof / 四路透镜）与 9 条全书通道。
 *
 * ② **static 模式**（模板没有共享上下文小节：chapter-card / ledger / book-card / merge —— 它们是
 *    「同任务多样本」：每章 1 次、跨调用各不一样）：shared = 模板里**不含 {{变量}}** 的静态小节
 *    （`## 字段` / `## 输出规则` / `## 输出 schema` …），同任务每次调用逐字节一致；
 *    task = `TASK:` 契约块 + 含 {{变量}} 的动态小节（本章正文 / 本章候选 JSON …）。
 *    这样 8 章各 1 次的章节任务才能共享同一个缓存前缀（否则每章前缀不同 → 0% 命中）。
 *
 * system 不来自模板（是 GLOBAL_CONSTITUTION 常量），故模板的每一行都必须落进 shared 或 task，
 * 且行多重集（含空行）与模板渲染结果**完全一致**（不丢字节）。
 */
function splitTemplateLines(body: string): { shared: string; task: string } {
  const lines = body.split('\n')
  const shared: string[] = []
  const task: string[] = []

  // 共享上下文小节：从标题后的第一行到下一个 `## ` 标题为止（原样保留空行，不丢字节）
  let sharedStart = -1
  let sharedEnd = lines.length
  for (let i = 1; i < lines.length; i++) {
    if (sharedStart < 0 && SHARED_SECTION_RE.test(lines[i]!)) { sharedStart = i + 1; continue }
    if (sharedStart >= 0 && /^##[ \t]+/.test(lines[i]!)) { sharedEnd = i; break }
  }

  // ② static 模式：没有共享上下文小节 → 静态小节（不含 {{变量}}）进 shared，动态小节留 task。
  if (sharedStart < 0) {
    const staticSplit = splitStaticSections(lines)
    if (staticSplit !== null) return staticSplit
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (sharedStart >= 0 && i >= sharedStart && i < sharedEnd) shared.push(line)
    else task.push(line)
  }
  return { shared: shared.join('\n'), task: task.join('\n') }
}

/**
 * static 模式拆分（见 splitTemplateLines ②）。
 *
 * 块 = 非空行的连续区间（块之间以空行分隔）。块的分类：
 *   - 第 1 块（`TASK:` 契约块）：**恒在 task 段**（`TASK:` 首行契约 / mock-dsapi 行锚定分派）；
 *   - 块内含 `{{变量}}`：task 段（每章 / 每窗不同的动态内容）；
 *   - 其余块：shared 段（同任务跨调用逐字节一致的静态小节）。
 *
 * 空行账（行多重集必须与模板逐行一致）：shared 内 N 个静态块用 '\n\n' 连接 → 补 N−1 个空行；
 * 对应地从 task 段删掉 N−1 个空行（除第一个静态块外，每个静态块前面紧邻的那个空行）。
 * 返回 null 表示模板里没有静态小节（交回 context 模式的老路）。
 */
function splitStaticSections(lines: string[]): { shared: string; task: string } | null {
  const blocks: { s: number; e: number }[] = []
  for (let i = 0; i < lines.length; i++) {
    if (lines[i]!.trim() === '') continue
    const s = i
    while (i < lines.length && lines[i]!.trim() !== '') i++
    blocks.push({ s, e: i })
  }
  const staticBlocks = blocks.filter((b, k) => k > 0 && !VAR_LINE_RE.test(lines.slice(b.s, b.e).join('\n')))
  if (staticBlocks.length === 0) return null

  const shared = staticBlocks.map((b) => lines.slice(b.s, b.e).join('\n')).join('\n\n')
  const drop = new Set<number>()
  staticBlocks.forEach((b, k) => {
    if (k > 0 && b.s > 0 && lines[b.s - 1]!.trim() === '') drop.add(b.s - 1)
    for (let i = b.s; i < b.e; i++) drop.add(i)
  })
  return { shared, task: lines.filter((_, i) => !drop.has(i)).join('\n') }
}

/**
 * Prefix-First 三段式渲染（v2.0 §3.2.1）。
 *
 * 拆法（对模板结构的最小假设，全部确定性）：
 *   - `system` = `GLOBAL_CONSTITUTION` 常量（跨任务 / 跨窗口 / 跨路号逐字节恒定）；
 *   - `shared` = 第一个「共享上下文」小节（`## 上下文` / `## 全书材料`）的正文；
 *                没有该小节的模板（chapter-card / ledger / book-card / merge / parse-ref / learn /
 *                format-spec）→ 模板里不含
 *                {{变量}} 的静态小节（`## 字段` / `## 输出规则` / `## 输出 schema` …）；
 *   - `task`   = 模板其余全部行（`TASK:` 首行 + 角色说明 + 含变量的动态行）。
 *
 * 缓存前缀 = `system + shared`：同窗 7 次调用（S4）逐字节一致；同任务多样本（S2 章卡/台账、S5 归并、
 * 9 条通道）也逐字节一致 → KV-Cache 命中。
 * `full` 始终等于 `renderPrompt()` 的返回值（逐字节）；三段只是同一批字节的**重排**（外加常量宪章），
 * 不改语义、不丢字。
 */
export function renderPromptSegments(task: PromptTask | PromptTaskAlias, vars: Record<string, string | number | undefined> = {}): PromptSegments {
  const spec = resolvePromptTask(String(task))
  const tpl = loadTemplate(spec)
  const eff: Record<string, string | number | undefined> = { ...(vars ?? {}) }
  if (spec.channel) eff.channel = spec.channel

  const missing: string[] = []
  const full = substitute(tpl.body, eff, missing)
  if (missing.length > 0) {
    throw new BrError('PROMPT_VAR_MISSING', `prompt ${spec.key}: missing variable(s): ${missing.join(', ')}`)
  }
  const parts = splitTemplateLines(tpl.body)
  const none: string[] = []
  return {
    system: GLOBAL_CONSTITUTION,
    shared: substitute(parts.shared, eff, none),
    task: substitute(parts.task, eff, none),
    full,
  }
}

/**
 * 纯函数：整串提示词 → 三段（**无模板信息**时的回退口径）。
 * 首行 TASK 始终落在 system 段（mock-dsapi 逐段扫描仍认）；`## 上下文` 小节正文进 shared；
 * task 恒为空（不知道哪些字节来自变量，不做猜测）。`full` 原样返回。
 * 运行时调用点请用 `renderPromptSegments()`（模板感知，system 逐字节稳定）。
 */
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
  while (contextStart < lines.length && (lines[contextStart]!.trim() === '' || /^##\s+/.test(lines[contextStart]!))) contextStart++
  contextEnd = lines.length
  for (let i = contextStart; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i]!)) { contextEnd = i; break }
  }
  const system = [...lines.slice(0, contextStart), ...lines.slice(contextEnd)].join('\n')
  const shared = lines.slice(contextStart, contextEnd).join('\n')
  return { system, shared, task: '', full }
}

/** 全部可渲染的任务键（12 个命名任务 + C1..C9）。 */
export function listPromptTasks(): string[] {
  return [...PROMPT_TASKS]
}

/** 渲染后首行 `TASK: <NAME>` 的名称（不读模板；由任务键推出）。 */
export function taskNameFor(task: string): string {
  return resolvePromptTask(task).task
}
