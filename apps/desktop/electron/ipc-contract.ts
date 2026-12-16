import type { ContextEngineeringApi, ManualCompactInput } from './context-engineering-state.js'
import type { BuildTestDesktopApi, CodingRetryContext } from './build-test-contract.js'
import { parseCodingRetryContext } from './build-test-contract.js'
import { boundedId, strictFields, boundedText, optionalBoolean, parsePermissionExpected, type PermissionExpected } from './build-test-contract.js'
import type { CodingQuestionReceipt, CodingQuestionReply } from '@ai-devflow/shared'
import type { WorkbenchConversationApi } from './workbench-conversation-contract.js'
import type { CredentialAccessRecord } from './credential-access.js'
import {
  isNativeCodingMode,
  AGENT_MEMORY_CANDIDATE_TEXT_MAX_BYTES,
  requireAgentProviderName,
  resolveAgentProviderDisplayName,
  parseProviderThinking,
  PROJECT_KNOWLEDGE_PAGES,
  PROJECT_MEMORY_KINDS,
  PROJECT_MEMORY_MAX_EDIT_BYTES,
  validateStandingText,
  WORK_REQUEST_ID_MAX_LENGTH,
} from '@ai-devflow/shared'
import type { GitHubDeliveryProcessorResult } from './github-delivery-processor.js'
import type {
  AgentEvent,
  DesignRevisionIdentity,
  DesignRevisionRequest,
  AgentProviderConfig,
  AgentReviewExecutionResult,
  AgentRuntimeRendererListItem,
  AgentRuntimeRendererSnapshot,
  CoordinationRendererSnapshot,
  AgentMemoryRendererSnapshot,
  ConfigureProjectMemoryInput,
  ProjectMemoryStatus,
  ProjectMemoryRetrievalSettings,
  ClearProjectMemoryInput,
  ProjectKnowledgePages,
  RefreshProjectKnowledgePageInput,
  ForgetProjectMemoryInput,
  ForgetProjectMemorySourceInput,
  ListProjectMemoriesInput,
  ProjectMemoryPage,
  UpdateProjectMemoryInput,
  ReviewProjectMemoryInput,
  SetStandingAgreementInput,
  Artifact,
  CommandSafetyResult,
  CodingAgentEvent,
  CodingAgentRun,
  CodingChangeSetPreview,
  CodingRuntimeConfiguration,
  CodingRuntimeDiscovery,
  CodingRuntimeReadiness,
  CodingPermissionDecision,
  CodingPermissionRequest,
  DesktopPairingCredential,
  GateEnforcementDecision,
  GateOverrideDecision,
  GitHubDeliveryIntent,
  LocalExecutionState,
  LocalSettings,
  LocalProject,
  ManagedCodingWorkspace,
  McpServerDefinition,
  PolicySnapshot,
  ProjectGitStatus,
  TestEnvironmentPreview,
  ProviderCredentialMetadata,
  ProviderRemovalCheck,
  ProviderRemovalResult,
  RepositoryKnowledgeSnapshot,
  RemoteRunDeleteResult,
  RemoteTeamSnapshot,
  RetryAttempt,
  RuntimeBudgetApproval,
  RuntimeBudgetPolicy,
  TestEvidence,
  AgentReviewRuntime,
  WorkRequest,
  WorkflowRun,
  StageAgentExecutorKind,
} from '@ai-devflow/shared'

export type CreateRunInput = {
  title: string
  request: string
  projectId: string
  creatorId: string
  branchName: string
}

export type DeleteRunInput = {
  runId: string
  deleteRemote: boolean
}

export type DeleteRunResult = {
  state: LocalExecutionState
  remote?: RemoteRunDeleteResult
}

export type StartAgentRuntimeInput = {
  runId: string
  nodeId: string
  localProjectId: string
}

export type AgentRuntimeCommandInput = {
  runtimeId: string
  runId: string
  localProjectId: string
  expectedVersion: number
  expectedCheckpointVersion: number
}

export type AdvanceAgentRuntimeInput = AgentRuntimeCommandInput
export type CancelAgentRuntimeInput = AgentRuntimeCommandInput

export type ListAgentRuntimesInput = {
  runId: string
  localProjectId: string
}

export type GetAgentRuntimeInput = ListAgentRuntimesInput & {
  runtimeId: string
}

export type AgentRuntimeSnapshot = AgentRuntimeRendererSnapshot
export type AgentRuntimeListItem = AgentRuntimeRendererListItem

export type ListCoordinationSessionsInput = ListAgentRuntimesInput

export type GetCoordinationSessionInput = ListCoordinationSessionsInput & {
  coordinationId: string
}

export type StartCoordinationPlanInput = {
  planId: 'bounded-repair-v1'
  runId: string
  nodeId: string
  localProjectId: string
  expectedRunVersion: number
}

export type ResumeCoordinationSessionInput = GetCoordinationSessionInput & {
  expectedSessionVersion: number
}

export type StartCoordinationTaskInput = ResumeCoordinationSessionInput & {
  taskId: string
  expectedTaskVersion: number
}

export type CancelCoordinationSessionInput = ResumeCoordinationSessionInput & {
  confirmation: 'cancel-coordination'
}

export type CoordinationSessionSnapshot = CoordinationRendererSnapshot

/**
 * Agent Memory lifecycle selection. With `runtimeId`: that Agent Runtime's exact scope.
 * Without: every Memory the project user can recall, including Coding Run learning (ADR 0024).
 */
export type AgentMemoryLifecycleSelection = {
  localProjectId: string
  /** Omitted for free chat: Main resolves the stable local project principal. */
  runId?: string
  runtimeId?: string
}

export type ListAgentMemoryLifecycleInput = AgentMemoryLifecycleSelection

export type AgentMemoryLifecycleSnapshot = AgentMemoryRendererSnapshot

export type PromoteAgentMemoryCandidateInput = AgentMemoryLifecycleSelection & {
  candidateId: string
  expectedContentDigest: string
  expectedProvenanceDigest: string
}

export type DismissAgentMemoryCandidateInput = PromoteAgentMemoryCandidateInput

export type ReviseAgentMemoryInput = AgentMemoryLifecycleSelection & {
  memoryId: string
  expectedRevision: number
  expectedHeadVersion: number
  expectedContentDigest: string
  expectedProvenanceDigest: string
  statement: string
  /** Explicit retention change. Omitted preserves the existing retention policy. */
  pin?: boolean
}

export type DeleteAgentMemoryInput = AgentMemoryLifecycleSelection & {
  memoryId: string
  expectedRevision: number
  expectedHeadVersion: number
  expectedContentDigest: string
  expectedProvenanceDigest: string
}

export type RetryRemoteSyncOperationInput = {
  operationId: string
}

export type LoadRepositoryKnowledgeInput = {
  projectId: string
}

export type RefreshRepositoryKnowledgeInput = LoadRepositoryKnowledgeInput

export type DesktopDataProfileDiagnostics = {
  id: string
  name: string
  mode: 'development' | 'packaged'
  source:
    | 'explicit_env'
    | 'saved_profile'
    | 'discovered_existing'
    | 'development_default'
    | 'product_default'
  pathFingerprint: string
  schemaVersion: number
  projectCount: number
  runCount: number
  latestRunUpdatedAt: string | null
}

export const ipcChannels = {
  getContextEngineeringTelemetry: 'devflow:context-engineering:telemetry',
  setContextCollapseEnabled: 'devflow:context-engineering:set-collapse',
  triggerManualCompact: 'devflow:context-engineering:compact',
  listDiagnosticRecords: 'devflow:diagnostics:list',
  listCredentialAccess: 'devflow:credential-access:list',
  cancelCredentialAccess: 'devflow:credential-access:cancel',
  credentialAccessUpdated: 'devflow:credential-access:updated',
  modelBudgetContinuation: 'devflow:model-budget:continuation',
  modelBudgetContinuationUpdated: 'devflow:model-budget:continuation-updated',
  modelBudgetUpdated: 'devflow:model-budget:updated',
  workbenchConversation: 'devflow:workbench-conversation',
  codingHarness: 'devflow:coding-harness',
  codingHarnessUpdated: 'devflow:coding-harness:updated',
  workbenchConversationUpdated: 'devflow:workbench-conversation:updated',
  loadState: 'devflow:local-state:load',
  loadDataProfileDiagnostics: 'devflow:data-profile:diagnostics:load',
  selectProject: 'devflow:local-project:select',
  getProjectGitStatus: 'devflow:local-project:git-status:get',
  watchProjectGitStatus: 'devflow:local-project:git-status:watch',
  unwatchProjectGitStatus: 'devflow:local-project:git-status:unwatch',
  saveProjectTestCommand: 'devflow:local-project:save-test-command',
  inspectTestEnvironment: 'devflow:local-project:test-environment:get',
  validateTestCommand: 'devflow:local-project:validate-test-command',
  draftAcceptanceCases: 'devflow:local-tests:draft-acceptance',
  getTestEvidenceFreshness: 'devflow:test-evidence:freshness:get',
  runProjectTests: 'devflow:local-tests:run',
  loadEnforcementPolicy: 'devflow:enforcement:policy:load',
  evaluateGateEnforcement: 'devflow:enforcement:gate:evaluate',
  acceptanceMemory: 'devflow:run:acceptance-memory',
  workflowRepair: 'devflow:run:repair',
  createRun: 'devflow:run:create',
  deleteRun: 'devflow:run:delete',
  startAgentRuntime: 'devflow:agent-runtime:start',
  advanceAgentRuntime: 'devflow:agent-runtime:advance',
  cancelAgentRuntime: 'devflow:agent-runtime:cancel',
  listAgentRuntimes: 'devflow:agent-runtime:list',
  getAgentRuntime: 'devflow:agent-runtime:get',
  agentRuntimeUpdated: 'devflow:agent-runtime:updated',
  listCoordinationSessions: 'devflow:agent-coordination:list',
  getCoordinationSession: 'devflow:agent-coordination:get',
  startCoordinationPlan: 'devflow:agent-coordination:plan:start',
  resumeCoordinationSession: 'devflow:agent-coordination:resume',
  startCoordinationTask: 'devflow:agent-coordination:task:start',
  cancelCoordinationSession: 'devflow:agent-coordination:cancel',
  listAgentMemoryLifecycle: 'devflow:agent-memory:lifecycle:list',
  promoteAgentMemoryCandidate: 'devflow:agent-memory:candidate:promote',
  dismissAgentMemoryCandidate: 'devflow:agent-memory:candidate:dismiss',
  reviseAgentMemory: 'devflow:agent-memory:revise',
  deleteAgentMemory: 'devflow:agent-memory:delete',
  memoryConsolidation: 'devflow:project-memory:consolidation',
  getProjectMemoryStatus: 'devflow:project-memory:status',
  inspectProjectMemoryRetrieval: 'devflow:project-memory:inspect-retrieval',
  configureProjectMemory: 'devflow:project-memory:configure',
  listProjectMemories: 'devflow:project-memory:list',
  setStandingAgreement: 'devflow:project-memory:standing',
  updateProjectMemory: 'devflow:project-memory:update',
  reviewProjectMemory: 'devflow:project-memory:review',
  forgetProjectMemory: 'devflow:project-memory:forget',
  forgetProjectMemorySource: 'devflow:project-memory:forget-source',
  clearProjectMemory: 'devflow:project-memory:clear',
  listProjectKnowledgePages: 'devflow:project-memory:pages',
  refreshProjectKnowledgePage: 'devflow:project-memory:refresh-page',
  completeWorkflowAgentNode: 'devflow:workflow-agent-node:complete',
  cancelWorkflowAgentNode: 'devflow:workflow-agent-node:cancel',
  requestClarificationChanges: 'devflow:clarification:changes:request',
  createPrDraft: 'devflow:pr-draft:create',
  readDeliveryReceipt: 'devflow:github-delivery:receipt',
  prepareGitHubDelivery: 'devflow:github-delivery:prepare',
  reviseGitHubDelivery: 'devflow:github-delivery:revise',
  retryGitHubDelivery: 'devflow:github-delivery:retry',
  resumeGitHubDelivery: 'devflow:github-delivery:resume',
  stopGitHubDelivery: 'devflow:github-delivery:stop',
  verifyGitHubDeliveryRevocation:
    'devflow:github-delivery:revocation:verify',
  createAcceptanceBundle: 'devflow:acceptance-bundle:create',
  approveGate: 'devflow:gate:approve',
  recoverOversizedBrief: 'devflow:gate:recover-oversized-brief',
  saveGateOverride: 'devflow:gate:override:save',
  listGateOverrides: 'devflow:gate:overrides:list',
  saveSettings: 'devflow:settings:save',
  saveMcpServers: 'devflow:mcp-servers:save',
  loadRemoteSnapshot: 'devflow:remote:snapshot:load',
  listWorkRequests: 'devflow:work-requests:list',
  materializeWorkRequest: 'devflow:work-requests:materialize',
  retryRemoteSyncOperation: 'devflow:remote-sync:operation:retry',
  loadRepositoryKnowledge: 'devflow:repository-knowledge:load',
  getHindsightStatus: 'devflow:hindsight:status',
  configureHindsight: 'devflow:hindsight:configure',
  refreshHindsight: 'devflow:hindsight:refresh',
  disableHindsight: 'devflow:hindsight:disable',
  refreshRepositoryKnowledge: 'devflow:repository-knowledge:refresh',
  loadDesktopPairing: 'devflow:desktop-pairing:load',
  pairDesktop: 'devflow:desktop-pairing:pair',
  listAgentProviders: 'devflow:agent:providers:list',
  saveAgentProviderCredential: 'devflow:agent:provider-credential:save',
  updateProviderThinking: 'devflow:agent:provider-thinking:update',
  inspectAgentProviderRemoval: 'devflow:agent:provider-credential:inspect-removal',
  removeAgentProviderCredential: 'devflow:agent:provider-credential:remove',
  runKnowledgeReview: 'devflow:agent:knowledge-review:run',
  cancelKnowledgeReview: 'devflow:agent:knowledge-review:cancel',
  listAgentReviews: 'devflow:agent:reviews:list',
  recordAgentReviewFeedback: 'devflow:agent:reviews:feedback',
  ensureCodingEngine: 'devflow:coding:engine:ensure',
  getCodingRuntimeConfiguration: 'devflow:coding:runtime-configuration:get',
  saveCodingRuntimeConfiguration: 'devflow:coding:runtime-configuration:save',
  detectCodingRuntimeEngines: 'devflow:coding:runtime-engines:detect',
  getCodingRuntimeReadiness: 'devflow:coding:runtime-readiness:get',
  getCodingChangeSetPreview: 'devflow:coding:change-set-preview:get',
  getCodingRuntimeBudgetPolicy: 'devflow:coding:runtime-budget-policy:get',
  getModelCostRecovery: 'devflow:model-costs:get',
  retryModelCostSettlements: 'devflow:model-costs:retry',
  saveCodingRuntimeBudgetPolicy: 'devflow:coding:runtime-budget-policy:save',
  createCodingRuntimeBudgetApproval: 'devflow:coding:runtime-budget-approval:create',
  getCodingChangeHistory: 'devflow:coding:change-history:get',
  reviseCodingChangeSet: 'devflow:coding:change-set:revise',
  cancelCodingRevision: 'devflow:coding:change-set:revise-cancel',
  startCodingChangeReview: 'devflow:coding:change-review:start',
  cancelCodingChangeReview: 'devflow:coding:change-review:cancel',
  getCodingActionCosts: 'devflow:coding:action-costs:get',
  confirmTestEvidence: 'devflow:test-evidence:confirm',
  codingChangeHistoryUpdated: 'devflow:coding:push:change-history',
  runCodingAgent: 'devflow:coding:agent:run',
  startRetryAttempt: 'devflow:remediation:retry:start',
  cancelCodingAgentRun: 'devflow:coding:agent:cancel',
  replyCodingQuestion: 'devflow:coding:question:reply',
  replyCodingPermission: 'devflow:coding:permission:reply',
  renewCodingPermission: 'devflow:coding:permission:renew',
  codingSessionPermissions: 'devflow:coding:permission:session',
  subscribeCodingRun: 'devflow:coding:run:subscribe',
  listCodingAgentRuns: 'devflow:coding:runs:list',
  openManagedWorktree: 'devflow:coding:worktree:open',
  deleteManagedWorktree: 'devflow:coding:worktree:delete',
  codingRunStatusUpdated: 'devflow:coding:push:status',
  codingEventAppended: 'devflow:coding:push:event',
  codingPermissionUpdated: 'devflow:coding:push:permission',
  projectGitStatusUpdated: 'devflow:local-project:git-status:updated',
  localStateUpdated: 'devflow:local-state:updated',
} as const

