import {
  ExecutionJobError,
  type ExecutionLeaseFence,
  type GatewayOutcome,
  type GatewayRoute,
  type ModelCallQuote,
  type ModelCallSettlement,
  type OrgQuotaDecision,
} from '@ai-devflow/shared'

export type CloudBudgetAdmission = {
  accepted: boolean
  route?: GatewayRoute
  gatewayBlock?: 'circuit_open'
  orgQuota?: OrgQuotaDecision
  decision?: { blocksRun: boolean }
}
export interface CloudBudgetClient {
  reserve(quote: ModelCallQuote): Promise<CloudBudgetAdmission>
  settle(settlement: ModelCallSettlement, outcome?: GatewayOutcome): Promise<void>
}
export type LeaseBudgetClient = (fence: ExecutionLeaseFence) => CloudBudgetClient

export class CloudBudgetError extends Error {
  readonly unsettledCall?: { callId: string; settlement: ModelCallSettlement }
  constructor(
    readonly code: 'BUDGET_BLOCKED' | 'ORG_QUOTA_BLOCKED' | 'BUDGET_SETTLEMENT_FAILED',
    cause?: unknown,
    settlement?: ModelCallSettlement,
  ) {
    super(code, { cause })
    if (settlement) this.unsettledCall = { callId: settlement.id, settlement }
  }
}

/** Replaying the same accounting receipt is idempotent. A model request is never retried here. */
export async function settleCloudModelCall(
  budget: CloudBudgetClient,
  settlement: ModelCallSettlement,
  outcome?: GatewayOutcome,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      if (outcome) await budget.settle(settlement, outcome)
      else await budget.settle(settlement)
      return
    } catch (error) {
      if (attempt === 1 || error instanceof ExecutionJobError)
        throw new CloudBudgetError('BUDGET_SETTLEMENT_FAILED', error, settlement)
    }
  }
}
