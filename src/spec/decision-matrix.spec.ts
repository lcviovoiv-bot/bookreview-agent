/**
 * src/spec/decision-matrix.spec.ts —— v2.0 §3.6「Spec-as-Code」注册表之二：21 行裁决矩阵代码化。
 *
 * 权威来源：docs/plan/bookreview建设方案_大模型替代版_v1.7.md §7.2「矩阵」（20 行情形表）
 * + docs/plan/bookreview智能体_整合方案_v1.0.md §4.2 第 1 行「输入不可读（Q0）」；
 * 合计 **21 行**（v2.0 §3.6 称「21 行裁决矩阵」）。
 * 交叉校验对象：`src/fuse/matrix.ts` 的 `MATRIX`（13 个实现行 id）。
 *
 * 目的：
 *  1. 把方案表格冻结成唯一表 `DECISION_MATRIX`（每行：origin × triage × maxSeverity × confidence ×
 *     actionPolicy × confirmState × 确认后默认），文档表格由注册表自动生成；
 *  2. 提供 `lookupMatrix(origin, triage, hint?)` 便捷查询；
 *  3. `diffAgainstImplementation()` 逐行比对注册表与 `MATRIX` 实现——**不一致即列出差异**，
 *     ci-assert 的 `spec-registry-consistency` 断言据此判定失败（只增不放宽）。
 *
 * 实现行与方案行的映射（`implId`）：方案 §7.2 的多行在实现里合并为一条常量行（同一动作口径），
 * 注册表用 `implId` 声明「由哪条实现行承载」，比对按 implId 逐字段核对。
 *
 * 约束：零外部依赖；纯数据 + 纯函数；只用可擦除 TS 语法。
 */
import type { ActionPolicy, Confidence, ConfirmState, Origin, Severity, Triage } from '../contracts.ts'
import { MATRIX } from '../fuse/matrix.ts'

/** 裁决矩阵的一行（方案 §7.2 表格的代码化）。 */
export interface DecisionRow {
  /** 稳定 id（顺序与方案表行序一致） */
  readonly id: string
  /** 情形（人读，与方案表首列一致） */
  readonly situation: string
  readonly origin: Origin
  readonly triage: Triage
  /** pending 上限 / 允许的最高 severity */
  readonly maxSeverity: Severity
  readonly confidence: Confidence
  readonly actionPolicy: ActionPolicy
  readonly confirmState: ConfirmState | null
  /** 确认后默认级别（§7.1 定级表；无确认的行省略） */
  readonly confirmAfter?: Severity
  /** 承载该方案行的实现行 id（`MATRIX` 的键）；Q0 行无实现行（质检在 doc/quality.ts，不进裁决矩阵） */
  readonly implId?: string
  /** 方案出处（便于审计追溯） */
  readonly source: 'v1.7 §7.2' | 'v1.0 §4.2'
}

/**
 * 21 行裁决矩阵（冻结数组；顺序 = 方案行序）。
 *
 * 说明（口径不得放宽）：
 *  - A 类自动修改行 triage=error（表示「确定」），maxSeverity=MAJOR，confidence=certain，actionPolicy=auto；
 *  - 机械核验确定错行 maxSeverity=BLOCKER；含 llm 字段的题录一律 suspected/MAJOR + confirm；
 *  - PROOF_BOOK 长尾候选一律 confirm，确认后 MINOR（命中词表且影响语义 → MAJOR），**不得 BLOCKER/CRITICAL**；
 *  - rule_k 各行 pending 期间恒 suspected、最高 MAJOR，actionPolicy=confirm、confirmState=pending；
 *  - 禁用词合理引用行初始 hint、maxSeverity=MINOR、confidence=human、两条路径均禁调级；
 *  - 辞书释义 M-K1 definition 走**非确认 advice** 路径（无 confirmState），恒 suspected/MINOR；
 *  - risk 行不进结论，只入待核清单（maxSeverity=SUGGESTION、actionPolicy=risk）。
 */
