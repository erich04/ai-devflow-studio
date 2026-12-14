// @vitest-environment node
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { estimatedCharge, affordableTrial } from './billing.mjs'

const known = { knownCostCny: 1.8, reservedCny: 0.2, accountedCny: 2 }
const stamp = '2026-12-13T17:00:00.000Z'
const fixture = [
  {
    quote: { model: 'deepseek-flash', createdAt: stamp },
    final: true,
    settled: true,
    costUsd: 0.27,
    settlement: {
      state: 'completed',
      usage: {
        cacheStatus: 'complete',
        usageCompleteness: 'final',
        inputTokens: 500000,
        cacheReadTokens: 0,
        outputTokens: 100000,
      },
    },
  },
]
test('only price reconciled Flash calls at the off-peak tariff, preserve all unknowns', () => {
  assert.equal(estimatedCharge(known, fixture, '2026-12-13T17:15:00.000Z').accountedCny, 1.1)
  for (const end of ['2026-12-14T01:00:00.000Z', 'invalid', '2026-12-13T16:00:00.000Z']) {
    assert.equal(estimatedCharge(known, fixture, end).accountedCny, 2)
  }
  assert.equal(estimatedCharge(known, [{ ...fixture[0], settled: false }], stamp).accountedCny, 2)
  assert.equal(estimatedCharge(known, [{ ...fixture[0], costUsd: 0.18 }], stamp).accountedCny, 2)
})
test('per-trial admission uses the lesser of the allowance and real balance less a cushion', () => {
  assert.equal(affordableTrial(27, [], 3), 0)
  assert.equal(affordableTrial(27, [], 12), 10)
  assert.equal(affordableTrial(27, [], 5), 4)
  assert.equal(affordableTrial(27, [known], 8), 6.8)
  assert.equal(affordableTrial(6.5, [known], 50), 4.5)
  assert.equal(affordableTrial(27, [], NaN), 0)
})
