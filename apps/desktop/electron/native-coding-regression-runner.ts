import { chmod, mkdir, rm, writeFile } from 'node:fs/promises'
import { comparisonOffer, finishComparison } from './native-coding-regression-history'
import type { NativeCodingSession } from './native-coding-session'
import { isDeepStrictEqual } from 'node:util'
import { join } from 'node:path'
import type { CodingComparisonOffer } from '@ai-devflow/shared'
import {
  codingDigest,
  codingFilePath,
  snapshotCodingTree,
  type CodingCandidateWorkspace,
  type CodingFileEntry,
  type CodingRevision,
} from './coding-candidate-workspace'
import type { CodingCommandReceipt, CodingCommandRunner } from './coding-command-runner'
import {
  comparisonPaths,
  comparisonPlan,
  testInvocation,
  testObserverFile,
  validLocations,
  type ObservedSuite,
} from './native-coding-regression'

// This module runs in Node's test runner process inside the container. Workers'
// stdout, stack traces and test titles are never interpreted as test reports.
// Require a real per-file summary; an empty file is otherwise a passing test.
export function testObserver(paths: string[]) {
  return `import {createHash} from 'node:crypto'
import {relative} from 'node:path'
const expected=new Set(${JSON.stringify(paths)})
const digest=items=>createHash('sha256').update(JSON.stringify(items.sort())).digest('hex')
export default async function* observe(events){
 const ids=[],failed=[],perFile=new Map(),locations=[]
 let invalid=false,total,parents=0
 for await(const event of events){
   const d=event.data
   const file=d.file && relative(process.cwd(),d.file)
   if(event.type==='test:summary'){
     if(!d.file){
       if(total)invalid=true
       total=d.counts
     }else{
       if(!expected.has(file) || perFile.has(file)) invalid=true
       perFile.set(file,d.counts)
     }
     continue
   }
   if(event.type!=='test:pass'&&event.type!=='test:fail')continue
   const error=d.details?.error
   const rejected=event.type==='test:fail'
   if(d.skip||d.todo||!expected.has(file))invalid=true
   if(d.details?.type==='suite'){
     if(rejected&&error?.failureType!=='subtestsFailed')invalid=true
     continue
   }
   if(d.details?.type!=='test'||!d.line||!d.column||typeof d.name!=='string'||ids.length>=10000){
     invalid=true
     continue
   }
   const identity=JSON.stringify([file,d.line,d.column,d.nesting,d.name])
   ids.push(identity)
   if(rejected){
     if(error?.failureType==='subtestsFailed'){
       parents++
       continue
     }
     if(error?.failureType!=='testCodeFailure'||error.cause?.code!=='ERR_ASSERTION')invalid=true
     failed.push(identity)
     const index=[...expected].indexOf(file)
     if(locations.length<5&&!locations.some(x=>x.file===index&&x.line===d.line))
       locations.push({file:index,line:d.line})
   }
 }
 const complete=c=>c && c.tests>0 && c.tests===c.failed+c.passed && !c.cancelled && !c.skipped && !c.todo
 if(invalid||!complete(total)||total.tests!==ids.length||total.failed!==failed.length+parents||(parents&&!failed.length)||
     perFile.size!==expected.size||![...perFile.values()].every(complete)||
     new Set(ids).size!==ids.length)yield '{}'
 else yield JSON.stringify({tests:ids.length,assertionsFailed:failed.length,casesDigest:digest(ids),failuresDigest:digest(failed),locations})
}
`
}

