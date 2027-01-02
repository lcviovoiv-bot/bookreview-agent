FAIL

复审范围：仲裁层（`src/fuse/arbitrate.ts`、`src/fuse/cluster.ts`）+ 机械层（ReDoS、R-SPACE-REDUNDANT、R-DATE-FORMAT、R-PUNCT-WIDTH、R-NUM-THOUSAND、R-QUOTE-CURLY、C-NUMBERING、parseTsv）。
测试：指定命令 `node --test tests/fuse*.test.ts tests/proof-anchor-fuse.test.ts tests/rules*.test.ts tests/space-real.test.ts tests/checkers.test.ts tests/d117-fixes.test.ts` → **246/246 pass，0 fail**；全量 `node --test tests/*.test.ts` → **1345/1345 pass**。
提交说明：`git show 02dbb27 -- src/fuse src/mechanical` **为空**；fuse/mechanical 的实际修复在 `00f74cc`（`02dbb27` 只是在其上补 `tests/d117-fixes.test.ts` 等）。`d117-fixes.test.ts` 的 fuse/mech 用例在 `00f74cc` 后即应已通过。

---

## 缺陷清单（按严重度，共 10 条，含 1 BLOCKER）

### 1. [BLOCKER] `isWideSliceRewrite` 误判真实 PROOF 候选：锚点不收窄到 `wrong`，确认后整句被短 `right` 替换、上下文被删
- 位置：`src/fuse/arbitrate.ts:239-249`（`isWideSliceRewrite`）、`:260`（`narrowAnchorToEditNote`）、`:1228-1237`（longtail 分支）；配合 `src/agents/proof.ts:114-122`。
- 根因：`alignProofCandidate` 对「整句 `quote` + 局部 `wrong/right`」**只算出了 `newStart/newEnd` 却没写回**（`proof.ts:119-122` 返回 `{...cand, suggestedEdit}`，注释明确说依赖 S7 `narrowAnchorToEditNote` 收缩到 `note=wrong`）。D-117 在 `narrowAnchorToEditNote` 里先判 `isWideSliceRewrite(slice, text)`：只要 `text`(`right`) 与**整句** `slice` 的公共前后缀合计 ≥3，就当作「整句改写」而放弃收窄，并把 `note` 改写成整句；确认后 `suggestedEdit.text` 替换的是整句 span 而非 `wrong`。
- 证据（`/tmp/r2-exp/e1b_pipeline.ts`，走真实 `candidateFromRaw → alignProofCandidate → arbitrate`）：
  - A（`wrong` 在句尾，`right` 与整句共享 6 字后缀）：`text=『该书出版于2020年，深受读者欢迎。』`，`quote=整句`，`wrong=『深受读者欢迎。』`，`right=『广受读者欢迎。』` → 输出 span=整句(0–18)、`text=广受读者欢迎。`，确认后正文=`广受读者欢迎。`（丢掉「该书出版于2020年，」）；正确应为 `该书出版于2020年，广受读者欢迎。`。
  - A2（`wrong` 在句首，`right` 与整句共享 9 字前缀）：`text=『许多人认为，他之所以能取得成功的原因在于勤奋。』`，`quote=『他之所以能取得成功的原因在于勤奋。』`，`wrong=『他之所以能取得成功的原因』`，`right=『他之所以能取得成功』` → 输出 span=整句(6–23)、`text=他之所以能取得成功`，确认后=`许多人认为，他之所以能取得成功`（丢掉「在于勤奋。」）；正确应为 `许多人认为，他之所以能取得成功在于勤奋。`。
  - 说明：任务里点名的「都是来自」→「都是」（`right` 仅 2 字）本身 `pfx+sfx=2` 不会触发；但任何 ≥3 字且与整句共享前缀/后缀的 `right`（句首/句尾 `wrong` 的删余、同尾改首字等常见 PROOF 改法）都会触发。D-117 之前该分支会收窄到 `note` 并保留上下文，属本轮引入的回归；F-01/F-02 测试（`d117-fixes.test.ts`）只覆盖了「`right` 与整句共享长上下文」的正向情形，未覆盖句首/句尾局部改法。
  - 附带：函数注释写「≥4 字且 ≥60%」，实现是 `pfx + sfx >= 3` 且无比例判断，文档与代码不一致。

### 2. [MAJOR] 同一 `isWideSliceRewrite` 的反向漏判：整句改写但共享前后缀 <3 时，F-02 原缺陷仍在（把整句改写塞进窄 `note` 锚点）
- 位置：同 `src/fuse/arbitrate.ts:239-249,260,1228-1231`。
- 证据（`/tmp/r2-exp/e1_wide.ts` 的 B 例）：`text=『这一观点值得商榷。』`，长尾候选 `quote=整句`，`note=『值得商榷』`，`text=『该看法有待进一步论证。』`。`slice` 与 `text` 公共前后缀仅 `。`（`pfx+sfx=1 < 3`）→ 判 false → 收窄到 `note` [4,8)，`text` 原样贴入 → 输出 `这一观点该看法有待进一步论证。。`（上下文重复 + 双句号）；按整句改写应为 `该看法有待进一步论证。`。即 D-117 的 F-02 修复只是启发式，未建立「`text` 作用于哪个 span」的不变量，双向都会错配。

