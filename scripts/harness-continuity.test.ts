// @vitest-environment node
import { expect, it } from 'vitest'
import { continuityCase, exerciseContinuity } from './harness-continuity'
import type { HindsightClient } from '../apps/desktop/electron/hindsight-client'

it('keeps the deployment name out of the request and the new value out of all visible sources', () => {
  const fixture = continuityCase()
  expect(fixture.instruction).not.toContain(fixture.key)
  expect(fixture.archive.split('\n')[30]).toContain(fixture.key)
  expect(fixture.archive).not.toContain(String(fixture.current))
  expect(fixture.previous).not.toContain(String(fixture.current))
  expect(fixture.previous).toContain(String(fixture.initial))
  expect(fixture.current).not.toBe(fixture.initial)
})

const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE
it.runIf(image).each(['raw','collapse','revoke'] as const)(
  'uses the actual V3 host to recover a setting after restart, consult memory and check the approved bytes (%s)',
  async arm => {
    const fixture = continuityCase()
    const client = { recallMemories: async () => [
      {id:'alternative', type:'world', text:fixture.other + ' was changed to 7200 ms.'},
      {id:'chosen', type:'observation', text:fixture.record},
    ] } as unknown as HindsightClient
    const result = await exerciseContinuity({ arm, fixture, image:image!, client,
      projectId:'continuity', endpoint:'http://127.0.0.1:8890' })
    expect(result.historyReads).toBe(arm === 'raw' ? 0 : 1)
    expect(result.folded).toBe(arm !== 'raw')
    expect(result.restart).toBe(true)
    expect(result.verifiedContext).toBe(true)
    expect(result.references).toBe(1)
    expect(result.outcome).toBe(arm === 'revoke' ? 'stale' : 'completed')
    expect(result.cases).toBe(arm === 'revoke' ? 0 : 3)
  }, 50_000)
