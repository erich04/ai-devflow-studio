// @vitest-environment node
import { it, expect } from 'vitest'
import { nativeProgress, permissionCounts, authorCounts, editReply } from './diagnostics.mjs'

it('counts host decisions from the exact run separately from human decisions, without exporting arguments', () => {
  const receipt = (requestId: string, decision: string, code: string) => ({
    codingRunId: 'a',
    kind: 'permission',
    metadata: { requestId, commandSummary: 'PRIVATE', origin: 'permission_policy', decision, code },
  })
  const deny = receipt('2', 'rejected', 'shell_escape_disabled')
  const trace = [
    receipt('1', 'approved', 'allowed'),
    deny,
    deny,
    { ...deny, codingRunId: 'b' },
    receipt('3', 'rejected', 'NEVER EXPORT'),
    { ...deny, metadata: { origin: 'execution_authorization' } },
  ]
  expect(permissionCounts(trace, 'a')).toEqual({
    approved: 1,
    rejected: 2,
    shell: 1,
    unsupported: 0,
    gitWrite: 0,
    other: 1,
  })
  expect(permissionCounts(trace, 'b')?.approved).toBe(0)
  expect(permissionCounts(trace, undefined)).toBeNull()
  expect(() => permissionCounts([...trace, receipt('2', 'approved', 'allowed')], 'a')).toThrow()
})
it('attributes incomplete coverage to the private author even when the interrupted implementer only reports uncertainty', () => {
  const poor = { feedback: 'Incomplete independent behavior coverage. A private detail.' }
  const selected = { selection: { scenarios: [{ private: true }] } }
  const validated = { plan: {}, preflightStatus: 'valid' }
  const first = { independentVerification: { drafts: [poor, poor, selected, validated] } }
  const result = authorCounts([first])
  expect(result).toEqual({
    authors: 1,
    drafts: 4,
    firstCoverageGap: true,
    coverageGaps: 2,
    selections: 1,
    preflightPassed: 1,
    preflightFailed: 0,
    truncated: 0,
  })
  expect(JSON.stringify(result)).not.toContain('private')
  expect(authorCounts([])).toBeNull()
})

it('classifies only the top-level shape of the V2 initial edit reply without copying provider text', () => {
  const first = (phase: string, value: unknown) => ({
    index: 1,
    kind: 'structured',
    request: { purpose: 'native-tool', userPrompt: JSON.stringify({ brief: 'PRIVATE', phase }) },
    result: { value },
  })
  const analysis = { summary: 'PRIVATE', files: ['PRIVATE'], stateVersion: 2, searches: [] }
  const edit = { stateVersion: 2, summary: 'PRIVATE', changes: [{ path: 'PRIVATE' }] }
  expect(editReply(first('initial', analysis))).toBe('analysis')
  expect(editReply(first('initial', edit))).toBe('changes')
  expect(editReply(first('initial', { ...analysis, changes: [] }))).toBe('other')
  expect(editReply(first('initial', { ...edit, stateVersion: 1 }))).toBe('other')
  expect(editReply(first('analysis', analysis))).toBeNull()
  expect(editReply(first('repair', edit))).toBeNull()
  expect(editReply({ ...first('initial', analysis), index: 0 })).toBeNull()
  expect(editReply(undefined)).toBeNull()
})

it('keeps private plan errors apart from a lost root request without disclosing its content', () => {
  const done = (id: string, name: string, result: object) => ({ id, status: 'completed', name, result })
  const root = {
    id: 'x',
    toolReceipts: [
      done('1', 'read_file', { hash: 'a'.repeat(64), content: 'PRIVATE', path: 'PRIVATE' }),
      done('2', 'write_file', { error: 'unapproved', changedPaths: ['PRIVATE'] }),
      done('3', 'run_test_plan', { id: 'other:3', status: 'passed' }),
      done('4', 'propose_changeset', { error: 'PRIVATE' }),
    ],
    attempts: [{ status: 'unknown' }],
    revisions: [],
  }
  const authors = [{ pauseReason: 'independent_verification_plan_invalid', content: 'PRIVATE' }]
  const facts = nativeProgress(root, authors)
  expect(facts).toEqual({
    read: true,
    edited: false,
    ranPlan: false,
    proposed: true,
    revision: false,
    planRejected: true,
    rootUnknown: true,
  })
  const retried = (result: object) =>
    nativeProgress({ ...root, toolReceipts: [done('retry', 'retry_last_write', result)] }, [])?.edited
  expect(retried({ changedPaths: ['PRIVATE'] })).toBe(true)
  expect(retried({ error: 'stale' })).toBe(false)
  for (const result of [
    { changedPaths: [''] },
    { changedPaths: 'PRIVATE' },
    { changedPaths: ['PRIVATE'], alreadyMerged: true },
    { changedPaths: ['PRIVATE'], conflicts: ['PRIVATE'] },
  ])
    expect(retried(result)).toBe(false)
  root.toolReceipts.push(
    done('5', 'write_file', { changedPaths: ['PRIVATE'] }),
    done('6', 'run_test_plan', { id: 'x:6', status: 'failed' }),
  )
  expect(
    nativeProgress({ ...root, revisions: [{}], attempts: [{ status: 'unknown', acknowledgedBy: 'x' }] }, []),
  ).toEqual({
    read: true,
    edited: true,
    ranPlan: true,
    proposed: true,
    revision: true,
    planRejected: false,
    rootUnknown: false,
  })
  expect(nativeProgress(null, [])).toBeNull()
})
