// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it } from 'vitest'
import type { ModelCallQuote } from '../packages/shared/src/index.ts'
import { openValidationBudget } from './project-memory-validation-budget'

const active: Array<() => void> = []
afterEach(() => { while (active.length) active.pop()!() })
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'df-validation-'))
  active.push(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'ledger.json')
  const use = () => {
    const budget = openValidationBudget({ file, ledgerCapUsd: 0.55, runCapUsd: 0.55, id: 'test', model: 'deepseek-v4-flash', phases: 'seed' })
    active.push(budget.close)
    return budget
  }
  return { use, read: () => JSON.parse(readFileSync(file, 'utf8')).runs }
}
const quote: ModelCallQuote = { id: 'first', projectId: 'demo', providerId: 'deepseek', billingProvider: 'deepseek',
  createdAt: '2026-12-10T00:00:00.000Z', model: 'deepseek-v4-flash', inputTokens: 1048576, maxOutputTokens: 65536, boundBasis: 'deepseek-context-v1' }
it('durably debits the bound before dispatch, blocks concurrent writers and carries unsettled calls forward', async () => {
  const { use, read } = fixture()
  const budget = use()
  expect(() => use()).toThrow()
  expect((await budget.governance.reserve(quote)).accepted).toBe(true)
  expect(read()[0].spentUsd).toBeGreaterThan(0.3)
  expect((await budget.governance.reserve({ ...quote, id: 'next' })).accepted).toBe(false)
  budget.close()
  const resumed = use()
  expect((await resumed.governance.reserve({ ...quote, id: 'retry' })).accepted).toBe(false)
})
it('uses actual complete usage once, credits unsent requests, and conservatively accounts for unknown bills', async () => {
  const { use, read } = fixture()
  const { governance: g } = use()
  await g.reserve(quote)
  const charge = { projectId: quote.projectId, id: quote.id, state: 'completed' as const, usage: { inputTokens: 1_000, outputTokens: 100, cacheStatus: 'complete' as const, cacheReadTokens: 0 } }
  await g.settle(charge)
  await g.settle(charge)
  const first = read()[0].spentUsd
  expect(first).toBeGreaterThan(0)
  expect(first).toBeLessThan(0.001)
  expect(read()[0].calls).toBe(1)
  expect((await g.reserve({ ...quote, id: 'two' })).accepted).toBe(true)
  await g.settle({ ...charge, id: 'two', state: 'not_sent' })
  expect(read()[0].spentUsd).toBe(first)
  expect((await g.reserve({ ...quote, id: 'three' })).accepted).toBe(true)
  await g.settle({ projectId: quote.projectId, id: 'three', state: 'failed' })
  expect(read()[0].spentUsd).toBeGreaterThan(0.3)
})

it('explains a refused pre-dispatch bound without charging, retaining credentials or quote bodies', async () => {
  const { use, read } = fixture()
  const budget = use()
  expect(budget.admission()).toEqual({ refused:0 })
  await budget.governance.reserve(quote)
  const reserved = budget.reservedUsd()
  const refused = await budget.governance.reserve({ ...quote, id:'unrelated', projectId:'redact-this' })
  expect(refused.accepted).toBe(false)
  expect(budget.admission()).toEqual({ refused:1, last:{ committedUsd:reserved, requestedUsd:reserved, limitUsd:0.55 } })
  expect(read()[0]).toMatchObject({ spentUsd:reserved, reservedUsd:reserved, calls:0 })
})
