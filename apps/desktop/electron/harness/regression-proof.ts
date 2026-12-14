import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { CodingRegressionProof } from '@ai-devflow/shared'
import {
  codingDigest,
  codingFilePath,
  snapshotCodingTree,
  type CodingCandidateWorkspace,
  type CodingManifest,
} from '../coding-candidate-workspace'
import type { CodingCommandPlan, CodingCommandRunner } from '../coding-command-runner'
import { prepareCodingDependencies, type CodingDependencyPlan } from '../coding-dependency-preparation'
import { restoreCodingDependencySeed } from '../coding-dependency-seed'
import { codingTestInputUpdate } from '../coding-test-inputs'
import type { NativeCodingSession } from '../native-coding-session'
import { testSelection, extendedTestPlan } from './extra-tests'
import { regressionPolicy } from './instructions'
import { regressionObserver } from './regression-observer'
import { compareFour, RegressionRejection, rejectSetup } from './regression-comparison'
import { comparisonRunner } from './regression-scope'

type ProofInput = {
  session: NativeCodingSession
  workspace: CodingCandidateWorkspace
  runner: CodingCommandRunner
  target: CodingManifest
  operationId: string
  signal: AbortSignal
  current: () => Promise<void>
  authorize: (command: CodingCommandPlan) => Promise<void>
}

// The baseline receives only the exact new tests. No other candidate bytes,
// including fixtures, dependencies or configuration, are copied back to B.
function withNewTests(before: CodingManifest, after: CodingManifest, added: string[]): CodingManifest {
  const files = before.files
    .concat(after.files.filter((f) => added.includes(f.path)))
    .sort((a, b) => (a.path < b.path ? -1 : 1))
  const manifest = { schemaVersion: 1 as const, files, excludedPaths: before.excludedPaths }
  return { ...manifest, digest: codingDigest(JSON.stringify(manifest)) }
}

async function readReport(directory: string, observer: ReturnType<typeof regressionObserver>) {
  const file = await codingFilePath(directory, observer.report)
  const stream = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await stream.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024 || !stat.size)
      throw Error('Unexpected report type or size')
    const raw = await stream.readFile()
    if (raw.length !== stat.size) throw Error('Report changed')
    return JSON.parse(raw.toString('utf8')) as unknown
  } finally {
    await stream.close()
  }
}

const attemptId = (sessionId: string, op: string) => sessionId + ':independent:regression:' + codingDigest(op)
const attemptPath = (workspace: CodingCandidateWorkspace, id: string) =>
  join(workspace.root, 'comparisons', codingDigest(id))

// A failed/interrupted comparison has side effects, but no publishable result.
// Its operation ID is never reused, including if the host died before the first worker.
export async function reconcileComparison(
  workspace: CodingCandidateWorkspace,
  runner: CodingCommandRunner,
  sessionId: string,
  op: string,
) {
  const id = attemptId(sessionId, op)
  const directory = attemptPath(workspace, id)
  const marker = await lstat(directory).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'ENOENT') throw err
  })
  // Older workers may have a durable command receipt but no comparison directory.
  if (!marker && !(await runner.get(id + ':0'))) return { state: 'not_executed' } as const
  if (
    (marker && !marker.isDirectory()) ||
    runner.hasActiveCommands ||
    [0, 1, 2, 3].some((i) => runner.isActive(id + ':' + i)) ||
    !(await runner.reconcile())
  )
    return { state: 'unknown' } as const
  if (marker) {
    for (const name of await readdir(directory)) {
      if (/^run-[a-zA-Z0-9]{6}$/.test(name)) await rm(join(directory, name), { recursive: true, force: true })
    }
  }
  return { state: 'interrupted' } as const
}

