# bookreview 穷尽审读升级方案 v2.2

**状态**：审查后修订版，可直接实施（取代 v2.1；v2.1 保留作历史对照）  
**日期**：2026-12-31  
**审查基线**：`fd87aad`（v2.1 入库）+ 当前工作树（D-109；1,261 条单测全绿）  
**适用仓库**：`/Users/flunent/Documents/deepseek-harness/default-workspace/bookreview`  
**默认目标**：召回优先，尽量找出书稿中可指认的问题；**调用次数与候选条数不设硬上限**，但**单次请求的模型上下文窗口仍是物理上限**，不把两者混为一谈。

> 本文件仅约束 `review --exhaustive`；A/A+/B 与旧门禁保持原样。v2.2 修正 v2.1 经审查发现的 6 个 P0 与 6 个 P1：`coveredBy` 并不等于窗口数、无 token 上限与模型上下文窗口的区别、审计数据缺口、第二轮检查点、`hardCap=null` 全链路类型、不存在的“300/`maxIssues`”截断、分类清单、C1/C2 方向去重、`runDiagnostics` 的真实数据通路等。

### v2.2 相对 v2.1 的修正

| 编号 | 修正 |
|---|---|
| 1 | **覆盖口径**：`coveredBy = windows.length × passesPerWindow`（默认 4），不是窗口数。v2.1 的“每块至少 2 个窗口”与 `coveredByTarget=2` 撤回；v2.2 的 100% 覆盖 = **2 轮 × 每轮 4 路 × 每块至少 1 个窗口**。 |
| 2 | **上下文**：`无调用上限` ≠ 每次请求无长度上限。单次请求对当前 `contextWindow` 是硬约束；新增 §3.4 分块直读设计。`maxBookChars = allChars` 不能解决超书。 |
| 3 | **审计数据通路**：`audit-review` 只读 `review.effective.json` / `bookmap.json` / `report.md`；新增检查必须由 `AuditReviewInput.exhaustive` 传新信息，并让 `cmdAuditReview` 读新文件。 |
| 4 | **轮次与检查点**：第二轮用独立 key `S4/window/<id>/r2`、`S6/channel/<C>/r2` 等；不得共用 `--resume` 第一轮。 |
| 5 | **`hardCap=null` 全链路**：除 `RunCalls` 还有 `src/report/types.ts`、`render-md`、`eval-scale`、旧测试和 `audit.json` 读取点；旧模式保持 `expect 492`。 |
| 6 | **事实勘误**：全仓没有 `maxIssues` / `comments.slice(0,300)；blockIds.slice(0,200)` 只用于 OCR 请求；`CATEGORIES` 实际为 15，漏了 `numbering / arithmetic / coherence`。 |
| 7 | **退出码**：`review` 失败 3、`audit-review` 失败 7、`audit-fix` 失败 8；旧 gate 的 0 与 10 步语义不变。 |
| 8 | **分类**：**保留**现有 15 类，并补 14 类成 29 类；同步 `compliance/categories` 的错误率归属。 |
| 9 | **正逆保留**：C1/C2 按 `seen` 去重时，`blockId:charStart-charEnd` 相同的 key 会合并两个方向，必须改 key/候选形状。 |

---

## 0. 总原则

1. 任何阶段不能因“调用次数/候选池/截断阈值”丢掉候选；单次请求上下文是例外，须在 §3.4 显式分块。
2. 所有候选都保留，除非满足可审计的重复候选折叠规则（同锚点 + 同证据/同内容）。
3. 发现与确认分离：LLM 只出候选；程序终判；编辑确认。
4. 每个“无问题”结论必须有覆盖证据；未覆盖的报未覆盖，不报“没有”。

---

## 1. 入口与必检行为

```bash
node src/cli.ts review book.docx --out out/exhaustive --exhaustive --precision recall
```

支持 `--max-recall`，等价 `--exhaustive --precision recall`。`--arm A|A+` 与 exhaustive 冲突时拒绝（exit 2）。

