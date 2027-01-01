# rev-mechanical — 确定性编校层独立审查

FAIL

范围：src/mechanical/（rules/*、checkers/*、kb/*、index.ts、lexicon.ts、myers-diff.ts、etype-map.ts、coverage-mech.ts）+ lexicon/*.tsv
方法：读码 + /tmp 实跑脚本（redos1–6.mjs、det1.mjs、inv1.mjs、idem.mjs、idem2.mjs、nonidem.mjs、probe_rules.mjs、probe2–5.mjs、tsvprobe.mjs、runfull.mjs、kb_redos.mjs、lexsweep.mjs）+ `node --test tests/{rules,rules-roman,checkers,space-real}.test.ts`（147 pass）+ academic/affairs/kb/myers/etype/formula 等（153 pass）。
已验证通过：16 条 R-* 在 64,000 次随机扫描中 anchor 不变量（old === slice）、无重复 hit、无异常；runMechanical 同输入两次 JSON 逐字节相同；随机片段 fuzz 下除下述 R-SPACE-REDUNDANT 外均幂等；TSV 坏行只进 warnings 不抛；kb/norms 的 {2,16} 正则实无回溯爆炸；lexicon 自洽（right 不落另一 wrong）。

## 缺陷清单（按严重度，共 8 条）

### 1. 【CRITICAL】ReDoS：邮箱受保护区正则 O(n²) 回溯，16 条规则每条全串重扫
- 文件：`src/mechanical/rules/shared.ts:20`（PROTECTED_PATTERNS 邮箱项）与 `src/mechanical/lexicon.ts:223`（protectedSpans 邮箱项）——同一正则 `/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g`
- 根因：起始字符类含 `.`（无 `@` 时每个位置都重试整段），末尾 `(?:\.[..]+)+` 嵌套量词；每条 R-* 的 scan() 都要先跑一次 protectedSpans，16 条 = 16 次重复同一二次开销（还有 lexicon.ts 的 findTypoHits/findBannedHits）。
- 证据（node v24，/tmp/redos4.mjs、redos5.mjs、redos6.mjs）：
  - 文本 `'a.'.repeat(20000) + '@'`（40001 字符）→ R-QUOTE-CURLY 990ms、R-LEXICON-BANNED 988ms；
  - n=5000/10000/20000 → 65.6 / 247.9 / 988.7 ms（4×/4×，典型二次）；
  - `'a.'.repeat(5000)+'@'`（10001 字符）16 条规则合计 880ms；
  - /tmp/redos3.mjs：`'www.'+'a.'.repeat(100000)`、`'http://'+'a'.repeat(200000)`、`'10.'+'1'.repeat(200000)` 各 24–30s（email 正则先扫整串）。
- 影响面：所有 scan() 入口（审校 RULES、format scanWithFormatRule、kb）都经 protectedSpans；输入可来自书稿（OCR 参考文献表里 a.b.c.d 长串、目录点线、编号链）。确定性层 0 次模型调用的预算被单条文本击穿（软 DoS）。

### 2. 【MAJOR】R-SPACE-REDUNDANT 非幂等：「全角标点 + 2 空格」第 1 轮合成 1 个，第 2 轮 D-100 又删掉
- 文件：`src/mechanical/rules/style.ts:259-267`（runLen≥2 合并）与 `style.ts:273-287`（D-100 删 1 空格）互相打架；`style.ts:275` 守卫只挡「前/后是空格」，挡不住「刚被上一条规则合成后的那 1 个空格」。
- 证据（/tmp/nonidem.mjs）：`"，  中文"` → hits `["  "→" "]` → after `"， 中文"` → rescan 仍有 `[" "→""]`；`"。  中文"` 同；/tmp/idem2.mjs 2 万条 fuzz 中 R-SPACE-REDUNDANT 是唯一非幂等规则。
- 影响：tests/rules.test.ts 的「扫描→应用→再扫 = 0 命中」（assertConverges）契约被破坏；format 支线只扫一遍 → 落盘残留；审校 newText 用「合并为 1 个空格」后残留处未再报。

### 3. 【MAJOR】R-DATE-FORMAT 把不存在的日期当「确定错误」：2026.02.30 → 2026年2月30日
- 文件：`src/mechanical/rules/style.ts:740`（moN 1..12 / ddN 1..31 即放行，未查大小月/闰年）
- 证据（/tmp/probe4.mjs）：`"2000.02.30 和 2026.04.31"` → `[0,10] "2000.02.30"→"2000年2月30日" | [13,23] "2026.04.31"→"2026年4月31日"`（2 条 error/MINOR）。
- 这类行通常是原稿引用数据里的错日期，应沉默或 suspected，不是「certain」改写。

### 4. 【MAJOR】R-PUNCT-WIDTH 中英双语写法误改：`中文:English` → `中文：English`
- 文件：`src/mechanical/rules/punctuation.ts:532`（hasChineseNearby，464-491）与 `punctuation.ts:530`（冒号豁免只在 `isAsciiLetter(l) && isAsciiLetter(r)` 两侧字母时）
- 证据（/tmp/probe2.mjs）：`"中文:English 混排" => [2,3] ":"→"："`；`"中文, English 混排" => [2,3] ","→"，"`；`"中文! English 混排"` 同；`"他说:english word" => [2,3]`。
- 同根不一致：`"中文. English 混排"` 反而 ∅（`.` 走 isAsciiLetter(r) 豁免、冒号 `:` 没有），口径前后不一。

### 5. 【MAJOR】R-NUM-THOUSAND 误改概数「共 1500 多人」→「1,500 多人」
- 文件：`src/mechanical/rules/style.ts:328-329`（YEAR_BEFORE 无「共」；MEASURE_AFTER 含「人」但只用于年份分支）、364-388、424-429
- 证据（/tmp/probe_rules.mjs）：`"共 1500 多人" => [2,6] "1500"→"1,500" error`；`"约 1500 年"` ∅、`"公元前 1500 年"` ∅（靠 YEAR 豁免）。「1500 多人」「2500 余人」这类概数（多/余 + 量词）都不在 MEASURE_AFTER。

### 6. 【MAJOR】C-NUMBERING 把「卷/部/篇」当「章」串号 → 多卷本必误报
- 文件：`src/mechanical/checkers/numbering.ts:105`（parseChapterNumber 的 `[章回卷篇部]`）与 checkNumbering 186-219
- 证据（/tmp/confirm_num.mjs）：`parseChapterNumber('第一卷 甲')=1`、`('第三篇 序')=1`；blocks 第一卷/第一章/第二卷/第二章/第三篇（均 heading level 1）→ checkNumbering 报 2 条 MAJOR：h2「章编号不连续：与上一章编号重复（仍为第 1 章）」、h4「…第 2 章」。正常书稿零缺陷。

### 7. 【MINOR】R-QUOTE-CURLY 对中文句子里的英文原文引语也改弯：`他说 "hello" 这个词。` → `“hello”`
- 文件：`src/mechanical/rules/punctuation.ts:53-59`（isEnglishQuote 只判内容无 CJK 且左右非 CJK）、152
- 证据（/tmp/probe2.mjs）：`'他说 "hello" 这个词。' => [3,4] "→“ | [9,10] "→”`；`'He said "hello" to me.' => ∅`。

### 8. 【MINOR】lexicon.tsv 解析：BOM 未剥（首列含 U+FEFF → 词条永不命中且 warnings 为空）
- 文件：`src/mechanical/lexicon.ts:45-57`（parseTsv 不 strip BOM）、104-105
- 证据（/tmp/tsvprobe.mjs）：`parseTsv('\uFEFF做為\t作為\tx')` 首列仍带 U+FEFF；`loadLexicon` 同样（`lex.typoPairs[0].wrong` 含 BOM）；坏行/缺列只进 warnings 不抛（OK）；无引号转义约定：`'“a\tb”\tc\td'` → `["“a","b”","c","d"]`（4 列）。

## 观察项（不作为硬缺陷）
- kb/norms.ts:92-94 的 `{2,16}` 定义句式正则实测无爆炸（/tmp/kb_redos.mjs 全 <20ms）；`所谓` 分支惰性量词 O(8n) 可接受。
- numbering.ts:56-57/94-98：parseCaption 对 ≤80 字、无 `。；` 的 paragraph 也当题注（looksCaption），存在把正文短句当题注的灰区；未找到可复现误判（有 CAPTION_PROSE_TAIL_RE 兜）。
- style.ts:225：含制表符的行整行跳过 → 「\t + 多空格」残留漏报（口径有意）。
- R-REF-GBT7714 全角→半角半角化实测一遍收敛（/tmp/probe5.mjs rescan 0）。
- lexicon 自洽：right 不落另一 wrong、banned 不嵌 typo wrong（/tmp/lexsweep.mjs 无输出）。
- 已通过项：64,000 次随机扫描 anchor 不变量 0 违例（/tmp/inv1.mjs）；runMechanical 两次 JSON 相同（/tmp/runfull.mjs）；随机片段 fuzz 除 #2 外全幂等（/tmp/idem.mjs、idem2.mjs）；现有单测 147 + 153 全过。

## 结论
FAIL —— 1 项 CRITICAL（ReDoS 二次回溯，单条 4 万字文本约 1s/规则、16 条规则约 16s，量级可放大），5 项 MAJOR（非幂等、非法日期误改、中英双语标点误改、概数千分位误改、卷/篇混入章号），2 项 MINOR。其余（anchor 不变量、确定性、TSV 容错、kb 正则、lexicon 自洽）已实测通过。