export type SaveProjectTestCommandInput = {
  projectId: string
  testCommand: string
}

export type ProjectGitStatusInput = {
  projectId: string
}
/** Read-only: compares each recorded test tree with the current one (hardening H3). */
export type TestEvidenceFreshnessInput = {
  runId: string
}

export type ValidateTestCommandInput = SaveProjectTestCommandInput

export type RunProjectTestsInput = {
  completeOnPass?: boolean
  projectId: string
  runId: string
  nodeId: string
}

export type RunProjectTestsResult = {
  evidence: TestEvidence
  state: LocalExecutionState
}

export type ApproveGateInput = {
  runId: string
  nodeId: string
  expectedAcceptance?: import('@ai-devflow/shared').AcceptanceIdentity
  expectedClarificationRevision?: ClarificationRevisionIdentity
  /** Required on the design-review Gate: the design version the approver saw (plan S4, Z2). */
  expectedDesignRevision?: DesignRevisionIdentity
}

export type BriefRecoveryInput = { runId:string; nodeId:string; expectedRunVersion:number; expectedDesignRevision:DesignRevisionIdentity }

export type ApproveGateResult = {
  run: WorkflowRun
  event: AgentEvent
  state: LocalExecutionState
}

export type CompleteWorkflowAgentNodeInput = {
  runId: string
  nodeId: string
  userId: string
  userName: string
  providerId?: string
  executor?: StageAgentExecutorKind
  designRevision?: DesignRevisionRequest
}

export type ClarificationRevisionIdentity = {
  artifactId: string
  revision: number
  revisionDigest: string
}

export type RequestClarificationChangesInput = ClarificationRevisionIdentity & {
  runId: string
  nodeId: string
  reason: string
  /** Exact saved proposals of the revision list; [] means none. */
  proposals?: DesignRevisionIdentity[]
}

export type RequestClarificationChangesResult = {
  run: WorkflowRun
  revision: Artifact
  feedback: Artifact
  event: AgentEvent
  state: LocalExecutionState
}

export type CompleteWorkflowAgentNodeResult = {
  run: WorkflowRun
  artifact: Artifact
  event: AgentEvent
  state: LocalExecutionState
}

export type CreatePrDraftInput = {
  runId: string
  nodeId: string
}

export type CreatePrDraftResult = {
  run: WorkflowRun
  artifact: Artifact
  event: AgentEvent
  state: LocalExecutionState
}

export type PrepareGitHubDeliveryInput = CreatePrDraftInput

export type PrepareGitHubDeliveryResult =
  | {
      status: 'prepared'
      replayed: boolean
      intent: GitHubDeliveryIntent
      testEvidence: TestEvidence
    }
  | {
      status: 'tests_failed'
      testEvidence: TestEvidence
    }

export type ResumeGitHubDeliveryInput = {
  intentId: string
  expectedUpdatedAt: string
}

export type ReviseGitHubDeliveryInput = ResumeGitHubDeliveryInput
export type RetryGitHubDeliveryInput = ResumeGitHubDeliveryInput
export type ReviseGitHubDeliveryResult = PrepareGitHubDeliveryResult
export type RetryGitHubDeliveryResult = PrepareGitHubDeliveryResult

export type ResumeGitHubDeliveryResult = GitHubDeliveryProcessorResult

export type StopGitHubDeliveryInput = {
  intentId: string
  expectedUpdatedAt: string
}

export type StopGitHubDeliveryResult =
  | {
      intentId: string
      disposition: 'stopped'
      outcomeCode: 'operation_cancelled'
    }
  | {
      intentId: string
      disposition: 'local_conflict'
      outcomeCode: 'intent_not_found' | 'stale_intent' | 'stop_unavailable'
    }
  | {
      intentId: string
      disposition: 'already_terminal'
      outcomeCode: 'intent_terminal'
    }

export type VerifyGitHubDeliveryRevocationInput = ResumeGitHubDeliveryInput

export type VerifyGitHubDeliveryRevocationResult =
  | {
      intentId: string
      disposition: 'blocked'
      outcomeCode: 'binding_inactive'
    }
  | {
      intentId: string
      disposition: 'unverified'
      outcomeCode:
        | 'binding_active'
        | 'intent_not_found'
        | 'stale_intent'
        | 'remote_request_unavailable'
        | 'credential_revocation_pending'
        | 'revocation_unavailable'
    }

export type CreateAcceptanceBundleInput = {
  runId: string
  nodeId: string
}

export type CreateAcceptanceBundleResult = CreatePrDraftResult

export type LoadEnforcementPolicyInput = {
  projectId: string
}

export type EvaluateGateEnforcementInput = {
  runId: string
  nodeId: string
  projectId: string
}

export type SaveGateOverrideInput = {
  runId: string
  nodeId: string
  reason: string
}

export type ListGateOverridesInput = {
  runId?: string
}

export type AgentProviderCredentialInput = {
  thinking?: import('@ai-devflow/shared').ProviderThinkingConfiguration
  name?: string
  /** @deprecated Compatibility only. New providers receive a generated ID in Electron main. */
  providerId?: string
  apiKey: string
  model: string
  baseUrl?: string
}

export type RunKnowledgeReviewInput = {
  runId: string
  nodeId: string
  projectId: string
  requestedBy: string
  runtime: AgentReviewRuntime
  providerId?: string
  runtimeBudgetApprovalId?: string
  previousReviewId?: string
  /** `local-agent`: read-only OpenCode session that may inspect the repository (ADR 0025 L2). */
  executor?: StageAgentExecutorKind
}

export type ListAgentReviewsInput = {
  runId?: string
}

export type RunKnowledgeReviewResult = AgentReviewExecutionResult & {
  state: LocalExecutionState
}

export type EnsureCodingEngineInput = {
  projectId: string
}

export type EnsureCodingEngineResult = {
  projectId: string
  engine: 'fake' | 'native' | 'opencode-http' | 'opencode-acp'
  status: 'ready'
}

export type GetCodingRuntimeConfigurationInput = {
  projectId: string
}

export type SaveCodingRuntimeConfigurationInput =
  | {
      projectId: string
      executor: 'native-model'
      nativeMode?: import('@ai-devflow/shared').NativeCodingMode
      nativeVersion?: 2 | 3
      providerId: string
    }
  | {
      projectId: string
      executor: 'opencode-http'
      providerId: string
      binaryPath: string
      modelId: string
      detectedVersion: string
    }

export type GetCodingRuntimeReadinessInput = {
  runId: string
  nodeId: string
  projectId: string
  requestedBy: string
  runtimeBudgetApprovalId?: string
}

export type GetCodingChangeSetPreviewInput = {
  changeSetId: string
  codingRunId: string
}

export type SaveCodingRuntimeBudgetPolicyInput = {
  projectId: string
  enabled: boolean
  monthlyLimitUsd: number
  warningThresholdUsd: number
}

export type CreateCodingRuntimeBudgetApprovalInput = {
  providerId?: string
  projectId: string
  requestedBy: string
  maxAdditionalCostUsd: number
  reason: string
}

export type RunCodingAgentInput = {
  context?: CodingRetryContext
  runId: string
  nodeId: string
  projectId: string
  requestedBy: string
  userInstruction: string
  runtimeBudgetApprovalId?: string
  additionalAttemptAfterCount?: number
}

export type RunCodingAgentResult = {
  codingRun: CodingAgentRun
  state: LocalExecutionState
}

export type StartRetryAttemptInput = {
  runId: string
  nodeId: string
  projectId: string
  requestedBy: string
  candidateIds: string[]
  userInstruction: string
}

export type StartRetryAttemptResult = RunCodingAgentResult & {
  retryAttempt: RetryAttempt
}

export type CancelCodingAgentRunInput = {
  codingRunId: string
}

export type ReplyCodingQuestionInput = {
  codingRunId: string; requestId: string; revision: string; reply: CodingQuestionReply
}

export type ReplyCodingPermissionInput = {
  expected?: PermissionExpected
  requestId: string
  codingRunId: string
  decidedBy: string
  decision: Exclude<CodingPermissionDecision['decision'], 'superseded'>
  comment: string
  scope?: 'once' | 'session'
}

export type RenewCodingPermissionInput = Pick<ReplyCodingPermissionInput, 'requestId' | 'codingRunId' | 'decidedBy'>

export type SubscribeCodingRunInput = {
  codingRunId: string
}

export type ListCodingAgentRunsInput = {
  runId?: string
}

export type OpenManagedWorktreeInput = {
  workspaceId: string
}

export type DeleteManagedWorktreeInput = OpenManagedWorktreeInput

export type LoadRemoteSnapshotInput = {
  organizationId?: string
}

export type ListWorkRequestsInput = {
  localProjectId: string
}

export type MaterializeWorkRequestInput = {
  localProjectId: string
  workRequestId: string
  expectedVersion: number
}

export type MaterializeWorkRequestResult = {
  workRequest: WorkRequest
  run: WorkflowRun
  state: LocalExecutionState
}

