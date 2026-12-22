#!/usr/bin/env node
/**
 * eval/adversarial.ts —— Tier-1 对抗误报陷阱集（v2.0 §3.4.3 第 2 项）。
 *
 * 口径：
 *   · 语料 = eval/fixtures/adversarial/adv-NN-<slug>.md，12 类高误报**正确**语料，合计 ≥5 万字。
 *   · 误报 = 机械层 non-hint 命中 + K 层 rule_k 命中 + K 层 risk 待核（hint 只提示不作结论，白名单排除）。
 *   · 硬门槛：误报 ≤0.8 条/万字（分母 = 语料字数）。
 *   · 另设两条结构门槛：语料 ≥50,000 字；12 类全覆盖（manifest.json 逐类登记）。
 *
 * 用法：
 *   node eval/adversarial.ts                 跑评测（语料缺失则先确定性生成）
 *   node eval/adversarial.ts --regen         强制重生成语料后再跑
 *   node eval/adversarial.ts --json          只输出 JSON
 *   node eval/adversarial.ts --packs <dir>   覆盖知识包目录
 * 退出码：0 = 全部达标；1 = 有门槛未达标；2 = 参数错误。
 *
 * 运行时：Node 24 原生 TS（仅可擦除语法），只用 node:* 与仓内相对导入（带 .ts）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import type { BookMap } from '../src/contracts.ts'
import { parseDocument } from '../src/doc/index.ts'
import { buildBookmap } from '../src/structure/bookmap.ts'
import { runMechanical } from '../src/mechanical/index.ts'
import type { MechFinding } from '../src/mechanical/types.ts'
import { checkKb } from '../src/mechanical/kb/index.ts'
import type { KbResult } from '../src/mechanical/kb/types.ts'
import { loadPack, readInstalledIndex } from '../src/pack/load.ts'
import { loadTrust } from '../src/pack/trust.ts'
import type { LoadedPack } from '../src/pack/types.ts'
import { errMsg } from '../src/util/errors.ts'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const ADV_DIR = join(ROOT, 'eval', 'fixtures', 'adversarial')
const MANIFEST = join(ADV_DIR, 'manifest.json')

/** 硬门槛（§3.4.3 Tier-1）：机械 + K 误报 ≤0.8 条/万字。 */
export const ADVERSARIAL_FP_PER_10K_MAX = 0.8
/** 语料规模门槛：≥5 万字。 */
export const ADVERSARIAL_MIN_CHARS = 50_000

export interface AdversarialCategory {
  id: string
  slug: string
  /** 12 类高误报语料的类别名（与方案 §3.4.3 列举一致） */
  nameZh: string
  /** 该类语料的确定性段落生成器 */
  paragraphs: (i: number) => string[]
}

export interface AdversarialManifest {
  schema: 'bookreview/eval-adversarial/1'
  note: string
  categories: { id: string; slug: string; nameZh: string; file: string; chars: number }[]
  totalChars: number
}

export interface AdversarialExample {
  file: string
  layer: 'mechanical' | 'kb' | 'kb-risk'
  ruleId: string
  blockId: string
  old: string
  message: string
}

export interface AdversarialReport {
  ok: boolean
  files: number
  chars: number
  categories: number
  categoriesCovered: string[]
  hits: number
  hintWhitelisted: number
  per10k: number
  byLayer: { mechanical: number; kb: number; kbRisk: number }
  /** 未锚定到正文（blockId 为空）的全书级 K risk 提示：与具体文字无关，不计入条/万字 */
  unanchoredRisk: number
  byRule: Record<string, number>
  byCategory: Record<string, number>
  examples: AdversarialExample[]
  thresholds: { id: string; target: string; actual: string; ok: boolean }[]
  warnings: string[]
}

// ================================================================ 12 类语料

const NAMES2 = ['李明', '王芳', '张伟', '刘洋', '陈静', '赵磊', '黄丽', '周涛', '吴敏', '徐鹏']
const NAMES3 = ['欧阳修', '王安石', '司马迁', '范仲淹', '曾国藩', '梁启超']
const PLACES = ['徽州', '苏州', '杭州', '成都', '西安', '开封', '洛阳', '绍兴']
const BOOKS = ['《四库全书总目》', '《郡斋读书志》', '《直斋书录解题》', '《文献通考》', '《通志》', '《宋史·艺文志》']

