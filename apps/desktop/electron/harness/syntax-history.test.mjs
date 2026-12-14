// This public suite also runs in a clean checkout with no installed packages.
import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { SyntaxHistory, sameDiagnostic } from './syntax-history.ts'

const path = 'src/dom.js'
const first = { path, line: 266, column: 1, code: 1128 }
const report = (diagnostics) => [{ path, scope: 'syntax_only', status: 'syntax_error', diagnostics }]

test('repeated parser observations use the current file and actual location', () => {
  const history = new SyntaxHistory()
  history.update([path], report([first]))
  history.update(['README.md'], [])
  history.update([path], report([first]))
  assert.equal(sameDiagnostic(first, { ...first }), true)
  assert.deepEqual(history.latest(), { location: first, repeats: 2 })
  for (const change of [{ path: 'other.js' }, { line: 399 }, { code: 1005 }, { column: 3 }])
    assert.equal(sameDiagnostic(first, { ...first, ...change }), false)
})

test('a successful rewrite releases its own earlier error', () => {
  const history = new SyntaxHistory()
  history.update([path], report([first]))
  history.update([path], [{ path, scope: 'syntax_only', status: 'no_syntax_errors', diagnostics: [] }])
  assert.equal(history.latest(), undefined)
  history.update([path], report([first]))
  assert.equal(history.latest()?.repeats, 1)
})