| 行为 | 要求 |
|---|---|
| `review.json` | 保留全部 `comments`；**不引用 300/`maxIssues`**（v2.1 伪前提）；新增可选 `run.mode='exhaustive'`、`run.budget.mode='unbounded'`、`run.budget.billing`、`run.rounds=2`，并在 `src/contracts.ts` 扩展 `ReviewDocument` |
| `runtime.json` | 记录 `exhaustive:true`、`callBudget:{mode:'unbounded',hardCap:null,hitCap:false}`、`contextWindow` |
| `audit.json` | `calls` 记录实际数；`calls.hardCap=null`、`hitCap=false`；写出 `exhaustive` 统计或将 `exhaustive-stats` 摘要嵌入 |
| `exhaustive-stats.json` | 见 §6.3；包含每轮覆盖、候选账、上下文、calls、unknowns |
| 报告 | 不设“只看 Top N”；`§0.5` 或 `§13` 展示全量披露；机器可读 |
| 退出 | `review` 审计失败 ⇒ 3；`audit-review` 失败 ⇒ 7；`audit-fix` 失败 ⇒ 8（当前 `src/cli.ts:234` / `514` 的实际行为）；普通成功 0 |
| CLI 输出 | `calls` 仍返回，`hitCap:false` |

### 1.1 不变红线

- 只由 LLM 候选，确定性程序终判；未确认的 `rule_k`/`confirm` 不自动改；
- 不覆盖原稿、不联网、跳过 `audit-review` 不允许；报告全文无“已核实/伪造/不存在”；
- K 包仍人审签、防回滚；`review.json` 只读、`review.effective.json` 唯一裁决输入、`actions.jsonl` 唯一写入口；
- A/A+/B 与旧 10 步门禁保持不变。

---

## 2. 当前事实核对（v2.2 必读）

### 2.1 v2.1 需纠正的事实

| v2.1 说法 | 当前事实（2026-12-31） |
|---|---|
| 会被 300 / `maxIssues` 截断 | `grep` 无 `maxIssues` 与 `comments.slice(0,300)；review.json` 保存完整 `ReviewDocument.comments；Report` 的真实截断是其他处（见 §2.2） |
| 每块至少 2 窗，`coveredBy>=2` | `buildCoverage` 的 `coveredBy = windows.length * passesPerWindow`；默认 `passesPerWindow=4`；因此 `coveredBy=4` = 1 窗，不是 2 窗。`coveredByTarget` 默认 4 是「1 窗」 |
| `sliceWindows(bm,{coveredByTarget:2})` | `sliceWindows(bm)` 只有 1 个参数；`coveredByTarget` 属 `buildCoverage` 的 options |
| `blockIds.slice(0,200)` 截断全书上下文 | 仅 `FORMULA_OCR_URL` 的 OCR sidecar 请求用（`run-review.ts:1216-1224`）；不是窗口/书上下文 |
| `CATEGORIES` 15 类与 v2.1 所列 26 类不一致 | 当前 15 含 `numbering/arithmetic/coherence`；v2.1 的 26 条漏掉这 3 个，另加 14 个 |
| audit exit 3 | `audit-review` 子命令 exit 7；`review` 命令 exit 3；`audit-fix` exit 8 |

### 2.2 真正的截断点（v2.2 要处理的输入/数据侧）

- `verifier.ts:686-688`：`brief = survived.slice(0,80)` 被送进 completeness——>80 条存活候选时，completeness 只能看前 80 条摘要。
- `run-review.ts:329,339`：窗口 ledger 每本前 30 条、mechanicalKnown 前 30 条；`run-review.ts:943` S5 每章 mechanistic 前 30 条。
- `channels/index.ts:193-218,435,449,453`：`ledgerTextOf` 默认 200、`typedLedgerTextOf` 40、`citationAuditText` 60；它们的默认值会截断。exhaustive 传 `maxLines=0` 表示不截断（新增约定，0 表示「不限」）。
- `cards.ts:130-142`：`chapterTextFor` 按 `maxChapterChars` 截；exhaustive 可让卡摘要截断，但原文回证必须完整，并在记录里标 `cardsTruncated`。
- `context.ts:181,219,326`：`uniq.slice(0,limit)`、`hits.slice(0,topK)`、`windowCtx` 相关截断；exhaustive 需 `est all hits` 并保留 `allKeywordHits` 字段，`topK` 只是预算。
- `affairs.ts:489,514,604`：chapter topK / 关键词 top100 / window topK；exhaustive 须全量写入 `exhaustive-affairs.json`，不能只留下 topK。
- `run-review.ts:1220`：`blockIds: bm.blocks.slice(0,200)` 改为全量（虽然它只 OCR）。
- `report/render-md.ts:731,716,943,948`：作者列表 15、分歧 30、覆盖不足 50/12 等仅属展示层；`report/export.ts:124` 30 条 C 类；exhaustive 增加 `review_exhaustive` 全量导出，普通导出保持原样。
- `ref-compare.ts` 的 PARSE_REF 上限：不属 exhaustive 的发现的候选池，但要记“未处理”披露；不得假装发现。

