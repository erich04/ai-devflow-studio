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
  }
  if (Boolean(delivery) !== (grade.delivery === 'managed')) throw Error('Delivery availability changed')
  await check(delivery, grade.patchDigest)
  const candidate = trial.candidateWorkspace
  if (candidate && existsSync(candidate))
    await check(await contained(run, candidate), grade.diagnostic?.patchDigest)
  else if (grade.diagnostic?.patchDigest) throw Error('Missing private candidate')
  await auditSuites(root, join(root, dir), grade)
  return {
    when: bound ? 'trial_closed' : 'post_grade',
    stateDigest: state,
    gradeDigest: fileSha(await safeJson(root, join(root, dir, 'grade.json'))),
  }
}
