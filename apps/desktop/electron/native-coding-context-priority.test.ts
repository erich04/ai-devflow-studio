// @vitest-environment node
import { expect, it } from 'vitest'
import { boundedContext } from './native-coding-context-fixture'
import { codingRequestBudget } from './native-coding-capacity'
import { codingContext } from './native-coding-context'
import { ContextCollapseEngine } from './context-collapse'
import { compactAtBoundary } from './ttl-microcompact'
import { preserveCodingResults, warmCodingPrefix } from './native-coding-context-priority'

it('uses a verified warm prefix only between soft and 94 percent and never past a hard stop', () => {
  const { session, provider, input } = boundedContext(9, 96000, 2200)
  const max = codingRequestBudget(provider, input).tokens
  const resolve = provider.resolveRequestPolicy!
  let ratio = 0.85
  provider.resolveRequestPolicy = (r) => ({ ...resolve(r), contextTokens: 8000 + 4096 + Math.ceil(max / ratio) })
  const decision = () => warmCodingPrefix(session, false)
  const next = () => codingContext(session, provider, input, undefined, { warm: decision() })
  expect(next().compact).toBeDefined()
  const prior = {
    id: 'prev',
    status: 'completed' as const,
    operationKey: 'op',
    step: 1,
    objectiveVersion: session.objectiveVersion,
    createdAt: session.createdAt,
    requestDigest: 'b'.repeat(64),
    usage: { inputTokens: 1000, cacheReadTokens: 650, outputTokens: 25 },
  }
  session.attempts.push(prior)
  expect(decision()).toBe(true)
  expect(warmCodingPrefix(session, true)).toBe(false)
  expect(next().compact).toBeUndefined()
  prior.usage.cacheReadTokens = 649
  expect(next().compact).toBeDefined()
  prior.usage.cacheReadTokens = 960
  for (const value of [0.945, 1.2]) {
    ratio = value
    expect(next().compact).toBeDefined()
  }
  session.attempts[0]!.usage!.usageCompleteness = 'partial'
  expect(decision()).toBe(false)
})

it('retains the latest validated failure and active edit batch while folding unrelated results', async () => {
  const { session } = boundedContext(8, 96000, 3000)
  const raw = session.transcript
  const write = raw[1]!
  if (write.role !== 'assistant') throw Error()
  write.tool_calls![0]!.function.name = 'apply_patch'
  const closed = {
    objectiveVersion: 1,
    status: 'completed' as const,
    input: { path: 'case0.txt' },
    inputDigest: 'd'.repeat(64),
  }
  session.toolReceipts.push(
    { ...closed, id: 'r0', name: 'apply_patch', effect: 'write', result: { changedPaths: ['case0.txt'] } },
    { ...closed, id: 's2', name: 'repo_status', effect: 'read', error: 'REVIEW_NEEDED' },
    {
      ...closed,
      id: 'r3',
      name: 'read_file',
      effect: 'read',
      result: { path: 'case0.txt', startLine: 1, content: 'current' },
    },
  )
  const keep = preserveCodingResults(session, raw)
  expect([...keep].sort()).toEqual(['r0', 'r2', 'r3', 's0', 's2', 's3'])
  const engine = new ContextCollapseEngine({ enabled: true })
  await engine.schedule(raw)
  const reduced = compactAtBoundary(raw, 'window_threshold', { keepRecentToolResults: 1 }, engine, keep)
  expect(reduced.receipt.collapsedSpansCommitted).toBe(4)
  for (const index of [3, 9, 12, 24]) expect(reduced.messages).toContainEqual(raw[index])
  session.objectiveVersion++
  expect(preserveCodingResults(session, raw).size).toBe(0)
})
