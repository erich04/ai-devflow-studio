import { remainingAllowance } from './study.mjs'

// Historical DevFlow ledgers use the maximum rate even after settlement. Never modify those ledgers.
// Reconcile closed trials separately using the 2026-12-13 Flash tariff. Treat weekday holidays as peak.
// https://api-docs.deepseek.com/zh-cn/quick_start/pricing/
function entireIntervalOffPeak(start, end) {
  const from = Date.parse(start),
    to = Date.parse(end)
  if (!Number.isFinite(from) || !Number.isFinite(to) || from > to || to - from > 30 * 60 * 1000) return false
  for (let t = from; t < to + 60_000; t += 60_000) {
    // China uses UTC+8. For these two day-time intervals the weekday is the same in UTC.
    const now = new Date(Math.min(to, t)),
      hour = now.getUTCHours(),
      day = now.getUTCDay()
    if (day !== 6 && day !== 0 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10))) return false
  }
  return true
}
function reconciled(row, closedAt) {
  if (row.costUsd === null) return true // full reservation remains untouched
  if (row.settlement?.state === 'not_sent' && row.costUsd === 0) return true
  const usage = row.settlement?.usage
  if (
    !row.final ||
    !row.settled ||
    row.quote.model !== 'deepseek-flash' ||
    usage?.usageCompleteness !== 'final' ||
    usage.cacheStatus !== 'complete' ||
    row.settlement.state !== 'completed' ||
    !entireIntervalOffPeak(row.quote.createdAt, closedAt)
  )
    return false
  const { inputTokens: i, cacheReadTokens: h, outputTokens: o } = usage
  if (![i, h, o].every((x) => Number.isSafeInteger(x) && x >= 0) || i < h) return false
  const peak = (h * 0.006 + (i - h) * 0.3 + o * 1.2) / 1_000_000
  return Math.abs(peak - row.costUsd) < 1.1e-9
}

export function estimatedCharge(ledger, rows, closedAt) {
  const usd = rows.reduce((n, r) => n + (r.costUsd ?? 0), 0)
  const full =
    Math.abs(ledger.knownCostCny - usd / 0.15) > 1e-6 ||
    !rows.length ||
    !rows.every((row) => reconciled(row, closedAt))
  const knownCostCny = full ? ledger.knownCostCny : Math.ceil(ledger.knownCostCny * 5e8) / 1e9
  const reservedCny = ledger.reservedCny
  return {
    tier: full ? 'upper_bound' : 'off_peak',
    knownCostCny,
    reservedCny,
    accountedCny: Math.round((knownCostCny + reservedCny) * 1e9) / 1e9,
  }
}

export function affordableTrial(maxCny, settled, balance) {
  if (!Number.isFinite(balance)) return 0
  const safe = Math.floor((balance - 1 - settled.reduce((sum, row) => sum + row.reservedCny, 0)) * 1000) / 1000
  return Math.max(0, Math.min(remainingAllowance(maxCny, settled), safe < 2.622 ? 0 : safe))
}
export async function availableCny(key) {
  const res = await fetch('https://api.deepseek.com/user/balance', {
    headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  })
  if (!res.ok) throw Error('Balance request failed with ' + res.status)
  const data = await res.json()
  if (data.is_available !== true) return 0
  const amount = Number(data.balance_infos?.find((row) => row.currency === 'CNY')?.total_balance)
  if (!Number.isFinite(amount) || amount < 0) throw Error('No verified CNY balance')
  return amount
}
