import { assertClosed, stateDigest } from './closure.mjs'
import { mkdir, writeFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { execFileSync } from 'node:child_process'
import { verifiedTrees } from './source-trees.mjs'
import { adapters } from './freeze.mjs'
import { fileSha, readJson, replaySchedule, checkPublic } from './study.mjs'
import { affordableTrial, availableCny, estimatedCharge } from './billing.mjs'
import { launch } from './launch.mjs'

const save = async (file, data) =>
  writeFile(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
const exists = async (file) =>
  stat(file).then(
    () => true,
    (error) => {
      if (error.code !== 'ENOENT') throw error
      return false
    },
  )
const load = (source, file) => import(pathToFileURL(join(source, 'scripts', file)))
const total = (rows) => rows.reduce((n, row) => n + row.accountedCny, 0)

function verifyManifest(study, digest) {
  const file = join(study, 'study.json')
  if (fileSha(file) !== digest) throw Error('Study identity changed')
  const plan = readJson(file)
  const schedule = replaySchedule(plan.tasks.slice(0, 10), plan.tasks.slice(10))
  if (fileSha(join(study, 'seed-map.json')) !== plan.seedMapDigest) throw Error('Prewarmed lock selection changed')
  if (
    plan.rgDigest !== fileSha(join(study, 'seed/bin/rg')) ||
    plan.node !== process.version ||
    plan.platform !== process.platform ||
    plan.model !== 'deepseek-flash' ||
    plan.opencodeVersion !== execFileSync(plan.opencodeBinary, ['--version'], { encoding: 'utf8' }).trim() ||
    schedule.length !== 123 ||
    JSON.stringify(plan.schedule) !== JSON.stringify(schedule) ||
    JSON.stringify(adapters()) !== JSON.stringify(plan.runner)
  )
    throw Error('Runtime changed')
  return plan
}

function validatePublic(study, plan, task) {
  if (fileSha(join(study, 'public.json')) !== plan.publicDigest) throw Error('Public plans changed')
  const report = readJson(join(study, 'public-qualification/qualification.json'))
  if (report.publicPlanDigest !== plan.publicDigest) throw Error('Unbound public qualification')
  checkPublic(task, report.results)
}

export async function dispatch({ study, digest, repository, sources, key, until = 123 }) {
  if (process.env.DEVFLOW_NATIVE_EVALUATION_ROUND || typeof key !== 'string' || !key.trim())
    throw Error('Standalone authorized operator required')
  const plan = verifyManifest(study, digest)
  const followup = plan.followup
  if (
    JSON.stringify(verifiedTrees({ repository, sources, oldSha: plan.oldSha, newSha: plan.newSha })) !==
    JSON.stringify(plan.trees)
  )
    throw Error('Unexpected production archives')
  if (
    followup &&
    (!Array.isArray(followup.taskIds) ||
      !followup.taskIds.length ||
      followup.taskIds.some((id) => !plan.tasks.slice(0, 10).some((t) => t.id === id)) ||
      !Number.isFinite(followup.ceiling) ||
      followup.ceiling < 2.622 ||
      followup.ceiling > 10 ||
      !Number.isFinite(followup.reservedCny) ||
      followup.reservedCny < 0)
  )
    throw Error('Invalid diagnostic window')
  const { createCnyEvaluationRound, openInteractiveRound } = await load(
    sources.current,
    'native-coding-round-budget.ts',
  )
  const { prepare } = await load(repository, 'native-coding-batch-live.mjs')
  const base = join(study, 'observations'),
    seeds = readJson(join(study, 'seed-map.json'))
  await mkdir(base, { mode: 0o700, recursive: true })
  const rows = []
  for (const [index, item] of plan.schedule.entries()) {
    if (index >= until) break
    const { taskId, scopeId, variant, engine } = item
    if (followup && !followup.taskIds.includes(taskId)) continue
    const task = plan.tasks.find((t) => t.id === taskId)
    const run = join(base, taskId + '-' + variant),
      roundRoot = join(run, 'meter'),
      directory = join(run, 'worker')
    const file = join(run, 'receipt.json')
    if (await exists(file)) {
      const saved = readJson(file)
      if (
        saved.scopeId !== scopeId ||
        saved.digest !== digest ||
        saved.ledger !== fileSha(join(roundRoot, 'budget.sqlite')) ||
        saved.round !== fileSha(join(roundRoot, 'round.json'))
      )
        throw Error('Receipt or previous ledger changed')
      if (saved.result) await assertClosed(run, saved)
      const meter = await openInteractiveRound(roundRoot, scopeId)
      try {
        const prior = meter.summary()
        if (prior.canStartCall || prior.accountedCny !== saved.accountedCny || prior.calls !== saved.calls)
          throw Error('Unsealed or inconsistent receipts')
        const verified = estimatedCharge(prior, meter.records(), saved.closedAt)
        if (JSON.stringify(saved.charge) !== JSON.stringify(verified)) throw Error('Incorrect settlement')
        rows.push(verified)
      } finally {
        meter.close()
      }
      continue
    }
    if (await exists(run)) throw Error('Unresolved previous attempt: ' + scopeId)
    const remaining = affordableTrial(plan.maxCny, rows, (await availableCny(key)) - (followup?.reservedCny ?? 0))
    const allowance = followup ? followup.ceiling : remaining
    if (!allowance || allowance > remaining) {
      console.log('conservative ceiling', index, total(rows))
      break
    }
    validatePublic(study, plan, task)
    console.log('start', scopeId, new Date().toISOString())
    await mkdir(run, { mode: 0o700 })
    const baseline = await prepare(task, directory)
    const lockDigest = fileSha(join(baseline, 'pnpm-lock.yaml'))
    const seed = join(study, Object.hasOwn(seeds, lockDigest) ? 'seed-' + lockDigest : 'seed')
    if (fileSha(join(seed, 'bin/rg')) !== plan.rgDigest) throw Error('Search tool changed')
    const source = variant === 'old' ? sources.old : sources.current
    const { maxCalls, maxOutputTokens } = plan.limits
    const scopes = { [scopeId]: { projectId: 'evaluation-project', providerId: 'deepseek-evaluation', maxCalls } }
    await createCnyEvaluationRound(roundRoot, { maxCostCny: allowance, maxCalls, maxOutputTokens, scopes })
    const input = {
      id: taskId,
      engine,
      repository: baseline,
      output: join(directory, 'run'),
      scopeId,
      roundRoot,
      prompt: task.prompt,
      testCommand: task.testCommand,
      opencodeBinary: plan.opencodeBinary,
      ...plan.limits,
    }
    await save(join(run, 'started.json'), {
      digest,
      index,
      ...item,
      time: new Date().toISOString(),
      ceiling: allowance,
    })
    let outcome, summary, charge, closedAt
    try {
      outcome = await launch({ directory, input, source, seed, lockDigest, key })
    } finally {
      const meter = await openInteractiveRound(roundRoot, scopeId)
      try {
        await meter.seal()
        closedAt = new Date().toISOString()
        summary = meter.summary()
        charge = estimatedCharge(summary, meter.records(), closedAt)
      } finally {
        meter.close()
      }
    }
    const { accountedCny, knownCostCny, reservedCny, calls } = summary
    const resultFile = join(input.output, 'trial.json')
    const trial = (await exists(resultFile)) ? readJson(resultFile) : null
    const receipt = {
      digest,
      index,
      ...item,
      closedAt,
      charge,
      accountedCny,
      knownCostCny,
      reservedCny,
      calls,
      ledger: fileSha(join(roundRoot, 'budget.sqlite')),
      round: fileSha(join(roundRoot, 'round.json')),
      process: { code: outcome.code, signal: outcome.signal },
      result: trial ? fileSha(resultFile) : null,
      stateDigest: trial ? await stateDigest(input.output, trial) : null,
      status: trial?.status ?? 'missing',
      durationMs: trial?.durationMs ?? null,
      claimedCompleted: trial?.claimedCompleted ?? null,
      providerStatus: trial?.providerUnavailable?.httpStatus ?? null,
    }
    await save(file, receipt)
    rows.push(charge)
    console.log(
      'sealed',
      scopeId,
      receipt.status,
      calls,
      charge.accountedCny.toFixed(6),
      charge.tier,
      'cumulative',
      total(rows).toFixed(6),
      'reserved',
      reservedCny,
    )
    if (receipt.providerStatus || !trial || outcome.code !== 0 || calls === 0 || reservedCny > 0) {
      console.log('needs inspection', scopeId)
      break
    }
  }
  return { attempts: rows.length, accountedCny: total(rows) }
}