> 注意：不把“所有 `slice(0, N)` 都删”当目标；只对**输入数据/候选池**的截断做全量。渲染层可以有“前 N 条，全量见 JSON”，但必须在报告同页标明。

---

## 3. 设计

### 3.1 模式与入口

在 `runReview`、`runReviewFromBookMap`、`runStages` 的 options 增加 `exhaustive?: boolean` 及 `exhaustiveRounds?: { reviewRounds?: number; passesPerRound?: number; retryRounds?: number }`；默认 `reviewRounds=2`、`passesPerRound=4`、`retryRounds=0`。CLI 解析 `--exhaustive` / `--max-recall`，`--exhaustive` 与 `--arm A|A+` 冲突。`--precision` 缺省 recall；`callBudgetHardCap` 在 exhaustive 下不生效（但接受值，避免旧调参报错）。

**不要复制一个 `runStages` 副本。** 现有 `runStages` 已含 A/A+/B、检查点、并发、payload 与记账；拆分出约 4 个可复用 `runWindowRound` / `runChannelRound` / `runCardsRound`；不改旧行为的参数由 `exhaustive` 分支。若 `runStages` 不易分离，先写等价重构 PR，不先写新 fork。

### 3.2 调度 DAG

```
S0→S1  parse/quality/bookmap/mech/kb（无 LLM）
S2  round1：每块每轮窗口充分、4 路 lens、DEBATE、COMPLETENESS、PROOF；C1–C9 全量（C1/C2 双向）
S3  round2：在 r1 完成后独立跑；第二轮提示词不含首轮 ids；独立 key
S4 仲裁：全部候选保留到 raw/rejected/unanchored；可合并的必须有 dispositions/mergedFrom
S5  arbitrate + 报告
S6  ex-audit（coverage 100%、rounds=2、通道/审计）
```

- **两轮先后**，但 `round2` 是独立视角；不能用 round2 被第一轮候选污染。
- 每个 window 在两个轮内各 4 路独立；不加“每块2窗”的旧要求。
- 不要求所有章节同时结束；但**每章必须至少 1 窗**，如果空章（非 excluded）也必须跳过记录。

### 3.3 调用预算（`src/agents/budget.ts`）

```ts
type BudgetMode = 'cap' | 'unbounded'
interface CallBudgetReport {
  mode: BudgetMode
  hardCap: number | null
  hitCap: boolean
  used: number   // llm.statsCalls 差值
  base: number
  retries: number
  reruns: number
  byStage: Record<string, number>
  byRound: Record<number, number>
}
```

- cap 模式保留 328/492；exhaustive 的 `hardCap=null`、`atCap=()=>false`。
- 所有原先的 `used()>=hardCap` 改成 `atCap()；settleDelta` 只记 `hitCap` 未触发；`RunCalls.hardCap:number|null`。
- 完整类型更新清单：`src/agents/run-review.ts` 的 `RunCalls` 与 `ReviewRunResult；src/report/types.ts:87-90` 的 `hardCap?: number` / 相关渲染；`src/cli.ts` 输出；`eval/scale.ts` 和旧 tests（`agents-run.test.ts:704` 等）保留 `492` 期望。
- 禁止以 `max`/`token`/`estimated cost` 作停止条件；`reviewRounds` 仅完整性轮数，不算预算。若 API 401/402，按 auth abort 中止且披露。

### 3.4 上下文窗口（新 P0）

