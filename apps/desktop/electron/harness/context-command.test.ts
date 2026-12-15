// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { archivedToolResult } from '../archived-tool-result'
import { ContextCollapseEngine } from '../context-collapse'
import { boundedContext } from '../native-coding-context-fixture'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
import { compactAtBoundary } from '../ttl-microcompact'
import { preserveCodingResults } from './context-priority'

it.runIf(process.platform === 'darwin')(
  'keeps the failing log page visible after a real asynchronous test and context collapse',
  async () => {
    const marker = 'cart subtotal expected 13 received 7'
    const source = `import { test } from 'node:test'
test('cart', () => {
  console.log('.'.repeat(2420))
  console.log('${marker}')
  console.log('.'.repeat(1100))
  throw Error('unexpected subtotal')
})
`
    const calls = [
      call('start', 'run_test_plan', {}),
      call('page', 'read_command', { id: 'native-coding:start', limit: 8000, waitMs: 15000 }),
    ]
    const fixture = await codingHarnessFixture(
      async () => calls.shift() ?? call('blocked', 'report_blocked', { reason: 'Check subtotal' }),
      'node --test cart.test.mjs',
      {},
      undefined,
      { mode: 'agent', baselineFiles: { 'cart.test.mjs': source } },
    )
    try {
      await fixture.authorize({ profile: 'os_sandbox', network: 'none' })
      await fixture.executor.settled('coding')
      const session = (await fixture.store.getNativeCodingSession('native-coding'))!
      const page = session.toolReceipts.find((item) => item.id === 'page')
      expect(page?.result).toMatchObject({
        receipt: { id: 'native-coding:start', status: 'failed' },
        output: expect.stringContaining(marker),
      })
      const { session: later } = boundedContext(8, 96000, 2800)
      const raw = [...session.transcript, ...later.transcript.slice(1)]
      const original = structuredClone(raw)
      const at = raw.findIndex((message) => message.role === 'tool' && message.tool_call_id === 'page')
      expect(at).toBeGreaterThan(0)
      const engine = new ContextCollapseEngine({ enabled: true })
      await engine.schedule(raw)
      const keep = preserveCodingResults(session, raw)
      const compacted = compactAtBoundary(raw, 'window_threshold', { keepRecentToolResults: 1 }, engine, keep)
      expect(compacted.receipt.collapsedSpansCommitted).toBeGreaterThan(0)
      expect(compacted.messages).toContainEqual(original[at])
      expect(raw).toEqual(original)
      expect(archivedToolResult(raw, 'page', 0, 12000)?.content).toContain(marker)
      expect(keep.has('page')).toBe(true)
    } finally {
      await fixture.store.close()
      await rm(fixture.root, { recursive: true, force: true })
    }
  },
  30000,
)
