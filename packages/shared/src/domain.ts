export type ThemePreference = 'light' | 'dark' | 'system'

export const TEAM_ROLES = ['owner', 'lead', 'member'] as const
export type Role = (typeof TEAM_ROLES)[number]

export type RunStatus =
  | 'created'
  | 'clarifying'
  | 'designing'
  | 'building'
  | 'testing'
  | 'paused_at_gate'
  | 'completed'
  | 'failed'
  | 'cancelled'

export type NodeStage = 'clarify' | 'design' | 'build' | 'test' | 'pr' | 'accept'

export type NodeKind = 'agent' | 'gate' | 'task' | 'test' | 'pr' | 'acceptance'

export type NodeStatus = 'pending' | 'running' | 'blocked' | 'success' | 'failed' | 'skipped'

export const WORKFLOW_CONTEXT_FIELD_IDS = [
  'raw_request',
  'artifacts',
  'knowledge_references',
  'generation_references',
  'agent_review',
  'test_evidence',
  'trace',
  'coding_result',
  'budget',
  'policy',
  'github_delivery',
  'acceptance_evidence',
] as const

export type WorkflowContextFieldId = (typeof WORKFLOW_CONTEXT_FIELD_IDS)[number]

export type WorkflowContextApplicability =
  | 'not_applicable'
  | 'not_yet_expected'
  | 'optional'
  | 'required'

export type WorkflowContextFieldState =
  | WorkflowContextApplicability
  | 'available'
  | 'missing_required'

export type WorkflowContextFieldProjection = {
  field: WorkflowContextFieldId
  applicability: WorkflowContextApplicability
  state: WorkflowContextFieldState
  visible: boolean
  includeInProviderPrompt: boolean
  role: 'primary' | 'supplemental' | 'historical'
  reason: string
  expectedStage?: NodeStage
}

export type WorkflowContextProjection = {
  version: 1
  stage: NodeStage
  nodeKind: NodeKind
  fields: WorkflowContextFieldProjection[]
}

export type ArtifactKind =
  | 'raw_request'
  | 'clarification'
  | 'clarification_feedback'
  | 'design'
  | 'diff'
  | 'test_report'
  | 'agent_review'
  | 'log'
  | 'pr'
  | 'acceptance'

export type AgentEventKind =
  | 'thinking'
  | 'tool_call'
  | 'tool_result'
  | 'file_change'
  | 'test_result'
  | 'agent_review'
  | 'approval'
  | 'error'
  | 'sync'

export type GateDecisionKind = 'approved' | 'rejected' | 'changes_requested'

export type RequiredGateRole = 'member' | 'lead' | 'owner'

export type Project = {
  id: string
  name: string
  slug: string
  description: string
  repository: string
  defaultBranch: string
  health: 'on_track' | 'at_risk' | 'blocked'
  knowledgeBasePath: string
  testCommand: string
}

export type TeamMember = {
  id: string
  name: string
  role: Role
  avatarInitials: string
  focus: string
}

export type Organization = {
  id: string
  name: string
  slug: string
}

export type AuthProvider = 'github' | 'local-development'

export type User = {
  id: string
  organizationId: string
  name: string
  role: Role
  email?: string
  avatarUrl?: string
  avatarInitials: string
  focus?: string
  createdAt: string
  updatedAt: string
}

export type AuthAccount = {
  id: string
  userId: string
  provider: AuthProvider
  providerAccountId: string
  username?: string
  email?: string
  createdAt: string
  updatedAt: string
}

export type ProjectMembership = {
  projectId: string
  userId: string
  role: Role
}

export type AuthenticatedIdentity = {
  user: User
  authAccount: AuthAccount
  projectMemberships: ProjectMembership[]
  organizationStatus?: 'active' | 'archived'
}

export type TeamSessionSource = 'demo' | 'authenticated'

export type BaseTeamSession = {
  organizationId: string
  userId: string
  role: Role
  projectMemberships: ProjectMembership[]
}

export type DemoSession = BaseTeamSession & {
  source: 'demo'
}

export type AuthenticatedSession = BaseTeamSession & {
  source: 'authenticated'
  authAccountId: string
  organizationStatus?: 'active' | 'archived'
}

export type OrganizationAccess = Organization & {
  status: 'active' | 'archived'
  userId: string
  role: Role
}

export type TeamSession = DemoSession | AuthenticatedSession

export type DesktopPairingCode = {
  id: string
  organizationId: string
  projectId: string
  createdByUserId: string
  issuedRole: Role
  code: string
  expiresAt: string
  createdAt: string
  attemptsRemaining: number
}

export type DesktopPairingExchangeResult = {
  token: string
  tokenId: string
  organizationId: string
  projectId: string
  userId: string
  role: Role
  /**
   * The immutable maximum role captured when the code was issued. Older local
   * credentials may omit this field and are treated as lead-capability tokens.
   */
  issuedRole?: Role
  /** Absolute server-side token expiry. Older local credentials may omit it. */
  expiresAt?: string
  userName?: string
  projectName?: string
  authAccountId: string
  projectMemberships: ProjectMembership[]
  createdAt: string
}

export type DesktopPairingCredential = Omit<DesktopPairingExchangeResult, 'token'> & {
  localProjectId?: string
}

export type WorkflowNode = {
  id: string
  stage: NodeStage
  title: string
  subtitle: string
  kind: NodeKind
  status: NodeStatus
  ownerId: string
  requiredRole?: RequiredGateRole
  retryCount: number
  tokenUsageId?: string
  artifactIds: string[]
}

export type WorkflowEdge = {
  id: string
  source: string
  target: string
  kind: 'normal' | 'gate' | 'retry' | 'failure'
}

export type StageAgentExecutorKind = 'direct-provider' | 'local-agent' | 'native-agent'

export type StageAgentTerminalReason =
  | 'success'
  | 'cancelled'
  | 'timeout'
  | 'cli_unavailable'
  | 'schema_invalid'
  | 'evidence_invalid'
  | 'permission_denied'
  | 'input_limit'
  | 'output_limit'
  | 'tool_limit'
  | 'repository_unavailable'
  | 'repository_changed'
  | 'failed'

export type StageAgentReadTool = 'read' | 'glob' | 'grep' | 'list'

export type StageAgentCapabilityGrant = {
  version: 1
  profile: 'repository-read-only-v1'
  repositoryRead: true
  repositoryWrite: false
  shell: false
  network: false
  workflowMutation: false
  allowedTools: StageAgentReadTool[]
}

export type StageAgentExecutionBounds = {
  timeoutMs: number
  maxInputBytes: number
  maxOutputBytes: number
  maxToolCalls: number
  maxCitations: number
}

export type RepositoryCitation = {
  id: string
  path: string
  contentDigest: string
  lineStart?: number
  lineEnd?: number
}

export type RepositoryVerifiedFact = {
  id: string
  statement: string
  citationIds: string[]
}

