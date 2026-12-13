import { freezeSuite } from './suite'
import { issueLimits } from '../harness-trial-budget.mts'

export const arms = ['v2', 'v3', 'opencode', 'auto'] as const
export type Arm = (typeof arms)[number]

// Start positions rotate so no arm always inherits a primed provider cache.
// All development cases precede all holdouts. Each (case,arm) appears once.
export function schedule() {
  const tasks = freezeSuite()
  const ordered = ['development', 'holdout'].flatMap((split) => tasks.filter((item) => item.split === split))
  return ordered.flatMap((item, i) =>
    arms.map((_, j) => ({
      index: i * arms.length + j,
      ...item,
      arm: arms[(i + j) % arms.length]!,
    })),
  )
}

// Admission reserve for the frozen Flash route, in CNY at peak prices,
// independent of cache hits. Use one token per payload byte plus 8192 tokens
// of server framing per request, not as a claim about an actual invoice.
export const reserveCny = (issueLimits.bytes * 2 + issueLimits.calls * (8192 * 2 + issueLimits.output * 8)) / 1e6
