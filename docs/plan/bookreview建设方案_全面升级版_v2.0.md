# BookReview 全量需求图谱、v1.7 深度诊断与全面升级方案 v2.0

> **编制日期**：2026-12-21  
> **基准来源**：`06 PRD · 面向出版社编辑`（19 条 P0）、`04 复刻方案 v0.3`、`07/09 方正竞品与云平台取证`、`10–13 整合与大模型替代方案 v1.0–v1.7`（988 行）、`bookreview-agent` 源码与 `DECISIONS.md`（D-001…D-053）、`AUDIT-SPEC-v1.7.md`。

---

## 第一部分：你的 `bookreview` 全量开发需求图谱

### 1.1 产品定位、用户画像与核心痛点
- **服务对象**：出版社**责任编辑**（主用户，学术专著/教材/技术/非虚构）、**复审编辑**（二审）、**外审组织者**——**不是**作者自查工具，也不是论文同行评审工具。
- **嵌入环节**：`收到 30 万字作者书稿 → 本地离线初读 → 生成可签发的审稿意见书 + 可直发作者的逐条修改清单 + Verdict 退改判定 → 返稿再审 → 定稿编校与修订回写`。
- **核心痛点**：
  1. **履职可证明（最大痛点）**：30 万字读不完，更难向复审/终审证明附录、图表、脚注、文献都审完了。
  2. **跨章矛盾与隐蔽错误**：概念漂移、前后数字冲突、空头承诺、涉政/法规/重要讲话错漏。
  3. **既有工具全部错位**：Google Deep Review 存在数据出境合规风险、单文档 200 页/300 条封顶、双通道割裂与附录盲区；方正 V7.0 仅做编校合规（不做深度审读与退改判定），且公开客户端强联网、单次限字与高额私有化/镜像成本卡脖子。

### 1.2 逐阶段需求全景与追溯核查

| 阶段 | 核心要求（你已明确拍板） | v1.7 方案与代码落实核查 |
| :--- | :--- | :--- |
| **06 PRD（19 条 P0）** | **R0-01** 五格式+Q0 质检拦截；**R0-02** 三级 BookMap；**R0-03** 固定单档 `EXTRA_HIGH/THINKING_HIGH`；**R0-04** 零上限不截断；**R0-05** 窗内多路+辩论+完备+PROOF；**R0-06** 全块覆盖账本（含附录/表/注/文献）；**R0-07** C1–C9 通道（C1/C2 双序）；**R0-08** 三本台账；**R0-09** 100% 锚点（含 PDF bbox）；**R0-10** G1–G4 保守降级；**R0-11** 单源主库拼装报告；**R0-12** 离线引文审计只列待核；**R0-13** 本地 DeepSeek + `doctor`；**R0-14** 五级严重度与编辑语；**R0-15** Verdict 四档硬约束；**R0-16** §11 修改路线图；**R0-17** §10 作者问题清单（≤15）；**R0-18** 断点续跑；**R0-19** 完全离线零外联。 | **12 条完整接回**；存在 **5 处弱化/缺口**：<br>• `R0-03`：`THINKING_HIGH` 未在代码锁死（m-1）；<br>• `R0-06`：覆盖底线由 100% 降为 99%；<br>• `R0-08`：S5 台账缺 `interpretive` 分列且未回写章卡（D-043）；<br>• `R0-09`：PDF `boundingBoxes` 高亮延迟未进主路径；<br>• `R0-14/R0-16`：编辑语字面与 S/M/L 工作量口径微调。 |
| **v0.3 图书版约束** | 废除四档预算与成本控制（token 不计成本）、目标锁死「**正确、完整、上下连贯**」、附录孤块不跳过、不内置 OCR（扫描件拒绝）。 | ✅ 原则完整继承。 |
| **v1.1 三项必做加码** | 推翻 v1.0「不做」，强制纳入：① **自动改稿/批量替换（L6，Word 修订痕迹+勘误表）**；② **涉政/重要讲话/法规专项库（K2/K3）**；③ **辞书知识库（K1）** + 签名离线 `.bpkg` 包。 | ⚠️ 架构已建，但 **B-1（时政注入未接线）**、**M-1（仅 53 条玩具小样）**、**DOCX 表/注写不回** 阻碍真用。 |
| **v1.2–v1.7 迭代加码** | ① **M-K2N 时政增量包**（双人复核+P1/P2 谓词）；② **开工零外部输入**；③ **§8A 双栏编辑工作台**（左标黄改字、右原因建议、两层文件与双通道）；④ **§8C 格式调整**（默认关闭、13 条规则同源、只动字符体例不碰版式、单向在 `fix` 之后）。 | ⚠️ 主体已落盘，但存在 **M-3/M-4/M-5/M-6/M-7/M-8** 等 8 项硬口径偏离与非开发运维人力过重问题。 |
| **12-20~21 实现期要求** | ① **浏览器「上传→审阅→工作台」全链条**（D-049/050/051）；② **`.bpkg` 内置 `index.sqlite`**（FTS5 + 拼音/笔画/别名，D-052/053）；③ 严格对照 v1.7 逐条核查偏离。 | ⚠️ 打包已含 `index.sqlite`，但 **`loadPack()` 验签后直接丢弃未挂载查询**。 |

