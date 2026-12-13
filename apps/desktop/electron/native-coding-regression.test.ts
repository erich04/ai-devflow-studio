// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { parseCodingHarnessCommand } from '@ai-devflow/shared'
import type { NativeCodingSession } from './native-coding-session'
import type { CodingRevision } from './coding-candidate-workspace'
import { comparisonPlan, comparisonResult, type ObservedSuite } from './native-coding-regression'

const digest = (letter: string) => letter.repeat(64)
const image = 'node@sha256:' + digest('f')
const file = { path: 'test/value.test.mjs', hash: digest('a'), size: 100, mode: 420 }

function sample() {
  const revision = {
    sessionId: 'owner',
    codingRunId: 'coding',
    objectiveVersion: 1,
    digest: digest('1'),
    base: { files: [], digest: digest('b') },
    target: { files: [file], digest: digest('2') },
    operations: [{ kind: 'create', path: file.path, before: null, after: file }],
  } as unknown as CodingRevision
  const session = {
    id: 'owner',
    codingRunId: 'coding',
    status: 'review',
    objectiveVersion: 1,
    pendingInput: [],
    children: [],
    binding: {
      executionGranted: true,
      profile: { kind: 'container', network: 'none', image },
      permissionPolicy: { mode: 'ask', rules: [] },
    },
    revisions: [revision],
  } as unknown as NativeCodingSession
  return { session, revision }
}

it('only accepts an exact revision from the operator, never arguments or a supplied result', () => {
  const ask = {
    protocolVersion: 2,
    type: 'compare_tests',
    codingRunId: 'coding',
    expectedVersion: 4,
    commandId: 'compare',
    revisionDigest: digest('a'),
    objectiveVersion: 1,
  }
  expect(parseCodingHarnessCommand(ask)).toEqual(ask)
  for (const update of [
    { paths: [] },
    { args: [] },
    { image },
    { status: 'changed' },
    { revisionDigest: 'stale' },
    { objectiveVersion: 0 },
  ])
    expect(() => parseCodingHarnessCommand({ ...ask, ...update })).toThrow()
})

it('derives the exact new Node test inputs from a frozen root revision and honors deny rules', () => {
  const { session, revision } = sample()
  const first = comparisonPlan(session)
  expect(first).toMatchObject({ paths: [file.path], revisionDigest: revision.digest, image })
  revision.operations[0]!.after = { ...file, hash: digest('3') }
  expect(comparisonPlan(session)).toBeUndefined()
  revision.operations[0]!.after = file
  session.binding!.permissionPolicy!.rules = [{ prefix: ['node', '--test'], decision: 'deny' }]
  expect(comparisonPlan(session)).toBeUndefined()
  session.binding!.permissionPolicy!.rules = []
  session.pendingInput = [{ id: 'steer', text: 'new objective' }]
  expect(comparisonPlan(session)).toBeUndefined()
  session.pendingInput = []
  revision.renames = [{ sourcePath: 'was.test.mjs', path: file.path, hash: file.hash }]
  expect(comparisonPlan(session)).toBeUndefined()
})
it.each([
  'trusted_local',
  'os_sandbox',
  'bridge',
  'tag',
  'manual',
  'not authorized',
  'older',
  'active',
  'child',
  'same path',
  'previous',
  'deny file',
])('does not offer a probe for %s', (what) => {
  const { session, revision } = sample(),
    b = session.binding!
  if (what === 'trusted_local') b.profile = { kind: what }
  if (what === 'os_sandbox') b.profile = { kind: what, network: 'none' }
  if (what === 'bridge') b.profile = { kind: 'container', network: 'bridge', image }
  if (what === 'tag') b.profile = { kind: 'container', network: 'none', image: 'node:latest' }
  if (what === 'manual') b.manualValidationPlan = 'visual'
  if (what === 'not authorized') b.executionGranted = false
  if (what === 'older') session.objectiveVersion++
  if (what === 'active')
    session.children.push({ state: 'active', codingRunId: 'child', title: 'child', sessionId: 'c' })
  if (what === 'child')
    session.parent = {
      sessionId: 'root',
      codingRunId: 'root',
      objectiveVersion: 1,
      mode: 'isolated_coding',
      paths: [file.path],
      baseDigest: digest('b'),
    }
  if (what === 'same path') revision.base.files.push(file)
  if (what === 'previous') revision.operations[0]!.kind = 'update'
  if (what === 'deny file') b.permissionPolicy!.rules = [{ prefix: ['node', '--test', file.path], decision: 'deny' }]
  expect(comparisonPlan(session)).toBeUndefined()
})

describe('red and green runs', () => {
  const pass: ObservedSuite = {
    state: 'passed',
    casesDigest: digest('a'),
    failuresDigest: digest('0'),
    tests: 2,
    assertionsFailed: 0,
  }
  const red: ObservedSuite = { ...pass, state: 'assertions', failuresDigest: digest('1'), assertionsFailed: 1 }
  const invalid: ObservedSuite = { state: 'invalid' }
  it('requires two consistent runs per tree with identical case identities', () => {
    expect(comparisonResult([red, pass, pass, red])).toEqual({ status: 'changed' })
    expect(comparisonResult([red, pass, pass, pass])).toEqual({ status: 'inconclusive', reason: 'unstable' })
    expect(comparisonResult([red, pass, pass, { ...red, failuresDigest: digest('2') }])).toEqual({
      status: 'inconclusive',
      reason: 'unstable',
    })
    const different = { ...pass, casesDigest: digest('b') }
    expect(comparisonResult([red, different, different, red])).toEqual({
      status: 'inconclusive',
      reason: 'different_cases',
    })
  })
  it('distinguishes unselective tests, failing candidates, broken setup and incomplete evidence', () => {
    expect(comparisonResult([pass, pass, pass, pass])).toEqual({ status: 'unchanged' })
    expect(comparisonResult([red, red, red, red])).toEqual({ status: 'candidate_failed' })
    expect(comparisonResult([pass, red, red, pass])).toEqual({ status: 'candidate_failed' })
    expect(comparisonResult([invalid, { state: 'interrupted' }])).toEqual({
      status: 'inconclusive',
      reason: 'interrupted',
    })
    expect(comparisonResult([invalid, pass, pass, invalid])).toEqual({ status: 'inconclusive', reason: 'invalid' })
    expect(comparisonResult([red, pass])).toEqual({ status: 'inconclusive', reason: 'interrupted' })
    expect(comparisonResult([{ state: 'timed_out' }])).toEqual({ status: 'inconclusive', reason: 'timed_out' })
  })
})
