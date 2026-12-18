# bookreview 建设方案 · 大模型替代版 v1.7

> 定位：把整合方案 v1.0（双层一体）、整合方案 v1.1（三块必做：改稿 / 涉政法规 / 辞书）与《方正功能 × 大模型替代评估 v1.0》收拢成**一份可开工的建设方案**，主线是「本地大模型替代方正引擎」。
> 路线：**LLM 替代为主体 + 规则只留最小确定性集 + 知识包最小自建 + 采购全部可选 + 最新时政资料外挂注入**。
> v1.1 增补：接受「涉政 / 辞书走 LLM 定位 + 最小基线 + 待核清单」；新增 **M-K2N 时政增量包 + 每日/每周注入**（见 §5.1）。
> v1.2 增补：**开工零外部输入**——三项输入只在 **B6 试点与最终验收** 才需要（见 §11）。
> v1.3 增补：落《v1.2 审查报告》九步补丁（S2.5、契约修订、两段式确认、结构化谓词、人日 20、调用 328、验收四列）；新增 **§8A 双栏编辑工作台**。
> **v1.4 增补（2026-12-17）：落《v1.3 复审报告》§7 八步清单**——① **P0**：拆「确认通道（系统替换）/ 人工手改通道（`edit`，单独导出）」并统一 §2 / §6 S9 / §7.1 / §8 / §8A 全链语义；② `fix` 默认**逐条跳过**未确认项 + `unconfirmed-list.md`（仅 `--require-all-confirmed` 整体拒绝）；③ 定两层文件：`review.json` 只读快照 / `review.effective.json` 派生有效视图（`serve` / 报告重渲染 / `fix` / 终检只读它）；④ **确认后定级表**（5 行）+ `severityOverride`；⑤ 优先级补 **M-K3**、`CITE_PROBE` 并入 `PROOF_BOOK`、`holder()` 可判定前提 + P2 引述过滤 + `position` 口径；⑥ 植入清单 **108 项**（16+40+24+8+20）、B3 验收改「按实际窗数复算 + 30 万字账本模拟 328」；⑦ 审读门槛改 **点估计 ≥85% 且 Wilson 95% CI 下限 ≥70%**（n=40，34/40 可过）；⑧ P2 七条清理。
> **v1.5 增补（2026-12-17）：落《v1.4 复审报告》§6 十步清单**——① **P0-1** 面板契约补全（`commentId?` / `anchor` / `offsetsAfter` / `seen` / Ctrl+Z 走 `undo`）；② **P0-2** `confirmState` 扩到全部 `actionPolicy=confirm` 条目（B 类非 `rule_k` 不再死锁）；③ **P0-3** 新增**长尾组 60 项**（植入 **168 项** = 16+60+40+24+8+20），三臂改**配对口径**（点估计 ≥10pt 且 McNemar 精确 p<0.05）；④ **P0-4** PRD 追溯修复（新增 **§8B 报告 12 节 + Verdict + 路线图 + 作者问题清单 + `authorNote` + 编辑语映射**；`disagreement.json` + 「≥3 路同锚点」阈值写回硬规则）；⑤ S2.5 改**章级检索**、窗口级裁剪移到 S3.5 后；`manuscriptClaim` 定字段与产出方；**未审签包不裁决**；结构化字段**人工录入 + 双人复核**；引述过滤收紧；`asOf` >90 天告警；⑥ `effectiveFrom` 按包可选、M-K1 定级给单值 + 可判升 BLOCKER 条件、`hint` 禁调级、跨包日期字段统一；⑦ `offsetsAfter` 落盘、白名单粒度、`LEARN` 改读 `actions.jsonl`、`--auto-adopt-a` 先写 `batch_adopt`、手改限**块内编辑**、`skipped.jsonl` 独立、批量只写 `actions.jsonl`；⑧ 调用**基准 328 / 硬上限 492（1.5×）**、人日 **25.0**（含 B2D 数据工程 3.0）、`--arm` 开关、`coveredBy ≥99%` + 披露、`audit-review` / `audit-fix` 拆分、编校 16 项定稿（不再扩样）；⑨ **辞书自建基线**（Wikidata / 公开规范表释义，低置信 + 强制待核）、M-K2 五类覆盖口径、方正 `etype` 对照表（13 项）、`--precision` 开关、占比口径统一、**单窗输入预算表**；⑩ §12 改「沿用并修订」、§9.1 仓库树补全、§3 架构图补 S2.5 与 M-K2N、Notion 同步不用裸 `+`。
> **v1.6 增补（2026-12-18，按用户需求）：新增「格式调整」板块（§8C，全书体例统一，需求驱动，默认关闭）**——① **整本书自动统一格式**：`format` 独立支线（不进 S0–S9），**13 条封闭规则**（引号 / 括号 / 省略号 / 破折号 / 标点全半角 / 中英文空格 / 冗余空白 / 千分位 / 单位 / 序号层级 / 日期 / 题录著录 / 字面替换对）覆盖全书块（标题 / 正文 / 表 / 图题 / 脚注 / 参考文献 / 页眉页脚）；② **默认关闭、编辑给需求才改**：不给 `format/request.json` 不跑；默认 dry-run 只出影响清单（0 文件被改）；未勾选不应用；`review` / `fix` 不调用、不读 `format/`、不改 `review.json` / `review.effective.json`；③ **只动字符级体例，不碰版式**（字体字号 / 行距 / 版心 / 分栏 / 页面设置 / 样式定义 diff = 0），不碰结构（增删块 / 拆并段 / 表格结构），跳过区沿用「文本框 / 域代码 / 已有修订区」并列清单；④ 新增 **§8A.7 面板「格式调整」页签**（默认空态）；⑤ 人日 25.0 → **26.5**（新增 **B5F 1.5**；B6 最早第 22 人日，B2D 并行第 19）；调用基准 328 / 硬上限 492 不变（白话需求 `FORMAT_SPEC` ≤1 次/需求单单列 `formatCalls`，不计入）。
> **v1.7 增补（2026-12-18，落《v1.6 复审报告》§7 十二步清单，**十二步全部落地**）**——① **步 1（P0-1）**：`PROOF_BOOK` 长尾候选（`typo / collocation / punct_ctx / concept`）**归入 B 类**，`actionPolicy: confirm`、`confirmState: pending → confirmed`；确认后 `error / MINOR`（命中词表且影响语义者 `MAJOR`），**一律不得升 BLOCKER / CRITICAL**，`severityOverride` 仅 MINOR ↔ MAJOR；不入 A 类的理由是**定位来自 LLM 而非纯规则扫描**；`actionPolicy` 四值完备性入 `audit-review`；未确认长尾候选必须计入 §12 附录；三臂 A vs A+ 明确为**候选层计数**。② **步 2（P0-2）规则同源**：13 条格式规则全部复用审校层 `mechanical/rules/*` ＋ `lexicon/*.tsv`，`format` 只做外壳、**不实现第二套判定**（CI 静态断言 0 处独立实现）；偏离国标走 `format/overrides.json`；冲突检测扩到审校条目**全 `editorState`**；写明「format 与审校批量改的差异 = 按编辑目标形态统一 vs 按国标判错」。③ **步 3（P0-3）输入输出链**：`--apply` 缺省 `--input` = 最近一次 `--apply` 输出、否则原稿，连同 sha256 记入 `format/run.json`；幂等验收改为**以第一次输出为 `--input` 重跑同 request → 0 命中**（原「对原稿再跑一次」永远失败）。④ **步 4（P0-4）单向约束**：`format` 必须在审校 `fix` **之后**执行；反向唯一合法路径是**以 format 输出重跑 `review`**（旧快照与 `actions.jsonl` 作废）；`format` 不提供 `offsets.json`；§9.3 增「先 format 后复用旧有效视图的运行 0 次」；§10 增锚点失效风险行。⑤ **步 5–11（P1 共 17 子项）**：冲突口径（`dismissed` 默认 skip ＋ `--force-dismissed` 留痕 / `adopted` 去重或跳过 / `edited` 一律跳过 / 含 `llm` 题录 `needsReview` 默认 skip / `F-LITERAL-PAIR` 命中 K 包区间强制冲突且不可 `--force` / 引文块·古籍原文·代码块**默认排除**）；回滚改为「作废该批输出 ＋ `revertedAt`」、链式**只允许逆序**；去重只记 `format/changes.jsonl`（带 `dedupOf`）；写入口改为「审校 `actions.jsonl` / 格式 `format/decisions.jsonl` 互不读写」；`review` / `fix` 固定写 `formatRequestId: null`；§11.3 时间线改「第 22 / 第 19 人日、B0–B5F 于 21.5 / 18.5 结束」；`scope.type` 补枚举；§12 措辞修正并补 v1.6 审查报告行；B5F 1.5 以规则同源为前提（否则 3.0）；M-K2 五类名录（约 3,150 条）移入非开发投入（约 20 人日一次性）；Verdict「未修」补 `edited`（已处理、标「人工改（未确认）」）与 `stale`（未处理）；`hint` 禁用词行改为「确认无误（封案）/ 改为需修改」两个动作（新增 `mark_needs_fix`，该行不出现「修改」按钮）；`FORMAT_SPEC` 设 **≤10 次/需求单**硬上限；`F-QUOTE-CURLY` / `F-DATE-FORMAT` 补 `exclude[]`。⑥ **步 12（P2 七条）**：12 节口径（§1–§12 ＋ §0 前置段 ＋ §7A 子节）、§2 落点改「支线（§8C）」、bookmap 块类型补页眉页脚 / 批注、编校 16 项去冗余、「不做」补「不改图片 / 公式 / 表格内数字语义」、报告「正文 0 条 / 附录最多 1 行」、汇报 PPT 重出第 11 / 12 页并加格式调整页。**人日 26.5（两个变体：独立实现规则 28.0；B2D 承担名录 28.5）、调用 328 / 492 不变。**
> 用户：出版社责任编辑 ｜ 部署：本地离线，仅对接本地 dsapi ｜ 日期：2026-12-18

---

## 0. 一页读懂

| 问题 | 替代版 v1.7 的答案 |
| --- | --- |
| **v1.7 新增什么？** | **落《v1.6 复审报告》§7 十二步清单（4 条 P0 ＋ 17 子项 P1 ＋ 7 条 P2 全部落地）**：① `PROOF_BOOK` 长尾候选归 B 类（`actionPolicy: confirm`、定级表新增第 6 行、禁 BLOCKER / CRITICAL、附录披露、三臂改候选层计数）；② **格式规则同源**——13 条全部复用审校层 `mechanical/rules/*` ＋ `lexicon/*.tsv`，`format` 不实现第二套判定，偏离国标走 `overrides.json`，冲突检测扩到审校条目**全 `editorState`**；③ **输入输出链**——`--apply` 缺省 `--input` = 最近一次输出、记入 `run.json`，幂等验收改为「以第一次输出为 `--input` 重跑 → 0 命中」；④ **单向约束**——`format` 必须在审校 `fix` 之后，反向只能「以 format 输出重跑 `review`」；⑤ 回滚改为「作废输出 ＋ `revertedAt`、链式只允许逆序」；⑥ 引文块 / 古籍原文 / 代码块**默认排除**；⑦ `needsReview`（含 `llm` 题录、K 包区间字面替换）默认 skip、后者不可 `--force`；⑧ Verdict「未修」补 `edited` / `stale`；⑨ `hint` 禁用词行改两动作（新增 `mark_needs_fix`）；⑩ `FORMAT_SPEC` ≤10 次/需求单；⑪ B5F 1.5 以规则同源为前提（否则 3.0），M-K2 五类名录移入非开发投入（约 20 人日）；⑫ P2 七条清理（12 节口径 / 落点 / bookmap 块类型 / 冗余 / 「不做」补行 / 附录措辞 / PPT 重出）。人日 **26.5**（变体 28.0 / 28.5）、调用 328 / 492 不变。 |
| **v1.6 新增什么？** | 新增**格式调整**（全书体例统一，需求驱动，默认关闭，§8C）：`format` 独立支线，13 条封闭规则；编辑给 `format/request.json` 才跑（规则目录勾选 **0 调用**；一句白话 → `FORMAT_SPEC` **1 次**出草案）；默认 **dry-run** 出影响清单 → 勾选 → `--apply` 写修订痕迹 / 勘误表；**只动字符级体例、不碰版式、不改审校结论**；新增 §8A.7 面板「格式调整」页签；人日 25.0 → **26.5**（+B5F 1.5）。 |
| 建设路线是什么？ | **能交给本地 LLM 的（语义、长尾、候选定位、误报归纳）全部交给 LLM；有唯一正确答案的（逐字、编号、格式、配对、改稿执行）留给程序；知识类不再等采购，先用最小自建基线，未覆盖的一律进「待核清单」。** |
| **v1.5 新增什么？** | 落《v1.4 复审报告》§6 十步清单：① **P0-1** 面板契约可落盘（`commentId?`、`anchor`、`offsetsAfter`、`seen`、Ctrl+Z 走 `undo`）；② **P0-2** `confirmState` 扩到全部 `actionPolicy=confirm` 条目；③ **P0-3** 新增**长尾组 60 项**（植入 **168 项**），三臂改**配对 + McNemar** 口径；④ **P0-4** PRD 追溯回填（**§8B**：Verdict / 12 节 / 路线图 / 作者问题清单 / `authorNote` / 编辑语映射 / `disagreement.json` + ≥3 路阈值）；⑤ 时政链路（S2.5 章级检索 + S3.5 后窗口裁剪、`manuscriptClaim` 字段与产出方、未审签包不裁决、结构化字段人工双人复核、引述过滤收紧、`asOf` >90 天告警）；⑥ `effectiveFrom` 按包可选、M-K1 定级单值 + 可判升 BLOCKER、`hint` 禁调级；⑦ `offsetsAfter` / 白名单粒度 / `LEARN` 读 `actions.jsonl` / `--auto-adopt-a` 先写 `batch_adopt` / 手改限块内 / `skipped.jsonl` / 批量只写 `actions.jsonl`；⑧ 调用**基准 328、硬上限 492**、人日 **25.0**、`--arm`、`coveredBy ≥99%`、`audit-review / audit-fix` 拆分；⑨ **辞书自建基线**、M-K2 五类覆盖口径、方正 `etype` 对照表 13 项、`--precision`、单窗输入预算表；⑩ §12 改「沿用并修订」、§9.1 仓库树补全、§3 架构图补 S2.5。 |
| v1.4 带来什么？ | 双通道导出（确认通道 = 系统替换 / 人工手改通道 = `edit` 单独导出）、`review.json` 快照 vs `review.effective.json` 有效视图、确认后定级表 + `severityOverride`、108 项植入清单、审读门槛「点估计 ≥85% 且 Wilson CI 下限 ≥70%」。 |
| v1.3 带来什么？ | S2.5 时政检索注入、§7.0 契约修订、两段式确认、时政结构化谓词 P1 / P2、§8A 双栏编辑工作台（左原稿标黄可直接改 / 右原因·建议 + 修改 / 不修改 / 批量修改）。 |
| 相对整合方案 v1.1 变了什么？ | ① 整合方案 v1.1 的「借优先、自建兜底」翻转为「**自建 + LLM 优先，借是可选增强**」；② 新增 3 个模型调用点（`PROOF_BOOK`（含 `cite_suspect` 并入）/ `PARSE_REF` / 离线 `LEARN`）；③ 新增 **M-K2N 时政增量包**，按日/周把最新时政资料注入 LLM 上下文；④ 采购不再是开工前置，工期与预算不再被授权卡住。 |
| 还要不要采购？ | **不作为前置**。法规官方公开文本免费自建；人民社镜像（约 69 万元）、辞书授权、法规光盘（1,000–4,000 元/年）列为**可选增强**——拿到就换包，`.bpkg` 接口不变。 |
| **开工要先给你什么？** | **什么都不用给，今天就能开工。** 本地 dsapi 三项 / 测试书稿 / 书稿类型与社内规范只在 **B6 试点与最终验收** 才需要（另加时政构建机 + 审签人，§11.3）；开发期用 `mock-dsapi` 假端点（同协议）+ 自造合成样书（含 168 项植入评测书）+ 默认「学术专著 + 国标体例」替代，三者到位后只改配置、接口不变（见 §11）。 |
| 最新时政怎么处理？ | LLM 不联网、**不靠参数记忆**。构建侧按日/周从官方公开源打 **M-K2N 时政增量包**（会议 / 文件 / 讲话 / 人事 / 口径 + 日期 + 原文 + 来源），每条携**人工录入并经双人复核**的 `appointments / formulations`；**未审签的包只读不裁决**。运行期 **S2.5** 做**章级**检索（top-k ≤16 条/章），**S3.5** 切片后按窗口正文裁到 ≤8 条注入 S4；**LLM 只定位与判断，程序只用两条谓词裁决**：**P1** `holder(position, asOf) != manuscriptClaim`（任职链可算才判，不可算 → 不命中、入待核并计「任职链缺口 N」）；**P2** 旧提法在新口径生效后仍被使用（**仅引号内或引述标记共现才过滤**）；`exactText` 仅作依据展示；命中 → `rule_k / pending`（suspected，最高 MAJOR）→ 编辑确认后按定级表升 error；未命中进待核。报告标 `dataAsOf` 与 `asOf`；包 >7 天告警、>14 天强制待核；`asOf` 距今 >90 天告警。 |
| **整本书能自动统一格式吗？** | **能，但默认关闭——只有编辑给出格式需求才改（§8C）。** 编辑给需求单 → 全书扫描（标题 / 正文 / 表 / 图题 / 脚注 / 参考文献 / 页眉页脚 / 批注）→ 先出**影响清单**（dry-run，0 文件被改）→ 勾选 → `--apply` 出修订痕迹 Word 或勘误表。规则封闭 **13 条**：引号 / 括号 / 省略号 / 破折号 / 标点全半角 / 中英文空格 / 冗余空白 / 千分位 / 单位 / 序号层级 / 日期 / 题录著录 / 字面替换对。**不碰版式**（字体字号 / 行距 / 版心 / 分栏 / 页面设置 / 样式定义 diff = 0）、不碰结构（增删块 / 拆并段 / 表格结构）、不改图片 / 公式 / 表格内数字语义；跳过文本框 / 域代码 / 已有修订区，**引文块 / 古籍原文 / 代码块默认排除**，全部列清单；不改 `review.json` / `review.effective.json`、不进审校结论与定级；原稿不覆盖。**v1.7 四条硬约束**：① **规则同源**——13 条全部复用审校层 `mechanical/rules/*` ＋ `lexicon/*.tsv`，不另起一套实现，偏离国标走 `format/overrides.json`；② **单向执行**——必须在审校 `fix` **之后**跑，反向只能「以 format 输出重跑 `review`」；③ **幂等口径**——以第一次 `--apply` 的输出为 `--input` 重跑同 request → 0 命中（不是「对原稿再跑一次」）；④ **冲突看全状态**——与审校条目同区间（`open / dismissed / adopted / edited`）不一致一律跳过，`dismissed` 须 `--force-dismissed` 才覆盖，含 `llm` 题录与命中 K 包区间的字面替换默认 skip。 |
| 替代后能力会掉吗？ | 会掉在「权威背书」上：涉政 / 辞书 / 时政类没有权威条目（或结构谓词未命中）时**不下结论**，只进待核清单并由报告披露。这是红线，不是缺陷；买包或社内规范补库即可把待核变确定。辞书保留**免费自建基线**（Wikidata / 公开规范表释义，低置信、强制标「非权威释义，待核辞书」）。 |
| 工期与预算 | **约 26.5 人日（单人约 5.5 周；含 §8A 双栏面板 2 人日、B5F 格式调整 1.5 人日、B2D 数据工程 3 人日可并行 / 外包、B6 长尾组盲评 +1.5 人日）**；采购 0 元（可选增强另计）。**v1.7 两个变体**：① B5F 1.5 以「规则同源复用」为前提，独立实现 13 条规则需 3.0 → 合计 **28.0**；② M-K2 五类名录（约 3,150 条，基本需人工查证）移入**非开发投入约 20 人日（一次性）**，若改由 B2D 承担则 B2D 3.0 → 5.0 → 合计 **28.5**。 |
| 模型预算 | **基准 328 次 / 30 万字**（12 章 / 40 窗：S2 25 + S4 280 + S5 12 + S6 11；S2.5 / S3 / 终检 0）；`PARSE_REF` ≤10 另计；**重试与补跑上限 164 次（0.5×），硬上限 492 次（1.5×），触顶告警并披露未完成项**；白话格式需求 `FORMAT_SPEC` ≤1 次/次、**每需求单硬上限 ≤10 次（v1.7）**，单列 `formatCalls`，**不计入 328 / 492**（规则目录勾选方式 0 次）。明细见 §3 调用清单表。 |
| 验收主线 | 编校 16 项 ≥95%（**固定 16 项、允许漏 0**）、审读 BLOCKER+CRITICAL 召回**点估计 ≥85% 且 Wilson 95% CI 下限 ≥70%**（n=40，34/40 即过）、**改稿误改 0**、**三臂 A / A+ / B 在独立长尾组（60 项）上：A+ 相对 A 点估计 ≥10pt 且 McNemar 精确 p<0.05，MAJOR 以上误报不破 0.5 条每万字**、**未确认 `rule_k` 0 条被系统替换**、断网 0 外联（统计口径见 §9.3）。 |

---

## 1. 路线切换：整合方案 v1.1 → 建设方案 v1.7

| 维度 | 整合方案 v1.1（借优先） | 建设方案 v1.7（LLM 优先 + 时政注入 + 格式调整） |
| --- | --- | --- |
| 涉政 / 重要讲话 | 等人民社镜像 + 新华社禁用词授权 | LLM 定位引用片段 → 最小 K2 基线逐字比对 → 未覆盖进待核；采购作增强 |
| 最新时政消息 | 无专门机制（库外即待核） | **新增 M-K2N 时政增量包（日/周更）+ 检索注入**：LLM 按最新会议/文件/讲话/人事判断稿件是否过时或口径不符，程序按条目逐字比对 |
| 法规 | 官方文本自建 + 光盘补沿革 | **官方公开文本全量自建**（免费、可立即开工）；光盘可选 |
| 辞书 / 百科 | 谈阿帕比 / 大百科 / 聚典离线授权 | 公开规范表 + 算法表 + 行政区划自建；**新增免费自建释义基线（Wikidata / 公开规范表释义，低置信、强制标「非权威释义，待核辞书」）**；权威释义仍由 LLM 给候选、不落结论 |
| 字词 / 长尾 | 规则表 + 社内反馈 | 规则表保留，**新增 `PROOF_BOOK` 负责长尾错字、搭配、语境消歧** |
| 脏题录 | 正则 + 规则 | 正则失败时 **`PARSE_REF` LLM 抽字段 → 程序 GB/T 7714 复核** |
| 全书格式统一 | 无专门机制（只有标点 / 全半角等错点的自动修改） | **v1.6 新增 `format` 支线（§8C）**：编辑给需求单才跑，全书字符级体例统一（13 条封闭规则），默认关闭、先出影响清单、**不碰版式**；**v1.7：13 条规则同源复用审校层实现、必须在审校 `fix` 之后执行（单向）、冲突检测覆盖审校条目全状态** |
| 误报沉淀 | S8 规则回灌 | 加 `LEARN`：LLM 聚类误报 → 候选白名单/词库 → 人审 → 打新 K5 包 |
| 采购前置 | 有（2–8 周） | **无** |
| 工期 | 基线约 10 天 + 增量 7–9 天 | **约 26.5 人日**（见 §9.2；含 §8A 面板 2 人日、B5F 格式调整 1.5 人日、B2D 数据工程 3 人日可并行） |

> 一句话：整合方案 v1.1 用钱和授权换权威库；建设方案用**调用量 + 护栏 + 待核清单**换时间和启动速度。两者共用同一套 `.bpkg` 与检查器接口，日后买包即插即用。

---

## 2. 替代边界（做什么、不做什么）

| 类别 | 占比（主观，取《方正评估 v1.0》§3 口径） | 方正任务 | 替代版的实现 | 落点 |
| --- | --- | --- | --- | --- |
| **LLM 原生替代** | ~15% | 语义逻辑、句式杂糅、概念误用、论证链、跨章一致性、结构失衡 | 4 路独立审读 + 辩论 + 完备性；9 条全书通道 | L2 |
| **增强混合（LLM 召回 + 程序裁决）** | 35–40% | 长尾错字 / 搭配 / 语境消歧；涉政 / 讲话 / 法规引文定位；纪年 / 地名 / 专名 / 古诗文候选；脏题录抽取；误报归纳 | `PROOF_BOOK`、`PARSE_REF`、`LEARN` 出候选，规则 / K 包 / 多路投票终判 | L2.5 + L1 + K |
| **确定性程序（保留，不替代）** | 45–50% | 标点 / 全半角 / 空格；数字 / 量和单位；编号连续与参见落空；算术；查重指纹；GB/T 7714 与引文配对；逐字比对裁决；改稿执行与文件解析 | 检查器 + 规则表 + K 包逐字匹配，0 次模型调用 | L1 + L6 |
| **格式调整（v1.6 新增；需求驱动，默认关闭）** | —（按编辑需求） | 全书体例统一：引号 / 括号 / 省略号 / 破折号 / 标点全半角 / 中英文与单位空格 / 冗余空白 / 千分位 / 序号层级 / 日期 / 题录著录 / 字面替换对 | `format` 独立支线（§8C）：编辑给 `format/request.json` 才跑；13 条封闭规则（**v1.7：全部复用审校层 `mechanical/rules/*` ＋ `lexicon/*.tsv`，不另起一套实现**）；全书扫描 → dry-run 影响清单 → 勾选 → 修订痕迹 / 勘误表；**不碰版式、不改审校结论**；**必须在审校 `fix` 之后执行（单向，v1.7）** | **支线（§8C）**（不属 L6 改稿引擎，v1.7 修 P2-2） |
| **不做（专用模型或超范围）** | — | 人脸 / 图片审校、音视频转写、公式识别、PDF 版面恢复与排版、外部文献真伪结论 | 列 P2 或永久不做（**排版 / 版式永久不做**：「格式调整」§8C 只做字符级体例，不改字体字号 / 行距 / 版心 / 分栏 / 页面设置 / 样式定义） | — |

> 占比口径与《方正功能_大模型替代评估_v1.0.md》§3 一致（15% / 35–40% / 45–50%），不再写中值。

**六条红线（永远不交给 LLM 终判）**

1. 逐字比对、计数、编号、格式、配对的终判；
2. 涉政表述、重要讲话、法规条款的最终认定：程序 K 逐字命中只记 `rule_k / pending`（默认 suspected、最高 MAJOR），**须编辑在 L5 逐条确认（确认后为 error 并按 §7.1 定级表定级；初始 `hint` 者确认后仅封案）**（两段式，见 §7.0）；
3. 「已核实 / 伪造 / 不存在」类结论；
4. 直接改稿执行（`fix` 的**系统替换**只执行 A 类 + 编辑在 L5 已确认的 B 类；编辑本人在面板左栏的**手改**走「人工手改通道」单独导出，不出自程序判定、不计规则采纳、不改变 `confirmState`——见 §8A.4）；
5. 修改白名单、词库、知识包（LLM 只能产候选，人审入库）；
6. 覆盖账本与 `audit.json`（程序生成）。

---

## 3. 总体架构

