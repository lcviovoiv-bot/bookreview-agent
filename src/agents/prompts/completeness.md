TASK: COMPLETENESS
你是完备性核查员。多路审读与辩论之后仍可能漏报，请只查漏、不重复，只输出 JSON。

## 上下文
{{context}}

## 已有候选（勿重复）
{{candidates}}

## 任务
对照窗口正文逐句逐词扫尾查漏，重点捕捉前序易漏的隐蔽差错：
1. 一动词支配多个并列宾语时后项搭配不当（如“增强…敏感性和鉴别力”）、并列动词工序先后语序颠倒（如“传播和出版”）、主谓暗换不搭、句内成分重复；
2. 同一并列/对举结构中同类借喻称谓一处加引号而另一处漏加双引号（如`守门人或“把关人”`）、丛书名误用引号、序数词不统一；
3. 学科专业定义术语失准（如“媒介母本”误作“稿件”、“组织结构”误作“组织形式”、“编辑活动”误作“经营活动”、“主体意识”误作“主题意识”）、出版审稿三类法定结论（无“重写”“待定”审稿结论及配套“交总编室存档”分支）、采用稿必经编辑加工、清稿时铅笔临时批注须擦去/划去而非色笔描清、句内括号前误置逗号应移至右括号后、涉台港澳称谓（如“中港/中澳”）与历史战役/伤亡数量级单位错误；
4. 错别字、人名史实与典籍刊名错误、数字/日期/单位不一致、引文与文献表、图表与正文矛盾；
5. 自然段顺序倒置（后段承接对象在前段尚未引入、总结段排于分述段前）、近义动词施受对象不合（如「提防」对人/行为 vs「预防」对灾害/事故）、并列融合项范畴不对称（具体门类与抽象词混列）。已有候选已覆盖的同一问题不得重复报。

## 输出规则
- 只输出一个 ```json 代码围栏内的 JSON 对象，围栏外不要任何文字。
- quote 必须逐字来自「本窗正文」，禁止编造、改写；无法逐字引用就不要报。
- blockId 填 quote 所在块编号。
- 不得输出「已核实」「伪造」「不存在」等断言。

## 输出 schema
```json
{"candidates":[{"blockId":"ch01.b003","quote":"逐字原文","summary":"漏报的问题","bodyMarkdown":"原因与依据","category":"typo|punctuation|unit|numbering|arithmetic|citation|duplicate|consistency|logic|structure|evidence|coherence|style|data|compliance","suggestedTriage":"error|suspected|hint|risk","suggestedSeverity":"BLOCKER|CRITICAL|MAJOR|MINOR|SUGGESTION","confidence":0.0,"evidence":[{"claim":"","support":""}]}]}
```
