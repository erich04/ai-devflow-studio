// @vitest-environment node
import { it, expect } from 'vitest'
import { capturePrivateAuthorTurn } from '../native-coding-author-continuation'
import { fixturePlanning } from '../native-coding-fixture-planning'
import { fixtureTemplate } from '../native-coding-fixture-cases'
import {
  fixtureSelectionFromResponse,
  validateIndependentVerification,
} from '../native-coding-independent-verification'
import { codingToolReply } from '../native-coding-test-fixture'
import { selectionProblem, selectionRepair } from './coverage-repair'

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

function disputed(units: string[], remaining = true) {
  const notes = units.map((unit) => ({ unit, reason: 'Background explanation' }))
  const item = logged({
    scenarios: [row('r1.1', 'r1.2', ...(remaining ? [] : ['r1.3'])), row('r2.1')],
    contextOnly: notes,
  })
  return {
    ...item,
    feedback:
      'Source ' +
      units[0] +
      ' is already covered. Do not repeat a behavioral or previously noted span in contextOnly.',
  }
}
it('requires the private author to resolve every conflict and still account for omitted behavior', () => {
  const item = disputed(['r1.1', 'r2.1'])
  const repair = selectionRepair(source, fixtures, [item])
  if (!repair) throw Error('Expected disputed behavior')
  expect(repair).toMatchObject({ pending: ['r1.3'], conflicts: ['r1.1', 'r2.1'], kept: { contextOnly: [] } })
  const allowed = { ...draft('r1.3'), keepAsBehavior: ['r2.1', 'r1.1'] }
  const fix = (a: unknown) => fixtureSelectionFromResponse({ ...plan, repair }, reply(a))
  const result = fix(allowed)
  expect(result.scenarios.map((s) => s.units)).toEqual([['r1.1', 'r1.2'], ['r2.1'], ['r1.3']])
  expect(result.contextOnly).toEqual([])
  for (const def of [undefined, [], ['r1.1'], ['r2.1', 'r2.1'], ['r2.1', 'r1.3'], 'yes'])
    expect(() => fix({ ...allowed, keepAsBehavior: def })).toThrow()
  expect(() => fix({ ...allowed, scenarios: [] })).toThrow(/r1\.3/)
  expect(() => fix({ ...allowed, scenarios: [row('r2.1')] })).toThrow()
  expect(() => fixtureSelectionFromResponse(plan, reply(allowed))).toThrow()
  // A new, full proposal can replace a rejected one. No conflict is accepted implicitly.
  expect(fix({ scenarios: [row('r1.1', 'r1.2', 'r1.3'), row('r2.1')], contextOnly: [] }).scenarios).toHaveLength(2)
})

it('presents the disputed source IDs without accepting them, even when no other gaps remain', async () => {
  const item = disputed(['r1.2'], false)
  const { path, source: body, hash } = fixtures[0]!
  const workspace = {
    identity: { base: { files: [{ path, hash, size: Buffer.byteLength(body), mode: 0o644 }] } },
    blob: async () => Buffer.from(body),
  }
  const result = await fixturePlanning(
    source,
    workspace as unknown as Parameters<typeof fixturePlanning>[1],
    [path],
    { plans: [], humanInputs: [], drafts: [item] },
  )
  expect(result?.phase).toBe('select')
  if (!result) throw Error('Missing request')
  const request = JSON.stringify(result.request)
  expect(request).toContain('keepAsBehavior')
  expect(request).not.toContain('"enum":[]')
  expect(result.repair).toMatchObject({ pending: [], conflicts: ['r1.2'] })
  expect(() => fixtureSelectionFromResponse(result, reply({ scenarios: [], contextOnly: [] }))).toThrow()
  const accepted = fixtureSelectionFromResponse(
    result,
    reply({ scenarios: [], contextOnly: [], keepAsBehavior: ['r1.2'] }),
  )
  expect(accepted.scenarios).toHaveLength(2)
  expect(accepted.contextOnly).toEqual([])
})

it('rejects stale conflict hints, repeated background notes and invalid source IDs', () => {
  const item = disputed(['r1.2'])
  for (const invalid of [
    { ...item, sourceDigest: 'd'.repeat(64) },
    { ...item, objectiveVersion: 2 },
    { ...item, feedback: 'Source r2.1 is already covered.' },
    { ...item, authorTurn: { ...item.authorTurn, digest: 'd'.repeat(64) } },
    disputed(['r1.2', 'r1.2']),
    disputed(['r1.2', 'r3.1']),
    disputed(['r1.3', 'r1.3']),
  ])
    expect(selectionRepair(source, fixtures, [invalid])).toBeUndefined()
})

