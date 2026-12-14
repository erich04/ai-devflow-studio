import { isDeepStrictEqual } from 'node:util'
import {
  modelTaskBudgetBlock,
  parseModelCallQuote,
  parseModelCallSettlement,
  settledModelCallCost,
  verifiedModelCallBound,
  type ModelCallGovernance,
  type ModelCallAttempt,
  type ModelCallSettlement,
} from '@ai-devflow/shared'
import { privateDatabase } from './library'

type Limits = {
  image?: string
  projectId: string
  provider: 'local' | 'deepseek'
  model: string
  maxCalls: number
  maxUsd: number
}
type Row = ModelCallAttempt & { final?: ModelCallSettlement }
const operator = 'local-operator'

// A single writer owns the run directory. Charges and reservations commit
// independently of the session so a killed worker never regains its allowance.
type LedgerMode = 'create' | 'existing' | 'read'
function checkedLedger(home: string, limits: Limits, mode: LedgerMode) {
  let db: ReturnType<typeof privateDatabase> | undefined
  try {
    db = privateDatabase(home, 'calls.sqlite', mode)
    db.exec('PRAGMA trusted_schema=OFF')
    if (mode === 'create') {
      db.exec(
        'CREATE TABLE budget(id INTEGER PRIMARY KEY, body TEXT NOT NULL) STRICT; CREATE TABLE attempts(id TEXT PRIMARY KEY, body TEXT NOT NULL) STRICT',
      )
      db.prepare('INSERT INTO budget VALUES(1,?)').run(JSON.stringify(limits))
    }
    // An existing run can never mint a fresh allowance, even on a failed
    // command or after a crash partway through creating the ledger.
    const saved = db.prepare('SELECT body FROM budget WHERE id=1').get()
    db.prepare('SELECT id,body FROM attempts LIMIT 0').all()
    if (!saved || !isDeepStrictEqual(JSON.parse(String(saved.body)), limits)) throw new Error('Run limits changed')
    return db
  } catch (error) {
    db?.close()
    if (mode === 'create') throw error
    throw new Error(
      'Existing call ledger missing, damaged or inconsistent. Restore the original run before continuing.',
    )
  }
}

export function openBudget(home: string, limits: Limits, mode: LedgerMode = 'existing') {
  const db = checkedLedger(home, limits, mode)
  const all = () =>
    db
      .prepare('SELECT body FROM attempts ORDER BY rowid')
      .all()
      .map((r) => JSON.parse(String(r.body)) as Row)
  const update = (row: Row) => db.prepare('UPDATE attempts SET body=? WHERE id=?').run(JSON.stringify(row), row.id)
  function record(value: ModelCallSettlement) {
    const result = parseModelCallSettlement(value)
    const row = all().find((item) => item.id === result.id && item.projectId === result.projectId)
    if (!row || (row.final && !isDeepStrictEqual(result, row.final))) throw new Error('Missing or immutable call')
    return { row, result }
  }
  function totals(rows = all()) {
    let reserved = 0,
      estimatedUsd = 0,
      reservedUsd = 0,
      inputTokens = 0,
      outputTokens = 0
    for (const row of rows) {
      if (row.state === 'reserved' || row.costUsd === null) reserved++
      if (row.costUsd === null) {
        if (!row.verifiedBound) throw new Error('Missing request reservation')
        reservedUsd += row.verifiedBound.costUsd
      } else estimatedUsd += row.costUsd
      inputTokens += row.usage?.inputTokens ?? 0
      outputTokens += row.usage?.outputTokens ?? 0
    }
    return {
      calls: rows.length,
      reserved,
      estimatedUsd,
      reservedUsd,
      accountedUsd: estimatedUsd + reservedUsd,
      inputTokens,
      outputTokens,
    }
  }
  const local = limits.provider === 'local'
  const ledger: ModelCallGovernance = {
    async reserve(value, signal) {
      signal?.throwIfAborted()
      const quote = parseModelCallQuote(value),
        rows = all()
      const bound = verifiedModelCallBound(quote)
      const cost = local ? 0 : bound?.costUsd
      const spent = totals(rows).accountedUsd
      const accepted =
        quote.projectId === limits.projectId &&
        quote.providerId === limits.provider &&
        quote.model === limits.model &&
        quote.billingProvider === (local ? 'openai_compatible' : 'deepseek') &&
        !!quote.maxOutputTokens &&
        cost !== undefined &&
        rows.length < limits.maxCalls &&
        !rows.some((row) => row.id === quote.id) &&
        spent + cost <= limits.maxUsd &&
        !modelTaskBudgetBlock(quote, rows, operator, cost)
      if (accepted) {
        const row: Row = {
          ...quote,
          state: 'reserved',
          userId: operator,
          projectedCostUsd: cost,
          costUsd: local ? 0 : null,
          ...(bound && { verifiedBound: bound }),
        }
        db.prepare('INSERT INTO attempts VALUES(?,?)').run(row.id, JSON.stringify(row))
      }
      return {
        accepted,
        decision: {
          status: accepted ? 'allowed' : 'unavailable',
          blocksRun: !accepted,
          currentSpendUsd: spent,
          projectedCostUsd: cost ?? 0,
          limitUsd: limits.maxUsd,
          reason: accepted
            ? 'CLI run allowance'
            : 'CLI request, task or price limit. Unsettled calls remain reserved.',
        },
      }
    },
    async persist(value, metadata) {
      const { result, row } = record(value)
      if (row.final) return
      if (metadata?.final) row.final = result
      else if (result.usage) row.usageObservation = result.usage
      update(row)
    },
    async settle(value) {
      const { row, result } = record(value)
      if (!row.final) throw new Error('No final call record')
      row.state = result.state
      if (result.usage) row.usage = result.usage
      row.costUsd = local || result.state === 'not_sent' ? 0 : settledModelCallCost(row, result)
      update(row)
    },
    async pending(projectId) {
      return all().flatMap((row) =>
        row.projectId === projectId && row.state === 'reserved' && row.final ? [row.final] : [],
      )
    },
  }
  return { ...ledger, totals: () => totals(), close: () => db.close() }
}