const hash = /^[a-f0-9]{64}$/u
type Receipt = Pick<CodingCommandReceipt, 'status' | 'exitCode' | 'stdoutDigest'>
export function observeNodeResult(receipt: Receipt, bytes: Buffer, fileCount = 8): ObservedSuite {
  if (receipt.status === 'timed_out') return { state: 'timed_out' }
  if (receipt.status === 'cancelled') return { state: 'interrupted' }
  if (receipt.status !== 'passed' && receipt.status !== 'failed') return { state: 'unavailable' }
  const invalid = { state: 'invalid' } as const
  if (bytes.length > 512 || codingDigest(bytes) !== receipt.stdoutDigest) return invalid
  try {
    const report = JSON.parse(bytes.toString('utf8'))
    if (!report || Object.keys(report).length !== 5) return invalid
    const { tests, assertionsFailed, casesDigest, failuresDigest, locations } = report
    if (
      !Number.isSafeInteger(tests) ||
      tests < 1 ||
      tests > 10000 ||
      !Number.isSafeInteger(assertionsFailed) ||
      assertionsFailed < 0 ||
      assertionsFailed > tests ||
      typeof casesDigest !== 'string' ||
      !hash.test(casesDigest) ||
      typeof failuresDigest !== 'string' ||
      !hash.test(failuresDigest) ||
      !validLocations(locations, fileCount, assertionsFailed) ||
      Boolean(locations.length) !== Boolean(assertionsFailed) ||
      (assertionsFailed === 0
        ? receipt.status !== 'passed' || receipt.exitCode !== 0
        : receipt.status !== 'failed' || receipt.exitCode !== 1)
    )
      return invalid
    return {
      state: assertionsFailed === 0 ? 'passed' : 'assertions',
      tests,
      assertionsFailed,
      casesDigest,
      failuresDigest,
      locations,
    }
  } catch {
    return invalid
  }
}

export type ComparisonRun = {
  tree: 'base' | 'target'
  suite: ObservedSuite
  commandId?: string
  planDigest?: string
  stdoutDigest?: string
  treeDigest?: string
}
type RunOptions = {
  workspace: CodingCandidateWorkspace
  revision: CodingRevision
  runner: Pick<CodingCommandRunner, 'runCheck'>
  offer: CodingComparisonOffer
  operationId: string
  signal: AbortSignal
  assertCurrent(): Promise<void>
}

const directoryFor = (workspace: CodingCandidateWorkspace, id: string) =>
  join(workspace.root, 'compare-' + codingDigest(id))
export async function cleanComparison(workspace: CodingCandidateWorkspace, operationId: string) {
  await rm(directoryFor(workspace, operationId), { recursive: true, force: true })
}

// Materialize just the approved bytes. Do not copy .git, a checkout, dependency
// caches or private acceptance files. Never execute project setup for this check.
async function materialize(
  workspace: CodingCandidateWorkspace,
  files: CodingFileEntry[],
  directory: string,
  observer: string,
  signal: AbortSignal,
) {
  await mkdir(directory, { mode: 0o700 })
  for (const file of files) {
    signal.throwIfAborted()
    const target = await codingFilePath(directory, file.path, true)
    await writeFile(target, await workspace.blob(file.hash), { flag: 'wx', mode: file.mode })
    await chmod(target, file.mode)
  }
  const reportPath = await codingFilePath(directory, testObserverFile, true)
  await writeFile(reportPath, observer, { flag: 'wx', mode: 0o600 })
  const snapshot = await snapshotCodingTree(directory, [])
  const expected = [
    ...files,
    { path: testObserverFile, hash: codingDigest(observer), size: Buffer.byteLength(observer), mode: 0o644 },
  ].sort((a, b) => (a.path < b.path ? -1 : 1))
  if (!isDeepStrictEqual(snapshot.files, expected)) throw new Error('Unexpected comparison inputs')
  return snapshot.digest
}