export type PairDesktopInput = {
  code: string
  localProjectId: string
}

export type PairDesktopResult = {
  credential: DesktopPairingCredential
}

export type DevFlowDesktopApi = BuildTestDesktopApi & ContextEngineeringApi & {
  codingHarness?: (command: import('@ai-devflow/shared').CodingHarnessCommand) => Promise<import('@ai-devflow/shared').CodingHarnessSnapshot>
  onCodingHarnessUpdated?: (listener: (codingRunId: string) => void) => () => void
  getModelCostRecovery: (input: GetCodingRuntimeConfigurationInput) => Promise<import('@ai-devflow/shared').DesktopModelCostRecovery>
  retryModelCostSettlements: (input: GetCodingRuntimeConfigurationInput) => Promise<import('@ai-devflow/shared').DesktopModelCostRecovery>
  listDiagnosticRecords?: () => Promise<import('@ai-devflow/shared').DiagnosticRecord[]>
  listCredentialAccess?: () => Promise<CredentialAccessRecord[]>
  cancelCredentialAccess?: (id: string) => Promise<boolean>
  modelBudgetContinuation?: (input: { action: 'list' } | { action: 'respond'; id: string; expectedVersion: string; confirmed: boolean }) => Promise<Array<import('@ai-devflow/shared').ModelBudgetContinuation & { localProjectId: string }>>
  onModelBudgetContinuationUpdated?: (listener: (cards: Array<import('@ai-devflow/shared').ModelBudgetContinuation & { localProjectId: string }>) => void) => () => void
  onModelBudgetUpdated?: (listener: (event: { projectId: string; providerId: string; decision: import('@ai-devflow/shared').BudgetGuardDecision }) => void) => () => void
  onCredentialAccessUpdated?: (listener: (records: CredentialAccessRecord[]) => void) => () => void
  workbenchConversation?: WorkbenchConversationApi
  onWorkbenchConversationUpdated?: (listener: (projectId: string) => void) => () => void
  platform: string
  loadState: () => Promise<LocalExecutionState>
  loadDataProfileDiagnostics: () => Promise<DesktopDataProfileDiagnostics>
  loadDesktopPairing: () => Promise<DesktopPairingCredential | null>
  pairDesktop: (input: PairDesktopInput) => Promise<PairDesktopResult>
  loadRemoteSnapshot: (input?: LoadRemoteSnapshotInput) => Promise<RemoteTeamSnapshot>
  listWorkRequests: (input: ListWorkRequestsInput) => Promise<WorkRequest[]>
  materializeWorkRequest: (
    input: MaterializeWorkRequestInput,
  ) => Promise<MaterializeWorkRequestResult>
  loadRepositoryKnowledge: (
    input: LoadRepositoryKnowledgeInput,
  ) => Promise<RepositoryKnowledgeSnapshot>
  refreshRepositoryKnowledge: (
    input: RefreshRepositoryKnowledgeInput,
  ) => Promise<RepositoryKnowledgeSnapshot>
  retryRemoteSyncOperation: (
    input: RetryRemoteSyncOperationInput,
  ) => Promise<LocalExecutionState>
  selectLocalProject: () => Promise<LocalProject | null>
  getProjectGitStatus: (input: ProjectGitStatusInput) => Promise<ProjectGitStatus>
  watchProjectGitStatus: (input: ProjectGitStatusInput) => Promise<ProjectGitStatus>
  unwatchProjectGitStatus: (input: ProjectGitStatusInput) => Promise<void>
  saveProjectTestCommand: (input: SaveProjectTestCommandInput) => Promise<LocalProject>
  inspectTestEnvironment: (input: ProjectGitStatusInput) => Promise<TestEnvironmentPreview>
  validateTestCommand: (input: ValidateTestCommandInput) => Promise<CommandSafetyResult>
  draftAcceptanceCases: import('./acceptance-draft-service').DraftAcceptanceCases
  getTestEvidenceFreshness: (input: TestEvidenceFreshnessInput) => Promise<import('@ai-devflow/shared').TestEvidenceFreshness[]>
  runProjectTests: (input: RunProjectTestsInput) => Promise<RunProjectTestsResult>
  loadEnforcementPolicy: (input: LoadEnforcementPolicyInput) => Promise<PolicySnapshot>
  evaluateGateEnforcement: (input: EvaluateGateEnforcementInput) => Promise<GateEnforcementDecision>
  acceptanceMemory: import('./acceptance-memory').AcceptanceMemory
  workflowRepair: import('./workflow-repair').WorkflowRepair
  createRun: (input: CreateRunInput) => Promise<WorkflowRun>
  deleteRun: (input: DeleteRunInput) => Promise<DeleteRunResult>
  startAgentRuntime: (input: StartAgentRuntimeInput) => Promise<AgentRuntimeSnapshot>
  advanceAgentRuntime: (input: AdvanceAgentRuntimeInput) => Promise<AgentRuntimeSnapshot>
  cancelAgentRuntime: (input: CancelAgentRuntimeInput) => Promise<AgentRuntimeSnapshot>
  listAgentRuntimes: (input: ListAgentRuntimesInput) => Promise<AgentRuntimeListItem[]>
  getAgentRuntime: (input: GetAgentRuntimeInput) => Promise<AgentRuntimeSnapshot>
  listCoordinationSessions: (
    input: ListCoordinationSessionsInput,
  ) => Promise<CoordinationSessionSnapshot[]>
  getCoordinationSession: (
    input: GetCoordinationSessionInput,
  ) => Promise<CoordinationSessionSnapshot>
  startCoordinationPlan: (
    input: StartCoordinationPlanInput,
  ) => Promise<CoordinationSessionSnapshot>
  resumeCoordinationSession: (
    input: ResumeCoordinationSessionInput,
  ) => Promise<CoordinationSessionSnapshot>
  startCoordinationTask: (
    input: StartCoordinationTaskInput,
  ) => Promise<CoordinationSessionSnapshot>
  cancelCoordinationSession: (
    input: CancelCoordinationSessionInput,
  ) => Promise<CoordinationSessionSnapshot>
  listAgentMemoryLifecycle: (
    input: ListAgentMemoryLifecycleInput,
  ) => Promise<AgentMemoryLifecycleSnapshot>
  promoteAgentMemoryCandidate: (
    input: PromoteAgentMemoryCandidateInput,
  ) => Promise<AgentMemoryLifecycleSnapshot>
  dismissAgentMemoryCandidate: (
    input: DismissAgentMemoryCandidateInput,
  ) => Promise<AgentMemoryLifecycleSnapshot>
  reviseAgentMemory: (
    input: ReviseAgentMemoryInput,
  ) => Promise<AgentMemoryLifecycleSnapshot>
  deleteAgentMemory: (
    input: DeleteAgentMemoryInput,
  ) => Promise<AgentMemoryLifecycleSnapshot>
  inspectProjectMemoryRetrieval?: (input: { projectId: string }) => Promise<ProjectMemoryRetrievalSettings>
  memoryConsolidation?: import('./memory-consolidation-control').ConsolidationApi
  getProjectMemoryStatus?: (input: { projectId: string }) => Promise<ProjectMemoryStatus>
  configureProjectMemory?: (input: ConfigureProjectMemoryInput) => Promise<ProjectMemoryStatus>
  listProjectMemories?: (input: ListProjectMemoriesInput) => Promise<ProjectMemoryPage>
  setStandingAgreement?: (input: SetStandingAgreementInput) => Promise<ProjectMemoryStatus>
  reviewProjectMemory?: (input: ReviewProjectMemoryInput) => Promise<ProjectMemoryStatus>
  updateProjectMemory?: (input: UpdateProjectMemoryInput) => Promise<ProjectMemoryStatus>
  forgetProjectMemory?: (input: ForgetProjectMemoryInput) => Promise<ProjectMemoryStatus>
  forgetProjectMemorySource?: (input: ForgetProjectMemorySourceInput) => Promise<ProjectMemoryStatus>
  clearProjectMemory?: (input: ClearProjectMemoryInput) => Promise<ProjectMemoryStatus>
  listProjectKnowledgePages?: (input: { projectId: string }) => Promise<ProjectKnowledgePages>
  refreshProjectKnowledgePage?: (input: RefreshProjectKnowledgePageInput) => Promise<ProjectKnowledgePages>
  cancelWorkflowAgentNode?: (input: { runId: string; nodeId: string }) => Promise<boolean>
  completeWorkflowAgentNode: (input: CompleteWorkflowAgentNodeInput) => Promise<CompleteWorkflowAgentNodeResult>
  requestClarificationChanges?: (input: RequestClarificationChangesInput) => Promise<RequestClarificationChangesResult>
  createPrDraft: (input: CreatePrDraftInput) => Promise<CreatePrDraftResult>
  readDeliveryReceipt: import('./delivery-receipt').ReadDeliveryReceipt
  prepareGitHubDelivery: (
    input: PrepareGitHubDeliveryInput,
  ) => Promise<PrepareGitHubDeliveryResult>
  reviseGitHubDelivery: (
    input: ReviseGitHubDeliveryInput,
  ) => Promise<ReviseGitHubDeliveryResult>
  retryGitHubDelivery: (
    input: RetryGitHubDeliveryInput,
  ) => Promise<RetryGitHubDeliveryResult>
  resumeGitHubDelivery: (
    input: ResumeGitHubDeliveryInput,
  ) => Promise<ResumeGitHubDeliveryResult>
  stopGitHubDelivery: (
    input: StopGitHubDeliveryInput,
  ) => Promise<StopGitHubDeliveryResult>
  verifyGitHubDeliveryRevocation: (
    input: VerifyGitHubDeliveryRevocationInput,
  ) => Promise<VerifyGitHubDeliveryRevocationResult>
  createAcceptanceBundle: (
    input: CreateAcceptanceBundleInput,
  ) => Promise<CreateAcceptanceBundleResult>
  approveGate: (input: ApproveGateInput) => Promise<ApproveGateResult>
  recoverOversizedBrief?: (input: BriefRecoveryInput) => Promise<ApproveGateResult>
  saveGateOverride: (input: SaveGateOverrideInput) => Promise<GateOverrideDecision>
  listGateOverrides: (input?: ListGateOverridesInput) => Promise<GateOverrideDecision[]>
  saveSettings: (settings: Partial<LocalSettings>) => Promise<LocalSettings>
  getHindsightStatus?: (input: { projectId: string }) => Promise<import('@ai-devflow/shared').HindsightStatus>
  configureHindsight?: (input: import('@ai-devflow/shared').HindsightSetupInput) => Promise<import('@ai-devflow/shared').HindsightStatus>
  refreshHindsight?: (input: { projectId: string }) => Promise<import('@ai-devflow/shared').HindsightStatus>
  disableHindsight?: (input: { projectId: string }) => Promise<import('@ai-devflow/shared').HindsightStatus>
  saveMcpServers: (servers: McpServerDefinition[]) => Promise<McpServerDefinition[]>
  listAgentProviders: () => Promise<AgentProviderConfig[]>
  saveAgentProviderCredential: (input: AgentProviderCredentialInput) => Promise<ProviderCredentialMetadata>
  updateProviderThinking?: (input: import('@ai-devflow/shared').UpdateProviderThinkingInput) => Promise<ProviderCredentialMetadata>
  inspectAgentProviderRemoval: (input: { providerId: string }) => Promise<ProviderRemovalCheck>
  removeAgentProviderCredential: (input: { providerId: string; expectedUpdatedAt: string }) => Promise<ProviderRemovalResult>
  cancelKnowledgeReview?: (input: { runId: string; nodeId: string }) => Promise<boolean>
  runKnowledgeReview: (input: RunKnowledgeReviewInput) => Promise<RunKnowledgeReviewResult>
  listAgentReviews: (input?: ListAgentReviewsInput) => Promise<AgentReviewExecutionResult['review'][]>
  recordAgentReviewFeedback: (input: import('@ai-devflow/shared').RecordAgentReviewFeedbackInput) => Promise<AgentReviewExecutionResult['review']>
  ensureCodingEngine: (input: EnsureCodingEngineInput) => Promise<EnsureCodingEngineResult>
  getCodingRuntimeConfiguration: (
    input: GetCodingRuntimeConfigurationInput,
  ) => Promise<CodingRuntimeConfiguration | null>
  saveCodingRuntimeConfiguration: (
    input: SaveCodingRuntimeConfigurationInput,
  ) => Promise<CodingRuntimeConfiguration>
  detectCodingRuntimeEngines: (
    input: GetCodingRuntimeConfigurationInput,
  ) => Promise<CodingRuntimeDiscovery>
  getCodingRuntimeReadiness: (
    input: GetCodingRuntimeReadinessInput,
  ) => Promise<CodingRuntimeReadiness>
  getCodingChangeSetPreview: (
    input: GetCodingChangeSetPreviewInput,
  ) => Promise<CodingChangeSetPreview>
  getCodingRuntimeBudgetPolicy: (
    input: GetCodingRuntimeConfigurationInput,
  ) => Promise<RuntimeBudgetPolicy | null>
  saveCodingRuntimeBudgetPolicy: (
    input: SaveCodingRuntimeBudgetPolicyInput,
  ) => Promise<RuntimeBudgetPolicy>
  createCodingRuntimeBudgetApproval: (
    input: CreateCodingRuntimeBudgetApprovalInput,
  ) => Promise<RuntimeBudgetApproval>
  runCodingAgent: (input: RunCodingAgentInput) => Promise<RunCodingAgentResult>
  startRetryAttempt: (input: StartRetryAttemptInput) => Promise<StartRetryAttemptResult>
  cancelCodingAgentRun: (input: CancelCodingAgentRunInput) => Promise<CodingAgentRun>
  replyCodingQuestion: (input: ReplyCodingQuestionInput) => Promise<CodingQuestionReceipt>
  replyCodingPermission: (input: ReplyCodingPermissionInput) => Promise<CodingPermissionRequest>
  codingSessionPermissions: (input: { codingRunId: string; revokeId?: string }) => Promise<import('@ai-devflow/shared').CodingSessionGrant[]>
  renewCodingPermission: (input: RenewCodingPermissionInput) => Promise<CodingPermissionRequest>
  subscribeCodingRun: (input: SubscribeCodingRunInput) => Promise<LocalExecutionState>
  listCodingAgentRuns: (input?: ListCodingAgentRunsInput) => Promise<CodingAgentRun[]>
  openManagedWorktree: (input: OpenManagedWorktreeInput) => Promise<ManagedCodingWorkspace>
  deleteManagedWorktree: (input: DeleteManagedWorktreeInput) => Promise<ManagedCodingWorkspace>
  onCodingRunStatusUpdated: (listener: (run: CodingAgentRun) => void) => () => void
  onCodingEventAppended: (listener: (event: CodingAgentEvent) => void) => () => void
  onCodingPermissionUpdated: (listener: (request: CodingPermissionRequest) => void) => () => void
  onAgentRuntimeUpdated: (listener: (snapshot: AgentRuntimeSnapshot) => void) => () => void
  onProjectGitStatusUpdated: (listener: (status: ProjectGitStatus) => void) => () => void
  onLocalStateUpdated: (listener: (state: LocalExecutionState) => void) => () => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function readRequiredString(value: Record<string, unknown>, key: string): string {
  const raw = value[key]
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`Invalid ${key}`)
  }

  return raw.trim()
}

