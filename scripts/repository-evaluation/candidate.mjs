// Independent diagnostic only. A private draft is never a delivery, even when every replay passes.
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { archive, suite } from './suite.mjs'
import { readJson, sha, fileSha } from './study.mjs'
import { contained, compareTrees, safeJson } from './workspace.mjs'
import { assessFiles } from './judge.mjs'

export async function checkPrivateDraft({ study, repository, scopeId, digest, sources, attempt = 'first' }) {
  const path = join(study, 'study.json')
  if (fileSha(path) !== digest || !/^[a-z0-9-]+\/[a-z0-9-]+$/.test(scopeId) || !/^[a-z0-9-]+$/.test(attempt))
    throw Error('Unknown study')
  const plan = readJson(path),
    item = plan.schedule.find((s) => s.scopeId === scopeId)
  if (!item) throw Error('Unknown task')
  const root = join(study, 'observations', scopeId.replace('/', '-'))
  const grading = await contained(root, join(root, 'grade-' + attempt)),
    rating = readJson(join(grading, 'grade.json'))
  if (rating.diagnostic.matchesDelivery !== false || !rating.diagnostic.production) return null
  const run = await contained(root, join(root, 'worker/run'))
  const file = await safeJson(run, join(run, 'trial.json'))
  if (fileSha(file) !== rating.trialDigest) throw Error('Wrong terminal report')
  const task = plan.tasks.find((t) => t.id === item.taskId),
    work = await contained(run, readJson(file).candidateWorkspace)
  const directory = join(grading, 'private'),
    base = join(directory, 'baseline')
  await mkdir(directory, { mode: 0o700 })
  await archive(base, repository, task)
  try {
    const patch = await compareTrees(base, work)
    if (sha(JSON.stringify(patch)) !== rating.diagnostic.patchDigest) throw Error('Private draft changed')
    const context = { directory, task, base, work, patch, study, repository, source: sources.current }
    const files = assessFiles(patch),
      check = { scopeId, artifact: 'C', patchDigest: rating.diagnostic.patchDigest }
    check.independent = await suite(context, 'independent', {
      reference: true,
      sources: true,
      tests: false,
      files: task.acceptanceTests,
    })
    check.passesReference = check.independent.passed && check.independent.total === rating.expected
    if (files.newTests.length) {
      for (const [label, sources] of [
        ['before', false],
        ['after', true],
      ])
        check[label] = await suite(context, label, { sources, tests: true, files: files.newTests })
      check.effectiveTests = Boolean(
        check.before.reproduced && check.after.passed && check.before.total === check.after.total,
      )
    }
    await writeFile(join(directory, 'draft.json'), JSON.stringify(check, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    })
    return check
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}