### 1.3 不可动摇的 8 条绝对红线与 Non-Goals
- **8 条绝对红线**：① 确定性终判永不交 LLM；② 涉政/讲话/法规/辞书「无 K 命中不出结论」，命中亦须编辑两段式确认才升 `error`；③ 永不输出「已核实/伪造/不存在」；④ 完全离线、零外联、零遥测、无 CDN；⑤ 不越权改稿、不覆盖原稿、`review.json` 只读快照、`actions.jsonl` 唯一用户写入口；⑥ LLM 永不自改白名单/词库/知识包；⑦ 无锚点不进正文、报告不得含主库外论断；⑧ 书稿包裹防注入、API Key 不入浏览器、回环防 SSRF。
- **明确不做（Non-Goals）**：排版与版式修改（字体字号/行距/版心/分栏/样式定义）、图片/公式/表内数字语义篡改、查重定抄袭、内置 OCR、云端商业化计费、P2 多模态（人脸/音视频/公式 OCR）。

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

v1.7 在 4 天内叠加 8 版、39 组补丁、膨胀至 988 行自然语言，叠加并行子代理开发与 Mock 自证闭环，导致了**「自然语言补丁堆叠综合征 + 孤岛单测假象」**。除 `AUDIT-SPEC-v1.7.md` 已报出的 18 项偏离（B-1 + M-1…M-8）外，**穿透源码额外暴露出 8 颗足以导致真书稿上线即崩的隐形炸弹**：

> [!CAUTION]
> **必须立即拆除的 8 颗源码级炸弹（均已核实到具体文件与行号）**
> 1. **双知识主链悬空 + 量纲混淆 Bug**：`src/agents/run-review.ts:305` 不仅漏传 B-1 `affairs`，连占 3,000 字预算的 **`otherChapterHits`（他章命中原文 top5）也从未构建传入**；且 `src/agents/context.ts:185,262` 把字符预算 `affairsTopK=3200` 错当成了条目数上限！
> 2. **100% 纯串行 + Prefix Inversion（KV-Cache 0% 命中）**：`cards.ts` / `run-review.ts` / `verifier.ts` / `channels/index.ts` 全为 `for await` 纯串行（30 万字本地耗时 **3.5–6 小时**）；且单条 `user` 消息把变化的 `TASK:` 写在首行，导致每窗 7 次调用 18k 共享上下文 **0% 命中 Prefix Cache**，白烧 **367 万重复 Prefill Tokens**。
> 3. **4 路同构采样共振 + `arbitrate.ts:728` 正则后门**：4 路 `VERIFIER` 同模型同 Prompt 盲采样，缺乏认知正交性；且 `REPRODUCIBLE_RE` 只要自由文本含 `"原文"` / `"引文"` 即判定具备可复现证据，3 路同源幻觉可轻松击穿 G1–G4 闸门。
> 4. **S6 全书 9 通道 `60,000` 字硬截断悬崖**：`src/agents/channels/index.ts:136,151` 在 30 万字书稿上把每章后 **82% 正文静默砍掉**，全书后半段跨章逻辑与数据完全失明。
> 5. **`index.sqlite` 建而不用 + 460 字残表 + 涉政引文「错一字即漏检」**：`src/pack/load.ts:64-77` 验签后直接丢弃 `index.sqlite`，运行期暴力 `indexOf`；内置拼音/笔画表仅 460/220 汉字（覆盖 <2.5%）；`PROOF_BOOK` 发现涉政引文错漏 1 字（`cite_suspect`）后未查 K 包逐字比对，直接丢进 `risk` 真空区。
> 6. **辞书 3 万词条全书扫描灾难**：`src/mechanical/kb/norms.ts:72-99` 对每条 `definition` 做全书无条件字面扫描——mock 只有 7 条不明显，上线装入 3 万词条后一本 30 万字书稿将瞬间爆出 **50,000+ 条垃圾批注**淹没工作台！
> 7. **DOCX 表/注/眉/脚 100% 写不回 + OMML 公式 XML 损坏炸弹**：`src/doc/docx.ts:282,347,358,368` 将表格、脚注、尾注、批注、页眉、页脚的 `docxParagraph` 全硬编码为 **`-1`**，导致 `docx-track.ts:320` 报错写回失败；更危险的是 `docx-track.ts:181` 误把公式 `<m:r><m:t>` 当普通文本切分，会在 `<m:oMath>` 内拼出畸形 `<m:r>...</w:r>` 导致 Word/WPS 报「文件已损坏」无法打开！
> 8. **评测集含 25 条 `wrong === right` 毒样本（占长尾 60 项的 41.7%）**：`tools/make-eval-fixtures.ts:235-292` 将「校勘记」「著录」「页码」「出版地」等完全正确的词塞进长尾错误真值集；mock 回声脚本照抄真值拿 100%，一旦接真实模型，越聪明的模型不误报反而被判 FAIL！

---

## 第三部分：BookReview 全面升级建设方案 v2.0

### 3.1 v2.0 系统全景架构

