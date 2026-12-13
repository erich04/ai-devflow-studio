import { afterEach, expect, it, vi } from 'vitest'
import { createRerankAdmission, type Permit } from './memory-rerank-admission'
import { rerankMemoryLanes, type MemoryReranker } from './project-memory-rerank'

const items = [
  { id: 'a', text: 'Release process', type: 'world' },
  { id: 'b', text: 'Abandon cart', type: 'world' },
] as const
const run = (helper: MemoryReranker, signal?: AbortSignal) =>
  rerankMemoryLanes([{ items, query: 'Abandon', protected: false }], helper, performance.now(), signal)
const finish = (ticket: Permit, outcome: 'fault' | 'ok' | 'cancel') => {
  if (!ticket.allowed) throw Error('expected permit')
  ticket.finish(outcome)
}
afterEach(() => {
  vi.useRealTimers()
})
it('bypasses repeated outages without losing the first pass and probes once after cooldown', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
  let step = 0
  const helper = vi.fn<MemoryReranker>(async () => {
    if (++step <= 2) throw Error('private')
    return [[0, 1]]
  })
  for (let i = 0; i < 2; i++) expect((await run(helper)).stats.rerankStatus).toBe('rerank_failed')
  const backed = await run(helper)
  expect(backed.stats).toMatchObject({ rerankStatus: 'reranked', rerankMethod: 'lexical', rerankBypass: 'cooldown', rerankRetryMs: 1000 })
  expect(backed.lists[0]).toEqual([items[1], items[0]])
  expect(helper).toHaveBeenCalledTimes(2)
  expect((await run(async () => [[0, 1]])).stats.rerankStatus).toBe('reranked')
  vi.advanceTimersByTime(1000)
  const probe = run(helper)
  expect((await run(helper)).stats).toMatchObject({ rerankStatus: 'rerank_skipped', rerankBypass: 'busy' })
  expect((await probe).stats).toMatchObject({ rerankStatus: 'reranked', rerankProbe: true })
  expect((await run(helper)).stats.rerankProbe).toBeUndefined()
})
it('counts independent deadlines but not cancellation, short budgets, or provider saturation', async () => {
  vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
  const helper = vi.fn<MemoryReranker>(async () => new Promise(() => {}))
  const timeout = async () => {
    const result = run(helper)
    await vi.advanceTimersByTimeAsync(351)
    expect((await result).stats.rerankStatus).toBe('rerank_timeout')
  }
  await timeout()
  const abort = new AbortController()
  const inFlight = run(helper, abort.signal)
  abort.abort()
  await expect(inFlight).rejects.toMatchObject({ name: 'AbortError' })
  helper.mockResolvedValueOnce(null)
  expect((await run(helper)).stats.rerankBypass).toBe('unavailable')
  const skipped = await rerankMemoryLanes([{ items, query: 'x', protected: false }], helper, performance.now() - 4999)
  expect(skipped.stats.rerankBypass).toBe('deadline')
  await timeout()
  expect((await run(helper)).stats.rerankBypass).toBe('cooldown')
  expect(helper).toHaveBeenCalledTimes(4)
})
it('ignores old completions, caps backoff and keeps cancellation neutral', () => {
  let now = 0
  const take = createRerankAdmission(() => now)
  const old = take()
  const a = take()
  expect(take()).toMatchObject({ allowed: false, reason: 'busy' })
  finish(a, 'fault')
  finish(a, 'fault')
  finish(take(), 'fault')
  for (const delay of [1000, 2000, 4000, 8000, 8000]) {
    expect(take()).toMatchObject({ retryMs: delay })
    now += delay
    finish(take(), 'cancel')
    const trial = take()
    expect(trial).toMatchObject({ probe: true })
    finish(trial, 'fault')
  }
  now += 8000
  finish(take(), 'ok')
  finish(old, 'fault')
  finish(take(), 'fault')
  expect(take()).toMatchObject({ allowed: true, probe: false })
})