```
L0 输入解析   docx(XML+run) / epub / pdf(文本层) / md / txt → Q0 质检(乱码率/扫描页/字体损坏) → BookMap(章→节→块, 字符偏移)
                                            │
        ┌───────────────────────────────────┴────────────────────────────────────┐
        ▼                                                                        ▼
L1 确定性编校层（0 次调用）            L2 审读层（LLM，DeepReview 同构）
  规则/词表：标点·全半角·异形词·混淆对    S2 章卡/书卡 + 三本台账（术语/论断/交叉引用，一次合出）
  机械核验：编号·参见·算术·GB/T 7714     S2.5 时政章级检索（M-K2N top-k + 任职链预计算，0 次调用，v1.5）
  引文审计：题录解析（失败→PARSE_REF）   S3.5 滑窗 + 覆盖账本 + 窗口级时政裁剪（≤8 条/窗，0 次调用，v1.5）
  查重：13 字 shingle + SimHash           S4 每窗 4 路 VERIFIER（互不可见）+ 1 辩论 + 1 完备性
  跨章：数字/人名/术语机械比对（双锚点）  S5 章级归并（去重/定级/回写章卡）· S6 全书 9 通道 C1–C9
  轻 K 包：M-K2N 时政·M-K2 涉政·M-K3 法规·M-K1 规范/纪年·M-K4 国标
        │                                                                        │
        └───────────────┬────────────────────────────────────────────────────────┘
                        ▼
L2.5 LLM 校对扩展（每窗 1 次，与 S4 并发提交：同窗同上下文、互不可见结果；计数仍每窗 7）
  PROOF_BOOK：长尾错字 / 搭配 / 标点数字语境消歧 + cite_suspect（涉政/讲话/法规引用候选定位）
                        │
                        ▼
L3 融合裁决（常量矩阵）  聚类去重 → G0 机械直判 → G1–G4 → 四档 triage（错误/疑似/提示/风险）→ 五级 severity
                        │   无依据 / K 包未命中 → 不进结论，入 risk 待核清单（报告显式披露）
                        ▼
L4 单一事实源 review.json（评审快照，只读）
  机械渲染 report.md / report.html + 审计 audit.json（报告↔有效视图 review.effective.json 100% 对齐、锚点 100%、覆盖账本）
                        │
                        ▼
L5 编辑工作台 · 双栏面板（§8A：左原稿标黄可直接改 / 右原因·建议 + 修改 / 不修改 / 批量修改）→ actions.jsonl
                        │   两段式 + 双通道：先确认（K 命中待确认 / B 类逐条）；store/actions.ts 重放 → review.effective.json（唯一裁决输入）
                        ▼
L6 改稿引擎（确认通道：只执行 A 类 + 已确认的 B 类；人工手改通道：单独导出、不改 confirmState）→ 修订.docx（w:ins/w:del）/ 勘误表 + changes.jsonl
                        │
                        ▼
S8 反馈闭环（白名单 / 社内词库 / 案例库 / 初终稿 diff 挖混淆对）→ LEARN 离线批处理 → 新 K5 包
```

> 编号说明：`L1–L6` 为**层名**（lane），`S0–S9` 为**阶段编号**（stage）；L5 是 L4 与 L6 之间的确认门，不再画在 L6 之后。
>
> **v1.6 旁路（不在主链、默认不执行）**：`format` 格式调整（§8C）——`format/request.json` → 规则编译（13 条封闭规则，**v1.7 复用 `mechanical/rules/*` ＋ `lexicon/*.tsv`，不另起实现**）→ 全书扫描 → `plan.json`（dry-run 影响清单）→ 编辑勾选 `decisions.jsonl` → `--apply` 写修订痕迹 / 勘误表（**输入输出链记入 `format/run.json`，缺省 `--input` = 最近一次 `--apply` 输出，否则原稿**）→ `format/changes.jsonl`；`review` / `fix` 不调用、不读 `format/`，不改 `review.json` / `review.effective.json`；**必须在审校 `fix` 之后执行（单向约束，v1.7）**。

**调用预算（30 万字 / 12 章 / 40 窗；唯一事实源，可逐项复算）**

| 阶段 | 任务 | 次数公式 | 合计 |
| --- | --- | --- | --- |
| S2 | 章卡 | 12 章 × 1 | 12 |
| S2 | 书卡 | 1 | 1 |
| S2 | 三本台账（术语 / 论断 / 交叉引用，**三本合出一次**） | 12 章 × 1 | 12 |
| S4 | 每窗 4 路 `VERIFIER_BOOK` + 1 辩论 + 1 完备性 + 1 `PROOF_BOOK` | 7 × 40 窗 | 280 |
| S5 | 章级归并 | 12 章 × 1 | 12 |
| S6 | 全书通道 C1–C9（C1、C2 各正逆双序） | 9 + 2 | 11 |
| S7 | 终检 | 程序 | 0 |
| S3 | `PARSE_REF`（脏题录） | ≤ 10 / 本 | ≤ 10 |
| S8 | `LEARN`（离线批处理） | 按需 | 不计运行期 |
| **基准合计** | | | **328（不含 `PARSE_REF`）/ ≤338（含）** |
| 重试与补跑 | 单路失败重试 1 次 + 降路补跑队列（S4 / S6） | 上限 = 基准 × 0.5 | **≤164** |
| **硬上限** | 基准 + 重试上限（1.5×） | 328 × 1.5 | **≤492**（触顶停止并告警） |

> 基准 328 是**无重试、无补跑**的下限，用于 B3 的账实复算与 30 万字账本模拟；重试 / 补跑**单独记账**（`audit.json` 记 `baseCalls / retryCalls / rerunCalls`）并在报告披露次数。触顶（>492）即停止新增调用、保留已完成结果、在报告首页与附录披露未完成项。理论最坏（每窗 7 路各重试 1 次 + 降路补跑 = 608）**不再作为承诺值**，只作为「为什么设 1.5× 硬上限」的依据。

S2.5 时政检索、S3 规则 / 机械 / K 字面核验、S3.5 滑窗与窗口级时政裁剪、L5 工作台、S9 改稿执行均为 **0 次模型调用**；时政条目注入只增加输入 token。三本台账由**同一次调用**产出（单 prompt 多输出：`terms[] / claims[] / crossRefs[]`，不拆 3 次；S4 / S5 只做**增量追加**，不重复调用；见 §4 P3 / §6 S2）。全文不存在独立的 `CITE_PROBE` 调用：`cite_suspect` 是 `PROOF_BOOK` 的一种输出 `type`（旧名 `CITE_PROBE` 已并入，不单独计数）。

**单窗输入预算表（v1.5 新增；S4 每窗 7 次调用共用同一上下文，除各角色指令外）**

| 组成 | 字数上限 | 说明 / 裁剪顺序 |
| --- | --- | --- |
| 窗口正文 | 7,500（上限 8,000） | 6,000–8,000 字滑窗；第 3 顺位裁到 4,000 |
| 书卡 | 1,500 | 不裁 |
| 前后章卡 | 1,600（2 × 800） | 不裁 |
| 他章命中原文 top5 | 3,000（5 × 600） | 第 2 顺位：5 → 3 条（1,800） |
| 本章台账 | 800 | 不裁 |
| 机械层已知项 | 500 | 不裁 |
| **时政 top-k** | **3,200（8 × 400）** | **第 1 顺位：8 → 3 条（1,200）**；单条 ≤400 字，裁剪后 ≤200 字 |
| 提示词（系统 + 任务） | 1,500 | 不裁 |
| **合计** | **≈ 19,600 字**（≈ 13,100 token @ 1 token≈1.5 字；保守按 1 字≈1 token 计 19,600） | 时政占 16.3%，是最大的可裁剪项 |

> 裁剪顺序固定为：**时政 top-k 8→3 → 他章 top5 5→3 → 窗口 8,000→4,000**；每次裁剪写入 `runtime.json` 的 `contextBudget` 并在报告附录披露。32k 上下文下 19,600 token 可行；16k 上下文下必须走完前两级裁剪。

---

## 4. 建设内容（四个工作包）

### P1 底座与锚点（WBS-1）

| 模块 | 内容 | 关键文件 |
| --- | --- | --- |
| 底座冻结 | fork `open-deepreview`（TS/Bun）；锁死 `EXTRA_HIGH / THINKING_HIGH`；去成本上限、去截断（CI 静态断言：源码不存在 `maxCommentsPerReview` / `slice(0, N)` 类截断常量）；断点续跑检查点（`--resume` 批注集合与全量跑一致 100%，日志记 `skipped N / ran M`） | `config/constants.ts`、`store/run-dir.ts`、`store/checkpoint.ts`、`eval/ci-assert.ts` |
| 本地 dsapi 接入 | OpenAI 兼容 `/v1/chat/completions`；`doctor` 探测上下文、JSON 模式、最大输出、吞吐、`reasoning_effort` → `runtime.json` | `llm/client.ts`、`llm/doctor.ts`、`llm/json-repair.ts`、`llm/continue.ts` |
| 文档解析 | docx（XML + run 偏移）、epub、pdf 文本层、md、txt；`quality.json` 乱码率 / 扫描页 / 字体损坏 | `doc/*.ts` |
| BookMap 与锚点 | 章→节→块；表 / 图题 / 脚注 / 参考文献独立成块；**页眉页脚 / 批注亦独立成块（v1.7 修 P2-3，与 §8 写回范围、§8C.3 扫描范围统一口径）**；NFKC 归一 + 程序回定位 + 短锚回退 | `structure/bookmap.ts`、`structure/anchors.ts` |
| 三本台账 | 术语 / 论断 / 交叉引用；**单次调用多输出（`terms[] / claims[] / crossRefs[]`，三本合出，不拆 3 次）**；对 L1 与 L2 双向开放 | `structure/ledger.ts` |

### P2 确定性层 + 最小知识基线（WBS-2）

| 模块 | 内容 | 关键文件 |
| --- | --- | --- |
| 规则与词表 | 标点 / 全半角 / 空格 / 数字 / 量和单位 / 异形词 / 混淆对（公开规范表起步 + 社内词库） | `mechanical/rules/*`、`mechanical/lexicon.ts`、`lexicon/*.tsv` |
| 机械核验器 | 编号连续、参见落空、算术、GB/T 7714、正文↔文献表配对、重复指纹、**自引集中度**（同一作者 / 机构 / 刊载占比 ≥40% → `hint`）、跨章机械比对 | `mechanical/checkers/*`、`mechanical/coverage-mech.ts` |
| 题录解析 | 正则优先，字段带 `provenance: regex`；解析失败的文献条目调用 `PARSE_REF`（LLM 抽字段，标 `provenance: llm`，程序复核）；**含 `llm` 字段的题录不进 A 类**（见 §8） | `mechanical/refs.ts`、`llm/parse-ref.ts` |
| 轻知识包 | M-K1 / M-K2 / M-K2N / M-K3 / M-K4 / M-K5（见 §5）；启动验签 + 版本单调防回滚 + sha256 | `pack/verify.ts`、`pack/load.ts` |
| K 字面检查器（S3，0 次 LLM） | 仅做模式 / 字面可判定项：法规名称文号全称、条款号存在性、时效状态、禁用词字面、纪年 / 地名 / 规范词；**引文定位与错配不在 S3**（归 S4 `cite_suspect` → §7 裁决） | `mechanical/kb/*.ts` |
| 方正 `etype` 对照（v1.5） | 按 Notion 09 实测的 13 项设置面板检查项逐项映射到 bookreview 检查器（表见下），B2 验收按「对照表覆盖率 ≥11/13」判 | `mechanical/etype-map.ts` |

**方正 `etype` ↔ bookreview 检查器对照表（v1.5 新增；取自 Notion 09 取证）**

| # | 方正 `etype` 检查项 | bookreview 实现 | 状态 | 落点 |
| --- | --- | --- | --- | --- |
| 1 | 的地得检查 | 混淆对表「的地得」子表 + `PROOF_BOOK`（`type: collocation`）复核 | 已覆盖 | L1 词表 + L2.5 |
| 2 | 做-作混淆 | 混淆对表 | 已覆盖 | L1 词表 |
| 3 | 罗马数字规范性 | 编号规则（罗马数字正则 + 层级一致） | 已覆盖 | L1 规则 |
| 4 | 易混淆词 | 混淆对表 + 社内词库 | 已覆盖 | L1 词表 |
| 5 | 标点使用不当 | 标点规则集（GB/T 15834） | 已覆盖 | L1 规则 |
| 6 | 译文检查 | 译文整句润色 / 译名一致属语义项，首版仅 `advice`（C 类） | **待补** | L2（C 类） |
| 7 | 非推荐词 | M-K1 通用规范汉字表 / 第一批异形词表 + 禁用慎用词 | 已覆盖 | K 字面 + L1 |
| 8 | 不规范名词 | M-K1 国标术语表（首版仅常用学科，覆盖率随包增长） | **待补**（覆盖率） | K 字面 |
| 9 | 提及政要 | M-K2 领导人名录制 → `rule_k / pending` | 已覆盖 | K 字面 |
| 10 | 敏感人物 | M-K2 敏感人物名录 → `rule_k / pending` | 已覆盖 | K 字面 |
| 11 | 语义重复 | 13 字 shingle 重复指纹（机械）+ C 类语义重复 | 已覆盖 | L1 机械 + L2 |
| 12 | 一致性检查 | 跨章台账（术语 / 数字 / 人名 / 日期机械比对） | 已覆盖 | L1 跨章 + S6 |
| 13 | 多余空格 | 空格规则（全半角 / 冗余空白） | 已覆盖 | L1 规则 |

> 首版覆盖率 **11 / 13（84.6%）**；2 项「待补」在报告附录「替代版基线覆盖缺口」披露。`--precision accurate / recall`（v1.5 新增，默认 `accurate`）：`accurate` 时 `PROOF_BOOK` 仅报 `confidence ≥ 0.7` 的候选、语义项要求 3 路；`recall` 时 `confidence ≥ 0.5`、2 路即可出 `suspected`。两者**都不改** `rule_k` 两段式与六条红线；取值写入 `runtime.json`。

### P3 LLM 层（WBS-3）

| 模块 | 内容 | 提示词 / 文件 |
| --- | --- | --- |
| 审读 4+1+1 | `VERIFIER_BOOK`×4（互不可见，temp 0.7）→ `DEBATE_BOOK` → `COMPLETENESS_BOOK` | `agents/prompts.ts`、`agents/windows.ts` |
| 窗口上下文包 | 书卡约 1,500 字 + 本章（长章降级为章卡 + 本节 + 邻节）+ 前后章卡 + 他章命中原文 top5（带块 ID）+ 本章台账 + **本窗时政 top-k（≤8 条，S3.5 裁剪）**；附本窗机械层已命中条目作「已知项」；**总预算与裁剪顺序见 §3 单窗输入预算表** | `agents/context.ts` |
| 全书通道 C1–C9 | C1/C2 正逆双序；C5/C9 消费 `citation-audit.json` | `agents/channels/c1..c9.ts` |
| `PROOF_BOOK` | 每窗 1 次，temp 0.3；输出 `candidates[]`：`blockId / quote / type（typo / collocation / punct_ctx / concept / cite_suspect）/ wrong / right / reason / confidence`；程序回定位 `quote`，失败即丢；另输出 `claim_suspect`（编辑手记 / 职务声明的候选，供 `structure/claims.ts` 补漏）。**`typo / collocation / punct_ctx / concept` 四类候选条目一律 `actionPolicy: confirm`（v1.7 归入 B 类，见 §7.2 / §8 / §8A.5）** | `llm/proof.ts`、`agents/prompts/proof.md` |
| 职务声明抽取（v1.5） | `structure/claims.ts` 规则抽取「人名 + 职务」模式 → `claims.json`：`{ claimId, person, position, asOfQuote, blockId, charStart, charEnd, source: rule / llm }`；`PROOF_BOOK` 的 `claim_suspect` 可补规则漏抽（标 `source: llm`）。**抽不到 ≠ 无问题**：该 position 有 `appointments` 却无 `claim` → 不命中 P1，但强制入 `risk` 待核并计「职务声明未抽取 N」 | `structure/claims.ts` |
| `PARSE_REF` | temp 0；抽取 `author / title / year / journal / pages / type`；仅作字段抽取，格式判定归程序 | `llm/parse-ref.ts` |
| `LEARN` | 离线命令：读 **`actions.jsonl`（`dismiss / adopt / edit / seen`）+ `changes.jsonl`** → LLM 聚类误报原因 → 白名单 / 词库 / 规则候选（JSON patch）→ 人审后打包（**不再读 `dismissed.json`**） | `llm/learn.ts`、`cli.ts learn` |
| 三臂开关（v1.5） | `review --arm A / A+ / B`：A = L1 + K（关 L2 与 `PROOF_BOOK`）；A+ = A + `PROOF_BOOK`（关 L2）；B = 全量（默认）；写入 `runtime.json.arm`，报告首页标注 | `config/arms.ts` |
| 台账增量写（v1.5） | S2 首版 → S4 各窗追加候选（`stage: S4`）→ S5 章级归并去重后增量写回（`stage: S5`）：`terms / claims / crossRefs` 每条带 `claimId`、`kind: mechanical / interpretive`；跨章机械项与解释性项**分列**，供 C2 / C5 与报告 §4 追溯 | `structure/ledger.ts` |

### P4 裁决、报告、改稿与工作台（WBS-4）

| 模块 | 内容 | 关键文件 |
| --- | --- | --- |
| 融合裁决 | 聚类去重、`origin: both` 合并、G0 机械直判、G1–G4、四档分流、五级定级 | `fuse/cluster.ts`、`fuse/arbitrate.ts`、`fuse/triage.ts` |
| 主库与报告 | 单源 `review.json`（**只读快照**）→ `review.effective.json`（快照 + `actions.jsonl` 重放的**有效视图**，无操作时等同快照）；机械拼装 **12 节（见 §8B）**；**§7A 合规与知识核校为 §7 的加挂子节，§8–§12 编号不变**；**Verdict 判定、修改路线图、作者问题清单、`authorNote`、编辑语映射、`disagreement.json` 见 §8B**；附录披露覆盖账本 / 未锚定 / 被否决 / 待核清单 / 任职链缺口 / K 包版本与超期 / `dataAsOf` / `asOf` / 未充分评审区块 / 未抽取职务声明数 | `report/render-md.ts`、`report/render-html.ts`、`report/audit.ts`、`report/verdict.ts`、`report/roadmap.ts` |
| 改稿引擎 L6 | A/B/C 策略；**双通道导出**：确认通道（系统替换：A 类 + 已确认 B）/ 人工手改通道（`edit`，单独导出）；`--mode tracked / errata / replace`；写新文件不覆盖原稿；全量 `changes.jsonl` + `skipped.jsonl` | `edit/docx-track.ts`、`edit/replace.ts`、`edit/export-from-actions.ts`、`cli.ts fix/replace` |
| **格式调整（v1.6 新增，§8C；v1.7 补同源与单向约束）** | `format` 独立支线（默认关闭）：`--list-rules` 规则目录 13 条（封闭集合，**复用 `mechanical/rules/*` ＋ `lexicon/*.tsv`，`format` 内 0 处独立判定实现**）；`--request format/request.json` 需求单（`requestId` + `ruleId` + `params` + `scope`（`type: book / chapters / blocks`）+ `outputMode`）；偏离国标项记 `format/overrides.json`；`--draft` 白话 → `FORMAT_SPEC` 规则草案（≤1 次/次、**≤10 次/需求单**，须确认后才可 `--apply`）；全书扫描 → `plan.json` / `coverage.json` / `conflicts.json` / `run.json`；面板「格式调整」页签（默认空态，唯一写入口 `format/decisions.jsonl`）；`--apply` 写修订痕迹 / 勘误表（**缺省 `--input` = 最近一次 `--apply` 输出，否则原稿，记入 `run.json`**）；`--rollback <requestId>`（作废输出 ＋ `revertedAt`，链式只允许逆序）；**必须在审校 `fix` 之后执行（单向）** | `format/rules.ts`、`format/compile.ts`、`format/scan.ts`、`format/plan.ts`、`format/apply.ts`、`format/rollback.ts`、`format/draft.ts`、`cli.ts format` |
| 导出 | 审稿意见书（含 Verdict / 路线图 / 作者问题清单 `author_list`）、作者版报告（去 §12 内部账、去英文枚举）、勘误表 XLSX/CSV、`unconfirmed-list.md` | `report/export.ts` |
| 工作台与反馈（§8A） | 单文件 HTML **双栏面板**（左原稿标黄、可直接改；右原因·建议 + 修改 / 不修改 / 批量修改）；`actions.jsonl` 落盘 / 回放 / 撤销 / `seen`；`store/actions.ts` 重放生成 `review.effective.json`（含 `location.work` 与重算偏移）；S8 白名单 / 社内词库 / 案例库；初终稿 diff 挖混淆对 | `viewer/index.html`、`viewer/app.ts`、`viewer/state.ts`、`store/actions.ts`、`store/effective.ts`、`store/feedback.ts`、`tools/diff-mine.ts` |

---

## 5. 替代版知识基线（最小自建，不依赖采购）

仍用 `.bpkg`（签名 zip：`manifest.json` + `entries.jsonl.gz` + `index.sqlite` + `origins.jsonl`），但打包工具从 `packforge` 缩为 `tools/build-pack.ts` / `tools/build-news-pack.ts`，**不做平台**；签名信任模型、优先级与防回滚见 §5.2。

| 包 | 替代版装什么 | 来源（免费 / 公开 / 自采） | 首版底线 | 更新 |
| --- | --- | --- | --- | --- |
| **M-K3 法规** | 法律、行政法规、规章、司法解释；名称、文号、发布/施行日期、条款原文、时效状态 | 国家法律法规数据库（现行有效 17,261 件，2026-10 第三方口径）、国家行政法规库（603 部）、国家规章库（10,523 件）；官方下载 / 公开镜像，sha256 校验，**不写爬虫** | 现行有效覆盖 + 可获取的废止/修订沿革 | 月度；光盘版可选增强（1,000–4,000 元/年） |
| **M-K2 涉政最小集** | 领导人姓名 / 职务 / 排序名录制（带生效时间）；机构 / 会议 / 文件全称；官方公开讲话与文献片段；禁用慎用公开规范 + 社内规范 | 新华网 / 人民网 / 中国政府网 / 共产党员网等官方公开全文；社内规范；**新华社禁用词表未授权不复制**，只收公开规范与社内法务审定条目 | 讲话/文献片段 ≥300 条（采购镜像可达 ≥2,000）；名录带 `effectiveFrom`（由 `validFrom` 统一映射）`supersededBy`；**五类覆盖目标见下表** | 月度；涉政超期在报告首页告警 |
| **M-K2N 时政增量包（v1.1 新增，v1.3 加结构化字段，v1.4 补可判定口径，v1.5 补审签与录入治理）** | 最新时政增量：每条 `eventId, date, category(会议/文件/讲话/人事/口径), entityRefs, exactText, effectiveFrom, supersedes, sourceUrl`，并**必须带** `appointments[{person, position, org, title, validFrom, validTo, predecessor}]` 或 `formulations[{oldPattern, newPattern, effectiveFrom, sourceEventId}]`（至少一项）。`position = org + "·" + title`（去空白、全半角统一后比对）；**重大职务变动必带前任条目**（`predecessor` 为人名，首任显式 `predecessor: null`）。`manifest.json` 必带 `signedOffBy / signedOffAt / signedOffSha256`；**未审签包只读不裁决** | 仅官方公开源（中国政府网 / 新华网 / 人民网 / 外交部 / 国新办 / 全国人大网等）；只存片段 + `sourceUrl` + 日期；构建侧联网、编辑机零外联；**结构化字段由值班编辑人工录入 + 双人复核（A/B 角）**，LLM 若辅助抽取只作草稿且必须复核后才入包 | 每日增量；重大会议 / 文件当日入包；每条带来源、日期与结构字段；`build-news-pack` 校验「重大职务变动带前任 / `position` 非空 / 日期合法 / 审签人已签」，不过拒打包 | **每日 / 每周**（构建机 `build-news-pack.ts` + 值班编辑审签）。录入工量：≤40 条/日、20–30 分钟/日（见 §5.2 与 §9.2） |
| **M-K1 规范 / 纪年 / 地名** | 通用规范汉字表、异形词表、国标术语；年号 / 干支→公元算法表；行政区划与常用历史地名；**辞书释义基线 `definition`（v1.5 新增）** | 公开国标与规范文件；算法表自建；民政部公开行政区划；Wikidata / CHGIS 可用部分；**Wikidata CC0 摘要 + 公开规范表释义（≥3 万常用词条）** | 规范表全量 + 年号全量 + 地名 ≥3 万；**释义字段 `definition`（来源标 `non_authoritative`，命中一律 `triage: suspected`、`confidence: single_pass`、强制标「非权威释义，待核辞书」，不进 error）** | 季度 |
| **M-K4 出版标准 / 体例** | GB/T 15834、GB/T 15835、GB 3100–3102、GB/T 7714 规则项；社内体例（若有） | 公开国标 + 出版社体例文件 | 常用国标全量 | 年度 |
| **M-K5 社内资产** | 两层：**运行态 `state/`**（`whitelist.json`、`lexicon/社内词库.tsv`、`cases.jsonl`，编辑本机即时生效、**不签名**）与**分发态 `.bpkg`**（打包后跨机共享，签名）；合并时 `state/` 覆盖同名 `.bpkg` 条目 | 纯自建：S8 反馈、`learn`、`diff-mine` | 冷启动靠公开词表；随用随长 | 每次运行增量（state）；分发按需打包 |

**M-K2 五类覆盖口径（v1.5 新增；「覆盖」= 有权威条目且能字面命中）**

| 类别 | 首版覆盖目标 | 首版底线 | 未命中时 | 报告披露格式 |
| --- | --- | --- | --- | --- |
| 领导人姓名 | ≥500 人（现任 + 曾任） | 姓名 + `effectiveFrom` | 进待核 | `M-K2 未覆盖：姓名 x / 命中 y` |
| 领导人职务 | ≥300 职务条目 | `position = org·title` + 任职区间 | 进待核 | 同上（按类分列） |
| 排序（名单顺序） | 国家级 / 省部级重点场合 ≥50 组 | 有序列表 + `effectiveFrom` | 进待核 | `排序未覆盖：x` |
| 机构 / 会议 / 文件全称 | ≥2,000 条 | 全称 + 简称 + 生效日 | 进待核 | `全称未覆盖：x` |
| 讲话 / 文献片段 | ≥300 条（底线，见上表） | 逐字片段 + 出处 | 进待核 | `片段未覆盖：x` |

> 采购决策指标：报告附录固定输出「**待核条数 / 涉政条目总数**」比值与上述五类分项缺口；该比值 > 30% 或任一类缺口 > 50% 时，报告首页提示「建议采购 M-K2 增强包或补社内规范」。缺口只影响覆盖，**不改变红线**（未覆盖一律进待核）。

### 5.1 最新时政注入（v1.1 新增）

**前提**：编辑机零外联，本地 LLM 无联网、参数记忆滞后 → 「最新时政」不靠模型记忆，靠**外挂最新资料**。

