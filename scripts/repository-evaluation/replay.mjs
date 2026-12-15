/** Recompute archived reports from reviewable files. No Git, credentials, model or network. */
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { freezePairs, readJson, fileSha, sha, replaySchedule, checkPublic } from './study.mjs'
import { bindPublicTestPlans } from '../native-coding-batch-live.mjs'
import { compareCohorts } from './comparison.mjs'
import { originalScore } from './evidence.mjs'
import { buildReport } from './report.mjs'
import { checkFaultReport } from './fault-adapter.mjs'
import { readFlash, summarizeFlash } from './flash.mjs'

const directory = 'docs/validation/2026-12-13-repository-evaluation'
const archive = (repository) => join(repository, 'docs/evaluation/native-coding-v3-qualification-20261011.json')
function historicalTasks(repository) {
  const source = (suffix) => join(repository, 'docs/evaluation/native-coding-v3-' + suffix + '.json')
  const taskFile = source('tasks'),
    publicFile = source('public-test-plans')
  const manifest = readJson(taskFile),
    briefs = readJson(source('task-briefs')),
    qualification = readJson(archive(repository))
  if (qualification.manifestDigest !== fileSha(taskFile)) throw Error('Historical manifest digest mismatch')
  const tasks = manifest.tasks
    .filter((task) =>
      qualification.results.some(
        (row) =>
          row.qualified &&
          row.taskId === task.id &&
          row.baseSha === task.baseSha &&
          row.referenceSha === task.referenceSha,
      ),
    )
    .map((task) => {
      const brief = briefs.tasks.find((row) => row.taskId === task.id)
      if (!brief?.qualifiedFixture) throw Error('Missing historical brief')
      return { ...task, prompt: brief.prompt, category: brief.category }
    })
  if (tasks.length !== 31) throw Error('Missing historical tasks')
  return bindPublicTestPlans(
    tasks,
    readJson(publicFile),
    readJson(source('public-qualification-20261011')),
    fileSha(taskFile),
    fileSha(publicFile),
  )
}

export function rebuildPlan(repository, data, publication) {
  const pool = join(repository, 'docs/validation/2026-12-13-native-baseline/pool.json')
  const qualification = readJson(join(data, 'qualification.json')),
    briefs = join(data, 'briefs.json')
  if (
    fileSha(pool) !== publication.poolDigest ||
    fileSha(briefs) !== publication.briefsDigest ||
    qualification.manifestDigest !== publication.poolDigest
  )
    throw Error('Changed pool or brief digest')
  const current = freezePairs({
    pool: readJson(pool).tasks,
    results: qualification.results,
    briefs: readJson(briefs).tasks,
  })
  const checks = publication.publicRows.map((r) => ({ ...r, receipt: { status: r.status } }))
  for (const t of current) checkPublic(t, checks)
  const historical = historicalTasks(repository)
  if (!isDeepStrictEqual(publication.schedule, replaySchedule(current, historical)))
    throw Error('Changed evaluation schedule')
  // The public projection leaves out these two fields. Restore their original positions
  // in the serialized manifest. The binary path is just data and is never executed.
  const entries = []
  for (const [key, value] of Object.entries(publication)) {
    if (key === 'tasks' || key === 'opencodeBinary') throw Error('Unexpected private field')
    if (key === 'schedule') entries.push(['tasks', [...current, ...historical]])
    if (key !== 'frozenDigest') entries.push([key, value])
    if (key === 'seedMapDigest') entries.push(['opencodeBinary', '/opt/homebrew/bin/opencode'])
  }
  const plan = Object.fromEntries(entries)
  if (sha(JSON.stringify(plan, null, 2) + '\n') !== publication.frozenDigest)
    throw Error('Frozen plan digest mismatch')
  return plan
}

// This digest also covers the unsuccessful setup attempts. It binds a reviewed
// publication to the lockfiles independently read at all 41 original base SHAs.
const baselineDigest = '5da1e3d0f59635aef44f0d489a4425abf1068762bdc32be5481dd62f339104f8'
export function checkPreflight(plan, preflight) {
  const { rows } = preflight
  if (rows.length !== plan.tasks.length || preflight.schemaVersion !== 1) throw Error('Missing public controls')
  let holdoutTests = 0,
    historicalTests = 0,
    setupFailures = 0,
    offlineFailures = 0
  for (const [i, task] of plan.tasks.entries()) {
    const row = rows[i],
      last = row.offline.at(-1)
    if (row.taskId !== task.id || row.baseSha !== task.baseSha || row.commandDigest !== sha(task.testCommand))
      throw Error('Public control mismatch: ' + task.id)
    if (
      !last?.passed ||
      last.code !== 0 ||
      last.timedOut ||
      last.red !== 0 ||
      last.skipped !== 0 ||
      !(last.total > 0) ||
      last.green !== last.total
    )
      throw Error('Invalid offline baseline: ' + task.id)
    if (task.id.startsWith('repo-')) {
      const original = plan.publicRows.find((r) => r.taskId === task.id)
      if (original?.reportDigest !== row.setup[0]?.reportDigest || original?.tests?.total !== last.total)
        throw Error('Public report mismatch: ' + task.id)
      holdoutTests += last.total
    } else historicalTests += last.total
    setupFailures += row.setup.filter((r) => !r.qualified).length
    offlineFailures += row.offline.filter((r) => !r.passed).length
  }
  if (sha(JSON.stringify(preflight)) !== baselineDigest) throw Error('Altered preflight evidence')
  return {
    holdoutTests,
    historicalTests,
    setupFailures,
    offlineFailures,
    lockfiles: new Set(rows.map((row) => row.lockDigest)).size,
  }
}

