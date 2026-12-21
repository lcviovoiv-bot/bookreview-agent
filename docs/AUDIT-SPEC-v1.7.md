# bookreview 方案 v1.7 × 实现 偏离审查报告

- 审查日期：2026-12-21
- 审查对象：`docs/plan/bookreview建设方案_大模型替代版_v1.7.md`（988 行，唯一权威）vs 仓库 HEAD `99cd0e1`
- 方法：5 块并行独立审查（§0–4 / §5 / §6–7 / §8 / §9–13），只读仓库 + 命令实测，每条偏离给出方案行号、原文要求、实际实现、证据与修复建议
- 基线：829 测试 0 失败、tsc 0 错、ci-assert 10 项 ok、`node eval/gate.ts` exit 0（6 步全 PASS）
- 原始偏离 24 条；合并同一根因后 **17 项**（原计数口误记为 18）；严重度：`BLOCKER 1` / `MAJOR 8` / `MINOR 6` / `INFO 2`
- **修复状态（2026-12-21）**：17 项全部修复 ✅（16 项审查员复核 ✅ + M-2 复核后 lead 接通 reportCtx ✅），见 D-055；全门禁通过后交付

> 判定口径：方案硬口径未满足 = 偏离；方案未定义、项目按最小可行决定新增 = 记决策、不算偏离；方案说了但已有 DECISIONS 豁免 = 不算偏离。已核对 D-001…D-053，避免重复申报已决策项。

---

## 一、BLOCKER（1 项，阻断交付）

### B-1. S2.5 / S3.5 时政上下文检索与注入完全未接线 ✅ **Fixed**

- **方案条款**：§6 行 302（S2.5）、行 304（S3.5）、行 305（S4）
- **要求**：S2.5 从目录 + BookCard / 章卡 / 台账抽关键词，按 `M-K2N > M-K2 > M-K3 > M-K1 > M-K4` 检索、`effectiveFrom ≤ asOf` 过滤、`supersedes` 解析，取章级 top-k ≤16 条/章，产出 `chapter-affairs-context.json` + `claims.json`；S3.5 按窗口正文关键词裁 ≤8 条（单条 ≤400 字），产出 `window-affairs-context.json`（空记 `no-affairs`）；S4 每窗 7 次调用的上下文须附本窗时政 top-k（带 eventId / 日期 / effectiveFrom / 原文）
- **实际**：`src/store/run-dir.ts:48-49` 仅声明两个产物文件名，全仓无任何读写方（`grep -rn 'chapter-affairs-context\|window-affairs-context\|chapterAffairsContext\|windowAffairsContext' src/ eval/ tests/` 只命中这两个常量）。`src/agents/context.ts` 有完整的 `affairs` 分支与预算裁剪（单测 `tests/agents-context.test.ts:353-417` 覆盖），但 `src/agents/run-review.ts:305` 的 `windowCtxInput()` 从不填 `affairs`，`:682` 调用 `runWindowReview` 时实际上下文不含时政段。S2.5 只落了 `claims.json`，章级检索未实现
- **DECISIONS 核查**：`grep 'S2\.5\|S3\.5\|章级检索\|时政.*上下文\|affairs-context' docs/DECISIONS.md` 无命中，**未豁免**
- **影响**：涉政 / 讲话 / 法规 / 时政条目在本窗 LLM 审读时拿不到权威时政上下文，与方案 §7 红线「涉政类没有 K 包逐字命中只进待核」的保障链条脱节；`kb-affairs-recall 8/8` 只是 eval 冒烟，不代表产品链接线
- **修复**：在 S2 后实现 S2.5 章级检索（按 asOf 过滤 + supersedes 解析 + 任职链缺口计数 + 写 `chapter-affairs-context.json`），S3 后实现 S3.5 窗口裁剪（≤8 条 / ≤400 字 / 孤块并入 / `no-affairs`，写 `window-affairs-context.json`），S4 的 `windowCtxInput()` 从该文件取本窗 affairs 注入 `WindowContextInput.affairs`；纳入 `audit.json` 产物清单与 ci-assert

---

## 二、MAJOR（9 项）

### M-1. 知识包首版底线未达，且无豁免决策 ✅ **Fixed**