| 项 | 设计 |
| --- | --- |
| 数据来源 | 构建侧（联网机 / 资料室，不进编辑机）只取官方公开源：中国政府网、新华网、人民网、外交部、国新办、全国人大网等；每条存 `sourceUrl + publishedAt + exactText`；**只存必要片段（默认 ≤400 字 / 条，上限可配）并保留出处**，不整站转载 |
| 包内容 | **M-K2N 时政增量包**（独立 `.bpkg`，可日更 / 周更）：每条含 `eventId, date, category, entityRefs, exactText, effectiveFrom, supersedes, sourceUrl`，以及 §5 表要求的**结构化字段** `appointments / formulations`（至少一项）；`appointments` 每条带 `position / org / title / predecessor`，重大职务变动必带前任；`manifest.json` 带 `version / minPrevVersion / builtAt / signedOffBy / signedOffAt / signedOffSha256` |
| 构建频率与审签 | 默认**每日 08:30** 增量（最新时政 / 人事 / 会议 / 文件），每周一做一次全量校对；由 `tools/build-news-pack.ts` 自动打包 → 值班编辑录结构字段并审签 → 发布。**未审签的包只读不裁决**：谓词 P1 / P2 不生效，包内条目只能作为 LLM 提示进 `risk` 待核；终检校验「凡产出了 `rule_k` 命中的包必已审签」，否则该批 `rule_k` 全部降为 risk 并在首页告警 |
| 运行期检索（**两段，v1.5 修正**） | **S2.5 章级检索**（S2 之后、S3 之前）：从 S1 目录 + S2 的 BookCard / 章卡 / 台账抽关键词（人名、机构、会议、文件号、主题）→ 按 §5.2 优先级 `M-K2N > M-K2 > M-K3 > M-K1 > M-K4` 检索，按 `effectiveFrom ≤ asOf` 过滤、`supersedes` 链在 `asOf` 时点解析现行版本 → **章级 top-k（≤16 条/章）** → `chapter-affairs-context.json`；若存在 `effectiveFrom > asOf` 的新条目，忽略并在附录标「晚于基准日的更新条目数 N」。**S3.5 窗口级裁剪**（切片之后、S4 之前，0 次调用）：用窗口正文关键词从本章 top-k 再取 **≤8 条**（单条 ≤400 字，带 `eventId + date + effectiveFrom`）→ `window-affairs-context.json`；裁剪与预算见 §3 单窗输入预算表 |
| LLM 做什么 | 只在 **`PROOF_BOOK`** 中（`cite_suspect` 是其中一种 `type`；旧名 `CITE_PROBE` 已并入，**不单独调用、不计次数**）对照注入条目：① 定位稿件时政表述（**只作候选** `cite_suspect`）；② 提示可能不一致（旧职务、旧提法、旧会议名、口径不符）；③ 给出「建议表述 + 依据 eventId + 日期」；**不生成条目外的时政内容**，输出永不直接成为结论 |
| 程序裁决（**只认两条谓词**，v1.5 补 `manuscriptClaim` 定义与引述过滤收紧） | **P1** `holder(position, asOf) != manuscriptClaim`（稿件所述任职与 asOf 现任 / 前任不一致，读 `appointments`；`manuscriptClaim` 由 `structure/claims.ts` 规则抽取 + `PROOF_BOOK` `claim_suspect` 补漏产出，字段 `{ claimId, person, position, asOfQuote, blockId, charStart, charEnd, source }` 存 `claims.json`）。**可判定前提**：仅当包内 `appointments` 能构成自 `validFrom ≤ asOf` 起连续的任职链（或该 `position` 无更早记录且唯一现任、`predecessor: null`）方可计算；**无法计算 → 不命中 → 不入 `rule_k`，只由 LLM 提示进 `risk` 待核**，并计入附录「任职链缺口 N」。**抽不到声明 ≠ 无问题**：包内有该 `position` 的 `appointments` 但 `claims.json` 无对应 claim → 不命中 P1，但强制入 `risk` 待核并计「职务声明未抽取 N」。**P2** `oldPattern ∈ manuscript && asOf ≥ effectiveFrom`（旧提法在新口径生效后仍被使用，读 `formulations`）。**引述过滤（收紧）**：仅当 `oldPattern` 位于**引号内**（“”「」『』""），**或**与明确引述 / 否定标记**共现且带引号**（如「过去曾称『…』」「不再使用『…』」）→ 不命中，只进 `risk` 待核；**「原 / 以前 / 过去 / 曾」等高频词单独出现不触发过滤**（避免正常表述被静默降级致漏报）。命中 → `origin: rule_k`、`confirmState: pending`、`triage: suspected`、最高 `MAJOR`；**自由文本 `exactText` 只作 LLM 定位候选与人工依据展示，永不作为 error 谓词输入**；无结构化命中的 LLM 提示 → `risk` 待核；`rule_k` 须经编辑 L5 确认后按 §7.1 定级表定级（见 §7.0） |
| 时政包时效 | 报告首页固定标注 `dataAsOf`（包构建日）与 `asOf`（基准日）两个日期；**`dataAsOf` >7 天未更新 → 首页告警；>14 天 → `stale=true`，涉政类结论强制降为 risk 待核并计入附录**；**`asOf` 距今 >90 天 → 首页告警「按 `asOf` 基准日口径复核，非现行口径」**（重印 / 轮转稿件默认 `asOf=评审日`，显式传 `--as-of` 才改，且须在 CLI 确认一次并写入 `audit.json`） |
| 截止基准 | 默认以「评审日」为准；可配 `--as-of 交稿日 / 出版日`。`asOf` 用于过滤与 `supersedes` 解析；`dataAsOf` = 包构建日，两者分开显示；轮转 / 重印稿件按交稿日复核，**永不取晚于 `asOf` 的条目当依据** |

**红线不变（v1.3 收紧、v1.4 补口径、v1.5 补审签与录入治理）**：LLM 仍只做定位 / 提示 / 建议；程序只用 P1 / P2 两条结构化谓词裁决，**谓词不可判定（任职链不完整）、引述过滤命中、或包未审签时一律不命中、只入待核**；条目外的时政一概不认，「LLM 说现在最新是这样」但 M-K2 / M-K2N 无结构命中 → 只入待核清单；**P1 / P2 命中也只是 `rule_k / pending`（suspected，最高 MAJOR），编辑在 L5 确认后才按定级表升 error 并可被执行**。**最新 ≠ 权威**：M-K2N 管「新」，结构字段 + 谓词 + 编辑确认管「准」。**结构化字段的来源可审计**：`appointments / formulations` 必须由值班编辑**人工录入 + 双人复核（A/B 角）**，LLM 只可作草稿且复核签字前不写 `signedOff`；`origins.jsonl` 记 `enteredBy / reviewedBy / reviewedAt`。

**没有辞书授权时怎么办（v1.5 改写：保留自建基线）**：

- **免费自建释义基线（v1.5）**：M-K1 纳入 `definition` 字段（Wikidata CC0 摘要 + 公开规范表释义，≥3 万常用词条）；命中时 `triage: suspected`、`confidence: single_pass`、**强制标「非权威释义，待核辞书」**，不进 error、不进 BLOCKER；编辑可在 L5 确认并改写。它把一部分「纯粹待核」变成「低置信候选」，**不破红线**（仍然没有权威背书），也不替代授权辞书；
- 释义 / 生卒 / 人物身份类中**基线未覆盖**的：LLM 只能给**候选**，裁决器标记 `triage: risk`、`confidence: human`，进**待核清单**，正文写明「建议核对《辞海》/《大百科》/社内辞书」，**不进结论、不给 severity**；
- 引文 / 纪年 / 地名 / 规范词：由 M-K1 程序比对，命中才可出结论；
- 报告附录单列「替代版基线覆盖缺口」：M-K2 五类未覆盖条目数、辞书基线覆盖条数与待核条数、K 包版本日期。这些是后续决定「要不要买包」的唯一量化依据；
- **若坚持不建辞书基线**：属于需要**用户二次确认**的决策点（默认已建）——删 `definition` 字段并把上述第 1 条改为全量待核。

**可选采购增强（非前置）**：人民社镜像（公开公示约 69 万元）、阿帕比工具书局域网版、大百科 / 商务印书馆 / 聚典离线授权、国家信息中心法规光盘（单机追加 1,000 元/年）。拿到后只换包内容与 `origins.jsonl`，代码零改动。

### 5.2 优先级、签名信任与运维（v1.5）

| 项 | 规则 |
| --- | --- |
| 检索与裁决优先级 | **`M-K2N（新） > M-K2 > M-K3 > M-K1 > M-K4`**（法规名称 / 文号 / 条款与涉政文件全称、讲话引文交叉时以 M-K3 法规条目为准做字面匹配）。同一实体 / 提法多处出现时按 **`effectiveFrom` 晚者胜**——**所有带版本的包统一用同一字段名**：M-K2N 原生 `effectiveFrom`；M-K2 名录 `validFrom → effectiveFrom`、`validTo → supersededBy`；M-K3「发布 / 施行日期 → `effectiveFrom`」；**M-K1 / M-K4 无日期，`effectiveFrom = null` + `packBuiltAt`，不参与「晚者胜」，只做字面命中**。`supersedes` 显式作废旧条目；M-K5 运行态 `state/` 只作用于白名单 / 词库 / 案例，不覆盖 K 包权威条目 |
| 签名与信任 | ed25519；**私钥只在发布方构建机离线保管**（不进编辑机、不进仓库）；公钥编译进二进制或置于只读 `packs/trust.json`；编辑机改配置换 key 无法绕过验签。`manifest.json` 增 `signedOffBy / signedOffAt / signedOffSha256`（M-K2N 必填，缺则视为未审签包） |
| 防回滚 | `manifest.json` 增 `version / minPrevVersion / builtAt`；安装时版本号必须严格大于已装版本且 `>= minPrevVersion`，否则拒绝（`pack verify --strict` 单测覆盖） |
| 密钥轮换 | 「旧钥签新钥」链：新公钥由旧私钥签名，旧公钥到期后由 `trust.json` 按序替换；轮换不破坏已装包验签 |
| 时政运维（**B6 前必备**） | 构建机 1 台（联网，只打包，不进编辑机）+ 录入 / 审签 A/B 角互备（值班编辑）；每日 08:30 出增量包 → **编辑人工录入或复核结构化字段（≤40 条/日，20–30 分钟）→ A/B 角双签** → U 盘 / 内网导入；未审签的包**只读不裁决**；>14 天 `stale` 强制涉政转待核。人力：录入 + 双人复核 ≈ **18 人日/年**（20–30 分钟/天 × 250 工作日 ≈ 83–125 小时 ≈ 12–18 人日，取上限 18；非开发投入，见 §9.2） |
| 结构化字段治理（v1.5） | `appointments / formulations` **人工录入 + 双人复核**（录入人 `enteredBy`、复核人 `reviewedBy`，二人不同）；LLM 辅助抽取仅作草稿、不得直接入包；每日条目量上限 40 条（`appointments` + `formulations` 合计），超限顺延到次日并在 `build-news-pack` 报错；`origins.jsonl` 记 `enteredBy / reviewedBy / reviewedAt / sourceUrl` |

---

## 6. 流水线 S0–S9（替代版）

| 阶段 | 做什么 | 谁在干活 | 产物 | 失败处理 |
| --- | --- | --- | --- | --- |
| **S0 输入质检** | 解析五类格式；乱码率、空页、扫描页、字体损坏 | 程序 | `quality.json` | 乱码率 >2% 或扫描页 >10% → 先报输入问题，退出码非 0 |
| **S1 结构解析** | BookMap、块偏移、表图题脚注归章 | 程序 | `bookmap.json` | 无目录 → 固定 8,000 字滑窗并标注 |
| **S2 卡片 + 台账** | 章卡 × N（12）、书卡（1）；术语 / 论断 / 交叉引用三本台账**一次调用合出**（12 章 × 1）；台账条目带 `claimId` | LLM（章级） | `cards/`、`ledger/*.json` | 缺字段重试补齐，不跳过 |
| **S2.5 时政章级检索（v1.5 改章级，0 次调用）** | 从 S1 目录 + S2 的 BookCard / 章卡 / 台账抽关键词（人名、机构、会议、文件号、主题）→ 检索 `M-K2N > M-K2 > M-K3 > M-K1 > M-K4`（按 `effectiveFrom ≤ asOf` 过滤、`supersedes` 在 asOf 时点解析）→ 取**章级 top-k（≤16 条/章）**；`effectiveFrom > asOf` 的条目忽略并计数；同时预计算 P1 任职链（不可算的 position 记入「任职链缺口 N」）并跑 `structure/claims.ts` 抽职务声明 | 程序 | `chapter-affairs-context.json`、`claims.json` | 时政包 >7 天告警、>14 天 `stale=true`（涉政类结论强制降为待核）；**未审签包只读不裁决**（仅作 LLM 提示） |
| **S3 确定性编校** | 全部块 100% 过规则 / 机械核验 / **K 字面检查**（法规名称文号全称、条款号、时效、禁用词字面、纪年 / 地名 / 规范词）；脏题录走 `PARSE_REF`；**引文定位与错配不在 S3**（归 S4 `cite_suspect`） | 程序（`PARSE_REF` 少量 LLM） | `mechanical-findings.json`、`citation-audit.json`、`coverage-mechanical.json` | 检查器异常 → 记 `mechanical-errors.json`，标「未完成」并在首页披露 |
| **S3.5 切片 + 覆盖 + 窗口时政裁剪（v1.5）** | 6,000–8,000 字滑窗；每块 `coveredBy` 目标 4；**按窗口正文关键词从本章级 top-k 裁 ≤8 条（单条 ≤400 字）**（0 次调用，预算与裁剪顺序见 §3） | 程序 | `windows.json`、`coverage.json`、`window-affairs-context.json` | 短于 400 字孤块并入邻窗；章级 top-k 为空 → 该窗时政段为空并记 `no-affairs` |
| **S4 窗口评审** | 每窗 7 次：4 路 `VERIFIER_BOOK`（temp 0.7）→ `DEBATE_BOOK` → `COMPLETENESS_BOOK` → `PROOF_BOOK`（temp 0.3，含 `cite_suspect` 与 `claim_suspect`）；上下文附机械层已命中条目作「已知项」+ **本窗时政 top-k（≤8 条，来自 `window-affairs-context.json`，带 eventId / 日期 / effectiveFrom / 原文）**；受单窗输入预算约束 | LLM | `window-results/ch-XX-wYY.json` | 单路失败重试 1 次（计入重试账，上限见 §3）；仍失败该窗降路并标「覆盖不足」进补跑队列 |
| **S5 章级归并** | 去重、统一严重度、章评、回写章卡；与机械层同锚点合并为 `origin: both`；**台账增量写回（`stage: S5`，`kind: mechanical / interpretive` 分列）** | LLM + 程序 | `chapter-review/ch-XX.json`、`ledger/*.json`（增量） | 冲突以带锚点可复现者为准，记 `rejected.json` |
| **S6 全书 9 通道** | C1–C9；C1/C2 正逆双序；C5/C9 读引文审计；C2 读台账机械项（按 `claimId` 追溯） | LLM | `global/<channel>.json` | 任一通道两次失败 → 标「未完成」，首页披露 |
| **S7 融合裁决 + 拼装** | 聚类 → G0 机械直判 → G1–G4（**BLOCKER/CRITICAL 需 ≥3 路同锚点 + ≥1 路可复现证据**，不足者降 suspected 并记 `disagreement.json`）→ 定级分流（K 命中 → `rule_k / pending`，suspected，最高 MAJOR；P2 先过引述过滤；P1 任职链不可算不命中；未审签包不参与裁决）→ `review.json`（只读快照）→ 渲染报告（12 节 + §8B；无操作时 `review.effective.json` ≡ 快照）→ **`audit-review`** | 程序 | `review.json`、`review.effective.json`、`report.md/html`、`audit.json`、`disagreement.json` | `audit-review` 不过 → 不交付，列未通过项 |
| **S8 反馈闭环** | 读 `actions.jsonl`（`dismiss / adopt / edit / seen`）与 `changes.jsonl` → 白名单、社内词库、案例库；`fix` 采纳与初终稿 diff → 混淆对候选；**白名单键 = `ruleId + lexiconEntry + 上下文指纹`，本 bookid 立即生效，跨书需人审入 M-K5** | 程序 + 离线 LLM（`LEARN`） | `whitelist.json`、`lexicon/社内词库.tsv`、`cases.jsonl`、`learn-candidates.jsonl` | 反馈文件损坏 → 备份后禁用该文件，不阻塞评审 |
| **S9 改稿执行（显式开启，v1.5 双通道 + 全 confirm 口径）** | **确认通道**（系统替换）：`fix --from-actions` 只写 `adopt / batch_adopt` 的改动（A 类 + `actionPolicy=confirm` 且 `editorState=adopted` 且 `confirmState=confirmed` 的 B 类——含 `rule_k`、非 `rule_k` 题录与 **`PROOF_BOOK` 长尾候选**；A 类可 `--auto-adopt-a`，**但须先把 `batch_adopt`（`source: cli`、带 `batchId`）追加进 `actions.jsonl`**）；**人工手改通道**：`fix --from-actions --include-human-edits`（或 `export-edits`）把 `edit / edited`（`source: human`、`policy: manual`）的改动单独导出，**不要求也不改变 `confirmState`**、不计规则采纳、不进白名单。`fix --mode tracked / errata`、`replace --rules ...`；读 `review.effective.json` | 程序 | `修订.docx` / `勘误表.xlsx` / `changes.jsonl` / `skipped.jsonl` / `unconfirmed-list.md` / 保真校验 | **默认逐条跳过**未确认的 B 类（含 `rule_k` 与**长尾候选**）：写 `skipped.jsonl`（`{commentId, reason: "unconfirmed", ...}`，**不进 `changes.jsonl`、不计入保真统计**）并输出 `unconfirmed-list.md`；仅 `--require-all-confirmed` 时整体拒绝；保真校验失败 → 不产出成品，保留副本与日志 |

> **支线（v1.6，不在 S0–S9 主链、默认不执行）：`format` 格式调整（§8C）**——编辑给 `format/request.json` 才运行（`format --request ...`）；`review` / `fix` 不调用、不读 `format/`；默认 **dry-run** 只出影响清单（`plan.json`，0 文件被改）；勾选 `decisions.jsonl` 后 `--apply` 才写修订痕迹 / 勘误表；不改 `review.json` / `review.effective.json`、不进审校结论与定级；`FORMAT_SPEC` 白话需求草案 ≤1 次/次、**≤10 次/需求单**（单列 `formatCalls`，不计入 328 / 492）。**v1.7 三条约束**：① 13 条规则同源复用 `mechanical/rules/*`（`format` 不实现第二套判定）；② **必须在 S9 `fix` 之后执行（单向）**，反向只能「以 `format` 输出重跑 `review`」；③ 冲突检测覆盖审校条目全 `editorState`（`dismissed` 默认 skip、`edited` 一律跳过、`needsReview` 默认 skip）。

---

## 7. 裁决矩阵增补（叠加在整合方案 v1.0 §4.2 之上）

### 7.0 契约修订（v1.5，叠加在整合方案 v1.0 §4.1）

| 字段 | 修订 |
| --- | --- |
| `origin` | 枚举增补 `rule_k`（K 包结构化 / 逐字命中）：`rule / mechanical / model / both / rule_k` |
| `basis.pack` | 新增对象 `{ packId, packVersion, entryId, refText, effectiveFrom, packBuiltAt, supersedes }`；K 类条目必须带（终检检查）。**`effectiveFrom` 按包可选**：M-K2 / M-K2N / M-K3 **必填**；M-K1 / M-K4 **为 `null`**（另带 `packBuiltAt`）；终检**按 `packId` 分组**校验（不再对所有 K 条目要求非空） |
| `review.json` 文档顶层 | `asOf`（基准日）、`dataAsOf`（时政包构建日）、`staleAtReview: bool`、**`asOfStale: bool`（asOf 距今 >90 天）**、**`verdict: { level, confidence, basis[3] }`（见 §8B）**——**文档级字段，只存在顶层**；条目渲染时继承日期 |
| 条目级（K / 时政） | 条目不在顶层重复存 `asOf / dataAsOf`；只由 `basis.pack` 带 `effectiveFrom / supersedes`（时政条目另带 `asOf` 快照值供核对）；报告每条时政批注渲染时继承文档级 `asOf / dataAsOf` + 条目 `effectiveFrom` |
| `confirmState` | 新增 `pending / confirmed / rejected`，**适用范围扩到全部 `actionPolicy=confirm` 条目**（B 类含 `rule_k`、非 `rule_k` 的题录，以及 **v1.7 归入 B 类的 `PROOF_BOOK` 长尾候选**；见 §8）——`rule_k` 必填，其他 B 类同样以 `confirmed` 作为 `fix` 前置（**v1.5 修 P0-2：B 类非 `rule_k` 不再死锁**；**v1.7 修 P0-1：长尾候选不再无归属**） |
| `severityOverride`（新） | 编辑在面板手工调整的最终级别（可选，默认 `null`，附 `reason`）；取 `severity = severityOverride ?? §7.1 定级表默认值`；写入 `actions.jsonl` 并反映在 effective 视图；**仅已确认条目可调、最多 ±1 级、初始 `hint` 行禁止调级** |
| `authorNote`（v1.5） | 面向作者的说明（≤120 字、去内部术语：不出现 `rule_k / PROOF_BOOK / M-K2` 等）；**MINOR 及以上非空率 100%**，由模型生成 + 模板兜底，导出作者版时使用（§8B） |
| `location.work`（v1.5） | 仅在 `review.effective.json` 派生：`{ blockId, charStart, charEnd }`，初始等于 `location.book`，每次 `edit` 的 `offsetsAfter` 重放后更新；面板标黄与重定位读它 |
| `confidence` | 允许 `certain` 配「双版本依据」（`supersedes` + old / new 两版原文），不新增枚举 |
| `suggestedEdit` / `advice` / `actionPolicy` | 面板按钮可用性的契约字段，见 §8A.5 |

**两层文件（单一事实源不破）**

| 文件 | 角色 | 谁写 | 谁读 |
| --- | --- | --- | --- |
| `out/<bookid>/review.json` | **评审快照**：S7 产出；初始 `editorState=open`、`confirmState=pending`（对 `actionPolicy=confirm` 条目）；**只读**，任何编辑动作不改它 | S7 程序 | 审计基线；`audit.json` 对齐校验；`store/actions.ts` 重放输入 |
| `out/<bookid>/actions.jsonl` | 编辑操作日志（append-only，**唯一用户写入口**；schema 见 §8A.4） | `serve` 面板（§8A.4）；`fix --auto-adopt-a` 也先追加 `batch_adopt`（`source: cli`） | `store/actions.ts` 回放；S8 反馈；`LEARN` |
| `out/<bookid>/review.effective.json` | **有效视图** = 快照 + `actions.jsonl` 重放（含 `editorState / confirmState / severityOverride / location.work`）；`actions.jsonl` 为空或不存在时逐字段等同快照 | `store/actions.ts`（`store/effective.ts` 增量生成） | **`serve` 面板 / 报告重渲染与导出 / `fix` / 终检——唯一裁决输入** |

> 终检两处（v1.5 拆分）：**`audit-review`**（评审后，验报告↔有效视图、锚点、覆盖、未完成披露、verdict 硬规则）与 **`audit-fix`**（改稿后，验 `confirmState=confirmed` 的 B 类条目 `triage` / `severity` 符合 §7.1 定级表或合法 `severityOverride`；`confirmState!=confirmed` 者 `triage != error` 且未被系统替换）。检查项分列见 §9.3。

### 7.1 两段式确认（红线 2 的落地；v1.5 扩全 confirm 口径）

1. **程序命中**：K 逐字命中或谓词 P1 / P2 命中 → 记 `origin: rule_k`、`confirmState: pending`、`triage: suspected`、最高 `severity: MAJOR`、`confidence: certain`（初始 `triage=hint` 的禁用词合理引用见定级表 `hint` 行）；**B 类非 `rule_k`**（如含 `llm` 字段的题录）同样带 `confirmState: pending`、`actionPolicy: confirm`（**v1.5：confirmState 适用于全部 `actionPolicy=confirm` 条目**）；**`PROOF_BOOK` 长尾候选**（`typo / collocation / punct_ctx / concept`，v1.7 归 B 类）同样带 `confirmState: pending`、`actionPolicy: confirm`、确认前 `triage: suspected`、最高 `severity: MAJOR`；
2. **编辑确认（L5）**：右栏「修改」= 确认 → `confirmState: confirmed`、`editorState: adopted`、`triage: error`、`severity` 按**下表**取值（**初始 `hint` 的 `rule_k` 禁用词合理引用行不出现「修改」按钮，只有「确认无误（封案）」= `dismiss` 与「改为需修改」= `mark_needs_fix` 两个动作，v1.7**；**B 类非 `rule_k` 确认后按 §7.2 取 `suspected / MAJOR`（题录含 `llm` 字段）或 `error / BLOCKER`（GB/T 7714 硬偏差经确认）**；**`PROOF_BOOK` 长尾候选确认后取 `error / MINOR`，影响语义且命中词表者取 `error / MAJOR`，一律不得升 BLOCKER / CRITICAL**）；「不修改」= 拒绝 → `confirmState: rejected`、该条关闭并进白名单候选（本 bookid 立即生效，跨书需人审）；
3. **未确认的 B 类（含 `rule_k`）**：不进结论段、不被 `fix` 的系统替换执行；`fix` **默认逐条跳过**，写 **`skipped.jsonl`**（`{commentId, reason: "unconfirmed"}`，独立于 `changes.jsonl`、不计入保真统计）并输出 `unconfirmed-list.md`；仅 `--require-all-confirmed` 时整体拒绝（§6 S9 / §8）；
4. **手改 ≠ 确认**：编辑在左栏直接改字（`edit` → `editorState: edited`）**不改变 `confirmState`**（仍为 `pending / rejected`）；该改动走人工手改通道导出（§8A.4），统计上记「人工改（未确认）」，不计规则采纳、不进白名单。

**确认后定级表（默认值；`severity = severityOverride ?? 表值`）**

| 确认对象（K 命中类别 / LLM 长尾候选） | 默认 severity | 升/降级条件与说明 |
| --- | --- | --- |
| 涉政表述 / 重要讲话引文（M-K2，含 `cite_suspect` 命中 M-K2） | **BLOCKER** | 政治性差错，阻断出版 |
| 法规名称 / 文号 / 条款 / 时效（M-K3） | **BLOCKER** | 法规引用差错 |
| 人事任职 / 旧提法 / `supersedes` 旧版表述（M-K2N P1 / P2 / supersedes） | **CRITICAL** | 事实过时，须改后重审 |
| 纪年 / 地名 / 规范词（M-K1） | **MAJOR（默认）** | **升 BLOCKER 仅限程序可判的两种 `ruleTag`**：`era_mismatch`（纪年换算与原文相差 ≥1 年）或 `place_admin_error`（地名层级 / 归属错误致指代错误）；其余一律 MAJOR。**不再写区间值**，终检可机器判定 |
| 禁用 / 慎用词命中但为合理引用（初始 `triage: hint`） | **MINOR** | **本行只有两个动作（v1.7 修 P1-15）**：①「**确认无误（封案）**」→ `dismiss`（`confirmState=rejected`、进白名单候选、`triage` 保持 `hint`、`severity: MINOR`）；②「**改为需修改**」→ `mark_needs_fix`（`confirmState=confirmed`、`triage` 升 `error`、`severity: MINOR`、`editorState` 保持 `open`；**不生成替换文本**，编辑随后在左栏手改，走人工手改通道）。**该行不出现「修改」按钮**（本无替换文本，点「修改」却什么都不改会与 B 类「修改」语义冲突）；**两条路径均禁止 `severityOverride`**（终检按 `ruleTag: banned_word_legit_quote` 机器判定） |
| **`PROOF_BOOK` 长尾候选**（`typo / collocation / punct_ctx / concept`；LLM 定位 + `quote` 回定位成功；v1.7 新增） | **MINOR（默认）** | 单路 `single_pass` 候选，**一律不得升 BLOCKER / CRITICAL**（与「BLOCKER / CRITICAL 须 ≥3 路同锚点 + ≥1 路可复现证据」硬规则一致）；**命中词表 / 规范表且影响语义者默认 MAJOR**；`severityOverride` **仅允许 MINOR ↔ MAJOR**；终检可机器判定（`origin ∈ {model, rule}` 且 `basis` 非 `basis.pack` → 禁 BLOCKER / CRITICAL）。**本行不适用上一行「禁用 / 慎用词合理引用」的『保持 `hint`、仅封案、禁调级』规则**——那条只针对 `rule_k` 禁用词；长尾候选即使初始 `triage=hint`，确认后仍按本行取 `error / MINOR`（可调至 MAJOR） |

