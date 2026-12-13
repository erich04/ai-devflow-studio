export type Outcome = 'ok' | 'fault' | 'cancel'
export type Permit =
  | { allowed: false; reason: 'busy' | 'cooldown'; retryMs: number }
  | { allowed: true; probe: boolean; finish(outcome: Outcome): void }

const MAX_UNRESOLVED = 2
const BASE_COOLDOWN_MS = 1000
const MAX_COOLDOWN_MS = 8000

// One local similarity helper. No query text, project data or wall-clock values.
export function createRerankAdmission(now: () => number = () => performance.now()): () => Permit {
  let unresolved = 0
  let consecutiveFaults = 0
  let openUntil = 0
  let cooldownMs = BASE_COOLDOWN_MS
  let probeInFlight = false
  // Bumped whenever the breaker opens or closes; outcomes from older epochs are stale.
  let epoch = 0

  const issue = (probe: boolean): Permit => {
    unresolved += 1
    if (probe) probeInFlight = true
    const issuedEpoch = epoch
    let finished = false
    return {
      allowed: true,
      probe,
      finish(outcome: Outcome): void {
        if (finished) return
        finished = true
        unresolved -= 1
        if (probe) probeInFlight = false
        if (outcome === 'cancel') return
        if (issuedEpoch !== epoch) return
        if (probe) {
          if (outcome === 'ok') {
            consecutiveFaults = 0
            openUntil = 0
            cooldownMs = BASE_COOLDOWN_MS
            epoch += 1
          } else {
            cooldownMs = Math.min(cooldownMs * 2, MAX_COOLDOWN_MS)
            openUntil = now() + cooldownMs
            epoch += 1
          }
          return
        }
        if (outcome === 'ok') {
          consecutiveFaults = 0
          return
        }
        consecutiveFaults += 1
        if (consecutiveFaults >= 2) {
          cooldownMs = BASE_COOLDOWN_MS
          openUntil = now() + cooldownMs
          epoch += 1
        }
      },
    }
  }

  return () => {
    const current = now()
    if (openUntil > 0) {
      if (current < openUntil) {
        return { allowed: false, reason: 'cooldown', retryMs: Math.ceil(openUntil - current) }
      }
      if (probeInFlight) return { allowed: false, reason: 'busy', retryMs: 0 }
      return issue(true)
    }
    if (unresolved >= MAX_UNRESOLVED) return { allowed: false, reason: 'busy', retryMs: 0 }
    return issue(false)
  }
}
