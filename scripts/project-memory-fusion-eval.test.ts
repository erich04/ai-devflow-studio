// @vitest-environment node
import { expect, it } from 'vitest'
import { captureFusionPairs, measureFusionPairs } from './project-memory-fusion-eval'
import type { HindsightMemory } from '../apps/desktop/electron/hindsight-client'

const hit = (id: string): HindsightMemory => ({ id, type: 'world', text: id + ' synthetic statement' })

it('replays each pair against the same candidates, exposing deep consensus that displaced an intent', async () => {
  let calls = 0
  const common = Array.from({ length: 12 }, (_, i) => hit('stray-' + i))
  const suite = [{ query: 'alpha', expect: ['alpha'] }, { query: 'beta', expect: [/beta/u] }]
  const pairs = await captureFusionPairs(suite, async ({ query }) => {
    calls++
    if (query.includes('\n')) return [hit('main'), hit('other'), ...common]
    return [hit(query === 'alpha' ? 'alpha' : 'near'), hit('beta'), ...common]
  })
  expect(calls).toBe(6)
  const result = measureFusionPairs(suite, pairs)
  expect(result.pairs).toBe(2)
  expect(result.coding).toMatchObject({ primary: 0, rrf60: 0, rotation: 2, ranked: 2, gained: [0, 1], lost: [] })
  expect(result.small.ranked).toBe(2)
  expect(calls).toBe(6)
  expect(JSON.stringify(result)).not.toMatch(/synthetic|alpha|beta/u)
})

it('does not score skipped or mismatched candidate sets as a successful run', () => {
  expect(() => measureFusionPairs([{ query: 'one', expect: ['test'] }], [])).toThrow()
})

it('evaluates the source policy from two real retrievals per question, across both output limits', async () => {
  const { measureSourceSelection } = await import('./project-memory-fusion-eval')
  const suite = [{ query: 'Why move away from DiskStore?', expect: ['blocking'] }, { query: 'Default now?', expect: [/current/u] }]
  const calls: boolean[] = []
  const result = await measureSourceSelection(suite, async ask => {
    calls.push(ask.preferObservations!)
    return [hit(ask.preferObservations ? 'current' : 'blocking')]
  })
  expect(calls).toEqual([true, false, true, false])
  expect(result).toMatchObject({ questions: 2, mixedSelected: [0],
    coding: { observations: 1, mixed: 1, selected: 2 }, small: { observations: 1, mixed: 1, selected: 2 } })
})
