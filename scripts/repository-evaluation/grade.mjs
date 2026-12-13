import { assertClosed, verifyRunner } from './closure.mjs'
import { readdir, writeFile, mkdir, lstat, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { archive, suite, runRegressionPair } from './suite.mjs'
import { safeJson, compareTrees, contained, deliveryPath } from './workspace.mjs'
import { readJson, sha, fileSha } from './study.mjs'
import { externalRecovery, nativeReceipts } from './recovery.mjs'
import { assessFiles, classify, recovery } from './judge.mjs'

const save = (path, data) => writeFile(path, JSON.stringify(data, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
const digest = (changes) => sha(JSON.stringify(changes))
export async function observe(root, trial) {
  const actions = join(root, 'operator-actions.json'),
    session = join(root, 'session.json')
  const operator = existsSync(actions) ? readJson(await safeJson(root, actions)) : []
  const scriptedActions = operator.filter(
    (a) => a.permissionId || ['approve', 'permission', 'authorize'].includes(a.command?.type),
  ).length
  if (!existsSync(session)) {
    // A missing optional trace leaves the recovery measure unknown, never a failed attempt.
    const events = await externalRecovery(root, trial).catch(() => null)
    return { scriptedActions, recovery: events }
  }
  const row = readJson(await safeJson(root, session)),
    commands = new Map()
  const directory = join(row.binding?.workspaceRoot ?? root, 'commands')
  if (existsSync(directory)) {
    for (const name of await readdir(await contained(root, directory))) {
      if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue
      const cmd = readJson(await safeJson(root, join(directory, name)))
      commands.set(cmd.id, cmd.plan)
    }
  }
  return { scriptedActions, mode: row.mode, recovery: recovery(nativeReceipts(row.toolReceipts), commands) }
}

function baseEvidence(qualification) {
  const baseline = qualification.observations.baseline
  if (!qualification.qualified || !baseline.failed || baseline.timedOut || baseline.unhandledErrors)
    throw Error('Missing valid failure evidence')
  return {
    kind: 'identical_baseline',
    passed: false,
    green: baseline.passed,
    red: baseline.failed,
    total: baseline.total,
    reportDigest: baseline.reportDigest,
  }
}

async function assessTrial({ task, run, trial, context, qualification, publicRow, requiresTest }) {
  const { base, directory } = context
  const workspace = await deliveryPath(run, trial)
  const patch = workspace ? await compareTrees(base, workspace) : []
  const files = assessFiles(patch)
  const original = await observe(run, trial)
  await save(join(directory, 'changes.json'), patch)
  const diagnostic = {}
  if (trial.candidateWorkspace && existsSync(trial.candidateWorkspace)) {
    const candidate = await contained(run, trial.candidateWorkspace)
    const changes = await compareTrees(base, candidate)
    await save(join(directory, 'private-candidate.json'), changes)
    Object.assign(diagnostic, {
      ...assessFiles(changes),
      patchDigest: digest(changes),
      matchesDelivery: digest(patch) === digest(changes),
    })
  }
  const actual = { ...context, work: workspace, patch }
  const output = {
    files,
    diagnostic,
    ...original,
    delivery: workspace ? 'managed' : 'absent',
    patchDigest: digest(patch),
    expected: qualification.observations.reference.total,
    publicExpected: publicRow.tests.total,
    requiresTest,
    claimedCompleted: trial.claimedCompleted,
  }
  const codeChanged = patch.some(
    (file) => !files.newTests.includes(file.path) && !files.protected.includes(file.path),
  )
  output.independent = codeChanged
    ? await suite(actual, 'independent', {
        reference: true,
        sources: true,
        tests: false,
        files: task.acceptanceTests,
      })
    : baseEvidence(qualification)
  if (codeChanged) {
    output.publicCheck = await suite(actual, 'saved', { sources: true, tests: false, files: task.publicTestFiles })
    if (files.newTests.length) Object.assign(output, await runRegressionPair(actual, files.newTests))
    if (
      trial.claimedCompleted &&
      output.independent.passed &&
      output.publicCheck.passed &&
      !files.protected.length
    ) {
      output.typecheck = await suite(actual, 'types', { sources: true, tests: true, typecheck: true })
    }
  }
  return { ...output, ...classify(output) }
}

export async function grade({
  study,
  digest: identity,
  repository,
  sources,
  qualification,
  scopeId,
  attempt = 'first',
}) {
  if (!/^[a-z0-9-]+$/u.test(attempt) || fileSha(join(study, 'study.json')) !== identity)
    throw Error('Untrusted study inputs')
  const plan = readJson(join(study, 'study.json')),
    item = plan.schedule.find((r) => r.scopeId === scopeId)
  if (!item || !/^[a-z0-9-]+\/[a-z0-9-]+$/u.test(scopeId)) throw Error('Scope is not frozen')
  const step = join(study, 'observations', item.taskId + '-' + item.variant)
  verifyRunner(plan)
  const receipt = readJson(join(step, 'receipt.json'))
  if (
    receipt.digest !== identity ||
    receipt.scopeId !== scopeId ||
    receipt.ledger !==
      fileSha(join(step, plan.provider === 'loopback' ? 'worker/run/ledger.json' : 'meter/budget.sqlite'))
  )
    throw Error('Unsettled or mismatched trial')
  await assertClosed(step, receipt)
  const run = await contained(step, join(step, 'worker/run'))
  const trialFile = await safeJson(run, join(run, 'trial.json'))
  if (fileSha(trialFile) !== receipt.result) throw Error('Trial changed')
  const trial = readJson(trialFile),
    task = plan.tasks.find((row) => row.id === item.taskId)
  if (
    trial.id !== task.id ||
    trial.engine !== item.engine ||
    trial.provider !== plan.provider ||
    trial.model !== plan.model ||
    trial.claimedCompleted !== receipt.claimedCompleted
  )
    throw Error('Wrong trial')
  const current = task.id.startsWith('repo-')
  const checks = current
    ? readJson(qualification)
    : readJson(join(repository, 'docs/evaluation/native-coding-v3-qualification-20261011.json'))
  const result = checks.results.find((row) => row.taskId === task.id)
  const publicTests = current
    ? plan.publicRows
    : readJson(join(repository, 'docs/evaluation/native-coding-v3-public-qualification-20261011.json')).results
  const publicRow = publicTests.find((row) => row.taskId === task.id)
  if (
    !result.qualified ||
    result.baseSha !== task.baseSha ||
    result.referenceSha !== task.referenceSha ||
    !publicRow.qualified ||
    publicRow.testCommand !== task.testCommand
  )
    throw Error('Missing qualification')
  const directory = join(step, 'grade-' + attempt),
    base = join(directory, 'baseline')
  await mkdir(directory, { mode: 0o700 })
  await archive(base, repository, task)
  const context = { base, directory, task, study, repository, source: sources.current }
  const verdict = await assessTrial({
    task,
    run,
    trial,
    context,
    qualification: result,
    publicRow,
    requiresTest: current,
  })
  const {
    status,
    deadlineExpired,
    model,
    provider,
    durationMs,
    costUsd,
    inputTokens,
    outputTokens,
    peakContextTokens,
    metrics,
  } = trial
  const row = {
    ...item,
    trial: 1,
    attempt,
    status,
    deadlineExpired,
    model,
    provider,
    durationMs,
    costUsd,
    calls: receipt.calls,
    accountedCny: receipt.accountedCny,
    knownCostCny: receipt.knownCostCny,
    reservedCny: receipt.reservedCny,
    metrics: {
      inputTokens,
      outputTokens,
      peakContextTokens,
      humanInterventions: metrics.humanInterventions,
      effectiveInvestigationSteps: metrics.effectiveInvestigationSteps,
      repairAttempts: metrics.repairAttempts,
      recoveryAttempts: verdict.recovery?.red ?? null,
      recoverySuccesses: verdict.recovery?.repair ?? null,
    },
    ...verdict,
    trialDigest: receipt.result,
  }
  await assertClosed(step, receipt)
  await save(join(directory, 'grade.json'), row)
  if ((await lstat(base)).isDirectory()) await rm(base, { recursive: true })
  return row
}