- 当前 `runtime.contextWindow` 例如 256,000；`estimateTokens` 只能作为保守上界。不要把总字符数直接传给一次 `maxBookChars`。
- 预算：`budgetLimit = floor(contextWindow * 0.82)`（保留 system、模板、输出、机械误差）。若 `totalChars + promptHead <= budgetLimit`，可直读全书；否则每章/窗口按 chunk 切成 `chunk 1..n`，`maxBookChars=0` 不再用来表示微摘要。
- 每个 chunk 覆盖全部 blocks（`chunkBlockIds` 的并集 = 全部块）；每块至少 1 个 chunk；chunk 生成确定性（每个 chunkIndex 对应 block 范围）。C1/C2 的跨章分析需要额外全章摘要/跨章层，但不能把 chunk 之外的块静默丢块。
- 写入 `exhaustive-chunks.json`（chunkId, blockIds, chars, requestTokenEstimate）；`exhaustive-stats.context.anyOverflow=true` 则审计 fail。若 `contextWindow` 缺省按 32,000 保守；不要按 256,000 假设。
- 不在单次调用里把 `maxChunkChars` 截短原文；整块/整章边界才换原文。
- 若 `contextWindow` < 单块长度（>8,000），该方法无法保单块完整；需按 `block` 继续 split 成 subblock，并标记 `splitBlockId`；但这不是常态的旧文静默截断。这里必须记录，不能当作成功。

---

## 4. 发现层

### 4.1 分类（29 类）

**保留**当前 15：`typo, punctuation, unit, numbering, arithmetic, citation, duplicate, consistency, logic, structure, evidence, coherence, style, data, compliance`。

**新增 14**：`number, date, format, references, proper_noun, terminology, formula, image, footnote, layout, omission, spelling_variant, translation, romanization`。

- `ModelCandidate.category` 是 string，因此不是“枚举限制”；必须把新增类同步到 `compliance/rules.ts` 的 `EDITING_CATEGORIES` / `CONTENT_CATEGORIES` 与类型/测试。
- 每个类别至少一条 finding 模板和至少一个测试夹具；不把旧类改名为新类。
- 不要为了 29 类去改 `completeness.md` 中旧枚举很多；在 prompt 的 `category` 字段允许新值。

### 4.2 S4：全量生成

- `runWindowReview` 的 `passes=4`, `lenses:true`, `includeProof:true`, `skipDebateOnUnanimous:false`, `precision:'recall'`。
- `debate` 的 rejected 不丢弃：保留为 `ModelCandidate`（带 `rejected`、reason、写入 `debate` 的 `rejected`），并同步 `exhaustive.rejected` 计数；不能由 `arbitrate` 静默丢弃。
- `completeness` 的输入 `survived.slice(0,80)` 要改为全部存活候选（v2.2 断言）；若总候选很大，使用全量 id 但允许 summaries 省略至原文可回读；不能跳过。
- 候选 list 必须覆盖 `proof` / `verifier` / `debate` / `completeness` 全部 pass 来源；`source.path` 透传。

### 4.3 S6 通道全量

- 现有 `runChannelDetailed` 在 `direction` 循环中用 `seen` Map 按 `blockId:charStart-charEnd` 去重（后到方向丢失）；exhaustive 需要把 key 包含 `direction`（或明确分离），并让 `ModelCandidate` 增加可选 `source.direction`（或用 `path` 的 `:d`）；`C1/C2` 正/逆候选都要保留。
- 当前 `runChannelDetailed` 对 C1/C2 是**顺序 2 次**；因此 v2.1 的“每通道并行”不是必要的，不要为了这句额外改并发。要改也可以，但必须保留 queue 的确定性。
- 只改变 §3.4 的截断/微摘要选择；不改变 `maxBookChars=0` 的旧 API 含义。

### 4.4 缺口分析（probe）

- 新增 `src/agents/exhaustive-probe.ts` 生成 5 个问题（是否无问题/漏隐性/重复/漏项/不确定）每章/窗；产出 `unknowns[]` 或 `confirmed_no_issue`（带 reason）。
- 不走「改稿」；仅记录。

### 4.5 第二轮独立

- `round2` 的 prompt 必须**不含 round1 的候选 id**；使用同一原文/上下文但不同渲染后的系统提示；不要写“查看第一轮候选”。
- 用 `source.round=1|2` 与 `candidate.path` 区分；同 anchor 同 `summary` 跨轮视为同一候选，但都保留 `candidateRounds`/`rounds` 信息。
- 两轮冲突 → `disagreement`，不删其一。

### 4.6 检查点（v2.2 新）

