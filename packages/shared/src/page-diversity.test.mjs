import {test} from 'node:test'
import assert from 'node:assert/strict'
import {rankMemoryByRelevance as rank} from './memory-relevance.ts'

const collapse = (results) => {
  const seen = new Set()
  return results.filter(({item}) => {
    const key = item.text
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

test('without distinctBy a repeated source block still fills every slot', () => {
  const block = 'function parseWidget(input) { return cacheWidget(input) }'
  const rows = [
    {id: 'first-block', text: block},
    {id: 'second-block', text: block},
    {id: 'third-block', text: block},
  ]
  assert.deepEqual(rank(rows, 'widget cache', row => row.text).map(r => r.item.id), [
    'first-block',
    'second-block',
    'third-block',
  ])
})

test('distinctBy leaves a different matching section reachable after duplicate blocks', () => {
  const repeated = 'function parseWidget(input) { return cacheWidget(input) }'
  const rows = [
    {id: 'a-copy', text: repeated},
    {id: 'b-copy', text: repeated},
    {id: 'c-copy', text: repeated},
    {id: 'unique', text: 'function cacheWidget(input) { return normalizeWidget(input) }'},
  ]
  const results = rank(rows, 'widget cache', row => row.text, {distinctBy: row => row.text})
  assert.deepEqual(results.map(r => r.item.id), ['a-copy', 'unique'])
})

test('distinctBy is applied after scoring, filtering and ordering over the whole input', () => {
  const repeated = 'function parseWidget(input) { cacheWidget(input); cacheWidget(input) }'
  const rows = [
    {id: 'copy-1', text: repeated},
    {id: 'copy-2', text: repeated},
    {id: 'other', text: 'function cacheWidget(input) { return input }'},
    {id: 'weak', text: 'widget'},
  ]
  const plain = rank(rows, 'widget cache', row => row.text)
  const diverse = rank(rows, 'widget cache', row => row.text, {distinctBy: row => row.text})
  assert.equal(diverse.length, plain.length - 1)
  assert.deepEqual(diverse, collapse(plain))
  for (const result of diverse) {
    const same = plain.find(r => r.item === result.item)
    assert.ok(same, 'each winner is the original item object')
    assert.equal(result.score, same.score)
    assert.equal(result.matchedTerms, same.matchedTerms)
  }
  assert.equal(Object.keys(diverse[0]).length, 3)
})

test('the winner keeps its identity, score and matchedTerms rather than the earlier input row', () => {
  const later = {id: 'denser', text: 'widget widget widget', group: 'g'}
  const earlier = {id: 'sparse', text: 'widget', group: 'g'}
  const rows = [earlier, later]
  const plain = rank(rows, 'widget', row => row.text)
  assert.deepEqual(plain.map(r => r.item.id), ['denser', 'sparse'])
  const diverse = rank(rows, 'widget', row => row.text, {distinctBy: row => row.group})
  assert.equal(diverse.length, 1)
  assert.equal(diverse[0].item, later)
  assert.equal(diverse[0].score, plain[0].score)
  assert.equal(diverse[0].matchedTerms, plain[0].matchedTerms)
})

test('equal-scoring duplicates keep the stable tie order and pick the first one', () => {
  const rows = [
    {id: 'tie-1', text: 'widget cache', key: 'k'},
    {id: 'tie-2', text: 'widget cache', key: 'k'},
    {id: 'tie-3', text: 'widget cache', key: 'other'},
  ]
  const plain = rank(rows, 'widget cache', row => row.text)
  assert.deepEqual(plain.map(r => r.item.id), ['tie-1', 'tie-2', 'tie-3'])
  const diverse = rank(rows, 'widget cache', row => row.text, {distinctBy: row => row.key})
  assert.deepEqual(diverse.map(r => r.item.id), ['tie-1', 'tie-3'])
  assert.equal(diverse[0].item, rows[0])
  assert.equal(diverse[0].score, plain[0].score)
})

test('the empty string is a real distinct key', () => {
  const rows = [
    {id: 'blank-1', text: 'widget cache', key: ''},
    {id: 'blank-2', text: 'widget cache', key: ''},
    {id: 'named', text: 'widget cache', key: 'section'},
  ]
  const results = rank(rows, 'widget cache', row => row.text, {distinctBy: row => row.key})
  assert.deepEqual(results.map(r => r.item.id), ['blank-1', 'named'])
})

test('keys are exact strings and never normalized', () => {
  const rows = [
    {id: 'exact', text: 'widget cache', key: 'Block'},
    {id: 'lower', text: 'widget cache', key: 'block'},
    {id: 'padded', text: 'widget cache', key: ' block'},
  ]
  const results = rank(rows, 'widget cache', row => row.text, {distinctBy: row => row.key})
  assert.deepEqual(results.map(r => r.item.id), ['exact', 'lower', 'padded'])
})

test('filtering happens before distinctBy so a weak duplicate cannot hide a strong match', () => {
  const rows = [
    {id: 'weak', text: 'widget', key: 'k'},
    {id: 'strong', text: 'widget cache', key: 'k'},
  ]
  const results = rank(rows, 'widget cache', row => row.text, {
    minMatchedTerms: 2,
    distinctBy: row => row.key,
  })
  assert.deepEqual(results.map(r => r.item.id), ['strong'])
  assert.equal(results[0].matchedTerms, 2)
})
