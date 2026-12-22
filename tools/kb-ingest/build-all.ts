/**
 * tools/kb-ingest/build-all.ts —— 一键构建全部真实知识包（M-K4 / M-K1 / M-K3 / M-K2）到 packs-prod/。
 *
 * 用法：node tools/kb-ingest/build-all.ts [--out-dir packs-prod]
 */
import { runBuildK4 } from './build-k4.ts'
import { runBuildK1 } from './build-k1.ts'
import { runBuildK3 } from './build-k3.ts'
import { runBuildK2 } from './build-k2.ts'

async function main() {
  const idx = process.argv.indexOf('--out-dir')
  const outDir = idx >= 0 ? process.argv[idx + 1] : undefined
  const k4 = await runBuildK4(outDir)
  const k1 = await runBuildK1(outDir)
  const k3 = await runBuildK3(outDir)
  const k2 = await runBuildK2(outDir)
  process.stdout.write(
    JSON.stringify(
      {
        ok: true,
        packs: [
          { packId: 'M-K4', entries: k4.entries, profile: k4.profile, sha256: k4.sha256, file: k4.file },
          { packId: 'M-K1', entries: k1.entries, profile: k1.profile, sha256: k1.sha256, file: k1.file },
          { packId: 'M-K3', entries: k3.entries, profile: k3.profile, activeLaws: k3.stats.active, repealedLaws: k3.stats.repealed, sha256: k3.sha256, file: k3.file },
          { packId: 'M-K2', entries: k2.entries, profile: k2.profile, kindCounts: k2.kindCounts, sha256: k2.sha256, file: k2.file },
        ],
      },
      null,
      2,
    ) + '\n',
  )
}

main().catch((e) => {
  process.stderr.write(`build-all failed: ${e instanceof Error ? e.message : String(e)}\n`)
  process.exitCode = 1
})