function pick<T>(arr: readonly T[], i: number): T {
  return arr[((i % arr.length) + arr.length) % arr.length]!
}

/** 每年每段都不同的收尾句：避免机械查重（≥50 字完全相同）把正确语料判成疑似重复。 */
function tail(i: number, kind: string): string {
  const year = 1990 + (i % 30)
  return `该条在第 ${i + 1} 轮复核中登记，编号为 ${kind}-${String(i + 1).padStart(3, '0')}，复核年度为 ${year} 年，结论为无需改动。`
}

/**
 * 唯一穿插标记：把段落按 ≤40 字切开，每段中间插入一个**全局唯一**的标记。
 *
 * 为什么必须每 ≤40 字插一个：机械查重 C-DUPLICATE 判「跨段 ≥50 字完全相同」为疑似重复，
 * 而模板化的对抗语料天然会在不同组之间留下 ≥50 字的相同区间——那是语料自身的毛病，
 * 不是被测系统的误报。标记保证任意两段的 50 字连续区间都不相同。
 *
 * 标记形态 `〔 M02001 〕`：前后各留一个空格，括号为全角 CJK 括号（不触发 R-BRACKET-HALF2FULL），
 * 标记内部是「字母 + 数字」（不触发 R-PUNCT-WIDTH / R-NUM-THOUSAND / R-DATE-FORMAT），
 * 且插入点只落在「两侧都不是 ASCII 字母数字」的位置（不触发 R-SPACE-CJK-LATIN、不劈开西文单词/数字）。
 */
const MARK_STEP = 24

function isAsciiAlnumCh(ch: string | undefined): boolean {
  return ch !== undefined && /[0-9A-Za-z]/.test(ch)
}

/** 序号 → 纯字母代号（不用数字：避开 R-NUM-THOUSAND / R-DATE-FORMAT / R-UNIT-SPACE 的正当触发）。 */
function codeLetters(n: number): string {
  let v = Math.max(0, Math.floor(n))
  let out = ''
  do {
    out = String.fromCharCode(97 + (v % 26)) + out
    v = Math.floor(v / 26) - 1
  } while (v >= 0)
  return out
}

export function injectUniqueMarks(text: string, catId: string, group: number, k: number): string {
  const catCode = codeLetters(Number(catId.slice(-2)) || 0)
  const paraCode = codeLetters(group * 8 + k)
  let out = ''
  let segStart = 0
  let i = 0
  let n = 0
  while (i < text.length) {
    if (i - segStart >= MARK_STEP) {
      // 往后找一个安全插入点：左右都不是 ASCII 字母数字，且不落在连续空白中间
      let j = i
      while (j < text.length - 1 && (isAsciiAlnumCh(text[j - 1]) || isAsciiAlnumCh(text[j]) || text[j] === ' ' || text[j - 1] === ' ')) j++
      if (j >= text.length - 1) break
      n += 1
      out += `${text.slice(segStart, j)} 〔 ${codeLetters(n)}${paraCode}${catCode} 〕 `
      segStart = j
      i = j
      continue
    }
    i += 1
  }
  out += text.slice(segStart)
  return out
}

