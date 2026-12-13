// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { codingHarnessFixture, codingToolReply } from '../native-coding-test-fixture'
import type { NativeCodingSession } from '../native-coding-session'

const terms = ['first', 'next', 'then', 'later', 'finally', 'finished']
async function explore(mode: 'empty' | 'same' | 'different' | 'no-read') {
  const turns: Array<{ names: string[]; prompt: string }> = []
  const queries = terms.slice(0, mode === 'same' || mode === 'different' ? 6 : 4)
  const sequence = [
    ...(mode === 'no-read' ? [] : [codingToolReply('prior', 'read_file', { path: 'entry.txt' })]),
    ...queries.map((query, i) => codingToolReply('q' + i, 'search_text', { query })),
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
        'entry.txt': mode === 'same' ? terms.join(' ') : 'source BODY_PRIVATE',
        ...(mode === 'different' ? Object.fromEntries(terms.map((query, i) => ['src/file' + i + '.txt', query])) : {}),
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

it.each(['empty', 'same'] as const)(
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
    expect(narrow[0]!.prompt).toContain('仅本轮暂停全文搜索')
    expect(narrow[0]!.prompt).not.toMatch(/BODY_PRIVATE|entry\.txt/)
    expect(session.transcript.some((item) => item.content?.includes('仅本轮暂停全文搜索'))).toBe(false)
  },
  25000,
)
it.each(['different', 'no-read'] as const)(
  'allows useful investigation (%s)',
  async (mode) => {
    const { turns } = await explore(mode)
    expect(turns.every((t) => t.names.includes('search_text'))).toBe(true)
  },
  25000,
)
