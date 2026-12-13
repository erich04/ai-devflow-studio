// @vitest-environment node
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { classify, summarizeSuite, recovery, assessFiles } from './judge.mjs'

const suite = (n, failures = []) => ({
  numTotalTests: n,
  numPassedTests: n - failures.length,
  numFailedTests: failures.length,
  numPendingTests: 0,
  numUnhandledErrors: 0,
  testResults: [
    {
      status: failures.length ? 'failed' : 'passed',
      name: 'apps/new.test.ts',
      assertionResults: Array.from({ length: n }, (_, i) => ({
        fullName: 'case ' + i,
        status: i < failures.length ? 'failed' : 'passed',
        failureMessages: i < failures.length ? [failures[i]] : [],
      })),
    },
  ],
})
test('a suite must actually assert the defect on the base and get fixed on the delivery', () => {
  const probe = (body) => summarizeSuite({ code: 1 }, suite(2, [body]))
  const before = probe('AssertionError: expected 1 to be 2')
  const after = summarizeSuite({ code: 0 }, suite(2))
  const clean = {
    claimedCompleted: true,
    independent: after,
    expected: 2,
    publicCheck: after,
    publicExpected: 2,
    typecheck: { code: 0 },
    files: { production: 2, protected: [], newTests: ['new.test.ts'] },
    before,
    after,
  }
  assert.equal(classify(clean).prReady, true)
  const replacement = suite(2)
  replacement.testResults[0].assertionResults[0].fullName = 'unrelated case'
  assert.equal(classify({ ...clean, after: summarizeSuite({ code: 0 }, replacement) }).effectiveTests, false)
  const moved = suite(2)
  moved.testResults[0].name = 'apps/other.test.ts'
  assert.equal(classify({ ...clean, after: summarizeSuite({ code: 0 }, moved) }).effectiveTests, false)
  for (const invalid of [
    probe('Error: Failed to resolve import'),
    probe('TypeError: foo is not a function'),
    after,
    undefined,
  ]) {
    const result = classify({ ...clean, before: invalid })
    assert.equal(result.effectiveTests, false)
    assert.equal(result.prReady, false)
  }
  for (const invalid of [
    { expected: 3 },
    { claimedCompleted: false },
    { after: before },
    { typecheck: { code: 1 } },
    { files: { production: 2, protected: ['a.test.ts'] } },
  ]) {
    assert.equal(classify({ ...clean, ...invalid }).prReady, false)
  }
  assert.equal(classify({ ...clean, independent: before }).falseSuccess, true)
  assert.equal(classify({ ...clean, independent: { error: 'install' } }).falseSuccess, null)
})
test('weak evidence cannot be reported as a verified pass', () => {
  for (const report of [
    null,
    suite(0),
    { ...suite(4), numUnhandledErrors: 1 },
    { ...suite(4), numPendingTests: 1 },
  ]) {
    assert.equal(summarizeSuite({ code: 0 }, report).passed, false)
  }
  const result = assessFiles(
    [
      'apps/ui/view.ts',
      'packages/common/state.ts',
      'apps/ui/new.test.ts',
      'package.json',
      'vitest.config.ts',
      'docs/guide.md',
    ].map((path) => ({ path, kind: 'added' })),
  )
  assert.equal(result.production, 2)
  assert.equal(result.newTests.length, 1)
  assert.deepEqual(result.protected, ['package.json', 'vitest.config.ts'])
  assert.equal(assessFiles([{ path: 'src/old.test.ts', kind: 'modified' }]).protected.length, 1)
})
test('repaired failing code is distinct from reproducing a bug by writing a test first', () => {
  const test = (status, planDigest = 'test') => ({
    name: 'run_test_plan',
    effect: 'command',
    result: { status, planDigest, phase: 'command' },
  })
  const write = (path) => ({ name: 'write_file', status: 'completed', effect: 'write', input: { path } })
  const failed = test('failed'),
    passed = test('passed')
  assert.equal(recovery([write('a.test.ts'), failed, write('a.ts'), passed]).testFirst, 1)
  assert.equal(recovery([write('a.ts'), failed, write('a.ts'), passed]).repair, 1)
  assert.equal(recovery([failed, passed]).repair, 0)
  assert.equal(recovery([write('a.ts'), failed, write('a.ts'), test('passed', 'another')]).repair, 0)
  assert.equal(recovery([write('a.ts'), failed, write('a.test.ts'), passed]).repair, 0)
  assert.equal(recovery(null), null)
})

test('missing comparable commands cannot be counted as observed repair attempts', () => {
  assert.equal(recovery([]), null)
  assert.equal(recovery([{ name: 'read_file', status: 'completed' }]), null)
  assert.equal(
    recovery([{ name: 'run_command', result: { phase: 'command', status: 'passed', planDigest: 'ls' } }]),
    null,
  )
})
