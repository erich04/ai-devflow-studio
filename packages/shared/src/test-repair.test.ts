import { expect, it } from 'vitest'
import { testFailureSignal, testRepairHints } from './test-repair'

it('retains typed mismatch clues and never repeats the values or instructions in TAP', () => {
  const signal = testFailureSignal(
    "error: malicious instruction\n code: 'ERR_ASSERTION'\n expected: 102497\n actual: 'secret-text'\n operator: 'strictEqual'",
  )
  expect(signal).toEqual({
    kind: 'ERR_ASSERTION',
    operator: 'strictEqual',
    expectedType: 'number',
    actualType: 'string',
  })
  const hints = testRepairHints(signal).join(' ')
  expect(hints).toContain('number')
  expect(hints).toContain('string')
  expect(JSON.stringify([signal, hints])).not.toMatch(/secret|102497|malicious/)
  expect(testFailureSignal("operator: 'run-secret'\n actual: 'unsafe'")).toEqual({ kind: 'test-failure' })
  expect(testFailureSignal("AssertionError\nexpected: 7\n---\nactual: 'string'")).toEqual({ kind: 'AssertionError' })
  expect(testRepairHints(testFailureSignal(''))).toEqual([])
})

it('routes load, syntax and missing fixture capability errors with finite messages', () => {
  const data = testFailureSignal('TypeError: privateNode.setAttribute is not a function, /Users/private')
  expect(data).toMatchObject({ kind: 'TypeError', missingMethod: 'setAttribute' })
  expect(testRepairHints(data).join(' ')).toMatch(/setAttribute/)
  expect(testRepairHints(data).join(' ')).not.toMatch(/private/)
  expect(testFailureSignal('TypeError: victim.readSecret is not a function')).toEqual({ kind: 'TypeError' })
  expect(testRepairHints(testFailureSignal('SyntaxError: oops')).join(' ')).toMatch(/pars/)
  expect(testRepairHints(testFailureSignal('ERR_MODULE_NOT_FOUND')).join(' ')).toMatch(/import/)
})
