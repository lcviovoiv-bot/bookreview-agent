/**
 * tools/kb-ingest/fetch-official-k3.ts —— M-K3 官方数据源抓取（D-118：补齐首版底线 28,387）。
 *
 * D-054 首版底线口径（v1.7 §9.2 / §5）：M-K3 现行有效 28,387 = 17,261（国家法律法规数据库现行有效）
 *   + 603（国家行政法规库）+ 10,523（国家规章库）。
 * 此前 data-cache/k3/ 只有第三方镜像（whthomas/china-laws）的 new_list.json（现行有效 17,294，2026-12 截点）
 * 与 gov.cn 部门文件库（12,841 件、上游无时效性字段），离 28,387 差 11,093 条。
 * 本脚本直接从三家**官方**数据源抓取并缓存（全部只读、零登录、礼貌限速、断点缓存）：
 *
 *  1) 国家法律法规数据库（全国人大常委会）— https://flk.npc.gov.cn
 *     官方检索 API：POST /law-search/search/list（sxx=[] 全量，sxx=3 现行有效）。
 *     → data-cache/k3/flk_official.json（{ fetchedAt, total, rows }；行结构与原 new_list.json 兼容）
 *  2) 国家规章库（中国政府网）— https://www.gov.cn/zhengce/xxgk/gjgzk/index.htm
 *     页面 dataTypeId=92（部门规章 + 地方政府规章，现行有效）。数据接口为 sousuoht.www.gov.cn 的 athena 网关：
 *     需用页面内置 RSA 公钥加密 appKey 作为 athenaAppKey 头 + athenaAppName=encodeURIComponent('规章库')。
 *     → data-cache/k3/gjgzk_rules.jsonl（每行 { documentId, title, url, source, time, agencies, content }）
 *  3) 国家行政法规库（司法部）— https://xzfg.moj.gov.cn
 *     列表页 search2.html?PageIndex=N（时效性=现行有效），解析 LawID / 标题 / 公布日期 / 施行日期。
 *     → data-cache/k3/xzfg_rules.json（{ fetchedAt, total, items: [{ lawId, title, publishDate, implementDate, url }] }）
 *
 * 用法：node tools/kb-ingest/fetch-official-k3.ts [--force]
 *   --force 忽略已有缓存重新抓取（默认用缓存）。
 */
import { createPublicKey, publicEncrypt, constants as cryptoConstants } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_DATA_CACHE_DIR } from './common.ts'
import { isMainModule } from '../../src/util/platform.ts'

const K3_CACHE_DIR = join(DEFAULT_DATA_CACHE_DIR, 'k3')
export const FLK_OFFICIAL_CACHE = join(K3_CACHE_DIR, 'flk_official.json')
export const GJGZK_CACHE = join(K3_CACHE_DIR, 'gjgzk_rules.jsonl')
export const XZFG_CACHE = join(K3_CACHE_DIR, 'xzfg_rules.json')

const UA = 'bookreview-kb-ingest/1.0 (publishing-compliance-offline-index)'
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

async function fetchWithRetry(url: string, init: RequestInit, retries = 6, timeoutMs = 40000): Promise<Response> {
  let lastErr: unknown
  for (let i = 0; i < retries; i++) {
    try {
      const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) })
      // 3xx（FLK WAF 的 307 重定向）不算失败：由调用方跟随；只有 >=400 才重试
      if (res.status >= 400) throw new Error(`HTTP ${res.status} ${url}`)
      return res
    } catch (e) {
      lastErr = e
      await sleep(800 * (i + 1) * (i + 1))
    }
  }
  throw lastErr
}

// ---------------------------------------------------------------- 1) 国家法律法规数据库（官方 API）

/**
 * FLK 站点在 WZWS WAF 之后：首次请求返回 307 + Set-Cookie(wzws_cid) + Location，需带 cookie 跟随重定向才拿到 200 JSON。
 * Node fetch 不自动存 cookie → 手工处理（带 cookie 重放一次）。
 */
