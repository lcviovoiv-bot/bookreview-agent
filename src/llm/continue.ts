/**
 * src/llm/continue.ts —— finish_reason === 'length' 的续写拼接（零依赖，纯函数）。
 *
 * 口径（CONTRACTS §5 / v1.7 §10「输出上限走续写拼接」）：
 *   - 每次续写把「已产出内容」作为 assistant 消息回传，并附一条 user 指令要求「从断点继续」，指令里带
 *     已产出内容的末尾 300 字（CONTINUE_TAIL_CHARS）；最多续写 4 次（CONTINUE_MAX）。
 *   - 拼接时做去重对齐：模型常把断点前的一小段复述出来，spliceContinue 先看两种「重头重说」情形
 *     （next 以 prev 开头 → 整段取 next；prev 以 next 开头 → 忽略 next），再用「后缀 = 前缀」最长重合
 *     （上限 CONTINUE_TAIL_CHARS，最短 CONTINUE_MIN_OVERLAP）消重，最后才 concat。
 *   - rev-b0-03 D-4 加固：suffix-prefix 重合只有在「像模型复述」时才去重（isMeaningfulOverlap）——
 *     纯同一字符的 run（数据本身是 'x'×80 / '很'×60 / emoji 重复）在前一个字里天然重合，
 *     若把它当复述删掉会静默丢内容；只有「≥3 种不同字符」的短重合，或「≥ CONTINUE_MEANINGFUL_MIN_LEN 且
 *     不是单字符纯 run」的长重合才去重。截断点落在重复字符数据中间时走 concat，保住完整内容。
 *   - 本文件只提供纯函数；循环与 HTTP 调用在 client.ts。
 */
import type { ChatMessage } from './types.ts'

export const CONTINUE_MAX = 4
export const CONTINUE_TAIL_CHARS = 300
export const CONTINUE_MIN_OVERLAP = 4
/** 长重合「可信」的最低长度：≥ 此长度且不是单字符纯 run 才去重（rev-b0-03 D-4） */
export const CONTINUE_MEANINGFUL_MIN_LEN = 16

/** 已产出内容末尾 n 字（按 UTF-16 code unit 截取，n 默认 300）。 */
export function tailOf(text: string, n: number = CONTINUE_TAIL_CHARS): string {
  if (text.length <= n) return text
  return text.slice(text.length - n)
}

/**
 * next 的开头与 prev 的结尾的重合长度（最长 k ≤ min(maxOverlap, prev.length, next.length)，
 * 满足 prev.slice(-k) === next.slice(0, k)）。无重合返回 0。
 * 若整段 next 都在 prev 的尾部（模型原样复述），返回 next.length。
 */
export function overlapLength(prev: string, next: string, maxOverlap: number = CONTINUE_TAIL_CHARS): number {
  const lim = Math.min(maxOverlap, prev.length, next.length)
  for (let k = lim; k >= 1; k--) {
    if (prev.endsWith(next.slice(0, k))) return k
  }
  return 0
}

/**
 * suffix-prefix 重合是否「像模型复述」，可以去重（rev-b0-03 D-4）。
 * 反例（不得去重）：`'x'.repeat(80)` 截断后 prev 末尾与 next 开头都是 'xxxx…'（纯同一字符 run）、
 * `'很'.repeat(60)`、emoji 重复——这些是数据本身，不是复述；旧实现按同字符重叠删掉会静默丢内容。
 * 规则（按码点计长）：
 *   - 短重合（< CONTINUE_MEANINGFUL_MIN_LEN）：须含 ≥3 种不同字符（如 'world'、'，而' 之类）才算复述；
 *   - 长重合（≥ 16）：须 ≥2 种不同字符、run-length 压缩后 ≥4（或不同字符 ≥3），且不是更短块的周期重复
 *     （'abab…' / 'abcabc…'）。
 * 纯同一字符 run 一律不算复述（旧实现会把 'x'×80 的截断尾巴当复述删掉 → 静默丢内容）。
 */