> 编辑可在面板对**已确认**条目调级：写 `severityOverride` + `reason` 入 `actions.jsonl`，**最多相对表值调一级**（如 BLOCKER ↔ CRITICAL、MAJOR ↔ MINOR），不得跨两级；**初始 `hint` 行禁调**；**`PROOF_BOOK` 长尾候选行仅允许 MINOR ↔ MAJOR（v1.7）**；终检校验 `severity = severityOverride ?? 表值` 且调级幅度合法。

### 7.2 矩阵（v1.5：拆「pending 上限」与「确认后默认」两列；A 类 `triage` 改 `error`）

| 情形 | origin | triage | pending 上限 | 确认后默认（§7.1 定级表） | confidence | confirmState |
| --- | --- | --- | --- | --- | --- | --- |
| A 类自动修改（标点 / 全半角 / 异形词 / 词表命中 / 著录格式：题录字段须全 `regex`）——**确定错，只是轻微**（`triage: error` 表示「确定」，与 C 类 `hint` 语义不同） | rule | error | — | MINOR（明显致误可 MAJOR，`severityOverride` 不适用） | certain | — |
| 机械核验确定错（算错、编号落空、两处锚点数字矛盾、GB/T 7714 硬偏差）；题录字段含 `llm` 时不得定 error，只能 suspected / MAJOR | mechanical | error | — | BLOCKER | certain | — |
| 含 `llm` 字段的题录（`PARSE_REF` 产物）：`actionPolicy=confirm`，须编辑逐条确认 | mechanical | suspected | MAJOR | 确认后 `suspected / MAJOR`；若同时命中 GB/T 7714 硬偏差则 `error / BLOCKER` | single_pass | pending → confirmed |
| `PROOF_BOOK` 长尾错字 / 搭配候选：`quote` 回定位成功 + 白名单 / 专名 / 引文过滤通过，未命中词表（**v1.7 归 B 类，`actionPolicy: confirm`**） | model | suspected | MAJOR | **MINOR**（`severityOverride` 仅 MINOR ↔ MAJOR；**不得升 BLOCKER / CRITICAL**） | single_pass | **pending → confirmed** |
| 同上，且命中词表 / 规范表（LLM 召回 → 词表确认；**定位来自 LLM 而非纯规则扫描，故不入 A 类、仍须确认**） | rule | hint / suspected（影响语义） | MAJOR | **MINOR**；影响语义者 **MAJOR**（同样不得升 BLOCKER / CRITICAL；**初始 `hint` 者确认后仍升 `error`，不适用禁用词行的封案规则**） | certain | **pending → confirmed** |
| 语义 / 逻辑 / 结构候选：**≥3 路同锚点 + ≥1 路可复现证据** + 辩论存活 | model | error | BLOCKER / CRITICAL | — | multi_pass | — |
| 语义候选：2 路或单路带证据 + 辩论存活 | model | suspected | MAJOR | — | single_pass | — |
| 解释性矛盾 / 辩论未裁决 | model | suspected | MAJOR | — | human | — |
| `cite_suspect` → M-K2 / M-K3 逐字命中 | rule_k | suspected → 确认后 error | MAJOR | BLOCKER（M-K2）/ BLOCKER（M-K3 条款） | certain | pending → confirmed |
| M-K2N 谓词 P1 命中（稿件任职与 asOf 现任 / 前任不一致；**任职链可算、包已审签才判**） | rule_k | suspected → 确认后 error | MAJOR | CRITICAL | certain | pending → confirmed |
| M-K2N 谓词 P2 命中（`oldPattern` 在 `effectiveFrom` 后仍被使用；**经引述过滤**） | rule_k | suspected → 确认后 error | MAJOR | CRITICAL | certain | pending → confirmed |
| 时政增量条目 `supersedes` 指向旧表述，稿件仍用旧版 | rule_k | suspected → 确认后 error | MAJOR | CRITICAL | certain（双版本依据） | pending → confirmed |
| 纪年 / 地名 / 规范词 → M-K1 命中冲突 | rule_k | suspected → 确认后 error | MAJOR | MAJOR（`era_mismatch` / `place_admin_error` → BLOCKER） | certain | pending → confirmed |
| 新旧版本差异（法规已修订 / 职务已变更，稿件用旧表述） | rule_k | suspected → 确认后 error | MAJOR | 法规 BLOCKER / 职务 CRITICAL | certain（双版本依据） | pending → confirmed |
| 禁用 / 慎用词命中但语境为合理引用 / 转述（`ruleTag: banned_word_legit_quote`） | rule_k | `hint`；**「确认无误（封案）」保持 `hint`**，**「改为需修改」升 `error`**（v1.7） | MINOR | MINOR（**两条路径均禁调级**） | human | pending → `rejected`（封案）/ `confirmed`（改为需修改） |
| 辞书释义命中 M-K1 `definition` 基线（**非权威**） | rule | suspected | **MINOR**（不得 BLOCKER / CRITICAL） | 确认后维持 `suspected / MINOR`，文案强制「非权威释义，待核辞书」；`severityOverride` 仅可降到 SUGGESTION | single_pass | — |
| `cite_suspect` → K 包未命中（涉政 / 讲话 / 法规） | model | risk | 不进结论，入待核清单 | — | human | — |
| 时政：LLM 提示「可能已过时 / 有新口径」，但无 P1 / P2 命中；或时政包 `stale=true`；或包**未审签** | model | risk（stale / 未审签时涉政结论强制转此档） | 不进结论，入待核清单 | — | human | — |
| 辞书释义 / 生卒 / 人物身份（LLM 候选，无授权、基线未覆盖） | model | risk | 不进结论，入待核清单并写「待核辞书」 | — | human | — |
| 风格 / 可选改进 | rule / model | hint | SUGGESTION | — | — | — |

**硬规则（继承并加严；v1.5 补回 PRD 三条）**

- 无锚点（G1 不过）→ 不进主报告，入 `unanchored.json`；
- **`verdict.level` 为「可进入编校」当且仅当不存在未修 BLOCKER**（`triage: error` 且 `severity: BLOCKER` 且 `editorState ∈ {open, stale}` 的条目数 = 0；`adopted / dismissed / edited` 视为已处理，v1.7）；否则 `audit-review` 失败（PRD R0-15 / R1）；
- **BLOCKER / CRITICAL 须 ≥3 路同锚点 + ≥1 路可复现证据**（`confidence: multi_pass`）；不足者降为 `suspected` 并写入 `disagreement.json`（`{disagreementId, anchor, paths[], yes, no, outcome, at}`）；
- 报告任何条目必须能解析到 `commentId`；有效视图（`review.effective.json`）没有的论断 → 终检失败、不交付；
- 每条 `basis` 只能是规则 ID / 词表条目 / 台账条目 / `basis.pack`（K 包条目）/ 原文 `quote`；LLM 的 `reason` 仅作说明；
- 涉政 / 讲话 / 法规 / 辞书四类**没有 K 命中就不出结论**，只进待核清单并在附录计数；
- 任何 `actionPolicy=confirm` 条目（B 类含 `rule_k`、非 `rule_k` 题录与 **`PROOF_BOOK` 长尾候选**）在 `confirmState != confirmed` 前**不得**为 `error`、不得进结论段、不得被 `fix` 的系统替换执行；`confirmState` 以 `review.effective.json` 为准，编辑手改（`edit`）不改变它；
- 确认后的级别取 §7.1 定级表默认值（或编辑最多调一级的 `severityOverride`，`hint` 行禁调、**长尾候选行仅 MINOR ↔ MAJOR**），终检校验；初始 `triage=hint` 的 `rule_k` 禁用词合理引用行**不出现「修改」按钮**（本无替换文本），只有「**确认无误（封案）**」（`dismiss`，保持 `hint`）与「**改为需修改**」（`mark_needs_fix`，升 `error / MINOR`，随后由编辑手改走人工手改通道）两个动作，**两条路径均禁调级**（v1.7）；
- **`PROOF_BOOK` 长尾候选为单路 `single_pass`（v1.7）**：确认后一律**不得**为 BLOCKER / CRITICAL（与「BLOCKER / CRITICAL 须 ≥3 路同锚点 + ≥1 路可复现证据」一致）；未确认的长尾候选不进结论段，但**必须**在 §12 附录以「未确认候选（长尾）N 条」计数并披露，**不得从报告中静默消失**；
- 时政类只依据 M-K2 / M-K2N 的结构化字段（`appointments` / `formulations`）与谓词 P1 / P2（P1 任职链不可算不命中、P2 经引述过滤、**包未审签不裁决**）；`exactText` 不作为裁决输入；`review.json` 文档顶层与每条时政批注渲染均显示 `asOf` / `dataAsOf` / `effectiveFrom`（文档级继承条目级）；`stale` 时涉政结论一律转待核；
- **`authorNote` 面向作者、去内部术语**：MINOR 及以上条目 `authorNote` 非空率 100%；正文与导出（作者版）不得出现英文枚举（`BLOCKER / MAJOR / rule_k / PROOF_BOOK / M-K2` 等），一律走 §8B 编辑语映射；
- 全文 grep 不到「已核实 / 伪造 / 不存在」类断言。

---

## 8. 改稿引擎 L6（替代版的执行边界）

| 级 | 范围 | 依据 | 动作 |
| --- | --- | --- | --- |
| A 类·可自动 | 标点 / 全半角 / 空格 / 异形词 / 词表命中的错别字 / 单位和千分位格式 / 著录格式（**题录字段 `provenance` 全为 `regex` 且字段齐备**；含 `llm` 字段不入 A 类） | 规则 ID 或词表条目，且 `confidence = certain` | 可批量应用（`--auto-adopt-a` 或面板批量清单，仅 A 类）；`--mode tracked` 写 Word 修订痕迹，或 `errata` 出勘误表 |
| B 类·须确认 | 涉政表述 / 重要讲话引文 / 法规名称文号条款 / 纪年地名规范词 / 含 `llm` 字段的题录 / 全部 `rule_k` / **`PROOF_BOOK` 长尾候选（`typo / collocation / punct_ctx / concept`，v1.7 归入）**；**统一 `actionPolicy: confirm`**（v1.5 扩全口径，v1.7 补长尾候选） | K 包条目或 `basis.pack`；题录类为 `mechanical`；**长尾候选为 LLM 定位 + `quote` 回定位（`origin: model / rule`），非纯规则扫描命中，故不入 A 类** | **必须编辑在 L5 逐条确认**（`confirmState=confirmed` + `editorState=adopted`）后才可执行；**不得批处理自动通过**；**含 `llm` 字段的题录（`origin: mechanical`，非 `rule_k`）同样使用 `confirmState`**（v1.5 修 P0-2）；**长尾候选确认后取 §7.1 定级表末行 `error / MINOR`（影响语义且命中词表者 MAJOR），不得升 BLOCKER / CRITICAL**（v1.7 修 P0-1） |
| C 类·仅建议 | 语义、逻辑、结构、论证、润色 | 无 | 系统**永不生成替换文本、永不进系统替换队列**；只在面板给方向（`advice`），由编辑在左栏手改，走**人工手改通道**导出（§8A.4） |

**两条导出通道（v1.5 定稿，§2 / §6 S9 / §7.1 / §8A 统一口径）**

| 通道 | 来源动作 | 导出命令 | 执行范围 | 统计 / 白名单 / 确认态 |
| --- | --- | --- | --- | --- |
| **确认通道**（系统替换） | `adopt` / `batch_adopt` / `--auto-adopt-a` | `fix --from-actions`（默认不含手改） | A 类 + `actionPolicy=confirm` 且 `editorState=adopted` 且 `confirmState=confirmed` 的 B 类（**含 `rule_k`、非 `rule_k` 题录与 `PROOF_BOOK` 长尾候选**）；批量清单仅 A 类，B 类逐条 | 计入规则采纳；确认即 `confirmed` |
| **人工手改通道**（编辑本人改字） | `edit`（左栏直接改 → `editorState=edited`） | `fix --from-actions --include-human-edits` 或 `export-edits` | 任意类的编辑手改（A / B / `rule_k` / C）；**不要求也不改变 `confirmState`**；不因未确认被跳过；**限块内文本编辑**（见 §8A.2） | **不计规则采纳、不进白名单**；`changes.jsonl` 记 `source: human / policy: manual / channel: human`；`rule_k` 仍 `pending`（统计为「人工改（未确认）」） |

> **另一支线（v1.6，§8C）：`format` 格式调整，需求驱动、默认关闭**——自带 `format/changes.jsonl`（`channel: format`、`requestId`、`ruleId`、`fmtId`、`dedupOf?`、`forcedOverDismissed?`）与 `format/conflicts.json`；**不与上表两条通道混用**：不写 `changes.jsonl`、不改 `confirmState`、不进白名单与规则采纳统计；单独验收（§8C.7），`fix` / `audit-fix` 不读 `format/`。**v1.7：与审校条目同区间且结果一致时去重，只记 `format/changes.jsonl`（带 `dedupOf: commentId`），审校侧不写；`format` 必须在 `fix` 之后执行（单向）；13 条规则同源复用审校层实现。**

**执行顺序（两段式 + 双通道，v1.5 定稿）**：`review`（出 `review.json` 只读快照 + 报告；无操作时 `review.effective.json` ≡ 快照）→ `serve` 工作台（§8A：只能追加 `actions.jsonl`；`修改` = adopt / `不修改` = dismiss / `手改` = edit / 待核 `标为已看` = seen，均不改快照；`store/actions.ts` 重放生成 `review.effective.json`）→ **`--auto-adopt-a` 只允许「先向 `actions.jsonl` 追加 `batch_adopt`（`source: cli`、带 `batchId`）→ 再由 `fix` 执行」**（不再是绕过 actions 的旁路，v1.5 修 P1-3.4①）→ `fix`（**读有效视图**；确认通道执行 A 类 + 已确认 B 类，A 类可 `--auto-adopt-a` 批量；未确认 B 类**默认逐条跳过**，写 `skipped.jsonl` + `unconfirmed-list.md`，仅 `--require-all-confirmed` 时整体拒绝；人工手改通道用 `--include-human-edits` 单独导出）→ **`audit-fix`**（对 `review.effective.json` 校验 B 类确认态、定级表与 `severityOverride` 合法幅度）。

**写回约束**

- XML 级编辑，保留 `w:rPr`；跨 run 命中先按字符偏移切 run 再插 `w:ins / w:del`；
- 覆盖正文、标题、脚注尾注、表格、页眉页脚、批注；文本框 / 域代码 / 已有修订区**默认跳过并列入「未处理区」清单**；
- 永不覆盖原稿，输出带时间戳；每次改动记 `changes.jsonl`（`changeId / commentId / channel（confirm / human / auto）/ mode / policy / ruleId / blockId / charStart / charEnd / old / new / basis / source / batchId / confirmedBy / appliedAt`）；**未确认被跳过时不写 `changes.jsonl`**，改记独立 **`skipped.jsonl`**（`{commentId, reason: "unconfirmed", at}`，**不进保真统计、不参与字数差核算**）并输出 `unconfirmed-list.md`（含 `commentId / 原因 / 是否手改`）；
- **人工手改通道的保真口径（v1.5 限定）**：仅允许**块内文本编辑**（同一 `blockId` 内的增删改；块内空白处自由编辑亦算块内），**禁止增删块 / 拆并段落 / 改表格结构**（这类结构级改动由编辑在 Word 里手工做，不入手改通道）；保真校验为「块内字数差 == `changes.jsonl` 中 `channel=human` 条目的增删字数；结构变更清单为空」；
- 改后重新解析：段落数 / 字数差 == `changes.jsonl` 增删统计（**按通道分列：`confirm / auto` 与 `human` 分别核算**）；LibreOffice headless 打开无报错；按 `changes.jsonl`（按 `batchId` 整批或 `changeId` 单条）可回滚。

---

## 8A. 编辑工作台 · 双栏修改面板（v1.3 新增，v1.5 补契约与块内限制）

> 现状：v1.2 及以前只写了「单文件 HTML 查看器（点批注跳原文高亮）+ dismiss / adopt 落盘 + `fix` 写 Word 修订痕迹」，**没有**双栏布局、原稿内直接改字、修改 / 不修改 / 批量修改按钮。本节补全，作为 `serve` 的交付形态。
> v1.4 修订：把「修改（系统替换）」与「手改（编辑亲手改字）」拆成**两个导出通道**（§8A.4），明确 `review.json` 快照 vs `review.effective.json` 有效视图，并补确认后定级表交互（§7.1）。
> v1.5 修订：把面板的三处行为（空白处自由编辑、偏移重算、标为已看）落到契约（`commentId?` / `anchor` / `offsetsAfter` / `seen`，§8A.4）；手改限定**块内文本编辑**；批量与 `--auto-adopt-a` 都只先写 `actions.jsonl`；重放改**增量**并可由独立脚本复核。

### 8A.1 一句话与布局

**左栏是原稿（错误处标黄、可直接改字），右栏是问题（原因 + 建议 + 修改 / 不修改 / 批量修改）；所有动作只写操作日志 `actions.jsonl`，原稿文件只读不动。**

```
┌────────────────────── bookreview 编辑工作台（本机 127.0.0.1，单文件离线）──────────────────────┐
│ 《书名》  已处理 38 / 待处理 42    筛选：章 ▾  分流 ▾  级别 ▾   [批量修改 (12)]   [导出]        │
├──────────────────────────────────────────────┬───────────────────────────────────────────────┤
│ 左栏 · 原稿（工作副本，可编辑）                 │ 右栏 · 当前问题                                 │
│  第 3 章 …前面的文字…                          │ ┌ 023 ｜ 错误 · MAJOR ｜ 错别字 · rule ────────┐ │
│  …这一句里的 做为① 标黄…                       │ │ 原因：词表「做为→作为」；引文见原文             │ │
│  （黄底；点一下进入编辑，可直接改字）              │ │ 建议：作为   依据：异形词表 #104               │ │
│  …另一处 张教授② 已改（淡绿）…                   │ │ [ 修改 (Enter) ]   [ 不修改 (X) ]   [ 上/下条 ] │ │
│  右侧点卡 → 左栏滚到落点并闪框                    │ └──────────────────────────────────────────────┘ │
│                                                │ 025 ｜ 疑似 · MAJOR ｜ 语义 · model            │
│                                                │ 026 ｜ 风险 · 待核 ｜ 辞书 · 无依据（无修改键）  │
└──────────────────────────────────────────────┴───────────────────────────────────────────────┘
```

### 8A.2 左栏（原稿：只读文件 + 可写工作副本）

| 项 | 规格 |
| --- | --- |
| 渲染 | 按 `bookmap.json` 块序渲染（标题 / 正文 / 表 / 图题 / 脚注 / 参考文献 / **页眉页脚 / 批注**，v1.7 与 §4 P1、§8 写回范围统一）；纯单文件 HTML，字体与脚本随包，零 CDN |
| 标黄 | 每条 `editorState=open` 的条目按 `location.book.charStart/charEnd` 包 `<mark>`（失配时用 `quoteSelector` 回定位）；**默认黄底**；悬停 / 选中加深；同块多条用角标 ①②③ 对应右栏 |
| 颜色分层（可关） | 待处理 = 黄（默认）；已修改 = 淡绿；已不修改 = 浅灰；`risk` 待核 = 橙色虚线（只标注、不可改）；仅辅助，不改变「错误标黄」默认 |
| 直接修改 | 焦点进入标黄片段即可改字（inline edit，`contenteditable`）；**也允许在同一块内的空白处自由编辑**（**限块内文本**，见「手改边界」）；**改的是工作副本，不改原文件**；每次落笔向 `actions.jsonl` 追加 `edit`（`source: human / policy: manual`，带 `anchor` 块级定位），导出时 `changes.jsonl` 记 `channel: human`（§8A.4） |
| 手改边界（v1.5） | 只允许**同一 `blockId` 内的文本增删改**（含块内空白处）；**禁止新增 / 删除块、拆并段落、改表格结构、跨块剪切**（这些结构级修改由编辑在 Word 里手工做，不入手改通道）；违反时前端拒绝并把操作提示为「结构级修改请用 Word」 |
| 改后重定位 | 每次编辑后，剩余条目的字符偏移按 `quoteSelector（prefix/suffix）` 重算，**结果写进该 `edit` 动作的 `offsetsAfter: { [commentId]: { blockId, charStart, charEnd } }`** 并重放得出 `location.work`；定位失败 → 该卡置灰标「锚点失效（原文已改动）」并留档（`editorState: stale`），不静默丢 |
| 撤销 | 单条撤销（Ctrl/Cmd+Z）+ 批量撤销（按 `batchId` 整体回退）；**拦截浏览器原生撤销**，一律追加 `undo` 动作（含 `targetActionId`、`before / after`）；`actions.jsonl` 记 before / after，重放可复原 |
| 只读边界 | 原稿文件（docx / epub / pdf / md / txt）全程只读（验收比 sha256）；导出另存新文件 |

### 8A.3 右栏（原因 · 建议 · 三按钮）

每张问题卡固定四段：**位置**（章 / 节）→ **问题**（triage · severity · 类别 · 摘要）→ **原因与依据**（`bodyMarkdown` + `basis`：规则 ID / 词表条目 / `basis.pack` + 原文 `evidence`）→ **建议**（`suggestedEdit` + 按钮）。列表按章 / 类别 / 分流 / 级别筛选；J/K 或 ←/→ 切换，Enter = 修改，X = 不修改，U = 撤销。

| 按钮 | 做什么 | A 类（可自动） | B 类 / `rule_k` / 长尾候选（须确认） | C 类（仅建议） | risk 待核 |
| --- | --- | --- | --- | --- | --- |
| **修改** | 把建议写到左栏对应片段（写工作副本），记 `adopt`（确认通道） | ✅ 一键应用（`editorState=adopted`） | ✅ 仅当前一条；同时置 `confirmState=confirmed`、`editorState=adopted`、triage 升 error、severity 取 §7.1 定级表（**长尾候选取末行 `error / MINOR`，影响语义且命中词表者 MAJOR，不得升 BLOCKER / CRITICAL；其初始 `hint` 仍升 error**）。**⛔ 例外：初始 `hint` 的 `rule_k` 禁用词合理引用行不出现本按钮**（本无替换文本，v1.7 修 P1-15），改给下表「确认无误（封案）」与「改为需修改」两个动作 | ⛔ 无替换文本，按钮置灰（只给方向，编辑在左栏手改） | ⛔ 无建议，只有「**标为已看**」 |
| **确认无误（封案）**（v1.7，仅初始 `hint` 的禁用词合理引用行） | `dismiss`：`confirmState=rejected`、`triage` 保持 `hint`、`severity: MINOR`、进白名单候选（本 bookid 立即生效） | — | ✅ **仅该行**（本无替换文本，替代「修改」按钮；文案单独渲染，不叫「修改」） | — | — |
| **改为需修改**（v1.7，同上） | `mark_needs_fix`：`confirmState=confirmed`、`triage` 升 `error`、`severity: MINOR`（**禁调级**）、`editorState` 保持 `open`；**不生成替换文本**，编辑随后在左栏手改（`edit` → `edited`，走人工手改通道） | — | ✅ **仅该行** | — | — |
| **不修改** | `dismiss`：该条关闭 + 进 S8 白名单候选（**本 bookid 立即生效；跨书需人审后入 M-K5**） | ✅ | ✅（`confirmState=rejected`） | ✅（「不需要改」） | 只能「标为已看」 |
| **标为已看**（v1.5） | `seen`：仅把 `risk` 待核条目标为「已看」，不改 `triage` / `severity`、不进结论、不计入已处理之外任何统计 | — | — | — | ✅ 唯一动作（重启后保持） |
| **批量修改** | 打开可批处理清单 → 预览 diff → 一次执行（**只写 `actions.jsonl`**） | ✅ 唯一允许批量的类 | ⛔ 不计入批量；清单置灰显示「B 类 n 条须逐条确认」（**含长尾候选**） | ⛔ 不出现 | ⛔ 不出现 |
| 手改覆盖 | 编辑直接在左栏改（可先点「修改」再改，或不点直接改）→ `edit` → `edited` | 记 `source: human`，导出走**人工手改通道**，可撤销 | 同左；**不改 `confirmState`**（仍 `pending / rejected`），导出走**人工手改通道**，统计为「人工改（未确认）」 | 主要走这条；导出走**人工手改通道**，不进系统替换队列 | 不改（只可标为已看） |

> 注：**初始 `triage: hint` 的 `rule_k`（禁用词合理引用）不出现「修改」按钮**（本无替换文本，点「修改」却什么都不改会与 B 类「修改」语义冲突，v1.7 修 P1-15），只给「**确认无误（封案）**」（`dismiss`，保持 `hint` / `MINOR`）与「**改为需修改**」（`mark_needs_fix`，升 `error / MINOR`，随后由编辑手改）两个动作，**两条路径均禁止调级**；`confidence: human` 只表示需人判语境，不改变 `rule_k` 族口径。编辑可在卡片上对已确认条目调级（最多 ±1 级，填理由 → `actions.jsonl` 记 `severityOverride` + `reason`；**初始 `hint` 行禁止调级**；**`PROOF_BOOK` 长尾候选仅允许 MINOR ↔ MAJOR，不得升 BLOCKER / CRITICAL，v1.7**）。**白名单粒度（v1.5）**：`dismiss` 写入的白名单键 = `ruleId + lexiconEntry + 上下文指纹`（±20 字归一化后的 sha1），`scope: bookid`（本 bookid 下次不再报）；跨书复用需经 S8 人审后进 M-K5 `.bpkg`（`scope: global`）。**长尾候选的 `dismiss` 白名单键**：`ruleId` 取 `PROOF_BOOK:<type>`（如 `PROOF_BOOK:typo`），`lexiconEntry` 取 `wrong→right` 对。

**批量修改流程（防误改）**

1. 点右上「批量修改 (n)」→ 只列出 A 类且带确定性替换文本的条目，可按「同一规则 / 同一类别」分组勾选；
2. 点「预览」：左栏同时标出全部将被改处（蓝色预览框），显示「共 N 处 · 影响 M 块 · 跳过冲突 K 处」；
3. 确认执行：逐处应用（span 重叠、白名单 / 专名 / 受保护术语冲突 → 跳过并列入 `conflicts[]`，不写入任何改动）；**向 `actions.jsonl` 追加一条 `batch_adopt`（`batchId`、`source: ui`）并更新工作副本；`changes.jsonl` 由 `fix` 写**（面板不直接写 `changes.jsonl`）；**冲突口径**：冲突项 100% 跳过并列入 `conflicts[]`，验收按「预览与实际改动 100% 一致 + 冲突项 0 条被应用」判定；
4. 整批可一键撤销（按 `batchId` 追加 `undo`）；**批量清单里永不出现 B / C / `rule_k` / risk 条目**。

