export function nowIso(): string { return new Date().toISOString() }
/** 本地日历日 YYYY-MM-DD（rev-cli #16：旧版用 UTC 日期，UTC+8 00:00–08:00 会差一天 →
 *  --as-of 缺省/知识包日期比对跨日错一天）。 */
export function today(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}
export function daysBetween(a: string, b: string): number {
  const da = Date.parse(a + 'T00:00:00Z'), db = Date.parse(b + 'T00:00:00Z')
  if (Number.isNaN(da) || Number.isNaN(db)) return NaN
  return Math.round((db - da) / 86400000)
}
export function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}
