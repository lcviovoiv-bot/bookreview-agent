/**
 * src/llm/continue.ts —— finish_reason === 'length' 的续写拼接（零依赖，纯函数）。
 *
 * 口径（CONTRACTS §5 / v1.7 §10「输出上限走续写拼接」）：
 *   - 每次续写把「已产出内容」作为 assistant 消息回传，并附一条 user 指令要求「从断点继续」，指令里带
 *     已产出内容的末尾 300 字（CONTINUE_TAIL_CHARS）；最多续写 4 次（CONTINUE_MAX）。
 *   - 拼接时做去重对齐：模型常把断点前的一小段复述出来，spliceContinue 先看两种「重头重说」情形
 *     （next 以 prev 开头 → 整段取 next；prev 以 next 开头 → 忽略 next），再用「后缀 = 前缀」最长重合
 *     （上限 CONTINUE_TAIL_CHARS，最短 CONTINUE_MIN_OVERLAP）消重，最后才 concat。
 *   - 本文件只提供纯函数；循环与 HTTP 调用在 client.ts。
 */
import type { ChatMessage } from './types.ts'

export const CONTINUE_MAX = 4
export const CONTINUE_TAIL_CHARS = 300
export const CONTINUE_MIN_OVERLAP = 4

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
 * 拼接一次续写（rev-b0-01 修订：断点不得静默损坏）。
 *
 * 判定顺序：
 *  1) next 以 prev 开头（模型「重头重说」并已越过断点）→ 整段取 next（不拼、不去重，直接以 next 为准）；
 *  2) prev 以 next 开头（模型只复述了已有内容的一截）→ 忽略 next，返回 prev；
 *  3) next 开头与 prev 结尾有 ≥ minOverlap 字的 suffix-prefix 重合 → 去掉重合部分再拼；
 *  4) 否则原样 concat（最后手段）。
 * 若 next 完全等于 prev 或以 prev 开头且长度更短 → 视为 (2) 返回 prev。
 */
export function spliceContinue(prev: string, next: string, minOverlap: number = CONTINUE_MIN_OVERLAP): string {
  if (next === '') return prev
  if (prev === '') return next
  // 1) 重头重说：next 完整包含 prev 的前缀（含 next === prev）→ 以 next 为准
  if (next.startsWith(prev)) return next
  // 2) 只复述了已有内容的一截 → 忽略
  if (prev.startsWith(next)) return prev
  const k = overlapLength(prev, next)
  if (k === next.length && k >= minOverlap) return prev
  if (k >= minOverlap) return prev + next.slice(k)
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
