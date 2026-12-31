/**
 * tools/diff-review.ts —— 新旧版「审校结果差异回归」（D-116 P1-4）。
 *
 * 为什么需要：D-113 用 `--exhaustive` 重跑 7 篇后，有 2 个官方考点（02「另一些」、03「传女不传男」）
 * 在 raw 候选里明明有、最终 comments 却没了 —— 这种「新版相对旧版掉词」当时靠人肉比对才在
 * 半小时后被发现。本脚本把「新旧两份 review.json 的考点词集差异」变成一条命令。
 *
 * 判法（纯确定性、无 LLM、无外部依赖）：
 *   - 输入两份 review.json（旧版存档 / 新版结果）；
 *   - 对每条 comment 取 text = summary + bodyMarkdown + advice + authorNote + suggestedEdit.text；
 *   - 把「旧版有、新版没有」的文本块（按 comment 文本做集合差）列出 → lost；反向 → gained；
 *   - 再（可选）用 `--key eval/answer-key/<NN>.json` 的 keywords 做逐考点 diff：
 *       for each point: 旧版是否命中（hit/near/miss）vs 新版 → 打印 lost/gained 考点。
 *
 * 用法：
 *   node tools/diff-review.ts <oldReview.json> <newReview.json> [--key eval/answer-key/02.json]
 *   → stdout JSON { ok, oldCount, newCount, lostTexts:[...], gainedTexts:[...], pointDiff? }
 *   exit 0（不判失败——「披露」不是「门禁」）。
 */
import { readFileSync } from 'node:fs'

type CommentLike = {
  commentId?: string
  summary?: string
  bodyMarkdown?: string
  advice?: string
  authorNote?: string
  suggestedEdit?: { text?: string } | null
}

export function textOfComment(c: CommentLike): string {
  const se = c.suggestedEdit && typeof c.suggestedEdit.text === 'string' ? c.suggestedEdit.text : ''
  return [c.summary, c.bodyMarkdown, c.advice, c.authorNote, se].filter((x) => typeof x === 'string').join('\n')
}

export function loadReview(path: string): CommentLike[] {
  const doc = JSON.parse(readFileSync(path, 'utf8')) as { comments?: CommentLike[] }
  return Array.isArray(doc.comments) ? doc.comments : []
}

/** 文本块集合差：旧有-new无 = lost，new有-old无 = gained。 */
export function diffReviewTexts(oldC: readonly CommentLike[], newC: readonly CommentLike[]): { lost: string[]; gained: string[] } {
  const o = new Set(oldC.map((c) => textOfComment(c).trim()).filter((s) => s.length > 0))
  const n = new Set(newC.map((c) => textOfComment(c).trim()).filter((s) => s.length > 0))
  const lost: string[] = []
  const gained: string[] = []
  for (const s of o) if (!n.has(s)) lost.push(s.slice(0, 120))
  for (const s of n) if (!o.has(s)) gained.push(s.slice(0, 120))
  return { lost, gained }
}

/** 按 answer-key 的 keywords 做逐考点：旧/新各是否在 text 中出现，输出 lost/gained 考点 id。 */
export function diffAnswerKeyPoints(
  oldC: readonly CommentLike[],
  newC: readonly CommentLike[],
  key: { points?: Array<{ id: string; keywords?: string[] }> },
): { lostPoints: string[]; gainedPoints: string[] } {
  const has = (cs: readonly CommentLike[], kws: string[]): boolean => {
    const all = cs.map(textOfComment).join('\n')
    return kws.some((k) => k.length > 0 && all.includes(k))
  }
  const lostPoints: string[] = []
  const gainedPoints: string[] = []
  for (const p of key.points ?? []) {
    const kws = (p.keywords ?? []).filter((k) => k.length > 0)
    if (kws.length === 0) continue
    const inOld = has(oldC, kws)
    const inNew = has(newC, kws)
    if (inOld && !inNew) lostPoints.push(p.id)
    if (!inOld && inNew) gainedPoints.push(p.id)
  }
  return { lostPoints, gainedPoints }
}

function main(argv: string[]): number {
  const args = argv.slice(2)
  const rest = args.filter((a) => !a.startsWith('--'))
  if (rest.length < 2) {
    console.error('用法：node tools/diff-review.ts <oldReview.json> <newReview.json> [--key eval/answer-key/<NN>.json]')
    return 2
  }
  const [oldPath, newPath] = rest as [string, string]
  const oldC = loadReview(oldPath)
  const newC = loadReview(newPath)
  const d = diffReviewTexts(oldC, newC)
  const out: Record<string, unknown> = { ok: true, oldCount: oldC.length, newCount: newC.length, ...d }
  const ki = args.indexOf('--key')
  if (ki >= 0 && args[ki + 1]) {
    const key = JSON.parse(readFileSync(args[ki + 1]!, 'utf8')) as { points?: Array<{ id: string; keywords?: string[] }> }
    out.pointDiff = diffAnswerKeyPoints(oldC, newC, key)
  }
  console.log(JSON.stringify(out, null, 2))
  return 0
}

const isMain = (() => {
  try {
    return process.argv[1] !== undefined && process.argv[1].endsWith('diff-review.ts')
  } catch {
    return false
  }
})()

if (isMain) {
  const code = main(process.argv)
  if (code !== 0) process.exit(code)
}
