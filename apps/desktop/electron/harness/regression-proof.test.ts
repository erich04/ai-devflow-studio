// @vitest-environment node
import { rm, readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { parseCodingHarnessCommand } from '@ai-devflow/shared'
import { codingDigest } from '../coding-candidate-workspace'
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
        userInstruction: 'Fix cart totals. Add a regression test in a new test file. Run the saved test command.',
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
      expect(s.status).toBe('review')
      expect(s.revisions).toHaveLength(1)
      const report = s.revisions[0]!.regression
      expect(report).toMatchObject({ controls: 1, newTests: 1, failedBefore: 1, runner: 'node', runs: 4 })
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
    } finally {
      await fixture.executor.shutdown()
      await fixture.store.close()
      await rm(fixture.root, { recursive: true, force: true })
    }
  },
  90000,
)
