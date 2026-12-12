// @vitest-environment node
import { contextEngineeringState } from './context-engineering-state'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { createOpenAiCompatibleAgentProvider, validateNativeHistory, type NativeConversationRequest, type NativeToolMessage } from '@ai-devflow/shared'
import { codingHarnessFixture } from './native-coding-test-fixture'
import { createLocalStore, type LocalStore } from './local-store'
import { NativeCodingLoop, type CodingLoopTools } from './native-coding-loop'
import { codingHistory } from './native-coding-context'
import { createNativeCodingSession, mutateNativeCodingSession, updateNativeCodingSession } from './native-coding-session'
import { WorkbenchConversationService } from './workbench-conversation-service'
import { firstPrefixMutation, nativeCacheDetector, nativeWirePrefix, PromptCacheBreakDetector } from './prompt-cache-break-detector'

/** Script only the upstream replies. Both callers use the real transport, store, query tools and prompt builders. */
async function endpoint(read: 'read_file' | 'repo_read', cacheReads: number[] = []) {
  const bodies: string[] = [], requests: NativeConversationRequest[] = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    bodies.push(Buffer.concat(chunks).toString())
    const n = bodies.length, done = n >= 3, name = done ? 'report_blocked' : read
    const content = done && read === 'repo_read' ? [{ type: 'text', text: 'Observed both file reads.' }]
      : [{ type: 'tool_use', id: 'step' + n, name, input: done ? { reason: 'Finished collecting evidence; waiting for review.' } : { path: 'value.ts' } }]
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ stop_reason: content[0]!.type === 'text' ? 'end_turn' : 'tool_use', content, usage: { input_tokens: 120, output_tokens: 12, cache_read_input_tokens: cacheReads[n - 1] ?? 8000 + n } }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing local port')
  const wire = createOpenAiCompatibleAgentProvider({ model: 'fixture', wireProtocol: 'anthropic_messages', apiKey: 'local', baseUrl: 'http://127.0.0.1:' + address.port })
  const provider = { ...wire, completeNativeConversation: async (input: NativeConversationRequest) => {
    requests.push(input)
    return wire.completeNativeConversation!(input)
  } }
  return { provider, close: async () => { server.close(); await once(server, 'close') }, assertStable() {
    expect(bodies).toHaveLength(3)
    const detector = new PromptCacheBreakDetector()
    const snapshots = requests.map((request, i) => {
      const wire = JSON.parse(bodies[i]!)
      expect(Buffer.from(wire.system)).toEqual(Buffer.from(JSON.parse(bodies[0]!).system))
      expect(Buffer.from(JSON.stringify(wire.tools))).toEqual(Buffer.from(JSON.stringify(JSON.parse(bodies[0]!).tools)))
      expect(wire.tools.some((tool: { name: string }) => tool.name === read)).toBe(true)
      const snapshot = detector.recordPreCall(read, nativeWirePrefix(provider.model, request, bodies[i]))
      expect(detector.evaluatePostCall(read, snapshot, 8001 + i)).toBeUndefined()
      return snapshot
    })
    expect(snapshots[1]!.prefixMessages.length).toBeGreaterThan(0)
    expect(firstPrefixMutation(snapshots[0]!, snapshots[1]!)).toBeUndefined()
    expect(firstPrefixMutation(snapshots[1]!, snapshots[2]!)).toBeUndefined()
    expect(requests[2]!.messages.filter(m => m.role === 'tool')).toHaveLength(2)
  } }
}

it('keeps the Native Coding system and actual authorized tool catalog byte-stable through repeated file reads', async () => {
  const api = await endpoint('read_file')
  const fixture = await codingHarnessFixture(api.provider.completeNativeConversation, undefined, { serializeNativeRequest: api.provider.serializeNativeRequest! })
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    api.assertStable()
  } finally {
    await fixture.executor.shutdown(); await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true }); await api.close()
  }
}, 20000)

