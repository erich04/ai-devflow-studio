// @vitest-environment node
import { expect, it } from 'vitest'
import { createNativeCodingSession, type CodingToolReceipt } from '../native-coding-session'
import type { IndependentCheckResult } from '../native-coding-independent-verification'
import { developmentState } from './development'
import { fastRound, fastBoundary } from './policy'

function submitted(status: IndependentCheckResult['status'] = 'failed') {
  const now = new Date().toISOString()
  const session = createNativeCodingSession({
    id: 'demo',
    codingRunId: 'run',
    workflowRunId: 'workflow',
    nodeId: 'build',
    localProjectId: 'local',
    providerId: 'provider',
    model: 'model',
    objective: 'Fix the cache.',
    now,
  })
  const { objectiveVersion } = session
  const manifest = { schemaVersion: 1 as const, files: [], excludedPaths: [], digest: 'snapshot' }
  const revision = {
    schemaVersion: 1 as const,
    id: 'rev',
    sessionId: session.id,
    codingRunId: session.codingRunId,
    objectiveVersion,
    policyVersion: 3,
    baseCommitSha: 'head',
    base: { ...manifest, digest: 'base' },
    target: manifest,
    operations: [],
    testPlanDigest: 'plan',
    summary: 'Update',
    createdAt: now,
    digest: 'revision',
  }
  session.revisions.push(revision)
  function event(name: string, result: object, effect: CodingToolReceipt['effect']) {
    session.toolReceipts.push({
      id: String(session.toolReceipts.length),
      name,
      input: {},
      inputDigest: 'a'.repeat(64),
      effect,
      status: 'completed',
      objectiveVersion,
      result,
    })
  }
  const edit = (revision: string, changedPaths = ['cache.ts']) =>
    event('apply_patch', { revision, changedPaths }, 'write')
  function run(snap = 'snapshot', exitCode = 0) {
    event(
      'run_test_plan',
      {
        id: session.id + ':' + session.toolReceipts.length,
        startRevision: snap,
        status: exitCode ? 'failed' : 'passed',
        exitCode,
        ...(exitCode && { output: 'SyntaxError: invalid source', phase: 'command' }),
      },
      'command',
    )
  }
  edit('snapshot')
  run()
  event('propose_changeset', { revisionId: revision.id, digest: revision.digest }, 'write')
  session.deliveryEvidence.push({
    schemaVersion: 1,
    id: 'proof',
    revisionDigest: revision.digest,
    testPlanDigest: 'plan',
    approvalId: 'allow',
    status: 'test_failed',
    targetDigest: manifest.digest,
    verificationBefore: manifest.digest,
    verificationAfter: manifest.digest,
    deliveryAfter: null,
    startedAt: now,
    completedAt: now,
    result: {
      exitCode: 1,
      logId: 'log',
      status: status === 'cancelled' ? 'cancelled' : 'failed',
      independentVerification: {
        planDigest: 'sealed',
        status,
        checkedCriteria: ['hidden-id'],
        failedCriteria: ['hidden-id'],
        failedRequirements: [{ id: 'hidden-id', sourceRef: 'isolated', text: 'untrusted diagnostic' }],
      },
    },
  })
  return { session, edit, run, state: () => developmentState(session, 10) }
}

it('keeps a rejected revision in repair even after repeated successful public runs', () => {
  const { run, state } = submitted()
  for (let i = 0; i < 4; i++) {
    const view = state()
    expect.soft(view).toMatchObject({
      next: i < 2 ? 'repair_behavior' : 'replan',
      failure: 'assertion',
      publicRun: 'passed, independent verification failed',
    })
    expect.soft(view.action).toMatch(/independent/i)
    expect(JSON.stringify(view)).not.toMatch(/hidden-id|isolated|untrusted diagnostic|sealed/)
    run()
  }
})

it('checks the actual snapshot after an identical rewrite or a revert and releases the hint after a real edit', () => {
  const { edit, run, state } = submitted()
  edit('snapshot', [])
  run()
  expect.soft(state().next).toBe('repair_behavior')
  edit('updated')
  expect(state()).not.toHaveProperty('failure')
  run('updated')
  expect(state().next).toBe('propose')
  edit('snapshot')
  run()
  expect(state().next).toBe('repair_behavior')
})

it('preserves the more immediate diagnosis without treating that public run as independent', () => {
  const { run, state } = submitted()
  run('snapshot', 1)
  expect(state()).toMatchObject({ next: 'repair_syntax' })
  run()
  expect(state()).toMatchObject({ next: 'repair_behavior' })
})

it.each(['invalid', 'cancelled', 'timed_out'] as const)(
  'never attributes %s independent checks to a behavioral defect',
  (status) => {
    const { state } = submitted(status)
    expect(state()).toMatchObject({ next: status === 'timed_out' ? 'narrow_check' : 'reconcile' })
    expect(state().publicRun).not.toMatch(/pending|verification failed/)
  },
)

