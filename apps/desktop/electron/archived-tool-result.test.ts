// @vitest-environment node
import { it, expect } from 'vitest'
import { archivedToolResult } from './archived-tool-result'
import type { NativeToolMessage } from '@ai-devflow/shared'
const item = (content: string): NativeToolMessage => ({ role: 'tool', tool_call_id: 't1', content })

it('keeps page boundaries on complete code points even across an astral character', () => {
  const original = [item('英🚢🛰完')]
  let combined = '', start = 0
  for (let i = 0; i < 6; i++) {
    const page = archivedToolResult(original, 't1', start, 2)!
    expect(page.content).not.toMatch(/[\ud800-\udfff]/u)
    combined += page.content
    if (page.nextOffset === null) break
    expect(page.nextOffset).toBeGreaterThan(start)
    start = page.nextOffset
  }
  expect(combined).toBe('英🚢🛰完')
  expect(archivedToolResult(original, 't1', 2, 1)).toBeUndefined()
  expect(archivedToolResult(original, 't1', 99, 7)).toBeUndefined()
})
it('cannot reveal a suffix by jumping past the start of a secret or by selecting an ambiguous call id', () => {
  const row = item('sk-' + 'private'.repeat(6))
  expect(archivedToolResult([row], 't1', 3, 9)?.content ?? '').not.toMatch(/private/u)
  expect(archivedToolResult([row, row], 't1', 0, 8)).toBeUndefined()
})
