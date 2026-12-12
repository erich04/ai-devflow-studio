// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { codingHarnessFixture, codingToolReply } from './native-coding-test-fixture'

it('keeps discovery bounded, prioritizes relevant immutable baseline passages, and omits private paths', async () => {
  const baselineFiles: Record<string, string> = {
    'packages/shared/src/token-cache.ts':
      '// header\n'.repeat(4000) + 'export const cacheInvalidated = false\n' + '// filler\n'.repeat(4000),
    '.env.staging': 'ALWAYS_PRIVATE=PRIVATE_SOURCE_LITERAL',
    'config/signing.pem': 'PRIVATE_SOURCE_LITERAL',
    'docs/中文说明.md': '占位'.repeat(24000),
  }
  for (let i = 0; i < 100; i++) baselineFiles['apps/other/part' + i + '.ts'] = '// other component\n'.repeat(1000)
  let request = ''
  const fixture = await codingHarnessFixture(
    async () => {
      throw new Error('Unexpected implementation')
    },
    'npm test',
    {},
    async (input) => {
      request = input.messages[0]?.content ?? ''
      throw new Error('Stop at independent request')
    },
    { baselineFiles, userInstruction: 'Fix token cache invalidation. The cacheInvalidated flag must be true.' },
  )
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    expect(request.length).toBeGreaterThan(0)
    expect(Buffer.byteLength(request)).toBeLessThan(72 * 1024)
    expect(request.includes('export const cacheInvalidated = false')).toBe(true)
    for (const text of ['.env.staging', 'signing.pem', 'PRIVATE_SOURCE_LITERAL'])
      expect(request.includes(text)).toBe(false)
    expect(JSON.parse(request).omittedFileCount).toBeGreaterThan(0)
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 3 })
  }
}, 20000)

it('ranks co-located identifiers without forwarding source text, reading private files or exhausting a scan', async () => {
  const { locateCodingIdentifiers } = await import('./coding-repository-focus')
  const paths = [
    '.env.ts',
    'app/credentials/test.ts',
    'config/.npmrc',
    'tools/other.ts',
    'src/delivery.ts',
    ...Array.from({ length: 400 }, (_, i) => 'fixtures/test-' + i + '.ts'),
  ]
  const read: string[] = []
  const hits = await locateCodingIdentifiers(paths, 'Fix trialRun for not_sent and input_limit', async (name) => {
    read.push(name)
    if (name === 'src/delivery.ts')
      return 'firstLine\nif (trialRun === "not_sent") return "input_limit" // ONLY_IN_SOURCE'
    return 'trialRun()\n'.repeat(10) + 'throw Error("not_sent")'
  })
  expect(hits[0]).toEqual({
    path: 'src/delivery.ts',
    line: 2,
    matches: 3,
    identifiers: ['trialRun', 'not_sent', 'input_limit'],
  })
  expect(hits.length).toBeLessThanOrEqual(6)
  expect(JSON.stringify(hits)).not.toContain('ONLY_IN_SOURCE')
  expect(read).not.toContain('.env.ts')
  expect(read).not.toContain('app/credentials/test.ts')
  expect(read.length).toBeLessThanOrEqual(128)
})

it('pairs an explicit literal with a short local definition and skips ambiguous or oversized evidence', async () => {
  const { relatedCodingCall } = await import('./coding-repository-focus')
  const factory = 'function tag(value: string) {\n  return { reason: value }\n}'
  const call = "throw tag('storage_busy')"
  const source = [factory, call, call].join('\n')
  expect(relatedCodingCall(source, ['storage_busy'])).toEqual({
    call,
    definition: factory,
    argumentBinding: { field: 'reason', value: 'storage_busy' },
  })
  const create = (body: string) => relatedCodingCall(source.replace('{ reason: value }', body), ['storage_busy'])
  expect(create("new Retry({ status: 'later', cause: value, transient: true })")?.argumentBinding).toEqual({
    field: 'cause',
    value: 'storage_busy',
  })
  for (const ambiguous of [
    '{ ...defaults, reason: value }',
    '{ reason: value, reason: 4 }',
    'other({ reason: value })',
    '{ reason: map(value) }',
    '{ reason: value, also: value }',
    '{ reason: value } // a comment',
    "{ reason: value, status: 'side, effect' }",
  ])
    expect(create(ambiguous)?.argumentBinding).toBeUndefined()
  expect(relatedCodingCall(source, ['unrelated'])).toBeUndefined()
  expect(relatedCodingCall(source + '\n' + factory, ['storage_busy'])).toBeUndefined()
  expect(relatedCodingCall(source.replace('value }', '值'.repeat(300) + ' }'), ['storage_busy'])).toBeUndefined()
  expect(relatedCodingCall(source.replaceAll('throw tag', '// throw tag'), ['storage_busy'])).toBeUndefined()
})

