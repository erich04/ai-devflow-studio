import { expect, it } from 'vitest'
import { rankMemoryByRelevance as rank } from './memory-relevance'

it('without distinctBy a repeated source block still fills every slot', () => {
  const block = 'function parseWidget(input) { return cacheWidget(input) }'
  const rows = [
    { id: 'first-block', text: block },
    { id: 'second-block', text: block },
    { id: 'third-block', text: block },
  ]
  expect(rank(rows, 'widget cache', (row) => row.text).map((r) => r.item.id)).toEqual([
    'first-block',
    'second-block',
    'third-block',
  ])
})

it('distinctBy leaves a different matching section reachable after duplicate blocks', () => {
  const repeated = 'function parseWidget(input) { return cacheWidget(input) }'
  const rows = [
    { id: 'a-copy', text: repeated },
    { id: 'b-copy', text: repeated },
    { id: 'c-copy', text: repeated },
    { id: 'unique', text: 'function cacheWidget(input) { return normalizeWidget(input) }' },
  ]
  const results = rank(rows, 'widget cache', (row) => row.text, { distinctBy: (row) => row.text })
  expect(results.map((r) => r.item.id)).toEqual(['a-copy', 'unique'])
})

it('distinctBy is applied after scoring, filtering and ordering over the whole input', () => {
  const repeated = 'function parseWidget(input) { cacheWidget(input); cacheWidget(input) }'
  const rows = [
    { id: 'copy-1', text: repeated },
    { id: 'copy-2', text: repeated },
    { id: 'other', text: 'function cacheWidget(input) { return input }' },
    { id: 'weak', text: 'widget' },
  ]
  const plain = rank(rows, 'widget cache', (row) => row.text)
  const diverse = rank(rows, 'widget cache', (row) => row.text, { distinctBy: (row) => row.text })
  expect(plain).toHaveLength(4)
  expect(diverse).toEqual(plain.filter(({ item }) => item.id !== 'copy-2'))
  expect(diverse).toHaveLength(3)
  for (const result of diverse) {
    expect(plain.some(({ item }) => item === result.item)).toBe(true)
    expect(Object.keys(result).sort()).toEqual(['item', 'matchedTerms', 'score'])
  }
})

it('a higher-scoring later match keeps its identity, score and matchedTerms', () => {
  const later = { id: 'denser', text: 'widget widget widget', group: 'g' }
  const earlier = { id: 'sparse', text: 'widget', group: 'g' }
  const rows = [earlier, later]
  const plain = rank(rows, 'widget', (row) => row.text)
  expect(plain.map((r) => r.item.id)).toEqual(['denser', 'sparse'])
  const diverse = rank(rows, 'widget', (row) => row.text, { distinctBy: (row) => row.group })
  expect(diverse).toEqual([plain[0]])
  expect(diverse[0]?.item).toBe(later)
})

it('equal-scoring duplicates keep the stable tie order and pick the first one', () => {
  const rows = [
    { id: 'tie-1', text: 'widget cache', key: 'k' },
    { id: 'tie-2', text: 'widget cache', key: 'k' },
    { id: 'tie-3', text: 'widget cache', key: 'other' },
  ]
  const plain = rank(rows, 'widget cache', (row) => row.text)
  expect(plain.map((r) => r.item.id)).toEqual(['tie-1', 'tie-2', 'tie-3'])
  const diverse = rank(rows, 'widget cache', (row) => row.text, { distinctBy: (row) => row.key })
  expect(diverse.map((r) => r.item.id)).toEqual(['tie-1', 'tie-3'])
  expect(diverse[0]?.item).toBe(rows[0])
  expect(diverse[0]?.score).toBe(plain[0]?.score)
})

it('the empty string is a real distinct key', () => {
  const rows = [
    { id: 'blank-1', text: 'widget cache', key: '' },
    { id: 'blank-2', text: 'widget cache', key: '' },
    { id: 'named', text: 'widget cache', key: 'section' },
  ]
  const results = rank(rows, 'widget cache', (row) => row.text, { distinctBy: (row) => row.key })
  expect(results.map((r) => r.item.id)).toEqual(['blank-1', 'named'])
})

it('keys are exact strings and never normalized', () => {
  const rows = [
    { id: 'exact', text: 'widget cache', key: 'Block' },
    { id: 'lower', text: 'widget cache', key: 'block' },
    { id: 'padded', text: 'widget cache', key: ' block' },
  ]
  const results = rank(rows, 'widget cache', (row) => row.text, { distinctBy: (row) => row.key })
  expect(results.map((r) => r.item.id)).toEqual(['exact', 'lower', 'padded'])
})

it('filtering happens before distinctBy so a weak duplicate cannot hide a strong match', () => {
  const rows = [
    { id: 'weak', text: 'widget', key: 'k' },
    { id: 'strong', text: 'widget cache', key: 'k' },
  ]
  const scored: string[] = []
  const results = rank(rows, 'widget cache', (row) => row.text, {
    minMatchedTerms: 2,
    distinctBy: (row) => {
      scored.push(row.id)
      return row.key
    },
  })
  expect(scored).toEqual(['strong'])
  expect(results.map((r) => r.item.id)).toEqual(['strong'])
  expect(results[0]?.matchedTerms).toBe(2)
})