- **方案条款**：§5 行 236-240、§9.2 行 826、行 846
- **要求**：M-K1 地名 ≥3 万、definition ≥3 万词条；M-K2 讲话/文献片段 ≥300 及五类名录；M-K3 现行有效覆盖 + 沿革；M-K4 常用国标全量；各包条目数达首版底线
- **实际**：5 个 `.bpkg` 均为开发期小样：`M-K1 total=30, place=4, definition=7`；`M-K2 total=15, speech=3`；`M-K2N total=2`；`M-K3 total=2`；`M-K4 total=4`（解包 `entries.jsonl.gz` 按 kind 计数）。`tools/build-mock-packs.ts:54-208` 为固定小数组。docs 标注「开发期小样」属实，但 **DECISIONS 无豁免决策**，`build-pack` 也无底线校验
- **修复**：交付 B2D/非开发投入数据使各包达首版底线并在 build-pack 加门槛；若缩范围，由 lead 在 DECISIONS 记明豁免，报告持续标注 mock、不得声称满足首版基线

### M-2. 报告缺少方案要求的替代降级披露字段 ✅ **Fixed**

- **方案条款**：§5 行 253、行 267/277、§9.3 行 884
- **要求**：首页与附录固定输出待核清单条数 / 涉政条目总数、M-K2 五类分项缺口、dataAsOf >7 天首页告警 / >14 天 stale、「替代版基线覆盖缺口」、K 包版本与日期、asOf/dataAsOf/晚于基准日条目数、调用重试与补跑次数、上下文裁剪记录
- **实际**：实测 `out/eval/arm-B/report.md` 只有 §1.2「待核清单 2 / 任职链缺口 1 / 职务声明未抽取 0」、§9.2「etype 11/13」、§12.5「知识包：未提供」；缺 M-K2 五类覆盖缺口与待核占比、辞书基线覆盖/待核条数、K 包版本与日期、晚于基准日条目数、调用重试/补跑次数、上下文裁剪记录。`reportCtx` 未传 `packVersions`，warnings 未传入报告
- **修复**：在 `run-review.ts` 的 `reportCtx` 补齐并传入 packVersions、etype 覆盖、M-K2 五类覆盖、辞书基线覆盖、晚于基准日条目数、calls.retryCalls/rerunCalls 与裁剪记录

### M-3. M-K2N 双人复核（录入人 ≠ 复核人）未强制 ✅ **Fixed**

- **方案条款**：§5 行 238、263、270、291
- **要求**：appointments/formulations 人工录入 + 双人复核，录入人 `enteredBy`、复核人 `reviewedBy` 二者不同，`origins.jsonl` 记 enteredBy/reviewedBy/reviewedAt/sourceUrl；复核签字前不写 signedOff
- **实际**：`tools/build-news-pack.ts:207-210` 对 enteredBy/reviewedBy 缺失仅 push warnings；`:328-342` 只用 `v.errors` 与 `signErrors` 拒绝；`:283-288` 的二人不同只约束 `signedOffBy/countersignedBy`。缺失或同人也可打包
- **修复**：把 enteredBy/reviewedBy 缺失或相等提升为 `validateNews` 的 error，补反向测试（缺字段、同人、复核晚于录入）

### M-4. 密钥轮换「旧钥签新钥」链未实现 ✅ **Fixed**

- **方案条款**：§5 行 289
- **要求**：新公钥由旧私钥签名，旧公钥到期后由 trust.json 按序替换，轮换不破坏已装包验签
- **实际**：`src/pack/types.ts:96-102` 的 TrustFile 仅 `keys/current/rotatedAt`；`src/pack/trust.ts:83-127` 只取当前公钥，无签名链、到期替换流程或轮换工具/测试
- **修复**：扩展 trust.json 为带签名的公钥记录（旧钥签新钥），实现 rotate 命令与 chain 校验，补测试（轮换后新包验签成功、旧包仍可验、伪造新钥/断链被拒）

### M-5. 辞书 definition 命中路径与裁决矩阵相悖 ✅ **Fixed**