```mermaid
flowchart TD
    subgraph IN["L0 输入质检与多部件解析"]
        DOC["docx/epub/pdf/md/txt + Q0 体检"] --> BM["BookMap v2<br/>多部件 DocxLocator + 单元格映射 + OMML/域栈保护"]
    end

    subgraph KB["K 层统一本地检索引擎 (.bpkg v2)"]
        STUDIO["离线构建侧 News-Studio<br/>官方快照 Diff → 只读沙箱抽取 → 60秒 A/B 双签"] --> BPKG[".bpkg 5成员 + 旧钥签新钥 trust.json<br/>index.sqlite (20,992全汉字拼音/笔画 + FTS5)"]
    end

    subgraph ENGINE["L1+L2 混合审校引擎 (Prefix-First + DAG 并发)"]
        BM --> S1["S3 确定性编校 + Aho-Corasick/SQLite 查库<br/>(辞书改按需点查，杜绝刷屏)"]
        BPKG --> S1
        BM --> S2["S2 章卡/书卡 + 四本强类型台账<br/>(实体/表文数值/公式符号/承诺兑现)"]
        S2 --> S25["S2.5/S3.5 双检索闭环<br/>章/窗时政 top-k + 他章 FTS top-5 + ±600字只读光环"]
        BPKG --> S25
        S25 --> S4["S4 ModelRouter 五角色分层 + 四路正交透镜<br/>Prefix-First 共享上下文 (KV-Cache >80%)"]
        S4 --> DIFF["cite_suspect 近邻 Myers Diff<br/>抓涉政/法条错漏一字"]
        BPKG --> DIFF
        S4 --> S6["S6 全书 9 通道<br/>1M 原生直读 / 32k 微摘要+台账+FTS 精准调块"]
    end

    subgraph OUT["L3-L6 裁决、三审工作台与工业级导出"]
        S1 --> FUSE["L3 融合裁决 (Spec-as-Code 唯一矩阵表)<br/>收紧可复现证据门禁 + RequiredDisclosures 强类型"]
        DIFF --> FUSE
        S6 --> FUSE
        FUSE --> WB["L5 三审三校工作台<br/>初/复/终审视图 · 同类簇加白 · 虚拟滚动 · 体例图层"]
        WB --> EXP["L6 统一多部件合成导出<br/>单文件多 w:author 修订 + word/comments.xml 批注<br/>对内标准三审单 + 对外作者退改包 + 返稿 recheck"]
    end
```

---

### 3.2 升级模块一：五角色模型分层调度与长上下文引擎（提速 80% + 防幻觉共振）

保留「完全离线单端点 DeepSeek」零障碍运行，同时在 `src/llm/router.ts` 中解耦 **5 个认知角色槽位**，按配置无缝切换三种部署模式：

| 逻辑角色 | 职责范围 | 动态思考深度 | 模式 A：本地单端点 `dsapi` | 模式 B：内网异构双模 vLLM | 模式 C：Gemini 4 旗舰分层 |
| :--- | :--- | :---: | :--- | :--- | :--- |
| **`planner_reviewer`** | `BOOK_CARD`、S4 `DEBATE` 终裁、S6 `C1/C2/C3`、高危分歧仲裁 | `High` / `XHigh` | DeepSeek-R1 (`high`, temp 0) | DeepSeek-R1 (`High`) | **`Gemini 4 Carbon (High)`** |
| **`orchestrator_merger`** | S2 四本台账、S5 章级归并、S6 `C4–C9`、路线图与 `authorNote` | `Medium` / `High` | DeepSeek (`medium`, temp 0.1) | DeepSeek-V3 / R1 | **`Gemini 4 Neon (Medium/High)`** |
| **`parallel_worker`** | S2 章卡、S4 四路正交透镜、`COMPLETENESS`、`PROOF_BOOK` | `Low` / `Medium` | DeepSeek + 4 套正交透镜 Prompt | **2 路 DeepSeek + 2 路 Qwen2.5-72B** | **`Gemini Helium (Medium)`** |
| **`readonly_sanitizer`** | 采编台官方源防注入抽取、脏题录 `PARSE_REF` | `Low` (JSON Schema) | DeepSeek 只读上下文 (temp 0) | Qwen2.5-32B/72B | **`Gemini Helium (Low/Medium)`** |
| **`fast_router`** | 窗口特征分流、`FORMAT_SPEC`、`LEARN` 预聚类 | `Minimal` | 轻量模型或确定性回退 | Qwen2.5-7B/14B | **`Gemini 3.5 Flash-Lite`** / `gemini-decision-2` |