async function flkPost(url: string, headers: Record<string, string>, body: string): Promise<{ status: number; json: unknown }> {
  let lastErr: unknown
  for (let attempt = 0; attempt < 8; attempt++) {
    try {
      let cookie = ''
      let cur = url
      for (let hop = 0; hop < 6; hop++) {
        const res = await fetchWithRetry(cur, { method: 'POST', headers: cookie ? { ...headers, Cookie: cookie } : headers, body, redirect: 'manual' })
        const sc = typeof res.headers.getSetCookie === 'function' ? res.headers.getSetCookie() : [res.headers.get('set-cookie') ?? '']
        const cid = sc.map((x) => /(wzws_cid=[^;]+)/.exec(x)?.[1] ?? '').find((x) => x.length > 0)
        if (cid) cookie = cid
        if (res.status >= 300 && res.status < 400) {
          const loc = res.headers.get('location') ?? cur
          cur = loc.startsWith('http') ? loc : `https://flk.npc.gov.cn${loc.startsWith('/') ? '' : '/'}${loc}`
          continue
        }
        const ct = (res.headers.get('content-type') ?? '').toLowerCase()
        const text = await res.text()
        // WAF 限流时会回 200 + HTML 挑战页（含 <!DOCTYPE html>）→ 退避重试（新会话 cookie）
        if (!ct.includes('json') && !text.trimStart().startsWith('{')) throw new Error(`flk non-JSON response (status ${res.status}, ct=${ct.slice(0, 40)})`)
        return { status: res.status, json: JSON.parse(text) }
      }
      throw new Error(`flk: too many redirects for ${url}`)
    } catch (e) {
      lastErr = e
      await sleep(1500 * (attempt + 1))
    }
  }
  throw lastErr
}

export interface FlkOfficialRow {
  bbbs: string
  title: string
  gbrq?: string
  sxrq?: string
  sxx?: number | null
  zdjgName?: string
  flxz?: string
  zdjgCodeId?: number
  flfgCodeId?: number
}

export async function fetchFlkOfficial(opts: { force?: boolean; cachePath?: string } = {}): Promise<{ rows: FlkOfficialRow[]; total: number; fetchedAt: string; fromCache: boolean }> {
  const cachePath = opts.cachePath ?? FLK_OFFICIAL_CACHE
  // 断点缓存：未抓完的 cache（total>rows.length 或 partial:true）会从已抓到的页继续（防限流中断重来）
  let rows: FlkOfficialRow[] = []
  let total = 0
  let partial = false
  if (!opts.force && existsSync(cachePath)) {
    const j = JSON.parse(readFileSync(cachePath, 'utf8')) as { rows?: FlkOfficialRow[]; total?: number; fetchedAt?: string; partial?: boolean; grandTotal?: number }
    if (Array.isArray(j.rows) && j.rows.length > 0) {
      rows = j.rows
      total = j.grandTotal ?? j.total ?? j.rows.length
      partial = j.partial === true
      if (!partial) return { rows, total: rows.length, fetchedAt: j.fetchedAt ?? '', fromCache: true }
    }
  }
  const url = 'https://flk.npc.gov.cn/law-search/search/list'
  const base = { searchRange: 1, sxrq: [], gbrq: [], searchType: 2, sxx: [] as number[], gbrqYear: [], flfgCodeId: [], zdjgCodeId: [], searchContent: '' }
  const headers = { 'Content-Type': 'application/json;charset=utf-8', Origin: 'https://flk.npc.gov.cn', Referer: 'https://flk.npc.gov.cn/', 'User-Agent': UA }
  const pageSize = 100
  const seen = new Set<string>(rows.map((r) => String(r.bbbs || `${r.title}::${r.gbrq ?? ''}`)))
  const save = (done: boolean): void => {
    mkdirSync(dirname(cachePath), { recursive: true })
    writeFileSync(cachePath, JSON.stringify({ source: '国家法律法规数据库（flk.npc.gov.cn 官方检索 API /law-search/search/list）', fetchedAt: new Date().toISOString(), grandTotal: total, total: rows.length, partial: !done, rows }), 'utf8')
  }
  const startPage = rows.length > 0 ? Math.floor(rows.length / pageSize) + 1 : 1
  for (let page = startPage; page <= 1000; page++) {
    const { json } = await flkPost(url, headers, JSON.stringify({ ...base, pageNum: page, pageSize }))
    const j = json as { total?: number; rows?: FlkOfficialRow[] }
    const batch = j.rows ?? []
    if (typeof j.total === 'number') total = j.total
    if (batch.length === 0) break
    for (const r of batch) {
      const k = String(r.bbbs || `${r.title}::${r.gbrq ?? ''}`)
      if (seen.has(k)) continue
      seen.add(k)
      rows.push(r)
    }
    if (rows.length >= total) break
    if (page % 10 === 0) { process.stderr.write(`[flk-official] page ${page}: ${rows.length}/${total}\n`); save(false) }
    await sleep(200)
  }
  save(true)
  return { rows, total: rows.length, fetchedAt: new Date().toISOString(), fromCache: false }
}

// ---------------------------------------------------------------- 2) 国家规章库（中国政府网 athena 网关）

