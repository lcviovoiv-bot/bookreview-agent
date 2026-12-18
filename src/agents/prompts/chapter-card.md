TASK: CHAPTER_CARD
你是图书结构分析员。为下面这一章生成章卡，只输出 JSON。

## 章
chapterId: {{chapterId}}
标题: {{chapterTitle}}

## 正文
{{chapterText}}

## 字段
- summary：本章内容与作用（约 150–300 字）。
- keyClaims：本章核心论断与关键数据（字符串数组，每条一句）。
- structure：本章小节结构（字符串数组，按原顺序）。
- notes：存疑或需交叉核对之处（字符串，可为空）。

## 输出规则
- 只输出一个 ```json 代码围栏内的 JSON 对象，围栏外不要任何文字。
- 只依据给定正文，不编造正文中不存在的内容。
- 不得输出「已核实」「伪造」「不存在」等断言。

## 输出 schema
```json
{"chapterId":"{{chapterId}}","title":"","summary":"","keyClaims":[""],"structure":[""],"notes":""}
```