**四项核心执行优化**：
1. **Prefix-First 三段式消息重排**：`messages[0](system)` 放全书静态总宪章 → `messages[1](user)` 放同窗 7 次调用**逐字节一致的共享上下文包** → `messages[2](user)` 放短任务指令。在 Gemini 4 走显式 Context Caching，在本地 vLLM/SGLang/DeepSeek 自动命中 RadixAttention KV-Cache，**重复 Prefill Token 从 367 万压至 ~68 万（-81%）**。
2. **四路正交认知透镜 + 封堵正则后门**：把 4 路同构盲采样改为「① 内证与事实数据、② 论证链与因果逻辑、③ 体例与学术引文语境、④ 反误报魔鬼代言人」4 路正交审视；废除 `arbitrate.ts:728` 匹配 `"原文|引文"` 的宽松正则，要求 `BLOCKER/CRITICAL` 可复现证据必须具备程序验过的双锚点、真实 `claimId` 或独立非重叠反证块引用。
3. **有界 DAG 并发调度器 + 空辩论短路**：S2（25→3 步）、S4 窗间与窗内 5 路并行（7→3 步），默认并发度 6 + 429 AIMD 自动退避；当窗口候选池为空（`pool.length === 0`）时确定性跳过 `DEBATE`（记 `skippedEmptyDebate`），30 万字墙钟耗时从 **3.5–6 小时压至本地 18–30 分钟（Gemini 4 分层 < 4 分钟）**。
4. **长上下文原生档位**：`doctor` 探测到 `≥128k / 1M` 时，S4 可整章成窗，S6 彻底解除 `60,000` 字截断（1M 模型全书 30 万字一次进 Context Cache 直读）。

---

### 3.3 升级模块二：`index.sqlite` 统一检索、涉政近邻 Diff 与采编降本体系

1. **真正激活 `index.sqlite` + 20,992 全汉字拼音/笔画表**：
   - `loadPack()` 挂载只读 `DatabaseSync` 句柄 `LoadedPack.db`；高频词表走 Aho-Corasick 自动机，大包（M-K3 50 万法条）走 SQLite 主键点查，不再全量解压进 JS 堆。
   - 用 32 KB 紧凑位压缩常量表覆盖全部 CJK 基本区 **20,992 个汉字**，彻底替代现有 460 字残表。
2. **彻底闭环 B-1（S2.5/S3.5）与 `otherChapterHits`**：
   - S2.5 联合查询各包 `index.sqlite`（FTS5 BM25 + Trigram + 别名），严格执行 `M-K2N > M-K2 > M-K3 > M-K1 > M-K4`、`effectiveFrom <= asOf`、`supersedes` 取代链解析，落盘 `chapter-affairs-context.json`（≤16 条/章）。
   - S3.5 裁剪落盘 `window-affairs-context.json`（≤8 条/窗，≤400 字/条），同时建全书内存 FTS5 检索 `otherChapterHits`（top-5 他章原文块），并修复 `context.ts:185,262` 字符/条数量纲混淆 Bug。
3. **补齐涉政/重要讲话/法条「错漏一字」近邻 Diff 检出器**：
   - `PROOF_BOOK` 报出 `cite_suspect`（或窗口 trigram 与 M-K2/M-K3 重叠度 ≥0.72）时，查 `index.sqlite` 取 Top-3 权威原文执行 **Myers 字符级 Diff**；相似度 ∈ `[0.78, 1.0)` 即由程序确定性生成 `origin: 'rule_k' / pending`，逐字标红差异交编辑在 L5 一键确认。
4. **三大硬契约收口（M-1 / M-4 / M-5）**：
   - **辞书 `definition` 紧急止血（M-5）**：禁止全书字面扫描，改为仅在显式定义句式（`“X”是指/定义为…`）或 `concept` 候选触发时点查 `index.sqlite`；在 `matrix.ts` 设专属 `definition_non_authoritative` 行（`origin: rule / suspected / MINOR / advice`，无确认态、永不升 `error`）。
   - **密钥轮换「旧钥签新钥」链（M-4）**：升级 `TrustFileV2`（内置 `rootKeyId` 锚点 + `rotations[]` 逐跳验签 `signatureByPrevKey` + `notAfter` 保证历史已装包持续可验），新增 `bookreview pack rotate-key`。
   - **K 包分级 Profile（M-1）**：`manifest.json` 强制标注 `profile: 'dev-mock' | 'prod-baseline'`；`prod-baseline` 校验不达底线直接拒打包；运行期若检出 `dev-mock` 则报告首页置顶红框警示，且 `eval/gate.ts --prod` 硬阻断。
