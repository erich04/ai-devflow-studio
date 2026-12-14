import { verifyRunner } from './closure.mjs'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { writeFile, mkdir } from 'node:fs/promises'
import { fileSha, readJson } from './study.mjs'
import { safeJson, contained } from './workspace.mjs'
import { diagnostics } from './diagnostics.mjs'
import { auditTrial, auditSuites } from './audit.mjs'
import { observe } from './grade.mjs'
import { compareCohorts } from './comparison.mjs'
import { buildReport } from './report.mjs'
import { scoreNativeCodingEvaluation } from '../native-coding-evaluation.mjs'

const summaryFields = [
  'kind',
  'passed',
  'code',
  'timedOut',
  'error',
  'green',
  'red',
  'skipped',
  'errors',
  'total',
  'failedAssertions',
  'caseDigest',
  'reproduced',
  'reportDigest',
  'logDigest',
  'digest',
  'signal',
]
const ratingFields = [
  'scopeId',
  'taskId',
  'variant',
  'engine',
  'trial',
  'attempt',
  'provider',
  'model',
  'mode',
  'status',
  'claimedCompleted',
  'durationMs',
  'deadlineExpired',
  'costUsd',
  'calls',
  'accountedCny',
  'knownCostCny',
  'reservedCny',
  'metrics',
  'files',
  'diagnostic',
  'scriptedActions',
  'delivery',
  'patchDigest',
  'trialDigest',
  'expected',
  'publicExpected',
  'requiresTest',
  'independentPassed',
  'publicPassed',
  'effectiveTests',
  'prReady',
  'falseSuccess',
]
const checks = ['independent', 'publicCheck', 'before', 'after', 'typecheck']
const pick = (obj, keys) => Object.fromEntries(keys.filter((k) => Object.hasOwn(obj, k)).map((k) => [k, obj[k]]))
const condense = (row) =>
  Object.fromEntries(checks.filter((k) => row[k]).map((k) => [k, pick(row[k], summaryFields)]))
function outcome(trial) {
  if (trial.claimedCompleted) return 'reported_complete'
  if (trial.deadlineExpired) return 'time_limit'
  if (trial.status === 'waiting_input' || trial.finalSnapshot?.question) return 'needs_input'
  if (trial.failure?.includes('opencode_permission_correction_limit_exceeded')) return 'permission_limit'
  if (trial.failure?.includes('opencode_tool_turn_limit_exceeded')) return 'tool_limit'
  if (trial.failure?.includes('invalid_model_output')) return 'invalid_model_output'
  if (trial.failure?.includes('provider_timeout')) return 'provider_timeout'
  if (trial.failure?.includes('CodingEngineContinuationCleanupError')) return 'engine_cleanup'
  if (trial.failure?.includes('AgentProviderRequestError')) return 'provider_failure'
  const code = trial.finalSnapshot?.pauseReason
  if (
    [
      'model_delivery_unknown',
      'independent_verification_repair_limit',
      'independent_verification_unavailable',
      'step_limit',
      'no_progress',
      'budget_exhausted',
      'user_pause',
      'test_failed',
      'active_time_limit',
    ].includes(code)
  )
    return code
  return 'stopped'
}

export function originalScore(plan, rows, qualification) {
  const tasks = plan.tasks.filter((t) => t.id.startsWith('devflow-history-'))
  if (tasks.length !== 31) throw Error('Unexpected historical comparison set')
  return scoreNativeCodingEvaluation(
    tasks,
    rows.filter((r) => r.taskId.startsWith('devflow-history-')),
    qualification.results,
  )
}