export type ClarificationRepositoryFindings = {
  version: 1
  repositoryDigest: string
  verifiedFacts: RepositoryVerifiedFact[]
  citations: RepositoryCitation[]
  assumptions: string[]
  openQuestions: string[]
  uncheckedScopes: string[]
}

export type StageAgentExecutorProvenance = {
  version: 1
  kind: StageAgentExecutorKind
  executorId: string
  executorVersion: string
  capabilityProfile: StageAgentCapabilityGrant['profile']
  providerId?: string
  model: string
  startedAt: string
  completedAt: string
  durationMs: number
  terminalReason: StageAgentTerminalReason
  contextDigest: string
  /** Background actually sent after budgeting. Keep identities and digests, never memory text. */
  backgroundMemory?: {
    memories: Array<{ id: string; revision: number; contentDigest: string }>
    omittedCount: number
  }
  /** L0/L1 context bound into the prompt (ADR 0025); absent on older records. */
  knowledgeContext?: KnowledgeContextManifest
}

export type ClarificationRevisionStatus =
  | 'draft'
  | 'review_requested'
  | 'revision_requested'
  | 'approved'
  | 'superseded'

export type ClarificationRevisionMetadata = {
  version: 1
  revision: number
  status: ClarificationRevisionStatus
  revisionDigest: string
  rawRequestArtifactId: string
  previousRevisionArtifactId?: string
  feedbackArtifactIds: string[]
  goals: string[]
  acceptanceCriteria: string[]
  nonGoals: string[]
  assumptions: string[]
  risks: string[]
  openQuestions: string[]
  repositoryFindings?: ClarificationRepositoryFindings
  executor: StageAgentExecutorProvenance
  generatedAt: string
  /** Saved proposals the generator actually used for this revision (UX batch 1). */
  inputProposals?: DesignRevisionIdentity[]
}

export type ClarificationFeedbackMetadata = {
  version: 1
  targetArtifactId: string
  targetRevision: number
  targetRevisionDigest: string
  actorId: string
  actorName: string
  reasonDigest: string
  createdAt: string
  /** Present iff the request carried the field (possibly []): the exact proposals to use. */
  proposals?: DesignRevisionIdentity[]
}

export type ClarificationAuditRecord = {
  version: 1
  action: 'revision_generated' | 'changes_requested' | 'approved'
  artifactId: string
  revision: number
  revisionDigest: string
  actorId: string
  feedbackArtifactId?: string
}

export type DesignClarificationInput = {
  gateNodeId: string
  artifactId: string
  contentDigest: string
  revision?: number
  revisionDigest?: string
  legacy: boolean
}

export type DesignEvidence = {
  version: 1
  clarification: DesignClarificationInput
  executor: StageAgentExecutorProvenance
  repositoryFindings?: ClarificationRepositoryFindings
}

export type Artifact = {
  id: string
  runId: string
  nodeId: string
  kind: ArtifactKind
  title: string
  summary: string
  content: string
  redacted: boolean
  updatedAt: string
  clarificationRevision?: ClarificationRevisionMetadata
  clarificationFeedback?: ClarificationFeedbackMetadata
  designEvidence?: DesignEvidence
  /** Exact inputs of an explicitly requested design revision; old materials remain immutable. */
  designRevision?: {
    version: 1
    previous: DesignRevisionIdentity
    proposals: DesignRevisionIdentity[]
    /** Redacted revision list the user submitted with the request, when any. */
    changeRequest?: string
  }
  githubDeliverySource?: GitHubDeliveryPackageSource
}

export type GitHubDeliveryPackageSource = {
  stateVersion: 1
  codingRunId: string
  workspaceId: string
  diffArtifactId: string
  diffSourceDigest: string
  testEvidenceId: string
  headBranch: string
}

export type AgentEvent = {
  /** Local test confirmation audit; no prompt, source, or credentials. */
  metadata?: { confirmedBy?: string }
  id: string
  runId: string
  nodeId?: string
  sequence: number
  kind: AgentEventKind
  message: string
  timestamp: string
  clarificationAudit?: ClarificationAuditRecord
  /** Which design version a design-review approval confirmed (plan S4, Z2). */
  designAudit?: DesignAuditRecord
  /** Main measured the protected context after optional memory fallback, before reserving a run. */
  briefOverflow?: CodingBriefOverflow
  /** A return to review never overwrites the earlier signature. */
  briefRecovery?: {
    actorId: string
    fromVersion: number
    overflow?: CodingBriefOverflow
    design: DesignRevisionIdentity
    size: import('./coding-brief-capacity').CodingBriefFootprint
  }
}

export type CodingBriefOverflow = {
  runVersion: number
  design: DesignRevisionIdentity
  requiredBytes: number
  limitBytes: number
}

/** Design material identity: designs have no revision number (plan §9.1, S4 Z1). */
export type DesignRevisionIdentity = {
  artifactId: string
  updatedAt: string
  contentDigest: string
}

export type DesignAuditRecord = DesignRevisionIdentity & {
  version: 1
  action: 'approved'
  actorId: string
}

export type GateDecision = {
  id: string
  runId: string
  nodeId: string
  approverId: string
  decision: GateDecisionKind
  comment: string
  decidedAt: string
}

export type TokenUsage = {
  budgetAttemptIds?: string[]
  /** Zero placeholders in older records are not evidence of complete usage. */
  usageStatus?: 'complete' | 'partial' | 'unknown'
  id: string
  runId: string
  nodeId: string
  userId: string
  projectId: string
  provider: 'openai' | 'anthropic' | 'dashscope' | 'local'
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  costUsd: number | null
  timestamp: string
}

export type TokenUsageSource = 'provider_reported' | 'estimated' | 'unknown'

export type AgentTokenUsage = TokenUsage & {
  source: TokenUsageSource
  executorKind?: StageAgentExecutorKind
  providerId?: string
  usageStatus?: 'complete' | 'partial' | 'unknown'
  costStatus?: 'estimated' | 'unknown'
  pricingSnapshot?: RuntimePricingSnapshot
}

export type RuntimeUsageStatus = 'estimated' | 'complete' | 'incomplete' | 'legacy_unknown'

export type RuntimeCostStatus = 'estimated' | 'settled' | 'unknown' | 'legacy_unverified'

export type RuntimePricingTier = 'peak' | 'off_peak' | 'legacy_estimate'

export type RuntimePricingSnapshot = {
  providerId: string
  model: string
  tier: RuntimePricingTier
  effectiveAt: string
  source: string
  sourceVersion: string
  currency: 'USD'
  unit: 'per_1m_tokens'
  cacheHitInputUsdPerMillion: number
  cacheMissInputUsdPerMillion: number
  outputUsdPerMillion: number
}

export type RuntimeCostBreakdown = {
  cacheHitInputUsd: number
  cacheMissInputUsd: number
  outputUsd: number
  totalUsd: number
}

export type RuntimeProviderRequestPhase = 'analysis' | 'initial' | 'repair' | 'revision' | 'change_review'

