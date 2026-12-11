import {
  ExecutionJobError, executionDigest, executionIdentifier, executionInteger, executionObject,
  type ExecutionJobQueue, type ExecutionJob, type EnqueueExecutionJobInput, type ExecutionJobEvent,
  type FailExecutionJobInput, type CompleteExecutionJobInput, type ExecutionLeaseFence, parseExecutionJobInput,
} from '@ai-devflow/shared'

export interface ExecutionJobRepository extends ExecutionJobQueue {
  enqueueExecutionJob(input: EnqueueExecutionJobInput): Promise<{ job: ExecutionJob; created: boolean }>
  getExecutionJob(jobId: string, orgId?: string): Promise<ExecutionJob | null>
  listExecutionJobEvents(jobId: string, orgId?: string): Promise<ExecutionJobEvent[]>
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
