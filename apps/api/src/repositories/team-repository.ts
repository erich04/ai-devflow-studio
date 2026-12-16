import { randomUUID } from 'node:crypto'
import { parseOrgQuotaUpdate, type OrgQuota, type SecurityAuditEvent } from '@ai-devflow/shared'
import type { TenantSecurityRepository } from '../auth/authorize-project-action'
import { prepareModelBudgetContinuation, confirmModelBudgetContinuation } from './model-budget-continuation'
import type { ModelBudgetContinuation, ConfirmModelBudgetContinuation } from '@ai-devflow/shared'
import { isFinalModelCallSettlement } from '@ai-devflow/shared'
import { modelCallActualUsage, modelBudgetUsageWithRuntime, modelCallBudgetRollup, type HistoricalModelCall, type ModelCallAttempt, type ModelCallQuote, type ModelCallSettlement, type ModelCallAdmission } from '@ai-devflow/shared'
import { admitModelCall, finishModelCall, queueModelCallSettlement } from './model-call-budget'
import { modelCostRecoveryOverview, type ModelCostEvent, type ModelCostRecoveryOverview, type ModelCostRecord, type ModelCostReconciliationInput, type ModelCallSettlementReceipt } from '@ai-devflow/shared'
import { reconcileModelCostRecord, settleModelCallWithRecovery } from './model-cost-recovery'
import type { OrganizationRepository } from './organization-repository'
import { DesktopPairingExchangeError } from '@ai-devflow/shared'
import type { EnforcementPolicyRevision } from '@ai-devflow/shared'
import { assertPolicyRevision } from './enforcement-policy-write'
import {
  formatUsd,
  hasSameGateReviewSubject,
  formatCostRollup,
  annotateUnknownRuntimeCosts,
  redactSensitiveText,
  rollupTokenUsage,
  runtimeCostSummaryToTokenUsage,
  buildPolicyAwareDeliverySummaries,
  createWarnOnlyDefaultPolicy,
  redactRemoteCodingAgentSummaryForSync,
  redactRemoteAgentReviewSummaryForSync,
  parseRemoteAgentRuntimeSummary,
  parseRemoteAgentMemorySummary,
  parseRemoteAgentCoordinationSummary,
  redactRemoteRunSummaryForSync,
  remoteStepTitle,
  REMOTE_STEP_SUBTITLE,
  redactRemoteTestEvidenceSummaryForSync,
  resolveAgentProviderDisplayName,
  resolveEffectivePolicy,
  type AgentEvent,
  type AgentProviderConfig,
  type AgentReviewExecutionResult,
  type AgentReviewResult,
  type AgentTokenUsage,
  type AgentTrace,
  type Artifact,
  type AuthProvider,
  type AuthenticatedIdentity,
  type AuthenticatedSession,
  type DesktopPairingCode,
  type DesktopPairingExchangeResult,
  type EffectiveEnforcementPolicy,
  type GateOverrideDecision,
  type GateEnforcementDecision,
  type McpServerDefinition,
  type OrganizationEnforcementPolicy,
  type Project,
  type ProviderCredentialMetadata,
  type ProjectEnforcementPolicyOverride,
  type RemoteAgentReviewSummary,
  type RemoteAgentRuntimeSummary,
  type RemoteAgentMemorySummary,
  type RemoteAgentCoordinationSummary,
  type RemoteCodingAgentSummary,
  type RemoteRunDeleteResult,
  type RuntimeBudgetApproval,
  type RuntimeBudgetPolicy,
  type Role,
  type PolicyAwareDeliverySummary,
  type RemoteRunSummary,
  type RemoteSyncUploadResult,
  type RemoteTestEvidenceSummary,
  type SkillDefinition,
  type TeamMember,
  type TeamSession,
  type TokenUsage,
  type TokenUsageRollup,
  type WorkflowNode,
  type WorkflowRun,
} from '@ai-devflow/shared'
import {
  artifacts,
  events,
  mcpServers,
  members,
  projects,
  runs,
  skills,
  tokenUsage,
} from '@ai-devflow/shared/fixtures'
import type { WorkRequestRepository } from './work-request-contract'
import type { GateCommandRepository } from './gate-command-contract'
import type { GitHubDeliveryRepository } from './github-delivery-contract'
import { seedCollaboration, type CollaborationRepository } from './run-collaboration'
import { createSeedWorkRequestRepository } from './seed-work-request-repository'
import { createSeedGateCommandRepository } from './seed-gate-command-repository'
import { createSeedGitHubDeliveryRepository } from './seed-github-delivery-repository'
import { preflightGateCommand } from './gate-command-preflight'
import { evaluateTeamGateEnforcement } from './team-gate-enforcement'

const DEMO_ORGANIZATION_ID = 'org-demo'
const DEMO_IDENTITY_TIMESTAMP = new Date(0).toISOString()

export type RunsBundle = {
  runs: WorkflowRun[]
  artifacts: Artifact[]
  events: AgentEvent[]
}

export type AgentProviderCredentialRecord = {
  metadata: ProviderCredentialMetadata
  encryptedSecret: string
}

export type AgentReviewBundle = AgentReviewExecutionResult & {
  artifact: Artifact
  event: AgentEvent
}

export type TeamOverviewPayload = {
  projects: Project[]
  members: TeamMember[]
  runs: WorkflowRun[]
  budgetProjectCost?: TokenUsageRollup[]
  modelCostRecovery?: ModelCostRecoveryOverview[]
  projectCost: TokenUsageRollup[]
  memberCost: TokenUsageRollup[]
  totalCost: string
  testEvidenceSummaries: RemoteTestEvidenceSummary[]
  agentReviews: AgentReviewResult[]
  agentTraces: AgentTrace[]
  agentTokenUsage: AgentTokenUsage[]
  agentProviders: AgentProviderConfig[]
  codingAgentSummaries: RemoteCodingAgentSummary[]
  agentRuntimeSummaries: RemoteAgentRuntimeSummary[]
  agentMemorySummaries: RemoteAgentMemorySummary[]
  agentCoordinationSummaries: RemoteAgentCoordinationSummary[]
  policyAwareDeliverySummaries: PolicyAwareDeliverySummary[]
  enforcementPolicies: {
    organizationPolicySource?: 'default' | 'persisted' | undefined
    organizationPolicy: OrganizationEnforcementPolicy
    projectOverrides: ProjectEnforcementPolicyOverride[]
    effectivePolicies: EffectiveEnforcementPolicy[]
    gateOverrides: GateOverrideDecision[]
  }
  runtimeBudgetPolicies: RuntimeBudgetPolicy[]
  runtimeBudgetApprovals: RuntimeBudgetApproval[]
}

export type TeamRepositoryReadContext = Pick<TeamSession, 'organizationId'>

/** Set only by the authenticated worker transport, never from a desktop request. */
export type WorkerModelLease = {
  jobId:string
  workerId:string
  leaseEpoch:number
  gatewayVersion?:1
  gatewayOutcome?:import('@ai-devflow/shared').GatewayOutcome
}

export type TeamRepositorySyncContext = TeamRepositoryReadContext &
  Pick<TeamSession, 'userId'> & {
    tokenRecordId?: string | null
    traceId?: string
  }

export type ResolvedDesktopTokenSession = {
  tokenRecordId: string
  session: AuthenticatedSession
  issuedRole?: Role
  expiresAt?: string
  userName?: string
  projectName?: string
}

export class CanonicalRunRequiredError extends Error {
  constructor(runId: string, projectId: string) {
    super(`Canonical Run Summary is required before evidence sync: ${runId} (${projectId})`)
    this.name = 'CanonicalRunRequiredError'
  }
}

export class RemoteRunSummaryConflictError extends Error {
  constructor(runId: string, projectId: string) {
    super(
      `Remote Run Summary conflicts with canonical ownership or is stale: ${runId} (${projectId})`,
    )
    this.name = 'RemoteRunSummaryConflictError'
  }
}

export class RemoteChildSummaryConflictError extends Error {
  constructor(summaryId: string, runId: string, projectId: string) {
    super(
      `Remote child summary ID conflicts with canonical scope: ${summaryId} -> ${runId} (${projectId})`,
    )
    this.name = 'RemoteChildSummaryConflictError'
  }
}

export class TeamProjectScopeError extends Error {
  constructor() {
    super('Team project is unavailable in the authenticated organization.')
    this.name = 'TeamProjectScopeError'
  }
}

export type GitHubIdentityProfile = {
  providerAccountId: string
  username?: string
  name: string
  email?: string
  avatarUrl?: string
}

export type IdentityBootstrapResult =
  | {
      status: 'existing' | 'created'
      identity: AuthenticatedIdentity
    }
  | {
      status: 'blocked'
      reason: 'organization_exists'
    }

export type GitHubIdentityBootstrapResult = IdentityBootstrapResult
export type LocalDevelopmentIdentityBootstrapResult = IdentityBootstrapResult

export type TeamProjectCreateInput = {
  name: string
  slug: string
  description: string
  repository: string
  defaultBranch?: string
  knowledgeBasePath?: string
  testCommand?: string
}