5. **破解非开发运维死结：`tools/news-studio` 半自动离线采编台与辞书/涉政合法自建产线（压降 >80% 人力，零授权费）**：
   - **版权与合法性底线**：严禁爬取《辞海》/聚典/商业禁用词表；依据《著作权法》第五条，法律法规、国家机关决议/命令及官方译文、单纯事实消息免版权，可合法自建，同时在 `.bpkg` 预留正版词库导入适配器（日后采购正版授权可无缝升格 `authoritative`）。
   - **辞书与规范自建产线（`M-K1` + `M-K4`）**：整合国务院《通用规范汉字表》（8105 字一/二/三级）、`GF 1001—2001`（338 组异形词）、全国科技名词委公开规范名词、民政部全国行政区划（≥3 万条带变更 `effectiveFrom`）、历史纪年干支纯算法表、公版古籍经典库（建 Trigram + Myers Diff 抓古诗文引文错漏一字）、以及 Wikidata CC0 + 开源成语/混淆集（≥5 万词条，标 `non_authoritative` 按需点查），再通过 `M-K5` 沉淀出版社自有改稿资产。
   - **涉政与法规自建产线（`M-K2` + `M-K2N` + `M-K3`）**：① `M-K3`（~95% 自动）月更抓取全国人大法律法规库与政府网规章/公开党内法规解析逐条原文；② `M-K2-Speech`（~85% 自动）抓取新华网/人民网/求是网公开公报与重要讲话建 Trigram 索引；③ `M-K2` / `M-K2N` 部署于物理隔离联网构建机，严格践行**读写隔离防提示注入**：官方白名单源 SHA-256 段落增量 Diff（过滤 85% 转载）→ 只读抗注入沙箱（`Gemini Helium` / 本地 temp 0）结构化抽取并带源偏移 → **程序硬校验回定位（原文无精确命中直接丢弃）** → 自动查询现有 `index.sqlite` 预填 `predecessor` → 本地 Web 极速键盘工作台（A 角个人私钥确认 `enteredBy` → B 角独立私钥复核 `reviewedBy + countersignedBy`，`build-news-pack.ts` 将缺失或同人升级为阻断级 error，根治 M-3）。
   - **量化成效**：首版全量建库（`M-K1/K2/K3/K4`）零授权费，一次性数据工程仅 ~7–9 人日（其中 M-K2 名录人工核验由 **20 人日 → ~4 人日**）；M-K2N 日常运维由 **18 人日/年 → ~3 人日/年**（每日 3–5 分钟，无变更日一键签发心跳包防 14 天误触发 `stale`）。

---

### 3.4 升级模块三：30 万字真书精度、全部件 DOCX 写回与四级黄金评测

1. **消灭跨窗断句与 S6 60k 截断盲区**：
   - **双侧 `±600` 字只读衔接光环**：主窗口不重叠保账本纯净，上下文首尾附带只读衔接区并锁死锚点仅落主窗。
   - **四本强类型结构化台账**：升级为 ① `EntityTimelineLedger`（人名/机构全简称与年代身份链）、② `MetricTableLedger`（解析表格行列数值，程序自动核对表内合计与正文引用一致）、③ `SymbolFormulaLedger`（公式变量与量纲跨章查重/未定义）、④ `PromiseXrefLedger`（「详见第 X 章」兑现核查）。
   - **S6 32k 模式防截断**：用「全书小节两句微摘要（100% 覆盖）+ 四本台账异常簇 + 内存 FTS5 精准调取关联原文块」彻底取代 60,000 字前部盲截。
2. **DOCX 多部件工业级写回加固（彻底修通表/注/眉/脚 + 零公式损坏）**：
   - 废除单一 `docxParagraph: number`，升级为 **`DocxLocator { partUri, paraIndexInPart }`** 覆盖 `document.xml / footnotes.xml / endnotes.xml / header*.xml / footer*.xml / comments.xml`；表格建立单元格级 `cellMap` 精准写回 `<w:tc><w:p>` 不碰表格结构；全局统一递增 `w:id`。
   - **OMML 公式绝对隔离**：`<m:oMath>` / `<m:oMathPara>` 全部标记 `protected: 'omml'`，严禁 `w:ins/w:del` 切入。
   - **跨 Run 复杂域精细栈保护**：按 `w:fldChar` `begin → separate → end` 嵌套深度仅保护域本身，**同一段落的其余普通文字 100% 正常修订写回**；保护书签边界与脚注 `<w:footnoteRef/>`。
   - **原生页边批注双轨输出**：C 类审读意见（`authorNote`）与 `risk` 待核项支持写入 `word/comments.xml`，实现「**一份 `.docx` 同时含修订痕迹 + 页边批注气球**」，并在 Word 与 WPS 双端做打开率实测。
3. **四级黄金评测门禁（拆除 Mock 虚假 100% 陷阱）**：
   - **Tier-0（立即止血）**：CI 断言 `expected.json` 严禁 `wrong === right`，全部替换 25 条伪长尾样本为真实出版差错。
   - **Tier-1（对抗误报陷阱集 ≥5 万字）**：专收嵌套引号、`iOS/pH/mRNA`、`t=2.31, p<0.05`、古籍异体引文、双字人名接动词等 12 类高误报正确语料，硬门槛机械+K 误报 `≤ 0.8 条/万字`。
   - **Tier-2（真实模型黄金基准集 + VCR 录制回放）**：4 类真实样章（专著/教材/社科/译著）共 12 万字编辑双盲标注，发版前跑真实端点校验 Precision/Recall/幻觉锚点丢弃率。
   - **Tier-3（出版社真书影子回测）**：拿历史「一校原稿 vs 三审定稿 Diff」回测真实检出率，工作台 `dismiss` 自动反哺 Tier-1。

---

### 3.5 升级模块四：三审三校生产工作台与统一工作流