function readExactRequiredIdentifier(
  value: Record<string, unknown>,
  key: string,
): string {
  const raw = value[key]
  if (
    typeof raw !== 'string' ||
    raw.length > WORK_REQUEST_ID_MAX_LENGTH ||
    raw.length === 0 ||
    raw.trim().length === 0 ||
    raw.trim() !== raw
  ) {
    throw new Error(`Invalid ${key}`)
  }

  return raw
}

function readExactRequiredDigest(
  value: Record<string, unknown>,
  key: string,
): string {
  const raw = value[key]
  if (typeof raw !== 'string' || !/^[a-f0-9]{64}$/u.test(raw)) {
    throw new Error(`Invalid ${key}`)
  }
  return raw
}

/** An exact recorded time: parseable and unchanged, so it can be compared as a string. */
function readExactTimestamp(
  value: Record<string, unknown>,
  key: string,
): string {
  const raw = value[key]
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 64 || raw.trim() !== raw || !Number.isFinite(Date.parse(raw))) {
    throw new Error(`Invalid ${key}`)
  }
  return raw
}

function readExactPositiveVersion(
  value: Record<string, unknown>,
  key: string,
): number {
  const raw = value[key]
  if (!Number.isInteger(raw) || Number(raw) < 1 || Number(raw) > 2_147_483_647) {
    throw new Error(`Invalid ${key}`)
  }
  return Number(raw)
}

function readExactAgentMemoryStatement(
  value: Record<string, unknown>,
  key: string,
): string {
  const raw = value[key]
  if (
    typeof raw !== 'string' ||
    raw.length === 0 ||
    raw.trim() !== raw ||
    new TextEncoder().encode(raw).byteLength > AGENT_MEMORY_CANDIDATE_TEXT_MAX_BYTES
  ) {
    throw new Error(`Invalid ${key}`)
  }
  return raw
}

function rejectUnexpectedFields(
  value: Record<string, unknown>,
  allowedFields: readonly string[],
  payloadName: string,
): void {
  const allowed = new Set(allowedFields)
  const unexpected = Object.keys(value).find((key) => !allowed.has(key))
  if (unexpected) {
    throw new Error(`Invalid ${payloadName}: unexpected field ${unexpected}`)
  }
}

function isThemePreference(value: unknown): value is LocalSettings['themePreference'] {
  return value === 'light' || value === 'dark' || value === 'system'
}

function isMcpServer(value: unknown): value is McpServerDefinition {
  return (
    isRecord(value) &&
    typeof value['id'] === 'string' &&
    typeof value['name'] === 'string' &&
    typeof value['command'] === 'string' &&
    (value['permission'] === 'read' ||
      value['permission'] === 'write' ||
      value['permission'] === 'network' ||
      value['permission'] === 'shell') &&
    typeof value['enabledLocally'] === 'boolean' &&
    typeof value['lastAuditEvent'] === 'string'
  )
}

export function parseContextCollapseEnabled(value: unknown): boolean {
  if (typeof value !== 'boolean') throw new Error('[invalid_input] enabled')
  return value
}

export function parseManualCompactInput(value: unknown): ManualCompactInput {
  const input = strictFields(value, ['sessionId', 'target'])
  const sessionId = boundedId(input.sessionId, 'sessionId')
  if (!Object.hasOwn(input, 'target')) return { sessionId }
  if (input.target !== 'coding' && input.target !== 'conversation') throw new Error('[invalid_input] target')
  return { sessionId, target: input.target }
}

export function parseSaveProjectTestCommandInput(value: unknown): SaveProjectTestCommandInput {
  if (!isRecord(value)) {
    throw new Error('Invalid save project test command payload')
  }

  return {
    projectId: readRequiredString(value, 'projectId'),
    testCommand: readRequiredString(value, 'testCommand'),
  }
}

export function parseProjectGitStatusInput(value: unknown): ProjectGitStatusInput {
  if (!isRecord(value)) {
    throw new Error('Invalid project git status payload')
  }

  return {
    projectId: readRequiredString(value, 'projectId'),
  }
}

export function parseTestEnvironmentInput(value: unknown): ProjectGitStatusInput {
  const input = strictFields(value, ['projectId'])
  return { projectId: boundedId(input.projectId, 'projectId') }
}

export function parseTestEvidenceFreshnessInput(value: unknown): TestEvidenceFreshnessInput {
  if (!isRecord(value) || Object.keys(value).some((key) => key !== 'runId')) {
    throw new Error('Invalid test evidence freshness payload')
  }
  return { runId: readRequiredString(value, 'runId') }
}
export function parseValidateTestCommandInput(value: unknown): ValidateTestCommandInput {
  return parseSaveProjectTestCommandInput(value)
}

export function parseRunProjectTestsInput(value: unknown): RunProjectTestsInput {
  if (!isRecord(value)) {
    throw new Error('Invalid run project tests payload')
  }
  rejectUnexpectedFields(
    value,
    ['projectId', 'runId', 'nodeId', 'completeOnPass'],
    'run project tests payload',
  )

  return {
    ...(optionalBoolean(value.completeOnPass) === undefined ? {} : { completeOnPass: optionalBoolean(value.completeOnPass)! }),
    projectId: readRequiredString(value, 'projectId'),
    runId: readRequiredString(value, 'runId'),
    nodeId: readRequiredString(value, 'nodeId'),
  }
}

export function parseLoadEnforcementPolicyInput(value: unknown): LoadEnforcementPolicyInput {
  if (!isRecord(value)) {
    throw new Error('Invalid load enforcement policy payload')
  }

  return { projectId: readRequiredString(value, 'projectId') }
}

export function parseEvaluateGateEnforcementInput(value: unknown): EvaluateGateEnforcementInput {
  if (!isRecord(value)) {
    throw new Error('Invalid evaluate gate enforcement payload')
  }

  return {
    runId: readRequiredString(value, 'runId'),
    nodeId: readRequiredString(value, 'nodeId'),
    projectId: readRequiredString(value, 'projectId'),
  }
}

export function parseSaveGateOverrideInput(value: unknown): SaveGateOverrideInput {
  if (!isRecord(value)) {
    throw new Error('Invalid save gate override payload')
  }

  rejectUnexpectedFields(value, ['runId', 'nodeId', 'reason'], 'save gate override payload')

  return {
    runId: readRequiredString(value, 'runId'),
    nodeId: readRequiredString(value, 'nodeId'),
    reason: readRequiredString(value, 'reason'),
  }
}

export function parseListGateOverridesInput(value: unknown): ListGateOverridesInput {
  if (value === undefined || value === null) {
    return {}
  }
  if (!isRecord(value)) {
    throw new Error('Invalid list gate overrides payload')
  }
  const runId = value['runId']
  return typeof runId === 'string' && runId.trim() ? { runId: runId.trim() } : {}
}

export function parseCreateRunInput(value: unknown): CreateRunInput {
  if (!isRecord(value)) {
    throw new Error('Invalid create run payload')
  }

  return {
    title: readRequiredString(value, 'title'),
    request: readRequiredString(value, 'request'),
    projectId: readRequiredString(value, 'projectId'),
    creatorId: readRequiredString(value, 'creatorId'),
    branchName: readRequiredString(value, 'branchName'),
  }
}

export function parseDeleteRunInput(value: unknown): DeleteRunInput {
  if (!isRecord(value)) {
    throw new Error('Invalid delete run payload')
  }

  const deleteRemote = value['deleteRemote']
  if (deleteRemote !== undefined && typeof deleteRemote !== 'boolean') {
    throw new Error('Invalid deleteRemote')
  }

  return {
    runId: readRequiredString(value, 'runId'),
    deleteRemote: deleteRemote === true,
  }
}

export function parseStartAgentRuntimeInput(value: unknown): StartAgentRuntimeInput {
  if (!isRecord(value)) {
    throw new Error('Invalid start Agent Runtime payload')
  }
  rejectUnexpectedFields(
    value,
    ['runId', 'nodeId', 'localProjectId'],
    'start Agent Runtime payload',
  )
  return {
    runId: readExactRequiredIdentifier(value, 'runId'),
    nodeId: readExactRequiredIdentifier(value, 'nodeId'),
    localProjectId: readExactRequiredIdentifier(value, 'localProjectId'),
  }
}

function parseAgentRuntimeCommandInput(
  value: unknown,
  payloadName: string,
): AgentRuntimeCommandInput {
  if (!isRecord(value)) throw new Error(`Invalid ${payloadName}`)
  rejectUnexpectedFields(
    value,
    [
      'runtimeId',
      'runId',
      'localProjectId',
      'expectedVersion',
      'expectedCheckpointVersion',
    ],
    payloadName,
  )
  const expectedVersion = value.expectedVersion
  const expectedCheckpointVersion = value.expectedCheckpointVersion
  if (
    !Number.isInteger(expectedVersion) ||
    Number(expectedVersion) <= 0 ||
    Number(expectedVersion) > 2_147_483_647 ||
    !Number.isInteger(expectedCheckpointVersion) ||
    Number(expectedCheckpointVersion) <= 0 ||
    Number(expectedCheckpointVersion) > 2_147_483_647
  ) {
    throw new Error(`Invalid ${payloadName} version`)
  }
  return {
    runtimeId: readExactRequiredIdentifier(value, 'runtimeId'),
    runId: readExactRequiredIdentifier(value, 'runId'),
    localProjectId: readExactRequiredIdentifier(value, 'localProjectId'),
    expectedVersion: Number(expectedVersion),
    expectedCheckpointVersion: Number(expectedCheckpointVersion),
  }
}

export function parseAdvanceAgentRuntimeInput(value: unknown): AdvanceAgentRuntimeInput {
  return parseAgentRuntimeCommandInput(value, 'advance Agent Runtime payload')
}

export function parseCancelAgentRuntimeInput(value: unknown): CancelAgentRuntimeInput {
  return parseAgentRuntimeCommandInput(value, 'cancel Agent Runtime payload')
}

export function parseListAgentRuntimesInput(value: unknown): ListAgentRuntimesInput {
  if (!isRecord(value)) throw new Error('Invalid list Agent Runtimes payload')
  rejectUnexpectedFields(
    value,
    ['runId', 'localProjectId'],
    'list Agent Runtimes payload',
  )
  return {
    runId: readExactRequiredIdentifier(value, 'runId'),
    localProjectId: readExactRequiredIdentifier(value, 'localProjectId'),
  }
}