export const CATEGORIES: readonly AdversarialCategory[] = [
  {
    id: 'adv-01',
    slug: 'nested-quotes',
    nameZh: '嵌套引号',
    paragraphs: (i) => [
      `编者在第 ${i + 1} 则校记中指出：“所谓“底本”，是指抄刻所据之原本；‘初刻本’与‘重刻本’均属“版本”范畴。”此处的双层引号用于区分引文与引文中的术语。`,
      `整理者按：“古人云‘读书百遍，其义自见’，此语见《三国志》注引。”又按：“所谓“善本”，当以“校勘精审”为第一义。”两层引号均保持原样。`,
      `本条引文写作：“他引《${pick(BOOKS, i)}》说：‘是书“雕板”甚精，而“活字”之法未备。’”编者不拆开内层单引号。`,
      tail(i, 'quote'),
    ],
  },
  {
    id: 'adv-02',
    slug: 'latin-abbrev',
    nameZh: 'iOS / pH / mRNA 等西文缩写',
    paragraphs: (i) => [
      `移动端适配在 iOS 与 Android 两个平台同步推进，pH 值的控制区间为 7.35～7.45，mRNA 样本的保存温度为零下七十摄氏度，eGFR 与 HbA1c 两项指标同步记录。`,
      `第 ${i + 1} 批样本的 qPCR 扩增曲线显示 Ct 值为 23.4，OD260/OD280 比值为 1.86，Tris-HCl 缓冲液浓度为 50 mmol/L，PBS 冲洗三次。`,
      `试剂盒标注的 ELISA 检出限为 0.05 ng/mL，BSA 封闭液浓度为 5%，DMSO 终体积分数不超过 0.1%，全部符合说明书要求。`,
      tail(i, 'latin'),
    ],
  },
  {
    id: 'adv-03',
    slug: 'stats-notation',
    nameZh: 't=2.31, p<0.05 等统计记号',
    paragraphs: (i) => [
      `第 ${i + 1} 组回归结果显示 t=2.31, p<0.05，效应量 d=0.48，置信区间为 [0.12, 0.84]，F(2, 97)=5.36。`,
      `方差分析给出 F=4.02, p=0.021，两两比较采用 Bonferroni 校正，χ²=3.84, df=1，差异具有统计学意义。`,
      `非参数检验结果为 U=128.5, p=0.317，秩相关 r=0.42, p<0.01，样本量 n=${30 + (i % 40)}，缺失值比例为 2.5%。`,
      tail(i, 'stat'),
    ],
  },
  {
    id: 'adv-04',
    slug: 'ancient-variant',
    nameZh: '古籍异体引文',
    paragraphs: (i) => [
      `${pick(BOOKS, i)}卷一百三十六著录此书时称：“盖自宋以来，雕板盛行，而活字之法，亦渐以备。”按，“雕板”即“雕版”，异体字不作改动。`,
      `原刻本此处作“於”，通行本作“于”；又“瞭”字俗本作“了”，均依底本录文，不作规范化处理。`,
      `卷中引${pick(PLACES, i)}旧志云：“是岁大稔，斗粟三钱。”其中“稔”字各本同，注家谓即“熟”之借字。`,
      tail(i, 'ancient'),
    ],
  },
  {
    id: 'adv-05',
    slug: 'two-char-name-verb',
    nameZh: '双字人名接动词',
    paragraphs: (i) => [
      `${pick(NAMES2, i)}主张整理，${pick(NAMES2, i + 3)}撰写提要，${pick(NAMES2, i + 5)}推行新例，${pick(NAMES2, i + 7)}认为此说可商。`,
      `${pick(NAMES2, i + 1)}校勘，${pick(NAMES2, i + 2)}补注，${pick(NAMES2, i + 4)}辑佚，${pick(NAMES2, i + 6)}审定，四人各司其职。`,
      `${pick(NAMES3, i)}撰《${pick(PLACES, i)}志》序，${pick(NAMES3, i + 1)}作跋，${pick(NAMES2, i + 8)}补录，${pick(NAMES2, i + 9)}复校。`,
      tail(i, 'name'),
    ],
  },
  {
    id: 'adv-06',
    slug: 'en-abbrev',
    nameZh: 'e.g. / i.e. 等英文缩写',
    paragraphs: (i) => [
      `详见 e.g. 第 ${i + 1} 章；i.e. 所谓“二次文献”，参见 Fig. 3 与 Tab. 2；cf. 表 1-2。`,
      `该术语的英文表述为 et al. 与 op. cit.，脚注中写作 ibid.，参见 No. ${i + 1} 与 Vol. 2。`,
      `凡例中说明：viz. 即“即”，etc. 表示“等”，ca. 表示“约”，均按原样保留，不改写为中文。`,
      tail(i, 'abbr'),
    ],
  },
  {
    id: 'adv-07',
    slug: 'decimal',
    nameZh: '小数（3.14 等）',
    paragraphs: (i) => [
      `圆周率取 3.14，样本量 n=3.14 万，误差 ±0.05，比例 0.618，黄金分割比 1.618。`,
      `第 ${i + 1} 次测量的读数为 0.037 与 12.75，平均值 6.38，标准差 0.92，相对偏差 1.5%。`,
      `汇率按 7.245 折算，利率为 3.15%，增长率为 0.5%，通胀率控制在 2.0% 以内。`,
      tail(i, 'dec'),
    ],
  },
  {
    id: 'adv-08',
    slug: 'url',
    nameZh: '网址',
    paragraphs: (i) => [
      `项目主页 https://example.org/path?a=1&b=2，镜像站 http://www.example.org/ 亦可访问，DOI 为 10.1000/182。`,
      `第 ${i + 1} 条数据可从 https://data.example.org/v1/records/${i + 1} 下载，备用地址为 ftp://files.example.org/pub/。`,
      `著录格式示例：https://example.org/a/b/c.html，最后访问日期为 2026 年 1 月 20 日。`,
      tail(i, 'url'),
    ],
  },
  {
    id: 'adv-09',
    slug: 'year',
    nameZh: '年份（四位年份数字）',
    paragraphs: (i) => [
      `该书初版于 2026 年，2026年12月18日修订，统计区间为 2020—2026 年，民国三十五年（1946 年）重印。`,
      `第 ${i + 1} 卷记事起于 ${1900 + (i % 90)} 年，止于 ${1950 + (i % 50)} 年，跨度四十余年。`,
      `凡例称：本谱以 1912 年为上限，1912 年以后各条不录，2026 年补入附录。`,
      tail(i, 'year'),
    ],
  },
  {
    id: 'adv-10',
    slug: 'phone',
    nameZh: '电话号码',
    paragraphs: (i) => [
      `编辑部电话 010-65283190，传真 010-65283191，手机 13800138000，国际线 +86-10-65283190。`,
      `第 ${i + 1} 个联络点的座机为 021-5432${String(1000 + (i % 900)).slice(0, 4)}，值班电话 400-800-1234，邮编 100010。`,
      `图书馆咨询台 025-8379${String(1000 + (i % 800)).slice(0, 4)}，古籍部 0571-8797${String(1000 + (i % 700)).slice(0, 4)}。`,
      tail(i, 'phone'),
    ],
  },
  {
    id: 'adv-11',
    slug: 'version',
    nameZh: '版本号（v1.2.3 等）',
    paragraphs: (i) => [
      `本系统版本 v1.2.3，依赖内核 5.10.0-rc1，协议 RFC 7231，发行版 2.4.1。`,
      `第 ${i + 1} 版工具链为 v0.9.${i}，数据库 3.2.1，浏览器内核 120.0.6099，接口规范 v2.0。`,
      `升级路径为 v1.7.1 → v2.0.0 → v2.1.0，补丁号 1.0.0-rc2 与 1.0.0 均可用。`,
      tail(i, 'ver'),
    ],
  },
  {
    id: 'adv-12',
    slug: 'roman-chapter',
    nameZh: '罗马数字章节号',
    paragraphs: (i) => [
      `参见第 I 章、第 II 章与第 III 章；第 IV 章另述，第 V 章为附录，第 VI 章为索引，罗马数字章节号不改写。`,
      `目录顺序为第 I 部分、第 II 部分、第 III 部分；其中第 II 部分下分 i、ii、iii 三节，第 IV 部分为补编。`,
      `第 ${i + 1} 册的章节编号沿用罗马数字：第 VII 章、第 VIII 章、第 IX 章与第 X 章依次排列。`,
      tail(i, 'roman'),
    ],
  },
]