const hostTime = '2021-01-01T00:00:00.000Z'
const codingTest = it.extend<{ store: LocalStore }>({
  store: async ({}, use) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'devflow-cache-sessions-'))
    const store = await createLocalStore({ dbPath: path.join(dir, 'db.sqlite') })
    try {
      await store.upsertProject({ id: 'project', name: 'fixture', path: dir, packageManager: 'npm', testCommand: '', createdAt: hostTime, updatedAt: hostTime })
      await use(store)
    } finally { await store.close(); await rm(dir, { recursive: true, force: true }) }
  },
})

async function seedSession(store: LocalStore, id: string, history: NativeToolMessage[] = []) {
  const session = createNativeCodingSession({ id, localProjectId: 'project', codingRunId: id, workflowRunId: 'workflow',
    nodeId: 'build', objective: 'Investigate ' + id, providerId: 'fixture', model: 'fixture', now: hostTime })
  session.limits.batchSteps = 1
  session.transcript.push(...history)
  expect(await store.saveNativeCodingSession(session, 0)).toBe(true)
}

function evidence(id: string): NativeToolMessage[] {
  return [
    { role: 'assistant', content: null, tool_calls: [{ type: 'function', id, function: { name: 'read_file', arguments: JSON.stringify({ path: id + '.ts' }) } }] },
    { role: 'tool', tool_call_id: id, content: ('Observation from ' + id + '\n').repeat(200) },
  ]
}

const noTools: CodingLoopTools = { definitions: [], effects: {}, execute: async () => { throw new Error('Unexpected tool') } }
const answer = (cacheReads = 10000) => Response.json({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Evidence received' } }],
  usage: { prompt_tokens: 14000, completion_tokens: 4, prompt_tokens_details: { cached_tokens: cacheReads } } })
const overflow = () => Response.json({ error: { code: 'context_length_exceeded' } }, { status: 400 })
const providerWith = (reply: () => Response) => createOpenAiCompatibleAgentProvider({
  model: 'fixture', apiKey: 'local', wireProtocol: 'chat_completions', fetcher: async () => reply(),
})

codingTest('preserves each session’s ready spans across a competing /compact save', async ({ store }) => {
  let conflicts = 0
  const loop = new NativeCodingLoop({ provider: providerWith(answer), tools: noTools, collapse: { enabled: true }, store: {
    getNativeCodingSession: id => store.getNativeCodingSession(id),
    async saveNativeCodingSession(next, version) {
      if (next.id === 'alpha' && next.compactions.length && !conflicts) {
        const prior = (await store.getNativeCodingSession(next.id))!
        const concurrent = updateNativeCodingSession(prior, prior.updatedAt, draft => { draft.transcript.push({ role: 'user', content: 'Concurrent clarification' }) })
        expect(await store.saveNativeCodingSession(concurrent, version)).toBe(true)
        conflicts++
      }
      return store.saveNativeCodingSession(next, version)
    },
  } })
  for (const id of ['alpha', 'beta']) await seedSession(store, id, evidence(id))
  await Promise.all(['alpha', 'beta'].map(id => loop.runBatch(id)))
  await new Promise<void>(resolve => setImmediate(resolve))
  for (const id of ['alpha', 'beta']) {
    const compacted = await loop.steer(id, { text: '/compact', id: 'compact-' + id })
    expect(compacted.compactions[0]?.projection?.receipt).toMatchObject({ collapsedSpansCommitted: 1, compactedToolResults: 0 })
    const history = codingHistory(compacted)
    expect(history[1]?.content).toContain(id + '.ts')
    if (id === 'alpha') expect(history.at(-1)?.content).toBe('Concurrent clarification')
    validateNativeHistory(history)
  }
  const recorded = contextEngineeringState.snapshot().recentReceipts.slice(0, 2)
  expect(recorded).toHaveLength(2)
  expect(new Set(recorded.map(receipt => receipt.sourceDigest)).size).toBe(2)
  expect(conflicts).toBe(1)
})