export function parseGetAgentRuntimeInput(value: unknown): GetAgentRuntimeInput {
  if (!isRecord(value)) throw new Error('Invalid get Agent Runtime payload')
  rejectUnexpectedFields(
    value,
    ['runtimeId', 'runId', 'localProjectId'],
    'get Agent Runtime payload',
  )
  return {
    runtimeId: readExactRequiredIdentifier(value, 'runtimeId'),
    runId: readExactRequiredIdentifier(value, 'runId'),
    localProjectId: readExactRequiredIdentifier(value, 'localProjectId'),
  }
}

export function parseListCoordinationSessionsInput(
  value: unknown,
): ListCoordinationSessionsInput {
  if (!isRecord(value)) throw new Error('Invalid list Agent Coordinations payload')
  rejectUnexpectedFields(
    value,
    ['runId', 'localProjectId'],
    'list Agent Coordinations payload',
  )
  return {
    runId: readExactRequiredIdentifier(value, 'runId'),
    localProjectId: readExactRequiredIdentifier(value, 'localProjectId'),
  }
}

export function parseGetCoordinationSessionInput(
  value: unknown,
): GetCoordinationSessionInput {
  if (!isRecord(value)) throw new Error('Invalid get Agent Coordination payload')
  rejectUnexpectedFields(
    value,
    ['coordinationId', 'runId', 'localProjectId'],
    'get Agent Coordination payload',
  )
  return {
    coordinationId: readExactRequiredIdentifier(value, 'coordinationId'),
    runId: readExactRequiredIdentifier(value, 'runId'),
    localProjectId: readExactRequiredIdentifier(value, 'localProjectId'),
  }
}

export function parseStartCoordinationPlanInput(
  value: unknown,
): StartCoordinationPlanInput {
  if (!isRecord(value)) throw new Error('Invalid start Agent Coordination plan payload')
  rejectUnexpectedFields(
    value,
    ['planId', 'runId', 'nodeId', 'localProjectId', 'expectedRunVersion'],
    'start Agent Coordination plan payload',
  )
  if (value.planId !== 'bounded-repair-v1') throw new Error('Invalid planId')
  return {
    planId: value.planId,
    runId: readExactRequiredIdentifier(value, 'runId'),
    nodeId: readExactRequiredIdentifier(value, 'nodeId'),
    localProjectId: readExactRequiredIdentifier(value, 'localProjectId'),
    expectedRunVersion: readExactPositiveVersion(value, 'expectedRunVersion'),
  }
}

function parseCoordinationSessionCommandInput(
  value: unknown,
  payloadName: string,
): ResumeCoordinationSessionInput {
  if (!isRecord(value)) throw new Error(`Invalid ${payloadName}`)
  rejectUnexpectedFields(
    value,
    ['coordinationId', 'runId', 'localProjectId', 'expectedSessionVersion'],
    payloadName,
  )
  return {
    coordinationId: readExactRequiredIdentifier(value, 'coordinationId'),
    runId: readExactRequiredIdentifier(value, 'runId'),
    localProjectId: readExactRequiredIdentifier(value, 'localProjectId'),
    expectedSessionVersion: readExactPositiveVersion(value, 'expectedSessionVersion'),
  }
}

export function parseResumeCoordinationSessionInput(
  value: unknown,
): ResumeCoordinationSessionInput {
  return parseCoordinationSessionCommandInput(value, 'resume Agent Coordination payload')
}

export function parseStartCoordinationTaskInput(
  value: unknown,
): StartCoordinationTaskInput {
  if (!isRecord(value)) throw new Error('Invalid start Agent Coordination task payload')
  rejectUnexpectedFields(
    value,
    [
      'coordinationId',
      'runId',
      'localProjectId',
      'expectedSessionVersion',
      'taskId',
      'expectedTaskVersion',
    ],
    'start Agent Coordination task payload',
  )
  return {
    coordinationId: readExactRequiredIdentifier(value, 'coordinationId'),
    runId: readExactRequiredIdentifier(value, 'runId'),
    localProjectId: readExactRequiredIdentifier(value, 'localProjectId'),
    expectedSessionVersion: readExactPositiveVersion(value, 'expectedSessionVersion'),
    taskId: readExactRequiredIdentifier(value, 'taskId'),
    expectedTaskVersion: readExactPositiveVersion(value, 'expectedTaskVersion'),
  }
}

export function parseCancelCoordinationSessionInput(
  value: unknown,
): CancelCoordinationSessionInput {
  if (!isRecord(value)) throw new Error('Invalid cancel Agent Coordination payload')
  rejectUnexpectedFields(
    value,
    [
      'coordinationId',
      'runId',
      'localProjectId',
      'expectedSessionVersion',
      'confirmation',
    ],
    'cancel Agent Coordination payload',
  )
  if (value.confirmation !== 'cancel-coordination') {
    throw new Error('Invalid confirmation')
  }
  return {
    coordinationId: readExactRequiredIdentifier(value, 'coordinationId'),
    runId: readExactRequiredIdentifier(value, 'runId'),
    localProjectId: readExactRequiredIdentifier(value, 'localProjectId'),
    expectedSessionVersion: readExactPositiveVersion(value, 'expectedSessionVersion'),
    confirmation: 'cancel-coordination',
  }
}

export function parseListAgentMemoryLifecycleInput(
  value: unknown,
): ListAgentMemoryLifecycleInput {
  if (!isRecord(value)) throw new Error('Invalid list Agent Memory lifecycle payload')
  rejectUnexpectedFields(
    value,
    ['runtimeId', 'runId', 'localProjectId'],
    'list Agent Memory lifecycle payload',
  )
  return readAgentMemoryLifecycleSelection(value)
}

export function parseProjectMemoryProjectInput(value: unknown): { projectId: string } {
  if (!isRecord(value)) throw new Error('Invalid project Memory payload')
  rejectUnexpectedFields(value, ['projectId'], 'project Memory payload')
  return { projectId: readExactRequiredIdentifier(value, 'projectId') }
}

/** The endpoint is normalized by Main; an omitted apiKey keeps the saved key and '' removes it. */
export function parseConfigureProjectMemoryInput(value: unknown): ConfigureProjectMemoryInput {
  if (!isRecord(value)) throw new Error('Invalid project Memory configuration payload')
  rejectUnexpectedFields(value, ['projectId', 'enabled', 'endpoint', 'providerId', 'apiKey'], 'project Memory configuration payload')
  if (typeof value.enabled !== 'boolean') throw new Error('Invalid project Memory enabled flag')
  if (typeof value.endpoint !== 'string' || !value.endpoint.trim() || value.endpoint.length > 2_000) {
    throw new Error('Invalid project Memory endpoint')
  }
  if (value.apiKey !== undefined && (typeof value.apiKey !== 'string' || value.apiKey.length > 4_096 || /[\r\n\0]/u.test(value.apiKey))) {
    throw new Error('Invalid project Memory API key')
  }
  return {
    projectId: readExactRequiredIdentifier(value, 'projectId'),
    enabled: value.enabled,
    endpoint: value.endpoint.trim(),
    providerId: readExactRequiredIdentifier(value, 'providerId'),
    ...(value.apiKey === undefined ? {} : { apiKey: value.apiKey }),
  }
}

const PROJECT_MEMORY_ID = /^[A-Za-z0-9_-]{1,100}$/u
function readProjectMemoryId(value: Record<string, unknown>): string {
  if (typeof value.memoryId !== 'string' || !PROJECT_MEMORY_ID.test(value.memoryId)) throw new Error('Invalid project Memory id')
  return value.memoryId
}
export function parseListProjectMemoriesInput(value: unknown): ListProjectMemoriesInput {
  if (!isRecord(value)) throw new Error('Invalid project Memory list payload')
  rejectUnexpectedFields(value, ['projectId', 'kind', 'query', 'offset'], 'project Memory list payload')
  if (!PROJECT_MEMORY_KINDS.includes(value.kind as never)) throw new Error('Invalid project Memory kind')
  if (value.query !== undefined && (typeof value.query !== 'string' || value.query.length > 200 || value.query.includes('\0'))) {
    throw new Error('Invalid project Memory search')
  }
  if (value.offset !== undefined && (!Number.isSafeInteger(value.offset) || Number(value.offset) < 0 || Number(value.offset) > 100_000)) {
    throw new Error('Invalid project Memory offset')
  }
  return { projectId: readExactRequiredIdentifier(value, 'projectId'), kind: value.kind as ListProjectMemoriesInput['kind'],
    ...(typeof value.query === 'string' && value.query.trim() ? { query: value.query.trim() } : {}),
    ...(value.offset === undefined ? {} : { offset: Number(value.offset) }) }
}
export function parseSetStandingAgreementInput(value: unknown): SetStandingAgreementInput {
  if (!isRecord(value) || value.confirm !== 'user-authored' || typeof value.expectedRevision !== 'string' ||
      !/^[a-f0-9]{64}$/.test(value.expectedRevision)) throw new Error('请本人确认当前项目的常驻约定。')
  rejectUnexpectedFields(value, ['projectId', 'confirm', 'expectedRevision', 'text'], 'standing agreement')
  validateStandingText(value.text)
  return { projectId: readExactRequiredIdentifier(value, 'projectId'), expectedRevision: value.expectedRevision,
    text: value.text.trim(), confirm: 'user-authored' }
}
function readMemoryTarget(value: Record<string, unknown>) {
  if (typeof value.expectedRevision !== 'string' || !/^[0-9a-f]{64}$/.test(value.expectedRevision))
    throw Error('请刷新记忆后重试。')
  return {
    projectId: readExactRequiredIdentifier(value, 'projectId'),
    memoryId: readProjectMemoryId(value),
    expectedRevision: value.expectedRevision,
  }
}
export function parseReviewProjectMemoryInput(value: unknown): ReviewProjectMemoryInput {
  if (!isRecord(value) || (value.action !== 'confirm' && value.action !== 'quarantine'))
    throw Error('未知的记忆处理方式。')
  rejectUnexpectedFields(
    value,
    ['projectId', 'memoryId', 'action', 'expectedRevision'],
    'project Memory review payload',
  )
  return { ...readMemoryTarget(value), action: value.action }
}
export function parseUpdateProjectMemoryInput(value: unknown): UpdateProjectMemoryInput {
  if (!isRecord(value)) throw new Error('Invalid project Memory update payload')
  rejectUnexpectedFields(value, ['projectId', 'memoryId', 'text', 'expectedRevision'], 'project Memory update payload')
  if (
    typeof value.text !== 'string' ||
    !value.text.trim() ||
    new TextEncoder().encode(value.text).byteLength > PROJECT_MEMORY_MAX_EDIT_BYTES ||
    value.text.includes('\0')
  ) {
    throw new Error('记忆内容不能为空，且不能超过 4 KB。')
  }
  return { ...readMemoryTarget(value), text: value.text.trim() }
}
export function parseForgetProjectMemoryInput(value: unknown): ForgetProjectMemoryInput {
  if (!isRecord(value)) throw new Error('Invalid project Memory forget payload')
  rejectUnexpectedFields(value, ['projectId', 'memoryId', 'expectedRevision'], 'project Memory forget payload')
  return readMemoryTarget(value)
}
export function parseForgetProjectMemorySourceInput(value: unknown): ForgetProjectMemorySourceInput {
  if (!isRecord(value)) throw new Error('Invalid project Memory source payload')
  rejectUnexpectedFields(value, ['projectId', 'documentId'], 'project Memory source payload')
  return {
    projectId: readExactRequiredIdentifier(value, 'projectId'),
    documentId: readExactRequiredIdentifier(value, 'documentId'),
  }
}
export function parseClearProjectMemoryInput(value: unknown): ClearProjectMemoryInput {
  if (!isRecord(value)) throw new Error('Invalid project Memory clear payload')
  rejectUnexpectedFields(value, ['projectId', 'bankId', 'confirm'], 'project Memory clear payload')
  if (value.confirm !== 'clear') throw new Error('Clearing project Memory requires explicit confirmation')
  if (typeof value.bankId !== 'string' || !/^df-memory-[a-f0-9]{32}$/u.test(value.bankId))
    throw new Error('Invalid memory bank')
  return { projectId: readExactRequiredIdentifier(value, 'projectId'), bankId: value.bankId, confirm: 'clear' }
}
export function parseRefreshProjectKnowledgePageInput(value: unknown): RefreshProjectKnowledgePageInput {
  if (!isRecord(value)) throw new Error('Invalid knowledge page payload')
  rejectUnexpectedFields(value, ['projectId', 'pageId'], 'knowledge page payload')
  const page = PROJECT_KNOWLEDGE_PAGES.find((item) => item.id === value.pageId)
  if (!page) throw new Error('Invalid knowledge page id')
  return { projectId: readExactRequiredIdentifier(value, 'projectId'), pageId: page.id }
}

