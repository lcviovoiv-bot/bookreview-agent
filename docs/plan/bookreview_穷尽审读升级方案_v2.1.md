# bookreview 穷尽审读升级方案 v2.1

**状态**：可直接实施  
**日期**：2026-12-31  
**适用仓库**：`/Users/flunent/Documents/deepseek-harness/default-workspace/bookreview`  
**实施者**：任意 engineer / reviewer / 新 agent  
**默认目标**：把书稿中**所有可发现问题**找出来；召回优先；**不因 token 消耗或调用次数截断**。

> 本文件是新模式的实施合同；在 v2.1 与旧方案冲突时，**仅 `review --exhaustive` 模式按本文件执行**。A/A+/B 与现有门禁不退化，旧模式保持兼容。

---

## 0. 一句话架构

> **全量扫描 → 全量生成 → 结构化候选 → 证据化仲裁 → 全量报告 → 编辑确认。**

四个原则：

1. **任何阶段不能因为 token、调用次数或条数把候选截断。**
2. **所有候选必须保留**，除非满足明示的、可审计的「重复候选折叠」规则。
3. **发现与确认分开**：LLM 出候选，程序出裁决，编辑出确认；不得把确认当成发现的前置。
4. **每个“无问题”的结论要有覆盖证据**，没覆盖就报“未覆盖”，不得报“没有。”

---

## 1. 新模式的用户入口

```bash
node src/cli.ts review book.docx --out out/exhaustive \
  --exhaustive \
  --precision recall
```

建议同时支持短旗标 `--max-recall`（等价 `--exhaustive --precision recall`）。

### 1.1 必须新增的行为

| 行为 | exhaustive 要求 |
|---|---|
| `review.json` | 保留所有未重复的 `comments`，不再被 300 或任何 `maxIssues` 删掉 |
| `review.json` | `run.mode='exhaustive'`、`run.budget.mode='unbounded'`、`run.budget.billing` |
| `runtime.json` | 记录 `exhaustive: true`、`callBudget.hardCap: null`、`callBudget.hitCap: false` |
| `audit.json` | 记录 `calls` 实际数量，**不因调用次数停止**；无硬上限时 `hardCap` 写 `null` |
| 报告 | 不设“只看 Top N”；章节/问题全量列出 |
| 退出 | 只有输入无效、网络不可用、端点凭证失效等报错；**预算耗尽不报错** |
| CLI 输出 | `calls` 仍返回；`hitCap: false` |

### 1.2 不变的行为（红线）

- LLM 永远只出候选，程序做确定终判、去重、算术与锚点回定位；
- 未确认 `rule_k` / `confirm` 不进入改稿执行；
- 不覆盖原稿，不联网，不跳过 `audit-review`；
- 报告不出现“已核实 / 伪造 / 不存在”；
- 规则来源与知识包仍由人审、签名、防回滚；
- `review.json` 只读、`review.effective.json` 唯一裁决输入、`actions.jsonl` 是唯一用户写入口。

---

## 2. 现状清单：当前阻断穷尽的代码位置

动手前必须按此表逐项改，不要凭感觉施改。

