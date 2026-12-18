/**
 * src/pack/validate.ts —— 知识包层的小型校验助手（日期 / 纯对象）。
 */

export function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** 严格 YYYY-MM-DD（日历合法；2026-02-30 → false）。 */
export function isIsoDate(v: unknown): v is string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false
  const d = new Date(`${v}T00:00:00.000Z`)
  if (Number.isNaN(d.getTime())) return false
  return d.toISOString().slice(0, 10) === v
}

/** ISO 8601 日期时间（必须带日期 + T + 时:分；可被 Date.parse）。 */
export function isIsoDateTime(v: unknown): v is string {
  if (typeof v !== 'string') return false
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return false
  if (!isIsoDate(v.slice(0, 10))) return false
  return !Number.isNaN(Date.parse(v))
}
