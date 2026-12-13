import { expect, it, vi } from 'vitest'
import { executionOperations, maxTraceOperations, type ExecutionJob } from '@ai-devflow/shared'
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

it('preserves a late recall and acceptance failure among repeated tool reads', async () => {
  const trace = new RunTrace({ leaseEpoch: 3, attemptCount: 2 } as ExecutionJob)
  const step = (name: (typeof executionOperations)[number]) => trace.step(name, async () => {})
  await step('container_acquire')
  for (let i = 0; i < 9; i++) await step('run_command')
  await step('prepare_delivery')
  await step('recall')
  await trace.step('acceptance', async () => false, Boolean)
  for (let i = 0; i < 160; i++) await step('read_file')
  await step('verify_container')
  await step('acceptance')
  await step('container_release')
  const { operations, omittedOperations } = trace.summary()
  expect(operations.map((o) => o.operation)).toContain('recall')
  expect(operations.filter((o) => o.operation === 'acceptance').map((o) => o.status)).toEqual(['error', 'ok'])
  expect(operations.at(-1)?.operation).toBe('container_release')
  expect(operations.length).toBe(maxTraceOperations)
  expect(operations.length + omittedOperations).toBe(176)
  expect(operations.slice(0, 8).map((o) => o.spanId)).toEqual(Array.from({ length: 8 }, (_, i) => '3.' + (i + 1)))
  expect(operations.map((o) => o.spanId)).toContain('3.12')
})

it('keeps distinct outcomes, original order and a recent tail under worst-case cardinality', async () => {
  const trace = new RunTrace({ leaseEpoch: 1, attemptCount: 2 } as ExecutionJob)
  for (let i = 0; i < 20; i++)
    for (const operation of executionOperations) {
      await trace.step(operation, async () => true)
      await trace.step(operation, async () => false, Boolean)
    }
  const { operations, omittedOperations } = trace.summary()
  const keys = operations.map((op) => op.operation + '/' + op.status)
  const n = 40 * executionOperations.length
  expect(operations).toHaveLength(maxTraceOperations)
  expect(operations.length + omittedOperations).toBe(n)
  expect(new Set(keys).size).toBe(2 * executionOperations.length)
  expect(operations.slice(0, 2 * executionOperations.length).map((r) => r.spanId)).toEqual(
    Array.from({ length: 2 * executionOperations.length }, (_, i) => '1.' + (i + 1)),
  )
  expect(operations.slice(-8).map((r) => r.spanId)).toEqual(Array.from({ length: 8 }, (_, i) => '1.' + (n - 7 + i)))
  expect(2 * executionOperations.length + 8).toBeLessThan(maxTraceOperations)
})
