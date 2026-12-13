// @vitest-environment node
import { it, expect, vi } from 'vitest'
import { parseConsolidationRequest, consolidationControl } from './memory-consolidation-control'
import { resumeConsolidation, type BankSnapshot } from './memory-consolidation-recovery'
import { createHindsightClient } from './hindsight-client'

const revision = 'c'.repeat(64)
const expected: BankSnapshot = { failed: 4, pending: 0, active: 0, revision }
const action = { projectId: 'local', action: 'resume' as const, expected }
function fixture() {
  return {
    inspect: vi.fn(async () => expected),
    assertCurrent: vi.fn(async (_key: string) => {}),
    recover: vi.fn(async () => 4),
    start: vi.fn(async () => 'job'),
  }
}
it('does not accept a renderer-specified endpoint, bank or absent stale-count guard', () => {
  expect(parseConsolidationRequest(action)).toEqual(action)
  for (const invalid of [
    { ...action, endpoint: 'x' },
    { ...action, projectId: '' },
    { ...action, bank: 'x' },
    { ...action, expected: undefined },
    { ...action, expected: { ...expected, revision: 'x' } },
    { ...action, expected: { ...expected, active: -1 } },
    { ...action, expected: { ...expected, bank: 'other' } },
    { ...action, action: 'inspect' },
  ])
    expect(() => parseConsolidationRequest(invalid)).toThrow()
})
it('does not repeat a reset after losing its reply or double-submit overlapping requests', async () => {
  const port = fixture()
  let resolve!: (n: number) => void
  port.recover.mockImplementationOnce(
    () =>
      new Promise<number>((r) => {
        resolve = r
      }),
  )
  const control = consolidationControl(async () => port)
  const first = control(action)
  await vi.waitFor(() => expect(port.recover).toHaveBeenCalledOnce())
  await expect(control(action)).rejects.toThrow(/进行/)
  resolve(4)
  port.start.mockRejectedValueOnce(new Error('network'))
  await expect(first).resolves.toMatchObject({ result: { status: 'unconfirmed', reset: 4 } })
  const restarted = consolidationControl(async () => port)
  port.inspect.mockResolvedValue({ ...expected, failed: 0, pending: 4 })
  const fresh = await restarted({ action: 'inspect', projectId: 'local' })
  await expect(restarted({ ...action, expected: fresh.snapshot! })).resolves.toMatchObject({
    result: { status: 'submitted', reset: 0 },
  })
  expect(port.recover).toHaveBeenCalledOnce()
  expect(port.start).toHaveBeenCalledTimes(2)
})
it('blocks a changed owner between mutations and reports actual reset counts', async () => {
  const port = fixture()
  port.recover.mockResolvedValueOnce(1)
  await expect(resumeConsolidation(port, expected)).resolves.toEqual({ status: 'changed', reset: 1 })
  port.assertCurrent.mockResolvedValueOnce().mockRejectedValueOnce(new Error('changed'))
  await expect(resumeConsolidation(port, expected)).rejects.toThrow('changed')
  expect(port.start).not.toHaveBeenCalled()
})
it('gets fresh ownership-bound statistics, requests failed-only recovery and starts consolidation without a second retain', async () => {
  const requests: string[] = []
  const client = createHindsightClient({
    endpoint: 'http://localhost:8890',
    fetcher: async (url, init) => {
      const path = new URL(String(url))
      requests.push(String(init?.method) + ' ' + path.pathname + path.search)
      return Response.json(
        path.pathname.endsWith('stats')
          ? {
              bank_id: 'b/1',
              failed_consolidation: 4,
              pending_consolidation: 0,
              pending_operations: 0,
              operations_by_status: { processing: 1 },
            }
          : path.pathname.endsWith('recover')
            ? { retried_count: 4 }
            : { operation_id: 'op1' },
      )
    },
  })
  await expect(client.consolidationStats('b/1')).resolves.toEqual({ failed: 4, pending: 0, active: 1 })
  await expect(client.recoverConsolidation('b/1')).resolves.toBe(4)
  await expect(client.startConsolidation('b/1')).resolves.toBe('op1')
  expect(requests).toEqual([
    'GET /v1/default/banks/b%2F1/stats?refresh=true',
    'POST /v1/default/banks/b%2F1/consolidation/recover',
    'POST /v1/default/banks/b%2F1/consolidate',
  ])
  await expect(client.consolidationStats('different')).rejects.toMatchObject({ code: 'protocol' })
})
