import { validateRegressionScope } from './harness/regression-scope'
import { validateComparisonHistory, type TestComparisonRecord } from './native-coding-regression-history'
import { assertAssignment, type Assignment } from './harness/profiles'
import { childRole, validateChildScope } from './native-coding-delegation'
import { validateCapacityEvidence, type CodingCapacityEvidence } from './harness/capacity'
import { validateCodingPlanHistory } from './harness/plan'
import { isDeepStrictEqual } from 'node:util'
import { isNativeCodingMode, nativeEscalationReasons, validateNativeHistory, parseCodingCommandRules, type NativeToolMessage, type AgentProviderUsage, type AgentRuntimeState, type CodingModelRetryReason, type CodingPlanRevision } from '@ai-devflow/shared'
import type { NativeToolCapabilityGrantRecord, NativeToolAuditRecord } from './native-tool-registry'
import type { CodingExecutorStartInput } from './coding-executor'
import type { CodingCommandPlan, CodingExecutionProfile } from './coding-command-runner'
import type { CodingDeliveryEvidence } from './coding-evidence-v3'
import type { CodingRevision } from './coding-candidate-workspace'
import type { CodingDependencyPlan } from './coding-dependency-preparation'
import type { CodingOperationPermission } from './harness/permissions'
import type { CodingCompaction } from './native-coding-context'
import { supportedLanguage, type PrivateLanguage } from './harness/interpreter-checks'
import { validateIndependentVerification, type IndependentVerificationState } from './native-coding-independent-verification'
import { validateApprovedCodingTests, type ApprovedCodingVerification } from './native-coding-approved-verification'

export type NativeCodingStatus = 'ready' | 'running' | 'waiting_input' | 'waiting_task' | 'waiting_permission' | 'review' | 'paused' | 'reconciling' | 'applying' | 'verifying' | 'completed' | 'cancelled' | 'failed' | 'delivery_conflict'
export type NativeCodingQuestion = { id: string; toolCallId: string; text: string; options: string[]; objectiveVersion: number }
/** Saved on a failed attempt before the host waits; the next attempt with `retryOf` re-sends the same step. */
export type CodingModelRetry = { reason: CodingModelRetryReason; number: number; limit: number; delayMs: number; notBefore: string; retryAfterMs?: number }
export function unresolvedModelAttempt(attempt: CodingModelAttempt) {
  return attempt.status === 'started' || (attempt.status === 'unknown' && !attempt.acknowledgedBy)
}

