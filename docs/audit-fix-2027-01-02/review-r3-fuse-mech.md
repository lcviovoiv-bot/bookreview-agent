FAIL

审查对象：`/Users/flunent/BookReview` @ `64305fd`。四个目标文件（`src/fuse/arbitrate.ts`、`src/mechanical/rules/punctuation.ts`、`src/mechanical/rules/style.ts`、`src/mechanical/checkers/numbering.ts`）与 `tests/d117-fixes.test.ts` 相对 HEAD 的 `git diff` 为空（即 64305fd 版本，mtime 10:56–10:58，早于本次审查 11:01 开始）；只读审查，未改仓库。审阅期间工作树出现他人在 `docs/STATUS.md`、`docs/DECISIONS.md`、`src/pack/load.ts`、`src/util/url.ts`、`src/viewer/server.ts` 的未提交改动（共 5 文件，不属本轮范围；全量测试是在该状态下跑的，仍 1347 pass）。
实验脚本：`/tmp/r3-exp/fuse.ts`、`/tmp/r3-exp/punct.ts`、`/tmp/r3-exp/rules.ts`；新旧差分基线为 `/tmp/r3-exp/old-repo`（`02dbb27` 的 `git archive` 快照）。旧探针 `/tmp/r2-exp/e1_wide.ts`、`e2_agreed_gate.ts`、`e5_redos.ts`、`e6_rules.ts`、`e7_misc.ts`、`e8_agreed_audit.ts` 已在本提交上复跑。

## 缺陷清单（按严重度，共 8 条）

### 1. [BLOCKER] F-01 仍可复现：投票把「整句替换文」贴到 D-104 收缩后的 2 字锚点，确认后正文重复
- 文件:行：`src/fuse/arbitrate.ts:1267-1349`（`unitOf` / `spanSlice` / 目标 span / `base.suggestedEdit`），关联 `src/fuse/arbitrate.ts:266-292`（D-104 收缩）
- 描述：投票循环用 `unitOf(s)`（已收窄的 unit 锚点）作为票的 span，但非长尾语义候选的 `suggestedEdit.text` 按 verifier 契约是「替换整个 quote」。D-104 在 `resolveCandidateAnchor` 里把这类候选的 unit 锚点缩到差异子串（如「既把」），`text` 却仍是整句；计票只校验 `se.text !== spanSlice`，未校验 `text` 是否真能替换 `sp`。两路语义候选同文本得票 ≥2 后，`targetSlice` 取到 2 字窄 span、`bestText` 是整句 → `ownAnchor`=窄 span、`base.suggestedEdit={text:整句, note:窄词}`，与原 F-01 同类（不是「text 替换得票候选自身锚点」）。
- 证据（`/tmp/r3-exp/fuse.ts` V3/V3b/V3c；文本与候选形态同 `tests/fuse.test.ts:1832` D-104 测试 B，仅给 proof 补上生产 PROOF 必带的 `candidateType`）：
  - 块文本：`审稿结论应为“退修”，既把稿件退还给作者进行修改。`
  - PROOF 长尾候选：`quote=既把, wrong=既把, right=即把`；verifier#1/#2（或 #1–#3）：`quote=既把稿件退还给作者进行修改, suggestedEdit={kind:'replace', text:'即把稿件退还给作者进行修改'}`（无 note）。
  - 输出：`span=[11,13) "既把"`、`note="既把"`、`text="即把稿件退还给作者进行修改"`、`actionPolicy=confirm / confirmState=pending`。按 `export-from-actions` 的 slice+text 语义确认后 → `审稿结论应为“退修”，即把稿件退还给作者进行修改稿件退还给作者进行修改。`（「稿件退还给作者进行修改」重复）。
  - 最小形态：窄 proof + 仅 2 路 verifier 整句 replace 即触发（V3b）；PROOF 无 right、只标错字（无 `suggestedEdit`）同样触发（V3c）。
- 建议：票的 span 用「候选原始 quote 区间 / `text` 真正替换的区间」（或把 D-104 收缩候选的票文本同步裁到差异段），计票前校验 `text` 能替换该 span。

