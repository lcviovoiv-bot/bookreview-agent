/**
 * src/pack/version.ts —— 知识包版本号解析 / 比较（防回滚比较用）。
 *
 * 版本串：semver 口径 `MAJOR.MINOR.PATCH[-prerelease]`。
 *   - core 段逐段按数字比较；缺段视为 0：'1.0' === '1.0.0'。
 *   - 预发布后缀：**有后缀 < 无后缀**（1.0.0-rc1 < 1.0.0）；两边都有后缀时逐标识符比较：
 *     纯数字标识符按数值比，数字标识符 < 非数字标识符，非数字按 ASCII 字典序；
 *     前缀相同时短的小（1.0.0-rc < 1.0.0-rc.1）。
 */

export function isValidVersion(v: unknown): v is string {
  if (typeof v !== 'string') return false
  if (v.length === 0 || v.length > 64) return false
  return /^\d+(?:\.\d+)*(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?$/.test(v)
}

function splitVersion(v: string): { core: string[]; pre: string[] } {
  const s = String(v)
  const dash = s.indexOf('-')
  const corePart = dash < 0 ? s : s.slice(0, dash)
  const prePart = dash < 0 ? '' : s.slice(dash + 1)
  return {
    core: corePart.split('.').filter((t) => t !== ''),
    pre: prePart === '' ? [] : prePart.split(/[.-]/).filter((t) => t !== ''),
  }
}

function isNum(t: string): boolean {
  return /^\d+$/.test(t)
}

/** a > b → 1；a < b → -1；相等 → 0。 */
export function compareVersions(a: string, b: string): number {
  const va = splitVersion(a)
  const vb = splitVersion(b)
  const n = Math.max(va.core.length, vb.core.length)
  for (let i = 0; i < n; i++) {
    const xs = va.core[i] ?? '0'
    const ys = vb.core[i] ?? '0'
    // D-117（F-16）：数字段按数值比；非数字段退回字典序（旧实现 Number('x')=NaN 会让 NaN!==NaN 恒真 → 返回 1「新的大」）
    const xn = /^\d+$/.test(xs)
    const yn = /^\d+$/.test(ys)
    if (xn && yn) {
      const x = Number(xs)
      const y = Number(ys)
      if (x !== y) return x < y ? -1 : 1
    } else if (xs !== ys) {
      return xs < ys ? -1 : 1
    }
  }
  // core 相等 → 预发布后缀：有后缀 < 无后缀
  if (va.pre.length === 0 && vb.pre.length === 0) return 0
  if (va.pre.length === 0) return 1
  if (vb.pre.length === 0) return -1
  const m = Math.max(va.pre.length, vb.pre.length)
  for (let i = 0; i < m; i++) {
    const x = va.pre[i]
    const y = vb.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const nx = isNum(x)
    const ny = isNum(y)
    if (nx && ny) {
      const d = Number(x) - Number(y)
      if (d !== 0) return d < 0 ? -1 : 1
    } else if (nx !== ny) {
      return nx ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}