export const DECISION_MATRIX: readonly DecisionRow[] = Object.freeze([
  // ---- v1.0 §4.2 第 1 行（Q0 质检，独立于 §7.2 的 20 行）
  {
    id: 'input_unreadable',
    situation: '输入不可读（乱码率 >2% / 扫描页 >10% / 字体损坏）',
    origin: 'mechanical', triage: 'error', maxSeverity: 'BLOCKER', confidence: 'certain',
    actionPolicy: 'auto', confirmState: null,
    source: 'v1.0 §4.2',
  },
  // ---- v1.7 §7.2 行 1–20
  {
    id: 'rule_auto',
    situation: 'A 类自动修改（标点 / 全半角 / 异形词 / 词表命中 / 著录格式：题录字段须全 regex）——确定错，只是轻微',
    origin: 'rule', triage: 'error', maxSeverity: 'MAJOR', confidence: 'certain',
    actionPolicy: 'auto', confirmState: null,
    implId: 'rule_auto',
    source: 'v1.7 §7.2',
  },
  {
    id: 'mechanical_certain',
    situation: '机械核验确定错（算错、编号落空、两处锚点数字矛盾、GB/T 7714 硬偏差）；题录字段含 llm 时不得定 error',
    origin: 'mechanical', triage: 'error', maxSeverity: 'BLOCKER', confidence: 'certain',
    actionPolicy: 'auto', confirmState: null,
    implId: 'mechanical_certain',
    source: 'v1.7 §7.2',
  },
  {
    id: 'llm_ref',
    situation: '含 llm 字段的题录（PARSE_REF 产物）：actionPolicy=confirm，须编辑逐条确认',
    origin: 'mechanical', triage: 'suspected', maxSeverity: 'MAJOR', confidence: 'single_pass',
    actionPolicy: 'confirm', confirmState: 'pending', confirmAfter: 'MAJOR',
    implId: 'llm_ref',
    source: 'v1.7 §7.2',
  },
  {
    id: 'longtail_model',
    situation: 'PROOF_BOOK 长尾错字 / 搭配候选（未命中词表；v1.7 归 B 类，actionPolicy: confirm）',
    origin: 'model', triage: 'suspected', maxSeverity: 'MAJOR', confidence: 'single_pass',
    actionPolicy: 'confirm', confirmState: 'pending', confirmAfter: 'MINOR',
    implId: 'longtail_model',
    source: 'v1.7 §7.2',
  },
  {
    id: 'longtail_wordlist',
    situation: '同上，且命中词表 / 规范表（定位来自 LLM，故不入 A 类、仍须确认）',
    origin: 'rule', triage: 'suspected', maxSeverity: 'MAJOR', confidence: 'certain',
    actionPolicy: 'confirm', confirmState: 'pending', confirmAfter: 'MINOR',
    implId: 'longtail_wordlist',
    source: 'v1.7 §7.2',
  },
  {
    id: 'semantic_multi_pass',
    situation: '语义 / 逻辑 / 结构候选：≥3 路同锚点 + ≥1 路可复现证据 + 辩论存活',
    origin: 'model', triage: 'error', maxSeverity: 'BLOCKER', confidence: 'multi_pass',
    actionPolicy: 'advice', confirmState: null,
    implId: 'semantic_multi_pass',
    source: 'v1.7 §7.2',
  },
  {
    id: 'semantic_suspected',
    situation: '语义候选：2 路或单路带证据 + 辩论存活',
    origin: 'model', triage: 'suspected', maxSeverity: 'MAJOR', confidence: 'single_pass',
    actionPolicy: 'advice', confirmState: null,
    implId: 'semantic_suspected',
    source: 'v1.7 §7.2',
  },
  {
    id: 'semantic_unadjudicated',
    situation: '解释性矛盾 / 辩论未裁决',
    origin: 'model', triage: 'suspected', maxSeverity: 'MAJOR', confidence: 'human',
    actionPolicy: 'advice', confirmState: null,
    implId: 'semantic_unadjudicated',
    source: 'v1.7 §7.2',
  },
  {
    id: 'cite_suspect_k_hit',
    situation: 'cite_suspect → M-K2 / M-K3 逐字命中',
    origin: 'rule_k', triage: 'suspected', maxSeverity: 'MAJOR', confidence: 'certain',
    actionPolicy: 'confirm', confirmState: 'pending', confirmAfter: 'BLOCKER',
    implId: 'rule_k',
    source: 'v1.7 §7.2',
  },
  {
    id: 'mk2n_p1',
    situation: 'M-K2N 谓词 P1 命中（稿件任职与 asOf 现任 / 前任不一致；任职链可算、包已审签才判）',
    origin: 'rule_k', triage: 'suspected', maxSeverity: 'MAJOR', confidence: 'certain',
    actionPolicy: 'confirm', confirmState: 'pending', confirmAfter: 'CRITICAL',
    implId: 'rule_k',
    source: 'v1.7 §7.2',
  },
  {
    id: 'mk2n_p2',
    situation: 'M-K2N 谓词 P2 命中（oldPattern 在 effectiveFrom 后仍被使用；经引述过滤）',
    origin: 'rule_k', triage: 'suspected', maxSeverity: 'MAJOR', confidence: 'certain',
    actionPolicy: 'confirm', confirmState: 'pending', confirmAfter: 'CRITICAL',
    implId: 'rule_k',
    source: 'v1.7 §7.2',
  },
  {
    id: 'mk2n_supersedes',
    situation: '时政增量条目 supersedes 指向旧表述，稿件仍用旧版',
    origin: 'rule_k', triage: 'suspected', maxSeverity: 'MAJOR', confidence: 'certain',
    actionPolicy: 'confirm', confirmState: 'pending', confirmAfter: 'CRITICAL',
    implId: 'rule_k',
    source: 'v1.7 §7.2',
  },
  {
    id: 'mk1_era_place_norm',
    situation: '纪年 / 地名 / 规范词 → M-K1 命中冲突（era_mismatch / place_admin_error → BLOCKER）',
    origin: 'rule_k', triage: 'suspected', maxSeverity: 'MAJOR', confidence: 'certain',
    actionPolicy: 'confirm', confirmState: 'pending', confirmAfter: 'MAJOR',
    implId: 'rule_k',
    source: 'v1.7 §7.2',
  },
  {
    id: 'version_drift',
    situation: '新旧版本差异（法规已修订 / 职务已变更，稿件用旧表述）',
    origin: 'rule_k', triage: 'suspected', maxSeverity: 'MAJOR', confidence: 'certain',
    actionPolicy: 'confirm', confirmState: 'pending', confirmAfter: 'CRITICAL',
    implId: 'rule_k',
    source: 'v1.7 §7.2',
  },
  {
    id: 'hint_legit_quote',
    situation: '禁用 / 慎用词命中但语境为合理引用 / 转述（ruleTag: banned_word_legit_quote）；两条路径均禁调级',
    origin: 'rule_k', triage: 'hint', maxSeverity: 'MINOR', confidence: 'human',
    actionPolicy: 'confirm', confirmState: 'pending', confirmAfter: 'MINOR',
    implId: 'hint_legit_quote',
    source: 'v1.7 §7.2',
  },
  {
    id: 'definition_advice',
    situation: '辞书释义命中 M-K1 definition 基线（非权威；维持 suspected / MINOR，待核辞书）',
    origin: 'rule', triage: 'suspected', maxSeverity: 'MINOR', confidence: 'single_pass',
    actionPolicy: 'advice', confirmState: null,
    implId: 'definition_advice',
    source: 'v1.7 §7.2',
  },
  {
    id: 'cite_suspect_no_k',
    situation: 'cite_suspect → K 包未命中（涉政 / 讲话 / 法规）',
    origin: 'model', triage: 'risk', maxSeverity: 'SUGGESTION', confidence: 'human',
    actionPolicy: 'risk', confirmState: null,
    implId: 'risk',
    source: 'v1.7 §7.2',
  },
  {
    id: 'affairs_unverified',
    situation: '时政：LLM 提示可能已过时但无 P1/P2 命中；或时政包 stale=true；或包未审签',
    origin: 'model', triage: 'risk', maxSeverity: 'SUGGESTION', confidence: 'human',
    actionPolicy: 'risk', confirmState: null,
    implId: 'risk',
    source: 'v1.7 §7.2',
  },
  {
    id: 'dictionary_unverified',
    situation: '辞书释义 / 生卒 / 人物身份（LLM 候选，无授权、基线未覆盖）',
    origin: 'model', triage: 'risk', maxSeverity: 'SUGGESTION', confidence: 'human',
    actionPolicy: 'risk', confirmState: null,
    implId: 'risk',
    source: 'v1.7 §7.2',
  },
  {
    id: 'style_advice',
    situation: '风格 / 可选改进',
    origin: 'model', triage: 'hint', maxSeverity: 'SUGGESTION', confidence: 'single_pass',
    actionPolicy: 'advice', confirmState: null,
    implId: 'style_advice',
    source: 'v1.7 §7.2',
  },
] as const satisfies readonly DecisionRow[])

