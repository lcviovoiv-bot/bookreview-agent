/**
 * src/config/tokens.ts —— 本地 token 估算（**只估 token 数，不估成本**；bookreview 离线、零计费）。
 *
 * 来源：MIT 仓库 lcviovoiv-bot/deepreview 的 `docs/phase2/LOCAL-ESTIMATE-DESIGN.md` §1.5
 * （`packages/shared` 同源算法）。只借用「算法 + 系数 + 误差方向分析」，不引入其依赖
 * （他们用 zod / unpdf；本仓零第三方依赖、只用 node:*）。
 *
 * ## 为什么需要
 * 方案 v1.7 §3 的单窗输入预算按**字符**裁剪（19,600 字），但本地 dsapi 的硬约束是
 * **contextWindow（token）**。字符预算与 token 预算之间没有换算，30 万字书稿在 32k 上下文的小模型上
 * 会「每窗都超」——`doctor` 探测到的 contextWindow 原本没有任何地方与书稿规模对照。
 * 本模块把「书稿 / 单窗字符」换算成 token 上界。
 *
 * ## 实际消费点（避免「文档说了代码没做」，rev-dr D-10）
 * - `src/agents/run-review.ts`：`estimateTokens(书稿全文)` + `charsFitContext(单窗预算, contextWindow, 预留输出)`
 *   → 落 `runtime.json.tokenEstimate`，超出时推一条 warning（**只披露不阻断**，不改 §3 字符预算）。
 * - `src/cli.ts`：`review` 时读该 outDir 的 `runtime.json`（同 model）把 `contextWindow` / `maxOutputTokens`
 *   传给 `runReview`，使预检用 doctor 的**实测值**而非默认值。
 * - `textFitsContext` 目前**只有测试在用**（保留为公开 API：给「已知实际 prompt 文本」的调用方做精确预检）。
 *
 * `src/llm/doctor.ts` 里的 `tokenEstimate` 是**吞吐探针**的局部变量（探针要求输出的 token 数），与本模块无关。
 *
 * ## 系数（全部取**上界**，方向安全）
 * | 系数 | 值 | 方向 | 依据 |
 * | --- | --- | --- | --- |
 * | `CHARS_PER_TOKEN_CJK` | 1.0 | 高估（安全） | 常见双字词会合并为单 token，实际约 1.3–2.0；取 1.0 即「每个汉字 1 token」是上界 |
 * | `CHARS_PER_TOKEN_LATIN` | 3.0 | 高估（安全） | 英文典型约 4 chars/token；取 3.0 为上界 |
 *
 * **与原仓的一处差异（有意为之）**：原仓另有 `TOKENS_PER_PDF_PAGE = 944` / `PDF_FALLBACK_BYTES_PER_TOKEN = 3`
 * 两个「无文本可抽时」的兜底系数，依赖 PDF 抽文本链路。本仓 `src/doc/pdf.ts` 在只有扫描层时返回
 * `scanned` 标记、**不抽文本**，因此这两个系数在这里不可用——本模块只接受**已解析出的文本**，
 * 不做按字节 / 按页的猜测（宁可不估，也不给一个方向不明的数）。
 *
 * ## 已知缺陷（照抄原仓的诚实披露）
 * 单一 `TEXT_CHARS_PER_TOKEN = 1.6` 这类「一个系数管所有文本」的写法对中文**低估约 1.6 倍**
 * （方向危险：会让中文长文档绕过门禁）。本模块按 CJK / Latin 分开计，正是对它的修正。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），无任何 import。
 */

/** CJK 码点区间：汉字 + 扩展 A + CJK 标点 + 全半角 + 谚文。 */
const CJK_RANGES: ReadonlyArray<readonly [number, number]> = [
  [0x4e00, 0x9fff], // CJK Unified Ideographs
  [0x3400, 0x4dbf], // CJK Extension A
  [0x3000, 0x303f], // CJK Symbols and Punctuation
  [0xff00, 0xffef], // Halfwidth and Fullwidth Forms
  [0xac00, 0xd7af], // Hangul Syllables
]

