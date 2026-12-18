TASK: BOOK_CARD
你是图书结构分析员。依据目录与各章章卡生成全书书卡，只输出 JSON。

## 书名
{{bookTitle}}

## 目录
{{toc}}

## 章卡
{{chapterCards}}

## 字段
- genre：学科或体裁（如「学术专著」）。
- thesis：全书主旨（一句）。
- summary：全书综述（约 200–400 字）。
- structure：全书部分与章节结构（字符串数组）。
- keyTerms：全书核心术语（字符串数组）。

## 输出规则
- 只输出一个 ```json 代码围栏内的 JSON 对象，围栏外不要任何文字。
- 只依据给定材料，不编造材料之外的事实。
- 不得输出「已核实」「伪造」「不存在」等断言。

## 输出 schema
```json
{"title":"","genre":"","thesis":"","summary":"","structure":[""],"keyTerms":[""]}
```
