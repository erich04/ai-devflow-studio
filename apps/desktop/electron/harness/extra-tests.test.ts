// @vitest-environment node
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { CodingCommandRunner } from '../coding-command-runner'
import { it, expect } from 'vitest'
import { parseCodingHarnessCommand } from '@ai-devflow/shared'
import { codingDigest } from '../coding-candidate-workspace'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
import { codingShellPlan } from '../coding-dependency-preparation'
import { developmentState } from './development'
import {
  extendedTestPlan,
  testSelection,
  testScope,
  nodeTestFiles,
  minitestRunner,
  rubyRunner,
  unverifiedNewTests,
} from './extra-tests'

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

it('keeps Node test examples out of unrelated and unrecognized plans', () => {
  for (const saved of [
    'vitest run public.test.ts',
    'python3 -B -m unittest test_public.py',
    rubyRunner + ' public_test.rb',
    minitestRunner + ' public_test.rb',
    'pnpm test',
    'node --test',
    command + ' && echo',
  ]) {
    expect(testScope(saved)).not.toMatch(/node:test|node:assert|assert\.deepEqual/u)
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
  'reviews the untested caller once after a green public run, then follows a test through its re-export',
  async () => {
    const before = "import {total} from './cart.mjs'\nexport const display=values=>String(total(values))"
    const after = "import {total} from './cart.mjs'\nexport const display=values=>'$' + total(values)"
    const file = 'multiple.test.mjs'
    const unit = test('[2,3]', 5)
    const integrated =
      unit + "import {display} from './index.mjs'\ntest('display',()=>assert.equal(display([2,3]),'$5'))\n"
    const calls = [
      call('cart', 'read_file', { path: 'cart.mjs' }),
      call('display', 'read_file', { path: 'display.mjs' }),
      call('total', 'write_file', { path: 'cart.mjs', content: updated, expectedHash: codingDigest(old) }),
      call('price', 'write_file', { path: 'display.mjs', content: after, expectedHash: codingDigest(before) }),
      call('unit', 'write_file', { path: file, content: unit, expectedHash: '' }),
      call('first', 'run_test_plan', { waitMs: 9000 }),
      call('reopen', 'read_command', { id: 'native-coding:first', waitMs: 1000 }),
      call('inspect', 'read_file', { path: file }),
      call('more', 'write_file', { path: file, content: integrated, expectedHash: codingDigest(unit) }),
      call('second', 'run_test_plan', { waitMs: 9000 }),
      call('done', 'propose_changeset', { summary: 'Fix cart and display together' }),
    ]
    const f = await codingHarnessFixture(
      async () => calls.shift() ?? call('stop', 'report_blocked', { reason: 'stop' }),
      command,
      {},
      undefined,
      {
        mode: 'agent',
        userInstruction:
          'Sum all cart items. Prefix prices with $. Add a new regression test and run the saved tests.',
        baselineFiles: {
          'cart.mjs': old,
          'public.test.mjs': test('[2]', 2),
          'display.mjs': before,
          'index.mjs': "export {display} from './display.mjs'",
        },
      },
    )
    try {
      await f.authorize({ profile: profile.kind, network: 'none', includeNewTests: true })
      await f.executor.settled('coding')
      const session = (await f.store.getNativeCodingSession('native-coding'))!
      const seen = session.toolReceipts
      const at = (id: string) => ({
        ...session,
        toolReceipts: seen.slice(0, seen.findIndex((row) => row.id === id) + 1),
      })
      const first = at('first')
      expect(first.toolReceipts.at(-1)?.result).toMatchObject({ status: 'passed', newTestGap: ['display.mjs'] })
      expect(developmentState(first, 12)).toMatchObject({
        next: 'verify',
        action: expect.stringContaining('display.mjs'),
      })
      const reopened = at('reopen').toolReceipts.at(-1)!.result
      expect(reopened).toMatchObject({ receipt: { status: 'passed' } })
      expect(reopened).not.toHaveProperty('receipt.newTestGap')
      expect(developmentState(at('inspect'), 12)?.action).not.toContain('display.mjs')
      const late = structuredClone(first)
      const launch = late.toolReceipts.at(-1)!
      const receipt = launch.result as Record<string, unknown>
      launch.result = {
        ...receipt,
        status: 'running',
        exitCode: null,
        stableCandidate: undefined,
        newTestGap: undefined,
      }
      late.toolReceipts.push({
        ...launch,
        id: 'observed',
        name: 'read_command',
        effect: 'read',
        input: { id: receipt.id },
        result: { receipt },
      })
      expect(developmentState(late, 12)?.action).toContain('display.mjs')
      for (const invalid of [
        { newTestGap: ['another.mjs'] },
        { newTestGap: ['../../display.mjs'] },
        { stableCandidate: false },
        { selectionDigest: '0'.repeat(64) },
        { planDigest: '0'.repeat(64) },
        { startRevision: '0'.repeat(64) },
      ]) {
        late.toolReceipts.at(-1)!.result = { receipt: { ...receipt, ...invalid } }
        expect(developmentState(late, 12)?.action).not.toMatch(/literal import path/)
      }
      const second = at('second')
      expect(second.toolReceipts.at(-1)?.result).toMatchObject({ status: 'passed' })
      expect(second.toolReceipts.at(-1)?.result).not.toHaveProperty('newTestGap')
      expect(developmentState(second, 8)?.next).toBe('propose')
      expect(session.status).toBe('review')
    } finally {
      await f.store.close()
      await rm(f.root, { recursive: true, force: true })
    }
  },
  30000,
)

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
      const draft = structuredClone(session!)
      draft.objective = 'Fix cart totals. Add a new test file. Run the saved test command.'
      draft.toolReceipts = draft.toolReceipts.filter((r) => r.id === 'read' || r.id === 'test')
      draft.revisions = []
      const hint = developmentState(draft, 1)
      expect.soft(hint).toMatchObject({ next: 'verify', action: expect.stringContaining('run_test_plan') })
      const weak = structuredClone(session!.toolReceipts.find((r) => r.id === 'red')!)
      Object.assign(weak.result as object, { status: 'passed', exitCode: 0, output: '' })
      draft.toolReceipts.push(weak)
      expect.soft(developmentState(draft, 10)).toMatchObject({ next: 'implement' })
      draft.objective = 'Add a new test file. Run the saved test command.'
      expect(developmentState(draft, 10)).toMatchObject({ next: 'propose' })
      draft.binding!.verifyRegression = true
      expect
        .soft(developmentState(draft, 10))
        .toMatchObject({ next: 'add_regression', action: expect.stringContaining('original') })
      delete draft.binding!.verifyRegression
      draft.toolReceipts = [...session!.toolReceipts.filter((r) => r.id === 'fix' || r.id === 'green')]
      const finalRun = draft.toolReceipts.at(-1)!.result as Record<string, unknown>
      const unselected = structuredClone(draft)
      const savedOnly = unselected.toolReceipts.at(-1)!.result as Record<string, unknown>
      delete savedOnly.candidateTests
      delete savedOnly.selectionDigest
      expect.soft(developmentState(unselected, 10)).toMatchObject({ next: 'add_regression' })
      expect(developmentState(draft, 10)).toMatchObject({ next: 'propose' })
      finalRun.stableCandidate = false
      expect.soft(developmentState(draft, 10)).toMatchObject({ next: 'verify' })
      expect.soft(developmentState(draft, 10)).not.toHaveProperty('publicRun')
      finalRun.stableCandidate = true

      const runner = new CodingCommandRunner(join(session!.binding!.workspaceRoot, 'commands'))
      const late = structuredClone(session!)
      const launch = late.toolReceipts.find((item) => item.id === 'green')!
      const end = launch.result as Record<string, unknown>
      launch.result = { ...end, status: 'running', exitCode: null, stableCandidate: undefined }
      const changes = late.revisions[0]!.operations
      const stale = () => unverifiedNewTests(late, changes, String(end.startRevision), runner)
      expect.soft(await stale()).toBe(true)
      const read = {
        ...launch,
        id: 'observe',
        name: 'read_command',
        effect: 'read' as const,
        input: { id: end.id },
        result: { receipt: { ...end, stableCandidate: false } },
      }
      late.toolReceipts.push(read)
      expect.soft(await stale()).toBe(true)
      late.toolReceipts.push({ ...read, id: 'reopened', result: { receipt: end } })
      expect.soft(await stale()).toBe(true)
      read.result.receipt.stableCandidate = true
      expect(await stale()).toBe(false)
      Object.assign(read.result.receipt, { selectionDigest: '9'.repeat(64) })
      expect.soft(await stale()).toBe(true)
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

it('only associates a repair with implementation bytes and unmodified control inputs', () => {
  const plan = codingShellPlan(command, profile)
  const base = [entry('cart.mjs'), entry('public.test.mjs'), entry('tests/support.mjs')]
  const added = entry('bad.test.mjs')
  const change = (i: number) => ({ ...base[i]!, hash: 'a'.repeat(64) })
  const inspect = (...files: typeof base) => extendedTestPlan(plan, base, [...files, added])
  const [source, control, helper] = base as [typeof added, typeof added, typeof added]
  expect(inspect(...base)).toMatchObject({
    onlyNewTests: true,
    implementationChanged: false,
    controlsPreserved: true,
  })
  expect(inspect(change(0), control, helper)).toMatchObject({
    implementationChanged: true,
    controlsPreserved: true,
  })
  expect(inspect(...base, entry('docs/example.md'))).toMatchObject({ implementationChanged: false })
  for (const asset of ['src/search.css', 'src/detail.scss', 'src/layout.html', 'src/empty.less']) {
    expect(inspect(change(0), control, helper, entry(asset))).toMatchObject({
      implementationChanged: true,
      controlsPreserved: true,
    })
  }
  for (const asset of [
    'fixtures/search.css',
    'styles.spec.css',
    'tests/help.html',
    'testdata/style.scss',
    'fixture.html',
    'tailwind.config.css',
  ]) {
    expect(inspect(change(0), control, helper, entry(asset))).toMatchObject({
      implementationChanged: true,
      controlsPreserved: false,
    })
  }
  expect(inspect(source, change(1), helper)).toMatchObject({
    implementationChanged: false,
    controlsPreserved: false,
  })
  expect(inspect(change(0), control, change(2))).toMatchObject({
    implementationChanged: true,
    controlsPreserved: false,
  })
  expect(inspect(change(0), control, helper, entry('vitest.config.ts'))).toMatchObject({
    controlsPreserved: false,
  })
})

it('keeps literal path rules common without expanding a grant to append candidate tests', () => {
  const explicit = 'node --test src/example.test.js'
  expect(nodeTestFiles(explicit)).toEqual(testSelection(explicit)?.files)
  for (const path of ['./src/example.test.js', 'test/basic.mjs']) {
    expect(nodeTestFiles('node --test ' + path)).toEqual([path.replace(/^\.\//u, '')])
    expect(testSelection('node --test ' + path)).toBeUndefined()
  }
  for (const path of [
    '../outside.test.js',
    '././nested.test.js',
    'dir/../other.test.js',
    'test.test.js; x',
    '.env.test.js',
  ]) {
    expect(nodeTestFiles('node --test ' + path)).toBeUndefined()
    expect(testSelection('node --test ' + path)).toBeUndefined()
  }
})

it.each([minitestRunner, rubyRunner])(
  'does not auto-select a newly vendored build helper or accept it as regression evidence',
  async (loader) => {
    const testCommand = loader + ' test/original_test.rb'
    const saved = codingShellPlan(testCommand, profile)
    const files = [entry('test/original_test.rb')]
    const helper = entry('vendor/minitest/lib/minitest/test_task.rb')
    const project = entry('test/test_task.rb')
    const session = {
      binding: { includeNewTests: true, context: { project: { testCommand } } },
      toolReceipts: [],
    } as unknown as Parameters<typeof unverifiedNewTests>[0]
    const pending = (after: typeof helper) =>
      unverifiedNewTests(session, [{ kind: 'create', path: after.path, before: null, after }], 'revision', {
        get: async () => undefined,
      })
    expect.soft(await pending(helper)).toBe(false)
    expect(await pending(project)).toBe(true)
    expect(extendedTestPlan(saved, files, [...files, helper])).toBe(saved)
    expect(extendedTestPlan(saved, files, [...files, helper, project])).toMatchObject({
      candidateTests: [project.path],
      controlsPreserved: false,
      onlyNewTests: false,
    })
  },
)