codingTest('uses live collapse settings across batches and returns the durable manual receipt once', async ({ store }) => {
  const previous = contextEngineeringState.contextCollapseEnabled
  const loop = new NativeCodingLoop({ store, provider: providerWith(answer), tools: noTools })
  const id = 'live-collapse'
  try {
    contextEngineeringState.setContextCollapseEnabled(false)
    await seedSession(store, id, evidence('first'))
    await loop.runBatch(id)
    contextEngineeringState.setContextCollapseEnabled(true)
    await loop.runBatch(id)
    await new Promise<void>(resolve => setImmediate(resolve))
    const receipt = await loop.compact(id)
    expect(receipt).toMatchObject({ mode: 'manual', collapsedSpansCommitted: 1, compactedToolResults: 0 })
    expect((await store.getNativeCodingSession(id))!.compactions.at(-1)?.projection?.receipt).toEqual(receipt)
    expect(contextEngineeringState.snapshot().recentReceipts[0]).toEqual(receipt)
    await expect(loop.compact(id)).rejects.toThrow('没有可压缩')
    expect((await store.getNativeCodingSession(id))!.compactions).toHaveLength(1)
  } finally { contextEngineeringState.setContextCollapseEnabled(previous) }
})

codingTest('refuses manual compaction while a writer is reserving its first step', async ({ store }) => {
  const id = 'reserving'
  await seedSession(store, id, evidence('read'))
  expect(await store.getCompactionSessionProjectId('coding', id)).toBe('project')
  let enterReservation!: () => void, releaseReservation!: () => void
  const entered = new Promise<void>(resolve => { enterReservation = resolve })
  const released = new Promise<void>(resolve => { releaseReservation = resolve })
  const host = { store, provider: providerWith(answer), tools: noTools }
  const loop = new NativeCodingLoop({ ...host, reserveRootStep: async () => { enterReservation(); await released; return true } })
  const batch = loop.runBatch(id)
  try {
    await entered
    const running = await store.getNativeCodingSession(id)
    expect(running).toMatchObject({ status: 'running', attempts: [], compactions: [], writer: { processId: process.pid } })
    await expect(loop.compact(id)).rejects.toThrow('Coding session is busy')
    // A separate loop sees only the durable writer, even if the owner has already paused.
    const peer = new NativeCodingLoop(host)
    await expect(peer.compact(id)).rejects.toThrow('Coding session is busy')
    expect(await store.getNativeCodingSession(id)).toEqual(running)
    await loop.pause(id)
    await expect(peer.compact(id)).rejects.toThrow('Coding session is busy')
  } finally {
    releaseReservation()
    await batch
  }
  await expect(loop.compact(id)).resolves.toMatchObject({ mode: 'manual', compactedToolResults: 1 })
})

codingTest('isolates overflow strikes and the open breaker from a healthy sibling session', async ({ store }) => {
  await seedSession(store, 'alpha')
  await seedSession(store, 'beta', evidence('beta-read'))
  let reply: () => Response = overflow
  const loop = new NativeCodingLoop({ store, provider: providerWith(() => reply()), tools: noTools })
  for (let strike = 1; strike <= 3; strike++) {
    if (strike > 1) {
      await loop.steer('alpha', { id: 'steer-' + strike, text: 'Investigate step ' + strike })
      await loop.resume('alpha')
    }
    expect((await loop.runBatch('alpha')).status).toBe('paused')
    if (strike === 2) {
      reply = answer
      expect((await loop.runBatch('beta')).status).toBe('ready')
      reply = overflow
    }
  }
  // Both now have enough removable evidence to recover from the same rejection.
  await mutateNativeCodingSession(store, 'alpha', draft => { draft.transcript.push(...evidence('alpha-read'), { role: 'user', content: 'Continue' }) })
  await loop.resume('alpha')
  const blocked = await loop.runBatch('alpha')
  expect(blocked.status).toBe('paused')
  expect(blocked.compactions).toHaveLength(0)
  const recovered = await loop.runBatch('beta')
  expect(recovered.status).toBe('ready')
  expect(recovered.compactions.at(-1)?.projection?.receipt.boundary).toBe('reactive_overflow')
  expect(contextEngineeringState.snapshot().recentReceipts[0]).toEqual(recovered.compactions.at(-1)?.projection?.receipt)
})

