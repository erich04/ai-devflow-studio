import {
  ExecutionJobError, executionChoice, executionRecord, executionRejectionCodes, parseExecutionJobRecord,
  type CompleteExecutionJobInput, type ExecutionJobFilter, type ExecutionJobQueue, type FailExecutionJobInput,
  type LeaseReconciliation,
} from '@ai-devflow/shared'

/** Host-side transport for resolveWorkerJobRoute. The worker bearer never enters a task or sandbox. */
export class HttpExecutionJobQueue implements ExecutionJobQueue {
  private readonly base: string
  constructor(origin: string, private readonly workerBearer: () => string | Promise<string>) {
    const url = new URL(origin)
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(url.hostname))) ||
        url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid worker API origin')
    this.base = url.origin + '/api/worker/jobs/'
  }
  private async post(path: string, body: unknown) {
    const response = await fetch(this.base + path, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type':'application/json', authorization:'Bearer ' + await this.workerBearer() }, body:JSON.stringify(body) })
    const record = executionRecord(await response.json())
    if (!response.ok) {
      if (response.status === 401) throw new ExecutionJobError('FORBIDDEN', 'Worker authentication required')
      throw new ExecutionJobError(executionChoice(record.code,executionRejectionCodes,'server rejection'))
    }
    return record
  }
  async claimNextExecutionJob(workerId: string, leaseDurationMs: number, filter: ExecutionJobFilter = {}) {
    const response = await this.post('claim', { workerId, leaseDurationMs, filter })
    if (response.job === null) return null
    const job = await parseExecutionJobRecord(response.job)
    if (job.status !== 'leased' || job.leaseOwner !== workerId || (filter.orgId && job.orgId !== filter.orgId) ||
        (filter.projectId && job.projectId !== filter.projectId) || (filter.allowedOrgIds && !filter.allowedOrgIds.includes(job.orgId)) ||
        (filter.sandboxMode && job.sandboxMode !== filter.sandboxMode) || (filter.executorKind && job.executorKind !== filter.executorKind)) {
      throw new ExecutionJobError('FORBIDDEN', 'Out-of-scope claim')
    }
    return job
  }
  private async mutate(id: string, action: string, input: unknown) {
    const response = await this.post(encodeURIComponent(id) + '/' + action, input)
    const job = await parseExecutionJobRecord(response.job)
    if (job.id !== id) throw new ExecutionJobError('INVALID_STATE')
    return job
  }
  heartbeatExecutionJob(id: string, workerId: string, leaseEpoch: number, leaseDurationMs: number) {
    return this.mutate(id,'heartbeat',{workerId,leaseEpoch,leaseDurationMs})
  }
  completeExecutionJob(input: CompleteExecutionJobInput) {
    return this.mutate(input.jobId,'complete',input)
  }
  failExecutionJob(input: FailExecutionJobInput) {
    return this.mutate(input.jobId,'fail',input)
  }
  async reconcileExpiredLeases(_now: Date, allowedOrgIds?: readonly string[]): Promise<LeaseReconciliation> {
    const data = await this.post('reconcile', { filter: { allowedOrgIds } })
    const ids = (list: unknown): string[] => {
      if (!Array.isArray(list) || !list.every(id => typeof id === 'string')) throw new Error('Invalid reconciliation result')
      return list
    }
    const requeuedJobIds = ids(data.requeuedJobIds), timedOutJobIds = ids(data.timedOutJobIds)
    const processedCount = requeuedJobIds.length + timedOutJobIds.length
    if (processedCount !== data.processedCount) throw new Error('Invalid reconciliation count')
    return { requeuedJobIds, timedOutJobIds, processedCount }
  }
}
