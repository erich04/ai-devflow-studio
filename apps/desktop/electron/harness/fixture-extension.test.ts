// @vitest-environment node
import { expect, it } from 'vitest'
import { fixtureTemplate } from '../native-coding-fixture-cases'
import {
  fixtureChecksFromResponse,
  validateFrozenIndependentChecks,
} from '../native-coding-independent-verification'
import { codingToolReply } from '../native-coding-test-fixture'
import { fixturePlanning, type AcceptancePlanning } from '../native-coding-fixture-planning'
import { capturePrivateAuthorTurn } from '../native-coding-author-continuation'
import type { IndependentVerificationState } from '../native-coding-independent-verification'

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

it('recognizes only one inert form row beside an explicit append and still validates its body', () => {
  const blank = { line: 24, deleteCount: 0, insert: '' }
  const before = structuredClone(blank)
  // A placeholder places no bytes. Its position must never move an explicit append.
  expect(prepare({ append, edits: [blank] })).toEqual(prepare({ append }))
  expect(blank).toEqual(before)
  for (const edits of [
    [blank, blank],
    [],
    [{ ...blank, line: 0 }],
    [{ ...blank, line: '1' }],
    [{ ...blank, extra: true }],
    [{ ...blank, insert: ' ' }],
    [{ ...blank, deleteCount: 1 }],
    [{ ...blank, insert: append }],
    [{ ...blank, line: 1, deleteCount: 1 }],
    [{ ...blank, line: 2, insert: 'save()' }],
  ])
    expect(() => prepare({ append, edits })).toThrow()
  for (const invalid of ['', ' ', 'const x = ;', append + '\n' + append, 'x'.repeat(12001)])
    expect(() => prepare({ append: invalid, edits: [blank] })).toThrow()
  expect(() => prepare({ edits: [blank] })).toThrow()
  expect(() => prepare({ throughLine: 100, append, edits: [blank] })).toThrow()
})

it('asks for a fresh append after a mixed submission without choosing either of the disputed changes', async () => {
  const { hash, path, source } = fixture
  const workspace = {
    identity: { base: { files: [{ hash, path, size: Buffer.byteLength(source), mode: 0o644 }] } },
    blob: async () => Buffer.from(source),
  } as unknown as Parameters<typeof fixturePlanning>[1]
  const base = { sourceDigest: p.source.sourceDigest, objectiveVersion: p.source.objectiveVersion }
  const selected = { ...base, attemptId: 'select', feedback: 'selected', selection: p.selection! }
  const build = (drafts: NonNullable<IndependentVerificationState['drafts']>) =>
    fixturePlanning(
      p.source,
      workspace,
      [path],
      { plans: [], humanInputs: [], drafts: [selected, ...drafts] },
      true,
    )
  const first = await build([])
  if (!first) throw Error('Missing original request')
  const call = (v: object) =>
    codingToolReply('make', 'submit_fixture_cases', { cases: [{ scenario: 's1', baseline: 'fail', ...v }] })
  const edits = [{ line: 1, deleteCount: 0, insert: 'const rejectedEdit = 1' }]
  const mixed = call({ edits, append: append + '\n// rejectedAppend' })
  const freeze = (plan: AcceptancePlanning, response: ReturnType<typeof call>) =>
    fixtureChecksFromResponse(plan, response, '2026-12-13T18:00:00.000Z')
  expect(() => freeze(first, mixed)).toThrow(/never both/)
  const authorTurn = capturePrivateAuthorTurn(
    p.source.baselineDigest,
    first.request.messages,
    mixed.assistantMessage,
  )!
  const rejected = {
    ...base,
    authorTurn,
    attemptId: 'reject',
    feedback: 's1: Specify either append with a new exercise or numbered edits, never both',
  }
  const retry = await build([rejected])
  if (!retry) throw Error('Missing correction')
  const shape = (planning: AcceptancePlanning) =>
    JSON.parse(JSON.stringify(planning.request.tools[0]!.function.parameters)).properties.cases.items
  expect(shape(first).properties).toHaveProperty('edits')
  expect(shape(retry).properties).not.toHaveProperty('edits')
  expect(shape(retry).required).toContain('append')
  expect(retry.freshCaseDraft).toBe(true)
  expect(JSON.stringify(retry.request)).not.toMatch(
    /rejectedEdit|rejectedAppend|Supply exactly one of append or edits/,
  )
  expect(() => freeze(retry, mixed)).toThrow()
  expect(() => freeze(retry, call({ edits }))).toThrow()
  expect(() => freeze(retry, call({ append: 'const broken = ;' }))).toThrow()
  const fixed = freeze(retry, call({ append }))
  expect(fixed.checks[0]?.body).toBe(fixture.anchors[0]!.control + '\n' + append)
  expect(() => validateFrozenIndependentChecks(fixed)).not.toThrow()
  expect(shape((await build([{ ...rejected, sourceDigest: 'f'.repeat(64) }]))!).properties).toHaveProperty('edits')
  expect(shape((await build([{ ...rejected, feedback: 'unrelated' }]))!).properties).toHaveProperty('edits')
  expect(
    shape((await build([{ ...rejected, authorTurn: { ...authorTurn, digest: 'a'.repeat(64) } }]))!).properties,
  ).toHaveProperty('edits')
})