/** 方案矩阵行数（冻结期望值：21）。 */
export const DECISION_MATRIX_ROWS = 21

export interface MatrixLookup {
  origin: Origin
  triage: Triage
  /** 可选：初始 triage 为 hint 的 rule_k 行（禁用词合理引用）需要显式 hint 才能命中 */
  hint?: boolean
}

/**
 * 按 (origin, triage) 查唯一行；同一 (origin, triage) 有多行时按声明序取第一条。
 * `hint=true` 且 origin=rule_k/triage=hint → 精确命中 `hint_legit_quote`。
 * 查不到返回 `undefined`（不抛）。
 */
export function lookupMatrix(origin: Origin, triage: Triage, hint = false): DecisionRow | undefined {
  if (hint && origin === 'rule_k' && triage === 'hint') {
    return DECISION_MATRIX.find((r) => r.id === 'hint_legit_quote')
  }
  return DECISION_MATRIX.find((r) => r.origin === origin && r.triage === triage)
}

/** 按 id 取一行（不存在返回 undefined）。 */
export function matrixRowById(id: string): DecisionRow | undefined {
  return DECISION_MATRIX.find((r) => r.id === id)
}

export interface MatrixDiff {
  ok: boolean
  /** 差异列表（人读；空数组 = 注册表与实现一致） */
  diffs: string[]
}