- 当前 key：`S4/window/<id>` / `S4/proof/<id>；S6/channel/<C>`。exhaustive 需要 `S4/window/<id>/r1`、`S4/window/<id>/r2`（同 A+）与 `S6/channel/<C>/r1`、`/r2`。
- `--resume` 只复用同一轮次的已完成；`unfinishedWindows` 按 `round/windowId` 标。缺少第一轮，第二轮绝不重跑；两者各自计入 `roundsDone`。
- `S2/S3` 的 book/chapter cards 可跨轮共用，但写在 `exhaustive-stats` 的 `rounds` 仍需 `2`。

---

## 5. 候选账（不再以“没有替代”为由丢掉）

- `RunReviewResult` 增 `exhaustive?: { rawCandidates, rejectedCandidates, unanchoredCandidates, unknowns, rounds: {...} }`（详细类型以 `exhaustive-types.ts`）。
- 写 `exhaustive/`：`candidates.raw.jsonl`、`candidates.rejected.jsonl`、`candidates.unanchored.jsonl`、`candidates.dispositions.jsonl`、`unknowns.jsonl`、`round-01.jsonl`、`round-02.jsonl`、`coverage-audit.json`、`exhaustive-stats.json`。
- `candidates.raw.jsonl` 每行必须带 `round`、`pass`、`origin`、`blockId`/`charStart`/`charEnd`、`anchor`、`summary`、`evidence`、`reason`、`mergedFrom`。
- `dispositions`：每一条 raw candidate 精确归入 `kept | rejected_by_debate | duplicate | unanchored | unknown` 之一，数量必须对账；`duplicate` 保留 `mergedFrom` 所有原行/轮次/证据。
- `review.json` 只加 `run` 与 `exhaustive` 摘要；不加入巨大的 raw 候选（那些留在 JSONL）。`rejected` 全量存于 `exhaustive/candidates.rejected.jsonl` 和 `review` 的稀疏摘要。
- `review-class` 中的“机械候选”不来自 raw JSONL；计数要在 `mechanicalKept` 科目单独列。

---

## 6. 报告与审计

### 6.1 报告

- 增加 `§0.5` 或 `§13`：模式、实际调用（每轮/阶段）、每轮窗口与通道覆盖、每轮 raw/rejected/kept、锚定状态计数、上下文、chunk、未知项、结论表、去重规则。
- “exhaustive”下的“全量”要求：输出章节/评论逐条完整，不从 30 条开始；`review_all` 导出全量。
- `review_letter` 仍是摘要；`author_list` 若按 15 条，exhaustive 的新 `review_exhaustive` 全量；不能只改摘要。

### 6.2 审计数据与 7 条新检查

**数据契约**：`AuditReviewInput` 新增 `exhaustive` 字段：

```ts
exhaustive?: {
  mode: 'exhaustive'
  rounds: 2
  calls: { hardCap: number | null; hitCap: boolean; used: number }
  coverage: Array<{
    round: number
    blocks: number
    blocksWithCoverage: number
    blocksWithPass4: number
    windows: number
    windowsFinished: number
    channelsFinished: number
  }>
  context: { contextWindow: number; anyOverflow: boolean; chunks: number }
  candidates: { raw: number; kept: number; rejected: number; unanchored: number; unknown: number; merged: number }
  dispositionsTotal: number
  unknowns: { disclosed: number }[]
  truncations: unknown[]
  files: { exhaustive?: boolean }
}
```

- 旧输入 `audit`、`coverage` 等仍兼容；exhaustive 模式所需总数由 `exhaustive` 对象承载。
- `cmdAuditReview` 目前只读 `review.effective.json`、`bookmap.json`、`report.md`（`src/cli.ts:506-516`），必须新增读取上述文件并无法读取时 exhaustive 失败；**不能从 `report.md` 无审计数**。
- 新检查（7 条）：
  1. `exhaustive-no-hitcap`：`audit.calls.hardCap === null && audit.calls.hitCap === false`
  2. `exhaustive-coverage`: 两轮 `rounds=2`；每轮 `blocksWithCoverage === blocks`（窗口并集每块>=1）、`blocksWithPass4 === blocks`；windows 全部收尾；**不要检查 `coveredBy>=2`**。
  3. `exhaustive-all-channels-finished`: 每轮 `channelsFinished === 9` 且 `unfinishedChannels=[]`。
  4. `exhaustive-all-windows-finished`: 每轮 `windowsFinished === windows`。
  5. `exhaustive-candidates-retained`: `rawTotal === dispositionsTotal`；每轮保留；kept + rejected + merged + unanchored + unknown = raw（机械另计）；`mergedFrom` 可追溯。
  6. `exhaustive-unknowns-disclosed`: 每个 `unknown` 在 `unknowns.jsonl` 有对应 `scope/round`；`unknowns` 为 0 也须有明确记录。
  7. `exhaustive-no-silent-truncation`：`anyOverflow` false；`truncations` 中所有展示截断有“全量截断文件”；报告中没有 uncontrollable 的“前N;不显示”途径。

