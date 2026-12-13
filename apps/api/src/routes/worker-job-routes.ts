import { createHash } from 'node:crypto'
import {
  ExecutionJobError, gatewayOutcomes, parseModelCapability, deliveryReceipt, executionChoice, executionDigest, executionExecutorKinds, executionIdentifier, executionInteger,
  executionObject, executionRecord, isTenantIdentifier, parseExecutionJobSubmission, sandboxProviderKinds, executionJobStatuses, type ExecutionJobFilter,
  DEVFLOW_TRACE_HEADER, resolveOrCreateTraceId, digestExecutionJson, executionJobBudgetActor,
  parseModelCallQuote, parseModelCallSettlement, type ExecutionJob, type ExecutionRejectionCode,
} from '@ai-devflow/shared'
import type { RequestPrincipal } from '../auth/request-auth'
import { TenantAccessError } from '../auth/authorize-project-action'
import { canAccessProject } from '../auth/session'
import type { ExecutionJobRepository } from '../repositories/execution-job-repository'
import type { TeamRepository, TeamRepositorySyncContext } from '../repositories/team-repository'

export const workerActions = ['claim', 'heartbeat', 'complete', 'fail', 'reconcile', 'read'] as const
type WorkerAction = typeof workerActions[number]
// Supplied only by the integrating server's verified worker authentication middleware.
export interface WorkerPrincipal {
  kind: 'worker'
  workerId: string
  orgIds: readonly string[]
  permissions: readonly WorkerAction[]
}
export interface WorkerJobRouteOptions {
  body?: unknown
  searchParams?: URLSearchParams
  principal?: RequestPrincipal | WorkerPrincipal | null
  budget?: Pick<TeamRepository, 'reserveModelCall' | 'settleModelCall'> & {
    authorizeReserve?(orgId: string, projectId: string, userId: string): boolean | Promise<boolean>
  }
  headers?: Readonly<Record<string, string | readonly string[] | undefined>>
  traceId?: string | readonly string[]
  onAudit?(event: { traceId: string; method: string; operation: string; status: number; workerId?: string }): void
}
export function createWorkerBudgetAdapter(
  repository: Pick<TeamRepository, 'reserveModelCall' | 'settleModelCall' | 'security'>,
): NonNullable<WorkerJobRouteOptions['budget']> {
  return {
    reserveModelCall: (input, context, lease) => repository.reserveModelCall(input, context, lease),
    settleModelCall: (input, context, lease) => repository.settleModelCall(input, context, lease),
    async authorizeReserve(orgId, projectId, userId) {
      if (repository.security.activeProjectAccess) {
        return repository.security.activeProjectAccess(orgId, projectId, userId)
      }
      if (![orgId, projectId, userId].every(isTenantIdentifier)) return false
      if ((await repository.security.projectOrganization(orgId, projectId)) !== orgId) return false
      const live = await repository.security.activeMember({
        authentication: { kind: 'session_cookie', tokenRecordId: null },
        session: { source: 'demo', organizationId: orgId, userId, role: 'member', projectMemberships: [] },
      })
      if (!live || live.userId !== userId || live.organizationId !== orgId) return false
      if (live.source === 'authenticated' && live.organizationStatus === 'archived') return false
      if (!['owner', 'lead', 'member'].includes(live.role)) return false
      const role = live.role === 'owner'
        ? live.role
        : live.projectMemberships.find(m => m.userId === userId && m.projectId === projectId)?.role
      return role === 'owner' || role === 'lead' || role === 'member'
    },
  }
}

function readHeaderValue(
  headers: WorkerJobRouteOptions['headers'],
  name: string,
): string | readonly string[] | undefined {
  if (!headers) return undefined
  const lower = name.toLowerCase()
  const values: string[] = []
  let found = false
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() !== lower) continue
    const value = headers[key]
    if (value === undefined) continue
    found = true
    if (typeof value === 'string') values.push(value)
    else values.push(...value)
  }
  if (!found) return undefined
  return values.length === 1 ? values[0] : values
}

