import { AsyncLocalStorage } from 'node:async_hooks'
import { tenantDatabase, setTenantContext, lookupTenantRoutes, withTenantTransaction, insertSecurityEvent } from '../db/tenant-context'
import { prepareModelBudgetContinuation, confirmModelBudgetContinuation } from './model-budget-continuation'
import type { ModelBudgetContinuation, ConfirmModelBudgetContinuation } from '@ai-devflow/shared'
import { isFinalModelCallSettlement } from '@ai-devflow/shared'
import { modelCallActualUsage, modelBudgetUsageWithRuntime, modelCallBudgetRollup, type HistoricalModelCall, type ModelCallAttempt } from '@ai-devflow/shared'
import {chooseRoute,routedQuote} from './model-gateway'
import {lockWorkerCharge,reserveDispatch,settleDispatch} from './worker-model-dispatch'
import { OrgQuotaUnavailable, blockOrgQuota, lockReservationBudget, admitModelCall, finishModelCall, queueModelCallSettlement } from './model-call-budget'
import { modelCostRecoveryOverview, type ModelCostEvent } from '@ai-devflow/shared'
import { reconcileModelCostRecord, settleModelCallWithRecovery } from './model-cost-recovery'
import { createOrganizationRepository, createTenantSecurityRepository } from './organization-repository'
import { DesktopPairingExchangeError } from '@ai-devflow/shared'
import { assertPolicyRevision, EnforcementPolicyConflictError } from './enforcement-policy-write'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
  formatUsd,
  formatCostRollup,
  annotateUnknownRuntimeCosts,
  buildPolicyAwareDeliverySummaries,
  rollupTokenUsage,
  runtimeCostSummaryToTokenUsage,
  parseCodingRuntimeCostSummary,
  parseRemoteAgentRuntimeSummary,
  parseRemoteAgentMemorySummary,
  parseRemoteAgentCoordinationSummary,
  resolveAgentProviderDisplayName,
  type AgentEvent,
  type AgentEventKind,
  type AgentProviderConfig,
  type AgentReviewResult,
  type AgentTokenUsage,
  type AgentTrace,
  type Artifact,
  type ArtifactKind,
  type AuthAccount,
  type AuthProvider,
  type AuthenticatedIdentity,
  type AuthenticatedSession,
  type DesktopPairingCode,
  type McpServerDefinition,
  type NodeKind,
  type NodeStage,
  type NodeStatus,
  type Project,
  type ProjectMembership,
  type ProviderCredentialMetadata,
  type RemoteCodingAgentSummary,
  type RemoteAgentRuntimeSummary,
  type RemoteAgentMemorySummary,
  type RemoteAgentCoordinationSummary,
  type RemoteRunSummary,
  type RuntimeBudgetApproval,
  type RuntimeBudgetPolicy,
  type RemoteTestEvidenceSummary,
  type RequiredGateRole,
  type Role,
  type TestEvidenceStatus,
  type RunStatus,
  type SkillDefinition,
  type TeamMember,
  type TokenUsage,
  type TokenUsageSource,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowRun,
  createWarnOnlyDefaultPolicy,
  redactRemoteCodingAgentSummaryForSync,
  redactRemoteAgentReviewSummaryForSync,
  redactRemoteRunSummaryForSync,
  remoteStepTitle,
  REMOTE_STEP_SUBTITLE,
  redactRemoteTestEvidenceSummaryForSync,
  resolveEffectivePolicy,
  toTeamStoredNodeId,
  fromTeamStoredNodeId,
  type EffectiveEnforcementPolicy,
  type GateOverrideDecision,
  type OrganizationEnforcementPolicy,
  type ProjectEnforcementPolicyOverride,
} from '@ai-devflow/shared'
import type { TeamDbClient, TeamDbRepositoryClient } from '../db/client'
import { withTeamDbTransaction, type TeamDbTransactionClient } from '../db/transaction'

async function appendModelCostEvent(db: Pick<TeamDbClient, 'query'>, organizationId: string, event: ModelCostEvent): Promise<void> {
  await db.query('INSERT INTO model_cost_events (id,organization_id,project_id,source_kind,source_id,kind,idempotency_key,json,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9)',
    [event.id, organizationId, event.projectId, event.sourceKind, event.sourceId, event.kind,
      event.kind === 'reconciliation' ? event.idempotencyKey : null, JSON.stringify(event), event.createdAt])
}
import {
  CanonicalRunRequiredError,
  findCurrentGateCommandOverride,
  redactAgentEventForPersistence,
  RemoteChildSummaryConflictError,
  RemoteRunSummaryConflictError,
  TeamProjectScopeError,
} from './team-repository'
import type {
  AgentProviderCredentialRecord,
  AgentReviewBundle,
  GitHubIdentityBootstrapResult,
  GitHubIdentityProfile,
  IdentityBootstrapResult,
  ResolvedDesktopTokenSession,
  RunsBundle,
  TeamOverviewPayload,
  TeamRepositoryReadContext,
  TeamRepository,
  TeamRepositorySyncContext,
} from './team-repository'
import { postgresCollaboration } from './postgres-run-collaboration'
import { createPostgresWorkRequestRepository } from './postgres-work-request-repository'
import { createPostgresGateCommandRepository } from './postgres-gate-command-repository'
import { createPostgresGitHubDeliveryRepository } from './postgres-github-delivery-repository'
import { evaluateTeamGateEnforcement } from './team-gate-enforcement'
import { preflightGateCommand } from './gate-command-preflight'
import { collaborationRunLockKey } from './collaboration-run-lock'

type TimestampValue = string | Date

type WorkRequestRunClaimRow = {
  id: string
  status: string
  claimed_by_token_id: string | null
}

type ReleasedWorkRequestClaimRow = {
  work_request_id: string
  claimed_by_token_id: string
}

type ProjectRow = {
  id: string
  name: string
  slug: string
  description: string
  repository: string
  default_branch: string
  health: Project['health']
  knowledge_base_path: string
  test_command: string
}

type UserRow = {
  id: string
  name: string
  role: Role
  avatar_initials: string
  focus: string
}

type AuthenticatedIdentityRow = {
  organization_status?: 'active' | 'archived'
  auth_account_id: string
  auth_account_user_id: string
  provider: AuthProvider
  provider_account_id: string
  username: string | null
  auth_account_email: string | null
  auth_account_created_at: TimestampValue
  auth_account_updated_at: TimestampValue
  user_id: string
  organization_id: string
  name: string
  role: Role
  email: string | null
  avatar_url: string | null
  avatar_initials: string
  focus: string | null
  user_created_at: TimestampValue
  user_updated_at: TimestampValue
}

type ProjectMembershipRow = {
  project_id: string
  user_id: string
  role: Role
}

type OrganizationRow = {
  id: string
  name: string
  slug: string
}

type WorkflowRunRow = {
  gate_review_subject?: import('@ai-devflow/shared').GateReviewSubjectSnapshot | null
  id: string
  run_version: number
  title: string
  request: string
  project_id: string
  creator_id: string
  status: RunStatus
  current_node_id: string
  branch_name: string
  pull_request_url: string | null
  created_at: TimestampValue
  updated_at: TimestampValue
}

type RemoteRunProjectionRow = {
  id: string
  run_version: number
  organization_id: string
  project_id: string
  creator_id: string
  data_origin: string
  title: string
  status: RunStatus
  current_node_id: string
  branch_name: string
  updated_at: TimestampValue
  node_id: string | null
  node_stage: NodeStage | null
  node_kind: NodeKind | null
  node_status: NodeStatus | null
  node_required_role: RequiredGateRole | null
}

type WorkflowNodeRow = {
  id: string
  run_id: string
  stage: NodeStage
  title: string
  subtitle: string
  kind: NodeKind
  status: NodeStatus
  owner_id: string
  required_role: RequiredGateRole | null
  retry_count: number
  token_usage_id: string | null
  position: number
}

type WorkflowEdgeRow = {
  id: string
  run_id?: string
  source_node_id: string
  target_node_id: string
  kind: WorkflowEdge['kind']
}

type ArtifactRow = {
  id: string
  run_id: string
  node_id: string
  kind: ArtifactKind
  title: string
  summary: string
  content: string
  redacted: boolean
  updated_at: TimestampValue
}

type AgentEventRow = {
  id: string
  run_id: string
  node_id: string | null
  sequence: number
  kind: AgentEventKind
  message: string
  timestamp: TimestampValue
}

type TokenUsageRow = {
  budget_attempt_ids?: string[] | null
  id: string
  run_id: string
  node_id: string
  user_id: string
  project_id: string
  provider: TokenUsage['provider']
  model: string
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cost_usd: string | number | null
  timestamp: TimestampValue
}

type SkillRow = {
  id: string
  name: string
  stage: SkillDefinition['stage']
  description: string
  version: string
  enabled: boolean
  source: SkillDefinition['source']
}

type McpServerRow = {
  id: string
  name: string
  command: string
  permission: McpServerDefinition['permission']
  enabled_by_default: boolean
  last_audit_event: string
}

type TestEvidenceSummaryRow = {
  id: string
  run_id: string
  node_id: string
  project_id: string
  command: string
  status: RemoteTestEvidenceSummary['status']
  exit_code: number | null
  duration_ms: number
  summary: string
  redacted: boolean
  created_at: TimestampValue
}

type AgentProviderCredentialRow = {
  provider_id: string
  provider_name: string | null
  model: string
  base_url: string | null
  masked_credential: string
  encrypted_secret: string
  updated_at: TimestampValue
}

type AgentReviewRow = {
  id: string
  request_id: string
  run_id: string
  node_id: string
  project_id: string
  runtime: AgentReviewResult['runtime']
  provider_id: string
  model: string
  conclusion: string
  summary: string
  risks: unknown
  missing_evidence: unknown
  suggested_tests: unknown
  knowledge_references: unknown
  policy_findings: unknown
  confidence: string | number
  gate_advisory: unknown
  context_manifest?: unknown
  created_at: TimestampValue
}

type AgentTraceRow = {
  id: string
  run_id: string
  node_id: string
  review_id: string
  runtime: AgentTrace['runtime']
  steps: unknown
  created_at: TimestampValue
}

type AgentTokenUsageRow = TokenUsageRow & {
  source: TokenUsageSource
}

type CodingAgentSummaryRow = {
  id: string
  run_id: string
  node_id: string
  project_id: string
  requested_by: string
  provider_id: string
  engine: RemoteCodingAgentSummary['engine']
  status: RemoteCodingAgentSummary['status']
  branch_name: string
  summary: string
  changed_paths: unknown
  started_at: TimestampValue
  completed_at: TimestampValue | null
  cost_provider: NonNullable<RemoteCodingAgentSummary['costSummary']>['provider'] | null
  cost_model: string | null
  cost_input_tokens: number | null
  cost_output_tokens: number | null
  cost_cache_read_tokens: number | null
  cost_usd: string | number | null
  cost_source: NonNullable<RemoteCodingAgentSummary['costSummary']>['source'] | null
  cost_details: unknown
  redacted: boolean
}

type AgentRuntimeSummaryRow = {
  runtime_id: string
  project_id: string
  run_id: string
  node_id: string
  state_version: 1
  projection_version: 1
  runtime_version: number
  checkpoint_version: number
  status: RemoteAgentRuntimeSummary['status']
  stop_reason: RemoteAgentRuntimeSummary['stopReason']
  steps: number | string
  tool_calls: number | string
  tokens: number | string
  cost_usd: number | string
  accepted_action_count: number | string
  context_digest: string
  capability_set_digest: string
  last_observation_digest: string
  last_result_digest: string | null
  started_at: TimestampValue
  runtime_updated_at: TimestampValue
  redacted: boolean
}

type AgentMemorySummaryRow = {
  memory_id: string
  project_id: string
  run_id: string
  node_id: string
  runtime_id: string
  owner_user_id: string
  candidate_id: string
  state_version: 1
  projection_version: 1
  current_revision: number
  head_version: number
  quality_version: number | string
  lifecycle_status: RemoteAgentMemorySummary['lifecycleStatus']
  visibility: RemoteAgentMemorySummary['visibility']
  sensitivity: RemoteAgentMemorySummary['sensitivity']
  retention_class: RemoteAgentMemorySummary['retentionClass']
  provenance_digest: string
  citation_ids: unknown
  retrieval_count: number | string
  accepted_context_count: number | string
  expires_at: TimestampValue | null
  deleted_at: TimestampValue | null
  purge_status: RemoteAgentMemorySummary['purgeStatus']
  purged_at: TimestampValue | null
  memory_updated_at: TimestampValue
  redacted: boolean
}

type AgentCoordinationSummaryRow = {
  coordination_id: string
  project_id: string
  run_id: string
  node_id: string
  state_version: 1
  projection_version: 1
  coordination_version: number
  graph_version: number
  status: RemoteAgentCoordinationSummary['status']
  stop_reason: RemoteAgentCoordinationSummary['stopReason']
  role_counts: unknown
  task_status_counts: unknown
  failure_category_counts: unknown
  task_count: number | string
  edge_count: number | string
  specialist_starts: number | string
  accepted_handoff_count: number | string
  retry_count: number | string
  step_count: number | string
  tool_call_count: number | string
  token_count: number | string
  cost_usd: number | string
  single_agent_quality: number | string | null
  coordination_quality: number | string | null
  latency_ms: number | string
  human_intervention_count: number | string
  authority_violation_count: number | string
  isolation_violation_count: number | string
  termination_violation_count: number | string
  replay_violation_count: number | string
  redaction_violation_count: number | string
  coordination_updated_at: TimestampValue
  isolated: boolean
  redacted: boolean
}

type EnforcementPolicyRow = {
  id: string
  project_id: string | null
  name: string
  version: number
  policy: unknown
  updated_at: TimestampValue
}

type GateOverrideDecisionRow = {
  id: string
  run_id: string
  node_id: string
  project_id: string
  user_id: string
  role: GateOverrideDecision['role']
  reason: string
  blocked_reason_ids: unknown
  policy_version: number
  provisional: boolean
  status: GateOverrideDecision['status']
  created_at: TimestampValue
}

type RuntimeBudgetPolicyRow = {
  project_id: string
  enabled: boolean
  monthly_limit_usd: string | number
  warning_threshold_usd: string | number
  currency: 'USD'
  updated_at: TimestampValue
}

type RuntimeBudgetApprovalRow = {
  id: string
  project_id: string
  requested_by: string
  approved_by: string
  role: RuntimeBudgetApproval['role']
  provider_id: string
  max_additional_cost_usd: string | number
  reason: string
  status: RuntimeBudgetApproval['status']
  created_at: TimestampValue
  expires_at: TimestampValue
}

type DesktopPairingCodeRow = {
  id: string
  organization_id: string
  project_id: string
  created_by_user_id: string
  issued_role: Role | null
  code_hash: string
  expires_at: TimestampValue
  consumed_at: TimestampValue | null
  revoked_at: TimestampValue | null
  failed_attempts: number
  created_at: TimestampValue
}

type DesktopTokenSessionRow = {
  token_id: string
  organization_id: string
  project_id: string
  user_id: string
  issued_role: Role | null
  token_hash: string
  expires_at: TimestampValue
  revoked_at: TimestampValue | null
  auth_account_id: string
  user_name: string
  project_name: string
}

function timestamp(value: TimestampValue): string {
  return value instanceof Date ? value.toISOString() : value
}

const DESKTOP_TOKEN_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000

function capDesktopRole(issuedRole: Role, liveRole: Role): Role {
  const rank: Record<Role, number> = { member: 1, lead: 2, owner: 3 }
  return rank[liveRole] <= rank[issuedRole] ? liveRole : issuedRole
}

function groupBy<T>(items: T[], key: (item: T) => string): Map<string, T[]> {
  const map = new Map<string, T[]>()
  for (const item of items) {
    const groupKey = key(item)
    map.set(groupKey, [...(map.get(groupKey) ?? []), item])
  }

  return map
}

function mapProject(row: ProjectRow): Project {
  return {
    id: row.id,
    name: row.name,
    slug: row.slug,
    description: row.description,
    repository: row.repository,
    defaultBranch: row.default_branch,
    health: row.health,
    knowledgeBasePath: row.knowledge_base_path,
    testCommand: row.test_command,
  }
}

function mapMember(row: UserRow): TeamMember {
  return {
    id: row.id,
    name: row.name,
    role: row.role,
    avatarInitials: row.avatar_initials,
    focus: row.focus,
  }
}

function mapAuthenticatedIdentityRow(
  row: AuthenticatedIdentityRow,
): Pick<AuthenticatedIdentity, 'user' | 'authAccount'> {
  const user: AuthenticatedIdentity['user'] = {
    id: row.user_id,
    organizationId: row.organization_id,
    name: row.name,
    role: row.role,
    avatarInitials: row.avatar_initials,
    createdAt: timestamp(row.user_created_at),
    updatedAt: timestamp(row.user_updated_at),
  }
  if (row.email) {
    user.email = row.email
  }
  if (row.avatar_url) {
    user.avatarUrl = row.avatar_url
  }
  if (row.focus) {
    user.focus = row.focus
  }

  const authAccount: AuthAccount = {
    id: row.auth_account_id,
    userId: row.auth_account_user_id,
    provider: row.provider,
    providerAccountId: row.provider_account_id,
    createdAt: timestamp(row.auth_account_created_at),
    updatedAt: timestamp(row.auth_account_updated_at),
  }
  if (row.username) {
    authAccount.username = row.username
  }
  if (row.auth_account_email) {
    authAccount.email = row.auth_account_email
  }

  return { user, authAccount }
}

function mapProjectMembership(row: ProjectMembershipRow): ProjectMembership {
  return {
    projectId: row.project_id,
    userId: row.user_id,
    role: row.role,
  }
}

function safeIdSegment(value: string): string {
  const normalized = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')

  return normalized || 'unknown'
}

function randomSecret(bytes = 24): string {
  return randomBytes(bytes).toString('base64url')
}