- 失败时 `audit.ok=false`；旧 `review` 的 3 号退出、`audit-review` 的 7 号退出码保持 `cmd` 语义；`eval/ci-fixture` 用 `audit-review` 返回 7 断言。
- 旧 21 项检查全部保留（不得以新 7 条替代）。exhaustive 的 7 条是新增、仅 exhaustive 时，不是放宽旧规则。
- `audit.ts` 的输入审查包含 `exhaustive`；旧 `review` 的 `audit` 可能包含 `unfinishedChannels` 等，旧行为不变。

### 6.3 `exhaustive-stats.json`

```json
{
  "schema": "bookreview/exhaustive/1",
  "mode": "exhaustive",
  "rounds": 2,
  "roundsDone": [1, 2],
  "candidate": {
    "total": 0,
    "kept": 0,
    "rejected": 0,
    "merged": 0,
    "unanchored": 0,
    "unknown": 0,
    "rounds": [{ "round": 1, "raw": 0, "kept": 0 }, { "round": 2, "raw": 0, "kept": 0 }]
  },
  "coverage": {
    "perRound": [
      { "round": 1, "blocks": 0, "blocksWithCoverage": 0, "blocksWithPass4": 0, "windows": 0, "windowsFinished": 0, "channelsFinished": 9 },
      { "round": 2, "blocks": 0, "blocksWithCoverage": 0, "blocksWithPass4": 0, "windows": 0, "windowsFinished": 0, "channelsFinished": 9 }
    ]
  },
  "context": { "contextWindow": 32000, "chunks": 0, "anyOverflow": false },
  "calls": { "total": 0, "base": 0, "retry": 0, "rerun": 0 },
  "unknowns": 0
}
```

---

## 7. UI 与导出

- `serve` badge：`Exhaustive（无调用上限）`；不写“无 token 上限”。
- 列表显示 `round`、merged ID、disposition、unknown reason；过滤是 UI 改，不改机器数据。
- 新导出 `review_exhaustive`（全量 JSONL / `review_exhaustive.md`）；旧四处导出保持；`review_letter` 仍为摘要。
- 任何“前 15 / 前 30”须标注“被截断”并且与全量文件对。

---

## 8. 测试与门禁

### 8.1 必写测试

- `tests/exhaustive.test.ts`：1000+ raw candidates raw 与 dispositions 完整；`callBudgetHardCap=1` 时 exhaustive 不停；20 万字每 blockId 在每轮 context；两轮 prompt 不包含上一轮 id；检查点 `r1/r2` 不串、`--resume` 不重复。
- `tests/exhaustive-context.test.ts`：小 `contextWindow` 时 chunk 数量≥2，每个 block 至少 1 个 chunk，无原文截断；`anyOverflow=0`；C1–C9 全覆盖；`contextWindow` 缺省有 32,000 回退。
- `tests/exhaustive-audit.test.ts`：缺一轮/缺窗/缺块/缺 pass 4 → `audit.ok=false`；`audit-review` 实际 exit 7；`review` exit 3；缺少 `audit.json`/`exhaustive` 相关文件 fail，不能 skip。
- `tests/exhaustive-cli.test.ts`：`calls.hardCap === null`、`hitCap === false`；`--exhaustive --arm A` 拒绝 exit 2；`audit.json`、`runtime.json`、`review.json` 三处一致。
- `tests/exhaustive-budget.test.ts`：cap 模式仍 492；unbounded 下的 `atCap` 永远 false；`hitCap=false`。
- `tests/exhaustive-channel.test.ts`：C1/C2 两方向都保留；`direction` 不丢；`seen` 不合并两个方向。
- `tests/exhaustive-candidates.test.ts`：在 `completeness brief 80` 限制下，post >80 候选完整（少/evidence 不漏）。
- 旧 `tests/agents-run.test.ts`（hardCap 492 断言）、`tests/call-budget`、`tests/eval-scale`、`tests/eval` 保持原有 0 fail。

