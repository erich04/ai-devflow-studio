import { repeatedObservation } from '../native-conversation-protocol'

export const maxHarnessRepairs = 2

/** A slot includes the next reply. This decision can spend an existing
 * reservation but can never authorize a model, tool, or final delivery. */
export function nextHarnessTurn(input: { used: number; maximum: number; activeRemainingMs?: number }) {
  const remaining = input.maximum - input.used
  if (!Number.isSafeInteger(remaining) || input.used < 0 || remaining <= 0 ||
      (input.activeRemainingMs !== undefined && !(input.activeRemainingMs > 0))) {
    return { phase: 'stop' as const, remaining: 0 }
  }
  const phase = remaining === 1 ? 'submit' : remaining <= 3 ? 'finish' : 'work'
  return { phase, remaining } as const
}

export interface HarnessProgress {
  fingerprints: string[]
  reads?: true
  nudge?: { fingerprint: string; delivered: boolean }
}

/** One transition per whole tool batch. The adapter hashes the request and
 * fresh result without transient call IDs. A pending warning is durable and
 * cannot pause the next turn until the host actually delivered it. */
export function advanceProgress(previous: HarnessProgress, kind: 'read' | 'text' | 'tool', fingerprint: string, limit: number) {
  const read = kind === 'read'
  const same = read === !!previous.reads
  const periods = read ? 3 : 1
  const fingerprints = [...(same ? previous.fingerprints : []), fingerprint].slice(-periods * limit)
  const pending = same && previous.nudge?.fingerprint === fingerprint ? previous.nudge : undefined
  const expected = pending ? undefined : repeatedObservation(fingerprints, limit, periods)
  const nudge = pending ?? (expected ? { fingerprint: expected, delivered: kind === 'text' } : undefined)
  return {
    fingerprints, ...(read ? { reads: true as const } : {}), ...(nudge ? { nudge } : {}),
    stop: pending?.delivered === true,
  }
}

export function assessVerification(input: {
  outcome: 'passed' | 'failed' | 'unavailable'
  failedRevisions: number
  lastTurn?: boolean
}) {
  if (input.outcome === 'passed') return 'accepted'
  if (input.outcome === 'unavailable') return 'inconclusive'
  return input.lastTurn || input.failedRevisions > maxHarnessRepairs ? 'exhausted' : 'repair'
}