| 位置 | 现状 | exhaustive 处置 |
|---|---|---|
| `src/config/constants.ts:35` `CALL_BUDGET.hardCap=492` | catch-all 固定上限 | 不改旧常量；在有条件 `--exhaustive` 时使用 `dynamicBudget`，无硬上限 |
| `src/agents/run-review.ts:505-576` `hardCap` / `capWarning` | 触顶停止新增调用 | exhaustive 时 `hardCap=null`，`used() >= hardCap` 短路条件为 false；记录实际 calls |
| `src/agents/run-review.ts:790,1045` S2 后 / S4 后触顶判断 | 会把阶段停掉 | exhaustive 下跳过这些判断，仅记录实际费用 |
| `src/agents/run-review.ts:1519` `RunCalls` | `hardCap:number`, `hitCap:boolean` | 扩展为 `hardCap:number | null`，加 `exhaustive`, `budgetMode:'cap'|'unbounded'` |
| `src/agents/channels/index.ts:367-388` 微摘要模式 | `maxChars=0` 默认 `microHead` + `cpSliceText`，正常长书会压成 32k | exhaustive 必须传 `maxBookChars = fullTextLen`（显式 number），不得走 `maxChars=0` 微摘要 |
| `src/agents/run-review.ts:1080` `effMaxBookChars` | 只在小书 ≤ 32k 才直读，大书走微摘要 | exhaustive 时永远直读全书（含全部 block） |
| `src/agents/run-review.ts:1220` `blockIds: bm.blocks.slice(0, 200)` | 某上下文输入截断 | exhaustive 改为 `bm.blocks.map(b=>b.blockId)`，不截断 |
| `src/agents/run-review.ts:943` `.slice(0, 30)` 章节 ledger | 只取前 30 | exhaustive 全量 |
| `src/agents/run-review.ts:329-339` ledger 前 30 行 | 截断 | 全量按全文预算；加入 `exhaustive` 探针 |
| `src/agents/context.ts:181,219,326` `slice(0, limit)` / `topK` | 窗口裁剪 | exhaustive 不裁剪；`WINDOW_BUDGET` 字符估算只作警告 |
| `src/config/constants.ts:37-43` `WINDOW_BUDGET` / `WINDOW` | 固定 7.5k 窗口等 | exhaustive 窗口大小不降；仍按 6–8k 或章节/上下文适配；**覆盖全部块，每块至少 2 个窗口** |
| `src/agents/cards.ts:142` `text.slice(0,maxChars)` | 字体/卡片截断 | 仅影响卡摘要；exhaustive 传不限或足够大；如摘要短，必须用原文回证 |
| `src/agents/affairs.ts:489,514,604` 时政 limits | 只取前 N | exhaustive 每个候选命中都保留在 `affairs-evidence`；不可因 top-k 导致缺项 |
| `src/agents/merge.ts` | 章级归并可能滤掉不同章的漏项 | exhaustive 只合并同锚点同义同源，不丢候选；未合并的仍进最终候选池 |
| `src/report/render-md.ts:691,716` `AUTHOR_LIST_LIMIT=15` | 作者问题清单截 15 | exhaustive 输出全量；`authorQuestions` 不再截 |
| `src/report/export.ts:124` `buckets.C.slice(0,30)` | 报告 C 类仅前30行 | exhaustive 全部行 |
| `src/report/render-md.ts` `disagreement.slice(0,30)` | 分歧表只显示 30 项；正文里“等 N”可接受，但**机器数据仍应完整** | exhaustive 必全量输出；可额外输出附件 summary，但数据不截 |
| `src/fuse/arbitrate.ts` 多步 `absorb...` / 最近重复 | 合并能删候选 | exhaustive 只能吸收完全重复证据或“同锚点同消息”的合并；不能因语义接近删发现 |
| `src/agents/run-review.ts:1299-1312` fuse 失败 fallback | fuse 不可用会降回最小文档（评论可能残缺） | exhaustive 必须不降级：fuse 失败时 audit 直接失败并披露 |
| `src/report/audit.ts` 里最终 ok 的检查 | 需加 exhaustive 的“无遗漏”硬检查 | 见 §6 |
| `src/agents/run-review.ts:570` `settleDelta` 中 hitCap | 调用记账只累计；`used` 仍可计算 | 无上限时不设置 `hitCap`，`calls` 只记录 |
| `src/llm/client.ts` 的 `jsonReruns` 默认 2、`CONTINUE_MAX` | 模型输出不完整时重试有限；exhaustive 可能漏 | 见 §4.4；exhaustive 用足够大（可配置），但不把它误作 token 预算 |

所有按 `slice(0, N)` 的**数据丢失型截断**要逐一搜出；只允许 UI 渲染层的“预览”，机器数据与报告 JSON 必须全量。

---

## 3. 运行时架构：不改旧链，新增 Exhaustive 调度器

### 3.1 模式路由

在 `src/agents/run-review.ts` 的入口根据 `opts.exhaustive` 分支：

```ts
export interface RunReviewOptions {
  // ...既有字段...
  exhaustive?: boolean
  exhaustiveBudgets?: {
    dynamic?: boolean        // true: hardCap=null
    maxPasses?: number       // 默认 2 轮独立审读
    maxRetryRounds?: number  // 默认 4 轮（可无限但要有保险）
    requestsBetweenRounds?: number
  }
}
```

不要一上来复制 `runStages` 500 行；**只改少量分支 + 在 `run-review.ts` 的新函数 `runExhaustiveReview`**，复用：

