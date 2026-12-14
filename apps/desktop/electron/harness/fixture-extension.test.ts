// @vitest-environment node
import { expect, it } from 'vitest'
import { fixtureTemplate } from '../native-coding-fixture-cases'
import {
  fixtureChecksFromResponse,
  validateFrozenIndependentChecks,
} from '../native-coding-independent-verification'
import { codingToolReply } from '../native-coding-test-fixture'
import type { AcceptancePlanning } from '../native-coding-fixture-planning'

const fixture = fixtureTemplate(
  'cart.test.ts',
  [
    "import {it,expect} from 'vitest'",
    "import {total} from './cart'",
    ...Array.from({ length: 43 }, () => '// context outside the control'),
    "it('happy',()=>{",
    '  const price=5',
    '  expect(total(price,1)).toBe(5)',
    '})',
  ].join('\n'),
)
const p: AcceptancePlanning = {
  source: {
    objectiveVersion: 1,
    baselineDigest: '1'.repeat(64),
    sourceDigest: '2'.repeat(64),
    adapter: { kind: 'vitest', directory: '.' },
    criteria: [{ id: 'qty', sourceRef: 'approved', text: 'Multiply by the positive quantity.' }],
  },
  fixtures: [fixture],
  selection: {
    scenarios: [{ fixture: 'f1', anchor: 't1', units: ['r1.1'], precondition: 'Quantity of two' }],
    contextOnly: [],
  },
  phase: 'cases',
  request: { systemPrompt: '', messages: [], tools: [] },
  requireWitness: true,
}
const prepare = (choice: object) =>
  fixtureChecksFromResponse(
    p,
    codingToolReply('a', 'submit_fixture_cases', { cases: [{ scenario: 's1', baseline: 'fail', ...choice }] }),
    '2026-12-13T18:00:00.000Z',
  )
const append = '  expect(total(price,2)).toBe(10)'
it('can extend an intact control without predicting callback-relative coordinates', () => {
  const plan = prepare({ append })
  expect(plan.checks[0]?.body).toBe(fixture.anchors[0]!.control + '\n' + append)
  expect(() => validateFrozenIndependentChecks(plan)).not.toThrow()
  const lines = fixture.anchors[0]!.control!.split('\n')
  expect(prepare({ edits: [{ line: lines.length + 1, deleteCount: 0, insert: append }] })).toEqual(plan)
})
it('never guesses what an out of range line meant and checks the same variation invariants', () => {
  for (const args of [
    { edits: [{ line: 48, deleteCount: 0, insert: append }] },
    { append: '   ' },
    { append: null },
    { append: [] },
    { append: 'x'.repeat(12001) },
    { append, edits: [{ line: 1, deleteCount: 0, insert: append }] },
    { append: 'const bad = ;' },
    { append: append + '\n' + append },
  ])
    expect(() => prepare(args)).toThrow()
})
