/**
 * URL 凭据脱敏（D-117，F-07 修复）。
 *
 * `--base-url http://user:pass@host/v1` 一类 URL 的 userinfo 不得原样落进 runtime.json / 日志 / 报错文本；
 * 同时把它从实际请求 URL 里剥掉——Node 的 fetch 会直接拒绝带 credentials 的 URL
 * （`Request cannot be constructed from a URL that includes credentials`）。
 */

/** 去掉 URL 中的 userinfo（`http://user:pass@host:1/v1` → `http://host:1/v1`）；非 URL 原样返回。 */
export function stripUrlCredentials(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0) return raw
  try {
    const u = new URL(raw)
    if (u.username === '' && u.password === '') return raw
    u.username = ''
    u.password = ''
    return u.toString()
  } catch {
    // r2 #2 / r3 #2：非法 URL（new URL 抛错 → 密码里可能含 ? # / @ 空白等）→ 整串从 scheme:// 到**最后一个 @** 剥掉，
    // 只留 @ 之后的主机部分（保守的 redact 正则跨不过 ?/#，会漏）。调用方传的已是非 URL 的串时才走这里。
    if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) return raw
    return raw.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/).*@/, '$1')
  }
}

/**
 * 文本里出现的 URL 一律脱敏（用于报错文本 / warnings 等无法控制来源的字符串）：
 * `http://user:pass@host/…` → `http://host/…`（保留路径与其余文本）。
 */
export function redactUrlCredentialsInText(text: string): string {
  if (typeof text !== 'string' || text.length === 0) return text
  // r2 #8：userinfo 字符类排除 ? 与 #，避免把 `http://host:8000?email=editor@example.com` 的 query 当 userinfo 剥掉
  return text.replace(/(https?:\/\/)([^/\s:@?#]+)(?::[^/\s@?#]*)?@/gi, '$1')
}
