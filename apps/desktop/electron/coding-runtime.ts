import type { NativeCodingSession } from './native-coding-session'
import { NATIVE_CODING_EXECUTOR_UNAVAILABLE, resolveCodingApproval } from '@ai-devflow/shared'
import { recordBriefOverflow } from './brief-recovery.js'
import { snapshotCodingTree } from './coding-candidate-workspace.js'
import { resolveCodingRetryContext } from './coding-retry-context.js'
import type { CodingRetryContext } from './build-test-contract.js'
import { createCodingChangeControl } from './coding-change-control.js'
import type { LocalStore } from './local-store.js'
import { assertPermissionExpected, type PermissionExpected } from './build-test-contract.js'
import { CodingQuestionError } from './coding-question-error.js'
import { validateCodingQuestionReply, type CodingQuestionRequest, type CodingQuestionReply, type CodingQuestionReceipt } from '@ai-devflow/shared'
import type { CodingExecutorQuestionResult, CodingExecutorWaitingPermissionResult } from './coding-executor.js'
import { codingSessionGrantsForStore, type CodingGrantContext } from './coding-session-grants.js'
import { codingCommandInputsDigest, CommandInputsUnavailableError } from './coding-command-inputs.js'
import { createHash, randomUUID } from 'node:crypto'
import {
  CODING_EXECUTOR_CONTRACT_VERSION,
  codingSessionPermissionRule,
  type CodingSessionGrant,
  DEFAULT_OPENCODE_ATTEMPT_LIMIT,
  countOpenCodeAttempts,
  buildKnowledgeGovernanceChecks,
  buildKnowledgeReferences,
  buildCodingBrief,
  codingBriefWorkspace,
  describeKnowledgeContextManifest,
  canRunCodingAgentOnNode,
  createTestEvidenceArtifact,
  createTestEvidenceEvent,
  estimateCodingRuntimeCost,
  hasSupportedCodingDiffSanitization,
  redactCodingAgentEventForStorage,
  redactLocalAbsolutePaths,
  redactSensitiveText,
  redactTestEvidenceForStorage,
  redactSecrets,
  parseCodingExecutorTerminalResult,
  parseCodingExecutorRequest,
  parseCodingExecutorTurn,
  selectCodingExecutor,
  type AgentEvent,
  type Artifact,
  type BudgetGuardDecision,
  type CodingBriefKnowledge,
  type CodingRuntimeCostSummary,
  type CodingRuntimeCostEstimate,
  type CodingAgentEvent,
  type CodingAgentRun,
  type CodingPermissionDecision,
  type CodingPermissionRequest,
  type DependencyBootstrapEvidence,
  type CodingDiffArtifact,
  type CodingExecutorCapability,
  type CodingExecutorTerminalResult,
  type GateDecision,
  type KnowledgeChunk,
  type KnowledgeDocument,
  type LocalExecutionState,
  type LocalProject,
  type ManagedCodingWorkspace,
  type ProjectInstructionsSnapshot,
  type RemediationPlan,
  type RetrievedKnowledgeContext,
  type RetrievedKnowledgeManifest,
  type RetryAttempt,
  type TestEvidence,
  type TestEvidenceStatus,
  type WorkflowNode,
  type WorkflowRun,
  type CodingHarnessCommand,
  type CodingHarnessSnapshot,
  splitRecallIntents,
} from '@ai-devflow/shared'
import {
  captureWorktreeDiff,
  createManagedCodingWorkspace,
  deleteManagedCodingWorkspace,
  findActiveCodingRun,
} from './coding-runner.js'
import type {
  CodingEngineAdapter,
  CodingEngineStartInput,
  CodingProviderCallTrace,
  CodingPermissionPolicyReporter,
} from './coding-engine.js'
import {
  createCodingExecutorCompatibilityAdapter,
  type CodingExecutor,
  type CodingExecutorCompletedResult,
  type CodingExecutorHarnessResult,
} from './coding-executor.js'
import {
  CodingEngineContinuationCleanupError,
  CodingEngineStartupCleanupError,
  CodingEnginePermissionRevalidationError,
  CodingEnginePermissionDiscoveryError,
  CodingEngineTaskLimitError,
} from './coding-engine-lifecycle.js'
import { providerCallTraceMessage } from './provider-call-trace-message.js'
import { OpencodeHttpRequestError, OpencodeMessageResponseError } from './opencode-http-adapter.js'
import { CODING_BRIEF_MAX_BYTES, estimateNativeCodingWorstCaseCost } from './coding-runtime-configuration.js'
import { experienceIntent } from './harness/experience-catalog'
import { assertCodingContextCurrent, buildCodingMemoryQuery, buildWithCodingMemory, codingPromptDigest, recallCodingMemory, type CodingMemoryStore } from './coding-context.js'
import { evaluateCurrentWorkflowEvidence, type WorkflowEvidenceEvaluation } from './workflow-evaluation.js'
import type {
  CodingAgentMutation,
  CodingAgentMutationResult,
  ReserveCodingAgentRunResult,
  ReserveCodingAgentRunOptions,
} from './local-store.js'
import { withSourceTreeDigest } from './source-tree-digest.js'

const defaultKnowledgeDocuments: KnowledgeDocument[] = []

function safeCodingFailureSummary(error: unknown, fallback: string): string {
  if (error instanceof CodingEngineTaskLimitError) {
    const reason = error.reason === 'tool_turn_limit' ? '工具调用次数已达上限（包含被拒绝的尝试）'
      : error.reason === 'model_call_limit' ? '模型调用次数已达上限' : '子任务次数已达上限'
    return `OpenCode ${reason}；编码已停止，工作区保留。`
  }
  if (error instanceof CodingEnginePermissionDiscoveryError) {
    return `OpenCode 执行失败（${error.code}）。`
  }
  if (error instanceof OpencodeMessageResponseError || error instanceof OpencodeHttpRequestError) {
    return `OpenCode 执行失败（${error.code}${error.statusCode === undefined ? '' : `，HTTP ${error.statusCode}`}）。`
  }
  return fallback
}
const defaultKnowledgeChunks: KnowledgeChunk[] = []
const baseCodingExecutorCapabilities: CodingExecutorCapability[] = [
  'cancellation',
  'structured_diff',
  'workspace_edit',
  'workspace_read',
]
const pendingBootstrapPermissions = new Map<
  string,
  (decision: Exclude<CodingPermissionDecision['decision'], 'superseded'>) => void
>()

function requiredCapabilitiesForExecutor(executor: CodingExecutor): CodingExecutorCapability[] {
  return executor.descriptor.kind === 'opencode'
    ? [
        'cancellation',
        'permission_relay',
        'structured_diff',
        'workspace_edit',
        'workspace_read',
      ]
    : baseCodingExecutorCapabilities
}

function preserveCodingRunContext(run: CodingAgentRun, previous: CodingAgentRun): CodingAgentRun {
  // Budget authority belongs to Main's reservation, not an executor response.
  const { budgetDecision: _executorBudgetDecision, contextReceipt: _executorContextReceipt, ...executorRun } = run
  return {
    ...executorRun,
    prompt: previous.prompt,
    ...(previous.questionReceipts ? { questionReceipts: previous.questionReceipts } : {}),
    ...(previous.contextReceipt ? { contextReceipt: previous.contextReceipt } : {}),
    ...(previous.budgetDecision ? { budgetDecision: previous.budgetDecision } : {}),
    ...(previous.configVersion === undefined ? {} : { configVersion: previous.configVersion }),
    ...(previous.workflowRunVersion === undefined ? {} : { workflowRunVersion: previous.workflowRunVersion }),
    ...(previous.additionalAttemptAuthorization ? { additionalAttemptAuthorization: previous.additionalAttemptAuthorization } : {}),
    ...(previous.retryOf ? { retryOf: previous.retryOf } : {}),
  }
}

export type CodingRuntimeStore = CodingMemoryStore & Partial<Pick<LocalStore, 'getCodingChangeSet' | 'listCodingChangeSets' | 'saveCodingChangeReview' | 'listCodingChangeReviews'>> & {
  getNativeCodingSession?(id: string): Promise<import('./native-coding-session').NativeCodingSession | undefined>
  listProjects(): Promise<LocalProject[]>
  getPolicySnapshot?(projectId: string): Promise<{ version: number } | null>
  listRuns(): Promise<WorkflowRun[]>
  listArtifacts(runId?: string): Promise<Artifact[]>
  listEvents(runId?: string): Promise<AgentEvent[]>
  listTestEvidence(runId?: string): Promise<TestEvidence[]>
  saveArtifact(artifact: Artifact): Promise<void>
  saveEvent(event: AgentEvent): Promise<void>
  saveTestEvidence(evidence: TestEvidence): Promise<void>
  listCodingAgentRuns(runId?: string): Promise<CodingAgentRun[]>
  saveCodingAgentRun(run: CodingAgentRun): Promise<void>
  reserveCodingAgentRun(run: CodingAgentRun, options?: ReserveCodingAgentRunOptions): Promise<ReserveCodingAgentRunResult>
  commitCodingAgentMutation(
    mutation: CodingAgentMutation,
  ): Promise<CodingAgentMutationResult>
  saveCodingAgentEvent(event: CodingAgentEvent): Promise<void>
  listCodingAgentEvents(codingRunId?: string): Promise<CodingAgentEvent[]>
  saveCodingPermissionRequest(request: CodingPermissionRequest): Promise<void>
  listCodingPermissionRequests(codingRunId?: string): Promise<CodingPermissionRequest[]>
  saveCodingPermissionDecision(decision: CodingPermissionDecision): Promise<void>
  listCodingPermissionDecisions?(
    codingRunId?: string,
  ): Promise<CodingPermissionDecision[]>
  saveManagedCodingWorkspace(workspace: ManagedCodingWorkspace): Promise<void>
  listManagedCodingWorkspaces(projectId?: string): Promise<ManagedCodingWorkspace[]>
  saveDependencyBootstrapEvidence(evidence: DependencyBootstrapEvidence): Promise<void>
  listDependencyBootstrapEvidence(codingRunId?: string): Promise<DependencyBootstrapEvidence[]>
  saveCodingDiffArtifact(artifact: CodingDiffArtifact): Promise<void>
  saveRetryAttempt(attempt: RetryAttempt): Promise<RetryAttempt>
  listRetryAttempts(runId?: string): Promise<RetryAttempt[]>
  loadState(): Promise<LocalExecutionState>
}

export type CodingRuntimePublisher = {
  publishChangeHistory?(runId: string): void
  publishRunStatus(run: CodingAgentRun): void
  publishEvent(event: CodingAgentEvent): void
  publishPermission(request: CodingPermissionRequest): void
}

export type CodingRuntimeTestCommandResult = {
  execution?: NonNullable<TestEvidence['execution']>
  status: TestEvidenceStatus
  exitCode: number | null
  durationMs: number
  stdout: string
  stderr: string
  redacted: boolean
  summary: string
}

export type CodingRuntimeTestCommandRunner = (input: {
  baseCommitSha?: string
  command: string
  cwd: string
  timeoutMs: number
}) => Promise<CodingRuntimeTestCommandResult>

export type CodingRuntimePermissionTimeoutScheduler = (
  request: CodingPermissionRequest,
  expire: () => Promise<void>,
) => void

export type CodingRuntimeRunTimeoutScheduler = (
  codingRun: CodingAgentRun,
  expire: () => Promise<void>,
) => void

export type CodingRuntimeBudgetGuard = (input: {
  codingRunId: string
  engine: CodingAgentRun['engine']
  providerId: string
  model: string
  project: LocalProject
  run: WorkflowRun
  node: WorkflowNode
  requestedBy: string
  estimatedCost: CodingRuntimeCostEstimate
  approvalId?: string
  metered: boolean
}) => Promise<BudgetGuardDecision>

export type CodingRuntimeCompleteWorkflowBuild = (input: {
  runId: string
  nodeId: string
  codingRunId: string
  diffId: string
  now: string
}) => Promise<void>

const FAKE_CODING_MARKER_TEST_COMMAND =
  'node -e "require(\'node:fs\').accessSync(\'devflow-fake-change.txt\'); console.log(\'Fake coding marker verified\')"'

export type CodingRuntimeDependencyBootstrapRunner = (input: {
  codingRun: CodingAgentRun
  project: LocalProject
  workspace: ManagedCodingWorkspace
  previousDependencyHash?: string | undefined
  approvedNonFrozenInstall?: {
    command: string
    dependencyHash: string
  } | undefined
  timestamp: string
}) => Promise<DependencyBootstrapEvidence>

export type RunCodingAgentRuntimeInput = {
  context?: CodingRetryContext
  runId: string
  nodeId: string
  projectId: string
  requestedBy: string
  providerId?: string
  userInstruction: string
  runtimeBudgetApprovalId?: string
  additionalAttemptAfterCount?: number
  remediationPlan?: RemediationPlan
  retryAttempt?: RetryAttempt
}

export type RunCodingAgentRuntimeResult = {
  codingRun: CodingAgentRun
  state: LocalExecutionState
}

export type ReplyCodingPermissionRuntimeInput = {
  expected?: PermissionExpected
  requestId: string
  codingRunId: string
  decidedBy: string
  decision: Exclude<CodingPermissionDecision['decision'], 'superseded'>
  comment: string
  scope?: 'once' | 'session'
}

export type CancelCodingAgentRunRuntimeInput = {
  codingRunId: string
}

export type StartRetryAttemptRuntimeInput = {
  runId: string
  nodeId: string
  projectId: string
  requestedBy: string
  providerId?: string
  remediationPlan: RemediationPlan
  candidateIds: string[]
  userInstruction: string
}

export type StartRetryAttemptRuntimeResult = RunCodingAgentRuntimeResult & {
  retryAttempt: RetryAttempt
}

export type OpenManagedWorktreeRuntimeInput = {
  workspaceId: string
}

export type DeleteManagedWorktreeRuntimeInput = OpenManagedWorktreeRuntimeInput

export type CodingRuntimeDeps = {
  autoChangeReview?: boolean
  store: CodingRuntimeStore
  projectId?: string
  sessionAuthority?: (projectId: string) => Promise<{ actorId: string; key: string }>
  engine?: CodingEngineAdapter
  executor?: CodingExecutor
  /** Version resolved together with the trusted project executor; never renderer supplied. */
  executorConfigVersion?: number
  publisher?: CodingRuntimePublisher
  runTestCommand?: CodingRuntimeTestCommandRunner
  runDependencyBootstrap?: CodingRuntimeDependencyBootstrapRunner
  schedulePermissionTimeout?: CodingRuntimePermissionTimeoutScheduler
  scheduleRunTimeout?: CodingRuntimeRunTimeoutScheduler
  budgetGuard?: CodingRuntimeBudgetGuard
  completeWorkflowBuild?: CodingRuntimeCompleteWorkflowBuild
  testTimeoutMs?: number
  maxOpaqueOpenCodeRunsPerWorkflowNode?: number
  worktreeRoot?: string
  idGenerator?: (prefix?: string) => string
  now?: () => string
  knowledgeDocuments?: KnowledgeDocument[]
  knowledgeChunks?: KnowledgeChunk[]
  /** Knowledge directory and root AGENTS.md/CLAUDE.md of the same snapshot (ADR 0025). */
  knowledgeRoot?: string | null
  projectInstructions?: ProjectInstructionsSnapshot | null
  prepareRetrievedKnowledge?: (input: {
    projectId: string; userId: string; stage: WorkflowNode['stage']; query: string; signal?: AbortSignal
  }) => Promise<RetrievedKnowledgeContext | undefined>
  assertRetrievedKnowledgeCurrent?: (manifest: RetrievedKnowledgeManifest) => Promise<void>
  createWorkspace?: typeof createManagedCodingWorkspace
  deleteWorkspace?: typeof deleteManagedCodingWorkspace
  cleanupWorkspace?: (input: {
    workspaceId: string
    projectId?: string
  }) => Promise<ManagedCodingWorkspace>
  captureWorkspaceDiff?: typeof captureWorktreeDiff
}

export type ReplyCodingQuestionRuntimeInput = {
  codingRunId: string; requestId: string; revision: string; answeredBy: string; reply: CodingQuestionReply
}
const questionTimeouts = new WeakMap<CodingRuntimeStore, Map<string, ReturnType<typeof setTimeout>>>()

export type CodingRuntime = Pick<ReturnType<typeof createCodingChangeControl>, 'reviseCodingChangeSet' | 'cancelCodingRevision' | 'startCodingChangeReview' | 'cancelCodingChangeReview'> & {
  compactCodingSession(session: NativeCodingSession): Promise<import('@ai-devflow/shared').CompactionProvenanceReceipt>
  codingHarnessCommand(command: CodingHarnessCommand): Promise<CodingHarnessSnapshot>
  ensureCodingEngine(input: { projectId: string }): Promise<{
    projectId: string
    engine: CodingAgentRun['engine']
    status: 'ready'
  }>
  listCodingAgentRuns(input?: { runId?: string }): Promise<CodingAgentRun[]>
  runCodingAgent(input: RunCodingAgentRuntimeInput): Promise<RunCodingAgentRuntimeResult>
  startRetryAttempt(input: StartRetryAttemptRuntimeInput): Promise<StartRetryAttemptRuntimeResult>
  cancelCodingAgentRun(input: CancelCodingAgentRunRuntimeInput): Promise<CodingAgentRun>
  replyCodingQuestion(input: ReplyCodingQuestionRuntimeInput): Promise<CodingQuestionReceipt>
  replyCodingPermission(input: ReplyCodingPermissionRuntimeInput): Promise<CodingPermissionRequest>
  renewCodingPermission(input: Pick<ReplyCodingPermissionRuntimeInput, 'requestId' | 'codingRunId' | 'decidedBy'>): Promise<CodingPermissionRequest>
  sessionPermissions(input: { codingRunId: string; revokeId?: string }): Promise<CodingSessionGrant[]>
  recoverCodingAgentRuns(include?: (run: CodingAgentRun) => boolean): Promise<CodingAgentRun[]>
  subscribeCodingRun(input: { codingRunId: string }): Promise<LocalExecutionState>
  findManagedWorktree(input: OpenManagedWorktreeRuntimeInput): Promise<ManagedCodingWorkspace>
  deleteManagedWorktree(input: DeleteManagedWorktreeRuntimeInput): Promise<ManagedCodingWorkspace>
}

/** Who delivers project instructions for an executor and whether it can open files (K3). */
export function codingBriefKnowledgeDelivery(
  executor: Pick<CodingExecutor, 'engine' | 'descriptor'>,
): Pick<CodingBriefKnowledge, 'instructions' | 'canReadFiles'> {
  if (executor.engine === 'fake') return { instructions: 'none', canReadFiles: false }
  return { instructions: executor.descriptor.kind === 'opencode' ? 'executor' : 'devflow', canReadFiles: true }
}

