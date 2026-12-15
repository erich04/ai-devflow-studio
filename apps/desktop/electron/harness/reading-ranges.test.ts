import { expect, it } from 'vitest'
import { suggestReadingRanges } from './reading-ranges'

const read = { startLine: 1, limit: 100 }
const source = () => Array.from({ length: 360 }, () => '// body')

it('pairs a continuation with two distant matches and discloses only range arguments', () => {
  const rows = source()
  rows[74] = 'newerSearchResponse'
  rows[236] = 'newerSearchResponse'
  rows[354] = 'search'
  const proposed = suggestReadingRanges(rows, read, 'discard a newerSearchResponse?')
  expect(proposed).toEqual([
    { startLine: 101, limit: 32 },
    { startLine: 229, limit: 32 },
    { startLine: 325, limit: 32 },
  ])
})

it('can look above a cursor and never re-reads the same range', () => {
  const rows = source()
  rows[69] = '// 不允许异步覆盖'
  rows[340] = '// 异步覆盖'
  expect(suggestReadingRanges(rows, { startLine: 320, limit: 50 }, '修复异步覆盖')).toEqual([
    { startLine: 289, limit: 31 },
    { startLine: 65, limit: 32 },
  ])
  expect(suggestReadingRanges(rows, { startLine: 1, limit: 300 }, '修复异步覆盖')).toEqual([
    { startLine: 333, limit: 28 },
  ])
})

it('skips small, complete, empty, unranked or oversize inputs', () => {
  const rows = source()
  rows[111] = 'alphaBeta'
  expect(suggestReadingRanges(rows.slice(0, 120), read, 'alphaBeta')).toEqual([])
  expect(suggestReadingRanges(rows, { startLine: 1, limit: 400 }, 'alphaBeta')).toEqual([])
  expect(suggestReadingRanges(rows, { startLine: 421, limit: 12 }, 'alphaBeta')).toEqual([])
  expect(suggestReadingRanges(rows, read, 'unrelated')).toEqual([])
  expect(suggestReadingRanges(rows, read, ' '.repeat(2048) + 'alphaBeta')).toEqual([])
  expect(suggestReadingRanges([...rows, ...new Array(12000).fill('body')], read, 'alphaBeta')).toEqual([])
  rows[111] = 'alphaBeta' + '😀'.repeat(10001)
  expect(suggestReadingRanges(rows, read, 'alphaBeta')).toEqual([])
})

it('reserves the adjacent block only once even when it ranks first', () => {
  const rows = source()
  rows[104] = 'saveSearch'
  rows[140] = 'search'
  expect(suggestReadingRanges(rows, read, 'saveSearch')).toEqual([
    { startLine: 101, limit: 32 },
    { startLine: 133, limit: 32 },
  ])
})

function pages(...titles: string[]) {
  return titles.flatMap((title) => [title, ...Array<string>(31).fill('')])
}

it('keeps the coordinates of the block next to the cursor when an earlier match repeats it', () => {
  const lines = pages('cacheKey', 'cache', 'setup', 'setup', 'cacheKey', 'cursor')
  expect(suggestReadingRanges(lines, { startLine: 161, limit: 32 }, 'cacheKey')).toEqual([
    { startLine: 129, limit: 32 },
    { startLine: 33, limit: 32 },
  ])
})

it('deduplicates exact text before limiting the result and leaves similar text available', () => {
  const lines = pages('read', 'refreshTask', 'refreshTask', 'refreshTask', 'refreshTask ', 'refresh')
  expect(suggestReadingRanges(lines, { startLine: 1, limit: 32 }, 'refreshTask')).toEqual([
    { startLine: 33, limit: 32 },
    { startLine: 129, limit: 32 },
    { startLine: 161, limit: 32 },
  ])
})

it('leaves room for a distant hit after repeated matches away from the cursor', () => {
  const lines = pages('cursor', 'setup', 'refreshTask', 'refreshTask', 'refreshTask', 'refresh')
  expect(suggestReadingRanges(lines, { startLine: 1, limit: 32 }, 'refreshTask')).toEqual([
    { startLine: 33, limit: 32 },
    { startLine: 65, limit: 32 },
    { startLine: 161, limit: 32 },
  ])
})

it('uses the adjacent coordinates for an equal match without adding irrelevant pages on short lists', () => {
  const cursor = { startLine: 97, limit: 32 }
  expect(suggestReadingRanges(pages('fetchData', 'setup', 'fetchData', 'cursor'), cursor, 'fetchData')).toEqual([
    { startLine: 65, limit: 32 },
  ])
  expect(suggestReadingRanges(pages('fetchData', 'setup', 'other', 'cursor'), cursor, 'fetchData')).toEqual([
    { startLine: 1, limit: 32 },
  ])
})
