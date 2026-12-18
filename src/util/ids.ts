import { shortHash } from './hash.ts'

/** Deterministic, readable comment id: c-<chapterNo3>-<hash8> */
export function makeCommentId(seed: string, chapterNo: number, taken?: Set<string>): string {
  let n = 0
  for (;;) {
    const h = shortHash(`${seed}#${n}`, 8)
    const id = `c-${String(chapterNo).padStart(3, '0')}-${h}`
    if (!taken || !taken.has(id)) { taken?.add(id); return id }
    n++
  }
}
