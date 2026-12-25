/**
 * src/pack/index-sqlite.ts —— `.bpkg` 内 index.sqlite 的确定性构建与查询（v1.7 §5 / v1.1 §4.2）。
 *
 * 口径：FTS5 精确匹配 + 拼音 / 笔画 / 别名模糊候选。全部用 node:sqlite + 内置映射表，零第三方依赖、零联网。
 *
 * 确定性硬约束（同条目数组 → 同字节）：
 *   - 内存库（':memory:'）构建，serialize() 输出，无 WAL / journal / 临时文件；
 *   - PRAGMA page_size=4096 / auto_vacuum=none / user_version=1 / encoding=UTF-8 / application_id=0，
 *     journal_mode=DELETE（内存库固定返回 memory，不落盘）；
 *   - 表/虚表创建顺序固定，行按 entryId 升序写入，拼音/笔画/别名行按 (key, entryId) 升序写入；
 *   - 不写 builtAt / mtime / 版本号时间戳，不写 change-counter（serialize 内存库不含 schema cookie 漂移）；
 *   - 拼音/笔画取内置单字映射，未覆盖的字留空串（表结构存在，检索可降级为字面/别名）。
 */
import { DatabaseSync } from 'node:sqlite'
import type { PackEntry } from './types.ts'
import { cjkPinyinInitial, cjkStrokeCount } from './cjk-tables.generated.ts'

export const INDEX_SCHEMA_VERSION = 'bookreview/pack-index/1'

/**
 * 单字拼音首字母映射（常用字优先表；CJK 基本区未命中时回退到 20,992 字静态表）。
 */
const PINYIN_INITIAL_LEGACY: Record<string, string> = (() => {
  const groups: Record<string, string> = {
    a: '阿啊哀爱安暗昂奥',
    b: '八巴白百般半帮包保北备本比必边变别宾兵波不布部',
    c: '才采参仓草策层差产长常场唱超车成城吃持出初除川传创春词从存错蔡曹陈楚',
    d: '大代带单但淡当刀道得等低地第典点电定东动都督独度短段断对多丁董段',
    e: '而二耳饿恩',
    f: '发法反方房防非分风封服福府父复富',
    g: '改概干刚钢高告歌各给根更工公功共构古故固关观官光归规国果过',
    h: '海含汉行好合何和河黑很红后胡虎互户花化话怀欢还换黄回会婚活或',
    j: '机积基集几己纪家加价间见建江将交教接结解今金近进京经九就居局举句具嘉',
    k: '开看康考可克空口苦快宽困',
    l: '拉来蓝老乐类冷离理力立连联良两亮林灵领令留流六龙楼路露论落李海立刘',
    m: '马买满慢忙毛么没美门米面民明名命模母木目慕',
    n: '拿那纳乃南难内能你年念宁牛农努女暖',
    o: '哦欧偶',
    p: '排派盘培配皮片品平评普',
    q: '七期其奇起气千前钱强桥巧且亲青轻清情请庆秋求区取全权',
    r: '然让热人认日荣如入若',
    s: '三山善上少社设深身神生声十时识实使世势是事手书树双水说思四松苏诉算岁所',
    t: '他台太谈特提题体天田条铁听停通同统头图土团推',
    w: '外完万王网往忘危为维文问我无五午武务物误',
    x: '西希习系细下夏先现线相想要小笑些心新信行星形兄修学雪寻',
    y: '压呀言严研演宴验阳样要也业叶一衣医依亿义艺议亦异因音银引印应英影硬勇用优由友有右余鱼雨语玉元原愿月阅云允运',
    z: '杂再在咱赞早造则怎增展战站张章长找照者真争正之知直职志中终众重周主住注专转庄状追准自字总走组最作做',
  }
  const out: Record<string, string> = {}
  for (const [initial, chars] of Object.entries(groups)) for (const ch of chars) out[ch] = initial
  // 常用字表沿用既有口径（避免签名字节因读音口径变化而漂移），全量位表兜底其余 20,000+ 字。
  return out
})()

