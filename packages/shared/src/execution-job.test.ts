// @vitest-environment node
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { canTransitionExecutionJob, canonicalExecutionJson, digestExecutionJson, executionDigest, ExecutionJobError,
  parseExecutionJobInput, executionRejectionCodes } from './execution-job'

const input = { orgId: 'org', projectId: 'project', idempotencyKey: 'key', sandboxMode: 'docker', executorKind: 'native', payload: { x: 1 } }
describe('execution contracts', () => {
  it('hashes canonical JSON independent of insertion order and preserves array order', async () => {
    const value = { z: [2, 1], a: { '2': 0, '10': 0 } }
    const expected = '{"a":{"10":0,"2":0},"z":[2,1]}'
    expect(canonicalExecutionJson(value)).toBe(expected)
    expect(await digestExecutionJson({ a: value.a, z: value.z })).toBe(createHash('sha256').update(expected).digest('hex'))
    expect(await digestExecutionJson({ ...value, z: [1,2] })).not.toBe(await digestExecutionJson(value))
  })
  it('rejects lossy data, cycles, invalid digests and mismatched payloads', async () => {
    const cycle: Record<string,unknown> = {}
    cycle.self = cycle
    for (const value of [NaN, Infinity, undefined, BigInt(1), new Date(), cycle, [1,,3]]) {
      expect(() => canonicalExecutionJson(value)).toThrow(ExecutionJobError)
    }
    for (const value of ['abc', 'g'.repeat(64), '0'.repeat(65)]) expect(() => executionDigest(value)).toThrow()
    for (const patch of [{ inputDigest: '0'.repeat(64) }, { orgId: '../x' }, { executorKind: 'root' },
      { sandboxMode: 'host' }, { maxAttempts: 0 }, { maxAttempts: null }]) {
      await expect(parseExecutionJobInput({ ...input, ...patch })).rejects.toMatchObject({ code: 'INVALID_INPUT' })
    }
    expect(await parseExecutionJobInput(input)).toMatchObject({ maxAttempts: 3, workRequestId: null })
  })
  it('keeps terminal outcomes final and distinguishes queue conflicts', () => {
    for (const from of ['completed','failed','failed_timeout','cancelled'] as const) {
      expect(canTransitionExecutionJob(from,'leased')).toBe(false)
      expect(canTransitionExecutionJob(from,'queued')).toBe(false)
    }
    expect(canTransitionExecutionJob('queued','completed')).toBe(false)
    expect(canTransitionExecutionJob('leased','queued')).toBe(true)
    expect(executionRejectionCodes).toEqual(expect.arrayContaining(['FENCED','NOT_FOUND','FORBIDDEN','IDEMPOTENCY_CONFLICT']))
  })
})
