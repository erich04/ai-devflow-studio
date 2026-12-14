// Run a reference implementation with the exact public controls an agent has
// to preserve. This check is independent of the historical acceptance suite.
// No answer or hidden test is mounted in a model workspace.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compareTrees } from './workspace.mjs'
import { archive, suite } from './suite.mjs'
import { fileSha, readJson, sha } from './study.mjs'
import { checkPreflight, rebuildPlan } from './replay.mjs'
import { assessFiles } from './judge.mjs'

const digest = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/u.test(value)
const count = (value) => Number.isSafeInteger(value) && value >= 0
function collected(row, expected) {
  return (
    row &&
    !row.error &&
    !row.errors &&
    row.timedOut === false &&
    row.skipped === 0 &&
    count(row.green) &&
    count(row.red) &&
    row.green + row.red === row.total &&
    row.total === expected &&
    digest(row.caseDigest) &&
    digest(row.reportDigest)
  )
}
const success = (row) => row.passed === true && row.code === 0 && row.red === 0
export function controlStatus({ baseline, reference, expected }) {
  if (
    !count(expected) ||
    !expected ||
    !collected(baseline, expected) ||
    !success(baseline) ||
    !collected(reference, expected) ||
    baseline.caseDigest !== reference.caseDigest
  )
    return 'inconclusive'
  if (success(reference)) return 'pass'
  return reference.code === 1 && reference.passed === false && reference.red > 0
    ? 'reference_failed'
    : 'inconclusive'
}
export function summarizeControls(ids, rows) {
  if (ids.length !== rows.length || new Set(ids).size !== ids.length || rows.some((r, i) => r.id !== ids[i]))
    throw Error('Missing or duplicate public control')
  const totals = { pass: 0, reference_failed: 0, inconclusive: 0 }
  for (const row of rows) totals[controlStatus(row)]++
  return totals
}
const save = (name, value) => writeFile(name, JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
async function pair({ repository, source, study, directory, task, control }) {
  const path = await mkdtemp(join(directory, 'trees-'))
  try {
    const base = join(path, 'base'),
      work = join(path, 'reference')
    await archive(base, repository, task)
    await archive(work, repository, { baseSha: task.referenceSha })
    if (fileSha(join(base, 'pnpm-lock.yaml')) !== control.lockDigest) throw Error('Changed public lockfile')
    const patch = await compareTrees(base, work)
    const { production, protected: preserved } = assessFiles(patch)
    if (!production) throw Error('No product source in reference')
    const context = { directory, base, work, task, patch, repository, study, source }
    const run = (name, sources) => suite(context, name, { sources, tests: false, files: task.publicTestFiles })
    const baseline = await run('original', false)
    const reference = await run('reference', true)
    return {
      id: task.id,
      baseSha: task.baseSha,
      referenceSha: task.referenceSha,
      production,
      preserved: preserved.length,
      commandDigest: sha(task.testCommand),
      expected: control.offline.at(-1).total,
      baseline,
      reference,
    }
  } finally {
    await rm(path, { recursive: true, force: true })
  }
}
export async function runControls(repository, study, folder, source = repository) {
  const data = join(repository, 'docs/validation/2026-12-13-repository-evaluation')
  const publication = readJson(join(data, 'plan.json'))
  const plan = rebuildPlan(repository, data, publication)
  const controls = readJson(join(data, 'preflight.json'))
  checkPreflight(plan, controls)
  if (
    process.platform !== 'darwin' ||
    process.version !== plan.node ||
    fileSha(join(study, 'seed/bin/rg')) !== plan.rgDigest ||
    fileSha(join(study, 'seed-map.json')) !== plan.seedMapDigest
  )
    throw Error('Expected the original Mac toolchain and prepared offline dependencies')
  await mkdir(folder, { mode: 0o700 })
  const rows = []
  for (const [i, task] of plan.tasks.entries()) {
    if (
      !/^[a-zA-Z0-9_-]+$/u.test(task.id) ||
      task.testCommand !== 'corepack pnpm exec vitest run ' + task.publicTestFiles.join(' ')
    )
      throw Error('Invalid public test selection')
    const directory = join(folder, task.id)
    await mkdir(directory, { mode: 0o700 })
    const row = await pair({ repository, source, study, directory, task, control: controls.rows[i] })
    await save(join(directory, 'result.json'), row)
    console.log(row.id, controlStatus(row), row.baseline.green, row.reference.green, row.expected)
    rows.push(row)
  }
  const holdout = summarizeControls(
    plan.tasks.slice(0, 10).map((t) => t.id),
    rows.slice(0, 10),
  )
  const historical = summarizeControls(
    plan.tasks.slice(10).map((t) => t.id),
    rows.slice(10),
  )
  const result = {
    plan: publication.frozenDigest,
    script: fileSha(new URL(import.meta.url)),
    holdout,
    historical,
    rows,
  }
  await save(join(folder, 'results.json'), result)
  return result
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [study, folder] = process.argv.slice(2)
  if (!study || !folder) throw Error('Provide prepared study and an empty new output path')
  const r = await runControls(process.cwd(), resolve(study), resolve(folder))
  console.log(r.holdout, r.historical)
  if (r.rows.some((row) => controlStatus(row) !== 'pass')) process.exitCode = 1
}
