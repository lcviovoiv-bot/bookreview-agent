/**
 * src/config/path-map.ts —— 方案 §9.1 / §4 路径 → 仓库实际落点的等价映射表（m-6 / i-1）。
 *
 * 方案书写的是设计视图的模块路径；实现按「最小可行、同源复用」做了合并（如 9 通道 → channels/index.ts、
 * genre.json → constants.ts 的 DEFAULT_GENRE、context-budget.ts → runtime.ts 的 contextBudget）。
 * 本表让这些合并成为**显式工件**，供 lead 在 DECISIONS 记一条等价映射决策、供 ci-assert / 文档引用；
 * 不再让方案树与仓库树无声不一致。
 *
 * 只读常量：零外部依赖；相对导入仅本仓（本文件无 import）。
 */

export interface PathMapping {
  /** 方案 v1.7 §4 / §9.1 中写的路径 */
  planPath: string
  /** 仓库实际落点（可能多个） */
  actualPaths: string[]
  /** 等价 / 合并说明 */
  note: string
}

/** 方案路径 → 实际路径等价映射（逐项对应 AUDIT-SPEC m-6 列举的不一致项 + m-2 三个落点）。 */
export const PATH_MAP: readonly PathMapping[] = [
  { planPath: 'src/config/genre.json', actualPaths: ['src/config/constants.ts'], note: 'DEFAULT_GENRE / DEFAULT_STYLE_GUIDE / CATEGORIES 冻结常量写在 constants.ts（零 JSON 运行时读取）' },
  { planPath: 'src/config/context-budget.ts', actualPaths: ['src/config/constants.ts', 'src/config/runtime.ts'], note: 'WINDOW_BUDGET 静态表在 constants.ts；运行时 contextWindow / contextBudget 在 runtime.ts 的 RuntimeInfo' },
  { planPath: 'src/llm/parse-ref.ts', actualPaths: ['src/agents/ref-compare.ts', 'src/llm/'], note: '脏题录 PARSE_REF 解析与程序解析比对在 agents/ref-compare.ts（D-035），基础 LLM 客户端在 llm/' },
  { planPath: 'src/llm/learn.ts', actualPaths: ['src/cli.ts'], note: 'LEARN/S8 读 actions.jsonl 的入口在 cli.ts 的 learn 子命令（由 lead 拥有）' },
  { planPath: 'src/mechanical/etype-map.ts', actualPaths: ['src/mechanical/etype-map.ts'], note: '本任务 m-2 已补齐真实工件（13 项对照表 + coverage() + checkEtypeCoverage()）' },
  { planPath: 'src/mechanical/checkers/*.ts', actualPaths: ['src/mechanical/rules/*.ts', 'src/mechanical/index.ts'], note: '机械检查器按 R-* 文本规则分文件（punctuation / style / lexicon-rules），统一由 index.ts 汇总' },
  { planPath: 'src/agents/channels/c1.ts … c9.ts（9 通道分文件）', actualPaths: ['src/agents/channels/index.ts'], note: 'C1–C9 全书通道在同一文件内按 id 分派（同源复用，避免 9 个近乎相同的文件）' },
  { planPath: 'src/edit/replace.ts', actualPaths: ['src/edit/replace.ts', 'src/edit/export-from-actions.ts'], note: '本任务 m-2 补 confirm-channel 薄封装 replaceFromActions()，底层 exportFromActions 保持唯一实现' },
  { planPath: 'src/viewer/index.html + src/viewer/app.ts', actualPaths: ['src/viewer/render.ts', 'src/viewer/index.html', 'src/viewer/app.ts'], note: 'render.ts 以模板字符串内联 CSS/JS 生成单文件 HTML 零外链；本任务抽出可复用 index.html 模板 + app.ts 脚本导出，render.ts 仍内联二者' },
  { planPath: 'src/report/render-md.ts 硬编码 etype 常量', actualPaths: ['src/mechanical/etype-map.ts'], note: '报告 §9.2 的 11/13 与 gaps 从 etype-map.coverage() 取，不再硬编码（由 lead 接入 ctx.etype）' },
]

/** 按方案路径查映射（未命中返回 undefined）。 */
export function findPathMapping(planPath: string): PathMapping | undefined {
  return PATH_MAP.find(m => m.planPath === planPath)
}

/** 是否存在某个实际落点与给定路径一致（支持前缀匹配）。 */
export function hasActualPath(path: string): boolean {
  return PATH_MAP.some(m => m.actualPaths.some(p => p === path || p.startsWith(path.replace(/\/$/, '') + '/')))
}