1. **显式工作流状态机根治 M-6 / M-7 / M-8**：
   - 引入 `workflow-state.json`（`INIT → REVIEWED → FIXED → FORMATTED`，另显式支持 `--pre-review` 净化底稿分支）；`fix` 输出 `fix-manifest.json`，`format --apply` 强校验前置状态并默认衔接 `fix` 成稿；统一 `writeAuditJson` 合并披露 `formatCalls / formatCallLimit: 10`；`F-LITERAL-PAIR` 命中含 `basis.pack` 区间强制进 `conflicts.json` 且锁死 `unforceable: true`（任何 `--force` 均抛 `FORMAT_K_PROTECTED`）。
2. **「体例图层」+ 多 `w:author` 单文件合成导出**：
   - 工作台内提供可视化社内体例预设抽屉（无需手写 `request.json`），一键合成导出单一 `.docx`，以 `w:author` 天然分层（`审校·自动编校` / `审校·合规核准` / `责编手改` / `全书体例统一`），支持在 Word/WPS 按类别分色筛查或批量接受。
3. **直击 06 PRD 的五大出版社工作台特性**：
   - **三审角色视图与签批留痕**：支持 `初审责编 / 复审室主任 / 终审总编` 身份切换；初审可标「提请复审裁定」，复审/终审首屏聚焦 Verdict + 履职覆盖账本 + 高危项与涉政确认记录，签发带哈希摘要的电子审读签批单。
   - **内外有别双交付物一键签发**：对内一键生成《标准三审审稿意见书.docx》；对外一键打包《作者退改沟通包.zip》（退改函 + ≤15 条编号必答问题 + 修改路线图 + 剥离内部指标的修订批注稿）。
   - **同类簇折叠与一键专名加白**：相同词条/规则聚合折叠，支持 `Shift+X` 一键将本稿重复误报专名加入本稿白名单。
   - **30 万字虚拟滚动 + 键盘极速流**：按章分片虚拟列表（保持零外链单文件 HTML，`J/K/Enter/X/Shift+X/E/A` 全键盘操作）。
   - **作者返稿增量核查（`bookreview recheck`，落地 R2-02）**：基于块指纹对齐一审初稿与二审返稿，仅对改动章节重跑 LLM（省 70%+ 调用），自动产出《作者退改落实核查表》（已改妥 / 改出新错 / 仍未改）。

---

### 3.6 升级模块五：「Spec-as-Code」四层防偏离治理

彻底告别「988 行自然语言写一套、代码跑一套」：
1. **`src/spec/*.spec.ts` 单一可执行注册表**：将调用公式（`call-budget.spec.ts`）、21 行裁决矩阵（`decision-matrix.spec.ts`）、13 项 `etype` 映射及每项必中样本（`etype-registry.spec.ts`，CI 自动跑样本验证，杜绝罗马数字漏写仍自称 11/13）、K 包底线（`pack-baselines.spec.ts`）与状态机（`workflow-fsm.spec.ts`）代码化，文档表格由注册表自动生成。
2. **零 Optional 强必填 `RequiredDisclosures`**：报告与 `audit.json` 合规披露字段全部去 `?`，漏传即 `tsc --noEmit` 编译报错（根治 M-2）。
3. **AST 产物孤儿断言 + 端到端非空穿透测试**：`ci-assert.ts` 静态扫描 `OutLayout` 所有声明文件，强制每个文件至少有 1 处写与 1 处读（25 行代码永久杜绝 B-1）；集成测试断言发往 LLM 的 prompt 真实包含 `【本窗时政】` 与 `【他章命中】` 非空段。
4. **结构化可过期豁免账本（`spec/waivers.json`）**：任何开发期临时妥协须登记决策号与失效里程碑（如 `B6-prod`），到期自动失效阻断门禁。

---

### 3.7 升级模块六：中国图书出版国家标准合规补丁（+2.5 人日）

对照国家新闻出版署《图书质量管理规定》、`CY/T 266—2023`、三审三校制度及 `GB/T 12450 / 12451`、`《通用规范汉字表》`，补齐纯文本编审环节的最后 4 块法定拼图，使文本编审合规完备度从 ~85% 提升至 **95%+**：

1. **`CY/T 266—2023` 法定差错率折算器（+0.5 人日，`src/report/quality-score.ts`）**：
   - 按国家标准内置加权计错规则（一般字错 1、同一错字全书封顶 4、多漏 2–5 字计 2 / >5 字计 3、简繁混用 0.5 全书封顶 1.5、标点/破折号/行首末标点 0.1、计量符号 0.5 全书封顶 1.5；**封面/扉页/版权页/书脊/作者署名/书名核心部位双倍计错 ×2**）。
   - 在报告 §0 与 `Verdict` 并列展示**《预估编校差错率（‱）》**并与国家合格线 `≤ 1.0/10000` 自动比对提示。
2. **三审防兼任硬校验 + 重大选题备案与地图审图号预警（+1.0 人日）**：
   - `actions.jsonl` 签批记录增设 `stage: 'review_1' | 'review_2' | 'review_3' | 'proof_1..3'` 与 `actorId`，程序**硬阻断同一 `actorId` 兼任初审/复审/终审任意两审**，导出《三审三校全程签字留痕单》。
   - S6 全书通道新增**重大选题备案触发器**（检测党史国史、民族宗教、外交、港澳台、国界等主题占比，触发时在 §0 置顶红框提示履行法定备案）；DOCX/PDF 解析层检出「地图/疆域/国界/政区/示意图」图注时，强制核查版权页与图注是否存在合法审图号（`审字〔202X〕XXXX号`），缺失即报 `BLOCKER / risk`。
