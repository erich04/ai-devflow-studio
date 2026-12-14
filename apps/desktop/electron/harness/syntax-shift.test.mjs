import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sameDiagnostic, SyntaxHistory } from './syntax-history.ts'

const path = 'src/dom.js'
const original = { path, code: 1128, line: 266, column: 1 }
const located = (line) => ({ ...original, line })

function write(history, diagnostics) {
  history.update([path], [{ path, scope: 'syntax_only', status: 'syntax_error', diagnostics }])
}

test('accepts a one-line shift in either direction without relaxing the diagnostic identity', () => {
  for (const line of [265, 267]) assert.equal(sameDiagnostic(original, located(line)), true)
  for (const change of [{ line: 264 }, { line: 268 }, { path: 'src/store.js' }, { code: 1005 }, { column: 2 }])
    assert.equal(sameDiagnostic(original, { ...located(267), ...change }), false)
})

test('tracks the exact diagnostic even after unrelated and adjacent entries', () => {
  const history = new SyntaxHistory()
  write(history, [original])
  write(history, [located(90), located(265), original, located(267)])
  assert.deepEqual(history.latest(), { location: original, repeats: 2 })
})

test('chooses the first adjacent match, then compares with the latest observed line', () => {
  const history = new SyntaxHistory()
  write(history, [original])
  write(history, [located(90), { ...original, column: 7 }, located(267), located(265)])
  assert.deepEqual(history.latest(), { location: located(267), repeats: 2 })
  write(history, [null, located(268)])
  assert.deepEqual(history.latest(), { location: located(268), repeats: 3 })
})

test('falls back to the first valid location both initially and after an unrelated error', () => {
  const history = new SyntaxHistory()
  write(history, [null, { ...original, code: '1128' }, original])
  assert.deepEqual(history.latest(), { location: original, repeats: 1 })
  write(history, [located(0), located(81), located(92)])
  assert.deepEqual(history.latest(), { location: located(81), repeats: 1 })
  write(history, [null, { ...original, column: -1 }])
  assert.equal(history.latest(), undefined)
  write(history, [located(82)])
  assert.equal(history.latest()?.repeats, 1)
})
