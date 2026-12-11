// @vitest-environment node
import { createServer } from 'node:http'
import { once } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { expect, it } from 'vitest'
import { createOpenAiCompatibleAgentProvider, type NativeConversationRequest } from '@ai-devflow/shared'
import { codingHarnessFixture } from './native-coding-test-fixture'
import { createLocalStore } from './local-store'
import { WorkbenchConversationService } from './workbench-conversation-service'
import { firstPrefixMutation, nativeWirePrefix, PromptCacheBreakDetector } from './prompt-cache-break-detector'

/** Script only the upstream replies. Both callers use the real transport, store, query tools and prompt builders. */
async function endpoint(read: 'read_file' | 'repo_read') {
  const bodies: string[] = [], requests: NativeConversationRequest[] = []
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    bodies.push(Buffer.concat(chunks).toString())
    const n = bodies.length, done = n === 3, name = done ? 'report_blocked' : read
    const content = done && read === 'repo_read' ? [{ type: 'text', text: 'Observed both file reads.' }]
      : [{ type: 'tool_use', id: 'step' + n, name, input: done ? { reason: 'Finished collecting evidence; waiting for review.' } : { path: 'value.ts' } }]
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ stop_reason: content[0]!.type === 'text' ? 'end_turn' : 'tool_use', content, usage: { input_tokens: 120, output_tokens: 12, cache_read_input_tokens: 8000 + n } }))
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

it('keeps the conversation prefix through real repository reads', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'devflow-prefix-'))
  const api = await endpoint('repo_read'), store = await createLocalStore({ dbPath: path.join(dir, 'db.sqlite') })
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
  } finally { await store.close(); await api.close(); await rm(dir, { recursive: true, force: true }) }
}, 20000)