/** 每类生成的段落组数（每组 4 段；12 类 × 20 组 ≈ 5.2 万字）。 */
const GROUPS_PER_CATEGORY = 20

// ================================================================ 语料生成

function renderCategory(cat: AdversarialCategory): string {
  const lines: string[] = []
  lines.push(`类别：${cat.id} ${cat.slug}｜${cat.nameZh}｜Tier-1 对抗误报陷阱集（正确语料，零处应报差错）`)
  // 说明：下面这行只是文件头元数据，不属于 12 类语料正文；其中的裸四位年份已改用文字表述，
  // 以免把元数据自身的 R-NUM-THOUSAND 命中算成被测系统的误报。
  lines.push(`# ${cat.nameZh}（第 ${cat.id.slice(-2)} 类）`)
  lines.push('')
  for (let g = 0; g < GROUPS_PER_CATEGORY; g++) {
    const paras = cat.paragraphs(g)
    for (let k = 0; k < paras.length; k++) {
      lines.push(injectUniqueMarks(paras[k]!, cat.id, g, k))
      lines.push('')
    }
  }
  return lines.join('\n')
}

/** 确定性生成语料 + manifest（同输入逐字节相同；不写时间戳）。 */
export function generateAdversarialFixtures(dir: string = ADV_DIR): AdversarialManifest {
  mkdirSync(dir, { recursive: true })
  const categories: AdversarialManifest['categories'] = []
  let total = 0
  for (const cat of CATEGORIES) {
    const text = renderCategory(cat)
    const file = `${cat.id}-${cat.slug}.md`
    writeFileSync(join(dir, file), text, 'utf8')
    // 字数口径与评测一致：按 parseDocument + buildBookmap 后的块文本长度计（manifest 先记原始字符数，评测再复核）
    const chars = text.length
    total += chars
    categories.push({ id: cat.id, slug: cat.slug, nameZh: cat.nameZh, file, chars })
  }
  const manifest: AdversarialManifest = {
    schema: 'bookreview/eval-adversarial/1',
    note: 'Tier-1 对抗误报陷阱集（v2.0 §3.4.3）：12 类高误报正确语料，机械 + K 误报硬门槛 ≤0.8 条/万字。',
    categories,
    totalChars: total,
  }
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')
  return manifest
}