async function observe(
  input: ProofInput,
  attempt: string,
  tree: CodingManifest,
  index: number,
  plan: CodingCommandPlan,
  deps: CodingDependencyPlan,
  observer: ReturnType<typeof regressionObserver>,
) {
  const { workspace, runner, signal, current } = input
  signal.throwIfAborted()
  await current()
  const id = attemptId(input.session.id, input.operationId) + ':' + index
  const root = await mkdtemp(join(attempt, 'run-'))
  const directory = join(root, 'tree')
  let stopped = false
  const verify = async () => {
    if ((await snapshotCodingTree(directory, tree.excludedPaths)).digest !== tree.digest)
      throw new RegressionRejection(
        'Project files changed while testing a fixed snapshot. Keep setup and execution isolated.',
      )
  }
  try {
    await workspace.materialize(tree, directory)
    signal.throwIfAborted()
    await restoreCodingDependencySeed({ workspace, directory, plan: deps, signal })
    await current()
    await prepareCodingDependencies({
      directory,
      profile: plan.profile,
      excludedPaths: tree.excludedPaths,
      runner,
      operationId: id,
      plan: deps,
      signal,
      final: true,
    })
    await verify()
    const modulePath = await codingFilePath(directory, observer.module)
    await writeFile(modulePath, observer.source, { flag: 'wx', mode: 0o600 })
    await current()
    signal.throwIfAborted()
    await runner.start(id, { ...plan, startRevision: tree.digest }, directory, signal)
    const result = await runner.wait(id)
    stopped = result.status === 'passed' || result.status === 'failed'
    signal.throwIfAborted()
    if (!result.sandbox || result.status !== (result.exitCode === 0 ? 'passed' : 'failed'))
      throw new RegressionRejection(
        'Regression command interrupted or unavailable. Check the authorized offline environment.',
      )
    const data = await readReport(directory, observer)
    if ((await readFile(await codingFilePath(directory, observer.module), 'utf8')) !== observer.source)
      throw Error('Reporter changed')
    await rm(modulePath)
    await rm(join(directory, observer.report))
    await verify()
    return { exitCode: result.exitCode, data }
  } finally {
    // Cleanup after an uncertain stop is deferred to authenticated recovery.
    if (stopped || (!runner.hasActiveCommands && !runner.isActive(id) && (await runner.reconcile())))
      await rm(root, { recursive: true, force: true })
  }
}

export async function proveRegression(input: ProofInput): Promise<CodingRegressionProof> {
  const { session, workspace, runner, target, signal } = input
  const binding = session.binding
  const base = workspace.identity.base
  if (
    !binding?.executionGranted ||
    !binding.includeNewTests ||
    !binding.verifyRegression ||
    session.parent ||
    session.privateAcceptanceFor ||
    binding.manualValidationPlan ||
    binding.profile.kind !== 'os_sandbox' ||
    binding.profile.network !== 'none' ||
    binding.testPlan.profile.kind !== 'os_sandbox' ||
    binding.testPlan.profile.network !== 'none' ||
    binding.input?.digest !== base.digest ||
    !binding.dependencyPlan?.frozen ||
    runner.hasActiveCommands
  )
    throw Error('Unavailable regression authorization')
  const saved = binding.context.project.testCommand
  const selected = testSelection(saved),
    engine = comparisonRunner(saved)
  if (!selected || !engine || saved !== binding.testPlan.args[1] || regressionPolicy(session) === 'skip')
    throw new RegressionRejection('Check the agreed regression test scope before submitting.')
  const extended = extendedTestPlan(binding.testPlan, base.files, target.files)
  const added = extended.candidateTests
  if (!extended.selectionDigest || !added?.length || !extended.implementationChanged)
    throw new RegressionRejection(
      'Add a standalone eligible regression file and a production fix. Run the saved test plan before submitting.',
    )
  if (
    !extended.controlsPreserved ||
    codingTestInputUpdate(base, target) ||
    !selected.files.every((path) => base.files.some((f) => f.path === path))
  )
    throw new RegressionRejection('Keep all original controls, test configuration and fixtures unchanged.')
  const marker = randomUUID().replaceAll('-', '')
  const observer = regressionObserver(engine, extended.args[1]!, marker)
  const command = { ...extended, args: ['-c', observer.command], timeoutMs: Math.min(120000, extended.timeoutMs) }
  const augmented = withNewTests(base, target, added)
  const comparison = { marker, controls: selected.files, added }
  const results = []
  await input.authorize(binding.testPlan)
  await input.authorize(extended)
  await input.authorize(command)
  signal.throwIfAborted()
  await input.current()
  const id = attemptId(session.id, input.operationId)
  const attempt = attemptPath(workspace, id)
  await mkdir(join(workspace.root, 'comparisons'), { recursive: true, mode: 0o700 })
  if (await runner.get(id + ':0')) throw Error('Reused comparison')
  await mkdir(attempt, { mode: 0o700 })
  for (const [index, tree] of [augmented, target, target, augmented].entries()) {
    signal.throwIfAborted()
    const result = await observe(input, attempt, tree, index, command, binding.dependencyPlan, observer)
    rejectSetup(result, comparison, index === 0 || index === 3)
    results.push(result)
  }
  const summary = compareFour(comparison, results)
  await input.current()
  signal.throwIfAborted()
  if ((await workspace.inspect()).digest !== target.digest)
    throw new RegressionRejection('Candidate changed during comparison. Recheck the new revision.')
  return {
    ...summary,
    runner: engine,
    runs: 4,
    selectionDigest: extended.selectionDigest,
    commandDigest: codingDigest(JSON.stringify({ command, source: observer.source })),
  }
}
