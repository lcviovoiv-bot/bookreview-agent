/**
 * src/spec/out-layout.spec.ts —— v2.0 §3.5「Spec-as-Code」产物注册表（单一可执行来源）。
 *
 * 目的：永久杜绝 B-1 类「产物落盘但下游从未消费」的静默漏传。每个核心产物声明
 *   producer（写它的模块）与 consumer（读它的模块）；ci-assert 的 `artifact-no-orphan`
 *   断言会核对 consumer 源码中确实出现该产物键的读取/消费调用。
 *
 * 约束：零运行时依赖；纯数据 + 纯函数；只用可擦除 TS 语法。
 */
import type { OutLayoutKey } from '../store/run-dir.ts'

export interface ArtifactContract {
  /** OutLayout 键 */
  key: OutLayoutKey
  /** 产物语义（人读） */
  meaning: string
  /** 写入该产物的模块（相对 src/，用于审计，不强制路径） */
  producer: string
  /** 必须消费该产物的模块（相对仓库根，如 'src/report/baseline-disclosure.ts'） */
  consumer: string
  /** 允许的额外读取端（eval / 测试 / 可选阶段） */
  extraConsumers?: readonly string[]
}

/**
 * 核心流水线产物契约。不含纯内部中间件（checkpoint/cards 等只在单一阶段闭环）。
 * B-1 修复后 chapter-affairs / window-affairs 都在此登记：producer=run-review，
 * consumer=context/affairs 注入链（window-affairs 由 run-review 的 windowCtxInput 读）。
 */
export const ARTIFACT_CONTRACTS: readonly ArtifactContract[] = [
  { key: 'review', meaning: '评审快照（只读）', producer: 'src/agents/run-review.ts', consumer: 'src/store/effective.ts' },
  { key: 'effective', meaning: '有效裁决视图', producer: 'src/store/effective.ts', consumer: 'eval/replay-check.ts' },
  { key: 'reportMd', meaning: 'Markdown 审稿意见书', producer: 'src/agents/run-review.ts', consumer: 'src/report/audit.ts' },
  { key: 'disagreement', meaning: '分歧与表决账', producer: 'src/agents/run-review.ts', consumer: 'src/report/render-md.ts' },
  { key: 'unanchored', meaning: '无锚点候选', producer: 'src/agents/run-review.ts', consumer: 'src/report/audit.ts' },
  { key: 'bookmap', meaning: '三级 BookMap', producer: 'src/structure/bookmap.ts', consumer: 'src/agents/run-review.ts' },
  { key: 'claims', meaning: '主张台账', producer: 'src/agents/run-review.ts', consumer: 'src/mechanical/kb/index.ts' },
  { key: 'chapterAffairsContext', meaning: '章级时政上下文（B-1）', producer: 'src/agents/run-review.ts', consumer: 'src/agents/run-review.ts' },
  { key: 'windowAffairsContext', meaning: '窗级时政上下文（B-1）', producer: 'src/agents/run-review.ts', consumer: 'src/agents/run-review.ts' },
]

/** 返回全部登记键（供静态断言核对 OutLayout 一致性）。 */
export function contractedKeys(): readonly OutLayoutKey[] {
  return ARTIFACT_CONTRACTS.map((c) => c.key)
}
