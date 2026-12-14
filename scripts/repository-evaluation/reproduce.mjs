import { verifyRunner } from './closure.mjs'
// Opt-in macOS reproduction of the published protocol. "run" is the only action
// that starts inference. Neither credentials nor network package installs are used.
import { existsSync } from 'node:fs'
import { mkdir, writeFile, rm, stat, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rebuildPlan, validateEvidence } from './replay.mjs'
import { sha, readJson, fileSha } from './study.mjs'
import { archive, suite } from './suite.mjs'
import { freezeLocal, runOffline } from './local-study.mjs'
import { weights } from './local-server.mjs'
import { grade } from './grade.mjs'
import { checkPrivateDraft } from './candidate.mjs'
import { witnessReference } from './witness.mjs'
import { exportEvidence } from './evidence.mjs'

const serialize = (data) => JSON.stringify(data, null, 2) + '\n'
const save = (file, data) => writeFile(file, serialize(data), { flag: 'wx', mode: 0o600 })
const dataPath = (repo) => join(repo, 'docs/validation/2026-12-13-repository-evaluation')

export function buildControlInputs(repository) {
  const data = dataPath(repository)
  const publication = readJson(join(data, 'paid/plan.json'))
  const plan = rebuildPlan(repository, data, publication)
  validateEvidence(repository, data, plan, [])
  const controls = readJson(join(data, 'preflight.json')).rows
  // The original run used six per-lock stores plus a union store for other
  // snapshots and all independent checks. Reproduce the route byte for byte.
  const seedMap = {}
  for (const id of ['repo-01', 'repo-02', 'repo-08', 'repo-09', 'devflow-history-02', 'devflow-history-03']) {
    const control = controls.find((r) => r.taskId === id)
    seedMap[control.lockDigest] = id
  }
  if (sha(serialize(seedMap)) !== plan.seedMapDigest) throw Error('Offline routing changed')
  return { plan, seedMap, controls, parentDigest: publication.frozenDigest }
}
export function runLimit(value) {
  if (typeof value !== 'string' || !/^[1-9]\d{0,2}$/u.test(value) || Number(value) > 123)
    throw Error('Pass a cumulative trial count (1-123)')
  return Number(value)
}
export function closedControl(control, row) {
  const n = control.offline.at(-1).total
  return (
    ['taskId', 'baseSha', 'commandDigest', 'lockDigest'].every((key) => row[key] === control[key]) &&
    row.passed === true &&
    row.code === 0 &&
    row.timedOut === false &&
    row.total === n &&
    row.green === n &&
    row.skipped === 0 &&
    row.red === 0 &&
    /^[0-9a-f]{64}$/u.test(row.reportDigest)
  )
}

async function baseline(config, task, directory) {
  const { study, repository, sources } = config
  await mkdir(directory, { mode: 0o700 })
  const base = join(directory, 'baseline')
  await archive(base, repository, task)
  try {
    const lockDigest = fileSha(join(base, 'pnpm-lock.yaml'))
    const outcome = await suite(
      { directory, repository, study, base, patch: [], task, source: sources.current },
      'public',
      { files: task.publicTestFiles, sources: false, tests: false },
    )
    await save(join(directory, 'control.json'), {
      taskId: task.id,
      baseSha: task.baseSha,
      commandDigest: sha(task.testCommand),
      lockDigest,
      ...outcome,
    })
  } finally {
    // This directory was made exclusively above and contains our own git archive.
    await rm(base, { recursive: true })
  }
}
async function scoreClosed(config, plan) {
  for (const { scopeId, engine } of plan.schedule) {
    const dir = join(config.study, 'observations', scopeId.replace('/', '-'))
    if (!existsSync(join(dir, 'receipt.json'))) break
    const destination = join(dir, 'grade-first')
    const item = { ...config, scopeId }
    if (!existsSync(join(destination, 'grade.json'))) await grade(item)
    if (!existsSync(join(destination, 'private/draft.json'))) await checkPrivateDraft(item)
    if (engine === 'native-v3' && !existsSync(join(destination, 'witness/result.json')))
      await witnessReference(item)
    console.log('graded', scopeId)
  }
}
async function reproduce([action, root, digest, limit, ...extra]) {
  const allowed = { prepare: 2, baseline: 3, freeze: 2, run: 4, grade: 3, export: 3 }
  if (
    !Object.hasOwn(allowed, action) ||
    extra.length ||
    [action, root, digest, limit].filter((x) => x !== undefined).length !== allowed[action]
  )
    throw Error('Expected ACTION ROOT [FROZEN_DIGEST [UNTIL]]')
  if (
    process.platform !== 'darwin' ||
    !/^\/private\/tmp\/[a-zA-Z0-9_-][a-zA-Z0-9._-]+$/u.test(root) ||
    (await realpath(root)) !== root
  )
    throw Error('Use a dedicated directory under /private/tmp on macOS')
  const info = await stat(root)
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) !== 0)
    throw Error('Use your own private directory (0700)')
  const repository = fileURLToPath(new URL('../../', import.meta.url))
  const { plan, seedMap, controls, parentDigest } = buildControlInputs(repository)
  const study = join(root, 'study'),
    parent = join(root, 'parent')
  const config = {
    study,
    parent,
    parentDigest,
    repository,
    digest,
    qualification: join(dataPath(repository), 'qualification.json'),
    poolFile: join(repository, 'docs/validation/2026-12-13-native-baseline/pool.json'),
    sources: { old: join(root, 'old'), current: join(root, 'current') },
    oldSha: plan.oldSha,
    newSha: plan.newSha,
    modelFile: join(root, weights.name),
    executable: '/opt/homebrew/bin/llama-server',
    log: join(root, 'server'),
  }
  if (action === 'prepare') {
    await mkdir(parent, { mode: 0o700 })
    await mkdir(study, { mode: 0o700 })
    await save(join(parent, 'study.json'), plan)
    await save(join(study, 'seed-map.json'), seedMap)
    return
  }
  if (action === 'baseline' || action === 'freeze') {
    const end = action === 'baseline' ? runLimit(digest) : controls.length
    if (end > controls.length) throw Error('Pass a cumulative baseline count (1-41)')
    for (const [i, task] of plan.tasks.slice(0, end).entries()) {
      const dir = join(root, 'control-' + task.id)
      const receipt = join(dir, 'control.json')
      if (action === 'baseline' && !existsSync(receipt)) await baseline(config, task, dir)
      if (!closedControl(controls[i], readJson(receipt))) throw Error('Invalid baseline ' + task.id)
      console.log('verified', task.id)
    }
    if (action === 'freeze') console.log('digest', await freezeLocal(config))
    return
  }
  if (fileSha(join(study, 'study.json')) !== digest) throw Error('Use this reproduction’s digest')
  verifyRunner(readJson(join(study, 'study.json')))
  if (action === 'run') return runOffline({ ...config, until: runLimit(limit) })
  if (action === 'grade') return scoreClosed(config, readJson(join(study, 'study.json')))
  console.log(await exportEvidence({ ...config, folder: join(root, 'publication') }))
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await reproduce(process.argv.slice(2))