// No operator shell input, source excerpts, transcript, credentials, generated patches,
// absolute paths or untrusted failure messages in the reviewable data.
export async function collectEvidence(study, digest, attempt = 'first') {
  const manifest = join(study, 'study.json')
  if (fileSha(manifest) !== digest || !/^[a-z0-9-]+$/u.test(attempt)) throw Error('Untrusted collection')
  const plan = readJson(manifest),
    rows = []
  if (plan.closure !== undefined) verifyRunner(plan)
  for (const { scopeId } of plan.schedule) {
    if (!/^[a-z0-9-]+\/[a-z0-9-]+$/u.test(scopeId)) throw Error('Bad scope')
    const root = join(study, 'observations', scopeId.replace('/', '-'))
    if (!existsSync(join(root, 'receipt.json'))) continue
    await contained(study, root)
    const read = async (file) => readJson(await safeJson(root, join(root, file)))
    const receipt = await read('receipt.json'),
      dir = 'grade-' + attempt
    const grade = await read(dir + '/grade.json')
    if (
      receipt.digest !== digest ||
      receipt.scopeId !== scopeId ||
      receipt.result !== grade.trialDigest ||
      receipt.ledger !==
        fileSha(
          await safeJson(
            root,
            join(root, plan.provider === 'loopback' ? 'worker/run/ledger.json' : 'meter/budget.sqlite'),
          ),
        ) ||
      receipt.result !== fileSha(await safeJson(root, join(root, 'worker/run/trial.json')))
    )
      throw Error('Unsealed trial')
    const trial = await read('worker/run/trial.json')
    const seal = await auditTrial(root, dir, trial, grade, receipt, plan.closure === 1)
    const observation = await observe(join(root, 'worker/run'), trial)
    const row = {
      ...pick(grade, ratingFields),
      ...condense(grade),
      ...observation,
      ...(await diagnostics(join(root, 'worker/run'), trial)),
      charge: receipt.charge,
      seal,
      ledgerDigest: receipt.ledger,
      closedAt: receipt.closedAt,
      stop: outcome(trial),
      waitedForReply: Boolean(trial.finalSnapshot?.question || trial.status === 'waiting_input'),
      unknown: receipt.unknown,
    }
    row.metrics = {
      ...row.metrics,
      recoveryAttempts: row.recovery?.red ?? null,
      recoverySuccesses: row.recovery?.repair ?? null,
    }
    if (existsSync(join(root, dir, 'private/draft.json'))) {
      const draft = await read(dir + '/private/draft.json')
      await auditSuites(root, join(root, dir, 'private'), draft)
      row.privateReplay = {
        ...pick(draft, ['scopeId', 'artifact', 'patchDigest', 'passesReference', 'effectiveTests']),
        ...condense(draft),
      }
    }
    if (existsSync(join(root, dir, 'witness/result.json'))) {
      const witness = await read(dir + '/witness/result.json')
      row.referenceWitness = {
        ...pick(witness, ['scopeId', 'planDigest', 'referenceSha']),
        observed: pick(witness.observed, summaryFields),
      }
    }
    rows.push(row)
  }
  buildReport(plan, rows)
  return { plan, rows }
}

export async function exportEvidence({ study, digest, folder, repository, attempt }) {
  const { plan, rows } = await collectEvidence(study, digest, attempt)
  const { tasks, opencodeBinary, ...publicPlan } = plan
  const qualification = readJson(join(repository, 'docs/evaluation/native-coding-v3-qualification-20261011.json'))
  const objects = {
    plan: { ...publicPlan, frozenDigest: digest },
    holdout: { rows: rows.filter((r) => r.taskId.startsWith('repo-')) },
    historical: { rows: rows.filter((r) => r.taskId.startsWith('devflow-history-')) },
    'historical-score': originalScore(plan, rows, qualification),
    summary: buildReport(plan, rows),
    comparison: compareCohorts(plan, rows),
  }
  const serialized = Object.entries(objects).map(([key, obj]) => [key, JSON.stringify(obj, null, 2) + '\n'])
  if (
    serialized.some(([, str]) =>
      /sk-[a-zA-Z0-9_-]{16,}|Bearer [^\s"]+|\/(?:Users|private|var|tmp|home)\/|workerToken|\.env\b|password\s*=/iu.test(
        str,
      ),
    )
  )
    throw Error('Local or sensitive content in report')
  await mkdir(folder, { recursive: true, mode: 0o700 })
  for (const [key, str] of serialized)
    await writeFile(join(folder, key + '.json'), str, { flag: 'wx', mode: 0o600 })
  return { observed: rows.length, scheduled: plan.schedule.length }
}
