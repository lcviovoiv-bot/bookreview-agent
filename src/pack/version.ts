/**
 * src/pack/version.ts —— 知识包版本号解析 / 比较（防回滚比较用）。
 *
 * 版本串：点分数字段（'1.0.0'）+ 可选 '-suffix'（按段比较）。
 * 缺失段视为 0：'1.0' === '1.0.0'。
 */

export function isValidVersion(v: unknown): v is string {
  if (typeof v !== 'string') return false
  if (v.length === 0 || v.length > 64) return false
  return /^\d+(?:\.\d+)*(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(v)
}

function tokens(v: string): string[] {
  return String(v)
    .split(/[.\-+_]/)
    .filter((t) => t !== '')
}

function isNum(t: string | undefined): t is string {
  return t !== undefined && /^\d+$/.test(t)
}

/** a > b → 1；a < b → -1；相等 → 0。缺段当 0；数字段 > 非数字段。 */
export function compareVersions(a: string, b: string): number {
  const ta = tokens(a)
  const tb = tokens(b)
  const n = Math.max(ta.length, tb.length)
  for (let i = 0; i < n; i++) {
    const x = ta[i]
    const y = tb[i]
    if (x === undefined && y === undefined) return 0
    if (x === undefined) return isNum(y) && Number(y) === 0 ? 0 : -1
    if (y === undefined) return isNum(x) && Number(x) === 0 ? 0 : 1
    const nx = isNum(x)
    const ny = isNum(y)
    if (nx && ny) {
      const d = Number(x) - Number(y)
      if (d !== 0) return d < 0 ? -1 : 1
    } else if (nx !== ny) {
      return nx ? 1 : -1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}
