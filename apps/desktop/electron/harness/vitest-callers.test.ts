// @vitest-environment node
import { it, expect, vi } from 'vitest'
import {
  codingDigest,
  codingManifestChanges,
  type CodingCandidateWorkspace,
  type CodingManifest,
} from '../coding-candidate-workspace'
import type { CodingCommandRunner } from '../coding-command-runner'
import { codingShellPlan } from '../coding-dependency-preparation'
import type { NativeCodingSession } from '../native-coding-session'
import { extendedTestPlan } from './extra-tests'
import { reviewNodeTests } from './node-test-reach'
import { inspectProposal } from './proposal'

const header = "import {it, expect as check} from 'vitest'\n"
const original = 'export function balance(a,b){return a-b}'
const updated = 'export function balance(a,b){return positive(a-b)}\nexport const positive=(a)=>Math.max(a,0)'
const saved = header + "import {balance as value} from './quota'\nit('keeps room',()=>check(value(8,2)).toBe(6))"
const direct = header + "import {positive} from './quota'\nit('empty',()=>check(positive(-6)).toBe(0))"
const regression = header + "import {balance} from './quota'\nit('empty',()=>check(balance(3,9)).toBe(0))"

function setup(
  options: { control?: string; candidate?: string; command?: string; ext?: string; implementation?: string } = {},
) {
  const ext = options.ext ?? 'ts',
    impl = 'src/quota.' + ext,
    test = 'src/more.test.' + ext,
    control = 'src/quota.test.' + ext
  const command = (options.command ?? 'corepack pnpm exec vitest run') + ' ' + control
  const blobs = new Map<string, Buffer>()
  const manifest = (input: Record<string, string>): CodingManifest => {
    const files = Object.entries(input).map(([path, content]) => {
      const bytes = Buffer.from(content),
        hash = codingDigest(bytes)
      blobs.set(hash, bytes)
      return { path, hash, mode: 0o644, size: bytes.length }
    })
    return { files, schemaVersion: 1, excludedPaths: [], digest: codingDigest(JSON.stringify(files)) }
  }
  const start = { [impl]: original, [control]: options.control ?? saved }
  const base = manifest(start)
  const tree = manifest({
    ...start,
    [impl]: options.implementation ?? updated,
    [test]: options.candidate ?? direct,
  })
  const plan = codingShellPlan(command, { kind: 'os_sandbox', network: 'none' })
  const selection = { ...extendedTestPlan(plan, base.files, tree.files), startRevision: tree.digest }
  const receipt = {
    plan: selection,
    status: 'passed' as const,
    exitCode: 0,
    phase: 'command' as const,
    id: 'case:run',
    planDigest: codingDigest(JSON.stringify(selection)),
  }
  const session = {
    id: 'case',
    objective: 'Add a regression test in a new test file.',
    objectiveVersion: 1,
    acceptance: [],
    transcript: [],
    binding: {
      executionGranted: true,
      includeNewTests: true,
      verifyRegression: true,
      testPlan: plan,
      context: { project: { testCommand: command } },
    },
    toolReceipts: [
      {
        id: 'add',
        status: 'completed',
        objectiveVersion: 1,
        effect: 'write',
        name: 'write_file',
        result: { changedPaths: [test] },
      },
      {
        id: 'fix',
        status: 'completed',
        objectiveVersion: 1,
        effect: 'write',
        name: 'write_file',
        result: { changedPaths: [impl] },
      },
      {
        id: 'run',
        status: 'completed',
        objectiveVersion: 1,
        effect: 'command',
        name: 'run_test_plan',
        result: { ...receipt, ...selection, stableCandidate: true },
      },
    ],
  } as unknown as NativeCodingSession
  const read = vi.fn(async ({ hash }: { hash: string }) => blobs.get(hash)!)
  const workspace = {
    identity: { base },
    blob: async (hash: string) => blobs.get(hash)!,
    inspect: async () => tree,
    readManifestEntry: read,
  } as unknown as CodingCandidateWorkspace
  const review = (allow: (file: string) => void = () => {}) =>
    reviewNodeTests(session, receipt, tree, workspace, allow)
  const runner = { get: async () => receipt } as unknown as CodingCommandRunner
  const inspect = () =>
    inspectProposal(
      workspace,
      session,
      codingManifestChanges(base, tree),
      tree.digest,
      runner,
      new AbortController().signal,
    )
  return { session, receipt, control, read, review, inspect }
}
it.each([
  ['corepack pnpm exec vitest run', 'ts', 'toBe'],
  ['pnpm exec vitest run', 'tsx', 'toEqual'],
  ['vitest run', 'jsx', 'toStrictEqual'],
])('points to the saved comparison with %s and %s but sends no expression', async (command, ext, method) => {
  const f = setup({ command, ext, control: saved.replace('.toBe(', '.' + method + '(') + ' // PRIVATE_FIXTURE' })
  const advisory = await f.review()
  expect(advisory?.baselineCalls).toMatchObject({
    symbols: ['positive'],
    publicExamples: [{ test: f.control, line: 3, symbol: 'balance', helper: 'positive' }],
  })
  expect(JSON.stringify(advisory)).not.toMatch(/PRIVATE_FIXTURE|8,2|quota\.(?:tsx|jsx|ts)"/)
  expect(advisory).not.toHaveProperty('newTestGap')
})
it.each([
  'check(6).toEqual(value(8,2))',
  'check(value(8,2)).not.toBe(5)',
  'check(value(8,2)).toBeTruthy()',
  'check(value(8,2)).toBe(...values)',
  'check?.(value(8,2)).toBe(6)',
  'check(value?.(8,2)).toBe(6)',
  'check(value(8,2))?.toBe(6)',
  'check(value(8,2)).toBe?.(6)',
  'check(value(8,2)).toBe(6,7)',
  "check(value(8,2), 'label', 'extra').toBe(6)",
  'check(value(8,2), ...labels).toBe(6)',
  'check(6,value(8,2)).toBe(6)',
  'function f(check){check(value(8,2)).toBe(6)}',
  'function f({value}){check(value(8,2)).toBe(6)}',
  "it.skip('disabled',()=>check(value(8,2)).toBe(6))",
  "vi.mock('./quota'); check(value(8,2)).toBe(6)",
])('keeps only the original warning for unsupported saved comparison %#', async (body) => {
  const { review } = setup({ control: header + "import {balance as value} from './quota'\n" + body })
  const hint = (await review())?.baselineCalls
  expect(hint?.symbols).toEqual(['positive'])
  expect(hint).not.toHaveProperty('publicExamples')
})
it.each([
  saved.replace("from 'vitest'", "from './helper'"),
  saved.replace('expect as', 'type expect as'),
  saved.replace('expect as', 'assert as'),
  saved.replace('expect as check', 'describe'),
  saved.replace('it,', 'it, vi as lib,') + "\nlib.doMock('./quota')",
])('does not promote an unverified or mocked binding %#', async (control) => {
  const hint = (await setup({ control }).review())?.baselineCalls
  expect(hint?.symbols).toEqual(['positive'])
  expect(hint).not.toHaveProperty('publicExamples')
})
it('observes grants, unchanged bytes and selected edits before offering a public call', async () => {
  const f = setup()
  const hint = await f.review((file) => {
    if (file === f.control) throw Error('denied')
  })
  expect(hint?.baselineCalls?.symbols).toEqual(['positive'])
  expect(hint?.baselineCalls).not.toHaveProperty('publicExamples')
  expect(f.read.mock.calls.map((c) => (c[0] as { path?: string }).path)).not.toContain(f.control)
  for (const alter of [
    (x: ReturnType<typeof setup>) => {
      delete x.session.binding!.verifyRegression
    },
    (x: ReturnType<typeof setup>) => {
      x.receipt.plan.selectionDigest = 'stale'
    },
    (x: ReturnType<typeof setup>) => {
      x.receipt.plan.startRevision = 'stale'
    },
    (x: ReturnType<typeof setup>) => {
      x.receipt.exitCode = 1
    },
    (x: ReturnType<typeof setup>) => {
      x.session.toolReceipts[0]!.objectiveVersion = 0
    },
    (x: ReturnType<typeof setup>) => {
      x.receipt.plan.profile = { kind: 'os_sandbox', network: 'npm_registry' }
    },
  ]) {
    const g = setup()
    alter(g)
    expect(await g.review()).toBeUndefined()
    expect(g.read).not.toHaveBeenCalled()
  }
})
it.each(['it.skipIf(true)', 'it.runIf(false)', 'it.skip.each([1])', 'it.each([1]).skip', 'it.todo.each([1])'])(
  'recognizes the disabled suite chain %s in examples and proposals',
  async (method) => {
    const control = saved.replace('it(', method + '(')
    const hint = (await setup({ control }).review())?.baselineCalls
    expect(hint?.symbols).toEqual(['positive'])
    expect(hint?.publicExamples).toBeUndefined()
    await expect(setup({ candidate: regression.replace('it(', method + '(') }).inspect()).rejects.toThrow(
      /ineffective_regression/,
    )
  },
)
it.each([
  "vi.mock('./quota',()=>({positive:()=>0}))",
  "vi['doMock']('./quota')",
  "vi.spyOn(moduleUnderTest,'positive')",
])('keeps a mocked fresh test out of public examples %#', async (statement) => {
  const candidate = direct.replace('import {it,', 'import {vi,it,') + '\n' + statement
  const hint = (await setup({ candidate }).review())?.baselineCalls
  expect(hint?.symbols).toEqual(['positive'])
  expect(hint).not.toHaveProperty('publicExamples')
})
it.each([
  'function inner(check){}',
  'const other=({check})=>check',
  'function other(){const check = 2}',
  'const f = function check(){}',
])('ignores unrelated local names in another function %#', async (extra) => {
  const control = extra + '\n' + saved
  expect((await setup({ control }).review())?.baselineCalls?.publicExamples).toEqual([
    { helper: 'positive', symbol: 'balance', test: 'src/quota.test.ts', line: 4 },
  ])
  await expect(setup({ candidate: regression + '\n' + extra }).inspect()).resolves.toBeUndefined()
})
it('ignores a dynamic failure message even when an unrelated function has an expect parameter', async () => {
  const candidate =
    regression
      .replaceAll('check', 'expect')
      .replace('expect as expect', 'expect')
      .replace('balance(3,9)', '1,String(1)') + '\nfunction other(expect){}'
  await expect(setup({ candidate }).inspect()).rejects.toThrow(/ineffective_regression/)
})
it('never points to a test helper used exclusively under a conditional registration', async () => {
  const f = setup({
    candidate: direct.replace("it('empty'", "it.skipIf(true)('empty'") + "\nit('other',()=>check(1+1).toBe(2))",
  })
  expect((await f.review())?.baselineCalls?.publicExamples).toBeUndefined()
})
it('does not recommend unrelated exports from the same Vitest module', async () => {
  const f = setup({ implementation: original + '\nexport const positive=x=>Math.max(x,0)' })
  const hint = (await f.review())?.baselineCalls
  expect(hint?.symbols).toEqual(['positive'])
  expect(hint).not.toHaveProperty('publicExamples')
})
it('recognizes an explicit alias for the existing function', async () => {
  const f = setup({ implementation: original + '\nexport const positive=balance' })
  expect((await f.review())?.baselineCalls?.publicExamples).toEqual([
    { helper: 'positive', symbol: 'balance', test: f.control, line: 3 },
  ])
})
it('keeps the comparison style scoped to the authorized runner', async () => {
  const node = setup({ command: 'node --test' })
  expect((await node.review())?.baselineCalls).not.toHaveProperty('publicExamples')
  expect(await setup({ candidate: regression }).review()).toBeUndefined()
})
it.each(["'label'", 'label', '`case ${n}`'])('disregards the optional assertion message %#', async (message) => {
  const f = setup({ control: saved.replace('value(8,2)', 'value(8,2),' + message) })
  expect((await f.review())?.baselineCalls?.publicExamples).toEqual([
    { helper: 'positive', symbol: 'balance', test: f.control, line: 3 },
  ])
  const candidate = regression.replace('balance(3,9)', 'balance(3,9),' + message)
  await expect(setup({ candidate }).inspect()).resolves.toBeUndefined()
})
it('keeps dynamic labels out of vacuity checks on an otherwise valid proposal', async () => {
  const candidate = regression + "\nit('dummy',()=>check(1,explain()).toEqual(1))"
  await expect(setup({ candidate }).inspect()).rejects.toThrow(/ineffective_regression/)
})
it('lets an imported expect alias reach the independent checks', async () => {
  await expect(setup({ candidate: regression }).inspect()).resolves.toBeUndefined()
})
it.each([
  regression.replace('balance(3,9)', '1'),
  regression.replace('balance(3,9)', '1, explain()'),
  regression
    .replace('balance(3,9)', '1, label')
    .replaceAll('check', 'expect')
    .replace('expect as expect', 'expect'),
  regression.replace("it('empty'", "it.skip('empty'"),
  regression.replace('expect as', 'type expect as'),
  regression.replace("'vitest'", "'./helper'"),
  regression.replace('()=>check', '(check)=>check'),
  regression.replace('toBe(0)', 'unknown(0)'),
  regression + "\nit('dummy',()=>check(1).toEqual(1))",
])('rejects ineffective or unverifiable alias checks %#', async (candidate) => {
  await expect(setup({ candidate }).inspect()).rejects.toThrow(/ineffective_regression/)
})
it('does not expand the proposal heuristic to unverified plans or other runners', async () => {
  const f = setup({ candidate: regression })
  delete f.session.binding!.verifyRegression
  await expect(f.inspect()).rejects.toThrow(/ineffective_regression/)
  await expect(setup({ command: 'node --test', candidate: regression }).inspect()).rejects.toThrow(
    /ineffective_regression/,
  )
})
