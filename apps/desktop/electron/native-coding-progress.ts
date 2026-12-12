import { codingDigest } from './coding-candidate-workspace'
import type { NativeCodingSession } from './native-coding-session'
import type { CodingLoopTools } from './native-coding-loop'
import type { NativeToolCall } from '@ai-devflow/shared'

// Control tools, command polling and writes need their original scheduling.
// A read-only step can be compared after all its results have been recorded.
export function isObservation(calls: NativeToolCall[], effects: CodingLoopTools['effects']): boolean {
  return calls.length > 0 && calls.every(call => effects[call.function.name] === 'read' &&
    !['read_command', 'request_user_input', 'report_blocked', 'update_plan', 'propose_changeset', 'report_findings', 'await_task'].includes(call.function.name))
}

export function recordCodingProgress(session: NativeCodingSession, kind: 'read' | 'text' | 'tool', identity: unknown): void {
  const read = kind === 'read'
  if (read !== !!session.progressReads) {
    session.progressFingerprints = []
    delete session.progressNudge
    if (read) session.progressReads = true
    else delete session.progressReads
  }
  const fingerprint = codingDigest(JSON.stringify(identity))
  const limit = session.limits.noProgressLimit
  const maxPeriod = read ? 3 : 1
  session.progressFingerprints = [...session.progressFingerprints, fingerprint].slice(-maxPeriod * limit)
  if (session.progressNudge?.fingerprint !== fingerprint) delete session.progressNudge
  if (session.progressNudge?.delivered) {
    session.status = 'paused'
    session.pauseReason = 'no_progress'
    return
  }
  if (session.progressNudge) return
  // Detect e.g. A B A B A B. Warn only after the third complete cycle.
  // A repeat must match both the next request AND its fresh result to pause.
  for (let period = 1; period <= maxPeriod; period++) {
    const recent = session.progressFingerprints.slice(-period * limit)
    if (recent.length === period * limit && recent.every((value, i) => value === recent[i % period])) {
      session.progressNudge = { fingerprint:recent[0]!, delivered:kind === 'text' }
      return
    }
  }
}