### 8A.4 状态与落盘（单一事实源不变；v1.5 契约补全）

- **审校面板的唯一写入口**是追加 `out/<bookid>/actions.jsonl`（append-only）：`{ actionId, seq, commentId?, action: adopt | dismiss | edit | batch_adopt | undo | override_severity | seen | mark_needs_fix（v1.7，仅初始 hint 的禁用词合理引用行）, actor, at, batchId?, anchor?, before, after, offsetsAfter?, targetActionId?, reason?, severityOverride?, basisRef?, source: ui | cli }`；不直接写 `review.json`、`changes.jsonl` 或任何成稿文件；**格式调整页签的唯一写入口是 `out/<bookid>/format/decisions.jsonl`（§8A.7 / §8C.4），与 `actions.jsonl` 互不读写**（v1.7 修 P1-7）；
  - **`commentId` 可空**（`commentId?`）：空白处自由编辑无对应批注时，必带 `anchor: { blockId, charStart, charEnd, quoteSelector }`；批注编辑可只带 `commentId` 并继承其 `location`；
  - **`edit` 必带块级定位** `before: { blockId, charStart, charEnd, text }` / `after: { blockId, charStart, charEnd, text }` 与 `offsetsAfter`（受影响条目重算后的 `{ blockId, charStart, charEnd }` 映射）；导出/回滚据此定位；
  - **`undo` 必带 `targetActionId`**（被撤销的 actionId）与 `before / after`；浏览器原生撤销被拦截；
  - **`seen`** 仅用于 `risk` 待核（`action: seen`，写 `at / actor`）；
- `review.json` = 评审快照，**只读**；`editorState`（`open / adopted / dismissed / edited / stale`）、`confirmState`（`pending / confirmed / rejected`）、`severityOverride`、`seen` 与 `location.work` 由 `store/actions.ts` 重放 `actions.jsonl` 得出，生成 **`review.effective.json`（有效视图）**，其中派生 `severity = severityOverride ?? §7.1 定级表`；`serve` 面板、报告重渲染与导出、`fix`、`audit-fix` **只读 `review.effective.json`**；刷新 / 关浏览器 / 换机重开 `serve` 状态一致；
- **重放策略（v1.5）**：**增量重放**——按 `commentId` / `anchor.blockId` 局部更新（不每次全量重算）；每条动作带 `seq`，加载时校验 `seq` 连续单调，缺号 / 重复即报错；重放**幂等**（同一 `actions.jsonl` 重放两次结果 sha256 相同）；`actions.jsonl` 末行截断或损坏 → 截断到最后一条合法 JSON、原文件备份为 `actions.corrupt-<ts>.jsonl`、在 `audit.json` 告警；
- **导出走两条通道（与 §8 一致）**：
  - **确认通道**：`fix --from-actions` 把 `adopt / batch_adopt`（含 `--auto-adopt-a` 先写入的 `batch_adopt`）的改动写成 `修订_<ts>.docx`（`w:ins / w:del`）或 `勘误表.xlsx`，`changes.jsonl` 记 `channel: confirm / auto`；未确认的 B 类**默认逐条跳过**（写 `skipped.jsonl`，并生成 `unconfirmed-list.md`）；仅 `--require-all-confirmed` 时整体拒绝；
  - **人工手改通道**：`fix --from-actions --include-human-edits`（或 `export-edits`）把 `edit`（`editorState=edited`，`source: human / policy: manual`）的改动单独导出，`changes.jsonl` 记 `channel: human / tool: none`；**不改 `confirmState`、不计规则采纳、不进白名单**，也不因未确认而被跳过；不带 `--include-human-edits` 时 **0 条 `edited` 被写入**；
- **非 docx 输入的导出形态**：docx 才有 `修订_<ts>.docx`（tracked）或 `勘误表.xlsx`；pdf / epub / md / txt 输入仅产出 `勘误表.xlsx + changes.jsonl`（无 tracked 修订稿），两条通道规则相同；
- **原稿不覆盖**，保真校验与回滚同 §8；`changes.jsonl` 可按 `batchId` 整批撤销 / 按 `changeId` 单条撤销；
- S8：`dismiss` → 白名单候选（`scope: bookid` 立即生效）；`adopt` 且未手改 → 规则采纳计数；`edited`（手改）→ 只作人工修改统计，**不进白名单、不计规则采纳、不改 `confirmState`**；`seen` → 只记已看，不进任何候选；**`LEARN` 读 `actions.jsonl` + `changes.jsonl`，不读 `dismissed.json`**（`dismissed.json` 取消，如需留档由 `serve` 退出时从 actions 派生）。

### 8A.5 契约增量（接整合方案 v1.0 §4.1 与本文 §7.0）

| 字段 | 变化 |
| --- | --- |
| `suggestedEdit` | 增 `kind: replace / insert / delete`、`text`（A / B 类才有；C 类为 `null`） |
| `advice`（新） | C 类专用的一句话修改方向（非替换文本） |
| `actionPolicy`（新，派生） | `auto`（A）/ `confirm`（B、`rule_k` 与 **`PROOF_BOOK` 长尾候选**，v1.7）/ `advice`（C）/ `risk`（待核）——面板按钮可用性的唯一依据；**任何条目必须恰好取四值之一，不允许无归属**（终检 `audit-review` 断言 0 条缺失） |
| `confirmState`（v1.5 扩，v1.7 补长尾候选） | 适用于**全部 `actionPolicy=confirm` 条目**（含非 `rule_k` 的 B 类，如含 `llm` 字段的题录，以及 `PROOF_BOOK` 长尾候选） |
| `severityOverride`（新） | 编辑对已确认条目的单条调级（最多 ±1 级，附 `reason`；`hint` 行禁调；**长尾候选仅 MINOR ↔ MAJOR，v1.7**）；写入 `actions.jsonl`，反映在 `review.effective.json`；`null` = 取 §7.1 定级表 |
| `editorState` | 增 `edited`、`stale`；`edited` **不改变** `confirmState` |
| `seen`（v1.5） | `risk` 待核的「已看」标记（`review.effective.json` 派生，不改 `triage`） |
| `location.work`（v1.5） | effective 视图派生字段，见 §7.0 |

### 8A.6 验收（追加到 §9.3）

| 指标 | 目标 |
| --- | --- |
| 标黄对齐 | 右栏 `open` 条目 ↔ 左栏高亮 100% 对应；点卡滚动定位 100% |
| 修改 / 撤销 | 应用后 `changes.jsonl` 100% 记录；单条（`undo` 动作）与批量（`batchId`）撤销后文本与操作前一致 100%；**原生 Ctrl+Z 0 次绕过 `actions.jsonl`** |
| 面板契约（v1.5） | 空白处自由编辑 100% 产出合法 `edit` 动作（含 `anchor` + `offsetsAfter`）；`offsetsAfter` 重算后 `location.work` 与工作副本实际偏移一致 100% |
| `seen`（v1.5） | `risk` 条目「标为已看」100% 落盘；重启 `serve` 后仍为已看；`triage` / `severity` 0 变化 |
| 批量边界 | 批量清单 0 条 B / C / `rule_k` / **长尾候选** / risk；冲突 100% 跳过并列入 `conflicts[]`；预览与实际改动 100% 一致；冲突项 0 条被应用 |
| 确认（全 confirm 口径） | 未确认的 B 类（含 `rule_k`、非 `rule_k` 与**长尾候选**）100% 保持 suspected（不升 error、不进结论、不被 `fix` 系统替换执行）；含 `llm` 题录确认前 0 条被 `fix` 执行；**`actionPolicy` 缺失 0 条（每条必取 `auto / confirm / advice / risk` 之一）** |
| 手改 | `source: human` 记录 100%；**块内编辑 100%（跨块 / 结构级改动被拒 100%）**；改后剩余条目重定位成功 ≥98%，失效显式列出 |
| 手改导出（双通道） | B / `rule_k` / **长尾候选**手改后导出：`changes.jsonl` 记 `source: human / channel: human` 且该 `rule_k` / 长尾候选统计上仍 `pending`；C 类手改导出 100%；`fix` 不带 `--include-human-edits` 时 0 条 `edited` 被写入 |
| 未确认跳过 | `fix` 默认逐条跳过未确认 B 类（含长尾候选）：写入 `skipped.jsonl` 100%（**`changes.jsonl` 0 条 skipped 记录、保真统计不含 skipped**）、`unconfirmed-list.md` 覆盖 100%；`--require-all-confirmed` 整体拒绝 100% |
| 确认后定级 | 确认后 `severity` 与 §7.1 定级表一致 100%（M-K1 默认 MAJOR，`era_mismatch` / `place_admin_error` 才 BLOCKER；**长尾候选默认 MINOR、影响语义且命中词表者 MAJOR、0 条 BLOCKER / CRITICAL**）；`severityOverride` 生效 100%，越两级被拒 100%，`hint` 行调级被拒 100%，**长尾候选升 BLOCKER / CRITICAL 被拒 100%** |
| `hint` 行两动作（v1.7） | 初始 `hint` 的禁用词合理引用行 **0 次出现「修改」按钮**；「确认无误（封案）」100% 保持 `hint / MINOR` 且 `confirmState=rejected`、进白名单候选；「改为需修改」（`mark_needs_fix`）100% 升 `error / MINOR` 且 `confirmState=confirmed`、**0 条系统生成的替换文本**（随后手改走人工手改通道）；两条路径 `severityOverride` 被拒 100% |
| 有效视图（独立复核） | **由独立校验脚本 `eval/replay-check.ts`（第二实现）**从 `review.json + actions.jsonl` 重放并比对 effective 逐字段一致 100%，且重建产物 sha256 相同；`review.json` 全程 sha256 不变；报告重渲染 / `fix` / `audit-fix` 只读有效视图；增量重放与全量重放结果一致 100%；`actions.jsonl` 截断 / 损坏可恢复且告警 |
| 状态回放 | 重启 `serve` 后 `editorState` / `confirmState` / `severityOverride` / `seen` / `location.work` 与操作前 100% 一致 |
| 原稿只读 | 全程原稿文件 sha256 不变 |
| 离线 | 断网打开面板可用，0 外联（无 CDN / 无外链字体 / 无埋点） |

**不做**：不做 Word 插件、不做多人协作 / 云同步、不回写原文件、不改写 `review.json` 快照、不替编辑批量通过 B / C 类、不把 C 类放入系统替换队列（编辑手改走人工手改通道）。

### 8A.7 格式调整页签（v1.6 新增；默认空态）

| 项 | 规格 |
| --- | --- |
| 入口与默认态 | 工作台顶部「格式调整」页签；**默认空态**——「未提供格式需求单，本页不做任何修改」（只列 `format/request.json` 与用法）；无需求单时 0 文件被写 |
| 需求与影响清单 | 选中需求单 → 展示 `format/plan.json`：按规则分组的命中数 / 示例前后文 / 影响块数；未处理区（文本框 / 域代码 / 已有修订区 ＋ **默认排除的引文块 / 古籍原文 / 代码块**，v1.7）；冲突（`format/conflicts.json`，**按 `editorState` 标注 `open / dismissed / adopted / edited`**，v1.7）；**`needsReview` 条目单独一组且默认 skip**（含 `llm` 字段题录、K 包区间字面替换，v1.7）；预计产出（修订痕迹 / 勘误表） |
| 勾选与应用 | 按组或逐条勾选 apply / skip → 写 `format/decisions.jsonl`（append-only：`{ fmtId, requestId, decision: apply / skip, actor, at }`）；点「应用所选 (n)」追加记录并调 `format --apply`；**未勾选一律 skip** |
| 按钮边界 | 本页**没有**「修改 / 不修改」审校按钮，不出现 `severity` / `confirmState`；与审校三按钮互不混写；**本页唯一写入口是 `format/decisions.jsonl`，与 `actions.jsonl` 互不读写**（v1.7 修 P1-7）；`dismissed` 同区间覆盖须显式 `--force-dismissed <reason>` 并留痕；`needsReview` 条目不提供 apply |
| 撤销 | 「整批回滚」= `format --rollback <requestId>`（**作废该批输出文件 ＋ `format/changes.jsonl` 标 `revertedAt`**，不涉及原稿；链式批次**只允许逆序回滚**，v1.7）；原稿 sha256 全程不变 |
| 限制 | 本机 127.0.0.1；离线可用；不碰版式 / 结构 / 跳过区（同 §8C.1）；**必须在审校 `fix` 之后执行（单向约束，v1.7）** |

---

## 8B. 报告 12 节、Verdict、路线图与编辑语映射（v1.5 新增；回填 PRD 06 的 P0 / P1）

> v1.4 曾称「报告 12 节全量沿用 v1.0」，但从未列清单，Verdict / 路线图 / 作者问题清单 / `authorNote` / 编辑语 / `disagreement.json` 均无落点（复审 P0-4）。本节把 PRD（Notion 06）的 19 条 P0 + 4 条 P1 逐条接回。

### 8B.1 报告 12 节清单（机械拼装；§7A 为 §7 加挂子节，§8–§12 编号不变）

> **节数口径（v1.7 修 P2-1）**：**§1–§12 共 12 节**；**§0 编辑判定 Verdict 为前置段**（不计入 12 节）；**§7A 为 §7 的加挂子节**（不新增节号）。下表 14 行 = 12 节 ＋ §0 前置段 ＋ §7A 子节，验收按「§1–§12 齐全 100%」判定。

| 报告段 | 来自哪层 | 编辑怎么用 |
| --- | --- | --- |
| §0 编辑判定 Verdict（四档 + 置信 + 3 条带 `commentId` 依据） | 融合层（程序，见 8B.2） | 整段抄进初审意见书「审读结论」 |
| §1 书稿画像 + Q0 质检 | 审读层 | 初审意见书第一段；向作者说明补交清晰稿 |
| §2 总体评估 Strengths / Weaknesses | 审读层 | 选题会 / 复审汇报 |
| §3 结构、章节与论证链（C1） | 审读层 | 复审意见「结构要不要动」 |
| §4 跨章一致性与连贯性（C2；台账机械项按 `claimId` 列出） | 审读层 + 台账机械项 | 每条带两处原文，直接质问作者 |
| §5 分章评审（按章切段） | 审读层 | 一章一段贴进退改信 |
| §6 内容正确性与事实核查（离线待核） | 审读层 | 只列待核，编辑自己决定联网核 |
| §7A 合规与知识核校（加挂子节：涉政 / 讲话 / 法规 / 时政 / 纪年地名规范） | K 包 + 谓词 | 合规专项复核 |
| §7 引文与文献表审计（配对 / 重复 / **自引集中度** / 字段完整率） | 编校层确定性 + 审读层 C5 | 编校加工单 / 参考文献核对清单 |
| §8 图表、公式与数据（C9） | 编校层机械 + 审读层 C9 | 图表与正文核对 |
| §9 写作与体例（**含编校层汇总**：字词 / 标点 / 单位 / 编号 / 重复 / 文献格式计数与分组，`etype` 映射 11/13） | 编校层 + 审读层 MINOR / SUGGESTION | 批量交编校；导出勘误表 |
| §10 **作者问题清单（≤15 条编号）** | 审读层 C8 | 退改函第一屏 |
| §11 **修改路线图**（A 阻断 / B 必改 / C 建议；S / M / L 工作量） | 融合层 | 判断「小修可改」还是「必须退改」 |
| §12 附录（覆盖账本、未充分评审区块、未锚定、被否决数、未完成通道、编校层覆盖、待核清单、任职链缺口、**未确认候选（长尾）N 条**、K 包版本与日期、`disagreement.json` 摘要） | 全部 | 编辑的履职证据 |

### 8B.2 Verdict（PRD R0-15）

- **四档**：`可进入编校 / 小修 / 大修 / 需重构`；副标 **置信**（高 / 中 / 低）与 **3 条依据**（每条带 `commentId`，不足 3 条时如实列出已有关键条并标「依据不足」）；
- **判定规则（程序，按有效视图里「未修」的 `triage=error` 条目计数）**。**已处理 / 未处理口径（v1.7 修 P1-14）**：`adopted`（系统替换已应用）、`dismissed`（编辑判「不修改」）、**`edited`（编辑手改，文本确已改动）三者视为已处理**——`edited` 在报告中标注「**人工改（未确认）**」（`confirmState` 仍为 `pending / rejected`，不改变两段式口径）；**`stale`（锚点失效）与 `open` 视为未处理**。若不把 `edited` 计入已处理，会出现「编辑手改完所有 BLOCKER，Verdict 仍判需重构」的错误结论；

| 档位 | 未修 BLOCKER | 未修 CRITICAL |
| --- | --- | --- |
| 需重构 | ≥4 | 或 ≥10（任一满足） |
| 大修 | 1–3 | 或 6–9（任一满足，且未达需重构） |
| 小修 | 0 | 1–5 |
| 可进入编校 | 0 | 0 |

- **硬规则**：存在未修 BLOCKER 时 Verdict **不得**为「可进入编校」（由上表自动成立，`audit-review` 再校验一次）；`review.json` 顶层存 S7 初始 `verdict`，`review.effective.json` **按编辑后的状态重算** `verdict`（面板与报告读重算值）；
- **置信**：`高` = 依据 ≥3 条且均为 `multi_pass`；`中` = 依据 3 条但含 `single_pass`；`低` = 依据 <3 条。

### 8B.3 修改路线图（PRD R0-16）

| 桶 | 收什么 | 排序 | 工作量 S / M / L（程序口径） |
| --- | --- | --- | --- |
| **A 阻断** | BLOCKER | 默认章序 → 桶；可切「按工作量」 | S = 1–2 条同锚点字句级；M = 3–5 条或段落级；L = ≥6 条或结构级（C1 / C2 / C3 结构类，或需补写 ≥1 段） |
| **B 必改** | CRITICAL + MAJOR | 同上 | 同上 |
| **C 建议** | MINOR + SUGGESTION + hint | 同上 | 同上 |

- **覆盖率**：BLOCKER + CRITICAL 100% 进入路线图（`audit-review` 校验）；每项带 `commentId`、章 / 节位置、`severity` 编辑语与工作量标记。

### 8B.4 作者问题清单（PRD R0-17）与 `authorNote`（PRD R1-01）

- **作者问题清单**：`export --format author_list` 产出，**≤15 条**、编号、每条可追溯到 `commentId` 与原文位置；超出 15 条时按「severity 高 → 章序」截断并在附注写明「另有 n 条见完整报告」；
- **`authorNote`**：每条 MINOR 及以上条目必带（≤120 字），**面向作者、不出现内部术语**（`rule_k / PROOF_BOOK / M-K2 / BLOCKER / MAJOR` 等 0 次），由 `PROOF_BOOK` / 裁决层生成 + 模板兜底；验收「非空率 100%」；
- **作者版报告**（`export --format author_report`）：去掉 §12 内部账与 §0 内部置信，英文枚举全换编辑语。

### 8B.5 编辑语映射（PRD R0-14；报告与作者版必须走映射；面板为内部工具可例外）

| 内部枚举 | 审稿意见书（编辑语） | 作者版（编辑语） |
| --- | --- | --- |
| `BLOCKER` | 必须改 · 阻断 | 必须修改（影响出版） |
| `CRITICAL` | 必须改 · 重大 | 必须修改 |
| `MAJOR` | 应改 | 建议修改 |
| `MINOR` | 建议改 | 可改可不改 |
| `SUGGESTION` | 可选优化 | 可选优化 |
| `triage: error` | 错误 | 错误 |
| `triage: suspected` | 疑似 | 疑似（请核对） |
| `triage: hint` | 提示 | 提示 |
| `triage: risk` | 待核（仅列待核清单） | 待核（请核对） |
| `origin: rule / mechanical` | 确定性检查 | 体例检查 |
| `origin: model` | 智能审校 | 内容审校 |
| `origin: rule_k` | 知识库比对 | 参考资料比对 |
| `origin: both` | 交叉确认 | 复核确认 |

> 实现：`report/labels.ts` 单一映射表；`audit-review` 断言「报告与作者版中 `BLOCKER|CRITICAL|MAJOR|MINOR|SUGGESTION|rule_k|PROOF_BOOK|M-K2` 出现 0 次」（§12 附录的内部审计字段除外，附录单列并标「内部」）。

### 8B.6 `disagreement.json`（PRD R0-10）

- 路径 `out/<bookid>/disagreement.json`；每条：`{ disagreementId, anchor, commentId?, pathsYes[], pathsNo[], outcome: "downgraded" | "upheld" | "unadjudicated", at }`；
- 触发：某语义候选声称 BLOCKER / CRITICAL，但同锚点支持路数 <3 或可复现证据 <1 → **降为 `suspected`**、写 `disagreement.json`、并在报告 §12 附录摘要披露条数；
- 升档唯一条件：**≥3 路同锚点 + ≥1 路可复现证据 + 辩论存活**（§7.2 硬规则）；`disagreement.json` 摘要条数纳入 `audit-review` 披露项。

---

## 8C. 格式调整：全书体例统一（v1.6 新增；需求驱动，默认关闭）

> 回答「整本书能自动统一格式吗？」——**能，但默认不改**：`review`（S0–S9）与 `fix` 不调用格式调整；只有编辑显式给出**格式需求单**（`format/request.json`）并 `--apply` 后才发生改动。只做**字符级 / 体例级**统一，**不碰版式**（字体字号 / 行距 / 版心 / 分栏 / 页面设置 / 样式定义），**不碰结构**（增删块 / 拆并段 / 改表格结构）。

### 8C.1 边界（做什么、不做什么）

| 做（可统一的格式） | 不做（仍归排版 / 编辑） |
| --- | --- |
| 标点形态：引号（“ ” ‘ ’）、括号全半角、省略号（……）、破折号（——）、书名号、间隔号、句读全半角 | 字体 / 字号 / 字重 / 行距 / 段距 / 版心 / 页边距 / 分栏 / 页面设置 / 样式定义 / 封面 / 目录版式（属排版，§2 已列不做） |
| 空格：中英文间空格（有 / 无按需求）、数字与单位间空格、冗余空白合并、行首行尾空白 | 增删块、拆并段落、改表格结构、移动图表（结构级改动由编辑在 Word 里手工做） |
| 数字与符号：千分位、百分号、单位符号、℃ / 度、× / x、数字全半角 | 文本框 / 域代码 / 已有修订区（沿用 §8 跳过区，列入 `format/coverage.json.unprocessed`） |
| 编号与序号：序号层级样式（如「一、→（一）→ 1. →（1）」）、图表编号题注形态、脚注编号形态 | 改词义 / 改事实 / 增删内容（属审校与编辑，不属格式调整）；**不改图片 / 公式 / 表格内数字语义**（表格只做字符级体例，不动单元格内数字与单位的语义，v1.7） |
| 日期 / 时间格式、英文缩写点位、大小写（按需求）；题录著录格式（GB/T 7714，题录字段全 `regex` 才可自动，**含 `llm` 字段一律 `needsReview` 默认 skip、回审校面板走两段式确认**）；字面替换对（编辑给的「原→新」对照表，逐对预览，块内替换） | 审校结论、定级、覆盖率、Verdict：格式调整**不写入、不参与**（不进 `review.json` / `review.effective.json`） |

**规则同源（v1.7 修 P0-2）**：13 条规则**不另起一套实现**——全部复用审校确定性层已有的 `mechanical/rules/*` 与 `lexicon/*.tsv`（标点 / 全半角 / 空格 / 千分位 / 单位 / 序号 / GB/T 7714 等已在 §4 P2 实现），`format` 只做「需求编译 → 全书扫描 → 勾选 → 应用 → 回滚」的外壳。

- **两者判据不同，所以不能互相替代**：审校层按**国标判错**（判为错 → A / B 类条目，A 类可 `--auto-adopt-a` 批量改）；`format` 按**编辑指定的目标形态统一**（含国标不算错、但社内体例要求统一的情形），按需求单限定规则与范围、可整批回滚。**这就是「为什么不用审校批量改」的答案。**
- **目标形态与国标冲突时走覆盖配置**：`format/overrides.json` 记 `{ ruleId, param, deviatesFrom（国标条款）, reason, providedBy, at }`；**不允许第二套规则实现**。
- **可机检**：`eval/ci-assert.ts` 增静态断言——13 个 `ruleId` 全部能在 `mechanical/rules/*` 找到对应实现；`format/rules.ts` 内 **0 处独立正则 / 独立判定实现**（只允许参数化调用既有检查器）。

### 8C.2 需求单：编辑给，系统才动

`out/<bookid>/format/request.json`（编辑提供；示例）：

```json
{
  "requestId": "fmt-20261218-01",
  "title": "全书体例统一（2026 社内体例）",
  "scope": { "type": "book" },
  "rules": [
    { "ruleId": "F-QUOTE-CURLY", "params": {} },
    { "ruleId": "F-BRACKET-HALF2FULL", "params": {} },
    { "ruleId": "F-NUM-THOUSAND", "params": {} },
    { "ruleId": "F-SEQ-STYLE", "params": { "pattern": ["一、", "（一）", "1.", "（1）"] } },
    { "ruleId": "F-REF-GBT7714", "params": { "edition": "2015" } }
  ],
  "outputMode": "tracked",
  "providedBy": "编辑",
  "at": "2026-12-18T09:00:00+08:00"
}
```

| 字段 | 规则 |
| --- | --- |
| `requestId` | 必填、唯一；`format/changes.jsonl` 每条带它，可据此回滚与追溯 |
| `rules[].ruleId` | **只能取规则目录的封闭集合**（`format --list-rules` 输出 13 条，见 8C.5）；目录外名称 → 拒绝执行（退出码非 0 并列出合法列表） |
| `rules[].params` | 仅限该规则声明的参数（方向 / 目标样式 / 对照表 / `exclude[]`）；**不接受任意正则或脚本** |
| `scope` | `type` 枚举 **`book`（缺省，全书）/ `chapters` / `blocks`**（v1.7 修 P1-10）；`chapters[]` / `blocks[]` 限定，`exclude[]` 追加排除；**引文块 / 古籍原文 / 代码块默认排除**（v1.7 修 P1-4，与审校层「引文过滤 / 专名保护」同向），100% 列入 `format/coverage.json.unprocessed`，须 `--include-quotes` 显式打开；**作用域外 0 处改动** |
| `outputMode` | `tracked`（Word 修订痕迹，默认推荐）/ `errata`（勘误表 XLSX） |
| `providedBy / at` | 需求提出人与时间，原样留痕 |

- **白话入口（可选）**：`format --draft "全书英文括号改中文括号；数字加千分位"` → 调 **1 次** `FORMAT_SPEC`（temp 0）把白话映射为规则草案：`[{ruleId, params}]` 及 `unmatched[]`（目录未收录的白话片段，逐条回显「需人工处理」）；**草案只是草案**——须编辑确认并落成 `request.json` 后才可 `--apply`；模型**不得发明规则、不得产出替换文本**。**调用硬上限 ≤10 次 / 需求单**（v1.7 修 P1-16，防反复 `--draft` 无约束），触顶拒绝并提示改用规则目录勾选。
- **规则目录查看**：`format --list-rules` 打印 13 条（`ruleId` / 中文名 / 作用 / 参数 / **默认排除项** / 对应审校层实现文件 / 示例「原→新」）；编辑勾选即可，**0 次模型调用**。

### 8C.3 流水线（`format` 独立支线，不进 S0–S9，默认关闭）