/** 页面内置的 athena 应用公钥（RSA-1024，PKCS#1 v1.5）与待加密 appKey（来自 gjgzk 页面 bundle）。 */
const GJGZK_ATHENA_PUB = 'MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCWGTHvPbNkzQNxTJwSZbsgHKyLl/OK11kCZNmVVSFK3lUbmHgh7Ain1gdaf7G/ETh/wQm/9BAO/U36yWPizzlwHCUcWJXBRsY10PsnYIlBXH/cjqQaEbmEghxcjdYtLtkudoMfoMDiJk+tPC7UEZd8TI2u26vttNF++6tHi1HdeQIDAQAB'
const GJGZK_ATHENA_APPKEY_PLAIN = 'f8f49ea85885466598c5261f7f8607fb'
const GJGZK_ATHENA_APPNAME = '规章库'
const GJGZK_ATHENA_URL = 'https://sousuoht.www.gov.cn/athena/forward/16BEFE295A368744B016A3B58F2EA7F3CF8A5946EE6CFB7EE98938A538353125'

export interface GjgzkItem {
  documentId: string
  title: string
  url: string
  source: string
  time: string
  agencies: string | null
  content: string
}

export async function fetchGjgzkRules(opts: { force?: boolean; cachePath?: string } = {}): Promise<{ items: GjgzkItem[]; fromCache: boolean }> {
  const cachePath = opts.cachePath ?? GJGZK_CACHE
  const items: GjgzkItem[] = []
  if (!opts.force && existsSync(cachePath)) {
    for (const l of readFileSync(cachePath, 'utf8').split('\n')) {
      if (!l.trim()) continue
      try { items.push(JSON.parse(l) as GjgzkItem) } catch { /* 半截行忽略 */ }
    }
  }
  const pub = createPublicKey(`-----BEGIN PUBLIC KEY-----\n${GJGZK_ATHENA_PUB}\n-----END PUBLIC KEY-----`)
  const appKey = encodeURIComponent(publicEncrypt({ key: pub, padding: cryptoConstants.RSA_PKCS1_PADDING }, Buffer.from(GJGZK_ATHENA_APPKEY_PLAIN)).toString('base64'))
  const headers = {
    'Content-Type': 'application/json;charset=utf-8',
    athenaAppKey: appKey,
    athenaAppName: encodeURIComponent(GJGZK_ATHENA_APPNAME),
    Origin: 'https://www.gov.cn',
    Referer: 'https://www.gov.cn/zhengce/xxgk/gjgzk/index.htm',
    'User-Agent': UA,
  }
  const pageSize = 100
  const body = (pageNo: number): string => JSON.stringify({
    code: '18258ab0ac9', dataTypeId: '92', orderBy: 'time', searchBy: 'title', granularity: 'ALL', isSearchForced: 0,
    pageNo, pageSize: String(pageSize), advancedFilters: [], minimumShouldMatch: '100%', trackTotalHits: 'true', searchType: 'TERM', slop: 5,
  })
  const seen = new Set<string>(items.map((x) => x.documentId || `${x.title}::${x.url}`))
  let total = 0
  let pageCount = 0
  const saveGzk = (): void => {
    mkdirSync(dirname(cachePath), { recursive: true })
    writeFileSync(cachePath, items.map((x) => JSON.stringify(x)).join('\n') + '\n', 'utf8')
  }
  for (let page = items.length > 0 ? Math.floor(items.length / pageSize) + 1 : 1; page <= 1000; page++) {
    const res = await fetchWithRetry(GJGZK_ATHENA_URL, { method: 'POST', headers, body: body(page) })
    const j = (await res.json()) as { result?: { data?: { pager?: { total?: number; pageCount?: number }; middle?: { list?: Array<Record<string, unknown>> } } }; resultCode?: { code?: string | number } }
    const d = j.result?.data
    if (!d) throw new Error(`[gjgzk] API returned no data (code=${String(j.resultCode?.code)}): page ${page}`)
    total = d.pager?.total ?? total
    pageCount = d.pager?.pageCount ?? pageCount
    const list = d.middle?.list ?? []
    if (list.length === 0) break
    for (const raw of list) {
      const id = String(raw.documentId ?? raw.f_202291670697 ?? '')
      const title = String(raw.title ?? raw.f_202321360426 ?? '').trim()
      if (!title) continue
      const key = id || `${title}::${String(raw.url ?? '')}`
      if (seen.has(key)) continue
      seen.add(key)
      items.push({
        documentId: id,
        title,
        url: String(raw.url ?? raw.f_20232124962 ?? ''),
        source: String(raw.source ?? raw.f_202323394765 ?? '').trim(),
        time: String(raw.time ?? raw.f_20232151076 ?? '').trim(),
        agencies: raw.agencies === null || raw.agencies === undefined ? null : String(raw.agencies),
        content: String(raw.content ?? raw.f_202321758948 ?? raw.f_202321136868 ?? ''),
      })
    }
    if (items.length >= total) break
    if (page % 10 === 0) { process.stderr.write(`[gjgzk] page ${page}/${pageCount}: ${items.length}/${total}\n`); saveGzk() }
    await sleep(120)
  }
  saveGzk()
  return { items, fromCache: false }
}

