import { ExecutionJobError, executionChoice, executionRecord } from './execution-job'

/** Whitelist the counters that may enter the immutable event stream. Never copy tool output. */
export function executionCompute(value: unknown) {
  const row = executionRecord(value)
  const count = (value: unknown, max: number) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > max)
      throw new ExecutionJobError('INVALID_INPUT', 'Invalid execution measurement')
    return value
  }
  const containers = count(row.containers, 1024)
  const measured = count(row.measured, containers)
  const acquireMs = row.acquireMs === null ? null : count(row.acquireMs, 86_400_000)
  const elapsedMs = count(row.elapsedMs, 86_400_000)
  if ((!measured && (row.cpuUsec !== null || row.memoryPeakBytes !== null)) || (acquireMs ?? 0) > elapsedMs)
    throw new ExecutionJobError('INVALID_INPUT', 'Inconsistent execution measurement')
  return {
    startMode: executionChoice(row.startMode, ['cold', 'warm', 'local', 'unavailable'] as const, 'start mode'),
    acquireMs, elapsedMs, containers, measured,
    cpuUsec: measured ? count(row.cpuUsec, 1_000_000_000_000) : null,
    memoryPeakBytes: measured ? count(row.memoryPeakBytes, 2 ** 46) : null,
  }
}
export type ExecutionCompute = ReturnType<typeof executionCompute>

export type MemberCompute = {
  userId: string | null
  attempts: number
  incomplete: number
  elapsedMs: number | null
  cpuUsec: number | null
  memoryPeakBytes: number | null
  warmStarts: number
}

export type ProjectCompute = {
  orgId: string
  projectId: string
  scope: 'project' | 'self'
  members: MemberCompute[]
  truncated: boolean
  limit: number
}
