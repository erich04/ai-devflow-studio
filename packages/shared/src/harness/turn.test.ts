import { describe, expect, it } from 'vitest'
import { advanceProgress, assessVerification, nextHarnessTurn, type HarnessProgress } from './turn'

describe('Native host decisions', () => {
  it('reserves the final opportunity for delivery without overruling a stop', () => {
    const limit = { used: 9, maximum: 10, activeRemainingMs: 90 }
    expect(nextHarnessTurn(limit)).toEqual({ remaining: 1, phase: 'submit' })
    expect(nextHarnessTurn({ ...limit, activeRemainingMs: 0 }).phase).toBe('stop')
    expect(nextHarnessTurn({ used: 10, maximum: 10 }).phase).toBe('stop')
    expect(nextHarnessTurn({ used: 7, maximum: 10 }).phase).toBe('finish')
    expect(nextHarnessTurn({ used: 1, maximum: 10 }).phase).toBe('work')
  })

  it('rehydrates a warning and stops only on a matching next result after delivery', () => {
    let state: HarnessProgress = { fingerprints: [] }
    for (const hash of ['a', 'b', 'a', 'b', 'a', 'b']) state = advanceProgress(state, 'read', hash, 3)
    expect(state.nudge).toEqual({ fingerprint: 'a', delivered: false })
    expect(advanceProgress(state, 'read', 'a', 3).stop).toBe(false)
    const restored = JSON.parse(JSON.stringify(state))
    restored.nudge.delivered = true
    expect(advanceProgress(restored, 'read', 'a', 3).stop).toBe(true)
    expect(advanceProgress(restored, 'read', 'new', 3).stop).toBe(false)
    expect(advanceProgress(restored, 'tool', 'a', 3).fingerprints).toEqual(['a'])
  })

  it('keeps inconclusive checks out of repair and bounds retries on distinct failed revisions', () => {
    expect(assessVerification({ outcome: 'unavailable', failedRevisions: 0 })).toBe('inconclusive')
    expect(assessVerification({ outcome: 'failed', failedRevisions: 1 })).toBe('repair')
    expect(assessVerification({ outcome: 'failed', failedRevisions: 2 })).toBe('repair')
    expect(assessVerification({ outcome: 'failed', failedRevisions: 3 })).toBe('exhausted')
    expect(assessVerification({ outcome: 'failed', failedRevisions: 1, lastTurn: true })).toBe('exhausted')
    expect(assessVerification({ outcome: 'passed', failedRevisions: 2, lastTurn: true })).toBe('accepted')
  })
})