it('only asks the disputed scenario to start over and still accepts numbered edits in its sibling', async () => {
  const { hash, path, source } = fixture
  const workspace = {
    identity: { base: { files: [{ hash, path, size: Buffer.byteLength(source), mode: 0o644 }] } },
    blob: async () => Buffer.from(source),
  } as unknown as Parameters<typeof fixturePlanning>[1]
  const spec = {
    ...p.source,
    criteria: [...p.source.criteria, { id: 'oneMore', sourceRef: 'approved', text: 'Allow a third item.' }],
  }
  const base = { sourceDigest: spec.sourceDigest, objectiveVersion: spec.objectiveVersion }
  const other = { ...p.selection!.scenarios[0]!, units: ['r2.1'], precondition: 'Quantity of three' }
  const selection = { scenarios: [...p.selection!.scenarios, other], contextOnly: [] }
  const selected = { ...base, attemptId: 'select', feedback: 'selected', selection }
  const build = (drafts: NonNullable<IndependentVerificationState['drafts']>) =>
    fixturePlanning(spec, workspace, [path], { plans: [], humanInputs: [], drafts: [selected, ...drafts] }, true)
  const first = await build([])
  if (!first) throw Error('Missing initial cases')
  const changed = (text: string) => [
    { line: fixture.anchors[0]!.control!.split('\n').length + 1, deleteCount: 0, insert: text },
  ]
  const sibling = { scenario: 's2', baseline: 'fail', edits: changed('  expect(total(price,3)).toBe(15)') }
  const call = (args: object, includeOther: boolean) =>
    codingToolReply('vary', 'submit_fixture_cases', {
      cases: [{ scenario: 's1', baseline: 'fail', ...args }, ...(includeOther ? [sibling] : [])],
    })
  for (const includeOther of [false, true]) {
    const conflict = call({ append, edits: changed('const discarded = true') }, includeOther)
    const authorTurn = capturePrivateAuthorTurn(
      spec.baselineDigest,
      first.request.messages,
      conflict.assistantMessage,
    )!
    const retry = await build([
      {
        ...base,
        authorTurn,
        attemptId: 'mixed',
        feedback: 's1: Specify either append with a new exercise or numbered edits, never both',
      },
    ])
    if (!retry) throw Error('Missing retry')
    const shape = JSON.parse(JSON.stringify(retry.request.tools[0]!.function.parameters)).properties.cases.items
    expect(shape.properties).toHaveProperty('edits')
    expect(shape.required).not.toContain('append')
    const instruction = JSON.parse(retry.request.messages[0]!.content!).retry
    expect(instruction).toContain('s1')
    expect(instruction).not.toContain('s2')
    const freeze = (choice: object) =>
      fixtureChecksFromResponse(retry, call(choice, true), '2026-12-13T18:00:00.000Z')
    expect(() => freeze({ edits: changed(append) })).toThrow(/fresh append/)
    const fixed = freeze({ append })
    expect(fixed.checks).toHaveLength(2)
    expect(fixed.checks[1]?.body).toContain('total(price,3)')
    expect(() => validateFrozenIndependentChecks(fixed)).not.toThrow()
  }
})