### 3. [MAJOR] `source.agreed` 按候选条数而非独立路数计：可大于 `passes`、虚报「路数同意」
- 位置：`src/fuse/arbitrate.ts:1435`（`nonRestatementModels.filter(...).length`）；对照 `passes = independent.length`（按 `pathLabel` 去重的路数，`:1437`）。
- 问题：`agreed` 名义是「与最强声称一致的路数」（注释 `:1433-1434`），实际数的是候选条目；同一路多吐几条候选或 exhaustive 两轮同 label 会把 `agreed` 抬高，且与 `passes` 的口径（按路去重）不一致。
- 证据（`/tmp/r2-exp/e8_agreed_audit.ts`、`e2_agreed_gate.ts`）：
  - 同一路 `verifier#1` 吐 3 条同锚点 CRITICAL + `verifier#2`/`debate` 各 1 条 MAJOR → `passes=3, agreed=3, triage=error, severity=CRITICAL, disagreement=[upheld]`：看似 3 路都同意 CRITICAL，实际只有 1 路主张 CRITICAL。
  - `verifier#1` 2 条 CRITICAL + `verifier#2` CRITICAL + `proof` CRITICAL → `passes=3, agreed=4`（`agreed > passes`）。
  - exhaustive `r1:verifier#1` + `r2:verifier#1` 各 1 条 CRITICAL → `passes=1, agreed=2`。
  - 现有 `tests/fuse.test.ts:1471` 只覆盖每路 1 条候选，抓不到。
- 修复方向：与 `independent` 同口径按 `pathLabel` 去重（只数非 merge、且声称严重度 === strongestClaim 的路）；明确无/非法 `suggestedSeverity` 是否算同意。

### 4. [MAJOR，既有遗留、D-117 未覆盖] 其它 O(n²) 热点：`R-PUNCT-WIDTH.hasChineseNearby` 与 `R-BRACKET-HALF2FULL.parentOf`
- 位置：`src/mechanical/rules/punctuation.ts:467-491`（`hasChineseNearby` 对每个半角标点向左/右逐字符扫过整段半角标点串，`:536-538` 调用）、`punctuation.ts:226-241`（`parentOf` 对每个配对 O(P) 扫描全部配对，O(P²)）。
- 证据（`/tmp/r2-exp/e5_redos.ts`，Node 24，本机）：
  - `R-PUNCT-WIDTH.scan('!?'.repeat(20000))`（40k 字符）= **26.2s**；`'!?'.repeat(10000)`=7.9s；`'!?'.repeat(5000)`=1.6s（约 4×/2× 增长）；`'!'.repeat(10000)`=2.35s；`'a' + '!'.repeat(20000) + '中文'`=7.7s；`', '.repeat(20000) + '中文'`=8.26s。
  - `R-BRACKET-HALF2FULL` 对 `'('.repeat(30000) + '中文' + ')'.repeat(30000)` = **4.49s**。
  - 对照：`protectedSpans` 已线性（`'a.'.repeat(20000)+'@'` 0.4ms、`'http://'+'a'.repeat(50000)` 0.4ms、`'a'.repeat(50000)` 0.3ms）——邮箱正则的 F-03 修复本身有效。
- 影响：只有标点类规则受影响（不是每条规则的 `protectedSpans` 路径），但单条规则在 10–40KB 半角标点串/OCR 残行上会卡数秒至数十秒，与 F-03 同类。建议 `hasChineseNearby` 预计算最近汉字位置（前缀/后缀数组）或线性扫；`parentOf` 用括号栈 O(P)。

### 5. [MINOR] 邮箱 lookbehind 并非等价改写：类内字符紧邻的后续邮箱不再被识别（受保护区丢失）
- 位置：`src/mechanical/rules/shared.ts:20` 与 `src/mechanical/lexicon.ts:225`。
- 证据（旧/新正则对照，`/tmp/r2-exp/e5_redos.ts`）：`'a@b.com_x@y.z'` 旧=`a@b.com` + `_x@y.z`，新=仅 `a@b.com`（`x@y.z` 未被识别，因 `_` 前是 `m` 且 `_` 属 local 类）。随机 atom 语料 20000 条中 8 条不同，均为「前一个邮箱/类内字符后紧接 `_`（或 `+`/`%`）+ 第二邮箱」；常规分隔（空格、`，`、`;`、汉字、括号、冒号）下两者完全一致（`联系abc@example.com或x.y+z@sub.example.org。`、`foo:bar@baz.com`、`（user@example.com）` 等均相同）。影响：第二个邮箱失去受保护区（规则可能进内改字），不会误改正文；如要严格等价可去掉 lookbehind、改用手工边界（仅当前一字符属类且不构成合法邮箱起点时跳过）。

