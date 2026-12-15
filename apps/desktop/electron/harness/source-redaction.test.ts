// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { codingHarnessFixture, codingToolReply as call } from '../native-coding-test-fixture'
import { DEFAULT_TOOL_OFFLOAD_BYTES, redactSensitiveText } from '@ai-devflow/shared'
import { sourceDiff, sourceSearchPage, codingToolOutput } from './source-redaction'

const markdown = '.map(line => line.split(/(`[^`\\r\\n]{1,512}`|[a-z_$][\\w$]{0,127}\\([^()\\r\\n]{0,512}\\))/gu))'
const expression =
  String.raw`const words = text.replace(/([A-Z])([A-Z][a-z])/gu, '$1 $2').split(/[ _./|-]+/u)` + markdown
const condition = String.raw`if (/^(?:export\s+)?(?:class|type)\s+/u.test(line)) return /\.(?:test|spec)\./u.test(file)`
const hidden = '/Users/fixture/private/example.json'
const fake = 'sk-' + 'a'.repeat(25)
const sensitive = `const privatePath = "${hidden}"; const token = "${fake}"`
const source = [expression, condition, sensitive].join('\n')

it('sends complete JS pattern literals through file reads, ranges, search, and an exact edit', async () => {
  const path = 'words.ts'
  let step = 0
  type Reply = {
    content: string
    editRef?: string
    ranges: { content: string }[]
    matches: { context: string[]; text: string }[]
  }
  const replies: Partial<Record<string, Reply>> = {}
  const fixture = await codingHarnessFixture(
    async (turn) => {
      const previous = turn.messages.filter((m) => m.role === 'tool').at(-1)
      if (previous?.tool_call_id) replies[previous.tool_call_id] = JSON.parse(previous.content)
      switch (step++) {
        case 0:
          return call('full', 'read_file', { path })
        case 1:
          return call('ranges', 'read_ranges', { path, ranges: [{ startLine: 1, limit: 3 }] })
        case 2:
          return call('find', 'search_text', { query: 'const words', contextLines: 2 })
        case 3:
          return call('edit', 'apply_patch', {
            path,
            expectedHash: replies.full?.editRef ?? '',
            before: replies.full!.content.split('\n')[0]!,
            after: replies.full!.content.split('\n')[0]!.replace('const words', 'const parts'),
          })
        case 4:
          return call('after', 'read_file', { path })
        case 5:
          return call('diff', 'inspect_diff', { path })
        default:
          return call('stop', 'report_blocked', { reason: 'done' })
      }
    },
    'npm test',
    {},
    undefined,
    { userInstruction: 'Rename words in words.ts.', baselineFiles: { [path]: source } },
  )
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    const view = JSON.stringify(replies)
    expect(view).not.toContain(hidden)
    expect(view).not.toContain(fake)
    for (const text of [
      replies.full!.content,
      replies.ranges!.ranges[0]!.content,
      replies.find!.matches[0]!.context.join('\n'),
    ]) {
      expect(text).toContain(expression)
      expect(text).toContain(condition)
      expect(text).toContain('[REDACTED:local_absolute_path]')
      expect(text).toContain('[REDACTED:openai_api_key]')
    }
    expect(replies.find!.matches[0]!.text).toBe(expression)
    expect(replies.after!.content).toContain(expression.replace('const words', 'const parts'))
    const changes = JSON.parse(replies.diff!.content)
    expect(changes.before).toContain(expression)
    expect(changes.after).toContain(expression.replace('const words', 'const parts'))
    expect(redactSensitiveText(expression).redacted).toBe(true)
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 20000)

it('redacts full left and right strings before slicing and rejects unauthenticated envelopes', () => {
  const transport = codingToolOutput()
  const file = { hash: 'a'.repeat(64), mode: 420 }
  let content = '',
    offset: number | null = 0
  while (offset !== null) {
    const issued = transport.encode(
      'inspect_diff',
      sourceDiff('word.ts', file, file, source, source.replace('words', 'parts'), offset, 17),
    )
    const safe = transport.redactResult(issued)
    expect(safe.redacted).toBe(true)
    const page = JSON.parse((safe.value as { data: string }).data)
    expect(page.content.length).toBeLessThanOrEqual(17)
    content += page.content
    offset = page.nextOffset
    if (offset !== null) expect(offset).toBe(content.length)
    expect(content.length).toBeLessThan(2000)
  }
  const diff = JSON.parse(content)
  expect(diff.before).toContain(expression)
  expect(diff.after).toContain('const parts')
  expect(content).not.toContain(hidden)
  expect(content).not.toContain(fake)
  expect(() => transport.redactResult({ data: JSON.stringify({ content: source }) })).toThrow()
  const forged = transport.encode('read_command', { path: 'word.ts', hash: file.hash, content: source })
  expect(JSON.stringify(transport.redactResult(forged))).not.toContain('([A-Z])([A-Z][a-z])')
})

it('resumes at the first whole search hit omitted to fit the UTF-8 budget', () => {
  const lines = Array.from({ length: 36 }, (_, i) => String(i) + ' 中'.repeat(245))
  const output = codingToolOutput()
  const seen: number[] = []
  for (let offset: number | null = 0; offset !== null; ) {
    const page = sourceSearchPage()
    for (let i = offset; i < lines.length && i < offset + 30; i++)
      page.add('src/test.ts', 'd'.repeat(64), lines, i, 5)
    const parsed = output.redactResult(
      output.encode('search_text', page.finish({ totalMatches: lines.length, offset, pageSize: 30 })),
    )
    const wire = (parsed.value as { data: string }).data
    expect(Buffer.byteLength(wire)).toBeLessThanOrEqual(DEFAULT_TOOL_OFFLOAD_BYTES)
    const result = JSON.parse(wire)
    expect(result.returned).toBe(result.matches.length)
    expect(result.returned).toBeGreaterThan(0)
    for (const hit of result.matches) {
      expect(hit.text).toBe(lines[hit.line - 1])
      expect(hit.path).toBe('src/test.ts')
      seen.push(hit.line)
    }
    expect(result.nextOffset).toBe(seen.length === lines.length ? null : seen.length)
    if (seen.length > lines.length) throw Error('cursor repeated a page')
    offset = result.nextOffset
  }
  expect(seen).toEqual(lines.map((_, i) => i + 1))
})