- `parseDocument`、`assessQuality`、`buildBookmap`（S0–S1）
- `runMechanical` + `checkKb`（L1）
- `runWindowReview`（S4）
- `runChannelDetailed`（S6）
- `arbitrate` + `renderReport`（S7）

### 3.2 调度 DAG

```
S0  Parse / Quality / BookMap        (无 LLM)
S1  Deterministic Layer              (L1：mechanical、K 包、规则、引文审计，无 LLM)
S2  全量 build:
      - 所有章节 100% 覆盖（窗口每块 ≥2 次）
      - 所有窗口跑 4 VERIFIER + DEBATE + COMPLETENESS + PROOF
      - 所有 C1–C9 通道全跑（C1/C2 正逆）
S3  首轮候选池（不裁）
S4  第二轮独立审读（第二把“不同”的视角，不丢首轮）
S5  去重（重复判定用 evidence+anchor）
S6  arbitrate（全量评论）
S7  报告（全量展示）
S8  二次覆盖审计（coverage 100%）
```

**关键：不要等 S2 全部结束才开 S4。** 但可在 `runExhaustiveReview` 中以 `stagePromise` 方式串行阶段；具体不必追加更复杂并发。

### 3.3 一条“无 token 上限”的记账 API

新增 `src/agents/budget.ts`：

```ts
export type BudgetMode = 'cap' | 'unbounded'
export interface CallBudgetReport {
  mode: BudgetMode
  hardCap: number | null   // exhaustive: null
  hitCap: false            // exhaustive 永远 false
  used: number             // 真实 HTTP 总数
  base: number
  retries: number
  reruns: number
  byStage: Record<string, number>
}
export function makeBudget(mode: BudgetMode, cap?: number): {
  used(): number
  add(n: number): void
  hit(): boolean    // cap 模式才可能 true
  snapshot(): CallBudgetReport
}
```

所有调用计数用 `llm.stats.calls` 差值；cap 模式保持当前 328/492 口径；exhaustive 模式下永不在 `capWarning` / `settleDelta` 里破断请求。

**禁止**以任何形式的成本字段作为循环退出条件；`exhaustive` 模式可用 `exhaustive.maxRounds` 作为**完整性重试上限**，且它是“轮次”不是 token，必须记录实际已做轮数。

---

## 4. 发现层升级：所有问题找人

### 4.1 26 类清单（必须全配）

统一 `detectClass`，让所有 `ModelCandidate.category` 至少属于：

`typo, style, punctuation, number, unit, date, proper_noun, terminology, citation, structure, consistency, logic, evidence, data, compliance, format, formula, image, footnote, references, layout, duplicate, omission, spelling_variant, translation, romanization`

现有 `CATEGORIES` 只有 15 个，补充 `date, proper_noun, terminology, formula, footnote, image, layout, omission, spelling_variant, translation, romanization`（以代码实际为准）并让每个类别至少一条 finding 模板。

### 4.2 S4 全量生成

`runWindowReview` 需传入：

```ts
{
  passes: 4,
  lenses: true,
  includeProof: true,
  skipDebateOnUnanimous: false,
  precision: 'recall',
}
```

**不能**把 `lenses` 留默认 false（当前默认会走原 verifier.md，而 v2.0 已要求四路正交）。exhaustive 必选。

每轮所有候选**保留**；不要先在调用内 `merge/debate reject` 后只存代表就丢弃。改动：

- `debate` 结果保留在 `candidate.basis.debateVerdict/reason` 与 `candidate.rejected?`，不是删除。
- 被 debate 判 rejected 的候选仍为 `triage:'suspected'` + `source.debateRejected=true` 留在最终 JSON 的 `review.rejected[]`，仅不再自动改。
- `completeness` 的漏项同样入候选。

### 4.3 S6 通道全量直读

- 取消 `maxChars=0 → 32k 微摘要` 默认；exhaustive 写 `maxBookChars = allBlockIds.length` 的文本长度，直读所有块（不按章截取）。
- C1/C2 正逆全保留，方向字段写入 `source.direction`。
- 每个通道**并行**跑两次（正/逆）也保留两次结果，不要选择前一次。

### 4.4 缺口发现（漏报审计）

新增 `src/agents/exhaustive-audit.ts`：

对每个窗口/通道，构造 5 条“反问”：

