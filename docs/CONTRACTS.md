# bookreview 冻结契约（跨模块接口）

> 变更规则：只能**新增可选字段 / 新增函数**；改已有签名须先告知 lead 并在 DECISIONS.md 记编号。类型真源是 `src/contracts.ts` 与 `src/mechanical/types.ts`。
> 运行时：Node 24 原生 TS（type stripping）——**只用可擦除语法**：`import type`、不用 `enum`/`namespace`/构造函数参数属性；相对导入必须带 `.ts` 后缀；仅用 `node:*` 内置模块。
> 所有函数**同步或 async 均可**，但跨模块调用方按下面签名写。

## 0. 通用

- 偏移单位：UTF-16 code unit，半开区间 `[charStart, charEnd)`，相对**块原文 `block.text`**（不是全书）。
- 错误：抛 `BrError(code, message)`（`src/util/errors.ts`）；CLI 顶层捕获后打印 `error[CODE]: msg` 并以非 0 退出，不打印堆栈（`--debug` 才打印）。
- 日志一律写 stderr（`src/util/logger.ts`）；stdout 只放命令结果（JSON 或文本）。
- 确定性：同输入两次运行，所有 JSON 产物逐字节相同（禁止随机 id、禁止 Date.now 进 JSON 字段——时间只出现在 `at/createdAt` 类字段；`commentId`/`fmtId` 用内容哈希）。
- 所有产物写到 `--out <dir>`（默认 `out/<bookId>/`）。

## 1. doc 层（`src/doc/*`）

```ts
// src/doc/index.ts
export interface RawBlock {
  type: BlockType                     // 'heading'|'paragraph'|'table'|'figure_caption'|'footnote'|'reference'|'header'|'footer'|'comment'|'quote'|'classic'|'code'
  text: string
  headingLevel?: number               // heading 才有（1 = 章）
  docxParagraph?: number              // docx 原始段落索引（0 起）
  excluded?: BookBlock['excluded']    // 引文块/古籍/代码/文本框/域代码/已有修订区
}
export interface ParsedDoc {
  source: 'docx'|'epub'|'pdf'|'md'|'txt'
  sourcePath: string
  sourceSha256: string
  title: string
  chapters: { title: string; blocks: RawBlock[] }[]   // 至少 1 章；无目录 → 整本 1 章 title='正文'
  blocks: RawBlock[]                                   // 扁平序（= chapters 展开，仅用于偏移）
}
export function parseDocument(path: string): Promise<ParsedDoc>
export function detectFormat(path: string): ParsedDoc['source']
```

- docx：用 `src/util/zip.ts` 读 `word/document.xml`，自写轻量 XML 扫描（**不要引第三方**）。段落 `w:p` → 文本 = 所有 `w:t` 拼接；`w:tbl` → 每行/单元格拼为块（type `table`）；标题用 `w:pStyle`（Heading1..9 / 标题 1..9 / `w:outlineLvl`）；脚注 `word/footnotes.xml` → `footnote`；批注 `word/comments.xml` → `comment`；页眉页脚 `header*.xml/footer*.xml` → `header`/`footer`；`w:ins`/`w:del` 包装的段落标 `excluded:'revision'`；`w:fldSimple`/`w:instrText` 标 `excluded:'field'`；`w:txbxContent` 标 `excluded:'textbox'`。章边界：headingLevel==1 开启新章。**必须保留 `docxParagraph` 供写回**（含表格块对应的原始 `w:p` 索引可近似为 -1）。
- md：`# ` 一级标题分章；段落按空行；`>` 引用块 → `excluded:'quote'`；围栏代码 → `excluded:'code'`。
- txt：空行分段；`第X章`/`Chapter N` 行分章。
- pdf：仅文本层（用 `python3 -c` + pypdf? 不可取——用 `pdftotext` 不存在时降级：读不出 → `quality.scanned=true`）。epub：zip 读 OPF+spine XHTML 去标签。
- `quality.ts`：`assessQuality(parsed): QualityReport { garbledRate:number; scannedRatio:number; emptyBlocks:number; fontDamage:boolean; acceptable:boolean; warnings:string[] }`。乱码率 = 含 U+FFFD 或控制字符的块字数 / 总字数；acceptable = garbledRate ≤ 0.02 且 scannedRatio ≤ 0.10。

## 2. structure 层（`src/structure/*`）

