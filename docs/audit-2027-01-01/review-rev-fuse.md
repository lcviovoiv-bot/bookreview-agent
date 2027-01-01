# rev-fuse · 仲裁/裁决层（src/fuse/*.ts + tests/fuse.test.ts）独立审查

FAIL

审查对象：/Users/flunent/BookReview @ 6a534ee（工作树干净，只读审查，未改仓库）
基线：`node --test tests/fuse.test.ts` → 75 pass / 0 fail（改动前即全绿，故下列缺陷均不在现有断言覆盖内）
实验脚本：/tmp/fuse-probe/*.ts（node 24 直跑 repo 模块）

---

## 缺陷清单（按严重度）

### 1. [BLOCKER] `suggestedEdit.text` 与锚点 span 不再同源：多数投票把「宽句替换词」塞进「窄词锚点」，确认后会写坏正文
- 文件:行：`src/fuse/arbitrate.ts:1236-1307`（D-116 P0-1 投票块；关键行 1253 去掉 `s.quote === exactText` 硬等、1288-1304 只挑 note、1306 `base.suggestedEdit = { kind:'replace', text: bestText, note }`）
- 描述：投票改为「只要候选区间与 ownAnchor 有重叠就计票」（`inCluster` 1236-1243），但最终把得票最高的 `bestText` 直接写进 `base.suggestedEdit.text`，而 `base.anchor` 仍是 `ownAnchor`（1306 注释明确「不改」）。`note` 只做「被替换原文」的展示注解，**并不决定 span**。于是 `suggestedEdit.text` 可能是针对另一个更宽区间写的句子，落到窄锚点上就会重复/串字。违反不变量 1「`suggestedEdit.text` 必须能替换锚点 span（span 内文本 = 被替换文本）」。
- 复现（/tmp/fuse-probe/p_vote_span.ts，纯语义候选；输出）：
  - 候选 A：`第 9 节`（15–20）collocation score .95 → `第 10 节`
  - 候选 B/C（verifier#1 + debate）：`参见第 9 节`（11–20）→ `参见第 11 节`（2 票，labels.size 2 > A 的 1）
  - 结果：`span=[15,20]`、`spanText='第 9 节'`、`suggestedEdit.text='参见第 11 节'`、`note='第 9 节'`
  - 若编辑确认（actionPolicy=confirm、confirmState=pending），`export-from-actions.systemChange` 会把 `[15,20)` 的「第 9 节」替换成「参见第 11 节」→ 正文变成 `第二段的『引文』需要核对，参见参见第 11 节。`（p_fix_sim.ts 已按 export-from-actions 的 slice+text 语义算出该句）。
- 另一更极端的复现（/tmp/fuse-probe/p_vote_far.ts）：anchor 是 2 字 `废话`[23,25），投票胜出文本 `并且说这是空话`（来自覆盖整句的 verifier/debate 2 票）→ 确认后 `并且说这是空话` 顶替 `废话`，残句 `…并且说这是并且说这是空话。`。
- 回归证据：用 D-116 之前（`b4cd5cc^`，`git archive` 到 /tmp/fuse-probe/old）同输入跑 → 得 `text:'第 10 节'`（与 anchor span 一致），因为旧版有 `if (s.quote !== exactText) continue` 且 `note: exactText`。D-116 删掉该硬等后**同输入**变成 `text:'参见第 11 节'`（p_vote_span_old.ts vs p_vote_span.ts）。即：这是 D-116 P0-1 引入的真实回归。
- 说明：这是 D-116 P0-1 为了「03 篇 传女不传男 得票」而删掉 `s.quote === exactText` 硬等后新开的口子；修复方向：投票只允许「text 对应的被替换原文（note/候选区间）与 ownAnchor 切片逐字相等」的候选计票，或得票文本确定后把 ownAnchor 收窄到该 text 所指的 note 区间并对齐（并校验 `slice.indexOf(note)` 唯一）。

### 2. [BLOCKER] D-096 起的 note 收窄把 ownAnchor 缩到 note，但 `suggestedEdit.text` 仍是整句改写 → span 文本 ≠ 被替换文本
- 文件:行：`src/fuse/arbitrate.ts:1201-1212`（`if (typeof note === 'string' && note.length > 0 && note !== slice) { idx = slice.indexOf(note) … ownAnchor = … }`，只改 ownAnchor，不改 text）
- 描述：长尾候选 quote 是宽句、note 是句内一个子串且唯一时，代码把锚点收窄到 note 子串，但 `suggestedEdit.text` 还是针对宽句写的改写文。结果 text 长度/内容与收窄后的 span 不匹配（不变量 1）。
- 复现（/tmp/fuse-probe/probe2.ts 与 p_narrow2.ts）：块文本 `本文的绪论部分叙述了这一背景，绪论部分有误。`，候选 quote=`绪论部分`(3–7) text=`本文的引言部分` note=`绪论部分` →
  `span=[3,7] spanText='绪论部分' text='本文的引言部分' note='绪论部分'`。确认后 `绪论部分` → `本文的引言部分`，得 `本文的本文的引言部分叙述了这一背景…`。
- 更明显的（p_narrow2.ts）：quote=`本文的绪论部分叙述了这一背景，绪`(0–16) text=`本文的导论部分叙述了这一背景，` note=`绪论部分` → 锚点收窄到 [3,7)「绪论部分」，text 却是整句 16 字；确认后把 4 字「绪论部分」替换成 14 字整句。
- 修复方向：收窄锚点时同步把 text 裁到 note 对应的替换片段，或直接 `base.suggestedEdit = null` 走 advice。

### 3. [MAJOR] 同一批候选只换数组顺序 → 不同裁决：`clusterByAnchor` 的贪心单遍聚类对区间重叠不具传递闭包，顺序决定簇成员
- 文件:行：`src/fuse/cluster.ts:60-86`（`clusterByAnchor`：对每个 item 只在已建簇里找「与某个成员重叠」便并入，第一个命中的簇即止；没有 union-find，也没有按 (charStart,charEnd) 排序）；调用点 `src/fuse/arbitrate.ts:1720`（主聚类）、`1803`（G0 子簇）、`971`/`991`（桥接拆分）。
- 根因复现（/tmp/fuse-probe/p_cluster_order.ts，3 个 span：D[1,5) V[7,9) W[4,10) 同块）：
  - 序 `D,V,W` → 簇 `D+W | V`
  - 序 `W,V,D` → 簇 `W+V+D`（三者并成一簇）
  - 序 `V,D,W` → 簇 `V+W | D`
  同一组区间只因顺序不同就得到 2 簇或 1 簇（D 与 W 重叠、W 与 V 重叠，D 与 V 不重叠 → 「重叠」关系非传递，贪心聚类把谁先拿到谁定）。
- 端到端后果（/tmp/fuse-probe/p_order_min4.ts，3 条 collocation 候选，同块同文本）：
  - 序 `D,V,W` → 出 2 张：`新3 / note='误」的用法，'`（span 4–10）+ `新2 / note='用法'`（7–9）
  - 序 `W,V,D` → 出 2 张：`新4 / note='是「错误'`（span 1–5）+ `新2 / note='用法'`
  - 序 `V,D,W` → 同 `W,V,D`
  同样的「候选集合」（只是顺序不同）选出**不同的替换词**（`新3` vs `新4`）、**不同的锚点区段**（4–10 vs 1–5）。这不是排序 tie-break 不稳，而是聚类本身对顺序敏感。
- 另：fuzz 800 组（/tmp/fuse-probe/p_order.ts）里 31 组 `[...cands].reverse()` 后 `doc.comments` 的 (text,note,id) 多重集不同（如 #44：原序 3 张 vs 倒序 3 张但 note 集不同；#73：4 张 vs 3 张）。
- 影响：违反「同输入 ⇒ 同输出」的前提（内容相同、输入排列不同 ⇒ 不同裁决）。注意 `arbitrate` 对同一数组两次调用确实 hash 相同，现有 canonical-sha256 断言全绿，抓不到这一层。
- 顺带：`arbitrate.ts:1176-1191` 的 `ltUnits.sort` 与 `1357-1368` 的 `judged.sort` 在并列时以「先到者」收尾（comparator 返回 0 时稳定排序保原序），本身也依赖输入顺序；只是根因在 cluster.ts。

### 4. [MAJOR] `source.passes` 与 `agreed` 恒等、且 `passes` 在「未达门槛被降级」的条目上仍报 3 —— 口径自相矛盾
- 文件:行：`src/fuse/arbitrate.ts:1381-1386`（`passes: independent.length, agreed: independent.length`）+ 1430-1437
- 描述：3 路**无任何可复现证据**的候选（`3diff-labels-no-repro`）→ `triage:'suspected'`, `severity:'MAJOR'`, `passes:3`, `confidence:'single_pass'`；同时 `passes===agreed===3` 让 `source` 声称「3 路同意」却 confidence 是 single_pass、triage 是 suspected。`passes` 只在 labels 去重后计数，同一 label 出现 3 次只算 1 路（`3same-label` → passes 1）；因此 `passes` 的语义（独立路数）与 `agreed` 的语义（同意路数）被赋成同一个数，无法区分。
- 复现（/tmp/fuse-probe/p_gate.ts 输出）：
  - `3diff-labels-no-repro` → `{"triage":"suspected","sev":"MAJOR","passes":3,"conf":"single_pass"}`, dg outcome `downgraded`
  - `3diff-with-repro` → `{"triage":"error","sev":"BLOCKER","passes":3,"conf":"multi_pass"}`（这条是对的）
- 影响：report/audit 里 `source.passes` 与 `agreed` 无法作为「≥3 路」的证据；且 `passes` 这个数在「被降级到 suspected」的条目里仍然报 3，会让读报告的人误以为已达 3 路门槛。属于口径/可解释性缺陷（不影响红线）。

### 5. [MAJOR] `channel:` 候选（C3/C8 通道）同样计入「独立路数」的 3 路门槛：1 路 verifier + 2 路 channel 即可把逐字 BLOCKER 抬成 error/BLOCKER
- 文件:行：`src/fuse/arbitrate.ts:1328-1346`（`labels = uniq(models.map(pathLabel))`，`pathLabel('channel:C3')→'C3'`，`independent = labels.filter(!isRestatementLabel)`）
- 描述：`isRestatementLabel` 只排 `merge`；`channel:C3`/`channel:C8` 是全书通道（`src/agents/channels/index.ts:733` 固定 `path: \`channel:${channel}\``），与窗口内 4 路 verifier 不是同一量级的一路。3 个 label（verifier#1 + C3 + C8）就算「3 路同锚点」，再加上 1 个 `basis.ruleId` 便满足「≥3 路 + ≥1 路可复现证据」→ 直接 error/BLOCKER。
- 复现（/tmp/fuse-probe/p_channel.ts）：候选 3 条（verifier#1 带 `basis.ruleId:'X'`、`channel:C3`、`channel:C8`）→ 输出 `{"triage":"error","sev":"BLOCKER","passes":3,"conf":"multi_pass"}`。
- 说明：通道候选 conf 默认 single_pass、category 缺省 logic；这是否算「路」需要 lead 确认（若算，则 ≥3 路门槛可被「1 verifier 带 basis + 2 个通道各 1 条低质候选」击穿，等于把 BLOCKER 的护栏放松到「1 条带 ruleId 的低质候选 + 2 条通道噪声」）。

---

## 已检查、未发现可复现缺陷的项

- `validSuggestedEdit` / `isPlaceholderEditText` 闭集（`arbitrate.ts:345-365`）：`调换位置/互换位置/删除/删去/删除该句/移动` → 占位命中，`第一/ “六经”/（/；` 等真实词不命中；对 `note` 参数未用（`_note`）。
- 锚点校验路径：G0（1656-1658）、definition advice（1666-1668）、rule_k（1681-1683）、krisk（1706）均有 `block.text.slice(...) === old`；模型候选走 `resolveCandidateAnchor` + `locateAnchor` 双检；未通过 → `unanchored`。
- `rule_k` 优先（1737-1764）：同簇既有 rule_k 又有 3 路 BLOCKER 语义 → rule_k 胜，triage suspected / sev MAJOR / confirm pending，语义候选降为 evidence（p_rulek.ts 验证）。
- `actionPolicy=advice` 不携带 suggestedEdit（1398-1439 base 里 `suggestedEdit: null`；`semanticExactEdit` 为独立内部字段，不进 advice 评论）；语义 3 路 BLOCKER 的 advice 评论 `suggestedEdit: null`（p_sem_advice.ts 验证）。
- ≥3 路 + ≥1 路可复现证据 + 辩论存活 → error/BLOCKER/multi_pass；不足 → suspected/MAJOR/single_pass + `downgraded`；辩论 rejected → 丢弃；`unadjudicated` → suspected/MAJOR/human（p_gate.ts 验证）。
- `same-label` 重复候选只算 1 路（passes 1，downgraded）—— 通过。
- 空串/纯空白 token：投票 `se.text.trim()` 为空被跳过（1253）；`isWhitespaceOnlyText` 在 tie 时降权（p_ws_tie.ts：非空白词胜出）。
- `mergeG0Plans` 的排序 comparator（734-741）有 severityRank→originRank→ruleId 全序，无并列不稳。
- 数组 mutate：`arbitrate` 内对 `built`/`units` 的排序均 `.slice()` 拷贝后再 sort（未发现就地 mutate 入参）。
- 无限循环：`pushDisagreement` 的 while 用 `n+=1` 重 hash，`n` 单调 → 有界（除非 8 位 hash 碰撞穷尽，实际不可能）。
- 随机性/时间：`arbitrate` 未用 `Date.now`/随机；同数组同输入两次调用 canonical 相同（p_fuzz.ts 2000 组无 NONDET / 无 CRASH）。**但**「同一内容、不同排列」不稳定（见缺陷 3）。
- 空字符串 / undefined 访问：用 fuzz（2000 组含 undefined candidateType / 无 suggestedEdit / 无 basis）未崩。
- `validSuggestedEdit` 只在 `planLongtail`（879）与投票（1252/1288/1292）与 G0/rule_k 的 `editFromNewText` 路径生效 —— G0/rule_k 的占位文本未过 `isPlaceholderEditText`（它们来自词库/知识包，不来自模型，风险低，未单列）。
- `anchor.old === block.text.slice(charStart,charEnd)`：G0/K/krisk 三条输入路径都有显式 slice 相等校验（见上）；模型候选的 `resolveCandidateAnchor` 也要求 quote 与 slice 相等（287-291）。**未发现**锚点与 old 不一致的漏网路径。
- `note` 与 `span` 的一致性：`location.book.quoteSelector.exact` 在 `makeBookLocation` 里由 slice 生成，长度等 —— 未发现 quoteSelector 与实际 span 不一致（p_note_mismatch.ts 显示 quoteSelector 仍正确）。