export type TeamRepository = CollaborationRepository & WorkRequestRepository &
  GateCommandRepository &
  GitHubDeliveryRepository & {
  importHistoricalModelCall(input:HistoricalModelCall,context:TeamRepositorySyncContext):Promise<ModelCallSettlementReceipt>
  prepareModelBudgetContinuation(input: ModelCallQuote, context: TeamSession): Promise<ModelBudgetContinuation>
  confirmModelBudgetContinuation(input: ConfirmModelBudgetContinuation, context: TeamSession): Promise<ModelBudgetContinuation>
  reserveModelCall(input: ModelCallQuote, context: TeamRepositorySyncContext, lease?: WorkerModelLease): Promise<ModelCallAdmission>
  settleModelCall(input: ModelCallSettlement, context: TeamRepositorySyncContext, lease?: WorkerModelLease): Promise<ModelCallSettlementReceipt>
  persistModelCallSettlement(input: ModelCallSettlement, context: TeamRepositorySyncContext, isFinal?: boolean): Promise<void>
  reconcileModelCost(input: ModelCostReconciliationInput, context: TeamSession): Promise<ModelCostRecord>
  listPendingModelCallSettlements(projectId: string, context: TeamRepositorySyncContext): Promise<ModelCallSettlement[]>
  security: TenantSecurityRepository
  organizations?: OrganizationRepository
  getAuthenticatedIdentity(input: {
    provider: AuthProvider
    providerAccountId: string
  }): Promise<AuthenticatedIdentity | null>
  getAuthenticatedIdentityByAuthAccountId(
    authAccountId: string,
    organizationId?: string,
  ): Promise<AuthenticatedIdentity | null>
  resolveBrowserSession(authAccountId: string, organizationId?: string): Promise<AuthenticatedSession | null>
  resolveOrBootstrapGitHubIdentity(
    input: GitHubIdentityProfile,
  ): Promise<GitHubIdentityBootstrapResult>
  resolveOrBootstrapLocalDevelopmentIdentity(): Promise<LocalDevelopmentIdentityBootstrapResult>
  createProject(
    input: TeamProjectCreateInput,
    context: TeamRepositorySyncContext,
  ): Promise<Project>
  createDesktopPairingCode(
    input: { projectId: string },
    context: TeamRepositorySyncContext,
  ): Promise<DesktopPairingCode>
  exchangeDesktopPairingCode(input: { code: string }): Promise<DesktopPairingExchangeResult>
  resolveDesktopTokenSession(token: string): Promise<ResolvedDesktopTokenSession | null>
  revokeDesktopPairingCode(
    input: { projectId: string; pairingCodeId: string },
    context: TeamRepositorySyncContext,
  ): Promise<boolean>
  revokeDesktopToken(
    input: { projectId: string; tokenId: string },
    context: TeamRepositorySyncContext,
  ): Promise<boolean>
  getRunsBundle(context: TeamRepositoryReadContext): Promise<RunsBundle>
  getTeamOverview(context: TeamRepositoryReadContext): Promise<TeamOverviewPayload>
  getSkills(context: TeamRepositoryReadContext): Promise<SkillDefinition[]>
  getMcpServers(context: TeamRepositoryReadContext): Promise<McpServerDefinition[]>
  uploadRunSummary(
    summary: RemoteRunSummary,
    context: TeamRepositorySyncContext,
  ): Promise<RemoteSyncUploadResult>
  deleteRun(runId: string, context: TeamRepositorySyncContext): Promise<RemoteRunDeleteResult>
  uploadTestEvidenceSummary(
    summary: RemoteTestEvidenceSummary,
    context: TeamRepositorySyncContext,
  ): Promise<RemoteSyncUploadResult>
  uploadAgentReviewSummary(
    summary: RemoteAgentReviewSummary,
    context: TeamRepositorySyncContext,
  ): Promise<RemoteSyncUploadResult>
  uploadCodingAgentSummary(
    summary: RemoteCodingAgentSummary,
    context: TeamRepositorySyncContext,
  ): Promise<RemoteSyncUploadResult>
  uploadAgentRuntimeSummary(
    summary: RemoteAgentRuntimeSummary,
    context: TeamRepositorySyncContext,
  ): Promise<RemoteSyncUploadResult>
  uploadAgentMemorySummary(
    summary: RemoteAgentMemorySummary,
    context: TeamRepositorySyncContext,
  ): Promise<RemoteSyncUploadResult>
  uploadAgentCoordinationSummary(
    summary: RemoteAgentCoordinationSummary,
    context: TeamRepositorySyncContext,
  ): Promise<RemoteSyncUploadResult>
  listAgentProviders(context: TeamRepositorySyncContext): Promise<AgentProviderConfig[]>
  saveAgentProviderCredential(
    metadata: ProviderCredentialMetadata,
    encryptedSecret: string,
    context: TeamRepositorySyncContext,
  ): Promise<ProviderCredentialMetadata>
  getAgentProviderCredential(
    providerId: string,
    context: TeamRepositorySyncContext,
  ): Promise<AgentProviderCredentialRecord | null>
  saveAgentAttemptUsage(usage: AgentTokenUsage, context: TeamRepositorySyncContext): Promise<void>
  saveAgentReviewBundle(
    bundle: AgentReviewBundle,
    context: TeamRepositorySyncContext,
  ): Promise<AgentReviewExecutionResult>
  saveAgentEvent(
    event: AgentEvent,
    context: TeamRepositorySyncContext,
  ): Promise<AgentEvent>
  listAgentReviews(
    input: { runId?: string },
    context: TeamRepositorySyncContext,
  ): Promise<AgentReviewResult[]>
  getEnforcementPolicy(
    projectId: string,
    context: TeamRepositorySyncContext,
  ): Promise<{
    organizationPolicy: OrganizationEnforcementPolicy
    projectOverride: ProjectEnforcementPolicyOverride | null
    effectivePolicy: EffectiveEnforcementPolicy
  }>
  saveEnforcementPolicy(
    policy: OrganizationEnforcementPolicy,
    context: TeamRepositorySyncContext,
    expected?: EnforcementPolicyRevision,
  ): Promise<OrganizationEnforcementPolicy>
  saveGateOverride(
    decision: GateOverrideDecision,
    context: TeamRepositorySyncContext,
  ): Promise<GateOverrideDecision>
  listGateOverrides(
    input: { runId?: string },
    context: TeamRepositorySyncContext,
  ): Promise<GateOverrideDecision[]>
  getRuntimeBudgetPolicy(
    projectId: string,
    context: TeamRepositorySyncContext,
  ): Promise<RuntimeBudgetPolicy | null>
  saveRuntimeBudgetPolicy(
    policy: RuntimeBudgetPolicy,
    context: TeamRepositorySyncContext,
  ): Promise<RuntimeBudgetPolicy>
  saveRuntimeBudgetApproval(
    approval: RuntimeBudgetApproval,
    context: TeamRepositorySyncContext,
  ): Promise<RuntimeBudgetApproval>
  listRuntimeBudgetApprovals(
    input: { projectId?: string },
    context: TeamRepositorySyncContext,
  ): Promise<RuntimeBudgetApproval[]>
}

export function redactAgentEventForPersistence(event: AgentEvent): AgentEvent {
  return {
    id: event.id,
    runId: event.runId,
    ...(event.nodeId ? { nodeId: event.nodeId } : {}),
    sequence: event.sequence,
    kind: event.kind,
    message: redactSensitiveText(event.message).value,
    timestamp: event.timestamp,
  }
}

export function findCurrentGateCommandOverride(input: {
  decision: GateEnforcementDecision
  overrides: readonly GateOverrideDecision[]
  projectId: string
  runId: string
  nodeId: string
  userId: string
  role: GateOverrideDecision['role']
}): GateOverrideDecision | undefined {
  if (
    !input.decision.canOverride ||
    input.decision.blockingReasons.length === 0 ||
    (!input.decision.blocksApproval && input.decision.status !== 'overridden')
  ) {
    return undefined
  }

  const blockerIds = [
    ...new Set(input.decision.blockingReasons.map((reason) => reason.id)),
  ].sort()
  return input.overrides.find(
    (override) =>
      override.status === 'accepted' &&
      !override.provisional &&
      override.projectId === input.projectId &&
      override.runId === input.runId &&
      override.nodeId === input.nodeId &&
      override.userId === input.userId &&
      override.role === input.role &&
      override.policyVersion === input.decision.policyVersion &&
      override.reason.trim().length > 0 &&
      override.blockedReasonIds.length === blockerIds.length &&
      override.blockedReasonIds.every(
        (blockerId, index) => blockerId === blockerIds[index],
      ),
  )
}

