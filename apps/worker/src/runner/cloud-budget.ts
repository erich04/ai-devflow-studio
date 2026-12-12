import { ExecutionJobError, type ExecutionLeaseFence, type ModelCallQuote, type ModelCallSettlement, type OrgQuotaDecision } from '@ai-devflow/shared'

export type CloudBudgetAdmission = { accepted: boolean; orgQuota?: OrgQuotaDecision; decision?: { blocksRun: boolean } }
export interface CloudBudgetClient {
  reserve(quote: ModelCallQuote): Promise<CloudBudgetAdmission>
  settle(settlement: ModelCallSettlement): Promise<void>
}
export type LeaseBudgetClient = (fence: ExecutionLeaseFence) => CloudBudgetClient

export class CloudBudgetError extends Error {
  readonly unsettledCall?: { callId: string; settlement: ModelCallSettlement }
  constructor(readonly code: 'BUDGET_BLOCKED' | 'ORG_QUOTA_BLOCKED' | 'BUDGET_SETTLEMENT_FAILED', cause?: unknown,
    settlement?: ModelCallSettlement) {
    super(code, { cause })
    if (settlement) this.unsettledCall = { callId: settlement.id, settlement }
  }
}

/** Replaying the same accounting receipt is idempotent. A model request is never retried here. */
export async function settleCloudModelCall(budget: CloudBudgetClient, settlement: ModelCallSettlement) {
  for (let attempt = 0; ; attempt++) {
    try { await budget.settle(settlement); return }
    catch (error) {
      if (attempt === 1 || error instanceof ExecutionJobError)
        throw new CloudBudgetError('BUDGET_SETTLEMENT_FAILED', error, settlement)
    }
  }
}