export function createCodingRuntime(deps: CodingRuntimeDeps): CodingRuntime {
  const selectedExecutor =
    deps.executor ??
    (deps.engine ? createCodingExecutorCompatibilityAdapter(deps.engine) : undefined)
  if (!selectedExecutor) {
    throw new Error('Coding Runtime requires one Coding Executor.')
  }
  const executor: CodingExecutor = selectedExecutor
  const idGenerator = deps.idGenerator ?? ((prefix = 'id') => `${prefix}-${randomUUID()}`)
  const sessionGrants = codingSessionGrantsForStore(deps.store)
  const now = deps.now ?? (() => new Date().toISOString())
  const knowledgeDocuments = deps.knowledgeDocuments ?? defaultKnowledgeDocuments
  const knowledgeChunks = deps.knowledgeChunks ?? defaultKnowledgeChunks
  const createWorkspace = deps.createWorkspace ?? createManagedCodingWorkspace
  const deleteWorkspace = deps.deleteWorkspace ?? deleteManagedCodingWorkspace
  const maxOpaqueOpenCodeRunsPerWorkflowNode =
    Number.isSafeInteger(deps.maxOpaqueOpenCodeRunsPerWorkflowNode) &&
    Number(deps.maxOpaqueOpenCodeRunsPerWorkflowNode) > 0
      ? Number(deps.maxOpaqueOpenCodeRunsPerWorkflowNode)
      : DEFAULT_OPENCODE_ATTEMPT_LIMIT
  const activeCodingStatuses = new Set<CodingAgentRun['status']>([
    'queued',
    'preparing',
    'waiting_permission',
    'waiting_input',
    'bootstrapping',
    'running',
    'applying',
    'testing',
  ])
  async function findProject(projectId: string): Promise<LocalProject> {
    const project = (await deps.store.listProjects()).find((candidate) => candidate.id === projectId)
    if (!project) {
      throw new Error(`Local project not found: ${projectId}`)
    }
    return project
  }

  async function findRun(runId: string): Promise<WorkflowRun> {
    const run = (await deps.store.listRuns()).find((candidate) => candidate.id === runId)
    if (!run) {
      throw new Error(`Run not found: ${runId}`)
    }
    return run
  }

  function validateCodingWorkflowContext(
    run: WorkflowRun,
    input: { nodeId: string; projectId: string },
  ): WorkflowNode {
    if (run.projectId !== input.projectId) {
      throw new Error(
        `Coding workflow project mismatch: run ${run.id} belongs to ${run.projectId}, not ${input.projectId}`,
      )
    }
    if (run.status === 'completed' || run.status === 'cancelled') {
      throw new Error('Coding Agent cannot run on a terminal workflow run')
    }

    const node = run.nodes.find((candidate) => candidate.id === input.nodeId)
    if (!node) {
      throw new Error(`Run node not found: ${input.nodeId}`)
    }
    if (run.currentNodeId !== node.id) {
      throw new Error('Coding Agent can only run on the current workflow node')
    }
    if (!canRunCodingAgentOnNode(node)) {
      throw new Error('Coding Agent can only run from a build task node')
    }
    if (node.status !== 'running' && node.status !== 'failed') {
      throw new Error('Coding Agent build node must be running or failed')
    }

    const expectedRunStatus = node.status === 'failed' ? 'failed' : 'building'
    if (run.status !== expectedRunStatus) {
      throw new Error(
        `Coding workflow invariant violation: run status ${run.status} does not match ${node.status} build node ${node.id}`,
      )
    }
    return node
  }

  async function findCodingRun(codingRunId: string): Promise<CodingAgentRun> {
    const codingRun = (await deps.store.listCodingAgentRuns()).find((candidate) => candidate.id === codingRunId)
    if (!codingRun) {
      throw new Error(`Coding Agent run not found: ${codingRunId}`)
    }
    return codingRun
  }

  async function sessionContext(codingRun: CodingAgentRun): Promise<CodingGrantContext> {
    if (!deps.sessionAuthority || !codingRun.managedWorkspaceId) throw new Error('Current session authority is unavailable.')
    const authority = await deps.sessionAuthority(codingRun.projectId)
    const workspace = await findWorkspace(codingRun.managedWorkspaceId, codingRun.projectId)
    const project = await findProject(codingRun.projectId)
    return {
      actorId: authority.actorId,
      active: activeCodingStatuses.has(codingRun.status) && !workspace.deletedAt && workspace.cleanupStatus !== 'cleanup_failed',
      key: createHash('sha256').update(JSON.stringify([
        authority.key, codingRun.id, codingRun.runId, codingRun.nodeId, codingRun.projectId,
        codingRun.engine, codingRun.configVersion, codingRun.workflowRunVersion,
        workspace.id, workspace.worktreePath, project,
      ])).digest('hex'),
    }
  }

  /** Throws CommandInputsUnavailableError when a package-manager command's inputs cannot be checked. */
  async function grantInputsDigest(codingRun: CodingAgentRun, rule: CodingSessionGrant['rule'] | undefined): Promise<string | undefined> {
    if (rule?.kind !== 'command' || !codingRun.managedWorkspaceId) return undefined
    const workspace = await findWorkspace(codingRun.managedWorkspaceId, codingRun.projectId)
    return codingCommandInputsDigest(workspace.worktreePath, rule.command)
  }

  async function auditSessionGrant(codingRun: CodingAgentRun, grant: CodingSessionGrant, action: string) {
    await saveEvents([{
      id: idGenerator('coding-event'), codingRunId: codingRun.id, runId: codingRun.runId, nodeId: codingRun.nodeId,
      sequence: await nextSequence(codingRun.id), kind: 'permission', timestamp: now(),
      message: `Session permission ${action}.`, metadata: { origin: 'session_permission', action, grant }, redacted: true,
    }])
  }

  async function listSessionPermissions(input: { codingRunId: string; revokeId?: string }): Promise<CodingSessionGrant[]> {
    const codingRun = await findCodingRun(input.codingRunId)
    // Preparing a run does not create a workspace-scoped grant. The renderer
    // can already be observing that run while workspace creation is pending.
    if (!codingRun.managedWorkspaceId && !input.revokeId) return []
    const context = await sessionContext(codingRun)
    for (const grant of sessionGrants.list(codingRun.id)) {
      if (grant.revokedAt) continue
      const expired = !context.active || grant.scopeKey !== context.key || grant.actorId !== context.actorId || Date.parse(grant.expiresAt) <= Date.parse(now())
      const inputsChanged = !expired && grant.inputsDigest !== undefined &&
        await grantInputsDigest(codingRun, grant.rule).then((digest) => digest !== grant.inputsDigest, () => true)
      if (expired || inputsChanged || input.revokeId === grant.id) {
        if (input.revokeId === grant.id && grant.actorId !== context.actorId) throw new Error('Session permission belongs to another identity.')
        // Audit first: a persistence failure cannot create an unrecorded grant or revocation.
        await auditSessionGrant(codingRun, grant, expired ? 'expired' : inputsChanged ? 'invalidated' : 'revoked')
        sessionGrants.revoke(grant.id, grant.actorId, now())
      }
    }
    return sessionGrants.list(codingRun.id).filter((grant) => !grant.revokedAt && grant.actorId === context.actorId)
  }

  async function useSessionPermission(request: CodingPermissionRequest) {
    if (!deps.sessionAuthority || !codingSessionPermissionRule(request)) return
    const codingRun = await findCodingRun(request.codingRunId)
    await listSessionPermissions({ codingRunId: codingRun.id })
    const context = await sessionContext(codingRun)
    let inputsDigest: string | undefined
    try { inputsDigest = await grantInputsDigest(codingRun, codingSessionPermissionRule(request)) } catch { return }
    const grant = sessionGrants.match(request, context, now(), inputsDigest)
    if (!grant) return
    await replyCodingPermission({ requestId: request.id, codingRunId: request.codingRunId,
      decidedBy: context.actorId, decision: 'approved', comment: `Matched session permission ${grant.id}.`,
    }, undefined, grant.id)
  }

  async function findPermissionRequest(input: Pick<ReplyCodingPermissionRuntimeInput, 'requestId' | 'codingRunId'>): Promise<CodingPermissionRequest> {
    const request = (await deps.store.listCodingPermissionRequests(input.codingRunId)).find(
      (candidate) => candidate.id === input.requestId,
    )
    if (!request) {
      throw new Error(`Coding permission request not found: ${input.requestId}`)
    }
    return request
  }

  async function findWorkspace(workspaceId: string, projectId?: string): Promise<ManagedCodingWorkspace> {
    const workspace = (await deps.store.listManagedCodingWorkspaces(projectId)).find(
      (candidate) => candidate.id === workspaceId,
    )
    if (!workspace) {
      throw new Error(`Managed worktree not found: ${workspaceId}`)
    }
    return workspace
  }

  function runBestEffortNotification(callback: () => void): void {
    try {
      callback()
    } catch {
      // Durable Coding Agent state must not be rolled back or misclassified by UI/timer notifications.
    }
  }

  async function saveEvents(events: CodingAgentEvent[]) {
    for (const event of events) {
      const safeEvent = redactCodingAgentEventForStorage(event)
      await deps.store.saveCodingAgentEvent(safeEvent)
      runBestEffortNotification(() => deps.publisher?.publishEvent(safeEvent))
    }
  }

  async function saveCodingRun(run: CodingAgentRun) {
    await deps.store.saveCodingAgentRun(run)
    runBestEffortNotification(() => deps.publisher?.publishRunStatus(run))
  }

  async function recordCodingEvaluation(codingRun: CodingAgentRun): Promise<WorkflowEvidenceEvaluation | null> {
    if (codingRun.engine === 'fake') return null
    const workflow = await findRun(codingRun.runId)
    const evaluation = await evaluateCurrentWorkflowEvidence({
      getRun: findRun,
      listProjects: () => deps.store.listProjects(),
      listArtifacts: (runId) => deps.store.listArtifacts(runId),
      listCodingAgentRuns: (runId) => deps.store.listCodingAgentRuns(runId),
      listCodingDiffArtifacts: async (runId) => (await deps.store.loadState()).codingDiffArtifacts
        .filter((diff) => runId === undefined || diff.runId === runId),
      listTestEvidence: (runId) => deps.store.listTestEvidence(runId),
    }, {
      runId: workflow.id, nodeId: codingRun.nodeId,
      localProjectId: codingRun.projectId, runVersion: workflow.version, codingRunId: codingRun.id,
    })
    await saveEvents([{
      id: idGenerator('coding-event'), codingRunId: codingRun.id,
      runId: codingRun.runId, nodeId: codingRun.nodeId,
      sequence: await nextSequence(codingRun.id), kind: 'status', timestamp: now(),
      message: evaluation.passed
        ? 'Current Coding Diff and executed Test Evidence checks passed; business acceptance remains separate.'
        : `Current task evidence checks failed: ${evaluation.failures.join(', ')}`,
      metadata: { workflowEvaluation: evaluation }, redacted: true,
    }])
    return evaluation
  }

  function permissionPolicyReporter(codingRun: CodingAgentRun): CodingPermissionPolicyReporter {
    return async (decision) => {
      await saveEvents([{
        id: idGenerator('coding-event'), codingRunId: codingRun.id,
        runId: codingRun.runId, nodeId: codingRun.nodeId,
        sequence: await nextSequence(codingRun.id), kind: 'permission',
        message: decision.decision === 'approved'
          ? decision.permission === 'task' ? 'DevFlow 已核对子任务归属，允许在当前运行内执行一个有界子任务。' : 'DevFlow automatically allowed a bounded read-only command.'
          : 'DevFlow rejected an unsupported tool request and returned corrective feedback.',
        timestamp: decision.timestamp, metadata: { ...decision, origin: 'permission_policy' }, redacted: true,
      }])
    }
  }

  async function commitCodingAgentMutation(
    mutation: CodingAgentMutation,
  ): Promise<CodingAgentMutationResult> {
    if (mutation.run?.question && !activeCodingStatuses.has(mutation.run.status) && ['pending', 'sending'].includes(mutation.run.question.status)) {
      mutation = { ...mutation, run: { ...mutation.run, question: { ...mutation.run.question,
        status: mutation.run.status === 'timed_out' ? 'expired' : mutation.run.question.status === 'sending' ? 'delivery_unknown' : 'invalidated', settledAt: now() } } }
    }
    if (mutation.run?.revisionInFlight && !activeCodingStatuses.has(mutation.run.status)) {
      const { revisionInFlight: _, ...terminal } = mutation.run
      mutation = { ...mutation, run: terminal }
    }
    const safeEvents = mutation.events?.map((event) => redactCodingAgentEventForStorage(event))
    const result = await deps.store.commitCodingAgentMutation({
      ...mutation,
      ...(safeEvents ? { events: safeEvents } : {}),
    })
    if (!result.committed) {
      return result
    }
    if (mutation.run) {
      runBestEffortNotification(() => deps.publisher?.publishRunStatus(result.run))
      const timers = questionTimeouts.get(deps.store) ?? new Map<string, ReturnType<typeof setTimeout>>()
      questionTimeouts.set(deps.store, timers)
      const previous = timers.get(result.run.id)
      if (previous) clearTimeout(previous)
      timers.delete(result.run.id)
      if (result.run.status === 'waiting_input' && result.run.question?.status === 'pending') {
        const question = result.run.question
        const timer = setTimeout(() => { timers.delete(result.run.id); void expireQuestion(result.run.id, question.id).catch(() => undefined) },
          Math.min(2_147_483_647, Math.max(0, Date.parse(question.expiresAt) - Date.parse(now()))))
        timer.unref?.()
        timers.set(result.run.id, timer)
      }
    }
    for (const event of safeEvents ?? []) {
      runBestEffortNotification(() => deps.publisher?.publishEvent(event))
    }
    for (const request of mutation.permissionRequests ?? []) {
      publishPermissionRequest(request)
    }
    runBestEffortNotification(() => deps.publisher?.publishChangeHistory?.(result.run.runId))
    return result
  }

  function publishPermissionRequest(request: CodingPermissionRequest) {
    runBestEffortNotification(() => deps.publisher?.publishPermission(request))
    if (request.status === 'pending') {
      // Run after the producing turn commits; the reply performs a fresh CAS and policy check.
      setTimeout(() => { void useSessionPermission(request).catch(() => undefined) }, 0).unref?.()
      runBestEffortNotification(() => {
        deps.schedulePermissionTimeout?.(request, async () => {
          const latest = (await deps.store.listCodingPermissionRequests(request.codingRunId)).find(
            (candidate) => candidate.id === request.id,
          )
          if (!latest || latest.status !== 'pending') {
            return
          }
          await replyCodingPermission({
            requestId: request.id,
            codingRunId: request.codingRunId,
            decidedBy: 'devflow-timeout',
            decision: 'expired',
            comment: 'Permission request expired.',
          })
        })
      })
    }
  }

  async function savePermissionRequest(request: CodingPermissionRequest) {
    await deps.store.saveCodingPermissionRequest(request)
    publishPermissionRequest(request)
  }

  async function nextSequence(codingRunId: string): Promise<number> {
    return (await deps.store.listCodingAgentEvents(codingRunId)).length + 1
  }

  async function persistProviderCallTrace(
    codingRun: Pick<CodingAgentRun, 'id' | 'runId' | 'nodeId'>,
    trace: CodingProviderCallTrace,
  ): Promise<void> {
    if (trace.codingRunId !== codingRun.id) {
      throw new Error('Provider call Trace belongs to another Coding Agent run.')
    }
    const timestamp = trace.status === 'started' ? trace.startedAt : trace.completedAt
    if (!timestamp) {
      throw new Error('Terminal Provider call Trace is missing its completion timestamp.')
    }
    await saveEvents([{
      id: idGenerator('coding-event'),
      codingRunId: codingRun.id,
      runId: codingRun.runId,
      nodeId: codingRun.nodeId,
      sequence: await nextSequence(codingRun.id),
      kind: trace.status === 'started'
        ? 'tool_call'
        : trace.status === 'succeeded'
          ? 'tool_result'
          : 'error',
      message: providerCallTraceMessage(trace),
      timestamp,
      metadata: { providerCall: trace },
      redacted: true,
    }])
    if (trace.usage) {
      const settled = await findCodingRun(codingRun.id)
      runBestEffortNotification(() => deps.publisher?.publishRunStatus(settled))
    }
  }

  async function latestProviderFailureSummary(
    codingRunId: string,
    fallback: string,
  ): Promise<string> {
    const events = await deps.store.listCodingAgentEvents(codingRunId)
    for (let index = events.length - 1; index >= 0; index -= 1) {
      const event = events[index]
      const providerCall = event?.metadata?.providerCall
      if (
        event?.kind === 'error' &&
        typeof providerCall === 'object' &&
        providerCall !== null &&
        !Array.isArray(providerCall) &&
        (providerCall as Record<string, unknown>).status === 'failed'
      ) {
        return event.message
      }
    }
    return fallback
  }

  async function settleInterruptedProviderCalls(
    codingRun: Pick<CodingAgentRun, 'id' | 'runId' | 'nodeId'>,
    timestamp: string,
  ): Promise<void> {
    const events = await deps.store.listCodingAgentEvents(codingRun.id)
    const terminalRequestIds = new Set<string>()
    for (const event of events) {
      const trace = event.metadata?.providerCall as Partial<CodingProviderCallTrace> | undefined
      if (
        trace &&
        typeof trace.requestId === 'string' &&
        (trace.status === 'succeeded' || trace.status === 'failed')
      ) {
        terminalRequestIds.add(trace.requestId)
      }
    }
    for (const event of events) {
      const trace = event.metadata?.providerCall as CodingProviderCallTrace | undefined
      if (
        !trace ||
        trace.status !== 'started' ||
        terminalRequestIds.has(trace.requestId) ||
        trace.codingRunId !== codingRun.id
      ) {
        continue
      }
      await persistProviderCallTrace(codingRun, {
        ...trace,
        status: 'failed',
        completedAt: timestamp,
        durationMs: Math.max(0, Date.parse(timestamp) - Date.parse(trace.startedAt)),
        deliveryState: 'possibly_delivered',
        billingState: 'unknown',
        retryable: true,
        errorCode: 'unknown_provider_failure',
        sanitizedCause: 'runtime_restarted_before_terminal_observation',
      })
      terminalRequestIds.add(trace.requestId)
    }
  }

  async function mapObservableExecutorEvents(
    requestId: string,
    events: CodingAgentEvent[],
  ): Promise<CodingAgentEvent[]> {
    let sequence = await nextSequence(requestId)
    return events.map((event) => ({
      ...event,
      sequence: sequence++,
      metadata: {
        ...event.metadata,
        codingExecutorRequestId: requestId,
        codingExecutorEventType:
          event.kind === 'permission'
            ? 'permission_request'
            : event.kind === 'tool_call'
              ? 'tool_request'
              : event.kind === 'tool_result'
                ? 'tool_result'
                : event.kind === 'diff' || event.kind === 'test' || event.kind === 'bootstrap'
                  ? 'evidence'
                  : event.kind === 'error'
                    ? 'observation'
                    : 'observation',
      },
    }))
  }

  async function loadExecutorContinuationState(codingRunId: string): Promise<{
    previousCheckpointVersion: number
    previousSequence: number
    settledPermissionRequestIds: string[]
    activePermissionRequestId: string | null
  }> {
    let previousCheckpointVersion = 0
    let previousSequence = 0
    let activePermissionRequestId: string | null = null
    const settledPermissionRequestIds: string[] = []
    const events = await deps.store.listCodingAgentEvents(codingRunId)
    for (const event of events) {
      const value = event.metadata?.codingExecutorTurn
      if (value === undefined) continue
      const turn = parseCodingExecutorTurn(value, {
        expectedRequestId: codingRunId,
        previousCheckpointVersion,
        previousSequence,
        settledPermissionRequestIds,
      })
      previousCheckpointVersion = turn.checkpointVersion
      previousSequence = turn.events.at(-1)!.sequence
      if (turn.status === 'waiting_permission') {
        settledPermissionRequestIds.push(turn.permissionRequest.id)
        activePermissionRequestId = turn.permissionRequest.id
      } else {
        activePermissionRequestId = null
      }
    }
    return {
      previousCheckpointVersion,
      previousSequence,
      settledPermissionRequestIds,
      activePermissionRequestId,
    }
  }

  async function nextAgentEventSequence(runId: string): Promise<number> {
    return (await deps.store.listEvents(runId)).length + 1
  }

  async function loadCodingBriefContext(run: WorkflowRun, node: WorkflowNode) {
    const artifacts = await deps.store.listArtifacts(run.id)
    // Recheck the structured Gate before building any V2, V3 or OpenCode context.
    await resolveCodingApproval(run, artifacts)
    const events = await deps.store.listEvents(run.id)
    const testEvidence = await deps.store.listTestEvidence(run.id)
    // Standards that apply to this node's stage (ADR 0025). References stay for the engine
    // start input and governance; the brief itself uses the stage knowledge below.
    const knowledgeReferences = buildKnowledgeReferences({
      run,
      artifacts,
      documents: knowledgeDocuments,
      chunks: knowledgeChunks,
      testEvidence,
      targetNode: node,
    })
    const governanceChecks = buildKnowledgeGovernanceChecks({
      run,
      node,
      artifacts,
      documents: knowledgeDocuments,
      chunks: knowledgeChunks,
      testEvidence,
    })
    const referencedChunkIds = new Set(
      knowledgeReferences.flatMap((reference) => reference.chunkId ? [reference.chunkId] : []),
    )

    return {
      upstreamArtifacts: artifacts.filter((artifact) => artifact.nodeId !== node.id),
      knowledgeReferences,
      knowledgeChunks: knowledgeChunks.filter((chunk) => referencedChunkIds.has(chunk.id)),
      governanceChecks,
      gateDecisions: events.flatMap((event) => gateDecisionFromEvent(event)),
      testEvidence,
      knowledge: codingBriefKnowledge(),
    }
  }

  /**
   * How the brief carries project knowledge for this executor (knowledge-context K3): OpenCode
   * loads the worktree's AGENTS.md itself; Native v2 does not, so the brief carries it; the
   * no-cost fake engine gets neither instructions nor file access.
   */
  function codingBriefKnowledge(): CodingBriefKnowledge {
    return {
      documents: knowledgeDocuments,
      knowledgeRoot: deps.knowledgeRoot ?? null,
      projectInstructions: deps.projectInstructions ?? null,
      ...codingBriefKnowledgeDelivery(executor),
    }
  }

  async function assertExecutionContext(codingRun: CodingAgentRun): Promise<void> {
    const current = await findCodingRun(codingRun.id)
    if (!activeCodingStatuses.has(current.status)) throw new Error('Coding Context belongs to a stopped run')
    if (current.contextReceipt) {
      const workflow = await findRun(current.runId)
      if (workflow.version !== current.contextReceipt.runVersion || workflow.currentNodeId !== current.nodeId) {
        throw new Error('Coding Context Workflow changed; start a new run')
      }
    }
    await assertCodingContextCurrent({ store: deps.store, codingRun: current, now: now(),
      ...(deps.assertRetrievedKnowledgeCurrent ? { assertRetrievedKnowledgeCurrent: deps.assertRetrievedKnowledgeCurrent } : {}),
    })
  }

  async function assertRetrievedKnowledgeBeforeCompletion(codingRun: CodingAgentRun): Promise<void> {
    if (!codingRun.contextReceipt?.knowledgeContext?.retrievedKnowledge?.references.length) return
    try {
      await assertExecutionContext(codingRun)
    } catch (error) {
      const current = await findCodingRun(codingRun.id)
      if (activeCodingStatuses.has(current.status)) {
        const pending = (await deps.store.listCodingPermissionRequests(current.id)).filter((request) => request.status === 'pending')
        const timestamp = now()
        const summary = safeCodingFailureSummary(error, '检索知识已失效，未保存成功结果。')
        if (pending.length) {
          const failed = { ...current, status: 'failed' as const, summary, completedAt: timestamp }
          const committed = await commitCodingAgentMutation({
            expectedRun: current, expectedPendingPermissionRequestIds: pending.map((request) => request.id),
            expectedPermissionRequests: pending, run: failed,
            permissionRequests: pending.map((request) => ({ ...request, status: 'rejected' as const })),
            permissionDecisions: pending.map((request) => ({
              id: idGenerator('coding-permission-decision'), requestId: request.id, codingRunId: current.id,
              decidedBy: 'devflow-context', decision: 'rejected' as const, comment: summary, decidedAt: timestamp,
            })),
          })
          if (committed.committed) await saveEvents([await buildCodingExecutorTerminalEvent({
            codingRun: failed, stopReason: 'failure',
            cleanup: { status: 'not_required', reasonCode: 'workspace_retained_for_recovery' }, timestamp,
          })])
        } else {
          await failActiveCodingRun(current, summary, timestamp,
            { status: 'not_required', reasonCode: 'workspace_retained_for_recovery' })
        }
      }
      throw error
    }
  }

  async function buildAuthorizedOpenCodeStart(input: {
    codingRun: CodingAgentRun
    project: LocalProject
    workspace: ManagedCodingWorkspace
    timestamp: string
  }): Promise<CodingEngineStartInput> {
    const run = await findRun(input.codingRun.runId)
    const node = run.nodes.find((candidate) => candidate.id === input.codingRun.nodeId)
    if (!node || run.currentNodeId !== node.id) {
      throw new Error('OpenCode Execution Authorization is stale for the current Workflow node')
    }
    const context = await loadCodingBriefContext(run, node)
    return {
      id: input.codingRun.id,
      run,
      node,
      project: input.project,
      workspace: input.workspace,
      requestedBy: input.codingRun.requestedBy,
      providerId: input.codingRun.providerId,
      userInstruction: input.codingRun.userInstruction,
      now: input.timestamp,
      upstreamArtifacts: context.upstreamArtifacts,
      knowledgeReferences: context.knowledgeReferences,
      governanceChecks: context.governanceChecks,
      gateDecisions: context.gateDecisions,
      testEvidence: context.testEvidence,
      brief: {
        runId: run.id,
        nodeId: node.id,
        projectId: input.project.id,
        testCommand: input.project.testCommand,
        branchName: input.workspace.branchName,
        worktreePath: input.workspace.worktreePath,
        userInstruction: input.codingRun.userInstruction,
        prompt: input.codingRun.prompt,
      },
      assertContextCurrent: () => assertExecutionContext(input.codingRun),
    }
  }

  function gateDecisionFromEvent(event: AgentEvent): GateDecision[] {
    if (event.kind !== 'approval' || !event.nodeId) {
      return []
    }

    return [
      {
        id: `gate-decision-${event.id}`,
        runId: event.runId,
        nodeId: event.nodeId,
        approverId: 'devflow',
        decision: 'approved',
        comment: event.message,
        decidedAt: event.timestamp,
      },
    ]
  }

  async function runCodingTests(input: {
    codingRun: CodingAgentRun
    project: LocalProject
    workspace: ManagedCodingWorkspace
    timestamp: string
  }): Promise<{ codingRun: CodingAgentRun; evidence?: TestEvidence }> {
    const command =
      input.codingRun.engine === 'fake'
        ? FAKE_CODING_MARKER_TEST_COMMAND
        : input.project.testCommand.trim()
    if (!deps.runTestCommand || !command) {
      return { codingRun: input.codingRun }
    }

    const safeCommand = redactSecrets(redactLocalAbsolutePaths(command).value)
    const startedEvent: CodingAgentEvent = {
      id: idGenerator('coding-event'),
      codingRunId: input.codingRun.id,
      runId: input.codingRun.runId,
      nodeId: input.codingRun.nodeId,
      sequence: await nextSequence(input.codingRun.id),
      kind: 'test',
      message: `Running coding worktree tests: ${safeCommand.value}`,
      timestamp: input.timestamp,
      redacted: true,
    }
    await saveEvents([startedEvent])

    if (input.codingRun.contextReceipt) await assertExecutionContext(input.codingRun)
    const runTestCommand = deps.runTestCommand
    const { value: result, digest } = await withSourceTreeDigest(input.workspace.worktreePath, () => runTestCommand({
      command,
      cwd: input.workspace.worktreePath,
      ...(input.workspace.baseCommitSha ? { baseCommitSha: input.workspace.baseCommitSha } : {}),
      timeoutMs: deps.testTimeoutMs ?? 120_000,
    }))
    const evidence: TestEvidence = redactTestEvidenceForStorage({
      id: idGenerator('evidence'),
      runId: input.codingRun.runId,
      nodeId: input.codingRun.nodeId,
      projectId: input.project.id,
      command,
      cwd: input.workspace.worktreePath,
      status: result.status,
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      stdout: result.stdout,
      stderr: result.stderr,
      summary: result.summary,
      ...(result.execution ? { execution: result.execution } : {}),
      redacted: result.redacted,
      ...(digest ? { sourceTree: { digest, workspaceId: input.workspace.id } } : {}),
      createdAt: input.timestamp,
    })
    const artifact = createTestEvidenceArtifact(evidence)
    const agentEvent = createTestEvidenceEvent(evidence, await nextAgentEventSequence(evidence.runId))
    const completedEvent: CodingAgentEvent = {
      id: idGenerator('coding-event'),
      codingRunId: input.codingRun.id,
      runId: input.codingRun.runId,
      nodeId: input.codingRun.nodeId,
      sequence: await nextSequence(input.codingRun.id),
      kind: 'test',
      message: `Coding worktree tests ${result.status}: ${evidence.summary}`,
      timestamp: input.timestamp,
      metadata: { evidenceId: evidence.id, status: result.status },
      redacted: true,
    }
    const codingRun: CodingAgentRun = {
      ...input.codingRun,
      testEvidenceId: evidence.id,
      summary:
        result.status === 'passed'
          ? `${input.codingRun.summary} Test evidence passed.`
          : `${input.codingRun.summary} Test evidence ${result.status}: ${evidence.summary}`,
    }

    await deps.store.saveTestEvidence(evidence)
    await deps.store.saveArtifact(artifact)
    await deps.store.saveEvent(agentEvent)
    await saveEvents([completedEvent])

    return { codingRun, evidence }
  }

  async function persistExecutorTestEvidence(input: {
    codingRun: CodingAgentRun
    project: LocalProject
    evidence: TestEvidence
  }): Promise<{ codingRun: CodingAgentRun; evidence: TestEvidence }> {
    const evidence = redactTestEvidenceForStorage(input.evidence)
    if (
      evidence.runId !== input.codingRun.runId ||
      evidence.nodeId !== input.codingRun.nodeId ||
      evidence.projectId !== input.project.id ||
      evidence.command !== input.project.testCommand.trim() ||
      evidence.cwd !== '<workspace>' ||
      evidence.status !== 'passed' ||
      evidence.redacted !== true
    ) {
      throw new Error('Coding Executor Test Evidence is not bound to the current saved worktree test.')
    }
    const artifact = createTestEvidenceArtifact(evidence)
    const agentEvent = createTestEvidenceEvent(evidence, await nextAgentEventSequence(evidence.runId))
    const completedEvent: CodingAgentEvent = {
      id: idGenerator('coding-event'),
      codingRunId: input.codingRun.id,
      runId: input.codingRun.runId,
      nodeId: input.codingRun.nodeId,
      sequence: await nextSequence(input.codingRun.id),
      kind: 'test',
      message: `Coding Executor saved worktree test passed: ${evidence.summary}`,
      timestamp: evidence.createdAt,
      metadata: { evidenceId: evidence.id, status: evidence.status },
      redacted: true,
    }
    await deps.store.saveTestEvidence(evidence)
    await deps.store.saveArtifact(artifact)
    await deps.store.saveEvent(agentEvent)
    await saveEvents([completedEvent])
    return {
      evidence,
      codingRun: {
        ...input.codingRun,
        testEvidenceId: evidence.id,
        summary: `${input.codingRun.summary} Native Tool saved test evidence passed.`,
      },
    }
  }

  async function runCodingBootstrap(input: {
    codingRun: CodingAgentRun
    project: LocalProject
    workspace: ManagedCodingWorkspace
    timestamp: string
    engineBootstrapEvidence?: DependencyBootstrapEvidence
    approvedNonFrozenInstall?: {
      command: string
      dependencyHash: string
    }
  }): Promise<{ codingRun: CodingAgentRun; canContinue: boolean }> {
    if (input.codingRun.contextReceipt) await assertExecutionContext(input.codingRun)
    const previousDependencyHash = deps.runDependencyBootstrap
      ? await latestDependencyHash(input.project.id)
      : undefined
    const evidence =
      input.engineBootstrapEvidence ??
      (deps.runDependencyBootstrap
        ? await deps.runDependencyBootstrap({
            codingRun: input.codingRun,
            project: input.project,
            workspace: input.workspace,
            ...(previousDependencyHash ? { previousDependencyHash } : {}),
            ...(input.approvedNonFrozenInstall
              ? { approvedNonFrozenInstall: input.approvedNonFrozenInstall }
              : {}),
            timestamp: input.timestamp,
          })
        : undefined)

    if (!evidence) {
      return { codingRun: input.codingRun, canContinue: true }
    }

    await deps.store.saveDependencyBootstrapEvidence(evidence)
    const event: CodingAgentEvent = {
      id: idGenerator('coding-event'),
      codingRunId: input.codingRun.id,
      runId: input.codingRun.runId,
      nodeId: input.codingRun.nodeId,
      sequence: await nextSequence(input.codingRun.id),
      kind: 'bootstrap',
      message: `Dependency bootstrap ${evidence.status}: ${evidence.summary}`,
      timestamp: input.timestamp,
      metadata: { bootstrapEvidenceId: evidence.id, status: evidence.status },
      redacted: true,
    }
    await saveEvents([event])

    const canContinue = evidence.status === 'passed' || evidence.status === 'skipped'
    const needsApproval = evidence.status === 'needs_approval'
    const codingRun: CodingAgentRun = {
      ...input.codingRun,
      bootstrapEvidenceId: evidence.id,
      ...(canContinue
        ? { summary: `${input.codingRun.summary} Dependency bootstrap ${evidence.status}.` }
        : needsApproval
          ? {
              status: 'waiting_permission',
              summary: 'Waiting for one-time approval to install dependencies without a lockfile.',
            }
          : {
              status: 'failed',
              summary: `Dependency bootstrap ${evidence.status}; coding tests were not run.`,
              completedAt: input.timestamp,
            }),
    }

    return { codingRun, canContinue }
  }

  function createBootstrapPermissionRequest(input: {
    codingRun: CodingAgentRun
    evidence: DependencyBootstrapEvidence
    timestamp: string
  }): CodingPermissionRequest {
    return {
      id: idGenerator('coding-permission'),
      codingRunId: input.codingRun.id,
      runId: input.codingRun.runId,
      nodeId: input.codingRun.nodeId,
      origin: 'dependency_bootstrap',
      permission: 'install',
      title: 'Install dependencies without a lockfile',
      command: input.evidence.command,
      risk: 'warn',
      reasons: [
        'No package-manager lockfile is present.',
        'Approve this exact dependency command and dependency snapshot once before coding or canonical tests continue.',
      ],
      status: 'pending',
      requestedAt: input.timestamp,
      expiresAt: new Date(Date.parse(input.timestamp) + 5 * 60_000).toISOString(),
    }
  }

  function createChangeAcceptanceRequest(input: {
    codingRun: CodingAgentRun
    diff: CodingDiffArtifact
    evidence: TestEvidence
    workspace: ManagedCodingWorkspace
    timestamp: string
  }): CodingPermissionRequest {
    if (
      !input.diff.sourceDigest ||
      !/^[a-f0-9]{64}$/u.test(input.diff.sourceDigest) ||
      input.diff.truncated ||
      !hasSupportedCodingDiffSanitization(input.diff) ||
      input.evidence.status !== 'passed'
    ) {
      throw new Error('OpenCode Change Acceptance requires an exact safe diff and passed canonical Test Evidence.')
    }
    return {
      id: idGenerator('coding-permission'),
      codingRunId: input.codingRun.id,
      runId: input.codingRun.runId,
      nodeId: input.codingRun.nodeId,
      origin: 'change_acceptance',
      permission: 'patch',
      title: 'Accept the final OpenCode changes',
      diffPreview: input.diff.patch,
      diffArtifactId: input.diff.id,
      diffSourceDigest: input.diff.sourceDigest,
      testEvidenceId: input.evidence.id,
      managedWorkspaceId: input.workspace.id,
      risk: 'warn',
      reasons: [
        'DevFlow captured this exact diff from the managed worktree and reran the saved canonical test.',
        'Approval accepts only these final changes and allows the current Workflow build node to advance.',
        'Approval does not commit, push, publish, merge, or modify the original checkout.',
      ],
      status: 'pending',
      requestedAt: input.timestamp,
      expiresAt: new Date(Date.parse(input.timestamp) + 15 * 60_000).toISOString(),
    }
  }

  function waitForBootstrapPermission(
    requestId: string,
  ): Promise<CodingPermissionDecision['decision']> {
    return new Promise((resolve) => {
      pendingBootstrapPermissions.set(requestId, resolve)
    })
  }

  function resolveBootstrapPermission(
    requestId: string,
    decision: Exclude<CodingPermissionDecision['decision'], 'superseded'>,
  ): void {
    const resolve = pendingBootstrapPermissions.get(requestId)
    if (!resolve) return
    pendingBootstrapPermissions.delete(requestId)
    resolve(decision)
  }

  async function latestDependencyHash(projectId: string): Promise<string | undefined> {
    const evidence = await deps.store.listDependencyBootstrapEvidence()
    return evidence
      .filter(
        (candidate) =>
          candidate.projectId === projectId &&
          candidate.dependencyHash &&
          (candidate.status === 'passed' || candidate.status === 'skipped'),
      )
      .at(-1)?.dependencyHash
  }

  async function cleanupWorkspaceForRun(
    codingRun: CodingAgentRun,
    timestamp: string,
  ): Promise<CodingExecutorTerminalResult['cleanup']> {
    if (!codingRun.managedWorkspaceId) {
      return { status: 'not_required', reasonCode: null }
    }
    let workspace: ManagedCodingWorkspace
    try {
      workspace = await findWorkspace(codingRun.managedWorkspaceId, codingRun.projectId)
    } catch {
      return { status: 'failed', reasonCode: 'workspace_state_unavailable' }
    }

    let cleaned: ManagedCodingWorkspace
    if (deps.cleanupWorkspace) {
      try {
        cleaned = await deps.cleanupWorkspace({
          workspaceId: workspace.id,
          projectId: workspace.projectId,
        })
      } catch (error) {
        cleaned = {
          ...workspace,
          deletedAt: timestamp,
          cleanupStatus: 'cleanup_failed',
          cleanupError: cleanupErrorSummary(error),
        }
        await deps.store.saveManagedCodingWorkspace(cleaned)
      }
    } else {
      try {
        cleaned = await deleteWorkspace(workspace)
      } catch (error) {
        cleaned = {
          ...workspace,
          deletedAt: timestamp,
          cleanupStatus: 'cleanup_failed',
          cleanupError: cleanupErrorSummary(error),
        }
      }
      await deps.store.saveManagedCodingWorkspace(cleaned)
    }
    const status = cleaned.cleanupStatus ?? (cleaned.deletedAt ? 'deleted' : 'active')
    const event: CodingAgentEvent = {
      id: idGenerator('coding-event'),
      codingRunId: codingRun.id,
      runId: codingRun.runId,
      nodeId: codingRun.nodeId,
      sequence: await nextSequence(codingRun.id),
      kind: 'cleanup',
      message:
        status === 'deleted'
          ? 'Managed coding workspace cleaned up.'
          : 'Managed coding workspace cleanup failed; manual cleanup is required.',
      timestamp,
      metadata: {
        workspaceId: cleaned.id,
        cleanupStatus: status,
        ...(cleaned.cleanupError ? { cleanupError: cleaned.cleanupError } : {}),
      },
      redacted: true,
    }
    await saveEvents([event])
    return status === 'deleted'
      ? { status: 'completed', reasonCode: null }
      : { status: 'failed', reasonCode: 'workspace_cleanup_unconfirmed' }
  }

  async function buildCodingExecutorTerminalEvent(input: {
    codingRun: CodingAgentRun
    stopReason: CodingExecutorTerminalResult['stopReason']
    cleanup: CodingExecutorTerminalResult['cleanup']
    timestamp: string
  }): Promise<CodingAgentEvent> {
    const usage = input.codingRun.runtimeCostSummary
    const continuationState = await loadExecutorContinuationState(input.codingRun.id)
    const finalCheckpointVersion = continuationState.previousCheckpointVersion + 1
    const terminalResult = parseCodingExecutorTerminalResult({
      stateVersion: CODING_EXECUTOR_CONTRACT_VERSION,
      requestId: input.codingRun.id,
      stopReason: input.stopReason,
      executor: {
        id: executor.descriptor.id,
        version: executor.descriptor.version,
        kind: executor.descriptor.kind,
      },
      finalCheckpointVersion,
      changedPaths: [...input.codingRun.changedPaths].sort(),
      diffArtifactId: input.codingRun.diffArtifactId ?? null,
      testEvidenceIds: input.codingRun.testEvidenceId ? [input.codingRun.testEvidenceId] : [],
      usage: {
        tokens: usage ? usage.inputTokens + usage.outputTokens : 0,
        costUsd: usage?.costUsd ?? 0,
      },
      cleanup: input.cleanup,
      completedAt: input.timestamp,
    })
    const terminalTurn = parseCodingExecutorTurn(
      {
        stateVersion: CODING_EXECUTOR_CONTRACT_VERSION,
        requestId: input.codingRun.id,
        status: 'terminal',
        checkpointVersion: finalCheckpointVersion,
        events: [
          ...(continuationState.previousSequence === 0
            ? [
                {
                  stateVersion: CODING_EXECUTOR_CONTRACT_VERSION,
                  requestId: input.codingRun.id,
                  sequence: 1,
                  checkpointVersion: 0,
                  type: 'started' as const,
                  createdAt: input.codingRun.startedAt,
                  metadata: {
                    executorId: executor.descriptor.id,
                    executorVersion: executor.descriptor.version,
                  },
                },
              ]
            : []),
          {
            stateVersion: CODING_EXECUTOR_CONTRACT_VERSION,
            requestId: input.codingRun.id,
            sequence:
              continuationState.previousSequence +
              (continuationState.previousSequence === 0 ? 2 : 1),
            checkpointVersion: finalCheckpointVersion,
            type: 'terminal' as const,
            createdAt: input.timestamp,
            metadata: { stopReason: input.stopReason },
          },
        ],
        terminalResult,
      },
      {
        expectedRequestId: input.codingRun.id,
        previousCheckpointVersion: continuationState.previousCheckpointVersion,
        previousSequence: continuationState.previousSequence,
        settledPermissionRequestIds: continuationState.settledPermissionRequestIds,
      },
    )
    return {
      id: idGenerator('coding-event'),
      codingRunId: input.codingRun.id,
      runId: input.codingRun.runId,
      nodeId: input.codingRun.nodeId,
      sequence: await nextSequence(input.codingRun.id),
      kind: 'status',
      message: 'Coding Executor reached a governed terminal result.',
      timestamp: input.timestamp,
      metadata: {
        codingExecutorEventType: 'terminal',
        codingExecutorTurn: terminalTurn,
        codingExecutorTerminalResult: terminalResult,
      },
      redacted: true,
    }
  }

  function cleanupErrorSummary(error: unknown): string {
    const message = error instanceof Error && error.message.trim()
      ? error.message
      : typeof error === 'string' && error.trim()
        ? error
        : 'Workspace cleanup failed.'
    return redactSensitiveText(redactLocalAbsolutePaths(message).value).value.slice(0, 500)
  }

  async function timeOutCodingRun(codingRunId: string, summary: string) {
    let expectedRun = await findCodingRun(codingRunId)
    if (!activeCodingStatuses.has(expectedRun.status)) {
      return
    }
    const timestamp = now()
    if (executor.descriptor.id === 'coding-executor-native' && executor.descriptor.version === 2) {
      const pending = (await deps.store.listCodingPermissionRequests(codingRunId)).filter(r => r.status === 'pending')
      if (expectedRun.status === 'waiting_input' || (expectedRun.status === 'waiting_permission' && pending.length === 1 && Date.parse(pending[0]!.expiresAt) > Date.parse(timestamp))) return
    }
    await changeControl.cancelReviews(codingRunId)
    await executor.cancel({ codingRun: expectedRun })
    for (let attempt = 0; attempt < 8; attempt += 1) {
      if (!activeCodingStatuses.has(expectedRun.status)) {
        return
      }
      const pendingRequests = (await deps.store.listCodingPermissionRequests(codingRunId)).filter(
        (request) => request.status === 'pending',
      )
      const expiredRequests = pendingRequests.map((request) => ({ ...request, status: 'expired' as const }))
      const decisions: CodingPermissionDecision[] = pendingRequests.map((request) => ({
        id: idGenerator('coding-permission-decision'),
        requestId: request.id,
        codingRunId,
        decidedBy: 'devflow-timeout',
        decision: 'expired',
        comment: summary,
        decidedAt: timestamp,
      }))
      const updated: CodingAgentRun = {
        ...expectedRun,
        status: 'timed_out',
        summary,
        completedAt: timestamp,
      }
      const toolResultEvents: CodingAgentEvent[] = []
      let sequence = await nextSequence(updated.id)
      for (const request of pendingRequests) {
        toolResultEvents.push(
          createRelayToolResultEvent({
            codingRun: updated,
            request,
            timestamp,
            sequence: sequence++,
            decision: 'expired',
            status: 'expired',
            outputSummary: `DevFlow relay expired ${request.permission} permission; coding run timed out.`,
          }),
        )
      }
      const event: CodingAgentEvent = {
        id: idGenerator('coding-event'),
        codingRunId: updated.id,
        runId: updated.runId,
        nodeId: updated.nodeId,
        sequence,
        kind: 'status',
        message: summary,
        timestamp,
        redacted: true,
      }
      const committed = await commitCodingAgentMutation({
        expectedRun,
        run: updated,
        expectedPendingPermissionRequestIds: pendingRequests.map((request) => request.id),
        expectedPermissionRequests: pendingRequests,
        permissionRequests: expiredRequests,
        permissionDecisions: decisions,
        events: [...toolResultEvents, event],
      })
      if (committed.committed) {
        for (const request of pendingRequests) {
          if (request.origin === 'dependency_bootstrap') {
            resolveBootstrapPermission(request.id, 'expired')
          }
        }
        const cleanup = await cleanupWorkspaceForRun(updated, timestamp)
        await saveEvents([
          await buildCodingExecutorTerminalEvent({
            codingRun: updated,
            stopReason: 'timeout',
            cleanup,
            timestamp,
          }),
        ])
        return
      }
      if (!committed.run) {
        throw new Error(`Coding Agent run not found: ${codingRunId}`)
      }
      expectedRun = committed.run
    }
    throw new Error('Coding Agent timeout could not settle concurrent state changes')
  }

  async function settleHarnessResult(bundle: CodingExecutorHarnessResult): Promise<void> {
    const current = await findCodingRun(bundle.codingRun.id)
    if (!activeCodingStatuses.has(current.status)) {
      // Completion and workflow advancement have separate authorities. A crash between them must retry only the latter.
      if (current.status === 'completed' && bundle.completion && current.diffArtifactId === bundle.completion.diff.id) {
        const workflow = await findRun(current.runId)
        if (workflow.nodes.find(node => node.id === current.nodeId)?.status !== 'success') await deps.completeWorkflowBuild?.({ runId: current.runId, nodeId: current.nodeId, codingRunId: current.id, diffId: current.diffArtifactId, now: current.completedAt! })
      }
      return
    }
    if (!bundle.completion) {
      await commitCodingAgentMutation({ expectedRun: current, expectedPendingPermissionRequestIds: [], run: preserveCodingRunContext(bundle.codingRun, current), events: bundle.events })
      return
    }
    await assertExecutionContext(current)
    const manual = bundle.completion.manualEvidence
    if (manual) {
      const session = await deps.store.getNativeCodingSession?.(bundle.snapshot.sessionId)
      const revision = session?.revisions.at(-1), accepted = manual.manualAcceptance
      if (bundle.completion.testEvidence || bundle.snapshot.status !== 'completed' || session?.status !== 'completed' || !revision || manual.status !== 'manual_accepted' || manual.result || !accepted || !accepted.notes.trim() || accepted.actorId !== current.requestedBy || accepted.plan !== session.binding?.manualValidationPlan || manual.revisionDigest !== revision.digest || manual.testPlanDigest !== revision.testPlanDigest || [manual.verificationBefore, manual.verificationAfter, manual.deliveryAfter].some(value => value !== revision.target.digest) || JSON.stringify(session.deliveryEvidence.at(-1)) !== JSON.stringify(manual)) throw new Error('Native manual acceptance provenance is invalid')
      if ((await snapshotCodingTree(session.binding.context.workspace.worktreePath, revision.base.excludedPaths)).digest !== revision.target.digest) throw new Error('Manually accepted delivery has changed')
      const completed: CodingAgentRun = { ...current, harness: bundle.codingRun.harness!, changedPaths: bundle.completion.diff.changedPaths, status: 'completed', diffArtifactId: bundle.completion.diff.id, completedAt: manual.completedAt, summary: '已按事先选择的计划人工验收；未执行自动测试。工作流测试门禁仍保留。' }
      const artifact: Artifact = { id: `artifact-${manual.id}`, runId: current.runId, nodeId: current.nodeId, kind: 'log', title: '人工编码验收（无自动测试）', summary: completed.summary, content: redactSensitiveText(JSON.stringify({ revisionDigest: revision.digest, targetDigest: revision.target.digest, manualAcceptance: accepted }, null, 2)).value, redacted: true, updatedAt: manual.completedAt }
      const committed = await commitCodingAgentMutation({ expectedRun: current, expectedWorkflowRun: await findRun(current.runId), expectedPendingPermissionRequestIds: [], run: completed, diffArtifacts: [bundle.completion.diff], artifacts: [artifact] })
      if (!committed.committed) throw new Error('Native manual acceptance changed concurrently')
      await deps.completeWorkflowBuild?.({ runId: current.runId, nodeId: current.nodeId, codingRunId: current.id, diffId: bundle.completion.diff.id, now: manual.completedAt })
      return
    }
    if (bundle.snapshot.status !== 'completed' || bundle.completion.testEvidence?.status !== 'passed' || !bundle.completion.testEvidence.sourceTree) throw new Error('Native 交付缺少完整的验证记录。')
    const project = await findProject(current.projectId)
    const evidence = redactTestEvidenceForStorage(bundle.completion.testEvidence), proof = evidence.codingVerification
    if (evidence.projectId !== project.id || evidence.runId !== current.runId || evidence.nodeId !== current.nodeId || evidence.command !== project.testCommand.trim() || evidence.exitCode !== 0 || !proof || proof.executionLocation !== 'private_verification' || [proof.verificationBefore, proof.verificationAfter, proof.deliveryAfter].some(digest => digest !== proof.productDigest)) throw new Error('Native 交付内容与验证记录不一致。')
    const completed: CodingAgentRun = { ...current, testEvidenceId: evidence.id, harness: bundle.codingRun.harness!, changedPaths: bundle.completion.diff.changedPaths,
      status: 'completed', diffArtifactId: bundle.completion.diff.id, completedAt: bundle.completion.testEvidence.createdAt, summary: bundle.completion.testEvidence.summary }
    const workflow = await findRun(current.runId)
    const committed = await commitCodingAgentMutation({ expectedRun: current, expectedWorkflowRun: workflow, expectedPendingPermissionRequestIds: [], run: completed, diffArtifacts: [bundle.completion.diff], testEvidence: [evidence], artifacts: [createTestEvidenceArtifact(evidence)], workflowEvents: [createTestEvidenceEvent(evidence, await nextAgentEventSequence(current.runId))] })
    if (!committed.committed) throw new Error('Native completion changed concurrently')
    await deps.completeWorkflowBuild?.({ runId: completed.runId, nodeId: completed.nodeId, codingRunId: completed.id, diffId: bundle.completion.diff.id, now: completed.completedAt! })
  }

  async function settleCompletedExecutorResult(input: {
    expectedRun: CodingAgentRun
    completed: CodingExecutorCompletedResult
    workspace: ManagedCodingWorkspace
    project: LocalProject
    timestamp: string
  }): Promise<boolean> {
    const { completedAt: engineCompletedAt, ...completedRunFields } = input.completed.codingRun
    let bootstrappingRun: CodingAgentRun = {
      ...completedRunFields,
      status: 'bootstrapping',
    }
    const observableEvents = await mapObservableExecutorEvents(
      bootstrappingRun.id,
      input.completed.events,
    )
    const engineResultCommitted = await commitCodingAgentMutation({
      expectedRun: input.expectedRun,
      expectedPendingPermissionRequestIds: [],
      run: bootstrappingRun,
      events: observableEvents,
      diffArtifacts: [input.completed.diff],
    })
    if (!engineResultCommitted.committed) {
      return false
    }
    let bootstrapped: { codingRun: CodingAgentRun; canContinue: boolean }
    if (
      executor.descriptor.id === 'coding-executor-native' &&
      bootstrappingRun.bootstrapEvidenceId
    ) {
      const evidence = (await deps.store.listDependencyBootstrapEvidence(bootstrappingRun.id))
        .find((candidate) => candidate.id === bootstrappingRun.bootstrapEvidenceId)
      if (
        !evidence ||
        evidence.codingRunId !== bootstrappingRun.id ||
        evidence.runId !== bootstrappingRun.runId ||
        evidence.nodeId !== bootstrappingRun.nodeId ||
        evidence.projectId !== input.project.id ||
        (evidence.status !== 'passed' && evidence.status !== 'skipped')
      ) {
        throw new Error('DevFlow Native dependency bootstrap evidence is unavailable or stale.')
      }
      bootstrapped = { codingRun: bootstrappingRun, canContinue: true }
    } else {
      bootstrapped = await runCodingBootstrap({
        codingRun: bootstrappingRun,
        workspace: input.workspace,
        project: input.project,
        timestamp: input.timestamp,
        ...(input.completed.bootstrapEvidence
          ? { engineBootstrapEvidence: input.completed.bootstrapEvidence }
          : {}),
      })
    }
    if (!bootstrapped.canContinue && bootstrapped.codingRun.status === 'waiting_permission') {
      const evidence = (await deps.store.listDependencyBootstrapEvidence(bootstrappingRun.id))
        .find((candidate) => candidate.id === bootstrapped.codingRun.bootstrapEvidenceId)
      if (!evidence || evidence.status !== 'needs_approval') {
        throw new Error('Post-executor dependency approval requires its exact bootstrap evidence.')
      }
      const request = createBootstrapPermissionRequest({ codingRun: bootstrapped.codingRun, evidence, timestamp: now() })
      const decision = waitForBootstrapPermission(request.id)
      let committed: CodingAgentMutationResult
      try {
        committed = await commitCodingAgentMutation({
          expectedRun: bootstrappingRun, expectedPendingPermissionRequestIds: [],
          run: bootstrapped.codingRun, permissionRequests: [request],
          events: [{
            id: idGenerator('coding-event'), codingRunId: bootstrappingRun.id,
            runId: bootstrappingRun.runId, nodeId: bootstrappingRun.nodeId,
            sequence: await nextSequence(bootstrappingRun.id), kind: 'permission',
            message: 'Post-executor dependency bootstrap requires one-time approval before canonical tests.',
            timestamp: request.requestedAt,
            metadata: { requestId: request.id, origin: request.origin }, redacted: true,
          }],
        })
      } catch (error) {
        resolveBootstrapPermission(request.id, 'rejected')
        throw error
      }
      if (!committed.committed) {
        resolveBootstrapPermission(request.id, 'rejected')
        return false
      }
      const decided = await decision
      const currentRun = await findCodingRun(bootstrappingRun.id)
      if (decided !== 'approved' || currentRun.status !== 'bootstrapping') return true
      bootstrappingRun = currentRun
      bootstrapped = await runCodingBootstrap({
        codingRun: currentRun, project: input.project, workspace: input.workspace, timestamp: now(),
        approvedNonFrozenInstall: { command: evidence.command, dependencyHash: evidence.dependencyHash },
      })
    }
    if (!bootstrapped.canContinue) {
      const terminalEvent = await buildCodingExecutorTerminalEvent({
        codingRun: bootstrapped.codingRun,
        stopReason: 'failure',
        cleanup: {
          status: 'not_required',
          reasonCode: 'workspace_retained_for_recovery',
        },
        timestamp: input.timestamp,
      })
      await commitCodingAgentMutation({
        expectedRun: bootstrappingRun,
        expectedPendingPermissionRequestIds: [],
        run: bootstrapped.codingRun,
        events: [terminalEvent],
      })
      return true
    }
    const { completedAt: _bootstrapCompletedAt, ...bootstrappedRunFields } = bootstrapped.codingRun
    const testingRun: CodingAgentRun = {
      ...bootstrappedRunFields,
      status: 'testing',
    }
    const testingStarted = await commitCodingAgentMutation({
      expectedRun: bootstrappingRun,
      expectedPendingPermissionRequestIds: [],
      run: testingRun,
    })
    if (!testingStarted.committed) {
      return false
    }
    const tested = executor.descriptor.kind === 'opencode'
      ? await runCodingTests({
          codingRun: testingRun,
          workspace: input.workspace,
          project: input.project,
          timestamp: input.timestamp,
        })
      : input.completed.testEvidence
        ? await persistExecutorTestEvidence({
            codingRun: testingRun,
            project: input.project,
            evidence: input.completed.testEvidence,
          })
        : await runCodingTests({
            codingRun: testingRun,
            workspace: input.workspace,
            project: input.project,
            timestamp: input.timestamp,
          })
    // Keep real test evidence and settled usage, but do not publish success from stale sources.
    await assertRetrievedKnowledgeBeforeCompletion(tested.codingRun)
    if (executor.descriptor.kind === 'opencode') {
      if (!tested.evidence || tested.evidence.status !== 'passed') {
        const failedRun: CodingAgentRun = {
          ...tested.codingRun,
          status: 'failed',
          summary: tested.evidence
            ? `Canonical test ${tested.evidence.status}; final OpenCode changes were not offered for acceptance.`
            : 'Canonical test command is unavailable; final OpenCode changes were not offered for acceptance.',
          completedAt: input.timestamp,
        }
        const terminalEvent = await buildCodingExecutorTerminalEvent({
          codingRun: failedRun,
          stopReason: 'failure',
          cleanup: {
            status: 'not_required',
            reasonCode: 'workspace_retained_for_recovery',
          },
          timestamp: input.timestamp,
        })
        const failed = await commitCodingAgentMutation({
          expectedRun: testingRun,
          expectedPendingPermissionRequestIds: [],
          run: failedRun,
          events: [terminalEvent],
        })
        return failed.committed
      }

      const acceptance = createChangeAcceptanceRequest({
        codingRun: tested.codingRun,
        diff: input.completed.diff,
        evidence: tested.evidence,
        workspace: input.workspace,
        timestamp: input.timestamp,
      })
      const waitingRun: CodingAgentRun = {
        ...tested.codingRun,
        status: 'waiting_permission',
        summary: 'Canonical test passed; waiting for final Change Acceptance before advancing the Workflow.',
      }
      const acceptanceEvent: CodingAgentEvent = {
        id: idGenerator('coding-event'),
        codingRunId: waitingRun.id,
        runId: waitingRun.runId,
        nodeId: waitingRun.nodeId,
        sequence: await nextSequence(waitingRun.id),
        kind: 'permission',
        message: 'DevFlow requested Change Acceptance for the exact Git diff and passed canonical Test Evidence.',
        timestamp: input.timestamp,
        metadata: {
          requestId: acceptance.id,
          origin: acceptance.origin,
          diffArtifactId: input.completed.diff.id,
          testEvidenceId: tested.evidence.id,
        },
        redacted: true,
      }
      const waiting = await commitCodingAgentMutation({
        expectedRun: testingRun,
        expectedPendingPermissionRequestIds: [],
        run: waitingRun,
        permissionRequests: [acceptance],
        events: [acceptanceEvent],
      })
      return waiting.committed
    }
    const terminalCompletedAt = engineCompletedAt ?? input.timestamp
    const completedRun: CodingAgentRun = {
      ...tested.codingRun,
      status: 'completed',
      completedAt: terminalCompletedAt,
    }
    const terminalEvent = await buildCodingExecutorTerminalEvent({
      codingRun: completedRun,
      stopReason: 'success',
      cleanup: {
        status: 'not_required',
        reasonCode: 'workspace_retained_for_delivery',
      },
      timestamp: terminalCompletedAt,
    })
    const completionCommitted = await commitCodingAgentMutation({
      expectedRun: testingRun,
      expectedPendingPermissionRequestIds: [],
      run: completedRun,
      events: [terminalEvent],
    })
    if (!completionCommitted.committed) {
      return false
    }
    await recordCodingEvaluation(completedRun)
    try {
      await deps.completeWorkflowBuild?.({
        runId: completedRun.runId,
        nodeId: completedRun.nodeId,
        codingRunId: completedRun.id,
        diffId: input.completed.diff.id,
        now: input.timestamp,
      })
    } catch (error) {
      const detail =
        error instanceof Error && error.message.trim()
          ? error.message
          : 'Unknown workflow runtime error'
      throw new Error(`Workflow build completion failed: ${detail}`, {
        cause: error,
      })
    }
    return true
  }

  async function persistPausedOutcome(expectedRun: CodingAgentRun, result: CodingExecutorQuestionResult | CodingExecutorWaitingPermissionResult): Promise<void> {
    try {
      let run = preserveCodingRunContext(result.codingRun, expectedRun)
      if (result.kind === 'waiting_input') {
        const authorityKey = deps.sessionAuthority ? (await sessionContext(expectedRun)).key : undefined
        const question = { ...result.questionRequest, ...(authorityKey ? { authorityKey } : {}) }
        if (question.codingRunId !== expectedRun.id || question.projectId !== expectedRun.projectId || question.managedWorkspaceId !== expectedRun.managedWorkspaceId) throw new Error('Question ownership mismatch')
        run = { ...run, question, status: 'waiting_input' }
      }
      const events = (await mapObservableExecutorEvents(run.id, result.events)).map((event) =>
        result.kind === 'waiting_permission' && event.kind === 'permission' ? { ...event, metadata: { ...event.metadata, codingExecutorTurn: result.turn } } : event)
      const committed = await commitCodingAgentMutation({ expectedRun, expectedPendingPermissionRequestIds: [], run, events,
        ...(result.kind === 'waiting_permission' ? { permissionRequests: [result.permissionRequest] } : {}) })
      if (!committed.committed) throw new Error('Coding Agent continuation could not be persisted safely.')

    } catch (error) {
      const current = await findCodingRun(expectedRun.id)
      try { await executor.cancel({ codingRun: current }) }
      catch (cleanupError) {
        if (activeCodingStatuses.has(current.status)) await recordContinuationCleanupFailure(current, now())
        throw new CodingEngineContinuationCleanupError([error, cleanupError])
      }
      if (activeCodingStatuses.has(current.status) && !current.question?.stopRequestedAt) await failActiveCodingRun(current,
        'Coding Agent continuation could not be persisted safely.', now(), { status: 'not_required', reasonCode: 'workspace_retained_for_recovery' })
      throw error
    }
  }

  async function expireQuestion(codingRunId: string, requestId: string): Promise<void> {
    const run = await findCodingRun(codingRunId)
    if (run.status !== 'waiting_input' || run.question?.id !== requestId || run.question.status !== 'pending') return
    if (Date.parse(run.question.expiresAt) > Date.parse(now())) return
    try {
      await executor.cancel({ codingRun: run })
    } catch (error) {
      const summary = '回答等待已超时，但会话清理未完成；请重试停止编码。'
      const committed = await commitCodingAgentMutation({ expectedRun: run, expectedPendingPermissionRequestIds: [],
        run: { ...run, question: { ...run.question, status: 'expired', settledAt: now() }, summary } })
      if (committed.committed) await recordActiveCleanupFailure(committed.run, now(), summary)
      throw error
    }
    await commitCodingAgentMutation({ expectedRun: run, expectedPendingPermissionRequestIds: [],
      run: { ...run, status: 'timed_out', question: { ...run.question, status: 'expired', settledAt: now() }, completedAt: now(), summary: '回答等待已超时；编码已停止，工作区保留。' } })
  }

  async function replyCodingQuestion(input: ReplyCodingQuestionRuntimeInput): Promise<CodingQuestionReceipt> {
    const run = await findCodingRun(input.codingRunId), request = run.question
    const authority = deps.sessionAuthority ? await sessionContext(run) : { actorId: run.requestedBy, key: undefined }
    if (input.answeredBy !== authority.actorId) throw new Error('Question requires the current project authority')
    const replyDigest = createHash('sha256').update(JSON.stringify([input.answeredBy, input.reply])).digest('hex')
    const previousReceipt = run.questionReceipts?.find((receipt) => receipt.id === input.requestId && receipt.revision === input.revision)
    if (previousReceipt) {
      if (previousReceipt.replyDigest !== replyDigest) throw new Error('This question already has a different reply')
      return previousReceipt
    }
    if (!request || run.engine !== 'opencode-http' || request.id !== input.requestId || request.revision !== input.revision ||
      request.codingRunId !== run.id || request.projectId !== run.projectId || request.managedWorkspaceId !== run.managedWorkspaceId || !executor.replyQuestion) throw new Error('Question is stale or belongs to another run')
    if (request.authorityKey && request.authorityKey !== authority.key) throw new Error('Question requires the original project authority')
    const reply = validateCodingQuestionReply(request.questions, input.reply)
    if (['sending', 'answered', 'dismissed'].includes(request.status)) {
      if (request.replyDigest !== replyDigest) throw new Error('This question already has a different reply')
      return request
    }
    if (run.status !== 'waiting_input' || request.status !== 'pending' || request.stopRequestedAt) throw new Error('Question is no longer pending')
    if (Date.parse(request.expiresAt) <= Date.parse(now())) { await expireQuestion(run.id, request.id); throw new Error('Question expired') }
    const workflow = await findRun(run.runId)
    validateCodingWorkflowContext(workflow, run)
    if (run.workflowRunVersion !== undefined && workflow.version !== run.workflowRunVersion) throw new Error('Workflow changed while waiting for input')
    await assertExecutionContext(run)
    const workspace = await findWorkspace(request.managedWorkspaceId, run.projectId)
    if (workspace.codingRunId !== run.id || workspace.deletedAt || workspace.cleanupStatus === 'deleted' || workspace.cleanupStatus === 'cleanup_failed') throw new Error('Question workspace is unavailable')
    const project = await findProject(run.projectId)
    const sending: CodingQuestionRequest = { ...request, status: 'sending', replyDigest, answeredBy: input.answeredBy }
    let claimedRun: CodingAgentRun = { ...run, question: sending, status: 'applying', summary: '正在向 OpenCode 发送回答。' }
    const claimed = await commitCodingAgentMutation({ expectedRun: run, expectedWorkflowRun: workflow, expectedPendingPermissionRequestIds: [], run: claimedRun })
    if (!claimed.committed) {
      const current = (await findCodingRun(run.id)).question
      if (current?.id === request.id && current.replyDigest === replyDigest) return current
      throw new Error('Question changed before the reply could be sent')
    }
    try {
      const result = await executor.replyQuestion({ requestId: run.id, ...await loadExecutorContinuationState(run.id), runtimeContext: {
        codingRun: claimedRun, request: sending, reply, workspace, project, now: now(), assertContextCurrent: () => assertExecutionContext(run),
        onDelivered: async (status) => {
          const receipt: CodingQuestionReceipt = { id: request.id, revision: request.revision, status, replyDigest, answeredBy: input.answeredBy, settledAt: now(), questions: request.questions.map(q => ({ header: redactSensitiveText(q.header).value, question: redactSensitiveText(q.question).value })), ...(reply.kind === 'answer' ? { answers: reply.answers.map(a => a.map(text => redactSensitiveText(text).value)) } : {}) }
          const delivered: CodingAgentRun = { ...claimedRun, question: { ...sending, ...receipt, questions: sending.questions },
            questionReceipts: [...(claimedRun.questionReceipts ?? []), receipt].slice(-24), summary: '回答已送达，OpenCode 正在继续执行。' }
          const committed = await commitCodingAgentMutation({ expectedRun: claimedRun, expectedPendingPermissionRequestIds: [], run: delivered })
          if (!committed.committed) throw new Error('Question delivery receipt could not be persisted')
          claimedRun = committed.run
        },
      } })
      const current = await findCodingRun(run.id)
      if (current.status !== 'applying' || current.question?.replyDigest !== replyDigest || current.question.stopRequestedAt) throw new Error('Question continuation was cancelled')
      const receipt: CodingQuestionRequest = { ...sending, status: reply.kind === 'answer' ? 'answered' : 'dismissed', settledAt: claimedRun.question?.settledAt ?? now() }
      const completed = { ...result, codingRun: preserveCodingRunContext({ ...result.codingRun,
        ...(result.kind === 'waiting_input' ? {} : { question: receipt }) }, claimedRun) }
      await saveEvents([{ id: idGenerator('coding-event'), codingRunId: run.id, runId: run.runId, nodeId: run.nodeId,
        sequence: await nextSequence(run.id), kind: 'status', timestamp: now(), message: reply.kind === 'answer' ? '用户已回答问题；工具审批与最终验收仍独立执行。' : '用户跳过了问题。',
        metadata: { questionId: request.id, revision: request.revision, replyDigest, answeredBy: input.answeredBy }, redacted: true }])
      // Questions belong to protocol 1 executors; a Native harness session handles its own questions.
      if (completed.kind === 'harness') throw new Error('A legacy question cannot continue a protocol 2 coding session')
      if (completed.kind !== 'engine_completed') await persistPausedOutcome(claimedRun, completed)
      else if (!await settleCompletedExecutorResult({ expectedRun: claimedRun, completed, workspace, project, timestamp: now() })) throw new Error('Question completion lost its reservation')
      return receipt
    } catch (error) {
      const current = await findCodingRun(run.id)
      if (activeCodingStatuses.has(current.status) && current.question?.id === request.id && !current.question.stopRequestedAt) {
        try { await executor.cancel({ codingRun: current }) }
        catch (cleanupError) {
          const status = error instanceof CodingQuestionError ? error.questionStatus : current.question.status === 'sending' ? 'delivery_unknown' : current.question.status
          await commitCodingAgentMutation({ expectedRun: current, expectedPendingPermissionRequestIds: [], run: { ...current,
            question: { ...current.question, status }, summary: '问题会话清理未完成；请重试停止编码。' } })
          await recordActiveCleanupFailure(await findCodingRun(run.id), now(), '问题会话清理未完成；请重试停止编码。')
          throw new CodingEngineContinuationCleanupError([error, cleanupError])
        }
        const status = error instanceof CodingQuestionError ? error.questionStatus : ['answered', 'dismissed'].includes(current.question.status) ? current.question.status : 'invalidated'
        await commitCodingAgentMutation({ expectedRun: current, expectedPendingPermissionRequestIds: [], run: { ...current,
          status: 'failed', completedAt: now(), question: { ...current.question, status, settledAt: current.question.settledAt ?? now() },
          summary: error instanceof CodingQuestionError ? error.message : safeCodingFailureSummary(error, '问题续接失败；编码已停止，工作区保留。') } })
      }
      throw error
    }
  }

  async function replyCodingPermission(
    input: ReplyCodingPermissionRuntimeInput,
    recoveryDecisionAt?: string,
    matchedSessionGrantId?: string,
  ): Promise<CodingPermissionRequest> {
    const request = await findPermissionRequest(input)
    if (input.expected) assertPermissionExpected(request, input.expected)
    const sourceRun = await findCodingRun(input.codingRunId)
    if (request.status === 'superseded') throw new Error('[coding_permission_stale] 这份改动已经被新版本替代。')
    if (sourceRun.revisionInFlight) {
      if (input.decision !== 'expired') throw new Error('[revision_in_flight] 正在生成新版本，暂时不能批准或拒绝原改动。')
      for (let attempt = 0; attempt < 8; attempt++) {
        const current = await findCodingRun(input.codingRunId)
        const previous = await findPermissionRequest(input)
        if (previous.status !== 'pending') return previous
        if (!current.revisionInFlight || current.revisionInFlight.previousRequestId !== previous.id) throw new Error('[revise_state_changed] 记录已经更新。')
        const timestamp = now()
        const expired = { ...previous, status: 'expired' as const }
        const result = await commitCodingAgentMutation({ expectedRun: current, expectedPendingPermissionRequestIds: (await deps.store.listCodingPermissionRequests(current.id)).filter(r => r.status === 'pending').map(r => r.id), expectedPermissionRequests: [previous],
          run: { ...current, revisionInFlight: { ...current.revisionInFlight, previousExpired: true } }, permissionRequests: [expired],
          permissionDecisions: [{ id: idGenerator('coding-permission-decision'), requestId: previous.id, codingRunId: current.id, decidedBy: input.decidedBy, decision: 'expired', comment: '生成期间原改动的批准期限已过。', decidedAt: timestamp }] })
        if (result.committed) return expired
      }
      throw new Error('[revise_state_changed] 记录在保存时一直在变化。')
    }
    const timestamp = recoveryDecisionAt ?? now()
    const requestExpiry = Date.parse(request.expiresAt)
    const decisionTime = Date.parse(timestamp)
    if (
      input.decision !== 'expired' &&
      (!Number.isFinite(requestExpiry) || !Number.isFinite(decisionTime) || requestExpiry <= decisionTime)
    ) {
      input = {
        ...input,
        decision: 'expired',
        comment: 'Decision rejected because the exact Coding Permission had expired.',
      }
    }
    const updatedRequest: CodingPermissionRequest = {
      ...request,
      status:
        input.decision === 'approved'
          ? 'approved'
          : input.decision === 'expired'
            ? 'expired'
            : 'rejected',
    }
    const decision: CodingPermissionDecision = {
      id: idGenerator('coding-permission-decision'),
      requestId: request.id,
      codingRunId: input.codingRunId,
      decidedBy: input.decidedBy,
      decision: input.decision,
      comment: input.comment,
      decidedAt: timestamp,
      ...(input.scope ? { scope: input.scope } : {}),
      ...(matchedSessionGrantId ? { sessionGrantId: matchedSessionGrantId } : {}),
    }
    // Use the snapshot whose revision guard was checked; a later claim must fail CAS.
    const codingRun = sourceRun
    let sessionInputsDigest: string | undefined
    if (input.scope === 'session' || matchedSessionGrantId) {
      const rule = codingSessionPermissionRule(request)
      if (input.decision !== 'approved' || !rule) throw new Error('Session scope is only available for an eligible tool permission.')
      await assertExecutionContext(codingRun)
      const context = await sessionContext(codingRun)
      if (context.actorId !== input.decidedBy || !context.active) throw new Error('Session permission authority changed.')
      try { sessionInputsDigest = await grantInputsDigest(codingRun, rule) } catch (error) {
        if (!(error instanceof CommandInputsUnavailableError)) throw error
        throw new Error('This command cannot be reused for the session because its package scripts and configuration could not be checked. Approve it once instead.')
      }
      if (matchedSessionGrantId && sessionGrants.match(request, context, timestamp, sessionInputsDigest)?.id !== matchedSessionGrantId) {
        throw new Error('Session permission expired, changed or was revoked.')
      }
    }
    if (request.status === 'pending' && request.changeSetId) await changeControl.cancelReviews(codingRun.id)
    let renewedWorkflow: WorkflowRun | undefined
    if (request.replacesRequestId && input.decision === 'approved' && request.status === 'pending') {
      renewedWorkflow = await findRun(codingRun.runId)
      validateCodingWorkflowContext(renewedWorkflow, codingRun)
      if (renewedWorkflow.version !== codingRun.workflowRunVersion) {
        throw new Error('Workflow changed since the original OpenCode approval; execution was not resumed.')
      }
    }
    if (
      codingRun.engine === 'opencode-http' &&
      codingRun.status === 'waiting_permission' &&
      request.status === 'pending' &&
      (!request.origin || request.origin === 'coding_executor') &&
      input.decision === 'expired'
    ) {
      const pausedRun: CodingAgentRun = {
        ...codingRun,
        permissionPause: {
          requestId: request.id, pausedAt: timestamp,
          ...(codingRun.workflowRunVersion === undefined ? {} : { runVersion: codingRun.workflowRunVersion }),
        },
        summary: '工具审批已过期，执行已暂停。工作区保留；继续前需重新核验并审批。',
      }
      const paused = await commitCodingAgentMutation({
        expectedRun: codingRun,
        expectedPendingPermissionRequestIds: [request.id],
        expectedPermissionRequests: [request],
        run: pausedRun,
        permissionRequests: [updatedRequest],
        permissionDecisions: [decision],
        events: [{
          id: idGenerator('coding-event'), codingRunId: codingRun.id,
          runId: codingRun.runId, nodeId: codingRun.nodeId,
          sequence: await nextSequence(codingRun.id), kind: 'permission',
          message: pausedRun.summary, timestamp,
          metadata: { requestId: request.id, workspaceDisposition: 'retained', action: 'approval_paused' },
          redacted: true,
        }],
      })
      return paused.committed ? updatedRequest : await findPermissionRequest(input)
    }
    if (request.origin === 'dependency_bootstrap') {
      if (!activeCodingStatuses.has(codingRun.status) || request.status !== 'pending') {
        return request
      }

      const canResumeApprovedBootstrap =
        input.decision === 'approved' && pendingBootstrapPermissions.has(request.id)
      const terminalStatus =
        input.decision === 'expired'
          ? 'timed_out'
          : input.decision === 'rejected' || !canResumeApprovedBootstrap
            ? 'interrupted'
            : undefined
      const nextRun: CodingAgentRun = terminalStatus
        ? {
            ...codingRun,
            status: terminalStatus,
            summary:
              input.decision === 'expired'
                ? 'Dependency bootstrap permission expired; Coding Agent timed out.'
                : input.decision === 'rejected'
                  ? 'Dependency bootstrap permission was rejected; Coding Agent was interrupted.'
                  : 'Dependency bootstrap approval could not resume after restart; start a new Coding Agent run.',
            completedAt: timestamp,
          }
        : {
            ...codingRun,
            status: 'bootstrapping',
            summary: 'Dependency bootstrap approved; installing the approved dependency snapshot.',
          }
      const sequence = await nextSequence(codingRun.id)
      const permissionEvent: CodingAgentEvent = {
        id: idGenerator('coding-event'),
        codingRunId: codingRun.id,
        runId: codingRun.runId,
        nodeId: codingRun.nodeId,
        sequence,
        kind: 'permission',
        message:
          input.decision === 'approved'
            ? canResumeApprovedBootstrap
              ? 'Dependency bootstrap permission approved once.'
              : 'Dependency bootstrap approval could not resume after restart.'
            : input.decision === 'expired'
              ? 'Dependency bootstrap permission expired.'
              : 'Dependency bootstrap permission rejected.',
        timestamp,
        metadata: { requestId: request.id, origin: request.origin },
        redacted: true,
      }
      const toolResultEvent = createRelayToolResultEvent({
        codingRun: nextRun,
        request,
        timestamp,
        sequence: sequence + 1,
        decision: input.decision,
        status:
          input.decision === 'approved' && canResumeApprovedBootstrap
            ? 'continued'
            : input.decision === 'approved'
              ? 'rejected'
              : input.decision,
        outputSummary:
          input.decision === 'approved' && canResumeApprovedBootstrap
            ? 'DevFlow approved this exact dependency bootstrap once.'
            : input.decision === 'approved'
              ? 'DevFlow could not resume the approved bootstrap after restart.'
              : `DevFlow ${input.decision} the dependency bootstrap permission.`,
      })
      const committed = await commitCodingAgentMutation({
        expectedRun: codingRun,
        expectedPendingPermissionRequestIds: [request.id],
        expectedPermissionRequests: [request],
        run: nextRun,
        permissionRequests: [updatedRequest],
        permissionDecisions: [decision],
        events: [permissionEvent, toolResultEvent],
      })
      if (!committed.committed) {
        return (await deps.store.listCodingPermissionRequests(input.codingRunId)).find(
          (candidate) => candidate.id === input.requestId,
        ) ?? request
      }

      resolveBootstrapPermission(request.id, input.decision)
      if (terminalStatus) {
        const cleanup = await cleanupWorkspaceForRun(nextRun, timestamp)
        await saveEvents([
          await buildCodingExecutorTerminalEvent({
            codingRun: nextRun,
            stopReason: input.decision === 'expired' ? 'timeout' : 'cancelled',
            cleanup,
            timestamp,
          }),
        ])
      }
      return updatedRequest
    }
    if (
      request.origin === 'execution_authorization' &&
      codingRun.engine === 'opencode-http' &&
      input.decision !== 'approved'
    ) {
      if (codingRun.status !== 'waiting_permission' || request.status !== 'pending') {
        return request
      }
      const terminalStatus = input.decision === 'expired' ? 'timed_out' : 'interrupted'
      const terminalRun: CodingAgentRun = {
        ...codingRun,
        status: terminalStatus,
        summary: input.decision === 'expired'
          ? 'Execution Authorization expired; OpenCode was not started and the managed worktree was retained.'
          : 'Execution Authorization was rejected; OpenCode was not started and the managed worktree was retained.',
        completedAt: timestamp,
      }
      const permissionEvent: CodingAgentEvent = {
        id: idGenerator('coding-event'),
        codingRunId: terminalRun.id,
        runId: terminalRun.runId,
        nodeId: terminalRun.nodeId,
        sequence: await nextSequence(terminalRun.id),
        kind: 'permission',
        message: terminalRun.summary,
        timestamp,
        metadata: {
          requestId: request.id,
          origin: request.origin,
          workspaceDisposition: 'retained',
        },
        redacted: true,
      }
      const committed = await commitCodingAgentMutation({
        expectedRun: codingRun,
        expectedPendingPermissionRequestIds: [request.id],
        expectedPermissionRequests: [request],
        run: terminalRun,
        permissionRequests: [updatedRequest],
        permissionDecisions: [decision],
        events: [permissionEvent],
      })
      if (!committed.committed) {
        return (await deps.store.listCodingPermissionRequests(input.codingRunId)).find(
          (candidate) => candidate.id === input.requestId,
        ) ?? request
      }
      await saveEvents([
        await buildCodingExecutorTerminalEvent({
          codingRun: terminalRun,
          stopReason: input.decision === 'expired' ? 'timeout' : 'cancelled',
          cleanup: {
            status: 'not_required',
            reasonCode: 'workspace_retained_for_recovery',
          },
          timestamp,
        }),
      ])
      return updatedRequest
    }
    if (request.origin === 'change_acceptance') {
      if (
        codingRun.engine !== 'opencode-http' ||
        codingRun.status !== 'waiting_permission' ||
        request.status !== 'pending'
      ) {
        return request
      }

      if (input.decision === 'approved') {
        const [project, workflowRun, state] = await Promise.all([
          findProject(codingRun.projectId),
          findRun(codingRun.runId),
          deps.store.loadState(),
        ])
        validateCodingWorkflowContext(workflowRun, {
          nodeId: codingRun.nodeId,
          projectId: codingRun.projectId,
        })
        const diff = state.codingDiffArtifacts.find((candidate) => candidate.id === request.diffArtifactId)
        const evidence = state.testEvidence.find((candidate) => candidate.id === request.testEvidenceId)
        const workspace = state.managedCodingWorkspaces.find(
          (candidate) => candidate.id === request.managedWorkspaceId,
        )
        let liveDiff: Awaited<ReturnType<typeof captureWorktreeDiff>> | undefined
        if (workspace) {
          try {
            liveDiff = await (deps.captureWorkspaceDiff ?? captureWorktreeDiff)({
              worktreePath: workspace.worktreePath,
            })
          } catch (error) {
            throw new Error(
              'OpenCode Change Acceptance could not recapture the current managed-worktree diff.',
              { cause: error },
            )
          }
        }
        const liveDiffMatches = Boolean(
          liveDiff &&
          (
            diff &&
            createHash('sha256').update(liveDiff.patch, 'utf8').digest('hex') === diff.sourceDigest &&
            liveDiff.patch === diff.patch &&
            JSON.stringify([...liveDiff.changedPaths].sort()) ===
              JSON.stringify([...diff.changedPaths].sort())
          ),
        )
        const exactAuthority = Boolean(
          diff &&
          evidence &&
          workspace &&
          request.permission === 'patch' &&
          codingRun.diffArtifactId === diff.id &&
          codingRun.testEvidenceId === evidence.id &&
          codingRun.managedWorkspaceId === workspace.id &&
          diff.runId === codingRun.runId &&
          diff.nodeId === codingRun.nodeId &&
          diff.projectId === codingRun.projectId &&
          diff.sourceDigest === request.diffSourceDigest &&
          request.diffPreview === diff.patch &&
          !diff.truncated &&
          hasSupportedCodingDiffSanitization(diff) &&
          evidence.runId === codingRun.runId &&
          evidence.nodeId === codingRun.nodeId &&
          evidence.projectId === codingRun.projectId &&
          evidence.id === request.testEvidenceId &&
          evidence.status === 'passed' &&
          evidence.command === project.testCommand.trim() &&
          workspace.codingRunId === codingRun.id &&
          workspace.projectId === codingRun.projectId &&
          !workspace.deletedAt &&
          workspace.cleanupStatus !== 'deleted' &&
          liveDiffMatches &&
          JSON.stringify(diff.changedPaths) === JSON.stringify(codingRun.changedPaths)
        )
        if (!exactAuthority) {
          throw new Error('OpenCode Change Acceptance authority is stale or incomplete.')
        }
        await assertRetrievedKnowledgeBeforeCompletion(codingRun)

        const acceptingRun: CodingAgentRun = {
          ...codingRun,
          status: 'applying',
          changeAcceptanceDecisionId: decision.id,
          summary: 'Final OpenCode changes accepted; advancing the exact Workflow build once.',
        }
        const claimed = await commitCodingAgentMutation({
          expectedRun: codingRun,
          expectedPendingPermissionRequestIds: [request.id],
          expectedPermissionRequests: [request],
          run: acceptingRun,
          permissionRequests: [updatedRequest],
          permissionDecisions: [decision],
        })
        if (!claimed.committed) {
          return (await deps.store.listCodingPermissionRequests(input.codingRunId)).find(
            (candidate) => candidate.id === input.requestId,
          ) ?? request
        }

        try {
          await assertRetrievedKnowledgeBeforeCompletion(acceptingRun)
          if (!deps.completeWorkflowBuild) {
            throw new Error('Workflow build completion is unavailable')
          }
          await deps.completeWorkflowBuild({
            runId: acceptingRun.runId,
            nodeId: acceptingRun.nodeId,
            codingRunId: acceptingRun.id,
            diffId: diff!.id,
            now: timestamp,
          })
        } catch (error) {
          const detail = error instanceof Error && error.message.trim()
            ? error.message
            : 'Unknown workflow runtime error'
          await failActiveCodingRun(
            acceptingRun,
            `Workflow build completion failed after Change Acceptance: ${detail}`,
            timestamp,
            { status: 'not_required', reasonCode: 'workspace_retained_for_recovery' },
          )
          throw new Error(`Workflow build completion failed: ${detail}`, { cause: error })
        }

        const completedRun: CodingAgentRun = {
          ...acceptingRun,
          status: 'completed',
          summary: 'Final OpenCode changes accepted; canonical tests passed and the Workflow build advanced.',
          completedAt: timestamp,
        }
        const terminalEvent = await buildCodingExecutorTerminalEvent({
          codingRun: completedRun,
          stopReason: 'success',
          cleanup: {
            status: 'not_required',
            reasonCode: 'workspace_retained_for_delivery',
          },
          timestamp,
        })
        const completed = await commitCodingAgentMutation({
          expectedRun: acceptingRun,
          expectedPendingPermissionRequestIds: [],
          run: completedRun,
          events: [terminalEvent],
        })
        if (!completed.committed) {
          throw new Error('Accepted OpenCode run could not persist its terminal state safely.')
        }
        await recordCodingEvaluation(completedRun)
        return updatedRequest
      }

      const terminalStatus = input.decision === 'expired' ? 'timed_out' : 'interrupted'
      const rejectedRun: CodingAgentRun = {
        ...codingRun,
        status: terminalStatus,
        summary: input.decision === 'expired'
          ? 'Change Acceptance expired; Workflow did not advance and the managed worktree was retained.'
          : 'Final OpenCode changes were rejected; Workflow did not advance and the managed worktree was retained.',
        completedAt: timestamp,
      }
      const permissionEvent: CodingAgentEvent = {
        id: idGenerator('coding-event'),
        codingRunId: rejectedRun.id,
        runId: rejectedRun.runId,
        nodeId: rejectedRun.nodeId,
        sequence: await nextSequence(rejectedRun.id),
        kind: 'permission',
        message: rejectedRun.summary,
        timestamp,
        metadata: {
          requestId: request.id,
          origin: request.origin,
          workspaceDisposition: 'retained',
        },
        redacted: true,
      }
      const terminalEvent = await buildCodingExecutorTerminalEvent({
        codingRun: rejectedRun,
        stopReason: input.decision === 'expired' ? 'timeout' : 'cancelled',
        cleanup: {
          status: 'not_required',
          reasonCode: 'workspace_retained_for_recovery',
        },
        timestamp,
      })
      const rejected = await commitCodingAgentMutation({
        expectedRun: codingRun,
        expectedPendingPermissionRequestIds: [request.id],
        expectedPermissionRequests: [request],
        run: rejectedRun,
        permissionRequests: [updatedRequest],
        permissionDecisions: [decision],
        events: [permissionEvent, terminalEvent],
      })
      if (!rejected.committed) {
        return (await deps.store.listCodingPermissionRequests(input.codingRunId)).find(
          (candidate) => candidate.id === input.requestId,
        ) ?? request
      }
      return updatedRequest
    }
    const nativeApprovedRecovery =
      recoveryDecisionAt !== undefined &&
      executor.descriptor.id === 'coding-executor-native' &&
      input.decision === 'approved' &&
      request.status === 'approved' &&
      codingRun.status === 'waiting_permission'
    if (
      !activeCodingStatuses.has(codingRun.status) ||
      (request.status !== 'pending' && !nativeApprovedRecovery)
    ) {
      return request
    }
    const applyingRun: CodingAgentRun | undefined = input.decision === 'approved'
      ? {
          ...codingRun,
          status: 'applying',
          summary: 'Coding Permission approved; applying the exact approved change in the managed worktree.',
        }
      : undefined
    let continuationExpectedRun = applyingRun ?? codingRun
    if (!nativeApprovedRecovery) {
      const claimed = await commitCodingAgentMutation({
        expectedRun: codingRun,
        ...(renewedWorkflow ? { expectedWorkflowRun: renewedWorkflow } : {}),
        expectedPendingPermissionRequestIds: [request.id],
        expectedPermissionRequests: [request],
        ...(applyingRun ? { run: applyingRun } : {}),
        permissionRequests: [updatedRequest],
        permissionDecisions: [decision],
      })
      if (!claimed.committed) {
        return (await deps.store.listCodingPermissionRequests(input.codingRunId)).find(
          (candidate) => candidate.id === input.requestId,
        ) ?? request
      }
    } else if (applyingRun) {
      const resumed = await commitCodingAgentMutation({
        expectedRun: codingRun,
        expectedPendingPermissionRequestIds: [],
        run: applyingRun,
      })
      if (!resumed.committed) {
        return request
      }
    }

    if (input.decision === 'approved') {
      if (!codingRun.managedWorkspaceId) {
        throw new Error(`Coding Agent run has no managed workspace: ${codingRun.id}`)
      }
      const workspace = await findWorkspace(codingRun.managedWorkspaceId, codingRun.projectId)
      const project = await findProject(codingRun.projectId)
      if (executor.descriptor.id === 'coding-executor-native' && executor.descriptor.version === 2) deps.scheduleRunTimeout?.(codingRun, () => timeOutCodingRun(codingRun.id, 'Coding Agent run timed out.'))
      const continuationState = await loadExecutorContinuationState(codingRun.id)
      const authorizedStart = request.origin === 'execution_authorization'
        ? await buildAuthorizedOpenCodeStart({
            codingRun,
            project,
            workspace,
            timestamp,
          })
        : undefined
      let completed
      try {
        await assertExecutionContext(codingRun)
        if (input.scope === 'session') {
          const grant = sessionGrants.create(request, await sessionContext(codingRun), timestamp, sessionInputsDigest)
          try { await auditSessionGrant(codingRun, grant, 'created') }
          catch (error) { sessionGrants.revoke(grant.id, grant.actorId, now()); throw error }
        } else if (matchedSessionGrantId) {
          const grant = sessionGrants.list(codingRun.id).find((entry) => entry.id === matchedSessionGrantId)
          if (grant) await auditSessionGrant(codingRun, grant, 'used')
        }
        completed = await executor.continuePermission({
          requestId: codingRun.id,
          ...continuationState,
          runtimeContext: {
            request: updatedRequest,
            codingRun,
            workspace,
            project,
            now: timestamp,
            assertContextCurrent: () => assertExecutionContext(codingRun),
            ...(authorizedStart ? { authorizedStart } : {}),
            reportProviderCall: (trace) => persistProviderCallTrace(codingRun, trace),
            reportPermissionPolicyDecision: permissionPolicyReporter(codingRun),
            reportPhase: async (phase) => {
              const currentRun = await findCodingRun(codingRun.id)
              if (!activeCodingStatuses.has(currentRun.status)) {
                throw new Error('Coding Agent execution phase cannot update a terminal run.')
              }
              if (currentRun.status === phase.status) {
                continuationExpectedRun = currentRun
                return
              }
              if (phase.status === 'testing' && currentRun.status !== 'applying') {
                throw new Error(`Coding Agent cannot enter testing from ${currentRun.status}.`)
              }
              const phaseRun: CodingAgentRun = {
                ...currentRun,
                status: phase.status,
                summary: phase.summary,
              }
              const phaseCommitted = await commitCodingAgentMutation({
                expectedRun: currentRun,
                expectedPendingPermissionRequestIds: [],
                run: phaseRun,
              })
              if (!phaseCommitted.committed) {
                throw new Error(`Coding Agent ${phase.status} phase could not be persisted safely.`)
              }
              continuationExpectedRun = phaseRun
            },
          },
        })
        completed = { ...completed, codingRun: preserveCodingRunContext(completed.codingRun, codingRun) }
        if (completed.kind === 'waiting_permission') await assertRetrievedKnowledgeBeforeCompletion(codingRun)
      } catch (error) {
        const currentRun = await findCodingRun(codingRun.id)
        if (!activeCodingStatuses.has(currentRun.status)) {
          throw error
        }
        if (
          recoveryDecisionAt !== undefined &&
          executor.descriptor.id === 'coding-executor-native'
        ) {
          await failActiveCodingRun(
            currentRun,
            'Interrupted DevFlow Native continuation was recovered safely; the managed workspace was retained for inspection.',
            timestamp,
            { status: 'not_required', reasonCode: 'workspace_retained_for_recovery' },
          )
          throw error
        }
        if (error instanceof CodingEngineContinuationCleanupError) {
          await recordContinuationCleanupFailure(currentRun, timestamp)
          throw error
        }
        if (error instanceof CodingEnginePermissionRevalidationError) {
          await failActiveCodingRun(
            currentRun, error.message, timestamp,
            { status: 'not_required', reasonCode: 'workspace_retained_for_recovery' },
          )
          throw error
        }
        try {
          await executor.cancel({ codingRun: currentRun })
        } catch (cleanupError) {
          await recordContinuationCleanupFailure(currentRun, timestamp)
          throw new CodingEngineContinuationCleanupError([error, cleanupError])
        }

        const failureTimestamp = now()
        const failureSummary = await latestProviderFailureSummary(
          currentRun.id,
          safeCodingFailureSummary(error, '批准后编码执行失败。'),
        )
        const failedRun: CodingAgentRun = {
          ...currentRun,
          status: 'failed',
          summary: failureSummary,
          completedAt: failureTimestamp,
        }
        const failedEvent: CodingAgentEvent = {
          id: idGenerator('coding-event'),
          codingRunId: failedRun.id,
          runId: failedRun.runId,
          nodeId: failedRun.nodeId,
          sequence: await nextSequence(failedRun.id),
          kind: 'error',
          message: failedRun.summary,
          timestamp: failureTimestamp,
          redacted: true,
        }
        const committed = await commitCodingAgentMutation({
          expectedRun: currentRun,
          expectedPendingPermissionRequestIds: [],
          run: failedRun,
          events: [failedEvent],
        })
        if (committed.committed) {
          const cleanup = await cleanupWorkspaceForRun(failedRun, failureTimestamp)
          await saveEvents([
            await buildCodingExecutorTerminalEvent({
              codingRun: failedRun,
              stopReason: 'failure',
              cleanup,
              timestamp: failureTimestamp,
            }),
          ])
        }
        throw error
      }
      if (completed.kind === 'harness') throw new Error('A legacy permission cannot continue a protocol 2 coding session')
      if (completed.kind !== 'engine_completed') {
        await persistPausedOutcome(continuationExpectedRun, completed)
        return updatedRequest
      }
      await settleCompletedExecutorResult({
        expectedRun: continuationExpectedRun,
        completed,
        workspace,
        project,
        timestamp,
      })
    } else {
      await executor.cancel({ codingRun })
      const terminalStatus = input.decision === 'expired' ? 'timed_out' : 'interrupted'
      const sequence = await nextSequence(codingRun.id)
      const updatedRun: CodingAgentRun = {
        ...codingRun,
        status: terminalStatus,
        summary:
          input.decision === 'expired'
            ? 'Coding Agent permission expired; run timed out.'
            : `Coding Agent permission ${input.decision}; run interrupted.`,
        completedAt: timestamp,
      }
      const event: CodingAgentEvent = {
        id: idGenerator('coding-event'),
        codingRunId: updatedRun.id,
        runId: updatedRun.runId,
        nodeId: updatedRun.nodeId,
        sequence,
        kind: 'permission',
        message:
          input.decision === 'expired'
            ? 'Coding permission expired; run timed out.'
            : `Coding permission ${input.decision}; run interrupted.`,
        timestamp,
        metadata: { requestId: request.id },
        redacted: true,
      }
      const toolResultEvent = createRelayToolResultEvent({
        codingRun: updatedRun,
        request,
        timestamp,
        sequence: sequence + 1,
        decision: input.decision === 'expired' ? 'expired' : 'rejected',
        status: input.decision === 'expired' ? 'expired' : 'rejected',
        outputSummary:
          input.decision === 'expired'
            ? `DevFlow relay expired ${request.permission} permission; coding run timed out.`
            : `DevFlow relay rejected ${request.permission} permission; coding run interrupted.`,
      })
      const committed = await commitCodingAgentMutation({
        expectedRun: codingRun,
        expectedPendingPermissionRequestIds: [],
        run: updatedRun,
        events: [event, toolResultEvent],
      })
      if (committed.committed) {
        const cleanup = await cleanupWorkspaceForRun(updatedRun, timestamp)
        await saveEvents([
          await buildCodingExecutorTerminalEvent({
            codingRun: updatedRun,
            stopReason: input.decision === 'expired' ? 'timeout' : 'cancelled',
            cleanup,
            timestamp,
          }),
        ])
      }
    }

    return updatedRequest
  }

  async function recordContinuationCleanupFailure(
    codingRun: CodingAgentRun,
    timestamp: string,
  ): Promise<void> {
    if (!activeCodingStatuses.has(codingRun.status)) {
      return
    }
    const summary = 'Coding engine failed after permission approval and session cleanup did not complete.'
    const event: CodingAgentEvent = {
      id: idGenerator('coding-event'),
      codingRunId: codingRun.id,
      runId: codingRun.runId,
      nodeId: codingRun.nodeId,
      sequence: await nextSequence(codingRun.id),
      kind: 'error',
      message: summary,
      timestamp,
      metadata: { sessionCleanupStatus: 'cleanup_failed' },
      redacted: true,
    }
    await commitCodingAgentMutation({
      expectedRun: codingRun,
      expectedPendingPermissionRequestIds: [],
      events: [event],
    })
  }

  async function failActiveCodingRun(
    expectedRun: CodingAgentRun,
    summary: string,
    timestamp: string,
    cleanup: CodingExecutorTerminalResult['cleanup'],
  ): Promise<CodingAgentMutationResult> {
    const failedRun: CodingAgentRun = {
      ...expectedRun,
      status: 'failed',
      summary,
      completedAt: timestamp,
    }
    const event: CodingAgentEvent = {
      id: idGenerator('coding-event'),
      codingRunId: failedRun.id,
      runId: failedRun.runId,
      nodeId: failedRun.nodeId,
      sequence: await nextSequence(failedRun.id),
      kind: 'error',
      message: summary,
      timestamp,
      redacted: true,
    }
    const committed = await commitCodingAgentMutation({
      expectedRun,
      expectedPendingPermissionRequestIds: [],
      run: failedRun,
      events: [event],
    })
    if (committed.committed) {
      await saveEvents([
        await buildCodingExecutorTerminalEvent({
          codingRun: committed.run,
          stopReason: 'failure',
          cleanup,
          timestamp,
        }),
      ])
    }
    return committed
  }

  async function failInterruptedOpenCodeRun(
    expectedRun: CodingAgentRun,
    timestamp: string,
  ): Promise<CodingAgentMutationResult> {
    await settleInterruptedProviderCalls(expectedRun, timestamp)
    const pendingRequests = (await deps.store.listCodingPermissionRequests(expectedRun.id))
      .filter((request) => request.status === 'pending')
    const summary =
      'OpenCode execution was interrupted by desktop restart; its process and session cannot be resumed, and the managed worktree was retained for inspection.'
    const failedRun: CodingAgentRun = {
      ...expectedRun,
      status: 'failed',
      summary,
      completedAt: timestamp,
    }
    const updatedRequests = pendingRequests.map((request): CodingPermissionRequest => ({
      ...request,
      status: 'rejected',
    }))
    const decisions = pendingRequests.map((request): CodingPermissionDecision => ({
      id: idGenerator('coding-permission-decision'),
      requestId: request.id,
      codingRunId: expectedRun.id,
      decidedBy: 'devflow-recovery',
      decision: 'rejected',
      comment: 'OpenCode permission cannot be resumed after desktop restart.',
      decidedAt: timestamp,
    }))
    let sequence = await nextSequence(expectedRun.id)
    const errorEvent: CodingAgentEvent = {
      id: idGenerator('coding-event'),
      codingRunId: failedRun.id,
      runId: failedRun.runId,
      nodeId: failedRun.nodeId,
      sequence: sequence++,
      kind: 'error',
      message: summary,
      timestamp,
      metadata: {
        recoveryStatus: 'failed_with_preserved_worktree',
        workspaceDisposition: 'retained',
      },
      redacted: true,
    }
    const permissionEvents = pendingRequests.map((request) =>
      createRelayToolResultEvent({
        codingRun: failedRun,
        request,
        timestamp,
        sequence: sequence++,
        decision: 'rejected',
        status: 'rejected',
        outputSummary:
          'DevFlow rejected the stale OpenCode permission because its original process and session cannot be resumed.',
      }),
    )
    const committed = await commitCodingAgentMutation({
      expectedRun,
      expectedPendingPermissionRequestIds: pendingRequests.map((request) => request.id),
      expectedPermissionRequests: pendingRequests,
      run: failedRun,
      ...(updatedRequests.length ? { permissionRequests: updatedRequests } : {}),
      ...(decisions.length ? { permissionDecisions: decisions } : {}),
      events: [errorEvent, ...permissionEvents],
    })
    if (committed.committed) {
      await saveEvents([
        await buildCodingExecutorTerminalEvent({
          codingRun: committed.run,
          stopReason: 'failure',
          cleanup: {
            status: 'not_required',
            reasonCode: 'workspace_retained_for_recovery',
          },
          timestamp,
        }),
      ])
    }
    return committed
  }

  async function recordActiveCleanupFailure(
    expectedRun: CodingAgentRun,
    timestamp: string,
    summary: string,
  ): Promise<void> {
    const event: CodingAgentEvent = {
      id: idGenerator('coding-event'),
      codingRunId: expectedRun.id,
      runId: expectedRun.runId,
      nodeId: expectedRun.nodeId,
      sequence: await nextSequence(expectedRun.id),
      kind: 'error',
      message: summary,
      timestamp,
      metadata: { sessionCleanupStatus: 'cleanup_failed' },
      redacted: true,
    }
    await commitCodingAgentMutation({
      expectedRun,
      expectedPendingPermissionRequestIds: [],
      events: [event],
    })
  }

  const changeControl = createCodingChangeControl({
    store: deps.store, executor, now, id: idGenerator, autoReview: deps.autoChangeReview === true,
    findRun: findCodingRun, findWorkflow: findRun, findProject, findWorkspace, assertContext: assertExecutionContext,
    continuation: loadExecutorContinuationState, commit: commitCodingAgentMutation, mapEvents: mapObservableExecutorEvents,
    report: run => trace => persistProviderCallTrace(run, trace),
    publish: runId => runBestEffortNotification(() => deps.publisher?.publishChangeHistory?.(runId)),
    expire: id => timeOutCodingRun(id, '原改动的批准期限已过，这次开发已结束。'),
    schedule: run => deps.scheduleRunTimeout?.(run, () => timeOutCodingRun(run.id, 'Coding Agent run timed out.')),
    budget: async (codingRun, calls, requestedBy) => {
      const project = await findProject(codingRun.projectId), run = await findRun(codingRun.runId)
      const node = validateCodingWorkflowContext(run, codingRun)
      if (!deps.budgetGuard) throw new Error('[revise_budget_blocked] 现在核对不了预算。')
      const model = executor.modelId ?? executor.providerId
      const decision = await deps.budgetGuard({ codingRunId: codingRun.id, engine: 'native', providerId: executor.providerId, model, project, run, node, requestedBy, metered: true, ...(codingRun.budgetDecision?.approvalId ? { approvalId: codingRun.budgetDecision.approvalId } : {}),
        estimatedCost: estimateNativeCodingWorstCaseCost({ runId: run.id, nodeId: node.id, projectId: project.id, requestedBy, providerId: executor.providerId, model, timestamp: now(), providerCallLimit: calls, ...(executor.billingProvider ? { billingProvider: executor.billingProvider } : {}) }) })
      if (decision.blocksRun) throw new Error(`[revise_budget_blocked] ${decision.reason}`)
    },
  })

  return {
    async compactCodingSession(session) {
      if (!executor.harness?.compact) throw new Error('Native 编码执行器不可用。')
      const run = await findCodingRun(session.parent?.codingRunId ?? session.codingRunId)
      await deps.sessionAuthority?.(run.projectId)
      return executor.harness.compact(session.codingRunId, () => assertExecutionContext(run))
    },
    async codingHarnessCommand(command) {
      if (!executor.harness) throw new Error('This executor does not implement harness protocol 2')
      const session = await deps.store.getNativeCodingSession?.(`native-${command.codingRunId}`)
      const codingRun = await findCodingRun(session?.parent?.codingRunId ?? command.codingRunId)
      await deps.sessionAuthority?.(codingRun.projectId)
      const bundle = await executor.harness.command(command, () => assertExecutionContext(codingRun))
      if (!session?.parent) await settleHarnessResult(bundle)
      return bundle.snapshot
    },
    reviseCodingChangeSet: changeControl.reviseCodingChangeSet,
    cancelCodingRevision: changeControl.cancelCodingRevision,
    startCodingChangeReview: changeControl.startCodingChangeReview,
    cancelCodingChangeReview: changeControl.cancelCodingChangeReview,
    async ensureCodingEngine(input) {
      const project = await findProject(input.projectId)
      return executor.ensure({ project })
    },

    async listCodingAgentRuns(input = {}) {
      return deps.store.listCodingAgentRuns(input.runId)
    },

    async recoverCodingAgentRuns(include) {
      if (!deps.store.listCodingPermissionDecisions) {
        return []
      }
      const recoverNative = executor.descriptor.id === 'coding-executor-native'
      const recoverOpenCode =
        executor.descriptor.kind === 'opencode' && executor.engine === 'opencode-http'

      const recovered: CodingAgentRun[] = []
      const codingRuns = await deps.store.listCodingAgentRuns()
      for (let codingRun of codingRuns) {
        if (include && !include(codingRun)) continue
        if (deps.projectId && codingRun.projectId !== deps.projectId) continue
        if (codingRun.harness && !executor.harness) {
          if (activeCodingStatuses.has(codingRun.status) && codingRun.summary !== NATIVE_CODING_EXECUTOR_UNAVAILABLE) {
            await commitCodingAgentMutation({ expectedRun: codingRun, expectedPendingPermissionRequestIds: [], run: { ...codingRun, summary: NATIVE_CODING_EXECUTOR_UNAVAILABLE, harness: { ...codingRun.harness, status: 'paused' } } })
            recovered.push(await findCodingRun(codingRun.id))
          }
          continue
        }
        if (codingRun.harness && executor.harness) {
          const recoveredBundle = await executor.harness.recover(codingRun, () => assertExecutionContext(codingRun))
          if (recoveredBundle) { await settleHarnessResult(recoveredBundle); recovered.push(await findCodingRun(codingRun.id)) }
          continue
        }
        if (!recoverNative && !recoverOpenCode) continue
        const isOpenCodeRun = recoverOpenCode && codingRun.engine === 'opencode-http'
        const isNativeRun = recoverNative && codingRun.engine !== 'opencode-http'
        if (!isOpenCodeRun && !isNativeRun) continue
        if (isNativeRun) {
          // A restored pending request still needs normal expiry publication below.
          await settleInterruptedProviderCalls(codingRun, now())
          try { const restored = await changeControl.recover(codingRun); if (restored) codingRun = restored }
          catch { recovered.push(await findCodingRun(codingRun.id)); continue }
        }

        if (
          codingRun.status === 'waiting_input' ||
          codingRun.status === 'preparing' ||
          codingRun.status === 'running' ||
          codingRun.status === 'bootstrapping' ||
          codingRun.status === 'applying' ||
          codingRun.status === 'testing'
        ) {
          const timestamp = now()
          if (isOpenCodeRun) {
            await failInterruptedOpenCodeRun(codingRun, timestamp)
            recovered.push(await findCodingRun(codingRun.id))
            continue
          }
          await settleInterruptedProviderCalls(codingRun, timestamp)
          if (codingRun.status === 'preparing') {
            try {
              await executor.cancel({ codingRun })
            } catch {
              await recordActiveCleanupFailure(
                codingRun,
                timestamp,
                'Interrupted DevFlow Native startup could not confirm Agent Runtime cancellation.',
              )
            }
          }
          await failActiveCodingRun(
            codingRun,
            'DevFlow Native execution was interrupted; the managed workspace was retained for an explicit retry.',
            timestamp,
            { status: 'not_required', reasonCode: 'workspace_retained_for_recovery' },
          )
          recovered.push(await findCodingRun(codingRun.id))
          continue
        }
        if (codingRun.status !== 'waiting_permission') continue
        const requests = await deps.store.listCodingPermissionRequests(codingRun.id)
        if (isOpenCodeRun) {
          const pendingRequests = requests.filter((request) => request.status === 'pending')
          const controlRequest = pendingRequests.length === 1 && (
            pendingRequests[0]?.origin === 'execution_authorization' ||
            pendingRequests[0]?.origin === 'change_acceptance'
          )
            ? pendingRequests[0]
            : undefined
          if (!controlRequest) {
            await failInterruptedOpenCodeRun(codingRun, now())
            recovered.push(await findCodingRun(codingRun.id))
            continue
          }

          const timestamp = now()
          const expiresAt = Date.parse(controlRequest.expiresAt)
          const recoveryTime = Date.parse(timestamp)
          if (
            !Number.isFinite(expiresAt) ||
            !Number.isFinite(recoveryTime) ||
            expiresAt <= recoveryTime
          ) {
            await replyCodingPermission({
              requestId: controlRequest.id,
              codingRunId: codingRun.id,
              decidedBy: 'devflow-recovery',
              decision: 'expired',
              comment: 'Permission request expired while the desktop runtime was stopped.',
            }, timestamp)
            recovered.push(await findCodingRun(codingRun.id))
          } else {
            publishPermissionRequest(controlRequest)
            recovered.push(codingRun)
          }
          continue
        }

        const [decisions, continuation] = await Promise.all([
          deps.store.listCodingPermissionDecisions(codingRun.id),
          loadExecutorContinuationState(codingRun.id),
        ])
        const bootstrapRequest = requests.find(
          (candidate) =>
            candidate.origin === 'dependency_bootstrap' && candidate.status === 'pending',
        )
        if (bootstrapRequest) {
          await replyCodingPermission({
            requestId: bootstrapRequest.id,
            codingRunId: codingRun.id,
            decidedBy: 'devflow-recovery',
            decision: 'expired',
            comment: 'Dependency bootstrap approval expired when the desktop runtime restarted.',
          })
          recovered.push(await findCodingRun(codingRun.id))
          continue
        }
        const request = requests.find(
          (candidate) => candidate.id === continuation.activePermissionRequestId,
        )
        if (request?.status === 'pending') {
          if (Date.parse(request.expiresAt) <= Date.parse(now())) {
            await replyCodingPermission({
              requestId: request.id,
              codingRunId: codingRun.id,
              decidedBy: 'devflow-recovery',
              decision: 'expired',
              comment: 'Permission request expired while the desktop runtime was stopped.',
            })
            recovered.push(await findCodingRun(codingRun.id))
          } else {
            publishPermissionRequest(request)
            recovered.push(codingRun)
          }
          continue
        }
        if (!request || request.status !== 'approved') continue
        const approvedDecisions = decisions.filter(
          (decision) =>
            decision.requestId === request.id && decision.decision === 'approved',
        )
        if (approvedDecisions.length !== 1) continue
        const decision = approvedDecisions[0]!
        try {
          await replyCodingPermission({
            requestId: request.id,
            codingRunId: codingRun.id,
            decidedBy: decision.decidedBy,
            decision: 'approved',
            comment: decision.comment,
          }, decision.decidedAt)
        } catch {
          // The continuation path records a safe terminal failure before surfacing an error.
        }
        recovered.push(await findCodingRun(codingRun.id))
      }
      return recovered
    },

    async runCodingAgent(input) {
      const run = await findRun(input.runId)
      const node = validateCodingWorkflowContext(run, input)
      const originalUserInstruction = input.userInstruction
      const retry = input.context ? await resolveCodingRetryContext({ run, nodeId: node.id, context: input.context, userInstruction: input.userInstruction }, deps.store) : undefined
      if (retry) input = { ...input, userInstruction: retry.userInstruction }
      const project = await findProject(input.projectId)
      const requiredCapabilities = requiredCapabilitiesForExecutor(executor)
      selectCodingExecutor({
        descriptors: [executor.descriptor],
        executorId: executor.descriptor.id,
        executorVersion: executor.descriptor.version,
        requiredCapabilities,
      })
      const existingCodingRuns = await deps.store.listCodingAgentRuns()
      const active = findActiveCodingRun(existingCodingRuns, input.projectId)
      if (active) {
        throw new Error(`Coding Agent run already active for this project: ${active.id}`)
      }

      if (executor.engine === 'not-configured') {
        await executor.ensure({ project })
        throw new Error('Coding Agent engine did not report a configured runtime after ensure.')
      }
      const configuredEngine = executor.engine
      const billingMode = executor.billing ?? (configuredEngine === 'fake' ? 'no_cost' : 'opaque')
      const metered = billingMode === 'metered'
      const opaqueBilling = billingMode === 'opaque' || billingMode === 'subscription'
      if (configuredEngine === 'opencode-http') {
        const scopedRunCount = countOpenCodeAttempts(existingCodingRuns, { runId: run.id, nodeId: node.id, projectId: project.id })
        if (input.additionalAttemptAfterCount !== undefined && (
          !Number.isSafeInteger(input.additionalAttemptAfterCount) ||
          input.additionalAttemptAfterCount !== scopedRunCount || scopedRunCount < maxOpaqueOpenCodeRunsPerWorkflowNode
        )) throw new Error('OpenCode additional-attempt authorization is stale or invalid; refresh the attempt history.')
        if (scopedRunCount >= maxOpaqueOpenCodeRunsPerWorkflowNode && input.additionalAttemptAfterCount === undefined) {
          throw new Error(
            `OpenCode ${billingMode} run limit reached for this Workflow Run and node ` +
            `(${scopedRunCount}/${maxOpaqueOpenCodeRunsPerWorkflowNode}); no worktree or Provider call was started.`,
          )
        }
      } else if (input.additionalAttemptAfterCount !== undefined) {
        throw new Error('Additional OpenCode attempt authorization cannot be used for another executor.')
      }
      const providerId = executor.providerId
      const codingRunId = idGenerator('coding-run')
      const briefContext = await loadCodingBriefContext(run, node)
      const recallQuery = buildCodingMemoryQuery({
        run, node, userInstruction: input.userInstruction, artifacts: briefContext.upstreamArtifacts,
      })
      const retrievedKnowledge = await deps.prepareRetrievedKnowledge?.({
        projectId: project.id, userId: input.requestedBy, stage: node.stage, query: recallQuery,
      })
      const memoryRequest = [run.request, originalUserInstruction, retry?.userReason ?? ''].filter(text => text.trim()).join('\n')
      const experience = executor.descriptor.kind === 'native' && executor.descriptor.version === 3
        ? experienceIntent(memoryRequest) : undefined
      const recalled = await recallCodingMemory({
        store: deps.store, run, codingRunId, userId: input.requestedBy,
        query: recallQuery,
        ...(experience && { experience }),
        // Only the user's own words are split; the node and approved titles stay in the whole query.
        intents: splitRecallIntents(memoryRequest),
        now: now(),
      })
      const model = executor.modelId ?? providerId
      const assembleBrief = () => buildWithCodingMemory(recalled, (memoryContext) => buildCodingBrief({
        run,
        node,
        project,
        ...(executor.descriptor.kind === 'native' && executor.descriptor.version === 3 ? { executionModel: 'native-harness-v3' as const } : {}),
        ...briefContext,
        ...(retrievedKnowledge ? { retrievedKnowledge } : {}),
        maxContextBytes: CODING_BRIEF_MAX_BYTES,
        memoryContext,
        userInstruction: input.userInstruction,
        ...codingBriefWorkspace,
        ...(input.remediationPlan ? { remediationPlan: input.remediationPlan } : {}),
        ...(input.retryAttempt ? { retryAttempt: input.retryAttempt } : {}),
      }))
      let assembled: ReturnType<typeof assembleBrief>
      try {
        assembled = assembleBrief()
      } catch (error) {
        if (!existingCodingRuns.some(attempt => attempt.runId === run.id) && !briefContext.testEvidence.length) {
          await recordBriefOverflow(deps.store, run, briefContext.upstreamArtifacts, error, now())
        }
        throw error
      }
      const { brief: canonicalBrief, memory: briefMemory } = assembled
      const contextReceipt = {
        stateVersion: 1 as const, runId: run.id, nodeId: node.id, runVersion: run.version,
        runtimeId: briefMemory.runtimeId, scope: briefMemory.scope,
        promptDigest: codingPromptDigest(canonicalBrief.prompt), memories: briefMemory.memories,
        omittedMemoryCount: briefMemory.omittedMemoryCount, compaction: canonicalBrief.compaction!,
        ...(canonicalBrief.knowledgeContext ? { knowledgeContext: canonicalBrief.knowledgeContext } : {}),
      }
      const estimatedCost = metered && executor.descriptor.kind === 'native'
        ? estimateNativeCodingWorstCaseCost({
            runId: run.id,
            nodeId: node.id,
            projectId: project.id,
            requestedBy: input.requestedBy,
            providerId,
            model,
            ...(executor.billingProvider
              ? { billingProvider: executor.billingProvider }
              : {}),
            timestamp: now(),
          })
        : estimateCodingRuntimeCost({
            engine: configuredEngine,
            providerId,
            model,
            ...(executor.billingProvider
              ? { billingProvider: executor.billingProvider }
              : {}),
            prompt: canonicalBrief.prompt,
            runId: run.id,
            nodeId: node.id,
            projectId: project.id,
            userId: input.requestedBy,
            timestamp: now(),
            noCost: !metered,
          })
      const budgetDecision = opaqueBilling
        ? {
            status: 'disabled',
            blocksRun: false,
            currentSpendUsd: 0,
            projectedCostUsd: 0,
            reason: `OpenCode billing is ${billingMode}; token and dollar usage remain unknown, so DevFlow enforces non-dollar runtime limits instead.`,
          } satisfies BudgetGuardDecision
        : deps.budgetGuard
        ? await deps.budgetGuard({
            codingRunId,
            engine: configuredEngine,
            providerId,
            model,
            project,
            run,
            node,
            requestedBy: input.requestedBy,
            estimatedCost,
            metered,
            ...(input.runtimeBudgetApprovalId?.trim()
              ? { approvalId: input.runtimeBudgetApprovalId.trim() }
              : {}),
          })
        : !metered
          ? {
              status: 'disabled',
              blocksRun: false,
              currentSpendUsd: 0,
              projectedCostUsd: estimatedCost.costUsd,
              reason: 'Runtime budget guard is skipped for a verified no-cost provider run.',
            } satisfies BudgetGuardDecision
          : {
              status: 'unavailable',
              blocksRun: true,
              currentSpendUsd: 0,
              projectedCostUsd: estimatedCost.costUsd,
              reason: 'Runtime budget guard is unavailable for this paid provider run.',
            } satisfies BudgetGuardDecision

      if (budgetDecision.blocksRun) {
        const timestamp = now()
        const safeBudgetDecision = {
          ...budgetDecision,
          reason: redactSensitiveText(budgetDecision.reason).value,
        }
        const summary = safeBudgetDecision.status === 'requires_lead_approval'
          ? `Runtime budget requires lead approval before calling ${configuredEngine}; the paid provider was not called. ${safeBudgetDecision.reason}`
          : safeBudgetDecision.status === 'unavailable'
            ? `Authoritative runtime budget decision is unavailable before calling ${configuredEngine}; the paid provider was not called. ${safeBudgetDecision.reason}`
            : `Runtime budget blocked the call to ${configuredEngine}; the paid provider was not called. ${safeBudgetDecision.reason}`
        const blockedRun: CodingAgentRun = {
          id: codingRunId,
          runId: run.id,
          nodeId: node.id,
          projectId: project.id,
          requestedBy: input.requestedBy,
          providerId,
          engine: configuredEngine,
          ...(deps.executorConfigVersion === undefined ? {} : { configVersion: deps.executorConfigVersion }),
          status: 'failed',
          branchName: run.branchName,
          userInstruction: input.userInstruction.trim(),
          prompt: canonicalBrief.prompt,
          summary,
          changedPaths: [],
          startedAt: timestamp,
          completedAt: timestamp,
          ...(!opaqueBilling ? { runtimeCostSummary: estimatedCost } : {}),
          budgetDecision: safeBudgetDecision,
          redacted: true,
        }
        const event: CodingAgentEvent = {
          id: idGenerator('coding-event'),
          codingRunId: blockedRun.id,
          runId: blockedRun.runId,
          nodeId: blockedRun.nodeId,
          sequence: 1,
          kind: 'error',
          message: blockedRun.summary,
          timestamp,
          metadata: {
            budgetStatus: safeBudgetDecision.status,
            projectedCostUsd: safeBudgetDecision.projectedCostUsd,
            limitUsd: safeBudgetDecision.limitUsd,
            approvalRequiredRole: safeBudgetDecision.approvalRequiredRole,
          },
          redacted: true,
        }
        await saveCodingRun(blockedRun)
        await saveEvents([event])
        await saveEvents([
          await buildCodingExecutorTerminalEvent({
            codingRun: blockedRun,
            stopReason: 'policy_denied',
            cleanup: {
              status: 'not_required',
              reasonCode: 'side_effects_not_started',
            },
            timestamp,
          }),
        ])
        return {
          codingRun: blockedRun,
          state: await deps.store.loadState(),
        }
      }
      const reservationTimestamp = now()
      const reservationRun: CodingAgentRun = {
        ...(retry ? { retryOf: retry.retryOf } : {}),
        contextReceipt,
        id: codingRunId,
        runId: run.id,
        nodeId: node.id,
        projectId: project.id,
        requestedBy: input.requestedBy,
        providerId,
        engine: configuredEngine,
        ...(deps.executorConfigVersion === undefined ? {} : { configVersion: deps.executorConfigVersion }),
        status: 'preparing',
        branchName: run.branchName,
        userInstruction: input.userInstruction.trim(),
        prompt: canonicalBrief.prompt,
        summary: 'Preparing a managed Coding Agent run.',
        ...(configuredEngine === 'opencode-http' ? { workflowRunVersion: run.version } : {}),
        ...(input.additionalAttemptAfterCount === undefined ? {} : {
          additionalAttemptAuthorization: {
            afterAttemptCount: input.additionalAttemptAfterCount,
            authorizedBy: input.requestedBy,
            authorizedAt: reservationTimestamp,
          },
        }),
        changedPaths: [],
        startedAt: reservationTimestamp,
        ...(!opaqueBilling ? { runtimeCostSummary: estimatedCost } : {}),
        budgetDecision,
        redacted: true,
      }
      const reservation = await deps.store.reserveCodingAgentRun(reservationRun, { maxOpenCodeAttempts: maxOpaqueOpenCodeRunsPerWorkflowNode })
      if (!reservation.reserved) {
        throw new Error(`Coding Agent run already active for this project: ${reservation.run.id}`)
      }
      runBestEffortNotification(() => deps.publisher?.publishRunStatus(reservationRun))

      try {
        await assertExecutionContext(reservationRun)
        await executor.ensure({ project })
      } catch (error) {
        await failActiveCodingRun(
          reservationRun,
          'Coding engine readiness failed before the managed run started.',
          reservationTimestamp,
          { status: 'not_required', reasonCode: 'side_effects_not_started' },
        )
        throw error
      }

      let workspace: ManagedCodingWorkspace
      try {
        await assertExecutionContext(reservationRun)
        workspace = await createWorkspace({
          project,
          codingRunId,
          runId: run.id,
          nodeId: node.id,
          ...(deps.worktreeRoot ? { worktreeRoot: deps.worktreeRoot } : {}),
        })
      } catch (error) {
        await failActiveCodingRun(
          reservationRun,
          'Managed coding workspace creation failed.',
          reservationTimestamp,
          { status: 'not_required', reasonCode: 'workspace_not_registered' },
        )
        throw error
      }
      const workspacePreparingRun: CodingAgentRun = {
        ...reservationRun,
        managedWorkspaceId: workspace.id,
        branchName: workspace.branchName,
      }
      try {
        await deps.store.saveManagedCodingWorkspace(workspace)
      } catch (error) {
        let cleaned: ManagedCodingWorkspace
        let cleanupFailure: unknown
        try {
          cleaned = await deleteWorkspace(workspace)
        } catch (caughtCleanupFailure) {
          cleanupFailure = caughtCleanupFailure
          cleaned = {
            ...workspace,
            cleanupStatus: 'cleanup_failed',
            cleanupError: cleanupErrorSummary(caughtCleanupFailure),
          }
        }
        const cleanupStatus = cleaned.cleanupStatus ?? (cleaned.deletedAt ? 'deleted' : 'active')
        if (cleanupStatus !== 'deleted' && !cleanupFailure) {
          cleanupFailure = new Error('Managed coding workspace cleanup failed.')
          cleaned = {
            ...cleaned,
            cleanupStatus: 'cleanup_failed',
            cleanupError: cleaned.cleanupError ?? 'Managed coding workspace cleanup failed.',
          }
        }
        let recoveryRun = reservationRun
        let recoveryFailure: unknown
        try {
          await deps.store.saveManagedCodingWorkspace(cleaned)
          const linked = await commitCodingAgentMutation({
            expectedRun: reservationRun,
            expectedPendingPermissionRequestIds: [],
            run: workspacePreparingRun,
          })
          if (linked.committed) {
            recoveryRun = workspacePreparingRun
          } else {
            recoveryFailure = new Error('Coding Agent reservation changed during workspace recovery.')
          }
        } catch (caughtRecoveryFailure) {
          recoveryFailure = caughtRecoveryFailure
        }
        if (cleanupStatus !== 'deleted') {
          await recordActiveCleanupFailure(
            recoveryRun,
            reservationTimestamp,
            'Managed coding workspace registration and cleanup did not complete.',
          )
          throw new AggregateError(
            [error, cleanupFailure, recoveryFailure].filter((failure) => failure !== undefined),
            'coding workspace registration failed and cleanup did not complete',
          )
        }
        await failActiveCodingRun(
          recoveryRun,
          'Managed coding workspace registration failed.',
          reservationTimestamp,
          { status: 'completed', reasonCode: null },
        )
        if (recoveryFailure) {
          throw new AggregateError(
            [error, recoveryFailure],
            'coding workspace registration failed after physical cleanup',
          )
        }
        throw error
      }
      let workspaceLinked: CodingAgentMutationResult
      try {
        workspaceLinked = await commitCodingAgentMutation({
          expectedRun: reservationRun,
          expectedPendingPermissionRequestIds: [],
          run: workspacePreparingRun,
        })
      } catch (linkError) {
        let cleaned: ManagedCodingWorkspace
        let cleanupFailure: unknown
        try {
          cleaned = await deleteWorkspace(workspace)
        } catch (error) {
          cleanupFailure = error
          cleaned = {
            ...workspace,
            cleanupStatus: 'cleanup_failed',
            cleanupError: cleanupErrorSummary(error),
          }
        }
        let cleanupPersistenceFailure: unknown
        try {
          await deps.store.saveManagedCodingWorkspace(cleaned)
        } catch (error) {
          cleanupPersistenceFailure = error
        }
        const cleanupStatus = cleaned.cleanupStatus ?? (cleaned.deletedAt ? 'deleted' : 'active')
        if (cleanupStatus === 'deleted') {
          const currentRun = await findCodingRun(reservationRun.id)
          if (activeCodingStatuses.has(currentRun.status)) {
            await failActiveCodingRun(
              currentRun,
              'Managed coding workspace registration failed.',
              reservationTimestamp,
              { status: 'completed', reasonCode: null },
            )
          }
          if (cleanupPersistenceFailure) {
            throw new AggregateError(
              [linkError, cleanupPersistenceFailure],
              'coding workspace link failed after physical cleanup',
            )
          }
          throw linkError
        }
        let recoveryFailure: unknown
        try {
          const recovered = await commitCodingAgentMutation({
            expectedRun: reservationRun,
            expectedPendingPermissionRequestIds: [],
            run: workspacePreparingRun,
          })
          if (recovered.committed) {
            await recordActiveCleanupFailure(
              workspacePreparingRun,
              reservationTimestamp,
              'Managed coding workspace registration and cleanup did not complete.',
            )
          } else {
            recoveryFailure = new Error('Coding Agent reservation changed during workspace recovery.')
          }
        } catch (error) {
          recoveryFailure = error
        }
        throw new AggregateError(
          [linkError, cleanupFailure, cleanupPersistenceFailure, recoveryFailure].filter(
            (failure) => failure !== undefined,
          ),
          'coding workspace link and cleanup did not complete',
        )
      }
      if (!workspaceLinked.committed) {
        let cleaned: ManagedCodingWorkspace
        let cleanupFailure: unknown
        try {
          cleaned = await deleteWorkspace(workspace)
        } catch (error) {
          cleanupFailure = error
          cleaned = {
            ...workspace,
            cleanupStatus: 'cleanup_failed',
            cleanupError: cleanupErrorSummary(error),
          }
        }
        await deps.store.saveManagedCodingWorkspace(cleaned)
        if ((cleaned.cleanupStatus ?? (cleaned.deletedAt ? 'deleted' : 'active')) !== 'deleted') {
          throw new AggregateError(
            [
              new Error('Coding Agent reservation changed before workspace registration completed'),
              cleanupFailure ?? new Error('Managed coding workspace cleanup failed.'),
            ],
            'coding reservation changed and workspace cleanup did not complete',
          )
        }
        throw new Error('Coding Agent reservation changed before workspace registration completed')
      }
      let executorReadyRun = workspacePreparingRun
      if (
        executor.descriptor.id === 'coding-executor-native' &&
        deps.runDependencyBootstrap
      ) {
        let prepared: { codingRun: CodingAgentRun; canContinue: boolean }
        try {
          prepared = await runCodingBootstrap({
            codingRun: workspacePreparingRun,
            project,
            workspace,
            timestamp: reservationTimestamp,
          })
        } catch (error) {
          await failActiveCodingRun(
            workspacePreparingRun,
            'Dependency bootstrap failed before DevFlow Native started.',
            reservationTimestamp,
            { status: 'not_required', reasonCode: 'workspace_retained_for_recovery' },
          )
          throw error
        }
        const bootstrapEvidence = prepared.codingRun.bootstrapEvidenceId
          ? (await deps.store.listDependencyBootstrapEvidence(prepared.codingRun.id)).find(
              (evidence) => evidence.id === prepared.codingRun.bootstrapEvidenceId,
            )
          : undefined
        const needsApproval = bootstrapEvidence?.status === 'needs_approval'
        const bootstrapPermission = needsApproval
          ? createBootstrapPermissionRequest({
              codingRun: prepared.codingRun,
              evidence: bootstrapEvidence,
              timestamp: reservationTimestamp,
            })
          : undefined
        const permissionEvent: CodingAgentEvent | undefined = bootstrapPermission
          ? {
              id: idGenerator('coding-event'),
              codingRunId: prepared.codingRun.id,
              runId: prepared.codingRun.runId,
              nodeId: prepared.codingRun.nodeId,
              sequence: await nextSequence(prepared.codingRun.id),
              kind: 'permission',
              message: 'Dependency bootstrap requires one-time human approval.',
              timestamp: reservationTimestamp,
              metadata: {
                requestId: bootstrapPermission.id,
                origin: bootstrapPermission.origin,
                permission: bootstrapPermission.permission,
              },
              redacted: true,
            }
          : undefined
        const permissionDecision = bootstrapPermission
          ? waitForBootstrapPermission(bootstrapPermission.id)
          : undefined
        const terminalEvent = !prepared.canContinue && !needsApproval
          ? await buildCodingExecutorTerminalEvent({
              codingRun: prepared.codingRun,
              stopReason: 'failure',
              cleanup: {
                status: 'not_required',
                reasonCode: 'workspace_retained_for_recovery',
              },
              timestamp: reservationTimestamp,
            })
          : undefined
        const bootstrapCommitted = await commitCodingAgentMutation({
          expectedRun: workspacePreparingRun,
          expectedPendingPermissionRequestIds: [],
          run: prepared.codingRun,
          ...(bootstrapPermission ? { permissionRequests: [bootstrapPermission] } : {}),
          ...(permissionEvent || terminalEvent
            ? {
                events: [permissionEvent, terminalEvent].filter(
                  (event): event is CodingAgentEvent => Boolean(event),
                ),
              }
            : {}),
        })
        if (!bootstrapCommitted.committed) {
          if (bootstrapPermission) {
            resolveBootstrapPermission(bootstrapPermission.id, 'rejected')
          }
          const cleanup = await cleanupWorkspaceForRun(
            bootstrapCommitted.run ?? workspacePreparingRun,
            reservationTimestamp,
          )
          if (bootstrapCommitted.run && activeCodingStatuses.has(bootstrapCommitted.run.status)) {
            await failActiveCodingRun(
              bootstrapCommitted.run,
              'DevFlow Native dependency bootstrap could not be persisted safely.',
              reservationTimestamp,
              cleanup,
            )
          }
          throw new Error('DevFlow Native dependency bootstrap could not be persisted safely.')
        }
        executorReadyRun = prepared.codingRun
        if (bootstrapPermission && bootstrapEvidence && permissionDecision) {
          const decided = await permissionDecision
          const currentRun = await findCodingRun(prepared.codingRun.id)
          if (decided !== 'approved' || !activeCodingStatuses.has(currentRun.status)) {
            return {
              codingRun: currentRun,
              state: await deps.store.loadState(),
            }
          }
          const approvedTimestamp = now()
          let approvedBootstrap: { codingRun: CodingAgentRun; canContinue: boolean }
          try {
            approvedBootstrap = await runCodingBootstrap({
              codingRun: currentRun,
              project,
              workspace,
              timestamp: approvedTimestamp,
              approvedNonFrozenInstall: {
                command: bootstrapEvidence.command,
                dependencyHash: bootstrapEvidence.dependencyHash,
              },
            })
          } catch (error) {
            await failActiveCodingRun(
              currentRun,
              'Approved dependency bootstrap failed before DevFlow Native started.',
              approvedTimestamp,
              { status: 'not_required', reasonCode: 'workspace_retained_for_recovery' },
            )
            throw error
          }
          const approvedTerminalEvent = approvedBootstrap.canContinue
            ? undefined
            : await buildCodingExecutorTerminalEvent({
                codingRun: approvedBootstrap.codingRun,
                stopReason: 'failure',
                cleanup: {
                  status: 'not_required',
                  reasonCode: 'workspace_retained_for_recovery',
                },
                timestamp: approvedTimestamp,
              })
          const approvedCommitted = await commitCodingAgentMutation({
            expectedRun: currentRun,
            expectedPendingPermissionRequestIds: [],
            run: approvedBootstrap.codingRun,
            ...(approvedTerminalEvent ? { events: [approvedTerminalEvent] } : {}),
          })
          if (!approvedCommitted.committed) {
            const cleanup = await cleanupWorkspaceForRun(
              approvedCommitted.run ?? currentRun,
              approvedTimestamp,
            )
            if (approvedCommitted.run && activeCodingStatuses.has(approvedCommitted.run.status)) {
              await failActiveCodingRun(
                approvedCommitted.run,
                'Approved dependency bootstrap could not be persisted safely.',
                approvedTimestamp,
                cleanup,
              )
            }
            throw new Error('Approved dependency bootstrap could not be persisted safely.')
          }
          executorReadyRun = approvedBootstrap.codingRun
          if (!approvedBootstrap.canContinue) {
            return {
              codingRun: approvedBootstrap.codingRun,
              state: await deps.store.loadState(),
            }
          }
        }
        if (!prepared.canContinue && !bootstrapPermission) {
          return {
            codingRun: executorReadyRun,
            state: await deps.store.loadState(),
          }
        }
      }
      const engineBriefContext = {
        upstreamArtifacts: briefContext.upstreamArtifacts,
        knowledgeReferences: briefContext.knowledgeReferences,
        governanceChecks: briefContext.governanceChecks,
        gateDecisions: briefContext.gateDecisions,
        testEvidence: briefContext.testEvidence,
      }
      const currentPolicy = await deps.store.getPolicySnapshot?.(project.id)
      const policyVersion = currentPolicy?.version ?? input.remediationPlan?.policyVersion ?? 1
      if (
        input.remediationPlan &&
        input.remediationPlan.policyVersion !== policyVersion
      ) {
        throw new Error('Coding Executor policy authority is stale.')
      }
      const executorRequest = parseCodingExecutorRequest({
        stateVersion: CODING_EXECUTOR_CONTRACT_VERSION,
        id: codingRunId,
        executor: {
          id: executor.descriptor.id,
          version: executor.descriptor.version,
        },
        scope: {
          organizationId: null,
          projectId: null,
          userId: input.requestedBy,
          sessionId: `coding-session-${codingRunId}`,
          localProjectId: project.id,
          managedWorkspaceId: workspace.id,
        },
        authority: {
          runId: run.id,
          nodeId: node.id,
          runVersion: run.version,
          policyVersion,
        },
        objectiveDigest: createHash('sha256')
          .update(input.userInstruction.trim(), 'utf8')
          .digest('hex'),
        contextDigest: createHash('sha256')
          .update(canonicalBrief.prompt, 'utf8')
          .digest('hex'),
        requiredCapabilities,
        budget: {
          maxTokens: executor.harness ? 10_000_000 : estimatedCost.inputTokens + estimatedCost.outputTokens,
          maxCostUsd: budgetDecision.limitUsd ?? budgetDecision.projectedCostUsd,
        },
        expectedCheckpointVersion: 0,
        requestedAt: reservationTimestamp,
        deadline: new Date(Date.parse(reservationTimestamp) + 15 * 60_000).toISOString(),
      })
      const selection = {
        stateVersion: CODING_EXECUTOR_CONTRACT_VERSION,
        id: executor.descriptor.id,
        version: executor.descriptor.version,
        kind: executor.descriptor.kind,
        capabilities: executor.descriptor.capabilities.join(','),
        requestId: executorRequest.id,
        objectiveDigest: executorRequest.objectiveDigest,
        contextDigest: executorRequest.contextDigest,
      }
      const selectionEvent: CodingAgentEvent = {
        id: idGenerator('coding-event'),
        codingRunId,
        runId: run.id,
        nodeId: node.id,
        sequence: await nextSequence(codingRunId),
        kind: 'status',
        message: 'Coding Executor capability selection accepted.',
        timestamp: reservationTimestamp,
        metadata: {
          codingExecutorEventType: 'started',
          executionContext: {
            promptDigest: contextReceipt.promptDigest, memoryCount: contextReceipt.memories.length,
            omittedMemoryCount: contextReceipt.omittedMemoryCount, compaction: contextReceipt.compaction,
            ...(contextReceipt.knowledgeContext
              ? { knowledgeContext: describeKnowledgeContextManifest(contextReceipt.knowledgeContext) }
              : {}),
          },
          codingExecutorRequestId: executorRequest.id,
          codingExecutorSelection: selection,
          ...(reservationRun.additionalAttemptAuthorization ? { additionalAttemptAuthorization: reservationRun.additionalAttemptAuthorization } : {}),
        },
        redacted: true,
      }
      const selectionCommitted = await commitCodingAgentMutation({
        expectedRun: executorReadyRun,
        expectedPendingPermissionRequestIds: [],
        events: [selectionEvent],
      })
      if (!selectionCommitted.committed) {
        const cleanup = await cleanupWorkspaceForRun(
          executorReadyRun,
          reservationTimestamp,
        )
        await failActiveCodingRun(
          executorReadyRun,
          'Coding Executor selection could not be persisted safely.',
          reservationTimestamp,
          cleanup,
        )
        throw new Error('Coding Executor selection could not be persisted safely.')
      }
      let bundle
      try {
        await assertExecutionContext(executorReadyRun)
        bundle = await executor.start({
          request: executorRequest,
          runtimeContext: {
            id: codingRunId,
            run,
            node,
            project,
            workspace,
            requestedBy: input.requestedBy,
            providerId,
            userInstruction: input.userInstruction,
            now: reservationTimestamp,
            ...engineBriefContext,
            brief: canonicalBrief,
            assertContextCurrent: () => assertExecutionContext(executorReadyRun),
            ...(input.remediationPlan ? { remediationPlan: input.remediationPlan } : {}),
            ...(input.retryAttempt ? { retryAttempt: input.retryAttempt } : {}),
            reportProviderCall: (trace) => persistProviderCallTrace(executorReadyRun, trace),
            reportPermissionPolicyDecision: permissionPolicyReporter(executorReadyRun),
          },
        })
        bundle = { ...bundle, codingRun: preserveCodingRunContext(bundle.codingRun, executorReadyRun) }
        await assertRetrievedKnowledgeBeforeCompletion(executorReadyRun)
      } catch (error) {
        if (error instanceof CodingEngineStartupCleanupError) {
          await deps.store.saveManagedCodingWorkspace({
            ...workspace,
            cleanupStatus: 'cleanup_failed',
            cleanupError: 'Coding engine session cleanup did not complete; manual cleanup is required.',
          })
          await recordActiveCleanupFailure(
            executorReadyRun,
            reservationTimestamp,
            'Coding engine failed to start and session cleanup did not complete.',
          )
          throw error
        }

        const failureTimestamp = now()
        const failureSummary = await latestProviderFailureSummary(
          executorReadyRun.id,
          '编码执行未能启动。',
        )
        let cleaned: ManagedCodingWorkspace
        try {
          cleaned = await deleteWorkspace(workspace)
        } catch (cleanupError) {
          cleaned = {
            ...workspace,
            cleanupStatus: 'cleanup_failed',
            cleanupError: cleanupErrorSummary(cleanupError),
          }
        }
        if (cleaned.cleanupStatus === 'cleanup_failed' && cleaned.cleanupError) {
          cleaned = { ...cleaned, cleanupError: cleanupErrorSummary(cleaned.cleanupError) }
        }
        await deps.store.saveManagedCodingWorkspace(cleaned)
        if ((cleaned.cleanupStatus ?? (cleaned.deletedAt ? 'deleted' : 'active')) !== 'deleted') {
          await recordActiveCleanupFailure(
            executorReadyRun,
            failureTimestamp,
            'Coding engine failed to start and workspace cleanup did not complete.',
          )
          throw new AggregateError(
            [error, new Error('Managed coding workspace cleanup failed.')],
            'coding engine failed to start and workspace cleanup did not complete',
          )
        }
        await failActiveCodingRun(
          executorReadyRun,
          failureSummary,
          failureTimestamp,
          { status: 'completed', reasonCode: null },
        )
        throw error
      }
      if (bundle.kind === 'harness') {
        await settleHarnessResult(bundle)
        return { codingRun: await findCodingRun(codingRunId), state: await deps.store.loadState() }
      }
      if (bundle.kind === 'engine_completed') {
        const providerReportedCost = bundle.codingRun.runtimeCostSummary?.source === 'provider_reported'
          ? bundle.codingRun.runtimeCostSummary
          : undefined
        const runtimeCostSummary = providerReportedCost ?? (!opaqueBilling ? estimatedCost : undefined)
        const completed: CodingExecutorCompletedResult = {
          ...bundle,
          codingRun: {
            ...bundle.codingRun,
            ...(executorReadyRun.bootstrapEvidenceId
              ? { bootstrapEvidenceId: executorReadyRun.bootstrapEvidenceId }
              : {}),
            ...(runtimeCostSummary ? { runtimeCostSummary } : {}),
            budgetDecision,
          },
        }
        const settled = await settleCompletedExecutorResult({
          expectedRun: executorReadyRun,
          completed,
          workspace,
          project,
          timestamp: reservationTimestamp,
        })
        if (!settled) {
          await executor.cancel({ codingRun: completed.codingRun })
          const currentRun = await findCodingRun(codingRunId)
          if (activeCodingStatuses.has(currentRun.status)) {
            const cleanup = await cleanupWorkspaceForRun(currentRun, reservationTimestamp)
            await failActiveCodingRun(
              currentRun,
              'Coding Executor completion could not be persisted safely.',
              reservationTimestamp,
              cleanup,
            )
            throw new Error('Coding Executor completion could not be persisted safely.')
          }
        }
        const currentRun = await findCodingRun(codingRunId)
        return {
          codingRun: currentRun,
          state: await deps.store.loadState(),
        }
      }
      if (bundle.kind === 'waiting_input') {
        await persistPausedOutcome(executorReadyRun, bundle)
        return { codingRun: await findCodingRun(codingRunId), state: await deps.store.loadState() }
      }
      let startupRun: CodingAgentRun
      let bundleCommitted: CodingAgentMutationResult
      try {
        const startupEvents = (await mapObservableExecutorEvents(
          executorRequest.id,
          bundle.events,
        )).map((event) =>
          event.kind === 'permission'
            ? {
                ...event,
                metadata: { ...event.metadata, codingExecutorTurn: bundle.turn },
              }
            : event,
        )
        const providerReportedCost = bundle.codingRun.runtimeCostSummary?.source === 'provider_reported'
          ? bundle.codingRun.runtimeCostSummary
          : undefined
        const runtimeCostSummary = providerReportedCost ?? (!opaqueBilling ? estimatedCost : undefined)
        startupRun = {
          ...bundle.codingRun,
          ...(executorReadyRun.bootstrapEvidenceId
            ? { bootstrapEvidenceId: executorReadyRun.bootstrapEvidenceId }
            : {}),
          ...(runtimeCostSummary ? { runtimeCostSummary } : {}),
          budgetDecision,
        }
        bundleCommitted = await commitCodingAgentMutation({
          expectedRun: executorReadyRun,
          expectedPendingPermissionRequestIds: [],
          run: startupRun,
          events: startupEvents,
          permissionRequests: [bundle.permissionRequest],
        })
      } catch (error) {
        try {
          await executor.cancel({ codingRun: executorReadyRun })
        } catch (cleanupError) {
          await recordActiveCleanupFailure(
            executorReadyRun,
            reservationTimestamp,
            'Coding engine started, but persistence and session cleanup did not complete.',
          )
          throw new CodingEngineContinuationCleanupError([error, cleanupError])
        }
        const cleanup = await cleanupWorkspaceForRun(executorReadyRun, reservationTimestamp)
        await failActiveCodingRun(
          executorReadyRun,
          'Coding engine started, but its local run bundle could not be persisted.',
          reservationTimestamp,
          cleanup,
        )
        throw error
      }
      if (!bundleCommitted.committed) {
        try {
          await executor.cancel({ codingRun: executorReadyRun })
        } catch (cleanupError) {
          await recordActiveCleanupFailure(
            executorReadyRun,
            reservationTimestamp,
            'Coding engine started, but its reservation changed and session cleanup did not complete.',
          )
          throw new CodingEngineContinuationCleanupError([
            new Error('Coding Agent startup bundle lost its reservation.'),
            cleanupError,
          ])
        }
        await cleanupWorkspaceForRun(executorReadyRun, reservationTimestamp)
        throw new Error('Coding Agent startup bundle lost its reservation')
      }
      runBestEffortNotification(() => {
        // OpenCode bounds active execution in its adapter; human approval wait is not execution time.
        if (startupRun.engine === 'opencode-http') return
        deps.scheduleRunTimeout?.(startupRun, async () => {
          await timeOutCodingRun(startupRun.id, 'Coding Agent run timed out.')
        })
      })

      changeControl.autoReview(bundleCommitted.run)
      return {
        codingRun: bundleCommitted.run,
        state: await deps.store.loadState(),
      }
    },

    async startRetryAttempt(input) {
      const run = await findRun(input.runId)
      const node = validateCodingWorkflowContext(run, input)
      const selectedCandidates = input.remediationPlan.candidates.filter((candidate) =>
        input.candidateIds.includes(candidate.id),
      )
      if (selectedCandidates.length === 0) {
        throw new Error('Retry Attempt requires at least one remediation candidate')
      }
      const nonRetryable = selectedCandidates.find((candidate) => !candidate.eligibleForCodingRetry)
      if (nonRetryable) {
        throw new Error(`Remediation candidate is not eligible for Coding retry: ${nonRetryable.id}`)
      }

      const timestamp = now()
      const retryAttempt: RetryAttempt = {
        id: idGenerator('retry'),
        runId: input.runId,
        nodeId: input.nodeId,
        projectId: input.projectId,
        remediationPlanId: input.remediationPlan.id,
        candidateIds: selectedCandidates.map((candidate) => candidate.id),
        requestedBy: input.requestedBy,
        userInstruction: input.userInstruction,
        status: 'approved',
        createdAt: timestamp,
      }
      await deps.store.saveRetryAttempt(retryAttempt)
      await deps.store.saveArtifact({
        id: idGenerator('artifact'),
        runId: run.id,
        nodeId: node.id,
        kind: 'log',
        title: 'Policy remediation retry attempt',
        summary: `Retry attempt approved for ${selectedCandidates.length} remediation candidate(s).`,
        content: selectedCandidates.map((candidate) => `${candidate.title}: ${candidate.summary}`).join('\n'),
        redacted: true,
        updatedAt: timestamp,
      })
      await deps.store.saveEvent({
        id: idGenerator('event'),
        runId: run.id,
        nodeId: node.id,
        sequence: await nextAgentEventSequence(run.id),
        kind: 'tool_call',
        message: `Retry Attempt approved from remediation plan ${input.remediationPlan.id}.`,
        timestamp,
      })

      const result = await this.runCodingAgent({
        runId: input.runId,
        nodeId: input.nodeId,
        projectId: input.projectId,
        requestedBy: input.requestedBy,
        ...(input.providerId ? { providerId: input.providerId } : {}),
        userInstruction: input.userInstruction,
        remediationPlan: input.remediationPlan,
        retryAttempt,
      })
      const linkedRetryAttempt: RetryAttempt = {
        ...retryAttempt,
        status: 'started',
        codingRunId: result.codingRun.id,
      }
      await deps.store.saveRetryAttempt(linkedRetryAttempt)

      return {
        ...result,
        retryAttempt: linkedRetryAttempt,
      }
    },

    async cancelCodingAgentRun(input) {
      await changeControl.cancelReviews(input.codingRunId)
      let expectedRun = await findCodingRun(input.codingRunId)
      if (!activeCodingStatuses.has(expectedRun.status)) {
        return expectedRun
      }
      // Claim cancellation before any network await, so a late answer/ack cannot
      // resurrect the run or turn a user cancellation into a continuation failure.
      for (let claimAttempt = 0; expectedRun.question && !expectedRun.question.stopRequestedAt && claimAttempt < 8; claimAttempt += 1) {
        if (!activeCodingStatuses.has(expectedRun.status)) return expectedRun
        const claimed = await commitCodingAgentMutation({ expectedRun,
          expectedPendingPermissionRequestIds: (await deps.store.listCodingPermissionRequests(expectedRun.id)).filter((request) => request.status === 'pending').map((request) => request.id),
          run: { ...expectedRun, question: { ...expectedRun.question, stopRequestedAt: now() }, summary: '正在停止编码会话。' } })
        if (!claimed.run) throw new Error('Coding Agent run disappeared during cancellation')
        expectedRun = claimed.run
      }
      if (expectedRun.question && !expectedRun.question.stopRequestedAt) throw new Error('Coding Agent cancellation could not claim concurrent state changes')
      const initialPendingRequests = await deps.store.listCodingPermissionRequests(expectedRun.id)
      const waitingForBootstrap = initialPendingRequests.some(
        (request) => request.status === 'pending' && request.origin === 'dependency_bootstrap',
      )
      if (!waitingForBootstrap) {
        await executor.cancel({ codingRun: expectedRun })
      }
      if (expectedRun.harness && executor.harness) {
        const bundle = await executor.harness.command({ protocolVersion: 2, type: 'get', codingRunId: expectedRun.id }, () => assertExecutionContext(expectedRun))
        if (bundle.completion) { await settleHarnessResult(bundle); return findCodingRun(expectedRun.id) }
      }
      const timestamp = now()
      for (let attempt = 0; attempt < 8; attempt += 1) {
        if (!activeCodingStatuses.has(expectedRun.status)) {
          return expectedRun
        }
        const pendingRequests = (await deps.store.listCodingPermissionRequests(expectedRun.id)).filter(
          (request) => request.status === 'pending',
        )
        const rejectedRequests = pendingRequests.map((request) => ({ ...request, status: 'rejected' as const }))
        const decisions: CodingPermissionDecision[] = pendingRequests.map((request) => ({
          id: idGenerator('coding-permission-decision'),
          requestId: request.id,
          codingRunId: expectedRun.id,
          decidedBy: 'devflow-cancel',
          decision: 'rejected',
          comment: 'Coding Agent run cancelled by user.',
          decidedAt: timestamp,
        }))
        const updated: CodingAgentRun = {
          ...expectedRun,
          status: 'cancelled',
          summary: 'Coding Agent run cancelled by user.',
          completedAt: timestamp,
        }
        let sequence = await nextSequence(updated.id)
        const toolResultEvents = pendingRequests.map((request) => createRelayToolResultEvent({
          codingRun: updated,
          request,
          timestamp,
          sequence: sequence++,
          decision: 'rejected',
          status: 'rejected',
          outputSummary: `DevFlow cancelled ${request.permission} permission with the coding run.`,
        }))
        const event: CodingAgentEvent = {
          id: idGenerator('coding-event'),
          codingRunId: updated.id,
          runId: updated.runId,
          nodeId: updated.nodeId,
          sequence,
          kind: 'status',
          message: 'Coding Agent run cancelled by user.',
          timestamp,
          redacted: true,
        }
        const committed = await commitCodingAgentMutation({
          expectedRun,
          run: updated,
          expectedPendingPermissionRequestIds: pendingRequests.map((request) => request.id),
          expectedPermissionRequests: pendingRequests,
          permissionRequests: rejectedRequests,
          permissionDecisions: decisions,
          events: [...toolResultEvents, event],
        })
        if (committed.committed) {
          for (const request of pendingRequests) {
            if (request.origin === 'dependency_bootstrap') {
              resolveBootstrapPermission(request.id, 'rejected')
            }
          }
          const cleanup = updated.question ? { status: 'not_required' as const, reasonCode: 'workspace_retained_for_recovery' } : await cleanupWorkspaceForRun(updated, timestamp)
          await saveEvents([
            await buildCodingExecutorTerminalEvent({
              codingRun: updated,
              stopReason: 'cancelled',
              cleanup,
              timestamp,
            }),
          ])
          return updated
        }
        if (!committed.run) {
          throw new Error(`Coding Agent run not found: ${input.codingRunId}`)
        }
        expectedRun = committed.run
      }
      throw new Error('Coding Agent cancellation could not settle concurrent state changes')
    },

    replyCodingQuestion,
    replyCodingPermission,
    sessionPermissions: listSessionPermissions,

    async renewCodingPermission(input) {
      const codingRun = await findCodingRun(input.codingRunId)
      const request = await findPermissionRequest(input)
      if (
        codingRun.engine !== 'opencode-http' || codingRun.status !== 'waiting_permission' ||
        codingRun.permissionPause?.requestId !== request.id || request.status !== 'expired' ||
        !executor.refreshPermission || !codingRun.managedWorkspaceId
      ) {
        throw new Error('Only a paused OpenCode tool approval can be renewed.')
      }
      const workflow = await findRun(codingRun.runId)
      validateCodingWorkflowContext(workflow, codingRun)
      if (codingRun.permissionPause.runVersion === undefined) {
        throw new Error('原运行缺少可核验的需求版本，不能直接续接；工作区已保留。')
      }
      if (workflow.version !== codingRun.permissionPause.runVersion) {
        throw new Error('Workflow changed while approval was paused; renewal is blocked.')
      }
      const workspace = await findWorkspace(codingRun.managedWorkspaceId, codingRun.projectId)
      if (workspace.deletedAt || (workspace.cleanupStatus && workspace.cleanupStatus !== 'active')) {
        throw new Error('The managed worktree is no longer active.')
      }
      const project = await findProject(codingRun.projectId)
      await assertRetrievedKnowledgeBeforeCompletion(codingRun)
      const result = await executor.refreshPermission({
        requestId: codingRun.id,
        ...await loadExecutorContinuationState(codingRun.id),
        newRequestId: idGenerator('coding-permission'),
        runtimeContext: { codingRun, request, workspace, project, now: now(),
          assertContextCurrent: () => assertExecutionContext(codingRun) },
      })
      await assertRetrievedKnowledgeBeforeCompletion(codingRun)
      const events = (await mapObservableExecutorEvents(codingRun.id, result.events)).map((event) => ({
        ...event,
        metadata: { ...event.metadata, codingExecutorTurn: result.turn, renewedBy: input.decidedBy },
      }))
      const committed = await commitCodingAgentMutation({
        expectedRun: codingRun, expectedPendingPermissionRequestIds: [],
        expectedWorkflowRun: workflow,
        expectedPermissionRequests: [request], run: result.codingRun,
        permissionRequests: [result.permissionRequest], events,
      })
      if (!committed.committed) throw new Error('Paused approval changed; refresh before trying again.')
      return result.permissionRequest
    },

    async subscribeCodingRun() {
      return deps.store.loadState()
    },

    async findManagedWorktree(input) {
      return findWorkspace(input.workspaceId)
    },

    async deleteManagedWorktree(input) {
      const workspace = await findWorkspace(input.workspaceId)
      if (deps.cleanupWorkspace) {
        return deps.cleanupWorkspace({
          workspaceId: workspace.id,
          projectId: workspace.projectId,
        })
      }
      const deleted = await deleteWorkspace(workspace)
      await deps.store.saveManagedCodingWorkspace(deleted)
      return deleted
    },
  }
}