function hashSecret(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

function parseCopyOnceSecret(value: string): { id: string; secret: string } | null {
  const separatorIndex = value.indexOf('.')
  if (separatorIndex <= 0 || separatorIndex === value.length - 1) {
    return null
  }

  return {
    id: value.slice(0, separatorIndex),
    secret: value.slice(separatorIndex + 1),
  }
}

function initialsForName(name: string): string {
  const parts = name
    .trim()
    .split(/\s+/)
    .filter(Boolean)

  if (parts.length === 0) {
    return 'U'
  }

  if (parts.length === 1) {
    return parts[0]!.slice(0, 2).toUpperCase()
  }

  return `${parts[0]![0] ?? ''}${parts[1]![0] ?? ''}`.toUpperCase()
}

function mapArtifact(row: ArtifactRow): Artifact {
  return {
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    kind: row.kind,
    title: row.title,
    summary: row.summary,
    content: row.content,
    redacted: row.redacted,
    updatedAt: timestamp(row.updated_at),
  }
}

function mapEvent(row: AgentEventRow): AgentEvent {
  const event: AgentEvent = {
    id: row.id,
    runId: row.run_id,
    sequence: row.sequence,
    kind: row.kind,
    message: row.message,
    timestamp: timestamp(row.timestamp),
  }

  if (row.node_id) {
    event.nodeId = row.node_id
  }

  return event
}

function mapNode(row: WorkflowNodeRow, artifactIds: string[]): WorkflowNode {
  const node: WorkflowNode = {
    id: row.id,
    stage: row.stage,
    title: row.title,
    subtitle: row.subtitle,
    kind: row.kind,
    status: row.status,
    ownerId: row.owner_id,
    retryCount: row.retry_count,
    artifactIds,
  }

  if (row.required_role) {
    node.requiredRole = row.required_role
  }

  if (row.token_usage_id) {
    node.tokenUsageId = row.token_usage_id
  }

  return node
}

function mapEdge(row: WorkflowEdgeRow): WorkflowEdge {
  return {
    id: row.id,
    source: row.source_node_id,
    target: row.target_node_id,
    kind: row.kind,
  }
}

function mapRun(
  row: WorkflowRunRow,
  nodes: WorkflowNode[],
  edges: WorkflowEdge[],
): WorkflowRun {
  const run: WorkflowRun = {
    ...(row.gate_review_subject ? { gateReviewSubject: row.gate_review_subject } : {}),
    id: row.id,
    version: row.run_version,
    title: row.title,
    request: row.request,
    projectId: row.project_id,
    creatorId: row.creator_id,
    status: row.status,
    currentNodeId: row.current_node_id,
    branchName: row.branch_name,
    createdAt: timestamp(row.created_at),
    updatedAt: timestamp(row.updated_at),
    nodes,
    edges,
  }

  if (row.pull_request_url) {
    run.pullRequestUrl = row.pull_request_url
  }

  return run
}

function mapTokenUsage(row: TokenUsageRow): TokenUsage {
  return {
    ...(row.budget_attempt_ids ? {budgetAttemptIds:row.budget_attempt_ids} : {}),
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    userId: row.user_id,
    projectId: row.project_id,
    provider: row.provider,
    model: row.model,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    cacheReadTokens: row.cache_read_tokens,
    costUsd: row.cost_usd === null ? null : Number(row.cost_usd),
    timestamp: timestamp(row.timestamp),
  }
}

function mapTestEvidenceSummary(row: TestEvidenceSummaryRow): RemoteTestEvidenceSummary {
  return {
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    projectId: row.project_id,
    command: row.command,
    status: row.status,
    exitCode: row.exit_code,
    durationMs: row.duration_ms,
    summary: row.summary,
    redacted: row.redacted,
    createdAt: timestamp(row.created_at),
  }
}

function readArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

function mapProviderCredential(row: AgentProviderCredentialRow): AgentProviderCredentialRecord {
  const metadata: ProviderCredentialMetadata = {
    providerId: row.provider_id,
    ...(row.provider_name ? { name: row.provider_name } : {}),
    model: row.model,
    ...(row.base_url ? { baseUrl: row.base_url } : {}),
    maskedCredential: row.masked_credential,
    updatedAt: timestamp(row.updated_at),
  }

  return {
    metadata,
    encryptedSecret: row.encrypted_secret,
  }
}

function mapProviderConfig(row: AgentProviderCredentialRow): AgentProviderConfig {
  return {
    id: row.provider_id,
    name: resolveAgentProviderDisplayName({
      providerId: row.provider_id,
      ...(row.provider_name ? { name: row.provider_name } : {}),
    }),
    kind: 'openai-compatible',
    ...(row.base_url ? { baseUrl: row.base_url } : {}),
    model: row.model,
    enabled: true,
    maskedCredential: row.masked_credential,
    updatedAt: timestamp(row.updated_at),
  }
}

function mapAgentReview(row: AgentReviewRow): AgentReviewResult {
  return {
    id: row.id,
    requestId: row.request_id,
    runId: row.run_id,
    nodeId: row.node_id,
    projectId: row.project_id,
    runtime: row.runtime,
    providerId: row.provider_id,
    model: row.model,
    conclusion: row.conclusion,
    summary: row.summary,
    risks: readArray<string>(row.risks),
    missingEvidence: readArray<string>(row.missing_evidence),
    suggestedTests: readArray<string>(row.suggested_tests),
    knowledgeReferences: readArray(row.knowledge_references),
    policyFindings: readArray(row.policy_findings),
    confidence: Number(row.confidence),
    gateAdvisory: row.gate_advisory as AgentReviewResult['gateAdvisory'],
    ...(row.context_manifest && typeof row.context_manifest === 'object'
      ? { contextManifest: row.context_manifest as NonNullable<AgentReviewResult['contextManifest']> }
      : {}),
    createdAt: timestamp(row.created_at),
  }
}

function isOrganizationPolicy(value: unknown): value is OrganizationEnforcementPolicy {
  return Boolean(value && typeof value === 'object' && 'id' in value && 'rules' in value)
}

function isProjectOverride(value: unknown): value is ProjectEnforcementPolicyOverride {
  return Boolean(value && typeof value === 'object' && 'projectId' in value && 'rules' in value)
}

function mapOrganizationPolicy(
  row: EnforcementPolicyRow | undefined,
  organizationId: string,
): OrganizationEnforcementPolicy {
  if (row && isOrganizationPolicy(row.policy)) {
    return row.policy
  }

  return createWarnOnlyDefaultPolicy({ organizationId })
}

function mapProjectOverride(row: EnforcementPolicyRow | undefined): ProjectEnforcementPolicyOverride | null {
  if (row && isProjectOverride(row.policy)) {
    return row.policy
  }

  return null
}

function mapGateOverride(row: GateOverrideDecisionRow): GateOverrideDecision {
  return {
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    projectId: row.project_id,
    userId: row.user_id,
    role: row.role,
    reason: row.reason,
    blockedReasonIds: readArray<string>(row.blocked_reason_ids),
    policyVersion: row.policy_version,
    provisional: row.provisional,
    status: row.status,
    createdAt: timestamp(row.created_at),
  }
}

function mapRuntimeBudgetPolicy(row: RuntimeBudgetPolicyRow): RuntimeBudgetPolicy {
  return {
    projectId: row.project_id,
    enabled: row.enabled,
    monthlyLimitUsd: Number(row.monthly_limit_usd),
    warningThresholdUsd: Number(row.warning_threshold_usd),
    currency: row.currency,
    updatedAt: timestamp(row.updated_at),
  }
}

function mapRuntimeBudgetApproval(row: RuntimeBudgetApprovalRow): RuntimeBudgetApproval {
  return {
    id: row.id,
    projectId: row.project_id,
    requestedBy: row.requested_by,
    approvedBy: row.approved_by,
    role: row.role,
    providerId: row.provider_id,
    maxAdditionalCostUsd: Number(row.max_additional_cost_usd),
    reason: row.reason,
    status: row.status,
    createdAt: timestamp(row.created_at),
    expiresAt: timestamp(row.expires_at),
  }
}

function mapAgentTrace(row: AgentTraceRow): AgentTrace {
  return {
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    reviewId: row.review_id,
    runtime: row.runtime,
    steps: readArray(row.steps),
    createdAt: timestamp(row.created_at),
  }
}

function mapAgentTokenUsage(row: AgentTokenUsageRow): AgentTokenUsage {
  return {
    ...mapTokenUsage(row),
    source: row.source,
  }
}

function mapCodingAgentSummary(row: CodingAgentSummaryRow): RemoteCodingAgentSummary {
  const changedPaths = Array.isArray(row.changed_paths)
    ? row.changed_paths.filter((value): value is string => typeof value === 'string')
    : []

  const summary: RemoteCodingAgentSummary = {
    id: row.id,
    runId: row.run_id,
    nodeId: row.node_id,
    projectId: row.project_id,
    requestedBy: row.requested_by,
    providerId: row.provider_id,
    engine: row.engine,
    status: row.status,
    branchName: row.branch_name,
    summary: row.summary,
    changedPaths,
    startedAt: timestamp(row.started_at),
    ...(row.completed_at ? { completedAt: timestamp(row.completed_at) } : {}),
    redacted: row.redacted,
  }

  if (row.cost_provider && row.cost_model && row.cost_source) {
    const details = isRecord(row.cost_details) ? row.cost_details : null
    const legacyCost =
      !details ||
      typeof details['usageStatus'] !== 'string' ||
      typeof details['costStatus'] !== 'string'
    summary.costSummary = parseCodingRuntimeCostSummary({
      id: `coding-runtime-cost-${row.id}`,
      runId: row.run_id,
      nodeId: row.node_id,
      userId: row.requested_by,
      projectId: row.project_id,
      provider: row.cost_provider,
      providerId: row.provider_id,
      model: row.cost_model,
      inputTokens: Number(row.cost_input_tokens ?? 0),
      outputTokens: Number(row.cost_output_tokens ?? 0),
      cacheReadTokens: legacyCost
        ? null
        : readNullableNumber(details['cacheReadTokens']),
      ...(legacyCost
        ? {
            cacheMissTokens: null,
            totalTokens: Number(row.cost_input_tokens ?? 0) + Number(row.cost_output_tokens ?? 0),
            cacheHitRate: null,
          }
        : {
            ...('cacheMissTokens' in details
              ? { cacheMissTokens: readNullableNumber(details['cacheMissTokens']) }
              : {}),
            ...(typeof details['totalTokens'] === 'number'
              ? { totalTokens: details['totalTokens'] }
              : {}),
            ...('cacheHitRate' in details
              ? { cacheHitRate: readNullableNumber(details['cacheHitRate']) }
              : {}),
          }),
      ...(!legacyCost && typeof details['usageStatus'] === 'string'
        ? { usageStatus: details['usageStatus'] as Exclude<NonNullable<RemoteCodingAgentSummary['costSummary']>['usageStatus'], undefined> }
        : legacyCost
          ? { usageStatus: 'legacy_unknown' as const }
          : {}),
      ...(!legacyCost && typeof details['costStatus'] === 'string'
        ? { costStatus: details['costStatus'] as Exclude<NonNullable<RemoteCodingAgentSummary['costSummary']>['costStatus'], undefined> }
        : legacyCost
          ? { costStatus: 'legacy_unverified' as const }
          : {}),
      ...(!legacyCost && typeof details['phase'] === 'string'
        ? { phase: details['phase'] as Exclude<NonNullable<RemoteCodingAgentSummary['costSummary']>['phase'], undefined> }
        : {}),
      costUsd: details && 'costUsd' in details
        ? readNullableNumber(details['costUsd'])
        : Number(row.cost_usd ?? 0),
      ...(legacyCost
        ? { pricingSnapshot: null }
        : 'pricingSnapshot' in details
          ? { pricingSnapshot: details['pricingSnapshot'] as Exclude<NonNullable<RemoteCodingAgentSummary['costSummary']>['pricingSnapshot'], undefined> }
          : {}),
      ...(legacyCost
        ? { breakdown: null }
        : 'breakdown' in details
          ? { breakdown: details['breakdown'] as Exclude<NonNullable<RemoteCodingAgentSummary['costSummary']>['breakdown'], undefined> }
          : {}),
      ...(!legacyCost && 'providerCallSettlements' in details
        ? {
            providerCallSettlements: details['providerCallSettlements'] as Exclude<
              NonNullable<RemoteCodingAgentSummary['costSummary']>['providerCallSettlements'],
              undefined
            >,
          }
        : {}),
      timestamp: !legacyCost && typeof details['timestamp'] === 'string'
        ? details['timestamp']
        : timestamp(row.completed_at ?? row.started_at),
      source: row.cost_source,
      redacted: true,
    })
  }

  return summary
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readNullableNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function codingCostDetails(
  summary: RemoteCodingAgentSummary['costSummary'],
): Record<string, unknown> | null {
  if (!summary) return null
  if (summary.usageStatus === undefined || summary.costStatus === undefined) {
    return {
      cacheReadTokens: null,
      cacheMissTokens: null,
      totalTokens: summary.inputTokens + summary.outputTokens,
      cacheHitRate: null,
      usageStatus: 'legacy_unknown',
      costStatus: 'legacy_unverified',
      costUsd: summary.costUsd,
      pricingSnapshot: null,
      breakdown: null,
    }
  }
  return {
    cacheReadTokens: summary.cacheReadTokens,
    ...(summary.cacheMissTokens !== undefined ? { cacheMissTokens: summary.cacheMissTokens } : {}),
    ...(summary.totalTokens !== undefined ? { totalTokens: summary.totalTokens } : {}),
    ...(summary.cacheHitRate !== undefined ? { cacheHitRate: summary.cacheHitRate } : {}),
    ...(summary.usageStatus !== undefined ? { usageStatus: summary.usageStatus } : {}),
    ...(summary.costStatus !== undefined ? { costStatus: summary.costStatus } : {}),
    ...(summary.phase !== undefined ? { phase: summary.phase } : {}),
    costUsd: summary.costUsd,
    ...(summary.pricingSnapshot !== undefined ? { pricingSnapshot: summary.pricingSnapshot } : {}),
    ...(summary.breakdown !== undefined ? { breakdown: summary.breakdown } : {}),
    ...(summary.providerCallSettlements !== undefined
      ? { providerCallSettlements: summary.providerCallSettlements }
      : {}),
    timestamp: summary.timestamp,
  }
}

function mapAgentRuntimeSummary(row: AgentRuntimeSummaryRow): RemoteAgentRuntimeSummary {
  return {
    stateVersion: row.state_version,
    projectionVersion: row.projection_version,
    runtimeId: row.runtime_id,
    projectId: row.project_id,
    runId: row.run_id,
    nodeId: fromTeamStoredNodeId(row.run_id, row.node_id),
    runtimeVersion: Number(row.runtime_version),
    checkpointVersion: Number(row.checkpoint_version),
    status: row.status,
    stopReason: row.stop_reason,
    counters: {
      steps: Number(row.steps),
      toolCalls: Number(row.tool_calls),
      tokens: Number(row.tokens),
      costUsd: Number(row.cost_usd),
    },
    acceptedActionCount: Number(row.accepted_action_count),
    contextDigest: row.context_digest,
    capabilitySetDigest: row.capability_set_digest,
    lastObservationDigest: row.last_observation_digest,
    lastResultDigest: row.last_result_digest,
    startedAt: timestamp(row.started_at),
    updatedAt: timestamp(row.runtime_updated_at),
    redacted: row.redacted as true,
  }
}

function mapAgentMemorySummary(row: AgentMemorySummaryRow): RemoteAgentMemorySummary {
  return parseRemoteAgentMemorySummary({
    stateVersion: row.state_version,
    projectionVersion: row.projection_version,
    memoryId: row.memory_id,
    projectId: row.project_id,
    runId: row.run_id,
    nodeId: fromTeamStoredNodeId(row.run_id, row.node_id),
    runtimeId: row.runtime_id,
    ownerUserId: row.owner_user_id,
    candidateId: row.candidate_id,
    currentRevision: Number(row.current_revision),
    headVersion: Number(row.head_version),
    qualityVersion: Number(row.quality_version),
    lifecycleStatus: row.lifecycle_status,
    visibility: row.visibility,
    sensitivity: row.sensitivity,
    retentionClass: row.retention_class,
    provenanceDigest: row.provenance_digest,
    citationIds: row.citation_ids,
    retrievalCount: Number(row.retrieval_count),
    acceptedContextCount: Number(row.accepted_context_count),
    expiresAt: row.expires_at === null ? null : timestamp(row.expires_at),
    deletedAt: row.deleted_at === null ? null : timestamp(row.deleted_at),
    purgeStatus: row.purge_status,
    purgedAt: row.purged_at === null ? null : timestamp(row.purged_at),
    updatedAt: timestamp(row.memory_updated_at),
    redacted: row.redacted,
  })
}

function mapAgentCoordinationSummary(
  row: AgentCoordinationSummaryRow,
): RemoteAgentCoordinationSummary {
  return parseRemoteAgentCoordinationSummary({
    stateVersion: row.state_version,
    projectionVersion: row.projection_version,
    coordinationId: row.coordination_id,
    projectId: row.project_id,
    runId: row.run_id,
    nodeId: fromTeamStoredNodeId(row.run_id, row.node_id),
    coordinationVersion: Number(row.coordination_version),
    graphVersion: Number(row.graph_version),
    status: row.status,
    stopReason: row.stop_reason,
    roleCounts: row.role_counts,
    taskStatusCounts: row.task_status_counts,
    failureCategoryCounts: row.failure_category_counts,
    taskCount: Number(row.task_count),
    edgeCount: Number(row.edge_count),
    specialistStarts: Number(row.specialist_starts),
    acceptedHandoffCount: Number(row.accepted_handoff_count),
    retryCount: Number(row.retry_count),
    stepCount: Number(row.step_count),
    toolCallCount: Number(row.tool_call_count),
    tokenCount: Number(row.token_count),
    costUsd: Number(row.cost_usd),
    singleAgentQuality: row.single_agent_quality === null
      ? null
      : Number(row.single_agent_quality),
    coordinationQuality: row.coordination_quality === null
      ? null
      : Number(row.coordination_quality),
    latencyMs: Number(row.latency_ms),
    humanInterventionCount: Number(row.human_intervention_count),
    authorityViolationCount: Number(row.authority_violation_count),
    isolationViolationCount: Number(row.isolation_violation_count),
    terminationViolationCount: Number(row.termination_violation_count),
    replayViolationCount: Number(row.replay_violation_count),
    redactionViolationCount: Number(row.redaction_violation_count),
    updatedAt: timestamp(row.coordination_updated_at),
    isolated: row.isolated,
    redacted: row.redacted,
  })
}

function mapSkill(row: SkillRow): SkillDefinition {
  return {
    id: row.id,
    name: row.name,
    stage: row.stage,
    description: row.description,
    version: row.version,
    enabled: row.enabled,
    source: row.source,
  }
}

function mapMcpServer(row: McpServerRow): McpServerDefinition {
  return {
    id: row.id,
    name: row.name,
    command: row.command,
    permission: row.permission,
    enabledLocally: row.enabled_by_default,
    lastAuditEvent: row.last_audit_event,
  }
}

function remoteNodeId(runId: string, nodeId: string): string {
  return toTeamStoredNodeId(runId, nodeId)
}

function hasSameRemoteRunProjection(
  row: RemoteRunProjectionRow,
  summary: RemoteRunSummary,
  context: TeamRepositorySyncContext,
): boolean {
  return (
    row.run_version === summary.version &&
    row.organization_id === context.organizationId &&
    row.project_id === summary.projectId &&
    row.creator_id === context.userId &&
    row.data_origin === 'remote' &&
    row.title === summary.title &&
    row.status === summary.status &&
    row.current_node_id === remoteNodeId(summary.runId, summary.currentNodeId) &&
    row.branch_name === summary.branchName &&
    timestamp(row.updated_at) === summary.updatedAt &&
    row.node_id === remoteNodeId(summary.runId, summary.currentNode.id) &&
    row.node_stage === summary.currentNode.stage &&
    row.node_kind === summary.currentNode.kind &&
    row.node_status === summary.currentNode.status &&
    (row.node_required_role ?? undefined) === summary.currentNode.requiredRole
  )
}

function remoteNodePosition(stage: WorkflowNode['stage'], kind: WorkflowNode['kind']): number {
  const stagePosition: Record<WorkflowNode['stage'], number> = {
    clarify: 0,
    design: 200,
    build: 400,
    test: 600,
    pr: 800,
    accept: 1_000,
  }
  return stagePosition[stage] + (kind === 'gate' || kind === 'acceptance' ? 1 : 0)
}

async function assertCanonicalRunExists(
  db: Pick<TeamDbClient, 'query'>,
  input: { runId: string; projectId: string; organizationId: string; userId: string },
): Promise<{ id: string; currentNodeId: string }> {
  const rows = await db.query<{ id: string; current_node_id: string }>(
    `
      SELECT id, current_node_id
      FROM workflow_runs
      WHERE id = $1
        AND organization_id = $2
        AND project_id = $3
        AND creator_id = $4
      LIMIT 1
    `,
    [input.runId, input.organizationId, input.projectId, input.userId],
  )

  if (!rows[0]) {
    throw new CanonicalRunRequiredError(input.runId, input.projectId)
  }

  return {
    id: rows[0].id,
    currentNodeId: rows[0].current_node_id,
  }
}

function materializedChildNodeStatus(
  status: NodeStatus,
  nodeId: string,
  currentNodeId: string,
): NodeStatus {
  if (nodeId !== currentNodeId && (status === 'running' || status === 'blocked')) {
    return 'success'
  }

  return status
}

function mapEvidenceStatusToNodeStatus(status: TestEvidenceStatus): NodeStatus {
  if (status === 'passed') {
    return 'success'
  }

  if (status === 'running') {
    return 'running'
  }

  return 'failed'
}

export type PostgresTeamRepositoryOptions = {
  fakeRuntimeEnabled?: boolean
  multiOrganizationEnabled?: boolean
  githubRepositoryAssignments?: readonly import('../github-organization-access').GitHubRepositoryAssignment[]
}

function fakeAgentProviderConfigs(enabled: boolean | undefined): AgentProviderConfig[] {
  return enabled
    ? [
        {
          id: 'fake-knowledge-review',
          name: 'Deterministic Fake Provider',
          kind: 'fake',
          model: 'fake',
          enabled: true,
          updatedAt: new Date(0).toISOString(),
        },
      ]
    : []
}

export function createPostgresTeamRepository(
  db: TeamDbRepositoryClient,
  options: PostgresTeamRepositoryOptions = {},
): TeamRepository {
  return buildPostgresTeamRepository(db, options)
}
function buildPostgresTeamRepository(pool: TeamDbRepositoryClient, options: PostgresTeamRepositoryOptions, boundOrgId?: string): TeamRepository {
  function scoped(orgId: string) {
    if (!boundOrgId) return tenantDatabase(pool, orgId)
    if (boundOrgId !== orgId) throw new TeamProjectScopeError()
    return pool
  }
  function inTenant<T>(orgId: string, work: (tx: TeamDbTransactionClient) => Promise<T>) {
    return boundOrgId ? work(scoped(orgId)) : withTenantTransaction(pool, orgId, work)
  }
  // These repository methods all take their authenticated context last. Keep all
  // of their reads/writes on one scoped connection, including nested budget reads.
  function transactional<Args extends [...unknown[], TeamRepositoryReadContext], Result>(
    work: (tx: TeamDbTransactionClient, ...args: Args) => Promise<Result>,
  ): (...args: Args) => Promise<Result> {
    return (...args) => inTenant((args[args.length - 1] as TeamRepositoryReadContext).organizationId, tx => work(tx, ...args))
  }
  const db = pool
  // Gate and GitHub delivery adapters keep capability state between calls. Bind their
  // shared client to each asynchronous invocation, including provider finalization.
  const deliveryTenant = new AsyncLocalStorage<string>()
  function deliveryDb() {
    const orgId = deliveryTenant.getStore()
    if (!orgId) throw new TeamProjectScopeError()
    return scoped(orgId)
  }
  const deliveryClient: TeamDbRepositoryClient = {
    query: (sql, params) => deliveryDb().query(sql, params), checkout: () => deliveryDb().checkout(), close: async () => {},
  }
  const workRequestRepository = createPostgresWorkRequestRepository(db)
  const githubDeliveryRepository = createPostgresGitHubDeliveryRepository(deliveryClient)
  const gateCommandRepository = createPostgresGateCommandRepository(deliveryClient, {
    async resolvePreflight({ tx, command, principal, identity }) {
      if (principal.session.source !== 'authenticated') return null
      const verifiedSession: AuthenticatedSession = {
        source: 'authenticated',
        authAccountId: principal.session.authAccountId,
        organizationId: identity.organizationId,
        userId: identity.userId,
        role: identity.role,
        projectMemberships:
          identity.role === 'owner'
            ? []
            : [
                {
                  projectId: identity.projectId,
                  userId: identity.userId,
                  role: identity.role,
                },
              ],
      }
      try {
        let transactionQueryTail: Promise<unknown> = Promise.resolve()
        const transactionDb: TeamDbRepositoryClient = {
          query<T>(sql: string, params?: unknown[]) {
            const query = transactionQueryTail.then(() =>
              tx.query<T>(sql, params),
            )
            transactionQueryTail = query
            return query
          },
          async close() {},
          async checkout() {
            throw new Error('Nested transactions are unavailable during Gate preflight.')
          },
        }
        const transactionRepository = buildPostgresTeamRepository(
          transactionDb,
          options, identity.organizationId,
        )
        const context = await evaluateTeamGateEnforcement(
          transactionRepository,
          verifiedSession,
          command,
        )
        const matchingOverride = findCurrentGateCommandOverride({
          decision: context.decision,
          overrides: context.overrides,
          projectId: context.run.projectId,
          runId: context.run.id,
          nodeId: context.node.id,
          userId: identity.userId,
          role: identity.role,
        })
        const preflight = preflightGateCommand({
          command,
          run: context.run,
          currentNode: context.node,
          requester: { userId: identity.userId, role: identity.role },
          enforcement: context.decision,
          ...(matchingOverride ? { override: matchingOverride } : {}),
        })
        return {
          ...preflight,
          observedPolicyVersion: context.decision.policyVersion,
          observedBlockerIds: [
            ...new Set(
              context.decision.blockingReasons.map((reason) => reason.id),
            ),
          ].sort(),
        }
      } catch {
        return null
      }
    },
  })

  async function loadAuthenticatedIdentity(input: {
    provider: AuthProvider
    providerAccountId: string
  }, queryClient: Pick<TeamDbClient, 'query'> = db): Promise<AuthenticatedIdentity | null> {
    const [identityRow] = await queryClient.query<AuthenticatedIdentityRow>(
      `
        SELECT
          auth_accounts.id AS auth_account_id,
          auth_accounts.user_id AS auth_account_user_id,
          auth_accounts.provider,
          auth_accounts.provider_account_id,
          auth_accounts.username,
          auth_accounts.email AS auth_account_email,
          auth_accounts.created_at AS auth_account_created_at,
          auth_accounts.updated_at AS auth_account_updated_at,
          users.id AS user_id,
          users.organization_id,
          organizations.status AS organization_status,
          users.name,
          users.role,
          users.email,
          users.avatar_url,
          users.avatar_initials,
          users.focus,
          users.created_at AS user_created_at,
          users.updated_at AS user_updated_at
        FROM auth_accounts
        JOIN organization_memberships ON organization_memberships.auth_account_id = auth_accounts.id AND organization_memberships.status = 'active'
        JOIN users ON users.id = organization_memberships.user_id AND users.organization_id = organization_memberships.organization_id
        JOIN organizations ON organizations.id = users.organization_id
        WHERE auth_accounts.provider = $1
          AND auth_accounts.provider_account_id = $2
          AND users.id = auth_accounts.user_id
        LIMIT 1
      `,
      [input.provider, input.providerAccountId],
    )

    if (!identityRow) {
      return null
    }

    const identity = mapAuthenticatedIdentityRow(identityRow)
    const membershipRows = await queryClient.query<ProjectMembershipRow>(
      `
        SELECT project_id, user_id, role
        FROM project_members
        WHERE user_id = $1
        ORDER BY project_id ASC
      `,
      [identity.user.id],
    )

    return {
      ...identity,
      organizationStatus: identityRow.organization_status ?? 'active',
      projectMemberships: membershipRows.map(mapProjectMembership),
    }
  }

  async function loadAuthenticatedIdentityByAuthAccountId(
    authAccountId: string,
    queryClient: Pick<TeamDbClient, 'query'> = db,
    organizationId?: string,
  ): Promise<AuthenticatedIdentity | null> {
    const [identityRow] = await queryClient.query<AuthenticatedIdentityRow>(
      `
        SELECT
          auth_accounts.id AS auth_account_id,
          auth_accounts.user_id AS auth_account_user_id,
          auth_accounts.provider,
          auth_accounts.provider_account_id,
          auth_accounts.username,
          auth_accounts.email AS auth_account_email,
          auth_accounts.created_at AS auth_account_created_at,
          auth_accounts.updated_at AS auth_account_updated_at,
          users.id AS user_id,
          users.organization_id,
          organizations.status AS organization_status,
          users.name,
          users.role,
          users.email,
          users.avatar_url,
          users.avatar_initials,
          users.focus,
          users.created_at AS user_created_at,
          users.updated_at AS user_updated_at
        FROM auth_accounts
        JOIN organization_memberships ON organization_memberships.auth_account_id = auth_accounts.id AND organization_memberships.status = 'active'
        JOIN users ON users.id = organization_memberships.user_id AND users.organization_id = organization_memberships.organization_id
        JOIN organizations ON organizations.id = users.organization_id
        WHERE auth_accounts.id = $1
          AND (($2::text IS NULL AND users.id = auth_accounts.user_id) OR users.organization_id = $2)
        LIMIT 1
      `,
      [authAccountId, organizationId ?? null],
    )

    if (!identityRow) {
      return null
    }

    const identity = mapAuthenticatedIdentityRow(identityRow)
    const membershipRows = await queryClient.query<ProjectMembershipRow>(
      `
        SELECT project_members.project_id, project_members.user_id, project_members.role
        FROM project_members
        JOIN projects ON projects.id = project_members.project_id
        WHERE project_members.user_id = $1
          AND projects.organization_id = $2
        ORDER BY project_members.project_id ASC
      `,
      [identity.user.id, identity.user.organizationId],
    )

    return {
      ...identity,
      organizationStatus: identityRow.organization_status ?? 'active',
      projectMemberships: membershipRows.map(mapProjectMembership),
    }
  }

  async function scopedIdentity(accountId: string, orgId?: string) {
    if (orgId) return withTenantTransaction(pool, orgId, tx => loadAuthenticatedIdentityByAuthAccountId(accountId, tx, orgId))
    return withTeamDbTransaction(pool, async tx => {
      const [account] = await tx.query<{ user_id: string }>('SELECT user_id FROM auth_accounts WHERE id=$1', [accountId])
      const [home] = account ? await lookupTenantRoutes(tx, 'user', account.user_id) : []
      if (!home) return null
      await setTenantContext(tx, home.organization_id)
      return loadAuthenticatedIdentityByAuthAccountId(accountId, tx)
    })
  }

  async function loadBrowserSession(authAccountId: string, organizationId?: string): Promise<AuthenticatedSession | null> {
    const identity = await scopedIdentity(authAccountId, organizationId)
    if (!identity) return null

    return {
      source: 'authenticated',
      organizationId: identity.user.organizationId,
      userId: identity.user.id,
      role: identity.user.role,
      authAccountId: identity.authAccount.id,
      projectMemberships: identity.projectMemberships,
      organizationStatus: identity.organizationStatus ?? 'active',
    }
  }

  type FirstOwnerIdentityInput = {
    accountId: string
    avatarUrl?: string
    displayName: string
    email?: string
    focus: string
    organizationId: string
    organizationName: string
    organizationSlug: string
    provider: AuthProvider
    providerAccountId: string
    userId: string
    username?: string
  }

  async function resolveOrCreateFirstOwner(
    input: FirstOwnerIdentityInput,
  ): Promise<IdentityBootstrapResult> {
    return withTeamDbTransaction(db, async (tx) => {
      await tx.query(
        'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
        ['auth:first-owner'],
      )

      const [registered] = await tx.query<{ id: string; user_id: string }>(
        'SELECT id, user_id FROM auth_accounts WHERE provider = $1 AND provider_account_id = $2', [input.provider, input.providerAccountId])
      if (registered) {
        const [home] = await lookupTenantRoutes(tx, 'user', registered.user_id)
        const routes = await lookupTenantRoutes(tx, 'account', registered.id)
        let archived: AuthenticatedIdentity | null = null
        for (const route of [...(home ? [home] : []), ...routes]) {
          await setTenantContext(tx, route.organization_id)
          const identity = await loadAuthenticatedIdentityByAuthAccountId(registered.id, tx, route.organization_id)
          if (identity && identity.organizationStatus !== 'archived') return { status: 'existing', identity }
          archived ??= identity
        }
        if (archived) return { status: 'existing', identity: archived }
        return { status: 'blocked', reason: 'organization_exists' }
      }
      await setTenantContext(tx, input.organizationId)
      const [existingOrganization] = await tx.query('SELECT 1 FROM tenant_registry_count WHERE total > 0')
      if (existingOrganization && !(options.multiOrganizationEnabled && input.provider === 'github')) {
        return {
          status: 'blocked',
          reason: 'organization_exists',
        }
      }

      const now = new Date().toISOString()
      await tx.query(
        `
          INSERT INTO organizations (id, name, slug, created_at, updated_at)
          VALUES ($1, $2, $3, $4, $4)
        `,
        [input.organizationId, input.organizationName, input.organizationSlug, now],
      )
      await tx.query(
        `
          INSERT INTO users (
            id,
            organization_id,
            name,
            email,
            avatar_url,
            role,
            avatar_initials,
            focus,
            created_at,
            updated_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
        `,
        [
          input.userId,
          input.organizationId,
          input.displayName,
          input.email ?? null,
          input.avatarUrl ?? null,
          'owner',
          initialsForName(input.displayName),
          input.focus,
          now,
        ],
      )
      await tx.query(
        `
          INSERT INTO auth_accounts (
            id,
            user_id,
            provider,
            provider_account_id,
            username,
            email,
            created_at,
            updated_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
        `,
        [
          input.accountId,
          input.userId,
          input.provider,
          input.providerAccountId,
          input.username ?? null,
          input.email ?? null,
          now,
        ],
      )

      await tx.query('INSERT INTO organization_memberships (auth_account_id, organization_id, user_id) VALUES ($1, $2, $3)', [input.accountId, input.organizationId, input.userId])

      return {
        status: 'created',
        identity: {
          user: {
            id: input.userId,
            organizationId: input.organizationId,
            name: input.displayName,
            role: 'owner',
            ...(input.email ? { email: input.email } : {}),
            ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
            avatarInitials: initialsForName(input.displayName),
            focus: input.focus,
            createdAt: now,
            updatedAt: now,
          },
          authAccount: {
            id: input.accountId,
            userId: input.userId,
            provider: input.provider,
            providerAccountId: input.providerAccountId,
            ...(input.username ? { username: input.username } : {}),
            ...(input.email ? { email: input.email } : {}),
            createdAt: now,
            updatedAt: now,
          },
          projectMemberships: [],
        },
      }
    })
  }

  function createFirstGitHubOwner(
    input: GitHubIdentityProfile,
  ): Promise<GitHubIdentityBootstrapResult> {
    const idSegment = safeIdSegment(input.providerAccountId)
    const displayName = input.name.trim() || input.username?.trim() || 'GitHub User'
    const uniqueOrganization = randomUUID()
    return resolveOrCreateFirstOwner({
      accountId: `acct-github-${idSegment}`,
      displayName,
      focus: 'Team pilot owner',
      organizationId: options.multiOrganizationEnabled ? `org-${uniqueOrganization}` : 'org-default',
      organizationName: options.multiOrganizationEnabled ? `${displayName}'s Team` : 'Default Team',
      organizationSlug: options.multiOrganizationEnabled ? `team-${uniqueOrganization}` : 'default',
      provider: 'github',
      providerAccountId: input.providerAccountId,
      userId: options.multiOrganizationEnabled ? `u-${randomUUID()}` : `u-github-${idSegment}`,
      ...(input.avatarUrl ? { avatarUrl: input.avatarUrl } : {}),
      ...(input.email ? { email: input.email } : {}),
      ...(input.username ? { username: input.username } : {}),
    })
  }

  function createFirstLocalDevelopmentOwner(): Promise<IdentityBootstrapResult> {
    return resolveOrCreateFirstOwner({
      accountId: 'acct-local-owner',
      displayName: 'Local Developer',
      focus: 'Local development owner',
      organizationId: 'org-local',
      organizationName: 'Local Team',
      organizationSlug: 'local',
      provider: 'local-development',
      providerAccountId: 'local-owner',
      userId: 'u-local-owner',
      username: 'local-owner',
    })
  }

  async function loadRunsBundle(db: TeamDbTransactionClient, context: TeamRepositoryReadContext): Promise<RunsBundle> {
    const [runRows, nodeRows, edgeRows, artifactRows, eventRows] = await Promise.all([
      db.query<WorkflowRunRow>(
        'SELECT * FROM workflow_runs WHERE organization_id = $1 ORDER BY updated_at DESC',
        [context.organizationId],
      ),
      db.query<WorkflowNodeRow>(
        `
          SELECT workflow_nodes.*
          FROM workflow_nodes
          JOIN workflow_runs ON workflow_runs.id = workflow_nodes.run_id
          WHERE workflow_runs.organization_id = $1
          ORDER BY workflow_nodes.run_id, workflow_nodes.position ASC
        `,
        [context.organizationId],
      ),
      db.query<WorkflowEdgeRow>(
        `
          SELECT workflow_edges.*
          FROM workflow_edges
          JOIN workflow_runs ON workflow_runs.id = workflow_edges.run_id
          WHERE workflow_runs.organization_id = $1
          ORDER BY workflow_edges.run_id, workflow_edges.created_at ASC
        `,
        [context.organizationId],
      ),
      db.query<ArtifactRow>(
        `
          SELECT artifacts.*
          FROM artifacts
          JOIN workflow_runs ON workflow_runs.id = artifacts.run_id
          WHERE workflow_runs.organization_id = $1
          ORDER BY artifacts.updated_at DESC
        `,
        [context.organizationId],
      ),
      db.query<AgentEventRow>(
        `
          SELECT agent_events.*
          FROM agent_events
          JOIN workflow_runs ON workflow_runs.id = agent_events.run_id
          WHERE workflow_runs.organization_id = $1
          ORDER BY agent_events.run_id, agent_events.sequence ASC
        `,
        [context.organizationId],
      ),
    ])

    const artifacts = artifactRows.map(mapArtifact)
    const events = eventRows.map(mapEvent)
    const artifactsByNode = groupBy(artifacts, (artifact) => artifact.nodeId)
    const nodesByRun = groupBy(nodeRows, (node) => node.run_id)
    const edgesByRun = groupBy(edgeRows, (edge) => edge.run_id ?? '')

    const runs = runRows.map((runRow) => {
      const runNodes = (nodesByRun.get(runRow.id) ?? []).map((nodeRow) =>
        mapNode(
          nodeRow,
          (artifactsByNode.get(nodeRow.id) ?? []).map((artifact) => artifact.id),
        ),
      )
      const runEdges = (edgesByRun.get(runRow.id) ?? []).map(mapEdge)

      return mapRun(runRow, runNodes, runEdges)
    })

    return { runs, artifacts, events }
  }

  async function resolveDesktopTokenSessionFromToken(
    token: string,
    queryClient: Pick<TeamDbClient, 'query'> = db,
  ): Promise<ResolvedDesktopTokenSession | null> {
    const parsed = parseCopyOnceSecret(token)
    if (!parsed) {
      return null
    }

    const [tokenRow] = await queryClient.query<DesktopTokenSessionRow>(
      `
        SELECT
          desktop_tokens.id AS token_id,
          desktop_tokens.organization_id,
          desktop_tokens.project_id,
          desktop_tokens.user_id,
          desktop_tokens.issued_role,
          desktop_tokens.token_hash,
          desktop_tokens.expires_at,
          desktop_tokens.revoked_at,
          users.name AS user_name,
          projects.name AS project_name,
          auth_accounts.id AS auth_account_id
        FROM desktop_tokens
        JOIN users
          ON users.id = desktop_tokens.user_id
         AND users.organization_id = desktop_tokens.organization_id
        JOIN projects
          ON projects.id = desktop_tokens.project_id
         AND projects.organization_id = desktop_tokens.organization_id
        JOIN organization_memberships ON organization_memberships.user_id = users.id
          AND organization_memberships.organization_id = users.organization_id AND organization_memberships.status = 'active'
        JOIN auth_accounts ON auth_accounts.id = organization_memberships.auth_account_id
        JOIN organizations ON organizations.id = users.organization_id AND organizations.status = 'active'
        WHERE desktop_tokens.id = $1
        LIMIT 1
      `,
      [parsed.id],
    )

    if (
      !tokenRow ||
      tokenRow.revoked_at ||
      Date.parse(timestamp(tokenRow.expires_at)) <= Date.now() ||
      tokenRow.token_hash !== hashSecret(parsed.secret)
    ) {
      return null
    }

    const membershipRows = await queryClient.query<ProjectMembershipRow>(
      `
        SELECT project_members.project_id, project_members.user_id, project_members.role
        FROM project_members
        JOIN projects ON projects.id = project_members.project_id
        WHERE project_members.user_id = $1
          AND project_members.project_id = $2
          AND projects.organization_id = $3
        ORDER BY project_members.project_id ASC
      `,
      [tokenRow.user_id, tokenRow.project_id, tokenRow.organization_id],
    )
    const projectMembership = membershipRows[0]
    if (!projectMembership) {
      return null
    }
    const issuedRole = tokenRow.issued_role ?? 'lead'
    const effectiveRole = capDesktopRole(issuedRole, projectMembership.role)

    await queryClient.query(
      `
        UPDATE desktop_tokens
        SET last_used_at = $2
        WHERE id = $1
      `,
      [tokenRow.token_id, new Date().toISOString()],
    )

    return {
      tokenRecordId: tokenRow.token_id,
      issuedRole,
      ...(tokenRow.expires_at ? { expiresAt: timestamp(tokenRow.expires_at) } : {}),
      ...(tokenRow.user_name ? { userName: tokenRow.user_name } : {}),
      ...(tokenRow.project_name ? { projectName: tokenRow.project_name } : {}),
      session: {
        source: 'authenticated',
        organizationId: tokenRow.organization_id,
        userId: tokenRow.user_id,
        role: effectiveRole,
        authAccountId: tokenRow.auth_account_id,
        projectMemberships: [
          {
            ...mapProjectMembership(projectMembership),
            role: effectiveRole,
          },
        ],
      },
    }
  }

  return {
    ...postgresCollaboration(inTenant),
    organizations: createOrganizationRepository(db),
    security: createTenantSecurityRepository(db, (principal) =>
      principal.session.source === 'authenticated'
        ? loadBrowserSession(principal.session.authAccountId, principal.session.organizationId)
        : Promise.resolve(null),
    ),
    async importHistoricalModelCall(input, context) {
      const db = scoped(context.organizationId)
      return withTeamDbTransaction(db, async (tx) => {
        await tx.query('SELECT organization_id FROM org_quotas WHERE organization_id=$1 FOR UPDATE', [
          context.organizationId,
        ])
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `model-budget:${context.organizationId}:${input.quote.projectId}`,
        ])
        const existing = (
          await tx.query<{ organization_id: string; json: ModelCallAttempt }>(
            'SELECT organization_id,json FROM model_call_attempts WHERE id=$1',
            [input.quote.id],
          )
        )[0]
        if (existing) {
          if (existing.organization_id !== context.organizationId || existing.json.projectId !== input.quote.projectId)
            throw new Error('Model call accounting scope mismatch')
          return settleModelCallWithRecovery({
            settlement: input.settlement,
            context,
            previous: existing.json,
            events: (
              await tx.query<{ json: ModelCostEvent }>(
                'SELECT json FROM model_cost_events WHERE organization_id=$1 AND project_id=$2 ORDER BY sequence',
                [context.organizationId, input.quote.projectId],
              )
            ).map((row) => row.json),
            write: async (value) => {
              await tx.query('UPDATE model_call_attempts SET json=$1::jsonb WHERE id=$2 AND organization_id=$3', [
                JSON.stringify(value),
                value.id,
                context.organizationId,
              ])
            },
            append: (event) => appendModelCostEvent(tx, context.organizationId, event),
          })
        }
        if (
          !(
            await tx.query('SELECT id FROM projects WHERE id=$1 AND organization_id=$2', [
              input.quote.projectId,
              context.organizationId,
            ])
          ).length
        )
          throw new Error('Project scope mismatch')
        const row = {
          ...input.quote,
          userId: context.userId,
          state: 'reserved' as const,
          projectedCostUsd: null,
          costUsd: null,
        }
        await finishModelCall(
          input.settlement,
          context,
          async () => row,
          async (value) => {
            await tx.query(
              'INSERT INTO model_call_attempts (id,organization_id,project_id,user_id,json,created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
              [
                value.id,
                context.organizationId,
                value.projectId,
                context.userId,
                JSON.stringify(value),
                value.createdAt,
              ],
            )
          },
        )
        return { status: 'settled', id: row.id, projectId: row.projectId }
      })
    },
    async prepareModelBudgetContinuation(input, context) {
      const db = scoped(context.organizationId)
      return withTeamDbTransaction(db, async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `model-budget:${context.organizationId}:${input.projectId}`,
        ])
        const scopedDb: TeamDbRepositoryClient = {
          ...tx,
          async close() {},
          async checkout() {
            throw new Error('Nested budget transaction')
          },
        }
        return prepareModelBudgetContinuation(
          buildPostgresTeamRepository(scopedDb, options, context.organizationId),
          input,
          context,
          async (id) =>
            (
              await tx.query<{ json: ModelBudgetContinuation }>(
                'SELECT json FROM model_budget_continuations WHERE id=$1 AND organization_id=$2',
                [id, context.organizationId],
              )
            )[0]?.json ?? null,
          async (card) => {
            await tx.query(
              'INSERT INTO model_budget_continuations (id,organization_id,project_id,user_id,json,created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT (id) DO UPDATE SET json=EXCLUDED.json WHERE model_budget_continuations.organization_id=EXCLUDED.organization_id',
              [card.id, context.organizationId, card.projectId, context.userId, JSON.stringify(card), card.createdAt],
            )
          },
        )
      })
    },
    async confirmModelBudgetContinuation(input, context) {
      const db = scoped(context.organizationId)
      return withTeamDbTransaction(db, async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `model-budget:${context.organizationId}:${input.projectId}`,
        ])
        const scopedDb: TeamDbRepositoryClient = {
          ...tx,
          async close() {},
          async checkout() {
            throw new Error('Nested budget transaction')
          },
        }
        return confirmModelBudgetContinuation(
          buildPostgresTeamRepository(scopedDb, options, context.organizationId),
          input,
          context,
          async (id) =>
            (
              await tx.query<{ json: ModelBudgetContinuation }>(
                'SELECT json FROM model_budget_continuations WHERE id=$1 AND organization_id=$2',
                [id, context.organizationId],
              )
            )[0]?.json ?? null,
          async (card) => {
            await tx.query(
              'INSERT INTO model_budget_continuations (id,organization_id,project_id,user_id,json,created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6) ON CONFLICT (id) DO UPDATE SET json=EXCLUDED.json WHERE model_budget_continuations.organization_id=EXCLUDED.organization_id',
              [card.id, context.organizationId, card.projectId, context.userId, JSON.stringify(card), card.createdAt],
            )
          },
        )
      })
    },
    async reserveModelCall(input, context, lease) {
      return withTenantTransaction(pool, context.organizationId, async (tx) => {
        const quota = await lockReservationBudget(tx, context.organizationId, input)
        if (lease) await lockWorkerCharge(tx, lease, context, input.projectId, true)
        const binding = lease ? await chooseRoute(tx, context.organizationId, lease, input) : null
        if (binding === 'open')
          return {
            accepted: false,
            gatewayBlock: 'circuit_open' as const,
            decision: {
              status: 'unavailable' as const,
              blocksRun: true,
              currentSpendUsd: 0,
              projectedCostUsd: 0,
              reason: '模型通道暂不可用，尚未预留费用。',
            },
          }
        const quote = binding ? routedQuote(input, binding.route) : input
        const scopedDb: TeamDbRepositoryClient = {
          ...tx,
          async close() {},
          async checkout() {
            throw new Error('Nested budget transaction')
          },
        }
        const repo = buildPostgresTeamRepository(scopedDb, options, context.organizationId)
        const decision = await admitModelCall(
          { ...repo, security: { ...repo.security, recordSecurityEvent: (event) => insertSecurityEvent(tx, event) } },
          quote,
          context,
          async () =>
            (
              await tx.query<{ json: ModelCallAttempt }>('SELECT json FROM model_call_attempts WHERE id=$1', [input.id])
            )[0]?.json ?? null,
          async (value) => {
            await tx.query(
              'INSERT INTO model_call_attempts (id,organization_id,project_id,user_id,json,created_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6)',
              [
                value.id,
                context.organizationId,
                value.projectId,
                context.userId,
                JSON.stringify(value),
                value.createdAt,
              ],
            )
          },
          (
            await tx.query<{ json: ModelCallAttempt }>(
              'SELECT json FROM model_call_attempts WHERE organization_id=$1',
              [context.organizationId],
            )
          ).map((row) => row.json),
          (
            await tx.query<{ json: ModelBudgetContinuation }>(
              'SELECT json FROM model_budget_continuations WHERE organization_id=$1 AND project_id=$2',
              [context.organizationId, input.projectId],
            )
          ).map((row) => row.json),
          quota,
        )
        if (lease && decision.accepted) await reserveDispatch(tx, lease, context.organizationId, quote, binding)
        return binding && decision.accepted ? { ...decision, route: binding.route } : decision
      }).catch((error) => {
        if (!(error instanceof OrgQuotaUnavailable)) throw error
        return blockOrgQuota(this.security, context, input.projectId, { reason: 'quota_unavailable', warning: false })
      })
    },
    async settleModelCall(input, context, lease) {
      const db = scoped(context.organizationId)
      return withTeamDbTransaction(db, async (tx) => {
        await tx.query('SELECT organization_id FROM org_quotas WHERE organization_id=$1 FOR UPDATE', [
          context.organizationId,
        ])
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `model-budget:${context.organizationId}:${input.projectId}`,
        ])
        if (lease) await lockWorkerCharge(tx, lease, context, input.projectId, false)
        const result = await settleModelCallWithRecovery({
          settlement: input,
          context,
          previous:
            (
              await tx.query<{ json: ModelCallAttempt }>(
                'SELECT json FROM model_call_attempts WHERE id=$1 AND organization_id=$2 FOR UPDATE',
                [input.id, context.organizationId],
              )
            )[0]?.json ?? null,
          events: (
            await tx.query<{ json: ModelCostEvent }>(
              'SELECT json FROM model_cost_events WHERE organization_id=$1 AND project_id=$2 ORDER BY sequence',
              [context.organizationId, input.projectId],
            )
          ).map((row) => row.json),
          write: async (value) => {
            await tx.query('UPDATE model_call_attempts SET json=$1::jsonb WHERE id=$2 AND organization_id=$3', [
              JSON.stringify(value),
              value.id,
              context.organizationId,
            ])
          },
          append: (event) => appendModelCostEvent(tx, context.organizationId, event),
        })
        if (lease && result.status !== 'conflict_recorded')
          await settleDispatch(tx, lease, context.organizationId, input)
        return result
      })
    },
    async reconcileModelCost(input, context) {
      const db = scoped(context.organizationId)
      return withTeamDbTransaction(db, async (tx) => {
        await tx.query('SELECT organization_id FROM org_quotas WHERE organization_id=$1 FOR UPDATE', [
          context.organizationId,
        ])
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `model-budget:${context.organizationId}:${input.projectId}`,
        ])
        const scopedDb: TeamDbRepositoryClient = {
          ...tx,
          async close() {},
          async checkout() {
            throw new Error('Nested budget transaction')
          },
        }
        const repo = buildPostgresTeamRepository(scopedDb, options, context.organizationId)
        const overview = await repo.getTeamOverview(context)
        const record = overview.modelCostRecovery
          ?.find((row) => row.projectId === input.projectId)
          ?.records.find((row) => row.sourceKind === input.sourceKind && row.sourceId === input.sourceId)
        const events = (
          await tx.query<{ json: ModelCostEvent }>(
            'SELECT json FROM model_cost_events WHERE organization_id=$1 AND project_id=$2 ORDER BY sequence',
            [context.organizationId, input.projectId],
          )
        ).map((row) => row.json)
        const attempt = (
          await tx.query<{ json: ModelCallAttempt }>(
            'SELECT json FROM model_call_attempts WHERE id=$1 AND organization_id=$2 AND project_id=$3',
            [input.sourceId, context.organizationId, input.projectId],
          )
        )[0]?.json
        const event = reconcileModelCostRecord({
          command: input,
          session: context,
          record,
          events,
          ...(attempt ? { attempt } : {}),
        })
        if (!events.some((row) => row.id === event.id)) await appendModelCostEvent(tx, context.organizationId, event)
        return (await repo.getTeamOverview(context))
          .modelCostRecovery!.find((row) => row.projectId === input.projectId)!
          .records.find((row) => row.sourceKind === input.sourceKind && row.sourceId === input.sourceId)!
      })
    },
    async persistModelCallSettlement(input, context, isFinal) {
      const db = scoped(context.organizationId)
      return withTeamDbTransaction(db, async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [
          `model-budget:${context.organizationId}:${input.projectId}`,
        ])
        return queueModelCallSettlement(
          input,
          context,
          async () =>
            (
              await tx.query<{ json: ModelCallAttempt }>(
                'SELECT json FROM model_call_attempts WHERE id=$1 AND organization_id=$2 FOR UPDATE',
                [input.id, context.organizationId],
              )
            )[0]?.json ?? null,
          async (value) => {
            await tx.query('UPDATE model_call_attempts SET json=$1::jsonb WHERE id=$2 AND organization_id=$3', [
              JSON.stringify(value),
              value.id,
              context.organizationId,
            ])
          },
          isFinal,
        )
      })
    },
    async listPendingModelCallSettlements(projectId, context) {
      const db = scoped(context.organizationId)
      const rows = await db.query<{ json: ModelCallAttempt }>(
        "SELECT json FROM model_call_attempts WHERE organization_id=$1 AND project_id=$2 AND user_id=$3 AND json->>'state'='reserved' AND json ? 'pendingSettlement'",
        [context.organizationId, projectId, context.userId],
      )
      return rows.flatMap((row) =>
        isFinalModelCallSettlement(row.json.pendingSettlement, row.json.pendingSettlementFinal)
          ? [row.json.pendingSettlement]
          : [],
      )
    },
    ...workRequestRepository,
    listGateCommands(projectId, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        gateCommandRepository.listGateCommands(projectId, principal),
      )
    },
    createGateCommand(input, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        gateCommandRepository.createGateCommand(input, principal),
      )
    },
    listGateCommandInbox(projectId, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        gateCommandRepository.listGateCommandInbox(projectId, principal),
      )
    },
    createGateCommandReceipt(commandId, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        gateCommandRepository.createGateCommandReceipt(commandId, principal),
      )
    },
    acknowledgeGateCommand(receiptId, input, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        gateCommandRepository.acknowledgeGateCommand(receiptId, input, principal),
      )
    },
    getGitHubRepositoryBinding(projectId, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.getGitHubRepositoryBinding(projectId, principal),
      )
    },
    upsertGitHubRepositoryBinding(input, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.upsertGitHubRepositoryBinding(input, principal),
      )
    },
    revokeGitHubRepositoryBinding(input, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.revokeGitHubRepositoryBinding(input, principal),
      )
    },
    createOrReviseGitHubDeliveryRequest(input, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.createOrReviseGitHubDeliveryRequest(input, principal),
      )
    },
    listGitHubDeliveryInbox(projectId, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.listGitHubDeliveryInbox(projectId, principal),
      )
    },
    getGitHubDeliveryRecoverySnapshot(projectId, requestId, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.getGitHubDeliveryRecoverySnapshot(projectId, requestId, principal),
      )
    },
    authorizeGitHubDeliveryRecoveryLookup(input, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.authorizeGitHubDeliveryRecoveryLookup(input, principal),
      )
    },
    listGitHubDeliveryRequests(projectId, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.listGitHubDeliveryRequests(projectId, principal),
      )
    },
    decideGitHubDeliveryRequest(input, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.decideGitHubDeliveryRequest(input, principal),
      )
    },
    reserveGitHubCredentialGrant(input, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.reserveGitHubCredentialGrant(input, principal),
      )
    },
    finalizeGitHubCredentialGrant(input, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.finalizeGitHubCredentialGrant(input, principal),
      )
    },
    confirmGitHubCredentialClearance(input, authority) {
      return deliveryTenant.run(input.organizationId, () =>
        githubDeliveryRepository.confirmGitHubCredentialClearance(input, authority),
      )
    },
    confirmGitHubCredentialProviderExpiry(input, authority) {
      return deliveryTenant.run(input.organizationId, () =>
        githubDeliveryRepository.confirmGitHubCredentialProviderExpiry(input, authority),
      )
    },
    recordGitHubBranchPublicationReport(input, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.recordGitHubBranchPublicationReport(input, principal),
      )
    },
    finalizeGitHubBranchPublication(input, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.finalizeGitHubBranchPublication(input, principal),
      )
    },
    adoptGitHubVerifiedBranchPublication(input, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.adoptGitHubVerifiedBranchPublication(input, principal),
      )
    },
    reserveGitHubDraftPullRequest(input, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.reserveGitHubDraftPullRequest(input, principal),
      )
    },
    finalizeGitHubDraftPullRequest(input, principal) {
      return deliveryTenant.run(principal.session.organizationId, () =>
        githubDeliveryRepository.finalizeGitHubDraftPullRequest(input, principal),
      )
    },

    async authorizeGitHubRepository(input, principal) {
      const organizationId = principal.session.organizationId
      const db = scoped(organizationId)
      const projects = await db.query<{ id: string }>(
        `SELECT projects.id FROM projects JOIN organizations ON organizations.id = projects.organization_id
        WHERE projects.id = $1 AND projects.organization_id = $2 AND organizations.status = 'active'`,
        [input.projectId, organizationId],
      )
      if (!projects.length) return false
      const assignments = options.githubRepositoryAssignments ?? []
      // Turning onboarding off cannot restore the old global App authority after
      // independent organizations have been created (including archived ones).
      if (!options.multiOrganizationEnabled && assignments.length === 0) {
        const others = await db.query('SELECT 1 FROM tenant_registry_count WHERE total > 1 AND $1::text IS NOT NULL', [
          organizationId,
        ])
        if (!others.length) return true
      }
      return assignments.some(
        (a) =>
          a.organizationId === organizationId &&
          a.installationId === input.installationId &&
          a.repositoryId === input.repositoryId,
      )
    },
    async getAuthenticatedIdentity(input) {
      return withTeamDbTransaction(pool, async (tx) => {
        const [account] = await tx.query<{ user_id: string }>(
          'SELECT user_id FROM auth_accounts WHERE provider=$1 AND provider_account_id=$2',
          [input.provider, input.providerAccountId],
        )
        const [home] = account ? await lookupTenantRoutes(tx, 'user', account.user_id) : []
        if (!home) return null
        await setTenantContext(tx, home.organization_id)
        return loadAuthenticatedIdentity(input, tx)
      })
    },

    async getAuthenticatedIdentityByAuthAccountId(authAccountId, organizationId) {
      return scopedIdentity(authAccountId, organizationId)
    },

    async resolveBrowserSession(authAccountId, organizationId) {
      return loadBrowserSession(authAccountId, organizationId)
    },

    async resolveOrBootstrapGitHubIdentity(input) {
      return createFirstGitHubOwner(input)
    },

    async resolveOrBootstrapLocalDevelopmentIdentity() {
      return createFirstLocalDevelopmentOwner()
    },

    createProject: transactional(async (db, input, context) => {
      const slug = safeIdSegment(input.slug)
      const now = new Date().toISOString()
      // Closing onboarding must not restore globally colliding p-{slug} IDs
      // after a deployment has already admitted multiple organizations.
      const otherOrganizations = options.multiOrganizationEnabled
        ? []
        : await db.query<{ id: string }>(
            'SELECT 1 FROM tenant_registry_count WHERE total > 1 AND $1::text IS NOT NULL',
            [context.organizationId],
          )
      const project: Project = {
        id: options.multiOrganizationEnabled || otherOrganizations.length ? `p-${randomUUID()}` : `p-${slug}`,
        name: input.name,
        slug,
        description: input.description,
        repository: input.repository,
        defaultBranch: input.defaultBranch ?? 'main',
        health: 'on_track',
        knowledgeBasePath: input.knowledgeBasePath ?? `docs/${slug}/`,
        testCommand: input.testCommand ?? '',
      }

      await db.query(
        `
          INSERT INTO projects (
            id,
            organization_id,
            name,
            slug,
            description,
            repository,
            default_branch,
            health,
            knowledge_base_path,
            test_command,
            created_at,
            updated_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
        `,
        [
          project.id,
          context.organizationId,
          project.name,
          project.slug,
          project.description,
          project.repository,
          project.defaultBranch,
          project.health,
          project.knowledgeBasePath,
          project.testCommand,
          now,
        ],
      )
      await db.query(
        `
          INSERT INTO project_members (project_id, user_id, role)
          VALUES ($1, $2, $3)
        `,
        [project.id, context.userId, 'owner'],
      )

      return project
    }),

    async createDesktopPairingCode(input, context): Promise<DesktopPairingCode> {
      const db = scoped(context.organizationId)
      const id = `desktop-pairing-${randomUUID()}`
      const secret = randomSecret()
      const createdAt = new Date().toISOString()
      const expiresAt = new Date(Date.parse(createdAt) + 10 * 60 * 1000).toISOString()

      const [acceptedPairingCode] = await db.query<{ id: string; issued_role: Role }>(
        `
          INSERT INTO desktop_pairing_codes (
            id,
            organization_id,
            project_id,
            created_by_user_id,
            issued_role,
            code_hash,
            expires_at,
            failed_attempts,
            created_at
          )
          SELECT
            $1,
            projects.organization_id,
            projects.id,
            users.id,
            CASE WHEN project_members.role = 'owner' THEN 'lead' ELSE project_members.role END,
            $5,
            $6,
            $7,
            $8
          FROM projects
          JOIN users
            ON users.id = $4
           AND users.organization_id = projects.organization_id
          JOIN project_members
            ON project_members.project_id = projects.id
           AND project_members.user_id = users.id
          WHERE projects.id = $3
            AND projects.organization_id = $2
          RETURNING id, issued_role
        `,
        [id, context.organizationId, input.projectId, context.userId, hashSecret(secret), expiresAt, 0, createdAt],
      )
      if (!acceptedPairingCode) {
        throw new TeamProjectScopeError()
      }

      return {
        id,
        organizationId: context.organizationId,
        projectId: input.projectId,
        createdByUserId: context.userId,
        issuedRole: acceptedPairingCode.issued_role,
        code: `${id}.${secret}`,
        expiresAt,
        createdAt,
        attemptsRemaining: 5,
      }
    },

    async exchangeDesktopPairingCode(input) {
      const parsed = parseCopyOnceSecret(input.code)
      if (!parsed) {
        throw new DesktopPairingExchangeError('pairing_code_invalid')
      }

      const exchange = await withTeamDbTransaction(db, async (tx) => {
        const [destination] = await lookupTenantRoutes(tx, 'pair', parsed.id)
        if (!destination) throw new DesktopPairingExchangeError('pairing_code_invalid')
        await setTenantContext(tx, destination.organization_id)
        const [pairing] = await tx.query<DesktopPairingCodeRow>(
          `
            SELECT *
            FROM desktop_pairing_codes
            WHERE id = $1
            LIMIT 1
            FOR UPDATE
          `,
          [parsed.id],
        )
        if (!pairing) {
          throw new DesktopPairingExchangeError('pairing_code_invalid')
        }

        if (pairing.consumed_at || pairing.revoked_at || pairing.failed_attempts >= 5) {
          throw new DesktopPairingExchangeError('pairing_code_invalid')
        }

        if (pairing.code_hash !== hashSecret(parsed.secret)) {
          await tx.query(
            `
              UPDATE desktop_pairing_codes
              SET failed_attempts = failed_attempts + 1
              WHERE id = $1
            `,
            [pairing.id],
          )
          return { ok: false as const }
        }

        if (Date.parse(timestamp(pairing.expires_at)) <= Date.now()) {
          throw new DesktopPairingExchangeError('pairing_code_expired')
        }

        const tokenId = `desktop-token-${randomUUID()}`
        const tokenSecret = randomSecret(32)
        const token = `${tokenId}.${tokenSecret}`
        const createdAt = new Date().toISOString()
        const expiresAt = new Date(Date.parse(createdAt) + DESKTOP_TOKEN_LIFETIME_MS).toISOString()
        const issuedRole = pairing.issued_role ?? 'lead'
        await tx.query(
          `
            INSERT INTO desktop_tokens (
              id,
              organization_id,
              project_id,
              user_id,
              issued_role,
              token_hash,
              created_at,
              expires_at
            )
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          `,
          [
            tokenId,
            pairing.organization_id,
            pairing.project_id,
            pairing.created_by_user_id,
            issuedRole,
            hashSecret(tokenSecret),
            createdAt,
            expiresAt,
          ],
        )
        const [consumedPairingCode] = await tx.query<{ id: string }>(
          `
            UPDATE desktop_pairing_codes
            SET consumed_at = $2
            WHERE id = $1
              AND consumed_at IS NULL
            RETURNING id
          `,
          [pairing.id, createdAt],
        )
        if (!consumedPairingCode) {
          throw new DesktopPairingExchangeError('pairing_code_invalid')
        }

        const resolvedSession = await resolveDesktopTokenSessionFromToken(token, tx)
        if (!resolvedSession) {
          throw new Error('unable to create desktop session')
        }
        const session = resolvedSession.session

        return {
          ok: true as const,
          result: {
            token,
            tokenId,
            organizationId: session.organizationId,
            projectId: pairing.project_id,
            userId: session.userId,
            role: session.role,
            issuedRole: resolvedSession.issuedRole ?? issuedRole,
            expiresAt: resolvedSession.expiresAt ?? expiresAt,
            ...(resolvedSession.userName ? { userName: resolvedSession.userName } : {}),
            ...(resolvedSession.projectName ? { projectName: resolvedSession.projectName } : {}),
            authAccountId: session.authAccountId,
            projectMemberships: session.projectMemberships,
            createdAt,
          },
        }
      })

      if (!exchange.ok) {
        throw new DesktopPairingExchangeError('pairing_code_invalid')
      }
      return exchange.result
    },

    async resolveDesktopTokenSession(token): Promise<ResolvedDesktopTokenSession | null> {
      const parsed = parseCopyOnceSecret(token)
      if (!parsed) return null
      return withTeamDbTransaction(pool, async (tx) => {
        const [destination] = await lookupTenantRoutes(tx, 'desktop', parsed.id)
        if (!destination) return null
        await setTenantContext(tx, destination.organization_id)
        return resolveDesktopTokenSessionFromToken(token, tx)
      })
    },

    async revokeDesktopPairingCode(input, context) {
      const db = scoped(context.organizationId)
      const revokedAt = new Date().toISOString()
      const [revoked] = await db.query<{ id: string }>(
        `
          UPDATE desktop_pairing_codes
          SET revoked_at = $5
          WHERE id = $1
            AND organization_id = $2
            AND project_id = $3
            AND created_by_user_id = $4
            AND consumed_at IS NULL
            AND revoked_at IS NULL
          RETURNING id
        `,
        [input.pairingCodeId, context.organizationId, input.projectId, context.userId, revokedAt],
      )
      return Boolean(revoked)
    },

    async revokeDesktopToken(input, context) {
      const db = scoped(context.organizationId)
      const revokedAt = new Date().toISOString()
      const [revoked] = await db.query<{ id: string }>(
        `
          UPDATE desktop_tokens
          SET revoked_at = $5
          WHERE id = $1
            AND organization_id = $2
            AND project_id = $3
            AND user_id = $4
            AND revoked_at IS NULL
          RETURNING id
        `,
        [input.tokenId, context.organizationId, input.projectId, context.userId, revokedAt],
      )
      return Boolean(revoked)
    },

    async getRunsBundle(context) {
      return inTenant(context.organizationId, (tx) => loadRunsBundle(tx, context))
    },

    getTeamOverview: transactional(async (db, context): Promise<TeamOverviewPayload> => {
      const [
        projectRows,
        memberRows,
        runsBundle,
        tokenRows,
        evidenceRows,
        agentReviewRows,
        agentTraceRows,
        agentTokenRows,
        providerRows,
        codingSummaryRows,
        agentRuntimeSummaryRows,
        agentMemorySummaryRows,
        agentCoordinationSummaryRows,
        enforcementPolicyRows,
        gateOverrideRows,
        runtimeBudgetPolicyRows,
        runtimeBudgetApprovalRows,
      ] = await Promise.all([
        db.query<ProjectRow>('SELECT * FROM projects WHERE organization_id = $1 ORDER BY name ASC', [
          context.organizationId,
        ]),
        db.query<UserRow>('SELECT * FROM users WHERE organization_id = $1 ORDER BY name ASC', [context.organizationId]),
        loadRunsBundle(db, context),
        db.query<TokenUsageRow>(
          `
            SELECT token_usage.*
            FROM token_usage
            JOIN projects ON projects.id = token_usage.project_id
            WHERE projects.organization_id = $1
            ORDER BY token_usage.timestamp DESC
          `,
          [context.organizationId],
        ),
        db.query<TestEvidenceSummaryRow>(
          `
            SELECT test_evidence_summaries.*
            FROM test_evidence_summaries
            JOIN workflow_runs ON workflow_runs.id = test_evidence_summaries.run_id
            WHERE workflow_runs.organization_id = $1
            ORDER BY test_evidence_summaries.created_at DESC
          `,
          [context.organizationId],
        ),
        db.query<AgentReviewRow>('SELECT * FROM agent_reviews WHERE organization_id = $1 ORDER BY created_at DESC', [
          context.organizationId,
        ]),
        db.query<AgentTraceRow>('SELECT * FROM agent_traces WHERE organization_id = $1 ORDER BY created_at DESC', [
          context.organizationId,
        ]),
        db.query<AgentTokenUsageRow>(
          'SELECT * FROM agent_token_usage WHERE organization_id = $1 ORDER BY timestamp DESC',
          [context.organizationId],
        ),
        db.query<AgentProviderCredentialRow>(
          `
            SELECT *
            FROM agent_provider_credentials
            WHERE organization_id = $1
            ORDER BY updated_at DESC
          `,
          [context.organizationId],
        ),
        db.query<CodingAgentSummaryRow>(
          `
            SELECT *
            FROM coding_agent_summaries
            WHERE organization_id = $1
            ORDER BY started_at DESC
          `,
          [context.organizationId],
        ),
        db.query<AgentRuntimeSummaryRow>(
          `
            SELECT *
            FROM agent_runtime_summaries
            WHERE organization_id = $1
            ORDER BY runtime_updated_at DESC, runtime_id ASC
          `,
          [context.organizationId],
        ),
        db.query<AgentMemorySummaryRow>(
          `
            SELECT *
            FROM agent_memory_summaries
            WHERE organization_id = $1
            ORDER BY memory_updated_at DESC, memory_id ASC
          `,
          [context.organizationId],
        ),
        db.query<AgentCoordinationSummaryRow>(
          `
            SELECT *
            FROM agent_coordination_summaries
            WHERE organization_id = $1
            ORDER BY coordination_updated_at DESC, coordination_id ASC
          `,
          [context.organizationId],
        ),
        db.query<EnforcementPolicyRow>(
          `
            SELECT *
            FROM enforcement_policies
            WHERE organization_id = $1
            ORDER BY project_id NULLS FIRST, updated_at DESC
          `,
          [context.organizationId],
        ),
        db.query<GateOverrideDecisionRow>(
          `
            SELECT *
            FROM gate_override_decisions
            WHERE organization_id = $1
            ORDER BY created_at DESC
          `,
          [context.organizationId],
        ),
        db.query<RuntimeBudgetPolicyRow>(
          `
            SELECT *
            FROM runtime_budget_policies
            WHERE organization_id = $1
            ORDER BY updated_at DESC
          `,
          [context.organizationId],
        ),
        db.query<RuntimeBudgetApprovalRow>(
          `
            SELECT *
            FROM runtime_budget_approvals
            WHERE organization_id = $1
            ORDER BY created_at DESC
          `,
          [context.organizationId],
        ),
      ])
      const tokenUsage = tokenRows.map(mapTokenUsage)
      const organizationPolicy = mapOrganizationPolicy(
        enforcementPolicyRows.find((row) => row.project_id === null),
        context.organizationId,
      )
      const projectOverrides = enforcementPolicyRows
        .filter((row) => row.project_id !== null)
        .map(mapProjectOverride)
        .filter((override): override is ProjectEnforcementPolicyOverride => Boolean(override))

      const testEvidenceSummaries = evidenceRows.map(mapTestEvidenceSummary)
      const agentReviews = agentReviewRows.map(mapAgentReview)
      const codingAgentSummaries = codingSummaryRows.map(mapCodingAgentSummary)
      const agentRuntimeSummaries = agentRuntimeSummaryRows.map(mapAgentRuntimeSummary)
      const agentMemorySummaries = agentMemorySummaryRows.map(mapAgentMemorySummary)
      const agentCoordinationSummaries = agentCoordinationSummaryRows.map(mapAgentCoordinationSummary)
      const codingTokenUsage = codingAgentSummaries
        .map((summary) => summary.costSummary)
        .filter((summary): summary is NonNullable<RemoteCodingAgentSummary['costSummary']> => Boolean(summary))
        .map(runtimeCostSummaryToTokenUsage)
        .filter((usage): usage is TokenUsage => usage !== null)
      const stageUsageRows = await db.query<{ stage_agent_usage: Record<string, AgentTokenUsage> }>(
        'SELECT stage_agent_usage FROM workflow_runs WHERE organization_id = $1',
        [context.organizationId],
      )
      const stageUsage = stageUsageRows.flatMap((row) => Object.values(row.stage_agent_usage ?? {}))
      const modelCalls = await db.query<{ json: ModelCallAttempt }>(
        'SELECT json FROM model_call_attempts WHERE organization_id=$1',
        [context.organizationId],
      )
      const allTokenUsage = [
        ...new Map([...tokenUsage, ...codingTokenUsage, ...stageUsage].map((usage) => [usage.id, usage])).values(),
      ]
      const codingCostSummaries = codingAgentSummaries
        .map((summary) => summary.costSummary)
        .filter((summary): summary is NonNullable<RemoteCodingAgentSummary['costSummary']> => Boolean(summary))
      const gateOverrides = gateOverrideRows.map(mapGateOverride)
      const runtimeBudgetPolicies = runtimeBudgetPolicyRows.map(mapRuntimeBudgetPolicy)
      const runtimeBudgetApprovals = runtimeBudgetApprovalRows.map(mapRuntimeBudgetApproval)

      const accountingRows = modelBudgetUsageWithRuntime(allTokenUsage, codingCostSummaries)
      const attempts = modelCalls.map((row) => row.json)
      const costEvents = (
        await db.query<{ json: ModelCostEvent }>(
          'SELECT json FROM model_cost_events WHERE organization_id=$1 ORDER BY sequence',
          [context.organizationId],
        )
      ).map((row) => row.json)
      const actualUsage = modelCallActualUsage(accountingRows, attempts, costEvents)
      return {
        budgetProjectCost: modelCallBudgetRollup(accountingRows, attempts, new Date().toISOString(), costEvents),
        modelCostRecovery: projectRows.map((project) =>
          modelCostRecoveryOverview(accountingRows, attempts, costEvents, project.id, new Date().toISOString()),
        ),
        projects: projectRows.map(mapProject),
        members: memberRows.map(mapMember),
        runs: runsBundle.runs,
        projectCost: rollupTokenUsage(actualUsage, 'projectId'),
        memberCost: rollupTokenUsage(actualUsage, 'userId'),
        totalCost: formatCostRollup(rollupTokenUsage(actualUsage, 'projectId')),
        testEvidenceSummaries,
        agentReviews,
        agentTraces: agentTraceRows.map(mapAgentTrace),
        agentTokenUsage: agentTokenRows.map(mapAgentTokenUsage),
        codingAgentSummaries,
        agentRuntimeSummaries,
        agentMemorySummaries,
        agentCoordinationSummaries,
        policyAwareDeliverySummaries: buildPolicyAwareDeliverySummaries({
          projectIds: projectRows.map((project) => project.id),
          testEvidenceSummaries,
          agentReviews,
          codingAgentSummaries,
          gateOverrides,
          updatedAt: new Date().toISOString(),
        }),
        enforcementPolicies: {
          organizationPolicySource: enforcementPolicyRows.some((row) => row.project_id === null)
            ? 'persisted'
            : 'default',
          organizationPolicy,
          projectOverrides,
          effectivePolicies: projectRows.map((project) => ({
            ...resolveEffectivePolicy(
              organizationPolicy,
              projectOverrides.find((override) => override.projectId === project.id) ?? null,
            ),
            projectId: project.id,
          })),
          gateOverrides,
        },
        runtimeBudgetPolicies,
        runtimeBudgetApprovals,
        agentProviders: [
          ...fakeAgentProviderConfigs(options.fakeRuntimeEnabled),
          ...providerRows.map(mapProviderConfig),
        ],
      }
    }),

    async getSkills(context) {
      const db = scoped(context.organizationId)
      const rows = await db.query<SkillRow>('SELECT * FROM skills WHERE organization_id = $1 ORDER BY name ASC', [
        context.organizationId,
      ])
      return rows.map(mapSkill)
    },

    async getMcpServers(context) {
      const db = scoped(context.organizationId)
      const rows = await db.query<McpServerRow>(
        'SELECT * FROM mcp_server_definitions WHERE organization_id = $1 ORDER BY name ASC',
        [context.organizationId],
      )
      return rows.map(mapMcpServer)
    },

    async deleteRun(runId, context: TeamRepositorySyncContext) {
      const db = scoped(context.organizationId)
      const [run] = await db.query<{ id: string; data_origin: string }>(
        `
          SELECT id, data_origin
          FROM workflow_runs
          WHERE id = $1
            AND organization_id = $2
          LIMIT 1
        `,
        [runId, context.organizationId],
      )

      if (!run) {
        return {
          deleted: false,
          deletedAt: new Date().toISOString(),
          message: 'run not found',
        }
      }

      if (run.data_origin === 'seed') {
        return {
          deleted: false,
          deletedAt: new Date().toISOString(),
          message: 'Seed/preview runs cannot be deleted',
        }
      }

      await db.query(
        `
          DELETE FROM workflow_runs
          WHERE id = $1
            AND organization_id = $2
        `,
        [runId, context.organizationId],
      )

      return {
        deleted: true,
        deletedAt: new Date().toISOString(),
        message: 'run deleted',
      }
    },

    async uploadRunSummary(summary, context: TeamRepositorySyncContext) {
      const db = scoped(context.organizationId)
      summary = redactRemoteRunSummaryForSync(summary)
      return withTeamDbTransaction(db, async (tx) => {
        const persistReviewSubject = async () => {
          if (!summary.gateReviewSubject) return
          const [saved] = await tx.query<{ id: string }>(
            `
            /* run_summary:review-subject */
            UPDATE workflow_runs SET gate_review_subject = $5::jsonb
            WHERE id = $1 AND organization_id = $2 AND project_id = $3 AND run_version = $4
              AND (gate_review_subject IS NULL OR gate_review_subject = $5::jsonb)
            RETURNING id`,
            [
              summary.runId,
              context.organizationId,
              summary.projectId,
              summary.version,
              JSON.stringify(summary.gateReviewSubject),
            ],
          )
          if (!saved) throw new RemoteRunSummaryConflictError(summary.runId, summary.projectId)
        }
        const persistStageUsage = async () => {
          if (!summary.stageAgentUsage?.length) return
          if (summary.stageAgentUsage.some((row) => row.userId !== context.userId)) {
            throw new RemoteRunSummaryConflictError(summary.runId, summary.projectId)
          }
          const [saved] = await tx.query<{ id: string }>(
            `
            UPDATE workflow_runs SET stage_agent_usage = stage_agent_usage || $4::jsonb
            WHERE id = $1 AND organization_id = $2 AND project_id = $3
              AND NOT EXISTS (
                SELECT 1 FROM jsonb_each($4::jsonb) incoming
                WHERE stage_agent_usage ? incoming.key AND stage_agent_usage -> incoming.key IS DISTINCT FROM incoming.value
              ) RETURNING id`,
            [
              summary.runId,
              context.organizationId,
              summary.projectId,
              JSON.stringify(Object.fromEntries(summary.stageAgentUsage.map((row) => [row.id, row]))),
            ],
          )
          if (!saved) throw new RemoteRunSummaryConflictError(summary.runId, summary.projectId)
        }
        await tx.query(
          `
            /* run_summary:authority-lock */
            SELECT pg_advisory_xact_lock(hashtextextended($1, 0))
          `,
          [
            collaborationRunLockKey({
              organizationId: context.organizationId,
              projectId: summary.projectId,
              runId: summary.runId,
            }),
          ],
        )
        const [currentClaim] = await tx.query<WorkRequestRunClaimRow>(
          `
            /* run_summary:current-work-request-claim */
            SELECT id, status, claimed_by_token_id
            FROM work_requests
            WHERE organization_id = $1
              AND project_id = $2
              AND claimed_run_id = $3
            LIMIT 1
            FOR SHARE
          `,
          [context.organizationId, summary.projectId, summary.runId],
        )
        const [releasedClaim] = await tx.query<ReleasedWorkRequestClaimRow>(
          `
            /* run_summary:released-claim-tombstone */
            SELECT work_request_id, claimed_by_token_id
            FROM released_work_request_claims
            WHERE organization_id = $1
              AND project_id = $2
              AND run_id = $3
            LIMIT 1
            FOR SHARE
          `,
          [context.organizationId, summary.projectId, summary.runId],
        )
        const hasExactCurrentClaim =
          currentClaim !== undefined &&
          (currentClaim.status === 'claim_pending' || currentClaim.status === 'materialized') &&
          currentClaim.claimed_by_token_id !== null &&
          currentClaim.claimed_by_token_id === context.tokenRecordId
        if (
          (currentClaim !== undefined && !hasExactCurrentClaim) ||
          (currentClaim === undefined && releasedClaim !== undefined)
        ) {
          throw new RemoteRunSummaryConflictError(summary.runId, summary.projectId)
        }

        const [acceptedRun] = await tx.query<{ id: string }>(
          `
            INSERT INTO workflow_runs (
              id,
              run_version,
              organization_id,
              project_id,
              creator_id,
              data_origin,
              title,
              request,
              status,
              current_node_id,
              branch_name,
              pull_request_url,
              created_at,
              updated_at
            )
            VALUES ($1, $2, $3, $4, $5, 'remote', $6, $7, $8, $9, $10, NULL, $11, $11)
            ON CONFLICT (id) DO UPDATE
            SET run_version = excluded.run_version,
                gate_review_subject = NULL,
                title = excluded.title,
                status = excluded.status,
                current_node_id = excluded.current_node_id,
                branch_name = excluded.branch_name,
                updated_at = excluded.updated_at
            WHERE workflow_runs.organization_id = excluded.organization_id
              AND workflow_runs.project_id = excluded.project_id
              AND workflow_runs.creator_id = excluded.creator_id
              AND workflow_runs.data_origin = 'remote'
              AND workflow_runs.run_version < excluded.run_version
            RETURNING id
          `,
          [
            summary.runId,
            summary.version,
            context.organizationId,
            summary.projectId,
            context.userId,
            summary.title,
            'Synced from DevFlow Electron.',
            summary.status,
            remoteNodeId(summary.runId, summary.currentNodeId),
            summary.branchName,
            summary.updatedAt,
          ],
        )

        if (!acceptedRun) {
          const [existingProjection] = await tx.query<RemoteRunProjectionRow>(
            `
              SELECT
                workflow_runs.id,
                workflow_runs.run_version,
                workflow_runs.organization_id,
                workflow_runs.project_id,
                workflow_runs.creator_id,
                workflow_runs.data_origin,
                workflow_runs.title,
                workflow_runs.status,
                workflow_runs.current_node_id,
                workflow_runs.branch_name,
                workflow_runs.updated_at,
                current_node.id AS node_id,
                current_node.stage AS node_stage,
                current_node.kind AS node_kind,
                current_node.status AS node_status,
                current_node.required_role AS node_required_role
              FROM workflow_runs
              LEFT JOIN workflow_nodes AS current_node
                ON current_node.run_id = workflow_runs.id
               AND current_node.id = workflow_runs.current_node_id
              WHERE workflow_runs.id = $1
              LIMIT 1
            `,
            [summary.runId],
          )
          if (!existingProjection || !hasSameRemoteRunProjection(existingProjection, summary, context)) {
            throw new RemoteRunSummaryConflictError(summary.runId, summary.projectId)
          }

          await persistReviewSubject()
          await persistStageUsage()
          return {
            accepted: true,
            syncedAt: new Date().toISOString(),
            message: 'run summary written to Postgres repository',
          }
        }

        if (!summary.nodes) {
          // Older desktops send only the current step; earlier active steps are assumed finished.
          await tx.query(
            `
              UPDATE workflow_nodes
              SET status = 'success',
                  updated_at = $3
              WHERE run_id = $1
                AND id <> $2
                AND status IN ('running', 'blocked')
            `,
            [summary.runId, remoteNodeId(summary.runId, summary.currentNode.id), summary.updatedAt],
          )
        }

        // The desktop's ordered step list is authoritative when present.
        for (const node of summary.nodes ?? [summary.currentNode]) {
          const [acceptedNode] = await tx.query<{ id: string }>(
            `
              INSERT INTO workflow_nodes (
                id,
                run_id,
                stage,
                title,
                subtitle,
                kind,
                status,
                owner_id,
                required_role,
                retry_count,
                token_usage_id,
                position,
                created_at,
                updated_at
              )
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, NULL, $10, $11, $11)
              ON CONFLICT (id) DO UPDATE
              SET stage = excluded.stage,
                  title = excluded.title,
                  kind = excluded.kind,
                  status = excluded.status,
                  owner_id = excluded.owner_id,
                  required_role = excluded.required_role,
                  position = excluded.position,
                  updated_at = excluded.updated_at
              WHERE workflow_nodes.run_id = excluded.run_id
              RETURNING id
            `,
            [
              remoteNodeId(summary.runId, node.id),
              summary.runId,
              node.stage,
              remoteStepTitle(node.stage, node.kind),
              REMOTE_STEP_SUBTITLE,
              node.kind,
              node.status,
              context.userId,
              node.requiredRole ?? null,
              remoteNodePosition(node.stage, node.kind),
              summary.updatedAt,
            ],
          )
          if (!acceptedNode) {
            throw new RemoteRunSummaryConflictError(summary.runId, summary.projectId)
          }
        }

        await persistReviewSubject()
        await persistStageUsage()
        return {
          accepted: true,
          syncedAt: new Date().toISOString(),
          message: 'run summary written to Postgres repository',
        }
      })
    },

    uploadTestEvidenceSummary: transactional(async (db, summary, context: TeamRepositorySyncContext) => {
      summary = redactRemoteTestEvidenceSummaryForSync(summary)
      const syncedNodeId = remoteNodeId(summary.runId, summary.nodeId)

      const canonicalRun = await assertCanonicalRunExists(db, {
        runId: summary.runId,
        projectId: summary.projectId,
        organizationId: context.organizationId,
        userId: context.userId,
      })
      const nodeStatus = materializedChildNodeStatus(
        mapEvidenceStatusToNodeStatus(summary.status),
        syncedNodeId,
        canonicalRun.currentNodeId,
      )
      await db.query(
        `
          INSERT INTO workflow_nodes (
            id,
            run_id,
            stage,
            title,
            subtitle,
            kind,
            status,
            owner_id,
            required_role,
            retry_count,
            token_usage_id,
            position,
            created_at,
            updated_at
          )
          VALUES ($1, $2, 'test', 'Test Evidence', $3, 'test', $4, $5, NULL, 0, NULL, 999, $6, $6)
          -- Existing node status belongs to the versioned Run summary.
          ON CONFLICT (id) DO UPDATE
          SET subtitle = excluded.subtitle,
              updated_at = excluded.updated_at
        `,
        [syncedNodeId, summary.runId, summary.command, nodeStatus, context.userId, summary.createdAt],
      )
      const [acceptedSummary] = await db.query<{ id: string }>(
        `
          INSERT INTO test_evidence_summaries (
            id,
            run_id,
            node_id,
            project_id,
            command,
            status,
            exit_code,
            duration_ms,
            summary,
            redacted,
            created_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
          ON CONFLICT (id) DO UPDATE
          SET command = excluded.command,
              status = excluded.status,
              exit_code = excluded.exit_code,
              duration_ms = excluded.duration_ms,
              summary = excluded.summary,
              redacted = excluded.redacted,
              created_at = excluded.created_at
          WHERE test_evidence_summaries.run_id = excluded.run_id
            AND test_evidence_summaries.node_id = excluded.node_id
            AND test_evidence_summaries.project_id = excluded.project_id
            AND EXISTS (
              SELECT 1
              FROM workflow_runs AS scoped_run
              WHERE scoped_run.id = $2
                AND scoped_run.organization_id = $12
            )
          RETURNING id
        `,
        [
          summary.id,
          summary.runId,
          syncedNodeId,
          summary.projectId,
          summary.command,
          summary.status,
          summary.exitCode,
          summary.durationMs,
          summary.summary,
          summary.redacted,
          summary.createdAt,
          context.organizationId,
        ],
      )

      if (!acceptedSummary) {
        throw new RemoteChildSummaryConflictError(summary.id, summary.runId, summary.projectId)
      }

      return {
        accepted: true,
        syncedAt: new Date().toISOString(),
        message: 'test evidence summary written to Postgres repository',
      }
    }),

    uploadAgentReviewSummary: transactional(async (db, summary, context) => {
      summary = redactRemoteAgentReviewSummaryForSync(summary)
      const syncedNodeId = remoteNodeId(summary.runId, summary.nodeId)
      const policyFindings = (summary.policyFindings ?? []).map((finding) => ({
        ...finding,
        nodeId: syncedNodeId,
        evidenceIds: [],
        knowledgeReferenceIds: [],
      }))

      const canonicalRun = await assertCanonicalRunExists(db, {
        runId: summary.runId,
        projectId: summary.projectId,
        organizationId: context.organizationId,
        userId: context.userId,
      })
      const reviewNodeStatus = materializedChildNodeStatus('blocked', syncedNodeId, canonicalRun.currentNodeId)
      await db.query(
        `
          INSERT INTO workflow_nodes (
            id,
            run_id,
            stage,
            title,
            subtitle,
            kind,
            status,
            owner_id,
            required_role,
            retry_count,
            token_usage_id,
            position,
            created_at,
            updated_at
          )
          VALUES ($1, $2, 'design', '门禁审查目标', $3, 'gate', $4, $5, 'lead', 0, NULL, 998, $6, $6)
          -- Review advice must not mutate the canonical Workflow status.
          ON CONFLICT (id) DO UPDATE
          SET subtitle = excluded.subtitle,
              updated_at = excluded.updated_at
        `,
        [syncedNodeId, summary.runId, summary.conclusion, reviewNodeStatus, context.userId, summary.createdAt],
      )
      const [acceptedSummary] = await db.query<{ id: string }>(
        `
          INSERT INTO agent_reviews (
            id,
            organization_id,
            request_id,
            run_id,
            node_id,
            project_id,
            runtime,
            provider_id,
            model,
            conclusion,
            summary,
            risks,
            missing_evidence,
            suggested_tests,
            knowledge_references,
            policy_findings,
            confidence,
            gate_advisory,
            context_manifest,
            created_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, '[]'::jsonb, '[]'::jsonb, $14::jsonb, $15, $16::jsonb, $17::jsonb, $18)
          ON CONFLICT (id) DO UPDATE
          SET conclusion = excluded.conclusion,
              summary = excluded.summary,
              risks = excluded.risks,
              missing_evidence = excluded.missing_evidence,
              policy_findings = excluded.policy_findings,
              confidence = excluded.confidence,
              gate_advisory = excluded.gate_advisory,
              context_manifest = excluded.context_manifest
          WHERE agent_reviews.organization_id = excluded.organization_id
            AND agent_reviews.run_id = excluded.run_id
            AND agent_reviews.node_id = excluded.node_id
            AND agent_reviews.project_id = excluded.project_id
          RETURNING id
        `,
        [
          summary.id,
          context.organizationId,
          `remote-summary-${summary.id}`,
          summary.runId,
          syncedNodeId,
          summary.projectId,
          summary.runtime,
          summary.providerId,
          summary.model,
          summary.conclusion,
          summary.summary,
          JSON.stringify(Array.from({ length: summary.riskCount }, (_, index) => `Remote summary risk ${index + 1}`)),
          JSON.stringify(
            Array.from(
              { length: summary.missingEvidenceCount },
              (_, index) => `Remote summary missing evidence ${index + 1}`,
            ),
          ),
          JSON.stringify(policyFindings),
          summary.confidence,
          JSON.stringify({
            id: `gate-advisory-${summary.id}`,
            runId: summary.runId,
            nodeId: syncedNodeId,
            level: summary.advisoryLevel,
            blocksApproval: summary.blocksApproval,
            summary: summary.summary,
            missingEvidence: [],
            riskCount: summary.riskCount,
            createdAt: summary.createdAt,
          }),
          summary.contextManifest ? JSON.stringify(summary.contextManifest) : null,
          summary.createdAt,
        ],
      )

      if (!acceptedSummary) {
        throw new RemoteChildSummaryConflictError(summary.id, summary.runId, summary.projectId)
      }

      return {
        accepted: true,
        syncedAt: new Date().toISOString(),
        message: 'agent review summary written to Postgres repository',
      }
    }),

    uploadCodingAgentSummary: transactional(async (db, summary: RemoteCodingAgentSummary, context) => {
      summary = redactRemoteCodingAgentSummaryForSync(summary)
      const syncedNodeId = remoteNodeId(summary.runId, summary.nodeId)

      await assertCanonicalRunExists(db, {
        runId: summary.runId,
        projectId: summary.projectId,
        organizationId: context.organizationId,
        userId: context.userId,
      })
      const [acceptedSummary] = await db.query<{ id: string }>(
        `
          INSERT INTO coding_agent_summaries (
            id,
            organization_id,
            run_id,
            node_id,
            project_id,
            requested_by,
            provider_id,
            engine,
            status,
            branch_name,
            summary,
            changed_paths,
            started_at,
            completed_at,
            cost_provider,
            cost_model,
            cost_input_tokens,
            cost_output_tokens,
            cost_cache_read_tokens,
            cost_usd,
            cost_source,
            cost_details,
            redacted
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22::jsonb, $23)
          ON CONFLICT (id) DO UPDATE
          SET node_id = excluded.node_id,
              project_id = excluded.project_id,
              requested_by = excluded.requested_by,
              provider_id = excluded.provider_id,
              engine = excluded.engine,
              status = excluded.status,
              branch_name = excluded.branch_name,
              summary = excluded.summary,
              changed_paths = excluded.changed_paths,
              started_at = excluded.started_at,
              completed_at = excluded.completed_at,
              cost_provider = excluded.cost_provider,
              cost_model = excluded.cost_model,
              cost_input_tokens = excluded.cost_input_tokens,
              cost_output_tokens = excluded.cost_output_tokens,
              cost_cache_read_tokens = excluded.cost_cache_read_tokens,
              cost_usd = excluded.cost_usd,
              cost_source = excluded.cost_source,
              cost_details = excluded.cost_details,
              redacted = excluded.redacted
          WHERE coding_agent_summaries.organization_id = excluded.organization_id
            AND coding_agent_summaries.run_id = excluded.run_id
            AND coding_agent_summaries.node_id = excluded.node_id
            AND coding_agent_summaries.project_id = excluded.project_id
          RETURNING id
        `,
        [
          summary.id,
          context.organizationId,
          summary.runId,
          syncedNodeId,
          summary.projectId,
          context.userId,
          summary.providerId,
          summary.engine,
          summary.status,
          summary.branchName,
          summary.summary,
          JSON.stringify(summary.changedPaths),
          summary.startedAt,
          summary.completedAt ?? null,
          summary.costSummary?.provider ?? null,
          summary.costSummary?.model ?? null,
          summary.costSummary?.inputTokens ?? null,
          summary.costSummary?.outputTokens ?? null,
          summary.costSummary?.cacheReadTokens ?? null,
          summary.costSummary?.costUsd ?? null,
          summary.costSummary?.source ?? null,
          summary.costSummary ? JSON.stringify(codingCostDetails(summary.costSummary)) : null,
          summary.redacted,
        ],
      )

      if (!acceptedSummary) {
        throw new RemoteChildSummaryConflictError(summary.id, summary.runId, summary.projectId)
      }

      return {
        accepted: true,
        syncedAt: new Date().toISOString(),
        message: 'coding agent summary written to Postgres repository',
      }
    }),

    async uploadAgentRuntimeSummary(summary: RemoteAgentRuntimeSummary, context) {
      const db = scoped(context.organizationId)
      summary = parseRemoteAgentRuntimeSummary(summary)
      const syncedNodeId = remoteNodeId(summary.runId, summary.nodeId)
      const summaryDigest = createHash('sha256').update(JSON.stringify(summary), 'utf8').digest('hex')

      return withTeamDbTransaction(db, async (tx) => {
        await assertCanonicalRunExists(tx, {
          runId: summary.runId,
          projectId: summary.projectId,
          organizationId: context.organizationId,
          userId: context.userId,
        })
        const [acceptedSummary] = await tx.query<{ runtime_id: string }>(
          `
          INSERT INTO agent_runtime_summaries (
            runtime_id, organization_id, project_id, run_id, node_id,
            state_version, projection_version, runtime_version, checkpoint_version,
            status, stop_reason, steps, tool_calls, tokens, cost_usd,
            accepted_action_count, context_digest, capability_set_digest,
            last_observation_digest, last_result_digest, summary_digest,
            started_at, runtime_updated_at, redacted
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9,
            $10, $11, $12, $13, $14, $15,
            $16, $17, $18, $19, $20, $21, $22, $23, $24
          )
          ON CONFLICT (runtime_id) DO UPDATE SET
            runtime_version = excluded.runtime_version,
            checkpoint_version = excluded.checkpoint_version,
            status = excluded.status,
            stop_reason = excluded.stop_reason,
            steps = excluded.steps,
            tool_calls = excluded.tool_calls,
            tokens = excluded.tokens,
            cost_usd = excluded.cost_usd,
            accepted_action_count = excluded.accepted_action_count,
            context_digest = excluded.context_digest,
            capability_set_digest = excluded.capability_set_digest,
            last_observation_digest = excluded.last_observation_digest,
            last_result_digest = excluded.last_result_digest,
            summary_digest = excluded.summary_digest,
            started_at = excluded.started_at,
            runtime_updated_at = excluded.runtime_updated_at,
            redacted = excluded.redacted,
            updated_at = now()
          WHERE agent_runtime_summaries.organization_id = excluded.organization_id
            AND agent_runtime_summaries.project_id = excluded.project_id
            AND agent_runtime_summaries.run_id = excluded.run_id
            AND agent_runtime_summaries.node_id = excluded.node_id
            AND (
              agent_runtime_summaries.summary_digest = excluded.summary_digest
              OR (
                agent_runtime_summaries.status <> 'terminal'
                AND agent_runtime_summaries.runtime_version < excluded.runtime_version
              )
            )
          RETURNING runtime_id
          `,
          [
            summary.runtimeId,
            context.organizationId,
            summary.projectId,
            summary.runId,
            syncedNodeId,
            summary.stateVersion,
            summary.projectionVersion,
            summary.runtimeVersion,
            summary.checkpointVersion,
            summary.status,
            summary.stopReason,
            summary.counters.steps,
            summary.counters.toolCalls,
            summary.counters.tokens,
            summary.counters.costUsd,
            summary.acceptedActionCount,
            summary.contextDigest,
            summary.capabilitySetDigest,
            summary.lastObservationDigest,
            summary.lastResultDigest,
            summaryDigest,
            summary.startedAt,
            summary.updatedAt,
            summary.redacted,
          ],
        )
        if (!acceptedSummary) {
          throw new RemoteChildSummaryConflictError(summary.runtimeId, summary.runId, summary.projectId)
        }
        await tx.query(
          `
            INSERT INTO agent_runtime_projection_audits (
              runtime_id, runtime_version, organization_id, project_id, run_id,
              node_id, summary_digest, submitted_by_user_id, desktop_token_id
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            ON CONFLICT (runtime_id, runtime_version) DO NOTHING
          `,
          [
            summary.runtimeId,
            summary.runtimeVersion,
            context.organizationId,
            summary.projectId,
            summary.runId,
            syncedNodeId,
            summaryDigest,
            context.userId,
            context.tokenRecordId ?? null,
          ],
        )

        return {
          accepted: true,
          syncedAt: new Date().toISOString(),
          message: 'agent runtime summary written to Postgres repository',
        }
      })
    },

    async uploadAgentCoordinationSummary(summary: RemoteAgentCoordinationSummary, context) {
      const db = scoped(context.organizationId)
      summary = parseRemoteAgentCoordinationSummary(summary)
      const syncedNodeId = toTeamStoredNodeId(summary.runId, summary.nodeId)
      const summaryDigest = createHash('sha256').update(JSON.stringify(summary), 'utf8').digest('hex')

      return withTeamDbTransaction(db, async (tx) => {
        const [existingScope] = await tx.query<{
          coordination_id: string
          organization_id: string
          project_id: string
          run_id: string
        }>(
          `
            SELECT coordination_id, organization_id, project_id, run_id
            FROM agent_coordination_summaries
            WHERE coordination_id = $1
            LIMIT 1
            FOR UPDATE
          `,
          [summary.coordinationId],
        )
        if (
          existingScope &&
          (existingScope.organization_id !== context.organizationId ||
            existingScope.project_id !== summary.projectId ||
            existingScope.run_id !== summary.runId)
        ) {
          throw new RemoteChildSummaryConflictError(summary.coordinationId, summary.runId, summary.projectId)
        }
        await assertCanonicalRunExists(tx, {
          runId: summary.runId,
          projectId: summary.projectId,
          organizationId: context.organizationId,
          userId: context.userId,
        })
        const [acceptedSummary] = await tx.query<{ coordination_id: string }>(
          `
          INSERT INTO agent_coordination_summaries (
            coordination_id, organization_id, project_id, run_id, node_id,
            state_version, projection_version, coordination_version, graph_version,
            status, stop_reason, role_counts, task_status_counts, failure_category_counts,
            task_count, edge_count, specialist_starts, accepted_handoff_count, retry_count,
            step_count, tool_call_count, token_count, cost_usd,
            single_agent_quality, coordination_quality, latency_ms,
            human_intervention_count, authority_violation_count, isolation_violation_count,
            termination_violation_count, replay_violation_count, redaction_violation_count,
            coordination_updated_at, isolated, redacted, summary_digest
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9,
            $10, $11, $12, $13, $14,
            $15, $16, $17, $18, $19,
            $20, $21, $22, $23,
            $24, $25, $26,
            $27, $28, $29,
            $30, $31, $32,
            $33, $34, $35, $36
          )
          ON CONFLICT (coordination_id) DO UPDATE SET
            coordination_version = excluded.coordination_version,
            status = excluded.status,
            stop_reason = excluded.stop_reason,
            task_status_counts = excluded.task_status_counts,
            failure_category_counts = excluded.failure_category_counts,
            specialist_starts = excluded.specialist_starts,
            accepted_handoff_count = excluded.accepted_handoff_count,
            retry_count = excluded.retry_count,
            step_count = excluded.step_count,
            tool_call_count = excluded.tool_call_count,
            token_count = excluded.token_count,
            cost_usd = excluded.cost_usd,
            single_agent_quality = excluded.single_agent_quality,
            coordination_quality = excluded.coordination_quality,
            latency_ms = excluded.latency_ms,
            human_intervention_count = excluded.human_intervention_count,
            authority_violation_count = excluded.authority_violation_count,
            isolation_violation_count = excluded.isolation_violation_count,
            termination_violation_count = excluded.termination_violation_count,
            replay_violation_count = excluded.replay_violation_count,
            redaction_violation_count = excluded.redaction_violation_count,
            coordination_updated_at = excluded.coordination_updated_at,
            isolated = excluded.isolated,
            redacted = excluded.redacted,
            summary_digest = excluded.summary_digest,
            updated_at = now()
          WHERE agent_coordination_summaries.organization_id = excluded.organization_id
            AND agent_coordination_summaries.project_id = excluded.project_id
            AND agent_coordination_summaries.run_id = excluded.run_id
            AND agent_coordination_summaries.node_id = excluded.node_id
            AND agent_coordination_summaries.graph_version = excluded.graph_version
            AND agent_coordination_summaries.task_count = excluded.task_count
            AND agent_coordination_summaries.edge_count = excluded.edge_count
            AND agent_coordination_summaries.role_counts = excluded.role_counts
            AND (
              agent_coordination_summaries.summary_digest = excluded.summary_digest
              OR (
                agent_coordination_summaries.status <> 'terminal'
                AND agent_coordination_summaries.coordination_version < excluded.coordination_version
                AND agent_coordination_summaries.specialist_starts <= excluded.specialist_starts
                AND agent_coordination_summaries.accepted_handoff_count <= excluded.accepted_handoff_count
                AND agent_coordination_summaries.retry_count <= excluded.retry_count
                AND agent_coordination_summaries.step_count <= excluded.step_count
                AND agent_coordination_summaries.tool_call_count <= excluded.tool_call_count
                AND agent_coordination_summaries.token_count <= excluded.token_count
                AND agent_coordination_summaries.cost_usd <= excluded.cost_usd
                AND agent_coordination_summaries.latency_ms <= excluded.latency_ms
                AND agent_coordination_summaries.human_intervention_count <= excluded.human_intervention_count
                AND agent_coordination_summaries.authority_violation_count <= excluded.authority_violation_count
                AND agent_coordination_summaries.isolation_violation_count <= excluded.isolation_violation_count
                AND agent_coordination_summaries.termination_violation_count <= excluded.termination_violation_count
                AND agent_coordination_summaries.replay_violation_count <= excluded.replay_violation_count
                AND agent_coordination_summaries.redaction_violation_count <= excluded.redaction_violation_count
                AND agent_coordination_summaries.coordination_updated_at <= excluded.coordination_updated_at
              )
            )
          RETURNING coordination_id
          `,
          [
            summary.coordinationId,
            context.organizationId,
            summary.projectId,
            summary.runId,
            syncedNodeId,
            summary.stateVersion,
            summary.projectionVersion,
            summary.coordinationVersion,
            summary.graphVersion,
            summary.status,
            summary.stopReason,
            JSON.stringify(summary.roleCounts),
            JSON.stringify(summary.taskStatusCounts),
            JSON.stringify(summary.failureCategoryCounts),
            summary.taskCount,
            summary.edgeCount,
            summary.specialistStarts,
            summary.acceptedHandoffCount,
            summary.retryCount,
            summary.stepCount,
            summary.toolCallCount,
            summary.tokenCount,
            summary.costUsd,
            summary.singleAgentQuality,
            summary.coordinationQuality,
            summary.latencyMs,
            summary.humanInterventionCount,
            summary.authorityViolationCount,
            summary.isolationViolationCount,
            summary.terminationViolationCount,
            summary.replayViolationCount,
            summary.redactionViolationCount,
            summary.updatedAt,
            summary.isolated,
            summary.redacted,
            summaryDigest,
          ],
        )
        if (!acceptedSummary) {
          throw new RemoteChildSummaryConflictError(summary.coordinationId, summary.runId, summary.projectId)
        }
        await tx.query(
          `
            INSERT INTO agent_coordination_projection_audits (
              coordination_id, coordination_version, organization_id, project_id,
              run_id, node_id, summary_digest, submitted_by_user_id, desktop_token_id
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
            ON CONFLICT (coordination_id, coordination_version) DO NOTHING
          `,
          [
            summary.coordinationId,
            summary.coordinationVersion,
            context.organizationId,
            summary.projectId,
            summary.runId,
            syncedNodeId,
            summaryDigest,
            context.userId,
            context.tokenRecordId ?? null,
          ],
        )

        return {
          accepted: true,
          syncedAt: new Date().toISOString(),
          message: 'agent coordination summary written to Postgres repository',
        }
      })
    },

    async uploadAgentMemorySummary(summary: RemoteAgentMemorySummary, context) {
      const db = scoped(context.organizationId)
      summary = parseRemoteAgentMemorySummary(summary)
      if (summary.qualityVersion === 0) {
        throw new RemoteChildSummaryConflictError(summary.memoryId, summary.runId, summary.projectId)
      }
      if (summary.ownerUserId !== context.userId) {
        throw new RemoteChildSummaryConflictError(summary.memoryId, summary.runId, summary.projectId)
      }
      const syncedNodeId = toTeamStoredNodeId(summary.runId, summary.nodeId)
      const projectionDigest = createHash('sha256').update(JSON.stringify(summary), 'utf8').digest('hex')

      return withTeamDbTransaction(db, async (tx) => {
        await assertCanonicalRunExists(tx, {
          runId: summary.runId,
          projectId: summary.projectId,
          organizationId: context.organizationId,
          userId: context.userId,
        })
        const [sourceRuntime] = await tx.query<{ runtime_id: string }>(
          `
            SELECT runtime_id
            FROM agent_runtime_summaries
            WHERE runtime_id = $1
              AND organization_id = $2
              AND project_id = $3
              AND run_id = $4
              AND node_id = $5
            LIMIT 1
          `,
          [summary.runtimeId, context.organizationId, summary.projectId, summary.runId, syncedNodeId],
        )
        if (!sourceRuntime) {
          throw new RemoteChildSummaryConflictError(summary.memoryId, summary.runId, summary.projectId)
        }
        const [acceptedSummary] = await tx.query<{ memory_id: string }>(
          `
          INSERT INTO agent_memory_summaries (
            memory_id, organization_id, project_id, run_id, node_id,
            runtime_id, owner_user_id, candidate_id, state_version,
            projection_version, current_revision, head_version, quality_version, lifecycle_status,
            visibility, sensitivity, retention_class, provenance_digest,
            citation_ids, retrieval_count, accepted_context_count, expires_at,
            deleted_at, purge_status, purged_at, memory_updated_at,
            projection_digest, redacted
          ) VALUES (
            $1, $2, $3, $4, $5,
            $6, $7, $8, $9,
            $10, $11, $12, $13, $14,
            $15, $16, $17, $18,
            $19, $20, $21, $22,
            $23, $24, $25, $26,
            $27, $28
          )
          ON CONFLICT (memory_id) DO UPDATE SET
            current_revision = excluded.current_revision,
            head_version = excluded.head_version,
            quality_version = excluded.quality_version,
            lifecycle_status = excluded.lifecycle_status,
            visibility = excluded.visibility,
            sensitivity = excluded.sensitivity,
            retention_class = excluded.retention_class,
            citation_ids = excluded.citation_ids,
            retrieval_count = excluded.retrieval_count,
            accepted_context_count = excluded.accepted_context_count,
            expires_at = excluded.expires_at,
            deleted_at = excluded.deleted_at,
            purge_status = excluded.purge_status,
            purged_at = excluded.purged_at,
            memory_updated_at = excluded.memory_updated_at,
            projection_digest = excluded.projection_digest,
            redacted = excluded.redacted,
            updated_at = now()
          WHERE agent_memory_summaries.organization_id = excluded.organization_id
            AND agent_memory_summaries.project_id = excluded.project_id
            AND agent_memory_summaries.run_id = excluded.run_id
            AND agent_memory_summaries.node_id = excluded.node_id
            AND agent_memory_summaries.runtime_id = excluded.runtime_id
            AND agent_memory_summaries.owner_user_id = excluded.owner_user_id
            AND agent_memory_summaries.candidate_id = excluded.candidate_id
            AND agent_memory_summaries.provenance_digest = excluded.provenance_digest
            AND (
              agent_memory_summaries.projection_digest = excluded.projection_digest
              OR (
                agent_memory_summaries.lifecycle_status <> 'deleted'
                AND agent_memory_summaries.head_version <= excluded.head_version
                AND agent_memory_summaries.quality_version <= excluded.quality_version
                AND (
                  agent_memory_summaries.head_version < excluded.head_version
                  OR agent_memory_summaries.quality_version < excluded.quality_version
                )
                AND agent_memory_summaries.current_revision <= excluded.current_revision
                AND agent_memory_summaries.retrieval_count <= excluded.retrieval_count
                AND agent_memory_summaries.accepted_context_count <= excluded.accepted_context_count
                AND agent_memory_summaries.citation_ids <@ excluded.citation_ids
                AND agent_memory_summaries.memory_updated_at <= excluded.memory_updated_at
                AND (
                  agent_memory_summaries.lifecycle_status <> 'purge_pending'
                  OR excluded.lifecycle_status IN ('purge_pending', 'deleted')
                )
                AND (
                  agent_memory_summaries.current_revision <> excluded.current_revision
                  OR (
                    agent_memory_summaries.visibility = excluded.visibility
                    AND agent_memory_summaries.sensitivity = excluded.sensitivity
                    AND agent_memory_summaries.retention_class = excluded.retention_class
                    AND agent_memory_summaries.expires_at IS NOT DISTINCT FROM excluded.expires_at
                  )
                )
                AND (
                  agent_memory_summaries.head_version <> excluded.head_version
                  OR (
                    agent_memory_summaries.current_revision = excluded.current_revision
                    AND agent_memory_summaries.lifecycle_status = excluded.lifecycle_status
                    AND agent_memory_summaries.deleted_at IS NOT DISTINCT FROM excluded.deleted_at
                    AND agent_memory_summaries.purge_status IS NOT DISTINCT FROM excluded.purge_status
                    AND agent_memory_summaries.purged_at IS NOT DISTINCT FROM excluded.purged_at
                  )
                )
              )
            )
          RETURNING memory_id
          `,
          [
            summary.memoryId,
            context.organizationId,
            summary.projectId,
            summary.runId,
            syncedNodeId,
            summary.runtimeId,
            summary.ownerUserId,
            summary.candidateId,
            summary.stateVersion,
            summary.projectionVersion,
            summary.currentRevision,
            summary.headVersion,
            summary.qualityVersion,
            summary.lifecycleStatus,
            summary.visibility,
            summary.sensitivity,
            summary.retentionClass,
            summary.provenanceDigest,
            JSON.stringify(summary.citationIds),
            summary.retrievalCount,
            summary.acceptedContextCount,
            summary.expiresAt,
            summary.deletedAt,
            summary.purgeStatus,
            summary.purgedAt,
            summary.updatedAt,
            projectionDigest,
            summary.redacted,
          ],
        )
        if (!acceptedSummary) {
          throw new RemoteChildSummaryConflictError(summary.memoryId, summary.runId, summary.projectId)
        }
        await tx.query(
          `
            INSERT INTO agent_memory_projection_audits (
              memory_id, head_version, quality_version, organization_id, project_id, run_id,
              node_id, runtime_id, projection_digest, submitted_by_user_id,
              desktop_token_id
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
            ON CONFLICT (memory_id, head_version, quality_version) DO NOTHING
          `,
          [
            summary.memoryId,
            summary.headVersion,
            summary.qualityVersion,
            context.organizationId,
            summary.projectId,
            summary.runId,
            syncedNodeId,
            summary.runtimeId,
            projectionDigest,
            context.userId,
            context.tokenRecordId ?? null,
          ],
        )

        return {
          accepted: true,
          syncedAt: new Date().toISOString(),
          message: 'agent memory summary written to Postgres repository',
        }
      })
    },

    async listAgentProviders(context) {
      const db = scoped(context.organizationId)
      const rows = await db.query<AgentProviderCredentialRow>(
        `
          SELECT *
          FROM agent_provider_credentials
          WHERE organization_id = $1
          ORDER BY updated_at DESC
        `,
        [context.organizationId],
      )

      return [...fakeAgentProviderConfigs(options.fakeRuntimeEnabled), ...rows.map(mapProviderConfig)]
    },

    saveAgentProviderCredential: transactional(async (db, metadata, encryptedSecret, context) => {
      await db.query(
        `
          INSERT INTO agent_provider_credentials (
            organization_id,
            provider_id,
            provider_name,
            model,
            base_url,
            masked_credential,
            encrypted_secret,
            updated_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
          ON CONFLICT (organization_id, provider_id) DO UPDATE
          SET provider_name = excluded.provider_name,
              model = excluded.model,
              base_url = excluded.base_url,
              masked_credential = excluded.masked_credential,
              encrypted_secret = excluded.encrypted_secret,
              updated_at = excluded.updated_at
        `,
        [
          context.organizationId,
          metadata.providerId,
          resolveAgentProviderDisplayName(metadata),
          metadata.model,
          metadata.baseUrl ?? null,
          metadata.maskedCredential,
          encryptedSecret,
          metadata.updatedAt,
        ],
      )

      return metadata
    }),

    async getAgentProviderCredential(providerId, context) {
      const db = scoped(context.organizationId)
      const rows = await db.query<AgentProviderCredentialRow>(
        `
          SELECT *
          FROM agent_provider_credentials
          WHERE organization_id = $1 AND provider_id = $2
          LIMIT 1
        `,
        [context.organizationId, providerId],
      )

      return rows[0] ? mapProviderCredential(rows[0]) : null
    },

    saveAgentAttemptUsage: transactional(async (db, usage: AgentTokenUsage, context: TeamRepositorySyncContext) => {
      const owned = await db.query<{ id: string }>(
        'SELECT id FROM workflow_runs WHERE id = $1 AND project_id = $2 AND organization_id = $3',
        [usage.runId, usage.projectId, context.organizationId],
      )
      if (!owned.length) throw new CanonicalRunRequiredError(usage.runId, 'unknown')
      await db.query(
        `
          INSERT INTO agent_token_usage (
            id,
            organization_id,
            run_id,
            node_id,
            user_id,
            project_id,
            provider,
            model,
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cost_usd,
            timestamp,
            source
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
          ON CONFLICT (id) DO UPDATE
          SET input_tokens = excluded.input_tokens,
              output_tokens = excluded.output_tokens,
              cache_read_tokens = excluded.cache_read_tokens,
              cost_usd = excluded.cost_usd,
              timestamp = excluded.timestamp,
              source = excluded.source
        `,
        [
          usage.id,
          context.organizationId,
          usage.runId,
          usage.nodeId,
          usage.userId,
          usage.projectId,
          usage.provider,
          usage.model,
          usage.inputTokens,
          usage.outputTokens,
          usage.cacheReadTokens,
          usage.costUsd,
          usage.timestamp,
          usage.source,
        ],
      )
      await db.query(
        `
          INSERT INTO token_usage (
            id,
            run_id,
            node_id,
            user_id,
            project_id,
            provider,
            model,
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cost_usd,
            timestamp
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          ON CONFLICT (id) DO UPDATE
          SET input_tokens = excluded.input_tokens,
              output_tokens = excluded.output_tokens,
              cache_read_tokens = excluded.cache_read_tokens,
              cost_usd = excluded.cost_usd,
              timestamp = excluded.timestamp
        `,
        [
          usage.id,
          usage.runId,
          usage.nodeId,
          usage.userId,
          usage.projectId,
          usage.provider,
          usage.model,
          usage.inputTokens,
          usage.outputTokens,
          usage.cacheReadTokens,
          usage.costUsd,
          usage.timestamp,
        ],
      )
      if (usage.budgetAttemptIds)
        await db.query('UPDATE token_usage SET budget_attempt_ids=$1::jsonb WHERE id=$2 AND project_id=$3', [
          JSON.stringify(usage.budgetAttemptIds),
          usage.id,
          usage.projectId,
        ])
    }),

    saveAgentReviewBundle: transactional(async (db, bundle: AgentReviewBundle, context: TeamRepositorySyncContext) => {
      await db.query(
        `
          INSERT INTO artifacts (
            id,
            run_id,
            node_id,
            kind,
            title,
            summary,
            content,
            redacted,
            updated_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          ON CONFLICT (id) DO UPDATE
          SET title = excluded.title,
              summary = excluded.summary,
              content = excluded.content,
              redacted = excluded.redacted,
              updated_at = excluded.updated_at
        `,
        [
          bundle.artifact.id,
          bundle.artifact.runId,
          bundle.artifact.nodeId,
          bundle.artifact.kind,
          bundle.artifact.title,
          bundle.artifact.summary,
          bundle.artifact.content,
          bundle.artifact.redacted,
          bundle.artifact.updatedAt,
        ],
      )
      await db.query(
        `
          INSERT INTO agent_events (
            id,
            run_id,
            node_id,
            sequence,
            kind,
            message,
            timestamp
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7)
          ON CONFLICT (run_id, sequence) DO UPDATE
          SET id = excluded.id,
              node_id = excluded.node_id,
              kind = excluded.kind,
              message = excluded.message,
              timestamp = excluded.timestamp
        `,
        [
          bundle.event.id,
          bundle.event.runId,
          bundle.event.nodeId ?? null,
          bundle.event.sequence,
          bundle.event.kind,
          bundle.event.message,
          bundle.event.timestamp,
        ],
      )
      await db.query(
        `
          INSERT INTO agent_reviews (
            id,
            organization_id,
            request_id,
            run_id,
            node_id,
            project_id,
            runtime,
            provider_id,
            model,
            conclusion,
            summary,
            risks,
            missing_evidence,
            suggested_tests,
            knowledge_references,
            policy_findings,
            confidence,
            gate_advisory,
            context_manifest,
            created_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14::jsonb, $15::jsonb, $16::jsonb, $17, $18::jsonb, $19::jsonb, $20)
          ON CONFLICT (id) DO UPDATE
          SET conclusion = excluded.conclusion,
              summary = excluded.summary,
              risks = excluded.risks,
              missing_evidence = excluded.missing_evidence,
              suggested_tests = excluded.suggested_tests,
              knowledge_references = excluded.knowledge_references,
              policy_findings = excluded.policy_findings,
              confidence = excluded.confidence,
              gate_advisory = excluded.gate_advisory,
              context_manifest = excluded.context_manifest
        `,
        [
          bundle.review.id,
          context.organizationId,
          bundle.review.requestId,
          bundle.review.runId,
          bundle.review.nodeId,
          bundle.review.projectId,
          bundle.review.runtime,
          bundle.review.providerId,
          bundle.review.model,
          bundle.review.conclusion,
          bundle.review.summary,
          JSON.stringify(bundle.review.risks),
          JSON.stringify(bundle.review.missingEvidence),
          JSON.stringify(bundle.review.suggestedTests),
          JSON.stringify(bundle.review.knowledgeReferences),
          JSON.stringify(bundle.review.policyFindings),
          bundle.review.confidence,
          JSON.stringify(bundle.review.gateAdvisory),
          bundle.review.contextManifest ? JSON.stringify(bundle.review.contextManifest) : null,
          bundle.review.createdAt,
        ],
      )
      await Promise.all(
        bundle.review.policyFindings.map((finding) =>
          db.query(
            `
              INSERT INTO agent_policy_findings (
                id,
                organization_id,
                review_id,
                run_id,
                node_id,
                category,
                severity,
                summary,
                evidence_ids,
                knowledge_reference_ids,
                created_at
              )
              VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb, $11)
              ON CONFLICT (id) DO UPDATE
              SET category = excluded.category,
                  severity = excluded.severity,
                  summary = excluded.summary,
                  evidence_ids = excluded.evidence_ids,
                  knowledge_reference_ids = excluded.knowledge_reference_ids,
                  created_at = excluded.created_at
            `,
            [
              finding.id,
              context.organizationId,
              finding.reviewId,
              finding.runId,
              finding.nodeId,
              finding.category,
              finding.severity,
              finding.summary,
              JSON.stringify(finding.evidenceIds),
              JSON.stringify(finding.knowledgeReferenceIds),
              finding.createdAt,
            ],
          ),
        ),
      )
      await db.query(
        `
          INSERT INTO agent_traces (
            id,
            organization_id,
            run_id,
            node_id,
            review_id,
            runtime,
            steps,
            created_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
          ON CONFLICT (id) DO UPDATE
          SET steps = excluded.steps,
              created_at = excluded.created_at
        `,
        [
          bundle.trace.id,
          context.organizationId,
          bundle.trace.runId,
          bundle.trace.nodeId,
          bundle.trace.reviewId,
          bundle.trace.runtime,
          JSON.stringify(bundle.trace.steps),
          bundle.trace.createdAt,
        ],
      )
      await db.query(
        `
          INSERT INTO agent_token_usage (
            id,
            organization_id,
            run_id,
            node_id,
            user_id,
            project_id,
            provider,
            model,
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cost_usd,
            timestamp,
            source
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
          ON CONFLICT (id) DO UPDATE
          SET input_tokens = excluded.input_tokens,
              output_tokens = excluded.output_tokens,
              cache_read_tokens = excluded.cache_read_tokens,
              cost_usd = excluded.cost_usd,
              timestamp = excluded.timestamp,
              source = excluded.source
        `,
        [
          bundle.tokenUsage.id,
          context.organizationId,
          bundle.tokenUsage.runId,
          bundle.tokenUsage.nodeId,
          bundle.tokenUsage.userId,
          bundle.tokenUsage.projectId,
          bundle.tokenUsage.provider,
          bundle.tokenUsage.model,
          bundle.tokenUsage.inputTokens,
          bundle.tokenUsage.outputTokens,
          bundle.tokenUsage.cacheReadTokens,
          bundle.tokenUsage.costUsd,
          bundle.tokenUsage.timestamp,
          bundle.tokenUsage.source,
        ],
      )
      await db.query(
        `
          INSERT INTO token_usage (
            id,
            run_id,
            node_id,
            user_id,
            project_id,
            provider,
            model,
            input_tokens,
            output_tokens,
            cache_read_tokens,
            cost_usd,
            timestamp
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
          ON CONFLICT (id) DO UPDATE
          SET input_tokens = excluded.input_tokens,
              output_tokens = excluded.output_tokens,
              cache_read_tokens = excluded.cache_read_tokens,
              cost_usd = excluded.cost_usd,
              timestamp = excluded.timestamp
        `,
        [
          bundle.tokenUsage.id,
          bundle.tokenUsage.runId,
          bundle.tokenUsage.nodeId,
          bundle.tokenUsage.userId,
          bundle.tokenUsage.projectId,
          bundle.tokenUsage.provider,
          bundle.tokenUsage.model,
          bundle.tokenUsage.inputTokens,
          bundle.tokenUsage.outputTokens,
          bundle.tokenUsage.cacheReadTokens,
          bundle.tokenUsage.costUsd,
          bundle.tokenUsage.timestamp,
        ],
      )

      if (bundle.tokenUsage.budgetAttemptIds)
        await db.query('UPDATE token_usage SET budget_attempt_ids=$1::jsonb WHERE id=$2 AND project_id=$3', [
          JSON.stringify(bundle.tokenUsage.budgetAttemptIds),
          bundle.tokenUsage.id,
          bundle.tokenUsage.projectId,
        ])

      return {
        review: bundle.review,
        trace: bundle.trace,
        tokenUsage: bundle.tokenUsage,
      }
    }),

    async saveAgentEvent(event: AgentEvent, context: TeamRepositorySyncContext) {
      const db = scoped(context.organizationId)
      const redactedEvent = redactAgentEventForPersistence(event)
      const acceptedEvent = await db.query<{ id: string }>(
        `
          INSERT INTO agent_events (
            id,
            run_id,
            node_id,
            sequence,
            kind,
            message,
            timestamp
          )
          SELECT $1, $2, $3, $4, $5, $6, $7
          WHERE EXISTS (
            SELECT 1
            FROM workflow_runs
            WHERE id = $2 AND organization_id = $8
          )
          ON CONFLICT (run_id, sequence) DO UPDATE
          SET id = excluded.id,
              node_id = excluded.node_id,
              kind = excluded.kind,
              message = excluded.message,
              timestamp = excluded.timestamp
          RETURNING id
        `,
        [
          redactedEvent.id,
          redactedEvent.runId,
          redactedEvent.nodeId ?? null,
          redactedEvent.sequence,
          redactedEvent.kind,
          redactedEvent.message,
          redactedEvent.timestamp,
          context.organizationId,
        ],
      )
      if (!acceptedEvent[0]) {
        throw new CanonicalRunRequiredError(redactedEvent.runId, 'unknown')
      }

      return redactedEvent
    },

    async listAgentReviews(input, context) {
      const db = scoped(context.organizationId)
      const rows = await db.query<AgentReviewRow>(
        `
          SELECT *
          FROM agent_reviews
          WHERE organization_id = $1
            AND ($2::text IS NULL OR run_id = $2)
          ORDER BY created_at DESC
        `,
        [context.organizationId, input.runId ?? null],
      )

      return rows.map(mapAgentReview)
    },

    getEnforcementPolicy: transactional(async (db, projectId, context) => {
      const rows = await db.query<EnforcementPolicyRow>(
        `
          SELECT *
          FROM enforcement_policies
          WHERE organization_id = $1
            AND (project_id IS NULL OR project_id = $2)
          ORDER BY project_id NULLS FIRST, updated_at DESC
        `,
        [context.organizationId, projectId],
      )
      const organizationPolicy = mapOrganizationPolicy(
        rows.find((row) => row.project_id === null),
        context.organizationId,
      )
      const projectOverride = mapProjectOverride(rows.find((row) => row.project_id === projectId))

      return {
        organizationPolicy,
        projectOverride,
        effectivePolicy: {
          ...resolveEffectivePolicy(organizationPolicy, projectOverride),
          projectId,
        },
      }
    }),

    async saveEnforcementPolicy(policy, context, expected) {
      const db = scoped(context.organizationId)
      return withTeamDbTransaction(db, async (tx) => {
        await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
          `enforcement-policy:${context.organizationId}`,
        ])
        const rows = await tx.query<EnforcementPolicyRow>(
          'SELECT * FROM enforcement_policies WHERE organization_id = $1 AND project_id IS NULL ORDER BY updated_at DESC',
          [context.organizationId],
        )
        assertPolicyRevision(mapOrganizationPolicy(rows[0], context.organizationId), expected)
        const accepted = await tx.query<{ id: string }>(
          `
            INSERT INTO enforcement_policies (
              id,
              organization_id,
              project_id,
              name,
              version,
              policy,
              updated_at
            )
            VALUES ($1, $2, NULL, $3, $4, $5::jsonb, $6)
            ON CONFLICT (id) DO UPDATE
            SET name = excluded.name,
                version = excluded.version,
                policy = excluded.policy,
                updated_at = excluded.updated_at
            WHERE enforcement_policies.organization_id = excluded.organization_id
              AND enforcement_policies.project_id IS NULL
            RETURNING id
          `,
          [policy.id, context.organizationId, policy.name, policy.version, JSON.stringify(policy), policy.updatedAt],
        )

        if (!accepted.length) throw new EnforcementPolicyConflictError()
        return policy
      })
    },

    async saveGateOverride(decision, context) {
      const db = scoped(context.organizationId)
      await db.query(
        `
          INSERT INTO gate_override_decisions (
            id,
            organization_id,
            run_id,
            node_id,
            project_id,
            user_id,
            role,
            reason,
            blocked_reason_ids,
            policy_version,
            provisional,
            status,
            created_at
          )
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13)
          ON CONFLICT (id) DO UPDATE
          SET reason = excluded.reason,
              blocked_reason_ids = excluded.blocked_reason_ids,
              policy_version = excluded.policy_version,
              provisional = excluded.provisional,
              status = excluded.status,
              created_at = excluded.created_at
        `,
        [
          decision.id,
          context.organizationId,
          decision.runId,
          remoteNodeId(decision.runId, decision.nodeId),
          decision.projectId,
          decision.userId,
          decision.role,
          decision.reason,
          JSON.stringify(decision.blockedReasonIds),
          decision.policyVersion,
          decision.provisional,
          decision.status,
          decision.createdAt,
        ],
      )

      return decision
    },

    async listGateOverrides(input, context) {
      const db = scoped(context.organizationId)
      const rows = await db.query<GateOverrideDecisionRow>(
        `
          SELECT *
          FROM gate_override_decisions
          WHERE organization_id = $1
            AND ($2::text IS NULL OR run_id = $2)
          ORDER BY created_at DESC
        `,
        [context.organizationId, input.runId ?? null],
      )

      return rows.map(mapGateOverride)
    },

    async getRuntimeBudgetPolicy(projectId, context) {
      const db = scoped(context.organizationId)
      const rows = await db.query<RuntimeBudgetPolicyRow>(
        `
          SELECT *
          FROM runtime_budget_policies
          WHERE organization_id = $1
            AND project_id = $2
          LIMIT 1
        `,
        [context.organizationId, projectId],
      )

      return rows[0] ? mapRuntimeBudgetPolicy(rows[0]) : null
    },

    async saveRuntimeBudgetPolicy(policy, context) {
      const db = scoped(context.organizationId)
      const accepted = await db.query(
        `
          INSERT INTO runtime_budget_policies (
            project_id,
            organization_id,
            enabled,
            monthly_limit_usd,
            warning_threshold_usd,
            currency,
            updated_at
          )
          SELECT $1, $2, $3, $4, $5, $6, $7
          WHERE EXISTS (SELECT 1 FROM projects WHERE id = $1 AND organization_id = $2)
          ON CONFLICT (project_id) DO UPDATE
          SET enabled = excluded.enabled,
              monthly_limit_usd = excluded.monthly_limit_usd,
              warning_threshold_usd = excluded.warning_threshold_usd,
              currency = excluded.currency,
              updated_at = excluded.updated_at
          WHERE runtime_budget_policies.organization_id = excluded.organization_id
          RETURNING project_id
        `,
        [
          policy.projectId,
          context.organizationId,
          policy.enabled,
          policy.monthlyLimitUsd,
          policy.warningThresholdUsd,
          policy.currency,
          policy.updatedAt,
        ],
      )

      if (!accepted.length) throw new TeamProjectScopeError()
      return policy
    },

    async saveRuntimeBudgetApproval(approval, context) {
      const db = scoped(context.organizationId)
      const accepted = await db.query(
        `
          INSERT INTO runtime_budget_approvals (
            id,
            organization_id,
            project_id,
            requested_by,
            approved_by,
            role,
            provider_id,
            max_additional_cost_usd,
            reason,
            status,
            created_at,
            expires_at
          )
          SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12
          WHERE EXISTS (SELECT 1 FROM projects WHERE id = $3 AND organization_id = $2)
            AND EXISTS (SELECT 1 FROM users WHERE id = $4 AND organization_id = $2)
            AND EXISTS (SELECT 1 FROM users WHERE id = $5 AND organization_id = $2)
          ON CONFLICT (id) DO UPDATE
          SET max_additional_cost_usd = excluded.max_additional_cost_usd,
              reason = excluded.reason,
              status = excluded.status,
              expires_at = excluded.expires_at
          WHERE runtime_budget_approvals.organization_id = excluded.organization_id
            AND runtime_budget_approvals.project_id = excluded.project_id
          RETURNING id
        `,
        [
          approval.id,
          context.organizationId,
          approval.projectId,
          approval.requestedBy,
          approval.approvedBy,
          approval.role,
          approval.providerId,
          approval.maxAdditionalCostUsd,
          approval.reason,
          approval.status,
          approval.createdAt,
          approval.expiresAt,
        ],
      )

      if (!accepted.length) throw new TeamProjectScopeError()
      return approval
    },

    async listRuntimeBudgetApprovals(input, context) {
      const db = scoped(context.organizationId)
      const rows = await db.query<RuntimeBudgetApprovalRow>(
        `
          SELECT *
          FROM runtime_budget_approvals
          WHERE organization_id = $1
            AND ($2::text IS NULL OR project_id = $2)
          ORDER BY created_at DESC
        `,
        [context.organizationId, input.projectId ?? null],
      )

      return rows.map(mapRuntimeBudgetApproval)
    },
  }
}
