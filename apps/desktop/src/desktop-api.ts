import type { ContextEngineeringApi } from '../electron/context-engineering-state'
import type { BuildTestDesktopApi, CodingRetryContext } from '../electron/build-test-contract'
import type { WorkbenchConversationApi } from '../electron/workbench-conversation-contract.js'
import type {
  AgentEvent,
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
  ReviewProjectMemoryInput,
  UpdateProjectMemoryInput,
  SetStandingAgreementInput,
  DesignRevisionIdentity,
  DesignRevisionRequest,
  AgentProviderConfig,
  AgentReviewResult,
  AgentReviewExecutionResult,
  Artifact,
  CommandSafetyResult,
  CodingAgentRun,
  CodingChangeSetPreview,
  CodingRuntimeConfiguration,
  CodingRuntimeDiscovery,
  CodingRuntimeReadiness,
  CodingAgentEvent,
  CodingPermissionDecision,
  CodingPermissionRequest,
  DesktopPairingCredential,
  GateEnforcementDecision,
  GateOverrideDecision,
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
  RemoteTeamSnapshot,
  RetryAttempt,
  RuntimeBudgetApproval,
  RuntimeBudgetPolicy,
  TestEvidence,
  WorkRequest,
  WorkflowRun,
  StageAgentExecutorKind,
} from '@ai-devflow/shared'
import type {
  AgentRuntimeCommandInput,
  AgentRuntimeListItem,
  AgentRuntimeSnapshot,
  AgentMemoryLifecycleSnapshot,
  GetAgentRuntimeInput,
  GetCoordinationSessionInput,
  CoordinationSessionSnapshot,
  ResumeCoordinationSessionInput,
  StartCoordinationTaskInput,
  CancelCoordinationSessionInput,
  DeleteAgentMemoryInput,
  DismissAgentMemoryCandidateInput,
  ListAgentMemoryLifecycleInput,
  PromoteAgentMemoryCandidateInput,
  ReviseAgentMemoryInput,
  ListAgentRuntimesInput,
  ListCoordinationSessionsInput,
  CreateRunInput,
  DeleteRunInput,
  DeleteRunResult,
  ListWorkRequestsInput,
  LoadRepositoryKnowledgeInput,
  MaterializeWorkRequestInput,
  MaterializeWorkRequestResult,
  PrepareGitHubDeliveryInput,
  PrepareGitHubDeliveryResult,
  RefreshRepositoryKnowledgeInput,
  ReviseGitHubDeliveryInput,
  ReviseGitHubDeliveryResult,
  ResumeGitHubDeliveryInput,
  ResumeGitHubDeliveryResult,
  RetryGitHubDeliveryInput,
  RetryGitHubDeliveryResult,
  StopGitHubDeliveryInput,
  StopGitHubDeliveryResult,
  StartAgentRuntimeInput,
  StartCoordinationPlanInput,
  VerifyGitHubDeliveryRevocationInput,
  VerifyGitHubDeliveryRevocationResult,
  RetryRemoteSyncOperationInput,
  DesktopDataProfileDiagnostics,
} from '../electron/ipc-contract'

export type { DesktopDataProfileDiagnostics } from '../electron/ipc-contract'

export type SaveProjectTestCommandInput = {
  projectId: string
  testCommand: string
}

export type ProjectGitStatusInput = {
  projectId: string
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
  runtime: 'electron' | 'api'
  providerId?: string
  runtimeBudgetApprovalId?: string
  previousReviewId?: string
  /** `local-agent`: read-only OpenCode session that may inspect the repository. */
  executor?: StageAgentExecutorKind
}