```ts
// src/structure/bookmap.ts
export function buildBookmap(parsed: ParsedDoc, opts?: { bookId?: string }): BookMap
// chapterId = 'ch01'.. ；blockId = `${chapterId}.b${3位序号}`（如 ch01.b001）；bookStart/bookEnd 为全书扁平累积偏移
export function bookIdFromPath(path: string): string   // sha1(realpath).slice(0,10) 或 sanitize(basename) —— 同一路径稳定

// src/structure/anchors.ts
export function resolveQuote(blockText: string, exact: string, prefix?: string, suffix?: string, hintStart?: number): { start: number; end: number } | null
export function makeBookLocation(bm: BookMap, blockId: string, start: number, end: number): BookLocation   // 自动生成 quoteSelector（±24 字）
export function verifyLocation(bm: BookMap, loc: BookLocation): boolean   // 块存在 && 区间合法 && slice 与 exact 相等
export function blockById(bm: BookMap, id: string): BookBlock | undefined
export function chapterOfBlock(bm: BookMap, blockId: string): Chapter | undefined
```

## 3. mechanical 层（`src/mechanical/*`，0 次模型调用）

```ts
// src/mechanical/types.ts
export interface RuleHit { ruleId: string; charStart: number; charEnd: number; old: string; newText: string; message: string; category: string; severity?: Severity; confidence?: Confidence }
export interface RuleParams { [k: string]: unknown }
export interface TextRule {
  ruleId: string; nameZh: string; category: string
  scan(text: string, params?: RuleParams): RuleHit[]        // 对单个块文本
  describe(): { params: string[]; defaultExclude: string[] }
}
// src/mechanical/rules/index.ts
export const RULES: TextRule[]                 // 全部确定性文本规则（至少 13 条，见下）
export function getRule(ruleId: string): TextRule | undefined
```

**规则清单（ruleId 冻结；`format` 的 13 条 `F-*` 必须映射到这里的实现）**

| 审校 ruleId | F-* 映射 | 作用 | category |
|---|---|---|---|
| `R-QUOTE-CURLY` | F-QUOTE-CURLY | 直引号 → 中文弯引号（按语境配对） | punctuation |
| `R-BRACKET-HALF2FULL` | F-BRACKET-HALF2FULL | 中文语境 `()` → `（）` | punctuation |
| `R-ELLIPSIS` | F-ELLIPSIS | `...`/`…` → `……` | punctuation |
| `R-DASH` | F-DASH | `--`/`—` → `——` | punctuation |
| `R-PUNCT-WIDTH` | F-PUNCT-WIDTH | 中文句内 `, . ; : ! ?` → 全角（不动小数点/英文缩写/网址） | punctuation |
| `R-SPACE-CJK-LATIN` | F-SPACE-CJK-LATIN | 中文与英文/数字之间空格（on/off） | style |
| `R-SPACE-REDUNDANT` | F-SPACE-REDUNDANT | 行首行尾空白、句中连续多空格 | style |
| `R-NUM-THOUSAND` | F-NUM-THOUSAND | 四位以上数字千分位（排除年份/编号/页码/文号/电话） | style |
| `R-UNIT-SPACE` | F-UNIT-SPACE | 数字与单位间空格、℃/% 形态 | unit |
| `R-SEQ-STYLE` | F-SEQ-STYLE | 序号层级统一（`1、`→`1.` 等，按 pattern 参数） | numbering |
| `R-DATE-FORMAT` | F-DATE-FORMAT | `2026.12.18`/`2026/12/18` → `2026年12月18日` | style |
| `R-REF-GBT7714` | F-REF-GBT7714 | 题录著录标点/顺序（轻量：标点与字段分隔） | citation |
| `R-LITERAL-PAIR` | F-LITERAL-PAIR | 编辑给的 pairs[] 字面替换对（块内） | typo |
| `R-TYPO-PAIR` | — | lexicon/混淆对表.tsv 命中（如 做为→作为、的地得） | typo |
| `R-LEXICON-BANNED` | — | lexicon/规范词.tsv 禁用/慎用词命中（triage: hint，ruleTag: banned_word_legit_quote 由裁决层按语境定） | compliance |
| `R-HALF-FULL-ALNUM` | — | 全角字母数字 → 半角 | punctuation |