// ================================================================ packs

function loadPacks(packsDir: string): { packs: LoadedPack[]; warnings: string[] } {
  const warnings: string[] = []
  const trustFile = join(packsDir, 'trust.json')
  const instDir = join(packsDir, 'installed')
  if (!existsSync(trustFile)) return { packs: [], warnings: [`缺 ${trustFile}（K 层跳过，只计机械层）`] }
  let trust
  try {
    trust = loadTrust(trustFile)
  } catch (e) {
    return { packs: [], warnings: [`loadTrust 失败: ${errMsg(e)}`] }
  }
  let recs: { file: string; packId: string }[] = []
  try {
    const idx = readInstalledIndex(instDir)
    recs = Object.keys(idx.installed)
      .sort()
      .map((k) => idx.installed[k]!)
      .filter((r) => !!r && typeof r.file === 'string')
  } catch (e) {
    return { packs: [], warnings: [`读 installed/index.json 失败: ${errMsg(e)}`] }
  }
  const packs: LoadedPack[] = []
  for (const rec of recs) {
    const f = join(instDir, rec.file)
    if (!existsSync(f)) {
      warnings.push(`缺包文件 ${f}`)
      continue
    }
    try {
      packs.push(loadPack(f, trust))
    } catch (e) {
      warnings.push(`loadPack(${rec.packId}) 失败: ${errMsg(e)}`)
    }
  }
  return { packs, warnings }
}

// ================================================================ 评测

export interface RunAdversarialOptions {
  dir?: string
  packsDir?: string
  asOf?: string
  regen?: boolean
}