const statuses: Record<ExecutionRejectionCode, number> = {
  FENCED: 409, FORBIDDEN: 403, IDEMPOTENCY_CONFLICT: 409, NOT_FOUND: 404, INVALID_INPUT: 400, INVALID_STATE: 409,
  QUEUE_RATE_LIMIT: 429, QUEUE_FULL: 429,
}
function forbidden(): never { throw new ExecutionJobError('FORBIDDEN') }
function filterFromBody(body: Record<string, unknown>, worker: WorkerPrincipal): ExecutionJobFilter {
  const filter = body.filter === undefined ? {} : executionRecord(body.filter)
  const scoped: ExecutionJobFilter = { allowedOrgIds: worker.orgIds }
  if (filter.allowedOrgIds !== undefined) {
    if (!Array.isArray(filter.allowedOrgIds)) throw new ExecutionJobError('INVALID_INPUT')
    const requested = filter.allowedOrgIds.map(org => executionIdentifier(org, 'orgId'))
    if (!requested.every(org => worker.orgIds.includes(org))) forbidden()
    scoped.allowedOrgIds = requested
  }
  if (filter.modelCapability !== undefined) {
    try { scoped.modelCapability = parseModelCapability(filter.modelCapability) }
    catch { throw new ExecutionJobError('INVALID_INPUT') }
  }
  if (filter.excludeDelivery !== undefined) {
    if (filter.excludeDelivery !== true) throw new ExecutionJobError('INVALID_INPUT')
    scoped.excludeDelivery = true
  }
  const org = filter.orgId ?? body.orgId
  if (org !== undefined) {
    scoped.orgId = executionIdentifier(org, 'orgId')
    if (!scoped.allowedOrgIds!.includes(scoped.orgId)) forbidden()
  }
  if (filter.projectId !== undefined) scoped.projectId = executionIdentifier(filter.projectId, 'projectId')
  if (filter.executorKind !== undefined) scoped.executorKind = executionChoice(filter.executorKind, executionExecutorKinds, 'executorKind')
  if (filter.sandboxMode !== undefined) scoped.sandboxMode = executionChoice(filter.sandboxMode, sandboxProviderKinds, 'sandboxMode')
  return scoped
}

/** POST /api/worker/jobs enqueues. POST /claim and /reconcile operate on the worker's queue.
 * GET /:id and /:id/events inspect a job. POST /:id/{heartbeat,complete,fail} use the worker lease.
 * All suffixes are relative to /api/worker/jobs. Client clocks never determine lease validity.
 */
export async function resolveWorkerJobRoute(method: string, pathname: string, repo: ExecutionJobRepository,
  options: WorkerJobRouteOptions = {}): Promise<{ status: number; body: unknown; headers?: Record<string, string> } | null> {
  const [path, query] = pathname.split(/\?(.*)/s, 2)
  const match = /^\/api\/worker\/jobs(?:\/([^/]+)(?:\/(heartbeat|complete|fail|events|lesson|context|budget\/reserve|budget\/settle))?)?$/.exec(path!)
  if (!match) return null
  const header = options.traceId ?? readHeaderValue(options.headers, DEVFLOW_TRACE_HEADER)
  const traceId = header !== undefined || options.onAudit ? resolveOrCreateTraceId(header) : undefined
  const result = await handleWorkerJobRoute(method, match, query, repo, options, traceId)
  if (!result || !traceId) return result
  const principal = options.principal
  const operation = match[2] ?? (match[1] === 'claim' || match[1] === 'reconcile' || match[1] === 'demand' || match[1] === 'usage' ? match[1] :
    match[1] ? 'read' : method === 'POST' ? 'enqueue' : 'list')
  options.onAudit?.({ traceId, method, operation, status: result.status,
    ...(principal && 'kind' in principal && { workerId: principal.workerId }) })
  return { status: result.status, body: { ...result.body, traceId }, headers: { ...('headers' in result && result.headers), [DEVFLOW_TRACE_HEADER]: traceId } }
}

