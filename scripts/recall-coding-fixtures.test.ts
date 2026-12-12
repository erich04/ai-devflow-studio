// @vitest-environment node
import { expect, it } from 'vitest'
import { preferNearbyRevision } from '../apps/desktop/electron/project-memory-recall'
import { singleHitTrials } from './recall-coding-fixtures'

it.each(singleHitTrials)('selects the expected record under a one-item limit for $id', task => {
  const ranked = preferNearbyRevision(task.question, task.hits, Date.parse('2026-12-12T00:00:00Z'))
  expect(ranked[0]?.id).toBe(task.best)
  expect(ranked.map(item => item.id).sort()).toEqual(task.hits.map(item => item.id).sort())
})
