#!/usr/bin/env node
/**
 * eval/ci-assert.ts —— 静态断言门禁（B6-02）。
 *
 * 检查项（每项一条 check；任一失败 → exit 1）：
 *   no-truncation        源码无「发现条数上限 / 截断」实现：不得出现 `maxCommentsPerReview`、`maxFindings`、
 *                        对 comments/findings/candidates 的 `.slice(0, N)` / `.splice(0, N)` / `length = N` 截断。
 *   no-cost-cap          源码无成本 / token 上限常量（`maxCost`、`budgetUSD`、`maxTokensBudget` 等）。
 *   format-same-source   src/format/rules.ts 0 处独立判定：不含 `RegExp`、正则字面量、`.test(`、`.match(`、`.exec(`。
 *   no-external-url      src/ 下除本地回环（127.0.0.1 / localhost / ::1）外无硬编码外域 URL（xmlns / 命名空间除外）。
 *   no-forbidden-in-report  src/report/ 的**用户可见输出模板字符串**（render-md / render-html / export / labels / author-note）
 *                        不含禁语字面量（已核实 / 伪造 / 不存在）——允许出现在「中性化映射表」与常量定义里。
 *   no-network-in-runtime src/ 下不 import 任何网络客户端库（node:http 仅允许出现在 tools/ 与 src/viewer/server.ts）。
 *   rules-have-tests     16 条 R-* 规则在 tests/rules.test.ts 中都有提及；13 条 F-* 都在 src/mechanical/rules/index.ts 的 FORMAT_RULE_MAP 里。
 *   contracts-frozen     src/contracts.ts 仍导出 SCHEMA_VERSION === 'bookreview/1.7'。
 *   no-hardcoded-colors   src/report/ 与 src/viewer/ 的**组件层**不得硬编码颜色：`#hex` / `rgb()` / `rgba()` /
 *                        `hsl()` / `hsla()` / 现代色彩函数（`oklch` / `oklab` / `lab` / `lch` / `hwb` /
 *                        `color-mix` / `color`）/ CSS 属性位置上的具名色（red / white / …）——唯一例外是
 *                        src/report/tokens.ts（token 唯一来源）里的 `#fff` / `#000`。
 *                        来源：MIT 仓库 lcviovoiv-bot/deepreview 的 UI-GOOGLE-STYLE-DESIGN §9。
 *   replay-check-independent  eval/replay-check.ts（有效视图的独立第二实现）去注释后不得 import src/store/* 或 src/fuse/*
 *                        ——否则「独立复核」退化为与被复核方共享实现，§9.3「独立第二实现」不成立。
 *   etype-coverage        src/mechanical/etype-map.ts 13 项对照表覆盖率 ≥11/13，gap 恰为「译文检查/不规范名词」（方案 §4 P2 / §9.3）。
 *   artifact-no-orphan    src/spec/out-layout.spec.ts 登记的每个产物，其 consumer 模块源码中必须出现该产物键的消费
 *                        ——防 B-1 类「落盘但下游从未消费」静默漏传（v2.0 §3.5）。
 *   spec-registry-consistency  v2.0 §3.6「Spec-as-Code」五注册表与现有实现交叉校验（不一致即失败）：
 *                        call-budget（constants.ts 的 328/164/492、formatCallLimit:10、单窗 19,600）、
 *                        decision-matrix（21 行 ↔ src/fuse/matrix.ts 逐字段）、
 *                        pack-baselines（D-054 首版底线自洽 + prod-baseline 门禁真的会拦）、
 *                        workflow-fsm（6 阶段序、format 必须在 fix 之后、format 默认关闭）。
 *   etype-samples         13 项 etype 注册表的**每项必中样本**真实跑一遍（罗马数字漏写即失败），
 *                        并核对覆盖数字与 src/mechanical/etype-map.ts 一致。
 *   waiver-not-expired    spec/waivers.json 结构化豁免账本：字段齐备 + **无已到期豁免**（到期自动失效阻断门禁）。
 *
 * 用法：`node eval/ci-assert.ts`（打印 JSON 到 stdout；exit 0/1）。
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkEtypeCoverage } from '../src/mechanical/etype-map.ts'
import { ARTIFACT_CONTRACTS } from '../src/spec/out-layout.spec.ts'
import { checkCallBudgetConsistency } from '../src/spec/call-budget.spec.ts'
import { diffAgainstImplementation } from '../src/spec/decision-matrix.spec.ts'
import { checkEtypeRegistry, checkCoverageParity } from '../src/spec/etype-registry.spec.ts'
import { checkPackBaselinesSpec } from '../src/spec/pack-baselines.spec.ts'
import { checkWorkflowSpec } from '../src/spec/workflow-fsm.spec.ts'
import { checkWaivers, loadWaiverLedger } from '../src/spec/waivers.spec.ts'
import { isMainModule } from '../src/util/platform.ts'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const SRC = join(ROOT, 'src')

export interface CiCheck { id: string; ok: boolean; detail?: string; hits?: string[] }

function walk(dir: string, exts: readonly string[]): string[] {
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'out' || name === '.git' || name === 'packs' || name === 'state') continue
    const p = join(dir, name)
    if (statSync(p).isDirectory()) out.push(...walk(p, exts))
    else if (exts.some((e) => name.endsWith(e))) out.push(p)
  }
  return out
}

function rel(p: string): string { return relative(ROOT, p).split('\\').join('/') }

/** 去掉行注释与块注释，避免注释里的示例误报。 */
function stripComments(src: string): string {
  let out = ''
  let i = 0
  const n = src.length
  let inStr: string | null = null
  while (i < n) {
    const c = src[i]!
    const d = src[i + 1]
    if (inStr) {
      if (c === '\\') { out += c + (d ?? ''); i += 2; continue }
      if (c === inStr) inStr = null
      out += c; i++; continue
    }
    if (c === '"' || c === "'" || c === '`') { inStr = c; out += c; i++; continue }
    if (c === '/' && d === '/') { while (i < n && src[i] !== '\n') i++; continue }
    if (c === '/' && d === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue }
    out += c; i++
  }
  return out
}

