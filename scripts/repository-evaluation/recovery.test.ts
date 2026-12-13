// @vitest-environment node
import { it, expect } from 'vitest'
import { nativeReceipts, opencodeReceipts, v2Receipts } from './recovery.mjs'
import { recovery } from './judge.mjs'

const write = (p: string, extra = {}) => ({
  id: p,
  status: 'completed',
  effect: 'write',
  name: 'apply_patch',
  input: { path: p },
  result: { changedPaths: [p] },
  ...extra,
})
const run = (id: string, status: string) => ({
  id,
  status: 'completed',
  effect: 'command',
  name: 'run_test_plan',
  result: { id: 's:' + id, planDigest: 'test', phase: 'command', status, exitCode: status === 'passed' ? 0 : 1 },
})
const log = (id: string) => ({
  id: 'read',
  name: 'read_command',
  effect: 'read',
  status: 'completed',
  input: { id: 's:' + id },
  result: { receipt: run(id, 'failed').result },
})
it('matches late pages to a launched check exactly once and ignores failed edits, unrelated logs and overlapping launches', () => {
  const fixed = [write('a.ts'), run('one', 'running'), log('one'), log('one'), write('a.ts'), run('two', 'passed')]
  expect(recovery(nativeReceipts(fixed))).toEqual({ red: 1, testFirst: 0, repair: 1 })
  expect(recovery(nativeReceipts([write('a.ts'), log('one'), write('a.ts'), run('two', 'passed')])).red).toBe(0)
  for (const extra of [
    { error: 'mismatch' },
    { result: { denied: true } },
    { status: 'unknown' },
    { result: { changedPaths: [] } },
  ]) {
    expect(recovery(nativeReceipts([...fixed.slice(0, 4), write('a.ts', extra), fixed.at(-1)])).repair).toBe(0)
  }
  expect(
    recovery(
      nativeReceipts([write('a.ts'), run('one', 'running'), write('a.ts'), log('one'), run('two', 'passed')]),
    ).repair,
  ).toBe(0)
})

it('joins only actual V2 changes and host test events with matching ids, digests and exit status', () => {
  const changes = ['initial', 'repair'].map((phase, i) => ({
    phase,
    id: 'c' + i,
    codingRunId: 'run',
    changeSetDigest: 'digest' + i,
    changes: [{ path: 'src/cart.ts' }],
  }))
  const tests = ['failed', 'passed'].map((status, i) => ({
    status,
    id: 'e' + i,
    command: 'node --test',
    exitCode: 1 - i,
  }))
  const events = changes.map((c, i) => ({
    kind: 'test',
    codingRunId: 'run',
    metadata: {
      changeSetId: c.id,
      changeSetDigest: c.changeSetDigest,
      evidenceId: tests[i]!.id,
      status: tests[i]!.status,
    },
  }))
  expect(recovery(v2Receipts(events, changes, tests, 'run')).repair).toBe(1)
  tests[1]!.exitCode = 1
  expect(recovery(v2Receipts(events, changes, tests, 'run')).repair).toBe(0)
  tests[1]!.exitCode = 0
  changes[1]!.changeSetDigest = 'different'
  expect(recovery(v2Receipts(events, changes, tests, 'run')).repair).toBe(0)
})

it('uses only terminal OpenCode tool metadata and literal checks, never model output, redirections or timed overlaps', () => {
  const edit = (start: number) => ({ tool: 'edit', path: 'src/a.ts', start, end: start + 1, status: 'completed' })
  const bash = (start: number, exit: number, command = 'corepack pnpm exec vitest run a.test.ts') => ({
    tool: 'bash',
    command,
    exit,
    start,
    end: start + 1,
    status: 'completed',
  })
  const rows = [edit(1), bash(3, 1), edit(5), bash(7, 0)]
  expect(recovery(opencodeReceipts(rows)).repair).toBe(1)
  for (const replacement of [
    bash(7, 0, 'echo test'),
    bash(7, 0, 'corepack pnpm exec vitest run a.test.ts || true'),
    { ...bash(7, 0), exit: null },
    { ...bash(7, 0), status: 'error' },
    bash(5, 0),
  ]) {
    expect(recovery(opencodeReceipts([...rows.slice(0, 3), replacement])).repair).toBe(0)
  }
})