export type RuntimeProviderCallSettlement = {
  budgetAttemptIds?: string[]
  requestPhase: RuntimeProviderRequestPhase
  providerId: string
  model: string
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number | null
  cacheMissTokens: number | null
  totalTokens: number
  cacheHitRate: number | null
  usageStatus: RuntimeUsageStatus
  costStatus: RuntimeCostStatus
  costUsd: number | null
  pricingSnapshot: RuntimePricingSnapshot | null
  breakdown: RuntimeCostBreakdown | null
  timestamp: string
  source: TokenUsageSource
  redacted: true
}

/**
 * A coding cost record is intentionally separate from the generic TokenUsage row.
 * Provider settlements may have an unknown cache split or price, represented by
 * null instead of inventing a zero-value cache hit or exact cost.
 */
export type CodingRuntimeCostSummary = Omit<TokenUsage, 'cacheReadTokens' | 'costUsd' | 'usageStatus'> & {
  providerId: string
  source: TokenUsageSource
  redacted: true
  cacheReadTokens: number | null
  cacheMissTokens?: number | null
  totalTokens?: number
  cacheHitRate?: number | null
  usageStatus?: RuntimeUsageStatus
  costStatus?: RuntimeCostStatus
  phase?: 'preflight_estimate' | 'provider_settlement'
  costUsd: number | null
  pricingSnapshot?: RuntimePricingSnapshot | null
  breakdown?: RuntimeCostBreakdown | null
  providerCallSettlements?: RuntimeProviderCallSettlement[]
  /** Exact response identities already settled for this Coding attempt. */
  providerCallIds?: string[]
}

export type CodingRuntimeCostEstimate = CodingRuntimeCostSummary & {
  cacheReadTokens: number
  cacheMissTokens: number
  costUsd: number
  usageStatus: 'estimated'
  costStatus: 'estimated'
  phase: 'preflight_estimate'
  pricingSnapshot: RuntimePricingSnapshot | null
  breakdown: RuntimeCostBreakdown
}

export type RuntimeBudgetPolicy = {
  projectId: string
  enabled: boolean
  monthlyLimitUsd: number
  warningThresholdUsd: number
  currency: 'USD'
  updatedAt: string
}

export type RuntimeBudgetApproval = {
  id: string
  projectId: string
  requestedBy: string
  approvedBy: string
  role: Role
  providerId: string
  maxAdditionalCostUsd: number
  reason: string
  status: 'approved' | 'rejected' | 'expired'
  createdAt: string
  expiresAt: string
}

export type BudgetGuardDecision = {
  continuationEligible?: boolean
  status: 'allowed' | 'warning' | 'requires_lead_approval' | 'approved_over_budget' | 'disabled' | 'unavailable'
  blocksRun: boolean
  currentSpendUsd: number
  projectedCostUsd: number
  limitUsd?: number
  approvalRequiredRole?: 'lead'
  approvalId?: string
  reason: string
}

export type AgentProviderKind = 'openai-compatible' | 'fake'

export type AgentProviderConfig = {
  id: string
  name: string
  kind: AgentProviderKind
  baseUrl?: string
  model: string
  thinking?: import('./provider-thinking').ProviderThinkingConfiguration
  enabled: boolean
  maskedCredential?: string
  updatedAt: string
}

export type ProviderCredentialMetadata = {
  providerId: string
  /** User-facing label. Legacy records may omit it and fall back to providerId. */
  name?: string
  model: string
  thinking?: import('./provider-thinking').ProviderThinkingConfiguration
  baseUrl?: string
  maskedCredential: string
  updatedAt: string
}

export type ProviderRemovalReference = {
  kind: 'coding_configuration' | 'coding_run' | 'active_request'
  id: string
  label?: string
  projectId?: string
  remediation: string
}

export type ProviderRemovalCheck = {
  providerId: string
  credential: ProviderCredentialMetadata | null
  references: ProviderRemovalReference[]
  historicalRecordCount: number
}

export type ProviderRemovalResult =
  | { status: 'deleted'; providerId: string }
  | { status: 'blocked' | 'changed' | 'not_found'; check: ProviderRemovalCheck }

export type AgentProviderUsage = {
  /** Snapshots from an unfinished stream never establish the final charge. */
  usageCompleteness?: 'partial' | 'final'
  settlementStatus?: 'synced' | 'pending'
  budgetAttemptIds?: string[]
  inputTokens?: number
  outputTokens?: number
  cacheReadTokens?: number
  cacheMissTokens?: number
  totalTokens?: number
  cacheStatus?: 'complete' | 'unknown'
  billingProvider?: 'deepseek' | 'openai_compatible'
  missingUsageCount?: number
}

export type AgentReviewRuntime = 'electron' | 'api'

export type AgentReviewRequest = {
  id: string
  runId: string
  nodeId: string
  projectId: string
  requestedBy: string
  runtime: AgentReviewRuntime
  providerId?: string
}

export type AgentReviewCoverageState =
  | 'complete'
  | 'deterministically_chunked'
  | 'incomplete'

export type AgentReviewSubjectChunk = {
  index: number
  start: number
  end: number
  contentDigest: string
  content: string
}

export type AgentReviewSubjectArtifact = {
  id: string
  runId: string
  nodeId: string
  kind: ArtifactKind
  title: string
  summary: string
  content: string
  updatedAt: string
  contentDigest: string
  sanitizerVersion: string
  coverage: AgentReviewCoverageState
  chunks: AgentReviewSubjectChunk[]
  redacted: boolean
}

/** Authority is limited to an upstream design decision. Never a second PR subject or proof of delivery. */
export type ApprovedReviewDesignReceipt =
  | { status: 'unverified' | 'omitted_budget' }
  | (DesignRevisionIdentity & { status: 'included'; sequence: number; bodyDigest: string })

export type AgentReviewContextManifest = {
  approvedDesign?: ApprovedReviewDesignReceipt
  version: 1
  stage: NodeStage
  coverage: AgentReviewCoverageState
  runRequest: {
    contentDigest: string
    sanitizerVersion: string
    coverage: AgentReviewCoverageState
  }
  subjectArtifacts: Array<{
    id: string
    runId: string
    nodeId: string
    kind: ArtifactKind
    updatedAt: string
    contentDigest: string
    sanitizerVersion: string
    coverage: AgentReviewCoverageState
    chunks: Array<Omit<AgentReviewSubjectChunk, 'content'>>
  }>
  knowledgeCriteria: Array<{
    referenceId: string
    documentId: string
    chunkId?: string
    contentHash?: string
    strategy?: KnowledgeRetrievalStrategy
    lexicalMatch?: KnowledgeLexicalMatch
    semanticRelevance?: KnowledgeSemanticRelevance
    gateEvidence?: KnowledgeGateEvidence
    /** @deprecated Legacy untyped retrieval score. */
    score?: number
  }>
  criteriaCoverage: 'available' | 'unavailable' | 'empty'
  /** Whole-document L0/L1 selection for repository-backed reviews (ADR 0025). */
  knowledgeContext?: KnowledgeContextManifest
  /** Optional for persisted v1 Reviews created before workflow-aware projection. */
  fieldProjection?: WorkflowContextProjection
  /** Only the final attached background memories, after prompt budgeting. Not review criteria. */
  backgroundMemory?: {
    memories: Array<{ id: string; revision: number; headVersion: number; contentDigest: string }>
    omittedCount: number
  }
}

