/**
 * eval/answer-key.ts —— 标准答案对照（D-114 O3）：把一份审校结果与「标准答案考点表」逐条核对。
 *
 * 为什么需要：第八篇（公文改稿案例）考点命中率 7–21%，而 01–06 篇 95%+ —— 塌方在跑完之后
 * 才被用户点出来。本脚本把「对照标准答案」做成跑完即跑的一步：逐考点判 hit / near / miss，
 * 输出命中率，并（可选）落一份 `复核_对照标准答案.md`。
 *
 * 数据：`eval/answer-key/<NN>.json`（人工编写的考点表）
 *   { paper: '08', title, source, points: [{ id, name, keywords[], needAll[], anchorBlock, verdict?, note? }] }
 *
 * 判分（宽松、可复核，不调用 LLM）：
 *   - 对 `review.json` 的 comments 逐条取 text = summary + bodyMarkdown + advice + authorNote；
 *   - 命中：text 里含 `needAll` 的全部词（若 needAll 为空则以 keywords 任一命中）；
 *     且（有 anchorBlock）锚点在同一块 或 命中词在 text 中出现；
 *   - near：keywords 任一命中，但 needAll 不全；
 *   - miss：没有命中；
 *   - verdict 为人工回填的「上一次复核」结论，可为空；脚本只给 calculated。
 *
 * 用法：
 *   node eval/answer-key.ts --out <审校结果目录> --key eval/answer-key/08.json [--write]
 *   → stdout 打印 JSON `{ok, paper, hit, near, miss, total, hitRate, points:[...]}`
 *   exit 0（跑完即 0，不因 miss 判失败——这是「披露」不是「门禁」）。
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export type AnswerKeyPoint = {
  id: string
  name: string
  keywords?: string[]
  needAll?: string[]
  anchorBlock?: string
  /** 上一次人工复核结论（hit | near | miss），可空 */
  verdict?: string
  note?: string
}

export type AnswerKeyFile = { paper: string; title?: string; source?: string; points: AnswerKeyPoint[] }

export type ScoredPoint = {
  id: string
  name: string
  /** hit：needAll 全中；near：keywords 部分命中；miss：无命中 */
  calculated: 'hit' | 'near' | 'miss'
  matchedCommentIds: string[]
  note?: string
}

export type AnswerKeyReport = {
  ok: boolean
  paper: string
  total: number
  hit: number
  near: number
  miss: number
  /** hit + 0.5*near，按「明确命中 1 分 / 擦边 0.5 分」的近似 */
  score: number
  hitRate: number
  points: ScoredPoint[]
}

type CommentLike = {
  commentId?: string
  summary?: string
  bodyMarkdown?: string
  advice?: string
  authorNote?: string
  location?: { book?: { blockId?: string } }
}

function textOf(c: CommentLike): string {
  return [c.summary, c.bodyMarkdown, c.advice, c.authorNote].filter((x) => typeof x === 'string').join('\n')
}

function blockOf(c: CommentLike): string | undefined {
  const b = c.location?.book
  return b && typeof b.blockId === 'string' ? b.blockId : undefined
}

/** 纯函数：给 comments + 考点表 → 打分报告。 */
export function scoreAnswerKey(key: AnswerKeyFile, comments: readonly CommentLike[]): AnswerKeyReport {
  const points: ScoredPoint[] = []
  for (const p of key.points) {
    const kws = (p.keywords ?? []).filter((k) => k.length > 0)
    const need = (p.needAll ?? []).filter((k) => k.length > 0)
    const hitIds: string[] = []
    let nearIds: string[] = []
    for (const c of comments) {
      const t = textOf(c)
      const where = blockOf(c)
      const inBlock = p.anchorBlock !== undefined && where === p.anchorBlock
      const summaryText = typeof c.summary === 'string' ? c.summary : ''
      const allNeed = need.length > 0 ? need.every((k) => t.includes(k)) : false
      const anyKw = kws.some((k) => t.includes(k))
      // near 只在「**摘要（一句话问题）**」里出现关键词才计 —— 正文里顺带提到不算。
      const summaryKw = kws.some((k) => summaryText.includes(k))
      if (need.length > 0) {
        if (allNeed && (inBlock || anyKw)) hitIds.push(c.commentId ?? '')
        else if (summaryKw) nearIds.push(c.commentId ?? '')
      } else {
        // 无 needAll：以 keywords 任一 + 锚点同块 视为 hit；摘要里命中视为 near
        if (anyKw && inBlock) hitIds.push(c.commentId ?? '')
        else if (summaryKw) nearIds.push(c.commentId ?? '')
      }
    }
    const calculated = hitIds.length > 0 ? 'hit' : nearIds.length > 0 ? 'near' : 'miss'
    points.push({
      id: p.id,
      name: p.name,
      calculated,
      matchedCommentIds: calculated === 'hit' ? hitIds : nearIds,
      ...(p.note ? { note: p.note } : {}),
    })
  }
  const hit = points.filter((p) => p.calculated === 'hit').length
  const near = points.filter((p) => p.calculated === 'near').length
  const miss = points.filter((p) => p.calculated === 'miss').length
  const total = points.length
  const score = hit + 0.5 * near
  return { ok: true, paper: key.paper, total, hit, near, miss, score, hitRate: total > 0 ? score / total : 0, points }
}

