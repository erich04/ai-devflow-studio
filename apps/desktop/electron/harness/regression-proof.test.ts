// @vitest-environment node
import { rm, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { parseCodingHarnessCommand } from '@ai-devflow/shared'
import { codingDigest, CodingCandidateWorkspace } from '../coding-candidate-workspace'
import { CodingCommandRunner } from '../coding-command-runner'
import { createNativeCodingTools } from '../native-coding-tools'
import { verifiedComparison } from './submission-comparison'
import { developmentState } from './development'
import { updateNativeCodingSession } from '../native-coding-session'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
const authorize = {
  profile: 'os_sandbox',
  network: 'none',
  includeNewTests: true,
  verifyRegression: true,
} as const
const form = {
  type: 'authorize',
  protocolVersion: 2,
  commandId: 'start',
  codingRunId: 'coding',
  expectedVersion: 2,
  ...authorize,
}
it('requires separate consent for new-test comparisons on offline system sandboxes', () => {
  expect(parseCodingHarnessCommand(form)).toMatchObject(authorize)
  for (const bad of [
    { profile: 'container' },
    { profile: 'trusted_local' },
    { network: 'enabled' },
    { network: 'npm_registry' },
    { includeNewTests: undefined },
    { verifyRegression: false },
    { manualValidationPlan: 'manual' },
  ])
    expect(() => parseCodingHarnessCommand({ ...form, ...bad })).toThrow()
})

const old = 'export const total = values => values[0]\n'
const updated = 'export const total = values => values.reduce((a,b)=>a+b,0)\n'
function test(args: string, expected: number) {
  return (
    "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {total} from './cart.mjs'\ntest('items',()=>assert.equal(total(" +
    args +
    '),' +
    expected +
    '))\n'
  )
}

it.runIf(process.platform === 'darwin')(
  'rejects a green but insensitive new test, accepts an actual repair and binds its four-run result to the reviewed revision',
  async () => {
    const saved = 'node --test saved.test.mjs'
    const weak = test('[5]', 5)
    const path = 'new.test.mjs'
    const turns = [
      call('read', 'read_file', { path: 'cart.mjs' }),
      call('fix', 'write_file', { path: 'cart.mjs', expectedHash: codingDigest(old), content: updated }),
      call('weak', 'write_file', { path, expectedHash: '', content: weak }),
      call('green', 'run_test_plan', { waitMs: 9500 }),
      call('attempt', 'propose_changeset', { summary: 'Fix total and test a value' }),
      call('show', 'read_file', { path }),
      call('style', 'write_file', {
        path: 'cart.css',
        expectedHash: '',
        content: '.total { font-weight: bold; }',
      }),
      call('strengthen', 'write_file', { path, expectedHash: codingDigest(weak), content: test('[2,3]', 5) }),
      call('rerun', 'run_test_plan', { waitMs: 9500 }),
      call('propose', 'propose_changeset', { summary: 'Compare multiple values' }),
    ]
    const traces: string[] = []
    const fixture = await codingHarnessFixture(
      async (request) => {
        traces.push(JSON.stringify(request.messages))
        return turns.shift() ?? call('stop', 'report_blocked', { reason: 'unexpected' })
      },
      saved,
      {},
      undefined,
      {
        mode: 'agent',
        userInstruction:
          'Fix cart totals. Add cart.css to emphasize the total. Add a regression test in a new test file. Run the saved test command.',
        baselineFiles: { 'cart.mjs': old, 'saved.test.mjs': test('[2]', 2) },
      },
    )
    try {
      expect((await fixture.get()).snapshot.execution?.canVerifyRegression).toBe(true)
      await fixture.authorize(authorize)
      await fixture.executor.settled('coding')
      const s = (await fixture.store.getNativeCodingSession('native-coding'))!
      expect(traces[0]).toContain('regression comparison')
      expect(
        traces[5],
        JSON.stringify([s.status, s.pauseReason, s.toolReceipts.map((t) => [t.id, t.status, t.error])]),
      ).toContain('did not reproduce')
      expect.soft(traces[5]).toContain('add_regression')
      expect(s.status).toBe('review')
      expect(s.revisions).toHaveLength(1)
      // The four durable workers run under the comparison authorization. Only
      // the short freeze may consume the one-shot publication grant.
      const runner = new CodingCommandRunner(join(s.binding!.workspaceRoot, 'commands'))
      const comparison = (op: string, index: number) =>
        s.id + ':independent:regression:' + codingDigest(op) + ':' + index
      const completed = (await runner.get(comparison('propose', 3)))!.completedAt!
      const grant = (op: string) => s.toolAuthorities.find((item) => item.runtime.activeAction?.id === op)?.grant
      expect.soft(grant('attempt')).toBeUndefined()
      expect.soft(Date.parse(grant('propose')!.grantedAt)).toBeGreaterThanOrEqual(Date.parse(completed))
      const recovered = createNativeCodingTools({
        store: fixture.store,
        sessionId: s.id,
        commands: runner,
        workspace: await CodingCandidateWorkspace.open(s.binding!.workspaceRoot),
        assertAuthority: async () => {},
        sources: [],
        testPlanDigest: s.binding!.testPlanDigest,
        authority: {
          scope: {
            kind: 'local',
            organizationId: null,
            projectId: null,
            userId: 'user',
            sessionId: 'auth-session',
            localProjectId: s.localProjectId,
          },
          runVersion: 1,
          policyVersion: s.revisions[0]!.policyVersion,
          expiresAt: new Date(Date.now() + 60_000).toISOString(),
          allowCandidateEdits: true,
          commands: [],
        },
      })
      const lost = {
        ...s.toolReceipts.find((item) => item.id === 'attempt')!,
        status: 'started' as const,
        result: undefined,
      }
      expect(await recovered.reconcile!({ ...lost, id: 'never-started' }, s)).toMatchObject({
        state: 'not_executed',
      })
      expect.soft(await recovered.reconcile!(lost, s)).toMatchObject({ state: 'interrupted' })
      const active = vi.spyOn(runner, 'hasActiveCommands', 'get').mockReturnValue(true)
      expect.soft(await recovered.reconcile!(lost, s)).toMatchObject({ state: 'unknown' })
      active.mockRestore()
      expect(await recovered.reconcile!({ ...lost, id: 'propose' }, s)).toMatchObject({ state: 'completed' })
      const report = s.revisions[0]!.regression
      expect(report).toMatchObject({ controls: 1, newTests: 1, failedBefore: 1, runner: 'node', runs: 4 })
      const current = vi.fn(async () => {})
      const prepared = { proof: report!, current, targetDigest: 'a', dependencyDigest: 'b' }
      await expect(verifiedComparison(prepared, 'changed', 'b')).rejects.toThrow('Candidate changed')
      await expect(verifiedComparison(prepared, 'a', 'changed')).rejects.toThrow('Candidate changed')
      await expect(verifiedComparison(undefined, 'a', 'b')).rejects.toThrow('Candidate changed')
      expect(current).not.toHaveBeenCalled()
      current.mockRejectedValueOnce(Error('revoked'))
      await expect(verifiedComparison(prepared, 'a', 'b')).rejects.toThrow('revoked')
      expect(report?.caseDigest).toMatch(/^[a-f0-9]{64}$/)
      expect(report?.selectionDigest).toMatch(/^[a-f0-9]{64}$/)
      expect((await fixture.get()).snapshot.revision?.regression).toEqual(report)
      expect((await readdir(s.binding!.workspaceRoot)).some((n) => n.startsWith('regression-'))).toBe(false)
      expect(await readFile(join(fixture.delivery, 'cart.mjs'), 'utf8')).toBe(old)
      expect(await readdir(fixture.delivery)).not.toContain(path)
      expect(updateNativeCodingSession(s, s.updatedAt, () => {}).version).toBe(s.version + 1)
      expect(() =>
        updateNativeCodingSession(s, s.updatedAt, (draft) => {
          delete draft.binding!.verifyRegression
        }),
      ).toThrow('Regression comparison scope changed')
      expect(() =>
        updateNativeCodingSession(s, s.updatedAt, (draft) => {
          draft.revisions[0]!.regression!.newTests++
        }),
      ).toThrow('Changed regression proof')
      const view = (await fixture.get()).snapshot
      await fixture.executor.harness!.command(
        {
          protocolVersion: 2,
          type: 'approve',
          codingRunId: 'coding',
          commandId: 'approved-regression',
          expectedVersion: view.version,
          revisionDigest: view.revision!.digest,
          objectiveVersion: 1,
          confirmedCriteria: [],
        },
        async () => {},
      )
      await fixture.executor.settled('coding')
      const final = await fixture.get()
      expect(final.snapshot.status).toBe('completed')
      expect(final.completion?.testEvidence?.summary).toContain('原版两次均有 1/1 项新增测试断言失败')
      expect(final.completion?.testEvidence?.summary).not.toContain(report!.caseDigest)
      expect(await readFile(join(fixture.delivery, 'cart.css'), 'utf8')).toBe('.total { font-weight: bold; }')
    } finally {
      await fixture.executor.shutdown()
      await fixture.store.close()
      await rm(fixture.root, { recursive: true, force: true })
    }
  },
  90000,
)

it.runIf(process.platform === 'darwin')(
  'returns a setup error on the first original run and requires all four runs after repairing a missing call',
  async () => {
    const path = 'new.test.mjs'
    const direct = "import * as calc from './cart.mjs'\n" + test('[2,3]', 5).replace('total([', 'calc.newTotal([')
    const body = updated + 'export const newTotal=total\n'
    const turns = [
      call('read', 'read_file', { path: 'cart.mjs' }),
      call('fix', 'write_file', { path: 'cart.mjs', expectedHash: codingDigest(old), content: body }),
      call('add', 'write_file', { path, expectedHash: '', content: direct }),
      call('pass', 'run_test_plan', { waitMs: 9500 }),
      call('premature', 'propose_changeset', { summary: 'Direct call to newTotal' }),
      call('review', 'read_file', { path }),
      call('repair', 'write_file', { path, expectedHash: codingDigest(direct), content: test('[2,3]', 5) }),
      call('rerun', 'run_test_plan', { waitMs: 9500 }),
      call('ready', 'propose_changeset', { summary: 'Exercise the original API' }),
    ]
    const replies: string[] = []
    const fixture = await codingHarnessFixture(
      async (request) => {
        replies.push(JSON.stringify(request.messages))
        return turns.shift() ?? call('stop', 'report_blocked', { reason: 'unexpected' })
      },
      'node --test saved.test.mjs',
      {},
      undefined,
      {
        mode: 'agent',
        userInstruction: 'Fix cart totals. Add a regression test in a new test file. Run the saved test command.',
        baselineFiles: { 'cart.mjs': old, 'saved.test.mjs': test('[2]', 2) },
      },
    )
    try {
      await fixture.authorize(authorize)
      await fixture.executor.settled('coding')
      const state = (await fixture.store.getNativeCodingSession('native-coding'))!
      expect(state.toolReceipts.find((r) => r.id === 'add')?.result).toMatchObject({
        baselineCalls: { symbols: ['newTotal'] },
      })
      expect(state.toolReceipts.find((r) => r.id === 'add')?.result).not.toHaveProperty('baselineCalls.publicExamples')
      expect(state.toolReceipts.find((r) => r.id === 'pass')?.result).toMatchObject({
        status: 'passed',
        baselineCalls: {
          symbols: ['newTotal'],
          publicExamples: [{ helper: 'newTotal', test: 'saved.test.mjs', line: 4, symbol: 'total' }],
        },
      })
      expect(replies[4]).toContain('add_regression')
      expect(replies[4]).toContain('publicExamples')
      const late = structuredClone(state)
      late.toolReceipts = late.toolReceipts.slice(0, late.toolReceipts.findIndex((item) => item.id === 'pass') + 1)
      const launch = late.toolReceipts.at(-1)!
      const end = launch.result as Record<string, unknown>
      launch.result = {
        ...end,
        status: 'running',
        exitCode: null,
        stableCandidate: undefined,
        baselineCalls: undefined,
      }
      late.toolReceipts.push({
        ...launch,
        id: 'page',
        effect: 'read',
        name: 'read_command',
        input: { id: end.id },
        result: { receipt: end },
      })
      expect(developmentState(late, 10)).toMatchObject({
        next: 'add_regression',
        action: expect.stringContaining('baselineCalls'),
      })
      for (const mismatch of [
        { selectionDigest: '0'.repeat(64) },
        { startRevision: '0'.repeat(64) },
        { planDigest: '0'.repeat(64) },
        { stableCandidate: false },
      ]) {
        late.toolReceipts.at(-1)!.result = { receipt: { ...end, ...mismatch } }
        expect(developmentState(late, 10)?.action).not.toContain('baselineCalls')
      }
      expect(state.toolReceipts.find((r) => r.id === 'rerun')?.result).not.toHaveProperty('baselineCalls')
      expect(replies[5]).toMatch(/original.*missing function/i)
      expect(replies[5]).toContain('add_regression')
      expect(state.status).toBe('review')
      expect(state.revisions).toHaveLength(1)
      expect(state.revisions[0]!.regression).toMatchObject({ runs: 4, failedBefore: 1 })
      const runner = new CodingCommandRunner(join(state.binding!.workspaceRoot, 'commands'))
      const earlier = state.id + ':independent:regression:' + codingDigest('premature') + ':'
      expect((await runner.get(earlier + '0'))?.status).toBe('failed')
      expect(await runner.get(earlier + '1')).toBeFalsy()
    } finally {
      await fixture.executor.shutdown()
      await fixture.store.close()
      await rm(fixture.root, { recursive: true, force: true })
    }
  },
  90000,
)

it.runIf(process.platform === 'darwin')(
  'refuses a candidate-only fixture before comparing the test on two different inputs',
  async () => {
    const turns = [
      call('review', 'read_file', { path: 'cart.mjs' }),
      call('fix', 'write_file', { path: 'cart.mjs', expectedHash: codingDigest(old), content: updated }),
      call('test', 'write_file', { path: 'new.test.mjs', expectedHash: '', content: test('[2,3]', 5) }),
      call('fixture', 'write_file', { path: 'fixture.json', expectedHash: '', content: '[2,3]' }),
      call('check', 'run_test_plan', { waitMs: 9500 }),
      call('submit', 'propose_changeset', { summary: 'Check totals with new fixture' }),
    ]
    const feedback: string[] = []
    const fixture = await codingHarnessFixture(
      async (request) => {
        feedback.push(JSON.stringify(request.messages.at(-1)))
        return turns.shift() ?? call('stop', 'report_blocked', { reason: 'attempt recorded' })
      },
      'node --test saved.test.mjs',
      {},
      undefined,
      {
        mode: 'agent',
        userInstruction: 'Fix cart totals. Add a regression test in a new test file. Run the saved test command.',
        baselineFiles: { 'cart.mjs': old, 'saved.test.mjs': test('[2]', 2) },
      },
    )
    try {
      await fixture.authorize(authorize)
      await fixture.executor.settled('coding')
      const state = (await fixture.store.getNativeCodingSession('native-coding'))!
      expect(state.revisions).toHaveLength(0)
      expect(feedback.join(' ')).toMatch(/fixtures unchanged/)
      const runner = new CodingCommandRunner(join(state.binding!.workspaceRoot, 'commands'))
      expect(await runner.get(state.id + ':independent:regression:' + codingDigest('submit') + ':0')).toBeFalsy()
    } finally {
      await fixture.executor.shutdown()
      await fixture.store.close()
      await rm(fixture.root, { recursive: true, force: true })
    }
  },
  60000,
)