codingTest('releases a terminal session’s slot and evicts the least recently used of ten idle engines', async ({ store }) => {
  const loop = new NativeCodingLoop({ store, provider: providerWith(answer), tools: noTools, collapse: { enabled: true } })
  const compact = (id: string) => loop.steer(id, { id: 'compact', text: '/compact' })
  for (const id of ['oldest', 'next']) {
    await seedSession(store, id, evidence(id))
    await loop.runBatch(id)
  }
  await new Promise<void>(resolve => setImmediate(resolve))
  async function addIdle(slot: number) {
    const id = 'idle-' + slot
    await seedSession(store, id)
    await loop.runBatch(id)
  }
  for (let i = 2; i < 10; i++) await addIdle(i)
  await loop.cancel('idle-9')
  await addIdle(10)
  // The freed slot preserves the oldest buffer. Using it makes "next" the LRU.
  expect((await compact('oldest')).compactions[0]?.projection?.receipt.collapsedSpansCommitted).toBe(1)
  await addIdle(11)
  expect((await compact('next')).compactions[0]?.projection?.receipt).toMatchObject({ collapsedSpansCommitted: 1, compactedToolResults: 0, collapse: { rebuiltSpans: 1 } })
})

codingTest('detects the next warm drop after a manual boundary even when the host clock predates its receipt', async ({ store }) => {
  await seedSession(store, 'skew', evidence('large-log'))
  const alerts = vi.fn(), tokens = [14000, 10000, 6000]
  const loop = new NativeCodingLoop({ store, provider: providerWith(() => answer(tokens.shift()!)), tools: noTools,
    now: () => hostTime, cacheDetector: new PromptCacheBreakDetector({ onBreak: alerts }) })
  await loop.runBatch('skew')
  const compacted = await loop.steer('skew', { id: 'compact', text: '/compact' })
  expect(compacted.compactions[0]?.projection?.receipt.compactedToolResults).toBe(1)
  await loop.runBatch('skew')
  expect(alerts).not.toHaveBeenCalled()
  await loop.runBatch('skew')
  expect(alerts).toHaveBeenCalledTimes(1)
  expect(alerts).toHaveBeenCalledWith(expect.objectContaining({ previousCacheReadTokens: 10000, cacheReadTokens: 6000 }))
})

codingTest('appends successes and local argument errors in call order within a single tool batch', async ({ store }) => {
  const batch = [['first', 'objective', '{}'], ['bad', 'legacy_scalar', '"invalid"'], ['last', 'objective', '{}']] as const
  const calls = batch.map(([id, name, args]) => ({ id, type: 'function' as const, function: { name, arguments: args } }))
  await seedSession(store, 'mixed', [{ role: 'assistant', content: null, tool_calls: calls }])
  const tools: CodingLoopTools = { definitions: [
    { type: 'function', function: { name: 'objective', description: 'Read session objective', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } } },
    { type: 'function', function: { name: 'legacy_scalar', description: 'Historical scalar definition', parameters: { type: 'string' } } },
  ], effects: { objective: 'read', legacy_scalar: 'read' }, execute: async (_name, _args, { session }) => ({ objective: session.objective }) }
  const session = await new NativeCodingLoop({ store, provider: providerWith(answer), tools }).runBatch('mixed')
  const results = session.transcript.filter(m => m.role === 'tool')
  expect(results.map(m => m.tool_call_id)).toEqual(['first', 'bad', 'last'])
  expect(results.map(m => JSON.parse(m.content))).toEqual([{ objective: 'Investigate mixed' }, { error: 'Tool arguments must be a JSON object' }, { objective: 'Investigate mixed' }])
  expect(session.toolReceipts.map(r => r.id)).toEqual(['first', 'last'])
  validateNativeHistory(session.transcript)
})