1. 这段是否无问题？如果不是，列出所有可指认的疑问；
2. 是否只检查了显性错误而遗漏隐性遗漏（漏词、错位、重复、时序、数量级）？
3. 是否只对一句话作答，而没有看该章上下文？
4. 是否用已有同类问题做过模板化？
5. 是否把“不确定”抹成“无问题”？

按模板 **`probe`** 产出 `missing` 项；若返回 `confirmed_no_issue` 必须写 `reason`，若缺证据，加入 `unknowns[]`。

### 4.5 第二轮独立审读

`passes=2` 是“时间维度”对照，不是累计同个模型：

- **独立会话**：每轮把第一轮的 `candidate ids` 从 prompt 中隐藏；只给原文；
- 第 2 轮系统提示改用 *“你是第二个独立审稿人，不知道上轮结论”*；
- 收集时标记 `source.round=1|2`；匹配同一问题用 anchor+normalized claim；
- 两轮冲突 → `disagreement[]` 留全部。

---

## 5. 候选不漏：保存 `rejected` / `unanchored` / `unknown`

`RunReviewResult` 增加：

```ts
exhaustive?: {
  round: 1 | 2
  rawCandidates: ModelCandidate[]
  rejectedCandidates: ModelCandidate[]
  unanchoredCandidates: ModelCandidate[]
  unknowns: { dimension: string; reason: string; scope: string }[]
}
```

写入 `out/<bookId>/exhaustive/`:

- `candidates.raw.jsonl`（after LLM, before filters）
- `candidates.rejected.jsonl`
- `candidates.unanchored.jsonl`
- `unknowns.jsonl`
- `round-01.jsonl`, `round-02.jsonl`
- `coverage-audit.json`

规则：

- `rejected` 不可删除，只由程序标 `disposition: rejected_by_debate | duplicate | unchanged`。
- `unanchored` 不可丢；文本原样保留；读者可显示但不可自动处理。
- `duplicate` 合并时保留 `mergedFrom` 全部 id/evidence。
- 同一个 `commentId` 不同的发现不可覆盖；`relatedCommentIds` 互指。

---

## 6. 报告与审计

### 6.1 报告必须展示

新增报告第 `§0.5 / §13` “穷尽审读披露”：

| 项 | 值 |
|---|---|
| 模式 | exhaustive，max recall |
| LLM 调用数 | 实际数字（无上限，不输出“触顶”） |
| 窗口覆盖 | x/x 块，二次窗口覆盖 x/x |
| 通道 | C1–C9 全部完成？ |
| 首轮/第二轮 | 每轮候选数 |
| 未锚定 | n（列出前 200 但 JSON 全量） |
| 未覆盖 / 未知 | 全部列出 |
| 未决项 | 全部列出（不隐藏） |
| 去重规则 | 3 条：anchor equal、exact duplicate evidence、declared `sameIssue` |

### 6.2 `audit-review` 新规则

必须加（不得以旧 audit 21 项替代）：

1. `exhaustive-no-hitcap`：`calls.hardCap === null && hitCap === false`
2. `exhaustive-coverage`：每块 `coveredBy >= 2`，每章有 ≥1 窗口
3. `exhaustive-all-channels`：`unfinishedChannels.length === 0`
4. `exhaustive-all-windows`：`unfinishedWindows.length === 0`
5. `exhaustive-all-candidates-retained`：
   `rawCandidates.length >= finalComments.length - mechanicalCount`，且
   `candidateDispositions.total == rawCandidates`
6. `exhaustive-unknowns-disclosed`：每个 unknown 在 `unknowns.jsonl` 有至少一条
7. `exhaustive-no-silent-truncation`：报告中任何数量 `truncated` 为 true 都 fail（除非是显示“前N条已折叠”且有全量 JSON）

**`auditReview().ok=false` 时 CLI exit 3（当前口径）**；不允许只增加 warnings 后 ok=true。

### 6.3 计数器

新增 `out/<bookId>/exhaustive-stats.json`：

```json
{
  "schema": "bookreview/exhaustive/1",
  "mode": "exhaustive",
  "candidate": {"round1": 123, "round2": 115, "merged": 10, "kept": 228},
  "coverage": {"blocks": 100, "blocksCoveredAtLeast2": 100, "channelsDone": 9, "channelsTotal": 9},
  "calls": {"total": 456, "base": 400, "retry": 20, "rerun": 36},
  "unknowns": 0
}
```

---

## 7. 界面与操作

