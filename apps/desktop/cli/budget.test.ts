// @vitest-environment node
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { type ModelCallQuote } from '@ai-devflow/shared'
import { openBudget } from './budget'
const task = {
  rootId: 'root',
  taskId: 'root',
  maxTokens: 5000,
  rootMaxTokens: 5000,
  maxCostUsd: 0,
  rootMaxCostUsd: 0,
}
const local = { provider: 'local' as const, model: 'toy', maxCalls: 2, maxUsd: 0, projectId: 'project' }
function quote(id: string): ModelCallQuote {
  return {
    id,
    model: local.model,
    providerId: local.provider,
    projectId: local.projectId,
    createdAt: new Date().toISOString(),
    inputTokens: 1200,
    maxOutputTokens: 1500,
    billingProvider: 'openai_compatible',
    task,
  }
}
it('retains unresolved calls and enforces shared child token and request limits on restart', async () => {
  const d = await mkdtemp(join(tmpdir(), 'budget-'))
  let b = openBudget(d, local, 'create')
  try {
    expect((await b.reserve(quote('one'))).accepted).toBe(true)
    expect((await b.reserve(quote('one'))).accepted).toBe(false)
    b.close()
    expect(() => openBudget(d, { ...local, maxCalls: 3 })).toThrow()
    b = openBudget(d, local)
    expect((await b.reserve(quote('two'))).accepted).toBe(false)
    const result = {
      projectId: 'project',
      id: 'one',
      state: 'completed' as const,
      usage: { inputTokens: 100, outputTokens: 200 },
    }
    await b.persist(result, { final: true })
    expect(await b.pending('project')).toEqual([result])
    await b.settle(result)
    expect(await b.pending('project')).toEqual([])
    await expect(b.persist({ ...result, state: 'not_sent' }, { final: true })).rejects.toThrow()
    const child = { ...quote('two'), task: { ...task, parentTaskId: 'root', taskId: 'child', maxTokens: 500 } }
    expect((await b.reserve(child)).accepted).toBe(false)
    expect((await b.reserve({ ...child, task: { ...child.task, maxTokens: 3000 } })).accepted).toBe(true)
    expect((await b.reserve({ ...quote('end'), inputTokens: 7, maxOutputTokens: 6 })).accepted).toBe(false)
    expect(b.totals()).toMatchObject({ calls: 2, reserved: 1, inputTokens: 100, outputTokens: 200 })
  } finally {
    b.close()
    await rm(d, { recursive: true, force: true })
  }
})

it('declines unpriced or out-of-budget remote traffic before dispatch', async () => {
  const d = await mkdtemp(join(tmpdir(), 'budget-'))
  const b = openBudget(d, { ...local, provider: 'deepseek', model: 'deepseek-flash', maxUsd: 0.000001 }, 'create')
  try {
    expect((await b.reserve(quote('one'))).accepted).toBe(false)
    expect(
      (
        await b.reserve({
          ...quote('two'),
          inputTokens: 10000,
          task: {
            ...task,
            rootMaxTokens: 90000,
            maxTokens: 90000,
            rootMaxCostUsd: 0.000001,
            maxCostUsd: 0.000001,
          },
          model: 'deepseek-flash',
          providerId: 'deepseek',
          billingProvider: 'deepseek',
          boundBasis: 'deepseek-request-bytes-v1',
        })
      ).accepted,
    ).toBe(false)
    expect(b.totals().calls).toBe(0)
  } finally {
    b.close()
    await rm(d, { recursive: true, force: true })
  }
})