export async function runComparison({
  workspace,
  revision,
  runner,
  offer,
  operationId,
  signal,
  assertCurrent,
}: RunOptions): Promise<ComparisonRun[]> {
  const snapshot = await workspace.revision(revision.id)
  if (
    !snapshot ||
    snapshot.digest !== offer.revisionDigest ||
    !isDeepStrictEqual(snapshot, revision) ||
    !isDeepStrictEqual(comparisonPaths(snapshot), offer.paths) ||
    !offer.paths.length ||
    !/^[^\s-]\S*@sha256:[a-f0-9]{64}$/u.test(offer.image)
  )
    throw new Error('Invalid frozen test comparison')
  const observer = testObserver(offer.paths)
  const directory = directoryFor(workspace, operationId)
  const runs: ComparisonRun[] = []
  const order = ['base', 'target', 'target', 'base'] as const
  await mkdir(directory, { mode: 0o700 })
  try {
    const added = snapshot.target.files.filter((f) => offer.paths.includes(f.path))
    const trees = {
      base: await materialize(workspace, [...snapshot.base.files, ...added], join(directory, 'base'), observer, signal),
      target: await materialize(workspace, snapshot.target.files, join(directory, 'target'), observer, signal),
    }
    for (const tree of order) {
      signal.throwIfAborted()
      const cwd = join(directory, tree)
      if ((await snapshotCodingTree(cwd, [])).digest !== trees[tree]) throw new Error('Comparison inputs changed')
      await assertCurrent()
      signal.throwIfAborted()
      const { receipt, streams } = await runner.runCheck(
        {
          ...testInvocation(offer.paths),
          profile: { kind: 'container', network: 'none', image: offer.image },
          timeoutMs: 15000,
        },
        cwd,
        signal,
        true,
      )
      const suite = observeNodeResult(receipt, Buffer.concat(streams?.stdout ?? []), offer.paths.length)
      if ((await snapshotCodingTree(cwd, [])).digest !== trees[tree]) throw new Error('Comparison inputs changed')
      runs.push({
        tree,
        suite,
        treeDigest: trees[tree],
        commandId: receipt.id,
        planDigest: receipt.planDigest,
        ...(receipt.stdoutDigest && { stdoutDigest: receipt.stdoutDigest }),
      })
      if (suite.state === 'invalid' && runs.length === 1) continue
      if (!('tests' in suite) || runs[0]?.suite.state === 'invalid') break
    }
    signal.throwIfAborted()
  } catch {
    const state = signal.aborted ? 'interrupted' : 'unavailable'
    if (runs.length === 4) runs.pop()
    runs.push({ tree: order[runs.length]!, suite: { state } })
  } finally {
    await cleanComparison(workspace, operationId)
  }
  return runs
}

/** Persist the intent before starting Docker. An interrupted command is never
 * dispatched by replay. Only a new, explicit operator request can retry it. */
export async function compareFrozenTests(input: {
  session: NativeCodingSession
  expectedVersion: number
  command: { id: string; digest: string }
  workspace: CodingCandidateWorkspace
  runner: CodingCommandRunner
  read(): Promise<NativeCodingSession>
  mutate(change: (draft: NativeCodingSession) => void): Promise<NativeCodingSession>
  assertAuthorized(current: NativeCodingSession): Promise<void>
  signal: AbortSignal
}) {
  const { session, command, workspace, runner } = input
  const offer = comparisonOffer(session)
  const revision = session.revisions.at(-1)
  if (!offer || !revision || runner.hasActiveCommands) throw new Error('No eligible test comparison for this revision')
  await input.assertAuthorized(session)
  const operationId = command.id
  const deadline = Math.min(
    Date.now() + 90000,
    Date.parse(session.binding!.authorizationExpiresAt!),
    session.operatorDeadlineAt ? Date.parse(session.operatorDeadlineAt) : Infinity,
  )
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))])
  await input.mutate((draft) => {
    if (draft.version !== input.expectedVersion || !isDeepStrictEqual(comparisonOffer(draft), offer))
      throw new Error('Stale test comparison')
    draft.commands.push(command)
    draft.comparisons ??= []
    draft.comparisons.push({ ...offer, operationId, version: 1, startedAt: new Date().toISOString() })
  })
  const assertCurrent = async () => {
    const now = await input.read()
    const current = now.comparisons?.at(-1)
    if (
      !current ||
      current.operationId !== operationId ||
      current.runs ||
      !isDeepStrictEqual(comparisonPlan(now), offer)
    )
      throw new Error('Stale test comparison')
    await input.assertAuthorized(now)
  }
  let runs: ComparisonRun[]
  try {
    runs = await runComparison({ workspace, runner, offer, revision, operationId, signal, assertCurrent })
    if (runs.length === 4 && runs.every((r) => 'tests' in r.suite)) await assertCurrent()
  } catch {
    runs = [{ tree: 'base', suite: { state: signal.aborted ? 'interrupted' : 'unavailable' } }]
  }
  await input.mutate((draft) => finishComparison(draft, operationId, runs))
}