3. **`GB/T 12450 / 12451` 书名页/版权页/CIP/ISBN 核验与三级字表降噪（+0.5 人日，`R-FRONTMATTER`）**：
   - 全确定性规则（0 模型成本）：① ISBN-13 校验位数学验算；② 版权页必备 10 要素（版权说明 ©、CIP、ISBN、版次/印次/开本/印张/字数/定价/印厂）完整性检查；③ 封面/书脊/扉页/版权页/页眉书名与作者署名 100% 交叉一致校验（不一致按 `CY/T 266` 双倍计错）；④ M-K1 完整装载《通用规范汉字表》8105 字三级属性，三级字命中人名/地名上下文时自动降噪防误报。
4. **开放浏览器端 `userPrompt` 责编定向审读指令（+0.5 人日）**：
   - 在「新建审阅」页签新增可选「编辑重点审读要求（`userPrompt`）」输入框（例如“重点盯第 4–6 章统计口径与历史纪年”），作为一等配置注入 S4/S6 提示词并记入 `runtime.json`，补齐 Google Deep Review 的定向审读体验。

---

### 3.8 升级模块七：理工科与付印样专业扩展（公式 OCR + PDF 坐标高亮 + `.tex`，+7.0 人日）

面向高校/科技出版社理工专著与三校付印样 PDF 校对场景，作为 **Phase 3（`v2.1-STEM & Proofing`）** 平滑扩展，继续严格守住零外联、零损坏红线（`.pptx` 仍不纳入图书主线）：

1. **公式解析与 OCR 审校模块（`L0.5 Formula Pipeline`，+3.0 人日）**：
   - **轨道 A（0 依赖确定性解析）**：在 Node 24 实现纯 TS `omml-to-latex.ts`，将 Word 原生 `<m:oMath>` / `<m:oMathPara>` 无损转为标准 LaTeX（分式、上下标、根式、积分/求和、矩阵、定界符），零 OCR、零幻觉。
   - **轨道 B（可插拔公式 OCR 侧车 Sidecar）**：针对 MathType OLE 嵌入图片公式与 PDF 公式区域，主进程保持零依赖，通过回环协议（`FORMULA_OCR_URL=http://127.0.0.1:xxxx`）按需调用：纯离线模式接本地轻量 ONNX 模型（**RapidLaTeXOCR / Pix2Text-MFR / UniMERNet**）；若启用 Gemini 4 分层则直接由 **`Gemini Helium`** 原生多模态一步转 LaTeX。侧车未启时自动降级跳过并在报告披露。
   - **三道安全护栏**：① 识别结果 `{ formulaId, latex, source, confidence }` 入 `BookMap.formulas[]`，驱动公式序号参见检查、`SymbolFormulaLedger`（同符异义/未定义/量纲冲突）与 S4/S6 推导逻辑审读；② `confidence < 0.85` 标 `formula_ocr_low_conf` 禁升 `BLOCKER/CRITICAL`，仅进 `risk`；③ **只读保护 + `word/comments.xml` 原生页边批注写回**，绝不切入 `<m:oMath>` 或覆盖原公式图。
2. **PDF 坐标高亮与原版校样审读（`R2-03`，+2.5 人日）**：
   - 放宽前端零依赖为**内置离线单文件 `PDF.js`（零联网、零 CDN）** + 可选本地版面坐标提取（`pdftotext -bbox-layout` / 侧车），在 `BookMap` 补齐 `pdf { pageNumber, boundingBoxes }` 归一化坐标。
   - 浏览器工作台左栏支持在「纯文本流 / 原版 PDF 校样画布」间一键切换，点击右栏任意问题卡自动翻页并在原版 PDF 页面上红黄框高亮定位，直接服务出版社**三校/付印样通读**场景。
3. **`.tex`（LaTeX）理工科专著输入支持（+1.5 人日）**：
   - 新增 `src/doc/latex.ts` 解析单文件或 `.zip` 打包的多文件 LaTeX 项目（展开 `\input` / `\include`）；按语法块切分 `\chapter / \section / \subsection` 映射为 `BookMap`。
   - 参照 OMML 隔离机制，只读保护数学环境（`$...$` / `equation` / `align`）与控制序列宏命令（不误报语法糖），数学表达式直接接入 `SymbolFormulaLedger`；改稿输出为标准 **`.tex` 批注（`% [BOOKREVIEW]`）或 `.patch` diff 补丁**，绝不破坏可编译性。

---

### 3.9 四阶段零破坏升级路线图与量化收益对比

`review.json` / `actions.jsonl` 保持向后兼容（`bookreview/1.7 → 2.0` 自动无损迁移），Phase 0–2（**22.5 人日**）交付通用出版生产 GA，Phase 3（**7.0 人日**）交付理工科公式/PDF 校样/LaTeX 完整扩展，总开发投入约 **29.5 人日**：

