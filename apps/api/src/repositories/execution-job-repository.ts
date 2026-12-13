import type { HistoryQuery, LessonReview } from './delivery-lessons'
import type { DeliveryHistory, ProjectCompute } from '@ai-devflow/shared'
import type { UsageScope } from './execution-usage'
import {
  ExecutionJobError, executionCompute, executionChoice, executionDigest, executionIdentifier, executionInteger, executionObject,
  executionJobStatuses, isTenantIdentifier, type ExecutionJobStatus,
  type ExecutionJobQueue, type ExecutionJob, type EnqueueExecutionJobInput, type ExecutionJobEvent,
  type FailExecutionJobInput, type CompleteExecutionJobInput, type ExecutionLeaseFence, parseExecutionJobInput,
} from '@ai-devflow/shared'

export interface ExecutionJobRepository extends ExecutionJobQueue {
  // The API's legacy unavailable-queue sentinel has no listing capability.
  listExecutionJobs?(filter: ExecutionJobListFilter): Promise<ExecutionJob[]>
  deliveryHistory?(input: HistoryQuery): Promise<DeliveryHistory>
  reviewLesson?(input: LessonReview): Promise<ReturnType<typeof import('./delivery-lessons').reviewChange>>
  executionUsage?(scope: UsageScope): Promise<ProjectCompute>
  enqueueExecutionJob(input: EnqueueExecutionJobInput, submittedBy?: string, traceId?:string): Promise<{ job: ExecutionJob; created: boolean }>
  getExecutionJob(jobId: string, orgId?: string): Promise<ExecutionJob | null>
  listExecutionJobEvents(jobId: string, orgId?: string): Promise<ExecutionJobEvent[]>
}

export interface ExecutionJobListFilter {
  orgId: string
  projectId?: string
  status?: ExecutionJobStatus
  limit?: number
  offset?: number
  /** Supplied by the authenticated route, before pagination. */
  allowedProjectIds?: readonly string[]
}

export function parseJobListFilter(filter: ExecutionJobListFilter) {
  if (!isTenantIdentifier(filter.orgId)) throw new ExecutionJobError('INVALID_INPUT')
  if (filter.projectId !== undefined) executionIdentifier(filter.projectId, 'projectId')
  if (filter.status !== undefined) executionChoice(filter.status, executionJobStatuses, 'status')
  const limit = executionInteger(filter.limit === undefined ? 50 : filter.limit, 'limit', 200)
  const offset = filter.offset === undefined ? 0 : filter.offset
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > 1_000_000) throw new ExecutionJobError('INVALID_INPUT')
  return { ...filter, limit, offset }
}

export type ParsedJobInput = Awaited<ReturnType<typeof parseExecutionJobInput>>
// Preserve the submitted digest until uniqueness arbitration. A conflicting retry
// has a distinct outcome from an invalid digest on a new request.
export async function prepareEnqueue(input: EnqueueExecutionJobInput) {
  const { inputDigest, ...fields } = input
  const submitted = inputDigest === undefined ? undefined : executionDigest(inputDigest)
  const parsed = await parseExecutionJobInput(fields)
  return { parsed, digestMismatch: submitted !== undefined && submitted !== parsed.inputDigest }
}
export function replayJob(job: ExecutionJob, input: ParsedJobInput, digestMismatch: boolean) {
  if (digestMismatch || job.inputDigest !== input.inputDigest || job.projectId !== input.projectId ||
      job.workRequestId !== input.workRequestId || job.executorKind !== input.executorKind ||
      job.sandboxMode !== input.sandboxMode || job.maxAttempts !== input.maxAttempts) {
    throw new ExecutionJobError('IDEMPOTENCY_CONFLICT')
  }
  return { job, created: false }
}
export function validateLease(workerId: string, durationMs: number) {
  executionIdentifier(workerId, 'workerId')
  validateLeaseDuration(durationMs)
}
export function validateLeaseDuration(durationMs: number) {
  executionInteger(durationMs, 'leaseDurationMs', 86_400_000)
}
export function validateFence(
  fence: Pick<ExecutionLeaseFence, 'jobId' | 'workerId' | 'leaseEpoch'> & { inputDigest?: string },
  operation: 'heartbeat' | 'settlement',
) {
  executionIdentifier(fence.jobId, 'jobId')
  executionIdentifier(fence.workerId, 'workerId')
  executionInteger(fence.leaseEpoch, 'leaseEpoch')
  if (operation === 'settlement') executionDigest(fence.inputDigest)
}
export function attemptDetail(summary: ExecutionJob['resultSummary']) {
  return summary?.compute === undefined ? {} : { compute: executionCompute(summary.compute) }
}

export function completionFields(input: CompleteExecutionJobInput) {
  return { resultDigest: executionDigest(input.resultDigest), resultSummary: executionObject(input.resultSummary) }
}
export function failureFields(input: FailExecutionJobInput) {
  if (typeof input.errorMessage !== 'string' || input.errorMessage.length > 4096 ||
      (input.retryable !== undefined && typeof input.retryable !== 'boolean')) throw new ExecutionJobError('INVALID_INPUT')
  return {
    failureCode: executionIdentifier(input.errorCode, 'errorCode'), failureMessage: input.errorMessage,
    resultSummary: input.resultSummary === undefined ? null : executionObject(input.resultSummary),
  }
}