export type CodingModelAttempt = { capacity?: CodingCapacityEvidence; pendingAdmission?: true; unbilledResponse?: true; toolOutputTruncated?: true; fastTurn?: 'initial' | 'repair'; id: string; operationKey: string; requestDigest: string; step: number; objectiveVersion: number; status: 'started' | 'completed' | 'not_sent' | 'unknown'; createdAt: string; completedAt?: string; usage?: AgentProviderUsage; error?: string; acknowledgedBy?: string; retry?: CodingModelRetry; retryOf?: string }
export type CodingMemoryRead = {
  toolCallId: string
  scopeDigest: string
  recalledAt: string
  references: Array<{ id: string; contentDigest: string; statementDigest?: string }>
}
export type CodingToolReceipt = { id: string; name: string; input: Record<string, unknown>; inputDigest: string; objectiveVersion: number; effect: 'read' | 'write' | 'command'; status: 'started' | 'completed' | 'unknown'; result?: unknown; error?: string }
export type CodingAcceptanceWorker = { sessionId: string; objectiveVersion: number; sourceDigest: string; baselineDigest: string }
/** Private host record. Never project raw transcript or credentials to the Team API. */
export type NativeCodingSession = {
  schemaVersion: 1
  executorVersion: 3
  /** Historical sessions without a mode keep their original Agent semantics. */
  mode?: import('@ai-devflow/shared').NativeCodingMode
  escalation?: import('@ai-devflow/shared').NativeCodingEscalation
  id: string
  localProjectId: string
  codingRunId: string
  workflowRunId: string
  nodeId: string
  providerId: string
  model: string
  version: number
  objective: string
  objectiveVersion: number
  status: NativeCodingStatus
  pauseReason?: string
  /** A stopped delivery must return to review even across a grant renewal. */
  reviewOnResume?: string
  transcript: NativeToolMessage[]
  question?: NativeCodingQuestion
  attempts: CodingModelAttempt[]
  capacityBlock?: CodingCapacityEvidence
  planHistory?: CodingPlanRevision[]
  toolReceipts: CodingToolReceipt[]
  memoryReads?: CodingMemoryRead[]
  toolAuthorities: Array<{ runtime: AgentRuntimeState; grant?: NativeToolCapabilityGrantRecord; consumed: boolean; audit: NativeToolAuditRecord[] }>
  commands: Array<{ id: string; digest: string; rejectedRevision?: string }>
  pendingInput: Array<{ id: string; text: string }>
  steps: number
  rootStepAttempts?: string[]
  activeMilliseconds: number
  /** Optional absolute cutoff enforced by the host of a wall-limited job. */
  operatorDeadlineAt?: string
  limits: { maxSteps: number; maxActiveMilliseconds: number; batchSteps: number; noProgressLimit: number }
  writer?: { owner: string; processId: number; epoch: number; expiresAt: string }
  writerEpoch: number
  progressFingerprints: string[]
  /** The bounded fingerprint window contains only completed read-only batches. */
  progressReads?: true
  /** Set when repeated fingerprints first trigger a warning to the model; the same fingerprint again pauses. */
  progressNudge?: { fingerprint: string; delivered: boolean }
  /** Consecutive model replies whose tool batch was rejected; the first gets an explanation, the second pauses. */
  invalidToolBatches?: number
  binding?: {
    request: CodingExecutorStartInput['request']
    context: Omit<CodingExecutorStartInput['runtimeContext'], 'reportProviderCall' | 'reportPermissionPolicyDecision' | 'assertContextCurrent'>
    workspaceRoot: string
    testPlan: CodingCommandPlan
    includeNewTests?: true
    assignment?: Assignment
    privateLanguage?: PrivateLanguage
    verifyRegression?: true
    testPlanDigest: string
    executionGranted: boolean
    profile: CodingExecutionProfile
    dependencyPlan?: CodingDependencyPlan
    authorizationExpiresAt?: string
    input?: Awaited<ReturnType<typeof import('./coding-input').inspectCodingInput>>
    manualValidationPlan?: string
    permissionPolicy?: import('@ai-devflow/shared').CodingPermissionPolicy
    /** Required for newly authorized automatic V3 tasks; old records retain their historical semantics. */
    independentVerificationRequired?: boolean
    independentVerificationVersion?: 2 | 3 | 4 | 5 | 6 | 7
    dependencyCacheVersion?: 1 | 2
    testInputPolicyVersion?: 1
    approvedVerification?: ApprovedCodingVerification
  }
  deliveryEvidence: CodingDeliveryEvidence[]
  revisions: CodingRevision[]
  permissions: CodingOperationPermission[]
  compactions: CodingCompaction[]
  taskBudget?: import('@ai-devflow/shared').ModelTaskBudget
  parent?: { sessionId: string; codingRunId: string; objectiveVersion: number; baseDigest: string; role?: import('@ai-devflow/shared').CodingChildRole; reviewRevision?: string; mode: 'read_only' | 'isolated_coding'; paths: string[] }
  comparisons?: TestComparisonRecord[]
  children: Array<{ sessionId: string; codingRunId: string; title: string; state: 'active' | 'included' | 'excluded'; stale?: boolean; mergedChangeSetId?: string; reviewRevision?: string; reviewDecisions?: import('@ai-devflow/shared').CodingPeerDecision[] }>
  /** Private preparation is accounted with the root, but is not a callable child. */
  acceptanceWorkers?: CodingAcceptanceWorker[]
  privateAcceptanceFor?: { rootSessionId: string; rootCodingRunId: string; objectiveVersion: number; sourceDigest: string; baselineDigest: string }
  activity: import('./coding-activity-clock').CodingActivity[]
  acceptance: Array<{ id: string; objectiveVersion: number; sourceRef: string; text: string; confirmation: 'approved_source'; resolution: 'unresolved' | 'human_confirmed'; revisionDigest?: string }>
  /** Host-only acceptance code. Never part of implementer or child transcripts. */
  independentVerification?: IndependentVerificationState
  createdAt: string
  updatedAt: string
}