it('ignores superseded evidence and prior objectives', () => {
  const { session, state } = submitted()
  session.deliveryEvidence.push({ ...session.deliveryEvidence[0]!, id: 'success', status: 'technical_completed' })
  expect(state().next).not.toBe('repair_behavior')
  session.deliveryEvidence.pop()
  session.objectiveVersion++
  expect(state()).not.toHaveProperty('failure')
})

it('counts two distinct matching launches rather than old log pages or checks on another tree', () => {
  const { run, state, session } = submitted()
  run('different')
  run()
  const last = session.toolReceipts.at(-1)!
  for (const id of ['first', 'second']) {
    session.toolReceipts.push({
      ...last,
      effect: 'read',
      name: 'read_command',
      id,
      result: { receipt: last.result },
    })
  }
  expect(state().next).toBe('repair_behavior')
  run()
  expect(state().next).toBe('replan')
})

it('keeps a failed public command separate from a rejected independent check', () => {
  const { session, state, run } = submitted()
  delete session.deliveryEvidence[0]!.result!.independentVerification
  run()
  expect(state().publicRun).not.toContain('independent verification failed')
  expect(state().next).toBe('propose')
})

it('looks up the latest evidence for restored candidate bytes across multiple rejected proposals', () => {
  const { session, edit, run, state } = submitted()
  const original = session.revisions[0]!
  edit('alternate')
  run('alternate')
  const second = {
    ...original,
    id: 'rev2',
    digest: 'revision2',
    target: { ...original.target, digest: 'alternate' },
  }
  session.revisions.push(second)
  session.toolReceipts.push({
    ...session.toolReceipts[2]!,
    id: 'proposal-2',
    result: { revisionId: second.id, digest: second.digest },
  })
  session.deliveryEvidence.push({
    ...session.deliveryEvidence[0]!,
    id: 'proof-2',
    revisionDigest: second.digest,
    targetDigest: 'alternate',
  })
  edit('snapshot')
  run()
  expect(state().next).toBe('repair_behavior')
  session.revisions[0]!.objectiveVersion--
  expect(state().next).toBe('propose')
})

it('trusts a newer saved command snapshot after a custom command instead of blaming rejected bytes', () => {
  const { session, run, state } = submitted()
  session.toolReceipts.push({
    ...session.toolReceipts[1]!,
    id: 'custom',
    name: 'run_command',
    input: { executable: 'node', args: ['rewrite.js'] },
    result: { id: 'demo:custom', status: 'passed', exitCode: 0 },
  })
  expect.soft(state()).not.toHaveProperty('publicRun')
  expect.soft(state().next).not.toBe('repair_behavior')
  run('other')
  expect(state().next).toBe('propose')
  run()
  expect(state().next).toBe('repair_behavior')
})

it('does not count an unstable or changed earlier selection as a successful repeat', () => {
  const { session, run, state } = submitted()
  run()
  const launch = session.toolReceipts.at(-1)!
  launch.result = {
    ...(launch.result as Record<string, unknown>),
    planDigest: 'plan',
    candidateTests: ['feature.test.ts'],
    selectionDigest: 'choice',
    stableCandidate: false,
  }
  run()
  expect(state().next).toBe('repair_behavior')
  run()
  expect(state().next).toBe('replan')
})

it('does not let a rejected re-submission conceal the last verdict on the same bytes and plan', () => {
  const { session, run, state } = submitted()
  const first = session.revisions[0]!
  const again = { ...first, id: 'rev-again', digest: 'revision-again' }
  session.revisions.push(again)
  session.toolReceipts.push({
    ...session.toolReceipts[2]!,
    id: 'proposal-again',
    result: { revisionId: again.id, digest: again.digest },
  })
  // Reject before approval. There is no second verification record.
  run()
  expect(state().next).toBe('repair_behavior')
  again.testPlanDigest = 'other-plan'
  expect(state().next).toBe('propose')
  again.testPlanDigest = first.testPlanDigest
  // The old result must not win when a newer verification actually ran.
  session.deliveryEvidence.push({
    ...session.deliveryEvidence[0]!,
    id: 'cancelled-proof',
    revisionDigest: again.digest,
    result: { exitCode: null, status: 'cancelled', logId: 'second' },
  })
  expect(state().next).toBe('reconcile')
})

it.each(['timed_out', 'cancelled', 'invalid'] as const)(
  'routes a %s verifier to investigation in Auto without charging a Fast repair',
  (status) => {
    const { session } = submitted(status)
    session.mode = 'auto'
    expect(fastRound(session)).toBe('initial')
    expect(fastBoundary(session)).toBe('needs_tools')
    const second = { ...session.revisions[0]!, id: 'next', digest: 'next-revision' }
    session.revisions.push(second)
    session.deliveryEvidence.push({ ...submitted().session.deliveryEvidence[0]!, revisionDigest: second.digest })
    expect(fastRound(session)).toBe('repair')
    expect(fastBoundary(session)).toBeUndefined()
    // A later manual rejection still consumes the one Fast re-submission.
    session.revisions.push({ ...second, id: 'review3', digest: 'manual-rejection' })
    expect(fastBoundary(session)).toBe('repair_limit')
  },
)
