import { expect, it } from 'vitest'
import { parseTestOutput } from './test-output'
it('reads runner totals without mistaking zero failures or parent suites for failed tests', () => {
  const tap = '# Subtest: suite\n    not ok 1 - child fails\n      error: wrong\nnot ok 1 - suite\n# tests 2\n# pass 1\n# fail 1\n'
  expect(parseTestOutput(tap, 'failed')).toMatchObject({ counts: { total: 2, passed: 1, failed: 1 }, failures: ['child fails'], lineCount: 7 })
  expect(parseTestOutput('# tests 2\n# pass 2\n# fail 0\n', 'passed').failures).toEqual([])
})
it('reads Vitest and Jest and keeps failure excerpts bounded', () => {
  expect(parseTestOutput('Tests  1 failed | 23 passed (24)\n', 'failed').counts).toEqual({ total: 24, passed: 23, failed: 1 })
  expect(parseTestOutput('Tests: 2 failed, 8 passed, 10 total\n', 'failed').counts).toEqual({ total: 10, passed: 8, failed: 2 })
  const result = parseTestOutput('Error: wrong\n' + 'details\n'.repeat(100), 'failed')
  expect(result.keyLines.length).toBeLessThanOrEqual(12)
  expect(result.keyLines.join('\n').length).toBeLessThanOrEqual(2000)
})

it('uses the last complete TAP/Node totals and retains Node failure names and AssertionError context', () => {
  const output = '# tests 2\n# pass 2\n# fail 0\n✖ verifies the resulting tree 20ms\nAssertionError: wrong tree\nexpected: new\nactual: old\nℹ tests 3\nℹ pass 2\nℹ fail 1\n'
  expect(parseTestOutput(output, 'failed')).toMatchObject({ counts: { total: 3, passed: 2, failed: 1 }, failures: ['verifies the resulting tree'] })
  expect(parseTestOutput(output, 'failed').keyLines.join('\n')).toContain('AssertionError: wrong tree')
})

it('deduplicates Node failure details and excludes its summary heading', () => {
  const output = '✖ 消息符合保存的测试要求 (18.728ms)\nℹ tests 1\nℹ pass 0\nℹ fail 1\n✖ failing tests:\ntest at test.js:1:117\n✖ 消息符合保存的测试要求 (18.728ms)\nAssertionError: expected fixed'
  expect(parseTestOutput(output, 'failed').failures).toEqual(['消息符合保存的测试要求'])
})

it('keeps both sides of a Node assertion before repeated run summaries fill the excerpt', () => {
  const header = '✖ preserves the label (18ms)\nℹ tests 1\nℹ suites 0\nℹ pass 0\nℹ fail 1\nℹ skipped 0\n'
  const report = header + '✖ failing tests:\n\ntest at test.js:1:117\n✖ preserves the label (18ms)\n' +
    'AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:\n+ actual - expected\n\n+ "old"\n- "fixed"\n    at test.js:1:1'
  const result = parseTestOutput(report, 'failed')
  expect(result.keyLines.slice(0, 6)).toEqual(expect.arrayContaining(['+ "old"', '- "fixed"']))
  expect(result.keyLines).not.toContain('ℹ skipped 0')
  expect(result.lines.join('\n')).toBe(report)
})