export type RunKnowledgeReviewResult = AgentReviewExecutionResult & {
  state: LocalExecutionState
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

export type LoadRemoteSnapshotInput = {
  organizationId?: string
}

export type PairDesktopInput = {
  code: string
  localProjectId: string
}

export type PairDesktopResult = {
  credential: DesktopPairingCredential
}

export type DevFlowDesktopApi = Partial<ContextEngineeringApi> & Partial<BuildTestDesktopApi> & {
  codingHarness?: (command: import('@ai-devflow/shared').CodingHarnessCommand) => Promise<import('@ai-devflow/shared').CodingHarnessSnapshot>
  onCodingHarnessUpdated?: (listener: (codingRunId: string) => void) => () => void
  getModelCostRecovery: (input: { projectId: string }) => Promise<import('@ai-devflow/shared').DesktopModelCostRecovery>
  retryModelCostSettlements: (input: { projectId: string }) => Promise<import('@ai-devflow/shared').DesktopModelCostRecovery>
  listDiagnosticRecords?: () => Promise<import('@ai-devflow/shared').DiagnosticRecord[]>
  listCredentialAccess?: () => Promise<import('../electron/credential-access').CredentialAccessRecord[]>
  cancelCredentialAccess?: (id: string) => Promise<boolean>
  modelBudgetContinuation?: (input: { action: 'list' } | { action: 'respond'; id: string; expectedVersion: string; confirmed: boolean }) => Promise<Array<import('../electron/model-budget-continuation').PendingBudgetContinuation>>
  onModelBudgetContinuationUpdated?: (listener: (cards: Array<import('../electron/model-budget-continuation').PendingBudgetContinuation>) => void) => () => void
  onModelBudgetUpdated?: (listener: (event: { projectId: string; providerId: string; decision: import('@ai-devflow/shared').BudgetGuardDecision }) => void) => () => void
  onCredentialAccessUpdated?: (listener: (records: import('../electron/credential-access').CredentialAccessRecord[]) => void) => () => void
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
  /** Whether each passed test result of the run still applies to the current code (hardening H3). */
  draftAcceptanceCases?: import('../electron/acceptance-draft-service').DraftAcceptanceCases
  getTestEvidenceFreshness?: (input: { runId: string }) => Promise<import('@ai-devflow/shared').TestEvidenceFreshness[]>
  watchProjectGitStatus: (input: ProjectGitStatusInput) => Promise<ProjectGitStatus>
  unwatchProjectGitStatus: (input: ProjectGitStatusInput) => Promise<void>
  saveProjectTestCommand: (input: SaveProjectTestCommandInput) => Promise<LocalProject>
  inspectTestEnvironment?: (input: ProjectGitStatusInput) => Promise<TestEnvironmentPreview>
  validateTestCommand: (input: ValidateTestCommandInput) => Promise<CommandSafetyResult>
  runProjectTests: (input: RunProjectTestsInput) => Promise<RunProjectTestsResult>
  loadEnforcementPolicy: (input: LoadEnforcementPolicyInput) => Promise<PolicySnapshot>
  evaluateGateEnforcement: (input: EvaluateGateEnforcementInput) => Promise<GateEnforcementDecision>
  acceptanceMemory?: import('../electron/acceptance-memory').AcceptanceMemory
  workflowRepair?: import('../electron/workflow-repair').WorkflowRepair
  createRun: (input: CreateRunInput) => Promise<WorkflowRun>
  deleteRun: (input: DeleteRunInput) => Promise<DeleteRunResult>
  startAgentRuntime: (input: StartAgentRuntimeInput) => Promise<AgentRuntimeSnapshot>
  advanceAgentRuntime: (input: AgentRuntimeCommandInput) => Promise<AgentRuntimeSnapshot>
  cancelAgentRuntime: (input: AgentRuntimeCommandInput) => Promise<AgentRuntimeSnapshot>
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
  memoryConsolidation?: import('../electron/memory-consolidation-control').ConsolidationApi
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
  readDeliveryReceipt?: import('../electron/delivery-receipt').ReadDeliveryReceipt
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
  recoverOversizedBrief?: (input:import('../electron/ipc-contract').BriefRecoveryInput) => Promise<ApproveGateResult>
  saveGateOverride: (input: SaveGateOverrideInput) => Promise<GateOverrideDecision>
  listGateOverrides: (input?: { runId?: string }) => Promise<GateOverrideDecision[]>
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
  listAgentReviews: (input?: { runId?: string }) => Promise<AgentReviewResult[]>
  recordAgentReviewFeedback?: (input: import('@ai-devflow/shared').RecordAgentReviewFeedbackInput) => Promise<AgentReviewResult>
  ensureCodingEngine: (input: { projectId: string }) => Promise<{ projectId: string; engine: CodingAgentRun['engine']; status: 'ready' }>
  getCodingRuntimeConfiguration: (input: {
    projectId: string
  }) => Promise<CodingRuntimeConfiguration | null>
  saveCodingRuntimeConfiguration: (input: {
    projectId: string
    executor: 'native-model' | 'opencode-http'
    nativeMode?: import('@ai-devflow/shared').NativeCodingMode
    nativeVersion?: 2 | 3
    providerId: string
    binaryPath?: string
    modelId?: string
    detectedVersion?: string
  }) => Promise<CodingRuntimeConfiguration>
  detectCodingRuntimeEngines: (input: {
    projectId: string
  }) => Promise<CodingRuntimeDiscovery>
  getCodingRuntimeReadiness: (input: {
    runId: string
    nodeId: string
    projectId: string
    requestedBy: string
    runtimeBudgetApprovalId?: string
  }) => Promise<CodingRuntimeReadiness>
  getCodingChangeSetPreview: (input: {
    changeSetId: string
    codingRunId: string
  }) => Promise<CodingChangeSetPreview>
  getCodingRuntimeBudgetPolicy: (input: {
    projectId: string
  }) => Promise<RuntimeBudgetPolicy | null>
  saveCodingRuntimeBudgetPolicy: (input: {
    projectId: string
    enabled: boolean
    monthlyLimitUsd: number
    warningThresholdUsd: number
  }) => Promise<RuntimeBudgetPolicy>
  createCodingRuntimeBudgetApproval: (input: {
    providerId?: string
    projectId: string
    requestedBy: string
    maxAdditionalCostUsd: number
    reason: string
  }) => Promise<RuntimeBudgetApproval>
  runCodingAgent: (input: RunCodingAgentInput) => Promise<RunCodingAgentResult>
  startRetryAttempt: (input: StartRetryAttemptInput) => Promise<StartRetryAttemptResult>
  cancelCodingAgentRun: (input: { codingRunId: string }) => Promise<CodingAgentRun>
  replyCodingQuestion: (input: { codingRunId: string; requestId: string; revision: string; reply: import('@ai-devflow/shared').CodingQuestionReply }) => Promise<import('@ai-devflow/shared').CodingQuestionReceipt>
  replyCodingPermission: (input: {
    requestId: string
    codingRunId: string
    decidedBy: string
    expected?: import('../electron/build-test-contract').PermissionExpected
    decision: Exclude<CodingPermissionDecision['decision'], 'superseded'>
    comment: string
    scope?: 'once' | 'session'
  }) => Promise<CodingPermissionRequest>
  subscribeCodingRun: (input: { codingRunId: string }) => Promise<LocalExecutionState>
  codingSessionPermissions: (input: { codingRunId: string; revokeId?: string }) => Promise<import('@ai-devflow/shared').CodingSessionGrant[]>
  renewCodingPermission: (input: { requestId: string; codingRunId: string; decidedBy: string }) => Promise<CodingPermissionRequest>
  listCodingAgentRuns: (input?: { runId?: string }) => Promise<CodingAgentRun[]>
  openManagedWorktree: (input: { workspaceId: string }) => Promise<ManagedCodingWorkspace>
  deleteManagedWorktree: (input: { workspaceId: string }) => Promise<ManagedCodingWorkspace>
  onCodingRunStatusUpdated: (listener: (run: CodingAgentRun) => void) => () => void
  onCodingEventAppended: (listener: (event: CodingAgentEvent) => void) => () => void
  onCodingPermissionUpdated: (listener: (request: CodingPermissionRequest) => void) => () => void
  onAgentRuntimeUpdated: (listener: (snapshot: AgentRuntimeSnapshot) => void) => () => void
  onProjectGitStatusUpdated: (listener: (status: ProjectGitStatus) => void) => () => void
  onLocalStateUpdated: (listener: (state: LocalExecutionState) => void) => () => void
}

declare global {
  interface Window {
    devflow?: Partial<ContextEngineeringApi>
    aiDevFlowDesktop?: DevFlowDesktopApi
  }
}

export function getDesktopApi(): DevFlowDesktopApi | null {
  return window.aiDevFlowDesktop ?? null
}
