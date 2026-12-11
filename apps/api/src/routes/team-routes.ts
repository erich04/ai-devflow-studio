import { authorizeProjectAction, restrictPrincipal, TenantAccessError, auditForPrincipal, type TenantAction } from '../auth/authorize-project-action'
import { resolveTenantMemoryBank } from '@ai-devflow/shared'
import { parseModelCallQuote, parseModelCallSettlement, governAgentProvider } from '@ai-devflow/shared'
import { parseModelCostReconciliation } from '@ai-devflow/shared'
import { ModelCostVersionConflict } from '../repositories/model-cost-recovery'
import { EnforcementPolicyConflictError } from '../repositories/enforcement-policy-write'
import { DesktopPairingExchangeError } from '@ai-devflow/shared'
import type { EnforcementPolicyRevision } from '@ai-devflow/shared'
import { randomUUID } from 'node:crypto'
import {
  buildAgentReviewContext,
  assertAgentProviderNameAvailable,
  canOverrideBlockedGate,
  createAgentReviewArtifacts,
  createFakeAgentProvider,
  createGeneratedAgentProviderId,
  createWarnOnlyDefaultPolicy,
  createOpenAiCompatibleAgentProvider,
  deriveWorkflowContextPolicyRequirements,
  evaluateRuntimeBudgetGuard,
  type AgentProvider,
  type BudgetGuardDecision,
  type GateOverrideDecision,
  formatUsd,
  formatCostRollup,
  type KnowledgeChunk,
  type KnowledgeDocument,
  parseRemoteAgentReviewSummary,
  parseRemoteCodingAgentSummary,
  parseRemoteAgentMemorySummary,
  parseRemoteAgentRuntimeSummary,
  parseRemoteAgentCoordinationSummary,
  parseRemoteRunSummary,
  parseRemoteTestEvidenceSummary,
  type OrganizationEnforcementPolicy,
  resolveDevFlowRuntimeFlags,
  redactLocalAbsolutePaths,
  redactSecrets,
  redactSensitiveText,
  resolveEffectivePolicy,
  runBudgetedKnowledgeReviewAgent,
  reviewProviderCapabilities,
  describeAgentProviderFailure,
  AgentProviderRequestError,
  validateEnforcementPolicy,
  type ProviderCredentialMetadata,
  type RemoteAgentReviewSummary,
  type RemoteAgentMemorySummary,
  type RemoteAgentRuntimeSummary,
  type RemoteAgentCoordinationSummary,
  type RemoteCodingAgentSummary,
  type RuntimeBudgetApproval,
  type RuntimeBudgetPolicy,
  type RemoteRunSummary,
  type RemoteTestEvidenceSummary,
  type TeamSession,
  type TestEvidence,
  type WorkflowRun,
  requireAgentProviderName,
  resolveAgentProviderDisplayName,
} from '@ai-devflow/shared'
import { canAccessProject, canSyncProject, getProjectMembershipRole } from '../auth/session'
import type { GitHubOAuthClient } from '../auth/github-oauth'
import type { RequestPrincipal } from '../auth/request-auth'
import {
  decryptAgentCredential,
  encryptAgentCredential,
  maskAgentCredential,
} from '../agent-credentials'
import {
  CanonicalRunRequiredError,
  RemoteChildSummaryConflictError,
  RemoteRunSummaryConflictError,
  TeamProjectScopeError,
  type RunsBundle,
  type TeamOverviewPayload,
  type TeamRepository,
} from '../repositories/team-repository'
import { clearSessionCookie, createSessionCookie } from '../auth/session-cookie'
import { resolveWorkRequestRoute } from './work-request-routes'
import { resolveGateCommandRoute } from './gate-command-routes'
import { evaluateTeamGateEnforcement } from '../repositories/team-gate-enforcement'
import { isLoopbackHost } from '../server-config'

const defaultKnowledgeDocuments: KnowledgeDocument[] = []
const defaultKnowledgeChunks: KnowledgeChunk[] = []

function isFakeRuntimeEnabled(): boolean {
  return resolveDevFlowRuntimeFlags({
    DEVFLOW_ENABLE_FAKE_RUNTIME: process.env.DEVFLOW_ENABLE_FAKE_RUNTIME,
  }).fakeRuntimeEnabled
}

export type ApiRouteResult = {
  status: number
  headers?: Record<string, string | string[]>
  body: unknown
}

export type ResolveTeamRouteOptions = {
  signal?: AbortSignal

  auth?: {
    sessionSecret: string
    createState?: () => string
    secureCookies?: boolean
  }
  body?: unknown
  cookies?: Record<string, string | undefined>
  githubOAuth?: GitHubOAuthClient
  localAuth?: {
    enabled: boolean
    requestContentType?: string
    requestHost?: string
    requestOrigin?: string
    webAppUrl: string
  }
  postAuthRedirectUrl?: string
  principal?: RequestPrincipal | null
  session?: TeamSession | null
  searchParams?: URLSearchParams
}

type AgentProviderCredentialInput = {
  name: string
  providerId?: string
  apiKey: string
  model: string
  baseUrl?: string
}

type KnowledgeReviewInput = {
  runId: string
  nodeId: string
  projectId: string
  providerId?: string
  runtimeBudgetApprovalId?: string
}

type EnforcementEvaluateInput = {
  runId: string
  nodeId: string
  projectId: string
}

type GateOverrideInput = EnforcementEvaluateInput & {
  reason: string
  blockedReasonIds: string[]
  policyVersion: number
}

type RuntimeBudgetPolicyInput = {
  projectId: string
  enabled: boolean
  monthlyLimitUsd: number
  warningThresholdUsd: number
}

type RuntimeBudgetEvaluateInput = {
  projectId: string
  providerId: string
  projectedCostUsd: number
  projectedCostKnown?: boolean
  approvalId?: string
}

type RuntimeBudgetApprovalInput = {
  projectId: string
  providerId: string
  requestedBy: string
  maxAdditionalCostUsd: number
  reason: string
  expiresAt: string
}

type TeamProjectCreateInput = {
  name: string
  slug: string
  description: string
  repository: string
  defaultBranch?: string
  knowledgeBasePath?: string
  testCommand?: string
}

type DesktopPairingExchangeInput = {
  code: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function hasSameStringSet(left: readonly string[], right: readonly string[]): boolean {
  const leftSet = new Set(left)
  const rightSet = new Set(right)
  return leftSet.size === rightSet.size && [...leftSet].every((value) => rightSet.has(value))
}

function readRequiredString(value: Record<string, unknown>, key: string): string {
  const raw = value[key]
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    throw new Error(`Invalid ${key}`)
  }

  return raw.trim()
}

function readRequiredNumber(value: Record<string, unknown>, key: string): number {
  const raw = value[key]
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    throw new Error(`Invalid ${key}`)
  }

  return raw
}

function parseProviderCredential(value: unknown): AgentProviderCredentialInput {
  if (!isRecord(value)) {
    throw new Error('Invalid provider credential payload')
  }

  const baseUrl = value['baseUrl']
  const legacyProviderId = value['providerId']
  const providerId =
    typeof legacyProviderId === 'string' && legacyProviderId.trim()
      ? legacyProviderId.trim()
      : undefined

  return {
    name: requireAgentProviderName(
      value['name'] ?? (providerId ? resolveAgentProviderDisplayName({ providerId }) : undefined),
    ),
    ...(providerId ? { providerId } : {}),
    apiKey: readRequiredString(value, 'apiKey'),
    model: readRequiredString(value, 'model'),
    ...(typeof baseUrl === 'string' && baseUrl.trim() ? { baseUrl: baseUrl.trim() } : {}),
  }
}

function parseKnowledgeReviewInput(value: unknown): KnowledgeReviewInput {
  if (!isRecord(value)) {
    throw new Error('Invalid Gate Review payload')
  }

  const providerId = value['providerId']
  const runtimeBudgetApprovalId = value['runtimeBudgetApprovalId']

  return {
    runId: readRequiredString(value, 'runId'),
    nodeId: readRequiredString(value, 'nodeId'),
    projectId: readRequiredString(value, 'projectId'),
    ...(typeof providerId === 'string' && providerId.trim() ? { providerId: providerId.trim() } : {}),
    ...(typeof runtimeBudgetApprovalId === 'string' && runtimeBudgetApprovalId.trim()
      ? { runtimeBudgetApprovalId: runtimeBudgetApprovalId.trim() }
      : {}),
  }
}

function parseEnforcementEvaluateInput(value: unknown): EnforcementEvaluateInput {
  if (!isRecord(value)) {
    throw new Error('Invalid enforcement evaluate payload')
  }

  return {
    runId: readRequiredString(value, 'runId'),
    nodeId: readRequiredString(value, 'nodeId'),
    projectId: readRequiredString(value, 'projectId'),
  }
}

