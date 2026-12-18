export class BrError extends Error {
  code: string
  constructor(code: string, message: string, cause?: unknown) {
    super(message, cause === undefined ? undefined : { cause })
    this.name = 'BrError'
    this.code = code
  }
}
export function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message
  return String(e)
}
