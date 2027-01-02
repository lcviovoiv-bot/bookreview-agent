# D-117 · 全仓审查缺陷修复流水账（三轮：修复 → 独立复审 → 修复 → 独立复审 → 修复 → 终审）

> 对应审查报告：`docs/AUDIT-FULL-2027-01-01.md`（基线 `6a534ee`）。决策记录：`docs/DECISIONS.md` D-117 / D-117 补。

## 轮次总览

| 轮 | 内容 | 提交 |
| --- | --- | --- |
| 审查 | 8 路只读全仓审查（2 BLOCKER / 1 CRITICAL / 多条 MAJOR…）→ AUDIT-FULL 报告 | `97a214c`、`cb9116d` |
| 修复 1 | 审查报告全部 F 项修复（仲裁锚点同源、聚类确定性、ReDoS、机械规则、解析、viewer、LLM/包、门禁/数据、审计…）+ `tests/d117-fixes.test.ts` | `00f74cc`、`02dbb27` |
| 复审 2 | 3 路独立复审（r2-fuse-mech / r2-viewer-llm / r2-runreview-doc-gate） | — |
| 修复 2 | r2 复审全部缺陷（1 BLOCKER + 若干 MAJOR/MEDIUM/LOW） | `64305fd` |
| 复审 3 | 3 路独立终审（r3-fuse-mech / r3-viewer-llm / r3-pipeline） | — |
| 修复 3 | r3 终审残留（1 BLOCKER：D-104 收缩候选投票锚点；MAJOR：整句改写漏判；及 MINOR/LOW）+ 文档归档 | 本提交 |

## 修复 1（第一轮）——审查报告 F-01…F-18

- 仲裁：F-01 多数投票文本作用于得票候选自己的锚点区间；F-02 整句改写不收窄到 note；F-09 聚类并查集（顺序无关）；F-10 `agreed` 重新定义；F-11 通道门槛 `windowLaneCount ≥ 2`。
- 机械层：F-03 邮箱正则 lookbehind（40k 字符 989ms→0ms）；F-12 `R-SPACE-REDUNDANT` 幂等、`R-DATE-FORMAT` 真实日历日期、`R-PUNCT-WIDTH` 中英双语豁免、`R-NUM-THOUSAND` 概数豁免、`C-NUMBERING` 按单位分流域、`R-QUOTE-CURLY` 英文单词保留直引号、`parseTsv` 剥 BOM。
- 解析：F-13 docx 块级 `mc:AlternateContent` 取首分支、PDF `/Title` 只认 Info 字典、`resolveQuote` 不切半代理对。
- 流水线：F-14 exhaustive 降路窗口不落完成检查点 / 进 unfinished+unknowns / `blocksWithPass4` 真判 / `--resume` 重跑。
- viewer：F-04 baseUrl 覆盖限同源；F-05 CSRF 简单类型需 Origin；F-15 上传 64 MiB、LAN 令牌、`applyInput` 先验 sha、`/api/learned/*` requireLoaded、工作流单调、EADDRINUSE 包装。
- LLM/包：F-06 截断 JSON 不接受；F-07 凭据脱敏（`src/util/url.ts`）；F-16 guardUrl protocol/userinfo、response_format 收紧、`manifest.sha` 只允许三内容成员、trust 链校验、zip 边界、版本 NaN、`probeOk` 布尔、`continue` 复核。
- 门禁/数据：F-08 `installPack` 清旧版、`gate --prod` 按 index 取当前版本、`requiredProdPacks`=4 基线包（M-K2N 非必备）、M-K3 重建复核、登记 **W-005**（M-K3 dev-mock/17,294<28,387 豁免，B6-prod 到期）。
- 审计：F-17 stats 数字/枚举校验；F-18 重复导出不重复追加 `batch_adopt`。

## 复审 2（r2）发现 → 修复 2（`64305fd`）

