/**
 * src/util/platform.ts —— 跨平台（Windows / macOS / Linux）路径与入口判断的小工具。
 *
 * 背景（Windows 兼容修复）：
 *  - Windows 上 `process.argv[1]` 与 `fileURLToPath(import.meta.url)` 可能**盘符大小写不一致**
 *    （`C:\\…` vs `c:\\…`），或一方经过 8.3 短名 / 符号链接归一化 → `===` 直接比较会判 false，
 *    脚本被当「被 import 的模块」而**静默不执行**（CLI 无输出、退出码 0）。
 *    这里统一用「lower-case 的 URL href」或「realpath 归一化后的路径」比较。
 *  - Windows 路径分隔符是 `\\`：所有拼路径的地方一律走 `node:path`（join/resolve），
 *    需要展示/日志的路径用 `toPosixPath()` 转成 `/`，避免断言/比较因分隔符不同而失败。
 *  - 这里只用 node:* 内置模块，零第三方依赖。
 */
import { chmodSync as chmodImpl, realpathSync, rmSync as rmSyncImpl } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

/** 路径 → 正斜杠形式（用于日志、断言、跨平台比较）。 */
export function toPosixPath(p: string): string {
  return p.replace(/\\/g, '/')
}

/** 比较两个路径是否指向同一文件（大小写敏感度按平台；Windows 一律不区分大小写）。 */
export function samePath(a: string, b: string): boolean {
  const norm = (s: string): string => {
    let t = s
    try { t = realpathSync(s) } catch { t = resolve(s) }
    t = toPosixPath(t)
    return process.platform === 'win32' ? t.toLowerCase() : t
  }
  return norm(a) === norm(b)
}

/**
 * 当前模块是否作为入口脚本被直接运行（`node path/to/x.ts`）。
 *
 * 比 `resolve(argv[1]) === fileURLToPath(import.meta.url)` 更稳：
 *   - `fileURLToPath` 与 `argv[1]` 的盘符大小写差异（Windows）不再误判；
 *   - 符号链接 / 8.3 短名导致的路径差异会被 realpath 归一化；
 *   - 比较两端都走 `pathToFileURL`（对含中文/空格的路径也安全）。
 *
 * @param metaUrl 传 `import.meta.url`
 * @param argv1   缺省 `process.argv[1]`
 */
export function isMainModule(metaUrl: string, argv1: string | undefined = process.argv[1]): boolean {
  if (typeof argv1 !== 'string' || argv1.length === 0) return false
  const norm = (input: string, isUrl: boolean): string => {
    let file = input
    try {
      file = isUrl ? fileURLToPath(input) : input
      // argv[1] 永远是文件系统路径（不是 URL）；只有 metaUrl 是 URL。
      file = realpathSync(file)
    } catch {
      try { file = isUrl ? fileURLToPath(input) : resolve(input) } catch { /* keep */ }
    }
    const href = pathToFileURL(file).href
    return process.platform === 'win32' ? href.toLowerCase() : href
  }
  try {
    return norm(argv1, false) === norm(metaUrl, true)
  } catch {
    return false
  }
}

/**
 * 安全删除（Windows 兼容）：`rmSync(recursive,force)` 在 Windows 上遇到被占用/只读文件
 * 会抛 EBUSY / EPERM / EACCES（测试里 `rmSync(tmpdir)` 常因此失败）。这里重试若干次，并把
 * 只读属性去掉后再删一次；最终失败也不抛（清理属 best-effort，不影响断言）。
 */
export function removeDirSafe(dir: string): void {
  let lastErr: unknown
  for (let i = 0; i < 5; i++) {
    try {
      rmSyncWrapper(dir)
      return
    } catch (e) {
      lastErr = e
      // 退避 50 / 100 / 200 / 400 ms
      const until = Date.now() + 50 * 2 ** i
      while (Date.now() < until) { /* busy wait (测试清理路径，最多 ~750ms) */ }
    }
  }
  void lastErr
}

function rmSyncWrapper(dir: string): void {
  try {
    rmSyncImpl(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 40 })
  } catch (e) {
    // 只读属性会导致 Windows EPERM：尝试 chmod 再删
    try { chmodImpl(dir, 0o700) } catch { /* ignore */ }
    throw e
  }
}
