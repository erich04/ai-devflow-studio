import {
  ExecutionJobError, executionChoice, executionDigest, executionExecutorKinds, executionIdentifier, executionInteger,
  executionObject, executionRecord, parseExecutionJobSubmission, sandboxProviderKinds, type ExecutionJobFilter,
  type ExecutionRejectionCode,
} from '@ai-devflow/shared'
import type { RequestPrincipal } from '../auth/request-auth'
import { canAccessProject } from '../auth/session'
import type { ExecutionJobRepository } from '../repositories/execution-job-repository'

type WorkerAction = 'claim' | 'heartbeat' | 'complete' | 'fail' | 'reconcile' | 'read'
// Supplied only by the integrating server's verified worker authentication middleware.
export interface WorkerPrincipal {
  kind: 'worker'
  workerId: string
  orgIds: readonly string[]
  permissions: readonly WorkerAction[]
}
export interface WorkerJobRouteOptions {
  body?: unknown
  principal?: RequestPrincipal | WorkerPrincipal | null
}
const statuses: Record<ExecutionRejectionCode, number> = {
  FENCED: 409, FORBIDDEN: 403, IDEMPOTENCY_CONFLICT: 409, NOT_FOUND: 404, INVALID_INPUT: 400, INVALID_STATE: 409,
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
  options: WorkerJobRouteOptions = {}): Promise<{ status: number; body: unknown } | null> {
  const match = /^\/api\/worker\/jobs(?:\/([^/]+)(?:\/(heartbeat|complete|fail|events))?)?$/.exec(pathname)
  if (!match) return null
  const [, segment, verb] = match
  const collection = !segment
  const globalAction = !verb && (segment === 'claim' || segment === 'reconcile') ? segment : null
  const reading = !collection && !globalAction && (!verb || verb === 'events')
  if (method !== (reading ? 'GET' : 'POST')) return null
  const principal = options.principal
  if (!principal) return { status: 401, body: { error: 'unauthorized' } }
  try {
    const worker = 'kind' in principal ? principal : null
    const user = 'session' in principal ? principal : null
    if (user && user.session.source !== 'authenticated') forbidden()
    const body = executionRecord(options.body ?? {})
    if (collection) {
      if (!user || user.authentication.kind === 'desktop_bearer') forbidden()
      if (body.orgId !== user.session.organizationId) forbidden()
      const projectId = executionIdentifier(body.projectId, 'projectId')
      if (!canAccessProject(user.session, projectId)) forbidden()
      const input = parseExecutionJobSubmission(body)
      const result = await repo.enqueueExecutionJob(input)
      return { status: result.created ? 201 : 200, body: result }
    }
    const action = reading ? 'read' : globalAction ?? verb
    if (worker && (!worker.orgIds.length || !worker.permissions.includes(action as WorkerAction) ||
        (body.workerId !== undefined && body.workerId !== worker.workerId))) forbidden()
    if (!worker && !reading) forbidden()
    if (worker && globalAction) {
      const filter = filterFromBody(body, worker)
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
    if (!worker) forbidden()
    const workerId = worker.workerId
    const leaseEpoch = executionInteger(body.leaseEpoch, 'leaseEpoch')
    if (verb === 'heartbeat') {
      return { status: 200, body: { job: await repo.heartbeatExecutionJob(jobId, workerId, leaseEpoch,
        executionInteger(body.leaseDurationMs, 'leaseDurationMs', 86_400_000)) } }
    }
    const fence = { jobId, workerId, leaseEpoch, inputDigest: executionDigest(body.inputDigest) }
    if (verb === 'complete') {
      return { status: 200, body: { job: await repo.completeExecutionJob({ ...fence,
        resultDigest: executionDigest(body.resultDigest), resultSummary: executionObject(body.resultSummary) }) } }
    }
    if (typeof body.errorMessage !== 'string' || (body.retryable !== undefined && typeof body.retryable !== 'boolean')) {
      throw new ExecutionJobError('INVALID_INPUT')
    }
    return { status: 200, body: { job: await repo.failExecutionJob({ ...fence, errorCode: executionIdentifier(body.errorCode, 'errorCode'),
      errorMessage: body.errorMessage, retryable: body.retryable ?? false,
      ...(body.resultSummary === undefined ? {} : { resultSummary: executionObject(body.resultSummary) }) }) } }
  } catch (error) {
    if (!(error instanceof ExecutionJobError)) throw error
    return { status: statuses[error.code], body: { error: error.code.toLowerCase(), code: error.code } }
  }
}
