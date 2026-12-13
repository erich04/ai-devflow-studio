// @vitest-environment node
import { execFile } from 'node:child_process'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { CodingCandidateWorkspace } from './coding-candidate-workspace'
import { CodingCommandRunner } from './coding-command-runner'
import { classifyIndependentPreflight, preflightIndependentChecks } from './native-coding-check-preflight'
import {
  independentChecksFromResponse,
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
    classifyIndependentPreflight(make('check(true)', 'pass'), { ...failure, status: 'passed', failedCriteria: [] }, '')
      .status,
  ).toBe('valid')
})
const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE
it.skipIf(!image)(
  'preflights declared Node outcomes against only a disposable offline baseline',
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
      ].entries()) {
        const plan = make(code!, expectation!, workspace.identity.base.digest)
        const args = { plan, workspace, runner, operationId: 'check-' + index, signal: new AbortController().signal }
        const result = await preflightIndependentChecks({
          ...args,
          profile: { kind: 'container', image: image!, network: 'none' },
        })
        expect(result.status, 'program ' + index + ' ' + result.feedback).toBe(expected)
        if (index === 0) {
          expect((await preflightIndependentChecks({ ...args, profile: { kind: 'trusted_local' } })).status).toBe(
            'unavailable',
          )
          expect(
            (
              await preflightIndependentChecks({
                ...args,
                plan: make(),
                profile: { kind: 'container', network: 'none', image: image! },
              })
            ).status,
          ).toBe('unavailable')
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