function parseGateOverrideInput(value: unknown): GateOverrideInput {
  if (!isRecord(value)) {
    throw new Error('Invalid gate override payload')
  }

  const blockedReasonIds = value['blockedReasonIds']
  const policyVersion = value['policyVersion']

  if (!Array.isArray(blockedReasonIds) || blockedReasonIds.some((item) => typeof item !== 'string')) {
    throw new Error('Invalid blockedReasonIds')
  }

  if (typeof policyVersion !== 'number') {
    throw new Error('Invalid policyVersion')
  }

  return {
    ...parseEnforcementEvaluateInput(value),
    reason: readRequiredString(value, 'reason'),
    blockedReasonIds,
    policyVersion,
  }
}

function parseRuntimeBudgetPolicyInput(value: unknown): RuntimeBudgetPolicyInput {
  if (!isRecord(value)) {
    throw new Error('Invalid runtime budget policy payload')
  }
  const enabled = value['enabled']
  if (typeof enabled !== 'boolean') {
    throw new Error('Invalid enabled')
  }
  const monthlyLimitUsd = readRequiredNumber(value, 'monthlyLimitUsd')
  const warningThresholdUsd = readRequiredNumber(value, 'warningThresholdUsd')
  if (monthlyLimitUsd < 0 || warningThresholdUsd < 0 || warningThresholdUsd > monthlyLimitUsd) {
    throw new Error('Invalid runtime budget thresholds')
  }
  return {
    projectId: readRequiredString(value, 'projectId'),
    enabled,
    monthlyLimitUsd,
    warningThresholdUsd,
  }
}

function parseRuntimeBudgetEvaluateInput(value: unknown): RuntimeBudgetEvaluateInput {
  if (!isRecord(value)) {
    throw new Error('Invalid runtime budget evaluate payload')
  }
  const approvalId = value['approvalId']
  return {
    projectId: readRequiredString(value, 'projectId'),
    providerId: readRequiredString(value, 'providerId'),
    projectedCostUsd: readRequiredNumber(value, 'projectedCostUsd'),
    ...(typeof value.projectedCostKnown === 'boolean' ? { projectedCostKnown: value.projectedCostKnown } : {}),
    ...(typeof approvalId === 'string' && approvalId.trim() ? { approvalId: approvalId.trim() } : {}),
  }
}

function parseRuntimeBudgetApprovalInput(value: unknown): RuntimeBudgetApprovalInput {
  if (!isRecord(value)) {
    throw new Error('Invalid runtime budget approval payload')
  }
  const maxAdditionalCostUsd = readRequiredNumber(value, 'maxAdditionalCostUsd')
  if (maxAdditionalCostUsd <= 0) {
    throw new Error('Invalid maxAdditionalCostUsd')
  }
  return {
    projectId: readRequiredString(value, 'projectId'),
    providerId: readRequiredString(value, 'providerId'),
    requestedBy: readRequiredString(value, 'requestedBy'),
    maxAdditionalCostUsd,
    reason: readRequiredString(value, 'reason'),
    expiresAt: readRequiredString(value, 'expiresAt'),
  }
}

function parseTeamProjectCreateInput(value: unknown): TeamProjectCreateInput {
  if (!isRecord(value)) {
    throw new Error('Invalid project payload')
  }

  const slug = readRequiredString(value, 'slug')
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug)) {
    throw new Error('Invalid slug')
  }

  const defaultBranch = value['defaultBranch']
  const knowledgeBasePath = value['knowledgeBasePath']
  const testCommand = value['testCommand']

  return {
    name: readRequiredString(value, 'name'),
    slug,
    description: readRequiredString(value, 'description'),
    repository: readRequiredString(value, 'repository'),
    ...(typeof defaultBranch === 'string' && defaultBranch.trim()
      ? { defaultBranch: defaultBranch.trim() }
      : {}),
    ...(typeof knowledgeBasePath === 'string' && knowledgeBasePath.trim()
      ? { knowledgeBasePath: knowledgeBasePath.trim() }
      : {}),
    ...(typeof testCommand === 'string' ? { testCommand: testCommand.trim() } : {}),
  }
}

function parseDesktopPairingExchangeInput(value: unknown): DesktopPairingExchangeInput {
  if (!isRecord(value) || !hasSameStringSet(Object.keys(value), ['code'])) {
    throw new Error('Invalid desktop pairing payload')
  }

  return {
    code: readRequiredString(value, 'code'),
  }
}

function parseOrganizationPolicyInput(value: unknown): OrganizationEnforcementPolicy {
  if (!isRecord(value) || !isRecord(value['organizationPolicy'])) {
    throw new Error('Invalid enforcement policy payload')
  }

  const policy = value['organizationPolicy'] as OrganizationEnforcementPolicy
  validateEnforcementPolicy(policy)
  return policy
}

function toTestEvidence(summary: RemoteTestEvidenceSummary): TestEvidence {
  return {
    ...summary,
    cwd: '',
    stdout: '',
    stderr: '',
    redacted: true,
  }
}

function badRequest(message: string): ApiRouteResult {
  return {
    status: 400,
    body: {
      error: 'bad_request',
      message,
    },
  }
}

function unauthorized(message = 'Authentication required'): ApiRouteResult {
  return {
    status: 401,
    body: {
      error: 'unauthorized',
      message,
    },
  }
}

function forbidden(message: string): ApiRouteResult {
  return {
    status: 403,
    body: {
      error: 'forbidden',
      message,
    },
  }
}

function notFound(message: string): ApiRouteResult {
  return {
    status: 404,
    body: {
      error: 'not_found',
      message,
    },
  }
}

function conflict(message: string): ApiRouteResult {
  return {
    status: 409,
    body: {
      error: 'conflict',
      message,
    },
  }
}

function serviceUnavailable(message: string): ApiRouteResult {
  return {
    status: 503,
    body: {
      error: 'service_unavailable',
      message,
    },
  }
}

function parseRequestHostname(hostHeader: string | undefined): string | null {
  if (!hostHeader) return null
  try {
    const parsed = new URL(`http://${hostHeader}`)
    if (
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash
    ) {
      return null
    }
    return parsed.hostname.toLowerCase()
  } catch {
    return null
  }
}

async function acceptCanonicalRunEvidence<T>(upload: () => Promise<T>): Promise<ApiRouteResult> {
  try {
    return {
      status: 202,
      body: await upload(),
    }
  } catch (error) {
    if (
      error instanceof CanonicalRunRequiredError ||
      error instanceof RemoteChildSummaryConflictError
    ) {
      return conflict(error.message)
    }
    throw error
  }
}

async function acceptCanonicalRunSummary<T>(upload: () => Promise<T>): Promise<ApiRouteResult> {
  try {
    return {
      status: 202,
      body: await upload(),
    }
  } catch (error) {
    if (error instanceof RemoteRunSummaryConflictError) {
      return conflict(error.message)
    }
    throw error
  }
}

function createOAuthStateCookie(state: string, secure = false): string {
  return `devflow_oauth_state=${state}; HttpOnly${secure ? '; Secure' : ''}; SameSite=Lax; Path=/; Max-Age=600`
}

function clearOAuthStateCookie(secure = false): string {
  return `devflow_oauth_state=; HttpOnly${secure ? '; Secure' : ''}; SameSite=Lax; Path=/; Max-Age=0`
}

function filterRunsBundleForSession(bundle: RunsBundle, session: TeamSession): RunsBundle {
  const runs = bundle.runs.filter((run) => canAccessProject(session, run.projectId))
  const runIds = new Set(runs.map((run) => run.id))

  return {
    runs,
    artifacts: bundle.artifacts.filter((artifact) => runIds.has(artifact.runId)),
    events: bundle.events.filter((event) => runIds.has(event.runId)),
  }
}

