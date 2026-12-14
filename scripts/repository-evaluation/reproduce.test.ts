// @vitest-environment node
import { it, expect } from 'vitest'
import { join } from 'node:path'
import { readJson, sha } from './study.mjs'
import { buildControlInputs, closedControl, runLimit } from './reproduce.mjs'

const repo = process.cwd()
const data = join(repo, 'docs/validation/2026-12-13-repository-evaluation')
it('reconstitutes both the parent protocol and the precise offline cache routing from reviewed files', () => {
  const { plan, seedMap } = buildControlInputs(repo)
  const digest = (value: unknown) => sha(JSON.stringify(value, null, 2) + '\n')
  expect(digest(plan)).toBe(readJson(join(data, 'paid/plan.json')).frozenDigest)
  expect(Object.keys(seedMap)).toHaveLength(6)
  expect(digest(seedMap)).toBe(plan.seedMapDigest)
  expect(plan.schedule.length).toBe(123)
})
it('never starts inference implicitly and binds public observations to the right revision and test count', () => {
  for (const x of [undefined, '0', '01', '124', '1e1', '-1', '1.5']) expect(() => runLimit(x)).toThrow()
  expect(runLimit('1')).toBe(1)
  expect(runLimit('123')).toBe(123)
  const expected = readJson(join(data, 'preflight.json')).rows[0]
  const { taskId, baseSha, lockDigest, commandDigest } = expected
  const row = { taskId, baseSha, lockDigest, commandDigest, ...expected.offline.at(-1) }
  expect(closedControl(expected, row)).toBe(true)
  for (const patch of [
    { baseSha: 'a'.repeat(40) },
    { lockDigest: null },
    { taskId: 'repo-02' },
    { green: 1, total: 1 },
    { passed: false },
    { code: 1 },
    { timedOut: true },
    { skipped: 1 },
    { red: 1 },
    { reportDigest: undefined },
  ])
    expect(closedControl(expected, { ...row, ...patch })).toBe(false)
})
