import {
  ExecutionJobError, executionChoice, executionRecord, executionRejectionCodes, parseExecutionJobRecord,
  type CompleteExecutionJobInput, type ExecutionJobFilter, type ExecutionJobQueue, type FailExecutionJobInput,
  DEVFLOW_TRACE_HEADER, resolveOrCreateTraceId, type LeaseReconciliation,
} from '@ai-devflow/shared'
import type { LeaseBudgetClient } from './cloud-budget'

/** Host-side transport for resolveWorkerJobRoute. The worker bearer never enters a task or sandbox. */
export class HttpExecutionJobQueue implements ExecutionJobQueue {
  private readonly base: string
  constructor(origin: string, private readonly workerBearer: () => string | Promise<string>) {
    const url = new URL(origin)
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(url.hostname))) ||
        url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid worker API origin')
    this.base = url.origin + '/api/worker/jobs/'
  }
  private async post(path: string, body: unknown, traceId?: string, allowBudgetBlock = false) {
    const response = await fetch(this.base + path, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type':'application/json', authorization:'Bearer ' + await this.workerBearer(),
        [DEVFLOW_TRACE_HEADER]: resolveOrCreateTraceId(traceId) }, body:JSON.stringify(body) })
    const record = executionRecord(await response.json())
    if (!response.ok) {
      if (allowBudgetBlock && response.status === 402) return { ...record, accepted: false }
      if (response.status === 401) throw new ExecutionJobError('FORBIDDEN', 'Worker authentication required')
      throw new ExecutionJobError(executionChoice(record.code,executionRejectionCodes,'server rejection'))
    }
    return record
  }
  async claimNextExecutionJob(workerId: string, leaseDurationMs: number, filter: ExecutionJobFilter = {}, traceId?: string) {
    const response = await this.post('claim', { workerId, leaseDurationMs, filter }, traceId)
    if (response.job === null) return null
    const job = await parseExecutionJobRecord(response.job)
    if (job.status !== 'leased' || job.leaseOwner !== workerId || (filter.orgId && job.orgId !== filter.orgId) ||
        (filter.projectId && job.projectId !== filter.projectId) || (filter.allowedOrgIds && !filter.allowedOrgIds.includes(job.orgId)) ||
        (filter.sandboxMode && job.sandboxMode !== filter.sandboxMode) || (filter.executorKind && job.executorKind !== filter.executorKind)) {
      throw new ExecutionJobError('FORBIDDEN', 'Out-of-scope claim')
    }
    return job
  }
  private async mutate(id: string, action: string, input: unknown, traceId?: string) {
    const response = await this.post(encodeURIComponent(id) + '/' + action, input, traceId)
    const job = await parseExecutionJobRecord(response.job)
    if (job.id !== id) throw new ExecutionJobError('INVALID_STATE')
    return job
  }
  heartbeatExecutionJob(id: string, workerId: string, leaseEpoch: number, leaseDurationMs: number, _now?: Date, traceId?: string) {
    return this.mutate(id,'heartbeat',{workerId,leaseEpoch,leaseDurationMs}, traceId)
  }
  completeExecutionJob(input: CompleteExecutionJobInput) {
    return this.mutate(input.jobId,'complete',input,input.traceId)
  }
  failExecutionJob(input: FailExecutionJobInput) {
    return this.mutate(input.jobId,'fail',input,input.traceId)
  }
  readonly budgetClient: LeaseBudgetClient = ({ jobId, workerId, leaseEpoch, traceId }) => {
    const path = encodeURIComponent(jobId) + '/budget/'
    return {
      reserve: async quote => {
        const data = await this.post(path + 'reserve', { workerId, leaseEpoch, quote }, traceId, true)
        const decision = executionRecord(data.decision)
        if (typeof decision.blocksRun !== 'boolean') throw new Error('Invalid budget decision')
        const org = data.orgQuota === undefined ? undefined : executionRecord(data.orgQuota)
        return { accepted: data.accepted === true, decision: { blocksRun: decision.blocksRun },
          ...(org && { orgQuota: { reason: executionChoice(org.reason,
            ['allowed', 'concurrency', 'monthly_budget', 'quota_unavailable'] as const, 'org quota'), warning: org.warning === true } }) }
      },
      settle: async settlement => {
        const data = await this.post(path + 'settle', { workerId, leaseEpoch, settlement }, traceId)
        if (data.ok !== true) throw new Error('Settlement was not acknowledged')
      },
    }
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
