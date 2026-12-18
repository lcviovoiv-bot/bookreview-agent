/**
 * src/format/index.ts —— 格式调整支线（B5F）统一出口。
 * 规则目录 / 扫描 / 计划（eng-fmt-a）＋ 应用 / 回滚 / 草案（本文件所属批次）。
 */
export * from './rules.ts'
export * from './scan.ts'
export * from './plan.ts'
export * from './apply.ts'
export * from './rollback.ts'
export * from './draft.ts'