/** `runtimeId` is optional: omitted selects the project-wide Memory view (ADR 0024). */
function readAgentMemoryLifecycleSelection(value: Record<string, unknown>): AgentMemoryLifecycleSelection {
  if (value.runtimeId !== undefined && value.runId === undefined) {
    throw new Error('Agent Runtime Memory selection requires runId')
  }
  return {
    ...(value.runtimeId === undefined ? {} : { runtimeId: readExactRequiredIdentifier(value, 'runtimeId') }),
    ...(value.runId === undefined ? {} : { runId: readExactRequiredIdentifier(value, 'runId') }),
    localProjectId: readExactRequiredIdentifier(value, 'localProjectId'),
  }
}

export function parsePromoteAgentMemoryCandidateInput(
  value: unknown,
): PromoteAgentMemoryCandidateInput {
  if (!isRecord(value)) throw new Error('Invalid promote Agent Memory candidate payload')
  rejectUnexpectedFields(
    value,
    [
      'runtimeId',
      'runId',
      'localProjectId',
      'candidateId',
      'expectedContentDigest',
      'expectedProvenanceDigest',
    ],
    'promote Agent Memory candidate payload',
  )
  return {
    ...readAgentMemoryLifecycleSelection(value),
    candidateId: readExactRequiredIdentifier(value, 'candidateId'),
    expectedContentDigest: readExactRequiredDigest(value, 'expectedContentDigest'),
    expectedProvenanceDigest: readExactRequiredDigest(value, 'expectedProvenanceDigest'),
  }
}

export function parseDismissAgentMemoryCandidateInput(
  value: unknown,
): DismissAgentMemoryCandidateInput {
  if (!isRecord(value)) throw new Error('Invalid dismiss Agent Memory candidate payload')
  rejectUnexpectedFields(
    value,
    [
      'runtimeId',
      'runId',
      'localProjectId',
      'candidateId',
      'expectedContentDigest',
      'expectedProvenanceDigest',
    ],
    'dismiss Agent Memory candidate payload',
  )
  return {
    ...readAgentMemoryLifecycleSelection(value),
    candidateId: readExactRequiredIdentifier(value, 'candidateId'),
    expectedContentDigest: readExactRequiredDigest(value, 'expectedContentDigest'),
    expectedProvenanceDigest: readExactRequiredDigest(value, 'expectedProvenanceDigest'),
  }
}

export function parseReviseAgentMemoryInput(value: unknown): ReviseAgentMemoryInput {
  if (!isRecord(value)) throw new Error('Invalid revise Agent Memory payload')
  rejectUnexpectedFields(
    value,
    [
      'runtimeId',
      'runId',
      'localProjectId',
      'memoryId',
      'expectedRevision',
      'expectedHeadVersion',
      'expectedContentDigest',
      'expectedProvenanceDigest',
      'statement',
      'pin',
    ],
    'revise Agent Memory payload',
  )
  if (value.pin !== undefined && typeof value.pin !== 'boolean') throw new Error('Invalid pin')
  return {
    ...readAgentMemoryLifecycleSelection(value),
    memoryId: readExactRequiredIdentifier(value, 'memoryId'),
    expectedRevision: readExactPositiveVersion(value, 'expectedRevision'),
    expectedHeadVersion: readExactPositiveVersion(value, 'expectedHeadVersion'),
    expectedContentDigest: readExactRequiredDigest(value, 'expectedContentDigest'),
    expectedProvenanceDigest: readExactRequiredDigest(value, 'expectedProvenanceDigest'),
    statement: readExactAgentMemoryStatement(value, 'statement'),
    ...(value.pin === undefined ? {} : { pin: value.pin }),
  }
}

export function parseDeleteAgentMemoryInput(value: unknown): DeleteAgentMemoryInput {
  if (!isRecord(value)) throw new Error('Invalid delete Agent Memory payload')
  rejectUnexpectedFields(
    value,
    [
      'runtimeId',
      'runId',
      'localProjectId',
      'memoryId',
      'expectedRevision',
      'expectedHeadVersion',
      'expectedContentDigest',
      'expectedProvenanceDigest',
    ],
    'delete Agent Memory payload',
  )
  return {
    ...readAgentMemoryLifecycleSelection(value),
    memoryId: readExactRequiredIdentifier(value, 'memoryId'),
    expectedRevision: readExactPositiveVersion(value, 'expectedRevision'),
    expectedHeadVersion: readExactPositiveVersion(value, 'expectedHeadVersion'),
    expectedContentDigest: readExactRequiredDigest(value, 'expectedContentDigest'),
    expectedProvenanceDigest: readExactRequiredDigest(value, 'expectedProvenanceDigest'),
  }
}

export function parseCancelWorkflowAgentNodeInput(value: unknown): { runId: string; nodeId: string } {
  if (!isRecord(value)) throw new Error('Invalid cancel workflow agent node payload')
  rejectUnexpectedFields(value, ['runId', 'nodeId'], 'cancel workflow agent node payload')
  return {
    runId: readExactRequiredIdentifier(value, 'runId'),
    nodeId: readExactRequiredIdentifier(value, 'nodeId'),
  }
}

function readDesignInputIdentity(item: unknown): DesignRevisionIdentity {
  if (!isRecord(item)) throw new Error('Invalid design input identity')
  rejectUnexpectedFields(item, ['artifactId', 'updatedAt', 'contentDigest'], 'design input identity')
  return { artifactId: readExactRequiredIdentifier(item, 'artifactId'), updatedAt: readExactTimestamp(item, 'updatedAt'),
    contentDigest: readExactRequiredDigest(item, 'contentDigest') }
}

export function parseCompleteWorkflowAgentNodeInput(value: unknown): CompleteWorkflowAgentNodeInput {
  if (!isRecord(value)) {
    throw new Error('Invalid complete workflow agent node payload')
  }
  if ('artifact' in value || 'artifacts' in value || 'event' in value || 'run' in value) {
    throw new Error('Invalid complete workflow agent node payload: artifact/run/event fields are not accepted')
  }

  const revision = value['designRevision']
  let designRevision: DesignRevisionRequest | undefined
  if (revision !== undefined) {
    if (!isRecord(revision)) throw new Error('Invalid design revision')
    rejectUnexpectedFields(revision, ['expectedRunVersion', 'previous', 'proposals', 'changeRequest'], 'design revision')
    const changeRequest = revision['changeRequest']
    if (changeRequest !== undefined && (typeof changeRequest !== 'string' || changeRequest.includes('\u0000') ||
      !changeRequest.trim() || changeRequest.trim().length > 4000)) {
      throw new Error('Invalid design revision')
    }
    if (!Array.isArray(revision['proposals']) || revision['proposals'].length < (changeRequest === undefined ? 1 : 0) ||
      revision['proposals'].length > 20) {
      throw new Error('Invalid design proposal selection')
    }
    const proposals = revision['proposals'].map(readDesignInputIdentity)
    if (new Set(proposals.map((item) => item.artifactId)).size !== proposals.length) throw new Error('Duplicate design proposal')
    designRevision = { expectedRunVersion: readExactPositiveVersion(revision, 'expectedRunVersion'),
      previous: readDesignInputIdentity(revision['previous']), proposals,
      ...(changeRequest === undefined ? {} : { changeRequest }) }
  }

  return {
    runId: readRequiredString(value, 'runId'),
    nodeId: readRequiredString(value, 'nodeId'),
    userId: readRequiredString(value, 'userId'),
    userName: readRequiredString(value, 'userName'),
    ...(designRevision ? { designRevision } : {}),
    ...(typeof value['providerId'] === 'string' && value['providerId'].trim()
      ? { providerId: value['providerId'].trim() }
      : {}),
    ...(value['executor'] === 'direct-provider' || value['executor'] === 'local-agent'
      ? { executor: value['executor'] }
      : {}),
  }
}

export function parseRequestClarificationChangesInput(value: unknown): RequestClarificationChangesInput {
  if (!isRecord(value)) throw new Error('Invalid request clarification changes payload')
  rejectUnexpectedFields(
    value,
    ['runId', 'nodeId', 'artifactId', 'revision', 'revisionDigest', 'reason', 'proposals'],
    'request clarification changes payload',
  )
  let proposals: DesignRevisionIdentity[] | undefined
  if (value['proposals'] !== undefined) {
    const raw = value['proposals']
    if (!Array.isArray(raw) || raw.length > 20) throw new Error('Invalid clarification proposal selection')
    try {
      proposals = raw.map(readDesignInputIdentity)
    } catch {
      throw new Error('Invalid clarification proposal selection')
    }
    if (new Set(proposals.map((item) => item.artifactId)).size !== proposals.length) {
      throw new Error('Invalid clarification proposal selection')
    }
  }
  return {
    runId: readRequiredString(value, 'runId'),
    nodeId: readRequiredString(value, 'nodeId'),
    artifactId: readRequiredString(value, 'artifactId'),
    revision: readExactPositiveVersion(value, 'revision'),
    revisionDigest: readExactRequiredDigest(value, 'revisionDigest'),
    reason: readRequiredString(value, 'reason'),
    ...(proposals ? { proposals } : {}),
  }
}

function parseDeliveryArtifactCommandInput(
  value: unknown,
  payloadName: string,
): CreatePrDraftInput {
  if (!isRecord(value)) {
    throw new Error(`Invalid ${payloadName}`)
  }
  rejectUnexpectedFields(value, ['runId', 'nodeId'], payloadName)

  return {
    runId: readRequiredString(value, 'runId'),
    nodeId: readRequiredString(value, 'nodeId'),
  }
}

export function parseCreatePrDraftInput(value: unknown): CreatePrDraftInput {
  return parseDeliveryArtifactCommandInput(value, 'create PR draft payload')
}

export function parsePrepareGitHubDeliveryInput(
  value: unknown,
): PrepareGitHubDeliveryInput {
  return parseDeliveryArtifactCommandInput(
    value,
    'prepare GitHub delivery payload',
  )
}

function parseExactGitHubDeliveryIntentInput(
  value: unknown,
  payloadName: string,
): ResumeGitHubDeliveryInput {
  if (!isRecord(value)) {
    throw new Error(`Invalid ${payloadName}`)
  }
  rejectUnexpectedFields(
    value,
    ['intentId', 'expectedUpdatedAt'],
    payloadName,
  )
  const intentId = readExactRequiredIdentifier(value, 'intentId')
  if (
    intentId.startsWith('~') ||
    intentId.includes('/') ||
    intentId.includes('\\') ||
    /[\u0000-\u001f\u007f]/u.test(intentId)
  ) {
    throw new Error('Invalid intentId')
  }
  const expectedUpdatedAt = value['expectedUpdatedAt']
  if (
    typeof expectedUpdatedAt !== 'string' ||
    expectedUpdatedAt.length === 0 ||
    expectedUpdatedAt.trim() !== expectedUpdatedAt
  ) {
    throw new Error('Invalid expectedUpdatedAt')
  }
  const parsedTimestamp = Date.parse(expectedUpdatedAt)
  if (
    !Number.isFinite(parsedTimestamp) ||
    new Date(parsedTimestamp).toISOString() !== expectedUpdatedAt
  ) {
    throw new Error('Invalid expectedUpdatedAt')
  }
  return { intentId, expectedUpdatedAt }
}

export function parseResumeGitHubDeliveryInput(
  value: unknown,
): ResumeGitHubDeliveryInput {
  return parseExactGitHubDeliveryIntentInput(
    value,
    'resume GitHub delivery payload',
  )
}

export function parseReviseGitHubDeliveryInput(
  value: unknown,
): ReviseGitHubDeliveryInput {
  return parseExactGitHubDeliveryIntentInput(
    value,
    'revise GitHub delivery payload',
  )
}

export function parseRetryGitHubDeliveryInput(
  value: unknown,
): RetryGitHubDeliveryInput {
  return parseExactGitHubDeliveryIntentInput(
    value,
    'retry GitHub delivery payload',
  )
}

export function parseStopGitHubDeliveryInput(
  value: unknown,
): StopGitHubDeliveryInput {
  return parseExactGitHubDeliveryIntentInput(
    value,
    'stop GitHub delivery payload',
  )
}

export function parseVerifyGitHubDeliveryRevocationInput(
  value: unknown,
): VerifyGitHubDeliveryRevocationInput {
  return parseExactGitHubDeliveryIntentInput(
    value,
    'verify GitHub delivery revocation payload',
  )
}

export function parseCreateAcceptanceBundleInput(
  value: unknown,
): CreateAcceptanceBundleInput {
  return parseDeliveryArtifactCommandInput(
    value,
    'create acceptance bundle payload',
  )
}