export type AgentReviewContext = {
  approvedDesign?: Pick<AgentReviewSubjectArtifact, 'id' | 'title' | 'summary' | 'content' | 'updatedAt' | 'contentDigest'>
  run: Pick<WorkflowRun, 'id' | 'title' | 'request' | 'projectId' | 'status' | 'branchName' | 'pullRequestUrl'>
  node: Pick<WorkflowNode, 'id' | 'stage' | 'title' | 'subtitle' | 'kind' | 'status' | 'requiredRole'>
  artifacts: Array<Pick<Artifact, 'id' | 'kind' | 'title' | 'summary' | 'content' | 'redacted'>>
  subjectArtifacts: AgentReviewSubjectArtifact[]
  testEvidence: Array<
    Pick<TestEvidence, 'id' | 'command' | 'status' | 'exitCode' | 'durationMs' | 'summary' | 'redacted'> &
    Partial<Pick<TestEvidence, 'nodeId' | 'createdAt' | 'sourceCommitSha'>>
  >
  policy?: { version: number; source: 'remote_cache' | 'built_in_default' | 'api'; effectivePolicy: string }
  knowledgeReferences: KnowledgeReference[]
  /** Bounded whole documents and catalogue; absent on legacy chunk-based reviews. */
  knowledgeSection?: string
  /** Local host retrieval; its provenance is stored under manifest.knowledgeContext. */
  retrievedKnowledge?: RetrievedKnowledgeContext
  /** Low-trust experience; never authoritative rules, permissions or verification evidence. */
  backgroundMemory?: Array<{
    id: string; revision: number; headVersion: number; contentDigest: string; statement: string
  }>
  knowledgeChunks: Array<
    Pick<KnowledgeChunk, 'id' | 'documentId' | 'sourcePath' | 'headingPath' | 'contentHash' | 'content'>
  >
  fieldProjection?: WorkflowContextProjection
  manifest: AgentReviewContextManifest
  /** Repository instruction file (ADR 0025 L0), bounded and redacted. */
  projectInstructions?: Pick<ProjectInstructionsSnapshot, 'sourcePath' | 'contentDigest' | 'truncated' | 'content'>
}

export type GateAdvisory = {
  id: string
  runId: string
  nodeId: string
  level: 'info' | 'warn' | 'block'
  blocksApproval: boolean
  summary: string
  missingEvidence: string[]
  riskCount: number
  createdAt: string
}

export type AgentPolicyFindingCategory =
  | 'missing_evidence'
  | 'test_risk'
  | 'api_contract_risk'
  | 'security_risk'
  | 'review_gap'

export type AgentPolicyFindingSeverity = 'low' | 'medium' | 'high'

export type AgentPolicyFinding = {
  id: string
  reviewId: string
  runId: string
  nodeId: string
  category: AgentPolicyFindingCategory
  severity: AgentPolicyFindingSeverity
  summary: string
  evidenceIds: string[]
  knowledgeReferenceIds: string[]
  createdAt: string
}

export type AgentReviewResult = {
  id: string
  requestId: string
  runId: string
  nodeId: string
  projectId: string
  runtime: AgentReviewRuntime
  providerId: string
  model: string
  conclusion: string
  summary: string
  risks: string[]
  missingEvidence: string[]
  /** Additive: old reviews have no located evidence and remain human-reviewable. */
  missingEvidenceDetails?: AgentReviewMissingEvidenceDetail[]
  feedback?: AgentReviewFeedback[]
  suggestedTests: string[]
  contextManifest?: AgentReviewContextManifest
  knowledgeReferences: KnowledgeReference[]
  policyFindings: AgentPolicyFinding[]
  confidence: number
  gateAdvisory: GateAdvisory
  createdAt: string
  /** Absent means a direct model call without repository access (older reviews included). */
  executorKind?: StageAgentExecutorKind
  /**
   * Read-only local Agent reviews: facts the Agent verified in the repository, with citations
   * digested from local bytes. Supplementary only; never Gate evidence (ADR 0025 §4).
   */
  repositoryFindings?: ClarificationRepositoryFindings
}

export type AgentReviewEvidenceCitation = {
  sourceId: string
  title: string
  quote: string
  contentDigest: string
  start: number
  end: number
  updatedAt?: string
}

export type AgentReviewMissingEvidenceDetail = {
  index: number
  assessment: 'gap' | 'explicit_non_goal' | 'conflicting_decision' | 'unverified'
  /** Valid citations locate text; they do not prove a model's interpretation. */
  citations: AgentReviewEvidenceCitation[]
  requiresReview: boolean
  /** Advisory level from clarify and design reviews; policy never reads it. */
  importance?: 'important' | 'suggestion'
}

export type AgentReviewFeedback = {
  id: string
  missingEvidenceIndex: number
  kind: 'false_positive'
  reason: string
  actorId: string
  createdAt: string
}

export type RecordAgentReviewFeedbackInput = {
  projectId: string
  runId: string
  reviewId: string
  missingEvidenceIndex: number
  reason: string
}

export type AgentReviewExecutionResult = {
  review: AgentReviewResult
  trace: AgentTrace
  tokenUsage: AgentTokenUsage
}

export type AgentTraceStep = {
  id: string
  kind: 'context' | 'retrieval' | 'provider_call' | 'artifact'
  label: string
  summary: string
  timestamp: string
}

export type AgentTrace = {
  failureDetails?: import('./stage-agent-failure').StageAgentFailureDetails
  id: string
  runId: string
  nodeId: string
  reviewId: string
  runtime: AgentReviewRuntime
  steps: AgentTraceStep[]
  createdAt: string
  executorProvenance?: StageAgentExecutorProvenance
  terminalReason?: StageAgentTerminalReason
}

export type AgentReviewArtifact = Artifact & {
  kind: 'agent_review'
}

export type WorkflowRun = {
  /** Team-only projection of the current Main-owned approval subjects. */
  gateReviewSubject?: import('./gate-review-subject').GateReviewSubjectSnapshot
  id: string
  version: number
  title: string
  request: string
  projectId: string
  creatorId: string
  status: RunStatus
  currentNodeId: string
  branchName: string
  pullRequestUrl?: string
  createdAt: string
  updatedAt: string
  nodes: WorkflowNode[]
  edges: WorkflowEdge[]
}

export type SkillDefinition = {
  id: string
  name: string
  stage: NodeStage | 'all'
  description: string
  version: string
  enabled: boolean
  source: 'team' | 'project' | 'local'
}

export type McpServerDefinition = {
  id: string
  name: string
  command: string
  permission: 'read' | 'write' | 'network' | 'shell'
  enabledLocally: boolean
  lastAuditEvent: string
}

export type KnowledgeEntity = {
  id: string
  label: string
  kind: 'system' | 'module' | 'standard' | 'term' | 'decision' | 'template' | 'skill' | 'owner'
  sourcePath: string
}