### 2. [MAJOR] `isWholeSliceRewrite` 漏判：整句改写只要未逐字保留完整 prefix 或完整 suffix（≥2 字）就仍被当局部替换，确认后上下文重复/双句号
- 文件:行：`src/fuse/arbitrate.ts:243-249`（判定），调用 `src/fuse/arbitrate.ts:258-264`、`1225-1236`
- 描述：判据只认 `prefix.length>=2 && text.startsWith(prefix)` 或 `suffix.length>=2 && text.endsWith(suffix)`。整句改写的 `text` 若改写了句首（不再 startsWith 原 prefix）、句末上下文只有 1 字标点（suffix 常为 `。`，不满足 ≥2）、句首仅 1 字 prefix、或前后都改写 → 全判 false → 锚点收窄到 note，整句 `text` 贴进 note。另 `note===slice` 时直接 `return span`，不做整句判定，带 quote 外上下文的整句 `right` 也会贴进短 quote。
- 证据（`/tmp/r3-exp/fuse.ts` W3–W8；`/tmp/r2-exp/e1_wide.ts` 的 B 同样复现）：
  - W3 `这一观点值得商榷。`（quote=整句, wrong=`值得商榷`, right=`该看法有待进一步论证。`）→ `span=[4,8) "值得商榷"` → 确认后 `这一观点该看法有待进一步论证。。`
  - W4 `这一观点值得商榷。`（wrong=`这一观点值得商榷`, right=`该看法有待进一步论证。`）→ `span=[0,8)`，suffix 仅 `。` → `该看法有待进一步论证。。`
  - W5 `他深受读者欢迎。`（wrong=`深受读者欢迎`, right=`他广受读者欢迎。`）→ prefix 仅 1 字 `他` → `他他广受读者欢迎。。`
  - W6 `这一观点值得商榷，需要讨论。`（wrong=`值得商榷`, right=`该看法有待进一步论证，值得重视。`）→ `这一观点该看法有待进一步论证，值得重视。，需要讨论。`
  - W7/W8 quote=wrong=`深受读者欢迎。`/`深受读者欢迎`、right=`这部作品广受读者青睐。` → `该书这部作品广受读者青睐。`/`该书这部作品广受读者青睐。。`
- 对照：W1（保留 prefix）、W2（保留 ≥2 字 suffix）整句锚点正确；局部改法 L1–L10 全部锚点=wrong 且 after=期望（见已核对项）。
- 建议：至少把与句末/句首匹配的 1 字标点类 suffix/prefix 纳入（如 `text` 以 `。` 结尾且 note 到句末）；`note===slice` 且 `text` 明显是整句（长度/含 slice 外上下文）时并入邻接上下文或改走 advice；更稳妥的是结合「把 text 贴到 note 后是否出现相邻重复片段」判定。

### 3. [MINOR] R-NUM-THOUSAND 概数白名单不全：`1500 多米`、`1500 多万`、`3000 多亿`、`2500 余米`、`5000 来斤` 等被当普通数字并 auto 加千分位
- 文件:行：`src/mechanical/rules/style.ts:436`（量词/单位白名单缺 米/万/亿/斤/克/平方米/毫升 等；为排除「多米诺」把「米」整体排除）
- 证据（`/tmp/r3-exp/rules.ts`）：`R_NUM_THOUSAND.scan` 对 `海拔 1500 多米。`、`投资 1500 多万。`、`产值 3000 多亿。`、`距离 2500 余米。`、`重 5000 来斤。`、`重 2500 多克。`、`面积 1500 多平方米。`、`容量 1500 多毫升。` 各 hits=1 → `1500→1,500`；`runMechanical` + `arbitrate` 得 `actionPolicy=auto / triage=error / edit="1,500"`，自动写出 `海拔 1,500 多米。`、`该项目投资 1,500 多万。`。
- 目标项与四反例均正确（见已核对项）。
- 建议：补齐常用量词/数位（米、万、亿、斤、克、升、平方米、立方米、毫升、千瓦……），对「多米诺/几何/来稿/余杭」做词级排除，而不是从单位表整体删「米」等。

### 4. [MINOR] `chineseNearbyFlags` 并非线性：长空白段上 O(k²)，较旧实现是回归（3 万空格 1.87s，旧 1ms）
- 文件:行：`src/mechanical/rules/punctuation.ts:467-498`（left/right 对每个位置内层 `while (isSpace) j--/k++` 未记忆化；注释称「一次线性预处理」）
- 证据（`/tmp/r3-exp/punct.ts` E-D；`/tmp/r2-exp/e5_redos.ts` 的 `nasty spaces len=30004: worst R-PUNCT-WIDTH 2169ms`）：`R_PUNCT_WIDTH.scan('中文' + ' '.repeat(k) + '中文')`：k=2500 13ms、5000 53ms、10000 195ms、20000 838ms、30000 1870ms（约 4 倍/倍长）；旧版同输入 0–1ms。长半角标点串已修好：`'!?'*20000` 新 154ms vs 旧 37,755ms。
- 语义等价已核（554,376 个位置 0 差异，见已核对项）。
- 建议：预计算 prevNonSpace/nextNonSpace 下标数组（或 left/right 用非空白下标记忆化），空白跳转 O(1)。