async function handleWorkerJobRoute(method: string, match: RegExpExecArray, query: string | undefined, repo: ExecutionJobRepository,
  options: WorkerJobRouteOptions, traceId?: string) {
  const [, segment, verb] = match
  const budgetAction = verb === 'budget/reserve' || verb === 'budget/settle'
  if (budgetAction && !options.budget) return null
  const collection = !segment
  const globalAction = !verb && (segment === 'claim' || segment === 'reconcile' || segment === 'demand') ? segment : null
  const reading = !collection && !globalAction && (!verb || verb === 'events')
  const listing = collection && method === 'GET'
  if (method !== (reading || listing ? 'GET' : 'POST')) return null
  const principal = options.principal
  if (!principal) return { status: 401, body: { error: 'unauthorized' } }
  try {
    const worker = 'kind' in principal ? principal : null
    const user = 'session' in principal ? principal : null
    if (user && user.session.source !== 'authenticated') forbidden()
    const body = executionRecord(options.body ?? {})
    if (segment === 'usage' && !verb) {
      if (!user || user.authentication.kind === 'desktop_bearer') forbidden()
      const params = options.searchParams ?? new URLSearchParams(query)
      if (params.size !== 1) throw new ExecutionJobError('INVALID_INPUT')
      const projectId = executionIdentifier(params.get('projectId'), 'projectId')
      if (!canAccessProject(user.session, projectId)) forbidden()
      if (!repo.executionUsage) return { status: 503, body: { error: 'service_unavailable' } }
      const { role, organizationId: orgId, userId } = user.session
      return { status: 200, body: await repo.executionUsage({ orgId, projectId, ...(role !== 'owner' && { userId }) }) }
    }
    if (listing) {
      const params = options.searchParams ?? new URLSearchParams(query)
      for (const key of params.keys()) {
        if (!['orgId','projectId','status','limit','offset'].includes(key) || params.getAll(key).length !== 1)
          throw new ExecutionJobError('INVALID_INPUT')
      }
      const orgId = params.get('orgId') ?? user?.session.organizationId ?? (worker?.orgIds.length === 1 ? worker.orgIds[0] : undefined)
      if (!orgId || (worker && (!worker.orgIds.includes(orgId) || !worker.permissions.includes('read'))) ||
          (user && user.session.organizationId !== orgId)) forbidden()
      const projectId = params.get('projectId')
      if (projectId !== null) executionIdentifier(projectId, 'projectId')
      const memberships = user?.session.projectMemberships.filter(m => m.userId === user.session.userId).map(m => m.projectId)
      const restricted = user && (user.session.role !== 'owner' || user.authentication.kind === 'desktop_bearer')
      if (user && projectId && (!canAccessProject(user.session, projectId) || (restricted && !memberships?.includes(projectId)))) forbidden()
      function page(key: string, fallback: number) {
        const raw = params.get(key)
        if (raw === null) return fallback
        if (!/^(0|[1-9]\d*)$/.test(raw)) throw new ExecutionJobError('INVALID_INPUT')
        return Number(raw)
      }
      const status = params.get('status')
      if (!repo.listExecutionJobs) return { status: 503, body: { error: 'service_unavailable' } }
      const jobs = await repo.listExecutionJobs({ orgId, ...(projectId && { projectId }),
        ...(status !== null && { status: executionChoice(status, executionJobStatuses, 'status') }),
        limit: page('limit', 50), offset: page('offset', 0), ...(restricted && { allowedProjectIds: memberships! }) })
      return { status: 200, body: { jobs } }
    }
    if (collection) {
      if (!user || user.authentication.kind === 'desktop_bearer') forbidden()
      if (body.orgId !== user.session.organizationId) forbidden()
      const projectId = executionIdentifier(body.projectId, 'projectId')
      if (!canAccessProject(user.session, projectId)) forbidden()
      const input = parseExecutionJobSubmission(body)
      if (options.budget && input.executorKind === 'native') {
        // The client's receipt covers the submitted payload. The stored digest
        // also binds the server's authenticated actor, including on replay.
        const { inputDigest, ...submission } = input
        if (inputDigest !== undefined && inputDigest !== await digestExecutionJson(input.payload)) throw new ExecutionJobError('INVALID_INPUT')
        const result = await repo.enqueueExecutionJob({ ...submission, requestedByUserId: user.session.userId }, user.session.userId, resolveOrCreateTraceId(traceId))
        return { status: result.created ? 201 : 200, body: result }
      }
      const result = await repo.enqueueExecutionJob(input, user.session.userId,resolveOrCreateTraceId(traceId))
      return { status: result.created ? 201 : 200, body: result }
    }
    const action = reading ? 'read' : globalAction === 'demand' || verb === 'context' ? 'claim' : globalAction ?? verb
    const permitted = budgetAction ? worker?.permissions.some(p => p === 'heartbeat' || p === 'complete')
      : worker?.permissions.includes(action as WorkerAction)
    if (worker && (!worker.orgIds.length || !permitted ||
        (body.workerId !== undefined && body.workerId !== worker.workerId))) forbidden()
    if (verb === 'lesson' && (!user || user.session.role !== 'owner' || user.authentication.kind !== 'session_cookie')) forbidden()
    if (!worker && !reading && verb !== 'lesson') forbidden()
    if (worker && globalAction) {
      const filter = filterFromBody(body, worker)
      if (globalAction === 'demand') {
        if (!repo.claimableExecutionJobs) return { status: 503, body: { error: 'queue_unavailable' } }
        return { status: 200, body: { claimable: await repo.claimableExecutionJobs(filter, worker.workerId) } }
      }
      if (globalAction === 'reconcile') {
        return { status: 200, body: await repo.reconcileExpiredLeases(new Date(), filter.orgId ? [filter.orgId] : filter.allowedOrgIds!) }
      }
      const duration = executionInteger(body.leaseDurationMs, 'leaseDurationMs', 86_400_000)
      return { status: 200, body: { job: await repo.claimNextExecutionJob(worker.workerId, duration, filter) } }
    }
    const jobId = executionIdentifier(segment, 'jobId')
    const job = await repo.getExecutionJob(jobId)
    if (!job) throw new ExecutionJobError('NOT_FOUND')
    if (worker && !worker.orgIds.includes(job.orgId)) forbidden()
    if (user && (job.orgId !== user.session.organizationId || !canAccessProject(user.session, job.projectId))) forbidden()
    if (reading) return { status: 200, body: verb === 'events' ? { events: await repo.listExecutionJobEvents(jobId, job.orgId) } : { job } }
    if (verb === 'lesson' && user) {
      if (!repo.reviewLesson) return { status:503, body:{error:'service_unavailable'} }
      if (Object.keys(body).length !== 2) throw new ExecutionJobError('INVALID_INPUT')
      const review = await repo.reviewLesson({ orgId:job.orgId,projectId:job.projectId,jobId,reviewer:user.session.userId,
        action:executionChoice(body.action,['quarantine','restore'] as const,'action'),
        expectedRevision:body.expectedRevision === 0 ? 0 : executionInteger(body.expectedRevision,'expectedRevision') })
      return { status:200, body:{ ...review, job } }
    }
    if (!worker) forbidden()
    const workerId = worker.workerId
    if (budgetAction && options.budget)
      return await handleBudget(verb, repo, job, workerId, body, options.budget, traceId)
    const leaseEpoch = executionInteger(body.leaseEpoch, 'leaseEpoch')
    if (verb === 'heartbeat') {
      return { status: 200, body: { job: await repo.heartbeatExecutionJob(jobId, workerId, leaseEpoch,
        executionInteger(body.leaseDurationMs, 'leaseDurationMs', 86_400_000)) } }
    }
    const fence = { jobId, workerId, leaseEpoch, inputDigest: executionDigest(body.inputDigest) }
    if (verb === 'context') {
      if (!repo.deliveryHistory) return { status:503, body:{error:'service_unavailable'} }
      return { status:200, body:await repo.deliveryHistory({ ...fence, orgId:job.orgId, projectId:job.projectId }) }
    }
    if (verb === 'complete') {
      const resultSummary = executionObject(body.resultSummary)
      const resultDigest = executionDigest(body.resultDigest)
      if (job.payload.deliveryDigest !== undefined) {
        deliveryReceipt(resultSummary.verification, executionDigest(job.payload.deliveryDigest), leaseEpoch)
        if (await digestExecutionJson(resultSummary) !== resultDigest) throw new ExecutionJobError('INVALID_INPUT')
      }
      return { status: 200, body: { job: await repo.completeExecutionJob({ ...fence, resultDigest, resultSummary }) } }
    }
    if (typeof body.errorMessage !== 'string' || (body.retryable !== undefined && typeof body.retryable !== 'boolean')) {
      throw new ExecutionJobError('INVALID_INPUT')
    }
    return { status: 200, body: { job: await repo.failExecutionJob({ ...fence, errorCode: executionIdentifier(body.errorCode, 'errorCode'),
      errorMessage: body.errorMessage, retryable: body.retryable ?? false,
      ...(body.resultSummary === undefined ? {} : { resultSummary: executionObject(body.resultSummary) }) }) } }
  } catch (error) {
    if (!(error instanceof ExecutionJobError)) throw error
    return { status: statuses[error.code], body: { error: error.code.toLowerCase(), code: error.code },
      ...(error.retryAfterSeconds && { headers: { 'retry-after': String(error.retryAfterSeconds) } }) }
  }
}