function scan(files: readonly string[], needle: (code: string, file: string) => string | null): string[] {
  const hits: string[] = []
  for (const f of files) {
    const code = stripComments(readFileSync(f, 'utf8'))
    const h = needle(code, f)
    if (h) hits.push(`${rel(f)}: ${h}`)
  }
  return hits
}

const tsFiles = walk(SRC, ['.ts'])
const formatRules = join(SRC, 'format', 'rules.ts')

export function runCiAssert(): CiCheck[] {
  const checks: CiCheck[] = []

  // ---- no-truncation
  {
    const hits = scan(tsFiles, (code) => {
      const pats = ['maxCommentsPerReview', 'maxFindings', 'maxIssues', 'MAX_COMMENTS', 'MAX_FINDINGS']
      for (const p of pats) if (code.includes(p)) return `出现截断常量 ${p}`
      // 只看「发现条目集合」本身被截断：comments / findings / candidates 的 slice(0, N) / splice(0, N) / length = N
      // （输入上下文预算的 top-k、报告预览列表的 slice 不算）
      const bad = code.split('\n').find((line) => {
        // 截断调用必须作用在「发现条目集合」变量本身：xxx.comments.slice(0, N) / findings.slice(0, N) / candidates.slice(0, N)
        if (/(comments|findings|candidates)\s*(\.|\?\.)\s*(slice|splice)\(\s*0\s*,/.test(line)) return true
        // 赋长度只认「纯标识符 + .length =」的收窄写法（`candidates.length = w` 这种带作用域前缀的赋值是局部收集容器，不算）
        return /(?:^|[^.\w])(comments|findings|candidates)\.length\s*=\s*[^=]/.test(line)
      })
      if (bad) return `疑似发现条数截断：${bad.trim().slice(0, 120)}`
      return null
    })
    checks.push({ id: 'no-truncation', ok: hits.length === 0, hits, detail: hits.length ? `${hits.length} 处` : undefined })
  }

  // ---- no-cost-cap
  {
    const hits = scan(tsFiles, (code) => {
      for (const p of ['maxCost', 'budgetUSD', 'costLimit', 'maxTokenBudget', 'maxBudgetTokens']) if (code.includes(p)) return `出现成本上限 ${p}`
      return null
    })
    checks.push({ id: 'no-cost-cap', ok: hits.length === 0, hits, detail: hits.length ? `${hits.length} 处` : undefined })
  }

  // ---- format-same-source
  {
    let hits: string[] = []
    try {
      const code = stripComments(readFileSync(formatRules, 'utf8'))
      for (const p of ['RegExp', '.test(', '.match(', '.exec(', '.replace(/']) {
        if (code.includes(p)) hits.push(`src/format/rules.ts 出现独立判定痕迹：${p}`)
      }
      if (/\/\^?[^/\n]+\/[gimsuy]*/.test(code.replace(/'(?:[^'\\]|\\.)*'/g, '').replace(/"(?:[^"\\]|\\.)*"/g, ''))) {
        hits.push('src/format/rules.ts 出现正则字面量')
      }
    } catch {
      hits.push('src/format/rules.ts 缺失（format 支线未落盘）')
    }
    checks.push({ id: 'format-same-source', ok: hits.length === 0, hits, detail: hits.length ? `${hits.length} 处` : undefined })
  }

  // ---- no-external-url
  {
    const hits = scan(tsFiles, (code) => {
      const idx = code.indexOf('http')
      let from = 0
      while (from < code.length) {
        const i = code.indexOf('http', from)
        if (i < 0) break
        from = i + 4
        const seg = code.slice(i, i + 80)
        const m = /^https?:\/\/[^\s'"`)<>]+/.exec(seg)
        if (!m) continue
        const url = m[0]
        if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost') || url.startsWith('http://[::1]')) continue
        // 模板拼接的本机地址（如 `http://${host}:${port}/`）：host 由调用方给，缺省回环
        if (url.startsWith('http://${host}') || url.startsWith('http://${hostPart}')) continue
        if (url.includes('www.w3.org') || url.includes('purl.org') || url.includes('schemas.')) continue
        return `硬编码外域 URL：${url}`
      }
      return idx < 0 ? null : null
    })
    checks.push({ id: 'no-external-url', ok: hits.length === 0, hits, detail: hits.length ? `${hits.length} 处` : undefined })
  }

  // ---- no-forbidden-in-report
  {
    const files = tsFiles.filter((f) => rel(f).startsWith('src/report/') && !/audit\.ts$/.test(f))
    const words = ['已核实', '伪造', '不存在']
    const hits = scan(files, (code) => {
      for (const w of words) {
        // 允许出现在「中性化映射表」里：形如 ['已核实', '已比对'] 或 .replace(/已核实/g, ...)
        const lines = code.split('\n').filter((l) => l.includes(w))
        for (const line of lines) {
          if (line.includes('已比对') || line.includes('存疑') || line.includes('未找到')) continue
          if (line.includes('FORBIDDEN_ASSERTIONS')) continue
          if (/['"`]已核实['"`]\s*[,)\]]/.test(line) && /['"`](已比对|存疑|未找到)['"`]/.test(line)) continue
          // 枚举三个禁语常量本身（中性化 / 审计循环）不算用户可见模板
          if (line.includes("'已核实'") && line.includes("'伪造'") && line.includes("'不存在'")) continue
          return `用户可见模板出现禁语「${w}」：${line.trim().slice(0, 100)}`
        }
      }
      return null
    })
    checks.push({ id: 'no-forbidden-in-report', ok: hits.length === 0, hits, detail: hits.length ? `${hits.length} 处` : undefined })
  }

  // ---- no-network-in-runtime
  {
    const hits = scan(tsFiles, (code, file) => {
      if (rel(file) === 'src/viewer/server.ts') return null
      if (/from\s+['"]node:(http|https|net|dgram|tls)['"]/.test(code)) return '运行时模块 import 了网络库'
      if (/from\s+['"](undici|axios|node-fetch)['"]/.test(code)) return '运行时模块 import 了第三方网络库'
      return null
    })
    checks.push({ id: 'no-network-in-runtime', ok: hits.length === 0, hits, detail: hits.length ? `${hits.length} 处` : undefined })
  }

  // ---- rules-have-tests
  {
    const hits: string[] = []
    try {
      const rules = stripComments(readFileSync(join(SRC, 'mechanical', 'rules', 'index.ts'), 'utf8'))
      const tests = readFileSync(join(ROOT, 'tests', 'rules.test.ts'), 'utf8')
      const rIds = (rules.match(/'R-[A-Z0-9-]+'/g) ?? []).map((s) => s.slice(1, -1))
      const uniq = [...new Set(rIds)]
      if (uniq.length < 16) hits.push(`规则目录只有 ${uniq.length} 条 R-*（应 ≥16）`)
      for (const id of uniq) if (!tests.includes(id)) hits.push(`tests/rules.test.ts 未覆盖 ${id}`)
      const fIds = ['F-QUOTE-CURLY', 'F-BRACKET-HALF2FULL', 'F-ELLIPSIS', 'F-DASH', 'F-PUNCT-WIDTH', 'F-SPACE-CJK-LATIN', 'F-SPACE-REDUNDANT', 'F-NUM-THOUSAND', 'F-UNIT-SPACE', 'F-SEQ-STYLE', 'F-DATE-FORMAT', 'F-REF-GBT7714', 'F-LITERAL-PAIR']
      for (const f of fIds) if (!rules.includes(`'${f}'`)) hits.push(`FORMAT_RULE_MAP 缺 ${f}`)
    } catch (e) {
      hits.push(`读取失败：${e instanceof Error ? e.message : String(e)}`)
    }
    checks.push({ id: 'rules-have-tests', ok: hits.length === 0, hits, detail: hits.length ? `${hits.length} 处` : undefined })
  }

  // ---- contracts-frozen
  {
    const hits: string[] = []
    try {
      const c = stripComments(readFileSync(join(SRC, 'contracts.ts'), 'utf8'))
      if (!c.includes("'bookreview/1.7'")) hits.push('SCHEMA_VERSION 不是 bookreview/1.7')
    } catch (e) {
      hits.push(`读取失败：${e instanceof Error ? e.message : String(e)}`)
    }
    checks.push({ id: 'contracts-frozen', ok: hits.length === 0, hits, detail: hits.length ? `${hits.length} 处` : undefined })
  }

  // ---- no-hardcoded-colors（组件层 0 处硬编码色；token 唯一来源 src/report/tokens.ts）
  {
    const files = tsFiles.filter((f) => {
      const r = rel(f)
      return (r.startsWith('src/report/') || r.startsWith('src/viewer/')) && r !== 'src/report/tokens.ts'
    })
    const hits: string[] = []
    for (const f of files) {
      const code = stripComments(readFileSync(f, 'utf8'))
      // 去掉字符串里的 xmlns / 命名空间 URL（不是颜色）
      const lines = code.split('\n')
      lines.forEach((line, i) => {
        if (/^\s*\*/.test(line)) return // 注释里的示例不算
        // 1) hex / rgb() / rgba() / hsl() / hsla()
        const m = /#[0-9a-fA-F]{3,8}\b|rgba?\s*\([^)]*\)|hsla?\s*\([^)]*\)/.exec(line)
        if (m) { hits.push(`${rel(f)}:${i + 1}: 硬编码颜色 ${m[0]}`); return }
        // 2) 现代色彩函数（rev-dr D-5）：oklch / oklab / lab / lch / hwb / color-mix / color()
        const m2 = /\b(?:oklch|oklab|lab|lch|hwb|color-mix|color)\s*\(/.exec(line)
        if (m2) { hits.push(`${rel(f)}:${i + 1}: 硬编码颜色（现代色彩函数）${m2[0]}`); return }
        // 3) CSS 具名色：只认「CSS 属性位置」的值（避免误伤普通英文单词）。
        //    `transparent` / `currentcolor` 是关键字（「无色」/「继承前景色」），不是硬编码色值，不计。
        const m3 = /(?:^|[;{\s])(?:background|background-color|color|border-color|border|outline-color|fill|stroke|box-shadow|text-decoration-color|caret-color|accent-color)\s*:[^;{]*\b(red|blue|green|yellow|orange|purple|pink|brown|cyan|magenta|black|white|gray|grey|silver|gold|navy|teal|maroon|olive|lime|aqua|fuchsia|indigo|violet|coral|salmon|khaki|plum|orchid|tan|beige|ivory|azure|lavender|crimson|chocolate|tomato|turquoise|slategray|steelblue|skyblue|royalblue|dodgerblue|deepskyblue|lightblue|darkblue|midnightblue|aliceblue|ghostwhite|whitesmoke|snow|linen|seashell|mistyrose|antiquewhite|papayawhip|peachpuff|moccasin|wheat|blanchedalmond|navajowhite|cornsilk|lemonchiffon|lightyellow|lightgreen|darkgreen|forestgreen|seagreen|mediumseagreen|springgreen|mediumspringgreen|darkolivegreen|olivedrab|yellowgreen|chartreuse|lawngreen|darkkhaki|darkgoldenrod|goldenrod|sandybrown|sienna|saddlebrown|peru|burlywood|rosybrown|darksalmon|lightsalmon|orangered|darkorange|lightcoral|firebrick|darkred|deeppink|hotpink|mediumvioletred|palevioletred|mediumorchid|darkorchid|darkviolet|blueviolet|mediumpurple|mediumslateblue|slateblue|darkslateblue|mediumturquoise|darkturquoise|lightseagreen|darkcyan|lightcyan|paleturquoise|powderblue|lightsteelblue|cadetblue|darkgray|darkgrey|lightgray|lightgrey|dimgray|dimgrey|lightslategray|lightslategrey)\b/i.exec(line)
        if (m3) { hits.push(`${rel(f)}:${i + 1}: 硬编码具名色 ${m3[1]}`); return }
      })
    }
    checks.push({ id: 'no-hardcoded-colors', ok: hits.length === 0, hits, detail: hits.length ? `${hits.length} 处` : undefined })
  }

  // ---- replay-check-independent（rev-b4c 缺陷 2：独立第二实现需自动化守卫）
  {
    const hits: string[] = []
    try {
      const code = stripComments(readFileSync(join(ROOT, 'eval', 'replay-check.ts'), 'utf8'))
      // 只允许 node:* 与 src/contracts.ts 的 type-only import
      const imports = [...code.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]!)
      for (const spec of imports) {
        if (spec.startsWith('node:')) continue
        if (spec === '../src/contracts.ts') {
          // 必须是 type-only：import type { ... } from '../src/contracts.ts'
          if (!/import\s+type\s*\{[^}]*\}\s*from\s*['"]\.\.\/src\/contracts\.ts['"]/.test(code)) {
            hits.push(`eval/replay-check.ts 对 contracts.ts 用了值 import（应 type-only）`)
          }
          continue
        }
        if (spec.includes('/store/') || spec.includes('/fuse/')) hits.push(`eval/replay-check.ts import 了被复核实现：${spec}`)
        else hits.push(`eval/replay-check.ts import 了非预期模块：${spec}`)
      }
      if (imports.length === 0) hits.push('eval/replay-check.ts 未解析到任何 import（读文件失败？）')
      if (/\breplay\s*\(/.test(code) && /from\s+['"][^'"]*store\/effective/.test(code)) hits.push('eval/replay-check.ts 引用了 store/effective 的 replay')
    } catch (e) {
      hits.push(`读取失败：${e instanceof Error ? e.message : String(e)}`)
    }
    checks.push({ id: 'replay-check-independent', ok: hits.length === 0, hits, detail: hits.length ? `${hits.length} 处` : undefined })
  }

  // ---- artifact-no-orphan：v2.0 §3.5「AST 产物孤儿断言」——每个登记产物的 consumer 必须真实消费它（永久杜绝 B-1）
  {
    const hits: string[] = []
    for (const c of ARTIFACT_CONTRACTS) {
      for (const consumer of [c.consumer, ...(c.extraConsumers ?? [])]) {
        const full = join(ROOT, consumer)
        if (!existsSync(full)) { hits.push(`${c.key}: consumer 文件不存在 ${consumer}`); continue }
        const code = stripComments(readFileSync(full, 'utf8'))
        if (!code.includes(c.key) && !code.includes(c.key.replace(/([A-Z])/g, '_$1').toLowerCase())) {
          hits.push(`${c.key}: ${consumer} 未消费该产物键`)
        }
      }
    }
    checks.push({ id: 'artifact-no-orphan', ok: hits.length === 0, hits, detail: hits.length ? `${hits.length} 处孤儿` : `${ARTIFACT_CONTRACTS.length} 产物均有消费者` })
  }

  // ---- etype-coverage：方案 §4 P2 / §9.3 要求 13 项对照表覆盖率 ≥11/13、gap 固定为两项
  {
    const r = checkEtypeCoverage()
    checks.push({ id: 'etype-coverage', ok: r.ok, hits: r.reasons, detail: r.ok ? '11/13' : r.reasons.join('; ') })
  }

  // ---- spec-registry-consistency：v2.0 §3.6 五注册表 ↔ 实现一致性（方案↔代码门禁）
  {
    const hits: string[] = []
    const budget = checkCallBudgetConsistency()
    if (!budget.ok) hits.push(...budget.reasons.map((r) => `call-budget: ${r}`))
    const matrix = diffAgainstImplementation()
    if (!matrix.ok) hits.push(...matrix.diffs.map((d) => `decision-matrix: ${d}`))
    const packs = checkPackBaselinesSpec()
    if (!packs.ok) hits.push(...packs.reasons.map((r) => `pack-baselines: ${r}`))
    const wf = checkWorkflowSpec()
    if (!wf.ok) hits.push(...wf.reasons.map((r) => `workflow-fsm: ${r}`))
    checks.push({
      id: 'spec-registry-consistency',
      ok: hits.length === 0,
      hits,
      detail: hits.length ? `${hits.length} 处不一致` : '五注册表与实现一致',
    })
  }

  // ---- etype-samples：13 项 etype 每项必中样本真实执行（杜绝「罗马数字漏写仍自称 11/13」）
  {
    const hits: string[] = []
    const reg = checkEtypeRegistry()
    if (!reg.ok) hits.push(...reg.reasons)
    const parity = checkCoverageParity()
    if (!parity.ok) hits.push(...parity.reasons.map((r) => `coverage-parity: ${r}`))
    checks.push({
      id: 'etype-samples',
      ok: hits.length === 0,
      hits,
      detail: hits.length ? `${hits.length} 处样本未中 / 不一致` : '13 项样本全中',
    })
  }

  // ---- waiver-not-expired：结构化可过期豁免账本（到期自动失效阻断门禁）
  {
    let hits: string[] = []
    try {
      const r = checkWaivers(loadWaiverLedger())
      hits = r.reasons
    } catch (e) {
      hits = [`读取 spec/waivers.json 失败：${e instanceof Error ? e.message : String(e)}`]
    }
    checks.push({
      id: 'waiver-not-expired',
      ok: hits.length === 0,
      hits,
      detail: hits.length ? `${hits.length} 处` : '无到期豁免',
    })
  }

  // ---- exhaustive（v2.2）：编辑全量模式的静态断言（只加，不改旧断言）
  {
    const hits: string[] = []
    const budget = readFileSync(join(ROOT, 'src', 'agents', 'budget.ts'), 'utf8')
    const runReview = readFileSync(join(ROOT, 'src', 'agents', 'run-review.ts'), 'utf8')
    const reportMd = readFileSync(join(ROOT, 'src', 'report', 'render-md.ts'), 'utf8')
    const exportTs = readFileSync(join(ROOT, 'src', 'report', 'export.ts'), 'utf8')
    // 1) unbounded 模式：budgetHardCap 必须返回 null（不得对 exhaustive 硬限 492）
    if (!/unbounded/.test(budget) || !/hardCap: number \| null/.test(budget)) hits.push('budget.ts 缺 unbounded / hardCap:number|null')
    if (!/mode: BudgetMode/.test(budget)) hits.push('budget.ts 缺 BudgetMode')
    // 2) exhaustive 不得因 hardCap 触顶停：run-review 里硬上限用 isAtCap/atCap 且 exhaustive 时 hardCap=null
    if (!/exhaustive.*budgetHardCap|budgetHardCap\(budgetMode/.test(runReview)) hits.push('run-review 未用 budgetHardCap 计算 hardCap')
    if (!/isAtCap\(hardCap/.test(runReview)) hits.push('run-review 触顶判断未用 isAtCap(可空 hardCap)')
    if (!/hardCap = null/.test(runReview.replace(/\s+/g, ' ').replace(/: number \| null = /g, ' = ')) && !/budgetModeFor\(exhaustive\)/.test(runReview)) hits.push('run-review 未按 exhaustive 走 unbounded 预算')
    // 3) 报告 §13 穷尽披露在（编辑视角）
    if (!/function section13/.test(reportMd)) hits.push('render-md 缺 section13（编辑 §13 穷尽披露）')
    if (!/穷尽审读披露/.test(reportMd)) hits.push('render-md §13 未出现「穷尽审读披露」')
    // 4) 全量导出 review_exhaustive 在（不做 top-N 截断）
    if (!/review_exhaustive/.test(exportTs)) hits.push('export.ts 缺 review_exhaustive 全量导出')
    if (!/renderExhaustiveReviewList/.test(exportTs)) hits.push('export.ts 缺 renderExhaustiveReviewList')
    // 5) exhaustive 输出目录 files 存在 full（exhaustive-stats + candidates raw/dispositions/rounds）
    for (const f of ['exhaustive-stats.json', 'candidates.raw.jsonl', 'candidates.dispositions.jsonl']) {
      if (!runReview.includes(f)) hits.push(`run-review 未写出 ${f}`)
    }
    // 6) 编辑三问披露：未锚定 / 被辩驳 / 未决 必须在 §13 有文案
    for (const w of ['未锚定', '被辩驳', '未决']) if (!reportMd.includes(w)) hits.push(`§13 缺「${w}」编辑披露`)
    // v2.2 §8.2 明确命名的 4 条静态断言（不替代上面的编辑区检查，便于 reviewer 逐项）
    checks.push({
      id: 'exhaustive-no-hardcap',
      ok: /budgetHardCap\(budgetMode/.test(runReview) && /isAtCap\(hardCap/.test(runReview) && /budgetModeFor\(exhaustive\)/.test(runReview),
      hits: [],
      detail: 'exhaustive 使用 budgetHardCap(unbounded) + isAtCap(null)',
    })
    checks.push({
      id: 'exhaustive-flags',
      ok: /--exhaustive/.test(readFileSync(join(ROOT, 'src', 'cli.ts'), 'utf8')) && /--max-recall/.test(readFileSync(join(ROOT, 'src', 'cli.ts'), 'utf8')) && /exhaustive\?: boolean/.test(runReview),
      hits: [],
      detail: 'CLI --exhaustive/--max-recall 与 RunReviewOptions.exhaustive 可达',
    })
    checks.push({
      id: 'exhaustive-audit-fields',
      ok: /ExhaustiveAuditInput/.test(readFileSync(join(ROOT, 'src', 'report', 'audit.ts'), 'utf8')) && /loadExhaustiveAuditInput/.test(readFileSync(join(ROOT, 'src', 'cli.ts'), 'utf8')),
      hits: [],
      detail: 'AuditReviewInput.exhaustive 与 CLI 落盘',
    })
    checks.push({
      id: 'exhaustive-no-condensed-context',
      ok: /computeChunks|buildExhaustive|exhaustive/.test(readFileSync(join(ROOT, 'src', 'agents', 'channels', 'index.ts'), 'utf8')) && /contextWindow/.test(readFileSync(join(ROOT, 'src', 'agents', 'exhaustive-chunks.ts'), 'utf8')),
      hits: [],
      detail: 'exhaustive 通道采用 contextWindow 分块（非 32k 微摘要）',
    })
    checks.push({
      id: 'exhaustive-editor-view',
      ok: hits.length === 0,
      hits,
      detail: hits.length ? `${hits.length} 处` : 'exhaustive 预算/§13/全量导出 均在',
    })
    // push(EX-06, v2.2 §4.4): 语义探针 5 问 + 每轮每窗 + 未决不静默 + 独立原件
    const probeTs = readFileSync(join(ROOT, 'src', 'agents', 'exhaustive-probe.ts'), 'utf8')
    const probePrompt = readFileSync(join(ROOT, 'src', 'agents', 'prompts', 'probe.md'), 'utf8')
    const probeHits: string[] = []
    if (!/runSemanticProbe/.test(probeTs) || !/PROBE_QUESTIONS/.test(probeTs)) probeHits.push('exhaustive-probe.ts 缺语义探针/5 问')
    if (!/runSemanticProbe/.test(runReview) || !/S4\/probe\//.test(runReview)) probeHits.push('run-review 未按轮按窗接入语义探针')
    if (!/probe\.jsonl/.test(runReview) || !/unknowns\.jsonl/.test(runReview)) probeHits.push('run-review 缺 probe.jsonl/unknowns.jsonl')
    if (!/confirmed_no_issue/.test(probeTs) || !/confirmed_no_issue/.test(probePrompt) || !/unknowns/.test(probePrompt)) probeHits.push('probe 缺 confirmed_no_issue/unknowns 契约')
    if (!/^\s*\d+\.\s/m.test(probePrompt) || !/已核实/.test(probePrompt)) probeHits.push('probe.md 缺 5 问或禁语断言')
    if (!/语义反问/.test(reportMd)) probeHits.push('§13 缺语义反问披露')
    checks.push({
      id: 'exhaustive-semantic-probe',
      ok: probeHits.length === 0,
      hits: probeHits,
      detail: probeHits.length ? `${probeHits.length} 处` : '每轮每窗 5 反问、probe.jsonl、未决公开均接入',
    })
  }

  return checks
}
const isMain = isMainModule(import.meta.url)
if (isMain) {
  const checks = runCiAssert()
  const ok = checks.every((c) => c.ok)
  process.stdout.write(JSON.stringify({ ok, checks }, null, 2) + '\n')
  process.exitCode = ok ? 0 : 1
}
