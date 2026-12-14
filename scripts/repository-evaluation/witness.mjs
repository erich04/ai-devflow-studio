import { assertClosed, verifyRunner } from './closure.mjs'
// Post-run diagnostic only. No private check, test output or reference source is returned to any agent.
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { archive, suite } from './suite.mjs'
import { contained, safeJson } from './workspace.mjs'
import { readJson, fileSha } from './study.mjs'

// A disagreement with the recorded fix merits human investigation. It cannot overrule the score.
export async function witnessReference({ study, digest, scopeId, repository, sources, attempt = 'first' }) {
  const manifest = join(study, 'study.json')
  if (
    !/^[a-z0-9-]+\/(old|new|v3)$/u.test(scopeId) ||
    !/^[a-z0-9-]+$/u.test(attempt) ||
    fileSha(manifest) !== digest
  )
    throw Error('Invalid reference witness scope')
  const list = readJson(manifest),
    task = list.tasks.find((t) => t.id === scopeId.split('/')[0])
  if (!task || !list.schedule.some((item) => item.scopeId === scopeId)) throw Error('Not in this study')
  const step = await contained(study, join(study, 'observations', scopeId.replace('/', '-')))
  verifyRunner(list)
  await assertClosed(step, readJson(join(step, 'receipt.json')))
  const grade = await contained(step, join(step, 'grade-' + attempt))
  const rating = readJson(await safeJson(grade, join(grade, 'grade.json')))
  const run = await contained(step, join(step, 'worker/run'))
  if (rating.scopeId !== scopeId || fileSha(await safeJson(run, join(run, 'trial.json'))) !== rating.trialDigest)
    throw Error('Unsealed trial')
  const sessionFile = join(run, 'session.json')
  if (!existsSync(sessionFile)) return null
  const session = readJson(await safeJson(run, sessionFile))
  const failed = session.deliveryEvidence.findLast((e) => e.result?.independentVerification?.status === 'failed')
    ?.result.independentVerification
  const frozen = failed && session.independentVerification?.plans.find((p) => p.digest === failed.planDigest)
  if (!frozen?.adapter) return null
  const source = scopeId.endsWith('/old') ? sources.old : sources.current
  const load = async (name) => import(pathToFileURL(join(source, 'apps/desktop/electron', name + '.ts')).href)
  const { CodingCandidateWorkspace } = await load('coding-candidate-workspace')
  const { validateFrozenIndependentChecks } = await load('native-coding-independent-verification')
  const { runVitestIndependentChecks } = await load('native-coding-vitest-checks')
  const plan = validateFrozenIndependentChecks(frozen)
  const root = await contained(run, session.binding.workspaceRoot)
  const baseline = await CodingCandidateWorkspace.open(root)
  const directory = join(grade, 'witness'),
    base = join(directory, 'reference')
  await mkdir(directory, { mode: 0o700 })
  await archive(base, repository, { baseSha: task.referenceSha })
  // Use the product's own fixture renderer. Instead of running the generated command in
  // this process, run only test modules in a fresh, offline sandbox with Vitest JSON output.
  let result
  const done = new Error('Finished')
  const runner = {
    async start(_id, cmd) {
      const files = cmd.args.filter((a) => /\.test\.tsx?$/u.test(a))
      result = await suite({ directory, repository, study, base, patch: [], task, source }, 'witness', {
        files,
        sources: false,
        tests: false,
      })
      throw done
    },
  }
  try {
    try {
      await runVitestIndependentChecks({
        baseline,
        plan,
        runner,
        directory: base,
        operationId: 'reference-witness',
        profile: { kind: 'os_sandbox', network: 'none' },
      })
    } catch (error) {
      if (error !== done) throw error
    }
    if (!result) throw Error('No witness')
    const report = { scopeId, planDigest: plan.digest, referenceSha: task.referenceSha, observed: result }
    await writeFile(join(directory, 'result.json'), JSON.stringify(report, null, 2) + '\n', {
      flag: 'wx',
      mode: 0o600,
    })
    return report
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}
