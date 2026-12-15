// @vitest-environment node
import { expect, it } from 'vitest'
import type { NativeToolMessage } from '@ai-devflow/shared'
import type { CodingToolReceipt } from '../native-coding-session'
import { foldReviewReads } from './review-reads'

function read(id: string, from: number, through: number, change: Record<string, unknown> = {}) {
  const result = {
    path: 'snapshot.ts',
    hash: 'a'.repeat(64),
    revision: 'b'.repeat(64),
    startLine: from,
    nextLine: through + 1,
    content: Array.from({ length: through - from + 1 }, (_, i) => String(i + from) + 'x'.repeat(160)).join('\n'),
    ...change,
  }
  const receipt: CodingToolReceipt = {
    id,
    objectiveVersion: 4,
    name: 'read_file',
    input: { path: result.path, startLine: from },
    effect: 'read',
    status: 'completed',
    inputDigest: 'f'.repeat(64),
    result,
  }
  const message: NativeToolMessage = { role: 'tool', tool_call_id: id, content: JSON.stringify(result) }
  return { message, receipt }
}
const first = read('read-1', 20, 45)
const second = read('read-2', 25, 30)
const fold = (items: ReturnType<typeof read>[]) =>
  foldReviewReads(
    { objectiveVersion: 4, toolReceipts: items.map((r) => r.receipt) },
    items.map((r) => r.message),
  )

it('keeps a visible original for repeated lines of a frozen file without mutating either receipt', () => {
  const items = [first, second, read('read-3', 20, 45)]
  const before = structuredClone(items)
  const result = fold(items)
  expect(items).toEqual(before)
  expect(result[0]).toEqual(first.message)
  for (const i of [1, 2]) {
    expect(result[i]).toMatchObject({ role: 'tool', tool_call_id: items[i]!.receipt.id })
    const projected = JSON.parse(result[i]!.content!)
    expect(projected).toMatchObject({
      path: 'snapshot.ts',
      nextLine: JSON.parse(items[i]!.message.content!).nextLine,
      repeatedRead: { toolCallId: 'read-1', firstLine: 20 },
    })
    expect(projected).not.toHaveProperty('content')
    expect(result[i]!.content!.length).toBeLessThan(items[i]!.message.content!.length)
  }
})

it('keeps new lines, changed evidence and repeated text from another position', () => {
  for (const other of [
    read('new', 25, 46),
    read('early', 18, 25),
    read('elsewhere', 25, 30, { path: 'other.ts' }),
    read('changed', 25, 30, { hash: 'c'.repeat(64) }),
    read('old', 25, 30, { revision: 'c'.repeat(64) }),
    read('different', 25, 30, { content: 'x'.repeat(900) }),
    read('shift', 26, 31, { content: JSON.parse(second.message.content!).content }),
    read('tiny', 25, 25),
  ])
    expect(fold([first, other])).toEqual([first.message, other.message])
})

it('never refers to a displaced, stale, denied or partially hidden source', () => {
  for (const prior of [
    { ...first, message: { ...first.message, content: '<persisted-output ref="x"/>' } },
    {
      ...first,
      message: {
        ...first.message,
        content: JSON.stringify({ ...JSON.parse(first.message.content!), content: 'masked' }),
      },
    },
    { ...first, receipt: { ...first.receipt, error: 'denied' } },
    { ...first, receipt: { ...first.receipt, objectiveVersion: 3 } },
    { ...first, receipt: { ...first.receipt, name: 'inspect_diff' } },
  ])
    expect(fold([prior, second])).toEqual([prior.message, second.message])
  expect(fold([second])).toEqual([second.message])
})


it('does not cite a page masked before both the receipt and the visible message were saved', () => {
  const masked = '[REDACTED:private_key]\n' + JSON.parse(second.message.content!).content
  const before = read('redacted', 24, 30, { content: masked })
  const repeated = read('again', 24, 30, { content: masked })
  expect(fold([before, repeated, second])).toEqual([before.message, repeated.message, second.message])
})