### 6. [MINOR] `R-NUM-THOUSAND` 概数豁免过宽：精确数字后接「多/余/来/几/左右/上下」开头的词被静默跳过
- 位置：`src/mechanical/rules/style.ts:435`：`/^\s*(?:多|余|来|几|左右|上下)/` 无后界。
- 证据（`/tmp/r2-exp/e6_rules.ts`）：`共 1500 多米诺骨牌` → 0 hits（应 `1,500`）；`共 3000 几何题` → 0；`收到 5000 来稿` → 0；`涉及 3000 余杭区居民` → 0。目标概数用例正常：`共 1500 多人`、`2500 余人`、`3000 来字`、`5000 左右`、`2000 上下` 均 0；`共 2000 份`、`约 15000 人次` 仍命中。建议豁免只在「概数词 + 量词/句末」或词表量词后成立，或排除 `多米诺/几何/来稿/余杭` 等。

### 7. [MINOR] `R-QUOTE-CURLY` 英文引文豁免只认「纯字母+空格」，含撇号/连字符/标点/重音的英文引语仍被改弯引号
- 位置：`src/mechanical/rules/punctuation.ts:57`：`/^[A-Za-z][A-Za-z ]*$/`。
- 证据（`e6_rules.ts`）：`他说 "hello" 这个词。`、`他说 "in situ" 这个词。`、`他说 "hello world" 这个词。` → 0（已修）；但 `他说 "don't" 这个词。`、`文中 "e-mail" 一词。`、`他说 "Hello, world" 这句。`、`他说 "hello!" 这个词。`、`他说 "café" 这个词。` 仍各 2 命中（`“`/`”`）。属部分修复，含数字/斜杠的 `"GB/T 7714"`、`"1.44MB"` 按注释是有意保留改弯引号。

### 8. [MINOR，本轮新行为] `R-PUNCT-WIDTH` 相邻半角标点在英文词前只转一半，产生混合标点
- 位置：`src/mechanical/rules/punctuation.ts:536`：`if (r !== undefined && isAsciiLetter(r)) continue`，但 `r = nextNonSpace` 不跳过相邻半角标点，且循环逐个处理。
- 证据（`/tmp/r2-exp/e7_misc.ts`）：`中文,!English` → `中文，!English`；`中文!?English` → `中文！?English`；`中文;?English` → `中文；?English`（旧实现两者都转全角 `，！`/`！？`/`；？`；且新输出再扫为 0 命中、幂等，但语义上要么双语全保留半角、要么全角，现在是半角链只转第一个）。不影响纯中文用例（`中文,句内.符号;测试:完毕!好吗?` 仍 6 命中）与设计内的双语用例（`中文:English`、`中文, English`、`中文! English`、`他说:english word` 均 0）。建议对 `r` 取「跳过连续半角标点后的字符」，或先判断整段标点链后统一决定。

### 9. [MINOR] `windowLaneCount` 门槛：合法 proof/debate 未被挡，但无 `path` 候选被算作窗口路（可绕门槛），且门槛原因未留痕
- 位置：`src/fuse/arbitrate.ts:1379-1380,1485`；文件头注释 `:28`（降级条件仍写「支持路数 <3 或无可复现证据」）。
- 已核对不误伤：`verifier#1 + proof + debate`、`verifier#1 + completeness + debate`、`2 窗口 + 1 通道` 均 `error/CRITICAL/multi_pass`；`1 窗口 + 2 通道` 与 `3 通道` 降 `suspected/MAJOR`（符合修复意图）。
- 证据（`e2_agreed_gate.ts` / `e8_agreed_audit.ts`）：
  - 无 `path` 候选 `pathLabel→'unknown'` 被算作窗口路：`verifier#1 + channel:C3 + channel:C8 + 1 条无 path 的 CRITICAL 候选` → `triage=error, severity=CRITICAL, passes=4, agreed=4`，门槛被绕过（若真实上游必有 path 则影响有限；但 `ModelCandidate.path` 可选，API 层可触发）。
  - `1 窗口 + 2 通道` → `passes=3, agreed=3, disagreement=['downgraded']`，`source` 无窗口路数字段，评审/报告无法从 `source`/`disagreement` 看出为何 3 路 + ruleId 仍被降级；`:28` 注释口径已过时。建议 `source` 增加 `windowPasses`（或 `channelOnly` 标记）并同步 disagreement 文案/审计判据。

