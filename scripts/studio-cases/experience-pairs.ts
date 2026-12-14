import { schedule } from './experience-controls'
type Row = ReturnType<typeof schedule>[number] & {
  promptDigest: string
  verified: boolean
  behavior: boolean
  delivered: boolean
  distinguishes: boolean
  elapsedMs: number
  wireCalls: number
  reviewed: number
}
export function pairedResults(rows: Row[]) {
  const order = schedule()
  if (rows.length !== order.length) throw Error('Incomplete observation matrix')
  const totals = {
    plain: { delivered: 0, behavior: 0, distinguishes: 0, verified: 0, elapsedMs: 0, wireCalls: 0, reviewed: 0 },
    guided: { delivered: 0, behavior: 0, distinguishes: 0, verified: 0, elapsedMs: 0, wireCalls: 0, reviewed: 0 },
  }
  for (const [i, row] of rows.entries()) {
    const planned = order[i]!
    const flags = ['delivered', 'behavior', 'distinguishes', 'verified'] as const
    const metrics = ['elapsedMs', 'wireCalls', 'reviewed'] as const
    if (
      row.id !== planned.id ||
      row.variant !== planned.variant ||
      row.seed !== planned.seed ||
      flags.some((k) => typeof row[k] !== 'boolean') ||
      metrics.some((k) => !Number.isSafeInteger(row[k]) || row[k] < 0) ||
      row.wireCalls > 32 ||
      row.reviewed > 2 ||
      !/^[a-f0-9]{64}$/u.test(row.promptDigest) ||
      row.verified !== (row.delivered && row.behavior && row.distinguishes) ||
      (!row.delivered && (row.behavior || row.distinguishes))
    )
      throw Error('Invalid paired observation')
    for (const flag of flags) totals[row.variant][flag] += Number(row[flag])
    for (const metric of metrics) totals[row.variant][metric] += row[metric]
  }
  const result = { pairs: rows.length / 2, guidedOnly: 0, plainOnly: 0, both: 0, misses: 0, totals }
  for (let i = 0; i < rows.length; i += 2) {
    const a = rows[i]!,
      b = rows[i + 1]!
    if (a.promptDigest !== b.promptDigest) throw Error('Mismatched task or memory')
    if (a.verified === b.verified) result[a.verified ? 'both' : 'misses']++
    else result[(a.verified ? a : b).variant === 'guided' ? 'guidedOnly' : 'plainOnly']++
  }
  return result
}
