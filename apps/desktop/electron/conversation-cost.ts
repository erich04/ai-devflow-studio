import type { ModelCostRecord } from '@ai-devflow/shared'
import type { WorkbenchConversation } from './workbench-conversation-contract'

export type ConversationCost = {
  confirmedUsd: number | null
  confirmed: number
  pending: number
  unlinked: number
}

type Row = Pick<
  ModelCostRecord,
  'sourceKind' | 'sourceId' | 'projectId' | 'originalUserId' | 'providerId' | 'model' | 'status' | 'costUsd'
>
type Source = Pick<WorkbenchConversation, 'messages'>

type Attempt = { providerId: string; model: string }

/** Join confirmed team charges by attempt identity, never by token counts or timestamps. */
export function conversationCost(
  session: Source,
  rows: readonly Row[],
  teamProjectId: string,
  userId: string,
): ConversationCost {
  const attempts = new Map<string, Attempt>()
  const conflicting = new Set<string>()
  let unlinked = 0

  for (const message of session.messages) {
    if (message.role !== 'notice' || !message.provider) continue
    const provider = { providerId: message.provider.id, model: message.provider.model }
    const ids = message.usage?.budgetAttemptIds?.filter((id) => typeof id === 'string' && id.length > 0) ?? []
    if (ids.length === 0) {
      unlinked += 1
      continue
    }
    // A relay may still be waiting for a final receipt for another sub-call.
    if (message.usage?.missingUsageCount) unlinked++
    for (const id of ids) {
      const seen = attempts.get(id)
      if (seen === undefined) {
        attempts.set(id, provider)
      } else if (seen.providerId !== provider.providerId || seen.model !== provider.model) {
        conflicting.add(id)
      }
    }
  }

  const candidates = new Map<string, Row>()
  for (const row of rows) {
    if (row.sourceKind !== 'model_call') continue
    const sourceId = row.sourceId
    if (typeof sourceId !== 'string' || !attempts.has(sourceId)) continue
    if (candidates.has(sourceId)) conflicting.add(sourceId)
    else candidates.set(sourceId, row)
  }

  let confirmed = 0
  let pending = 0
  let total = 0

  for (const [id, attempt] of attempts) {
    const row = candidates.get(id)
    if (
      conflicting.has(id) ||
      !row ||
      row.projectId !== teamProjectId ||
      row.originalUserId !== userId ||
      row.providerId !== attempt.providerId ||
      row.model !== attempt.model ||
      row.status !== 'settled' ||
      row.costUsd === null ||
      !Number.isFinite(row.costUsd) ||
      row.costUsd < 0
    ) {
      pending += 1
      continue
    }
    confirmed += 1
    total += row.costUsd
  }

  return {
    confirmedUsd: confirmed === 0 ? null : Number(total.toFixed(10)),
    confirmed,
    pending,
    unlinked,
  }
}
