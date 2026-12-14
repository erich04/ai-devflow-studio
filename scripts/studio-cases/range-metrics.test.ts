// @vitest-environment node
import { expect, it } from 'vitest'
import { measureRanges, changedIntervals } from './range-metrics'

it('anchors initial insertions at one, other insertions at the previous line and deletions on the old side', () => {
  expect(
    changedIntervals('@@ -0,0 +1,2 @@\n@@ -8 +12 @@\n+@@ -12,3 +18 @@\n@@ -29,7 +31,0 @@ f\n@@ -102,0 +113,8 @@'),
  ).toEqual([
    [1, 1],
    [8, 8],
    [29, 35],
    [102, 102],
  ])
})

it('counts a multi-range change just once and spends the same lines for sequential reading', () => {
  const input = {
    lines: 350,
    startLine: 1,
    last: 100,
    ranges: [
      { startLine: 101, limit: 32 },
      { startLine: 229, limit: 32 },
      { startLine: 325, limit: 26 },
    ],
  }
  expect(
    measureRanges(input, [
      [1, 23],
      [100, 101],
      [132, 230],
      [190, 192],
      [323, 348],
      [194, 194],
    ]),
  ).toEqual({
    files: 1,
    suggested: 1,
    budget: 90,
    changes: 6,
    unseen: 4,
    sequential: 2,
    guided: 2,
    shared: 1,
    guidedFiles: 1,
    sequentialFiles: 1,
  })
})
it('reads back the remainder at EOF, retains files with no proposals in the denominator', () => {
  const input = { lines: 220, startLine: 100, last: 214, ranges: [{ startLine: 1, limit: 16 }] }
  const changes: [number, number][] = [
    [4, 5],
    [89, 89],
    [90, 91],
    [219, 219],
  ]
  expect(measureRanges(input, changes)).toMatchObject({
    budget: 16,
    unseen: 4,
    sequential: 2,
    guided: 1,
    shared: 0,
  })
  expect(measureRanges({ ...input, ranges: [] }, changes)).toMatchObject({
    files: 1,
    suggested: 0,
    budget: 0,
    unseen: 4,
    guided: 0,
    sequential: 0,
  })
})
