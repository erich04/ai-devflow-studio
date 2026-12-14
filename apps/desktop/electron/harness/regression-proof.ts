import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises'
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
import { compareFour, RegressionRejection } from './regression-comparison'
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

async function observe(
  input: ProofInput,
  tree: CodingManifest,
  index: number,
  plan: CodingCommandPlan,
  deps: CodingDependencyPlan,
  observer: ReturnType<typeof regressionObserver>,
) {
  const { workspace, runner, signal, current } = input
  signal.throwIfAborted()
  await current()
  const id = input.session.id + ':independent:regression:' + codingDigest(input.operationId) + ':' + index
  const root = await mkdtemp(join(workspace.root, 'regression-'))
  const directory = join(root, 'tree')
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
  if (!extended.selectionDigest || !added?.length || extended.onlyNewTests)
    throw new RegressionRejection(
      'Add a standalone eligible regression file and a production fix. Run the saved test plan before submitting.',
    )
  if (
    codingTestInputUpdate(base, target) ||
    !selected.files.every((path) => base.files.some((f) => f.path === path))
  )
    throw new RegressionRejection('Keep all original controls, test configuration and fixtures unchanged.')
  const marker = randomUUID().replaceAll('-', '')
  const observer = regressionObserver(engine, extended.args[1]!, marker)
  const command = { ...extended, args: ['-c', observer.command], timeoutMs: Math.min(120000, extended.timeoutMs) }
  const augmented = withNewTests(base, target, added)
  const results = []
  await input.authorize(binding.testPlan)
  await input.authorize(extended)
  await input.authorize(command)
  for (const [index, tree] of [augmented, target, target, augmented].entries()) {
    signal.throwIfAborted()
    results.push(await observe(input, tree, index, command, binding.dependencyPlan, observer))
  }
  const summary = compareFour({ marker, controls: selected.files, added }, results)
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
