import {
  type ExecutionJob, parseGatewayRoute, parseDeliveryHistory, ExecutionJobError, executionChoice, executionRecord, executionRejectionCodes, parseExecutionJobRecord,
  type CompleteExecutionJobInput, type ExecutionJobFilter, type ExecutionJobQueue, type FailExecutionJobInput,
  DEVFLOW_TRACE_HEADER, resolveOrCreateTraceId, type LeaseReconciliation,
} from '@ai-devflow/shared'
import type { LeaseBudgetClient } from './cloud-budget'

const quotaReasons = ['allowed', 'concurrency', 'monthly_budget', 'quota_unavailable'] as const
function readOrgQuota(value: unknown) {
  if (!value || typeof value !== 'object' || !('reason' in value)) return undefined
  const reason = quotaReasons.find(item => item === value.reason)
  return reason && { reason, warning: 'warning' in value && value.warning === true }
}

/** Host-side transport for resolveWorkerJobRoute. The worker bearer never enters a task or sandbox. */
export class HttpExecutionJobQueue implements ExecutionJobQueue {
  private readonly base: string
  constructor(origin: string, private readonly workerBearer: () => string | Promise<string>) {
    const url = new URL(origin)
    if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1','[::1]'].includes(url.hostname))) ||
        url.username || url.password || url.pathname !== '/' || url.search || url.hash) throw new Error('Invalid worker API origin')
    this.base = url.origin + '/api/worker/jobs/'
  }
  private async post(path: string, body: unknown, traceId?: string, allowBudgetBlock = false): Promise<Record<string, unknown>> {
    const response = await fetch(this.base + path, { method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type':'application/json', authorization:'Bearer ' + await this.workerBearer(),
        [DEVFLOW_TRACE_HEADER]: resolveOrCreateTraceId(traceId) }, body:JSON.stringify(body) })
    if (response.ok) return response.json().then(executionRecord).catch(cause => {
      throw new Error('Invalid worker API acknowledgement', { cause })
    })
    if(allowBudgetBlock&&response.status===503){
      const data=await response.json().then(executionRecord).catch(()=>null)
      if(data?.gatewayBlock==='circuit_open'&&data.accepted===false)return {accepted:false,gatewayBlock:'circuit_open'}
      throw new Error('Worker API temporarily unavailable (503)')
    }
    if (response.status >= 500 || [408, 425, 429].includes(response.status)) {
      await response.body?.cancel()
      throw new Error('Worker API temporarily unavailable (' + response.status + ')')
    }
    const rejection = await response.json().then(executionRecord).catch((): Record<string, unknown> => ({}))
    // A definitive HTTP denial (including an older server's 404) never reserves budget.
    if (allowBudgetBlock) return { ...(response.status === 402 && rejection), accepted: false, decision: { blocksRun: true } }
    if (response.status === 401) throw new ExecutionJobError('FORBIDDEN', 'Worker authentication required')
    throw new ExecutionJobError(executionChoice(rejection.code,executionRejectionCodes,'server rejection'))
  }
  async deliveryHistory(job:ExecutionJob,traceId?:string) {
    const path = encodeURIComponent(job.id) + '/context'
    return parseDeliveryHistory(await this.post(path, { workerId:job.leaseOwner, leaseEpoch:job.leaseEpoch,
      inputDigest:job.inputDigest }, traceId))
  }
  async claimableExecutionJobs(filter: ExecutionJobFilter) {
    const { claimable } = await this.post('demand', { filter })
    if (typeof claimable !== 'number' || !Number.isSafeInteger(claimable) || claimable < 0 || claimable > 32)
      throw new Error('Invalid queue demand')
    return claimable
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
        const data = await this.post(path + 'reserve', { workerId, leaseEpoch, quote, gatewayVersion:1 }, traceId, true)
        if(data.gatewayBlock==='circuit_open'&&data.accepted===false)return {accepted:false,gatewayBlock:'circuit_open'}
        const orgQuota = readOrgQuota(data.orgQuota)
        if (data.accepted === false) return { accepted: false, decision: { blocksRun: true }, ...(orgQuota && { orgQuota }) }
        const decision = executionRecord(data.decision)
        if (data.accepted !== true || decision.blocksRun !== false || (data.orgQuota !== undefined && orgQuota?.reason !== 'allowed'))
          throw new Error('Invalid budget admission')
        return { accepted: true, decision: { blocksRun: false }, ...(orgQuota && { orgQuota }),
          ...(data.route!==undefined&&{route:parseGatewayRoute(data.route,quote)}) }
      },
      settle: async (settlement,gatewayOutcome) => {
        const data = await this.post(path + 'settle', { workerId, leaseEpoch, settlement, gatewayOutcome }, traceId)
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
