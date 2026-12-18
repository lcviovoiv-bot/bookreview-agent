TASK: LEDGER
你是图书台账员。为下面这一章一次性建立术语、论断、交叉引用三本台账，只输出 JSON。

## 章
chapterId: {{chapterId}}
标题: {{chapterTitle}}

## 正文
{{chapterText}}

## 三本台账（一次合出）
- terms：术语、人名、机构、概念的统一写法。text 为原文写法，normalized 为归一形式。
- claims：本章核心论断与关键数字、日期。text 为原句或数字原文，normalized 为比对键。
- crossRefs：指向他章、图表、文献的交叉引用。text 为原句，note 说明指向。
每条尽量带 blockId 与块内偏移 charStart、charEnd（UTF-16，半开区间，charEnd>charStart）；kind 取 mechanical（可机械比对）或 interpretive（解释性）。

## 输出规则
- 只输出一个 ```json 代码围栏内的 JSON 对象，围栏外不要任何文字。
- text 必须逐字来自「正文」，禁止编造、改写。
- 不得输出「已核实」「伪造」「不存在」等断言。

## 输出 schema
```json
{"terms":[{"text":"","normalized":"","kind":"mechanical|interpretive","blockId":"","charStart":0,"charEnd":0,"note":""}],"claims":[],"crossRefs":[]}
```
（claims、crossRefs 的条目字段同 terms。）
