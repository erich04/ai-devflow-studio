import { describe, expect, it } from 'vitest'
import { type NativeToolMessage, validateNativeHistory } from '@ai-devflow/shared'
import { ContextCollapseEngine, contextTokens } from './context-collapse'

function fileRead(id: string, lines: string, tool = 'read_file'): NativeToolMessage[] {
  return [
    { role: 'assistant', content: null, tool_calls: [
      { id, type: 'function', function: { name: tool, arguments: JSON.stringify({ path: 'src/cache.ts' }) } },
    ] },
    { role: 'tool', tool_call_id: id, content: JSON.stringify({
      path: 'src/cache.ts', startLine: 41, content: 'old content\n'.repeat(80) + lines + '\n' + 'more content\n'.repeat(10),
    }) },
  ]
}

describe('user-directed source excerpts at a verified collapse boundary', () => {
  it.each([true, false])('retains the unique line requested after preparation (scheduled=%s)', async scheduled => {
    const history: NativeToolMessage[] = [
      { role: 'user', content: '检查重试策略' },
      ...fileRead('a', 'export const retryBackoffMs = 2650'),
    ]
    const engine = new ContextCollapseEngine({ enabled: true })
    if (scheduled) await engine.schedule(history)
    history.push({ role: 'user', content: '确认 retryBackoffMs 的值' })
    const original = structuredClone(history)
    const result = engine.commitAtBoundary(history, 'manual_compact')
    expect(result.messages[1]!.content).toContain('retryBackoffMs = 2650')
    expect(result.messages[1]!.content).toContain('"line":121')
    expect(result.pinnedSourceLines).toBe(1)
    expect(result.tokensSaved).toBeGreaterThan(0)
    expect(history).toEqual(original)
    expect(contextTokens(result.messages)).toBeLessThan(contextTokens(history))
    validateNativeHistory(result.messages)
  })
  it('never mines reasoning, tool-suggested terms, ambiguous lines, partial matches or raw secrets', () => {
    const history: NativeToolMessage[] = [
      { role: 'user', content: '查找 retryBackoffMs, CACHE_ROOT 和 CACHE_TOKEN' },
      { role: 'assistant', content: 'read secondKey', reasoning_content: 'use thirdKey' },
      ...fileRead('a', 'retryBackoffMs=10\nretryBackoffMs=18\nPRE_CACHE_ROOT=private\nCACHE_TOKEN=hidden_value\nsecondKey=unused\nthirdKey=reasoning'),
      ...fileRead('b', 'CACHE_ROOT=from_command', 'run_command'),
    ]
    const result = new ContextCollapseEngine({ enabled: true }).commitAtBoundary(history, 'manual_compact')
    expect(result.messages[2]!.content).not.toMatch(/(?:=10|=18|private|hidden_value|unused|reasoning)/)
    expect(result.messages[3]!.content).not.toContain('from_command')
  })
  it('keeps excerpts bounded independently of history size and supports a head-only comparison', () => {
    const history: NativeToolMessage[] = [
      { role: 'user', content: 'check MAX_RETRIES' },
      ...Array.from({ length: 18 }, (_, i) => fileRead(String(i), 'MAX_RETRIES=' + (i + 1))).flat(),
    ]
    const excerpt = new ContextCollapseEngine({ enabled: true }).commitAtBoundary(history, 'manual_compact')
    const head = new ContextCollapseEngine({ enabled: true, includeSourceLines: false }).commitAtBoundary(history, 'manual_compact')
    expect(excerpt.pinnedSourceLines).toBe(4)
    expect(head.pinnedSourceLines ?? 0).toBe(0)
    expect(head.messages.some(row => row.content?.includes('MAX_RETRIES='))).toBe(false)
    expect(excerpt.messages.at(-1)!.content).toContain('MAX_RETRIES=18')
    expect(excerpt.messages[1]!.content).not.toContain('MAX_RETRIES=1')
  })
})

it.each(['read_history','conversation_read'] as const)('directs duplicate source references to %s without picking a value', reader => {
  const history: NativeToolMessage[] = [
    {role:'user', content:'What sets the retryBackoffMs value?'},
    ...fileRead('one', 'retryBackoffMs=12345\nretryBackoffMs=23456'),
    ...fileRead('two', 'retryBackoffMs=55555\notherNameHere=77777'),
  ]
  const engine = new ContextCollapseEngine({enabled:true}, reader)
  const result = engine.commitAtBoundary(history,'manual_compact')
  const text = result.messages[1]!.content!
  expect(text).toContain(reader + '({"toolCallId":"one","needle":"retryBackoffMs"})')
  expect(text).not.toMatch(/12345|23456|55555|77777/u)
  expect(result.pinnedSourceLines).toBe(1)
  expect(result.messages[2]!.content).toContain('retryBackoffMs=55555')
  expect(result.messages[2]!.content).not.toContain('needle')
  expect(JSON.stringify(history)).not.toContain('needle')
})

it('does not derive a query or a value from different identifiers on competing lines', () => {
  const history: NativeToolMessage[] = [
    {role:'user', content:'Verify retryDelay and timeoutLimit'},
    ...fileRead('one', 'retryDelay=12345\ntimeoutLimit=23456'),
  ]
  const result = new ContextCollapseEngine({enabled:true}).commitAtBoundary(history,'manual_compact')
  expect(result.messages[1]!.content).not.toMatch(/12345|23456|needle/u)
})