export function isMeaningfulOverlap(overlap: string, minOverlap: number = CONTINUE_MIN_OVERLAP): boolean {
  const cps = Array.from(overlap)
  const n = cps.length
  if (n < minOverlap) return false
  const distinct = new Set(cps).size
  // run-length 压缩后的长度（区分「数据是重复字符」与「真的是复述」）
  let runs = 0
  let prevCh = ''
  for (const ch of cps) {
    if (ch !== prevCh) { runs++; prevCh = ch }
  }
  if (n < CONTINUE_MEANINGFUL_MIN_LEN) {
    // 短重合：须含 ≥3 种不同字符（如 'world'、'，而'）才算复述
    return distinct >= 3
  }
  // 长重合（≥16）：须 ≥2 种字符，且 run-length 压缩后 ≥4（或 ≥3 种不同字符）；
  // 纯同一字符 run（runs=1）与两段重复（runs=2、distinct=2）都不算复述
  if (distinct < 2) return false
  if (runs < 4 && distinct < 3) return false
  // 整段是更短块的重复（'abcabc…' / 'abab…' / '哈哈…' 周期块）→ 数据重复，不算复述
  for (let p = 1; p <= Math.floor(n / 2); p++) {
    if (n % p !== 0) continue
    let periodic = true
    for (let i = p; i < n; i++) if (cps[i] !== cps[i - p]!) { periodic = false; break }
    if (periodic) return false
  }
  return true
}

/**
 * 拼接一次续写（rev-b0-01 修订：断点不得静默损坏）。
 *
 * 判定顺序：
 *  1) next 以 prev 开头（模型「重头重说」并已越过断点）→ 整段取 next（不拼、不去重，直接以 next 为准）；
 *  2) prev 以 next 开头（模型只复述了已有内容的一截）→ 忽略 next，返回 prev；
 *  3) next 开头与 prev 结尾有 ≥ minOverlap 字的 suffix-prefix 重合，且该重合「像复述」（isMeaningfulOverlap）
 *     → 去掉重合部分再拼；
 *  4) 否则原样 concat（最后手段）。
 * 若 next 完全等于 prev 或以 prev 开头且长度更短 → 视为 (2) 返回 prev。
 * rev-b0-03 D-4：纯同一字符 run 的重合（'x'×80 截断 / '很'×60 / emoji 重复）不算复述 → 走 (4) concat，
 * 不再把数据当复述删掉（旧实现会静默丢 36 个 'x'）。
 */
export function spliceContinue(prev: string, next: string, minOverlap: number = CONTINUE_MIN_OVERLAP): string {
  if (next === '') return prev
  if (prev === '') return next
  // 1) 重头重说：next 完整包含 prev 的前缀（含 next === prev）→ 以 next 为准
  if (next.startsWith(prev)) return next
  // 2) 只复述了已有内容的一截 → 忽略
  if (prev.startsWith(next)) return prev
  const k = overlapLength(prev, next)
  if (k >= minOverlap) {
    const overlap = prev.slice(prev.length - k)
    if (isMeaningfulOverlap(overlap, minOverlap)) {
      if (k === next.length) return prev
      return prev + next.slice(k)
    }
  }
  return prev + next
}

/**
 * 为第 round 次续写构造消息：原 messages + 已产出的 assistant 文本 + 续写指令。
 * 指令含已产出内容末尾 300 字；JSON 模式下要求「只输出剩余内容，不要重头开始，不要加围栏」。
 */
export function buildContinueMessages(
  messages: ChatMessage[],
  accumulated: string,
  opts?: { round?: number; json?: boolean; tailChars?: number },
): ChatMessage[] {
  const round = opts?.round ?? 1
  const tail = tailOf(accumulated, opts?.tailChars ?? CONTINUE_TAIL_CHARS)
  const instruction = opts?.json
    ? [
        `你的上一条输出因长度上限被截断（第 ${round} 次续写）。`,
        `下面是已输出内容的末尾 ${tail.length} 字，请紧接其后继续输出剩余部分：`,
        '<tail>', tail, '</tail>',
        '要求：只输出剩余的新内容；不要重复已输出的部分；不要重新开始；不要输出任何解释；不要加 markdown 围栏。',
      ].join('\n')
    : [
        `你的上一条输出因长度上限被截断（第 ${round} 次续写）。`,
        `下面是已输出内容的末尾 ${tail.length} 字，请紧接其后继续输出剩余部分：`,
        '<tail>', tail, '</tail>',
        '要求：只输出剩余的新内容；不要重复已输出的部分；不要重新开始；不要输出任何解释。',
      ].join('\n')
  return [
    ...messages,
    { role: 'assistant', content: accumulated },
    { role: 'user', content: instruction },
  ]
}