/** 实现侧矩阵行的最小形状（`src/fuse/matrix.ts` 的 `MatrixRow` 子集；供比对与测试注入用）。 */
export interface ImplMatrixRow {
  id: string
  origin: Origin
  triage: Triage
  maxSeverity: Severity
  confidence: Confidence
  actionPolicy: ActionPolicy
  confirmState: ConfirmState | null
  confirmAfter?: Severity
}

/**
 * 注册表 ↔ 实现（`src/fuse/matrix.ts` 的 `MATRIX`）逐行比对。
 * `impl` 缺省取真实实现；测试可注入被篡改的副本验证「差异真的会被报出来」。
 *
 * 判据：
 *  1. 注册表行数 = 21；
 *  2. 注册表 id 唯一；
 *  3. 每个声明了 `implId` 的方案行，其 implId 必须存在于 `MATRIX`，且
 *     origin / triage / maxSeverity / confidence / actionPolicy / confirmState 六个字段逐字段相等；
 *     若方案行带 `confirmAfter`，实现的 `confirmAfter` 不得与之冲突（实现为 undefined 视为不声明，
 *     只在实现明确给了不同值时报差异——长尾行 / 题录行 / 禁用词行的确认后默认必须一致）；
 *  4. `MATRIX` 中存在但注册表未通过 implId 承载的行（孤儿实现行）→ 差异；
 *  5. 硬口径不变量：actionPolicy=confirm 的行 confirmState 必须是 'pending'；
 *     rule_k 行 pending 期间 maxSeverity 不得高于 MAJOR；risk 行不得进结论（maxSeverity=SUGGESTION）。
 */
export function diffAgainstImplementation(
  registry: readonly DecisionRow[] = DECISION_MATRIX,
  impl: Record<string, ImplMatrixRow | undefined> = MATRIX as Record<string, ImplMatrixRow | undefined>,
): MatrixDiff {
  const diffs: string[] = []

  if (registry.length !== DECISION_MATRIX_ROWS) {
    diffs.push(`注册表应为 ${DECISION_MATRIX_ROWS} 行，实测 ${registry.length}`)
  }
  const ids = registry.map((r) => r.id)
  const dup = ids.find((id, i) => ids.indexOf(id) !== i)
  if (dup) diffs.push(`注册表 id 重复：${dup}`)

  const covered = new Set<string>()
  for (const row of registry) {
    // 不变量（方案硬口径，与实现无关）
    if (row.actionPolicy === 'confirm' && row.confirmState !== 'pending') {
      diffs.push(`${row.id}: actionPolicy=confirm 的行 confirmState 必须是 pending，实测 ${String(row.confirmState)}`)
    }
    if (row.origin === 'rule_k' && (row.maxSeverity === 'BLOCKER' || row.maxSeverity === 'CRITICAL')) {
      diffs.push(`${row.id}: rule_k 行 pending 上限不得高于 MAJOR，实测 ${row.maxSeverity}`)
    }
    if (row.triage === 'risk' && row.maxSeverity !== 'SUGGESTION') {
      diffs.push(`${row.id}: risk 行不得进结论，maxSeverity 应为 SUGGESTION，实测 ${row.maxSeverity}`)
    }

    if (!row.implId) continue
    covered.add(row.implId)
    const m = impl[row.implId]
    if (!m) {
      diffs.push(`${row.id}: 实现缺矩阵行 ${row.implId}`)
      continue
    }
    const fields: readonly [string, string, string][] = [
      ['origin', row.origin, m.origin],
      ['triage', row.triage, m.triage],
      ['maxSeverity', row.maxSeverity, m.maxSeverity],
      ['confidence', row.confidence, m.confidence],
      ['actionPolicy', row.actionPolicy, m.actionPolicy],
      ['confirmState', String(row.confirmState), String(m.confirmState)],
    ]
    for (const [name, want, got] of fields) {
      if (want !== got) diffs.push(`${row.id} → ${row.implId}.${name}: 注册表 ${want}，实现 ${got}`)
    }
    if (row.confirmAfter !== undefined && m.confirmAfter !== undefined && row.confirmAfter !== m.confirmAfter) {
      diffs.push(`${row.id} → ${row.implId}.confirmAfter: 注册表 ${row.confirmAfter}，实现 ${m.confirmAfter}`)
    }
  }

  for (const key of Object.keys(impl)) {
    if (!covered.has(key)) diffs.push(`实现矩阵行 ${key} 未被注册表任何方案行承载（孤儿行）`)
  }

  return { ok: diffs.length === 0, diffs }
}
