// @vitest-environment node
import { test } from 'vitest'
import assert from 'node:assert/strict'
import { freezePairs, remainingAllowance, checkPublic, replaySchedule } from './study.mjs'

const data = Array.from({ length: 12 }, (_, i) => ({
  id: 'repo-' + (i + 1),
  baseSha: i.toString(16).padStart(40, '0'),
  referenceSha: (i + 1).toString(16).padStart(40, '0'),
  publicTestFiles: ['apps/sample/src/a.test.ts'],
  acceptanceTests: ['apps/sample/src/a.test.ts'],
}))
function examples() {
  const results = data.map((task, i) => ({
    taskId: task.id,
    baseSha: task.baseSha,
    referenceSha: task.referenceSha,
    qualified: i !== 2,
    observations: { baseline: { failed: 1, total: 3 }, reference: { passed: 3, total: 3 } },
  }))
  const briefs = data
    .filter((_, i) => i !== 2)
    .slice(0, 10)
    .map((task) => ({ taskId: task.id, prompt: 'Task text' }))
  return { pool: data, results, briefs }
}
test('selection is fixed by qualification order and each engine starts in a rotating position', () => {
  const tasks = freezePairs(examples())
  assert.equal(tasks.length, 10)
  assert.equal(tasks[2].id, 'repo-4')
  const rows = replaySchedule(tasks, [])
  assert.equal(rows.length, 30)
  assert.deepEqual(
    rows
      .filter((_, i) => i % 3 === 0)
      .slice(0, 3)
      .map((row) => row.variant),
    ['old', 'new', 'opencode'],
  )
  assert.equal(new Set(rows.map((row) => row.scopeId)).size, 30)
  const invalid = examples()
  invalid.briefs[0] = { taskId: 'repo-12', prompt: 'alternative' }
  assert.throws(() => freezePairs(invalid))
  const wrong = examples()
  wrong.results[1].referenceSha = data[5].referenceSha
  assert.throws(() => freezePairs(wrong))
})
test('empty, failing and mismatched public evidence never qualify', () => {
  const [task] = freezePairs(examples())
  const good = {
    taskId: task.id,
    baseSha: task.baseSha,
    qualified: true,
    testCommand: task.testCommand,
    tests: { passed: 3, failed: 0, unhandledErrors: 0 },
    receipt: { status: 'passed' },
  }
  checkPublic(task, [good])
  for (const alternative of [
    [],
    [good, good],
    [{ ...good, qualified: false }],
    [{ ...good, baseSha: 'a' }],
    [{ ...good, tests: { passed: 0 } }],
    [{ ...good, tests: { passed: 4, failed: 1 } }],
  ])
    assert.throws(() => checkPublic(task, alternative))
})
test('reservations count, invalid totals stop, sub-cent remainder cannot create new money', () => {
  assert.equal(remainingAllowance(29, [{ accountedCny: 7, reservedCny: 1, knownCostCny: 6 }]), 10)
  assert.equal(remainingAllowance(5, [{ accountedCny: 2.000001, reservedCny: 1, knownCostCny: 1.000001 }]), 2.999)
  assert.equal(remainingAllowance(5, [{ accountedCny: 3, reservedCny: 1, knownCostCny: 2 }]), 0)
  assert.throws(() => remainingAllowance(5, [{ accountedCny: 2, reservedCny: 1, knownCostCny: 2 }]))
  assert.throws(() => remainingAllowance(5, [{ accountedCny: NaN, reservedCny: 0, knownCostCny: 0 }]))
})