export function createNativeCodingSession(input: Pick<NativeCodingSession, 'id' | 'localProjectId' | 'codingRunId' | 'workflowRunId' | 'nodeId' | 'providerId' | 'model' | 'objective'> & { now: string }): NativeCodingSession {
  const { now, ...identity } = input
  return parseNativeCodingSession({ ...identity, schemaVersion: 1, executorVersion: 3, version: 1, objectiveVersion: 1,
    status: 'ready', transcript: [{ role: 'user', content: input.objective }], attempts: [], toolReceipts: [], toolAuthorities: [], commands: [], pendingInput: [], steps: 0, activeMilliseconds: 0,
    limits: { maxSteps: 80, maxActiveMilliseconds: 60 * 60_000, batchSteps: 12, noProgressLimit: 3 }, writerEpoch: 0, progressFingerprints: [], deliveryEvidence: [], revisions: [], permissions: [], compactions: [], children: [], activity: [], acceptance: [], createdAt: now, updatedAt: now })
}

export async function mutateNativeCodingSession(store: { getNativeCodingSession(id: string): Promise<NativeCodingSession | undefined>; saveNativeCodingSession(session: NativeCodingSession, expectedVersion: number): Promise<boolean> }, id: string, change: (draft: NativeCodingSession) => void): Promise<NativeCodingSession> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const before = await store.getNativeCodingSession(id)
    if (!before) throw new Error('Coding session not found')
    const after = updateNativeCodingSession(before, new Date().toISOString(), change)
    if (await store.saveNativeCodingSession(after, before.version)) return after
  }
  throw new Error('Coding session changed concurrently')
}

export function updateNativeCodingSession(previous: NativeCodingSession, now: string, change: (draft: NativeCodingSession) => void): NativeCodingSession {
  const next = structuredClone(previous)
  change(next)
  next.version = previous.version + 1
  next.updatedAt = now
  return parseNativeCodingSession(next, previous)
}