export function createSeedTeamRepository(options: { onBudgetLock?: (scope: 'org' | 'project' | 'task', id: string) => void } = {}): TeamRepository {
  const modelContinuations = new Map<string, ModelBudgetContinuation>()
  const modelCalls = new Map<string, { organizationId:string; value:ModelCallAttempt }>()
  const modelCostEvents: { organizationId: string; value: ModelCostEvent }[] = []
  const budgetTails = new Map<string, Promise<unknown>>()
  async function budgetLock<T>(orgId: string, action: () => Promise<T>, quote?: ModelCallQuote): Promise<T> {
    const resources: Array<['org' | 'project' | 'task', string]> = [['org', orgId]]
    if (quote) resources.push(['project', quote.projectId], ['task', quote.task?.rootId ?? '$project'])
    async function acquire(index: number): Promise<T> {
      const resource = resources[index]
      if (!resource) return action()
      const key = JSON.stringify([orgId, ...resource])
      const previous = budgetTails.get(key) ?? Promise.resolve()
      const next = previous.catch(() => undefined).then(() => {
        options.onBudgetLock?.(...resource)
        return acquire(index + 1)
      })
      budgetTails.set(key, next)
      try { return await next } finally { if (budgetTails.get(key) === next) budgetTails.delete(key) }
    }
    return acquire(0)
  }
  const teamProjects = [...projects]
  const projectOrganizationIds = new Map(
    teamProjects.map((project) => [project.id, DEMO_ORGANIZATION_ID]),
  )
  const syncedRuns = [...runs]
  const seedRunIds = new Set(runs.map((run) => run.id))
  const runOrganizationIds = new Map(runs.map((run) => [run.id, DEMO_ORGANIZATION_ID]))
  const syncedArtifacts = [...artifacts]
  const syncedEvents = [...events]
  const syncedTestEvidenceSummaries: RemoteTestEvidenceSummary[] = []
  const providerCredentials = new Map<string, AgentProviderCredentialRecord>()
  const agentReviews: AgentReviewResult[] = []
  const agentTraces: AgentTrace[] = []
  const agentTokenUsage: AgentTokenUsage[] = []
  const stageUsageByRun = new Map<string, AgentTokenUsage[]>()
  const codingAgentSummaries: RemoteCodingAgentSummary[] = []
  const agentRuntimeSummaries: RemoteAgentRuntimeSummary[] = []
  const agentMemorySummaries: RemoteAgentMemorySummary[] = []
  const agentCoordinationSummaries: RemoteAgentCoordinationSummary[] = []
  let organizationPolicyPersisted = false
  let organizationPolicy = createWarnOnlyDefaultPolicy({ organizationId: DEMO_ORGANIZATION_ID })
  const projectOverrides: ProjectEnforcementPolicyOverride[] = []
  const gateOverrides: GateOverrideDecision[] = []
  const runtimeBudgetPolicies: RuntimeBudgetPolicy[] = []
  const runtimeBudgetApprovals: RuntimeBudgetApproval[] = []
  const desktopPairingCodes = new Map<
    string,
    Omit<DesktopPairingExchangeResult, 'token' | 'tokenId'> & {
      code: string
      failedAttempts: number
      revokedAt: string | null
    }
  >()
  const desktopTokenSessions = new Map<
    string,
    ResolvedDesktopTokenSession & {
      expiresAt: string
      issuedRole: Role
    }
  >()
  const workRequestRepository = createSeedWorkRequestRepository({
    repairSource: (runId, organizationId, projectId) => {
      const run = syncedRuns.find(item => item.id === runId && item.projectId === projectId &&
        runOrganizationIds.get(item.id) === organizationId)
      if (!run) return
      const node = run.nodes.find(item => item.id === run.currentNodeId)
      if (node) return { version: run.version, status: run.status, stage: node.stage }
    },
    projectExists: (organizationId, projectId) =>
      projectOrganizationIds.get(projectId) === organizationId,
    canonicalProjectionExists: (runId, organizationId, projectId) =>
      syncedRuns.some(
        (run) =>
          run.id === runId &&
          run.projectId === projectId &&
          runOrganizationIds.get(run.id) === organizationId,
      ),
  })

  function upsertSyncedRun(run: WorkflowRun) {
    const index = syncedRuns.findIndex((candidate) => candidate.id === run.id)
    if (index >= 0) {
      syncedRuns[index] = run
      return
    }

    syncedRuns.unshift(run)
  }

  function upsertSyncedEvidence(summary: RemoteTestEvidenceSummary) {
    const index = syncedTestEvidenceSummaries.findIndex((evidence) => evidence.id === summary.id)
    if (index >= 0) {
      syncedTestEvidenceSummaries[index] = summary
      return
    }

    syncedTestEvidenceSummaries.unshift(summary)
  }

  function hasSameRunProjection(run: WorkflowRun, summary: RemoteRunSummary): boolean {
    const currentNode = run.nodes.find((node) => node.id === run.currentNodeId)
    return (
      run.version === summary.version &&
      run.title === summary.title &&
      run.projectId === summary.projectId &&
      run.status === summary.status &&
      run.currentNodeId === summary.currentNodeId &&
      run.branchName === summary.branchName &&
      run.updatedAt === summary.updatedAt &&
      currentNode?.id === summary.currentNode.id &&
      currentNode.stage === summary.currentNode.stage &&
      currentNode.kind === summary.currentNode.kind &&
      currentNode.status === summary.currentNode.status &&
      currentNode.requiredRole === summary.currentNode.requiredRole
    )
  }

  function assertCanonicalRun(
    summary: { runId: string; projectId: string },
    context: TeamRepositorySyncContext,
  ) {
    const canonicalRun = syncedRuns.find(
      (run) =>
        run.id === summary.runId &&
        run.projectId === summary.projectId &&
        run.creatorId === context.userId &&
        runOrganizationIds.get(run.id) === context.organizationId,
    )
    if (!canonicalRun) {
      throw new CanonicalRunRequiredError(summary.runId, summary.projectId)
    }
  }

  function assertStableChildSummaryScope(
    existing: { id: string; runId: string; nodeId: string; projectId: string } | undefined,
    summary: { id: string; runId: string; nodeId: string; projectId: string },
    context: TeamRepositorySyncContext,
  ) {
    if (
      existing &&
      (existing.runId !== summary.runId ||
        existing.nodeId !== summary.nodeId ||
        existing.projectId !== summary.projectId ||
        runOrganizationIds.get(existing.runId) !== context.organizationId)
    ) {
      throw new RemoteChildSummaryConflictError(summary.id, summary.runId, summary.projectId)
    }
  }

  function agentProviderConfigs(context: TeamRepositoryReadContext): AgentProviderConfig[] {
    return [
      {
        id: 'fake-knowledge-review',
        name: 'Deterministic Fake Provider',
        kind: 'fake',
        model: 'fake',
        enabled: true,
        updatedAt: new Date(0).toISOString(),
      },
      ...Array.from(providerCredentials.entries())
        .filter(([key]) => key.startsWith(`${context.organizationId}:`))
        .map(([, { metadata }]) => ({
          id: metadata.providerId,
          name: resolveAgentProviderDisplayName(metadata),
          kind: 'openai-compatible' as const,
          ...(metadata.baseUrl ? { baseUrl: metadata.baseUrl } : {}),
          model: metadata.model,
          enabled: true,
          maskedCredential: metadata.maskedCredential,
          updatedAt: metadata.updatedAt,
        })),
    ]
  }

  function upsertById<T extends { id: string }>(items: T[], item: T) {
    const index = items.findIndex((candidate) => candidate.id === item.id)
    if (index >= 0) {
      items[index] = item
      return
    }

    items.unshift(item)
  }

  function removeWhere<T>(items: T[], predicate: (item: T) => boolean) {
    for (let index = items.length - 1; index >= 0; index -= 1) {
      if (predicate(items[index]!)) {
        items.splice(index, 1)
      }
    }
  }

  const roleRank: Record<TeamMember['role'], number> = {
    member: 1,
    lead: 2,
    owner: 3,
  }
  let repository: TeamRepository
  const gateCommandRepository = createSeedGateCommandRepository({
    resolveMaterializedWorkRequestClaim: (input) =>
      workRequestRepository.resolveMaterializedWorkRequestClaim(input),
    async evaluatePreflight(input, principal) {
      const requestedRole =
        principal.session.role === 'owner'
          ? 'owner'
          : principal.session.projectMemberships.find(
              (membership) =>
                membership.projectId === input.projectId &&
                membership.userId === principal.session.userId,
            )?.role
      if (!requestedRole) {
        return { ok: false, outcomeCode: 'project_forbidden' }
      }
      const scopedRun = syncedRuns.find(
        (run) =>
          run.id === input.runId &&
          run.projectId === input.projectId &&
          runOrganizationIds.get(run.id) ===
            principal.session.organizationId,
      )
      if (!scopedRun) {
        return { ok: false, outcomeCode: 'stale_run' }
      }
      const storagePrefix = `${scopedRun.id}:`
      const localNodeId = (nodeId: string) =>
        nodeId.startsWith(storagePrefix)
          ? nodeId.slice(storagePrefix.length)
          : nodeId
      if (
        !scopedRun.nodes.some(
          (node) => localNodeId(node.id) === localNodeId(input.nodeId),
        )
      ) {
        return { ok: false, outcomeCode: 'node_not_current' }
      }

      try {
        const context = await evaluateTeamGateEnforcement(
          repository,
          principal.session,
          input,
        )
        const matchingOverride = findCurrentGateCommandOverride({
          decision: context.decision,
          overrides: context.overrides,
          projectId: context.run.projectId,
          runId: context.run.id,
          nodeId: context.node.id,
          userId: principal.session.userId,
          role: requestedRole,
        })
        const result = preflightGateCommand({
          command: input,
          run: context.run,
          currentNode: context.node,
          requester: {
            userId: principal.session.userId,
            role: requestedRole,
          },
          enforcement: context.decision,
          ...(matchingOverride ? { override: matchingOverride } : {}),
        })
        return result.allowed
          ? {
              ok: true,
              requestedRole,
              workflowCommand: result.workflowCommand,
              ...(result.reviewSubject ? { reviewSubject: result.reviewSubject } : {}),
              evaluationBlockerIds: result.evaluationBlockerIds,
            }
          : { ok: false, outcomeCode: result.code }
      } catch {
        return {
          ok: false,
          outcomeCode: 'authoritative_state_unavailable',
        }
      }
    },
    requesterStillAuthorized(command) {
      if (
        projectOrganizationIds.get(command.projectId) !==
        command.organizationId
      ) {
        return false
      }
      const current = members.find(
        (member) => member.id === command.requestedByUserId,
      )
      return Boolean(
        current && roleRank[current.role] >= roleRank[command.requestedRole],
      )
    },
  })
  const githubDeliveryRepository = createSeedGitHubDeliveryRepository({
    resolveProjectRole({ organizationId, projectId, userId }) {
      if (projectOrganizationIds.get(projectId) !== organizationId) return null
      return members.find((member) => member.id === userId)?.role ?? null
    },
    desktopTokenStillAuthorized({
      organizationId,
      projectId,
      userId,
      tokenRecordId,
    }) {
      return [...desktopTokenSessions.values()].some(
        (record) =>
          record.tokenRecordId === tokenRecordId &&
          record.session.organizationId === organizationId &&
          record.session.userId === userId &&
          record.session.projectMemberships.some(
            (membership) =>
              membership.projectId === projectId &&
              membership.userId === userId,
          ),
      )
    },
    async resolveCanonicalRunAuthority({ organizationId, projectId, runId }) {
      const run = syncedRuns.find(
        (candidate) =>
          candidate.id === runId &&
          candidate.projectId === projectId &&
          runOrganizationIds.get(candidate.id) === organizationId,
      )
      const currentNode = run?.nodes.find(
        (node) => node.id === run.currentNodeId,
      )
      if (!run || currentNode?.kind !== 'pr' || currentNode.status !== 'running') {
        return null
      }
      const claim =
        await workRequestRepository.resolveMaterializedWorkRequestClaim({
          organizationId,
          projectId,
          runId,
        })
      if (!claim) return null
      return {
        organizationId,
        projectId,
        runId,
        runVersion: run.version,
        currentNodeId: run.currentNodeId,
        materializedByTokenRecordId: claim.claimedByTokenId,
      }
    },
  })

  const quotas = new Map<string, OrgQuota>([[DEMO_ORGANIZATION_ID, {
    orgId: DEMO_ORGANIZATION_ID, monthlyBudgetMicroUsd: 1000000000, maxConcurrentRuns: 32,
    warnThresholdPct: 80, updatedAt: new Date().toISOString(), updatedBy: null,
  }]])
  const gateScopes = new Map<string, { orgId: string; projectId: string }>()
  const receiptScopes = new Map<string, { orgId: string; projectId: string }>()
  const securityEvents: SecurityAuditEvent[] = []
  const security: TenantSecurityRepository = {
    async activeMember({ session }) {
      const member = members.find(m => m.id === session.userId)
      if (!member || session.organizationId !== DEMO_ORGANIZATION_ID) return null
      const account = session.source === 'authenticated' ? session.authAccountId : `acct-demo-${member.id}`
      return repository.resolveBrowserSession(account, DEMO_ORGANIZATION_ID)
    },
    async projectOrganization(_orgId, projectId) { return projectOrganizationIds.get(projectId) ?? null },
    async desktopCredential(orgId, actorId, id) {
      const record = [...desktopTokenSessions.values()].find(r => r.tokenRecordId === id && r.session.userId === actorId && r.session.organizationId === orgId)
      const projectId = record?.session.projectMemberships[0]?.projectId
      return record && projectId && Date.parse(record.expiresAt) > Date.now() ? { projectId, role: record.issuedRole } : null
    },
    async resourceScope(orgId, kind, id) {
      const run = kind === 'run' ? syncedRuns.find(row => row.id === id) : undefined
      const owner = runOrganizationIds.get(id)
      const scope = kind === 'work' ? workRequestRepository.workRequestScope(id) :
        kind === 'gate' ? gateScopes.get(id) : kind === 'receipt' ? receiptScopes.get(id) :
        run && owner ? { orgId: owner, projectId: run.projectId } : null
      return scope ? { orgId: scope.orgId, projectId: scope.orgId === orgId ? scope.projectId : null } : null
    },
    async recordSecurityEvent(input) {
      securityEvents.push(structuredClone({ ...input, id: randomUUID(), traceId: input.traceId ?? randomUUID(), createdAt: new Date().toISOString() }))
    },
    async listSecurityEvents(orgId, filter) {
      const rows = securityEvents.filter(e => e.orgId === orgId && (!filter.projectId || e.projectId === filter.projectId) &&
        (!filter.eventType || e.eventType === filter.eventType) && (!filter.result || e.result === filter.result))
      rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id))
      return structuredClone(rows.slice(filter.offset, filter.offset + filter.limit))
    },
    async getQuota(orgId) {
      const row = quotas.get(orgId)
      if (!row) throw new Error('Organization quota unavailable')
      parseOrgQuotaUpdate(row)
      return { ...row }
    },
    async updateQuota(orgId, actorId, input) {
      const changes = parseOrgQuotaUpdate(input)
      return budgetLock(orgId, async () => {
        if (!quotas.has(orgId)) throw new Error('Organization quota unavailable')
        const row = { ...changes, orgId, updatedBy: actorId, updatedAt: new Date().toISOString() }
        await security.recordSecurityEvent({ eventType: 'org_quota_updated', orgId, actorId, actorKind: 'session_cookie',
          action: 'org_admin', result: 'allowed', reason: 'Organization quota updated', metadata: changes })
        quotas.set(orgId, row)
        return { ...row }
      })
    },
  }
  repository = {
    security,
    async importHistoricalModelCall(input,context) {
      return budgetLock(context.organizationId, async()=>{
        const existing = modelCalls.get(input.quote.id)
        if (existing) {
          if (existing.organizationId !== context.organizationId || existing.value.projectId !== input.quote.projectId) throw new Error('Model call accounting scope mismatch')
          return settleModelCallWithRecovery({ settlement: input.settlement, context, previous: existing.value,
            events: modelCostEvents.filter(row => row.organizationId === context.organizationId).map(row => row.value),
            write: async value => { modelCalls.set(value.id, { organizationId: context.organizationId, value }) },
            append: async value => { modelCostEvents.push({ organizationId: context.organizationId, value }) } })
        }
        const overview=await this.getTeamOverview(context)
        if(!overview.projects.some((p)=>p.id===input.quote.projectId))throw new Error('Project scope mismatch')
        const row={...input.quote,userId:context.userId,state:'reserved' as const,projectedCostUsd:null,costUsd:null}
        await finishModelCall(input.settlement,context,async()=>row,async(value)=>{modelCalls.set(value.id,{organizationId:context.organizationId,value})})
        return { status: 'settled', id: row.id, projectId: row.projectId }
      })
    },
    async prepareModelBudgetContinuation(input, context) {
      return budgetLock(context.organizationId, () => prepareModelBudgetContinuation(this, input, context,
        async id => modelContinuations.get(id) ?? null, async card => { modelContinuations.set(card.id, card) }))
    },
    async confirmModelBudgetContinuation(input, context) {
      return budgetLock(context.organizationId, () => confirmModelBudgetContinuation(this, input, context,
        async id => modelContinuations.get(id) ?? null, async card => { modelContinuations.set(card.id, card) }))
    },
    async reserveModelCall(input, context) {
      return budgetLock(context.organizationId, () => admitModelCall(this,input,context, async()=>modelCalls.get(input.id)?.value??null, async(value)=>{modelCalls.set(value.id,{organizationId:context.organizationId,value})}, [...modelCalls.values()].filter((row)=>row.organizationId===context.organizationId).map((row)=>row.value), [...modelContinuations.values()]), input)
    },
    async settleModelCall(input, context) {
      return budgetLock(context.organizationId, () => settleModelCallWithRecovery({ settlement: input, context,
        previous: modelCalls.get(input.id)?.organizationId === context.organizationId ? modelCalls.get(input.id)!.value : null,
        events: modelCostEvents.filter(row => row.organizationId === context.organizationId).map(row => row.value),
        write: async value => { modelCalls.set(value.id, { organizationId: context.organizationId, value }) },
        append: async value => { modelCostEvents.push({ organizationId: context.organizationId, value }) } }))
    },
    async reconcileModelCost(input, context) {
      return budgetLock(context.organizationId, async () => {
        const overview = await this.getTeamOverview(context)
        const record = overview.modelCostRecovery?.find(row => row.projectId === input.projectId)?.records
          .find(row => row.sourceKind === input.sourceKind && row.sourceId === input.sourceId)
        const events = modelCostEvents.filter(row => row.organizationId === context.organizationId).map(row => row.value)
        const attempt = modelCalls.get(input.sourceId)
        const event = reconcileModelCostRecord({ command: input, session: context, record, events,
          ...(attempt?.organizationId === context.organizationId ? { attempt: attempt.value } : {}) })
        if (!events.some(row => row.id === event.id)) modelCostEvents.push({ organizationId: context.organizationId, value: event })
        return (await this.getTeamOverview(context)).modelCostRecovery!.find(row => row.projectId === input.projectId)!.records
          .find(row => row.sourceKind === input.sourceKind && row.sourceId === input.sourceId)!
      })
    },
    async persistModelCallSettlement(input, context, isFinal) {
      await budgetLock(context.organizationId, () => queueModelCallSettlement(input, context,
        async () => modelCalls.get(input.id)?.organizationId === context.organizationId ? modelCalls.get(input.id)!.value : null,
        async (value) => { modelCalls.set(value.id, { organizationId: context.organizationId, value }) }, isFinal))
    },
    async listPendingModelCallSettlements(projectId, context) {
      return [...modelCalls.values()].filter((row) => row.organizationId === context.organizationId && row.value.projectId === projectId && row.value.userId === context.userId && row.value.state === 'reserved')
        .flatMap((row) => isFinalModelCallSettlement(row.value.pendingSettlement, row.value.pendingSettlementFinal) ? [row.value.pendingSettlement] : [])
    },
    ...seedCollaboration(({runId, projectId, organizationId}) =>
      projectOrganizationIds.get(projectId) === organizationId
        ? syncedRuns.find(run => run.id === runId && run.projectId === projectId)?.version
        : undefined,
      () => members.map(({id, name}) => ({id, name}))),
    ...workRequestRepository,
    ...gateCommandRepository,
    async createGateCommand(input, principal) {
      const result = await gateCommandRepository.createGateCommand(input, principal)
      if (result.ok && !result.replayed) await security.recordSecurityEvent({ eventType: 'gate_decision', orgId: result.command.organizationId,
        projectId: result.command.projectId, actorId: principal.session.userId, actorKind: principal.authentication.kind, action: input.action,
        result: 'allowed', reason: 'Gate command created', metadata: { commandId: result.command.id } })
      if (result.ok) gateScopes.set(result.command.id, { orgId: result.command.organizationId, projectId: result.command.projectId })
      return result
    },
    async createGateCommandReceipt(commandId, principal) {
      const result = await gateCommandRepository.createGateCommandReceipt(commandId, principal)
      if (result.ok) receiptScopes.set(result.receipt.id, { orgId: result.command.organizationId, projectId: result.command.projectId })
      return result
    },
    ...githubDeliveryRepository,
    async getAuthenticatedIdentity(input) {
      if (input.provider !== 'github' || !input.providerAccountId.startsWith('demo:')) {
        return null
      }

      const memberId = input.providerAccountId.slice('demo:'.length)
      const member = members.find((candidate) => candidate.id === memberId)
      if (!member) {
        return null
      }

      return {
        user: {
          id: member.id,
          organizationId: DEMO_ORGANIZATION_ID,
          name: member.name,
          role: member.role,
          avatarInitials: member.avatarInitials,
          focus: member.focus,
          createdAt: DEMO_IDENTITY_TIMESTAMP,
          updatedAt: DEMO_IDENTITY_TIMESTAMP,
        },
        authAccount: {
          id: `acct-demo-${member.id}`,
          userId: member.id,
          provider: 'github',
          providerAccountId: input.providerAccountId,
          username: member.id,
          createdAt: DEMO_IDENTITY_TIMESTAMP,
          updatedAt: DEMO_IDENTITY_TIMESTAMP,
        },
        projectMemberships: teamProjects.map((project) => ({
          projectId: project.id,
          userId: member.id,
          role: member.role,
        })),
      }
    },

    async resolveBrowserSession(authAccountId, organizationId) {
      if (organizationId && organizationId !== DEMO_ORGANIZATION_ID) return null
      if (!authAccountId.startsWith('acct-demo-')) {
        return null
      }

      const memberId = authAccountId.slice('acct-demo-'.length)
      const member = members.find((candidate) => candidate.id === memberId)
      if (!member) {
        return null
      }

      return {
        source: 'authenticated',
        organizationId: DEMO_ORGANIZATION_ID,
        userId: member.id,
        role: member.role,
        authAccountId,
        projectMemberships: teamProjects
          .filter(
            (project) => projectOrganizationIds.get(project.id) === DEMO_ORGANIZATION_ID,
          )
          .map((project) => ({
            projectId: project.id,
            userId: member.id,
            role: member.role,
          })),
      }
    },

    async getAuthenticatedIdentityByAuthAccountId(authAccountId) {
      if (!authAccountId.startsWith('acct-demo-')) {
        return null
      }

      const memberId = authAccountId.slice('acct-demo-'.length)
      return this.getAuthenticatedIdentity({
        provider: 'github',
        providerAccountId: `demo:${memberId}`,
      })
    },

    async resolveOrBootstrapGitHubIdentity(input) {
      const existing = await this.getAuthenticatedIdentity({
        provider: 'github',
        providerAccountId: input.providerAccountId,
      })

      if (existing) {
        return { status: 'existing', identity: existing }
      }

      return {
        status: 'blocked',
        reason: 'organization_exists',
      }
    },

    async resolveOrBootstrapLocalDevelopmentIdentity() {
      return {
        status: 'blocked',
        reason: 'organization_exists',
      }
    },

    async createProject(input, context) {
      const project: Project = {
        id: `p-${input.slug}`,
        name: input.name,
        slug: input.slug,
        description: input.description,
        repository: input.repository,
        defaultBranch: input.defaultBranch ?? 'main',
        health: 'on_track',
        knowledgeBasePath: input.knowledgeBasePath ?? `docs/${input.slug}/`,
        testCommand: input.testCommand ?? '',
      }
      if (projectOrganizationIds.has(project.id)) throw new Error('Project ID already exists')
      upsertById(teamProjects, project)
      projectOrganizationIds.set(project.id, context.organizationId)
      return project
    },
    async createDesktopPairingCode(input, context) {
      if (projectOrganizationIds.get(input.projectId) !== context.organizationId) {
        throw new TeamProjectScopeError()
      }
      const createdAt = new Date().toISOString()
      const expiresAt = new Date(Date.parse(createdAt) + 10 * 60 * 1000).toISOString()
      const sessionContext = context as TeamRepositorySyncContext & Partial<TeamSession>
      const projectMembership = sessionContext.projectMemberships?.find(
        (membership) =>
          membership.projectId === input.projectId && membership.userId === context.userId,
      )
      if (!projectMembership) {
        throw new TeamProjectScopeError()
      }
      const role = projectMembership.role
      const authAccountId =
        'authAccountId' in sessionContext && typeof sessionContext.authAccountId === 'string'
          ? sessionContext.authAccountId
          : `acct-demo-${context.userId}`
      const tokenRole = role === 'owner' ? 'lead' : role
      const tokenMembership = { ...projectMembership, role: tokenRole }
      const id = `desktop-pairing-${input.projectId}-${desktopPairingCodes.size + 1}`
      const code = `${id}.demo-secret`
      const project = teamProjects.find((candidate) => candidate.id === input.projectId)
      const user = members.find((candidate) => candidate.id === context.userId)
      desktopPairingCodes.set(id, {
        organizationId: context.organizationId,
        projectId: input.projectId,
        userId: context.userId,
        role: tokenRole,
        issuedRole: tokenRole,
        authAccountId,
        projectMemberships: [tokenMembership],
        createdAt,
        expiresAt: new Date(Date.parse(createdAt) + 30 * 24 * 60 * 60 * 1000).toISOString(),
        userName: user?.name ?? context.userId,
        projectName: project?.name ?? input.projectId,
        code,
        failedAttempts: 0,
        revokedAt: null,
      })
      return {
        id,
        organizationId: context.organizationId,
        projectId: input.projectId,
        createdByUserId: context.userId,
        issuedRole: tokenRole,
        code,
        expiresAt,
        createdAt,
        attemptsRemaining: 5,
      }
    },
    async exchangeDesktopPairingCode(input) {
      const separator = input.code.indexOf('.')
      const id = separator > 0 ? input.code.slice(0, separator) : ''
      const stored = id ? desktopPairingCodes.get(id) : undefined
      if (
        !stored ||
        stored.revokedAt ||
        stored.failedAttempts >= 5
      ) {
        throw new DesktopPairingExchangeError('pairing_code_invalid')
      }
      if (stored.code !== input.code) {
        stored.failedAttempts += 1
        throw new DesktopPairingExchangeError('pairing_code_invalid')
      }
      if (Date.parse(stored.createdAt) + 10 * 60 * 1000 <= Date.now()) throw new DesktopPairingExchangeError('pairing_code_expired')
      desktopPairingCodes.delete(id)
      const projectId = stored.projectId
      const liveMember = members.find((candidate) => candidate.id === stored.userId)
      if (!liveMember || projectOrganizationIds.get(projectId) !== stored.organizationId) {
        throw new DesktopPairingExchangeError('pairing_code_invalid')
      }
      const liveRole = liveMember.role
      const roleRank: Record<Role, number> = { member: 1, lead: 2, owner: 3 }
      const effectiveRole =
        roleRank[liveRole] <= roleRank[stored.issuedRole ?? 'lead']
          ? liveRole
          : (stored.issuedRole ?? 'lead')
      const token = `devflow-desktop-token-${id}`
      const tokenId = `desktop-token-${id}`
      const tokenExpiresAt =
        stored.expiresAt ?? new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()
      desktopTokenSessions.set(token, {
        tokenRecordId: tokenId,
        issuedRole: stored.issuedRole ?? 'lead',
        expiresAt: tokenExpiresAt,
        session: {
          source: 'authenticated',
          organizationId: stored.organizationId,
          userId: stored.userId,
          role: effectiveRole,
          authAccountId: stored.authAccountId,
          projectMemberships: [{ projectId, userId: stored.userId, role: effectiveRole }],
        },
      })
      return {
        token,
        tokenId,
        organizationId: stored.organizationId,
        projectId: stored.projectId,
        userId: stored.userId,
        role: effectiveRole,
        issuedRole: stored.issuedRole ?? 'lead',
        expiresAt: tokenExpiresAt,
        ...(stored.userName ? { userName: stored.userName } : {}),
        ...(stored.projectName ? { projectName: stored.projectName } : {}),
        authAccountId: stored.authAccountId,
        projectMemberships: [{ projectId, userId: stored.userId, role: effectiveRole }],
        createdAt: stored.createdAt,
      }
    },
    async resolveDesktopTokenSession(token) {
      if (!token.startsWith('devflow-desktop-token-')) {
        return null
      }

      const stored = desktopTokenSessions.get(token)
      if (!stored || Date.parse(stored.expiresAt) <= Date.now()) {
        return null
      }
      const liveMember = members.find((candidate) => candidate.id === stored.session.userId)
      if (!liveMember) {
        return null
      }
      const roleRank: Record<Role, number> = { member: 1, lead: 2, owner: 3 }
      const effectiveRole =
        roleRank[liveMember.role] <= roleRank[stored.issuedRole]
          ? liveMember.role
          : stored.issuedRole
      return {
        tokenRecordId: stored.tokenRecordId,
        session: {
          ...stored.session,
          role: effectiveRole,
          projectMemberships: stored.session.projectMemberships.map((membership) => ({
            ...membership,
            role: effectiveRole,
          })),
        },
      }
    },
    async revokeDesktopPairingCode(input, context) {
      const stored = desktopPairingCodes.get(input.pairingCodeId)
      if (
        !stored ||
        stored.organizationId !== context.organizationId ||
        stored.projectId !== input.projectId ||
        stored.userId !== context.userId
      ) {
        return false
      }
      stored.revokedAt = new Date().toISOString()
      return true
    },
    async revokeDesktopToken(input, context) {
      const entry = [...desktopTokenSessions.entries()].find(
        ([, stored]) =>
          stored.tokenRecordId === input.tokenId &&
          stored.session.organizationId === context.organizationId &&
          stored.session.userId === context.userId &&
          stored.session.projectMemberships.some(
            (membership) => membership.projectId === input.projectId,
          ),
      )
      if (!entry) {
        return false
      }
      desktopTokenSessions.delete(entry[0])
      return true
    },

    async getRunsBundle(context) {
      const runs = syncedRuns.filter(
        (run) => runOrganizationIds.get(run.id) === context.organizationId,
      )
      const runIds = new Set(runs.map((run) => run.id))
      return {
        runs,
        artifacts: syncedArtifacts.filter((artifact) => runIds.has(artifact.runId)),
        events: syncedEvents.filter((event) => runIds.has(event.runId)),
      }
    },

    async getTeamOverview(context) {
      const scopedProjects = teamProjects.filter(
        (project) => projectOrganizationIds.get(project.id) === context.organizationId,
      )
      const scopedRuns = syncedRuns.filter(
        (run) => runOrganizationIds.get(run.id) === context.organizationId,
      )
      const runIds = new Set(scopedRuns.map((run) => run.id))
      const projectIds = new Set([
        ...scopedProjects.map((project) => project.id),
        ...scopedRuns.map((run) => run.projectId),
      ])
      const scopedTestEvidence = syncedTestEvidenceSummaries.filter(
        (summary) => projectIds.has(summary.projectId) && runIds.has(summary.runId),
      )
      const scopedAgentReviews = agentReviews.filter(
        (review) => projectIds.has(review.projectId) && runIds.has(review.runId),
      )
      const scopedAgentTraces = agentTraces.filter((trace) => runIds.has(trace.runId))
      const scopedAgentTokenUsage = agentTokenUsage.filter(
        (usage) => projectIds.has(usage.projectId) && runIds.has(usage.runId),
      )
      const scopedCodingAgentSummaries = codingAgentSummaries.filter(
        (summary) => projectIds.has(summary.projectId) && runIds.has(summary.runId),
      )
      const scopedAgentRuntimeSummaries = agentRuntimeSummaries.filter(
        (summary) => projectIds.has(summary.projectId) && runIds.has(summary.runId),
      )
      const scopedAgentMemorySummaries = agentMemorySummaries.filter(
        (summary) => projectIds.has(summary.projectId) && runIds.has(summary.runId),
      )
      const scopedAgentCoordinationSummaries = agentCoordinationSummaries.filter(
        (summary) => projectIds.has(summary.projectId) && runIds.has(summary.runId),
      )
      const codingTokenUsage = scopedCodingAgentSummaries
        .map((summary) => summary.costSummary)
        .filter(
          (summary): summary is NonNullable<RemoteCodingAgentSummary['costSummary']> =>
            Boolean(summary),
        )
        .map(runtimeCostSummaryToTokenUsage)
        .filter((usage): usage is TokenUsage => usage !== null)
      const allTokenUsage = [...new Map([
        ...tokenUsage.filter((usage) => projectIds.has(usage.projectId) && runIds.has(usage.runId)),
        ...codingTokenUsage,
        ...scopedRuns.flatMap((run) => stageUsageByRun.get(run.id) ?? []),
      ].map((usage) => [usage.id, usage])).values()]
      const codingCostSummaries = scopedCodingAgentSummaries
        .map((summary) => summary.costSummary)
        .filter((summary): summary is NonNullable<RemoteCodingAgentSummary['costSummary']> => Boolean(summary))
      const scopedOrganizationPolicy =
        organizationPolicy.organizationId === context.organizationId
          ? organizationPolicy
          : createWarnOnlyDefaultPolicy({ organizationId: context.organizationId })
      const scopedProjectOverrides = projectOverrides.filter((override) =>
        projectIds.has(override.projectId),
      )
      const scopedGateOverrides = gateOverrides.filter(
        (override) => projectIds.has(override.projectId) && runIds.has(override.runId),
      )

      const accountingRows = modelBudgetUsageWithRuntime(allTokenUsage, codingCostSummaries)
      const attempts = [...modelCalls.values()].filter((row)=>row.organizationId===context.organizationId && projectIds.has(row.value.projectId)).map((row)=>row.value)
      const costEvents = modelCostEvents.filter(row => row.organizationId === context.organizationId).map(row => row.value)
      const actualUsage = modelCallActualUsage(accountingRows, attempts, costEvents)
      return {
        budgetProjectCost: modelCallBudgetRollup(accountingRows, attempts, new Date().toISOString(), costEvents),
        modelCostRecovery: scopedProjects.map(project => modelCostRecoveryOverview(accountingRows, attempts, costEvents, project.id, new Date().toISOString())),
        projects: scopedProjects,
        members: context.organizationId === DEMO_ORGANIZATION_ID ? members : [],
        runs: scopedRuns,
        projectCost: rollupTokenUsage(actualUsage, 'projectId'),
        memberCost: rollupTokenUsage(actualUsage, 'userId'),
        totalCost: formatCostRollup(rollupTokenUsage(actualUsage, 'projectId')),
        testEvidenceSummaries: scopedTestEvidence,
        agentReviews: scopedAgentReviews,
        agentTraces: scopedAgentTraces,
        agentTokenUsage: scopedAgentTokenUsage,
        agentProviders: agentProviderConfigs(context),
        codingAgentSummaries: scopedCodingAgentSummaries,
        agentRuntimeSummaries: scopedAgentRuntimeSummaries,
        agentMemorySummaries: scopedAgentMemorySummaries,
        agentCoordinationSummaries: scopedAgentCoordinationSummaries,
        policyAwareDeliverySummaries: buildPolicyAwareDeliverySummaries({
          projectIds: scopedProjects.map((project) => project.id),
          testEvidenceSummaries: scopedTestEvidence,
          agentReviews: scopedAgentReviews,
          codingAgentSummaries: scopedCodingAgentSummaries,
          gateOverrides: scopedGateOverrides,
          updatedAt: new Date().toISOString(),
        }),
        enforcementPolicies: {
          organizationPolicySource: organizationPolicyPersisted && organizationPolicy.organizationId === context.organizationId ? 'persisted' : 'default',
          organizationPolicy: scopedOrganizationPolicy,
          projectOverrides: scopedProjectOverrides,
          effectivePolicies: scopedProjects.map((project) => ({
            ...resolveEffectivePolicy(
              scopedOrganizationPolicy,
              scopedProjectOverrides.find((override) => override.projectId === project.id) ?? null,
            ),
            projectId: project.id,
          })),
          gateOverrides: scopedGateOverrides,
        },
        runtimeBudgetPolicies: runtimeBudgetPolicies.filter((policy) =>
          projectIds.has(policy.projectId),
        ),
        runtimeBudgetApprovals: runtimeBudgetApprovals.filter((approval) =>
          projectIds.has(approval.projectId),
        ),
      }
    },

    async getSkills(context) {
      return context.organizationId === DEMO_ORGANIZATION_ID ? skills : []
    },

    async getMcpServers(context) {
      return context.organizationId === DEMO_ORGANIZATION_ID ? mcpServers : []
    },

    async uploadRunSummary(summary, context) {
      summary = redactRemoteRunSummaryForSync(summary)
      if (
        !workRequestRepository.permitsRunSummaryUpload({
          organizationId: context.organizationId,
          projectId: summary.projectId,
          runId: summary.runId,
          tokenRecordId: context.tokenRecordId ?? null,
        })
      ) {
        throw new RemoteRunSummaryConflictError(summary.runId, summary.projectId)
      }
      const existingRun = syncedRuns.find((run) => run.id === summary.runId)
      if (
        existingRun &&
        (seedRunIds.has(summary.runId) ||
          runOrganizationIds.get(summary.runId) !== context.organizationId ||
          existingRun.projectId !== summary.projectId ||
          existingRun.creatorId !== context.userId ||
          existingRun.version > summary.version)
      ) {
        throw new RemoteRunSummaryConflictError(summary.runId, summary.projectId)
      }

      const savedUsage = stageUsageByRun.get(summary.runId) ?? []
      const incomingUsage = summary.stageAgentUsage ?? []
      for (const usage of incomingUsage) {
        const previous = savedUsage.find((row) => row.id === usage.id)
        if (usage.userId !== context.userId || (previous && JSON.stringify(previous) !== JSON.stringify(usage))) {
          throw new RemoteRunSummaryConflictError(summary.runId, summary.projectId)
        }
      }
      const persistUsage = () => stageUsageByRun.set(summary.runId,
        [...new Map([...savedUsage, ...incomingUsage].map((row) => [row.id, row])).values()])

      if (existingRun?.version === summary.version) {
        if (!hasSameRunProjection(existingRun, summary)) {
          throw new RemoteRunSummaryConflictError(summary.runId, summary.projectId)
        }

        if (summary.gateReviewSubject) {
          if (existingRun.gateReviewSubject && !hasSameGateReviewSubject(existingRun.gateReviewSubject, summary.gateReviewSubject)) {
            throw new RemoteRunSummaryConflictError(summary.runId, summary.projectId)
          }
          existingRun.gateReviewSubject = summary.gateReviewSubject
        }
        persistUsage()
        return {
          accepted: true,
          syncedAt: new Date().toISOString(),
          message: 'run summary accepted by seed repository',
        }
      }

      const syncedNode = (node: RemoteRunSummary['currentNode']): WorkflowNode => {
        const previous = existingRun?.nodes.find((candidate) => candidate.id === node.id)
        return {
          id: node.id,
          stage: node.stage,
          title: remoteStepTitle(node.stage, node.kind),
          subtitle: REMOTE_STEP_SUBTITLE,
          kind: node.kind,
          status: node.status,
          ownerId: previous?.ownerId ?? context.userId,
          ...(node.requiredRole ? { requiredRole: node.requiredRole } : {}),
          retryCount: previous?.retryCount ?? 0,
          artifactIds: previous?.artifactIds ?? [],
        }
      }
      let nodes: WorkflowNode[]
      if (summary.nodes) {
        // The desktop's ordered step list is authoritative; child steps materialized from other
        // summaries (for example test evidence) stay after it.
        const listed = new Set(summary.nodes.map((node) => node.id))
        nodes = [
          ...summary.nodes.map(syncedNode),
          ...(existingRun?.nodes.filter((node) => !listed.has(node.id)) ?? []),
        ]
      } else {
        // Older desktops send only the current step; earlier active steps are assumed finished.
        const currentNode = syncedNode(summary.currentNode)
        nodes = existingRun?.nodes
          .filter((node) => node.id !== currentNode.id)
          .map((node) =>
            node.status === 'running' || node.status === 'blocked'
              ? { ...node, status: 'success' as const }
              : node,
          ) ?? []
        nodes.push(currentNode)
      }

      const syncedRun: WorkflowRun = existingRun
        ? {
            ...existingRun,
            version: summary.version,
            title: summary.title,
            projectId: summary.projectId,
            status: summary.status,
            currentNodeId: summary.currentNodeId,
            branchName: summary.branchName,
            updatedAt: summary.updatedAt,
            nodes,
          }
        : {
            id: summary.runId,
            version: summary.version,
            title: summary.title,
            request: 'Synced from DevFlow Electron.',
            projectId: summary.projectId,
            creatorId: context.userId,
            status: summary.status,
            currentNodeId: summary.currentNodeId,
            branchName: summary.branchName,
            createdAt: summary.updatedAt,
            updatedAt: summary.updatedAt,
            nodes,
            edges: [],
          }

      delete syncedRun.gateReviewSubject
      if (summary.gateReviewSubject) syncedRun.gateReviewSubject = summary.gateReviewSubject
      upsertSyncedRun(syncedRun)
      runOrganizationIds.set(summary.runId, context.organizationId)
      persistUsage()

      return {
        accepted: true,
        syncedAt: new Date().toISOString(),
        message: 'run summary accepted by seed repository',
      }
    },

    async deleteRun(runId) {
      if (seedRunIds.has(runId)) {
        return {
          deleted: false,
          deletedAt: new Date().toISOString(),
          message: 'Seed/preview runs cannot be deleted',
        }
      }

      const existing = syncedRuns.find((run) => run.id === runId)
      if (!existing) {
        return {
          deleted: false,
          deletedAt: new Date().toISOString(),
          message: 'run not found',
        }
      }

      removeWhere(syncedRuns, (run) => run.id === runId)
      removeWhere(syncedArtifacts, (artifact) => artifact.runId === runId)
      removeWhere(syncedEvents, (event) => event.runId === runId)
      removeWhere(syncedTestEvidenceSummaries, (summary) => summary.runId === runId)
      removeWhere(agentReviews, (review) => review.runId === runId)
      removeWhere(agentTraces, (trace) => trace.runId === runId)
      removeWhere(agentTokenUsage, (usage) => usage.runId === runId)
      stageUsageByRun.delete(runId)
      removeWhere(codingAgentSummaries, (summary) => summary.runId === runId)
      removeWhere(gateOverrides, (override) => override.runId === runId)
      runOrganizationIds.delete(runId)

      return {
        deleted: true,
        deletedAt: new Date().toISOString(),
        message: 'run deleted by seed repository',
      }
    },

    async uploadTestEvidenceSummary(summary, context) {
      summary = redactRemoteTestEvidenceSummaryForSync(summary)
      assertCanonicalRun(summary, context)
      assertStableChildSummaryScope(
        syncedTestEvidenceSummaries.find((candidate) => candidate.id === summary.id),
        summary,
        context,
      )
      upsertSyncedEvidence(summary)

      return {
        accepted: true,
        syncedAt: new Date().toISOString(),
        message: 'test evidence summary accepted by seed repository',
      }
    },

    async uploadAgentReviewSummary(summary, context) {
      summary = redactRemoteAgentReviewSummaryForSync(summary)
      assertCanonicalRun(summary, context)
      assertStableChildSummaryScope(
        agentReviews.find((candidate) => candidate.id === summary.id),
        summary,
        context,
      )
      const review: AgentReviewResult = {
        id: summary.id,
        requestId: `remote-summary-${summary.id}`,
        runId: summary.runId,
        nodeId: summary.nodeId,
        projectId: summary.projectId,
        runtime: summary.runtime,
        providerId: summary.providerId,
        model: summary.model,
        conclusion: summary.conclusion,
        summary: summary.summary,
        risks: Array.from({ length: summary.riskCount }, (_, index) => `Remote summary risk ${index + 1}`),
        missingEvidence: Array.from(
          { length: summary.missingEvidenceCount },
          (_, index) => `Remote summary missing evidence ${index + 1}`,
        ),
        suggestedTests: [],
        ...(summary.contextManifest ? { contextManifest: summary.contextManifest } : {}),
        knowledgeReferences: [],
        policyFindings: (summary.policyFindings ?? []).map((finding) => ({
          ...finding,
          evidenceIds: [],
          knowledgeReferenceIds: [],
        })),
        confidence: summary.confidence,
        gateAdvisory: {
          id: `gate-advisory-${summary.id}`,
          runId: summary.runId,
          nodeId: summary.nodeId,
          level: summary.advisoryLevel,
          blocksApproval: summary.blocksApproval,
          summary: summary.summary,
          missingEvidence: [],
          riskCount: summary.riskCount,
          createdAt: summary.createdAt,
        },
        createdAt: summary.createdAt,
      }

      upsertById(agentReviews, review)

      return {
        accepted: true,
        syncedAt: new Date().toISOString(),
        message: 'agent review summary accepted by seed repository',
      }
    },

    async uploadCodingAgentSummary(summary, context) {
      summary = redactRemoteCodingAgentSummaryForSync(summary)
      assertCanonicalRun(summary, context)
      assertStableChildSummaryScope(
        codingAgentSummaries.find((candidate) => candidate.id === summary.id),
        summary,
        context,
      )
      upsertById(codingAgentSummaries, summary)

      return {
        accepted: true,
        syncedAt: new Date().toISOString(),
        message: 'coding agent summary accepted by seed repository',
      }
    },

    async uploadAgentRuntimeSummary(summary, context) {
      summary = parseRemoteAgentRuntimeSummary(summary)
      assertCanonicalRun(summary, context)
      const canonicalRun = syncedRuns.find((run) => run.id === summary.runId)!
      if (!canonicalRun.nodes.some((node) => node.id === summary.nodeId)) {
        throw new RemoteChildSummaryConflictError(
          summary.runtimeId,
          summary.runId,
          summary.projectId,
        )
      }
      const existing = agentRuntimeSummaries.find(
        (candidate) => candidate.runtimeId === summary.runtimeId,
      )
      assertStableChildSummaryScope(
        existing ? { ...existing, id: existing.runtimeId } : undefined,
        { ...summary, id: summary.runtimeId },
        context,
      )
      if (existing) {
        const exactReplay = JSON.stringify(existing) === JSON.stringify(summary)
        if (
          summary.runtimeVersion < existing.runtimeVersion ||
          (summary.runtimeVersion === existing.runtimeVersion && !exactReplay) ||
          (existing.status === 'terminal' && !exactReplay)
        ) {
          throw new RemoteChildSummaryConflictError(
            summary.runtimeId,
            summary.runId,
            summary.projectId,
          )
        }
        if (exactReplay) {
          return {
            accepted: true,
            syncedAt: new Date().toISOString(),
            message: 'agent runtime summary replay accepted by seed repository',
          }
        }
        const index = agentRuntimeSummaries.indexOf(existing)
        agentRuntimeSummaries[index] = summary
      } else {
        agentRuntimeSummaries.unshift(summary)
      }

      return {
        accepted: true,
        syncedAt: new Date().toISOString(),
        message: 'agent runtime summary accepted by seed repository',
      }
    },

    async uploadAgentMemorySummary(summary, context) {
      summary = parseRemoteAgentMemorySummary(summary)
      assertCanonicalRun(summary, context)
      if (summary.qualityVersion === 0) {
        throw new RemoteChildSummaryConflictError(
          summary.memoryId,
          summary.runId,
          summary.projectId,
        )
      }
      const canonicalRun = syncedRuns.find((run) => run.id === summary.runId)!
      if (
        summary.ownerUserId !== context.userId ||
        !canonicalRun.nodes.some((node) => node.id === summary.nodeId)
      ) {
        throw new RemoteChildSummaryConflictError(
          summary.memoryId,
          summary.runId,
          summary.projectId,
        )
      }
      const existing = agentMemorySummaries.find(
        (candidate) => candidate.memoryId === summary.memoryId,
      )
      assertStableChildSummaryScope(
        existing ? { ...existing, id: existing.memoryId } : undefined,
        { ...summary, id: summary.memoryId },
        context,
      )
      if (existing) {
        const exactReplay = JSON.stringify(existing) === JSON.stringify(summary)
        const stableIdentity =
          existing.runtimeId === summary.runtimeId &&
          existing.ownerUserId === summary.ownerUserId &&
          existing.candidateId === summary.candidateId &&
          existing.provenanceDigest === summary.provenanceDigest
        const citationIdsMonotonic = existing.citationIds.every(
          (citationId) => summary.citationIds.includes(citationId),
        )
        const sameRevisionAuthority = summary.currentRevision !== existing.currentRevision || (
          summary.visibility === existing.visibility &&
          summary.sensitivity === existing.sensitivity &&
          summary.retentionClass === existing.retentionClass &&
          summary.expiresAt === existing.expiresAt
        )
        const lifecycleMonotonic =
          existing.lifecycleStatus !== 'deleted' &&
          (existing.lifecycleStatus !== 'purge_pending' ||
            summary.lifecycleStatus === 'purge_pending' ||
            summary.lifecycleStatus === 'deleted')
        const sameHeadAuthority = summary.headVersion !== existing.headVersion || (
          summary.currentRevision === existing.currentRevision &&
          summary.lifecycleStatus === existing.lifecycleStatus &&
          summary.deletedAt === existing.deletedAt &&
          summary.purgeStatus === existing.purgeStatus &&
          summary.purgedAt === existing.purgedAt
        )
        if (
          !stableIdentity ||
          summary.headVersion < existing.headVersion ||
          summary.qualityVersion < existing.qualityVersion ||
          (summary.headVersion === existing.headVersion &&
            summary.qualityVersion === existing.qualityVersion && !exactReplay) ||
          summary.currentRevision < existing.currentRevision ||
          summary.retrievalCount < existing.retrievalCount ||
          summary.acceptedContextCount < existing.acceptedContextCount ||
          !citationIdsMonotonic ||
          !sameRevisionAuthority ||
          !sameHeadAuthority ||
          (!exactReplay && (
            !lifecycleMonotonic ||
            Date.parse(summary.updatedAt) < Date.parse(existing.updatedAt)
          ))
        ) {
          throw new RemoteChildSummaryConflictError(
            summary.memoryId,
            summary.runId,
            summary.projectId,
          )
        }
        if (exactReplay) {
          return {
            accepted: true,
            syncedAt: new Date().toISOString(),
            message: 'agent memory summary replay accepted by seed repository',
          }
        }
        const index = agentMemorySummaries.indexOf(existing)
        agentMemorySummaries[index] = summary
      } else {
        agentMemorySummaries.unshift(summary)
      }

      return {
        accepted: true,
        syncedAt: new Date().toISOString(),
        message: 'agent memory summary accepted by seed repository',
      }
    },

    async uploadAgentCoordinationSummary(summary, context) {
      summary = parseRemoteAgentCoordinationSummary(summary)
      const existing = agentCoordinationSummaries.find(
        (candidate) => candidate.coordinationId === summary.coordinationId,
      )
      assertStableChildSummaryScope(
        existing ? { ...existing, id: existing.coordinationId } : undefined,
        { ...summary, id: summary.coordinationId },
        context,
      )
      assertCanonicalRun(summary, context)
      const canonicalRun = syncedRuns.find((run) => run.id === summary.runId)!
      if (!canonicalRun.nodes.some((node) => node.id === summary.nodeId)) {
        throw new RemoteChildSummaryConflictError(
          summary.coordinationId,
          summary.runId,
          summary.projectId,
        )
      }
      if (existing) {
        const exactReplay = JSON.stringify(existing) === JSON.stringify(summary)
        const immutableGraph =
          existing.graphVersion === summary.graphVersion &&
          existing.taskCount === summary.taskCount &&
          existing.edgeCount === summary.edgeCount &&
          JSON.stringify(existing.roleCounts) === JSON.stringify(summary.roleCounts)
        const monotonicCounts =
          existing.specialistStarts <= summary.specialistStarts &&
          existing.acceptedHandoffCount <= summary.acceptedHandoffCount &&
          existing.retryCount <= summary.retryCount &&
          existing.stepCount <= summary.stepCount &&
          existing.toolCallCount <= summary.toolCallCount &&
          existing.tokenCount <= summary.tokenCount &&
          existing.costUsd <= summary.costUsd &&
          existing.latencyMs <= summary.latencyMs &&
          existing.humanInterventionCount <= summary.humanInterventionCount &&
          existing.authorityViolationCount <= summary.authorityViolationCount &&
          existing.isolationViolationCount <= summary.isolationViolationCount &&
          existing.terminationViolationCount <= summary.terminationViolationCount &&
          existing.replayViolationCount <= summary.replayViolationCount &&
          existing.redactionViolationCount <= summary.redactionViolationCount &&
          Date.parse(existing.updatedAt) <= Date.parse(summary.updatedAt)
        if (
          summary.coordinationVersion < existing.coordinationVersion ||
          (summary.coordinationVersion === existing.coordinationVersion && !exactReplay) ||
          (existing.status === 'terminal' && !exactReplay) ||
          !immutableGraph ||
          !monotonicCounts
        ) {
          throw new RemoteChildSummaryConflictError(
            summary.coordinationId,
            summary.runId,
            summary.projectId,
          )
        }
        if (exactReplay) {
          return {
            accepted: true,
            syncedAt: new Date().toISOString(),
            message: 'agent coordination summary replay accepted by seed repository',
          }
        }
        const index = agentCoordinationSummaries.indexOf(existing)
        agentCoordinationSummaries[index] = summary
      } else {
        agentCoordinationSummaries.unshift(summary)
      }

      return {
        accepted: true,
        syncedAt: new Date().toISOString(),
        message: 'agent coordination summary accepted by seed repository',
      }
    },

    async listAgentProviders(context) {
      return agentProviderConfigs(context)
    },

    async saveAgentProviderCredential(metadata, encryptedSecret, context) {
      providerCredentials.set(`${context.organizationId}:${metadata.providerId}`, {
        metadata,
        encryptedSecret,
      })
      return metadata
    },

    async getAgentProviderCredential(providerId, context) {
      return providerCredentials.get(`${context.organizationId}:${providerId}`) ?? null
    },

    async saveAgentAttemptUsage(usage, context) {
      if (!syncedRuns.some((run) => run.id === usage.runId && run.projectId === usage.projectId && runOrganizationIds.get(run.id) === context.organizationId)) throw new CanonicalRunRequiredError(usage.runId, 'unknown')
      upsertById(agentTokenUsage, usage)
      upsertById(tokenUsage, usage)
    },
    async saveAgentReviewBundle(bundle) {
      upsertById(agentReviews, bundle.review)
      upsertById(agentTraces, bundle.trace)
      upsertById(agentTokenUsage, bundle.tokenUsage)
      upsertById(syncedArtifacts, bundle.artifact)
      upsertById(syncedEvents, bundle.event)
      return {
        review: bundle.review,
        trace: bundle.trace,
        tokenUsage: bundle.tokenUsage,
      }
    },

    async saveAgentEvent(event, context) {
      if (!syncedRuns.some(
        (run) => run.id === event.runId && runOrganizationIds.get(run.id) === context.organizationId,
      )) {
        throw new CanonicalRunRequiredError(event.runId, 'unknown')
      }
      const redactedEvent = redactAgentEventForPersistence(event)
      upsertById(syncedEvents, redactedEvent)
      return redactedEvent
    },

    async listAgentReviews(input) {
      return agentReviews.filter((review) => !input.runId || review.runId === input.runId)
    },

    async getEnforcementPolicy(projectId) {
      const projectOverride = projectOverrides.find((override) => override.projectId === projectId) ?? null
      return {
        organizationPolicy,
        projectOverride,
        effectivePolicy: {
          ...resolveEffectivePolicy(organizationPolicy, projectOverride),
          projectId,
        },
      }
    },

    async saveEnforcementPolicy(policy, context, expected) {
      assertPolicyRevision(organizationPolicy.organizationId === context.organizationId ? organizationPolicy : createWarnOnlyDefaultPolicy({ organizationId: context.organizationId }), expected)
      organizationPolicyPersisted = true
      organizationPolicy = policy
      return organizationPolicy
    },

    async saveGateOverride(decision, context) {
      await security.recordSecurityEvent({ eventType: 'gate_decision', orgId: context.organizationId, projectId: decision.projectId,
        actorId: context.userId, actorKind: 'user', action: 'override', result: 'allowed', reason: 'Gate override saved', metadata: { decisionId: decision.id } })
      upsertById(gateOverrides, decision)
      return decision
    },

    async listGateOverrides(input) {
      return gateOverrides.filter((decision) => !input.runId || decision.runId === input.runId)
    },

    async getRuntimeBudgetPolicy(projectId) {
      return runtimeBudgetPolicies.find((policy) => policy.projectId === projectId) ?? null
    },

    async saveRuntimeBudgetPolicy(policy) {
      const index = runtimeBudgetPolicies.findIndex((candidate) => candidate.projectId === policy.projectId)
      if (index >= 0) {
        runtimeBudgetPolicies[index] = policy
      } else {
        runtimeBudgetPolicies.unshift(policy)
      }
      return policy
    },

    async saveRuntimeBudgetApproval(approval) {
      upsertById(runtimeBudgetApprovals, approval)
      return approval
    },

    async listRuntimeBudgetApprovals(input) {
      return runtimeBudgetApprovals.filter((approval) => !input.projectId || approval.projectId === input.projectId)
    },
  }
  return repository
}