export type KnowledgeRelation = {
  id: string
  source: string
  target: string
  label: 'depends_on' | 'owned_by' | 'uses' | 'defines' | 'tests' | 'approves'
}

export type KnowledgeDocumentCategory =
  | 'development_standard'
  | 'testing_standard'
  | 'review_checklist'
  | 'adr'
  | 'api_contract'
  | 'onboarding'
  | 'skill_rule'
  | 'mcp_rule'

export type KnowledgeSourceFile = {
  sourcePath: string
  markdown: string
  updatedAt: string
}

export type KnowledgeDocument = {
  id: string
  title: string
  category: KnowledgeDocumentCategory
  sourcePath: string
  summary: string
  tags: string[]
  ownerId?: string
  updatedAt: string
  markdown: string
  /**
   * Stages declared in front matter (`stages`). Undefined means the author did not
   * declare stages; consumers fall back to the category default (ADR 0025).
   */
  stages?: NodeStage[]
  /** Stages whose Gate reviews against this document (`gate`). Empty when not declared. */
  gateStages?: NodeStage[]
  /** `sha256:<hex>` of the full source bytes, computed by the desktop indexer. */
  contentDigest?: string
}

/** Repository instruction file resident in every stage context (ADR 0025 L0). */
export type ProjectInstructionsSnapshot = {
  sourcePath: 'AGENTS.md' | 'CLAUDE.md'
  /** Content bounded to PROJECT_INSTRUCTIONS_MAX_BYTES; empty when the file was unreadable. */
  content: string
  /** Size of the source file in bytes. */
  bytes: number
  /** `sha256:<hex>` of the full source file bytes. */
  contentDigest: string
  truncated: boolean
}

/** Host-verified local excerpts; remote extracted facts never become source text. */
export type RetrievedKnowledgeSource = {
  sourceRef: string
  path: string
  title: string
  contentDigest: string
  matchReason: 'lexical' | 'semantic' | 'both'
  content: string
  truncated?: boolean
}

export type RetrievedKnowledgeManifest = {
  version: 1
  stage: NodeStage
  /** Local-only binding. Never grants access and never enters a team projection. */
  scope: { projectId: string; userId: string }
  queryDigest: string
  configGeneration?: string
  modelVersion?: string
  degraded: boolean
  budgetBytes: number
  /** UTF-8 bytes of the exact rendered section, including its framing. */
  usedBytes: number
  contentBytes: number
  omittedCount: number
  references: Array<Omit<RetrievedKnowledgeSource, 'content'> & { bytes: number }>
}

export type RetrievedKnowledgeContext = {
  manifest: RetrievedKnowledgeManifest
  sources: RetrievedKnowledgeSource[]
}

export type KnowledgeContextManifest = {
  version: 1
  stage: NodeStage
  knowledgeRoot: string | null
  budgetBytes: number
  usedBytes: number
  instructions: null | {
    sourcePath: ProjectInstructionsSnapshot['sourcePath']
    bytes: number
    contentDigest: string
    truncated: boolean
    /** `devflow` = injected into the prompt; `executor` = loaded by the executor itself. */
    loadedBy: 'devflow' | 'executor'
  }
  included: Array<{ sourcePath: string; contentDigest: string; bytes: number; gate: boolean }>
  catalogued: Array<{ sourcePath: string; contentDigest: string; reason: 'budget' | 'other_stage' }>
  /** Catalogue entries dropped because the catalogue limit was reached. */
  omittedCount: number
  /** Optional host-retrieved excerpts actually delivered alongside resident standards. */
  retrievedKnowledge?: RetrievedKnowledgeManifest
}

/** `stage`: the document applies to the stage by its front matter (ADR 0025); not retrieval. */
export type KnowledgeRetrievalStrategy = 'heuristic' | 'lexical' | 'vector' | 'hybrid' | 'stage'

export type KnowledgeLexicalMatch = {
  /** Raw additive keyword score. It is not normalized and has no fixed maximum. */
  rawScore: number
  matchedTerms: string[]
  normalized: false
  crossQueryComparable: false
  source: 'retriever' | 'legacy_score'
}

export type KnowledgeSemanticRelevance = {
  /** Provider-defined semantic relevance, kept separate from lexical matching. */
  score: number
  provider?: string
  model?: string
  source: 'retriever' | 'legacy_score'
}

export type KnowledgeGateEvidenceStatus =
  | 'retrieval_candidate'
  | 'reviewed_reference'
  | 'supports_finding'
  | 'rejected'

export type KnowledgeGateEvidence = {
  status: KnowledgeGateEvidenceStatus
  reviewId?: string
  findingIds?: string[]
}

export type KnowledgeChunk = {
  id: string
  documentId: string
  sourcePath: string
  headingPath: string[]
  content: string
  contentHash: string
  tokenCount: number
  tags: string[]
  updatedAt: string
}

export type RepositoryKnowledgeWarning =
  | 'unsafe_path_skipped'
  | 'path_limit_exceeded'
  | 'depth_limit_exceeded'
  | 'file_count_limit_exceeded'
  | 'file_size_limit_exceeded'
  | 'total_size_limit_exceeded'
  | 'character_limit_exceeded'
  | 'chunk_limit_exceeded'
  | 'metadata_limit_exceeded'

export type KnowledgeSourceCheck = {
  sourcePath: string
  gateStages: NodeStage[]
  status: 'verified' | 'invalid_requirement' | 'manifest_unavailable' | 'missing_script' | 'dependency_mismatch'
    | 'package_manager_mismatch' | 'source_unavailable' | 'source_changed'
  /** Declared relative file or package name only. Never copy command bodies or actual source content. */
  target?: string
}

export type RepositoryKnowledgeSnapshot = {
  sourceChecks?: KnowledgeSourceCheck[]
  projectId: string
  contentHash: string
  documents: KnowledgeDocument[]
  chunks: KnowledgeChunk[]
  entities: KnowledgeEntity[]
  relations: KnowledgeRelation[]
  indexedAt: string
  truncated: boolean
  warnings: RepositoryKnowledgeWarning[]
  /** Repository-relative knowledge directory; `''` indexes the whole repository. */
  knowledgeRoot?: string
  /** Root AGENTS.md (or CLAUDE.md) of the project, when present. */
  projectInstructions?: ProjectInstructionsSnapshot | null
  /**
   * Relative link targets of the indexed documents that are not themselves indexed,
   * resolved by the desktop indexer for the knowledge checks (K4). Bounded; targets
   * beyond the bound are absent and count as unchecked.
   */
  linkTargets?: RepositoryKnowledgeLinkTarget[]
}

export type RepositoryKnowledgeLinkTarget = {
  /** Repository-relative POSIX path. */
  path: string
  /** `unsupported`: a symbolic link or special file, not followed. */
  kind: 'file' | 'directory' | 'missing' | 'unsupported'
  /** Heading and `<a id>` anchors of a Markdown target; absent when not read. */
  anchors?: string[]
}

