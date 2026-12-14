import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

export const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
export const fileSha = (file) => sha(readFileSync(file))
export const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'))

const one = (list, id) => {
  const selected = list.filter((result) => result.taskId === id)
  if (selected.length !== 1) throw Error('Missing or duplicate record for ' + id)
  return selected[0]
}
const safeTest = (file) =>
  /^(apps|packages|scripts|tests)\/[a-zA-Z0-9._/-]+\.test\.tsx?$/u.test(file) && !file.split('/').includes('..')
const isId = (id) => /^[a-z0-9-]{1,60}$/u.test(id)
const isSha = (hash) => /^[a-f0-9]{40}$/u.test(hash)

export function freezePairs({ pool, results, briefs }) {
  if (
    pool.length !== results.length ||
    new Set(pool.map((t) => t.id)).size !== pool.length ||
    briefs.length !== 10
  )
    throw Error('Incomplete holdout pool')
  const active = pool
    .filter((task) => {
      const result = one(results, task.id)
      if (
        !isId(task.id) ||
        !isSha(task.baseSha) ||
        !isSha(task.referenceSha) ||
        task.baseSha !== result.baseSha ||
        task.referenceSha !== result.referenceSha
      )
        throw Error('Qualification identity changed')
      if (!result.qualified) return false
      const { baseline, reference } = result.observations
      if (
        !(baseline.failed > 0) ||
        !(reference.total > 0) ||
        reference.passed !== reference.total ||
        baseline.unhandledErrors ||
        reference.unhandledErrors ||
        baseline.timedOut ||
        reference.timedOut
      )
        throw Error('Invalid independent qualification')
      return true
    })
    .slice(0, 10)
  if (active.length !== 10) throw Error('Need ten qualifying held-out tasks')
  return active.map((task) => {
    const { prompt } = one(briefs, task.id)
    if (
      !prompt?.trim() ||
      !task.publicTestFiles?.length ||
      !task.acceptanceTests?.length ||
      ![...task.publicTestFiles, ...task.acceptanceTests].every(safeTest)
    )
      throw Error('Missing brief or unsafe test path')
    return { ...task, prompt, testCommand: 'corepack pnpm exec vitest run ' + task.publicTestFiles.join(' ') }
  })
}

export function checkPublic(task, results) {
  const evidence = one(results, task.id)
  if (
    !evidence.qualified ||
    evidence.baseSha !== task.baseSha ||
    evidence.testCommand !== task.testCommand ||
    evidence.receipt?.status !== 'passed' ||
    !(evidence.tests?.passed > 0) ||
    evidence.tests.failed !== 0 ||
    evidence.tests.unhandledErrors !== 0
  )
    throw Error('Unqualified public command for ' + task.id)
}

export function replaySchedule(pairs, historical) {
  const group = (tasks, variants, rotate) =>
    tasks.flatMap((task, index) => {
      if (!isId(task.id)) throw Error('Invalid task id')
      return variants.map((_, slot) => {
        const variant = variants[(slot + (rotate ? index : 0)) % 3]
        const engine = variant === 'opencode' ? 'opencode' : variant === 'v2' ? 'native-v2' : 'native-v3'
        return { taskId: task.id, variant, engine, scopeId: task.id + '/' + variant }
      })
    })
  const rows = [
    ...group(pairs, ['old', 'new', 'opencode'], true),
    ...group(historical, ['v2', 'opencode', 'v3'], false),
  ]
  if (new Set(rows.map((r) => r.scopeId)).size !== rows.length) throw Error('Duplicate study scope')
  return rows
}

// The original ledger rounds all bounds up. Allow one unit of separate known/reserved rounding.
export function remainingAllowance(maxCny, settled) {
  if (!Number.isFinite(maxCny) || maxCny <= 0) throw Error('Expected a funded ceiling')
  let available = Math.floor(maxCny * 1e9)
  for (const { accountedCny, knownCostCny, reservedCny } of settled) {
    if (
      ![accountedCny, knownCostCny, reservedCny].every((v) => Number.isFinite(v) && v >= 0) ||
      Math.abs(accountedCny - (knownCostCny + reservedCny)) > 1.01e-9
    )
      throw Error('Cannot reconcile spend')
    available -= Math.ceil(accountedCny * 1e9)
  }
  if (available < 0) throw Error('Over budget')
  // Full-context worst case (including 65,536 output tokens) must fit before starting.
  return available < 2_622_000_000 ? 0 : Math.min(10, Math.floor(available / 1e6) / 1000)
}

// Apply the same frozen window before any reservation and during offline
// grading. Keep the original objects and indices, including for a single arm.
export function diagnosticSchedule({ schedule, followup }) {
  if (followup === undefined) return schedule
  const invalid = () => {
    throw Error('Invalid diagnostic window')
  }
  if (!followup) invalid()
  const { taskIds, ceiling, reservedCny, singleScope } = followup
  const restricted = Object.hasOwn(followup, 'singleScope')
  if (
    !Array.isArray(taskIds) ||
    taskIds.length === 0 ||
    new Set(taskIds).size !== taskIds.length ||
    taskIds.some((id) => typeof id !== 'string' || !/^repo-(?:0[1-9]|10)$/u.test(id)) ||
    !Number.isFinite(ceiling) ||
    ceiling < 2.622 ||
    ceiling > 10 ||
    !Number.isFinite(reservedCny) ||
    reservedCny < 0 ||
    (restricted && (taskIds.length !== 1 || typeof singleScope !== 'string'))
  )
    invalid()
  const selected = schedule.filter((s) => (restricted ? s.scopeId === singleScope : taskIds.includes(s.taskId)))
  const variants = ['old', 'new', 'opencode']
  if (
    selected.length !== (restricted ? 1 : taskIds.length * variants.length) ||
    new Set(selected.map((s) => s.scopeId)).size !== selected.length ||
    selected.some(
      ({ taskId, variant, engine, scopeId }) =>
        !taskIds.includes(taskId) ||
        !variants.includes(variant) ||
        scopeId !== taskId + '/' + variant ||
        engine !== (variant === 'opencode' ? 'opencode' : 'native-v3'),
    )
  )
    invalid()
  return selected
}
