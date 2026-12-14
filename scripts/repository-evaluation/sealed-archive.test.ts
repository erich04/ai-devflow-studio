// @vitest-environment node
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { checkFaultReport } from './fault-adapter.mjs'
import { readJson } from './study.mjs'
import { replayArchive } from './replay.mjs'

const root = process.cwd()
const data = join(root, 'docs/validation/2026-12-13-repository-evaluation')
const read = (name: string) => readJson(join(data, name + '.json'))

it('keeps the frozen local, hosted and diagnostic arms separate', () => {
  const result = replayArchive(root, data, data)
  const plan = read('plan')
  expect(plan.frozenDigest).toBe('6b8faa50ed3cfc16d6003e52c237d327da166e70c19d9bc9793f3a4a93232f21')
  expect(plan.provider).toBe('loopback')
  expect(result).toMatchObject({ observed: 123, missing: [], releaseReady: false })
  expect(read('holdout').rows).toHaveLength(30)
  expect(read('historical').rows).toHaveLength(93)
  expect(read('historical-score')).toMatchObject({ complete: true, taskCount: 31, releaseReady: false })
  const all = [...read('holdout').rows, ...read('historical').rows]
  expect(new Set(all.map((r: { scopeId: string }) => r.scopeId)).size).toBe(123)
  for (const row of all) {
    expect(row.seal.when).toBe('post_grade')
    expect(row.provider).toBe(plan.provider)
    expect(row.model).toBe(plan.model)
    expect(row.trial).toBe(1)
  }
  for (const name of ['old', 'new'] as const) {
    expect(result.holdout[name].progress).toMatchObject({
      observed: 10,
      edited: 0,
      read: 8,
      rejectedAndUnknown: 9,
    })
  }
  expect(read('comparison').historical.complexTasks).toBe(17)
  expect(read('paid/plan').provider ?? 'deepseek').toBe('deepseek')
  expect(read('paid/summary')).toMatchObject({ observed: 3, releaseReady: false })
})

it('binds all interaction attempts to the local model protocol without upgrading release status', () => {
  const plan = read('plan')
  const faults = read('faults')
  expect(faults.protocol).toBe('e72f3bc5ce206b9fdf31997d8cc431e1bbe841f95def7e9d50771c012c15e107')
  expect(faults.rows).toHaveLength(15)
  expect(checkFaultReport(faults, plan.frozenDigest, plan.newSha)).toEqual(faults.scores)
  expect(faults.releaseReady).toBe(false)
})
