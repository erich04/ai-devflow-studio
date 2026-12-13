import { executionCompute, type MemberCompute, type ProjectCompute } from '@ai-devflow/shared'

export const usageEvents = ['completed','failed','requeued_failure','requeued_expired','failed_timeout']
export const usageLimit = 1000
export type UsageScope = { orgId: string; projectId: string; userId?: string }
export type Attempt = { actor: string | null; compute: unknown }

export function summarizeUsage(scope: UsageScope, rows: Attempt[]): ProjectCompute {
  const members = new Map<string | null, MemberCompute>()
  for (const { actor, compute } of rows.slice(0, usageLimit)) {
    let row = members.get(actor)
    if (!row) {
      row = { userId: actor, attempts: 0, incomplete: 0, cpuUsec: null, elapsedMs: null, memoryPeakBytes: null, warmStarts: 0 }
      members.set(actor, row)
    }
    row.attempts++
    if (!compute) { row.incomplete++; continue }
    const sample = executionCompute(compute)
    row.elapsedMs = (row.elapsedMs ?? 0) + sample.elapsedMs
    if (sample.startMode === 'warm') row.warmStarts++
    if (!sample.measured || sample.measured !== sample.containers) row.incomplete++
    if (sample.cpuUsec !== null) row.cpuUsec = (row.cpuUsec ?? 0) + sample.cpuUsec
    if (sample.memoryPeakBytes !== null) row.memoryPeakBytes = Math.max(row.memoryPeakBytes ?? 0, sample.memoryPeakBytes)
  }
  return { orgId: scope.orgId, projectId: scope.projectId, scope: scope.userId ? 'self' : 'project',
    truncated: rows.length > usageLimit, limit: usageLimit, members: [...members.values()] }
}