/** 每个 CJK 字符计 1 token（上界）。 */
export const CHARS_PER_TOKEN_CJK = 1.0
/** 每 3 个拉丁字符计 1 token（上界）。 */
export const CHARS_PER_TOKEN_LATIN = 3.0

/** 是否 CJK 码点。 */
export function isCjkCodePoint(cp: number): boolean {
  for (const [lo, hi] of CJK_RANGES) if (cp >= lo && cp <= hi) return true
  return false
}

export interface TokenEstimate {
  /** token 上界（已向上取整） */
  tokens: number
  /** 计入的 CJK 字符数（不含空白） */
  cjk: number
  /** 计入的拉丁 / 其它字符数（不含空白） */
  latin: number
}

/**
 * 文本 → token 上界。
 * - `for...of` 按**码点**迭代，代理对不会被劈成两个字符；
 * - 空白（空格 / 换行 / 回车 / 制表）不计；
 * - CJK 与拉丁分开按各自系数取上界后相加。
 */
export function tokensFromText(text: string): number {
  return estimateTokens(text).tokens
}

/** 同 `tokensFromText`，但返回 CJK / Latin 计数明细（供披露与测试）。 */
export function estimateTokens(text: string): TokenEstimate {
  let cjk = 0
  let latin = 0
  const s = typeof text === 'string' ? text : ''
  for (const ch of s) {
    const cp = ch.codePointAt(0)
    if (cp === undefined) continue
    if (cp === 0x20 || cp === 0x0a || cp === 0x0d || cp === 0x09) continue
    if (isCjkCodePoint(cp)) cjk += 1
    else latin += 1
  }
  return {
    tokens: Math.ceil(cjk / CHARS_PER_TOKEN_CJK) + Math.ceil(latin / CHARS_PER_TOKEN_LATIN),
    cjk,
    latin,
  }
}

/**
 * 一段**已确定要送进 prompt 的文本**是否会超上下文。
 *
 * - `text`：实际文本（单窗输入 = 窗口正文 + 书卡 / 邻章卡 / 台账 / 机械命中 / 时政 等各段拼接）。
 * - `contextWindow`：来自 `runtime.json`（doctor 实测，缺省 32768）。
 * - `reserveOutput`：为输出预留的 token（缺省取 `maxOutputTokens`）。
 *
 * 返回 `{ fits, needed, available, ratio }`：`ratio > 1` 才算超（等于 1 视为刚好放得下）。
 * `needed` 是**上界**（CJK 按 1 token/字），因此 `fits === false` 是「确实放不下」，
 * `fits === true` 只保证「按上界放得下」，不保证实际一定不超。
 */
export function textFitsContext(
  text: string,
  contextWindow: number,
  reserveOutput = 0,
): { fits: boolean; needed: number; available: number; ratio: number } {
  const needed = tokensFromText(text)
  const available = Math.max(0, Math.floor(contextWindow) - Math.max(0, Math.floor(reserveOutput)))
  const ratio = available > 0 ? needed / available : Number.POSITIVE_INFINITY
  return { fits: ratio <= 1, needed, available, ratio }
}

/**
 * 只有**字符数**、没有文本时的是否超上下文（最坏情况：全部按 CJK 计，1 token/字）。
 *
 * 用于「裁剪后仍只知道预算字符数」的场合；方向安全（只会高估 token）。
 */
export function charsFitContext(
  chars: number,
  contextWindow: number,
  reserveOutput = 0,
): { fits: boolean; needed: number; available: number; ratio: number } {
  const needed = Math.ceil(Math.max(0, Math.floor(chars)) / CHARS_PER_TOKEN_CJK)
  const available = Math.max(0, Math.floor(contextWindow) - Math.max(0, Math.floor(reserveOutput)))
  const ratio = available > 0 ? needed / available : Number.POSITIVE_INFINITY
  return { fits: ratio <= 1, needed, available, ratio }
}
