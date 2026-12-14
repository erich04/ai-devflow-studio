// @vitest-environment node
import { rm } from 'node:fs/promises'
import { it, expect } from 'vitest'
import { parseCodingHarnessCommand } from '@ai-devflow/shared'
import { codingDigest } from '../coding-candidate-workspace'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
import { codingShellPlan } from '../coding-dependency-preparation'
import { extendedTestPlan, testSelection } from './extra-tests'

const command = 'node --test public.test.mjs'
const profile = { kind: 'os_sandbox' as const, network: 'none' as const }
const approved = {
  protocolVersion: 2,
  type: 'authorize',
  codingRunId: 'coding',
  commandId: 'auth',
  expectedVersion: 1,
  profile: profile.kind,
  network: profile.network,
  includeNewTests: true,
}
const entry = (path: string) => ({ path, hash: 'e'.repeat(64), size: 33, mode: 0o644 as const })

it('never expands authorization for shell fragments, profiles with general network access or manual validation', () => {
  expect(parseCodingHarnessCommand(approved)).toMatchObject({ includeNewTests: true })
  for (const bad of [
    { profile: 'trusted_local', network: undefined },
    { network: 'enabled' },
    { includeNewTests: 1 },
    { manualValidationPlan: 'manual' },
  ]) {
    expect(() => parseCodingHarnessCommand({ ...approved, ...bad })).toThrow()
  }
  for (const value of [
    'pnpm test',
    'node --test',
    'node --test "x.test.js"',
    'corepack pnpm exec vitest run --watch',
    command + ' && echo',
    command + '\n',
    'node --test ../f.test.mjs',
    'node --test --flag.test.js',
  ]) {
    expect(testSelection(value)).toBeUndefined()
  }
})

it('adds exactly the newly created unambiguous suite files and leaves the saved command intact', () => {
  const saved = codingShellPlan('corepack pnpm exec vitest run apps/x.test.ts', profile)
  const existing = [entry('apps/x.test.ts'), entry('apps/not-selected.test.ts')]
  const target = existing.concat(entry('apps/new.test.tsx'), entry('ui/store.spec.ts'), entry('ui/store.ts'))
  const plan = extendedTestPlan(saved, existing, target)
  expect(plan.args[1]).toBe('corepack pnpm exec vitest run apps/x.test.ts apps/new.test.tsx ui/store.spec.ts')
  expect(plan.candidateTests).toEqual(['apps/new.test.tsx', 'ui/store.spec.ts'])
  expect(saved.args[1]).toBe('corepack pnpm exec vitest run apps/x.test.ts')
  for (const name of [
    '$(sh).test.ts',
    '--flag.test.ts',
    'dir/../leak.test.ts',
    '.cache/a.test.ts',
    'dir/.env/a.test.ts',
    'ONE.test.ts\n',
    'apps/X.test.ts',
  ]) {
    expect(() => extendedTestPlan(saved, existing, [...existing, entry(name)])).toThrow()
  }
  expect(() => extendedTestPlan({ ...saved, profile: { kind: 'trusted_local' } }, existing, target)).toThrow()
  expect(() =>
    extendedTestPlan({ ...saved, profile: { kind: 'os_sandbox', network: 'enabled' } }, existing, target),
  ).toThrow()
  expect(() =>
    extendedTestPlan(
      saved,
      existing,
      Array.from({ length: 9 }, (_, i) => entry(i + '.test.ts')),
    ),
  ).toThrow()
})

const old = 'export const total = values => values[0]\n'
const updated = 'export const total = values => values.reduce((a,b)=>a+b,0)\n'
const test = (input: string, expected: number) => `import {test} from 'node:test'
import assert from 'node:assert/strict'
import {total} from './cart.mjs'
test('cart',()=>assert.equal(total(${input}),${expected}))
`