function requireBudgetLease(job: ExecutionJob | null, workerId: string, leaseEpoch: unknown) {
  if (job?.status !== 'leased' || job.leaseOwner !== workerId || job.leaseEpoch !== leaseEpoch ||
      !job.leaseExpiresAt || !(Date.parse(job.leaseExpiresAt) > Date.now())) throw new ExecutionJobError('FENCED')
}
async function handleBudget(verb: 'budget/reserve' | 'budget/settle', repo: ExecutionJobRepository, job: ExecutionJob, workerId: string,
  body: Record<string, unknown>, budget: NonNullable<WorkerJobRouteOptions['budget']>, traceId?: string) {
  const userId = await executionJobBudgetActor(job)
  requireBudgetLease(job, workerId, body.leaseEpoch)
  if (!userId) throw new ExecutionJobError('INVALID_STATE', 'Missing authenticated budget actor')
  const context: TeamRepositorySyncContext = { organizationId: job.orgId, userId, ...(traceId && { traceId }) }
  // A lease may only settle its own calls, even when jobs share a project and user.
  const data = executionRecord(verb === 'budget/reserve' ? body.quote : body.settlement)
  const callId = executionIdentifier(data.id, 'call id')
  const id = createHash('sha256').update(JSON.stringify([job.id, job.leaseEpoch, callId])).digest('hex')
  const scoped = { ...data, id, projectId: job.projectId }
  if (body.gatewayVersion !== undefined && body.gatewayVersion !== 1) throw new ExecutionJobError('INVALID_INPUT')
  const lease = {jobId:job.id, workerId, leaseEpoch:job.leaseEpoch,
    ...(body.gatewayVersion===1&&{gatewayVersion:1 as const}),
    ...(body.gatewayOutcome!==undefined&&{gatewayOutcome:executionChoice(body.gatewayOutcome,gatewayOutcomes,'gatewayOutcome')})}
  if (verb === 'budget/reserve') {
    let quote
    try { quote = parseModelCallQuote({ ...scoped, createdAt: new Date().toISOString() }) }
    catch { throw new ExecutionJobError('INVALID_INPUT') }
    if (budget.authorizeReserve) {
      let allowed
      try { allowed = await budget.authorizeReserve(job.orgId, job.projectId, userId) }
      catch (error) {
        if (error instanceof TenantAccessError && (error.status === 401 || error.status === 403)) forbidden()
        throw error
      }
      if (allowed !== true) forbidden()
      requireBudgetLease(await repo.getExecutionJob(job.id, job.orgId), workerId, body.leaseEpoch)
    }
    let admission
    try { admission = await budget.reserveModelCall(quote, context, lease) }
    catch (error) {
      if (error instanceof Error && error.message === '这次模型调用已登记，不能重复发送；请核对调用记录。')
        throw new ExecutionJobError('INVALID_STATE')
      throw error
    }
    return { status: admission.accepted ? 200 : admission.gatewayBlock ? 503 : 402, body: admission }
  }
  let settlement
  try { settlement = parseModelCallSettlement(scoped) }
  catch { throw new ExecutionJobError('INVALID_INPUT') }
  if (settlement.state === 'cancelled' || (settlement.state === 'not_sent' && settlement.usage !== undefined))
    throw new ExecutionJobError('INVALID_INPUT')
  let receipt
  try { receipt = await budget.settleModelCall(settlement, context, lease) }
  catch (error) {
    // Missing and out-of-scope attempts share the repository's lookup error.
    if (error instanceof Error && error.message === 'Model call accounting scope mismatch') throw new ExecutionJobError('NOT_FOUND')
    if (error instanceof Error && error.message === 'Model call settlement is immutable') throw new ExecutionJobError('INVALID_STATE')
    throw error
  }
  if (receipt?.status === 'conflict_recorded') throw new ExecutionJobError('INVALID_STATE')
  return { status: 200, body: { ok: true } }
}