- `serve` 顶部 badge 显示 **Exhaustive（无 token 上限）**；
- 预设查询仍允许筛选，所有条目可见；不做“只展示15条”；
- 问题列表增加“原始轮次 / 去重合并ID / 被拒原因 / 未知原因”；
- 任何可选过滤不得影响 `review.json` 或导出数据；
- 导出 `review_letter` 仍只给编辑摘要；**新导出 `review_exhaustive` 必须全量逐条**。

---

## 8. 测试、夹具、门禁

### 8.1 必写测试

- `tests/exhaustive.test.ts`：
  - 伪造 LLM 返回海量候选（1000+）→ 最终 `comments` 无截断，count 完全保留。
  - 设置 `callBudgetHardCap=1` 在 exhaustive 下**不得停**（`hardCap=null`）。
  - 超长文本 20 万字 > 32k：`buildBookContext` 输入包含全书所有 blockId（无微摘要替代）。
  - 第二轮 prompt 不包含第一轮候选 id。
  - `rejected` 候选仍然在 `rejectedCandidates`/JSONL 可读。
- `tests/exhaustive-audit.test.ts`：
  - 每块覆盖 <2 → `audit.ok=false` 的明确 failure
  - 通道未完成 → exit 3
  - `truncated:true` → fail。
- `tests/exhaustive-cli.test.ts`：
  - `--exhaustive` 后输出 `calls.hardCap:null, hitCap:false`（与 review JSON 一致）；
  - 再次跑 `--resume` 不重复计候选；检查点不会把 exhausted 当完成。
- 回归旧 `tests/call-budget.test` 保持通过，不能动 A/A+/B 默认参数。

### 8.2 必须更新的门禁

`eval/ci-assert.ts` 添加静态断言：

- `exhaustive-no-hardcap`：`--exhaustive` 路径不得读取 `CALL_BUDGET.hardCap` 作为停止；
- `exhaustive-no-slice`：在 exhaustive 模式下禁止 `candidates.slice(` / `comments.slice(`；
- `exhaustive-no-32k`：不得在 exhaustive 使用 `microSummaryChars` 的仅前段；
- `exhaustive-flags`：CLI 与 `runReview` 的 `exhaustive` 选项都可达。

`eval/gate.ts` 增加 `exhaustive` 步骤（或在 `--exhaustive` 参数启用）：

```
e2e: mock-dsapi → review --exhaustive → audit-review → JSON assertions
```

### 8.3 验收数字

| 项 | 门槛 |
|---|---:|
| 旧全量测试 | 全部保持 0 fail |
| exhaustive 测试 | 新增测试全部 pass |
| 1000 候选注入 | 输出 count=1000，不丢一 |
| 20 万字输入 | 每个 block 被输入；窗口覆盖 ≥2 |
| `calls.hardCap` | null；`hitCap` false |
| `audit.ok` | true |
| 旧 21 audit checks | 不回归 |

---

## 9. 实施步骤（按可独立合入的 PR 顺序）

### PR 1：审计与骨架（0.5–1 天）

1. 读 `docs/plan/bookreview_v2_upgrade_plan.md` §3.5/3.6、本文件 §2。
2. 新建 `docs/plan/bookreview_穷尽审读升级方案_v2.1.md`（本文件）。
3. 新建 `src/agents/exhaustive-types.ts` 和 `src/agents/budget.ts`（纯类型+纯函数），**先写测试**。
4. CLI 解析 `--exhaustive`，并在 `commonOpts` 传递 `exhaustive` 与 `exhaustiveBudgets`。
5. `runtime.json` 与 `RunReviewOptions` 加字段（可选，不破坏旧）。

验收：`node --test tests/exhaustive-budget.test.ts` pass；无旧测试失败。

### PR 2：去掉硬上限（1 天）

1. `run-review.ts` 里的 `hardCap` 改为 `number|null`；`capWarning()` 在 exhaustive 下直接 `return false`；S2 后的判断同理；`hitCap` 只能 cap 模式 true。
2. 在 `RunCalls` 保留 `hardCap` 字段兼容，exhaustive 的 `hardCap` 用 `null`。
3. 记账改 `makeBudget.billing`，`calls.total` 仍来自 `llm.stats.calls` 差值。

验收：设置 `callBudgetHardCap=1` 跑 exhaustive mock，至少会跑完全部计划调用（数量 assert ≥2、hitCap=false）；A/A+/B 旧测试原样 pass。

