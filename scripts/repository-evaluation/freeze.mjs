import { scoring } from './closure.mjs'
import { writeFileSync } from 'node:fs'
import { verifiedTrees } from './source-trees.mjs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { freezePairs, readJson, replaySchedule, fileSha, sha, checkPublic } from './study.mjs'

export const runnerFiles = [
  'study.mjs',
  'freeze.mjs',
  'source-trees.mjs',
  'dispatch.mjs',
  'mac-host.mjs',
  'child.mjs',
  'outbound.mjs',
  'launch.mjs',
  'judge.mjs',
  'billing.mjs',
  ...scoring.map((name) => name + '.mjs'),
]
export function adapters() {
  return Object.fromEntries(
    runnerFiles.map((file) => [file, fileSha(fileURLToPath(new URL('./' + file, import.meta.url)))]),
  )
}
export function freeze({ study, repository, sources, qualification, poolFile, oldSha, newSha, maxCny }) {
  const read = (relative) => readJson(join(study, relative))
  const pool = readJson(poolFile),
    qualified = readJson(qualification),
    briefs = read('briefs.json')
  if (pool.candidateBaseline !== oldSha || fileSha(poolFile) !== qualified.manifestDigest)
    throw Error('Qualification digest mismatch')
  const pairs = freezePairs({ pool: pool.tasks, results: qualified.results, briefs: briefs.tasks })
  const historical = read('release/experiment.json'),
    plan = read('public.json'),
    checked = read('public-qualification/qualification.json')
  if (
    historical.candidateCommit !== newSha ||
    historical.tasks.length !== 31 ||
    historical.node !== process.version ||
    !Number.isFinite(maxCny) ||
    maxCny <= 0 ||
    Math.ceil(maxCny * 150) > Math.round(historical.totalBudget.maxCostUsd * 1000)
  )
    throw Error('Frozen release inputs or ceiling changed')
  for (const [file, hash] of Object.entries(historical.sourceDigests)) {
    if (fileSha(join(repository, 'docs/evaluation', file)) !== hash) throw Error('Historical inputs changed')
  }
  if (checked.publicPlanDigest !== fileSha(join(study, 'public.json')) || plan.tasks.length !== 41)
    throw Error('Public plan mismatch')
  const tasks = pairs.concat(historical.tasks)
  for (const [index, task] of tasks.entries()) {
    const spec = plan.tasks[index]
    if (spec.taskId !== task.id || spec.baseSha !== task.baseSha || spec.testCommand !== task.testCommand)
      throw Error('Public plan identity mismatch')
    if (index < pairs.length) checkPublic(task, checked.results)
  }
  const trees = verifiedTrees({ repository, sources, oldSha, newSha })
  const publicRows = checked.results
    .slice(0, pairs.length)
    .map(({ receipt, ...evidence }) => ({ ...evidence, status: receipt.status }))
  const calibration = readJson(join(study, 'calibration.json'))
  if (maxCny + calibration.chargedUpperBoundCny > 29)
    throw Error('Calibration must count toward the original ceiling')
  const manifest = {
    calibration,
    schemaVersion: 1,
    frozenAt: new Date().toISOString(),
    oldSha,
    newSha,
    trees,
    maxCny,
    limits: historical.limits,
    model: historical.provider.model,
    provider: 'deepseek',
    node: process.version,
    platform: process.platform,
    opencodeVersion: historical.opencodeVersion,
    settlement:
      'All admissions use the peak tariff. Reconcile verified final usage for wholly off-peak trials separately. Preserve all unresolved reservations and check the live provider balance before each trial.',
    seedMapDigest: fileSha(join(study, 'seed-map.json')),
    opencodeBinary: historical.opencodeBinary,
    rgDigest: fileSha(join(study, 'seed/bin/rg')),
    closure: 1,
    runner: adapters(),
    poolDigest: qualified.manifestDigest,
    modelTrials: 1,
    releaseDigest: fileSha(join(study, 'release/experiment.json')),
    briefsDigest: fileSha(join(study, 'briefs.json')),
    publicDigest: checked.publicPlanDigest,
    publicRows,
    fullReleaseGates: historical.gates,
    controls: {
      candidate: 'delivered workspace only',
      profile: 'trusted_local under macOS child sandbox',
      dependencies:
        'frozen pnpm install, offline seed plus a lock-checked, scripts-disabled bootstrap for a missing Vitest binary, Electron binary download disabled',
      responses: 'no human replies, existing scripted approvals only',
      unknown: 'charge full reservation; no retry',
      wallLimit: '15 min per model trial, no retry',
      order: 'rotate holdout, then archived V2 OpenCode V3 sequentially',
      pass: 'entire reference acceptance set green on delivered sources and restored evaluator files',
      effectiveTest:
        'new suite in isolation, baseline assertion failure and all green on delivered sources, no infrastructure errors',
      readiness:
        'reported completion, independent and saved public pass, protected originals intact, no new type errors, substantive new failing-then-passing test for holdout',
      recovery:
        'matched failed then passed check on revised code. Deliberate reproduction is reported separately from repair of a bad patch.',
    },
    tasks,
    schedule: replaySchedule(pairs, historical.tasks),
  }
  const bytes = JSON.stringify(manifest, null, 2) + '\n'
  writeFileSync(join(study, 'study.json'), bytes, { flag: 'wx', mode: 0o600 })
  return sha(bytes)
}
