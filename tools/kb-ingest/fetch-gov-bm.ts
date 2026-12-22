/**
 * tools/kb-ingest/fetch-gov-bm.ts —— 拉取中国政府网国务院部门文件/规章公开索引（t=zhengcelibrary_bm）。
 *
 * 合规依据：《中华人民共和国著作权法》第五条（国家机关规范性文件公开目录与发文字号元数据）。
 * 礼貌限速：并发 4 + 批间 120ms 间隔，断点缓存至 data-cache/k3/gov_bm_rules.jsonl（存在即复用）。
 *
 * 用法：node tools/kb-ingest/fetch-gov-bm.ts [--force]
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_DATA_CACHE_DIR } from './common.ts'

export const GOV_BM_API = 'https://sousuo.www.gov.cn/search-gov/data?t=zhengcelibrary_bm&n=100&q='
export const GOV_BM_CACHE = join(DEFAULT_DATA_CACHE_DIR, 'k3', 'gov_bm_rules.jsonl')

export interface GovBmItem {
  id: string
  title: string
  pcode: string
  puborg: string
  pubtimeStr: string
  url: string
  childtype: string
  shixiao: string
}

interface GovSearchResp {
  code?: number
  searchVO?: {
    totalCount?: number
    totalpage?: number
    listVO?: Record<string, unknown>[]
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms))
}

async function fetchPage(page: number, retries = 3): Promise<GovSearchResp> {
  const url = `${GOV_BM_API}&p=${page}`
  let lastErr: unknown
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          'User-Agent': 'bookreview-kb-ingest/1.0 (publishing-compliance-offline-index)',
          Accept: 'application/json',
        },
      })
      if (!res.ok) throw new Error(`HTTP ${res.status} on page ${page}`)
      const json = (await res.json()) as GovSearchResp
      if (json.code !== 200) throw new Error(`API code=${String(json.code)} on page ${page}`)
      return json
    } catch (e) {
      lastErr = e
      await sleep(400 * (i + 1))
    }
  }
  throw lastErr
}

function toItem(raw: Record<string, unknown>): GovBmItem | null {
  const title = String(raw.title ?? '').replace(/<[^>]+>/g, '').trim()
  if (!title) return null
  return {
    id: String(raw.id ?? '').trim(),
    title,
    pcode: String(raw.pcode ?? raw.wenhao ?? '').trim(),
    puborg: String(raw.puborg ?? raw.fwdw ?? '').replace(/\s+/g, ' ').trim(),
    pubtimeStr: String(raw.pubtimeStr ?? '').trim(),
    url: String(raw.url ?? '').trim(),
    childtype: String(raw.childtype ?? '').trim(),
    shixiao: String(raw.shixiao ?? '').trim(),
  }
}

export async function ensureGovBmRules(opts: { force?: boolean; cachePath?: string } = {}): Promise<GovBmItem[]> {
  const cachePath = opts.cachePath ?? GOV_BM_CACHE
  if (!opts.force && existsSync(cachePath)) {
    const lines = readFileSync(cachePath, 'utf8').split('\n').filter((l) => l.trim().length > 0)
    if (lines.length > 0) return lines.map((l) => JSON.parse(l) as GovBmItem)
  }

  const first = await fetchPage(1)
  const totalPages = first.searchVO?.totalpage ?? 1
  const byKey = new Map<string, GovBmItem>()

  const ingest = (rows: Record<string, unknown>[] | undefined) => {
    for (const r of rows ?? []) {
      const it = toItem(r)
      if (!it) continue
      const k = it.id || `${it.title}::${it.pcode}`
      if (!byKey.has(k)) byKey.set(k, it)
    }
  }
  ingest(first.searchVO?.listVO)

  const CONCURRENCY = 4
  for (let p = 2; p <= totalPages; p += CONCURRENCY) {
    const batch: number[] = []
    for (let k = p; k < p + CONCURRENCY && k <= totalPages; k++) batch.push(k)
    const results = await Promise.all(batch.map((page) => fetchPage(page)))
    for (const r of results) ingest(r.searchVO?.listVO)
    if (p % 20 === 2) {
      process.stderr.write(`[fetch-gov-bm] fetched up to page ${batch[batch.length - 1]}/${totalPages} (${byKey.size} items)\n`)
    }
    await sleep(120)
  }

  // 按 id/title 确定性排序，保证重跑生成的 JSONL 与后续 .bpkg sha256 逐字节稳定
  const items = [...byKey.values()].sort((a, b) =>
    a.id !== b.id ? (a.id < b.id ? -1 : 1) : (a.title < b.title ? -1 : a.title > b.title ? 1 : 0),
  )

  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, items.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  return items
}

function isMain(): boolean {
  const entry = process.argv[1]
  if (!entry) return false
  try { return resolve(entry) === fileURLToPath(import.meta.url) } catch { return false }
}

if (isMain()) {
  const force = process.argv.includes('--force')
  ensureGovBmRules({ force }).then(
    (items) => process.stdout.write(JSON.stringify({ ok: true, count: items.length, cache: GOV_BM_CACHE }, null, 2) + '\n'),
    (e) => {
      process.stderr.write(`fetch-gov-bm failed: ${e instanceof Error ? e.message : String(e)}\n`)
      process.exitCode = 1
    },
  )
}