// ---------------------------------------------------------------- 3) 国家行政法规库（司法部）

export interface XzfgItem {
  lawId: string
  title: string
  publishDate: string | null
  implementDate: string | null
  url: string
}

function parseXzfgPage(html: string): { items: XzfgItem[]; pageCount: number | null } {
  const items: XzfgItem[] = []
  const pageCountM = /id="page-count"\s+value="(\d+)"/.exec(html)
  const chunks = html.split('<li class="list-item">').slice(1)
  for (const chunk of chunks) {
    const block = chunk.slice(0, chunk.indexOf('<li class="list-item">') >= 0 ? chunk.indexOf('<li class="list-item">') : chunk.length)
    const link = /\/front\/law\/detail\?LawID=(\d+)">([^<]+)</.exec(block)
    if (!link) continue
    const pub = /(\d{4}-\d{2}-\d{2})\s*公布/.exec(block)
    const imp = /(\d{4}-\d{2}-\d{2})\s*施行/.exec(block)
    items.push({
      lawId: link[1]!,
      title: link[2]!.replace(/&amp;/g, '&').trim(),
      publishDate: pub ? pub[1]! : null,
      implementDate: imp ? imp[1]! : null,
      url: `https://xzfg.moj.gov.cn/front/law/detail?LawID=${link[1]!}`,
    })
  }
  return { items, pageCount: pageCountM ? Number.parseInt(pageCountM[1]!, 10) : null }
}

export async function fetchXzfgRules(opts: { force?: boolean; cachePath?: string } = {}): Promise<{ items: XzfgItem[]; fromCache: boolean }> {
  const cachePath = opts.cachePath ?? XZFG_CACHE
  if (!opts.force && existsSync(cachePath)) {
    const j = JSON.parse(readFileSync(cachePath, 'utf8')) as { items?: XzfgItem[] }
    if (Array.isArray(j.items) && j.items.length > 0) return { items: j.items, fromCache: true }
  }
  const items: XzfgItem[] = []
  const seen = new Set<string>()
  let pageCount = 1
  for (let page = 1; page <= 500; page++) {
    const res = await fetchWithRetry(`https://xzfg.moj.gov.cn/search2.html?PageIndex=${page}`, { headers: { 'User-Agent': UA, Referer: 'https://xzfg.moj.gov.cn/search2.html' } })
    const html = await res.text()
    const parsed = parseXzfgPage(html)
    if (parsed.pageCount !== null) pageCount = parsed.pageCount
    if (parsed.items.length === 0) break
    for (const it of parsed.items) {
      if (seen.has(it.lawId)) continue
      seen.add(it.lawId)
      items.push(it)
    }
    if (page >= pageCount) break
    if (page % 10 === 0) process.stderr.write(`[xzfg] page ${page}/${pageCount}: ${items.length}\n`)
    await sleep(120)
  }
  const fetchedAt = new Date().toISOString()
  mkdirSync(dirname(cachePath), { recursive: true })
  writeFileSync(cachePath, JSON.stringify({ source: '国家行政法规库（xzfg.moj.gov.cn，司法部）', fetchedAt, total: items.length, items }), 'utf8')
  return { items, fromCache: false }
}

// ---------------------------------------------------------------- CLI

async function main(): Promise<void> {
  const force = process.argv.includes('--force')
  const flk = await fetchFlkOfficial({ force })
  const active = flk.rows.filter((r) => r.sxx === 3).length
  process.stderr.write(`[flk-official] ${flk.fromCache ? 'cache' : 'fetched'}: total=${flk.rows.length} active(sxx=3)=${active}\n`)
  const gzk = await fetchGjgzkRules({ force })
  process.stderr.write(`[gjgzk] ${gzk.fromCache ? 'cache' : 'fetched'}: ${gzk.items.length} rules\n`)
  const xzfg = await fetchXzfgRules({ force })
  process.stderr.write(`[xzfg] ${xzfg.fromCache ? 'cache' : 'fetched'}: ${xzfg.items.length} administrative regulations\n`)
  process.stdout.write(JSON.stringify({ ok: true, flkTotal: flk.rows.length, flkActive: active, gjgzk: gzk.items.length, xzfg: xzfg.items.length }, null, 2) + '\n')
}

if (isMainModule(import.meta.url)) {
  main().catch((e) => {
    process.stderr.write(`fetch-official-k3 failed: ${e instanceof Error ? e.message : String(e)}\n`)
    process.exitCode = 1
  })
}
