// @vitest-environment node
import { expect, it } from 'vitest'
import { codingToolReply } from '../native-coding-test-fixture'
import { capturePrivateAuthorTurn } from '../native-coding-author-continuation'
import { InvalidFixtureDraft } from '../native-coding-fixture-cases'
import type { IndependentVerificationState } from '../native-coding-independent-verification'
import { previousVariations, resolveVariation, variationRecovery, witnessProgress } from './case-amendment'

const source = { objectiveVersion: 1, sourceDigest: 'a'.repeat(64), baselineDigest: 'b'.repeat(64), criteria: [] }
const scenario = { id: 's1', units: ['r1.1'], fixture: 'f3', anchor: 'a2', precondition: 'loaded' }
const identity = { scenario: 's1', baseline: 'fail' }
const prior = {
  ...identity,
  edits: [
    { line: 3, deleteCount: 0, insert: 'save({ key: value })' },
    { line: 5, deleteCount: 2, insert: 'assert(result)' },
  ],
  throughLine: 7,
}
const amendment = { ...identity, amend: { before: 'key:', after: '$&:' } }
function state(
  cases: unknown[] = [prior],
  tool = 'submit_fixture_cases',
  scenarios = [scenario],
): IndependentVerificationState {
  const reply = codingToolReply('draft', tool, { cases })
  const authorTurn = capturePrivateAuthorTurn(
    source.baselineDigest,
    [{ role: 'user', content: JSON.stringify({ scenarios }) }],
    reply.assistantMessage,
  )!
  return {
    plans: [],
    humanInputs: [],
    drafts: [
      {
        attemptId: 'draft',
        sourceDigest: source.sourceDigest,
        objectiveVersion: 1,
        feedback: 'The new input has no such key',
        authorTurn,
      },
    ],
  }
}
const previous = (data = state()) => previousVariations(source, [scenario], data)

it('applies one literal replacement only to the author’s own insert and leaves the receipt intact', () => {
  const data = state()
  const unchanged = structuredClone(data)
  const offered = previous(data)
  expect(resolveVariation(amendment, offered)).toEqual({
    ...prior,
    edits: [{ line: 3, deleteCount: 0, insert: 'save({ $&: value })' }, prior.edits[1]],
  })
  expect(resolveVariation(amendment, offered)).toEqual(resolveVariation(amendment, previous(unchanged)))
  expect(data).toEqual(unchanged)
  expect(resolveVariation(prior, undefined)).toEqual(prior)
  expect(resolveVariation(amendment, previous(state([{ ...identity, append: 'key: 1' }])))).toEqual({
    ...identity,
    append: '$&: 1',
  })
})

it('limits the offer to a failed complete single-turn submission for this exact scenario and immutable source', () => {
  for (const field of ['objectiveVersion', 'baselineDigest', 'sourceDigest'] as const) {
    expect(
      previousVariations(
        { ...source, [field]: field === 'objectiveVersion' ? 2 : 'c'.repeat(64) },
        [scenario],
        state(),
      ).size,
    ).toBe(0)
  }
  for (const changed of [
    { id: 's2' },
    { fixture: 'f2' },
    { anchor: 'a1' },
    { units: ['r1.2'] },
    { precondition: 'other' },
  ]) {
    expect(previousVariations(source, [{ ...scenario, ...changed }], state()).size).toBe(0)
  }
  for (const flag of [
    'progress',
    'truncated',
    'selection',
    'plan',
    'preflightStatus',
    'correctCases',
    'reselect',
  ]) {
    const data = state()
    Object.assign(data.drafts![0]!, { [flag]: true })
    expect(previous(data).size).toBe(0)
  }
  const altered = state()
  altered.drafts![0]!.authorTurn!.assistant.tool_calls![0]!.function.arguments = '{}'
  expect(previous(altered).size).toBe(0)
  expect(previous(state([prior], 'select_behavior_contract')).size).toBe(0)
  const newer = state()
  newer.drafts!.push({ ...newer.drafts![0]!, objectiveVersion: 2 })
  expect(previous(newer).size).toBe(0)
  for (const cases of [
    [prior, prior],
    [amendment],
    [{ ...prior, append: 'key:' }],
    [{ ...prior, edits: [null] }],
    [{ ...prior, edits: [] }],
  ])
    expect(previous(state(cases)).size).toBe(0)
})