### 8.2 门禁

- `eval/ci-assert.ts` 加 `exhaustive-no-hardcap`、`exhaustive-flags`、`exhaustive-audit-fields`、`exhaustive-no-condensed-context`（检查静态 32k 输出）；
- 不把“整库无 `slice(0,`” 当静态断言，因为 `context/渠道范围` 有大量合法显示切片；改为 `extra` 的定向检查。
- `eval/gate.ts` 新增 `--exhaustive` / `--exhaustive-step` 步骤：mock → `review --exhaustive` → `audit-review` → JSON 断言，输出 `PASS` 或 FAIL；默认 10 步不变。
- `node eval/gate.ts --exhaustive` 在真实 API 下：500 多次调用由当前方案不限，但验收只需 mock 一行；真实 API 3 轮可另行加。

### 8.3 验收数字（更新）

| 项 | 目标 |
|---|---:|
| 旧单测 | 1261+ 全部 0 fail |
| 新单测 | 全部 pass |
| 1000 候选注入 | 1000 raw 入账、dispositions 对平；`review.json` 评论可对 |
| 20 万字 | 每 block 每轮至少 1 窗；每窗 4 路；`roundsDone=2`；100% 分块（若需要） |
| `calls.hardCap` | null；`hitCap=false`；实际调用 > `hardCap` 不得中止 |
| `audit.ok` | true；旧 21 + 新 7 |
| 覆盖 | blocks 与 passes 通过（不引用 `coveredBy` 的 2） |
| contextWindow 小 | ≥2 chunks、0 丢块 |

---

## 9. PR 顺序与工时

1. **PR1（0.5–1 天）审计骨架、类型、选项**：先写 `budget` 测试；补 `exhaustive` 选项与 `exhaustive` 类型；改定义 `RunCalls` / `ReportDocument` 的字段类型。
2. **PR2（0.5–1 天）关闭硬上限**：`atCap`、`settleDelta`、`RunCalls` 全链路；旧模式保持 328/492；旧测试更新。
3. **PR3（2–3 天）上下文与全量输入**：§3.4 chunk；`maxBookChars` 只用于单个 chunk；按 §2.2 补截断点与 completeness 80 条；在 `exhaustive` 生效；旧 32k 默认不回归。
4. **PR4（2 天）两轮与全量候选**：独立 rounds/keys；每轮候选、rejected、dispositions、JSONL；第二轮和检查点首轮不串；C1/C2 方向。
5. **PR5（1 天）报告/审计**：新 7 数据源；`auditReview` 与 `cmdAuditReview` 接入；`gate --exhaustive`；`review_exhaustive`；文档。
6. **PR6（0.5 天）UI**：badge、进度；不阻断。

**验收（每个 PR 都跑）**：`node tools/typecheck.ts；node --test tests/*.test.ts；node eval/ci-assert.ts；node eval/gate.ts`（旧模式 10 步）。

---

## 10. 代码片段（v2.2 修正版）

### 10.1 预算

```ts
const exhaustive = o.exhaustive === true
const errounds = o.exhaustiveRounds?.reviewRounds ?? 2
const hardCap = exhaustive ? null : (
  typeof o.callBudgetHardCap === 'number' && o.callBudgetHardCap > 0
    ? Math.floor(o.callBudgetHardCap) : CALL_BUDGET.hardCap
)
const atCap = () => hardCap !== null && used() >= hardCap
```
- `RunCalls` 的 `hardCap` 必须是 `number | null`；`validate`/`render` 也必须同步，不能只在 `run-review` 加 `null` 就能通过。

### 10.2 覆盖（不是窗口）

```ts
const windows = sliceWindows(bm) // 现有 API：无第二个 coveredBy 参数
const coverage = buildCoverage(bm, windows) // 默认 passes=4，coveredBy=windows*4
// per block:
const coveredByRound = windows.filter(w => w.blockIds.includes(b.blockId)).length >= 1
```

- 不要断言 `coverage.coveredBy >= 2`：1 个窗时 `coveredBy=4`（默认 `passesPerWindow=4`）已经超过 2；v2.2 用 `block.windows.length>=1` + 每轮 4 路。
- `v2.2` 不要求每块 2 窗；若恢复该需求，必须改为 `windows.length>=2`，不要用 `coveredBy>=2`。