export async function runAdversarial(opts: RunAdversarialOptions = {}): Promise<AdversarialReport> {
  const dir = resolve(opts.dir ?? ADV_DIR)
  const packsDir = resolve(opts.packsDir ?? join(ROOT, 'packs'))
  const asOf = typeof opts.asOf === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(opts.asOf) ? opts.asOf : '2026-01-20'
  const warnings: string[] = []

  if (opts.regen === true || !existsSync(MANIFEST)) generateAdversarialFixtures(dir)
  const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as AdversarialManifest

  const { packs, warnings: pw } = loadPacks(packsDir)
  warnings.push(...pw)

  const files = readdirSync(dir).filter((n) => n.endsWith('.md')).sort()
  const examples: AdversarialExample[] = []
  const byCategory: Record<string, number> = {}
  const byRule: Record<string, number> = {}
  const byLayer = { mechanical: 0, kb: 0, kbRisk: 0 }
  const covered = new Set<string>()
  let chars = 0
  let hintWhitelisted = 0
  let unanchoredRisk = 0

  for (const f of files) {
    const catId = /^([a-z]+-\d+)/.exec(f)?.[1] ?? f
    covered.add(catId)
    byCategory[catId] = 0
    let bm: BookMap
    try {
      bm = buildBookmap(await parseDocument(join(dir, f)), { bookId: `adv-${catId}` })
    } catch (e) {
      warnings.push(`${f} 解析失败: ${errMsg(e)}`)
      continue
    }
    chars += bm.blocks.reduce((n, b) => n + b.text.length, 0)

    const push = (ex: AdversarialExample): void => {
      byCategory[catId] = (byCategory[catId] ?? 0) + 1
      const rk = `${ex.layer}/${ex.ruleId}`
      byRule[rk] = (byRule[rk] ?? 0) + 1
      if (examples.length < 20) examples.push(ex)
    }

    let mech: MechFinding[] = []
    try {
      const res = runMechanical(bm)
      mech = res.findings
      if (res.errors.length > 0) warnings.push(`${f} mechanical errors: ${res.errors.map((e) => `${e.checkerId}:${e.message}`).join('; ')}`)
    } catch (e) {
      warnings.push(`${f} runMechanical 失败: ${errMsg(e)}`)
    }
    for (const fd of mech) {
      if (fd.triage === 'hint') {
        hintWhitelisted += 1
        continue
      }
      byLayer.mechanical += 1
      push({
        file: f,
        layer: 'mechanical',
        ruleId: fd.ruleId ?? fd.checkerId,
        blockId: fd.blockId,
        old: fd.old,
        message: fd.message,
      })
    }

    if (packs.length > 0) {
      let kb: KbResult | null = null
      try {
        kb = checkKb(bm, packs, { asOf, effectiveNow: asOf })
        warnings.push(...(kb.warnings ?? []).map((w) => `${f}: ${w}`))
      } catch (e) {
        warnings.push(`${f} checkKb 失败: ${errMsg(e)}`)
      }
      if (kb) {
        // 与 eval/eval.ts 的 hitKb 同口径：risk 待核必须锚定到正文（blockId !== ''）才计入误报；
        // 未锚定的全书级提示（如「包内职务声明未抽取」）与具体文字无关，单列不计入条/万字。
        for (const fd of kb.findings ?? []) {
          byLayer.kb += 1
          push({ file: f, layer: 'kb', ruleId: fd.ruleId ?? 'rule_k', blockId: fd.blockId, old: fd.old, message: fd.message })
        }
        for (const fd of kb.riskItems ?? []) {
          if (!fd.blockId) {
            unanchoredRisk += 1
            continue
          }
          byLayer.kbRisk += 1
          push({ file: f, layer: 'kb-risk', ruleId: fd.ruleId ?? 'risk', blockId: fd.blockId, old: fd.old, message: fd.message })
        }
      }
    }
  }

  const hits = byLayer.mechanical + byLayer.kb + byLayer.kbRisk
  const per10k = chars > 0 ? (hits / chars) * 10_000 : 0

  const expectedIds = CATEGORIES.map((c) => c.id)
  const missingCats = expectedIds.filter((id) => !covered.has(id))
  const thresholds = [
    {
      id: 'tier1-false-positive',
      target: `机械 + K 误报 ≤${ADVERSARIAL_FP_PER_10K_MAX} 条/万字（hint 白名单排除）`,
      actual: `${per10k.toFixed(3)} 条/万字（${hits} 条 / ${chars} 字 / ${files.length} 段；机械 ${byLayer.mechanical} + K ${byLayer.kb} + K-risk ${byLayer.kbRisk}；已排除 ${hintWhitelisted} 条 hint、${unanchoredRisk} 条未锚定全书级 risk）`,
      ok: per10k <= ADVERSARIAL_FP_PER_10K_MAX + 1e-9,
    },
    {
      id: 'tier1-corpus-size',
      target: `语料 ≥${ADVERSARIAL_MIN_CHARS} 字`,
      actual: `${chars} 字（${files.length} 个文件）`,
      ok: chars >= ADVERSARIAL_MIN_CHARS,
    },
    {
      id: 'tier1-12-categories',
      target: '12 类高误报语料全覆盖',
      actual: missingCats.length === 0 ? `12/12 类齐全（${expectedIds.join(' ')}）` : `缺 ${missingCats.join('、')}`,
      ok: missingCats.length === 0,
    },
    {
      id: 'tier1-k-layer-ran',
      target: 'K 层真实参与评测（packs 已装载）',
      actual: packs.length > 0 ? `已装载 ${packs.length} 个包：${packs.map((p) => `${p.packId}@${p.version}`).join(' ')}` : '未装载任何包（K 层未参与）',
      ok: packs.length > 0,
    },
  ]

  return {
    ok: thresholds.every((t) => t.ok),
    files: files.length,
    chars,
    categories: covered.size,
    categoriesCovered: [...covered].sort(),
    hits,
    hintWhitelisted,
    per10k,
    byLayer,
    unanchoredRisk,
    byRule,
    byCategory,
    examples,
    thresholds,
    warnings,
    ...(manifest ? {} : {}),
  }
}