export function loadAnswerKey(path: string): AnswerKeyFile {
  return JSON.parse(readFileSync(path, 'utf8')) as AnswerKeyFile
}

export function loadComments(outDir: string): CommentLike[] {
  const p = join(outDir, 'review.json')
  const doc = JSON.parse(readFileSync(p, 'utf8')) as { comments?: CommentLike[] }
  return Array.isArray(doc.comments) ? doc.comments : []
}

function mdOf(rep: AnswerKeyReport, key: AnswerKeyFile): string {
  const lines: string[] = []
  lines.push(`# 标准答案对照 —— 第 ${rep.paper} 篇（${key.title ?? ''}）`)
  lines.push('')
  lines.push(`- 考点 ${rep.total} 个：**命中 ${rep.hit}** · 擦边 ${rep.near} · 未中 ${rep.miss} · 得分 ${rep.score}（按 1 / 0.5 计）· 命中率 ${(rep.hitRate * 100).toFixed(1)}%`)
  if (key.source) lines.push(`- 标准答案出处：${key.source}`)
  lines.push('')
  lines.push('| 考点 | 判分 | 对应批注 | 说明 |')
  lines.push('| --- | --- | --- | --- |')
  for (const p of rep.points) {
    lines.push(`| ${p.id} ${p.name} | ${p.calculated} | ${p.matchedCommentIds.join(', ') || '—'} | ${(p.note ?? '').replace(/\|/g, '\\|')} |`)
  }
  lines.push('')
  lines.push('> 判分口径：`hit` = 关键词全中（needAll）且锚点同块或同类词命中；`near` = 部分命中；`miss` = 无命中。脚本只给 calculated；人工 verdict 可另行回填。')
  lines.push('')
  return lines.join('\n')
}

function main(argv: string[]): number {
  const args = argv.slice(2)
  const get = (flag: string): string | undefined => {
    const i = args.indexOf(flag)
    return i >= 0 ? args[i + 1] : undefined
  }
  const out = get('--out')
  const keyPath = get('--key')
  if (!out || !keyPath) {
    console.error('用法：node eval/answer-key.ts --out <审校结果目录> --key eval/answer-key/<NN>.json [--write]')
    return 2
  }
  if (!existsSync(join(out, 'review.json'))) {
    console.error(`找不到 ${join(out, 'review.json')}`)
    return 2
  }
  const key = loadAnswerKey(keyPath)
  const comments = loadComments(out)
  const rep = scoreAnswerKey(key, comments)
  console.log(JSON.stringify(rep, null, 2))
  if (args.includes('--write')) {
    const dest = join(out, '复核_对照标准答案.md')
    writeFileSync(dest, mdOf(rep, key), 'utf8')
    console.error(`[answer-key] wrote ${dest}`)
  }
  return 0
}

const isMain = (() => {
  try {
    const here = fileURLToPath(import.meta.url)
    return process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(here)
  } catch {
    return false
  }
})()

if (isMain) {
  const code = main(process.argv)
  if (code !== 0) process.exit(code)
}

// 避免未使用告警（dirname 保留：给未来相对路径解析用）
void dirname