it.runIf(process.platform === 'darwin')(
  'a narrow saved command can reproduce a new regression in the sandbox, then run both suites after repair',
  async () => {
    const calls = [
      call('read', 'read_file', { path: 'cart.mjs' }),
      call('test', 'write_file', { path: 'multiple.test.mjs', content: test('[2,3]', 5), expectedHash: '' }),
      call('red', 'run_test_plan', { waitMs: 9000 }),
      call('fix', 'write_file', { path: 'cart.mjs', content: updated, expectedHash: codingDigest(old) }),
      call('green', 'run_test_plan', { waitMs: 9000 }),
      call('propose', 'propose_changeset', { summary: 'Cover multiple values and keep single values.' }),
    ]
    const f = await codingHarnessFixture(
      async () => calls.shift() ?? call('stop', 'report_blocked', { reason: 'stop' }),
      command,
      {},
      undefined,
      {
        mode: 'agent',
        userInstruction: 'Fix cart totals and add regression tests',
        baselineFiles: { 'cart.mjs': old, 'public.test.mjs': test('[2]', 2) },
      },
    )
    try {
      expect((await f.get()).snapshot.execution?.canIncludeNewTests).toBe(true)
      await f.authorize({ profile: profile.kind, network: 'none', includeNewTests: true })
      await f.executor.settled('coding')
      const session = await f.store.getNativeCodingSession('native-coding')
      const results = session!.toolReceipts.filter((r) => r.name === 'run_test_plan').map((r) => r.result)
      expect(
        results,
        JSON.stringify([
          session?.status,
          session?.pauseReason,
          session?.toolReceipts.map((r) => [r.name, r.status, r.error]),
        ]),
      ).toMatchObject([
        { status: 'failed', candidateTests: ['multiple.test.mjs'] },
        { status: 'passed', candidateTests: ['multiple.test.mjs'] },
      ])
      expect(session?.binding?.testPlan.args).toEqual(['-c', command])
      expect(session?.status).toBe('review')
    } finally {
      await f.store.close()
      await rm(f.root, { recursive: true, force: true })
    }
  },
  45000,
)

it.runIf(process.platform === 'darwin')(
  'keeps an explicitly requested new suite in repair when its name misses the authorized runner',
  async () => {
    const path = 'tests/cart.mjs',
      named = 'tests/cart.test.mjs'
    const calls = [
      call('read', 'read_file', { path: 'cart.mjs' }),
      call('fix', 'write_file', { path: 'cart.mjs', content: updated, expectedHash: codingDigest(old) }),
      call('create', 'write_file', {
        path,
        content: test('[2,3]', 5).replace('./cart.mjs', '../cart.mjs'),
        expectedHash: '',
      }),
      call('missed', 'run_test_plan', { waitMs: 9000 }),
      call('early', 'propose_changeset', { summary: 'Public tests passed', regressionPaths: [path] }),
      call('move', 'rename_file', {
        path,
        destination: named,
        expectedHash: codingDigest(test('[2,3]', 5).replace('./cart.mjs', '../cart.mjs')),
      }),
      call('verified', 'run_test_plan', { waitMs: 9000 }),
      call('done', 'propose_changeset', { summary: 'Covered multiple items' }),
    ]
    const requests: string[] = []
    const f = await codingHarnessFixture(
      async (request) => {
        requests.push(JSON.stringify(request.messages))
        return calls.shift() ?? call('stop', 'report_blocked', { reason: 'stop' })
      },
      command,
      {},
      undefined,
      {
        mode: 'agent',
        userInstruction: 'Fix totals. Add a regression test in a new test file. Run the saved test command.',
        baselineFiles: { 'cart.mjs': old, 'public.test.mjs': test('[2]', 2) },
      },
    )
    try {
      await f.authorize({ profile: profile.kind, network: 'none', includeNewTests: true })
      await f.executor.settled('coding')
      const s = await f.store.getNativeCodingSession('native-coding')
      expect(requests[5], JSON.stringify([s!.status, s!.toolReceipts.map((r) => r.id)])).toContain(
        'unselected_regression',
      )
      expect(requests[0]).toContain('regression.test.mjs')
      expect(s!.status, JSON.stringify(s!.toolReceipts.map((r) => [r.name, r.error]))).toBe('review')
      expect(s!.toolReceipts.find((r) => r.id === 'verified')?.result).toMatchObject({
        status: 'passed',
        candidateTests: [named],
      })
    } finally {
      await f.executor.shutdown()
      await f.store.close()
      await rm(f.root, { recursive: true, force: true })
    }
  },
  45000,
)