export type KnowledgeRetrievalQuery = {
  id: string
  runId: string
  targetType: KnowledgeReferenceTargetType
  text: string
  nodeId?: string
  artifactId?: string
  evidenceId?: string
  categories?: KnowledgeDocumentCategory[]
  tags?: string[]
  stage?: NodeStage
  minScore?: number
  topK?: number
}

export type KnowledgeRetrievalHit = {
  documentId: string
  chunkId: string
  sourcePath: string
  headingPath: string[]
  contentHash: string
  score: number
  strategy: KnowledgeRetrievalStrategy
  lexicalMatch?: KnowledgeLexicalMatch
  semanticRelevance?: KnowledgeSemanticRelevance
  reason: string
  matchedText?: string
  category: KnowledgeDocumentCategory
}

export type KnowledgeReferenceTargetType =
  | 'run'
  | 'node'
  | 'artifact'
  | 'test_evidence'
  | 'gate_decision'

export type KnowledgeReferenceRelation =
  | 'cites'
  | 'satisfies'
  | 'requires_evidence'
  | 'violates'

export type KnowledgeReference = {
  id: string
  runId: string
  targetType: KnowledgeReferenceTargetType
  documentId: string
  relation: KnowledgeReferenceRelation
  reason: string
  sourcePath?: string
  chunkId?: string
  category?: KnowledgeDocumentCategory
  lexicalMatch?: KnowledgeLexicalMatch
  semanticRelevance?: KnowledgeSemanticRelevance
  gateEvidence?: KnowledgeGateEvidence
  /** @deprecated Read only for historical records; inspect typed score fields first. */
  score?: number
  strategy?: KnowledgeRetrievalStrategy
  contentHash?: string
  headingPath?: string[]
  nodeId?: string
  artifactId?: string
  evidenceId?: string
  /** Stages the document applies to; present on stage references (ADR 0025). */
  stages?: NodeStage[]
}

export type KnowledgeGovernanceStatus = 'satisfied' | 'needs_evidence' | 'violated'

export type KnowledgeGovernanceCheck = {
  id: string
  runId: string
  nodeId: string
  documentId: string
  title: string
  category: KnowledgeDocumentCategory
  status: KnowledgeGovernanceStatus
  summary: string
  referenceIds: string[]
}

export type TeamOverview = {
  projects: Project[]
  members: TeamMember[]
  runs: WorkflowRun[]
  tokenUsage: TokenUsage[]
}

export type PackageManager = 'pnpm' | 'npm' | 'yarn' | 'bun' | 'unknown'

export type ProjectFileSnapshot = Record<string, string>

export type DetectedTestCommand = {
  command: string
  packageManager: PackageManager
  source: 'package.json'
  reason: string
}

export type LocalProject = {
  id: string
  name: string
  path: string
  packageManager: PackageManager
  detectedTestCommand?: string
  testCommand: string
  createdAt: string
  updatedAt: string
}

export type ProjectGitStatus =
  | {
      projectId: string
      status: 'branch'
      branch: string
      refreshedAt: string
      headPath?: string
    }
  | {
      projectId: string
      status: 'detached'
      shortSha: string
      refreshedAt: string
      headPath?: string
    }
  | {
      projectId: string
      status: 'not_git'
      message: string
      refreshedAt: string
    }
  | {
      projectId: string
      status: 'unavailable'
      message: string
      refreshedAt: string
    }

export type TestEvidenceStatus = 'running' | 'passed' | 'failed' | 'timed_out'

export type TestExecutionReceipt = {
  acceptance?: import('./acceptance-cases').AcceptanceReceipt
  mode: 'container' | 'os_sandbox'
  network: 'none'
  snapshotDigest: string
  planDigest: string
  imageDigest?: string
  sandbox?: { backend: 'seatbelt' | 'bubblewrap' | 'landlock'; policyDigest: string }
}

export type TestEvidence = {
  /** Host execution details stay in the local test record. */
  execution?: TestExecutionReceipt
  reusedFrom?: { evidenceId: string; codingRunId: string; verifiedAt: string }
  id: string
  runId: string
  nodeId: string
  projectId: string
  command: string
  cwd: string
  status: TestEvidenceStatus
  exitCode: number | null
  durationMs: number
  stdout: string
  stderr: string
  summary: string
  redacted: boolean
  sourceCommitSha?: string
  /**
   * Local-only fingerprint of the tested tree (HEAD, tracked changes, untracked files) and the
   * managed workspace it ran in; the desktop compares it with the current tree to tell whether
   * the result still applies (hardening H3, X6). Never synced; delivery keeps using sourceCommitSha.
   */
  sourceTree?: { digest: string; workspaceId?: string }
  /** Local provenance for Native v3. The test process ran in a private copy, not the delivery tree. */
  codingVerification?: {
    schemaVersion: 1
    executionLocation: 'private_verification'
    revisionDigest: string
    productDigest: string
    testPlanDigest: string
    verificationBefore: string
    verificationAfter: string
    deliveryAfter: string
    environmentDigest: string
    independent?: import('./acceptance-trace').NativeCheckReceipt
  }
  /** Local-only provenance of relevant standards; does not constitute test execution. */
  knowledgeContext?: { retrievedKnowledge: RetrievedKnowledgeManifest }
  createdAt: string
}

/** Whether a passed result still applies to the code it was taken from (hardening H3, X6). */
export type TestEvidenceFreshness =
  | { evidenceId: string; state: 'current' }
  | { evidenceId: string; state: 'stale' }
  | { evidenceId: string; state: 'unrecorded' }
  | { evidenceId: string; state: 'unavailable' }

export type CodingAgentEngine = 'fake' | 'native' | 'opencode-http' | 'opencode-acp'

type CodingRuntimeConfigurationBase = {
  projectId: string
  providerId: string
  version: number
  updatedAt: string
}

export type CodingRuntimeConfiguration =
  | (CodingRuntimeConfigurationBase & {
      executor: 'native-model'
      nativeMode?: import('./coding-harness').NativeCodingMode
      /** Read older project configurations without rewriting running tasks. */
      nativeVersion?: 2 | 3
    })
  | (CodingRuntimeConfigurationBase & {
      executor: 'opencode-http'
      binaryPath: string
      modelId: string
      detectedVersion: string
    })

export type CodingRuntimeEngineCandidate = {
  engine: 'opencode-http'
  executor: 'opencode-http'
  status: 'available' | 'unavailable'
  binaryPath?: string
  version?: string
  requiresConfirmation: true
  reason: string
}

export type CodingRuntimeDiscovery = {
  projectId: string
  candidates: CodingRuntimeEngineCandidate[]
  detectedAt: string
}