### 5. [MINOR] R-BRACKET-HALF2FULL 整体仍为 O(P²)：parentOf 已等效并变快，但每对括号仍对整段 content 做 slice + hasCjk；3 万层嵌套 3.3s（中文）/8.8s（ASCII）
- 文件:行：`src/mechanical/rules/punctuation.ts:230-242`（parentOf 新栈扫描，本身正确）、`247-252`（`content = text.slice(p.o+1, p.c)`、`contentHasCjk = hasCjk(content)` 每对 O(长度)）；行 229 注释「O(P log P)」与提交信息「O(n) 标点与括号扫描」与整体复杂度不符
- 证据（`/tmp/r3-exp/punct.ts` E-D；e5 的 `nasty brackets len=60002: worst R-BRACKET-HALF2FULL 3089ms`）：`'('.repeat(k)+'中文'+')'.repeat(k)`：k=5000 92ms、10000 358ms、20000 1429ms、30000 3268ms（每倍长约 4×）；中心改 `'a'`：10000 804ms、20000 5286ms、30000 8824ms。
- 等价性已核（369,525 串 0 差异，规则输出逐字相同，见已核对项）。
- 建议：contentHasCjk 用前缀和或外层继承（外层已含中文则内层无需切片扫描）；`rangeTouchesSpans` 对区间查询预排序/二分。

### 6. [LOW] `unknown`（无 path）候选仍计入 passes/agreed 并可充当第 3 路：2 窗口级 + 1 无 path 即 error/multi_pass（windowPasses=2）
- 文件:行：`src/fuse/arbitrate.ts:1380-1382`（windowLaneCount 排除 unknown，但 independent 不排除）、`1435-1445`（claimLabels 含 unknown 与通道）、`1491`（门槛用 independent.length）
- 证据（`/tmp/r3-exp/fuse.ts` D1/D3/D5）：verifier#1(CRITICAL, basis.ruleId)+debate(CRITICAL)+无 path(CRITICAL) → `triage=error / severity=CRITICAL / confidence=multi_pass / passes=3 / agreed=3 / windowPasses=2`；1 窗口+2 通道+1 无 path → `passes=4 / agreed=4 / windowPasses=1`（仍 suspected）。D6 3 路窗口级 → passes=3/agreed=3/windowPasses=3（正常）；D4 同路×2 CRITICAL+2 路 MAJOR → passes=3/agreed=1（去重正确）。
- 影响：生产候选均带 path（verifier/proof/merge/channels 全传 path），仅影响直接调用/历史无 path 输入；与「unknown 不算窗口级路」的修正意图存在口径不一致（可作第 3 路凑满 ≥3 路，报告上 passes/agreed 也偏高）。
- 建议：unknown 不计入 independent/passes/agreed（或只作旁证并单独计数），门槛只认已知路。

### 7. [LOW] R-PUNCT-WIDTH 标点链前瞻有 256 上限：`中文` + 300×`,` + `English` 时前 43 个逗号被转全角、其余保持半角
- 文件:行：`src/mechanical/rules/punctuation.ts:540-553`（`while (guard++ < 256)`）
- 证据（r3 内联探针）：`'中文' + ','.repeat(n) + 'English'`：n=10/256/257 → 0 命中（整链保留半角）；n=300 → hits=43，结果 `中文` + 43 个「，」+ 257 个「,」+ `English`；转换后幂等（再扫 0 命中）。仅病态长标点链触发，但与「整条链保留半角」的规则描述不一致。
- 建议：guard 用线性总预算，或预计算链头/下一非标点非空白字符，避免逐位置截断；至少把上限写进注释/规则说明。

### 8. [LOW] C-NUMBERING 文案：「首个编号回/篇/卷/部为…」不通顺
- 文件:行：`src/mechanical/checkers/numbering.ts:224`
- 证据（`/tmp/r3-exp/rules.ts`）：回从 2 起 → `回编号未从 1 起：首个编号回为「第二回 甲」（第 2 回）`；篇 → `…首个编号篇为「第二篇 甲」…`；卷/部同理。章为「首个编号章为…」可读，Chapter 映射为「章」也正确；跳号/重复/回退句均按单位替换正确（见已核对项）。
- 建议：改为 `首个编号为「…」` 或 `首个${un}编号为「…」`。

## 已核对项（通过）