```
format --request out/<bookid>/format/request.json        # 默认 dry-run：只出影响清单，0 文件被改
  ① 需求校验   requestId 唯一 / ruleId ∈ 目录 / params 合法 / scope 合法 → 不过拒绝（退出码非 0）
  ② 规则编译   ruleId → 复用 mechanical/rules/* ＋ lexicon/*.tsv 的既有实现（v1.7 同源）→ format/rules.json（＋ format/overrides.json 覆盖配置）
  ③ 全书扫描   按 bookmap.json 全部块（标题 / 正文 / 表 / 图题 / 脚注 / 参考文献 / 页眉页脚 / 批注）→ format/plan.json
  ④ 影响清单   按规则分组（命中数 / 示例前后文 / 影响块数）及 未处理区（文本框 / 域代码 / 已有修订区 / 引文块 / 古籍原文 / 代码块）及 冲突（format/conflicts.json）
  ⑤ 编辑勾选   面板「格式调整」页签或 decisions.jsonl：逐组 / 逐条 apply / skip（未勾选一律 skip）
format --request ... --apply                             # 显式执行（无 --apply 永不写文件）
  ⑥ 输入输出链 --input 缺省 = 最近一次 --apply 的输出，否则原稿；--output 缺省 = 格式调整_<ts>.docx；两者显式记入 format/run.json
  ⑦ 写文件     格式调整_<ts>.docx（w:ins / w:del，保留原 w:rPr）或 格式调整_勘误表.xlsx；原稿不覆盖
  ⑧ 记账       format/changes.jsonl（channel: format / requestId / ruleId / fmtId / blockId / charStart / charEnd / old / new / at / dedupOf? / forcedOverDismissed?）
  ⑨ 复核       保真：块数 / 段落数不变、版式字段 diff = 0；幂等：以本次输出为 --input 重跑同 request → 0 命中、0 改动
format --rollback <requestId>                            # 作废该批输出 ＋ changes.jsonl 标 revertedAt；链式批次只允许逆序回滚
```

- **命中条目** `plan.json`：`{ fmtId, ruleId, requestId, blockId, charStart, charEnd, old, new, context: { before, after }, status: planned }`；`fmtId` 逐条唯一，`decisions.jsonl` 与 `changes.jsonl` 以 `fmtId` 关联。
- **全书范围**：默认扫全书全部块（含页眉页脚、脚注尾注、表格、批注）；`scope` 限定后域外 0 改动；文本框 / 域代码 / 已有修订区**跳过**并 100% 列入 `format/coverage.json.unprocessed`；**引文块 / 古籍原文 / 代码块默认排除**（v1.7），同样 100% 列入 `unprocessed`，须 `--include-quotes` 显式打开。
- **输入输出链（v1.7 修 P0-3）**：`--apply` 的 `--input` **缺省 = 本 bookid 最近一次 `--apply` 的输出**，无历史输出时 = 原稿；`--output` 缺省 = `格式调整_<ts>.docx`。**两者连同 sha256 显式写入 `format/run.json`**（`{ requestId, input, inputSha256, output, outputSha256, at }`）。因为 `--apply` **不覆盖原稿**，「同 request 连续 `--apply` 两次」若仍读原稿必然重新全中——所以幂等验收的口径是**以第一次 `--apply` 的输出为 `--input` 重跑同 request**（见 §8C.7）。
- **幂等**：13 条规则均为收敛映射（同一输入第二次必为 0 命中）；**验收按上一条的输入输出链执行**（`format-idempotent` 用例固定以第一次输出为 `--input`）。
- **回滚（v1.7 修 P1-5）**：`format --rollback <requestId>` = **作废该批输出文件**（删除 / 改名该批 `格式调整_<ts>.docx`，并在 `format/run.json` 标 `revertedAt`）＋ 在 `format/changes.jsonl` 给该 `requestId` 全部条目标 `revertedAt`；**不涉及原稿**（原稿从未被覆盖）。**链式批次（第二次以第一次输出为 `--input`）只允许逆序回滚**——非逆序直接拒绝并提示「先回滚 <后批次 requestId>」。
- **去重（v1.7 修 P1-6）**：与审校已应用条目替换结果一致时，**只记 `format/changes.jsonl` 一条（带 `dedupOf: commentId`）**，审校侧 `changes.jsonl` 不写、`format` 也不回写审校侧任何文件。
- **示意**（非实测）：给「引号统一 ＋ 括号全半角」→ 全书扫描命中 n 处 / 影响 m 块 → dry-run 0 文件改动 → 勾选后 `--apply` → `格式调整_<ts>.docx` 及 `format/changes.jsonl` n 条 → **以该输出为 `--input` 重跑同 request → 0 命中**。

### 8C.4 与审校（review / fix）的关系

| 关系 | 规则 |
| --- | --- |
| 互不自动触发 | `review` / `fix` 不调用 `format`、不读 `format/`；`format` 不改 `review.json` / `review.effective.json`、不写 `actions.jsonl`、不进报告正文 / 定级 / 覆盖率 / Verdict / `audit-review`；**报告正文 0 条格式调整，附录最多 1 行**「另有格式调整 n 处（§8C，不属审校结论）」 |
| 同区间冲突（v1.7 扩到全状态） | `format --apply` 前按 `review.effective.json` 取**同规则族或区间重叠的全部审校条目，不限 `editorState`**：① `open` / 未处理——替换结果一致 → **去重，只记 `format/changes.jsonl` 一条（带 `dedupOf: commentId`）**；不一致 → 该命中**跳过**并写 `format/conflicts.json`（`{ fmtId, commentId, formatNew, reviewNew, editorState }`）。② **`dismissed`**（编辑已判「不修改」）——同区间**默认 skip** 并列入 `conflicts.json`（format 改这里等于推翻编辑判断），须 `--force-dismissed <reason>` 才覆盖，且在 `changes.jsonl` 记 `forcedOverDismissed: { commentId, reason }`。③ **`adopted`**（审校已改）——结果一致 → 去重；不一致 → 跳过并列冲突（避免二次变更）。④ **`edited`**（编辑手改）——同区间一律跳过（文本已由编辑定稿）。**冲突项 0 条被应用** |
| 执行顺序（v1.7 单向约束） | **单向**：`format` 必须在审校 `fix` **之后**执行（`format --input <fix 输出>`，缺省链见 §8C.3 ⑥）。**反向顺序不支持**——`format` 不写 `actions.jsonl`，而审校侧的偏移重算（`offsetsAfter` → `location.work`，§7.0 / §8A.2 / §8A.4）只由 `actions.jsonl` 重放驱动；先 format 再复用旧 `review.json` / `review.effective.json` 会使全部 `location.book` 偏移与 `quoteSelector` 失配（面板标黄错位、覆盖账本失真、「锚点 100%」验收不成立）。若确需「先统一体例再审校」，唯一合法路径是**以 `format` 输出为输入重新运行 `review`**（旧 `review.json` / `review.effective.json` / `actions.jsonl` 全部作废、不得复用），锚点随新 `bookmap.json` 自然重算；**`format` 不提供 `offsets.json` 之类的偏移映射** |
| 需回审校确认（v1.7） | `format` **不自行确认任何条目**：① `F-REF-GBT7714` 遇到含 `llm` 字段（`provenance: llm`）的题录 → 标 `needsReview: true`、**默认 skip**，须回审校面板走两段式确认（`confirmState`）后由审校侧改，`format` 不产出该处改动（修 P1-2：格式页签不出现 `confirmState`，故确认只能回审校面板）；② `F-LITERAL-PAIR`（编辑给的「原→新」对照表，可改任意字面）**命中 K 包区间**（涉政 / 讲话 / 法规 / 时政，即 `basis.pack` 覆盖的字符区间）→ **强制列入 `conflicts.json` 并要求二次确认，且不允许 `--force`**（修 P1-3：不得绕过涉政 / 法规两段式与报告留痕） |
| 面板隔离 | §8A.7「格式调整」页签与审校三按钮互不混写；格式命中只有 apply / skip，无 `severity` / `confirmState`；**审校面板唯一写入口是 `actions.jsonl`，格式页签唯一写入口是 `format/decisions.jsonl`，两者互不读写**（v1.7 修 P1-7） |

### 8C.5 规则目录首批（13 条，封闭集合；补充须改代码并升版本）

| ruleId | 中文名 | 做什么 | 参数 |
| --- | --- | --- | --- |
| `F-QUOTE-CURLY` | 引号统一 | 直引号 " ' → 中文弯引号 “ ” ‘ ’（按语境配对；配不上不入 `plan`） | 目标形态；**`exclude[]` 默认排除英文引文 / 代码 / 网址 / 缩略语内的直引号**（v1.7 修 P1-17） |
| `F-BRACKET-HALF2FULL` | 括号全半角 | 中文语境下 `()` → `（）` / 反向 | 方向 |
| `F-ELLIPSIS` | 省略号统一 | `...` / `…` → `……`（按需求） | 目标形态 |
| `F-DASH` | 破折号统一 | `--` / `—` → `——`（按需求） | 目标形态 |
| `F-PUNCT-WIDTH` | 标点全半角 | 中文句内 `, . ; : ! ?` → `，。；：！？`（**不动**数字小数点 / 英文缩写 / 网址） | 规则集 |
| `F-SPACE-CJK-LATIN` | 中英文空格 | 中文与英文 / 数字之间加空格或去空格 | on / off |
| `F-SPACE-REDUNDANT` | 冗余空白 | 行首行尾空白、句中连续多空格（**不含**段首缩进） | — |
| `F-NUM-THOUSAND` | 千分位 | 四位以上数字加 / 去千分位（年份 / 编号 / 页码 / 文号 / 电话排除） | on / off |
| `F-UNIT-SPACE` | 单位与符号 | 数字与单位间空格；`℃` / `%` / `°` 形态 | — |
| `F-SEQ-STYLE` | 序号层级 | 标题 / 条目序号体系按需求统一（如「1、」→「1.」） | 层级样式表 |
| `F-DATE-FORMAT` | 日期格式 | 如 `2026.12.18` / `2026/12/18` → `2026年12月18日` | 目标格式；**`exclude[]` 默认排除版本号 / 编号 / 文号 / 页码 / 表格日期列**（v1.7 修 P1-17） |
| `F-REF-GBT7714` | 题录著录 | 参考文献题录按 GB/T 7714 标点 / 字段顺序；**题录字段全 `regex` 才自动**；**含 `llm` 字段一律 `needsReview: true`、默认 skip，回审校面板走两段式确认，`format` 不自行确认**（v1.7） | 版次 |
| `F-LITERAL-PAIR` | 字面替换对 | 编辑给「原→新」对照表，逐对预览，块内替换（不跨块）；**命中 K 包区间（涉政 / 讲话 / 法规 / 时政）强制列入 `conflicts.json` ＋ 二次确认，不允许 `--force`**（v1.7） | pairs[] |

> **同源与排除项（v1.7）**：13 条全部复用 `mechanical/rules/*` ＋ `lexicon/*.tsv`（见 §8C.1「规则同源」），`format` 不实现第二套判定；`format --list-rules` 同时打印每条的**默认排除项**与对应审校层实现文件，编辑可在 `params.exclude[]` 追加。

### 8C.6 默认关闭（怎么保证「不改默认，提供需求才改」）

| 机制 | 说明 |
| --- | --- |
| 不在主链 | `review` / `fix` 不调用 format；S0–S9 无 format 步骤；不给 `--request` 时 `format` 只打印用法与空态，**0 处改动、0 文件写入**，退出码 0 |
| 默认 dry-run | 无 `--apply` 只出 `plan.json` 影响清单，任何成稿文件 sha256 与运行前一致 |
| 默认全 skip | 未在 `decisions.jsonl` 写 `apply` 前，任何命中都不应用；`--apply` **不会**自动把未勾选命中全量应用 |
| 规则封闭 | `ruleId` 只能取 13 条目录；params 不接受任意正则 / 脚本；目录外拒绝 |
| 需求留痕 | `request.json` 原样落盘（`requestId / providedBy / at`）；`format/changes.jsonl` 每条带 `requestId` 与 `ruleId`；**`runtime.json.formatRequestId` 仅由 `format` 运行时写入，`review` / `fix` 固定写 `null`（它们不读 `format/`，v1.7 修 P1-8）** |
| 不串审校 | 不改 `review.json` / `review.effective.json` / `actions.jsonl`；不进报告结论、定级、覆盖率、Verdict |
| 可回滚 | `format --rollback <requestId>` = **作废该批输出文件 ＋ `format/changes.jsonl` 标 `revertedAt`**（不涉及原稿，原稿从未被覆盖）；链式批次**只允许逆序回滚**，非逆序拒绝并提示；原稿 sha256 全程不变 |

### 8C.7 验收（追加到 §9.3）

| 指标 | 目标 |
| --- | --- |
| 默认关闭 | 不给 `--request` 运行 `format`：0 处改动、0 文件写入、退出码 0；`review` / `fix` 跑完 `format/` 不存在或为空、`runtime.json.formatRequestId = null`；**报告正文 0 条格式调整，附录最多 1 行** |
| 需求即改（影响清单） | 无 `--apply` 时输出文件 sha256 与运行前一致 100%；`plan.json` 命中 100% 可回定位（`blockId` ＋ 偏移）；按规则分组计数 == 明细条数 100%；实际改动 == 已勾选 ⊆ `plan` 100% |
| 全书覆盖 | `format/coverage.json` 块数 == `bookmap.json` 块数 100%（全书块扫描）；`scope` 域外 0 处改动；未处理区（文本框 / 域代码 / 已有修订区 ＋ **默认排除的引文块 / 古籍原文 / 代码块**）显式列出 100% |
| **版式不变（关键）** | `styles.xml` / `sectPr` / 段落 `pPr` diff = 0；既有 `w:rPr` 0 处被修改（新增 `w:ins / w:del` 包装不改字符格式）；字体 / 字号 / 行距 / 版心 / 分栏 / 页边距 0 处改动；0 次块增删 / 拆并段 / 表格结构变更 |
| 规则同源（v1.7） | 13 个 `ruleId` 100% 能在 `mechanical/rules/*` 找到对应实现；`format/rules.ts` 内独立正则 / 独立判定实现 **0 处**（CI 静态断言）；目标形态与国标冲突项 100% 记入 `format/overrides.json`（含 `deviatesFrom` 与 `reason`） |
| 幂等与回滚 | **以第一次 `--apply` 的输出为 `--input` 重跑同 request：0 命中、0 改动**（`format/run.json` 记录两次的 `input / output` 与 sha256）；`format --rollback <requestId>` 后该批输出作废、`changes.jsonl` 标 `revertedAt` 100%；链式批次非逆序回滚被拒 100%；原稿 sha256 全程不变 |
| 冲突 | 与审校条目同区间（**全 `editorState`**）且结果不一致 → 100% 跳过并列 `format/conflicts.json`；结果一致 → 去重 1 条（只记 `format/changes.jsonl`，带 `dedupOf`）；`dismissed` 同区间默认 skip、须 `--force-dismissed` 才覆盖且留痕；`edited` 同区间 100% 跳过；`needsReview`（含 `llm` 题录）默认 skip 100%；**冲突项 0 条被应用** |
| 白话草案 | `format --draft` 每次 ≤1 次调用、**每需求单累计 ≤10 次**（`formatCalls` 单独记账、不计入 328 / 492，触顶拒绝）；草案 100% 落成 `ruleId` ∈ 目录或进 `unmatched[]`；未确认前 0 改动、0 次 `--apply` |

### 8C.8 调用与工时

- **调用**：规则目录勾选方式 **0 次**；白话需求 `FORMAT_SPEC` **≤1 次 / 次调用、每需求单硬上限 ≤10 次**（v1.7 修 P1-16），记 `runtime.json.formatCalls` 与 `format/run.json`，**不计入基准 328 与硬上限 492**，在 `audit.json` 单独披露（`formatCalls / formatCallLimit`）；触顶拒绝并提示改用规则目录勾选；
- **工时**：**B5F 1.5 人日**（需求单校验 ＋ 需求编译 / 全书扫描 / `plan.json` / `coverage.json` / `conflicts.json` ＋ 勾选与 `--apply` ＋ `--rollback` ＋ 面板页签 ＋ 验收）——**该 1.5 人日以 §8C.1「规则同源复用」为前提**（13 条不重复实现，v1.7 修 P1-12）；**若独立实现 13 条规则，B5F 需 3.0 人日**（引号语境配对、标点全半角排除小数点 / 英文缩写 / 网址、千分位排除年份 / 编号 / 页码 / 文号 / 电话、日期格式识别、序号层级体系均非 0.1 人日量级），人日相应为 28.0。人日 25.0 → **26.5**（见 §9.2）。

---

## 9. 工程结构与排期

### 9.1 仓库结构（在 v1.0 §9.1 上增量；v1.5 补全模块与目录）

```
bookreview/
  src/
    cli.ts                  # doctor | review | serve | fix | export | export-edits | replace | learn | pack | fixture | eval | format（v1.6）
    config/ constants.ts  arms.ts  genre.json  context-budget.ts
    llm/    client.ts  doctor.ts  json-repair.ts  continue.ts  proof.ts  parse-ref.ts  learn.ts
    pack/   verify.ts  load.ts  trust.ts
    doc/    docx.ts  epub.ts  pdf.ts  md.ts  txt.ts  quality.ts
    structure/ bookmap.ts  anchors.ts  ledger.ts  claims.ts    # 台账（含 claimId / kind）、职务声明抽取
    mechanical/  rules/*.ts  lexicon.ts  checkers/*.ts  coverage-mech.ts  refs.ts  etype-map.ts
    mechanical/  kb/ (political.ts  law.ts  norms.ts  era.ts)
    agents/ prompts.ts  prompts/  windows.ts  context.ts  channels/c1..c9.ts
    fuse/   cluster.ts  arbitrate.ts  triage.ts
    report/ render-md.ts  render-html.ts  audit.ts  verdict.ts  roadmap.ts  export.ts  labels.ts
    edit/   docx-track.ts  replace.ts  fidelity.ts  export-from-actions.ts   # 双通道导出（确认 / 人工手改）
    format/ rules.ts  compile.ts  scan.ts  plan.ts  apply.ts  rollback.ts  draft.ts   # 格式调整（§8C，需求驱动，默认关闭；13 条封闭规则；v1.7 复用 mechanical/rules/*，本目录 0 处独立判定实现）
    viewer/ index.html  app.ts  state.ts  render.ts     # 双栏面板（§8A）
    store/  run-dir.ts  checkpoint.ts  actions.ts  effective.ts  feedback.ts   # actions 重放 → review.effective.json
    tools/  build-pack.ts  build-news-pack.ts  diff-mine.ts  mock-dsapi.ts  make-fixtures.ts
  agents/prompts/           # verifier.md  debate.md  completeness.md  proof.md  parse-ref.md  learn.md  format-spec.md（v1.6）
  lexicon/                  # 混淆对表.tsv  异形词.tsv  规范词.tsv  单位表.tsv  社内词库.example.tsv  etype-map.tsv
  state/                    # 运行态 M-K5：whitelist.json  lexicon/社内词库.tsv  cases.jsonl（不入库）
  packs/                    # 本机安装的 .bpkg 与 manifest / trust.json（不入库）
  out/<bookid>/             # 产物（不入库）：review.json（只读快照） actions.jsonl（append-only）
                            #   review.effective.json（有效视图） report.md/html audit.json disagreement.json
                            #   changes.jsonl skipped.jsonl unconfirmed-list.md 修订.docx / 勘误表.xlsx
                            #   format/（v1.6，按需）：request.json rules.json overrides.json（v1.7 覆盖配置） plan.json coverage.json conflicts.json decisions.jsonl changes.jsonl run.json（v1.7 输入输出链与 sha256）
  eval/                     # planted-book/（168 项植入：16 编校 + 60 长尾 + 40 审读 + 24 涉政/法规 + 8 时政 + 20 规范/纪年/地名；expected.json 按组标记）  probes/（20 段无错探针 ≥3 万字）  replay-check.ts  ci-assert.ts
  tests/
```

### 9.2 里程碑（**约 26.5 人日，单人约 5.5 周**；本表为人日唯一事实源）

| 阶段 | 内容 | 人日 | 验收 |
| --- | --- | --- | --- |
| **B0 底座冻结** | fork；锁档去上限（CI 静态断言 `eval/ci-assert.ts`：源码无 `maxCommentsPerReview` / `slice(0, N)` 类截断）；`doctor` 跑通（开发期接 `mock-dsapi`）；五类格式解析 → blocks；`--resume` 续跑检查点 | 1 | mock 端点协议适配用例通过；`runtime.json` 生成（`source: mock`）；`edits` 截断断言 0 命中；续跑批注集合与全量跑一致 100% |
| **B1 结构 + 锚点 + 台账** | BookMap（run 偏移）、NFKC 锚点回定位、覆盖账本、`quality.json`；`structure/claims.ts` 职务声明抽取 | 1.5 | 30 万字 100% 块入账；锚点单测 ≥98%；`claims.json` 字段齐备率 100% |
| **B2 确定性层（代码）** | 规则 / 机械检查器（含自引集中度）、GB/T 7714、配对、指纹、跨章比对；`build-pack`；`build-news-pack`（M-K2N 结构字段 + 审签校验）；K 字面检查器；验签 + 防回滚；**方正 `etype` 对照表（11/13 覆盖）** | 2 | 编校 16 项机制（合成书）召回 ≥95% / **误报 ≤5%（分母 = 合成样书 10 万字）**；`pack verify --strict` 通过，篡改 / 回滚包被拒；M-K2N 校验通过（缺前任 / `position` 为空 / **未双签**拒打包）；`etype` 对照表 ≥11/13 |
| **B2D 数据工程（可并行 / 外包）** | **独立工作包**：M-K3 约 2.8 万件法规（17,261 + 603 + 10,523）官方文本下载 / 规范化 / sha256 / 条款结构化；M-K1 3 万地名 + 年号全量 + **辞书释义基线 ≥3 万词条（Wikidata CC0 + 公开规范表）**；M-K2 讲话 / 文献片段 ≥300 条（官方公开全文整理）。**M-K2 五类名录（姓名 ≥500、职务 ≥300、排序 ≥50 组、全称 ≥2,000、片段 ≥300，合计约 3,150 条，基本需人工查证）不计入本行，移入下方「非开发投入」**（v1.7 修 P1-13）。**数据源、获取方式与许可见 §5 表「来源」列**；每包需指定负责人（发布方 1 人或外包） | 3 | 各包条目数达首版底线；`origins.jsonl` 完整（含许可）；`definition` 标 `non_authoritative`；构建可复现（同一输入 sha256 相同）；**五类名录由非开发投入交付后，`build-pack` 校验五类条目数达首版底线** |
| **B3 LLM 层** | 7 个图书版提示词；4+1+1；9 通道；`PROOF_BOOK`（含 `cite_suspect` / `claim_suspect`）；`PARSE_REF`；续写 / JSON 修复；**S2.5 章级时政检索 + S3.5 窗口裁剪**；**`--arm A/A+ /B`**；重试与补跑记账 | 4.5 | 协议适配用例全过；合成样书全链跑通（机制，不验内容质量）；调用账按实际窗数复算与公式一致，30 万字 / 12 章 / 40 窗账本模拟 = **基准 328**；重试 / 补跑单独记账且 ≤164（硬上限 492 告警生效）；S2.5 章级 top-k ≤16 与 S3.5 窗口 ≤8 生效；单窗输入 ≤19,600 字（裁剪顺序生效） |
| **B4 裁决 + 报告 + 终检** | G0–G4、聚类、**≥3 路阈值 + `disagreement.json`**、矩阵（`rule_k / pending`、定级表、`severityOverride`、全 confirm 口径）、`review.json` → `review.effective.json` → 报告 12 节 + §8B（Verdict / 路线图 / 作者问题清单 / `authorNote` / 编辑语映射）+ §7A + 待核清单 + `dataAsOf` + `audit.json`；**`audit-review` / `audit-fix` 拆分**；`eval/replay-check.ts` | 2 | 报告↔有效视图 100%；未锚定 / 被否决 / 未完成 / 未覆盖全披露；Verdict 硬规则（有未修 BLOCKER → 不得「可进入编校」）100% 通过；路线图覆盖 BLOCKER / CRITICAL 100%；作者问题清单 ≤15 条 100%；`authorNote` 非空率 100%、英文枚举 0 次；`replay-check` 重建 sha256 一致 |
| **B5 改稿 + 反馈 + 工作台** | `fix`（tracked / errata，双通道）、`export-edits`、`replace`、`changes.jsonl` / `skipped.jsonl` / `unconfirmed-list.md`、保真校验（按通道分列）；S8（白名单键 + scope）；`LEARN`（读 `actions.jsonl`）；`diff-mine`；**§8A 双栏面板**（+2 人日：标黄 / 块内直接改 / 三键 + `seen` / 批量预览 / `undo` / 增量重放 / `offsetsAfter`） | 6 | 10 万字样本修订 DOCX 可打开、逐条接受 / 拒绝；误改 0；批量冲突 100% 跳过并列入 `conflicts[]`；双通道与 `seen` / `offsetsAfter` 验收见 §8A.6；`--auto-adopt-a` 100% 先写 `batch_adopt` |
| **B5F 格式调整（v1.6 新增，需求驱动，默认关闭）** | §8C：`format --list-rules`（13 条封闭目录）；`request.json` 校验（ruleId ∈ 目录 / params / scope / `type` 枚举）；**规则同源复用 `mechanical/rules/*` ＋ `lexicon/*.tsv`（v1.7，不另起实现）**；`format/scan.ts` 全书扫描 → `plan.json` / `coverage.json` / `conflicts.json` / `run.json`；`decisions.jsonl` 勾选 → `--apply` 修订痕迹 / 勘误表；`--rollback <requestId>`（作废输出 ＋ `revertedAt`，链式逆序）；`--draft` `FORMAT_SPEC` 白话草案（≤1 次/次、≤10 次/需求单）；面板「格式调整」页签（默认空态） | 1.5（**以规则同源复用为前提**；若独立实现 13 条规则需 **3.0**，v1.7） | 默认关闭：无 `--request` 0 改动、0 文件写入；dry-run 0 文件改动、`plan` 100% 可回定位；实际改动 == 已勾选 ⊆ `plan` 100%；`coverage` 块数 == `bookmap` 块数 100%；版式字段 diff = 0（`styles.xml / sectPr / pPr`、`w:rPr` 0 改动）；**幂等：以第一次 `--apply` 输出为 `--input` 重跑 → 0 命中**；`rollback` 后该批输出作废 ＋ `revertedAt` 100%、非逆序回滚被拒 100%；冲突（含 `dismissed / adopted / edited` 全状态）100% 跳过并列 `conflicts.json`；`needsReview` 默认 skip 100%；**`format/rules.ts` 内独立判定实现 0 处（CI 静态断言）** |
| **B6 评测 + 真书稿试点** | **168 项植入评测书**（16 编校 + **60 长尾** + 40 审读 + 24 涉政/讲话/法规 + 8 时政 + 20 规范/纪年/地名；≈12 万字）+ 20 段无错探针（≥3 万字）；**三臂 A / A+ / B（只在长尾组 60 项上比，配对 + McNemar）**；真书稿盲评。**唯一需要真实三项输入的阶段** | 4.0（含长尾组 60 项 fixtures 与盲评扩样 +1.5）+ 按稿 | 达 §9.3 全指标；三臂：A+ 相对 A 点估计 ≥10pt **且 McNemar 精确 p<0.05**；MAJOR 以上人工准确率 ≥85% |
| **B7 知识包与资讯刷新（发布方）** | 官方法规 / 公开讲话 / 规范表**月更**（1 人日 / 轮）；M-K2N 时政包**日更**（构建机自动，异常处理另计，见非开发投入） | 1 / 轮 | 包验签通过；`origins.jsonl` 完整（含 `enteredBy / reviewedBy`）；超期告警（>7 天 / >14 天 / `asOf` >90 天）生效 |
| **合计** | | **26.5 人日**（B6 按稿工时另计；B2D 3.0 可并行 / 外包，不占关键路径；**M-K2 五类名录人工录入不计入，见下方非开发投入**） | |

