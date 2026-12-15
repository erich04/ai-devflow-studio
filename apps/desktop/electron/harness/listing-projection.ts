import { isDeepStrictEqual } from 'node:util'
import type { NativeConversationRequest, NativeToolMessage } from '@ai-devflow/shared'
import { codingHistory, runtimeStateKey, runtimeStateMarker, withRuntimeState } from '../native-coding-context'
import type { NativeCodingSession } from '../native-coding-session'
import { compactAtBoundary } from '../ttl-microcompact'
import { preserveCodingResults } from './context-priority'
import { codingOutputProjection, withHistoryReader, type ListingReason } from './tool-menu'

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

export function shortenListings(
  session: NativeCodingSession,
  request: NativeConversationRequest,
  registered: NativeConversationRequest['tools'],
  reason: ListingReason,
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
  const listings = new Map<string, string>()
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
    listings.set(r.id, r.name)
  }
  if (!listings.size) return
  for (const message of active) {
    if (message.role !== 'assistant') continue
    for (const call of message.tool_calls ?? []) {
      if (listings.get(call.id) !== call.function.name) keep.add(call.id)
    }
  }
  const reduced = compactAtBoundary(active, 'transport_budget', { keepRecentToolResults: 1 }, undefined, keep)
  if (reduced.messages === active) return
  const local = { ...reduced, receipt: { ...reduced.receipt, reason } }
  return { local, tools, messages: [...local.messages.slice(0, count), tail] }
}