### 10.3 上下文

```ts
const contextWindow = Math.max(1024, Number(runtime.contextWindow ?? 32000))
const allChars = bm.blocks.reduce((n, b) => n + (b.text?.length ?? 0), 0)
const budget = Math.floor(contextWindow * 0.82)
const needChunks = allChars + 2000 > budget
```

### 10.4 两轮

```ts
const rounds = exhaustive ? (o.exhaustiveRounds?.reviewRounds ?? 2) : 1
for (let r = 1; r <= rounds; r++) {
  const key = `S4/window/${win.windowId}/r${r}`
}
```

- 检查点 key 必须带轮次；旧 `cap` 模式仍使用原来的 `S4/window/<id>`，避免旧 resume 损坏。

---

## 11. 风险与应对

| 风险 | 对策 |
|---|---|
| 无调用上限导致长跑 | 每轮/阶段统计；实际耗时；不设执行截停；`--resume` 按轮次；`review` 可手工停止 |
| 上下文超窗 | §3.4 分块；chunk 覆盖 100%；`anyOverflow` 审计；禁止用单次 `maxBookChars=all` 假充 |
| 候选多 | raw JSONL 流式；`Map` 去重；最终 `review.json` 全量但不算旧 UI |
| 重复候选过多 | 只合并同 anchor+同 evidence；同 anchor 不同 summary 并保留多卡；不按“可能被误报”削波 |
| 检查点 | 两轮 key 1/2；跨轮 checkpoint 不泄漏；`--resume` 测试 |
| 审计字段未真实传入 | `AuditReviewInput` 增加；`cmdAuditReview` 读文件；缺则 fail |
| 旧门禁 | 不动 328/492 与门禁 10 步；旧级测试 |
| auth 401 | 不算 token 上限；`authAborted`+未完成披露；exit 非0 |
| 性能 | 全量候选变慢是预期；保持 `STAGE_CONCURRENCY=6`；不把 token/调用上限当停止；不以裁掉候选为优化 |

## 12. reviewer 验收清单

- [ ] typecheck 0 错；旧 1261 条 + 新增全部通过。
- [ ] `node eval/gate.ts` 旧 10 步全 PASS。
- [ ] `node eval/gate.ts --exhaustive` 全 PASS（mock）。
- [ ] `--exhaustive` 输出 `calls.hardCap=null`、`hitCap=false`，统一 `audit/review/runtime`。
- [ ] 1000 候选注入：raw 与 dispositions 100% 对账，最终 comments 不丢。
- [ ] 20 万字每个 blockId 每轮覆盖；`blocksWithCoverage=blocks`、`blocksWithPass4=blocks`、`roundsDone=2`。
- [ ] 小上下文 window chunk ≥2, 无丢块、无 overflow。
- [ ] 第二轮 prompt 不含第一轮 candidate ids；round-checkpoint 不互用；`--resume` 两轮正确。
- [ ] rejected/unanchored/unknown 存 JSONL 并给报告。
- [ ] `audit-review` 失败 exit 7；`review` 失败 exit 3；旧 21 项仍 PASS。
- [ ] review.json 新增 run 字段有文档；ReviewDocument type 扩充；旧 goldens old review.json 仍兼容。
- [ ] 原有 M-K2/W-004 等既存记录不在本任务改。
- [ ] docs/plan/README.md 与 docs/STATUS.md 登记本方案（v2.2）.

## 13. 不属于本方案

- 不改 `deepreview/`；不联网；不改凭证/余额/计费；不全自动改稿；不把穷尽调成“每条必给改法”。
- 不改 qa 门禁的现有 10 步语义；只新增 `--exhaustive` 门禁步骤。

## 14. 给接手 agent 的短指令

先读本文件 §2/§3/§9/§10；按 `src/agents/run-review.ts` 的 480–620、780–1150、1390–1590、`src/agents/channels/index.ts` 350–430、`src/agents/windows.ts` 390–443、`src/cli.ts` 200–250 / 506–520 对照实现。按 PR1→PR5 顺序，每步写测试；先修 `hardCap=null` 全链路类型，再做分块分块与两轮，最后补 audit；不要用 `grep "slice(0,"` 把所有切片一律删掉（按 §2.2 区分展示与数据输入）。