| 复审线 | 发现 | 修复 |
| --- | --- | --- |
| r2-fuse-mech | **[BLOCKER]** `isWideSliceRewrite` 误伤真实 PROOF 局部改法（句尾/句首 right 共享上下文 → 锚点不收窄、整句被 right 顶替） | 改 `decideNoteEdit`：按 note 相对 prefix/suffix 判整句改写；PROOF 局部改法恒收窄到 wrong |
| r2-fuse-mech | [MAJOR] `agreed` 按候选条数计（可 > passes） | `agreed` 按 `pathLabel` 路数去重、≤ passes；`windowPasses` 留痕 |
| r2-fuse-mech | [MAJOR] `R-PUNCT-WIDTH.hasChineseNearby` O(n²)（`'!?'*20000` 26s）、`R-BRACKET.parentOf` O(P²)（3 万层 4.5s） | 线性预计算 + 栈扫描（现 40k 标点 6ms / 3 万层 26ms，r3 再补空白/内容前缀和） |
| r2-fuse-mech | [MINOR] 概数豁免过宽（1500 多米诺/3000 几何题/5000 来稿/3000 余杭区被误豁免） | 概数词须后接量词/单位/标点（r3 补 米/万/亿/斤/克… 并排除 多米诺） |
| r2-fuse-mech | [MINOR] 英文引语只认字母+空格（don't/e-mail/Hello, world/café 仍被改弯引号） | 英文内容正则允许撇号/连字符/重音/常见标点（含数字/斜杠的 GB/T 7714 仍改） |
| r2-fuse-mech | [MINOR] 半角标点链只转一半（`中文,!English` → `中文，!English`） | 整链前瞻（r3 改为 `nextNonChain` 预计算，无 256 上限） |
| r2-fuse-mech | [MINOR] 无 path 候选算窗口级路 / `C-NUMBERING` 文案不按单位 | `unknown` 不计窗口级路（r3 进一步不计 passes/agreed）；文案按单位 |
| r2-viewer-llm | [MAJOR] LAN 令牌在 `--host <LAN IP>` 时不启用 | `lanMode = 非回环即启用`；三种绑定实测匿名 401 / 带 token 200 |
| r2-viewer-llm | [MAJOR] `review --base-url user:pass@…` 的 runtime.json 仍带 userinfo；非法 URL 回退不剥 | `defaultRuntime` 脱敏；非法 URL 回退按「scheme:// 到最后一个 @」剥（r3 #2 补强） |
| r2-viewer-llm | [MEDIUM] `--host ::` 生成畸形 URL | IPv6 方括号；`openUrl` / `url` 分离（r3 #3 通配绑定 openUrl 用 127.0.0.1+token） |
| r2-viewer-llm | [MEDIUM] 回环默认模式无 Host 校验（DNS rebinding 残余） | 回环模式 Host 必须回环，伪造 Host/同源 Origin → 403 |
| r2-viewer-llm | [LOW] baseUrl 覆盖 sameHost 不比 protocol；response_format 否定词缺；`__proto__` 绕过；redact 误伤 `?email=a@b`；actionsWarning 未进动作响应；`?token=` 空串不回退 | 逐项修复（协议一致 / 否定词表补全 / `Object.hasOwn` / 排除 `?#` / 7 个动作响应带 actionsWarning / 空串回退 header） |
| r2-runreview-doc-gate | [中] `reviewedWindows` 负数（按轮条目减窗口数） | 按窗口去重计 |
| r2-runreview-doc-gate | [中] 旧 partial 检查点在 exhaustive `--resume` 永不被重跑 | 视为 miss 重跑并覆盖 |
| r2-runreview-doc-gate | [低] 降路被写成「触顶/未评审」；PDF 嵌套括号截断；installPack 只清一个旧文件；docx 块级 `txbxContent`；D-117 文档缺失 | 措辞改「降路 / 触顶 / 中止，未计为 4 路覆盖完成」；平衡括号读取；清同 packId 全部旧版（r3 #2）；支持 txbxContent；补 D-117 文档 |

## 复审 3（r3 终审）发现 → 修复 3（本提交）