it('refuses ambiguous, hidden, oversized, missing or mixed operations including overlapping matches', () => {
  const offered = previous()
  for (const changed of [
    { scenario: 's2' },
    { baseline: 'pass' },
    { append: 'other' },
    { edits: [] },
    { contrast: {} },
    { throughLine: 3 },
    { other: 1 },
    { amend: null },
  ]) {
    expect(() => resolveVariation({ ...amendment, ...changed }, offered)).toThrow(InvalidFixtureDraft)
  }
  expect(() => resolveVariation(amendment, undefined)).toThrow(InvalidFixtureDraft)
  for (const amend of [
    { before: '' },
    { before: ' ' },
    { before: 'assert never present' },
    { after: 'key:' },
    { before: 'x'.repeat(241) },
    { after: 'x'.repeat(601) },
    { line: 1 },
  ]) {
    expect(() => resolveVariation({ ...identity, amend: { ...amendment.amend, ...amend } }, offered)).toThrow(
      InvalidFixtureDraft,
    )
  }
  for (const old of [
    { ...identity, append: 'aaa' },
    { ...identity, edits: prior.edits.map((e) => ({ ...e, insert: 'aa' })) },
  ]) {
    expect(() =>
      resolveVariation({ ...identity, amend: { before: 'aa', after: 'b' } }, previous(state([old]))),
    ).toThrow(InvalidFixtureDraft)
  }
})

it('drops the repeated invalid answer on the third correction only, with the same bound scenarios and error', () => {
  const first = state()
  const second = state()
  second.drafts![0]!.attemptId = 'next'
  const data = { ...second, drafts: [...first.drafts!, ...second.drafts!] }
  const recovery = () => variationRecovery(source, [scenario], data)
  expect(variationRecovery(source, [scenario], first).fresh).toBe(false)
  expect(recovery().fresh).toBe(true)
  expect(recovery().amendments.size).toBe(0)
  expect(variationRecovery(source, [{ ...scenario, fixture: 'f7' }], data).fresh).toBe(false)
  for (const field of ['selection', 'reselect', 'progress', 'plan', 'truncated']) {
    const changed = structuredClone(data)
    Object.assign(changed.drafts[0]!, { [field]: true })
    expect(variationRecovery(source, [scenario], changed).fresh).toBe(false)
  }
  const changed = structuredClone(data)
  changed.drafts[0]!.feedback = 'Different failure'
  expect(variationRecovery(source, [scenario], changed).fresh).toBe(false)
  const blocked = structuredClone(data)
  blocked.drafts[0]!.authorTurn!.digest = 'b'.repeat(64)
  expect(variationRecovery(source, [scenario], blocked).fresh).toBe(false)
  const improved = state([{ ...prior, throughLine: 5 }])
  improved.drafts![0]!.attemptId = 'next'
  const next = variationRecovery(source, [scenario], { ...first, drafts: [...first.drafts!, ...improved.drafts!] })
  expect(next.fresh).toBe(false)
  expect(next.amendments.size).toBe(1)
})

it('does not abandon the previous answer for equal-size but different eligible batches', () => {
  const other = { ...scenario, id: 's2', anchor: 'a8' }
  const both = [prior, { ...prior, scenario: other.id }]
  const a = state(both, undefined, [scenario])
  const b = state(both, undefined, [other])
  b.drafts![0]!.attemptId = 'different'
  const recovery = variationRecovery(source, [scenario, other], { ...b, drafts: [...a.drafts!, ...b.drafts!] })
  expect(recovery.fresh).toBe(false)
  expect([...recovery.amendments.keys()]).toEqual(['s2'])
})

it('distinguishes a predicted baseline failure from a verified one and never relabels pass cases', () => {
  const priorPass = [{ scenario: 's3', baseline: 'pass' }]
  expect(witnessProgress([], 2)).toMatchObject({ declared: [], lastBatch: false })
  expect(witnessProgress(priorPass, 0)).toMatchObject({ declared: [], lastBatch: true })
  const claimed = witnessProgress([...priorPass, { scenario: 's4', baseline: 'fail' }], 0)
  expect(claimed.declared).toEqual(['s4'])
  expect(claimed.instruction).toContain('unverified')
  expect(priorPass[0]!.baseline).toBe('pass')
})

it('retains the exact private turn while repairing only the explicit appended bytes', () => {
  const submitted = {
    ...identity,
    append: 'save({ key: value })',
    edits: [{ line: 24, deleteCount: 0, insert: '' }],
  }
  const data = state([submitted])
  const original = structuredClone(data)
  const amendments = previous(data)
  expect(amendments.get('s1')).toEqual({ ...identity, append: submitted.append })
  expect(resolveVariation(amendment, amendments)).toEqual({ ...identity, append: 'save({ $&: value })' })
  expect(data).toEqual(original)
  expect(previous(state([{ ...submitted, edits: [{ line: 2, deleteCount: 0, insert: 'real()' }] }])).size).toBe(0)
  expect(() => resolveVariation({ ...submitted, ...amendment }, amendments)).toThrow()
})
