// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { codingHarnessFixture, codingToolReply } from '../native-coding-test-fixture'
import type { NativeCodingSession } from '../native-coding-session'

const terms = ['first', 'next', 'then', 'later', 'finally', 'finished']
async function explore(mode: 'empty' | 'same' | 'different' | 'no-read' | 'range' | 'empty-range' | 'paginated') {
  const turns: Array<{ names: string[]; prompt: string }> = []
  const queries = terms.slice(0, mode === 'same' || mode === 'different' || mode === 'paginated' ? 6 : 4)
  const sequence = [
    ...(mode === 'no-read'
      ? []
      : [
          mode === 'range' || mode === 'empty-range' || mode === 'paginated'
            ? codingToolReply('prior', 'read_ranges', {
                path: 'entry.txt',
                ranges: [{ startLine: mode === 'empty-range' ? 40 : 1, limit: 1 }],
              })
            : codingToolReply('prior', 'read_file', { path: 'entry.txt' }),
        ]),
    ...queries.map((query, i) =>
      codingToolReply('q' + i, 'search_text', { query, ...(mode === 'paginated' && i === 5 && { limit: 1 }) }),
    ),
    codingToolReply('inspect', 'read_file', { path: 'entry.txt' }),
    codingToolReply('stop', 'report_blocked', { reason: 'Synthetic stop after checking discovery switch' }),
  ]
  let session: NativeCodingSession | undefined
  const fixture = await codingHarnessFixture(
    async (input) => {
      turns.push({ names: input.tools.map((t) => t.function.name), prompt: input.systemPrompt })
      return sequence.shift() ?? codingToolReply('exit', 'report_blocked', { reason: 'unexpected' })
    },
    'npm test',
    {},
    undefined,
    {
      userInstruction: 'Follow the repository instructions.',
      baselineFiles: {
        'entry.txt': mode === 'same' || mode === 'paginated' ? terms.join(' ') : 'source BODY_PRIVATE',
        ...(mode === 'paginated' ? { 'extra.txt': 'finished' } : {}),
        ...(mode === 'different'
          ? Object.fromEntries(terms.map((query, i) => ['src/file' + i + '.txt', query]))
          : {}),
      },
    },
  )
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    session = (await fixture.store.getNativeCodingSession('native-coding')) ?? undefined
    expect(session?.status).toBe('paused')
    return { turns, session: session! }
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 3 })
  }
}

it.each(['empty', 'same', 'range'] as const)(
  'reserves exactly one turn for synthesis after successive %s searches with different inputs',
  async (mode) => {
    const { turns, session } = await explore(mode)
    const narrow = turns.filter((t) => !t.names.includes('search_text'))
    expect(narrow).toHaveLength(1)
    expect(narrow[0]).toBe(turns.at(-2))
    expect(narrow[0]!.names).toEqual(
      expect.arrayContaining(['read_file', 'update_plan', 'report_blocked', 'write_file', 'read_history']),
    )
    expect(narrow[0]!.names).not.toContain('glob_files')
    expect(narrow[0]!.names).not.toContain('list_directory')
    expect(turns.at(-1)!.names).toContain('list_directory')
    expect(narrow[0]!.prompt).toContain('仅本轮暂停全文搜索')
    expect(narrow[0]!.prompt).not.toMatch(/BODY_PRIVATE|entry\.txt/)
    expect(session.transcript.some((item) => item.content?.includes('仅本轮暂停全文搜索'))).toBe(false)
  },
  25000,
)
it.each(['different', 'no-read', 'empty-range', 'paginated'] as const)(
  'allows useful investigation (%s)',
  async (mode) => {
    const { turns } = await explore(mode)
    expect(turns.every((t) => t.names.includes('search_text'))).toBe(true)
  },
  25000,
)

it('redirects repeated complete directory listings for one turn, never pagination or a new directory', async () => {
  const menus: string[][] = [],
    prompts: string[] = []
  const sequence = [
    codingToolReply('page', 'list_directory', { path: '.', limit: 1 }),
    codingToolReply('full', 'list_directory', { path: '.', limit: 50 }),
    codingToolReply('again', 'list_directory', { path: './', limit: 100 }),
    codingToolReply('actual-read', 'read_file', { path: 'src/actual.js' }),
    codingToolReply('another', 'list_directory', { path: 'src' }),
    codingToolReply('different', 'list_directory', { path: 'other' }),
    codingToolReply('end', 'report_blocked', { reason: 'Test finished' }),
  ]
  const f = await codingHarnessFixture(
    async (input) => {
      menus.push(input.tools.map((t) => t.function.name))
      prompts.push(input.systemPrompt)
      return sequence.shift() ?? codingToolReply('stop', 'report_blocked', { reason: 'unexpected' })
    },
    'npm test',
    {},
    undefined,
    {
      mode: 'agent',
      baselineFiles: {
        'src/actual.js': 'export const active = true',
        'other/actual.js': 'export const active = false',
      },
    },
  )
  try {
    await f.authorize()
    await f.executor.settled('coding')
    expect(menus.map((m) => m.includes('list_directory'))).toEqual([true, true, true, false, true, true, true])
    expect(menus[3]).toEqual(expect.arrayContaining(['glob_files', 'read_file', 'search_text', 'report_blocked']))
    expect(prompts[3]).not.toContain('actual.js')
    expect(prompts[3]).toContain('相同目录')
  } finally {
    await f.executor.shutdown()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
}, 25000)