- **方案条款**：§7.2 行 382
- **要求**：origin=rule、triage=suspected、pending 上限 MINOR（不得 BLOCKER/CRITICAL），确认后维持 suspected/MINOR，文案强制「非权威释义，待核辞书」，severityOverride 仅可降到 SUGGESTION
- **实际**：`src/mechanical/kb/norms.ts:83-94` 把 definition 基线做成 rule_k 候选（origin: rule_k、confirmState: pending、confirmSeverity: MINOR）；确认路径按 B 类走 adopt 后 triage 升 error、level MINOR。pending 上限与文案正确，但 origin/triage/confirmState/确认后语义与矩阵相悖
- **修复**：为 `definition_non_authoritative` 设独立非确认路径：origin 改 rule、confirmState 不设、actionPolicy 用 advice/risk 或专门策略，确认后保持 suspected/MINOR、不给系统替换

### M-6. format 未在程序上保证「必须在 fix 之后」 ✅ **Fixed**

- **方案条款**：§4 行 224、§8C.4 行 728
- **要求**：format 只读消费 fix 输出、必须在审校 fix 之后执行（单向）；反向只能「以 format 输出重跑 review」
- **实际**：`src/cli.ts:392-437` 的 cmdFormat 只读 bookmap / review.effective / format 目录，无 fix 产物或时间戳检查；`src/format/apply.ts:216-230` 缺省输入是 `--source` / 原稿或最近 format 输出，未检查 fix 是否运行
- **修复**：format apply 前检查 `changes.jsonl`/`skipped.jsonl`/fix 标记，缺省输入改为最近 fix 输出，否则拒绝并提示「请先 fix」；或由 lead 记一条显式豁免

### M-7. format 白话草案调用未在 audit.json 披露 ✅ **Fixed**

- **方案条款**：§8C.8 行 779
- **要求**：FORMAT_SPEC 调用记 runtime.json.formatCalls 与 format/run.json，不计入 328/492，**并在 audit.json 单独披露**（formatCalls / formatCallLimit），触顶拒并提示改用规则目录
- **实际**：`src/format/draft.ts` 以 `format/draft-calls.json` 累计（DRAFT_LIMIT=10 触顶拒绝），但 `audit.json` 写入体（`src/agents/run-review.ts:1127-1159`）无 formatCalls/formatCallLimit；`runtime.json` 仅默认值，`format/run.json` 无 formatCalls。D-025 只豁免「不写 runtime.json 与不计入 328/492」，**不豁免 audit.json**
- **修复**：audit 层从 `format/draft-calls.json` 汇总披露 formatCalls / formatCallLimit:10

### M-8. F-LITERAL-PAIR 命中 K 包区间未强制二次确认 ✅ **Fixed**

- **方案条款**：§8C.4 行 729、§8C.5 行 748
- **要求**：F-LITERAL-PAIR 命中 K 包区间（涉政 / 讲话 / 法规 / 时政，basis.pack 覆盖字符区间）时强制列入 conflicts.json 并要求二次确认，且不允许 `--force`
- **实际**：`src/format/scan.ts:114-120` 把规则 K + basis.pack / ref_llm 统一标 needsReview 写 `needs-review.json`，apply 时跳过；`:122-133` 的 `decide()` 只按 editorState 生成 dedup/conflict/forced，无 F-LITERAL-PAIR + basis.pack 专属冲突分支，也无「不允许 force」硬约束
- **修复**：scanBook 对 F-LITERAL-PAIR 且命中 basis.pack 区间的条目单独写 conflicts.json（带二次确认标记），apply 默认跳过且任何 force 不可覆盖

---

## 三、MINOR（6 项）

### m-1. `THINKING_HIGH` 档位未锁死（§4 行 166） ✅ **Fixed**

`src/config/constants.ts:5-16` 只锁死 `EXTRA_HIGH`，全仓无 `THINKING_HIGH` 常量/档位；doctor 探测 reasoning_effort 取端点接受的首个值，未强制 high/thinking。补常量并锁定，或记显式豁免。

### m-2. 关键文件落点缺失：etype-map.ts / edit/replace.ts / viewer/index.html+app.ts（§4 行 181/223/226） ✅ **Fixed**

- `src/mechanical/etype-map.ts` 不存在；13 项映射无单一工件，`src/report/render-md.ts:568` 硬编码默认值 `{covered:11,total:13,gaps:['译文检查','不规范名词']}`
- `src/edit/replace.ts` 不存在；replace 子命令复用 `cmdFix(a,'confirm')`，能力等价
- `src/viewer/index.html` / `app.ts` 不存在；`render.ts` 以模板字符串动态生成单文件 HTML（内联 CSS/JS，零外链），功能等价
- 修复：补三个文件落点，或由 lead 在 DECISIONS 记「等价合并/动态模板」映射决策（与 m-6 合并）

