import {
  ExecutionJobError, executionIdentifier, verifiedReference, type DeliveryHistory, type ExecutionEventType,
  type ExecutionJob, type ExecutionLeaseFence,
} from '@ai-devflow/shared'

export type LessonReview = {
  orgId:string; projectId:string; jobId:string; reviewer:string; expectedRevision:number; action:'quarantine'|'restore'
}
export type HistoryQuery = ExecutionLeaseFence & { orgId:string; projectId:string }

export function requireDelivery(job:ExecutionJob) {
  if (job.executorKind !== 'native' || job.sandboxMode !== 'docker' || !job.payload.deliveryDigest)
    throw new ExecutionJobError('INVALID_STATE')
}

export function reviewChange(input:LessonReview, event?: { eventType:ExecutionEventType; detail:Record<string,unknown> }) {
  const { action, expectedRevision } = input
  const reviewer = executionIdentifier(input.reviewer,'reviewer')
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !['quarantine','restore'].includes(action))
    throw new ExecutionJobError('INVALID_INPUT')
  const quarantined = action === 'quarantine'
  if ((event ? event.detail.revision : 0) !== expectedRevision || quarantined === (event?.eventType === 'lesson_quarantined'))
    throw new ExecutionJobError('INVALID_STATE')
  return { reviewer, revision:expectedRevision + 1, quarantined }
}

export async function lessonHistory(rows:{job:ExecutionJob; quarantined:boolean}[]):Promise<DeliveryHistory> {
  const history:DeliveryHistory = { evidence:[], quarantined:0, invalid:0 }
  for (const { job,quarantined } of rows) {
    if (quarantined) { history.quarantined++; continue }
    const reference = await verifiedReference(job)
    if (!reference) { history.invalid++; continue }
    history.evidence.push(reference)
  }
  return history
}
