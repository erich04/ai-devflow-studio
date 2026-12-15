import { isDeepStrictEqual } from 'node:util'
import type { NativeConversationRequest, NativeToolMessage } from '@ai-devflow/shared'
import { codingHistory, runtimeStateKey, runtimeStateMarker, withRuntimeState } from '../native-coding-context'
import type { CodingToolReceipt, NativeCodingSession } from '../native-coding-session'
import { compactAtBoundary } from '../ttl-microcompact'
import { preserveCodingResults } from './context-priority'
import { fileEdits } from './file-edits'
import { row } from './public-checks'
import { codingOutputProjection, taskBudgetProjection, withHistoryReader, type ListingReason } from './tool-menu'

// Runtime counters are appended only on the wire, sometimes inside the last
// JSON result. Never put them in a saved projection or replace a different turn.
function matchesTail(last: NativeToolMessage, tail: NativeToolMessage) {
  if (last.role === 'assistant') return tail.role === 'user' && tail.content.startsWith(runtimeStateMarker)
  if (tail.role === 'assistant') return false
  if (isDeepStrictEqual(last, tail)) return true
  const prefix = last.content + '\n\n' + runtimeStateMarker
  const state = tail.content.startsWith(prefix)
    ? tail.content.slice(prefix.length)
    : JSON.stringify(JSON.parse(tail.content)?.[runtimeStateKey])
  return !!state && isDeepStrictEqual(withRuntimeState([last], state)[0], tail)
}

const isRevision = (value: unknown): value is string => typeof value === 'string' && /^[\da-f]{64}$/.test(value)

function successfulResult(receipt: CodingToolReceipt | undefined, objective: number) {
  if (!receipt || receipt.status !== 'completed' || receipt.objectiveVersion !== objective || receipt.error) return
  const data = row(receipt.result)
  if (data && !data.error && !data.denied && data.executed !== false && isRevision(data.revision)) return data
}

// Only after an observed edit. Never replace the most recent successful
// search batch, a partial page or a previously projected result.
function earlierSearches(session: NativeCodingSession, active: NativeToolMessage[]) {
  const eligible = new Map<string, string>()
  const last = [...session.toolReceipts].reverse().find((r) => r.effect === 'write')
  const saved = successfulResult(last, session.objectiveVersion)
  if (
    !last ||
    !fileEdits.has(last.name) ||
    !Array.isArray(saved?.changedPaths) ||
    !saved.changedPaths.some((path) => typeof path === 'string' && path.length > 0)
  )
    return eligible
  const end = active.findIndex(
    (m) => m.role === 'tool' && m.tool_call_id === last.id && m.content === JSON.stringify(last.result),
  )
  if (end <= 0) return eligible
  const receipts = new Map(session.toolReceipts.map((r) => [r.id, r]))
  let newerSearch = false
  for (let i = active.length - 1; i >= 0; i--) {
    const m = active[i]!
    if (m.role !== 'assistant' || !m.tool_calls) continue
    let hit = false
    for (const [index, call] of m.tool_calls.entries()) {
      if (call.function.name !== 'search_text') continue
      const r = receipts.get(call.id),
        message = active[i + index + 1]
      if (
        !r ||
        r.name !== call.function.name ||
        r.effect !== 'read' ||
        message?.role !== 'tool' ||
        message.tool_call_id !== r.id
      )
        continue
      const data = successfulResult(r, session.objectiveVersion)
      if (
        !data ||
        !Array.isArray(data.matches) ||
        !data.matches.length ||
        message.content !== JSON.stringify(r.result) ||
        typeof r.input.query !== 'string' ||
        !isDeepStrictEqual(r.input, JSON.parse(call.function.arguments))
      )
        continue
      hit = true
      if (
        newerSearch &&
        i < end &&
        data.revision !== saved.revision &&
        data.nextOffset === null &&
        data.offset === 0 &&
        data.matches.length === data.returned &&
        data.returned === data.totalMatches
      )
        eligible.set(r.id, r.name)
    }
    if (hit) newerSearch = true
  }
  return eligible
}

export function shortenDiscovery(
  session: NativeCodingSession,
  request: NativeConversationRequest,
  registered: NativeConversationRequest['tools'],
  reason: ListingReason,
  scope: 'listings' | 'earlier_searches' = 'listings',
) {
  const tools = withHistoryReader(request.tools, registered)
  if (!tools.some((t) => t.function.name === 'read_history')) return
  const active = codingHistory(session)
  const last = active.at(-1),
    tail = request.messages.at(-1)
  if (!last || !tail || !matchesTail(last, tail)) return
  if (reason === codingOutputProjection && last.role !== 'user') return
  // A text-only response gets a separate runtime user message. Its assistant
  // text is part of the matched prefix and must not be overwritten.
  const count = last.role === 'assistant' ? active.length : active.length - 1
  if (!isDeepStrictEqual(active.slice(0, count), request.messages.slice(0, -1))) return

  const keep = preserveCodingResults(session, active)
  const eligible =
    scope === 'earlier_searches' && reason === taskBudgetProjection
      ? earlierSearches(session, active)
      : new Map<string, string>()
  if (scope === 'earlier_searches' && !eligible.size) return
  for (const r of session.toolReceipts) {
    if (r.name !== 'glob_files' && r.name !== 'list_directory') continue
    if (
      r.effect !== 'read' ||
      r.status !== 'completed' ||
      r.objectiveVersion !== session.objectiveVersion ||
      r.error
    )
      continue
    const data = r.result as Record<string, unknown> | undefined
    if (!data || data.error || data.denied || data.executed === false) continue
    if (!Array.isArray(r.name === 'list_directory' ? data.entries : data.files)) continue
    eligible.set(r.id, r.name)
  }
  if (!eligible.size) return
  for (const message of active) {
    if (message.role !== 'assistant') continue
    for (const call of message.tool_calls ?? []) {
      if (eligible.get(call.id) !== call.function.name) keep.add(call.id)
    }
  }
  const reduced = compactAtBoundary(active, 'transport_budget', { keepRecentToolResults: 1 }, undefined, keep)
  if (reduced.messages === active) return
  const local = { ...reduced, receipt: { ...reduced.receipt, reason } }
  return { local, tools, messages: [...local.messages.slice(0, count), tail] }
}