it.each(['failed', 'not_sent', 'completed'] as const)(
  'retains only potentially billed exposure after a %s settlement and restart',
  async (state) => {
    // Price the recorded request using the repository catalog, with no provider.
    // One fits the run cap. Two full reservations must not fit.
    const limits = { ...local, provider: 'deepseek' as const, model: 'deepseek-v4-flash', maxUsd: 0.0078 }
    const request: ModelCallQuote = {
      ...quote('stopped'),
      createdAt: '2026-11-02T12:00:00.000Z',
      inputTokens: 10_000,
      providerId: 'deepseek',
      model: limits.model,
      billingProvider: 'deepseek',
      boundBasis: 'deepseek-request-bytes-v1',
      task: { ...task, rootMaxTokens: 90_000, maxTokens: 90_000, maxCostUsd: 1, rootMaxCostUsd: 1 },
    }
    const folder = await mkdtemp(join(tmpdir(), 'budget-interrupt-'))
    let db = openBudget(folder, limits, 'create')
    try {
      const held = await db.reserve(request)
      expect(held.accepted).toBe(true)
      const cost = held.decision.projectedCostUsd
      expect(cost).toBeGreaterThan(limits.maxUsd / 2)
      // Even a completed response without a cache breakdown remains unpriced.
      const settlement = {
        id: request.id,
        projectId: limits.projectId,
        state,
        ...(state === 'completed' && { usage: { inputTokens: 200, outputTokens: 75 } }),
      }
      await db.persist(settlement, { final: true })
      db.close()
      db = openBudget(folder, limits)
      expect(await db.pending(limits.projectId)).toEqual([settlement])
      const attempt = { id: request.id, status: 'completed' as const }
      const rejected = { ...attempt, unbilledResponse: true as const }
      db.requireCoverage([state === 'not_sent' ? rejected : attempt])
      await db.settle(settlement)
      db.close()
      db = openBudget(folder, limits)
      db.requireCoverage([state === 'not_sent' ? rejected : attempt])
      expect(() => db.requireCoverage([state === 'not_sent' ? attempt : rejected])).toThrow(/ledger/)
      expect(db.totals()).toMatchObject({
        calls: 1,
        reserved: state === 'not_sent' ? 0 : 1,
        accountedUsd: state === 'not_sent' ? 0 : cost,
        estimatedUsd: 0,
        reservedUsd: state === 'not_sent' ? 0 : cost,
      })
      expect((await db.reserve({ ...request, id: 'retry' })).accepted).toBe(state === 'not_sent')
      if (state === 'failed') {
        // A smaller request fits. A returned usage estimate and an unresolved
        // hold must remain individually visible in the same status snapshot.
        const small = { ...request, id: 'small', inputTokens: 8400, maxOutputTokens: 200 }
        expect((await db.reserve(small)).accepted).toBe(true)
        const done = {
          id: small.id,
          projectId: limits.projectId,
          state: 'completed' as const,
          usage: {
            inputTokens: 150,
            outputTokens: 75,
            cacheStatus: 'complete' as const,
            cacheReadTokens: 0,
            cacheMissTokens: 150,
          },
        }
        await db.persist(done, { final: true })
        await db.settle(done)
        db.close()
        db = openBudget(folder, limits, 'read')
        const { estimatedUsd, reservedUsd, accountedUsd } = db.totals()
        expect(estimatedUsd).toBeGreaterThan(0)
        expect(reservedUsd).toBe(cost)
        expect(accountedUsd).toBeCloseTo(estimatedUsd + reservedUsd, 12)
      }
    } finally {
      db.close()
      await rm(folder, { recursive: true, force: true })
    }
  },
)

it.each(['missing', 'empty', 'missing-budget', 'missing-attempts'] as const)(
  'never opens a new allowance when the original ledger is %s',
  async (failure) => {
    const d = await mkdtemp(join(tmpdir(), 'lost-ledger-'))
    const path = join(d, 'calls.sqlite')
    const first = openBudget(d, local, 'create')
    try {
      expect((await first.reserve(quote('spent'))).accepted).toBe(true)
      first.close()
      if (failure === 'missing') await rm(path)
      else if (failure === 'empty') await writeFile(path, '')
      else {
        const damaged = new DatabaseSync(path)
        try {
          damaged.exec(failure === 'missing-budget' ? 'DELETE FROM budget' : 'DROP TABLE attempts')
        } finally {
          damaged.close()
        }
      }
      let opened: ReturnType<typeof openBudget> | undefined
      try {
        expect(() => {
          opened = openBudget(d, local)
        }).toThrow()
      } finally {
        opened?.close()
      }
      if (failure === 'missing') await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
      if (failure === 'empty') expect((await stat(path)).size).toBe(0)
    } finally {
      await rm(d, { recursive: true, force: true })
    }
  },
)

