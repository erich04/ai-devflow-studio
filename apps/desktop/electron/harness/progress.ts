import { expectedFileDigest } from './edit-reference'
import { textRead, textWrite } from './file-receipt'
import { textEdits } from './file-edits'
import { codingDigest } from '../coding-candidate-workspace'
import type { NativeCodingSession } from '../native-coding-session'
import type { CodingLoopTools } from '../native-coding-loop'
import { advanceProgress, type NativeToolCall, type NativeToolMessage } from '@ai-devflow/shared'
import { codingIdentifiers } from '../coding-repository-focus'

// Control tools, command polling and writes need their original scheduling.
// A read-only step can be compared after all its results have been recorded.
export function isObservation(calls: NativeToolCall[], effects: CodingLoopTools['effects']): boolean {
  return calls.length > 0 && calls.every(call => effects[call.function.name] === 'read' &&
    !['read_command', 'request_user_input', 'report_blocked', 'update_plan', 'propose_changeset', 'report_findings', 'await_task'].includes(call.function.name))
}

// Like observations, compare file edits once their outcomes are known.
// This does not change how the tools are ordered or authorized.
export function fileEditGroup(calls: NativeToolCall[], effects: CodingLoopTools['effects']) {
  return calls.length > 0 && calls.every(({function: {name}}) =>
    textEdits.has(name) && effects[name] === 'write')
}

function unchanged(path: unknown, revision: string) {
  return ['unchanged', path, revision]
}

export function editOutcome(call: NativeToolCall, result: unknown) {
  const outcome = result as { revision?: unknown; changedPaths?: unknown; error?: unknown; denied?: unknown; executed?: unknown } | undefined
  if (outcome && typeof outcome.revision === 'string' && !outcome.error && !outcome.denied &&
      outcome.executed !== false && Array.isArray(outcome.changedPaths) && !outcome.changedPaths.length) {
    // Rewriting the same bytes in a different-sized hunk is still a no-op.
    return unchanged(JSON.parse(call.function.arguments).path, outcome.revision)
  }
  return [call.function, result]
}

// In one observed loop the model kept alternating a no-op and a fresh
// view of the same bytes. Keep the edit warning for this one observation.
// A different file, another read, any real edit or steering breaks the chain.
export function rereadsUnchangedEdit(session: NativeCodingSession, calls: NativeToolCall[]) {
  const prior = session.progressFingerprints.at(-1)
  if (!prior || session.progressReads || calls.length !== 1) return false
  const latest = session.toolReceipts.at(-1)
  const edit = session.toolReceipts.at(-2)
  if (!latest || latest.id !== calls[0]?.id || !edit) return false
  const { path, expectedHash } = edit.input
  if (typeof path !== 'string' || typeof expectedHash !== 'string') return false
  const read = textRead(session, latest, path)
  const result = textWrite(session, edit, path)
  if (
    !read ||
    !result ||
    typeof result.revision !== 'string' ||
    result.revision !== read.result.revision ||
    !Array.isArray(result.changedPaths) ||
    result.changedPaths.length !== 0
  ) return false
  const group = [unchanged(path, result.revision)]
  return prior === codingDigest(JSON.stringify(group)) &&
    read.hash === expectedFileDigest(session, edit.name, path, expectedHash)
}

export function recordCodingProgress(session: NativeCodingSession, kind: 'read' | 'text' | 'tool', identity: unknown): void {
  const next = advanceProgress({
    fingerprints: session.progressFingerprints,
    ...(session.progressReads && { reads: true }),
    ...(session.progressNudge && { nudge: session.progressNudge }),
  }, kind, codingDigest(JSON.stringify(identity)), session.limits.noProgressLimit)
  session.progressFingerprints = next.fingerprints
  if (next.reads) session.progressReads = true
  else delete session.progressReads
  if (next.nudge) session.progressNudge = next.nudge
  else delete session.progressNudge
  if (next.stop) {
    session.status = 'paused'
    session.pauseReason = 'no_progress'
  }
}

// Different queries can spend a whole run without repeating a fingerprint.
// Only count current, visible groups. A pointer, a model assertion and a path
// in a search result are not proof that a source page was read.
export function discoveryGuidance(session: NativeCodingSession, visible: NativeToolMessage[]) {
  if (
    !session.progressReads ||
    session.progressFingerprints.length < 3 ||
    session.progressNudge ||
    !session.binding?.executionGranted ||
    session.parent ||
    session.privateAcceptanceFor ||
    session.objectiveVersion !== 1
  )
    return
  const terms = codingIdentifiers(session.objective)
  if (!terms.length) return
  const seen = new Set<string>()
  let groups = 0,
    searches = 0,
    emptySearches = 0,
    remaining = 256 * 1024
  const outputs = new Map<string, string>()
  for (
    let i = visible.length - 1;
    i >= 0 && i >= visible.length - 54 && groups < session.progressFingerprints.length;
    i--
  ) {
    const message = visible[i]!
    if (message.role === 'user') break
    if (message.role === 'tool') {
      remaining -= Buffer.byteLength(message.content)
      if (remaining < 0) break
      outputs.set(message.tool_call_id, message.content)
      continue
    }
    if (!message.tool_calls?.length || message.tool_calls.some((call) => !outputs.has(call.id))) break
    for (const call of message.tool_calls) {
      const name = call.function.name
      let result: Record<string, unknown>
      try {
        result = JSON.parse(outputs.get(call.id)!)
      } catch {
        continue
      }
      if (!result || result.error) continue
      if (name === 'search_text' || name === 'glob_files') {
        const count = name === 'search_text' ? result.totalMatches : result.totalFiles
        if (Number.isSafeInteger(count)) {
          searches++
          if (count === 0) emptySearches++
        }
      }
      if (name !== 'read_file' && name !== 'read_ranges') continue
      if (
        typeof result.path !== 'string' ||
        result.path.startsWith('.devflow-output/') ||
        typeof result.hash !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(result.hash)
      )
        continue
      const pages = name === 'read_file' ? [result] : result.ranges
      if (!Array.isArray(pages)) continue
      for (const page of pages) {
        if (typeof page?.content !== 'string') continue
        for (const term of terms) if (page.content.includes(term)) seen.add(term)
      }
    }
    outputs.clear()
    groups++
  }
  if (groups < 3 || !searches || !seen.size) return
  return {
    groups,
    identifiersSeen: seen.size,
    identifiersRequested: terms.length,
    emptySearches,
    guidance:
      'Several read-only turns have spent budget. Some requested identifiers occur in source already read. These are text matches only. Check the approved contract and the code you have. If they settle the change, use the current hash to stage the minimal patch now and reserve time for verification. If a material fact is missing, name it and target just that gap. Avoid broad searches for examples outside the task.',
  }
}
