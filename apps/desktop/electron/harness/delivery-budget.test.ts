// @vitest-environment node
import { expect, it } from 'vitest'
import { createNativeCodingSession, type CodingModelAttempt } from '../native-coding-session'
import { planDelivery, fitCodingOutput, fitWireOutput } from './delivery-budget'

const now = '2026-12-12T19:00:00.000Z'
function start(id: string, tokens: number) {
  const session = createNativeCodingSession({
    id,
    localProjectId: 'p',
    codingRunId: id,
    workflowRunId: 'run',
    nodeId: 'build',
    objective: 'Keep runtime behavior',
    providerId: 'deepseek',
    model: 'deepseek-flash',
    now,
  })
  session.taskBudget = {
    taskId: id,
    rootId: 'root',
    maxTokens: tokens,
    maxCostUsd: 1,
    rootMaxTokens: 50000,
    rootMaxCostUsd: 1,
  }
  return session
}
function attempt(id: string, inputTokens = 10000, cacheReadTokens = 1000): CodingModelAttempt {
  return {
    id,
    step: 1,
    objectiveVersion: 1,
    requestDigest: 'f'.repeat(64),
    status: 'completed',
    operationKey: id,
    createdAt: now,
    completedAt: '2026-12-12T19:00:10.000Z',
    usage: { inputTokens, cacheReadTokens, outputTokens: 1000 },
  }
}
const time = { steps: 10, milliseconds: 200000, now, verified: true }
it('uses cache misses and output and observes the tighter of root and child across preflight and retries', () => {
  const root = start('root', 50000),
    child = start('child', 28000),
    author = start('private', 20000)
  child.attempts.push(attempt('a'), { ...attempt('b'), status: 'not_sent' })
  root.attempts.push(attempt('c', 18000, 0))
  author.attempts.push(attempt('d', 5000, 0))
  const childPlan = planDelivery(child, [root, author, child], time)
  expect(childPlan.remainingTokens).toBe(15000)
  expect(childPlan.remainingUsd).toBeGreaterThan(0)
  expect(childPlan.advice).toMatchObject({ estimatedCalls: 1, resource: 'tokens' })
  expect(JSON.stringify(childPlan.advice)).not.toMatch(/USD|root|private|0\.9/i)
  expect(planDelivery(child, [root, child], time).remainingTokens).toBe(18000)
  expect(root.taskBudget?.maxTokens).toBe(50000)
})
it('does not treat missing or partial usage as a zero-cost turn', () => {
  const root = start('root', 50000)
  for (const status of ['started', 'completed', 'unknown'] as const) {
    root.attempts = [
      { ...attempt('1'), status, usage: { inputTokens: 4, outputTokens: 2, usageCompleteness: 'partial' } },
    ]
    expect(planDelivery(root, [root], time)).toMatchObject({ remainingTokens: null, remainingUsd: null })
  }
  root.attempts = [attempt('1')]
  const custom = planDelivery(root, [root], { ...time, verified: false })
  expect(custom.remainingUsd).toBeNull()
  expect(custom.advice).toBeUndefined()
})
it('uses elapsed time and cost for guidance and never increases an allowance', () => {
  const root = start('root', 50000)
  root.attempts.push(attempt('a'))
  expect(planDelivery(root, [root], { ...time, milliseconds: 17000 }).advice).toMatchObject({
    estimatedCalls: 1,
    resource: 'time',
  })
  root.taskBudget!.maxCostUsd = 0.006
  const narrow = planDelivery(root, [root], time)
  expect(narrow.advice?.resource).toBe('cost')
  expect(fitCodingOutput(narrow, 11000, 65536)).toBeLessThan(65536)
  const roomy = planDelivery(start('root', 50000), [start('root', 50000)], time)
  expect(fitCodingOutput(roomy, 12000, 3072)).toBe(3072)
  expect(fitCodingOutput(roomy, 12000, 65536)).toBeGreaterThanOrEqual(2048)
  expect(fitCodingOutput(roomy, 12000, 65536)).toBeLessThanOrEqual(38000)
  expect(fitCodingOutput(roomy, 12000, 128)).toBe(128)
  expect(planDelivery(root, [root], { ...time, steps: 1, verified: false }).advice?.resource).toBe('steps')
})

it('fits an otherwise refused final local report to the ledger estimate without raising either limit', () => {
  const review = start('review', 48000)
  review.providerId = 'local'
  review.model = 'local-test'
  review.taskBudget!.maxCostUsd = 0
  review.taskBudget!.rootMaxCostUsd = 0
  review.attempts.push(attempt('spent', 27893))
  const clock = { ...time, verified: false, steps: 1 }
  const plan = planDelivery(review, [review], clock)
  expect(plan.remainingTokens).toBe(20107)
  const wire = '查'.repeat(14931) // 44,793 bytes. The local ledger reserves ceil(bytes / 4) + 1024.
  expect(fitWireOutput(plan, wire, 8192)).toBe(7884)
  expect(fitWireOutput(plan, wire, 512)).toBe(512)
  expect(fitWireOutput(plan, 'short', 8192)).toBe(8192)
  expect(review.taskBudget!.maxTokens).toBe(48000)

  const denied: CodingModelAttempt = { ...attempt('unbilled'), unbilledResponse: true, error: 'HTTP 429' }
  delete denied.usage
  review.attempts.push(denied)
  expect(fitWireOutput(planDelivery(review, [review], clock), wire, 8192)).toBe(7884)

  // A local estimate is never a price bound for an arbitrary remote endpoint.
  review.providerId = 'other'
  expect(fitWireOutput(planDelivery(review, [review], clock), wire, 8192)).toBe(8192)
  review.providerId = 'local'
  review.attempts.push({ ...attempt('unknown'), status: 'unknown' })
  expect(fitWireOutput(planDelivery(review, [review], clock), wire, 8192)).toBe(8192)
})
