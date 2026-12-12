// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { requestInputTokenBound, verifiedModelCallBound, type ModelCallAttempt, type ModelCallQuote, type ModelTaskBudget, type TeamSession } from '../packages/shared/src/index'
import { createPostgresPoolClient } from '../apps/api/src/db/postgres-client'
import { readTeamMigrationCatalog, runTeamMigrations } from '../apps/api/src/db/migrate'
import { seedDemoTeamData } from '../apps/api/src/db/seed-demo'
import { createPostgresTeamRepository } from '../apps/api/src/repositories/postgres-team-repository'
import type { TeamDbPoolClient } from '../apps/api/src/db/client'

const databaseUrl = process.env['DEVFLOW_BUDGET_TEST_DATABASE_URL']
const schema = `budget_${randomUUID().replaceAll('-', '')}`
const config = (connectionString: string) => ({ connectionString, applicationName: 'devflow-budget-integration', statementTimeoutMs: 15_000 })
const actor: TeamSession = { source: 'demo', organizationId: 'org-demo', userId: 'u-ling', role: 'lead', projectMemberships: [{ projectId: 'p-payments', userId: 'u-ling', role: 'lead' }] }

describe.skipIf(!databaseUrl)('per-call budget and continuation with real Postgres', () => {
  let admin: TeamDbPoolClient
  let db: TeamDbPoolClient
  let scopedUrl: string
  beforeEach(async () => {
    admin = createPostgresPoolClient(config(databaseUrl!))
    await admin.query(`CREATE SCHEMA ${schema}`)
    const url = new URL(databaseUrl!)
    url.searchParams.set('options', `-c search_path=${schema}`)
    scopedUrl = url.toString()
    db = createPostgresPoolClient(config(scopedUrl))
    await runTeamMigrations(db, await readTeamMigrationCatalog())
    await seedDemoTeamData(db)
  }, 60_000)
  afterEach(async () => {
    await db?.close()
    if (admin) {
      await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`)
      await admin.close()
    }
  })

  it('serializes reservations and confirmation, survives restart, and settles late usage without fabricating history', async () => {
    let repo = createPostgresTeamRepository(db)
    const now = new Date().toISOString()
    const quote = (id: string): ModelCallQuote => ({ id, projectId: 'p-payments', providerId: 'deepseek', billingProvider: 'deepseek', model: 'deepseek-flash', inputTokens: 1000, maxOutputTokens: 65536, boundBasis: 'deepseek-context-v1', createdAt: now, operation: { id: 'budget-integration-operation', version: 'a'.repeat(64), purpose: 'conversation' } })
    const policy = (enabled: boolean, limit: number) => repo.saveRuntimeBudgetPolicy({ projectId: 'p-payments', enabled, monthlyLimitUsd: limit, warningThresholdUsd: 0, currency: 'USD', updatedAt: now }, actor)
    const overview = await repo.getTeamOverview(actor)
    const spend = (overview.budgetProjectCost ?? overview.projectCost).find(row => row.key === 'p-payments')?.costUsd ?? 0
    const bound = verifiedModelCallBound(quote('bound'))!
    await policy(true, spend + bound.costUsd * 1.5)
    const reservations = await Promise.all(['bounded-a', 'bounded-b'].map(id => repo.reserveModelCall(quote(id), actor)))
    expect(reservations.filter(row => row.accepted)).toHaveLength(1)

    await policy(false, 100)
    const { boundBasis: ignored, ...legacy } = quote('legacy-unknown')
    expect(ignored).toBe('deepseek-context-v1')
    expect((await repo.reserveModelCall(legacy, actor)).accepted).toBe(true)
    await repo.settleModelCall({ id: legacy.id, projectId: legacy.projectId, state: 'failed' }, actor)
    await policy(true, 100)
    const next = quote('after-confirmation')
    expect((await repo.reserveModelCall(next, actor)).accepted).toBe(false)
    const [card, sameCard] = await Promise.all([repo.prepareModelBudgetContinuation(next, actor), repo.prepareModelBudgetContinuation(next, actor)])
    expect(card).toEqual(sameCard)
    expect(card.records.some(row => row.sourceId === legacy.id)).toBe(true)
    expect((await repo.reserveModelCall({ ...next, continuationId: card.id }, actor)).accepted).toBe(false)
    const command = { id: card.id, projectId: card.projectId, expectedVersion: card.version }
    const confirmations = await Promise.all([repo.confirmModelBudgetContinuation(command, actor), repo.confirmModelBudgetContinuation(command, actor)])
    expect(confirmations[0]).toEqual(confirmations[1])

    await db.close()
    db = createPostgresPoolClient(config(scopedUrl))
    repo = createPostgresTeamRepository(db)
    expect(await repo.confirmModelBudgetContinuation(command, actor)).toEqual(confirmations[0])
    expect((await repo.reserveModelCall({ ...quote('wrong-operation'), continuationId: card.id, operation: { ...next.operation!, version: 'b'.repeat(64) } }, actor)).accepted).toBe(false)
    // The first bounded reservation still occupies one organization slot.
    // Finishing a wave frees concurrency, never the continuation's call count.
    const { maxConcurrentRuns } = await repo.security.getQuota(actor.organizationId)
    const reserve = (id: string) => repo.reserveModelCall({ ...quote(id), continuationId: card.id }, actor)
    const first = await Promise.all(Array.from({ length: card.maxCalls + 4 }, (_, i) => reserve('first-' + i)))
    const accepted = first.flatMap((row, i) => row.accepted ? ['first-' + i] : [])
    expect(accepted).toHaveLength(Math.min(card.maxCalls, maxConcurrentRuns - 1))
    if (accepted.length < card.maxCalls)
      expect(first.filter(row => !row.accepted).every(row => row.orgQuota?.reason === 'concurrency')).toBe(true)
    await Promise.all(accepted.map(id => repo.settleModelCall({ id, projectId: next.projectId, state: 'not_sent' }, actor)))
    const second = await Promise.all(Array.from({ length: card.maxCalls - accepted.length + 4 }, (_, i) => reserve('second-' + i)))
    expect(accepted.length + second.filter(row => row.accepted).length).toBe(card.maxCalls)
    expect((await reserve('over-card-cap')).accepted).toBe(false)
    const unknown = (await repo.getTeamOverview(actor)).modelCostRecovery!.find(row => row.projectId === legacy.projectId)!.records.find(row => row.sourceId === legacy.id)!
    expect(unknown.costUsd).toBeNull()
    expect(unknown.usageKnown).toBe(false)
    expect(unknown.events).toEqual([])

    await repo.settleModelCall({ id: legacy.id, projectId: legacy.projectId, state: 'failed', usage: { inputTokens: 300, outputTokens: 100, cacheReadTokens: 0, cacheMissTokens: 300, cacheStatus: 'complete' } }, actor)
    const recovered = (await repo.getTeamOverview(actor)).modelCostRecovery!.find(row => row.projectId === legacy.projectId)!.records.find(row => row.sourceId === legacy.id)!
    expect(recovered.usageKnown).toBe(true)
    expect(recovered.costUsd).toBeGreaterThan(0)
    expect(recovered.events.some(event => event.kind === 'settlement_confirmation')).toBe(true)
    const rows = await db.query<{ json: { costUsd: number | null } }>('SELECT json FROM model_call_attempts WHERE id=$1', [legacy.id])
    expect(rows[0]!.json.costUsd).toBeNull()
    await expect(repo.confirmModelBudgetContinuation(command, actor)).rejects.toThrow(/费用记录已变化/)
  }, 120_000)

  it('atomically shares a root task cap across concurrent child reservations and durable restart', async () => {
    let repo = createPostgresTeamRepository(db)
    const now = new Date().toISOString()
    await repo.saveRuntimeBudgetPolicy({ projectId: 'p-payments', enabled: false, monthlyLimitUsd: 100, warningThresholdUsd: 0, currency: 'USD', updatedAt: now }, actor)
    const rootTask = { rootId: 'native-root', taskId: 'native-root', rootMaxTokens: 300, maxTokens: 300, rootMaxCostUsd: 10, maxCostUsd: 10 }
    const quote = (id: string, task = rootTask): ModelCallQuote => ({ id, projectId: 'p-payments', providerId: 'deepseek', billingProvider: 'deepseek', model: 'deepseek-flash', inputTokens: 100, maxOutputTokens: 100, createdAt: now, task, operation: { id, version: 'c'.repeat(64), purpose: 'coding' } })
    expect((await repo.reserveModelCall(quote('root-step'), actor)).accepted).toBe(true)
    await repo.settleModelCall({ id: 'root-step', projectId: 'p-payments', state: 'completed', usage: { inputTokens: 20, outputTokens: 10, cacheReadTokens: 0, cacheMissTokens: 20, cacheStatus: 'complete', usageCompleteness: 'final' } }, actor)
    const children = ['child-a', 'child-b'].map(id => quote(id, { ...rootTask, taskId: id, parentTaskId: rootTask.rootId, maxTokens: 200 } as typeof rootTask))
    const results = await Promise.all(children.map(child => repo.reserveModelCall(child, actor)))
    expect(results.filter(result => result.accepted)).toHaveLength(1)
    await db.close(); db = createPostgresPoolClient(config(scopedUrl)); repo = createPostgresTeamRepository(db)
    expect((await repo.reserveModelCall(quote('another-root-step'), actor)).accepted).toBe(false)
    const admitted = children[results.findIndex(result => result.accepted)]!
    await repo.settleModelCall({ id: admitted.id, projectId: 'p-payments', state: 'not_sent' }, actor)
    expect((await repo.reserveModelCall(quote('released-capacity'), actor)).accepted).toBe(true)
  }, 120_000)
  it('sizes Native v3 reservations from the measured request and leaves cache hits out of the shared root token cap', async () => {
    let repo = createPostgresTeamRepository(db)
    const now = new Date().toISOString()
    await repo.saveRuntimeBudgetPolicy({ projectId: 'p-payments', enabled: false, monthlyLimitUsd: 100, warningThresholdUsd: 0, currency: 'USD', updatedAt: now }, actor)
    // USD 0.38168931 is what r8 task 10 had left; the full-context bound does not fit it, the measured one does.
    const rootTask: ModelTaskBudget = { rootId: 'measured-root', taskId: 'measured-root', rootMaxTokens: 140_000, maxTokens: 140_000, rootMaxCostUsd: 0.38168931, maxCostUsd: 0.38168931 }
    const quote = (id: string, task = rootTask): ModelCallQuote => ({ id, projectId: 'p-payments', providerId: 'deepseek', billingProvider: 'deepseek', model: 'deepseek-flash',
      boundBasis: 'deepseek-request-bytes-v1', inputTokens: requestInputTokenBound('x'.repeat(60_000)), maxOutputTokens: 65536, createdAt: now, task, operation: { id, version: 'd'.repeat(64), purpose: 'coding' } })
    expect((await repo.reserveModelCall({ ...quote('full-context-step'), boundBasis: 'deepseek-context-v1', inputTokens: 1048576 }, actor)).accepted).toBe(false)
    // Each 60,000-byte step reserves 68,192 input and 65,536 output tokens.
    expect((await repo.reserveModelCall(quote('measured-step'), actor)).accepted).toBe(true)
    await repo.settleModelCall({ id: 'measured-step', projectId: 'p-payments', state: 'completed', usage: { inputTokens: 16_000, cacheReadTokens: 15_500, cacheMissTokens: 500, outputTokens: 400, cacheStatus: 'complete', usageCompleteness: 'final' } }, actor)
    // 900 counted tokens leave room for one child reservation; counting the 15,500 hits would leave none.
    const children = ['measured-child-a', 'measured-child-b'].map(id => quote(id, { ...rootTask, taskId: id, parentTaskId: rootTask.rootId }))
    const results = await Promise.all(children.map(child => repo.reserveModelCall(child, actor)))
    expect(results.filter(result => result.accepted)).toHaveLength(1)
    await db.close(); db = createPostgresPoolClient(config(scopedUrl)); repo = createPostgresTeamRepository(db)
    const admitted = children[results.findIndex(result => result.accepted)]!
    const [row] = await db.query<{ json: ModelCallAttempt }>('SELECT json FROM model_call_attempts WHERE id=$1', [admitted.id])
    expect(row!.json.verifiedBound).toMatchObject({ basis: 'deepseek-request-bytes-v1', inputTokenBound: 68_192, maxOutputTokens: 65536 })
    expect((await repo.reserveModelCall(quote('measured-step-2'), actor)).accepted).toBe(false)
    await repo.settleModelCall({ id: admitted.id, projectId: 'p-payments', state: 'not_sent' }, actor)
    expect((await repo.reserveModelCall(quote('measured-step-3'), actor)).accepted).toBe(true)
  }, 120_000)
})