> 人日变化（相对 v1.4 的 20.0）：B2 3.0 → 2.0（数据工程移出至 B2D 3.0）；B3 4.0 → 4.5（S2.5 章级 + S3.5 窗口裁剪 + `--arm` + 重试记账）；B4 1.5 → 2.0（全 confirm 口径、`disagreement.json`、§8B、`replay-check`）；B5 5.5 → 6.0（面板契约补全、`seen`、增量重放、`skipped.jsonl`、白名单键）；B6 2.5 → 4.0（长尾组 60 项 fixtures + 盲评扩样）。校验：1 + 1.5 + 2 + 3 + 4.5 + 2 + 6 + 4 + 1 = 25.0。**v1.6：新增 B5F 格式调整 1.5 人日（§8C，需求驱动，默认关闭），25.0 → 26.5；校验：1 + 1.5 + 2 + 3 + 4.5 + 2 + 6 + 1.5 + 4 + 1 = 26.5。v1.7（修 P1-12 / P1-13）：① B5F 1.5 以「规则同源复用」为前提，若独立实现 13 条规则需 3.0 → 合计 28.0；② M-K2 五类名录（约 3,150 条，基本需人工查证）移入非开发投入，若改由 B2D 一并承担则 B2D 3.0 → 5.0 → 合计 28.5；**本表开发人日仍为 26.5**，两种变体按实际承担方择一披露。**

> 关键检查点：B4 完成（**第 14 人日**，累计 1+1.5+2+3+4.5+2）用 **mock 端点 + 合成样书 + 默认体例** 产出第一份端到端报告，先验机制；B5 完成累计 **20.0 人日**，**B5F 完成累计 21.5 人日**，B6 最早自 **第 22 人日** 开始（**若 B2D 3.0 并行 / 外包，则 B5 完成累计 17.0、B5F 累计 18.5，B6 最早第 19 人日**）；真实模型与真实书稿的质量验收留到 B6（§11）。

**非开发投入（不计入上表）**

| 投入方 | 事项 | 量 |
| --- | --- | --- |
| 出版方编辑 | B6 盲评 100 条 | 约 1 人日 |
| 出版方编辑 | 真书稿试点 | 1–2 人日 / 书 |
| 出版方编辑 | 提出格式调整需求单（**按需，默认不启用**） | 0.2–0.5 人日 / 次（勾选规则目录或给一句白话） |
| 出版方 / 发布方（录入 + 复核） | **M-K2 五类名录人工录入与复核（v1.7 修 P1-13）**：姓名 ≥500、职务 ≥300、排序 ≥50 组、全称 ≥2,000、片段 ≥300，合计约 **3,150 条**，需查证官方公开来源并逐条带 `effectiveFrom` 与出处 | **约 20 人日（一次性）**：名录类约 2,850 条以脚本批量采集 + 人工核验（≈2 分钟/条 ≈ 95 小时 ≈ 13.5 人日）；片段 300 条逐字核对原文（≈10 分钟/条 ≈ 50 小时 ≈ 7 人日）；可与 B2D 并行 / 外包，**不占关键路径**。**若改由 B2D 数据工程一并承担（脚本化 + 抽检），B2D 3.0 → 5.0、合计 28.5**，出版方仍需抽检约 2 人日 |
| 出版方编辑（录入 + 审签 A/B 角） | M-K2N 结构化字段**人工录入 + 双人复核 + 审签**（≤40 条/日） | 20–30 分钟 / 天 ≈ **18 人日 / 年**（250 工作日 × 0.5 小时 ÷ 7 小时） |
| 出版方 / 发布方 | 构建机 1 台（联网，只打包） | 一次性 |
| 发布方 | 知识包与资讯刷新（月更，B7 已列） | 1 人日 / 月 |
| 发布方 | **M-K2N 日更异常处理**（构建机自动，失败重跑 / 校验） | **0.5 人日 / 月** |

### 9.3 验收指标（四列口径：阶段 / 输入 / 样本与容错 / 目标）

> 统计口径：样本 n<30 的组只作**冒烟**、不作能力估计；点估计同时给 **Wilson 95% CI**；误报率分母为探针字数（≥3 万字）或实际评审总字数，**必须写明**。**植入样本六组合计 168 项**（16 编校 + 60 长尾 + 40 审读 + 24 涉政/讲话/法规 + 8 时政 + 20 规范/纪年/地名；`make-fixtures.ts` 按组生成并写 `expected.json`；评测书 ≈12 万字）。

| 指标 | 阶段 / 输入 | 样本数 · 允许漏报 | 目标 |
| --- | --- | --- | --- |
| 编校层植入召回 | B2 机制（mock / 合成）→ B6 质量（真书稿） | **固定 16 项，允许漏 0**；**不再扩样**（删除 floor(5%×n) 口径，总数固定 168） | **16/16 = 100%**（门槛 ≥95%，因固定 16 项且允许漏 0，实际即 100%，v1.7 修 P2-4 去冗余） |
| 编校层误报 | B2（合成 10 万字）/ B6（真书稿 + 20 段无错探针 ≥3 万字） | **B2 分母 = 合成样书 10 万字**；B6 分母 = 探针 ≥3 万字或实际评审总字数 | ≤5%（白名单后 ≤2%） |
| 审读层 BLOCKER+CRITICAL 召回 | B6 / 真书稿（植入 40 项） | 40 项；报点估计 + Wilson 95% CI；**门槛 = 点估计 ≥85% 且 CI 下限 ≥70%（n=40 时等价于 ≥34/40）** | 点估计 ≥85%，CI 下限 ≥70%（34/40 = 85.0%，CI [70.9%, 92.9%] 即过；33/40 = 82.5% 两点估计与 CI 下限 68.1% 均不过；若需 CI 下限 ≥75%，样本须扩至 80 项 / 68 即可过，B6 另 +1 人日） |
| 审读层全类别召回 / 误报 | B6 / 真书稿 | 样本 = 审读 40 项（**只用于本行与上一行，不再用于三臂**）/ ≥3 万字 | ≥70% / ≤2 条每万字（MAJOR 以上 ≤0.5 条每万字） |
| **`PROOF_BOOK` 增量（三臂，v1.5 配对口径）** | B6 / 三臂 **A（L1+K）/ A+（A + `PROOF_BOOK`，不开 L2）/ B（全量）**；`--arm` 写入 `runtime.json` | **独立长尾组 60 项**（`typo / collocation / punct_ctx / concept`），只比 **A vs A+**（单因素） | A+ 相对 A **点估计提升 ≥10pt（即 ≥6 项）且 McNemar 精确 p<0.05**（b=6, c=0 → p=0.031）；MAJOR 以上误报 ≤0.5 条每万字（分母 ≥3 万字）；**若 A+ 提升不足**：按 §10 风险表不启用 `PROOF_BOOK`（不改 `--precision`、不改红线）。**计数口径（v1.7）**：三臂在**候选层**计（`candidates[]` 是否覆盖植入项、回定位是否成功），**不依赖编辑确认**——长尾候选归 B 类后仍须逐条确认才能执行（§7.1 / §8），三臂比较与确认口径互不影响 |
| 涉政 / 讲话 / 法规（K 命中） | B6 / 真书稿 + K 包 | 植入 24 项；允许漏 1（23/24 = 95.8%） | ≥95%；逐字类误报 ≤2% |
| 最新时政（M-K2N，P1 / P2 命中） | B6 / 真书稿 + M-K2N | 植入 8 项；允许漏 0（**仅冒烟，不作能力估计**） | 8/8；误报 ≤2%；`dataAsOf` / `asOf` 披露 100%；>7 天告警、>14 天强制待核、`asOf` >90 天告警生效；任职链不可算 / 引述过滤命中 0 条误入 `rule_k`；**被引述过滤误降为 risk 的植入条数 = 0**；**未审签包产出 `rule_k` = 0 条** |
| 规范词 / 纪年 / 地名（M-K1 覆盖项） | B6 / 真书稿 + M-K1 | 植入 ≥20 项；允许漏 1 | 召回 ≥85%、误报 ≤5% |
| 辞书类（基线 + 待核） | B6 / 真书稿 | 全部辞书类条目；不设召回门槛 | 基线命中条目 100% 标「非权威释义，待核辞书」且**不进 error / BLOCKER**；未覆盖条目 100% 进待核清单且不进结论 |
| K 未覆盖 | B6 / 真书稿 | 全部未命中条目 | 100% 进待核清单且不进结论 |
| 依据完整率 | B2 / B6 | 全部 K 类条目 | 100% 带 `packId + packVersion + entryId + refText` + 原文位置；`effectiveFrom` 按包校验（M-K2/K2N/K3 非空、M-K1/K4 为 `null` + `packBuiltAt`） |
| 两段式（全 confirm 口径） | B4 机制 → B6 质量 | 全部 `actionPolicy=confirm` 条目（B 类含 `rule_k`、非 `rule_k` 与 **`PROOF_BOOK` 长尾候选**） | 未确认 100% 保持 suspected：不升 error、不进结论、不被 `fix` 系统替换执行；**含 `llm` 字段题录未确认 0 条被 `fix` 执行**；**`actionPolicy` 缺失 0 条（每条必取 `auto / confirm / advice / risk` 之一，v1.7）**；未确认长尾候选 100% 计入 §12 附录「未确认候选（长尾）N 条」 |
| 确认后定级 | B4 机制 / B5 合成 | 全部已确认 B 类 | `severity` 与 §7.1 定级表一致 100%（M-K1 默认 MAJOR，`era_mismatch` / `place_admin_error` 才 BLOCKER；**长尾候选默认 MINOR、影响语义且命中词表者 MAJOR、0 条 BLOCKER / CRITICAL**）；`severityOverride`（±1 级）生效 100%、越两级被拒 100%、`hint` 行调级被拒 100%、**长尾候选升 BLOCKER / CRITICAL 被拒 100%**；**初始 `hint` 禁用词合理引用行 0 次出现「修改」按钮，两动作（确认无误 / 改为需修改）验收见 §8A.6（v1.7）** |
| `fix` 未确认跳过 | B5 / 合成 | 全部未确认 B 类（含长尾候选） | 默认逐条跳过 100%：写 `skipped.jsonl` + `unconfirmed-list.md` 覆盖 100%；**`changes.jsonl` 0 条 skipped、保真统计不含 skipped**；`--require-all-confirmed` 整体拒绝 100% |
| 人工手改通道 | B5 / 合成 | 全量手改条目 | 手改导出 100% 记 `source: human / channel: human`；`rule_k` **与长尾候选**手改后统计仍 `pending`、`confirmState` 不变；C 类手改可导出 100%；`fix` 不带 `--include-human-edits` 时 0 条 `edited` 被写入；**块内编辑 100%、结构级改动被拒 100%** |
| 有效视图（两层文件，独立复核） | B4 / B5 | 全量 `review.json` + `actions.jsonl` | **`eval/replay-check.ts`（独立第二实现）**重放比对逐字段一致 100% 且重建 sha256 相同；`review.json` 只读（sha256 不变）；`serve` / 报告重渲染 / `fix` / `audit-fix` 只读有效视图；增量 == 全量重放 100%；截断 / 损坏可恢复并告警 |
| **`audit-review`（评审后终检，v1.5 拆）** | B4 / B6 | 全量产物 | 报告↔有效视图 100%；进报告条目锚点 100%；`verdict` 硬规则 100% 通过（存在未修 BLOCKER 时不得「可进入编校」）；未锚定 / 被否决 / 未完成 / 未覆盖 / 待核 / **未确认候选（长尾）** 全披露；**`actionPolicy` 缺失 0 条** |
| **`audit-fix`（改稿后终检，v1.5 拆）** | B5 / B6 | 全量改动 | B 类确认态与定级表一致 100%；`severityOverride` 合法 100%；`skipped.jsonl` 与 `unconfirmed-list.md` 一致 100%；保真校验通过 100% |
| **报告 §8B（PRD 追溯，v1.5）** | B4 / B6 | 全量报告 | **§1–§12 共 12 节齐全 100%**（§0 Verdict 前置段、§7A 为 §7 加挂子节，不另计节数，v1.7 修 P2-1）；**Verdict** 四档 + 置信 + 3 条带 `commentId` 依据 100%；**Verdict「未修」口径（v1.7 修 P1-14）**：`adopted / dismissed / edited` 视为已处理（`edited` 标「人工改（未确认）」）、`open / stale` 视为未处理；「手改完所有 BLOCKER 后仍判需重构」0 次；**修改路线图** A/B/C 三桶、BLOCKER+CRITICAL 覆盖 100%、S/M/L 标注 100%；**作者问题清单 ≤15 条** 100% 且逐条可追溯；**`authorNote`** MINOR 及以上非空率 100%；**编辑语映射**（报告/作者版中英文枚举出现 0 次）；**`disagreement.json`** 存在且每条降级记录可追溯 100% |
| 改稿保真 | B5（合成）/ B6（真稿） | `changes.jsonl` 全量（按通道分列） | A 类误改 0；修订痕迹 == `changes.jsonl` 100%；`confirm/auto` 与 `human` 分列核算无误 100%；未处理区显式列出 |
| 批量替换 / 批量修改 | B5 / 合成 | 全量批量项 | 冲突 100% 跳过并列入 `conflicts[]`；预览与结果 100% 一致；**冲突项 0 条被应用**；批量清单 0 条 B / C / `rule_k` / risk；`--auto-adopt-a` 100% 先写 `batch_adopt` |
| 双栏工作台（§8A） | B5 / 合成样书 | 全量条目 | 标黄对齐 100%；修改 / 撤销 / 回放 / `seen` 100%；手改重定位 ≥98% 且 `location.work` 一致 100%；原稿 sha256 不变；断网可用；其余见 §8A.6 |
| **格式调整（§8C，v1.6 新增；v1.7 补同源 / 输入输出链 / 单向约束 / 冲突全状态）** | B5F / 合成样书（B6 真稿抽验） | 需求单 `request.json` / 全书块 | 默认关闭：无 `--request` 0 改动、0 文件写入；`review` / `fix` 跑完 `format/` 不存在或为空、`runtime.json.formatRequestId = null`；**报告正文 0 条、附录最多 1 行**；dry-run 0 文件改动；`plan` 100% 可回定位；实际改动 == 已勾选 ⊆ `plan` 100%；`coverage` 块数 == `bookmap` 块数 100%、域外 0 改动、未处理区（**含默认排除的引文块 / 古籍原文 / 代码块**）100% 列出；**版式字段 diff = 0**（`styles.xml / sectPr / pPr`、`w:rPr` 0 改动）；0 次结构变更；**规则同源：13 个 `ruleId` 100% 可在 `mechanical/rules/*` 找到实现、`format/rules.ts` 独立判定实现 0 处（CI 断言）、偏离国标项 100% 记入 `overrides.json`**；**幂等：以第一次 `--apply` 输出为 `--input` 重跑 → 0 命中、0 改动（`run.json` 记两次输入输出与 sha256）**；**回滚：该批输出作废 ＋ `changes.jsonl` 标 `revertedAt` 100%、链式非逆序回滚被拒 100%**；**冲突：与审校条目同区间（全 `editorState`）不一致 100% 跳过并列 `conflicts.json`；一致 → 去重 1 条（只记 `format/changes.jsonl` 带 `dedupOf`）；`dismissed` 默认 skip、须 `--force-dismissed` 且留痕；`edited` 100% 跳过；`needsReview`（含 `llm` 题录、K 包区间字面替换）默认 skip 100%；冲突项 0 条被应用**；**单向约束：先 format 后复用旧 `review.json` / `review.effective.json` 的运行 0 次（必须重跑 `review`）**；`FORMAT_SPEC` ≤1 次/次、**≤10 次/需求单**且不计入 328 / 492、触顶拒绝 |
| 锚点 / 覆盖 / 对齐 | B2 / B4 | 全量块与条目 | 进报告条目锚点 100%；**块 `coveredBy ≥4` ≥99%，其余 100% 列入首页「未充分评审区块」并计入 `audit.json`**（补跑最多 1 轮 / 窗）；**机械层覆盖：100% 块扫描，`coverage-mechanical.json` 块数 == `bookmap.json` 块数**；报告↔有效视图 100% |
| CI 静态断言 & 续跑一致性 | B0 / B3 | 源码 + 全量跑 | 源码 0 处 `maxCommentsPerReview` / `slice(0, N)` 截断；无成本上限；`--resume` 产物批注集合（按 `commentId`）与全量跑一致 100%；日志记 `skipped N / ran M` |
| 离线 | B5 / B6 | 断网环境 | 跑完 S0–S9；编辑机 0 外联、0 遥测（面板无 CDN / 无埋点） |
| 替代降级披露 | B4 / B6 | 全量报告 | 首页与附录必须展示：待核清单条数、任职链缺口 N、职务声明未抽取 N、**M-K2 五类覆盖缺口与待核占比**、`etype` 覆盖 11/13 与 2 项待补、辞书基线覆盖条数与待核条数、K 包版本与日期、`asOf` / `dataAsOf` / 晚于基准日条目数、调用重试与补跑次数、上下文裁剪记录 |

---

## 10. 风险与对策（替代版特有）

| 风险 | 影响 | 对策 |
| --- | --- | --- |
| 本地模型能力弱 / 上下文 <32k / 不支持 JSON 模式 | 审读质量下降、解析失败 | `doctor` 实测写 `runtime.json` 并自动选配方；**按 §3 单窗输入预算表裁剪：时政 top-k 8→3（单条 ≤200 字）→ 他章 top5 5→3 → 窗口 8,000→4,000 字**；上下文 <32k 时时政 top-k **强制 ≤3 条**；围栏抽 JSON + 重试 2 次；输出上限走续写拼接 |
| 长尾错字误报上升 | 编辑不信任 | `PROOF_BOOK` 只出 `suspected`，不自动改；白名单 + 专名 / 引文过滤；4 路与辩论只处理语义项；**三臂门槛（长尾组 60 项上 A+ 相对 A 点估计提升 <10pt 或 McNemar p≥0.05，或 MAJOR 以上误报破线）不过就不启用**；`--precision accurate` 为默认 |
| **长尾候选归 B 类后确认量上升（v1.7）** | 编辑逐条确认负担变重，可能整批 dismiss | 长尾候选确认后上限只到 MAJOR（不得 BLOCKER / CRITICAL），降低单条决策成本；`dismiss` 白名单键按 `PROOF_BOOK:<type>` + `wrong→right` + 上下文指纹，本 bookid 立即生效、跨书需人审，越用越少；面板按 `type` 分组并给「同类一起看」视图；**未确认的长尾候选不影响 Verdict**（只计 `triage=error` 未修条目，§8B.2），不会因候选多而拖住出版流程；附录「未确认候选（长尾）N 条」供编辑判断是否一次性清掉 |
| 配套：三臂样本/检验不显著 | 结论不可用 | 长尾组独立 60 项（不与审读组复用）；**配对 + McNemar 精确检验**（≥6 项差异即 10pt、p<0.05）；**不做「40 项里比 10pt」的旧口径**；若仍不显著 → 明确写「n 不足、不作显著性推断」并只结论「不劣于 A」 |
| 时政结构化字段录错 / 录入工量失控 | 谓词基于错数据 | **人工录入 + 双人复核（A/B 角）**；≤40 条 / 日上限（超限顺延并报错）；`origins.jsonl` 记 `enteredBy / reviewedBy`；未双签不打 `signedOff` → 只读不裁决；工量已按 18 人日/年重估（§9.2 非开发投入） |
| 涉政 / 讲话 K 包覆盖不够 | 漏报或待核过多 | 只报不改；未命中进待核清单；报告首页披露缺口；必要时采购镜像或请社内提供规范，换包即生效 |
| 本地模型不知道最新时政 / 参数记忆过时 | 用旧口径漏报或误报 | 不靠记忆：M-K2N 日更 + S2.5 章级（≤16 条/章）+ S3.5 窗口裁剪（≤8 条）；报告标 `dataAsOf` 与 `asOf`；>7 天告警、>14 天强制待核、`asOf` >90 天告警；LLM 只定位不终判 |
| 时政包内容错 / 来源不权威 | 给出错误建议 | 仅官方公开源 + 值班编辑**人工录入 + 双人复核**签字；未审签包只读不裁决；`origins.jsonl` 存链接 / 日期 / `enteredBy / reviewedBy`；程序按条目原文比对；社内规范优先 |
| 辞书无授权 | 释义类无法下结论 | **免费自建释义基线（M-K1 `definition`，Wikidata CC0 + 公开规范表）**：命中只出 `suspected / MINOR` 并强制「非权威释义，待核辞书」；基线与授权都未覆盖的明示「待核辞书」，不进结论；以覆盖条数与待核条数作为采购决策依据 |
| LLM 幻觉编造引文 / 条款 | 错误结论 | 六条红线；`quote` 程序回定位，失败即丢；`cite_suspect` 必须 K 包逐字命中；无 `basis` 不出结论 |
| 改稿破坏原稿 | 数据损失 | 不覆盖原稿；XML 级 run 切分；保真校验不过不出成品；`changes.jsonl` 可回滚 |
| 吞吐慢 | 周期长 | 并发 1–8（只影响墙钟）；检查点续跑；按章落盘 |
| 评测未达线 | 交付风险 | 先交「未达项 + 修补清单」；不达线不进入真书稿试点 |
| 新闻片段版权 / 合规（M-K2N、公开讲话） | 侵权或站点禁止抓取 | 只采官方站点允许转载内容；片段 ≤400 字（可配）且本地留存、不外传；尊重 `robots`；正式使用前法务审阅一次 |
| 运行环境依赖（Windows / WPS） | 保真校验或修订痕迹不兼容 | Bun 在 Windows 打包分发做一次冒烟；B6 前做一次 WPS 打开 `w:ins / w:del` 兼容测试；LibreOffice headless 为默认校验，WPS / Word 打开校验可选 |
| 发布方单点（私钥 / 构建机 / 审签人） | 人员请假或机器故障即停更 | 审签人 A/B 角互备；构建机配置离线备份；私钥分片保管；停更 7 天告警、14 天转待核（已有兜底） |
| 编辑手改致锚点漂移 / 误删 | 后续条目定位失败或文本损坏 | 只改工作副本；编辑后按 `quoteSelector` 重算偏移；失效置 `stale` 显式列出；单条 / 批量撤销；导出前保真校验（§8A.2） |
| 批量修改误应用 | 大量误改 | 批量清单仅 A 类；先预览 diff；冲突跳过并列出；整批 `batchId` 可一键撤销；`rule_k / B / C` 不入清单 |
| 手改导出与确认混淆 | 未确认的 `rule_k` 借手改导出绕过两段式，或 C 类手改导不出去 | 确认通道 / 人工手改通道分开导出（§8 / §8A.4）；手改 `channel: human`、不改 `confirmState`、不计规则采纳；`fix` 默认不导 `edited`，需 `--include-human-edits`；`changes.jsonl` 可按 `batchId` 撤销 |
| 有效视图与快照漂移 | 报告 / 面板 / 导出读到不同状态 | `review.json` 只读快照，`review.effective.json` 唯一派生视图（`store/effective.ts` 重放）；`serve` / 报告重渲染 / `fix` / 终检只读它；终检校验一致性；`review.json` 校验 sha256 不变（§9.3） |
| 把「格式调整」当「排版」/ 需求单范围过大（v1.6） | 改乱版式，或误改正文 / 误改引文原貌 | §8C 只做字符级体例（13 条封闭规则）；`scope` 限定；默认 dry-run 影响清单；勾选后才应用；版式字段 diff = 0、结构 0 变更、跳过区列清单；**不改图片 / 公式 / 表格内数字语义**；**引文块 / 古籍原文 / 代码块默认排除**（须 `--include-quotes`）并 100% 列入 `unprocessed`（v1.7 修 P1-4）；回滚 = 作废该批输出 ＋ `revertedAt`（v1.7 修 P1-5） |
| 格式调整与审校改稿相互覆盖（v1.6；v1.7 扩全状态） | 同一区间两套改动打架，或 format 推翻编辑已下的判断 | 两者不自动串联（`review` / `fix` 不读 `format/`）；**冲突检测扩到同规则族 / 区间重叠的全部审校条目（不限 `editorState`）**：不一致 → 跳过并列 `format/conflicts.json`；一致 → 去重只记 `format/changes.jsonl`（带 `dedupOf`）；**`dismissed` 同区间默认 skip**（须 `--force-dismissed <reason>` 且留痕）、**`edited` 一律跳过**；**`needsReview`（含 `llm` 题录、K 包区间字面替换）默认 skip、后者不允许 `--force`**；格式调整不改 `review.json` / `review.effective.json` |
| **先 `format` 后审校导致锚点全失效（v1.7 修 P0-4）** | 面板标黄错位、覆盖账本失真、「进报告条目锚点 100%」「标黄对齐 100%」验收不成立 | **单向约束**：`format` 必须在审校 `fix` **之后**执行（`--input <fix 输出>`）；反向顺序不支持（`format` 不写 `actions.jsonl`，而审校偏移重算只由 `actions.jsonl` 重放驱动）；确需「先统一体例再审校」时，**唯一合法路径是以 `format` 输出为输入重新运行 `review`**，旧 `review.json` / `review.effective.json` / `actions.jsonl` 全部作废；`format` 不提供 `offsets.json`；§9.3 增「先 format 后复用旧有效视图的运行 0 次」验收 |
| **格式规则另起一套实现 / 工时低估（v1.7 修 P0-2 / P1-12）** | 同一处字符「审校要 A、format 要 B」；B5F 1.5 人日不够 | **规则同源**：13 条全部复用 `mechanical/rules/*` ＋ `lexicon/*.tsv`，`format` 只做外壳；目标形态与国标冲突走 `format/overrides.json`（记 `deviatesFrom` 与 `reason`），**不允许第二套规则实现**；CI 静态断言 `format/rules.ts` 内独立判定实现 0 处；**B5F 1.5 人日以同源复用为前提，独立实现需 3.0（合计 28.0）** |
| **白话需求草案被反复调用（v1.7 修 P1-16）** | `FORMAT_SPEC` 不计入 328 / 492，等于无总量约束 | **每需求单硬上限 ≤10 次**（单次调用仍 ≤1 次），记 `runtime.json.formatCalls` 与 `format/run.json`，在 `audit.json` 披露 `formatCalls / formatCallLimit`；触顶拒绝并提示改用规则目录勾选（0 次调用） |

---

## 11. 输入分层：开工零外部输入，三样只在试点 / 验收需要

**结论**：`本地 dsapi 端点 / 测试书稿 / 书稿类型与社内规范` **不是开工前置**，B0–B5F（含格式调整 B5F）全部用替代输入自给；它们只在 **B6 评测、真书稿试点与最终验收** 时才需要。开工不等人、不阻塞。

### 11.1 两段式输入

