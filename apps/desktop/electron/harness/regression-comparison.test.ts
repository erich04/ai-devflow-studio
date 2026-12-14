// @vitest-environment node
import { expect, it } from 'vitest'
import { compareFour } from './regression-comparison'
function compareReports({
  before,
  after,
  ...input
}: Parameters<typeof compareFour>[0] & {
  before: { data: unknown; exitCode: number | null }
  after: { data: unknown; exitCode: number | null }
}) {
  return compareFour(input, [before, after, after, before])
}
const controls = ['base.test.ts'],
  added = ['total.test.ts', 'negative.test.ts']
const marker = '4'.repeat(32)
const pass = (file: string) => ({ file, id: 'a'.repeat(64), status: 'pass' })
const candidate = { marker, complete: true, cases: [...controls, ...added].map(pass) }
const fail = { ...pass(added[1]!), status: 'assertion' }
const base = { ...candidate, cases: [fail, pass(added[0]!), pass(controls[0]!)] }
const check = (left: unknown, right: unknown = candidate, leftCode = 1, rightCode = 0) =>
  compareReports({
    marker,
    controls,
    added,
    before: { exitCode: leftCode, data: left },
    after: { exitCode: rightCode, data: right },
  })
it('requires an observed assertion on a new test in B and the same passing test identities and controls on C, independent of order', () => {
  const result = check(base)
  expect(result).toMatchObject({
    controls: 1,
    newTests: 2,
    failedBefore: 1,
    caseDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
  })
  expect(check({ ...base, cases: [...base.cases].reverse() })).toEqual(result)
  expect(() => check(candidate, candidate, 0)).toThrow(/did not reproduce/)
  expect(() => check(base, candidate, 0)).toThrow()
  expect(() => check(base, candidate, 1, 1)).toThrow()
  expect(() => check(base, base)).toThrow()
})
it.each([
  ['setup instead of assertion', { ...base, cases: [{ ...fail, status: 'error' }, ...base.cases.slice(1)] }],
  ['skipped case', { ...base, cases: [fail, { ...pass(added[0]!), status: 'skipped' }, pass(controls[0]!)] }],
  ['duplicate', { ...base, cases: [...base.cases, fail] }],
  ['missing control', { ...base, cases: base.cases.slice(0, 2) }],
  ['missing new file', { ...base, cases: [fail, pass(controls[0]!)] }],
  [
    'control failed',
    { ...base, cases: [...base.cases.slice(0, 2), { ...pass(controls[0]!), status: 'assertion' }] },
  ],
  ['extra test', { ...base, cases: [...base.cases, pass('../outside.test.ts')] }],
  ['changed test identity', { ...base, cases: [{ ...fail, id: 'e'.repeat(64) }, ...base.cases.slice(1)] }],
  ['invalid id', { ...base, cases: [{ ...fail, id: 'bad' }, ...base.cases.slice(1)] }],
  ['incomplete', { ...base, complete: false }],
  ['wrong invocation', { ...base, marker: 'wrong' }],
  ['no tests', { ...base, cases: [] }],
  ['corrupt', null],
])('refuses %s', (_, data) => expect(() => check(data)).toThrow())

it('rejects a flaky old failure even if the same number of tests failed on each run', async () => {
  const b = { data: base, exitCode: 1 },
    c = { data: candidate, exitCode: 0 }
  const options = { controls, added, marker }
  expect(compareFour(options, [b, c, c, b])).toEqual(check(base))
  const switched = {
    data: { ...base, cases: [pass(added[1]!), { ...fail, file: added[0]! }, pass(controls[0]!)] },
    exitCode: 1,
  }
  expect(() => compareFour(options, [b, c, c, switched])).toThrow(/unstable/i)
  expect(() => compareFour(options, [b, c, c, c])).toThrow(/unstable/i)
  expect(() => compareFour(options, [b, c, b, b])).toThrow(/unstable/i)
  expect(() => compareFour(options, [b, c, c])).toThrow()
})

it('gives bounded setup guidance only for an identified failure in a new file', () => {
  const hint = { file: added[0], kind: 'import', message: 'private content' }
  const report = { ...base, setupIssue: hint }
  expect(() => check(report)).toThrow(/original code before an assertion due to an invalid import\./)
  expect(() => check(base, report, 1, 1)).toThrow(/invalid import in the candidate/)
  expect(() => check(report)).not.toThrow(/private content/)
  for (const bad of [
    { ...report, marker: 'other' },
    { ...report, setupIssue: { ...hint, file: controls[0] } },
    { ...report, setupIssue: { ...hint, kind: { toString: false } } },
    { ...report, setupIssue: { ...hint, kind: 'unexpected' } },
  ]) {
    expect(() => check(bad)).toThrow(/Unexpected regression setup failure/)
  }
  expect(() => check(base, { ...candidate, setupIssue: hint })).toThrow(/Unexpected regression setup failure/)
})
