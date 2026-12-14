// @vitest-environment node
import { it, expect } from 'vitest'
import { measureNavigation } from './navigation-metrics'
it('separates per-search suggestions and changed files from per-task entry and previous-read overlap', () => {
  const sample = {
    literal: 6,
    searches: [['a.test.js'], ['b.js', 'z.ts'], [], ['c.ts', 'z.ts']],
    links: [{ path: 'b.js' }, { path: 'b.js' }, { path: 'z.ts' }],
    reads: ['a.test.js', 'x.ts'],
  }
  const paths = ['a.test.js', 'c.ts', 'z.ts', 'notes.md']
  expect(measureNavigation(sample, paths)).toEqual({
    literal: 6,
    misses: 4,
    suggested: 3,
    overlap: 2,
    top: 1,
    paths: 2,
    symbols: 3,
    entryOverlap: 1,
    entryTop: 0,
    readOverlap: 0,
    extra: 1,
  })
  expect(measureNavigation({ ...sample, reads: ['c.ts'] }, paths)).toMatchObject({ readOverlap: 1, extra: 0 })
  expect(measureNavigation({ ...sample, links: [] }, paths)).toMatchObject({
    entryOverlap: 0,
    entryTop: 0,
    extra: 0,
  })
})