### PR 3：覆盖与输入全量（1–2 天）

1. 修 `run-review.ts:1080` 的 `effMaxBookChars`：exhaustive 传入全书文本长度（含全部 block），不走 `maxChars=0 微摘要`；
2. `buildBookContext` / `orderChapters` 的 `maxChars` 模式不改，但在 exhaustive 传 `maxChars > 0`；校验输入等于 `allBlockIds().length`（含所有 blockId），在 `exhaustive/coverage-audit.json` 记录。
3. 去 `blockIds.slice(0,200)`、ledger 30 行、卡片具体等只在该层不裁（机器数据可保留全量）。
4. 窗口覆盖改为每块 `coveredBy>=2`（目前 4 已足够），`buildCoverage` 输出证据。

验收：20 万字 fixture：`book-context` 含每个 blockId，输出无 `microSummary`、无 `truncated`。

### PR 4：全量候选流水（2 天）

1. `runWindowReview` 调用：`passes:4, lenses:true, includeProof:true, skipDebateOnUnanimous:false`；
2. 把 `debate.rejected` 从返回 `rejected` 列表保留而不是丢失（已存在 `reason` fields，归档）；
3. `runAllChannels` 全部 9 + C1/C2 双向原文，逐通道保存 raw candidates；
4. `runExhaustiveReview` 第二轮 `round2` 在首轮后独立跑，候选单独归档；不把首轮 id 喂到第二轮；
5. 新增 `candidates.raw.jsonl` / `rejected` / `unanchored` / `unknowns`。

验收：注入 1000 raw candidates，最终 JSONL 总行=1000（可 merge 但 `mergedCount` 对得上）；`final comments` 无硬截断。

### PR 5：报告与审计（1 天）

1. 报告 §13 穷尽审读披露；去掉 `AUTHOR_LIST_LIMIT` 对 exhaustive 路径的限制，导出 `review_exhaustive`；
2. `auditReview` 加 7 条 exhaustive 检查；
3. gate 新增 exhaustive 步骤并纳入 `eval/ci-assert.ts`。

验收：`node eval/gate.ts --exhaustive` 的 exit 0，输出 `coverage=100%`、`hardCap=null`、`hitCap=false`。

### PR 6（可选）：成本估算与 UI（0.5 天）

- CLI 只显示估算的调用/时间，不改执行；
- UI badge 与 progress；不使用 token 计量阻断任何操作；
- “成本”作为 `estCost` 仅对话呈现。

---

## 10. 代码级关键片段（可直接抄）

### 10.1 选项

```ts
export interface RunReviewOptions {
  exhaustive?: boolean
  /* ... */
}
```

`src/cli.ts` 的 `commonOpts`：

```ts
exhaustive: bool(a.flags.exhaustive) || bool(a.flags['max-recall']),
```

`RunReviewOptions` 透传到 `runReview` / `runReviewFromBookMap` / `runStages`。

### 10.2 预算守卫

```ts
const exhaustive = o.exhaustive === true
const cap = exhaustive ? null : (
  typeof o.callBudgetHardCap === 'number' && o.callBudgetHardCap > 0
    ? Math.floor(o.callBudgetHardCap)
    : CALL_BUDGET.hardCap
)
const atCap = (): boolean => cap !== null && used() >= cap
const capWarning = (stage: string): boolean => {
  if (!atCap()) return false
  hitCap = true
  warnings.push(`调用账触顶（硬上限 ${cap}）：已达 ${used()} 次，停止新增调用（${stage} 未完成）`)
  return true
}
```

所有原来 `used() >= hardCap` 的表达式改成 `atCap()`；`hitCap` exhaustive 永远 false。

### 10.3 全量 S6 输入

```ts
const allBooksChars = (bm.blocks ?? []).reduce((n, b) => n + (b.text?.length ?? 0), 0)
const effMaxBookChars = exhaustive ? Math.max(allBooksChars + 12000, 1) : /* existing */
```

并让 `runChannelDetailed` 在 `maxBookChars>0` 下用 `buildBookContext`/`orderChapters` 的直读全书路径。不要传 `maxChars=0`，因为 `0` 是微摘要。

### 10.4 扩大覆盖窗口

```ts
const windows = exhaustive ? sliceWindows(bm, { coveredByTarget: 2 }) : sliceWindows(bm)
```

