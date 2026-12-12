// @vitest-environment node
import { expect, it } from 'vitest'
import { firstPrefixMutation, MAX_TRACKED_SOURCES, PromptCacheBreakDetector } from './prompt-cache-break-detector'

const tool = (name: string, value = 'secret schema') => ({ name, schema: { description: value } })
const base = { model: 'secret model', system: 'secret system', tools: [tool('find'), tool('read')], prefixMessages: ['secret msg', 'second'], cacheControl: 'secret cache key', timestampMs: 0 }
type Input = Parameters<PromptCacheBreakDetector['recordPreCall']>[1]
function evaluate(next: Partial<Input>, prev = 10000, current = 7000) {
  const detector = new PromptCacheBreakDetector({ cacheTtlMs: 500 })
  detector.evaluatePostCall('secret source', detector.recordPreCall('secret source', base), prev)
  const snapshot = detector.recordPreCall('secret source', { ...base, timestampMs: 100, ...next })
  return { snapshot, event: detector.evaluatePostCall('secret source', snapshot, current) }
}
it.each<[Partial<Input>, string]>([
  [{ model: 'changed', system: 'changed' }, 'model'], [{ system: 'changed', tools: [] }, 'system'],
  [{ tools: [tool('find'), tool('read', 'new')] }, 'tool:read'], [{ tools: [tool('insert'), ...base.tools] }, 'tool:insert'],
  [{ tools: [tool('read')] }, 'tool:find'], [{ tools: [...base.tools].reverse() }, 'tool:read'],
  [{ prefixMessages: ['secret msg', 'changed'], cacheControl: 'new' }, 'prefix_message:1'], [{ prefixMessages: [] }, 'prefix_message:0'],
  [{ cacheControl: 'new' }, 'cache_control'], [{ prefixMessages: [...base.prefixMessages, 'append'] }, 'possible_server_eviction'],
])('identifies the earliest mutated segment for %j', (input, cause) => { expect(evaluate(input).event?.cause).toBe(cause) })
it('retains only content hashes, declared tool names, metrics and metadata', () => {
  const { snapshot, event } = evaluate({})
  for (const hash of [snapshot.model, snapshot.system, snapshot.toolsAggregate, ...snapshot.perToolSchemas.map(t => t.sha256), ...snapshot.prefixMessages, snapshot.cacheControl, event?.sourceDigest]) expect(hash).toMatch(/^[0-9a-f]{64}$/)
  expect(JSON.stringify([snapshot, event])).not.toContain('secret')
})
it('attributes a removed trailing duplicate and prioritizes an aggregate-only tool change', () => {
  const detector = new PromptCacheBreakDetector()
  const previous = detector.recordPreCall('source', { ...base, tools: [...base.tools, tool('find')] })
  detector.evaluatePostCall('source', previous, 10000)
  const current = detector.recordPreCall('source', base)
  expect(detector.evaluatePostCall('source', current, 6000)?.cause).toBe('tool:find')
  expect(firstPrefixMutation(previous, { ...current, perToolSchemas: previous.perToolSchemas, prefixMessages: [] })).toBe('tool:unknown')
})
it('applies both exact drop gates and excludes explicit and timed cache invalidation', () => {
  expect(evaluate({}, 40000, 38000).event).toBeUndefined()
  expect(evaluate({}, 3000, 1001).event).toBeUndefined()
  expect(evaluate({}, 39999, 37999).event?.drop).toBe(2000)
  for (const opts of [{ timestampMs: 500 }, { expectedCompaction: true }, { cacheTtlExpired: true }]) expect(evaluate(opts).event).toBeUndefined()
})
it('re-establishes the baseline if the first dispatch on a new projection returns no usage', () => {
  const detector = new PromptCacheBreakDetector()
  const send = (compactionBoundary: number) => detector.recordPreCall('s', { ...base, compactionBoundary })
  detector.evaluatePostCall('s', send(0), 12000)
  expect(send(1).expectedCompaction).toBe(true)
  // The provider rejected this dispatch, so there is no post-call observation.
  const next = send(1)
  expect(next.expectedCompaction).toBeUndefined()
  expect(detector.evaluatePostCall('s', next, 8000)).toBeUndefined()
  expect(detector.evaluatePostCall('s', send(1), 5000)?.drop).toBe(3000)
})
it('evicts the least recently used source without comparing the next call against another tenant', () => {
  const detector = new PromptCacheBreakDetector()
  function call(source: string, tokens: number) { return detector.evaluatePostCall(source, detector.recordPreCall(source, base), tokens) }
  for (let i = 0; i < 10; i++) call(String(i), 10000)
  call('0', 10000); call('10', 10000)
  expect(detector.trackedSources).toBe(10)
  expect(MAX_TRACKED_SOURCES).toBe(10)
  expect(call('0', 5000)?.cause).toBe('possible_server_eviction')
  expect(call('1', 5000)).toBeUndefined()
})