it('signals costly discovery after distinct reads, without authorizing an edit or polluting history', async () => {
  const seen: Array<string | null | undefined> = []
  const script = [
    codingToolReply('read', 'read_file', { path: 'src/private-input.ts' }),
    codingToolReply('lookup', 'search_text', { query: 'absent example' }),
    codingToolReply('list', 'glob_files', { pattern: '**/*.py' }),
    codingToolReply('write', 'write_file', { path: 'new.ts', expectedHash: null, content: 'export const n=10' }),
    codingToolReply('finish', 'report_blocked', { reason: 'Done checking discovery guidance' }),
  ]
  const fixture = await codingHarnessFixture(
    async (input) => {
      seen.push(input.messages.at(-1)?.content)
      return script.shift() ?? codingToolReply('end', 'report_blocked', { reason: 'Unexpected request' })
    },
    'npm test',
    {},
    undefined,
    {
      userInstruction: 'Update fetchCustomer and keep customer_id for compatibility.',
      baselineFiles: {
        'src/private-input.ts': 'export function fetchCustomer(customer_id: string) { return "PRIVATE_TEXT" }',
      },
    },
  )
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    expect(seen).toHaveLength(5)
    const tip = JSON.parse(seen[3]!).devflowRuntimeState.discovery
    expect(tip).toMatchObject({ groups: 3, identifiersSeen: 2, identifiersRequested: 2, emptySearches: 2 })
    expect(JSON.stringify(tip)).not.toMatch(/PRIVATE_TEXT|private-input|fetchCustomer|customer_id/)
    for (const index of [1, 2, 4]) expect(JSON.parse(seen[index]!).devflowRuntimeState.discovery).toBeUndefined()
    const stored = await fixture.store.getNativeCodingSession('native-coding')
    expect(stored!.transcript.some((m) => m.content?.includes('identifiersSeen'))).toBe(false)
    expect(stored!.status).toBe('paused')
    expect(stored!.revisions).toHaveLength(0)
    const { discoveryGuidance } = await import('./native-coding-progress')
    const active = { ...stored!, progressReads: true as const, progressFingerprints: ['a', 'b', 'c'] }
    const visible = active.transcript.slice(
      0,
      active.transcript.findIndex((m) => m.role === 'assistant' && m.tool_calls?.some((c) => c.id === 'write')),
    )
    expect(discoveryGuidance(active, visible)).toMatchObject({ identifiersSeen: 2 })
    const masked = (content: string) =>
      visible.map((m) => (m.role === 'tool' && m.tool_call_id === 'read' ? { ...m, content } : m))
    for (const content of [
      '<persisted-output path=".devflow-output/a/b" />',
      JSON.stringify({ path: '.devflow-output/a/b', hash: 'a'.repeat(64), content: 'fetchCustomer' }),
      JSON.stringify({ error: 'rejected', content: 'fetchCustomer' }),
      JSON.stringify({ content: 'fetchCustomer' }),
    ])
      expect(discoveryGuidance(active, masked(content))).toBeUndefined()
    expect(discoveryGuidance({ ...active, objectiveVersion: 2 }, visible)).toBeUndefined()
    expect(
      discoveryGuidance({ ...active, progressNudge: { fingerprint: 'a', delivered: false } }, visible),
    ).toBeUndefined()
    expect(discoveryGuidance(active, [...visible, { role: 'user', content: 'change requested' }])).toBeUndefined()
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true })
  }
}, 20000)