若 `sliceWindows` 不支持 opts，先加可选第二参数；不要覆盖 `WINDOW.coveredByTarget=4` 默认。

### 10.5 保留被拒

```ts
const allRejected: ModelCandidate[] = [...rejected, ...(res.rejected ?? [])]
```

`runWindowReview()` 返回值已有 `rejected`，但当前 `runStages` 只 push 到 `rejected` 局部（用于 fuse），新增 `rejectedCandidates` 汇总并写 JSONL。

### 10.6 二次审计

```ts
const exAudit = {
  ok: !hitCap && unfinishedWindows.length === 0 && unfinishedChannels.length === 0
    && everyBlockCovered(bm, coverage, 2),
  failures: [...]
}
writeJson(join(outDir, 'exhaustive', 'coverage-audit.json'), exAudit)
if (!exAudit.ok) warnings.push(...)
```

---

## 11. 风险与应对

| 风险 | 对策 |
|---|---|
| 无 token 上限导致长跑 | 运行前显示预计调用数与最坏时间（仅估算）；不设硬截停；支持 `--resume` 检查点 |
| 候选 10 万条导致内存爆 | `candidates.raw.jsonl` 流式写；评审阶段用 `Map<commentKey>` 去重；JSON 数组按规范保留 |
| 重复候选比真候选多 | 同锚点+同 evidence 才 merge；`mergedFrom` / `derivedFrom` 可审计；不丢第一轮 |
| CLI 参数混用 | `--exhaustive` 与 `--arm A` / `A+` 冲突时拒绝；`--exhaustive` 强制 arm B |
| 旧门禁 `call-budget.spec` 失败 | 保留原 328/492 常量与测试，仅 `exhaustive` 分支用 null；未触发旧模式 |
| 报告中“等 N 条”被误认为截断 | 机器 JSON 全量、报告可摘要；`auditReview` 检查 `truncated=false` 在 exhaustive |
| 调用额度/账户限制导致 401/402 | 仍按现有 authAbort 规则快速中止，`authAborted=true` 与 `unfinished*` 全披露，exit 非 0；这不算 token 上限 |

---

## 12. 交付验收清单（reviewer 逐项 PASS/FAIL）

- [ ] `node tools/typecheck.ts`：0 错
- [ ] `node --test tests/*.test.ts`：0 fail
- [ ] `node eval/ci-assert.ts`：ok，含新增 exhaustive 断言
- [ ] `node eval/gate.ts` 旧模式下全 PASS（不退化）
- [ ] `node eval/gate.ts --exhaustive` 全 PASS
- [ ] mock `--exhaustive` 输出：`calls.hardCap === null`、`hitCap === false`
- [ ] 注入 1,000 候选：最终候选总账 = raw（含 merge 账），无 `slice(0, N)` 丢失
- [ ] 20 万字 fixture：每个 blockId 在 book-context 中，所有窗口 ≥2 覆盖
- [ ] 未锚定 / 被拒 / 未知均在 JSONL 中，且报告披露数量
- [ ] 旧 `review.json` / `review.effective.json` / `actions.jsonl` 契约不变
- [ ] report 无禁语、无内部枚举（沿用 15 条 ci-assert）
- [ ] `docs/plan/README.md` 与 `docs/STATUS.md` 登记本方案与实现 commit

---

## 13. 不属于本方案的事

- 不更改 Google DeepReview 的取证记录、`deepreview/` 仓库；
- 不接入联网检索，不碰凭据；
- 不把 LLM 输出直接自动改稿，仍走 A/B/C 与人工确认；
- 不做更大模型的凭据、余额或计费接入；
- 不把“穷尽”解释为“每条都给改法”：没有确定改法的 `advice` 仍按原契约。

---

## 14. 给接手 agent 的短指令

> 你接手 `bookreview` 的 Exhaustive 升级。先读本文件 §2/§3/§9 与 `src/agents/run-review.ts` 的 480–620、780–1150、1500–1580 行和 `src/agents/channels/index.ts` 的 367–430 行。按 PR1→PR5 顺序，每一步先写/跑测试，不改旧模式行为。先从 `src/agents/budget.ts` 与 `exhaustive` 选项开始，遇到任何“硬截断 / 预算退出”用 `grep -R "hardCap\|slice(0," src` 逐处判断。完成后逐条勾 §12。
