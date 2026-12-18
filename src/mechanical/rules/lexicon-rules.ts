/**
 * src/mechanical/rules/lexicon-rules.ts —— 词库类文本规则（CONTRACTS §3 冻结 ruleId）。
 *
 * R-LITERAL-PAIR    params.pairs: [{from,to}] 块内字面替换（不跨块）
 * R-TYPO-PAIR       lexicon/混淆对表.tsv + 异形词.tsv + 社内词库命中 → 建议替换
 * R-LEXICON-BANNED  lexicon/规范词.tsv 禁用 / 慎用词 → 仅提示（triage: hint，ruleTag: banned_word_legit_quote）
 */
import type { Lexicon, RuleHit, RuleParams, TextRule } from '../types.ts'
import { findBannedHits, findTypoHits, getDefaultLexicon, typoEntryKey } from '../lexicon.ts'
import { applyExcludes, finalizeHits, mkHit } from './shared.ts'

const CAT_TYPO = 'typo'
const CAT_COMPLIANCE = 'compliance'

// ---------------------------------------------------------------- R-LITERAL-PAIR

interface LiteralPair { from: string; to: string; note?: string }

function readPairs(params?: RuleParams): LiteralPair[] {
  const v = params?.pairs
  if (!Array.isArray(v)) return []
  const out: LiteralPair[] = []
  for (const item of v) {
    if (!item || typeof item !== 'object') continue
    const r = item as Record<string, unknown>
    const from = r.from
    const to = r.to
    if (typeof from !== 'string' || typeof to !== 'string') continue
    if (from.length === 0 || from === to) continue
    const p: LiteralPair = { from, to }
    if (typeof r.note === 'string') p.note = r.note
    out.push(p)
  }
  return out
}

function scanLiteralPair(text: string, params?: RuleParams): RuleHit[] {
  const pairs = readPairs(params)
  if (pairs.length === 0 || !text) return []
  const hits: RuleHit[] = []
  const d = { triage: 'error' as const, severity: 'MINOR' as const, confidence: 'certain' as const }
  for (const p of pairs) {
    let from = 0
    for (;;) {
      const i = text.indexOf(p.from, from)
      if (i < 0) break
      from = i + 1
      if (p.to.startsWith(p.from)) {
        // 目标包含源串时（如 a→aa）只允许已经匹配的位置不再被重复命中：检查上下文
        // 简单的终止条件：若该位置已经是目标串的一部分（前文匹配了 from 且新串为 from+...），跳过
        // 为保证幂等，约定「若 text 在 i 处已包含 to 则跳过」
        if (text.startsWith(p.to, i)) continue
      }
      hits.push(
        mkHit('R-LITERAL-PAIR', text, i, i + p.from.length, p.to, `按编辑给定对照表：${p.from} → ${p.to}`, CAT_TYPO, {
          ...d,
          detail: { from: p.from, to: p.to },
        }),
      )
    }
  }
  const dedup = finalizeHits(text, hits)
  return applyExcludes(text, dedup, params)
}

export const R_LITERAL_PAIR: TextRule = {
  ruleId: 'R-LITERAL-PAIR',
  nameZh: '字面替换对',
  category: CAT_TYPO,
  scan: scanLiteralPair,
  describe: () => ({ params: ['pairs', 'exclude'], defaultExclude: ['代码', '网址'] }),
}

// ---------------------------------------------------------------- R-TYPO-PAIR

function scanTypoPair(text: string, params?: RuleParams): RuleHit[] {
  const lex = (params?.lexicon as Lexicon | undefined) ?? getDefaultLexicon()
  const hits = findTypoHits(text, lex).map((h) =>
    mkHit('R-TYPO-PAIR', text, h.charStart, h.charEnd, h.pair.right, `词表命中：${h.pair.wrong} → ${h.pair.right}`, CAT_TYPO, {
      triage: 'error' as const,
      severity: 'MINOR' as const,
      confidence: 'certain' as const,
      detail: { lexiconEntry: typoEntryKey(h.pair), kind: h.pair.kind, reason: h.pair.reason },
    }),
  )
  return finalizeHits(text, applyExcludes(text, hits, params))
}

export const R_TYPO_PAIR: TextRule = {
  ruleId: 'R-TYPO-PAIR',
  nameZh: '混淆对 / 异形词',
  category: CAT_TYPO,
  scan: scanTypoPair,
  describe: () => ({
    params: ['lexicon', 'exclude'],
    defaultExclude: ['代码', '网址', '邮箱', '引文块（由裁决层按 block.excluded 排除）'],
  }),
}

// ---------------------------------------------------------------- R-LEXICON-BANNED

function scanLexiconBanned(text: string, params?: RuleParams): RuleHit[] {
  const lex = (params?.lexicon as Lexicon | undefined) ?? getDefaultLexicon()
  const hits = findBannedHits(text, lex).map((h) =>
    mkHit('R-LEXICON-BANNED', text, h.charStart, h.charEnd, text.slice(h.charStart, h.charEnd), `规范词表命中（${h.entry.kind === 'banned' ? '禁用' : '慎用'}）：${h.entry.word}；${h.entry.reason}`, CAT_COMPLIANCE, {
      triage: 'hint' as const,
      severity: 'MINOR' as const,
      confidence: 'certain' as const,
      ruleTag: 'banned_word_legit_quote',
      detail: { word: h.entry.word, kind: h.entry.kind, reason: h.entry.reason },
    }),
  )
  return finalizeHits(text, hits)
}

export const R_LEXICON_BANNED: TextRule = {
  ruleId: 'R-LEXICON-BANNED',
  nameZh: '规范词（禁用 / 慎用）',
  category: CAT_COMPLIANCE,
  scan: scanLexiconBanned,
  describe: () => ({
    params: ['lexicon'],
    defaultExclude: ['代码', '网址', '引文块（由裁决层按 block.excluded 排除）'],
  }),
}

export const LEXICON_RULES: TextRule[] = [R_LITERAL_PAIR, R_TYPO_PAIR, R_LEXICON_BANNED]
