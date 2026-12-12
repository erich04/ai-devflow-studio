import type { ExecutionLeaseFence, ModelCallQuote, ModelCallSettlement, OrgQuotaDecision } from '@ai-devflow/shared'

export type CloudBudgetAdmission = { accepted: boolean; orgQuota?: OrgQuotaDecision; decision?: { blocksRun: boolean } }
export interface CloudBudgetClient {
  reserve(quote: ModelCallQuote): Promise<CloudBudgetAdmission>
  settle(settlement: ModelCallSettlement): Promise<void>
}
export type LeaseBudgetClient = (fence: ExecutionLeaseFence) => CloudBudgetClient

export class CloudBudgetError extends Error {
  constructor(readonly code: 'BUDGET_BLOCKED' | 'ORG_QUOTA_BLOCKED' | 'BUDGET_SETTLEMENT_FAILED', cause?: unknown) {
    super(code, { cause })
  }
}
