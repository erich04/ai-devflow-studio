// @vitest-environment node
import { it, expect } from 'vitest'
import type { DiagnosticRecord } from '@ai-devflow/shared'
import { createBufferedApiDiagnostics, withApiDiagnostics } from './api-diagnostics'

it('finishes requests without waiting for diagnostic storage and drains recent records in bounded batches', async () => {
  const batches: DiagnosticRecord[][] = []
  const sink = createBufferedApiDiagnostics({ appendBatch: async records => { batches.push(records) } }, 2)
  for (const n of [1, 2, 3]) {
    const result = await withApiDiagnostics({ id: '00000000-0000-4000-8000-00000000000' + n,
      method: 'GET', pathname: '/api/team', run: async () => ({ status: 200, body: {} }), record: sink.append })
    expect(result.status).toBe(200)
  }
  expect(batches).toHaveLength(0)
  await sink.flush()
  expect(batches.map(batch => batch.map(r => r.id.at(-1)))).toEqual([['2', '3']])
  expect(sink.dropped()).toBe(1)
})
