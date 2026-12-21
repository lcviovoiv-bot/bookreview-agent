/**
 * src/mechanical/kb/norms.ts —— M-K1 规范词 / 异形词 / 辞书 definition 基线（B2-04）。
 *
 * 依据：v1.7 §5（M-K1 行：释义字段 `definition` 来源标 non_authoritative，命中一律 triage suspected、
 * confidence single_pass、强制标「非权威释义，待核辞书」，不进 error）、§7.1 定级表、§7.2 矩阵。
 *
 * 处理 M-K1 的三种条目（kind）：
 *   - 'typo_pair' / 'heteronym' / 'norm_word'（及 meta.kind 同值）→ 规范词形命中：
 *       literal = entry.text（错词 / 异形词）；newText = entry.pattern（推荐写法）；
 *       KB-MK1-NORM，ruleTag 'norm_word'，confirmSeverity 'MAJOR'（§7.1 M-K1 行默认）。
 *   - 'definition' → 辞书释义基线命中（**非权威**）：
 *       只做字面命中该词条（entry.text），**不对释义正确性下结论**，只给「非权威释义，待核辞书」候选；
 *       triage 'suspected'、severity 'MINOR'、confidence 'single_pass'、ruleTag 'definition_non_authoritative'、
  *       origin 'rule' / 无 confirmState / 无 confirmSeverity（不得 BLOCKER / CRITICAL，不进 error，不进系统替换）；
 *       文案**强制**含「非权威释义，待核辞书」。
 *   - 其它 kind 由 era.ts 处理（era / place）。
 *
 * 规范词命中：origin 'rule_k'、confirmState 'pending'、triage 'suspected'、severity ≤ MAJOR、category 'compliance'；
 * 辞书 definition 命中：origin 'rule'、triage 'suspected'、severity MINOR、无 confirmState/confirmSeverity/newText、
 * 文案强制含「非权威释义，待核辞书」（§7.2），走非确认 advice 路径。basis.pack 恒必带（M-K1：effectiveFrom = null + packBuiltAt）。
 */
import type { BookMap } from '../../contracts.ts'
import type { PackEntry } from '../../pack/types.ts'
import {
  adviceCandidate,
  basisOf,
  countEmptyLiteral,
  emptyPass,
  ruleKCandidate,
  scanLiterals,
  scannableBlocks,
  sortedEntries,
  supersedesOf,
} from './shared.ts'
import type { PackInfo } from './shared.ts'
import type { KbCtx, KbPassResult } from './types.ts'

const str = (v: unknown): string => (typeof v === 'string' ? v : '')

/** 辞书 definition 的强制文案。 */
export const DEFINITION_LABEL = '非权威释义，待核辞书'

/** 规范词 / 异形词类 kind。 */
export const NORM_KINDS: readonly string[] = ['typo_pair', 'heteronym', 'norm_word']

/** M-K1 的 kind 是否由本模块处理（definition 或规范词）。 */
export function isNormKind(kind: string): boolean {
  return kind === 'definition' || NORM_KINDS.includes(kind)
}

/** definition 条目是否被包标为 non_authoritative（meta.source / meta.authority）。 */
function isNonAuthoritative(entry: PackEntry): boolean {
  const m = (entry.meta ?? {}) as Record<string, unknown>
  return str(m.source) === 'non_authoritative' || str(m.authority) === 'non_authoritative'
}

function definitionGloss(entry: PackEntry): string {
  const m = (entry.meta ?? {}) as Record<string, unknown>
  const d = str(m.definition) || str(entry.pattern)
  return d
}

/** M-K1 规范词 / 异形词 / 辞书 definition 检查：规范词返回 rule_k 候选，definition 返回非确认 advice 候选。 */
export function checkNorms(bm: BookMap, packs: PackInfo[], ctx: KbCtx): KbPassResult {
  const out = emptyPass()
  const blocks = scannableBlocks(bm).list

  for (const pack of packs) {
    if (pack.packId !== 'M-K1') continue
    for (const entry of sortedEntries(pack)) {
      const kind = str(entry.kind)
      if (!isNormKind(kind)) continue

      if (kind === 'definition') {
        const word = str(entry.text)
        if (word === '') {
          countEmptyLiteral(ctx)
          continue
        }
        const basis = basisOf(pack, entry, null, supersedesOf(entry))
        const gloss = definitionGloss(entry)
        const nonAuth = isNonAuthoritative(entry)
        for (const { block } of blocks) {
          for (const hit of scanLiterals(block.text, [word])) {
            out.candidates.push(adviceCandidate({
              packId: 'M-K1',
              basis,
              ruleId: 'KB-MK1-DEFINITION',
              ruleTag: 'definition_non_authoritative',
              blockId: block.blockId,
              charStart: hit.start,
              charEnd: hit.end,
              old: block.text.slice(hit.start, hit.end),
              message: `${DEFINITION_LABEL}：词条「${hit.literal}」命中 M-K1 辞书释义基线（非权威${nonAuth ? '' : '；包未标 non_authoritative'}）${gloss ? `；基线释义：${gloss}` : ''}。须编辑对照授权辞书后再定。`,
              severity: 'MINOR',
              confidence: 'single_pass',
              note: `${DEFINITION_LABEL}；source=${nonAuth ? 'non_authoritative' : 'unspecified'}`,
            }))
          }
        }
        continue
      }

      // 规范词 / 异形词
      const wrong = str(entry.text)
      if (wrong === '') {
        countEmptyLiteral(ctx)
        continue
      }
      const right = str(entry.pattern)
      const basis = basisOf(pack, entry, null, supersedesOf(entry))
      for (const { block } of blocks) {
        for (const hit of scanLiterals(block.text, [wrong])) {
          out.candidates.push(ruleKCandidate({
            packId: 'M-K1',
            basis,
            ruleId: 'KB-MK1-NORM',
            ruleTag: kind === 'heteronym' ? 'heteronym' : 'norm_word',
            blockId: block.blockId,
            charStart: hit.start,
            charEnd: hit.end,
            old: block.text.slice(hit.start, hit.end),
            ...(right !== '' && right !== wrong ? { newText: right } : {}),
            message: `规范词命中 M-K1「${hit.literal}」${right && right !== wrong ? ` → 推荐写法「${right}」` : ''}；须编辑确认语境后采用。`,
            confirmSeverity: 'MAJOR',
            note: kind,
          }))
        }
      }
    }
  }
  return out
}
