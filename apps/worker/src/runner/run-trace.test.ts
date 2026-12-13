import { expect, it, vi } from 'vitest'
import type { ExecutionJob } from '@ai-devflow/shared'
import { RunTrace } from './run-trace'

it('retains an ingress correlation id across epochs and bounds operation evidence independently of phase totals', async () => {
  const job = { traceId: 'launch-1', leaseEpoch: 2, attemptCount: 2 } as ExecutionJob
  const now = vi.spyOn(Date, 'now').mockReturnValue(1000)
  try {
    const trace = new RunTrace(job, 'poll-id')
    expect(trace.traceId).toBe('launch-1')
    await trace.step('container_acquire', async () => now.mockReturnValue(1010))
    trace.enter('model_io')
    now.mockReturnValue(1200)
    trace.enter('active_execution')
    for (let i = 0; i < 120; i++) await trace.step('read_file', async () => {})
    await expect(
      trace.step('acceptance', async () => {
        throw Error('secret candidate body')
      }),
    ).rejects.toThrow()
    const result = trace.summary('error')
    expect(result.timing.totalMs).toBe(200)
    expect(result.timing.modelIoMs).toBe(190)
    expect(result.operations.length).toBeLessThanOrEqual(64)
    expect(result.operations.length + result.omittedOperations).toBe(123)
    expect(result.operations[0]).toMatchObject({
      operation: 'container_acquire',
      traceId: 'launch-1',
      durationMs: 10,
      leaseEpoch: 2,
    })
    expect(result.operations.at(-1)).toMatchObject({ operation: 'acceptance', status: 'error' })
    expect(new Set(result.operations.map((op) => op.spanId)).size).toBe(result.operations.length)
    expect(JSON.stringify(result)).not.toContain('secret candidate')
    expect(trace.summary('error')).toEqual(result)
  } finally {
    now.mockRestore()
  }
})