### 10. [MINOR，仅文案] `C-NUMBERING` 分流域后，卷/篇/部/回的提示仍说「章/上一章/第 N 章」
- 位置：`src/mechanical/checkers/numbering.ts:211-236`（`isChapterStream` 仅用于首号判断；`message` 与 `detail.kind:'chapter'` 仍固定写「章」）。
- 证据（`e6_rules.ts`）：`第一卷 甲` + `第三卷 丙` → `章编号不连续：跳号：上一章为第 1 章，缺少第 2 章`；`第二回 甲` → `章编号未从 1 起：首个编号章为「第二回 甲」（第 2 章）`；`第一部` + `第三部` 同样写「章」。检测逻辑本身正确（见已核对项），仅措辞/`detail.kind` 未按 `unit` 区分。

---

## 已核对通过项（未发现缺陷）

- **F-01 投票核心（非 wide 启发式路径）**：得票文本确定后从 `win.spans` 选目标区间并同时写 `ownAnchor=target` 与 `base.suggestedEdit={text:bestText,note:targetSlice}`，`unitOf` 取的是候选自己的（已收窄）unit 锚点；`bestCount<2` 且走 note 唯一收窄分支时 `base.suggestedEdit` 与 `ownAnchor` 同源（`note` 唯一找到才收窄，否则 `suggestedEdit=null`）；`note===slice` / 无 note 时 text 作用于整 slice。D-117 F-01 测试与 D-116「传男不传 女→传女不传男」tie-break 测试均通过。残留错配仅见缺陷 1/2 的 wide 分支。
- **`windowLaneCount` 对 proof/debate/completeness**：见缺陷 9，合法 3 路窗口级均正常升级；通道计数（`channel:C*`）已被正确排除。
- **cluster.ts 并查集重写**：`/tmp/r2-exp/e4_cluster.ts` 600 组随机区间集（含跨块、exactOf 同文异位、零长度、相邻边界、非法条目混合）：任意排列簇分组签名 0 差异；旧贪心结果始终是新结果的细分（新只做传递闭包合并，不拆旧簇）；簇锚点恒为首个输入成员；非法条目过滤与旧实现一致；零长度/相邻边界与旧 `spansOverlap` 语义一致（`[5,5)`/`[5,10)` 分开、`[7,7)` 落入 `[5,10)` 合并）。`splitBridgedCluster`/`remergeSameCoreClusters` 调用点未改；未发现回归。
- **`R-SPACE-REDUNDANT`**：`，  中文`→`，中文`、`。  中文`→`。中文`，与 D-100 单空格规则（`， 中文`→`，中文`）一致，幂等，语义合理；`中文。  English` 仍保留一个空格、`中文。  〔 M02001 〕` 仍保留一个空格（与单空格规则一致）。本轮未修改任何既有测试（`00f74cc` 只动 7 个 src 文件；`02dbb27` 只新增 `tests/d117-fixes.test.ts` 与改 viewer 测试），`tests/rules.test.ts:743` 对 `'句中  多空格'` 仍期望 `' '` 且通过，不存在悄悄放宽。5000 条随机串全规则幂等 fuzz：0 条非幂等（`e6_rules.ts`）。
- **`R-DATE-FORMAT`**：`2000.02.30`、`2026.04.31`、`2023.02.29`、`1900.02.29` 均静默；真实闰日 `2024.02.29`、`2000.02.29` 与常规日期 `2026.12.31`、`2026.1.5` 仍各 1 命中；`2026.00.10`/`2026.01.00`/`2026.13.01` 仍静默。未发现新误报/漏报（除「不存在的日期静默」这一预期行为）。
- **`C-NUMBERING` 检测逻辑**：卷/章/篇混合（`第一卷/第一章/第二卷/第二章/第三篇`）0 命中；卷/篇/部跳号与重复、章/回/Chapter 首号非 1 仍按各自流域检出；`第二卷/第一章/第三卷/第二章` 0 命中（旧实现会误报卷 2 重复）；`第一卷/第三卷` 检出跳号。仅文案问题见缺陷 10。
- **`parseTsv`**：`\uFEFF做為\t作为...` 剥 BOM 后首列=`做為`；无 BOM 内容行为不变；坏行/注释逻辑未动。

## 复现脚本（均在 /tmp/r2-exp，不在仓库内）
- `e1_wide.ts` / `e1b_pipeline.ts`：缺陷 1、2（PROOF 句尾/句首宽 quote；整句改写无共享前后缀）
- `e2_agreed_gate.ts` / `e8_agreed_audit.ts`：缺陷 3、9（agreed 计数、通道门槛、pathless 绕过、降级留痕）
- `e4_cluster.ts`：cluster 600 组对照
- `e5_redos.ts`：缺陷 4、5（邮箱等价性 + 性能）
- `e6_rules.ts` / `e7_misc.ts`：缺陷 6、7、8、10 与机械规则语义/幂等 fuzz
