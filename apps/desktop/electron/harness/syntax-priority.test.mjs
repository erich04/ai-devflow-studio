import test from 'node:test'
import assert from 'node:assert/strict'
import { SyntaxHistory } from './syntax-history.ts'

function scenario() {
  const history = new SyntaxHistory()
  const choose = () => history.latest({ preferRepeated: true })
  function write(path, line) {
    const diagnostics = line ? [{ code: 1128, line, column: 1 }] : []
    const status = line ? 'syntax_error' : 'no_syntax_errors'
    history.update([path], [{ path, scope: 'syntax_only', status, diagnostics }])
  }
  return { history, choose, write }
}

test('a new file does not hide a repeating issue or change ordinary lookup', () => {
  const { history, choose, write } = scenario()
  assert.equal(choose(), undefined)
  write('first.ts', 8)
  write('first.ts', 9)
  write('second.ts', 1)
  assert.deepEqual(choose(), {
    location: { path: 'first.ts', code: 1128, line: 9, column: 1 },
    repeats: 2,
  })
  assert.equal(history.latest().location.path, 'second.ts')
  assert.deepEqual(history.latest({ preferRepeated: false }), history.latest())
})

test('the last observed file wins a tie regardless of filename or creation order', () => {
  const { choose, write } = scenario()
  write('a.ts', 3)
  write('z.ts', 9)
  write('z.ts', 9)
  write('a.ts', 3)
  assert.equal(choose().location.path, 'a.ts')
  write('z.ts', 8)
  assert.equal(choose().location.path, 'z.ts')
})

test('fixing one file restores priority to the next unresolved issue', () => {
  const { choose, write } = scenario()
  for (const line of [4, 5, 4]) write('first.ts', line)
  for (const line of [1, 1]) write('second.ts', line)
  write('third.ts', 3)
  assert.equal(choose().repeats, 3)
  write('first.ts')
  assert.equal(choose().location.path, 'second.ts')
  write('second.ts')
  assert.equal(choose().location.path, 'third.ts')
  write('third.ts')
  assert.equal(choose(), undefined)
})
