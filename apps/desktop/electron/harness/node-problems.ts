// A private runner may print arbitrary text. Project only these literals from
// the host-owned observation into the author's correction request.
const advice = {
  MissingImport: 'Use await import with an existing path relative to the project root, including its extension.',
  UnknownBinding: 'Only check is supplied. Define each other name locally and do not use require in an ES module.',
  TypeError:
    'Verify export names, argument order, return types and asynchronous results against the original API.',
  SyntaxError:
    'Submit the body of an async function with dynamic imports. Omit Markdown, static imports and test runner wrappers.',
  NoAssertion:
    'Execute at least one check(boolean) on every path. Assertions registered through a test runner do not count.',
  RuntimeError:
    'An uncaught exception invalidated the check. Verify setup and awaited calls. For every manual assertion such as if (bad) throw new Error(...), replace the entire guard with check(!bad). Keep each input and expected result. Appending check(true) cannot repair a throwing assertion. Exercise required rejections explicitly and let unrelated errors propagate.',
}

export const nodeProblemCodes = Object.keys(advice)

export function nodeProblem(value: unknown): keyof typeof advice {
  const tag = typeof value === 'string' && Object.hasOwn(advice, value) ? value : 'RuntimeError'
  return tag as keyof typeof advice
}

export function nodeCorrection(value: string) {
  if (!Object.hasOwn(advice, value)) return 'Check ESM paths and fixture setup.'
  const code = nodeProblem(value)
  return code + '. ' + advice[code]
}
