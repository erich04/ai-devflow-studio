// @vitest-environment node
import { it, expect } from 'vitest'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { CodingCandidateWorkspace, codingDigest } from '../coding-candidate-workspace'
import { codingShellPlan } from '../coding-dependency-preparation'
import { isCodingTestInput } from '../coding-test-inputs'
import { validateChildScope } from '../native-coding-delegation'
import { traceImpact } from './impact'
import { CodingCommandRunner } from '../coding-command-runner'
import { extendedTestPlan, testSelection, rubyRunner } from './extra-tests'

it.each([
  {
    source: 'lib/counter.py',
    middle: 'lib/service.py',
    client: 'from .counter import count as next_count\n',
    test: 'test_value.py',
    invoke: 'from lib import service\n',
    hidden: 'hidden.py',
    private: 'import lib.counter',
  },
  {
    source: 'lib/counter.rb',
    middle: 'lib/service.rb',
    client: "require_relative 'counter'\n",
    test: 'spec/value_spec.rb',
    invoke: "require_relative('../lib/service')\n",
    hidden: 'hidden.rb',
    private: "require_relative 'lib/counter'",
  },
])('follows literal local imports to $test without executing source or leaking hidden callers', async (item) => {
  const d = await mkdtemp(join(tmpdir(), 'lang-graph-'))
  const directory = join(d, 'project')
  try {
    const data = {
      [item.source]: 'raise "do not execute"\n',
      [item.middle]: '# call site\n' + item.client,
      [item.test]: item.invoke,
      [item.hidden]: item.private,
      'src.js': 'throw Error()',
    }
    for (const [name, source] of Object.entries(data)) {
      await mkdir(join(directory, name, '..'), { recursive: true })
      await writeFile(join(directory, name), source)
    }
    const w = await CodingCandidateWorkspace.create({
      root: join(d, 'private'),
      delivery: directory,
      baseCommitSha: 'a'.repeat(40),
      excludedPaths: [],
    })
    const trace = (hash: string) =>
      traceImpact(
        w,
        (p) => {
          if (p === item.hidden) throw Error('denied')
        },
        item.source,
        hash,
        new AbortController().signal,
      )
    expect(await trace('e'.repeat(64))).toMatchObject({ error: 'source_changed' })
    expect(await trace(codingDigest(data[item.source]!))).toMatchObject({
      scanned: 3,
      importers: [
        { path: item.middle, line: 2, depth: 1, test: false },
        { path: item.test, line: 1, depth: 2, test: true },
      ],
    })
    expect(isCodingTestInput(item.test)).toBe(true)
    expect(() =>
      validateChildScope({ mode: 'isolated_coding', role: 'test_author', paths: [item.test] }),
    ).not.toThrow()
  } finally {
    await rm(d, { recursive: true, force: true })
  }
})

it('extends explicit Python unittest paths only, preserving the baseline and rejecting arbitrary selectors', () => {
  const command = 'python3 -B -m unittest test_price.py'
  const baseline = { path: 'test_price.py', mode: 0o644 as const, size: 99, hash: 'f'.repeat(64) }
  const original = codingShellPlan(command, { kind: 'os_sandbox', network: 'none' })
  expect(testSelection(command)?.runner).toBe('unittest')
  expect(testSelection('python3 -m unittest discover')).toBeUndefined()
  const generated = { ...baseline, path: 'test_discount.py' }
  const plan = extendedTestPlan(
    original,
    [baseline],
    [baseline, generated, { ...baseline, path: 'unsafe.test.mjs' }],
  )
  expect(plan.candidateTests).toEqual(['test_discount.py'])
  expect(plan.args).toEqual(['-c', command + ' test_discount.py'])
  expect(original.args[1]).toBe(command)
  for (const path of [
    'test_x;bash.py',
    'test_x$.py',
    'test_x\n.py',
    'test_foo.bar.py',
    '-bad/test_x.py',
    '__pycache__/test_x.py',
  ]) {
    expect(() => extendedTestPlan(original, [baseline], [baseline, { ...generated, path }])).toThrow()
  }
})

it.skipIf(process.platform !== 'darwin')(
  'actually executes the appended Ruby regression after the original script',
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'devflow-ruby-'))
    const directory = join(root, 'scripts')
    await mkdir(directory)
    const runner = new CodingCommandRunner(join(root, 'commands'))
    const pub = { path: 'test_value.rb', mode: 0o644 as const, size: 32, hash: 'd'.repeat(64) }
    const added = { ...pub, path: 'new_test.rb' }
    try {
      const original = codingShellPlan(rubyRunner + ' ' + pub.path, { kind: 'os_sandbox', network: 'none' })
      const plan = extendedTestPlan(original, [pub], [pub, added])
      expect(plan.candidateTests).toEqual([added.path])
      await writeFile(join(directory, pub.path), 'raise unless ARGV.empty?\nSTATE = 42\n')
      await writeFile(join(directory, added.path), 'raise if STATE == 42\n')
      await runner.start('base', original, directory)
      expect((await runner.wait('base')).status).toBe('passed')
      await runner.start('red', plan, directory)
      expect((await runner.wait('red')).status).toBe('failed')
      await writeFile(join(directory, added.path), 'raise unless STATE == 42\n')
      const updated = extendedTestPlan(original, [pub], [pub, { ...added, hash: 'c'.repeat(64) }])
      expect(updated.selectionDigest).not.toBe(plan.selectionDigest)
      await runner.start('green', updated, directory)
      expect((await runner.wait('green')).status).toBe('passed')
      for (const path of ['x;exit_test.rb', '../x_spec.rb', '-test/test_x.rb', 'node_modules/test_x.rb'])
        expect(() => extendedTestPlan(original, [pub], [pub, { ...added, path }])).toThrow()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  },
  20000,
)
