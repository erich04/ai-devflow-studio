import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { settledModelCallCost, verifiedModelCallBound, type ModelCallGovernance, type ModelCallQuote } from '../packages/shared/src/index.ts'

type Run = { id: string; at: string; spentUsd: number; calls: number; model: string; phases: string }
type Ledger = { capUsd: number; runs: Run[] }

/** Single-writer lab ledger. Store upper bounds before dispatch so a crash never frees a live reservation. */
export function openValidationBudget(input: Pick<Run, 'model' | 'id' | 'phases'> & {
  file: string; ledgerCapUsd: number; runCapUsd: number; stage?: () => string
}) {
  const { file, ledgerCapUsd, runCapUsd, id, phases, model } = input
  if (![ledgerCapUsd, runCapUsd].every(x => Number.isFinite(x) && x > 0) || runCapUsd > ledgerCapUsd) throw new Error('Invalid validation cap')
  mkdirSync(dirname(file), { recursive: true })
  const lock = file + '.lock'
  writeFileSync(lock, String(process.pid), { flag: 'wx', mode: 0o600 })
  let closed = false
  function close() {
    if (closed) return
    closed = true
    process.off('exit', close)
    rmSync(lock, { force: true })
  }
  process.once('exit', close)
  try {
    let ledger: Ledger
    try { ledger = JSON.parse(readFileSync(file, 'utf8')) as Ledger }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      ledger = { capUsd: ledgerCapUsd, runs: [] }
    }
    if (ledger.capUsd !== ledgerCapUsd || !Array.isArray(ledger.runs) ||
        ledger.runs.some(run => !Number.isFinite(run.spentUsd) || run.spentUsd < 0)) throw new Error('Invalid validation ledger or cap')
    const priorSpentUsd = ledger.runs.reduce((sum, run) => sum + run.spentUsd, 0)
    const capUsd = Math.min(runCapUsd, ledgerCapUsd - priorSpentUsd)
    if (capUsd <= 0) throw new Error('Authorized budget exhausted')
    const thisRun: Run = { id, at: new Date().toISOString(), model, phases, spentUsd: 0, calls: 0 }
    const outstanding = new Map<string, { bound: number; quote: ModelCallQuote; stage: string }>()
    const stageSpend: Record<string, { usd: number; calls: number }> = {}
    const reservedUsd = () => [...outstanding.values()].reduce((sum, item) => sum + item.bound, 0)
    function save() {
      if (closed) throw new Error('Closed validation ledger')
      const row = { ...thisRun, spentUsd: thisRun.spentUsd + reservedUsd(), reservedUsd: reservedUsd() }
      const data = { capUsd: ledger.capUsd, runs: [...ledger.runs, row] }
      const temporary = file + '.' + process.pid + '.tmp'
      writeFileSync(temporary, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flush: true })
      renameSync(temporary, file)
    }
    save()
    let refused = 0
    let last: { committedUsd: number; requestedUsd: number; limitUsd: number } | undefined
    const admission = () => ({ refused, ...(last && { last: { ...last } }) })
    const governance: ModelCallGovernance = {
      async reserve(quote) {
        const bound = verifiedModelCallBound(quote)?.costUsd
        if (!bound || !Number.isFinite(bound) || bound < 0 || outstanding.has(quote.id)) throw new Error('Unverified validation call')
        const committed = thisRun.spentUsd + reservedUsd()
        const accepted = committed + bound <= capUsd
        if (accepted) {
          outstanding.set(quote.id, { bound, quote, stage: input.stage?.() ?? 'setup' })
          save()
        } else {
          refused++
          last = { committedUsd:committed, requestedUsd:bound, limitUsd:capUsd }
        }
        return { accepted, decision: { blocksRun: !accepted, status: accepted ? 'allowed' : 'unavailable',
          currentSpendUsd: committed, projectedCostUsd: bound, limitUsd: capUsd,
          reason: accepted ? 'within validation budget' : `已用和在途 ${committed.toFixed(4)} USD，请求需预留 ${bound.toFixed(4)} USD，本次上限 ${capUsd.toFixed(4)} USD` } }
      },
      async persist() {},
      async pending() { return [] },
      async settle(settlement) {
        const reserved = outstanding.get(settlement.id)
        if (!reserved || reserved.quote.projectId !== settlement.projectId) return
        const actual = settledModelCallCost(reserved.quote, settlement)
        const cost = actual !== null && Number.isFinite(actual) && actual >= 0 ? actual : reserved.bound
        outstanding.delete(settlement.id)
        thisRun.spentUsd += cost
        thisRun.calls += 1
        const entry = stageSpend[reserved.stage + (reserved.quote.operation ? ':agent' : ':hindsight')] ??= { usd: 0, calls: 0 }
        entry.usd += cost
        entry.calls += 1
        save()
      },
    }
    return { governance, priorSpentUsd, capUsd, thisRun, reservedUsd, stageSpend, admission, close }
  } catch (error) { close(); throw error }
}