it('keeps the conversation prefix through repository reads and detects a same-ms warm drop after /compact', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'devflow-prefix-'))
  const api = await endpoint('repo_read', [12000, 12000, 12000, 9000, 6000]), store = await createLocalStore({ dbPath: path.join(dir, 'db.sqlite') })
  const evaluated = vi.spyOn(nativeCacheDetector, 'evaluatePostCall')
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2024-01-01T00:00:00Z'))
  try {
    await writeFile(path.join(dir, 'value.ts'), 'export const value = 1\n')
    const projectId = 'prefix', stamp = new Date().toISOString()
    await store.upsertProject({ id: projectId, name: 'prefix', path: dir, packageManager: 'npm', testCommand: '', createdAt: stamp, updatedAt: stamp })
    const service = new WorkbenchConversationService({ store, nativeReadOnlyPilotEnabled: true, nativeConversationsEnabled: true,
      resolveProvider: async () => api.provider, changed: () => {}, loadKnowledge: async () => ({ projectId, indexedAt: stamp, contentHash: '', truncated: false, warnings: [], documents: [], entities: [], relations: [], chunks: [] }) })
    const id = (await service.command({ type: 'create', projectId, executor: 'native-tools' })).conversationId!
    await service.command({ type: 'send', projectId, conversationId: id, providerId: 'local', text: 'Read value.ts' })
    await service.settled(id)
    expect((await store.listWorkbenchConversations(projectId))[0]?.status).toBe('idle')
    // The service preserves inline-code spelling through its absolute-path redactor.
    await service.command({ type: 'send', projectId, conversationId: id, providerId: 'local', text: '`/compact`' })
    await service.settled(id)
    const [saved] = await store.listWorkbenchConversations(projectId)
    expect(saved?.status).toBe('idle')
    expect(JSON.parse(saved!.messages.at(-1)!.text)).toMatchObject({ mode: 'manual', boundary: 'manual_compact' })
    api.assertStable()
    for (const text of ['Review the compacted history', 'Continue the warm conversation']) {
      await service.command({ type: 'send', projectId, conversationId: id, providerId: 'local', text })
      await service.settled(id)
    }
    const afterBoundary = evaluated.mock.calls.slice(3)
    expect(afterBoundary.map(([, snapshot, tokens]) => [Boolean(snapshot.expectedCompaction), tokens])).toEqual([[true, 9000], [false, 6000]])
    expect(evaluated.mock.results.slice(3).map(r => r.value?.drop)).toEqual([undefined, 3000])
  } finally { vi.useRealTimers(); evaluated.mockRestore(); await store.close(); await api.close(); await rm(dir, { recursive: true, force: true }) }
}, 20000)

codingTest('reconstructs collapsible evidence after a process restart without running a warm-up model turn', async ({ store }) => {
  const id = 'reopened'
  await seedSession(store, id, evidence('restart-source'))
  const loop = new NativeCodingLoop({ store, provider: providerWith(() => { throw new Error('must not call the model') }), tools: noTools, collapse: { enabled: true } })
  const receipt = await loop.compact(id)
  expect(receipt).toMatchObject({ collapsedSpansCommitted: 1, compactedToolResults: 0, collapse: { rebuiltSpans: 1 } })
  const saved = (await store.getNativeCodingSession(id))!
  const view = codingHistory(saved)
  expect(view[1]?.content).toContain('read_history')
  expect(view[1]?.content).toContain('toolCallId')
  expect(view[1]?.content).toContain('restart-source.ts')
  expect(saved.transcript.slice(-2)).toEqual(evidence('restart-source'))
  await expect(loop.compact(id)).rejects.toThrow()
})
