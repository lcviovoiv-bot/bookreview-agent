> 来源：Notion「14 建设方案 · 全面升级版 v2.0」，同步仓库 lcviovoiv-bot/bookreview-agent commit 79c1bd1，落盘日期 2026-12-21。

> **编制日期**：2026-12-21
>   ｜ **同步仓库**：
>   [bookreview-agent/docs/plan/bookreview建设方案_全面升级版_v2.0.md](https://github.com/lcviovoiv-bot/bookreview-agent/blob/main/docs/plan/bookreview%E5%BB%BA%E8%AE%BE%E6%96%B9%E6%A1%88_%E5%85%A8%E9%9D%A2%E5%8D%87%E7%BA%A7%E7%89%88_v2.0.md)（commit `79c1bd1`）
> **基准来源**：06 PRD · 面向出版社编辑（bookreview）（19 条 P0）、
>   04 复刻方案 v0.3（Extra Deep 图书版 · 最新）、
>   13 建设方案 · 大模型替代版 v1.7（十二步补丁全落 ＋ 规则同源 ＋ 单向约束 ＋ 26.5 人日）（988 行）、
>   `bookreview-agent` 源码与 `DECISIONS.md`（D-001…D-053）、
>   `AUDIT-SPEC-v1.7.md`。

---

## 第一部分：你的 `bookreview` 全量开发需求图谱

### 1.1 产品定位、用户画像与核心痛点

- **服务对象**：出版社**责任编辑**（主用户，学术专著/教材/技术/非虚构）、
  **复审编辑**（二审）、
  **外审组织者**——**不是**作者自查工具，也不是论文同行评审工具。
- **嵌入环节**：`收到 30 万字作者书稿 → 本地离线初读 → 生成可签发的审稿意见书 + 可直发作者的逐条修改清单 + Verdict 退改判定 → 返稿再审 → 定稿编校与修订回写`。
- **核心痛点**：

  1. **履职可证明（最大痛点）**：30 万字读不完，更难向复审/终审证明附录、图表、脚注、文献都审完了。
  2. **跨章矛盾与隐蔽错误**：概念漂移、前后数字冲突、空头承诺、涉政/法规/重要讲话错漏。
  3. **既有工具全部错位**：Google Deep Review 存在数据出境合规风险、单文档 200 页/300 条封顶、双通道割裂与附录盲区；
   方正 V7.0 仅做编校合规（不做深度审读与退改判定），且公开客户端强联网、单次限字与高额私有化/镜像成本卡脖子。

### 1.2 逐阶段需求全景与追溯核查

| 阶段 | 核心要求（你已明确拍板） | v1.7 方案与代码落实核查 |
| --- | --- | --- |
| **06 PRD（19 条 P0）** | **R0-01** 五格式+Q0 质检拦截；**R0-02** 三级 BookMap；**R0-03** 固定单档 `EXTRA_HIGH/THINKING_HIGH`；**R0-04** 零上限不截断；**R0-05** 窗内多路+辩论+完备+PROOF；**R0-06** 全块覆盖账本（含附录/表/注/文献）；**R0-07** C1–C9 通道（C1/C2 双序）；**R0-08** 三本台账；**R0-09** 100% 锚点（含 PDF bbox）；**R0-10** G1–G4 保守降级；**R0-11** 单源主库拼装报告；**R0-12** 离线引文审计只列待核；**R0-13** 本地 DeepSeek + `doctor`；**R0-14** 五级严重度与编辑语；**R0-15** Verdict 四档硬约束；**R0-16** §11 修改路线图；**R0-17** §10 作者问题清单（≤15）；**R0-18** 断点续跑；**R0-19** 完全离线零外联。 | **12 条完整接回**；存在 **5 处弱化/缺口**：

  • `R0-03`：`THINKING_HIGH` 未在代码锁死（m-1）；

  • `R0-06`：覆盖底线由 100% 降为 99%；

  • `R0-08`：S5 台账缺 `interpretive` 分列且未回写章卡（D-043）；

  • `R0-09`：PDF `boundingBoxes` 高亮延迟未进主路径；

  • `R0-14/R0-16`：编辑语字面与 S/M/L 工作量口径微调。 |
| **v0.3 图书版约束** | 废除四档预算与成本控制（token 不计成本）、目标锁死「**正确、完整、上下连贯**」、附录孤块不跳过、不内置 OCR（扫描件拒绝）。 | ✅ 原则完整继承。 |
| **v1.1 三项必做加码** | 推翻 v1.0「不做」，强制纳入：① **自动改稿/批量替换（L6，Word 修订痕迹+勘误表）**；② **涉政/重要讲话/法规专项库（K2/K3）**；③ **辞书知识库（K1）**  • 签名离线 `.bpkg` 包。 | ⚠️ 架构已建，但 **B-1（时政注入未接线）**、**M-1（仅 53 条玩具小样）**、**DOCX 表/注写不回** 阻碍真用。 |
| **v1.2–v1.7 迭代加码** | ① **M-K2N 时政增量包**（双人复核+P1/P2 谓词）；② **开工零外部输入**；③ **§8A 双栏编辑工作台**（左标黄改字、右原因建议、两层文件与双通道）；④ **§8C 格式调整**（默认关闭、13 条规则同源、只动字符体例不碰版式、单向在 `fix` 之后）。 | ⚠️ 主体已落盘，但存在 **M-3/M-4/M-5/M-6/M-7/M-8** 等 8 项硬口径偏离与非开发运维人力过重问题。 |
| **12-20\~21 实现期要求** | ① **浏览器「上传→审阅→工作台」全链条**（D-049/050/051）；② **`.bpkg`** **内置 **`index.sqlite`**（FTS5 + 拼音/笔画/别名，D-052/053）；③ 严格对照 v1.7 逐条核查偏离。 | ⚠️ 打包已含 `index.sqlite`，但 **`loadPack()`** **验签后直接丢弃未挂载查询**。 |

### 1.3 不可动摇的 8 条绝对红线与 Non-Goals

- **8 条绝对红线**：① 确定性终判永不交 LLM；
  ② 涉政/讲话/法规/辞书「无 K 命中不出结论」，命中亦须编辑两段式确认才升 `error`；
  ③ 永不输出「已核实/伪造/不存在」；
  ④ 完全离线、零外联、零遥测、无 CDN；
  ⑤ 不越权改稿、不覆盖原稿、`review.json` 只读快照、`actions.jsonl` 唯一用户写入口；
  ⑥ LLM 永不自改白名单/词库/知识包；
  ⑦ 无锚点不进正文、报告不得含主库外论断；
  ⑧ 书稿包裹防注入、API Key 不入浏览器、回环防 SSRF。
- **明确不做（Non-Goals）**：排版与版式修改（字体字号/行距/版心/分栏/样式定义）、
  图片/公式/表内数字语义篡改、
  查重定抄袭、
  内置 OCR、
  云端商业化计费、
  P2 多模态（人脸/音视频/公式 OCR）。

---

## 第二部分：对 v1.7 方案与代码的深度诊断

### 2.1 必须 100% 继承的 6 块架构基石

1. **神经符号职责切割**：LLM 负责语义与长尾召回，程序负责 NFKC 锚点回定位、确定性规则与 P1/P2 裁决。
2. **事件溯源不可变状态机**：`review.json`（只读）+ `actions.jsonl`（append-only）→ `review.effective.json`（配独立第二实现 `replay-check.ts`）。
3. **两段式确认 + 双通道改稿隔离**：`auto / confirm / advice / risk` 完备四值，手改（`channel: human`）不偷改 `confirmState`。
4. **覆盖账本作为编辑履职证据**：精确区分 `covered / insufficient / uncovered / excluded`。
5. **审校与格式规则同源**：`F-*` 参数化复用 `R-*`，CI 静态断言 `format/rules.ts` 零独立正则。
6. **Node 24 零运行时依赖 + 物理级离线防外联**。

### 2.2 结构性病灶与 8 大源码级隐形炸弹

v1.7 在 4 天内叠加 8 版、39 组补丁、膨胀至 988 行自然语言，叠加并行子代理开发与 Mock 自证闭环，导致了**「自然语言补丁堆叠综合征 + 孤岛单测假象」**。
除 `AUDIT-SPEC-v1.7.md` 已报出的 18 项偏离（B-1 + M-1…M-8）外，**穿透源码额外暴露出 8 颗足以导致真书稿上线即崩的隐形炸弹**：

> 🚨 **必须立即拆除的 8 颗源码级炸弹（均已核实到具体文件与行号）**
>
> 1. **双知识主链悬空 + 量纲混淆 Bug**：
>   `src/agents/run-review.ts:305` 不仅漏传 B-1 `affairs`，
>   连占 3,000 字预算的 **`otherChapterHits`**（他章命中原文 top5）也从未构建传入；
>   且 `src/agents/context.ts:185,262` 把字符预算 `affairsTopK=3200` 错当成了条目数上限！
> 2. **100% 纯串行 + Prefix Inversion（KV-Cache 0% 命中）**：
>   `cards.ts` / `run-review.ts` / `verifier.ts` / `channels/index.ts` 全为 `for await` 纯串行（30 万字本地耗时 **3.5–6 小时**）；
>   且单条 `user` 消息把变化的 `TASK:` 写在首行，导致每窗 7 次调用 18k 共享上下文 **0% 命中 Prefix Cache**，白烧 **367 万重复 Prefill Tokens**。
> 3. **4 路同构采样共振 + `arbitrate.ts:728` 正则后门**：4 路 `VERIFIER` 同模型同 Prompt 盲采样，缺乏认知正交性；
>   且 `REPRODUCIBLE_RE` 只要自由文本含 `"原文"` / `"引文"` 即判定具备可复现证据，3 路同源幻觉可轻松击穿 G1–G4 闸门。
> 4. **S6 全书 9 通道 `60,000` 字硬截断悬崖**：`src/agents/channels/index.ts:136,151` 在 30 万字书稿上把每章后 **82% 正文静默砍掉**，全书后半段跨章逻辑与数据完全失明。
> 5. **`index.sqlite` 建而不用 + 460 字残表 + 涉政引文「错一字即漏检」**：`src/pack/load.ts:64-77` 验签后直接丢弃 `index.sqlite`，运行期暴力 `indexOf`；
>   内置拼音/笔画表仅 460/220 汉字（覆盖 \<2.5%）；
>   `PROOF_BOOK` 发现涉政引文错漏 1 字（`cite_suspect`）后未查 K 包逐字比对，直接丢进 `risk` 真空区。
> 6. **辞书 3 万词条全书扫描灾难**：
>   `src/mechanical/kb/norms.ts:72-99` 对每条 `definition` 做全书无条件字面扫描
>   ——mock 只有 7 条不明显，上线装入 3 万词条后一本 30 万字书稿将瞬间爆出 **50,000+ 条垃圾批注**淹没工作台！
> 7. **DOCX 表/注/眉/脚 100% 写不回 + OMML 公式 XML 损坏炸弹**：`src/doc/docx.ts:282,347,358,368` 将表格、
>   脚注、
>   尾注、
>   批注、
>   页眉、
>   页脚的 `docxParagraph` 全硬编码为 **`-1`**，导致 `docx-track.ts:320` 报错写回失败；
>   更危险的是 `docx-track.ts:181` 误把公式 `<m:r><m:t>` 当普通文本切分，
>   会在 `<m:oMath>` 内拼出畸形 `<m:r>...</w:r>` 导致 Word/WPS 报「文件已损坏」无法打开！
> 8. **评测集含 25 条 `wrong === right` 毒样本（占长尾 60 项的 41.7%）**：
>   `tools/make-eval-fixtures.ts:235-292` 将「校勘记」「著录」「页码」「出版地」等完全正确的词塞进长尾错误真值集；
>   mock 回声脚本照抄真值拿 100%，一旦接真实模型，越聪明的模型不误报反而被判 FAIL！

---

## 第三部分：BookReview 全面升级建设方案 v2.0

### 3.1 升级模块一：五角色模型分层调度与长上下文引擎（提速 80% + 防幻觉共振）

保留「完全离线单端点 DeepSeek」零障碍运行，同时在 `src/llm/router.ts` 中解耦 **5 个认知角色槽位**，按配置无缝切换三种部署模式：

| 逻辑角色 | 职责范围 | 动态思考深度 | 模式 A：本地单端点 `dsapi` | 模式 B：内网异构双模 vLLM | 模式 C：Gemini 4 旗舰分层 |
| --- | --- | --- | --- | --- | --- |
| **`planner_reviewer`** | `BOOK_CARD`、S4 `DEBATE` 终裁、S6 `C1/C2/C3`、高危分歧仲裁 | `High` / `XHigh` | DeepSeek-R1 (`high`, temp 0) | DeepSeek-R1 (`High`) | **`Gemini 4 Carbon (High)`** |
| **`orchestrator_merger`** | S2 四本台账、S5 章级归并、S6 `C4–C9`、路线图与 `authorNote` | `Medium` / `High` | DeepSeek (`medium`, temp 0.1) | DeepSeek-V3 / R1 | **`Gemini 4 Neon (Medium/High)`** |
| **`parallel_worker`** | S2 章卡、S4 四路正交透镜、`COMPLETENESS`、`PROOF_BOOK` | `Low` / `Medium` | DeepSeek + 4 套正交透镜 Prompt | **2 路 DeepSeek + 2 路 Qwen2.5-72B** | **`Gemini Helium (Medium)`** |
| **`readonly_sanitizer`** | 采编台官方源防注入抽取、脏题录 `PARSE_REF` | `Low` (JSON Schema) | DeepSeek 只读上下文 (temp 0) | Qwen2.5-32B/72B | **`Gemini Helium (Low/Medium)`** |
| **`fast_router`** | 窗口特征分流、`FORMAT_SPEC`、`LEARN` 预聚类 | `Minimal` | 轻量模型或确定性回退 | Qwen2.5-7B/14B | **`Gemini 3.5 Flash-Lite`** / `gemini-decision-2` |

**四项核心执行优化**：

1. **Prefix-First 三段式消息重排**：`messages[0](system)` 放全书静态总宪章
  → `messages[1](user)` 放同窗 7 次调用**逐字节一致的共享上下文包**
  → `messages[2](user)` 放短任务指令。
重复 Prefill Token 从 367 万压至 \~68 万（-81%）。

2. **四路正交认知透镜 + 封堵正则后门**：4 路改为「内证与事实数据 / 论证链与因果逻辑 / 体例与学术引文语境 / 反误报魔鬼代言人」正交审视；废除 `arbitrate.ts:728` 匹配 `"原文|引文"` 的宽松正则。
3. **有界 DAG 并发调度器 + 空辩论短路**：S2（25→3 步）、S4 窗间与窗内 5 路并行（7→3 步），默认并发度 6 + 429 AIMD 自动退避；
   候选池为空时确定性跳过 `DEBATE`（`skippedEmptyDebate`），30 万字墙钟耗时压至本地 **18–30 分钟**（Gemini 4 分层 **\< 4 分钟**）。

4. **长上下文原生档位**：`≥128k / 1M` 自动解锁整章成窗与全书直读。

---

### 3.2 升级模块二：`index.sqlite` 统一检索、涉政近邻 Diff 与采编降本体系

1. **真正激活 **`index.sqlite`** + 20,992 全汉字拼音/笔画表**：`loadPack()` 挂载只读 `LoadedPack.db`；
   高频词表走 Aho-Corasick 自动机，大包走 SQLite 主键点查；
   32 KB 位压缩常量表覆盖全部 CJK 基本区 **20,992 个汉字**。

2. **彻底闭环 B-1（S2.5/S3.5）与 **`otherChapterHits`**：S2.5 查各包 `index.sqlite` 落盘 `chapter-affairs-context.json`（≤16 条/章）；
   S3.5 裁剪落盘 `window-affairs-context.json`（≤8 条/窗）并检索 `otherChapterHits`（top-5 他章原文块）；
   修复 `context.ts:185,262` 量纲混淆 Bug。

3. **补齐涉政/重要讲话/法条「错漏一字」近邻 Diff 检出器**：`cite_suspect` 查 `index.sqlite` 取 Top-3 权威原文执行 **Myers 字符级 Diff**；
   相似度 ∈ `[0.78, 1.0)` 由程序确定性生成 `origin: 'rule_k' / pending`，逐字高亮差异交编辑 L5 确认。

4. **三大硬契约收口（M-1 / M-4 / M-5）**：

   - **辞书 **`definition`** 按需点查（M-5）**：
  仅在显式定义句式或 `concept` 候选触发时点查 `index.sqlite`，锁定 `definition_non_authoritative` 行
  （`origin: rule / suspected / MINOR / advice`，永不升 `error`）。
   - **密钥轮换「旧钥签新钥」链（M-4）**：升级 `TrustFileV2`（根锚点 + `rotations[]` 逐跳验签 + `notAfter` 历史兼容），新增 `bookreview pack rotate-key`。
   - **K 包分级 Profile（M-1）**：`manifest.json` 强制标注 `profile: 'dev-mock' | 'prod-baseline'`；
  `dev-mock` 首页红框警示且 `eval/gate.ts --prod` 硬阻断。

5. **破解非开发运维死结：**`tools/news-studio`** 半自动离线采编台（压降 >80% 人力）**：

   - 物理隔离联网构建机：官方白名单源 SHA-256 段落增量 Diff
  → 只读抗注入沙箱结构化抽取
  → **程序硬校验回定位（原文无命中直接丢弃）**
  → 自动挂载 `predecessor`
  → 60 秒键盘双签台（A 角私钥 `enteredBy` + B 角独立私钥 `reviewedBy + countersignedBy`，缺失/同人升为阻断级 error 根治 M-3）。

   - **量化成效**：M-K2 一次性录入 **20 人日
  → \~4 人日**；M-K2N 日常运维 **18 人日/年
  → \~3 人日/年**（每日 3–5 分钟，无变更日一键签发心跳包防 14 天误触发 `stale`）。

---

### 3.3 升级模块三：30 万字真书精度、全部件 DOCX 写回与四级黄金评测

1. **消灭跨窗断句与 S6 60k 截断盲区**：双侧 `±600` 字只读衔接光环；
   升级为四本强类型台账（`EntityTimelineLedger`、
  `MetricTableLedger`、
  `SymbolFormulaLedger`、
  `PromiseXrefLedger`）；
   S6 32k 模式改走「全书小节微摘要 + 台账异常簇 + 内存 FTS5 精准调块」。

2. **DOCX 多部件工业级写回加固**：升级 `DocxLocator { partUri, paraIndexInPart }` 覆盖正文/表格单元格 `cellMap`/脚注尾注/页眉页脚；
   全局统一递增 `w:id`；
   `<m:oMath>` 绝对隔离；
   `w:fldChar` 嵌套栈精细保护（同段其余普通文字 100% 正常修订）；
   C 类与 `risk` 写入原生 `word/comments.xml` 页边批注（Word & WPS 双端实测）。

3. **四级黄金评测门禁**：

   - **Tier-0**：CI 禁止 `wrong === right`，替换 25 条毒长尾样本；
   - **Tier-1**：≥5 万字 12 类对抗误报陷阱集（误报 `≤ 0.8 条/万字`）；
   - **Tier-2**：12 万字 4 类真实样章编辑双盲标注黄金集 + VCR 录制回放；
   - **Tier-3**：出版社历史「一校原稿 vs 三审定稿 Diff」影子回测 + `dismiss` 自动反哺 Tier-1。

---

### 3.4 升级模块四：三审三校生产工作台与统一工作流

1. **显式状态机根治 M-6 / M-7 / M-8**：`workflow-state.json`（`INIT
  → REVIEWED
  → FIXED
  → FORMATTED` + `--pre-review` 分支）；
   `writeAuditJson` 统一合并 `formatCalls / formatCallLimit: 10`；
   `F-LITERAL-PAIR` 命中 K 包区间强制入 `conflicts.json` 且 `unforceable: true`（任何 `--force` 抛 `FORMAT_K_PROTECTED`）。

2. **「体例图层」+ 多 **`w:author`** 单文件合成导出**：工作台内可视化体例预设抽屉，一键导出单一 `.docx`，用 `w:author` 天然分层（`审校·自动编校` / `审校·合规核准` / `责编手改` / `全书体例统一`）。
3. **直击 06 PRD 的五大出版社特性**：初审/复审/终审角色视图与电子签批单；
   对内《标准三审审稿意见书.docx》与对外《[作者退改沟通包.zip](http://%E4%BD%9C%E8%80%85%E9%80%80%E6%94%B9%E6%B2%9F%E9%80%9A%E5%8C%85.zip)》一键双交付；
   同类簇折叠与 `Shift+X` 一键专名加白；
   30 万字按章虚拟滚动 + 键盘极速流；
   作者返稿增量核查 `bookreview recheck`（落地 R2-02，省 70%+ 调用，产出《退改落实核查表》）。

---

### 3.5 升级模块五：「Spec-as-Code」四层防偏离治理

1. **`src/spec/*.spec.ts`** 单一可执行注册表：调用公式、
  21 行裁决矩阵、
  13 项 `etype` 必中样本自测、
  K 包底线、
  状态机全部代码化，文档表格自动生成。
2. **零 Optional 强必填 **`RequiredDisclosures`**：报告与 `audit.json` 合规披露去 `?`，漏传即 `tsc --noEmit` 报错（根治 M-2）。
3. **AST 产物孤儿断言 + 端到端非空穿透测试**：静态强制 `OutLayout` 每个产物有写有读（永久杜绝 B-1）。
4. **结构化可过期豁免账本（**`spec/waivers.json`**）**：临时开发豁免绑定期限与里程碑，进 `B6-prod` 自动失效阻断门禁。

---

### 3.6 三阶段零破坏升级路线图与量化收益对比

`review.json` / `actions.jsonl` 向后兼容（`bookreview/1.7 → 2.0` 自动无损迁移），总开发投入约 **20.0 人日**：

| 阶段 | 里程碑 | 核心交付 | 人日 | 验收标准 |
| --- | --- | --- | --- | --- |
| **Phase 0**（立即止血） | **`v1.7.1`** | 修通 B-1 + `otherChapterHits`  • `context.ts` 量纲 Bug；清零 M-1..M-8 + m-1..m-6（含罗马数字 `R-SEQ-ROMAN`、`THINKING_HIGH`、`effectiveNow: today()`）；清洗 25 条 `wrong===right` 毒样本；紧急隔离 `<m:oMath>`；落地 `RequiredDisclosures` 与 AST 孤儿产物断言。 | **4.0** | 829+ 单测全绿；`AUDIT-SPEC-v1.7` 18 项偏离 **100% 清零**；`etype-registry` 动态核验全过。 |
| **Phase 1**（引擎跃迁） | **`v2.0-alpha`** | 五角色 `ModelRouter`  • Prefix-First 缓存消息 + DAG 有界并发 + 空辩论短路；四路正交透镜 + 封堵正则后门；20,992 全汉字 `index.sqlite`  • `cite_suspect` Myers Diff；`±600` 字只读光环 + 四本强类型台账 + S6 微摘要与 FTS 调块。 | **7.5** | 30 万字耗时压降 **≥75%**；KV-Cache 命中 **≥80%**；S6 后半段跨章矛盾检出 **≥85%**；Tier-1/Tier-2 真模型达标。 |
| **Phase 2**（生产闭环） | **`v2.0-GA`** | 多部件 `DocxLocator`（正文+表格+脚注尾注+页眉页脚）+ 跨 Run 域保护 + 原生 `word/comments.xml` 批注 + 多 `w:author` 单文件合成导出；`tools/news-studio` 半自动采编与 60 秒双签台；三审工作台 + 内外双交付 + 虚拟滚动 + 返稿 `recheck`；全套 `Spec-as-Code` 门禁。 | **8.5** | 复杂学术真书 DOCX 打开与保真率 **100%**（Word & WPS）；非开发运维人力压降 **≥78%**。 |

#### v1.7 现状 vs v2.0 升级量化对比

| 核心维度 | v1.7 真实代码现状（`99cd0e1`） | v2.0 全面升级目标 |
| --- | --- | --- |
| **30 万字审读墙钟耗时** | 3.5 ～ 6.0 小时（纯串行，0 缓存） | 本地单机 **18 ～ 30 分钟**；Gemini 4 分层 **\< 4 分钟** |
| **窗口重复 Prefill Token** | \~367 万 Tokens | **\~68 万 Tokens（下降 81%）** |
| **S6 全书通道有效视野** | 每章仅前 \~18%（60k 硬截断） | **100% 全书无盲区**（微摘要+台账+FTS / 1M 直读） |
| **涉政/法条引文错漏 1 字** | 漏检落入 `risk` 真空 | **确定性 **`rule_k`** Myers Diff 逐字高亮（≥95%）** |
| **辞书 3 万词条误报风险** | 全书无条件扫描（必爆 5 万+ 噪音） | **按需语义触发，0 刷屏噪音** |
| **DOCX 修订写回覆盖面** | 仅普通正文段（表/注全失败、公式易损坏） | **正文+表格+脚注尾注+页眉页脚+原生批注 100% 写回** |
| **非开发采编与运维人力** | 一次性 20 人日 + 每年 18 人日 | **一次性 \~4 人日 + 每年 \~3 人日（压降 >80%）** |
| **方案↔代码一致性与评测** | 18 项偏离 + 25 条 `wrong=right` 毒样本 | **0 孤儿产物、0 静默漏传、四级真模型黄金评测门禁** |
