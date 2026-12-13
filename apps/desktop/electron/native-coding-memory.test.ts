// @vitest-environment node
import { rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import { codingHarnessFixture, codingToolReply } from './native-coding-test-fixture'
import { registerProjectMemoryRecall } from './coding-context'
import type { HindsightClient } from './hindsight-client'
import { createProjectMemoryRecall, projectMemoryIdentity, type ProjectMemoryRecallPort } from './project-memory-recall'
import { createLocalStore } from './local-store'
import { createNativeCodingExecutorV3 } from './native-coding-harness'
import { parseNativeCodingSession } from './native-coding-session'

const stop = () => codingToolReply('stop', 'report_blocked', { reason: 'Finished projected memory check' })
const cleanup = async (f: Awaited<ReturnType<typeof codingHarnessFixture>>) => {
  await f.executor.shutdown()
  await f.store.close()
  await rm(f.root, { recursive: true, force: true })
}
function memory() {
  const items = [
    projectMemoryIdentity({ id:'queue' }, 'The queue permits 14 jobs.'),
    projectMemoryIdentity({ id:'second' }, 'Do not attach this second item.'),
  ]
  return {
    scopeDigest: vi.fn(async () => '1'.repeat(64)),
    recall: vi.fn<ProjectMemoryRecallPort['recall']>(async () => ({ items, degraded: false })),
    assertCurrent: vi.fn<ProjectMemoryRecallPort['assertCurrent']>(async () => {}),
  }
}

it('offers search only on the bound project and stores the exact bounded evidence before sending it to the model', async () => {
  let turn = 0
  const port = memory()
  const seen: string[] = []
  const f = await codingHarnessFixture(async request => {
    seen.push(JSON.stringify(request.messages))
    if (++turn === 1 && request.tools.some(t => t.function.name === 'memory_search'))
      return codingToolReply('lookup', 'memory_search', { query:'Queue limit', limit:1 })
    return stop()
  })
  try {
    registerProjectMemoryRecall(f.store, port)
    await f.authorize()
    await f.executor.settled('coding')
    expect(port.recall).toHaveBeenCalledWith(expect.objectContaining({
      projectId:'project', userId:'user', query:'Queue limit', budget:{ maxItems:1, maxBytes:4000 }, signal:expect.any(AbortSignal),
    }))
    expect(seen[1]).toContain('14 jobs')
    expect(seen[1]).not.toContain('second item')
    const session = (await f.store.getNativeCodingSession('native-coding'))!
    expect(session.memoryReads).toMatchObject([{ scopeDigest:'1'.repeat(64), references:[{ id:'pm-queue' }] }])
    expect(JSON.stringify(session.memoryReads)).not.toContain('14 jobs')
    expect(JSON.stringify((await f.get()).snapshot.messages)).not.toContain('14 jobs')
    expect(port.assertCurrent).toHaveBeenCalledWith(expect.objectContaining({ ids:['pm-queue'] }))
    expect(() => parseNativeCodingSession({ ...session, memoryReads: [], version: session.version+1 }, session)).toThrow()
  } finally { await cleanup(f) }
})

it('does not advertise memory access when the project is off', async () => {
  const names: string[] = []
  const f = await codingHarnessFixture(async request => {
    names.push(...request.tools.map(t => t.function.name))
    return stop()
  })
  try {
    await f.authorize()
    await f.executor.settled('coding')
    expect(names).toContain('read_history')
    expect(names).not.toContain('memory_search')
  } finally { await cleanup(f) }
})

it('does not send a racing recall to the model when the active bank changes', async () => {
  const port = memory()
  port.recall.mockImplementationOnce(async () => {
    port.scopeDigest.mockResolvedValue('2'.repeat(64))
    return { items: [projectMemoryIdentity({id:'stale'}, 'stale-from-other-bank')], degraded:false }
  })
  const seen: string[] = []
  const f = await codingHarnessFixture(async request => {
    seen.push(JSON.stringify(request.messages))
    return seen.length === 1 ? codingToolReply('lookup', 'memory_search', {query:'Which bank?'}) : stop()
  })
  try {
    registerProjectMemoryRecall(f.store, port)
    await f.authorize()
    await f.executor.settled('coding')
    expect(port.recall).toHaveBeenCalledOnce()
    expect(seen.join('')).not.toContain('stale-from-other-bank')
    expect(JSON.stringify(await f.store.getNativeCodingSession('native-coding'))).not.toContain('stale-from-other-bank')
  } finally { await cleanup(f) }
})

it.each(['other','edited','cleared','owner','offline'] as const)('rechecks searched memory after a real SQLite restart (%s)', async scenario => {
  const seen: string[] = []
  const client = { recallMemories: vi.fn(async () => [{ type:'world', id:'queue-limit', documentId:'artifact:limit', text:'Only 14 jobs fit' }]) }
  const recall = (store: Awaited<ReturnType<typeof createLocalStore>>) => createProjectMemoryRecall({
    store, transportAvailable:true, client:async () => client as unknown as HindsightClient,
  })
  const f = await codingHarnessFixture(async request => {
    seen.push(JSON.stringify(request.messages))
    if (seen.length === 1) return codingToolReply('lookup', 'memory_search', {query:'What limit did we choose?'})
    return codingToolReply('pause-' + seen.length, 'report_blocked', { reason:'Wait for the next release window.' })
  })
  const dbPath = path.join(f.root,'local.sqlite')
  let closed = false
  try {
    const config=await f.store.configureProjectMemory({ projectId:'project', ownerUserId:'user', enabled:true,
      endpoint:'http://127.0.0.1:8890', encryptedApiKey:null, providerId:'deepseek' })
    const at=new Date().toISOString()
    const source=await f.store.recordProjectMemoryDocument(config,{documentId:'artifact:limit',sourceKind:'artifact',sourceId:'limit',
      title:'Limit',payload:'Only 14 jobs fit',context:'approved',tags:['kind:design'],occurredAt:at,notBefore:at})
    const claim=await f.store.claimProjectMemoryDocument(at)
    expect(claim?.document.id).toBe(source?.id)
    await f.store.settleProjectMemoryDocument(source!.id,claim!.leaseToken,'retained',at)
    registerProjectMemoryRecall(f.store, recall(f.store))
    await f.authorize()
    await f.executor.settled('coding')
    expect(seen[1]).toContain('Only 14 jobs fit')
    expect((await f.get()).snapshot.status).toBe('paused')
    await f.executor.shutdown()
    await f.store.close()
    closed = true
    const store = await createLocalStore({ dbPath })
    const executor = createNativeCodingExecutorV3({ store, root:path.join(f.root, 'harness'), configVersion:1, provider:f.provider })
    try {
      if (scenario === 'cleared') await store.clearProjectMemory('project')
      if (scenario === 'other' || scenario === 'edited')
        await store.markProjectMemoryChanged('project', scenario === 'other' ? 'unrelated' : 'queue-limit')
      if (scenario === 'owner')
        await store.configureProjectMemory({ projectId:'project', ownerUserId:'other-user', enabled:true,
          endpoint:'http://127.0.0.1:8890', encryptedApiKey:null, providerId:'deepseek' })
      if (scenario !== 'offline') registerProjectMemoryRecall(store, recall(store))
      const expectedVersion = (await store.getNativeCodingSession('native-coding'))!.version
      const resume = executor.harness!.command({ protocolVersion:2, type:'resume', codingRunId:'coding', commandId:'resume',
        expectedVersion }, async () => {})
      if (scenario === 'other') {
        await resume
        await executor.settled('coding')
        expect(seen).toHaveLength(3)
        expect(seen[2]).toContain('Only 14 jobs fit')
      } else {
        await expect(resume).rejects.toThrow('project_memory_stale')
        expect(seen).toHaveLength(2)
        const cancelled = await executor.harness!.command({ protocolVersion:2, type:'cancel', codingRunId:'coding', commandId:'stop',
          expectedVersion }, async () => {})
        expect(cancelled.snapshot.status).toBe('cancelled')
      }
      expect(client.recallMemories).toHaveBeenCalledOnce()
    } finally { await executor.shutdown(); await store.close() }
  } finally {
    if (closed) await rm(f.root, { recursive:true, force:true })
    else await cleanup(f)
  }
}, 20000)

it('limits remote work even when no memory matched and never sends an obvious secret to search', async () => {
  const port = memory()
  port.recall.mockResolvedValue({ items:[], degraded:false })
  let step = 0
  const f = await codingHarnessFixture(async () => {
    if (++step <= 5) return codingToolReply('lookup-' + step, 'memory_search', {query: step === 1
      ? 'token sk-' + 'x'.repeat(32) : 'Question ' + step })
    return stop()
  })
  try {
    registerProjectMemoryRecall(f.store, port)
    await f.authorize()
    await f.executor.settled('coding')
    expect(port.recall).toHaveBeenCalledTimes(3)
    expect(JSON.stringify(port.recall.mock.calls)).not.toContain('x'.repeat(32))
    const results = (await f.store.getNativeCodingSession('native-coding'))!.toolReceipts.map(item => item.result)
    expect(results[0]).toMatchObject({ status:'invalid_query' })
    expect(results[4]).toMatchObject({ status:'limit_reached' })
  } finally { await cleanup(f) }
}, 15000)

it('keeps usage but discards late model instructions when their memory was edited in flight', async () => {
  const port = memory()
  let step = 0
  const f = await codingHarnessFixture(async () => {
    if (++step === 1) return codingToolReply('lookup', 'memory_search', { query:'Queue limit' })
    port.assertCurrent.mockRejectedValue(new Error('private owner changed'))
    return codingToolReply('late', 'report_blocked', { reason:'stale in-flight response' })
  })
  try {
    registerProjectMemoryRecall(f.store, port)
    await f.authorize()
    await f.executor.settled('coding')
    const session = (await f.store.getNativeCodingSession('native-coding'))!
    expect(step).toBe(2)
    expect(session.status).toBe('paused')
    expect(session.pauseReason).toBe('project_memory_stale')
    expect(JSON.stringify(session.transcript)).not.toContain('stale in-flight response')
    expect(session.attempts.at(-1)).toMatchObject({ status:'completed',usage:{inputTokens:10,outputTokens:5} })
  } finally { await cleanup(f) }
})

it('builds the live memory comparison with the same V3 authority as the desktop runtime', async () => {
  const prompts: string[] = []
  const statement = '[observation] The setting relay.readWindow was changed to 24580 ms, replacing 4200 ms.'
  const f = await codingHarnessFixture(async request => {
    prompts.push(request.messages.map(m => m.content).join('\n'))
    return stop()
  }, 'npm test', {}, undefined, { memoryContext:[{ id:'pm-test-setting', statement, revision:1 }] })
  try {
    await f.authorize()
    await f.executor.settled('coding')
    expect(prompts[0]).toContain(statement)
    expect(prompts[0]).toContain('initial candidate-edit grant')
    expect(prompts[0]).not.toContain('Ask permission before bash')
  } finally { await cleanup(f) }
})

it('keeps prefix collisions and different casing out of a bare configuration search, with a natural-language fallback', async () => {
  const port = memory()
  const near = projectMemoryIdentity({id:'longer'}, '[fact] PUBLISH_DELAY_MS_MAX is 8051 ms')
  const other = projectMemoryIdentity({id:'lower'}, '[fact] publish_delay_ms changed')
  const exact = projectMemoryIdentity({id:'right'}, '[observation] PUBLISH_DELAY_MS 由 3612 毫秒改为 7121 毫秒')
  port.recall.mockResolvedValueOnce({items:[near, other], degraded:false})
    .mockResolvedValueOnce({items:[near, other, exact], degraded:false})
    .mockResolvedValueOnce({items:[near], degraded:false})
  const seen: string[] = []
  const f = await codingHarnessFixture(async request => {
    seen.push(JSON.stringify(request.messages))
    if (seen.length > 3) return stop()
    const query = ['PUBLISH_DELAY_MS', 'PUBLISH_DELAY_MS', 'What is related to PUBLISH_DELAY_MS?'][seen.length - 1]!
    return codingToolReply('lookup-' + seen.length, 'memory_search', {query, limit:1})
  })
  try {
    registerProjectMemoryRecall(f.store, port)
    await f.authorize()
    await f.executor.settled('coding')
    const session = (await f.store.getNativeCodingSession('native-coding'))!
    const queries = session.toolReceipts.filter(x => x.name === 'memory_search')
    expect(queries.map(q => q.result)).toMatchObject([
      { status:'empty', items:[] },
      { status:'found', items:[{id:'pm-right'}] },
      { status:'found', items:[{id:'pm-longer'}] },
    ])
    expect(seen[1]).not.toContain('8051')
    expect(seen[2]).toContain('7121')
    expect(seen[2]).not.toContain('8051')
    expect(seen[3]).toContain('8051')
    expect(session.memoryReads?.flatMap(read => read.references.map(ref => ref.id))).toEqual(['pm-right','pm-longer'])
  } finally { await cleanup(f) }
})

it('flags a source key whose only recalled match is a different setting, without disclosing the memory in the file result', async () => {
  const statement = '[fact] PUBLISH_DELAY_MS_MAX was changed from 3612 to 8051.'
  const seen: string[] = []
  const f = await codingHarnessFixture(async request => {
    seen.push(request.messages.map(m => m.content).join('\n'))
    if (seen.length === 1) return codingToolReply('inspect', 'read_file', {path:'settings.env',startLine:2})
    return stop()
  }, 'npm test', {}, undefined, {
    userInstruction:'Synchronize PUBLISH_DELAY_MS as discussed.',
    memoryContext:[{id:'pm-q', revision:1, statement}],
    baselineFiles:{'settings.env':'PUBLISH_DELAY_MS=1\nPUBLISH_DELAY_MS=2\nPUBLISH_DELAY_MS_MAX=3\npublish_delay_ms_max=4\nOTHER_COUNT=5\n'},
  })
  try {
    await f.authorize()
    await f.executor.settled('coding')
    const session = (await f.store.getNativeCodingSession('native-coding'))!
    const read = session.toolReceipts.find(r => r.name === 'read_file')
    expect(read?.result).toMatchObject({initialMemoryCheck:{kind:'similar_identifier_only',lines:[2,4]}})
    expect(seen[1]).toContain('similar_identifier_only')
    expect(JSON.stringify(read?.result)).not.toContain('8051')
    expect(JSON.stringify(read?.result)).not.toContain('pm-q')
    const snapshot = (await f.get()).snapshot
    expect(snapshot.memoryChecks).toEqual({total:1, items:[{
      kind:'similar_identifier_only', path:'settings.env',lines:[2,4],
      messageId:snapshot.messages.find(message => message.role === 'tool' && message.text.includes('similar_identifier_only'))?.id,
    }]})
    expect(snapshot.memoryChecks!.items[0]!.messageId).toMatch(/^message-\d+$/u)
  } finally { await cleanup(f) }
})

it('presents a duration mismatch at the whole-file read before an edit can be proposed', async () => {
  const statement = 'The approved value of worker.backoff is 6308 ms, replacing 17059 ms.'
  const seen: string[] = []
  const f = await codingHarnessFixture(async request => {
    seen.push(request.messages.map(m => m.content).join('\n'))
    return seen.length === 1 ? codingToolReply('inspect','read_file',{path:'pause.ts'}) : stop()
  }, 'npm test', {}, undefined, {
    userInstruction:'同步 pause.ts 中的毫秒值。', memoryContext:[{id:'pm-delay',revision:1,statement}],
    baselineFiles:{'pause.ts':'export const delay = 17509\n'},
  })
  try {
    await f.authorize()
    await f.executor.settled('coding')
    const session = (await f.store.getNativeCodingSession('native-coding'))!
    const result = session.toolReceipts.find(r => r.name === 'read_file')?.result
    expect(result).toMatchObject({initialMemoryCheck:{kind:'unmatched_duration',lines:[1]}})
    expect(seen[1]).toContain('unmatched_duration')
    expect(JSON.stringify(result)).not.toContain('17059')
    expect((await f.get()).snapshot.memoryChecks?.items[0]).toMatchObject({path:'pause.ts',kind:'unmatched_duration',lines:[1]})
  } finally { await cleanup(f) }
})

it('surfaces a complete integer only for a consistent exact-key lookup without granting any action', async () => {
  const port = memory()
  const setting = 'MINT_CACHE_TTL_S'
  const answer = (n: number) =>
    projectMemoryIdentity({ id: 'item' + n }, '[fact 2026-12-12，今天] ' + setting + ' = ' + n)
  const cases = [
    { query: setting, items: [answer(109)] },
    { query: setting, items: [answer(109), answer(10)] },
    { query: 'Explain ' + setting, items: [answer(109)] },
  ]
  const results: string[] = []
  const f = await codingHarnessFixture(async (request) => {
    const i = port.recall.mock.calls.length
    if (i) results.push(JSON.stringify(request.messages.at(-1)))
    const next = cases[i]
    return next ? codingToolReply('lookup' + i, 'memory_search', { query: next.query }) : stop()
  })
  try {
    port.recall.mockImplementation(async () => ({
      items: cases[port.recall.mock.calls.length - 1]!.items,
      degraded: false,
    }))
    registerProjectMemoryRecall(f.store, port)
    await f.authorize()
    await f.executor.settled('coding')
    expect(results).toHaveLength(3)
    expect(results[0]).toContain('citedInteger')
    expect(results[0]).toContain('pm-item109')
    expect(results[1]).not.toContain('citedInteger')
    expect(results[2]).not.toContain('citedInteger')
  } finally {
    await cleanup(f)
  }
})