export type CodingRuntimeReadinessCode =
  | 'wrong_workflow_node'
  | 'git_unavailable'
  | 'test_command_missing'
  | 'executor_unconfigured'
  | 'binary_missing'
  | 'version_incompatible'
  | 'auth_unavailable'
  | 'profile_unavailable'
  | 'model_unavailable'
  | 'engine_unavailable'
  | 'capability_unavailable'
  | 'provider_unavailable'
  | 'team_project_unpaired'
  | 'budget_policy_missing'
  | 'budget_fetch_failed'
  | 'budget_evaluation_failed'
  | 'budget_not_checked'
  | 'budget_not_evaluated'
  | 'budget_blocked'
  | 'active_run'
  | 'permission_pending'

export type CodingRuntimeReadinessCheck = {
  code: CodingRuntimeReadinessCode
  status: 'ready' | 'blocked'
  message: string
}

export type CodingRuntimeReadiness = {
  projectId: string
  runId?: string
  nodeId?: string
  status: 'ready' | 'blocked'
  engine: CodingAgentEngine | 'unconfigured'
  executor: 'compatibility' | 'native-deterministic' | 'native-model' | 'opencode-http' | 'unconfigured'
  availability: 'available' | 'unavailable'
  capabilities: import('./coding-executor').CodingExecutorCapability[]
  providerRequirement: 'none' | 'saved-provider' | 'opencode-provider'
  providerId?: string
  configVersion?: number
  budgetPolicy?: RuntimeBudgetPolicy | null
  budgetDecision?: BudgetGuardDecision
  checks: CodingRuntimeReadinessCheck[]
  evaluatedAt: string
}

export type CodingChangeSetReplacement = {
  oldText: string
  newText: string
}

export type CodingChangeSetChange = {
  path: string
  expectedFileDigest: string
  replacements: CodingChangeSetReplacement[]
}

export type CodingChangeSet = {
  revision?: { index: number; previous: { id: string; digest: string }; changeRequest: string; itemCount: number }
  id: string
  stateVersion: 2
  codingRunId: string
  projectId: string
  workspaceId: string
  phase: 'initial' | 'repair'
  executorVersion: 2
  configVersion: number
  providerId: string
  createdAt: string
  expiresAt: string
  changes: CodingChangeSetChange[]
  unifiedDiff: string
  changeSetDigest: string
}

export type CodingChangeSetPreview = {
  stateVersion: 2
  id: string
  codingRunId: string
  phase: CodingChangeSet['phase']
  changedPaths: string[]
  unifiedDiff: string
  changeSetDigest: string
  createdAt: string
  expiresAt: string
}

export type CodingAgentRunStatus =
  | 'queued'
  | 'preparing'
  | 'waiting_permission'
  | 'waiting_input'
  | 'bootstrapping'
  | 'running'
  | 'applying'
  | 'testing'
  | 'completed'
  | 'failed'
  | 'timed_out'
  | 'interrupted'
  | 'cancelled'

export type CodingAgentRun = {
  harness?: import('./coding-harness').CodingHarnessSummary
  revisionInFlight?: { previousChangeSetId: string; previousChangeSetDigest: string; previousRequestId: string; requestedAt: string; itemCount: number; previousExpired?: true; stopRequestedAt?: string }
  retryOf?: { kind: 'redevelop' | 'refix'; codingRunId: string; changeSetId?: string; failedTestEvidenceId?: string; hasReason: boolean }
  question?: import('./coding-question').CodingQuestionRequest
  questionReceipts?: import('./coding-question').CodingQuestionReceipt[]
  id: string
  runId: string
  nodeId: string
  projectId: string
  requestedBy: string
  providerId: string
  engine: CodingAgentEngine
  configVersion?: number
  changeSetId?: string
  status: CodingAgentRunStatus
  managedWorkspaceId?: string
  branchName: string
  userInstruction: string
  prompt: string
  summary: string
  changedPaths: string[]
  startedAt: string
  completedAt?: string
  tokenUsageId?: string
  runtimeCostSummary?: CodingRuntimeCostSummary
  budgetDecision?: BudgetGuardDecision
  diffArtifactId?: string
  bootstrapEvidenceId?: string
  testEvidenceId?: string
  changeAcceptanceDecisionId?: string
  workflowRunVersion?: number
  permissionPause?: { requestId: string; pausedAt: string; runVersion?: number }
  additionalAttemptAuthorization?: { afterAttemptCount: number; authorizedBy: string; authorizedAt: string }
  contextReceipt?: import('./execution-context').CodingContextReceipt
  redacted: boolean
}

export type CodingAgentEventKind =
  | 'status'
  | 'brief'
  | 'workspace'
  | 'permission'
  | 'tool_call'
  | 'tool_result'
  | 'bootstrap'
  | 'diff'
  | 'test'
  | 'cleanup'
  | 'error'

export type CodingAgentEvent = {
  id: string
  codingRunId: string
  runId: string
  nodeId: string
  sequence: number
  kind: CodingAgentEventKind
  message: string
  timestamp: string
  metadata?: Record<string, unknown>
  redacted: boolean
}

export type CodingPermissionRequestStatus = 'pending' | 'approved' | 'rejected' | 'expired' | 'superseded'

export type CodingPermissionRequest = {
  id: string
  codingRunId: string
  replacesRequestId?: string
  executorRequestId?: string
  runId: string
  nodeId: string
  origin?:
    | 'coding_executor'
    | 'dependency_bootstrap'
    | 'execution_authorization'
    | 'change_acceptance'
  permission: 'bash' | 'edit' | 'write' | 'patch' | 'install' | 'external_directory'
  title: string
  command?: string
  filePath?: string
  /** All paths from the host-validated Change Set. */
  filePaths?: string[]
  diffPreview?: string
  changeSetId?: string
  changeSetDigest?: string
  diffArtifactId?: string
  diffSourceDigest?: string
  testEvidenceId?: string
  managedWorkspaceId?: string
  risk: CommandRiskLevel
  reasons: string[]
  status: CodingPermissionRequestStatus
  requestedAt: string
  expiresAt: string
}

export type CodingPermissionDecision = {
  supersededBy?: { changeSetId: string }
  id: string
  requestId: string
  codingRunId: string
  decidedBy: string
  decision: 'approved' | 'rejected' | 'expired' | 'superseded'
  comment: string
  decidedAt: string
  scope?: 'once' | 'session'
  sessionGrantId?: string
}

export type ManagedCodingWorkspace = {
  id: string
  projectId: string
  codingRunId: string
  sourcePath: string
  worktreePath: string
  branchName: string
  baseBranch: string
  baseCommitSha?: string
  headCommitSha?: string
  createdAt: string
  deletedAt?: string
  cleanupStatus?: 'active' | 'deleted' | 'cleanup_failed'
  cleanupError?: string | undefined
}

export type DependencyBootstrapStatus = 'required' | 'skipped' | 'needs_approval' | 'running' | 'passed' | 'failed' | 'timed_out'

export type DependencyBootstrapSnapshot = {
  files: ProjectFileSnapshot
  nodeModulesPresent: boolean
  previousDependencyHash?: string
}

export type DependencyBootstrapDecision = {
  status: Extract<DependencyBootstrapStatus, 'required' | 'skipped' | 'needs_approval'>
  packageManager: PackageManager
  command: string
  dependencyHash: string
  risk: CommandRiskLevel
  reason: string
}