function createRelayToolResultEvent(input: {
  codingRun: CodingAgentRun
  request: CodingPermissionRequest
  timestamp: string
  sequence: number
  decision: 'approved' | 'rejected' | 'expired'
  status: 'completed' | 'continued' | 'rejected' | 'expired'
  outputSummary: string
}): CodingAgentEvent {
  const command = input.request.command ? redactSecrets(input.request.command) : undefined
  const output = redactSecrets(input.outputSummary)
  return {
    id: `coding-event-${input.codingRun.id}-tool-result-${input.request.id}`,
    codingRunId: input.codingRun.id,
    runId: input.codingRun.runId,
    nodeId: input.codingRun.nodeId,
    sequence: input.sequence,
    kind: 'tool_result',
    message: `DevFlow ${input.decision} ${input.request.permission} permission.`,
    timestamp: input.timestamp,
    metadata: {
      source: input.request.command || input.request.filePath ? 'opencode_metadata' : 'inferred',
      permissionRequestId: input.request.id,
      permission: input.request.permission,
      toolName: input.request.permission,
      ...(command ? { commandSummary: command.value } : {}),
      ...(input.request.filePath ? { filePath: input.request.filePath } : {}),
      decision: input.decision,
      status: input.status,
      outputSummary: output.value,
      redactionApplied: Boolean(command?.redacted || output.redacted),
    },
    redacted: true,
  }
}