**lexicon/**（TSV，首行是 `#` 注释头）：`混淆对表.tsv`(wrong\tright\treason)、`异形词.tsv`、`规范词.tsv`(word\tkind: banned|caution\treason)、`单位表.tsv`、`社内词库.example.tsv`。`src/mechanical/lexicon.ts`：`loadLexicon(dir?): Lexicon`（默认读仓库 `lexicon/` + 运行态 `state/lexicon/社内词库.tsv`）。

**检查器（`src/mechanical/checkers/*`）**：每个导出 `check*(input): MechFinding[]`；统一 `MechFinding = { checkerId; ruleId?; blockId; charStart; charEnd; old; newText?; message; category; severity; triage; confidence; ruleTag?; basisRef? }`。
- `numbering.ts`：章/节/图/表/式编号连续性（差值集）；参见落空（`见表 2-3`、`如图 1-2`、`见 3.2 节` 指向不存在）。
- `arithmetic.ts`：`A 加 B 等于 C`、`a × b = c`、`共 N 项，其中…合计 M` 类简单算式复核。
- `refs.ts`：题录解析（作者. 题名[M]. 出版地: 出版社, 年.）→ `provenance:'regex'`；正文引用 `[1]`/`（张三，2020）` ↔ 文献表配对 → 落空/重复；GB/T 7714 轻量校验；自引集中度（同一作者/刊载 ≥40% → hint）。
- `duplicate.ts`：13 字 shingle 指纹跨段查重（≥50 字完全相同 → suspected）。
- `crosschapter.ts`：读 `ledger/*.json` 的术语/数字/人名/日期做两锚点机械比对。
- `coverage-mech.ts`：`{ scannedBlocks, totalBlocks, errors: [] }`。

**K 包字面检查器（`src/mechanical/kb/*`，输入来自 `src/pack/load.ts`）**：`checkKb(bookmap, packs): KbFinding[]`，只看字面可判定：禁用词/慎用词、法规名称文号全称、条款号存在性、纪年/地名/规范词、领导人姓名/职务名录（M-K2）、`appointments` 的 P1 谓词、`formulations` 的 P2 谓词、`definition` 辞书基线（non_authoritative）。输出 `origin:'rule_k'`、`confirmState:'pending'`、`triage:'suspected'`、最高 MAJOR、`basis.pack` 必带。

## 4. pack 层（`src/pack/*`）

`.bpkg` = zip：`manifest.json`（`{ packId, version, minPrevVersion, builtAt, entries, signedOffBy?, signedOffAt?, signedOffSha256? }`）+ `entries.jsonl.gz` + `origins.jsonl` + `signature.bin`（ed25519 对 `manifest.json` 字节的签名；测试用 `tools/build-pack.ts` 生成密钥对放 `packs/trust.json`）。
```ts
export function buildPack(dir, opts): Promise<{ file: string; sha256: string }>
export function verifyPack(file, trust: TrustFile): { ok: boolean; reason?: string; manifest?: PackManifest }
export function loadPack(file, trust): LoadedPack       // entries: PackEntry[]
export type PackId = 'M-K1'|'M-K2'|'M-K2N'|'M-K3'|'M-K4'|'M-K5'
export interface PackEntry { entryId; packId; kind; text?; pattern?; meta: Record<string, unknown> }  // M-K2N: appointments/formulations/exactText/effectiveFrom/supersede/sourceUrl
```
防回滚：安装到 `packs/` 时版本须严格大于已装且 ≥minPrevVersion。未审签（M-K2N 缺 signedOffBy）→ `loadPack` 标 `signedOff:false`，裁决层只读不裁决。

## 5. llm 层（`src/llm/*`）

```ts
export interface LlmOptions { baseUrl: string; model: string; apiKey?: string; timeoutMs?: number; maxRetries?: number; fetchImpl?: typeof fetch }
export interface ChatMessage { role: 'system'|'user'|'assistant'; content: string }
export interface ChatResult { content: string; reasoningContent?: string; finishReason?: string; usage?: { promptTokens?: number; completionTokens?: number }; calls: number; continued: number }
export class LlmClient {
  constructor(opts: LlmOptions)
  chat(messages: ChatMessage[], o?: { temperature?: number; json?: boolean; maxTokens?: number }): Promise<ChatResult>
  chatJson<T>(messages: ChatMessage[], o?: { temperature?: number }): Promise<{ value: T; result: ChatResult }>
  readonly stats: { calls: number; retries: number; reruns: number }
}
export function extractJson(text: string): unknown | null        // 围栏抽取 / 前后废话剥离
export function repairJson(text: string): string | null
export class Doctor { run(baseUrl, model, apiKey?): Promise<RuntimeInfo> }   // → runtime.json
```
`runtime.json`：`{ baseUrl, model, contextWindow, maxOutputTokens, jsonMode, reasoningEffort, throughputIn, throughputOut, probedAt, source: 'live'|'mock', arm, formatRequestId: null, formatCalls, contextBudget }`。
`chat` 规则：json 模式 400 → 去掉 `response_format` 重试；解析失败 → `repairJson` 再重试 2 次；`finish_reason==='length'` → 续写拼接（带末尾 300 字，最多 4 次）。每次真实 HTTP 请求计 1 次 call；重试单独记 `retries`。

## 6. agents 层（`src/agents/*`，LLM 阶段）

- `prompts.ts`：`renderPrompt(task, vars)`；模板在 `src/agents/prompts/*.md`（`verifier.md`、`debate.md`、`completeness.md`、`proof.md`、`parse-ref.md`、`learn.md`、`format-spec.md`、`chapter-card.md`、`book-card.md`、`ledger.md`、`merge.md`、`c1.md`..`c9.md`）。**所有提示词必须要求输出 JSON**。
- `windows.ts`：`sliceWindows(bm): Window[]`（6,000–8,000 字按节边界；孤块 <400 并入邻窗；无目录 8,000 固定窗）；`coveredBy` 账本。
- `context.ts`：`buildWindowContext(bm, win, cards, ledger, affairs)`，严格按 §3 单窗预算 19,600 字并记 `contextBudget` 裁剪记录。
- 结果类型 `ModelCandidate`（未裁决的候选）：`{ path, quote, blockId?, summary, bodyMarkdown, category, suggestedTriage: 'error'|'suspected'|'hint'|'risk', suggestedSeverity, confidence, evidence[], suggestedEdit?, authorNote? }`。
- `channels/c1..c9.ts`：`runChannel(n, ctx): Promise<ModelCandidate[]>`；C1 结构、C2 一致性（正逆双序）、C3 论证、C4 概念、C5 引文、C6 事实、C7 证据、C8 作者问题、C9 图表数据。
- 所有 LLM 输出先过 `quote` 程序回定位（`anchors.resolveQuote`），失败即丢（记 `unanchored`）。

## 7. fuse 层（`src/fuse/*`，程序）

```ts
export function arbitrate(input: { mechanical: MechFinding[]; kb: KbFinding[]; candidates: ModelCandidate[]; bm: BookMap; ... }): ReviewDocument  // 聚类→G0–G4→triage/severity 矩阵→actionPolicy→confirmState→verdict→stats
export function computeVerdict(doc: ReviewDocument): Verdict
export function defaultConfirmSeverity(c: ReviewComment): Severity    // §7.1 定级表
export function canOverrideSeverity(c: ReviewComment, next: Severity): { ok: boolean; reason?: string }
```
矩阵常量放 `src/fuse/matrix.ts`，硬规则：
- 语义 BLOCKER/CRITICAL：≥3 路同锚点 + ≥1 路可复现证据 + 辩论存活，否则降 suspected/MAJOR 并写 `disagreement.json`；
- `rule_k` / 含 llm 题录 / PROOF_BOOK 长尾：`actionPolicy:'confirm'`、`confirmState:'pending'`、`triage:'suspected'`、最高 MAJOR；
- `actionPolicy` 每条必取四值之一；`risk` 只进待核清单；
- `authorNote`：MINOR 及以上必填（程序模板兜底，保证非空且无内部术语）。

## 8. store 层（`src/store/*`）

- `run-dir.ts`：`out/<bookId>/` 布局（§9.1）：`review.json`、`actions.jsonl`、`review.effective.json`、`report.md`、`report.html`、`audit.json`、`disagreement.json`、`changes.jsonl`、`skipped.jsonl`、`unconfirmed-list.md`、`format/`、`runtime.json` 等。
- `effective.ts`：`replay(snapshot, actions): EffectiveDocument`（纯函数，幂等、确定性）；`readActionsLenient(file)` 截断/损坏恢复。
- `actions.ts`：`appendAction`, `nextSeq`, `validateAction`, `applyAction`（增量）。
- `checkpoint.ts`：`--resume` 检查点（已完成调用结果落盘，重跑一致）。

## 9. report / edit / format / viewer（各自 README 式注释在文件头）

- `report/labels.ts`：§8B.5 单一映射表；`editorLabel(sev)= 必须改·阻断…`、`authorLabel(sev)`。
- `report/render-md.ts`：`renderReport(doc: EffectiveDocument|ReviewDocument, ctx): string` → 12 节 + §0 + §7A；`render-html.ts`。
- `report/audit.ts`：`auditReview(doc, artifacts): AuditResult`、`auditFix`。
- `report/verdict.ts`/`roadmap.ts`/`export.ts`。
- `edit/*`：`exportFromActions(effDoc, opts)` → `changes.jsonl` / `skipped.jsonl` / `unconfirmed-list.md`；`docx-track.ts` 写 `w:ins/w:del` 保留 `w:rPr`；`fidelity.ts` 复核；`errata` 写 xlsx。
- `format/*`：13 条 F-* → `RULES` 映射（`format/rules.ts` **不得含正则字面量 / 判定逻辑**，只调用 `getRule(mechanicalId).scan(...)` 参数化）；`compile/scan/plan/apply/rollback/draft`。
- `viewer/*`：`serve` 单文件 HTML（零外链），左原稿/右问题卡；写 `actions.jsonl`（通过本地 HTTP API）。

## 10. cli（`src/cli.ts`，lead 拥有）

子命令：`doctor | review | serve | fix | export | export-edits | replace | learn | pack | fixture | eval | format | audit-review | audit-fix`。
全局：`--out <dir>`、`--book-id <id>`、`--base-url`、`--model`、`--api-key`、`--as-of YYYY-MM-DD`、`--arm A|A+|B`、`--precision accurate|recall`、`--resume`、`--debug`。