export function parseBriefRecoveryInput(value:unknown):BriefRecoveryInput {
  if (!isRecord(value)) throw new Error('Invalid recovery request')
  rejectUnexpectedFields(value,['runId','nodeId','expectedRunVersion','expectedDesignRevision'],'recovery request')
  return { runId:readExactRequiredIdentifier(value,'runId'), nodeId:readExactRequiredIdentifier(value,'nodeId'),
    expectedRunVersion:readExactPositiveVersion(value,'expectedRunVersion'), expectedDesignRevision:readDesignInputIdentity(value.expectedDesignRevision) }
}

export function parseApproveGateInput(value: unknown): ApproveGateInput {
  if (!isRecord(value)) {
    throw new Error('Invalid approve gate payload')
  }

  rejectUnexpectedFields(value, ['runId', 'nodeId', 'expectedClarificationRevision', 'expectedDesignRevision', 'expectedAcceptance'], 'approve gate payload')

  const acceptance = value['expectedAcceptance']
  if (acceptance !== undefined) {
    if (!isRecord(acceptance) || value['expectedClarificationRevision'] !== undefined || value['expectedDesignRevision'] !== undefined)
      throw new Error('Invalid expected acceptance')
    rejectUnexpectedFields(acceptance, ['runVersion', 'artifactId', 'reviewId', 'digest'], 'expected acceptance')
    return {
      runId: readRequiredString(value, 'runId'),
      nodeId: readRequiredString(value, 'nodeId'),
      expectedAcceptance: {
        runVersion: readExactPositiveVersion(acceptance, 'runVersion'),
        artifactId: readExactRequiredIdentifier(acceptance, 'artifactId'),
        reviewId: readExactRequiredIdentifier(acceptance, 'reviewId'),
        digest: readExactRequiredDigest(acceptance, 'digest'),
      },
    }
  }
  const expected = value['expectedClarificationRevision']
  if (expected !== undefined && !isRecord(expected)) {
    throw new Error('Invalid expected clarification revision')
  }
  // The design version the approver saw (plan S4, Z2); exact fields only.
  const expectedDesign = value['expectedDesignRevision']
  if (expectedDesign !== undefined && !isRecord(expectedDesign)) {
    throw new Error('Invalid expected design revision')
  }
  if (expectedDesign) {
    rejectUnexpectedFields(expectedDesign, ['artifactId', 'updatedAt', 'contentDigest'], 'expected design revision')
  }

  return {
    runId: readRequiredString(value, 'runId'),
    nodeId: readRequiredString(value, 'nodeId'),
    ...(expected
      ? {
          expectedClarificationRevision: {
            artifactId: readExactRequiredIdentifier(expected, 'artifactId'),
            revision: readExactPositiveVersion(expected, 'revision'),
            revisionDigest: readExactRequiredDigest(expected, 'revisionDigest'),
          },
        }
      : {}),
    ...(expectedDesign
      ? {
          expectedDesignRevision: {
            artifactId: readExactRequiredIdentifier(expectedDesign, 'artifactId'),
            updatedAt: readExactTimestamp(expectedDesign, 'updatedAt'),
            contentDigest: readExactRequiredDigest(expectedDesign, 'contentDigest'),
          },
        }
      : {}),
  }
}

export function parseSettingsInput(value: unknown): Partial<LocalSettings> {
  if (!isRecord(value)) {
    throw new Error('Invalid settings payload')
  }

  const selectedAgentProviderId = value['selectedAgentProviderId']
  if (selectedAgentProviderId !== undefined && (
    typeof selectedAgentProviderId !== 'string' || selectedAgentProviderId.length > 200 ||
    selectedAgentProviderId !== selectedAgentProviderId.trim() || /[\u0000-\u001f\u007f]/u.test(selectedAgentProviderId)
  )) throw new Error('Invalid selectedAgentProviderId')

  const themePreference = value['themePreference']
  if (themePreference !== undefined && !isThemePreference(themePreference)) {
    throw new Error('Invalid themePreference')
  }
  const knowledgeReviewExecutor = value['knowledgeReviewExecutor']
  if (knowledgeReviewExecutor !== undefined && knowledgeReviewExecutor !== 'direct-provider' && knowledgeReviewExecutor !== 'local-agent' && knowledgeReviewExecutor !== 'native-agent') {
    throw new Error('Invalid knowledgeReviewExecutor')
  }

  return {
    ...(themePreference ? { themePreference } : {}),
    ...(selectedAgentProviderId !== undefined ? { selectedAgentProviderId } : {}),
    ...(knowledgeReviewExecutor !== undefined ? { knowledgeReviewExecutor } : {}),
  }
}

export function parseMcpServersInput(value: unknown): McpServerDefinition[] {
  if (!Array.isArray(value) || !value.every(isMcpServer)) {
    throw new Error('Invalid MCP servers payload')
  }

  return value
}

export function parseRemoteSnapshotInput(value: unknown): LoadRemoteSnapshotInput {
  if (value === undefined || value === null) {
    return {}
  }

  if (!isRecord(value)) {
    throw new Error('Invalid remote snapshot payload')
  }

  const organizationId = value['organizationId']
  if (organizationId !== undefined && (typeof organizationId !== 'string' || !organizationId.trim())) {
    throw new Error('Invalid organizationId')
  }

  return organizationId ? { organizationId: organizationId.trim() } : {}
}

export function parseListWorkRequestsInput(value: unknown): ListWorkRequestsInput {
  if (!isRecord(value)) {
    throw new Error('Invalid list Work Requests payload')
  }
  rejectUnexpectedFields(value, ['localProjectId'], 'list Work Requests payload')

  return {
    localProjectId: readExactRequiredIdentifier(value, 'localProjectId'),
  }
}

export function parseMaterializeWorkRequestInput(
  value: unknown,
): MaterializeWorkRequestInput {
  if (!isRecord(value)) {
    throw new Error('Invalid materialize Work Request payload')
  }
  rejectUnexpectedFields(
    value,
    ['localProjectId', 'workRequestId', 'expectedVersion'],
    'materialize Work Request payload',
  )

  const expectedVersion = value['expectedVersion']
  if (
    !Number.isInteger(expectedVersion) ||
    (expectedVersion as number) < 1 ||
    (expectedVersion as number) > 2_147_483_647
  ) {
    throw new Error('Invalid expectedVersion')
  }

  return {
    localProjectId: readExactRequiredIdentifier(value, 'localProjectId'),
    workRequestId: readExactRequiredIdentifier(value, 'workRequestId'),
    expectedVersion: expectedVersion as number,
  }
}

export function parseRetryRemoteSyncOperationInput(
  value: unknown,
): RetryRemoteSyncOperationInput {
  if (!isRecord(value)) {
    throw new Error('Invalid retry remote sync operation payload')
  }
  rejectUnexpectedFields(value, ['operationId'], 'retry remote sync operation payload')

  return { operationId: readRequiredString(value, 'operationId') }
}

export function parseLoadRepositoryKnowledgeInput(
  value: unknown,
): LoadRepositoryKnowledgeInput {
  if (!isRecord(value)) {
    throw new Error('Invalid load repository knowledge payload')
  }
  rejectUnexpectedFields(value, ['projectId'], 'load repository knowledge payload')

  return { projectId: readRequiredString(value, 'projectId') }
}

export function parseRefreshRepositoryKnowledgeInput(
  value: unknown,
): RefreshRepositoryKnowledgeInput {
  if (!isRecord(value)) {
    throw new Error('Invalid refresh repository knowledge payload')
  }
  rejectUnexpectedFields(value, ['projectId'], 'refresh repository knowledge payload')

  return { projectId: readRequiredString(value, 'projectId') }
}

export function parseAgentProviderRemovalInput(value: unknown, confirmation = false) {
  if (!isRecord(value)) throw new Error('Invalid provider removal payload')
  rejectUnexpectedFields(value, confirmation ? ['providerId', 'expectedUpdatedAt'] : ['providerId'], 'provider removal payload')
  const providerId = readRequiredString(value, 'providerId')
  if (providerId.length > 200 || providerId !== value['providerId'] || /[\u0000-\u001f\u007f]/u.test(providerId)) {
    throw new Error('Invalid provider ID')
  }
  return { providerId, ...(confirmation ? { expectedUpdatedAt: readRequiredString(value, 'expectedUpdatedAt') } : {}) }
}

