TASK: MERGE
你是章级归并员。把本章各窗候选合并去重、统一严重度并给出章评，只输出 JSON。

## 章
chapterId: {{chapterId}}
标题: {{chapterTitle}}

## 机械层已知项
{{mechanicalKnown}}

## 各窗候选（JSON）
{{windowCandidates}}

## 任务
- candidates：去重合并后的候选（同锚点合并，保留最有力的 quote 与依据）。
- chapterComment：本章总评（约 100–200 字）。
- rejected：被否决的候选（给 index 与理由）。

## 输出规则
- 只输出一个 ```json 代码围栏内的 JSON 对象，围栏外不要任何文字。
- quote 必须逐字来自候选或已知项给出的原文，禁止编造、改写。
- 不得输出「已核实」「伪造」「不存在」等断言。

## 输出 schema
```json
{"candidates":[{"blockId":"","quote":"","summary":"","bodyMarkdown":"","category":"","suggestedTriage":"error|suspected|hint|risk","suggestedSeverity":"BLOCKER|CRITICAL|MAJOR|MINOR|SUGGESTION","confidence":0.0,"evidence":[{"claim":"","support":""}]}],"chapterComment":"","rejected":[{"index":0,"reason":""}]}
```
