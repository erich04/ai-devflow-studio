// @vitest-environment node
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { codingHarnessFixture, codingToolReply as call } from './native-coding-test-fixture'
import { codingDigest, CodingCandidateWorkspace } from './coding-candidate-workspace'
import { codingDependencyPlan } from './coding-dependency-preparation'
import { CodingCommandRunner } from './coding-command-runner'
import { classifyIndependentPreflight, preflightIndependentChecks } from './native-coding-check-preflight'
import {
  independentCheckRequest,
  independentChecksFromResponse,
  nodePreflightOffer,
  freezeIndependentChecks,
  validateFrozenIndependentChecks,
  type IndependentCheckSource,
} from './native-coding-independent-verification'

const base: IndependentCheckSource = {
  objectiveVersion: 1,
  baselineDigest: 'b'.repeat(64),
  sourceDigest: 'c'.repeat(64),
  criteria: [{ id: 'value', text: 'Export the number 2.', sourceRef: 'requirement' }],
}
const body = "const {value}=await import('./value.mjs');check(value===2)"
const check = { criterionId: 'value', body }
const then = '2026-11-12T14:00:00Z'
function make(program = body, baselineExpectation = 'fail', digest = base.baselineDigest) {
  return freezeIndependentChecks(
    { ...base, baselineDigest: digest, nodeBaseline: true },
    { checks: [{ ...check, body: program, baselineExpectation }] },
    then,
  )
}
it('keeps legacy checks identical and binds the new baseline contract to the frozen plan', () => {
  const old = freezeIndependentChecks(base, { checks: [check] }, then)
  expect(validateFrozenIndependentChecks(old)).toEqual(old)
  const plan = make()
  expect(plan.nodeBaseline).toBe(true)
  expect(validateFrozenIndependentChecks(plan)).toEqual(plan)
  expect(() => freezeIndependentChecks({ ...base, nodeBaseline: true }, { checks: [check] }, then)).toThrow()
  expect(() => make(body, 'ignore')).toThrow()
  expect(() =>
    freezeIndependentChecks(
      { ...base, nodeBaseline: true, adapter: { kind: 'vitest', directory: '.' } },
      { checks: [{ ...check, baselineExpectation: 'pass' }] },
      then,
    ),
  ).toThrow()
  expect(() =>
    validateFrozenIndependentChecks({ ...plan, nodeBaseline: undefined } as unknown as typeof plan),
  ).toThrow()
  expect(() =>
    validateFrozenIndependentChecks({ ...plan, checks: [{ ...check, baselineExpectation: 'pass' }] }),
  ).toThrow()
})
it('distinguishes an evaluated negative assertion from a broken program or a wrong precondition', () => {
  const plan = make()
  const failure = {
    planDigest: plan.digest,
    status: 'failed' as const,
    checkedCriteria: ['value'],
    failedCriteria: ['value'],
  }
  expect(classifyIndependentPreflight(plan, failure, '').status).toBe('valid')
  expect(classifyIndependentPreflight(plan, { ...failure, status: 'passed', failedCriteria: [] }, '').status).toBe(
    'invalid',
  )
  const result = classifyIndependentPreflight(
    plan,
    { ...failure, status: 'invalid', invalidCriteria: ['value'] },
    'PRIVATE',
  )
  expect(result.status).toBe('invalid')
  expect(result.feedback).not.toMatch(/Vitest|PRIVATE/)
  expect(result.feedback).toContain('check(')
  expect(classifyIndependentPreflight(plan, { ...failure, status: 'timed_out' }, '').status).toBe('unavailable')
  expect(
    classifyIndependentPreflight(
      make('check(true)', 'pass'),
      { ...failure, status: 'passed', failedCriteria: [] },
      '',
    ).status,
  ).toBe('valid')
})
const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE
for (const profile of [
  { kind: 'container', image: image ?? '', network: 'none' },
  { kind: 'os_sandbox', network: 'none' },
] as const)
  it.skipIf(profile.kind === 'container' ? !image : process.platform !== 'darwin')(
    'preflights declared Node outcomes against only a disposable offline baseline in ' + profile.kind,
    async () => {
      const root = await mkdtemp(join(tmpdir(), 'studio-node-baseline-'))
      try {
        const directory = join(root, 'delivery')
        await mkdir(directory)
        await writeFile(join(directory, 'value.mjs'), 'export const value = 1')
        await writeFile(join(directory, 'package.json'), '{"name":"sample","private":true,"type":"module"}')
        const git = (args: string[]) => promisify(execFile)('git', args, { cwd: directory })
        await git(['init', '--quiet'])
        await git(['add', '.'])
        await git(['-c', 'user.name=Studio', '-c', 'user.email=isolated@example.invalid', 'commit', '-qm', 'base'])
        const workspace = await CodingCandidateWorkspace.create({
          root: join(root, 'workspace'),
          delivery: directory,
          baseCommitSha: (await git(['rev-parse', 'HEAD'])).stdout.trim(),
          excludedPaths: ['node_modules'],
        })
        await writeFile(join(workspace.candidatePath, 'value.mjs'), 'export const value = 2')
        const runner = new CodingCommandRunner(join(root, 'run'))
        const approvedPlanDigest = (
          await codingDependencyPlan(directory, profile, workspace.identity.base.excludedPaths)
        ).digest
        for (const [index, [code, expectation, expected]] of [
          [body, 'fail', 'valid'],
          [body, 'pass', 'invalid'],
          ['check(true)', 'pass', 'valid'],
          ['await import("./missing.mjs");check(false)', 'fail', 'invalid'],
          [
            "const fs=await import('node:fs/promises');await fs.writeFile('value.mjs','changed');check(false)",
            'fail',
            'invalid',
          ],
          ['const unused=true', 'pass', 'invalid'],
          ['check(unknownPrivate === 1)', 'fail', 'invalid'],
          ["throw Error('private runtime details')", 'fail', 'invalid'],
          ["import {value} from './value.mjs';check(value===2)", 'fail', 'invalid'],
        ].entries()) {
          const plan = make(code!, expectation!, workspace.identity.base.digest)
          const args = {
            approvedPlanDigest,
            profile,
            plan,
            workspace,
            runner,
            operationId: 'check-' + index,
            signal: new AbortController().signal,
          }
          const result = await preflightIndependentChecks(args)
          expect(result.status, 'program ' + index + ' ' + result.feedback).toBe(expected)
          if (code?.includes('missing.mjs')) {
            expect(result.feedback).toContain('MissingImport')
            expect(result.feedback).not.toContain('missing.mjs')
          }
          if (code?.includes('const unused')) expect(result.feedback).toContain('NoAssertion')
          if (code?.includes('unknownPrivate')) {
            expect(result.feedback).toContain('UnknownBinding')
            expect(result.feedback).not.toContain('unknownPrivate')
          }
          if (code?.includes('private runtime details')) {
            expect(result.feedback).toContain('RuntimeError')
            expect(result.feedback).not.toContain('private runtime details')
          }
          if (code?.startsWith('import ')) {
            expect(result.feedback).toContain('SyntaxError')
            expect(result.feedback).not.toContain('value.mjs')
          }
          if (index === 0) {
            expect(
              (await preflightIndependentChecks({ ...args, profile: { kind: 'trusted_local' } })).status,
            ).toBe('unavailable')
            expect((await preflightIndependentChecks({ ...args, plan: make() })).status).toBe('unavailable')
            if (profile.kind === 'os_sandbox') {
              for (const other of [
                { plan, workspace, runner, profile, operationId: args.operationId, signal: args.signal },
                { ...args, approvedPlanDigest: 'a'.repeat(64) },
                { ...args, profile: { ...profile, network: 'enabled' as const } },
                { ...args, profile: { ...profile, network: 'npm_registry' as const } },
              ])
                expect((await preflightIndependentChecks(other)).status).toBe('unavailable')
            }
          }
        }
        expect(await readFile(join(directory, 'value.mjs'), 'utf8')).toContain('= 1')
        expect(await readFile(join(workspace.candidatePath, 'value.mjs'), 'utf8')).toContain('= 2')
        expect((await readdir(workspace.root)).filter((f) => f.startsWith('preflight-'))).toHaveLength(0)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
    60000,
  )

it('reports shape counts to the author without echoing untrusted check text, ids or a failed draft', () => {
  const submit = (checks: unknown[]) =>
    independentChecksFromResponse(
      { ...base, nodeBaseline: true },
      {
        kind: 'tools',
        toolCalls: [{ function: { name: 'submit_independent_checks', arguments: JSON.stringify({ checks }) } }],
      } as unknown as Parameters<typeof independentChecksFromResponse>[1],
      then,
    )
  const row = { ...check, baselineExpectation: 'fail' }
  expect(submit([row]).checks).toEqual([row])
  for (const [checks, expected] of [
    [[row, row], 'Received 2 entries for 1'],
    [[{ ...row, criterionId: 'PRIVATE' }], '0 of 1'],
  ] as const) {
    let problem: unknown
    try {
      submit([...checks])
    } catch (error) {
      problem = error
    }
    expect(problem).toMatchObject({
      message: 'independent_verification_plan_invalid',
      feedback: expect.stringContaining(expected),
    })
    expect(JSON.stringify(problem)).not.toMatch(/PRIVATE|value.mjs/)
  }
})

it.runIf(process.platform === 'darwin').each(['MissingImport', 'RuntimeError'] as const)(
  'repairs a private Node %s on the original before accepting an offline sandbox delivery',
  async (problem) => {
    const source = 'export const twice = n => n\n'
    const replacement = 'export const twice = n => 2*n\n'
    const publicSuite =
      "import {test} from 'node:test';import assert from 'node:assert/strict';import {twice} from './value.mjs';test('zero',()=>assert.equal(twice(0),0))"
    const turns = [
      call('read', 'read_file', { path: 'value.mjs' }),
      call('fix', 'write_file', { path: 'value.mjs', expectedHash: codingDigest(source), content: replacement }),
      call('public', 'run_test_plan', { waitMs: 9500 }),
      call('submit', 'propose_changeset', { summary: 'Fix the multiplier.' }),
    ]
    const privateRequests: string[] = [],
      publicRequests: string[] = []
    const f = await codingHarnessFixture(
      async (request) => {
        publicRequests.push(JSON.stringify(request.messages))
        return turns.shift() ?? call('stop', 'report_blocked', { reason: 'unexpected' })
      },
      'node --test public.test.mjs',
      {},
      async (request) => {
        const message = JSON.parse(request.messages.at(-1)!.content!)
        privateRequests.push(JSON.stringify(request.messages))
        const first = privateRequests.length === 1
        const file = first && problem === 'MissingImport' ? 'private-wrong-path.mjs' : 'value.mjs'
        const assertion = first && problem === 'RuntimeError'
          ? "if(twice(0)!==0) throw Error('zero'); if(twice(37)!==74) throw new Error('PRIVATE-GUARD'); check(true)"
          : 'check(twice(0)===0); check(twice(37)===74)'
        return call('author-' + privateRequests.length, 'submit_independent_checks', {
          checks: message.source.criteria.map(({ id }: { id: string }) => ({
            criterionId: id,
            body: "const {twice}=await import('./" + file + "'); " + assertion,
            ...(message.source.nodeBaseline && { baselineExpectation: 'fail' }),
          })),
        })
      },
      {
        mode: 'agent',
        omitSampleSource: true,
        baselineFiles: { 'value.mjs': source, 'public.test.mjs': publicSuite },
        userInstruction: 'Fix the existing twice function so it always doubles its integer argument.',
      },
    )
    try {
      const offered = (await f.get()).snapshot.independentVerification
      await f.authorize({ profile: 'os_sandbox', network: 'none', includeNewTests: true })
      await f.executor.settled('coding')
      const view = (await f.get()).snapshot
      expect(view.status).toBe('review')
      await f.executor.harness!.command(
        {
          protocolVersion: 2,
          commandId: 'apply',
          codingRunId: 'coding',
          type: 'approve',
          expectedVersion: view.version,
          objectiveVersion: view.objectiveVersion,
          revisionDigest: view.revision!.digest,
          confirmedCriteria: view.acceptance?.map((x) => x.id) ?? [],
        },
        async () => {},
      )
      await f.executor.settled('coding')
      const result = (await f.get()).snapshot
      expect([result.status, result.independentVerification?.lastResult, privateRequests.length]).toEqual([
        'completed',
        'passed',
        2,
      ])
      expect(offered).toHaveProperty('sandboxNodeChecks', true)
      expect(privateRequests[1]).toContain('Invalid Node checks')
      // The continuation starts with the prior brief. The final user message carries this correction.
      const feedback = JSON.parse(JSON.parse(privateRequests[1]!).at(-1).content).correctionRequired
      expect(feedback).toContain(problem)
      expect(feedback).not.toContain('PRIVATE-GUARD')
      if (problem === 'RuntimeError') {
        expect(feedback).toContain('check(!bad)')
        expect(feedback).toContain('check(true)')
      } else expect(feedback).not.toContain('check(!bad)')
      for (const raw of privateRequests) {
        const { functionBody } = JSON.parse(JSON.parse(raw).at(-1).content)
        expect(functionBody).toMatchObject({
          firstLine: "const api = await import('./value.mjs');",
          assertion: 'check(actual === expected);',
        })
        expect(functionBody.format).toContain('Omit function wrappers')
      }
      expect(publicRequests.join(' ')).not.toContain('rootImportExample')
      expect(publicRequests.join(' ')).not.toContain('check(actual === expected);')
      expect(publicRequests.join(' ')).not.toMatch(/private-wrong-path|twice\(37\)|Invalid Node checks|PRIVATE-GUARD|check\(!bad\)/)
      expect(result.independentVerification?.repairRounds).toBe(0)
      expect(await readFile(join(f.delivery, 'value.mjs'), 'utf8')).toBe(replacement)
    } finally {
      await f.executor.shutdown()
      await f.store.close()
      await rm(f.root, { recursive: true, force: true })
    }
  },
  60000,
)

it('keeps container-only consent for older sessions and requires explicit Node test paths for sandbox preflight', () => {
  const command = 'node --test public.test.mjs'
  expect(nodePreflightOffer(4, command)).toEqual({ sandbox: false, container: false })
  expect(nodePreflightOffer(5, command)).toEqual({ sandbox: false, container: true })
  expect(nodePreflightOffer(6, command)).toEqual({ sandbox: true, container: true })
  expect(nodePreflightOffer(7, 'node --test test/search.mjs')).toEqual({ sandbox: true, container: true })
  expect(nodePreflightOffer(7, 'node --test tests/vitest/search.test.ts').sandbox).toBe(true)
  for (const cmd of [
    'node --test',
    'node --test .env.js',
    'node --test *.mjs',
    'node --test a.d.ts',
    'node --test package.json',
    'node --test ../x.js',
    'node --test --watch foo.mjs',
    'node --test ok.mjs | cat',
    'node --test ok.mjs && node main.mjs',
  ])
    expect(nodePreflightOffer(7, cmd).sandbox).toBe(false)
  for (const other of [
    'node --test',
    'node --test tests/basic.mjs',
    'pnpm exec vitest run name.test.ts',
    'node --test ../x.test.js',
    'node --test x.test.js; pwd',
  ])
    expect(nodePreflightOffer(6, other).sandbox).toBe(false)
})

it('uses the saved Node entry point in a project whose test path also contains the name vitest', async () => {
  const command = 'node --test tests/vitest/search.test.ts'
  const f = await codingHarnessFixture(
    async () => {
      throw Error('no model')
    },
    command,
    {},
    undefined,
    {
      omitSampleSource: true,
      baselineFiles: {
        'package.json': JSON.stringify({ private: true, devDependencies: { vitest: '3.2.6' } }),
        'tests/vitest/search.test.ts': "import { search } from '../../src/search.ts'",
        'src/search.ts': 'export const search = () => true',
      },
    },
  )
  try {
    const session = (await f.store.getNativeCodingSession('native-coding'))!
    const binding = session.binding!
    binding.executionGranted = true
    binding.profile = { kind: 'os_sandbox', network: 'none' }
    binding.testPlan = { ...binding.testPlan, profile: binding.profile }
    const workspace = await CodingCandidateWorkspace.create({
      root: join(f.root, 'isolated'),
      delivery: f.delivery,
      baseCommitSha: binding.context.workspace.baseCommitSha!,
      excludedPaths: ['node_modules'],
    })
    const plan = await independentCheckRequest(session, workspace)
    expect(plan.source.adapter).toBeUndefined()
    expect(plan.source.nodeBaseline).toBe(true)
    const criteria: typeof session.acceptance = [{
      id: 'search', text: '优先相关性，同分时按日期排序。', sourceRef: 'approved@v1', objectiveVersion: 1,
      confirmation: 'approved_source', resolution: 'unresolved',
    }]
    const ordering = await independentCheckRequest({ ...session, acceptance: criteria }, workspace)
    expect(ordering.source.criteria).toHaveLength(1)
    expect(ordering.request.messages[0]?.content).toContain('reverse only the secondary order')
    expect(plan.request.messages[0]?.content).not.toContain('reverse only the secondary order')
    expect((await f.get()).snapshot.independentVerification?.sandboxNodeChecks).toBe(true)
  } finally {
    await f.executor.shutdown()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
})