export function parseNativeCodingSession(value: unknown, previous?: NativeCodingSession): NativeCodingSession {
  const session = value as NativeCodingSession
  const identifier = (item: unknown) => typeof item === 'string' && /^[a-zA-Z0-9_.:-]{1,200}$/u.test(item)
  const timestamp = (item: unknown) => typeof item === 'string' && Number.isFinite(Date.parse(item)) && new Date(item).toISOString() === item
  if (!session || session.schemaVersion !== 1 || session.executorVersion !== 3 ||
    ![session.id, session.localProjectId, session.codingRunId, session.workflowRunId, session.nodeId, session.providerId].every(identifier) ||
    typeof session.model !== 'string' || !session.model || typeof session.objective !== 'string' || !session.objective.trim() ||
    !Number.isSafeInteger(session.version) || session.version < 1 || !Number.isSafeInteger(session.objectiveVersion) || session.objectiveVersion < 1 ||
    !['ready', 'running', 'waiting_input', 'waiting_task', 'waiting_permission', 'review', 'paused', 'reconciling', 'applying', 'verifying', 'completed', 'cancelled', 'failed', 'delivery_conflict'].includes(session.status) ||
    !timestamp(session.createdAt) || !timestamp(session.updatedAt) || session.updatedAt < session.createdAt) throw new Error('Invalid native coding session')
  if (session.mode !== undefined && !isNativeCodingMode(session.mode)) throw new Error('Invalid Native coding mode')
  const upgrade = session.escalation
  if (upgrade !== undefined && (!upgrade || session.mode !== 'auto' || session.parent || session.privateAcceptanceFor ||
      !nativeEscalationReasons.includes(upgrade.reason) || !Number.isSafeInteger(upgrade.step) || upgrade.step < 1 || upgrade.step > session.steps))
    throw new Error('Invalid Native coding escalation')
  if (previous?.escalation && !isDeepStrictEqual(previous.escalation, upgrade)) throw new Error('Native coding escalation is immutable')
  validateNativeHistory(session.transcript, true)
  if (session.independentVerification) validateIndependentVerification(session.independentVerification, previous?.independentVerification)
  else if (previous?.independentVerification) throw new Error('Independent verification history cannot be removed')
  if (session.binding?.privateLanguage !== undefined && (!supportedLanguage(session.binding.privateLanguage) || session.parent))
    throw new Error('Invalid private language')
  if(previous && previous.binding?.privateLanguage !== session.binding?.privateLanguage) throw new Error('Private language cannot change')
  if (session.independentVerification?.plans.some(plan=>plan.privateLanguage !== session.binding?.privateLanguage)) throw new Error('Private check language changed')
  if (session.binding?.assignment !== undefined) {
    if (session.privateAcceptanceFor || session.parent?.role === 'reviewer') throw new Error('Independent checks cannot inherit user agents')
    assertAssignment(session.binding.assignment, session.parent ? childRole(session.parent) : 'lead')
  }
  if (previous && !isDeepStrictEqual(previous.binding?.assignment, session.binding?.assignment)) throw new Error('Agent assignment is immutable')
  if (session.binding?.independentVerificationRequired !== undefined && typeof session.binding.independentVerificationRequired !== 'boolean') throw new Error('Invalid independent verification requirement')
  if (session.operatorDeadlineAt !== undefined && !timestamp(session.operatorDeadlineAt)) throw new Error('Invalid operator wall deadline')
  if (session.binding?.independentVerificationVersion !== undefined && ![2, 3, 4, 5, 6, 7].includes(session.binding.independentVerificationVersion)) throw new Error('Invalid independent verification version')
  const install = session.binding?.dependencyPlan
  const priorInputs = previous?.binding?.dependencyPlan?.inputVersion
  if ((install?.inputVersion !== undefined && ![1, 2].includes(install.inputVersion)) ||
      (priorInputs !== undefined && priorInputs !== install?.inputVersion))
    throw new Error('Invalid dependency input version')
  if (previous && previous.binding?.dependencyPlan?.noInstall !== install?.noInstall)
    throw new Error('Dependency installation policy cannot change')
  if (install?.noInstall !== undefined && (install.noInstall !== true || !install.frozen || install.command !== '' ||
      install.plan !== null || install.storeDirectory || (previous && previous.binding?.dependencyPlan?.inputDigest !== install.inputDigest)))
    throw new Error('Invalid no-install binding')
  if (install?.noInstall && !session.binding?.privateLanguage &&
      session.independentVerification?.plans.some(plan=>!plan.nodeBaseline))
    throw new Error('No-install Node checks require baseline preflight')
  if (session.binding?.dependencyCacheVersion !== undefined && ![1, 2].includes(session.binding.dependencyCacheVersion)) throw new Error('Invalid dependency cache version')
  if (session.binding?.testInputPolicyVersion !== undefined && session.binding.testInputPolicyVersion !== 1) throw new Error('Invalid test input policy version')
  if (session.binding?.includeNewTests !== undefined && (session.binding.includeNewTests !== true || !session.binding.executionGranted ||
      session.parent || session.privateAcceptanceFor || session.binding.manualValidationPlan || session.binding.profile.kind !== 'os_sandbox' ||
      !['none','npm_registry'].includes(session.binding.profile.network))) throw new Error('Invalid added test scope')
  if (previous?.binding?.executionGranted && previous.binding.includeNewTests !== session.binding?.includeNewTests) throw new Error('Cannot change granted test scope')
  if (session.binding?.manualValidationPlan !== undefined && (typeof session.binding.manualValidationPlan !== 'string' || !session.binding.manualValidationPlan.trim() || session.binding.manualValidationPlan.length > 8000)) throw new Error('Invalid manual validation plan')
  if (session.rootStepAttempts && (new Set(session.rootStepAttempts).size !== session.rootStepAttempts.length || !session.rootStepAttempts.every(identifier))) throw new Error('Invalid root step reservations')
  const digest = (item: unknown) => typeof item === 'string' && /^[a-f0-9]{64}$/u.test(item)
  const natural = (item: unknown) => Number.isSafeInteger(item) && Number(item) >= 0
  if (session.memoryReads !== undefined) {
    if (!Array.isArray(session.memoryReads) || session.memoryReads.length > 4 || session.parent || session.privateAcceptanceFor)
      throw new Error('Invalid project memory reader')
    const calls = new Set<string>()
    for (const read of session.memoryReads) {
      if (!read || typeof read.toolCallId !== 'string' || !read.toolCallId || calls.has(read.toolCallId) ||
          !session.toolReceipts.some(receipt => receipt.name === 'memory_search' && receipt.id === read.toolCallId && receipt.effect === 'read') ||
          !digest(read.scopeDigest) || !timestamp(read.recalledAt) || !Array.isArray(read.references) ||
          !read.references.length || read.references.length > 8 || read.references.some(item =>
            (item.statementDigest!==undefined && !digest(item.statementDigest)) || typeof item.id !== 'string' || item.id.length > 256 || !item.id.startsWith('pm-') || !/^sha256:[a-f0-9]{64}$/u.test(item.contentDigest)))
        throw new Error('Invalid project memory evidence')
      calls.add(read.toolCallId)
    }
  }
  if (previous?.memoryReads && !isDeepStrictEqual(previous.memoryReads, session.memoryReads?.slice(0, previous.memoryReads.length)))
    throw new Error('Project memory evidence is append-only')
  if (session.binding?.approvedVerification) {
    const approved = session.binding.approvedVerification
    validateApprovedCodingTests(approved.tests)
    if (Object.keys(approved).length !== 4 || !natural(approved.objectiveVersion) || approved.objectiveVersion < 1 ||
        approved.objectiveVersion > session.objectiveVersion || !digest(approved.sourceDigest) ||
        !digest(approved.baselineDigest) || approved.baselineDigest !== session.binding.input?.digest || session.binding.manualValidationPlan)
      throw new Error('Invalid approved verification binding')
  }
  if (session.acceptanceWorkers !== undefined && (!Array.isArray(session.acceptanceWorkers) || session.acceptanceWorkers.length > 10000 ||
      new Set(session.acceptanceWorkers.map(worker => worker?.sessionId)).size !== session.acceptanceWorkers.length ||
      session.acceptanceWorkers.some(worker => !worker || !identifier(worker.sessionId) || worker.sessionId === session.id ||
        !natural(worker.objectiveVersion) || worker.objectiveVersion < 1 || worker.objectiveVersion > session.objectiveVersion ||
        !digest(worker.sourceDigest) || !digest(worker.baselineDigest)))) throw new Error('Invalid private acceptance worker history')
  const privateOwner = session.privateAcceptanceFor
  if (privateOwner !== undefined && (!privateOwner || session.parent || session.acceptanceWorkers?.length || !identifier(privateOwner.rootSessionId) ||
      !identifier(privateOwner.rootCodingRunId) || privateOwner.rootSessionId === session.id || privateOwner.rootCodingRunId === session.codingRunId ||
      privateOwner.objectiveVersion !== session.objectiveVersion || !digest(privateOwner.sourceDigest) || !digest(privateOwner.baselineDigest)))
    throw new Error('Invalid private acceptance ownership')
  for (const name of ['attempts', 'toolReceipts', 'toolAuthorities', 'commands', 'pendingInput', 'progressFingerprints', 'deliveryEvidence', 'revisions', 'permissions', 'compactions', 'children', 'activity', 'acceptance'] as const) {
    if (!Array.isArray(session[name])) throw new Error(`Invalid coding ${name}`)
  }
  if (![session.steps, session.activeMilliseconds, session.writerEpoch].every(natural) || !session.limits || !Object.values(session.limits).every(item => natural(item) && item > 0) || session.limits.batchSteps > 12 || session.limits.maxSteps > 10000 || session.limits.maxActiveMilliseconds > 24 * 60 * 60_000) throw new Error('Invalid coding execution bounds')
  if (session.writer && (!identifier(session.writer.owner) || !natural(session.writer.processId) || session.writer.processId < 1 || session.writer.epoch !== session.writerEpoch || !timestamp(session.writer.expiresAt))) throw new Error('Invalid coding writer')
  for (const records of [session.attempts, session.toolReceipts, session.commands, session.pendingInput, session.revisions, session.permissions]) if (new Set(records.map(item => item.id)).size !== records.length || records.some(item => !identifier(item.id))) throw new Error('Duplicate coding operation identity')
  const knownRevision = (value: unknown) => digest(value) && session.revisions.some((entry) => entry.digest === value)
  if (session.reviewOnResume !== undefined && !knownRevision(session.reviewOnResume)) throw new Error('Invalid review checkpoint')
  if (session.commands.some((entry) => entry.rejectedRevision !== undefined && !knownRevision(entry.rejectedRevision)))
    throw new Error('Invalid rejected coding revision')
  if (session.capacityBlock !== undefined) {
    validateCapacityEvidence(session.capacityBlock)
    if (!session.capacityBlock.blockedBy) throw new Error('Invalid coding capacity block')
  }
  validateRegressionScope(session, previous)
  const earlierAttempts = new Set<string>()
  for (const attempt of session.attempts) {
    if (attempt.acknowledgedBy !== undefined && (attempt.status !== 'unknown' || !identifier(attempt.acknowledgedBy)))
      throw new Error('Invalid model retry authorization')
    if (attempt.capacity !== undefined) {
      validateCapacityEvidence(attempt.capacity)
      if (attempt.capacity.blockedBy) throw new Error('Invalid dispatched coding capacity')
    }
    if (attempt.pendingAdmission !== undefined && (attempt.pendingAdmission !== true || attempt.status !== 'started' ||
        attempt.completedAt !== undefined || attempt.usage !== undefined || attempt.error !== undefined || attempt.retry !== undefined))
      throw new Error('Invalid pending model admission')
    if (attempt.unbilledResponse !== undefined && (attempt.unbilledResponse !== true || attempt.status !== 'completed' || !attempt.error))
      throw new Error('Invalid unbilled response')
    if (attempt.toolOutputTruncated !== undefined &&
        (attempt.toolOutputTruncated !== true || attempt.status !== 'completed' || attempt.unbilledResponse || !attempt.error))
      throw new Error('Invalid coding output cutoff')
    if (attempt.fastTurn !== undefined && (attempt.status !== 'completed' || !['initial', 'repair'].includes(attempt.fastTurn) || !session.mode || session.mode === 'agent'))
      throw new Error('Invalid Fast decision')
    if (!identifier(attempt.operationKey) || !digest(attempt.requestDigest) || !natural(attempt.step) || attempt.step < 1 || !natural(attempt.objectiveVersion) || attempt.objectiveVersion < 1 || attempt.objectiveVersion > session.objectiveVersion || !['started', 'completed', 'not_sent', 'unknown'].includes(attempt.status) || !timestamp(attempt.createdAt) ||
      (attempt.retryOf !== undefined && !earlierAttempts.has(attempt.retryOf)) ||
      (attempt.retry !== undefined && (!['rate_limited', 'overloaded', 'server_error', 'connection_not_sent'].includes(attempt.retry.reason) || !natural(attempt.retry.number) || attempt.retry.number < 1 || !natural(attempt.retry.limit) || attempt.retry.number > attempt.retry.limit ||
        !natural(attempt.retry.delayMs) || !timestamp(attempt.retry.notBefore) || (attempt.retry.retryAfterMs !== undefined && !natural(attempt.retry.retryAfterMs))))) throw new Error('Invalid coding model receipt')
    earlierAttempts.add(attempt.id)
  }
  if ((session.invalidToolBatches !== undefined && (!natural(session.invalidToolBatches) || session.invalidToolBatches < 1)) ||
    (session.progressReads !== undefined && session.progressReads !== true) ||
    (session.progressNudge !== undefined && (!digest(session.progressNudge.fingerprint) || typeof session.progressNudge.delivered !== 'boolean'))) throw new Error('Invalid coding progress state')
  for (const receipt of session.toolReceipts) if (!receipt.name || !digest(receipt.inputDigest) || !['read', 'write', 'command'].includes(receipt.effect) || !['started', 'completed', 'unknown'].includes(receipt.status) || !receipt.input || typeof receipt.input !== 'object' || !natural(receipt.objectiveVersion) || receipt.objectiveVersion > session.objectiveVersion) throw new Error('Invalid coding tool receipt')
  for (const command of session.commands) if (!digest(command.digest)) throw new Error('Invalid coding command receipt')
  for (const input of session.pendingInput) if (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 32000) throw new Error('Invalid pending coding input')
  for (const interval of session.activity) if (typeof interval.unitId !== 'string' || !natural(interval.startedAt) || (interval.endedAt !== undefined && (!natural(interval.endedAt) || interval.endedAt < interval.startedAt))) throw new Error('Invalid coding activity')
  for (const compaction of session.compactions) if (!natural(compaction.through) || compaction.through < 1 || compaction.through > session.transcript.length || !digest(compaction.sourceDigest) || typeof compaction.summary !== 'string' || compaction.summary.length > 16000 || !identifier(compaction.attemptId)) throw new Error('Invalid coding compaction')
  if (session.parent && (!identifier(session.parent.sessionId) || !identifier(session.parent.codingRunId) || !digest(session.parent.baseDigest) || !['read_only', 'isolated_coding'].includes(session.parent.mode) || !Array.isArray(session.parent.paths))) throw new Error('Invalid coding delegation')
  if (session.parent) {
    validateChildScope(session.parent)
    if (
      session.parent.role === 'reviewer'
        ? !digest(session.parent.reviewRevision)
        : session.parent.reviewRevision !== undefined
    )
      throw new Error('Invalid reviewer binding')
  }
  for (const entry of session.children) {
    if (entry.reviewRevision !== undefined && !digest(entry.reviewRevision)) throw new Error('Invalid peer revision')
    if (entry.reviewDecisions !== undefined && !Array.isArray(entry.reviewDecisions))
      throw new Error('Invalid peer decision history')
    for (const decision of entry.reviewDecisions ?? []) {
      if (
        !decision ||
        !entry.reviewRevision ||
        !['accepted', 'overridden', 'returned'].includes(decision.decision) ||
        !decision.actorId ||
        !Number.isFinite(Date.parse(decision.at)) ||
        (decision.decision === 'overridden' && !decision.reason?.trim())
      )
        throw new Error('Invalid peer decision')
    }
  }
  if (session.question && (!identifier(session.question.id) || !identifier(session.question.toolCallId) || typeof session.question.text !== 'string' || !session.question.text.trim() ||
    !Array.isArray(session.question.options) || session.question.options.some(option => typeof option !== 'string') || session.question.objectiveVersion !== session.objectiveVersion)) throw new Error('Invalid coding question')
  if (session.binding?.permissionPolicy) {
    const policy = session.binding.permissionPolicy
    if (policy.version !== 1 || !['ask', 'sandbox_rules', 'unattended'].includes(policy.mode)) throw new Error('Invalid saved coding permission policy')
    parseCodingCommandRules(policy.rules)
  }
  validateComparisonHistory(session, previous)
  validateCodingPlanHistory(session, previous)
  if (previous) {
    if (
      !isDeepStrictEqual(previous.parent, session.parent) ||
      (previous.parent && !isDeepStrictEqual(previous.taskBudget, session.taskBudget))
    )
      throw new Error('Child task authority is immutable')
    for (const [i, entry] of previous.children.entries()) {
      const next = session.children[i]
      if (
        !next ||
        entry.codingRunId !== next.codingRunId ||
        entry.sessionId !== next.sessionId ||
        entry.reviewRevision !== next.reviewRevision ||
        (entry.reviewDecisions &&
          !isDeepStrictEqual(entry.reviewDecisions, next.reviewDecisions?.slice(0, entry.reviewDecisions.length))) ||
        (entry.mergedChangeSetId &&
          (entry.mergedChangeSetId !== next.mergedChangeSetId || entry.state !== next.state)) ||
        (entry.state === 'excluded' && next.state !== 'excluded')
      )
        throw new Error('Child task history cannot be rebound')
    }
    if (!isDeepStrictEqual(previous.binding?.approvedVerification, session.binding?.approvedVerification)) throw new Error('Approved verification is immutable')
    if (!isDeepStrictEqual(previous.privateAcceptanceFor, session.privateAcceptanceFor)) throw new Error('Private acceptance ownership is immutable')
    if (previous.acceptanceWorkers && !isDeepStrictEqual(session.acceptanceWorkers?.slice(0, previous.acceptanceWorkers.length), previous.acceptanceWorkers))
      throw new Error('Private acceptance worker history is append-only')
    if ((previous.operatorDeadlineAt !== undefined || previous.binding?.executionGranted) && previous.operatorDeadlineAt !== session.operatorDeadlineAt) throw new Error('A frozen operator deadline cannot change')
    if (previous.binding?.executionGranted && !isDeepStrictEqual(previous.binding.permissionPolicy, session.binding?.permissionPolicy)) throw new Error('Granted coding permission policy is immutable')
    if (previous.binding?.independentVerificationRequired !== undefined && session.binding?.independentVerificationRequired !== previous.binding.independentVerificationRequired) throw new Error('Independent verification requirement cannot change')
    if (previous.binding?.independentVerificationVersion !== undefined && session.binding?.independentVerificationVersion !== previous.binding.independentVerificationVersion) throw new Error('Independent verification version cannot change')
    if (previous.binding?.testInputPolicyVersion !== undefined && session.binding?.testInputPolicyVersion !== previous.binding.testInputPolicyVersion) throw new Error('Test input policy cannot change')
    for (const key of ['schemaVersion', 'executorVersion', 'mode', 'id', 'localProjectId', 'codingRunId', 'workflowRunId', 'nodeId', 'providerId', 'model', 'createdAt'] as const) {
      if (session[key] !== previous[key]) throw new Error('Coding session identity is immutable')
    }
    if (session.version !== previous.version + 1 || session.objectiveVersion < previous.objectiveVersion || session.updatedAt < previous.updatedAt ||
      (session.objective !== previous.objective && session.objectiveVersion === previous.objectiveVersion) ||
      !isDeepStrictEqual(session.transcript.slice(0, previous.transcript.length), previous.transcript)) throw new Error('Invalid coding checkpoint transition')
    for (const key of ['attempts', 'toolReceipts', 'commands', 'revisions', 'permissions'] as const) if (previous[key].some((record, index) => session[key][index]?.id !== record.id)) throw new Error('Coding receipts are append-only')
    if (previous.commands.some((entry, index) => entry.rejectedRevision !== session.commands[index]?.rejectedRevision))
      throw new Error('A rejected coding revision is immutable')
    // A live model attempt acquires its decision phase once, when its reply is accepted.
    // A later restart or usage update must not give back a consumed Fast turn.
    if (previous.attempts.some((attempt, index) => attempt.acknowledgedBy !== undefined && attempt.acknowledgedBy !== session.attempts[index]?.acknowledgedBy))
      throw new Error('Model retry authorization is immutable')
    if (previous.attempts.some((attempt, index) => !isDeepStrictEqual(attempt.capacity, session.attempts[index]?.capacity)))
      throw new Error('Coding request capacity changed')
    // No restored, running or billed attempt can move back behind the transport checkpoint.
    if (previous.attempts.some((attempt, index) => !attempt.pendingAdmission && session.attempts[index]?.pendingAdmission))
      throw new Error('Model admission cannot be reverted')
    if (previous.attempts.some((attempt, index) => attempt.pendingAdmission && !['started', 'not_sent'].includes(session.attempts[index]!.status)))
      throw new Error('Model response before admission')
    if (previous.attempts.some((attempt, index) => attempt.status !== 'started' && attempt.unbilledResponse !== session.attempts[index]?.unbilledResponse))
      throw new Error('Model billing evidence is immutable')
    if (previous.attempts.some((attempt, index) => attempt.status !== 'started' && attempt.toolOutputTruncated !== session.attempts[index]?.toolOutputTruncated))
      throw new Error('Cannot change a recorded coding output cutoff')
    if (previous.attempts.some((attempt, index) => attempt.status !== 'started' && attempt.fastTurn !== session.attempts[index]?.fastTurn))
      throw new Error('Fast decision is immutable')
    if (['completed', 'cancelled', 'failed'].includes(previous.status)) {
      // A late bill/receipt is still a fact, but cannot revive execution or alter its transcript.
      const execution = (record: NativeCodingSession) => {
        const { version: _version, updatedAt: _updated, attempts: _attempts, commands: _commands, toolReceipts: _receipts, toolAuthorities: _audit, activeMilliseconds: _active, activity: _activity, writer: _writer, ...rest } = record
        return rest
      }
      if (!isDeepStrictEqual(execution(session), execution(previous))) throw new Error('Terminal coding session cannot resume')
    }
  }
  return session
}