// Raw timestamps and machine details were removed during publication. Pin the
// original qualification digest and its separate public projection explicitly.
const originalQualification = '31cf11b5fc3b3615ae2b1094e64bfe33c5f4e80617c97e281a752686fcfebc3b'
const publicQualification = 'b730b508222c3072af3ebe27e7d8ac33f2081d4cfd871206e0ad75e7d4d8151f'
export function validateEvidence(repository, data, plan, rows) {
  const holdout = join(data, 'qualification.json')
  const inputs = {
    // The original operator had the full machine trace. Replications use the
    // published projection, pinned independently below.
    holdout:
      plan.provider === 'loopback' && plan.inputs?.holdout === publicQualification
        ? publicQualification
        : originalQualification,
    historical: fileSha(archive(repository)),
    public: fileSha(join(repository, 'docs/evaluation/native-coding-v3-public-qualification-20261011.json')),
    operator: fileSha(join(repository, 'scripts/native-coding-batch-live.mjs')),
  }
  if (
    fileSha(holdout) !== publicQualification ||
    ((plan.provider === 'loopback' || plan.inputs !== undefined) && !isDeepStrictEqual(plan.inputs, inputs))
  )
    throw Error('Evaluation source digest mismatch')
  const controls = readJson(join(data, 'preflight.json'))
  checkPreflight(plan, controls)
  const qualified = [...readJson(holdout).results, ...readJson(archive(repository)).results].filter(
    (r) => r.qualified,
  )
  for (const row of rows) {
    const index = plan.tasks.findIndex((t) => t.id === row.taskId)
    const task = plan.tasks[index]
    const matches = qualified.filter(
      (r) => r.taskId === row.taskId && r.baseSha === task?.baseSha && r.referenceSha === task?.referenceSha,
    )
    if (
      !task ||
      matches.length !== 1 ||
      row.expected !== matches[0].observations.reference.total ||
      row.publicExpected !== controls.rows[index].offline.at(-1).total ||
      (row.referenceWitness && row.referenceWitness.referenceSha !== task.referenceSha)
    )
      throw Error('Mismatch against qualified controls: ' + row.taskId)
  }
}

export function replayArchive(repository, data, folder) {
  const read = (name) => readJson(join(folder, name + '.json'))
  const plan = rebuildPlan(repository, data, read('plan'))
  const holdout = read('holdout').rows,
    history = read('historical').rows
  if (
    holdout.some((row) => !row.taskId.startsWith('repo-')) ||
    history.some((row) => !row.taskId.startsWith('devflow-history-'))
  )
    throw Error('Mixed evaluation groups')
  const rows = holdout.concat(history)
  validateEvidence(repository, data, plan, rows)
  const summary = buildReport(plan, rows)
  const comparison = originalScore(plan, rows, readJson(archive(repository)))
  if (
    !isDeepStrictEqual(read('comparison'), compareCohorts(plan, rows)) ||
    !isDeepStrictEqual(read('summary'), summary) ||
    !isDeepStrictEqual(read('historical-score'), comparison)
  )
    throw Error('Published scores differ from observation rows')
  return summary
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repository = fileURLToPath(new URL('../../', import.meta.url))
  const data = join(repository, directory)
  const target = process.argv[2] ?? 'local'
  if (!['local', 'paid', 'flash'].includes(target) || process.argv.length > 3)
    throw Error('Expected local, paid or flash')
  if (target === 'flash') console.log(JSON.stringify(summarizeFlash(readFlash(repository)), null, 2))
  else {
    const summary = replayArchive(repository, data, target === 'paid' ? join(data, 'paid') : data)
    if (target === 'local') {
      const plan = readJson(join(data, 'plan.json'))
      const faults = checkFaultReport(readJson(join(data, 'faults.json')), plan.frozenDigest, plan.newSha)
      console.log(JSON.stringify({ ...summary, faults }, null, 2))
    } else console.log(JSON.stringify(summary, null, 2))
  }
}
