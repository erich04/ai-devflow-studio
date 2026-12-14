// @vitest-environment node
import { it, expect } from 'vitest'
import { capturePrivateAuthorTurn } from '../native-coding-author-continuation'
import { fixtureTemplate } from '../native-coding-fixture-cases'
import { fixtureSelectionFromResponse } from '../native-coding-independent-verification'
import { codingToolReply } from '../native-coding-test-fixture'
import { selectionRepair } from './coverage-repair'

const source = {
  objectiveVersion: 1,
  sourceDigest: 'a'.repeat(64),
  baselineDigest: 'b'.repeat(64),
  criteria: [
    {
      id: 'first',
      text: 'Save eligible orders. Reject closed orders. No update after cancellation.',
      sourceRef: 'approved',
    },
    { id: 'second', text: 'Display the outcome.', sourceRef: 'approved' },
  ],
}
const fixtures = [
  fixtureTemplate(
    'orders.test.ts',
    "import {save} from './orders';it('saves an order',async()=>{await expect(save(order)).resolves.toMatchObject({status:'saved'})})",
  ),
]
const row = (...units: string[]) => ({ units, anchor: 'f1:t1', precondition: 'Order is eligible' })
const draft = (...ids: string[]) => ({ scenarios: [row(...ids)], contextOnly: [] })
const reply = (body: unknown) => codingToolReply('choose', 'select_behavior_contract', body)
function logged(body: unknown) {
  const authorTurn = capturePrivateAuthorTurn(
    source.baselineDigest,
    [{ role: 'user', content: 'approved brief' }],
    reply(body).assistantMessage,
  )!
  return {
    attemptId: 'choice',
    objectiveVersion: source.objectiveVersion,
    sourceDigest: source.sourceDigest,
    feedback: 'Incomplete independent behavior coverage.',
    authorTurn,
  }
}
const first = logged(draft('r1.1', 'r1.3'))
const second = logged(draft('r2.1'))
const plan = { source, fixtures, phase: 'select' as const, request: { systemPrompt: '', messages: [], tools: [] } }

it('reconstructs a missing slice across two recorded turns and still checks the complete contract', () => {
  const repair = selectionRepair(source, fixtures, [second, first])
  if (!repair) throw new Error('Expected a two-turn fragment')
  expect(repair?.pending).toEqual(['r1.2'])
  expect(
    fixtureSelectionFromResponse({ ...plan, repair }, reply(draft('r1.2'))).scenarios.map((s) => s.units),
  ).toEqual([['r1.1', 'r1.3'], ['r2.1'], ['r1.2']])
  expect(() => fixtureSelectionFromResponse({ ...plan, repair }, reply(draft('r1.9')))).toThrow()
  expect(() => fixtureSelectionFromResponse({ ...plan, repair }, reply(draft('r1.3')))).toThrow()
  // A full valid replacement is allowed but never silently mixed with the old draft.
  expect(
    fixtureSelectionFromResponse(
      { ...plan, repair },
      reply({ scenarios: [row('r1.1', 'r1.2', 'r1.3'), row('r2.1')], contextOnly: [] }),
    ).scenarios,
  ).toHaveLength(2)
})

it('never guesses coverage, reuses invalid prior anchors or imports history from another objective', () => {
  for (const r of [
    { ...first, objectiveVersion: 2 },
    { ...first, sourceDigest: 'c'.repeat(64) },
    { ...first, feedback: 'Reselect source routes.' },
    { ...first, authorTurn: { ...first.authorTurn, baselineDigest: 'c'.repeat(64) } },
    { ...first, authorTurn: { ...first.authorTurn, digest: 'c'.repeat(64) } },
    logged(draft('r1.1', 'r2.1')),
    logged({ scenarios: [{ ...row('r1.1'), anchor: 'f8:t42' }], contextOnly: [] }),
    logged({ scenarios: [row('r1.1')], contextOnly: [{ unit: 'r2.1', reason: 'ignore behavior' }] }),
    logged({ scenarios: [row('r1.1')], contextOnly: [{ unit: 'r1.1', reason: 'ignore' }] }),
  ])
    expect(selectionRepair(source, fixtures, [r])).toBeUndefined()
  const repair = selectionRepair(source, fixtures, [first])
  if (!repair) throw new Error('Expected a validated fragment')
  expect(() =>
    fixtureSelectionFromResponse(
      { ...plan, repair },
      reply({ scenarios: [row('r1.2')], contextOnly: [{ unit: 'r2.1', reason: 'unconfirmed' }] }),
    ),
  ).toThrow(/No scenario/)
  expect(() => fixtureSelectionFromResponse({ ...plan, repair }, reply(draft('r2.1')))).toThrow(/r1.2/)
})

it('lets the author explicitly attach an omitted detail to its existing scenario, preserving the validation boundary', () => {
  const repair = selectionRepair(source, fixtures, [second, first])
  if (!repair) throw Error('Expected prior scenarios')
  const data = { scenarios: [], contextOnly: [], alsoCovers: [{ scenario: 's1', unit: 'r1.2' }] }
  const original = structuredClone(repair)
  const selected = fixtureSelectionFromResponse({ ...plan, repair }, reply(data))
  expect(selected.scenarios.map((s) => s.units)).toEqual([['r1.1', 'r1.3', 'r1.2'], ['r2.1']])
  expect(repair).toEqual(original)
  for (const item of [
    { scenario: 's2', unit: 'r1.2' },
    { scenario: 's17', unit: 'r1.2' },
    { scenario: 's1', unit: 'r1.1' },
    null,
  ]) {
    expect(() =>
      fixtureSelectionFromResponse({ ...plan, repair }, reply({ ...data, alsoCovers: [item] })),
    ).toThrow()
  }
  // No untested criterion can be absorbed this way, even after a restart.
  const incomplete = selectionRepair(source, fixtures, [logged(data), first])
  expect(incomplete?.pending).toEqual(['r2.1'])
  expect(() =>
    fixtureSelectionFromResponse(
      { ...plan, repair: incomplete! },
      reply({ ...data, alsoCovers: [{ scenario: 's1', unit: 'r2.1' }] }),
    ),
  ).toThrow()
  expect(() =>
    fixtureSelectionFromResponse({ ...plan, repair }, reply({ ...data, scenarios: [row('r1.2')] })),
  ).toThrow()
})