it('matches dispatch identities across workers and retains extra reservations', async () => {
  const d = await mkdtemp(join(tmpdir(), 'receipts-'))
  let b = openBudget(d, local, 'create')
  try {
    expect((await b.reserve(quote('charged'))).accepted).toBe(true)
    b.close()
    b = openBudget(d, local)
    const first = { id: 'charged', status: 'unknown' as const }
    const second = { id: 'child', status: 'completed' as const }
    const transient = { id: 'pending', status: 'started' as const }
    b.requireCoverage([])
    b.requireCoverage([first, { id: 'denied', status: 'not_sent' }])
    expect(() => b.requireCoverage([second])).toThrow(/ledger/)
    expect(() => b.requireCoverage([first, second])).toThrow(/ledger/)
    expect(() => b.requireCoverage([transient])).toThrow(/ledger/)
    const queued = { ...transient, pendingAdmission: true as const }
    b.requireCoverage([queued, first])
    // A real reservation can precede the second session write. It still counts.
    b.requireCoverage([{ ...queued, id: 'charged' }])
    expect(() => b.requireCoverage([{ ...queued, status: 'unknown' }])).toThrow(/ledger/)
    expect(() => b.requireCoverage([{ ...queued, status: 'completed' }])).toThrow(/ledger/)
    expect(b.totals()).toMatchObject({ reserved: 1, calls: 1 })
    b.close()
    b = openBudget(d, local, 'read')
    b.requireCoverage([transient])
    expect(() => b.requireCoverage([second])).toThrow(/ledger/)
  } finally {
    b.close()
    await rm(d, { recursive: true, force: true })
  }
})

it.each([
  "id='alias'",
  "body='{}'",
  "body=json_set(body,'$.costUsd',-1)",
  "body=json_set(body,'$.pendingDispatch',1)",
  "body=json_set(body,'$.usageObservation',json('{}'))",
])('refuses malformed receipts even in a structurally intact ledger (%s)', async (assignment) => {
  const d = await mkdtemp(join(tmpdir(), 'bad-receipt-'))
  let b: ReturnType<typeof openBudget> | undefined
  try {
    b = openBudget(d, local, 'create')
    await b.reserve(quote('spent'))
    b.close()
    b = undefined
    const db = new DatabaseSync(join(d, 'calls.sqlite'))
    try {
      db.exec('UPDATE attempts SET ' + assignment)
    } finally {
      db.close()
    }
    expect(() => {
      b = openBudget(d, local)
    }).toThrow(/ledger/)
  } finally {
    b?.close()
    await rm(d, { recursive: true, force: true })
  }
})

const priced = { ...local, provider: 'deepseek' as const, model: 'deepseek-v4-flash', maxUsd: 1 }
function pricedRequest(id: string): ModelCallQuote {
  return {
    ...quote(id),
    inputTokens: 10000,
    createdAt: '2026-11-02T12:00:00.000Z',
    providerId: priced.provider,
    model: priced.model,
    billingProvider: 'deepseek',
    boundBasis: 'deepseek-request-bytes-v1',
    task: { ...task, rootMaxTokens: 90000, maxTokens: 90000, maxCostUsd: 1, rootMaxCostUsd: 1 },
  }
}