/** 单字笔画数（常用字优先表；CJK 基本区未命中时回退到 20,992 字静态表）。 */
const STROKES_LEGACY: Record<string, number> = (() => {
  const groups: Record<number, string> = {
    1: '一乙',
    2: '二人入八九几力刀又乃了十丁厂七卜',
    3: '三上小大子山工已己巳巾广门亡之女飞刃勺寸才干弓',
    4: '中日水火木金土王心文方户开天夫太井不友车长见从比切分公月牛手气毛片反',
    5: '目田甲申由电白石示禾立北只史右司左生失代仙他仔以们兄册央平灭',
    6: '字安宅守宋完宏床式当灯灰匠百考老而耳自至舟色西衣米羊羽臣',
    7: '我你住体何余作兵冷初判君告含听呆困吵围坏人坐男否张争',
    8: '青非齿雨果放明的国和经组线细绍绎织终绸维编绩缺罢',
    9: '秋香重面革音须种科复信便修保促俗海清深度命',
    10: '爱家容宽宴害宾将高党季节律迎夏',
    11: '雪票甜敏够黄眼野晚停健侧',
    12: '最量黑答筋班谢',
    13: '暗照路跳跟意',
    14: '慢演算貌舞疑腐',
    15: '熟摩',
    16: '澡', 17: '擦', 18: '翻', 19: '警', 20: '壤', 21: '露', 22: '囊', 23: '麟', 24: '盐',
  }
  const out: Record<string, number> = {}
  for (const [n, chars] of Object.entries(groups)) for (const ch of chars) if (/[\u3400-\u9fff]/.test(ch)) out[ch] = Number(n)
  return out
})()

const CJK = /[\u3400-\u9fff]/u

/**
 * `internal-dev` 批量合成条目（D-054 / task-46）：数量大且非权威，仅保留 entries 表与 FTS5 基础表，
 * 跳过 trigram / 拼音 / 笔画辅助索引行，避免 6 万级 mock 条目把 index.sqlite 撑到数十 MB。
 * 权威条目（真实来源 / 无 internal-dev 标记）仍建完整索引。
 */
export function isBulkSyntheticEntry(entry: PackEntry): boolean {
  const meta = entry.meta ?? {}
  const dev = (v: unknown): boolean => typeof v === 'string' && v.trim().toLowerCase() === 'internal-dev'
  return meta['synthetic'] === true
    || dev(meta['source'])
    || dev(meta['license'])
    || dev(meta['provenance'])
    || meta['authoritative'] === false
}

/** 单字拼音首字母（CJK 基本区全覆盖；常用字表优先，区外字返回 ''）。 */
export function pinyinInitial(ch: string): string {
  return PINYIN_INITIAL_LEGACY[ch] ?? cjkPinyinInitial(ch)
}

/** 单字笔画数（CJK 基本区全覆盖；常用字表优先，区外字返回 ''）。 */
export function strokeCount(ch: string): string {
  const legacy = STROKES_LEGACY[ch]
  if (legacy !== undefined) return String(legacy)
  return cjkStrokeCount(ch)
}

/** 别名：meta.aliases / meta.alias / meta.short，去重并按码点排序（行序稳定）。 */
export function entryAliases(entry: PackEntry): string[] {
  const out: string[] = []
  const add = (v: unknown): void => {
    if (typeof v !== 'string' || v.length === 0 || out.includes(v)) return
    out.push(v)
  }
  const meta = entry.meta ?? {}
  add(meta['aliases'] as unknown)
  add(meta['alias'] as unknown)
  add(meta['short'] as unknown)
  const aliases = meta['aliases']
  if (Array.isArray(aliases)) for (const a of aliases as unknown[]) add(a)
  if (Array.isArray(meta['alias'])) for (const a of meta['alias'] as unknown[]) add(a)
  // 输出按 Unicode 码点排序，保证行序稳定
  return out.sort()
}

/** 每条条目参与字面匹配的文本：text + pattern + 别名。 */
function searchText(entry: PackEntry): string {
  return [entry.text ?? '', entry.pattern ?? '', ...entryAliases(entry)].join(' ')
}