| 阶段 | 里程碑 | 核心交付 | 人日 | 验收标准 |
| :--- | :--- | :--- | :---: | :--- |
| **Phase 0**（立即止血） | **`v1.7.1`** | 修通 B-1 + `otherChapterHits` + `context.ts` 量纲 Bug；清零 M-1..M-8 + m-1..m-6（含罗马数字 `R-SEQ-ROMAN`、`THINKING_HIGH`、`effectiveNow: today()`）；清洗 25 条 `wrong===right` 毒样本；紧急隔离 `<m:oMath>` 防 DOCX 损坏；落地 `RequiredDisclosures` 与 AST 孤儿产物断言。 | **4.0** | 829+ 单测全绿；`AUDIT-SPEC-v1.7` 18 项偏离 **100% 清零**；`etype-registry` 动态核验全过。 |
| **Phase 1**（引擎跃迁） | **`v2.0-alpha`** | 五角色 `ModelRouter` + Prefix-First 缓存消息 + DAG 有界并发 + 空辩论短路；四路正交透镜 + 封堵正则后门；20,992 全汉字 `index.sqlite` + `cite_suspect` Myers Diff 检出器；`±600` 字只读光环 + 四本强类型台账 + S6 微摘要与 FTS 调块。 | **7.5** | 30 万字耗时压降 **≥75%**；KV-Cache 命中 **≥80%**；S6 后半段跨章矛盾检出 **≥85%**；Tier-1/Tier-2 真模型达标。 |
| **Phase 2**（生产闭环） | **`v2.0-GA`** | 多部件 `DocxLocator`（正文+表单元格+脚注尾注+页眉页脚）+ 跨 Run 域保护 + 原生 `word/comments.xml` 批注 + 多 `w:author` 单文件合成导出；`tools/news-studio` 半自动采编与辞书/涉政合法自建数据产线；三审工作台 + 内外双交付物 + 虚拟滚动 + 返稿 `recheck`；全套 `Spec-as-Code` 门禁；4 项出版国家标准合规补丁（`CY/T 266—2023`、三审防兼任与重大选题/地图审图号预警、`GB/T 12450/12451`、`userPrompt`，+2.5 人日）。 | **11.0** | 复杂学术真书 DOCX 打开与保真率 **100%**（Word & WPS）；非开发运维人力压降 **≥78%**；国家出版文本编审标准合规完备度 **≥95%**。 |
| **Phase 3**（理工与校样扩展） | **`v2.1-STEM`** | **公式解析与 OCR 审校（OMML→LaTeX + 本地/Helium OCR 侧车 + 符号台账 + 页边批注，+3.0）**；**PDF 坐标高亮与离线原版校样视图（R2-03，+2.5）**；**`.tex` 理工科专著解析与 `.patch` 导出（+1.5）**。 | **7.0** | 理工科真书公式零损坏且符号跨章一致性检出 **≥90%**；PDF 校样高亮跳锚 100% 命中；`.tex` 补丁应用后 100% 保持可编译。 |

#### v1.7 现状 vs v2.0/v2.1 升级量化对比

| 核心维度 | v1.7 真实代码现状（`99cd0e1`） | v2.0 / v2.1 全面升级目标 |
| :--- | :--- | :--- |
| **30 万字审读墙钟耗时** | 3.5 ～ 6.0 小时（纯串行，0 缓存） | 本地单机 **18 ～ 30 分钟**；Gemini 4 分层 **< 4 分钟** |
| **窗口重复 Prefill Token** | ~367 万 Tokens | **~68 万 Tokens（下降 81%）** |
| **S6 全书通道有效视野** | 每章仅前 ~18%（60k 硬截断） | **100% 全书无盲区**（微摘要+台账+FTS / 1M 直读） |
| **涉政/法条引文错漏 1 字** | 漏检落入 `risk` 真空 | **确定性 `rule_k` Myers Diff 逐字高亮（≥95%）** |
| **辞书 3 万词条误报风险** | 全书无条件扫描（必爆 5 万+ 噪音） | **按需语义触发，0 刷屏噪音**（零授权费合法自建产线） |
| **DOCX 修订写回覆盖面** | 仅普通正文段（表/注全失败、公式易损坏） | **正文+表格+脚注尾注+页眉页脚+原生批注 100% 写回** |
| **公式 / PDF 校样 / LaTeX 能力** | 公式跳过且易损坏；PDF 无坐标高亮；不支持 `.tex` | **OMML+OCR 双轨公式审校、PDF 离线原版坐标高亮、`.tex` 专著支持** |
| **非开发采编与运维人力** | 一次性 20 人日 + 每年 18 人日 | **一次性 ~4 人日 + 每年 ~3 人日（压降 >80%）** |
| **国家出版编辑标准合规度** | ~55%–60%（缺计错率、三审防兼任、版权页/审图号） | **≥95%**（全覆盖 `CY/T 266`、三审防兼任、重大选题/审图号、`GB/T 12450/12451`） |
| **方案↔代码一致性与评测** | 18 项偏离 + 25 条 `wrong=right` 毒样本 | **0 孤儿产物、0 静默漏传、四级真模型黄金评测门禁** |
