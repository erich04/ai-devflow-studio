import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { fileSha, readJson, sha } from './study.mjs'
import { compareTrees, contained, deliveryPath, safeJson } from './workspace.mjs'
import { stateDigest } from './closure.mjs'
import { summarizeSuite } from './judge.mjs'

export async function auditSuites(root, directory, record) {
  for (const [name, file] of [
    ['before', 'before'],
    ['after', 'after'],
    ['independent', 'independent'],
    ['publicCheck', 'saved'],
  ]) {
    const row = record[name]
    if (!row?.reportDigest || row.kind === 'identical_baseline') continue
    const report = await safeJson(root, join(directory, file + '.json'))
    if (fileSha(report) !== row.reportDigest) throw Error('Test report changed')
    const computed = summarizeSuite(row, readJson(report))
    for (const [key, value] of Object.entries(computed)) {
      if (key === 'caseDigest' && row.caseDigest === undefined) row.caseDigest = value
      else if (row[key] !== value) throw Error('Test report contradicts ' + name + ' ' + key)
    }
  }
}

// C is a projection of the original checkout. Keep its raw directory digest
// unchanged. Count an absent private path as out of view only when both the
// host's manifest and this session attest the same input scope. Never use this
// projection as evidence of delivery or ignore additions, edits or D deletions.
export function visibleCandidateChanges(changes, base, input) {
  if (!base || !input) throw Error('Missing candidate manifest')
  const { digest, ...manifest } = base
  if (
    manifest.schemaVersion !== 1 ||
    !Array.isArray(manifest.files) ||
    !Array.isArray(manifest.excludedPaths) ||
    !Array.isArray(input.excludedPaths) ||
    digest !== input.digest ||
    sha(JSON.stringify(manifest)) !== digest ||
    input.fileCount !== manifest.files.length ||
    JSON.stringify([...manifest.excludedPaths].sort()) !== JSON.stringify([...input.excludedPaths].sort())
  )
    throw Error('Inconsistent candidate manifest')
  const visible = new Set(manifest.files.map((file) => file.path))
  const rules = ['.env', '.env.*', '.ssh', '.aws', 'credentials'].filter((rule) =>
    manifest.excludedPaths.includes(rule),
  )
  return changes.filter(({ path, kind }) => {
    if (kind !== 'deleted' || visible.has(path)) return true
    return !path
      .toLowerCase()
      .split('/')
      .some((part) => rules.some((rule) => (rule === '.env.*' ? part.startsWith('.env.') : part === rule)))
  })
}

export async function candidateScope(run, trial, changes) {
  const directory = await contained(run, trial.candidateWorkspace)
  const file = await safeJson(run, join(directory, '..', 'identity.json'))
  const session = readJson(await safeJson(run, join(run, 'session.json')))
  const identity = readJson(file)
  if (session.codingRunId !== trial.codingRun?.id || identity.schemaVersion !== 1)
    throw Error('Mismatched candidate identity')
  return visibleCandidateChanges(changes, identity.base, session.binding?.input)
}

// A post-grade audit can check what remains against the first grade. It
// cannot move the time at which an older protocol first bound the files.
export async function auditTrial(root, dir, trial, grade, receipt, bound) {
  const run = await contained(root, join(root, 'worker/run'))
  const state = await stateDigest(run, trial)
  if (bound && receipt.stateDigest !== state) throw Error('Trial state changed before export')
  const base = await contained(root, join(root, 'worker/baseline'))
  const delivery = await deliveryPath(run, trial)
  const check = async (directory, expected) => {
    const patch = directory ? await compareTrees(base, directory) : []
    if (sha(JSON.stringify(patch)) !== expected) throw Error('Graded patch changed')
    return patch
  }
  if (Boolean(delivery) !== (grade.delivery === 'managed')) throw Error('Delivery availability changed')
  await check(delivery, grade.patchDigest)
  const candidate = trial.candidateWorkspace
  let candidateView
  if (candidate && existsSync(candidate)) {
    const raw = await check(await contained(run, candidate), grade.diagnostic?.patchDigest)
    const visible = await candidateScope(run, trial, raw)
    const patchDigest = sha(JSON.stringify(visible))
    candidateView = {
      privateOmissions: raw.length - visible.length,
      visibleChanges: visible.length,
      patchDigest,
      matchesDelivery: Boolean(delivery) && grade.patchDigest === patchDigest,
    }
  } else if (grade.diagnostic?.patchDigest) throw Error('Missing private candidate')
  await auditSuites(root, join(root, dir), grade)
  return {
    when: bound ? 'trial_closed' : 'post_grade',
    stateDigest: state,
    ...(candidateView && { candidateView }),
    gradeDigest: fileSha(await safeJson(root, join(root, dir, 'grade.json'))),
  }
}
