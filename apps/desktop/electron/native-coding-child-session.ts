import { assignmentForChild } from './harness/profiles'
import { delegatedProbes } from './harness/experience'
import { mkdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  CodingCandidateWorkspace,
  atomicCodingFile,
  codingDigest,
  type CodingRevision,
  type CodingManifest,
} from './coding-candidate-workspace'
import { createNativeCodingSession, type NativeCodingSession } from './native-coding-session'
import { childBinding, childRole, delegatedScope } from './native-coding-delegation'
import { reviewBrief } from './native-coding-peer-review'
import type { LocalStore } from './local-store'

type ChildHost = { root: string; store: Pick<LocalStore, 'getNativeCodingSession' | 'saveNativeCodingSession'> }
export const childRunId = (parentId: string, operationId: string) =>
  'child-' + codingDigest(parentId + ':' + operationId).slice(0, 40)

/** An ordinary task snapshots the current candidate once. A peer sees the exact immutable
 * target selected by the user even if the implementation's scratch space has changed. */
export async function prepareChild(
  host: ChildHost,
  parent: NativeCodingSession,
  workspace: CodingCandidateWorkspace,
  operationId: string,
  input: Record<string, unknown>,
  review?: { revision: CodingRevision; maxSteps: number },
) {
  if (
    !parent.taskBudget ||
    !Number.isSafeInteger(input.maxTokens) ||
    Number(input.maxTokens) < 1 ||
    Number(input.maxTokens) > parent.taskBudget.maxTokens ||
    !Number.isFinite(input.maxCostUsd) ||
    Number(input.maxCostUsd) < 0 ||
    Number(input.maxCostUsd) > parent.taskBudget.maxCostUsd
  )
    throw new Error('Child budget must be a subset of root authorization')
  const scope = review
    ? { mode: 'read_only' as const, role: 'reviewer' as const, paths: [], reviewRevision: review.revision.digest }
    : delegatedScope(input)
  const selected = assignmentForChild(parent.binding?.assignment, childRole(scope), scope.paths)
  const childId = childRunId(parent.id, operationId),
    sessionId = 'native-' + childId
  const objective = review ? reviewBrief(parent, review.revision) : String(input.prompt)
  let child = await host.store.getNativeCodingSession(sessionId)
  if (!child) {
    const directory = path.join(workspace.root, 'children')
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const intentFile = path.join(directory, `${childId}.intent.json`),
      inputDigest = codingDigest(JSON.stringify({ input, objectiveVersion: parent.objectiveVersion }))
    let intent: { inputDigest: string; base: CodingManifest }
    try {
      intent = JSON.parse(await readFile(intentFile, 'utf8')) as typeof intent
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      intent = { inputDigest, base: review?.revision.target ?? (await workspace.capture()) }
      await atomicCodingFile(intentFile, Buffer.from(JSON.stringify(intent)))
    }
    if (intent.inputDigest !== inputDigest) throw new Error('Delegation identity changed during recovery')
    const base = intent.base
    if (review && base.digest !== review.revision.target.digest) throw new Error('Mismatched review snapshot')
    if (scope.role === 'test_author' && base.files.some((file) => scope.paths.includes(file.path)))
      throw new Error('Test authors may only add new test files')
    // Keep executable working directories as shallow as root sessions.
    // Deep parent/children nesting exceeds Windows' process-cwd limit.
    // Existing sessions still reopen the exact path in their saved binding.
    const view = path.join(host.root, `${childId}-base`),
      root = path.join(host.root, codingDigest(sessionId))
    await workspace.materializeAtomic(base, view)
    let childWorkspace: CodingCandidateWorkspace
    try {
      childWorkspace = await CodingCandidateWorkspace.open(root)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      childWorkspace = await CodingCandidateWorkspace.create({
        root,
        delivery: view,
        baseCommitSha: workspace.identity.baseCommitSha,
        excludedPaths: base.excludedPaths,
      })
    }
    if (childWorkspace.identity.base.digest !== base.digest)
      throw new Error('Child workspace differs from its frozen delegation input')
    child = createNativeCodingSession({
      id: sessionId,
      codingRunId: childId,
      workflowRunId: parent.workflowRunId,
      nodeId: parent.nodeId,
      localProjectId: parent.localProjectId,
      providerId: parent.providerId,
      model: parent.model,
      objective,
      now: new Date().toISOString(),
    })
    if (parent.operatorDeadlineAt) child.operatorDeadlineAt = parent.operatorDeadlineAt
    child.binding = childBinding(parent, child, root)
    if (selected) child.binding.assignment = selected
    child.parent = {
      sessionId: parent.id,
      codingRunId: parent.codingRunId,
      objectiveVersion: parent.objectiveVersion,
      baseDigest: childWorkspace.identity.base.digest,
      ...scope,
    }
    child.taskBudget = {
      ...parent.taskBudget,
      taskId: `coding-task-${codingDigest(child.id)}`,
      parentTaskId: parent.taskBudget.rootId,
      maxTokens: Number(input.maxTokens),
      maxCostUsd: Number(input.maxCostUsd),
    }
    if (review) child.limits.maxSteps = (parent.rootStepAttempts?.length ?? parent.attempts.length) + review.maxSteps
    child.transcript[0] = {
      role: 'user',
      content: review
        ? objective
        : JSON.stringify({
            task: child.objective,
            optionalCounterexamples: delegatedProbes(parent,childRole(child.parent)),
            rootObjectiveVersion: parent.objectiveVersion,
            role: childRole(child.parent),
            sourceDigest: child.parent.baseDigest,
            writablePaths: child.parent.mode === 'read_only' ? [] : child.parent.paths,
            mode: child.parent.mode,
          }),
    }
    if (!(await host.store.saveNativeCodingSession(child, 0))) throw new Error('Child task was concurrently created')
  }

  const owner = child.parent
  if (
    !owner ||
    child.binding?.assignment?.digest !== selected?.digest ||
    owner.codingRunId !== parent.codingRunId ||
    owner.sessionId !== parent.id ||
    owner.objectiveVersion !== parent.objectiveVersion ||
    owner.reviewRevision !== review?.revision.digest ||
    childRole(owner) !== childRole(scope) ||
    owner.mode !== scope.mode ||
    JSON.stringify(owner.paths) !== JSON.stringify(scope.paths) ||
    child.objective !== objective ||
    child.taskBudget?.maxTokens !== input.maxTokens ||
    child.taskBudget?.maxCostUsd !== input.maxCostUsd ||
    (review && owner.baseDigest !== review.revision.target.digest)
  )
    throw new Error('Stale delegated authority')
  return child
}