export function parseAgentProviderCredentialInput(
  value: unknown,
): AgentProviderCredentialInput & { name: string } {
  if (!isRecord(value)) {
    throw new Error('Invalid agent provider credential payload')
  }

  const legacyProviderId = value['providerId']
  const providerId =
    typeof legacyProviderId === 'string' && legacyProviderId.trim()
      ? legacyProviderId.trim()
      : undefined
  const name = requireAgentProviderName(
    value['name'] ?? (providerId ? resolveAgentProviderDisplayName({ providerId }) : undefined),
  )
  const apiKey = readRequiredString(value, 'apiKey')
  const model = readRequiredString(value, 'model')
  const baseUrl = value['baseUrl']

  return {
    name,
    ...(value['thinking'] !== undefined ? { thinking: parseProviderThinking(value['thinking']) } : {}),
    ...(providerId ? { providerId } : {}),
    apiKey,
    model,
    ...(typeof baseUrl === 'string' && baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
  }
}

export function parseProviderThinkingInput(value: unknown): import('@ai-devflow/shared').UpdateProviderThinkingInput {
  if (!isRecord(value)) throw new Error('Invalid provider thinking payload')
  rejectUnexpectedFields(value, ['providerId', 'expectedUpdatedAt', 'thinking'], 'provider thinking payload')
  const { providerId } = parseAgentProviderRemovalInput({ providerId: value['providerId'] })
  return {
    providerId,
    expectedUpdatedAt: readRequiredString(value, 'expectedUpdatedAt'),
    thinking: parseProviderThinking(value['thinking']),
  }
}

export function parsePairDesktopInput(value: unknown): PairDesktopInput {
  if (!isRecord(value)) {
    throw new Error('Invalid desktop pairing payload')
  }

  return {
    code: readRequiredString(value, 'code'),
    localProjectId: readRequiredString(value, 'localProjectId'),
  }
}

export function parseRunKnowledgeReviewInput(value: unknown): RunKnowledgeReviewInput {
  if (!isRecord(value)) {
    throw new Error('Invalid Gate Review payload')
  }

  const runId = readRequiredString(value, 'runId')
  const nodeId = readRequiredString(value, 'nodeId')
  const projectId = readRequiredString(value, 'projectId')
  const requestedBy = readRequiredString(value, 'requestedBy')
  const runtime = value['runtime']
  if (runtime !== 'electron' && runtime !== 'api') {
    throw new Error('Invalid runtime')
  }
  const providerId = value['providerId']
  const runtimeBudgetApprovalId = value['runtimeBudgetApprovalId']
  const previousReviewId = value['previousReviewId']
  if (previousReviewId !== undefined && (typeof previousReviewId !== 'string' || !previousReviewId.trim())) {
    throw new Error('Invalid previous review confirmation')
  }
  const executor = value['executor']
  if (executor !== undefined && executor !== 'direct-provider' && executor !== 'local-agent' && executor !== 'native-agent') {
    throw new Error('Invalid Gate Review executor')
  }

  return {
    runId,
    nodeId,
    projectId,
    requestedBy,
    runtime,
    ...(executor === 'local-agent' || executor === 'native-agent' ? { executor } : {}),
    ...(typeof providerId === 'string' && providerId.trim() ? { providerId: providerId.trim() } : {}),
    ...(typeof runtimeBudgetApprovalId === 'string' && runtimeBudgetApprovalId.trim()
      ? { runtimeBudgetApprovalId: runtimeBudgetApprovalId.trim() }
      : {}),
    ...(typeof previousReviewId === 'string' ? { previousReviewId: previousReviewId.trim() } : {}),
  }
}

export function parseListAgentReviewsInput(value: unknown): ListAgentReviewsInput {
  if (value === undefined || value === null) {
    return {}
  }
  if (!isRecord(value)) {
    throw new Error('Invalid list agent reviews payload')
  }
  const runId = value['runId']
  return typeof runId === 'string' && runId.trim() ? { runId: runId.trim() } : {}
}

export function parseEnsureCodingEngineInput(value: unknown): EnsureCodingEngineInput {
  if (!isRecord(value)) {
    throw new Error('Invalid ensure coding engine payload')
  }

  return { projectId: readRequiredString(value, 'projectId') }
}

export function parseGetCodingRuntimeConfigurationInput(
  value: unknown,
): GetCodingRuntimeConfigurationInput {
  if (!isRecord(value)) throw new Error('Invalid Coding Runtime configuration payload')
  rejectUnexpectedFields(value, ['projectId'], 'Coding Runtime configuration payload')
  return { projectId: readRequiredString(value, 'projectId') }
}

export function parseSaveCodingRuntimeConfigurationInput(
  value: unknown,
): SaveCodingRuntimeConfigurationInput {
  if (!isRecord(value)) throw new Error('Invalid Coding Runtime configuration payload')
  if (value['executor'] !== 'native-model' && value['executor'] !== 'opencode-http') {
    throw new Error('Invalid Coding Runtime executor')
  }
  const executor = value['executor']
  rejectUnexpectedFields(
    value,
    executor === 'native-model'
      ? ['projectId', 'executor', 'providerId', 'nativeVersion', 'nativeMode']
      : ['projectId', 'executor', 'providerId', 'binaryPath', 'modelId', 'detectedVersion'],
    'Coding Runtime configuration payload',
  )
  const projectId = readRequiredString(value, 'projectId')
  const providerId = readRequiredString(value, 'providerId')
  const nativeMode = value['nativeMode']
  if (executor === 'native-model' && nativeMode !== undefined && (!isNativeCodingMode(nativeMode) || value['nativeVersion'] !== undefined)) throw new Error('Invalid Native coding mode')
  if (executor === 'native-model' && value['nativeVersion'] !== undefined && value['nativeVersion'] !== 2 && value['nativeVersion'] !== 3) throw new Error('Invalid Native executor version')
  return executor === 'native-model'
    ? { projectId, executor, providerId, ...(isNativeCodingMode(nativeMode) ? { nativeMode } : {}), ...(value['nativeVersion'] ? { nativeVersion: value['nativeVersion'] as 2 | 3 } : {}) }
    : {
        projectId,
        executor,
        providerId,
        binaryPath: readRequiredString(value, 'binaryPath'),
        modelId: readRequiredString(value, 'modelId'),
        detectedVersion: readRequiredString(value, 'detectedVersion'),
      }
}

export function parseGetCodingRuntimeReadinessInput(
  value: unknown,
): GetCodingRuntimeReadinessInput {
  if (!isRecord(value)) throw new Error('Invalid Coding Runtime readiness payload')
  rejectUnexpectedFields(
    value,
    ['runId', 'nodeId', 'projectId', 'requestedBy', 'runtimeBudgetApprovalId'],
    'Coding Runtime readiness payload',
  )
  const runtimeBudgetApprovalId = value['runtimeBudgetApprovalId']
  return {
    runId: readRequiredString(value, 'runId'),
    nodeId: readRequiredString(value, 'nodeId'),
    projectId: readRequiredString(value, 'projectId'),
    requestedBy: readRequiredString(value, 'requestedBy'),
    ...(typeof runtimeBudgetApprovalId === 'string' && runtimeBudgetApprovalId.trim()
      ? { runtimeBudgetApprovalId: runtimeBudgetApprovalId.trim() }
      : {}),
  }
}

export function parseGetCodingChangeSetPreviewInput(
  value: unknown,
): GetCodingChangeSetPreviewInput {
  if (!isRecord(value)) throw new Error('Invalid Coding Change Set preview payload')
  rejectUnexpectedFields(
    value,
    ['changeSetId', 'codingRunId'],
    'Coding Change Set preview payload',
  )
  return {
    changeSetId: readRequiredString(value, 'changeSetId'),
    codingRunId: readRequiredString(value, 'codingRunId'),
  }
}

export function parseSaveCodingRuntimeBudgetPolicyInput(
  value: unknown,
): SaveCodingRuntimeBudgetPolicyInput {
  if (!isRecord(value)) throw new Error('Invalid Coding Runtime budget policy payload')
  rejectUnexpectedFields(
    value,
    ['projectId', 'enabled', 'monthlyLimitUsd', 'warningThresholdUsd'],
    'Coding Runtime budget policy payload',
  )
  const monthlyLimitUsd = value['monthlyLimitUsd']
  const warningThresholdUsd = value['warningThresholdUsd']
  if (
    typeof value['enabled'] !== 'boolean' ||
    typeof monthlyLimitUsd !== 'number' ||
    !Number.isFinite(monthlyLimitUsd) ||
    monthlyLimitUsd <= 0 ||
    typeof warningThresholdUsd !== 'number' ||
    !Number.isFinite(warningThresholdUsd) ||
    warningThresholdUsd < 0 ||
    warningThresholdUsd > monthlyLimitUsd
  ) {
    throw new Error('Invalid Coding Runtime budget policy values')
  }
  return {
    projectId: readRequiredString(value, 'projectId'),
    enabled: value['enabled'],
    monthlyLimitUsd,
    warningThresholdUsd,
  }
}

export function parseCreateCodingRuntimeBudgetApprovalInput(
  value: unknown,
): CreateCodingRuntimeBudgetApprovalInput {
  if (!isRecord(value)) throw new Error('Invalid Coding Runtime budget approval payload')
  rejectUnexpectedFields(
    value,
    ['projectId', 'providerId', 'requestedBy', 'maxAdditionalCostUsd', 'reason'],
    'Coding Runtime budget approval payload',
  )
  const maxAdditionalCostUsd = value['maxAdditionalCostUsd']
  if (
    typeof maxAdditionalCostUsd !== 'number' ||
    !Number.isFinite(maxAdditionalCostUsd) ||
    maxAdditionalCostUsd <= 0
  ) {
    throw new Error('Invalid Coding Runtime budget approval amount')
  }
  return {
    projectId: readRequiredString(value, 'projectId'),
    requestedBy: readRequiredString(value, 'requestedBy'),
    maxAdditionalCostUsd,
    ...(value['providerId'] !== undefined ? { providerId: readRequiredString(value, 'providerId') } : {}),
    reason: readRequiredString(value, 'reason'),
  }
}

export function parseRunCodingAgentInput(value: unknown): RunCodingAgentInput {
  if (!isRecord(value)) {
    throw new Error('Invalid coding agent run payload')
  }
  rejectUnexpectedFields(
    value,
    ['runId', 'nodeId', 'projectId', 'requestedBy', 'userInstruction', 'runtimeBudgetApprovalId', 'additionalAttemptAfterCount', 'context'],
    'coding agent run payload',
  )
  const runtimeBudgetApprovalId = value['runtimeBudgetApprovalId']
  const additionalAttemptAfterCount = value['additionalAttemptAfterCount']
  if (additionalAttemptAfterCount !== undefined && (
    typeof additionalAttemptAfterCount !== 'number' || !Number.isSafeInteger(additionalAttemptAfterCount) || additionalAttemptAfterCount < 1
  )) throw new Error('Invalid additional OpenCode attempt count')

  return {
    ...(value['context'] === undefined ? {} : { context: parseCodingRetryContext(value['context']) }),
    runId: readRequiredString(value, 'runId'),
    nodeId: readRequiredString(value, 'nodeId'),
    projectId: readRequiredString(value, 'projectId'),
    requestedBy: readRequiredString(value, 'requestedBy'),
    userInstruction: readRequiredString(value, 'userInstruction'),
    ...(typeof additionalAttemptAfterCount === 'number' ? { additionalAttemptAfterCount } : {}),
    ...(typeof runtimeBudgetApprovalId === 'string' && runtimeBudgetApprovalId.trim()
      ? { runtimeBudgetApprovalId: runtimeBudgetApprovalId.trim() }
      : {}),
  }
}

export function parseStartRetryAttemptInput(value: unknown): StartRetryAttemptInput {
  if (!isRecord(value)) {
    throw new Error('Invalid retry attempt payload')
  }
  rejectUnexpectedFields(
    value,
    ['runId', 'nodeId', 'projectId', 'requestedBy', 'candidateIds', 'userInstruction'],
    'retry attempt payload',
  )
  const candidateIds = value['candidateIds']
  if (
    !Array.isArray(candidateIds) ||
    candidateIds.length === 0 ||
    !candidateIds.every((candidateId) => typeof candidateId === 'string' && candidateId.trim().length > 0)
  ) {
    throw new Error('Invalid candidateIds')
  }

  return {
    runId: readRequiredString(value, 'runId'),
    nodeId: readRequiredString(value, 'nodeId'),
    projectId: readRequiredString(value, 'projectId'),
    requestedBy: readRequiredString(value, 'requestedBy'),
    candidateIds: candidateIds.map((candidateId) => candidateId.trim()),
    userInstruction: readRequiredString(value, 'userInstruction'),
  }
}

export function parseCancelCodingAgentRunInput(value: unknown): CancelCodingAgentRunInput {
  if (!isRecord(value)) {
    throw new Error('Invalid cancel coding agent payload')
  }

  return { codingRunId: readRequiredString(value, 'codingRunId') }
}

export function parseReplyCodingQuestionInput(value: unknown): ReplyCodingQuestionInput {
  if (!isRecord(value)) throw new Error('Invalid coding question reply')
  rejectUnexpectedFields(value, ['codingRunId', 'requestId', 'revision', 'reply'], 'coding question reply')
  const revision = readRequiredString(value, 'revision')
  if (!/^[a-f0-9]{64}$/u.test(revision) || !isRecord(value.reply)) throw new Error('Invalid coding question identity')
  const reply = value.reply
  let parsed: CodingQuestionReply
  if (reply.kind === 'dismiss') {
    rejectUnexpectedFields(reply, ['kind'], 'coding question reply')
    parsed = { kind: 'dismiss' }
  } else {
    rejectUnexpectedFields(reply, ['kind', 'answers'], 'coding question reply')
    if (reply.kind !== 'answer' || !Array.isArray(reply.answers) || !reply.answers.length || reply.answers.length > 8 || JSON.stringify(reply.answers).length > 32_000) throw new Error('Invalid coding question answers')
    const answers = reply.answers.map((answer: unknown) => {
      if (!Array.isArray(answer) || !answer.length || answer.length > 17 || answer.some((label) => typeof label !== 'string' || !label.trim() || label.length > 4000 || label.includes('\0'))) throw new Error('Invalid coding question answer')
      return answer as string[]
    })
    parsed = { kind: 'answer', answers }
  }
  return { codingRunId: readRequiredString(value, 'codingRunId'), requestId: readRequiredString(value, 'requestId'), revision, reply: parsed }
}

export function parseReplyCodingPermissionInput(value: unknown): ReplyCodingPermissionInput {
  if (!isRecord(value)) {
    throw new Error('Invalid coding permission reply payload')
  }
  if (value.expected !== undefined) rejectUnexpectedFields(value, ['requestId', 'codingRunId', 'decidedBy', 'decision', 'comment', 'scope', 'expected'], 'coding permission reply')
  const decision = value['decision']
  if (decision !== 'approved' && decision !== 'rejected' && decision !== 'expired') {
    throw new Error('Invalid coding permission decision')
  }

  const scope = value['scope']
  if (scope !== undefined && scope !== 'once' && scope !== 'session') throw new Error('Invalid permission scope')
  if (scope === 'session' && decision !== 'approved') throw new Error('Session permission requires explicit approval')
  return {
    requestId: readRequiredString(value, 'requestId'),
    codingRunId: readRequiredString(value, 'codingRunId'),
    decidedBy: readRequiredString(value, 'decidedBy'),
    decision,
    ...(scope ? { scope } : {}),
    ...(value.expected === undefined ? {} : { expected: parsePermissionExpected(value.expected) }),
    comment: value.expected === undefined ? (typeof value['comment'] === 'string' ? value['comment'].trim() : '') : boundedText(value.comment ?? '', 'comment', 1000, true),
  }
}

export function parseRenewCodingPermissionInput(value: unknown): RenewCodingPermissionInput {
  if (!isRecord(value)) throw new Error('Invalid coding permission renewal payload')
  rejectUnexpectedFields(value, ['requestId', 'codingRunId', 'decidedBy'], 'coding permission renewal payload')
  return {
    requestId: readRequiredString(value, 'requestId'),
    codingRunId: readRequiredString(value, 'codingRunId'),
    decidedBy: readRequiredString(value, 'decidedBy'),
  }
}

export function parseSubscribeCodingRunInput(value: unknown): SubscribeCodingRunInput {
  if (!isRecord(value)) {
    throw new Error('Invalid subscribe coding run payload')
  }

  return { codingRunId: readRequiredString(value, 'codingRunId') }
}

export function parseListCodingAgentRunsInput(value: unknown): ListCodingAgentRunsInput {
  if (value === undefined || value === null) {
    return {}
  }
  if (!isRecord(value)) {
    throw new Error('Invalid list coding agent runs payload')
  }
  const runId = value['runId']
  return typeof runId === 'string' && runId.trim() ? { runId: runId.trim() } : {}
}

export function parseOpenManagedWorktreeInput(value: unknown): OpenManagedWorktreeInput {
  if (!isRecord(value)) {
    throw new Error('Invalid managed worktree payload')
  }

  return { workspaceId: readRequiredString(value, 'workspaceId') }
}

export function parseDeleteManagedWorktreeInput(value: unknown): DeleteManagedWorktreeInput {
  return parseOpenManagedWorktreeInput(value)
}