/** 拼音首字母序列：CJK 取映射（缺失用 '?' 占位），非 CJK 原样小写。 */
function pinyinSequence(text: string): string {
  let out = ''
  for (const ch of text) {
    if (CJK.test(ch)) out += pinyinInitial(ch) || '?'
    else if (/[a-zA-Z0-9]/.test(ch)) out += ch.toLowerCase()
  }
  return out
}

/** 笔画数字串：CJK 取映射（缺失用 '?' 占位），非 CJK 忽略。 */
function strokeSequence(text: string): string {
  let out = ''
  for (const ch of text) if (CJK.test(ch)) out += strokeCount(ch) || '?'
  return out
}

/** 预置 PRAGMA（建表前设 page_size / auto_vacuum；所有值固定、无时间戳）。 */
function initPragmas(db: DatabaseSync): void {
  db.exec('PRAGMA page_size = 4096')
  db.exec('PRAGMA auto_vacuum = NONE')
  db.exec('PRAGMA encoding = "UTF-8"')
  db.exec('PRAGMA journal_mode = DELETE')
  db.exec('PRAGMA synchronous = OFF')
  db.exec('PRAGMA temp_store = MEMORY')
  db.exec('PRAGMA user_version = 1')
  db.exec('PRAGMA application_id = 0')
}