### m-3. 罗马数字规范性未覆盖（§4 行 183-201 etype 表第 3 项） ✅ **Fixed**

方案表标「罗马数字规范性 → 已覆盖」，但 `src/mechanical/rules/style.ts:445-469` 的 `SEQ_PATTERNS_DEFAULT` 只含中文数字、阿拉伯数字、①②③，无罗马数字正则；全仓 src/mechanical 与 lexicon 无罗马数字检查。补 R-SEQ-ROMAN 规则，或把该项替换为另一真实覆盖项以保持 11/13。

### m-4. 知识包 dataAsOf 超期按历史 asOf 判断（§5 行 267-268） ✅ **Fixed**

`src/agents/run-review.ts:576` 传 `effectiveNow: asOf`，历史 `--as-of` 会把数据新鲜度判断拉回历史日；CLI 透传 `--as-of` 无一次性确认提示与审计确认字段。产品路径应传真实评审日为 effectiveNow，显式 --as-of 加确认开关并写 audit.json。

### m-5. 编校层误报口径改写（§9.3 行 859） ✅ **Fixed**

`eval/eval.ts:695-741` 把「误报率 ≤5%」单方面实现为「≤5 条/万字」，无 DECISIONS 决策。补报百分比口径（误报条目 / 分母条目，白名单后 ≤2%）并保留条/万字作补充，或记决策说明口径映射。

### m-6. §9.1 仓库结构与方案路径无声不一致（§9.1 行 789-816） ✅ **Fixed**

`src/config/genre.json`、`context-budget.ts`、`src/llm/parse-ref.ts`、`learn.ts`、`src/mechanical/etype-map.ts`、9 通道分文件等方案路径未落盘，实际等价合并到 `constants.ts` / `runtime.ts` / `agents/` / `channels/index.ts` 等。建议 lead 记一条「方案路径 → 实际路径」等价映射决策，而非保持无声不一致。

---

## 四、INFO（2 项）

### i-1. etype 覆盖 11/13 缺独立门禁（§4 行 183-201、§9.3 行 884） ✅ **Fixed**

报告披露 11/13 与 gaps=['译文检查','不规范名词'] 与方案表一致，但该数字是报告层常量，无 `etype-map.ts` 工件与 ci-assert 断言。建议纳入静态断言从映射表计算。

### i-2. 发行前风险缓解动作无执行记录（§10 行 905-906） ✅ **Fixed**

Windows 打包冒烟、WPS 打开 w:ins/w:del 兼容测试、新闻片段 robots 检查与法务审阅全仓无记录。若属发布方职责，在 STATUS「已知缺口/非开发投入」列明责任方与触发时点；否则 B6 真稿试点前按 §10 执行。

---

## 五、综合结论（2026-12-21 修复后）

项目在红线（review.json 只读、actions.jsonl 唯一写入口、未确认 B 类不 error/不 fix、format 默认关闭同源、零外联、报告无禁语）与多数架构/裁决/报告机制上落实到位。**审查发现的 17 项偏离已全部修复并通过 lead 独立复核（D-055）**：B-1 时政上下文已接线（affairs.ts + S2.5/S3.5/S4，0 次额外 LLM）；M-1 知识包达首版底线（D-054，接受开发期 34MB 包体）；M-2/M-3/M-4 报告披露、双人复核、密钥轮换链补齐；M-5/M-6/M-7/M-8 辞书裁决路径、format-after-fix、formatCalls 披露、K 区间强制冲突均程序化保证；m-1…m-6 与 i-1/i-2 工件与口径补齐（含 ci-assert 10→11 项、罗马数字、误报率、路径映射、发行风险清单）。

**验收基线（修复后）**：tsc 0 错、867 测试全绿、`node eval/ci-assert.ts` 11 项 ok、`node eval/gate.ts` exit 0（6 步全 PASS）、mock eval 通过、包确定性两次构建 sha256 一致（详见 docs/STATUS.md）。逐项修复证据见 D-055 与各条目标题下的实现说明。