function filterOverviewForSession(
  overview: TeamOverviewPayload,
  session: TeamSession,
): TeamOverviewPayload {
  const projects = overview.projects.filter((project) => canAccessProject(session, project.id))
  const projectIds = new Set(projects.map((project) => project.id))
  const runs = overview.runs.filter((run) => projectIds.has(run.projectId))
  const runIds = new Set(runs.map((run) => run.id))
  const projectCost = overview.projectCost.filter((rollup) => projectIds.has(rollup.key))
  const organizationPolicy =
    overview.enforcementPolicies.organizationPolicy.organizationId === session.organizationId
      ? overview.enforcementPolicies.organizationPolicy
      : createWarnOnlyDefaultPolicy({ organizationId: session.organizationId })
  const projectOverrides = overview.enforcementPolicies.projectOverrides.filter((override) =>
    projectIds.has(override.projectId),
  )

  return {
    projects,
    members: overview.members,
    runs,
    projectCost,
    ...(overview.budgetProjectCost ? { budgetProjectCost: overview.budgetProjectCost.filter(row => projectIds.has(row.key)) } : {}),
    ...(overview.modelCostRecovery ? { modelCostRecovery: overview.modelCostRecovery.filter(row => projectIds.has(row.projectId)) } : {}),
    memberCost: projects.length === overview.projects.length ? overview.memberCost : [],
    totalCost: formatCostRollup(projectCost),
    testEvidenceSummaries: overview.testEvidenceSummaries.filter((evidence) =>
      projectIds.has(evidence.projectId) && runIds.has(evidence.runId),
    ),
    agentReviews: overview.agentReviews.filter(
      (review) => projectIds.has(review.projectId) && runIds.has(review.runId),
    ),
    agentTraces: overview.agentTraces.filter((trace) => runIds.has(trace.runId)),
    agentTokenUsage: overview.agentTokenUsage.filter(
      (usage) => projectIds.has(usage.projectId) && runIds.has(usage.runId),
    ),
    agentProviders: overview.agentProviders,
    codingAgentSummaries: overview.codingAgentSummaries.filter((summary) =>
      projectIds.has(summary.projectId) && runIds.has(summary.runId),
    ),
    agentRuntimeSummaries: overview.agentRuntimeSummaries.filter((summary) =>
      projectIds.has(summary.projectId) && runIds.has(summary.runId),
    ),
    agentMemorySummaries: overview.agentMemorySummaries.filter((summary) =>
      projectIds.has(summary.projectId) && runIds.has(summary.runId),
    ),
    agentCoordinationSummaries: overview.agentCoordinationSummaries.filter((summary) =>
      projectIds.has(summary.projectId) && runIds.has(summary.runId),
    ),
    policyAwareDeliverySummaries: overview.policyAwareDeliverySummaries.filter(
      (summary) =>
        projectIds.has(summary.projectId) && (!summary.runId || runIds.has(summary.runId)),
    ),
    enforcementPolicies: {
      organizationPolicySource: overview.enforcementPolicies.organizationPolicy.organizationId === session.organizationId
        ? overview.enforcementPolicies.organizationPolicySource : 'default',
      organizationPolicy,
      projectOverrides,
      effectivePolicies: projects.map((project) => ({
        ...resolveEffectivePolicy(
          organizationPolicy,
          projectOverrides.find((override) => override.projectId === project.id) ?? null,
        ),
        projectId: project.id,
      })),
      gateOverrides: overview.enforcementPolicies.gateOverrides.filter((override) =>
        projectIds.has(override.projectId) && runIds.has(override.runId),
      ),
    },
    runtimeBudgetPolicies: overview.runtimeBudgetPolicies.filter((policy) =>
      projectIds.has(policy.projectId),
    ),
    runtimeBudgetApprovals: overview.runtimeBudgetApprovals.filter((approval) =>
      projectIds.has(approval.projectId),
    ),
  }
}

export async function resolveTeamRoute(
  method: string,
  pathname: string,
  repository: TeamRepository,
  options: ResolveTeamRouteOptions = {},
): Promise<ApiRouteResult | null> {
  if (pathname.startsWith('/api/auth/') || pathname === '/api/desktop/pairing/exchange') {
    const result = await dispatchTeamRoute(method, pathname, repository, options)
    if (result && result.status >= 400) {
      await repository.security.recordSecurityEvent({ eventType: 'auth_denied', orgId: 'system:anonymous', actorId: null,
        actorKind: 'anonymous', action: pathname, result: 'denied', reason: `HTTP ${result.status}` })
    }
    return result
  }
  const workRequest = await resolveWorkRequestRoute(method, pathname, repository, {
    body: options.body, principal: options.principal ?? null,
  })
  if (workRequest) return workRequest
  const projectRoute = pathname.match(/^\/api\/(?:team\/|desktop\/)?projects\/([^/]+)\/(.+)$/)
  const gate = pathname === '/api/gates/override' || pathname.endsWith('/gate-commands') && method === 'POST'
  const memory = projectRoute?.[2] === 'memory-bank' && ['POST', 'GET'].includes(method)
  const body = isRecord(options.body) ? options.body : {}
  const historicalQuote = pathname === '/api/runtime/model-calls/history' && isRecord(body.quote) ? body.quote : null
  let projectId: string | null
  try {
    projectId = projectRoute ? decodeURIComponent(projectRoute[1]!) :
      method === 'GET' ? options.searchParams?.get('projectId') ?? null :
      typeof historicalQuote?.projectId === 'string' ? historicalQuote.projectId :
      typeof body.projectId === 'string' ? body.projectId : options.searchParams?.get('projectId') ?? null
  } catch { return badRequest('Invalid project path') }

  // HTTP always supplies an explicit principal (including null). In-process callers
  // historically supply an already authenticated session as the only argument.
  const principal = options.principal === undefined && options.session
    ? { session: options.session, authentication: { kind: 'development_header' as const, tokenRecordId: null } } : options.principal
  const known = projectRoute || /^\/api\/(runs(?:\/|$)|team\/(overview|projects)$|skills$|mcp$|runtime\/|sync\/|agent\/|enforcement\/|gates\/|desktop\/gate-command)/.test(pathname)
  if (!known) return null
  const orgAdmin = method !== 'GET' && ['/api/team/projects', '/api/enforcement/policy', '/api/agent/providers'].includes(pathname)
  const action: TenantAction = memory ? 'memory_bank_resolve' : orgAdmin ? 'org_admin' : gate ? 'gate_decide' :
    method === 'GET' ? 'read' : pathname.startsWith('/api/runtime/') ? 'budget_write' : 'write'
  try {
    const policy = pathname === '/api/enforcement/policy' && method === 'PUT' && isRecord(body.organizationPolicy)
      ? body.organizationPolicy : null
    const verified = await authorizeProjectAction(repository.security, principal, projectId, action,
      typeof policy?.organizationId === 'string' ? { targetOrgId: policy.organizationId } : {})
    const current = restrictPrincipal(principal!, verified)
    const gateResource = pathname.match(/^\/api\/desktop\/(gate-commands|gate-command-receipts)\/([^/]+)\/(receipts|acknowledgements)$/)
    const runTarget = method === 'DELETE' && pathname.startsWith('/api/runs/') ? pathname.slice('/api/runs/'.length) :
      method === 'GET' && pathname === '/api/agent/reviews' ? options.searchParams?.get('runId') : null
    if (runTarget) {
      let runId
      try { runId = decodeURIComponent(runTarget).trim() } catch { return badRequest('Invalid runId') }
      const scope = await repository.security.resourceScope(verified.orgId, 'run', runId)
      if (scope) await authorizeProjectAction(repository.security, current, scope.projectId, action, { targetOrgId: scope.orgId })
    }
    if (gateResource && method === 'POST') {
      let resourceId
      try { resourceId = decodeURIComponent(gateResource[2]!) } catch { return badRequest('Invalid Gate Command identifier') }
      const scope = await repository.security.resourceScope(verified.orgId, gateResource[1] === 'gate-commands' ? 'gate' : 'receipt', resourceId)
      if (!scope) return notFound('Gate Command unavailable')
      await authorizeProjectAction(repository.security, current, scope.projectId, 'write', { targetOrgId: scope.orgId })
      projectId = scope.projectId
    }
    if (memory && projectId !== null) {
      const queryScopes = options.searchParams?.getAll('scope') ?? []
      const scope = Object.hasOwn(body, 'scope') ? body.scope : queryScopes[0] ?? 'project'
      let bankId: string
      try {
        const keys = [...Object.keys(body), ...(options.searchParams?.keys() ?? [])]
        if ((options.body !== undefined && (!isRecord(options.body) || Array.isArray(options.body))) ||
            keys.some(key => key !== 'scope') || queryScopes.length > 1 ||
            (queryScopes.length === 1 && scope !== queryScopes[0]) || (scope !== 'project' && scope !== 'user')) {
          throw new Error('Only a project or user scope may be requested')
        }
        bankId = resolveTenantMemoryBank({ orgId: verified.orgId, projectId, userId: verified.actorId, scope })
      } catch (error) {
        await repository.security.recordSecurityEvent(auditForPrincipal(current, action, 'memory_bank_rejected', 'denied', 'Invalid memory bank scope', projectId))
        return badRequest(error instanceof Error ? error.message : 'Invalid scope')
      }
      await repository.security.recordSecurityEvent(auditForPrincipal(current, action, 'memory_bank_resolved', 'allowed', 'Scoped bank resolved', projectId))
      return { status: 200, body: { bankId, scope, orgId: verified.orgId, projectId } }
    }
    const response = await dispatchTeamRoute(method, pathname, repository, { ...options, session: current.session,
      ...(options.principal ? { principal: current } : {}) })
    if (gate && response && response.status >= 400) {
      await repository.security.recordSecurityEvent(auditForPrincipal(current, action, 'gate_decision', 'denied', `HTTP ${response.status}`, projectId))
    }
    if (response?.status === 401 || response?.status === 403) {
      await repository.security.recordSecurityEvent(auditForPrincipal(current, action, 'auth_denied', 'denied', `HTTP ${response.status}`, projectId))
    }
    return response
  } catch (error) {
    if (error instanceof TenantAccessError) return error.response()
    throw error
  }
}