| 复审线 | 发现 | 处理 |
| --- | --- | --- |
| r3-fuse-mech | **[BLOCKER]** F-01 在 D-104 收缩路径仍失效：非长尾语义候选的 unit 锚点被 D-104 收到差异子串（如「既把」），但 `suggestedEdit.text` 是整句替换 → 投票把整句贴到 2 字锚点、确认后正文重复 | 投票的「替换区间」改按候选契约取：非长尾候选用整个 quote 区间（除非带 note 且 unit 已收窄到 note）；长尾用 unit 锚点。新增 r3 回归测试（V3 场景） |
| r3-fuse-mech | **[MAJOR]** 整句改写漏判（改写开头 / 句首 1 字 / 前后都改写 / note 后仅句末标点…）仍重复上下文 | `decideNoteEdit` 增：prefix ≥1 字开头、句末标点 + 同起判定（同起→锚点并入句末标点；不同起→整句改写）、病句（重复标点/句号接逗号）检测。r3 探针 W3/W4/W5/W6 均整句锚点、L1–L10 局部改法不变 |
| r3-fuse-mech | [MINOR] 概数白名单缺 米/万/亿/斤/克/升/平方米/毫升 等 | 补齐并排除「多米诺」 |
| r3-fuse-mech | [MINOR] `chineseNearbyFlags` 长空白段 O(k²)；`R-BRACKET` 仍 O(P²)（每对 slice content）；标点链 256 上限；`unknown` 仍计 passes/agreed；编号文案「首个编号回为…」 | prevNS/nextNS 预计算（3 万空格 5ms）；contentHasCjk/authorYear 前缀和（3 万层 26ms）；`nextNonChain` 预计算（无上限）；`unknown` 不计 passes/agreed/claimLabels；文案改「首个${un}编号为…」 |
| r3-viewer-llm | [中] viewer `/api/spec`、`/api/user-prompt` 的 runtime 回退对象把带 userinfo 的 `llmBaseUrl` 写入 `.workspace/runtime.json` | 两处回退改 `baseUrl: stripUrlCredentials(llmBaseUrl)`；实测 runtime.json 不含密码 |
| r3-viewer-llm | [低] 非法 URL 的文本回退正则对密码含 `? # / @` 仍泄漏 | `stripUrlCredentials` catch 分支按「scheme:// 到最后一个 @」剥；实测 `http://user:pa?ss@127.0.0.1:99999/v1` → `http://127.0.0.1:99999/v1`，doctor stdout/runtime/stderr 无密码 |
| r3-viewer-llm | [低] 通配绑定（0.0.0.0 / ::）的 `openUrl` 是 `http://0.0.0.0:port/?token=…` 而非回环 | `openUrl` 对 `isAny` 用 `http://127.0.0.1:${port}/?token=…`；`lanUrls` 仍内网 IP + token；具体 LAN IP 用 LAN 地址 + token |
| r3-pipeline | **PASS**（4 项低/观察）：纯 `64305fd` 漏带工作树修复导致 ci-assert 20/21（已修 no-external-url 并随本提交）；installPack 孤儿旧版未清；STATUS 未更新；D-117 数字漂移 | 已修 no-external-url、installPack 清全部同 packId 旧版、STATUS/DECISIONS 更新、测试数同步 |

## 终态门禁（本提交实测，2027-01-02）

- `node tools/typecheck.ts` → 0 错
- `node --test tests/*.test.ts` → **1350/1350 PASS**（含 `tests/d117-fixes.test.ts` 18 条）
- `node eval/ci-assert.ts` → 21/21 ok
- `node eval/gate.ts` → 10 步全 PASS
- `node eval/gate.ts --exhaustive` → 11 步全 PASS
- `node eval/gate.ts --prod --packs packs-prod --skip-e2e --skip-eval --skip-phase1` → PASS（prod-profile：4 包通过，3 个达首版底线，M-K3 凭 W-005 披露豁免）
- 复审 3 结论：r3-pipeline **PASS**；r3-viewer-llm 3 项已修；r3-fuse-mech 1 BLOCKER + 1 MAJOR + 6 MINOR/LOW 已修（W7/W8「quote=wrong 但 right 为带句外主语整句」属模型候选自身不一致，按 PROOF 契约 right 替换 wrong，记录为边界）。

## 遗留（如实披露，非本轮可修）

- ~~**W-005**：M-K3 真实数据源现行有效 17,294 < 28,387、dev-mock、凭 W-005 豁免~~ → **已由 D-118 关闭（2027-01-02）**：接入官方三源（国家法律法规数据库官方 API 17,388 + 国家规章库 10,517 + 国家行政法规库 603 = 28,508 ≥ 28,387），重建 `M-K3-1.0.1.bpkg`（prod-baseline，56,566 条）并删除 W-005；prod 门禁 PASS 且无豁免放过。
- **W-007 类边界**：PROOF 候选若 `quote === wrong` 而 `right` 含 quote 之外的整句改写（如 `该书深受读者欢迎。` 只 quote `深受读者欢迎。` 但 right `这部作品广受读者青睐。`），按契约 right 替换 wrong → 语义由模型候选自身一致性决定。
- 发行方动作（Windows/WPS 冒烟、法务审阅、robots 核对）见 `docs/RELEASE-RISKS.md`。