- **测试**：`node --test tests/fuse*.test.ts tests/proof-anchor-fuse.test.ts tests/rules*.test.ts tests/space-real.test.ts tests/checkers.test.ts tests/d117-fixes.test.ts` → **248 pass / 0 fail**；全量 `node --test tests/*.test.ts` → **1347 pass / 0 fail**。
- **局部 PROOF 改法**（L1–L10：句尾含句号、句首共享前缀、句尾共享后缀、单字、句中、等长、wrong 不含句号且 right 不含句号等）全部 `slice===wrong` 且替换后=期望；W1（prefix 保留）、W2（≥2 字 suffix 保留）整句锚点保持整句且 after 正确。
- **prefix/suffix 触发条件自洽**：text 以完整 prefix 开头/完整 suffix 结尾时，按整句替换才不重复上下文（按局部替换反而重复 prefix/suffix），未找到「prefix 恰等于 text 开头但按局部替换才正确」的可复现反例；2 字 prefix 的主要风险是漏判（缺陷 2），不是误判。
- **agreed / 门槛**：同路多条不抬高（D4：同路×2 CRITICAL + 2 路 MAJOR → passes=3、agreed=1）；1 窗口+2 通道 → suspected/passes=3/agreed=3/windowPasses=1；3 通道 → suspected；merge 不计 passes（D5：pathless+merge → passes=1、windowPasses=0）；3 路窗口级 → error/multi_pass（D6）；`agreed ≤ passes` 恒成立。
- **chineseNearbyFlags vs 旧 hasChineseNearby**：穷举（`{中,a,,,!,空格,。}` 长度 ≤6，55,987 串）+ 2 万随机串（含 `\t`/`\n`/`\u00a0`/全角标点），共 **554,376 个位置 0 差异**。
- **R-PUNCT-WIDTH 旧 vs 新**：6 万随机串，`newOnly=0`；旧命中被新移除 2,845 个，全部满足「右侧跳空白+半角标点链后是 ASCII 字母」，无其他语义变化。用例：`中文,!English`→0 命中、`中文!?English`→0、`中文, English`→0、`中文, !English`→0、`中文;!English`→0、`中文,句内`→`中文，句内`、`中文,!`→`中文，！`、`中文, !`→`中文， ！`、`中文,English,中文`→后逗号转「，」；全部幂等（again=0）。
- **parentOf**：与旧 O(P²) 定义（严格 `q.o<p.o && p.c<q.c` 取最小长度）在 **369,525 个括号串**（穷举长度 ≤9 + 2 万随机）上 0 差异；R-BRACKET-HALF2FULL 新旧规则输出逐字一致。结构用例：嵌套 `中文(外(内)文)`→4 命中；相邻 `中文(甲)(乙)`→4；并列 `(中文)(中文)`→4；`中文((甲)乙)丙`→4；不配对 `中文(未闭合`、`中文)多余(`→0；`中文(f(x))`/`中文(a(b)c)` 内层 ASCII 不转（2 命中）。
- **R-QUOTE-CURLY**：`"GB/T 7714"`→弯引号（2 命中）、`"1.44MB"`→弯引号（2）、`"don't"`/`"café"`/`"e-mail"`/`"Hello, world"`/`"in situ"`/`"students'"`/`"state-of-the-art"`/`"e.g."`→0 命中；`"GB/T"`/`"N/A"`/`"and/or"`/`"COVID-19"`/`"3D"`/`"AT&T"` 仍转弯引号（现行「含数字/斜杠即编号式」口径边界，非回归，旧版同样转）；中文引语仍转。
- **R-NUM-THOUSAND**：目标概数 多人/余人/来字/左右/上下/多个/余名/来人/多名 → 0 命中；四反例 `1500 多米诺骨牌`/`3000 几何题`/`5000 来稿`/`3000 余杭区` → 各 1 命中；普通数字 `1500 元`/`1500 人`/`1500 个`/`1500 册`/`12000 人` → 命中；`2020 年`→0。
- **C-NUMBERING**：章/回/卷/篇/部/Chapter 按单位分流域；卷/章混排 0 误报；首号仅 章/回/Chapter 要求从 1，卷/篇/部首号从 2 不报；跳号/重复/回退/首号文案均用对应单位；`detail.unit` 正确写入；Chapter 用「章」文案。

## 结论

**FAIL**：残留 1 条 BLOCKER（F-01 投票同源在 D-104 收缩路径上仍失效，确认即写坏正文）与 1 条 MAJOR（整句改写漏判仍会重复上下文/双句号），其余为 MINOR/LOW（概数白名单、两处性能边界与注释不符、unknown 口径、标点链 256 上限、编号文案）。机械规则四项的语义等价性/目标用例均通过。
