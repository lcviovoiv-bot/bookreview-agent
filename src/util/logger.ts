export type LogLevel = 'debug' | 'info' | 'warn' | 'error'
const order: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }
let level: LogLevel = (process.env.BOOKREVIEW_LOG as LogLevel) || 'info'
export function setLogLevel(l: LogLevel) { level = l }
export function log(l: LogLevel, msg: string) { if (order[l] >= order[level]) process.stderr.write(`[${l}] ${msg}\n`) }
export const logger = { debug: (m: string) => log('debug', m), info: (m: string) => log('info', m), warn: (m: string) => log('warn', m), error: (m: string) => log('error', m) }
