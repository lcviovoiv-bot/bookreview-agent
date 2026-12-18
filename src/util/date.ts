export function nowIso(): string { return new Date().toISOString() }
export function today(): string { return new Date().toISOString().slice(0, 10) }
export function daysBetween(a: string, b: string): number {
  const da = Date.parse(a + 'T00:00:00Z'), db = Date.parse(b + 'T00:00:00Z')
  if (Number.isNaN(da) || Number.isNaN(db)) return NaN
  return Math.round((db - da) / 86400000)
}
export function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}