async function dispatchTeamRoute(
  method: string,
  pathname: string,
  repository: TeamRepository,
  options: ResolveTeamRouteOptions = {},
): Promise<ApiRouteResult | null> {
  if (
    method === 'POST' &&
    pathname === '/api/auth/local/start' &&
    options.localAuth?.enabled === true
  ) {
    if (!options.auth) {
      return serviceUnavailable('Local development authentication is unavailable')
    }
    if (options.body !== undefined) {
      return badRequest('Local development sign-in requires an empty request body')
    }

    const webOrigin = new URL(options.localAuth.webAppUrl).origin
    const webHostname = new URL(webOrigin).hostname.toLowerCase()
    const requestHostname = parseRequestHostname(options.localAuth.requestHost)
    const requestContentType = options.localAuth.requestContentType
      ?.split(';', 1)[0]
      ?.trim()
      .toLowerCase()
    if (
      !options.localAuth.requestOrigin ||
      options.localAuth.requestOrigin !== webOrigin ||
      requestContentType !== 'application/x-www-form-urlencoded' ||
      !requestHostname ||
      !isLoopbackHost(requestHostname) ||
      requestHostname !== webHostname
    ) {
      return forbidden(
        'Local development sign-in requires an empty form from the configured loopback Web origin',
      )
    }

    const result = await repository.resolveOrBootstrapLocalDevelopmentIdentity()
    if (result.status === 'blocked') {
      return {
        status: 409,
        body: {
          error: 'organization_exists',
          message: 'Local development identity cannot bootstrap into an existing organization',
        },
      }
    }

    await repository.security.recordSecurityEvent({ eventType: 'login', orgId: result.identity.user.organizationId,
      actorId: result.identity.user.id, actorKind: 'session_cookie', action: 'login', result: 'allowed', reason: 'Local login' })
    const redirectTo = new URL('/', webOrigin).toString()
    return {
      status: 303,
      headers: {
        location: redirectTo,
        'set-cookie': createSessionCookie(
          { authAccountId: result.identity.authAccount.id },
          options.auth.sessionSecret,
          { secure: options.auth.secureCookies === true },
        ),
      },
      body: { redirectTo },
    }
  }

  if (method === 'GET' && pathname === '/api/auth/github/start') {
    if (!options.githubOAuth || !options.auth) {
      return badRequest('GitHub OAuth is not configured')
    }

    const state = options.auth.createState?.() ?? randomUUID()
    const redirectTo = options.githubOAuth.createAuthorizationUrl({ state })
    return {
      status: 302,
      headers: {
        location: redirectTo,
        'set-cookie': createOAuthStateCookie(
          state,
          options.auth.secureCookies === true,
        ),
      },
      body: { redirectTo },
    }
  }

  if (method === 'GET' && pathname === '/api/auth/github/callback') {
    if (!options.githubOAuth || !options.auth) {
      return badRequest('GitHub OAuth is not configured')
    }

    const code = options.searchParams?.get('code')?.trim()
    const state = options.searchParams?.get('state')?.trim()
    if (!code || !state || options.cookies?.['devflow_oauth_state'] !== state) {
      return badRequest('Invalid GitHub OAuth callback')
    }

    const profile = await options.githubOAuth.exchangeCodeForProfile({ code })
    const result = await repository.resolveOrBootstrapGitHubIdentity(profile)
    if (result.status === 'blocked') {
      return forbidden('GitHub account is not linked to this organization')
    }

    await repository.security.recordSecurityEvent({ eventType: 'login', orgId: result.identity.user.organizationId,
      actorId: result.identity.user.id, actorKind: 'session_cookie', action: 'login', result: 'allowed', reason: 'GitHub login' })
    const sessionCookie = createSessionCookie(
      { authAccountId: result.identity.authAccount.id, organizationId: result.identity.user.organizationId },
      options.auth.sessionSecret,
      { secure: options.auth.secureCookies === true },
    )
    const redirectTo = options.postAuthRedirectUrl ?? '/'

    return {
      status: 302,
      headers: {
        location: redirectTo,
        'set-cookie': [
          sessionCookie,
          clearOAuthStateCookie(options.auth.secureCookies === true),
        ],
      },
      body: { redirectTo },
    }
  }

  if (method === 'POST' && pathname === '/api/auth/logout') {
    return {
      status: 204,
      headers: {
        'set-cookie': clearSessionCookie({
          secure: options.auth?.secureCookies === true,
        }),
      },
      body: null,
    }
  }

  if (method === 'GET' && pathname === '/api/auth/session') {
    if (!options.principal) {
      return unauthorized()
    }
    if (options.principal.authentication.kind !== 'session_cookie') {
      return forbidden('A browser session is required')
    }

    const { session } = options.principal
    if (!('authAccountId' in session)) {
      return unauthorized()
    }
    const identity = await repository.getAuthenticatedIdentityByAuthAccountId(
      session.authAccountId,
      session.organizationId,
    )
    if (!identity) {
      return unauthorized()
    }

    return {
      status: 200,
      body: {
        user: {
          id: identity.user.id,
          name: identity.user.name,
          role: identity.user.role,
        },
        authentication: {
          provider: identity.authAccount.provider,
          providerAccountId: identity.authAccount.providerAccountId,
        },
        projectMemberships: identity.projectMemberships,
      },
    }
  }

  const gateCommandResult = await resolveGateCommandRoute(method, pathname, repository, {
    body: options.body,
    ...(options.principal !== undefined ? { principal: options.principal } : {}),
  })
  if (gateCommandResult) {
    return gateCommandResult
  }

  if (method === 'GET' && pathname === '/api/runs') {
    if (!options.session) {
      return unauthorized()
    }

    return {
      status: 200,
      body: filterRunsBundleForSession(
        await repository.getRunsBundle(options.session),
        options.session,
      ),
    }
  }

  if (method === 'DELETE' && pathname.startsWith('/api/runs/')) {
    if (!options.session) {
      return unauthorized()
    }

    const rawRunId = pathname.slice('/api/runs/'.length)
    const runId = decodeURIComponent(rawRunId).trim()
    if (!runId) {
      return badRequest('Invalid runId')
    }

    const bundle = await repository.getRunsBundle(options.session)
    const run = bundle.runs.find((candidate) => candidate.id === runId)
    if (!run) {
      return notFound(`Run not found: ${runId}`)
    }

    if (!canAccessProject(options.session, run.projectId)) {
      return forbidden('Project access required')
    }

    if (!canSyncProject(options.session, run.projectId, 'lead')) {
      return forbidden('Project role lead required')
    }

    const result = await repository.deleteRun(runId, options.session)
    if (!result.deleted) {
      return conflict(result.message)
    }

    return {
      status: 200,
      body: result,
    }
  }

  if (method === 'GET' && pathname === '/api/team/overview') {
    if (!options.session) {
      return unauthorized()
    }

    return {
      status: 200,
      body: filterOverviewForSession(
        await repository.getTeamOverview(options.session),
        options.session,
      ),
    }
  }

  if (method === 'POST' && pathname === '/api/team/projects') {
    if (!options.session) {
      return unauthorized()
    }

    if (options.session.role !== 'owner') {
      return forbidden('Organization owner role required')
    }

    let input: TeamProjectCreateInput
    try {
      input = parseTeamProjectCreateInput(options.body)
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : 'Invalid project payload')
    }

    return {
      status: 201,
      body: await repository.createProject(input, options.session),
    }
  }

  const projectPairingMatch = pathname.match(/^\/api\/team\/projects\/([^/]+)\/pairing-codes$/)
  if (method === 'POST' && projectPairingMatch) {
    if (!options.session) {
      return unauthorized()
    }

    if (options.principal?.authentication.kind !== 'session_cookie') {
      return forbidden('Signed browser session required')
    }

    const projectId = decodeURIComponent(projectPairingMatch[1] ?? '')
    if (!projectId) {
      return badRequest('Invalid projectId')
    }

    const overview = await repository.getTeamOverview(options.session)
    if (!overview.projects.some((project) => project.id === projectId)) {
      return notFound('Project not found')
    }
    if (!getProjectMembershipRole(options.session, projectId)) {
      return forbidden('Active project membership required')
    }

    try {
      return {
        status: 201,
        body: await repository.createDesktopPairingCode({ projectId }, options.session),
      }
    } catch (error) {
      if (error instanceof TeamProjectScopeError) {
        return notFound('Project not found')
      }
      throw error
    }
  }

  const revokePairingMatch = pathname.match(
    /^\/api\/team\/projects\/([^/]+)\/pairing-codes\/([^/]+)$/,
  )
  if (method === 'DELETE' && revokePairingMatch) {
    if (!options.session) {
      return unauthorized()
    }
    if (options.principal?.authentication.kind !== 'session_cookie') {
      return forbidden('Signed browser session required')
    }
    const projectId = decodeURIComponent(revokePairingMatch[1] ?? '')
    const pairingCodeId = decodeURIComponent(revokePairingMatch[2] ?? '')
    if (!projectId || !pairingCodeId) {
      return badRequest('Invalid pairing code scope')
    }
    if (!getProjectMembershipRole(options.session, projectId)) {
      return forbidden('Active project membership required')
    }
    const revoked = await repository.revokeDesktopPairingCode(
      { projectId, pairingCodeId },
      options.session,
    )
    return revoked
      ? { status: 200, body: { revoked: true } }
      : notFound('Pairing code not found')
  }

  const revokeDesktopTokenMatch = pathname.match(
    /^\/api\/team\/projects\/([^/]+)\/desktop-tokens\/([^/]+)$/,
  )
  if (method === 'DELETE' && revokeDesktopTokenMatch) {
    if (!options.session || !options.principal) {
      return unauthorized()
    }
    const authentication = options.principal.authentication
    if (
      authentication.kind !== 'session_cookie' &&
      authentication.kind !== 'desktop_bearer'
    ) {
      return forbidden('Signed session required')
    }
    const projectId = decodeURIComponent(revokeDesktopTokenMatch[1] ?? '')
    const tokenId = decodeURIComponent(revokeDesktopTokenMatch[2] ?? '')
    if (!projectId || !tokenId) {
      return badRequest('Invalid Desktop token scope')
    }
    if (!getProjectMembershipRole(options.session, projectId)) {
      return forbidden('Active project membership required')
    }
    if (
      authentication.kind === 'desktop_bearer' &&
      authentication.tokenRecordId !== tokenId
    ) {
      return forbidden('Desktop tokens may revoke only themselves')
    }
    const revoked = await repository.revokeDesktopToken(
      { projectId, tokenId },
      options.session,
    )
    return revoked
      ? { status: 200, body: { revoked: true } }
      : notFound('Desktop token not found')
  }

  if (method === 'POST' && pathname === '/api/desktop/pairing/exchange') {
    let input: DesktopPairingExchangeInput
    try {
      input = parseDesktopPairingExchangeInput(options.body)
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : 'Invalid desktop pairing payload')
    }

    try {
      const issued = await repository.exchangeDesktopPairingCode(input)
      await repository.security.recordSecurityEvent({ eventType: 'login', orgId: issued.organizationId, actorId: issued.userId,
        actorKind: 'desktop_bearer', projectId: issued.projectId, action: 'desktop_pairing', result: 'allowed', reason: 'Desktop paired' })
      return { status: 201, body: issued }
    } catch (error) {
      if (!(error instanceof DesktopPairingExchangeError)) throw error
      return { status: 401, body: { error: 'unauthorized', reasonCode: error.code,
        message: 'Desktop pairing code was rejected. Generate a new code.' } }
    }
  }

  if (method === 'GET' && pathname === '/api/skills') {
    if (!options.session) {
      return unauthorized()
    }

    return {
      status: 200,
      body: { skills: await repository.getSkills(options.session) },
    }
  }

  if (method === 'GET' && pathname === '/api/mcp') {
    if (!options.session) {
      return unauthorized()
    }

    return {
      status: 200,
      body: { servers: await repository.getMcpServers(options.session) },
    }
  }

  if (method === 'GET' && pathname === '/api/enforcement/policy') {
    if (!options.session) {
      return unauthorized()
    }

    const projectId = options.searchParams?.get('projectId')
    if (!projectId) {
      return badRequest('Invalid projectId')
    }

    if (!canAccessProject(options.session, projectId)) {
      return forbidden('Project access required')
    }

    return {
      status: 200,
      body: await repository.getEnforcementPolicy(projectId, options.session),
    }
  }

  if (method === 'PUT' && pathname === '/api/enforcement/policy') {
    if (!options.session) {
      return unauthorized()
    }

    if (options.session.role !== 'owner') {
      return forbidden('Organization owner role required')
    }

    let policy: OrganizationEnforcementPolicy
    try {
      policy = parseOrganizationPolicyInput(options.body)
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : 'Invalid enforcement policy payload')
    }

    if (policy.organizationId !== options.session.organizationId) {
      return forbidden('Organization policy must match the authenticated organization')
    }

    let expected: EnforcementPolicyRevision | undefined
    if (isRecord(options.body) && options.body['expectedPolicy'] !== undefined) {
      const value = options.body['expectedPolicy']
      if (!isRecord(value) || typeof value['id'] !== 'string' || !value['id'] ||
        !Number.isSafeInteger(value['version']) || Number(value['version']) < 1 || typeof value['updatedAt'] !== 'string') {
        return badRequest('Invalid expected policy revision')
      }
      expected = { id: value['id'], version: Number(value['version']), updatedAt: value['updatedAt'] }
    }
    try {
      return { status: 200, body: expected
        ? await repository.saveEnforcementPolicy(policy, options.session, expected)
        : await repository.saveEnforcementPolicy(policy, options.session) }
    } catch (error) {
      if (error instanceof EnforcementPolicyConflictError) return conflict(error.message)
      throw error
    }
  }

  if (method === 'POST' && pathname === '/api/enforcement/evaluate') {
    if (!options.session) {
      return unauthorized()
    }

    let input: EnforcementEvaluateInput
    try {
      input = parseEnforcementEvaluateInput(options.body)
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : 'Invalid enforcement evaluate payload')
    }

    try {
      const { decision } = await evaluateTeamGateEnforcement(repository, options.session, input)
      return { status: 200, body: decision }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to evaluate enforcement'
      return message.includes('access') ? forbidden(message) : badRequest(message)
    }
  }

  if (method === 'POST' && pathname === '/api/gates/override') {
    if (!options.session) {
      return unauthorized()
    }

    let input: GateOverrideInput
    try {
      input = parseGateOverrideInput(options.body)
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : 'Invalid gate override payload')
    }

    try {
      const { run, node, decision } = await evaluateTeamGateEnforcement(repository, options.session, input)
      if (decision.policyVersion !== input.policyVersion) {
        return forbidden('Policy version is stale; re-evaluate before overriding')
      }
      const canonicalBlockedReasonIds = decision.blockingReasons.map((reason) => reason.id)
      if (!hasSameStringSet(input.blockedReasonIds, canonicalBlockedReasonIds)) {
        return forbidden('Gate blockers changed; re-evaluate before overriding')
      }
      const reason = redactSecrets(redactLocalAbsolutePaths(input.reason).value).value
      const projectRole = getProjectMembershipRole(options.session, input.projectId)
      if (!projectRole) {
        return forbidden('Lead override is not allowed for this Gate')
      }

      if (!canOverrideBlockedGate({
        userRole: projectRole,
        userId: options.session.userId,
        run,
        node,
        enforcement: decision,
        reason,
      })) {
        return forbidden('Lead override is not allowed for this Gate')
      }

      const timestamp = new Date().toISOString()
      const override: GateOverrideDecision = {
        id: `gate-override-${input.runId}-${input.nodeId}-${timestamp}`,
        runId: input.runId,
        nodeId: input.nodeId,
        projectId: input.projectId,
        userId: options.session.userId,
        role: projectRole,
        reason,
        blockedReasonIds: [...canonicalBlockedReasonIds].sort(),
        policyVersion: input.policyVersion,
        provisional: false,
        status: 'accepted',
        createdAt: timestamp,
      }

      return {
        status: 201,
        body: await repository.saveGateOverride(override, options.session),
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Unable to save gate override'
      return message.includes('access') ? forbidden(message) : badRequest(message)
    }
  }

  if (method === 'GET' && pathname === '/api/runtime/budget-policy') {
    if (!options.session) {
      return unauthorized()
    }
    const projectId = options.searchParams?.get('projectId') ?? ''
    if (!projectId) {
      return badRequest('Invalid projectId')
    }
    if (!canAccessProject(options.session, projectId)) {
      return forbidden('Project access required')
    }

    return {
      status: 200,
      body: {
        policy: await repository.getRuntimeBudgetPolicy(projectId, options.session),
      },
    }
  }

  if (method === 'PUT' && pathname === '/api/runtime/budget-policy') {
    if (!options.session) {
      return unauthorized()
    }
    let input: RuntimeBudgetPolicyInput
    try {
      input = parseRuntimeBudgetPolicyInput(options.body)
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : 'Invalid runtime budget policy payload')
    }
    if (!canSyncProject(options.session, input.projectId, 'lead')) {
      return forbidden('Project role lead required')
    }
    const policy: RuntimeBudgetPolicy = {
      projectId: input.projectId,
      enabled: input.enabled,
      monthlyLimitUsd: input.monthlyLimitUsd,
      warningThresholdUsd: input.warningThresholdUsd,
      currency: 'USD',
      updatedAt: new Date().toISOString(),
    }

    try {
      return { status: 200, body: await repository.saveRuntimeBudgetPolicy(policy, options.session) }
    } catch (error) {
      if (error instanceof TeamProjectScopeError) return forbidden(error.message)
      throw error
    }
  }

  if (pathname === '/api/runtime/model-costs' && method === 'GET') {
    if (!options.session) return unauthorized()
    const projectId = options.searchParams?.get('projectId') ?? ''
    if (!canAccessProject(options.session, projectId)) return forbidden('Project access required')
    const overview = await repository.getTeamOverview(options.session)
    const recovery = overview.modelCostRecovery?.find(row => row.projectId === projectId)
    return recovery ? { status: 200, body: recovery } : forbidden('Project scope mismatch')
  }

  if (method === 'POST' && pathname === '/api/runtime/model-costs/reconcile') {
    if (!options.session) return unauthorized()
    try {
      const input = parseModelCostReconciliation(options.body)
      if (!canSyncProject(options.session, input.projectId, 'lead')) return forbidden('Project role lead required')
      return { status: 200, body: await repository.reconcileModelCost(input, options.session) }
    } catch (error) {
      if (error instanceof ModelCostVersionConflict) return conflict(error.message)
      return badRequest(error instanceof Error ? error.message : '费用核对失败。')
    }
  }

  if (method === 'POST' && pathname === '/api/runtime/model-costs/retry') {
    if (!options.session) return unauthorized()
    const body = options.body as { projectId?: unknown } | null
    if (!body || typeof body.projectId !== 'string' || Object.keys(body).some(key => key !== 'projectId')) return badRequest('Invalid recovery scope')
    if (!canSyncProject(options.session, body.projectId, 'member')) return forbidden('Project role member required')
    const receipts = []
    for (const settlement of await repository.listPendingModelCallSettlements(body.projectId, options.session)) {
      receipts.push(await repository.settleModelCall(settlement, options.session))
    }
    return { status: 200, body: { receipts } }
  }

  if (method === 'POST' && (pathname === '/api/runtime/model-budget-continuations/prepare' || pathname === '/api/runtime/model-budget-continuations/confirm')) {
    if (!options.session) return unauthorized()
    try {
      if (pathname.endsWith('/prepare')) {
        const quote = parseModelCallQuote(options.body)
        if (!canSyncProject(options.session, quote.projectId, 'member')) return forbidden('Project member required')
        return { status: 200, body: await repository.prepareModelBudgetContinuation(quote, options.session) }
      }
      const body = options.body as Record<string, unknown>
      if (!body || typeof body !== 'object' || Object.keys(body).some(key => !['id', 'projectId', 'expectedVersion'].includes(key)) ||
        typeof body.id !== 'string' || body.id.length > 160 || typeof body.projectId !== 'string' || body.projectId.length > 160 ||
        typeof body.expectedVersion !== 'string' || !/^[a-f0-9]{64}$/.test(body.expectedVersion)) return badRequest('Invalid continuation confirmation')
      if (!canSyncProject(options.session, body.projectId, 'lead')) return forbidden('Project Lead or Owner required')
      return { status: 200, body: await repository.confirmModelBudgetContinuation({ id: body.id, projectId: body.projectId, expectedVersion: body.expectedVersion }, options.session) }
    } catch (error) { return badRequest(error instanceof Error ? error.message : 'Continuation unavailable') }
  }

  if(method==='POST' && pathname==='/api/runtime/model-calls/history') {
    if(!options.session)return unauthorized()
    try {
      const body=options.body as {quote:unknown;settlement:unknown}
      const quote=parseModelCallQuote(body.quote), settlement=parseModelCallSettlement(body.settlement)
      if(!canSyncProject(options.session,quote.projectId,'member'))return forbidden('Project role member required')
      if(!quote.id.startsWith('legacy-chat-') || quote.id!==settlement.id || quote.projectId!==settlement.projectId || quote.approvalId || Date.parse(quote.createdAt)>Date.now())return badRequest('Invalid historical usage')
      const receipt = await repository.importHistoricalModelCall({quote,settlement},options.session)
      return {status:200,body:{accepted:true,...receipt}}
    }catch(error){return badRequest(error instanceof Error?error.message:'Invalid historical usage')}
  }

  if (method === 'POST' && (pathname === '/api/runtime/model-calls/reserve' || pathname === '/api/runtime/model-calls/settle')) {
    if (!options.session) return unauthorized()
    try {
      const reserve=pathname.endsWith('/reserve')
      const input=reserve ? parseModelCallQuote(options.body) : parseModelCallSettlement(options.body)
      if (!canSyncProject(options.session,input.projectId,'member')) return forbidden('Project role member required')
      if (reserve) return {status:200,body:await repository.reserveModelCall({...parseModelCallQuote(input),createdAt:new Date().toISOString()},options.session)}
      const receipt = await repository.settleModelCall(parseModelCallSettlement(input),options.session)
      return {status:200,body:{accepted:true,...receipt}}
    } catch(error) { return badRequest(error instanceof Error ? error.message : 'Model call budget unavailable') }
  }

  if (method === 'POST' && pathname === '/api/runtime/budget/evaluate') {
    if (!options.session) {
      return unauthorized()
    }
    let input: RuntimeBudgetEvaluateInput
    try {
      input = parseRuntimeBudgetEvaluateInput(options.body)
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : 'Invalid runtime budget evaluate payload')
    }
    if (!canAccessProject(options.session, input.projectId)) {
      return forbidden('Project access required')
    }
    const [overview, policy, approvals] = await Promise.all([
      repository.getTeamOverview(options.session),
      repository.getRuntimeBudgetPolicy(input.projectId, options.session),
      repository.listRuntimeBudgetApprovals({ projectId: input.projectId }, options.session),
    ])
    const projectCost = (overview.budgetProjectCost ?? overview.projectCost).find((rollup) => rollup.key === input.projectId)
    const currentSpendUsd = projectCost?.costUsd ?? 0
    if (policy?.enabled && (projectCost?.unknownCostCount ?? 0) > 0) {
      return {
        status: 200,
        body: {
          status: 'unavailable',
          blocksRun: true,
          currentSpendUsd,
          projectedCostUsd: input.projectedCostUsd,
          continuationEligible: true,
          reason: '历史费用待确认；可以查看当前操作的继续授权，原记录仍保持未知。',
        } satisfies BudgetGuardDecision,
      }
    }
    const approval = input.approvalId
      ? approvals.find((candidate) => candidate.id === input.approvalId) ?? null
      : null

    return {
      status: 200,
      body: evaluateRuntimeBudgetGuard({
        projectId: input.projectId,
        providerId: input.providerId,
        policy,
        currentSpendUsd,
        projectedCostUsd: input.projectedCostUsd,
        ...(input.projectedCostKnown === undefined ? {} : { projectedCostKnown: input.projectedCostKnown }),
        requestedBy: options.session.userId,
        approval,
        now: new Date().toISOString(),
      }),
    }
  }

  if (method === 'POST' && pathname === '/api/runtime/budget-approvals') {
    if (!options.session) {
      return unauthorized()
    }
    let input: RuntimeBudgetApprovalInput
    try {
      input = parseRuntimeBudgetApprovalInput(options.body)
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : 'Invalid runtime budget approval payload')
    }
    if (!canSyncProject(options.session, input.projectId, 'lead')) {
      return forbidden('Project role lead required')
    }
    const approval: RuntimeBudgetApproval = {
      id: `runtime-budget-approval-${input.projectId}-${Date.now()}`,
      projectId: input.projectId,
      requestedBy: input.requestedBy,
      approvedBy: options.session.userId,
      role: options.session.role,
      providerId: input.providerId,
      maxAdditionalCostUsd: input.maxAdditionalCostUsd,
      reason: input.reason,
      status: 'approved',
      createdAt: new Date().toISOString(),
      expiresAt: input.expiresAt,
    }

    try {
      return { status: 201, body: await repository.saveRuntimeBudgetApproval(approval, options.session) }
    } catch (error) {
      if (error instanceof TeamProjectScopeError) return forbidden(error.message)
      throw error
    }
  }

  if (method === 'GET' && pathname === '/api/agent/providers') {
    if (!options.session) {
      return unauthorized()
    }

    return {
      status: 200,
      body: {
        providers: await repository.listAgentProviders(options.session),
      },
    }
  }

  if (method === 'POST' && pathname === '/api/agent/providers') {
    if (!options.session) {
      return unauthorized()
    }

    if (options.session.role !== 'owner') {
      return forbidden('Organization owner role required')
    }

    let input: AgentProviderCredentialInput
    try {
      input = parseProviderCredential(options.body)
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : 'Invalid provider credential payload')
    }

    const providerId = input.providerId ?? createGeneratedAgentProviderId(randomUUID())
    try {
      assertAgentProviderNameAvailable({
        name: input.name,
        providers: await repository.listAgentProviders(options.session),
        ...(input.providerId ? { providerId } : {}),
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Invalid provider name'
      return message === 'Provider name already exists.' ? conflict(message) : badRequest(message)
    }

    const metadata: ProviderCredentialMetadata = {
      providerId,
      name: input.name,
      model: input.model,
      ...(input.baseUrl ? { baseUrl: input.baseUrl } : {}),
      maskedCredential: maskAgentCredential(input.apiKey),
      updatedAt: new Date().toISOString(),
    }

    return {
      status: 201,
      body: await repository.saveAgentProviderCredential(
        metadata,
        encryptAgentCredential(input.apiKey),
        options.session,
      ),
    }
  }

  if (method === 'GET' && pathname === '/api/agent/reviews') {
    if (!options.session) {
      return unauthorized()
    }

    const session = options.session
    const runId = options.searchParams?.get('runId')?.trim() || undefined
    const bundle = await repository.getRunsBundle(session)
    const visibleRuns = new Map(
      bundle.runs
        .filter((run) => canAccessProject(session, run.projectId))
        .map((run) => [run.id, run]),
    )
    let targetRun: WorkflowRun | undefined
    if (runId) {
      targetRun = visibleRuns.get(runId)
      if (!targetRun) {
        return notFound('Run not found')
      }
    }

    const reviews = await repository.listAgentReviews(runId ? { runId } : {}, session)
    return {
      status: 200,
      body: {
        reviews: reviews.filter((review) => {
          const visibleRun = visibleRuns.get(review.runId)
          return Boolean(
            visibleRun &&
              visibleRun.projectId === review.projectId &&
              (!targetRun || visibleRun.id === targetRun.id),
          )
        }),
      },
    }
  }

  if (method === 'POST' && pathname === '/api/agent/knowledge-review') {
    if (!options.session) {
      return unauthorized()
    }

    let input: KnowledgeReviewInput
    try {
      input = parseKnowledgeReviewInput(options.body)
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : 'Invalid Gate Review payload')
    }

    if (!canSyncProject(options.session, input.projectId, 'member')) {
      return forbidden('Project role member required')
    }

    const [bundle, overview, enforcementPolicy] = await Promise.all([
      repository.getRunsBundle(options.session),
      repository.getTeamOverview(options.session),
      repository.getEnforcementPolicy(input.projectId, options.session),
    ])
    const run = bundle.runs.find((candidate) => candidate.id === input.runId)
    if (!run || run.projectId !== input.projectId || !canAccessProject(options.session, run.projectId)) {
      return forbidden('Project access required')
    }

    const node = run.nodes.find((candidate) => candidate.id === input.nodeId)
    if (!node) {
      return badRequest(`Run node not found: ${input.nodeId}`)
    }
    if (node.id !== run.currentNodeId) {
      return badRequest('Knowledge-Grounded Gate Review requires the current Run node.')
    }
    if (node.kind !== 'gate' && node.kind !== 'acceptance') {
      return badRequest('Knowledge-Grounded Gate Review requires a Gate or Acceptance node.')
    }
    if (node.status !== 'running' && node.status !== 'blocked') {
      return badRequest('Knowledge-Grounded Gate Review requires a running or blocked node.')
    }

    const providerId = input.providerId?.trim()
    if (!providerId) {
      return badRequest('Gate Review provider is not configured. Save a provider credential before running Gate Review.')
    }

    const provider: AgentProvider | null = providerId === 'fake-knowledge-review'
      ? (() => {
          if (!isFakeRuntimeEnabled()) {
            return null
          }

          return createFakeAgentProvider()
        })()
      : (() => {
          const configuredProvider = overview.agentProviders.find(
            (candidate) => candidate.id === providerId && candidate.kind === 'openai-compatible',
          )
          if (!configuredProvider) {
            return null
          }

          return {
            id: configuredProvider.id,
            name: configuredProvider.name,
            model: configuredProvider.model,
            ...reviewProviderCapabilities(configuredProvider),
            async reviewKnowledge(providerInput) {
              const credential = await repository.getAgentProviderCredential(providerId, options.session!)
              if (!credential) {
                throw new AgentProviderRequestError({code:'unknown_provider_failure',sanitizedCause:'credential_unavailable',deliveryState:'not_sent',billingState:'not_incurred',retryable:true})
              }
              if (credential.metadata.model !== configuredProvider.model) {
                throw new AgentProviderRequestError({code:'unknown_provider_failure',sanitizedCause:'provider_configuration_changed',deliveryState:'not_sent',billingState:'not_incurred',retryable:true})
              }

              return governAgentProvider(createOpenAiCompatibleAgentProvider({
                id: credential.metadata.providerId,
                name: 'OpenAI Compatible',
                model: credential.metadata.model,
                ...(credential.metadata.baseUrl ? { baseUrl: credential.metadata.baseUrl } : {}),
                apiKey: decryptAgentCredential(credential.encryptedSecret),
                ...(credential.metadata.thinking ? { thinking: credential.metadata.thinking } : {}),
              }),input.projectId,{
                pending: (projectId) => repository.listPendingModelCallSettlements(projectId, options.session!),
                persist: (settlement, metadata) => repository.persistModelCallSettlement(settlement, options.session!, metadata?.final),
                reserve: (quote) => repository.reserveModelCall(quote, options.session!),
                settle: async (settlement) => { await repository.settleModelCall(settlement, options.session!) },
              },input.runtimeBudgetApprovalId).reviewKnowledge(providerInput)
            },
          }
        })()
    if (!provider) {
      return providerId === 'fake-knowledge-review'
        ? badRequest('Fake Gate Review requires DEVFLOW_ENABLE_FAKE_RUNTIME=true.')
        : badRequest(`Agent provider credential not found: ${providerId}`)
    }
    let context
    try {
      context = await buildAgentReviewContext({
        run,
        node,
        artifacts: bundle.artifacts.filter((artifact) => artifact.runId === run.id),
        testEvidence: overview.testEvidenceSummaries
          .filter((summary) => summary.runId === run.id)
          .map(toTestEvidence),
        knowledgeDocuments: defaultKnowledgeDocuments,
        knowledgeChunks: defaultKnowledgeChunks,
        policySnapshot: {
          effectivePolicy: enforcementPolicy.effectivePolicy,
          version: enforcementPolicy.effectivePolicy.version,
          source: 'api',
        },
        requiredContextFields: deriveWorkflowContextPolicyRequirements(
          enforcementPolicy.effectivePolicy,
          node,
        ),
      })
    } catch (error) {
      return {
        status: 409,
        body: {
          error: 'review_subject_incomplete',
          message: redactSensitiveText(
            error instanceof Error ? error.message : String(error),
          ).value,
        },
      }
    }
    const request = {
      id: `api-review-request-${randomUUID()}`,
      runId: run.id,
      nodeId: node.id,
      projectId: run.projectId,
      requestedBy: options.session.userId,
      runtime: 'api' as const,
      providerId,
    }
    let result
    try {
      for (const settlement of await repository.listPendingModelCallSettlements(input.projectId, options.session)) {
        await repository.settleModelCall(settlement, options.session)
      }
      result = await runBudgetedKnowledgeReviewAgent({
      ...(options.signal ? { signal: options.signal } : {}),
      onAttemptUsage: (usage) => repository.saveAgentAttemptUsage(usage, options.session!),
      request,
      context,
      provider,
      ...(input.runtimeBudgetApprovalId
        ? { approvalId: input.runtimeBudgetApprovalId }
        : {}),
      budgetGuard: async (budgetInput) => {
        const [policy, approvals] = await Promise.all([
          repository.getRuntimeBudgetPolicy(budgetInput.projectId, options.session!),
          repository.listRuntimeBudgetApprovals(
            { projectId: budgetInput.projectId },
            options.session!,
          ),
        ])
        const projectCost = (overview.budgetProjectCost ?? overview.projectCost).find((rollup) => rollup.key === budgetInput.projectId)
        const currentSpendUsd = projectCost?.costUsd ?? 0
        if (policy?.enabled && projectCost?.unknownCostCount) return {
          status: 'unavailable', blocksRun: true, currentSpendUsd, projectedCostUsd: budgetInput.projectedCostUsd,
          reason: '预算数据不完整：已有调用金额待确认。',
        }

        return evaluateRuntimeBudgetGuard({
          projectId: budgetInput.projectId,
          providerId: budgetInput.providerId,
          policy,
          currentSpendUsd,
          projectedCostUsd: budgetInput.projectedCostUsd,
          ...(budgetInput.projectedCostKnown === undefined ? {} : { projectedCostKnown: budgetInput.projectedCostKnown }),
          requestedBy: budgetInput.requestedBy,
          approval: budgetInput.approvalId
            ? approvals.find((candidate) => candidate.id === budgetInput.approvalId) ?? null
            : null,
          now: new Date().toISOString(),
        })
      },
    })
    } catch (error) {
      const message = describeAgentProviderFailure(error)
      await repository.saveAgentEvent({ id: `event-${request.id}-error`, runId: run.id, nodeId: node.id,
        sequence: bundle.events.filter((event) => event.runId === run.id).length + 1, kind: 'error', timestamp: new Date().toISOString(),
        message: `${message} ${JSON.stringify({ requestId: request.id, ...(error instanceof AgentProviderRequestError ? { code: error.code, cause: error.sanitizedCause, billingState: error.billingState, ...error.responseMetadata } : {}) })}`,
      }, options.session)
      return { status: options.signal?.aborted ? 499 : 502, body: { error: options.signal?.aborted ? 'review_cancelled' : 'review_provider_failed', message, requestId: request.id } }
    }

    if (result.status === 'blocked') {
      const budgetDecision = {
        ...result.budgetDecision,
        reason: redactSensitiveText(result.budgetDecision.reason).value,
      }
      const audit = {
        id: `knowledge-review-budget-audit-${randomUUID()}`,
        runId: run.id,
        nodeId: node.id,
        sequence: bundle.events.filter((event) => event.runId === run.id).length + 1,
        kind: 'error' as const,
        message: [
          'Knowledge-Grounded Gate Review budget blocked.',
          `requestId=${request.id}`,
          `projectId=${run.projectId}`,
          `providerId=${providerId}`,
          `requestedBy=${options.session.userId}`,
          `approvalId=${input.runtimeBudgetApprovalId ?? 'none'}`,
          `status=${budgetDecision.status}`,
          `currentSpendUsd=${budgetDecision.currentSpendUsd}`,
          `projectedCostUsd=${budgetDecision.projectedCostUsd}`,
          `reason=${budgetDecision.reason}`,
          'redacted=true',
        ].join(' '),
        timestamp: new Date().toISOString(),
      }
      const savedAudit = await repository.saveAgentEvent(audit, options.session)

      return {
        status: 409,
        body: {
          status: 'blocked',
          budgetDecision,
          audit: savedAudit,
        },
      }
    }

    if (options.signal?.aborted) return { status: 499, body: { error: 'review_cancelled', message: '请求已取消；已记录发生的用量，未保存新审查。' } }
    const artifactAndEvent = createAgentReviewArtifacts(result.execution)
    const event = {
      ...artifactAndEvent.event,
      sequence: bundle.events.filter((event) => event.runId === run.id).length + 1,
    }

    const saved = await repository.saveAgentReviewBundle(
      {
        ...result.execution,
        artifact: artifactAndEvent.artifact,
        event,
      },
      options.session,
    )

    return {
      status: 201,
      body: {
        ...saved,
        budgetDecision: result.budgetDecision,
        artifact: artifactAndEvent.artifact,
        event,
      },
    }
  }

  if (method === 'POST' && pathname === '/api/sync/run-summary') {
    if (!options.session) {
      return unauthorized()
    }

    let summary: RemoteRunSummary
    try {
      summary = parseRemoteRunSummary(options.body)
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : 'Invalid sync payload')
    }

    if (summary.kind === 'approval') {
      return badRequest('Approval summaries must be produced by the Gate approval enforcement path')
    }

    const requiredRole = 'member'
    if (!canSyncProject(options.session, summary.projectId, requiredRole)) {
      return forbidden(`Project role ${requiredRole} required`)
    }

    const syncContext =
      options.principal?.authentication.kind === 'desktop_bearer'
        ? {
            ...options.session,
            tokenRecordId: options.principal.authentication.tokenRecordId,
          }
        : options.session
    return acceptCanonicalRunSummary(() =>
      repository.uploadRunSummary(summary, syncContext),
    )
  }

  if (method === 'POST' && pathname === '/api/sync/test-evidence-summary') {
    if (!options.session) {
      return unauthorized()
    }

    let summary: RemoteTestEvidenceSummary
    try {
      summary = parseRemoteTestEvidenceSummary(options.body)
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : 'Invalid sync payload')
    }

    if (!canSyncProject(options.session, summary.projectId, 'member')) {
      return forbidden('Project role member required')
    }

    return acceptCanonicalRunEvidence(() =>
      repository.uploadTestEvidenceSummary(summary, options.session!),
    )
  }

  if (method === 'POST' && pathname === '/api/sync/agent-review-summary') {
    if (!options.session) {
      return unauthorized()
    }

    let summary: RemoteAgentReviewSummary
    try {
      summary = parseRemoteAgentReviewSummary(options.body)
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : 'Invalid sync payload')
    }

    if (!canSyncProject(options.session, summary.projectId, 'member')) {
      return forbidden('Project role member required')
    }

    return acceptCanonicalRunEvidence(() =>
      repository.uploadAgentReviewSummary(summary, options.session!),
    )
  }

  if (method === 'POST' && pathname === '/api/sync/coding-agent-summary') {
    if (!options.session) {
      return unauthorized()
    }

    let summary: RemoteCodingAgentSummary
    try {
      summary = parseRemoteCodingAgentSummary(options.body)
    } catch (error) {
      return badRequest(error instanceof Error ? error.message : 'Invalid sync payload')
    }

    if (!canSyncProject(options.session, summary.projectId, 'member')) {
      return forbidden('Project role member required')
    }

    return acceptCanonicalRunEvidence(() =>
      repository.uploadCodingAgentSummary(summary, options.session!),
    )
  }

  if (method === 'POST' && pathname === '/api/sync/agent-runtime-summary') {
    if (!options.session) {
      return unauthorized()
    }

    let summary: RemoteAgentRuntimeSummary
    try {
      summary = parseRemoteAgentRuntimeSummary(options.body)
    } catch {
      return badRequest('Invalid Agent Runtime Team projection payload')
    }

    if (!canSyncProject(options.session, summary.projectId, 'member')) {
      return forbidden('Project role member required')
    }

    return acceptCanonicalRunEvidence(() =>
      repository.uploadAgentRuntimeSummary(summary, options.session!),
    )
  }

  if (method === 'POST' && pathname === '/api/sync/agent-memory-summary') {
    if (!options.session) {
      return unauthorized()
    }

    let summary: RemoteAgentMemorySummary
    try {
      summary = parseRemoteAgentMemorySummary(options.body)
    } catch {
      return badRequest('Invalid Agent Memory Team projection payload')
    }

    if (!canSyncProject(options.session, summary.projectId, 'member')) {
      return forbidden('Project role member required')
    }

    return acceptCanonicalRunEvidence(() =>
      repository.uploadAgentMemorySummary(summary, options.session!),
    )
  }

  if (method === 'POST' && pathname === '/api/sync/agent-coordination-summary') {
    if (!options.session) {
      return unauthorized()
    }

    let summary: RemoteAgentCoordinationSummary
    try {
      summary = parseRemoteAgentCoordinationSummary(options.body)
    } catch {
      return badRequest('Invalid Agent Coordination Team projection payload')
    }

    if (!canSyncProject(options.session, summary.projectId, 'member')) {
      return forbidden('Project role member required')
    }

    return acceptCanonicalRunEvidence(() =>
      repository.uploadAgentCoordinationSummary(summary, options.session!),
    )
  }

  return null
}