it('rebuilds a confirmed conflict after a restart without granting coverage to a still missing detail', () => {
  const conflict = disputed(['r1.2'])
  const accepted = logged({ keepAsBehavior: ['r1.2'], scenarios: [], contextOnly: [] })
  const recovered = selectionRepair(source, fixtures, [accepted, conflict])
  if (!recovered) throw Error('Expected pending coverage after confirmation')
  expect(recovered).toMatchObject({ pending: ['r1.3'], kept: { contextOnly: [] } })
  expect(recovered).not.toHaveProperty('conflicts')
  const add = reply({ scenarios: [], contextOnly: [], alsoCovers: [{ scenario: 's1', unit: 'r1.3' }] })
  expect(fixtureSelectionFromResponse({ ...plan, repair: recovered }, add).scenarios[0]!.units).toEqual([
    'r1.1',
    'r1.2',
    'r1.3',
  ])
  expect(selectionRepair(source, fixtures, [accepted])).toBeUndefined()
  expect(selectionRepair(source, fixtures, [accepted, { ...conflict, objectiveVersion: 3 }])).toBeUndefined()
  const unresolved = selectionRepair(source, fixtures, [conflict])
  if (!unresolved) throw Error('Expected an unconfirmed conflict')
  expect(() => fixtureSelectionFromResponse({ ...plan, repair: unresolved }, add)).toThrow()
})

it('validates a full resubmission that confirms all overlaps and keeps only real gaps for the next turn', () => {
  const conflict = disputed(['r1.2'])
  const repair = selectionRepair(source, fixtures, [conflict])
  if (!repair) throw Error('Missing conflict')
  const repeat = {
    scenarios: [{ ...row('r1.1', 'r1.2'), precondition: 'Order is eligible and open' }, row('r2.1')],
    contextOnly: [],
    keepAsBehavior: ['r1.2'],
    alsoCovers: [],
  }
  const read = (v: object) => fixtureSelectionFromResponse({ ...plan, repair }, reply(v))
  expect(() => read(repeat)).toThrow(/r1\.3/)
  expect(() => read({ ...repeat, alsoCovers: [{ scenario: 's1', unit: 'r1.3' }] })).toThrow()
  const next = { ...logged(repeat), attemptId: 'part', feedback: 'Incomplete independent behavior coverage.' }
  const recovered = selectionRepair(source, fixtures, [next, conflict])
  if (!recovered) throw Error('Expected revalidated proposal')
  expect(recovered.pending).toEqual(['r1.3'])
  expect(recovered.kept.scenarios[0]?.precondition).toBe('Order is eligible and open')
  expect(recovered.conflicts).toBeUndefined()
  const complete = fixtureSelectionFromResponse({ ...plan, repair: recovered }, reply(draft('r1.3')))
  expect(complete.scenarios).toHaveLength(3)
  expect(read({ ...repeat, scenarios: [...repeat.scenarios, row('r1.3')] }).scenarios).toHaveLength(3)
  // A complete plan can only contradict a proposed resolution in a fresh submission.
  expect(() =>
    read({
      ...repeat,
      scenarios: [row('r1.1', 'r1.3'), row('r2.1')],
      contextOnly: [{ unit: 'r1.2', reason: 'explanation' }],
    }),
  ).toThrow()
  expect(() =>
    read({ ...repeat, scenarios: [...repeat.scenarios, row('r1.3')], keepAsBehavior: ['r1.3'] }),
  ).toThrow()
})

it('records a typed gap and checks it against the private author turn independently of the displayed feedback', () => {
  function classify(value: unknown) {
    try {
      fixtureSelectionFromResponse(plan, reply(value))
    } catch (error) {
      return selectionProblem(error)
    }
    throw Error('Expected rejection')
  }
  const item = disputed(['r1.2'])
  const problem = classify({
    scenarios: [row('r1.1', 'r1.2'), row('r2.1')],
    contextOnly: [{ unit: 'r1.2', reason: 'context' }],
  })
  expect(problem).toEqual({ kind: 'overlap', unit: 'r1.2' })
  expect(classify(draft('r1.1'))).toEqual({ kind: 'missing' })
  expect(classify({ scenarios: [{}] })).toBeUndefined()
  if (!problem) throw Error('Missing typed reason')
  const entry = { ...item, selectionProblem: problem, feedback: 'Localized message' }
  const state = { plans: [], humanInputs: [], drafts: [entry] }
  expect(() => validateIndependentVerification(state)).not.toThrow()
  expect(selectionRepair(source, fixtures, [entry])?.conflicts).toEqual(['r1.2'])
  expect(
    selectionRepair(source, fixtures, [{ ...item, selectionProblem: { kind: 'overlap', unit: 'r1.1' } }]),
  ).toBeUndefined()
  expect(selectionRepair(source, fixtures, [{ ...item, selectionProblem: { kind: 'missing' } }])).toBeUndefined()
  for (const bad of [
    { kind: 'overlap', unit: 'r0.0' },
    { kind: 'missing', unit: 'r1.2' },
    { kind: 'other' },
    null,
  ]) {
    expect(() =>
      validateIndependentVerification({
        ...state,
        drafts: [{ ...entry, selectionProblem: bad as typeof problem }],
      }),
    ).toThrow()
  }
})
