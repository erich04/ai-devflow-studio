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

it('locates literal matches in a long redacted result, with a separate forward cursor for duplicates', () => {
  const text = '🚢'.repeat(8000) + 'A.*B=12 and A.*B=35' + '航'.repeat(5000)
  const archive = [item(text)]
  const first = archivedToolResult(archive, 't1', 0, 14, 'A.*B')!
  expect(first).toMatchObject({ matchOffset:16000, nextMatchOffset:16012, total:text.length })
  expect(first.content).toContain('A.*B=12')
  expect(first.content).not.toMatch(/[\ud800-\udfff]/u)
  expect(first.content.length).toBeLessThanOrEqual(14)
  expect(first.content).toBe(text.slice(first.offset, first.endOffset))
  const next = archivedToolResult(archive, 't1', first.nextMatchOffset!, 14, 'A.*B')!
  expect(next).toMatchObject({ matchOffset:16012, nextMatchOffset:null, sourceDigest:first.sourceDigest })
  expect(next.content).toContain('A.*B=35')
  expect(archivedToolResult(archive, 't1', 0, 14, 'A.+B')).toMatchObject({
    content:'', matchOffset:null, nextMatchOffset:null, nextOffset:null,
  })
  expect(archivedToolResult(archive, 't1', 0, 2, 'A.*B')).toBeUndefined()
})

it('never uses hidden reasoning or an unredacted secret as a searchable index', () => {
  const archive: NativeToolMessage[] = [{role:'assistant', content:null, reasoning_content:'never-search-this'},
    item('sk-' + 'private'.repeat(6) + '\nOK: result')]
  for (const needle of ['private', 'never-search-this']) {
    expect(archivedToolResult(archive, 't1', 0, 480, needle)).toMatchObject({ content:'', matchOffset:null })
  }
  const page = archivedToolResult(archive, 't1', 0, 480, 'OK:')!
  expect(page.content).toContain('OK: result')
  expect(page.content).not.toContain('private')
  expect(page.matchOffset).toBe(page.content.indexOf('OK:'))
  for (const bad of ['', '  ', 'secret\n', '🚢'.repeat(65), '\ud800', false, {}])
    expect(archivedToolResult(archive, 't1', 0, 480, bad)).toBeUndefined()
  expect(archivedToolResult(archive, 't2', 0, 480, 'OK:')).toBeUndefined()
  expect(archivedToolResult([...archive, item('same')], 't1', 0, 480, 'OK:')).toBeUndefined()
})

it('shows three distant matches within one shared window and continues from the fourth', () => {
  const body = [11,22,33,44].map(n => '🚢'.repeat(600) + 'maxDelay=' + n + '\n').join('')
  const history = [item(body)]
  const page = archivedToolResult(history,'t1',0,480,'maxDelay')!
  expect(page.content).toContain('maxDelay=11')
  expect(page.moreMatches).toHaveLength(2)
  expect(page.moreMatches![0]!.content).toContain('maxDelay=22')
  expect(page.moreMatches![1]!.content).toContain('maxDelay=33')
  const windows = [page, ...page.moreMatches!]
  expect(windows.reduce((n, w) => n + w.content.length, 0)).toBeLessThanOrEqual(480)
  for (const window of windows) {
    expect(window.content).toBe(body.slice(window.offset, window.endOffset))
    expect(body.startsWith('maxDelay', window.matchOffset!)).toBe(true)
    expect(window.content).not.toMatch(/[\ud800-\udfff]/u)
  }
  const last = archivedToolResult(history,'t1',page.nextMatchOffset!,480,'maxDelay')!
  expect(last.content).toContain('maxDelay=44')
  expect(last.nextMatchOffset).toBeNull()
  expect(last.moreMatches).toBeUndefined()
  expect(last.sourceDigest).toBe(page.sourceDigest)
})

it('avoids emitting a second excerpt when the first one already displays both hits', () => {
  const history = [item('use rateCap twice, set rateCap=4')]
  const found = archivedToolResult(history,'t1',0,480,'rateCap')!
  expect(found.content).toBe('use rateCap twice, set rateCap=4')
  expect(found.moreMatches).toBeUndefined()
  expect(found.nextMatchOffset).toBeNull()
})
