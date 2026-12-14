import type { NativeCodingSession } from '../native-coding-session'

// Match the public, persisted history page. Duplicated tool IDs are ambiguous.
export function toolMessageIndexes(session: Pick<NativeCodingSession, 'transcript'>) {
  const locations = new Map<string, number>()
  session.transcript.forEach((m, i) => {
    if (m.role === 'tool') locations.set(m.tool_call_id, locations.has(m.tool_call_id) ? -1 : i)
  })
  return locations
}
