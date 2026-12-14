import { textEdits } from './file-edits'
import { experienceEvidence } from './experience'
import type { NativeToolMessage } from '@ai-devflow/shared'
import type { NativeCodingSession } from '../native-coding-session'
import type { CodingCapacityEvidence } from './capacity'

// Same observed hit threshold as the worker. A cold interval, changed
// objective, summary, incomplete receipt or inconsistent split loses the hint.
export function warmCodingPrefix(session: NativeCodingSession, cold: boolean) {
  const prior = session.attempts.at(-1)
  const usage = prior?.usage
  if (
    cold ||
    !prior ||
    prior.status !== 'completed' ||
    prior.objectiveVersion !== session.objectiveVersion ||
    session.compactions.at(-1)?.attemptId === prior.id ||
    !usage ||
    usage.usageCompleteness === 'partial' ||
    usage.missingUsageCount ||
    usage.cacheStatus === 'unknown'
  )
    return false
  const { inputTokens: total, cacheReadTokens: hit, cacheMissTokens: miss } = usage
  return (
    total !== undefined &&
    hit !== undefined &&
    Number.isSafeInteger(total) &&
    Number.isSafeInteger(hit) &&
    total > 0 &&
    hit >= total * 0.65 &&
    hit <= total &&
    (miss === undefined || hit + miss === total)
  )
}

export function deferCodingSummary(budget: CodingCapacityEvidence, warm: boolean) {
  return warm && !budget.blockedBy && budget.tokenPressure === 'soft' && budget.tokens < budget.inputBudget * 0.94
}

// Only host receipts for this objective establish priority. One latest edit,
// a subsequent read of its path and one failure can each protect a complete
// parallel exchange. Oversized groups still have the normal archive reader.
export function preserveCodingResults(session: NativeCodingSession, messages: NativeToolMessage[]) {
  const recent = session.toolReceipts
    .slice(-96)
    .filter((r) => r.objectiveVersion === session.objectiveVersion && r.status === 'completed')
    .reverse()
  const keep = new Set<string>()
  const selected = new Set<string>()
  const failed = recent.find((r) => {
    if (r.error) return true
    if (!r.result || typeof r.result !== 'object') return false
    const data = r.result as Record<string, unknown>
    return Boolean(
      data.error || data.status === 'failed' || (typeof data.exitCode === 'number' && data.exitCode !== 0),
    )
  })
  if (failed) selected.add(failed.id)
  const edit = recent.find(
    (r) => r.effect === 'write' && textEdits.has(r.name) && !r.error,
  )
  if (edit) {
    selected.add(edit.id)
    const read = recent.slice(0, recent.indexOf(edit)).find((r) => {
      if (r.name !== 'read_file' || !r.result || typeof r.result !== 'object') return false
      const result = r.result as Record<string, unknown>
      return (
        typeof result.path === 'string' && result.path === edit.input.path && typeof result.content === 'string'
      )
    })
    if (read) selected.add(read.id)
  }
  for (const id of experienceEvidence(session)) selected.add(id)
  if (!selected.size) return keep
  let remaining = 24 * 1024
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!
    if (message.role !== 'assistant' || !message.tool_calls?.some((call) => selected.has(call.id))) continue
    const bytes = Buffer.byteLength(JSON.stringify(messages.slice(i, i + message.tool_calls.length + 1)))
    if (bytes > remaining) continue
    remaining -= bytes
    for (const call of message.tool_calls) keep.add(call.id)
  }
  return keep
}
