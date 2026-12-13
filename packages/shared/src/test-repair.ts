/** A narrow summary of candidate-owned tests. No values, arbitrary identifiers,
 * stack text or commands. A hint never proves a repair or authorizes a write. */
const codes = [
  'SyntaxError',
  'ERR_MODULE_NOT_FOUND',
  'MODULE_NOT_FOUND',
  'ReferenceError',
  'TypeError',
  'RangeError',
  'AssertionError',
  'ERR_ASSERTION',
] as const
const failureCode = new RegExp('\\b(?:' + codes.join('|') + '|TS\\d{4,5})\\b', 'u')
const methods = [
  'addEventListener',
  'setAttribute',
  'getAttribute',
  'append',
  'appendChild',
  'replaceChildren',
  'querySelector',
  'createElement',
  'dispatchEvent',
] as const
const operators = [
  'strictEqual',
  'deepStrictEqual',
  'notStrictEqual',
  'deepEqual',
  'equal',
  'ok',
  'match',
  'throws',
] as const
const types = ['string', 'number', 'boolean', 'null', 'undefined'] as const
export type TestFailureSignal = {
  kind: string
  operator?: string
  expectedType?: string
  actualType?: string
  missingMethod?: string
}
function scalar(input: string) {
  const text = input.trim()
  if (/^(['"]).*\1$/u.test(text)) return 'string'
  if (/^-?\d+(?:\.\d+)?(?:e[+-]?\d+)?$/iu.test(text)) return 'number'
  if (text === 'true' || text === 'false') return 'boolean'
  if (text === 'null' || text === 'undefined') return text
}
export function testFailureSignal(output: string): TestFailureSignal {
  const text = (output.length > 32768 ? output.slice(0, 16384) + '\n---\n' + output.slice(-16384) : output).replace(
    /\u001b\[[0-9;]*m/gu,
    '',
  )
  const kind = /\bERR_ASSERTION\b/u.test(text)
    ? 'ERR_ASSERTION'
    : (failureCode.exec(text)?.[0] ?? 'test-failure')
  const result: TestFailureSignal = { kind }
  if (kind === 'TypeError') {
    const missing = text.match(/\.([A-Za-z]{1,32}) is not a function\b/u)?.[1]
    if (missing && methods.some((name) => name === missing)) result.missingMethod = missing
  }
  if (kind === 'ERR_ASSERTION' || kind === 'AssertionError') {
    const operator = text.match(/^[ \t]*operator:[ \t]*['"]?([A-Za-z]{1,24})['"]?[ \t]*$/mu)?.[1]
    if (operator && operators.some((name) => name === operator)) result.operator = operator
    const pair = text.match(/^[ \t]*expected:[ \t]*(.*?)\r?\n[ \t]*actual:[ \t]*(.*)$/mu)
    if (pair) {
      const expectedType = scalar(pair[1]!),
        actualType = scalar(pair[2]!)
      if (expectedType && actualType && expectedType !== actualType) Object.assign(result, { expectedType, actualType })
    }
  }
  return result
}

export function testRepairHints(signal: TestFailureSignal): string[] {
  switch (signal.kind) {
    case 'SyntaxError':
      return [
        'Check parsing first, including the preceding delimiter or duplicated block. Runtime assertions cannot diagnose a module that did not load.',
      ]
    case 'MODULE_NOT_FOUND':
    case 'ERR_MODULE_NOT_FOUND':
      return [
        'Check the import path relative to the failing module, extension and existing named exports before changing application logic.',
      ]
    case 'TypeError':
    case 'ReferenceError': {
      const missing = methods.find((name) => name === signal.missingMethod)
      return [
        missing
          ? 'Check whether the test double provides ' +
            missing +
            ' on the actual receiver and whether it models the used effects.'
          : 'Check names, imports and the actual receiver against its contract. A broken fixture can fail before any behavior is exercised.',
      ]
    }
    case 'RangeError':
      return ['Check ranges and repeated calls at the first failing frame before editing the assertion.']
    case 'AssertionError':
    case 'ERR_ASSERTION': {
      const expected = types.find((t) => t === signal.expectedType),
        actual = types.find((t) => t === signal.actualType)
      const operator = operators.find((op) => op === signal.operator)
      return [
        (expected && actual ? 'Expected ' + expected + ' and received ' + actual + '. ' : '') +
          'Trace the first differing value' +
          (operator ? ' in ' + operator : '') +
          ' to its public contract. Isolate setup from the action and preserve assertion strength.',
      ]
    }
    default:
      return /^TS\d{4,5}$/u.test(signal.kind)
        ? ['Check the compiler diagnostic against the declared type and its callers. Preserve type checking.']
        : []
  }
}