| 输入 | B0–B5F 开发期（自给，现在就有） | B6 试点 / 最终验收（真实，届时再给） | 切换方式 |
| --- | --- | --- | --- |
| 本地 dsapi | `tools/mock-dsapi.ts` 假端点：同协议 `/v1/models` + `/v1/chat/completions`，按任务标记返回 `eval/fixtures/` 预置 JSON；可模拟 400（无 JSON 模式）、输出截断、慢吞吐 | 真实 `baseUrl`、模型名、api key（占位可）、同机或内网、GPU / 并发 | 只改 `--base-url --model` 或 `~/.bookreview/config.json`；`doctor` 重跑写 `runtime.json`（`source: live`），代码零改动 |
| 测试书稿 | 自造合成样书（约 10 万字，含章 / 节 / 表 / 图题 / 脚注 / 参考文献）+ 植入 **168 项**错误的评测书（16 编校 + **60 长尾** + 40 审读 + 24 涉政/讲话/法规 + 8 时政 + 20 规范/纪年/地名；≈12 万字；`make-fixtures.ts` 生成，`expected.json` 按组标记）+ 20 段无错探针 | 一本真实书稿（先 1 章或 10 万字内整本；docx / epub / pdf / md / txt；扫描件请说明） | 直接喂路径，解析层不关心文件来源 |
| 书稿类型 / 社内规范 | 默认 **学术专著 + 国标体例**（GB/T 15834 / 15835 / 3100–3102 / 7714）；词表用公开规范表 | 真实类型 + 社内体例 / 术语表 / 词表 / 初终稿（有则导入） | 放进 `lexicon/` 与 `config/genre.json`，重跑即生效 |

**mock 端点边界**：只是测试用具，不进编辑机交付；它验证的是协议适配（JSON 模式降级、围栏抽取、续写拼接、重试与降级路径）。**内容质量类指标（审读召回报、误报率、`PROOF_BOOK` 增量（A vs A+ 长尾组 60 项）、人工准确率）不能用 mock 测**，只在 B6 用真模型 + 真书稿实测；确定性指标（编校 16 项、长尾组 fixtures 合法性（是否确为长尾 / 是否真错）、改稿保真、锚点 / 覆盖 / 对齐、离线、双通道、有效视图、`seen` / `offsetsAfter`）在开发期就能全部验完。

### 11.2 为什么可以不等

- 解析 → 锚点 → 确定性层 → 裁决 → 报告拼装 → 改稿保真，全是对本地文件与规则的确定性逻辑，与真实模型 / 真实书稿无关；
- 需要模型的阶段（S2 / S4 / S6 / `PROOF_BOOK` / `PARSE_REF` / `LEARN`）只需一个**协议一致的端点**即可验证工程链路；
- 真实模型唯一影响的是「内容质量」，而它本来就只能在 B6 用真书稿 + 真模型验收（MAJOR 以上人工准确率 ≥85%）。

> 一句话：**开发期验「机制正确」，试点期验「内容质量」**。两者解耦，B0 今天就能开工。

### 11.3 B6 前需要你给的（非阻塞，按时间线）

| 时间点 | 需要 | 说明 / 默认 |
| --- | --- | --- |
| **B6 前**（约**第 22 人日**起；**若 B2D 并行 / 外包则为第 19 人日**，因 **B0–B5F 于第 21.5 / 18.5 人日结束**，与 §9.2 一致，v1.7 修 P1-9） | 真实 dsapi 三项 | `baseUrl`、模型名、api key（占位可）、同机或内网、GPU / 并发 |
| **B6 前** | 真实测试书稿 | 1 章或 10 万字内整本；docx / epub / pdf / md / txt；扫描件请说明 |
| **B6 前** | 书稿类型 + 社内规范 | 学术专著 / 教材 / 编著文集 / 大众非虚构（默认学术专著）；社内体例、术语表、词表、初终稿（有则导入，无则冷启动） |
| **B6 前必备** | 时政运维三件：构建机 1 台（联网，只打包）/ 录入 + 审签 A/B 角 / 首次 M-K2N 包 | 每日 08:30 自动打包 + **人工录入 / 复核结构化字段（≤40 条 / 日，20–30 分钟）** + 双签；**未审签的包只读不裁决**；>14 天无更新涉政全部转待核（§5.2） |
| 已确认 | 替代版降级 | ✅ 2026-12-17：接受「涉政 / 辞书走 LLM 定位 + 最小基线 + 待核清单」，采购仅作可选增强；**v1.5 起辞书保留免费自建释义基线（低置信、强制待核）**；若不要基线需二次确认 |
| 可后置（默认可用） | 改稿默认形态 | `tracked`（默认，推荐）还是先 `errata`；是否允许用初终稿 diff 挖混淆对（仅本机 / 社内） |
| 可后置（默认可用） | `--as-of` 默认基准 | 默认「评审日」；重印 / 轮转稿件可切「交稿日 / 付印日」（须确认；`asOf` 距今 >90 天报告首页告警） |
| 可后置（默认可用） | `--precision` | 默认 `accurate`（查准）；`recall`（查全）提高 `PROOF_BOOK` 召回但误报上升，仅建议在编辑明确要「先看全」时开 |
| 可后置（默认不使用） | 格式调整需求单（v1.6；v1.7 补约束） | 默认关闭：不给需求单时 0 处格式改动；要统一体例时编辑给 `format/request.json`（`format --list-rules` 勾选 13 条，或一句白话走 `--draft` 草案确认，**每需求单 ≤10 次**）。**必须在审校 `fix` 之后执行（单向）**；引文块 / 古籍原文 / 代码块默认排除；含 `llm` 字段题录与命中 K 包区间的字面替换默认 skip（回审校面板确认） |

---

## 12. 与既有文档的关系

| 既有文档 | 本方案如何取用 |
| --- | --- |
| `bookreview智能体_整合方案_v1.0.md` | **沿用并修订**（不再写「全量沿用」）：契约**修订见 §7.0**；流水线**见 §6（S0–S9；每窗 6 → 7 次；终检 3 次 → 0 次程序终检 + `audit-review / audit-fix` 两处）**；报告 12 节**沿用 v1.0 §8 骨架**，补 §7A 加挂与 §8B（§0 Verdict / §10 作者问题清单 / §11 修改路线图 / §12 附录）；离线 dsapi 约束沿用；验收基线**改为 §9.3 四列口径 + 168 项 + Wilson CI + 配对 McNemar** |
| `bookreview智能体_整合方案_v1.1.md` | 保留三块必做与 L6 / `.bpkg` / 检查器设计；**将「借优先」改为「LLM + 最小自建优先，借可选」**；辞书以 v1.5 的**自建释义基线**兜底（`definition`，低置信） |
| `方正功能_大模型替代评估_v1.0.md` | 23 项评估结论直接采用；替代比例（15% / 35–40% / 45–50%）与六条红线原样继承；新增调用点全部落入本方案 P3 / S4 |
| `bookreview建设方案_v1.2_审查报告.md` | v1.3 已逐条落 P0 七条 / P1 十一条 / P2 十条 |
| `bookreview建设方案_v1.3_审查报告.md` | v1.4 已逐条落 §7 八步清单：P0-N1（双通道）、P1-N1–N7、遗留 1–2、P2 七条 |
| `bookreview建设方案_v1.4_审查报告.md` | **v1.5 逐条落 §6 十步清单**（v1.7 修 P1-11 措辞）：4 条 P0（P0-1 面板契约 / P0-2 confirmState 扩全 / P0-3 长尾组 60 + 配对口径 / P0-4 PRD 追溯）、10 组 P1（时政链路 / 契约与定级 / 面板与落盘 / 执行与导出 / 预算与排期 / 覆盖与验收 / 知识基线 / 外部对齐 / 上下文预算 / 文档一致性）、10 条 P2、2 条遗留 |
| `bookreview建设方案_v1.6_审查报告.md` | **v1.7 逐条落 §7 十二步清单**：4 条 P0（P0-1 `PROOF_BOOK` 长尾候选归 B 类 / P0-2 格式规则与审校层同源 / P0-3 幂等验收的输入输出链 / P0-4 「先 format 后 fix」改单向约束）、7 组 17 子项 P1（冲突口径 4 / 回滚与链式 apply 2 / 面板与写入口 2 / 文档一致性 3 / 预算与工时 2 / Verdict 与状态机 2 / 其他 2）、7 条 P2 |
| 用户 2026-12-18 需求（整本书自动统一格式；加格式调整板块，不设为默认修改，提供需求才改） | **v1.6 新增 §8C 格式调整**（`format` 独立支线）：13 条封闭规则、需求单 `format/request.json`、dry-run 影响清单、`--apply` 修订痕迹 / 勘误表、`--rollback`；§8A.7 面板页签（默认空态）；人日 26.5（+B5F 1.5）；`review` / `fix` 不调用、不读 `format/` |
| Notion「Deep Review」目录 10 / 11 / 12 页 | 与本地三份文档同源；本方案为第 13 篇（已同步至 Notion 13 号页） |
| Notion 06 出版社编辑 PRD | 19 条 P0 + 4 条 P1 已逐条接回（§8B / §7.2 硬规则 / §9.3 / §4）；**R0-05 已随 v1.5 同步改为每窗 7 次**（避免两套基线） |

> **Notion 同步约定（v1.5）**：写入 Notion 的 Markdown 表格**单元格内不使用裸 `+`**（Notion 会渲染成列表点 `•`），一律改写为「及 / 与 / ＋（全角）」，推送后回读抽查。

---

## 13. 版本记录

| 版本 | 日期 | 变更 |
| --- | --- | --- |
| v1.0 | 2026-12-17 | 首版：LLM + 最小自建优先、采购可选；约 18–20 人日；311 次调用/30 万字 |
| **v1.1** | 2026-12-17 | ① 路线确认：接受「涉政 / 辞书 = LLM 定位 + 最小基线 + 待核清单」；② 新增 **M-K2N 时政增量包**与 S0.5 最新时政检索注入（日更 / 周更 + 值班编辑人审签字），LLM 按最新时政定位 / 判断，程序按条目逐字裁决；③ 新增裁决矩阵 3 行、红线 1 条、验收 1 组（8 项时政过时表述）；④ 工期 19–21 人日（+1 人日）；调用量仍约 311 次（注入上下文，不增调用） |
| **v1.2** | 2026-12-17 | 输入分层（§11 重写）：**开工零外部输入**——dsapi 三项 / 测试书稿 / 书稿类型与社内规范改为「B6 试点与最终验收前提供」的非阻塞项；开发期用 `mock-dsapi` 假端点 + 自造合成样书 + 默认「学术专著 + 国标体例」替代；B0 验收改 `source: mock`，B6 标为唯一需要真实三项的阶段；工期不变 |
| **v1.3** | 2026-12-17 | ① **落审查报告 §5 九步补丁**：S0.5 → **S2.5**（§5.1 / §6 / §9.2）；新增 **§7.0 契约修订**（`origin: rule_k`、`basis.pack`、`asOf / dataAsOf / staleAtReview`、`confirmState`）；K 命中改**两段式**（`rule_k / pending` → 编辑确认 → error，同步红线 2、矩阵、S9、B 类）；M-K2N 增 `appointments / formulations` 与谓词 **P1 / P2**（`exactText` 只作依据）；人日表唯一事实源 **20.0**（B5 5.5 = 原 3.5 + §8A 2）；§3 增**调用清单表**（**328 次**，不含 `PARSE_REF`，含为 ≤338）；§9.3 增**阶段 / 输入 / 样本容错**三列；P1 十一条（题录 `provenance`、两段式状态机、时政运维 B6 前必备、优先级与 M-K5 分层、签名与防回滚、**三臂 A / A+ / B**、`as-of` 过滤、mock 口径、非开发投入表、风险 +5 行、S3 K 字面边界）；P2 十条清理。② 新增 **§8A 双栏编辑工作台**（左原稿标黄可直接改 / 右原因·建议 + 修改 / 不修改 / 批量修改；`actions.jsonl` 回放与撤销；批量仅 A 类）。③ §12 同步口径、§13 版本记录 |
| **v1.4** | 2026-12-17 | **落《v1.3 复审报告》§7 八步清单**：① **P0-N1 双通道**——确认通道（`adopt / batch_adopt`，系统替换）与人工手改通道（`edit → edited`，`fix --from-actions --include-human-edits` / `export-edits`，不改 `confirmState`、不计规则采纳、不进白名单）；同步 §2 红线 4、§6 S9、§7.1、§8（新增两通道表）、§8A.3–8A.6；② P1-N1：`fix` 默认**逐条跳过**未确认 B / `rule_k`（`skipped: unconfirmed` + `unconfirmed-list.md`），仅 `--require-all-confirmed` 整体拒绝；③ P1-N5：**两层文件**——`review.json` 只读快照 / `review.effective.json` 有效视图（`store/effective.ts` 重放），`serve` / 报告重渲染 / `fix` / 终检只读有效视图；④ P1-N4：**确认后定级表**（5 行）+ `severityOverride`（±1 级）；⑤ P1-N2/N3/N7：优先级补 **M-K3**（`M-K2N > M-K2 > M-K3 > M-K1 > M-K4`）、`CITE_PROBE` 并入 `PROOF_BOOK`（不单独调用、不计次数）、P1 任职链可算前提（不可算不入 `rule_k`、计「任职链缺口 N」）+ P2 引述过滤（±20 字）+ `position = org·title` 与重大职务变动必带前任；⑥ P1-N6 + 遗留-1：植入清单 **108 项**（16+40+24+8+20）、B3 验收改「按实际窗数复算 + 30 万字账本模拟 328」；⑦ 遗留-2：审读门槛改 **点估计 ≥85% 且 Wilson CI 下限 ≥70%**（n=40，34/40 即过）；⑧ P2 七条（三臂措辞、三本台账合出、`floor(5%×n)`、`asOf` 作用域、`hint` 行脚注、C 类措辞、非 docx 导出形态）。人日 20.0、调用 328 不变 |
| **v1.5** | 2026-12-17 | **落《v1.4 复审报告》§6 十步清单**：① **P0-1 面板契约**——`commentId?`、`anchor`、`offsetsAfter`、`seen`、`seq`、`undo`（拦截原生 Ctrl+Z）、`location.work`；§8A.2 手改限**块内编辑**；增量重放 + 损坏恢复；`eval/replay-check.ts` 独立复核；② **P0-2** `confirmState` 扩到全部 `actionPolicy=confirm` 条目（含 `llm` 字段题录不再死锁），全链 §7.0 / §7.1 / §7.2 / §8 / §8A / §9.3 统一；③ **P0-3** 新增**长尾组 60 项**（植入 **168 项** = 16+60+40+24+8+20），三臂只比长尾组、**配对 + McNemar 精确检验**（≥6 项即 10pt、p=0.031），B6 2.5 → 4.0 人日；④ **P0-4** 新增 **§8B**：报告 12 节清单、**Verdict**（四档 + 置信 + 3 依据 + 「有未修 BLOCKER 不得可进入编校」硬规则）、**修改路线图**（A/B/C 三桶 + S/M/L 口径）、**作者问题清单 ≤15 条**、**`authorNote`**（非空率 100%、去内部术语）、**编辑语映射**（报告 / 作者版 0 英文枚举）、**`disagreement.json`** + **≥3 路同锚点 + ≥1 路可复现证据**硬规则；`CI 静态断言`、`续跑一致性`、`自引集中度`、`台账增量写（claimId / kind）` 入 §4 / §9.3；§12 改「**沿用并修订**」；⑤ 时政链路：S2.5 改**章级检索**（≤16 条/章）、**S3.5 窗口裁剪**（≤8 条）、`manuscriptClaim` 定字段与产出方（`structure/claims.ts`，抽不到计「职务声明未抽取 N」）、**未审签包只读不裁决**、结构字段**人工录入 + 双人复核**（18 人日/年）、引述过滤收紧（引号 / 引述共现，高频词不单独触发）、`asOf` >90 天告警；⑥ `effectiveFrom` 按包可选（M-K2/K2N/K3 必填；M-K1/K4 为 `null` + `packBuiltAt`）、**M-K1 定级给单值 MAJOR + 两个可判 `ruleTag` 升 BLOCKER**、`hint` 行禁调级、跨包日期字段统一；⑦ `--auto-adopt-a` 先写 `batch_adopt`、白名单键 + `scope`、`LEARN`/S8 改读 `actions.jsonl`、`skipped.jsonl` 独立且不入保真统计、批量只写 `actions.jsonl`、手改保真按通道分列；⑧ 调用**基准 328 / 重试与补跑上限 164 / 硬上限 492** 并单独记账、人日 **25.0**（B2 3→2、**B2D 数据工程 3**、B3 4→4.5、B4 1.5→2、B5 5.5→6、B6 2.5→4）、`--arm` 开关、`coveredBy ≥99%` + 未充分评审区块披露、`audit-review` / `audit-fix` 拆分、编校 16 项定稿不扩样、B2 误报分母写明、B7 日更工时 0.5 人日/月；⑨ **辞书自建释义基线**（M-K1 `definition`，Wikidata CC0 + 公开规范表，≥3 万词条，低置信 / 强制待核 / 不得 BLOCKER）、**M-K2 五类覆盖口径** + 待核占比指标、**方正 `etype` 13 项对照表**（11/13 覆盖）、`--precision accurate / recall`、占比口径统一 35–40% / 45–50%、**单窗输入预算表**（≈19,600 字，裁剪顺序）；⑩ §9.1 仓库树补全、§3 架构图补 S2.5 / S3.5 / M-K2N、Notion 同步不用裸 `+`、B6 时间口径、A 类 `triage: error` 语义、矩阵列拆分、12 节清单、机械覆盖验收、批量冲突口径 |
| **v1.6** | 2026-12-18 | 按用户需求新增**格式调整（全书体例统一，需求驱动，默认关闭）**：① 新增 **§8C**（8C.1 边界 / 8C.2 需求单 `format/request.json` ＋ `--draft` 白话草案 / 8C.3 独立支线流水线 / 8C.4 与审校关系 / 8C.5 **13 条封闭规则目录** / 8C.6 默认关闭 7 条机制 / 8C.7 验收 7 行 / 8C.8 调用与工时）；② §2 替代边界加「格式调整」行并写明**排版 / 版式永久不做**；§0 增「整本书能自动统一格式吗？」问答行；§1 路线表加「全书格式统一」行；§4 P4 加格式调整模块；§3 旁路注记；§6 支线注记；§8 支线说明；新增 **§8A.7 面板「格式调整」页签**（默认空态）；§9.1 仓库树补 `format/*`、`format-spec.md`、`format/` 产物；§9.3 增格式调整验收行；§10 增 2 条风险；§11.3 增「可后置（默认不使用）」行；③ 人日 25.0 → **26.5**（新增 **B5F 1.5**；B6 最早第 22 人日，B2D 并行第 19；非开发投入增编辑需求单 0.2–0.5 人日/次）；调用基准 328 / 重试上限 164 / 硬上限 492 **不变**（白话需求 `FORMAT_SPEC` ≤1 次/需求单单列 `formatCalls`，不计入；规则目录勾选 0 次）；④ 关键口径：默认关闭（不给 `--request` 0 改动 0 文件写入；默认 dry-run；未勾选一律 skip）；**只动字符级体例、不碰版式**（`styles.xml / sectPr / pPr`、`w:rPr` diff = 0）、不碰结构、跳过区沿用并列出；不改 `review.json` / `review.effective.json` / `actions.jsonl`、不进报告结论与定级；同区间与 A 类审校冲突跳过并列 `format/conflicts.json`；幂等、可回滚、原稿不覆盖 |
| **v1.7** | 2026-12-18 | **落《v1.6 复审报告》§7 十二步清单（4 条 P0 ＋ 7 组 17 子项 P1 ＋ 7 条 P2 全部落地）**。**步 1（P0-1）**：`PROOF_BOOK` 长尾候选（`typo / collocation / punct_ctx / concept`）在 §8 的 A/B/C 中原本无归属（B 类清单未列、C 类又规定「永不生成替换文本」，而它带 `wrong / right` 替换文本；§7.2 该两行 `confirmState` 写「—」）→ 归入 **B 类**，`actionPolicy: confirm`、`confirmState: pending → confirmed`（§4 P3 / §6 S9 / §7.0 / §7.1 / §7.2 / §8 / §8A.3 / §8A.5 / §8A.6 / §9.3 全链同步）；不入 A 类的理由写死（定位来自 LLM + `quote` 回定位，非纯规则扫描）；§7.1 定级表新增第 6 行（确认后 `error / MINOR`，命中词表且影响语义者 `MAJOR`，**一律禁 BLOCKER / CRITICAL**，`severityOverride` 仅 MINOR ↔ MAJOR，终检可机器判定）；§7.2 新增硬规则（未确认长尾候选不进结论但必须计入 §12 附录「未确认候选（长尾）N 条」）；`actionPolicy` 四值完备性入 `audit-review`；三臂 A vs A+ 明确为**候选层计数**；长尾候选 `dismiss` 白名单键取 `PROOF_BOOK:<type>` + `wrong→right` + 上下文指纹；§10 增风险行。**步 2（P0-2）规则同源**：§8C.1 新增「规则同源」条款——13 条全部复用 `mechanical/rules/*` ＋ `lexicon/*.tsv`，`format` 只做「需求编译 → 全书扫描 → 勾选 → 应用 → 回滚」外壳，**不允许第二套规则实现**；偏离国标走 `format/overrides.json`（记 `deviatesFrom` 与 `reason`）；CI 静态断言 `format/rules.ts` 内独立判定实现 0 处；写明「format 与审校批量改的差异 = 按**编辑目标形态**统一 vs 按**国标**判错」；§8C.4 冲突检测扩到审校条目**全 `editorState`**。**步 3（P0-3）输入输出链**：`--apply` 缺省 `--input` = 最近一次 `--apply` 输出、否则原稿，`--output` 缺省 `格式调整_<ts>.docx`，两者连同 sha256 记入 `format/run.json`；幂等验收由「同 request 连续 `--apply` 两次第二次 0 命中」（对原稿再跑必然全中、永远失败）改为「**以第一次输出为 `--input` 重跑同 request → 0 命中、0 改动**」，§8C.3 ⑧ / §8C.7 / §9.3 / §9.2 B5F 四处同步。**步 4（P0-4）单向约束**：§8C.4 执行顺序改单向——`format` 必须在审校 `fix` **之后**；反向不支持（`format` 不写 `actions.jsonl`，而审校偏移重算只由 `actions.jsonl` 重放驱动，先 format 再复用旧 `review.json` / `review.effective.json` 会使 `location.book` 与 `quoteSelector` 全部失配）；唯一合法反向路径是**以 format 输出为输入重新运行 `review`**（旧快照与 `actions.jsonl` 作废）；`format` 不提供 `offsets.json`；§9.3 增「先 format 后复用旧有效视图的运行 0 次」；§10 增「先 format 后审校导致锚点全失效」风险行。**步 5（P1-1~P1-4 冲突口径）**：`dismissed` 同区间默认 skip 并列 `conflicts.json`、须 `--force-dismissed <reason>` 才覆盖且留痕；`adopted` 结果一致去重 / 不一致跳过；`edited` 一律跳过；`F-REF-GBT7714` 遇含 `llm` 字段题录一律 `needsReview: true` 默认 skip、回审校面板走两段式（format 不自行确认）；`F-LITERAL-PAIR` 命中 K 包区间（涉政 / 讲话 / 法规 / 时政）强制冲突 ＋ 二次确认且**不允许 `--force`**；引文块 / 古籍原文 / 代码块由「可选排除」改为**默认排除**并 100% 列入 `coverage.json.unprocessed`，须 `--include-quotes`。**步 6（P1-5~P1-6 回滚与去重）**：rollback 由「恢复应用前副本」改为「**作废该批输出文件 ＋ `format/changes.jsonl` 标 `revertedAt`**」（不涉及原稿，原稿从未被覆盖）；链式批次**只允许逆序回滚**，非逆序拒绝并提示；去重只记 `format/changes.jsonl`（带 `dedupOf: commentId`），审校侧不写。**步 7（P1-7~P1-8 写入口）**：§8A.4 / §8A.7 / §8C.4 措辞统一为「审校面板唯一写入口 `actions.jsonl`；格式页签唯一写入口 `format/decisions.jsonl`；两者互不读写」；写明 `runtime.json.formatRequestId` **仅由 `format` 运行时写入，`review` / `fix` 固定写 `null`**。**步 8（P1-9~P1-11 文档一致性）**：§11.3 时间线改「第 22 人日 / B2D 并行第 19 人日、B0–B5F 于 21.5 / 18.5 人日结束」，§11 结论行与 §11.1 表头同步含 B5F；§8C.2 `scope.type` 补 `book / chapters / blocks` 枚举；§12「本版（v1.5）」改「v1.5 逐条落」并补 `bookreview建设方案_v1.6_审查报告.md` 行。**步 9（P1-12~P1-13 工时）**：§8C.8 / §9.2 写明 B5F 1.5 **以规则同源复用为前提**、独立实现需 3.0（合计 28.0）；M-K2 五类名录（姓名 ≥500、职务 ≥300、排序 ≥50 组、全称 ≥2,000、片段 ≥300，约 **3,150 条，基本需人工查证**）由 B2D 移入**非开发投入（约 20 人日一次性，可并行 / 外包）**，若改由 B2D 承担则 B2D 3.0 → 5.0、合计 28.5。**步 10（P1-14~P1-15 状态机）**：§8B.2 Verdict「未修」口径补 **`edited` 视为已处理**（报告标「人工改（未确认）」）与 **`stale` 视为未处理**（否则「手改完所有 BLOCKER 仍判需重构」）；§7.1 定级表 `hint` 行、§7.2 矩阵、§7.2 硬规则、§8A.3 按钮表与注、§8A.4 动作枚举、§8A.6 验收统一改为**两个动作**——「确认无误（封案）」= `dismiss`（保持 `hint / MINOR`）、「改为需修改」= **新增 `mark_needs_fix`**（升 `error / MINOR`、不生成替换文本、随后手改走人工手改通道），该行**不出现「修改」按钮**，两条路径均禁调级。**步 11（P1-16~P1-17）**：`FORMAT_SPEC` 设**每需求单 ≤10 次**硬上限（`formatCalls / formatCallLimit` 在 `audit.json` 披露、触顶拒绝）；`F-QUOTE-CURLY` 补 `exclude[]`（默认排除英文引文 / 代码 / 网址 / 缩略语内直引号）、`F-DATE-FORMAT` 补 `exclude[]`（默认排除版本号 / 编号 / 文号 / 页码 / 表格日期列），`--list-rules` 打印默认排除项。**步 12（P2 七条）**：① §8B.1 补节数口径（§1–§12 共 12 节 ＋ §0 Verdict 前置段 ＋ §7A 为 §7 加挂子节），§9.3 同步；② §2 格式调整行落点由「L6+」改「支线（§8C）」；③ §4 P1 BookMap 与 §8A.2 渲染块类型补「页眉页脚 / 批注」，与 §8 写回范围、§8C.3 扫描范围统一；④ §9.3 编校层植入召回行去冗余（目标改「16/16 = 100%」）；⑤ §8C.1「不做」补「不改图片 / 公式 / 表格内数字语义」；⑥ 报告口径统一为「正文 0 条格式调整、附录最多 1 行」；⑦ 汇报 PPT 重出第 11 / 12 页（26.5 人日 ＋ 两个变体）并新增「格式调整（按需，默认不动）」页。**人日 26.5（变体 28.0 / 28.5）、调用基准 328 / 重试上限 164 / 硬上限 492 不变** |
