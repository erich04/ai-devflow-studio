// @vitest-environment node
import { it, expect } from 'vitest'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { regressionObserver } from './regression-observer'
import { compareFour } from './regression-comparison'
import { hasMinitest, installMinitestFixture } from './test-fixtures/minitest'
import { comparisonRunner } from './regression-scope'
import { suiteCommand } from '../../cli/suites'

const trials = [
  {
    language: 'python',
    runner: 'unittest',
    exe: 'python3',
    args: ['-B', '-c', 'import unittest'],
    controls: ['test_control.py'],
    added: ['test_new.py'],
    control: 'import unittest\nclass Safe(unittest.TestCase):\n    def test_ok(self): self.assertTrue(True)\n',
    head: 'import unittest\nclass Value(unittest.TestCase):\n    def test_sensitive_name(self): ',
    good: 'self.assertEqual(1, 1)',
    bad: 'self.assertEqual(1, 2)',
    invalid: [
      'self.skipTest("blocked")',
      'raise ValueError()',
      'pass\n    def setUp(self): self.fail("setup")',
      'pass\n    def tearDown(self): self.fail("cleanup")',
      '\n        with self.subTest(i=2): self.fail()',
    ],
  },
  {
    language: 'minitest',
    runner: 'minitest',
    exe: 'ruby',
    args: ['-rminitest', '-e', 'exit'],
    controls: ['control_test.rb'],
    added: ['new_test.rb'],
    control: 'class Safe < Minitest::Test\n def test_ok; assert true; end\nend\n',
    head: 'class Value < Minitest::Test\n def test_sensitive_name; ',
    good: 'assert_equal 1,1; end\nend',
    bad: 'assert_equal 1,2; end\nend',
    invalid: [
      'skip; end\nend',
      'raise "bad"; end\nend',
      'end\n def setup; flunk; end\nend',
      'assert true; end\n def teardown; flunk; end\nend',
      'end\nend',
    ],
  },
] as const
for (const trial of trials) {
  const available =
    trial.runner === 'minitest'
      ? hasMinitest
      : process.platform !== 'win32' && spawnSync(trial.exe, [...trial.args], { timeout: 5000 }).status === 0
  it.skipIf(!available)(
    'compares real ' + trial.runner + ' assertions without mistaking fixture failures for red tests',
    async () => {
      const { runner, language, head } = trial
      const controls = [...trial.controls],
        added = [...trial.added]
      const marker = randomUUID().replaceAll('-', '')
      const input = { marker, controls, added }
      const command = suiteCommand(language, [...controls, ...added])
      expect(comparisonRunner(command)).toBe(runner)
      expect(comparisonRunner(command + ' --verbose')).toBeUndefined()
      const spec = regressionObserver(runner, command, marker)
      const cwd = await mkdtemp(join(tmpdir(), 'studio-regression-'))
      try {
        if (runner === 'minitest') await installMinitestFixture(cwd)
        await writeFile(join(cwd, spec.module), spec.source)
        await writeFile(join(cwd, trial.controls[0]), trial.control)
        const run = async (body: string) => {
          const report = join(cwd, spec.report)
          await rm(report, { force: true })
          await writeFile(join(cwd, trial.added[0]), head + body + '\n')
          const result = spawnSync('/bin/sh', ['-c', spec.command], { cwd, timeout: 10000, encoding: 'utf8' })
          const text = await readFile(report, 'utf8').catch(() => {
            throw new Error(result.stderr + result.stdout)
          })
          expect(text).not.toContain('sensitive_name')
          return { data: JSON.parse(text), exitCode: result.status }
        }
        expect(
          compareFour(input, [
            await run(trial.bad),
            await run(trial.good),
            await run(trial.good),
            await run(trial.bad),
          ]),
        ).toMatchObject({ controls: 1, newTests: 1, failedBefore: 1 })
        const good = await run(trial.good)
        for (const value of trial.invalid) {
          const wrong = await run(value)
          expect(() => compareFour(input, [wrong, good, good, wrong]), value).toThrow()
          expect(() => compareFour(input, [good, wrong, wrong, good]), value).toThrow()
        }
      } finally {
        await rm(cwd, { recursive: true, force: true })
      }
    },
    30000,
  )
}
it('does not infer Minitest from Ruby files', () => {
  expect(comparisonRunner(suiteCommand('ruby', ['test_value.rb']))).toBeUndefined()
})