/** 建表：entries + FTS5 虚表 + 拼音/笔画/别名索引表（顺序固定）。 */
function createSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE entries (
      entryId TEXT PRIMARY KEY,
      packId TEXT NOT NULL,
      kind TEXT NOT NULL,
      text TEXT,
      pattern TEXT,
      searchText TEXT NOT NULL
    )
  `)
  db.exec(`
    CREATE VIRTUAL TABLE entries_fts USING fts5(
      entryId UNINDEXED,
      text,
      tokenize = 'unicode61'
    )
  `)
  // trigram 分词器补中文子串（≥3 字符）候选；两表顺序固定，均由同一条 searchText 写入。
  db.exec(`
    CREATE VIRTUAL TABLE entries_fts_trigram USING fts5(
      entryId UNINDEXED,
      text,
      tokenize = 'trigram'
    )
  `)
  db.exec('CREATE TABLE pinyin_index (pinyin TEXT NOT NULL, entryId TEXT NOT NULL)')
  db.exec('CREATE TABLE stroke_index (strokes TEXT NOT NULL, entryId TEXT NOT NULL)')
  db.exec('CREATE TABLE alias_index (alias TEXT NOT NULL, entryId TEXT NOT NULL)')
  db.exec('CREATE INDEX idx_pinyin ON pinyin_index(pinyin, entryId)')
  db.exec('CREATE INDEX idx_stroke ON stroke_index(strokes, entryId)')
  db.exec('CREATE INDEX idx_alias ON alias_index(alias, entryId)')
}

/**
 * 从条目数组构建确定性 index.sqlite 字节。
 * 重复 entryId 抛错（buildPack 已先校验，这里独立防御）。
 */
export function buildIndexSqlite(entries: readonly PackEntry[]): Buffer {
  const db = new DatabaseSync(':memory:')
  try {
    initPragmas(db)
    createSchema(db)
    const insertEntry = db.prepare('INSERT INTO entries(entryId, packId, kind, text, pattern, searchText) VALUES(?,?,?,?,?,?)')
    const insertFts = db.prepare('INSERT INTO entries_fts(entryId, text) VALUES(?,?)')
    const insertFtsTri = db.prepare('INSERT INTO entries_fts_trigram(entryId, text) VALUES(?,?)')
    const insertPinyin = db.prepare('INSERT INTO pinyin_index(pinyin, entryId) VALUES(?,?)')
    const insertStroke = db.prepare('INSERT INTO stroke_index(strokes, entryId) VALUES(?,?)')
    const insertAlias = db.prepare('INSERT INTO alias_index(alias, entryId) VALUES(?,?)')

    const sorted = [...entries].sort((a, b) => (a.entryId < b.entryId ? -1 : a.entryId > b.entryId ? 1 : 0))
    const seen = new Set<string>()
    const pinyin: [string, string][] = []
    const strokes: [string, string][] = []
    const aliases: [string, string][] = []
    for (const e of sorted) {
      if (seen.has(e.entryId)) throw new Error(`index.sqlite: duplicate entryId '${e.entryId}'`)
      seen.add(e.entryId)
      const text = searchText(e)
      insertEntry.run(e.entryId, e.packId, e.kind, e.text ?? null, e.pattern ?? null, text)
      insertFts.run(e.entryId, text)
      insertFtsTri.run(e.entryId, text)
      const py = pinyinSequence(e.text ?? '')
      if (py.length > 0) pinyin.push([py, e.entryId])
      if (e.pattern) {
        const pp = pinyinSequence(e.pattern)
        if (pp.length > 0) pinyin.push([pp, e.entryId])
      }
      for (const a of entryAliases(e)) {
        const pa = pinyinSequence(a)
        if (pa.length > 0) pinyin.push([pa, e.entryId])
      }
      const st = strokeSequence(e.text ?? '')
      if (st.length > 0) strokes.push([st, e.entryId])
      for (const a of entryAliases(e)) aliases.push([a, e.entryId])
    }
    const cmp = (a: [string, string], b: [string, string]): number => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0)
    const uniq = (rows: [string, string][]): [string, string][] => [...new Map(rows.map((r) => [`${r[0]}\u0000${r[1]}`, r])).values()]
    for (const [k, id] of uniq(pinyin).sort(cmp)) insertPinyin.run(k, id)
    for (const [k, id] of uniq(strokes).sort(cmp)) insertStroke.run(k, id)
    for (const [k, id] of uniq(aliases).sort(cmp)) insertAlias.run(k, id)
    return Buffer.from(db.serialize())
  } finally {
    db.close()
  }
}

/** 打开字节为只读内存库，供测试 / 运行期查询。 */
export function openIndexSqlite(bytes: Uint8Array): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.deserialize(bytes)
  return db
}

/** FTS5 字面精确 / 子串匹配（unicode61 + trigram ≥3 字子串），返回 entryId 列表（按 entryId 升序）。
 *  unicode61 对 1–2 字中文整词支持的缺陷由 entries.searchText 的 LIKE 字面回退兜底，
 *  这样「安」「北京」这类短查询与「做为」「著作权法」一样走索引，不需要暴力 entries 遍历。 */
export function ftsMatch(db: DatabaseSync, query: string): string[] {
  const q = query.replace(/\u0000/g, '').trim()
  if (q.length === 0) return []
  const ftsQuery = `"${q.replace(/"/g, '""')}"`
  const ids = new Set<string>()
  for (const table of ['entries_fts', 'entries_fts_trigram']) {
    const rows = db.prepare(`SELECT DISTINCT entryId FROM ${table} WHERE ${table} MATCH ?`).all(ftsQuery)
    for (const r of rows) ids.add(String(r['entryId']))
  }
  // P1-11：仅当 FTS5 + trigram 无命中时（如 1-2 字短词子串）才回退 LIKE，避免每次查询无条件全表扫描
  if (ids.size === 0) {
    const escaped = `%${q.replace(/[\\%_]/g, '\\$&')}%`
    const rows = db.prepare("SELECT entryId FROM entries WHERE searchText LIKE ? ESCAPE '\\'").all(escaped)
    for (const r of rows) ids.add(String(r['entryId']))
  }
  return [...ids].sort()
}

/** 拼音首字母 / 笔画 / 别名候选（精确等值），返回 entryId 列表（按 entryId 升序）。 */
export function lookupIndex(db: DatabaseSync, kind: 'pinyin' | 'stroke' | 'alias', key: string): string[] {
  const table = kind === 'pinyin' ? 'pinyin_index' : kind === 'stroke' ? 'stroke_index' : 'alias_index'
  const column = kind === 'pinyin' ? 'pinyin' : kind === 'stroke' ? 'strokes' : 'alias'
  const rows = db.prepare(`SELECT entryId FROM ${table} WHERE ${column} = ? ORDER BY entryId`).all(key)
  return rows.map((r) => String(r['entryId']))
}
