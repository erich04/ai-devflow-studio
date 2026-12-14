// @vitest-environment node
import { it, expect } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { CodingCommandRunner } from '../coding-command-runner'
import { classifyIndependentPreflight } from '../native-coding-check-preflight'
import {
  freezeIndependentChecks,
  validateFrozenIndependentChecks,
  runIndependentChecks,
} from '../native-coding-independent-verification'

const source = {
  objectiveVersion: 1,
  baselineDigest: 'a'.repeat(64),
  sourceDigest: 'b'.repeat(64),
  criteria: [{ id: 'contract', text: 'Double 2 to 4', sourceRef: 'goal' }],
}
const now = '2026-12-13T10:00:00Z'
const check = (language: 'python' | 'ruby', body: string, baselineExpectation: 'pass' | 'fail' = 'fail') =>
  freezeIndependentChecks(
    { ...source, privateLanguage: language },
    { checks: [{ criterionId: 'contract', baselineExpectation, body }] },
    now,
  )
it('binds one interpreter and its baseline expectation into the frozen plan', () => {
  const m = check('python', 'check(True)')
  expect(validateFrozenIndependentChecks(m).privateLanguage).toBe('python')
  expect(() => validateFrozenIndependentChecks({ ...m, privateLanguage: 'ruby' })).toThrow(/digest/)
  expect(() =>
    freezeIndependentChecks(
      { ...source, privateLanguage: 'python' },
      { checks: [{ criterionId: 'contract', body: 'check(True)' }] },
      now,
    ),
  ).toThrow()
  expect(() =>
    freezeIndependentChecks(
      { ...source, privateLanguage: 'python', nodeBaseline: true },
      { checks: m.checks },
      now,
    ),
  ).toThrow()
  expect(() =>
    freezeIndependentChecks(
      { ...source, privateLanguage: 'ruby', adapter: { kind: 'vitest', directory: 'tests' } },
      { checks: m.checks },
      now,
    ),
  ).toThrow()
  expect(() =>
    freezeIndependentChecks({ ...source, privateLanguage: 'shell' as 'python' }, { checks: m.checks }, now),
  ).toThrow()
})
it.skipIf(process.platform !== 'darwin').each([
  {
    lang: 'python',
    file: 'value.py',
    src: 'def twice(n):\n    return n + 1\n',
    fixed: 'def twice(n):\n    return n + n\n',
    body: 'from value import twice\ncheck(twice(2)==4)\ncheck(twice(0)==0)',
    invalid: 'check(True)\nraise RuntimeError("PRIVATE")',
    empty: 'value=4',
  },
  {
    lang: 'ruby',
    file: 'value.rb',
    src: 'def twice(n)\n  n + 1\nend\n',
    fixed: 'def twice(n)\n  n + n\nend\n',
    body: "require_relative 'value'\ncheck(twice(2)==4)\ncheck(twice(0)==0)",
    invalid: 'check(true)\nraise "PRIVATE"',
    empty: 'value = 4',
  },
] as const)(
  'runs $lang directly without confusing crashes or empty checks with a reproduced fault',
  async (test) => {
    const root = await mkdtemp(join(tmpdir(), 'devflow-language-'))
    const directory = join(root, 'verification')
    const runner = new CodingCommandRunner(join(root, 'commands'))
    try {
      await mkdir(directory)
      const plan = check(test.lang, test.body)
      const execute = (operationId: string, body = plan) =>
        runIndependentChecks({
          plan: body,
          directory,
          runner,
          operationId,
          profile: { kind: 'os_sandbox', network: 'none' },
          signal: new AbortController().signal,
        })
      await writeFile(join(directory, test.file), test.src)
      const failed = await execute('before')
      expect(failed).toMatchObject({ status: 'failed', failedCriteria: ['contract'] })
      expect(classifyIndependentPreflight(plan, failed, '').status).toBe('valid')
      expect(classifyIndependentPreflight(check(test.lang, test.body, 'pass'), failed, '').status).toBe('invalid')
      for (const [label, program] of [
        ['invalid', test.invalid],
        ['empty', test.empty],
      ] as const) {
        const failure = await execute(label, check(test.lang, program))
        expect(failure.status).toBe('invalid')
        expect(JSON.stringify(failure)).not.toContain('PRIVATE')
      }
      await writeFile(join(directory, test.file), test.fixed)
      expect((await execute('after')).status).toBe('passed')
      expect(await readdir(directory)).toEqual([test.file])
      await expect(
        runIndependentChecks({
          plan,
          directory,
          runner,
          operationId: 'unrestricted',
          profile: { kind: 'trusted_local' },
          signal: new AbortController().signal,
        }),
      ).rejects.toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  40000,
)
