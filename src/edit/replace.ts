/**
 * src/edit/replace.ts —— `replace` 子命令的 confirm-channel 薄封装（方案 §4 行 223；m-2）。
 *
 * 原 CLI `replace` 复用 `cmdFix(a,'confirm')`，能力等价但缺独立文件落点。本模块把「仅确认通道」语义
 * 收敛为一个可复用导出 `replaceFromActions()`：
 *   - 只执行 `actionPolicy=confirm && editorState=adopted && confirmState=confirmed` 的 B 类条目；
 *   - 默认 `requireAllConfirmed: true`（有未确认 B 类时抛 UNCONFIRMED_PENDING，先不写任何文件；
 *     红线 3：未确认条目不得进结论、不得被替换）；
 *   - 默认不自动采纳 A 类（`autoAdoptA:false`）——replace 是确认通道，A 类由 `fix` 处理；
 *   - 底层唯一实现仍是 `exportFromActions`（不复制写回 / 账本 / 勘误逻辑）。
 *
 * `src/cli.ts` 由 lead 拥有：本任务只提供导出，CLI 接入由 lead 完成。
 * 运行时：Node 24 原生 TS（仅可擦除语法），零外部依赖。
 */
import { exportFromActions } from './export-from-actions.ts'
import type { ExportFromActionsInput } from './export-from-actions.ts'
import type { ExportResult } from './types.ts'

export type ReplaceInput = Omit<ExportFromActionsInput, 'requireAllConfirmed' | 'autoAdoptA'> & {
  /** 缺省 true：存在未确认 B 类时拒绝整个批次（replace 语义）。传 false 时按 skip 处理并留 skipped.jsonl。 */
  requireAllConfirmed?: boolean
  /** 缺省 false：replace 不自动采纳 A 类；需要 fix 全通道时走 exportFromActions。 */
  autoAdoptA?: boolean
}

/**
 * confirm-channel 替换入口：等价于 `fix --channel confirm`，但把「只认已确认 B 类」写进默认参数。
 * 返回 ExportResult；异常行为（UNCONFIRMED_PENDING 等）与 exportFromActions 一致。
 */
export async function replaceFromActions(input: ReplaceInput): Promise<ExportResult> {
  return exportFromActions({
    ...input,
    requireAllConfirmed: input.requireAllConfirmed ?? true,
    autoAdoptA: input.autoAdoptA ?? false,
  })
}
