import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import type { IssueFiles, IssueWorkload } from '../issue-workloads'
import { judgeIssue } from '../issue-judge'
import { CodingCommandRunner } from '../../apps/desktop/electron/coding-command-runner'
import {
  runIndependentChecks,
  type FrozenIndependentChecks,
} from '../../apps/desktop/electron/native-coding-independent-verification'

export async function studioBaseline(task: IssueWorkload) {
  const baseline = await judgeIssue(task, task.files)
  assert(baseline.failed.length > 0 && task.studio)
  return {
    baseline: baseline.hash,
    baselineFailures: baseline.failed,
    controls: task.studio.checks.map(([l]) => l),
    image: baseline.image,
  }
}

// Use the product's frozen private-check adapter. Run a second copy on the
// unchanged scaffold to distinguish a useful assertion from a vacuous one.
export async function measurePrivatePlan(
  plan: FrozenIndependentChecks | undefined,
  before: IssueFiles,
  after: IssueFiles,
  image: string,
) {
  if (!plan || plan.adapter) return { baseline: 'unavailable', candidate: 'unavailable' }
  const [baseline, candidate] = await measurePrivateSnapshots(plan, [before, after], image)
  assert(baseline && candidate)
  return {
    digest: plan.digest,
    count: plan.checks.length,
    baseline: baseline.status,
    candidate: candidate.status,
    details: { baseline, candidate },
  }
}

export async function measurePrivateSnapshots(plan: FrozenIndependentChecks, snapshots: IssueFiles[], image: string) {
  assert(!plan.adapter)
  assert(/^node@sha256:[0-9a-f]{64}$/.test(image))
  const root = await mkdtemp(join(tmpdir(), 'studio-checks-'))
  try {
    const runner = new CodingCommandRunner(join(root, 'commands'))
    async function execute(plan: FrozenIndependentChecks, files: IssueFiles) {
      const directory = await mkdtemp(join(root, 'scratch-'))
      for (const [name, body] of Object.entries(files)) {
        assert(name.split('/').every((part) => /^[\w][\w.-]*$/.test(part)))
        const parent = name.split('/').slice(0, -1)
        if (parent.length) await mkdir(join(directory, ...parent), { recursive: true })
        await writeFile(join(directory, name), body, { flag: 'wx' })
      }
      const result = await runIndependentChecks({
        plan,
        runner,
        directory,
        profile: { kind: 'container', image, network: 'none' },
        operationId: randomUUID(),
      })
      return {
        status: result.status,
        checked: result.checkedCriteria.length,
        failed: result.failedCriteria.length,
        invalid: result.invalidCriteria?.length ?? 0,
      }
    }
    const observations = []
    for (const snapshot of snapshots) observations.push(await execute(plan, snapshot))
    return observations
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}

export async function preserveForReview(
  task: IssueWorkload,
  files: IssueFiles,
  round: number,
  plan?: FrozenIndependentChecks,
) {
  assert(task.studio && task.allowed.length === 1 && (round === 0 || round === 1))
  const name = task.allowed[0]!
  const archive = await mkdtemp(join(tmpdir(), 'devflow-studio-review-'))
  await writeFile(join(archive, 'candidate.txt'), files[name]!, { flag: 'wx', mode: 0o600 })
  if (plan && !plan.adapter)
    await writeFile(join(archive, 'checks.txt'), JSON.stringify(plan), { flag: 'wx', mode: 0o600 })
  // A random, local-only receipt id. The contents are never logged or applied by this command.
  return archive.split('/').at(-1)!
}