it.each(['failed', 'priced', 'bound'] as const)(
  'rejects inconsistent remote accounting on a restored %s receipt',
  async (kind) => {
    const limits = priced
    const folder = await mkdtemp(join(tmpdir(), 'ledger-remote-'))
    const request = pricedRequest('charge')
    try {
      const ledger = openBudget(folder, limits, 'create')
      try {
        expect((await ledger.reserve(request)).accepted).toBe(true)
        if (kind !== 'bound') {
          const done = {
            id: request.id,
            projectId: request.projectId,
            ...(kind === 'failed'
              ? { state: 'failed' as const }
              : {
                  state: 'completed' as const,
                  usage: {
                    inputTokens: 10,
                    outputTokens: 50,
                    cacheStatus: 'complete' as const,
                    cacheReadTokens: 0,
                    cacheMissTokens: 10,
                  },
                }),
          }
          await ledger.persist(done, { final: true })
          await ledger.settle(done)
        }
        expect(ledger.totals().accountedUsd).toBeGreaterThan(0)
      } finally {
        ledger.close()
      }
      const db = new DatabaseSync(join(folder, 'calls.sqlite'))
      try {
        db.exec(
          kind === 'bound'
            ? "UPDATE attempts SET body=json_set(body,'$.verifiedBound.costUsd',0.000001,'$.projectedCostUsd',0.000001)"
            : "UPDATE attempts SET body=json_set(body,'$.costUsd',0)",
        )
      } finally {
        db.close()
      }
      for (const mode of ['read', 'existing'] as const)
        expect(() => openBudget(folder, limits, mode).close()).toThrow(/ledger/)
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  },
)

it('keeps the admission identity of a call that failed before transport', async () => {
  const home = await mkdtemp(join(tmpdir(), 'unsent-ledger-'))
  let b = openBudget(home, local, 'create')
  const unsent = { id: 'early', status: 'not_sent' as const, usage: { budgetAttemptIds: ['early'] } }
  try {
    b.requireCoverage([{ id: 'blocked', status: 'not_sent' }])
    expect(() => b.requireCoverage([unsent])).toThrow(/ledger/)
    expect((await b.reserve(quote('early'))).accepted).toBe(true)
    b.requireCoverage([unsent])
    const final = { id: 'early', state: 'not_sent' as const, projectId: local.projectId }
    await b.persist(final, { final: true })
    await b.settle(final)
    b.close()
    b = openBudget(home, local, 'read')
    b.requireCoverage([unsent])
    expect(() => b.requireCoverage([{ ...unsent, usage: { budgetAttemptIds: ['unrelated'] } }])).toThrow(/ledger/)
    expect(() => b.requireCoverage([{ ...unsent, id: 'lost', usage: { budgetAttemptIds: ['lost'] } }])).toThrow(
      /ledger/,
    )
    expect(b.totals()).toMatchObject({ calls: 1, reserved: 0 })
  } finally {
    b.close()
    await rm(home, { recursive: true, force: true })
  }
})

it('settles only a corroborated interruption and cannot refund or re-open an admitted dispatch', async () => {
  const home = await mkdtemp(join(tmpdir(), 'pre-transport-'))
  let b = openBudget(home, priced, 'create')
  try {
    expect(b.acknowledgePendingAdmission('denied')).toBe(false)
    expect((await b.reserve(pricedRequest('held'))).accepted).toBe(true)
    b.close()
    b = openBudget(home, priced)
    expect(b.totals()).toMatchObject({ calls: 1, reserved: 1 })
    const held = b.totals().reservedUsd
    expect(held).toBeGreaterThan(0)
    expect(b.acknowledgePendingAdmission('held')).toBe(true)
    expect(b.acknowledgePendingAdmission('held')).toBe(true)
    await expect(b.authorizeDispatch!('held')).rejects.toThrow()
    expect(b.totals()).toMatchObject({ calls: 1, reserved: 0, accountedUsd: 0 })
    expect((await b.reserve(pricedRequest('sent'))).accepted).toBe(true)
    await b.authorizeDispatch!('sent')
    await expect(b.authorizeDispatch!('sent')).rejects.toThrow()
    b.close()
    b = openBudget(home, priced)
    // An old session checkpoint alone cannot zero a later, potentially billed call.
    b.acknowledgePendingAdmission('sent')
    expect(b.totals()).toMatchObject({ calls: 2, reserved: 1, reservedUsd: held, accountedUsd: held })
    expect((await b.reserve(pricedRequest('new'))).accepted).toBe(false)
  } finally {
    b.close()
    await rm(home, { recursive: true, force: true })
  }
})