export type DependencyBootstrapEvidence = {
  id: string
  codingRunId: string
  runId: string
  nodeId: string
  projectId: string
  command: string
  status: DependencyBootstrapStatus
  exitCode: number | null
  durationMs: number
  stdout: string
  stderr: string
  summary: string
  dependencyHash: string
  redacted: boolean
  createdAt: string
}

export type CodingDiffArtifact = {
  id: string
  runId: string
  nodeId: string
  projectId: string
  changedPaths: string[]
  patch: string
  sourceDigest?: string
  truncated: boolean
  redacted: boolean
  sanitizerVersion?: number
  sanitizedAt?: string
  secretReplacementCount?: number
  createdAt: string
}

export type DataOrigin = 'seed' | 'local' | 'remote' | 'adapter'

export type LocalSettings = {
  themePreference: ThemePreference
  /** An explicit empty value preserves the user's unselected Provider state. */
  selectedAgentProviderId?: string
  /** How Gate Reviews run with the selected Provider; absent means `direct-provider`. */
  knowledgeReviewExecutor?: StageAgentExecutorKind
}

export type LocalExecutionState = {
  remoteSyncOperations: import('./remote-sync-outbox').RemoteSyncOperation[]
  projects: LocalProject[]
  runs: WorkflowRun[]
  artifacts: Artifact[]
  events: AgentEvent[]
  testEvidence: TestEvidence[]
  agentReviews: AgentReviewResult[]
  agentTraces: AgentTrace[]
  agentTokenUsage: AgentTokenUsage[]
  codingRuns: CodingAgentRun[]
  codingEvents: CodingAgentEvent[]
  codingPermissionRequests: CodingPermissionRequest[]
  codingPermissionDecisions: CodingPermissionDecision[]
  managedCodingWorkspaces: ManagedCodingWorkspace[]
  dependencyBootstrapEvidence: DependencyBootstrapEvidence[]
  codingDiffArtifacts: CodingDiffArtifact[]
  githubDeliveryIntents?: import('./github-delivery').GitHubDeliveryIntent[]
  githubDeliveryContentScans?: import('./github-delivery').GitHubDeliveryContentScanRecord[]
  githubDeliveryOperatorOutcomes?: import('./github-delivery').GitHubDeliveryOperatorOutcome[]
  githubDeliveryRevocationChecks?: import('./github-delivery').GitHubDeliveryRevocationCheck[]
  githubRepositoryBindings?: import('./github-delivery').GitHubRepositoryBinding[]
  retryAttempts?: import('./remediation').RetryAttempt[]
  desktopPairingCredential?: DesktopPairingCredential | null
  settings: LocalSettings
  mcpServers: McpServerDefinition[]
}

export type RemoteTeamSnapshot = {
  projects: Project[]
  members: TeamMember[]
  runs: WorkflowRun[]
  artifacts: Artifact[]
  events: AgentEvent[]
  projectCost: import('./cost').TokenUsageRollup[]
  budgetProjectCost?: import('./cost').TokenUsageRollup[]
  modelCostRecovery?: import('./model-cost-recovery').ModelCostRecoveryOverview[]
  memberCost: import('./cost').TokenUsageRollup[]
  totalCost: string
  enforcementPolicies?: {
    organizationPolicy: import('./enforcement').OrganizationEnforcementPolicy
    projectOverrides: import('./enforcement').ProjectEnforcementPolicyOverride[]
    effectivePolicies: import('./enforcement').EffectiveEnforcementPolicy[]
    gateOverrides: import('./enforcement').GateOverrideDecision[]
  }
  policyAwareDeliverySummaries?: import('./remediation').PolicyAwareDeliverySummary[]
}

export type RemoteRunSummaryKind = 'run' | 'approval' | 'event'

export type RemoteRunNodeSummary = Pick<
  WorkflowNode,
  'id' | 'stage' | 'kind' | 'status' | 'requiredRole'
>

export type RemoteRunSummary = {
  gateReviewSubject?: import('./gate-review-subject').GateReviewSubjectSnapshot
  stageAgentUsage?: AgentTokenUsage[]
  /**
   * Every workflow step in order, with the same metadata-only fields as `currentNode`; titles,
   * artifacts and content stay local. Older desktops omit it and only the current step is known.
   */
  nodes?: RemoteRunNodeSummary[]
  kind: RemoteRunSummaryKind
  runId: string
  version: number
  projectId: string
  title: string
  status: RunStatus
  currentNodeId: string
  currentNode: RemoteRunNodeSummary
  branchName: string
  updatedAt: string
}

export type RemoteTestEvidenceSummary = {
  id: string
  runId: string
  nodeId: string
  projectId: string
  command: string
  status: TestEvidenceStatus
  exitCode: number | null
  durationMs: number
  summary: string
  redacted: boolean
  createdAt: string
}

export type RemoteAgentPolicyFindingSummary = Pick<
  AgentPolicyFinding,
  'id' | 'reviewId' | 'runId' | 'nodeId' | 'category' | 'severity' | 'summary' | 'createdAt'
>

export type RemoteAgentReviewSummary = {
  id: string
  runId: string
  nodeId: string
  projectId: string
  runtime: AgentReviewRuntime
  providerId: string
  model: string
  conclusion: string
  summary: string
  riskCount: number
  missingEvidenceCount: number
  policyFindingCount?: number
  policyFindingCategories?: AgentPolicyFindingCategory[]
  policyFindings?: RemoteAgentPolicyFindingSummary[]
  /** Redacted identities/digests only; subject and Knowledge content never leave the local review record. */
  contextManifest?: AgentReviewContextManifest
  advisoryLevel: GateAdvisory['level']
  blocksApproval: boolean
  confidence: number
  redacted: boolean
  createdAt: string
}

export type RemoteCodingAgentSummary = {
  id: string
  runId: string
  nodeId: string
  projectId: string
  requestedBy: string
  providerId: string
  engine: CodingAgentEngine
  status: CodingAgentRunStatus
  branchName: string
  summary: string
  changedPaths: string[]
  startedAt: string
  completedAt?: string
  costSummary?: CodingRuntimeCostSummary
  budgetDecision?: BudgetGuardDecision
  redacted: boolean
}

export type RemoteSyncUploadResult = {
  accepted: boolean
  syncedAt: string
  message: string
}

export type RemoteRunDeleteResult = {
  deleted: boolean
  deletedAt: string
  message: string
}

export type CommandRiskLevel = 'safe' | 'warn' | 'blocked'

export type CommandSafetyResult = {
  level: CommandRiskLevel
  reasons: string[]
  normalizedCommand: string
}

export type CodingSessionGrant = {
  id: string
  codingRunId: string
  actorId: string
  scopeKey: string
  rule: { kind: 'files'; paths: string[] } | { kind: 'command'; command: string }
  /** Package-manager commands only: digest of the manifests and configuration that decide what the command runs. */
  inputsDigest?: string
  createdAt: string
  expiresAt: string
  revokedAt?: string
}