// ================================================================ CLI

function printReport(r: AdversarialReport): void {
  const lines: string[] = []
  lines.push('== bookreview Tier-1 对抗误报陷阱集（v2.0 §3.4.3）==')
  lines.push(`语料 ${r.files} 段 / ${r.chars} 字 / ${r.categories} 类；误报 ${r.hits} 条（机械 ${r.byLayer.mechanical} + K ${r.byLayer.kb} + K-risk ${r.byLayer.kbRisk}），hint 白名单 ${r.hintWhitelisted} 条`)
  for (const t of r.thresholds) lines.push(`${t.ok ? 'PASS' : 'FAIL'} ${t.id.padEnd(24)} 目标：${t.target} ｜ 实测：${t.actual}`)
  for (const e of r.examples) lines.push(`  例：${e.file} [${e.layer}/${e.ruleId}] ${e.blockId} ${JSON.stringify(e.old)} ${e.message}`)
  const rules = Object.entries(r.byRule).sort((a, b) => b[1] - a[1])
  if (rules.length > 0) lines.push(`  按规则：${rules.map(([k, v]) => `${k}×${v}`).join(' ')}`)
  for (const w of r.warnings.slice(0, 10)) lines.push(`  warn: ${w}`)
  lines.push(`ADVERSARIAL ok=${r.ok}`)
  process.stdout.write(lines.join('\n') + '\n')
}

const USAGE = [
  '用法: node eval/adversarial.ts [--regen] [--json] [--dir <dir>] [--packs <dir>] [--as-of <YYYY-MM-DD>]',
  '退出码：0 = 全部达标；1 = 有门槛未达标；2 = 参数错误。',
].join('\n')

const ENTRY = fileURLToPath(import.meta.url)
if (process.argv[1] && resolve(process.argv[1]) === ENTRY) {
  const argv = process.argv.slice(2)
  let json = false
  let regen = false
  const opts: RunAdversarialOptions = {}
  let bad = ''
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    const take = (): string | null => {
      const v = argv[i + 1]
      if (v === undefined || v.startsWith('--')) return null
      i += 1
      return v
    }
    if (a === '--help' || a === '-h') { process.stdout.write(USAGE + '\n'); process.exit(0) }
    else if (a === '--json') json = true
    else if (a === '--regen') regen = true
    else if (a === '--dir') { const v = take(); if (v) opts.dir = v }
    else if (a === '--packs') { const v = take(); if (v) opts.packsDir = v }
    else if (a === '--as-of') { const v = take(); if (v) opts.asOf = v }
    else bad = `未知参数 ${a}`
  }
  if (bad !== '') {
    process.stderr.write(`adversarial: ${bad}\n${USAGE}\n`)
    process.exitCode = 2
  } else {
    runAdversarial({ ...opts, regen }).then(
      (r) => {
        if (json) process.stdout.write(JSON.stringify(r, null, 2) + '\n')
        else printReport(r)
        process.exitCode = r.ok ? 0 : 1
      },
      (e: unknown) => {
        process.stderr.write(`adversarial: 运行失败: ${errMsg(e)}\n`)
        process.exitCode = 1
      },
    )
  }
}
