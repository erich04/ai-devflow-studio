// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { afterEach, expect, it, vi } from 'vitest'
import { CODING_MEMORY_RECALL_BUDGET, CONVERSATION_MEMORY_RECALL_BUDGET, splitRecallIntents } from '@ai-devflow/shared'
import { HindsightError, type HindsightClient, type HindsightMemory } from './hindsight-client'
import { createLocalStore, type LocalStore } from './local-store'
import { essentialsReview, reviewProjectMemory } from './project-memory-review'
import { createProjectMemoryRecall, fuseRecalledMemories, preferNearbyRevision, PROJECT_MEMORY_ESSENTIALS_ID, projectMemoryStatement } from './project-memory-recall'

const directories: string[] = []
const stores: LocalStore[] = []
afterEach(async () => {
  stores.splice(0).forEach((store) => store.close())
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})
const now = new Date().toISOString()
const memories: HindsightMemory[] = [
  { id: 'o1', type: 'observation', text: '删除任务前\n要二次确认。' },
  { id: 'f1', type: 'world', text: '撤销窗口为 5 秒，密钥 sk-abcdefghijklmnopqrstuvwxyz0123456789 已轮换。', occurredAt: '2026-10-20T08:00:00.000Z', documentId: 'conversation:c1' },
]

async function fixture(options: { transport?: boolean; reranker?: import('./project-memory-rerank').MemoryReranker } = {}) {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'devflow-project-memory-recall-')); directories.push(directory)
  const store = await createLocalStore({ dbPath: path.join(directory, 'db.sqlite') }); stores.push(store)
  await store.upsertProject({ id: 'project', name: 'Synthetic', path: directory, packageManager: 'pnpm', testCommand: 'pnpm test', createdAt: now, updatedAt: now })
  const owner = await store.resolveLocalProjectMemoryPrincipal('project')
  if (owner.status !== 'resolved') throw new Error('No principal')
  const config = await store.configureProjectMemory({ projectId: 'project', ownerUserId: owner.userId, enabled: true,
    endpoint: 'http://127.0.0.1:8890', encryptedApiKey: null, providerId: 'deepseek' })
  const client = { recallMemories: vi.fn(async (_bank: string, _input: { query: string; maxTokens: number }) => memories) }
  // These tests exercise query planning, fusion and revocation. Supply an
  // approved document for each synthetic primary hit. Fallback still uses
  // the local conversation and the real SQLite source lookup.
  const synthetic = new Map<string, import('@ai-devflow/shared').ProjectMemoryDocument>()
  const lookup = store.currentProjectMemorySources.bind(store)
  vi.spyOn(store, 'currentProjectMemorySources').mockImplementation(async (project, bank, ids) => [
    ...(await lookup(project, bank, ids)),
    ...ids.flatMap((id) => (synthetic.has(id) ? [synthetic.get(id)!] : [])),
  ])
  const backed = (item: HindsightMemory): HindsightMemory => {
    const documentId =
      'artifact:fixture-' +
      createHash('sha256')
        .update(JSON.stringify([item.id, item.text]))
        .digest('hex')
    synthetic.set(documentId, {
      id: documentId,
      documentId,
      occurredAt: now,
      sourceKind: 'artifact',
      payload: item.text,
      context: 'approved',
      tags: ['kind:design'],
    } as import('@ai-devflow/shared').ProjectMemoryDocument)
    return item.type === 'observation'
      ? { ...item, supports: [{ id: 'evidence-' + item.id, text: item.text, documentId }] }
      : { ...item, documentId }
  }
  const degraded: string[] = []
  const recall = createProjectMemoryRecall({ store, transportAvailable: options.transport ?? true,
    ...(options.reranker ? { reranker: options.reranker } : {}),
    client: async () => ({...client,recallMemories:async (...args:Parameters<typeof client.recallMemories>)=>
      (await client.recallMemories(...args)).map(backed)}) as unknown as HindsightClient, onDegraded: (reason) => degraded.push(reason) })
  return { store, config, owner: owner.userId, client, recall, degraded }
}

it('recalls the project bank with a bounded query and labels each memory', async () => {
  const { recall, client, config, owner } = await fixture()
  const result = await recall.recall({ projectId: 'project', userId: owner, query: `删除确认 ${'背景'.repeat(2_000)}`, budget: CODING_MEMORY_RECALL_BUDGET })
  // As many tokens as the caller's budget has bytes: never less text than the budget takes.
  expect(client.recallMemories).toHaveBeenCalledWith(config.bankId, expect.objectContaining({ maxTokens: 4_000 }))
  await recall.recall({ projectId: 'project', userId: owner, query: '删除', budget: CONVERSATION_MEMORY_RECALL_BUDGET })
  await recall.recall({ projectId: 'project', userId: owner, query: '删除', budget: { maxItems: 2, maxBytes: 300 } })
  await recall.search({ projectId: 'project', query: '删除', limit: 3 })
  expect(client.recallMemories.mock.calls.map((call) => (call as unknown as [string, { maxTokens: number }])[1].maxTokens)).toEqual([4_000, 2_000, 1_024, 4_096])
  const sent = (client.recallMemories.mock.calls[0] as unknown as [string, { query: string }])[1].query
  expect(new TextEncoder().encode(sent).byteLength).toBeLessThanOrEqual(1_500)
  expect(result).toEqual({ degraded: false, items: [
    { id: 'pm-o1', statement: '[observation] 删除任务前 要二次确认。', contentDigest: expect.stringMatching(/^sha256:/u) },
    { id: 'pm-f1', statement: expect.stringMatching(/^\[fact 2026-10-20，(\d+ 天前|今天)\] 撤销窗口为 5 秒/u), contentDigest: expect.stringMatching(/^sha256:/u) },
  ] })
  expect(result!.items[1]!.statement).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789')
})

it('stays out of the way when memory is off, belongs to someone else, or the transport is closed', async () => {
  const { recall, store, config, owner } = await fixture()
  const input = { projectId: 'project', userId: owner, query: '删除', budget: CODING_MEMORY_RECALL_BUDGET }
  expect(await recall.recall({ ...input, userId: 'someone-else' })).toBeNull()
  await expect(recall.assertCurrent({ projectId: 'project', userId: owner, ids: ['pm-o1'], recalledAt: new Date().toISOString() })).resolves.toBeUndefined()
  await store.configureProjectMemory({ ...config, enabled: false })
  expect(await recall.recall(input)).toBeNull()
  expect(await recall.search({ projectId: 'project', query: '删除', limit: 5 })).toBeNull()
  await expect(recall.assertCurrent({ projectId: 'project', userId: owner, ids: ['pm-o1'], recalledAt: new Date().toISOString() })).rejects.toThrow('turned off')
  const closed = await fixture({ transport: false })
  expect(await closed.recall.recall({ ...input, userId: closed.owner })).toBeNull()
})

it('degrades to no memory when Hindsight fails, and searches with a limit', async () => {
  const { recall, client, owner, degraded } = await fixture()
  client.recallMemories.mockRejectedValueOnce(new HindsightError('timeout'))
  expect(await recall.recall({ projectId: 'project', userId: owner, query: '删除', budget: CODING_MEMORY_RECALL_BUDGET }))
    .toEqual({ degraded: true, items: [] })
  expect(degraded).toEqual(['Hindsight timeout'])
  // The limit takes from the top of Hindsight's order.
  expect((await recall.search({ projectId: 'project', query: '撤销', limit: 1 }))?.items).toEqual([{ id: 'pm-o1', kind: 'observation', text: '删除任务前\n要二次确认。' }])
  const found = await recall.search({ projectId: 'project', query: '撤销', limit: 20 })
  expect(found?.items).toEqual([expect.objectContaining({ id: 'pm-o1' }),
    { id: 'pm-f1', kind: 'fact', date: '2026-10-20', text: expect.stringMatching(/^撤销窗口为 5 秒/u) }])
  expect(found?.items[1]?.text).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789')
  const controller = new AbortController(); controller.abort()
  client.recallMemories.mockRejectedValueOnce(new HindsightError('transport'))
  await expect(recall.search({ projectId: 'project', query: '撤销', limit: 5, signal: controller.signal })).rejects.toThrow()
})

it('formats a statement on one line with its kind, its day and how long ago that was', () => {
  const fact = { id: 'x', type: 'experience' as const, text: ' 用 pnpm\n安装依赖 ', occurredAt: '2026-10-21T00:00:00Z' }
  expect(projectMemoryStatement(fact, new Date('2026-10-31T23:30:00Z'))).toBe('[fact 2026-10-21，10 天前] 用 pnpm 安装依赖')
  expect(projectMemoryStatement(fact, new Date('2026-10-21T08:00:00Z'))).toBe('[fact 2026-10-21，今天] 用 pnpm 安装依赖')
  expect(projectMemoryStatement({ id: 'o', type: 'observation', text: '撤销窗口 15 秒。' }, new Date('2026-10-31T00:00:00Z'))).toBe('[observation] 撤销窗口 15 秒。')
})

it('keeps Hindsight order rather than re-ranking by shared words', async () => {
  const { recall, client, owner } = await fixture()
  client.recallMemories.mockResolvedValueOnce([
    { id: 'meaning', type: 'observation', text: '回归测试用 pnpm test:regression。' },
    { id: 'words', type: 'world', text: '怎么跑测试的问题以后再讨论。' },
  ])
  const result = await recall.recall({ projectId: 'project', userId: owner, query: '怎么跑测试？', budget: CONVERSATION_MEMORY_RECALL_BUDGET })
  expect(result?.items.map((item) => item.id)).toEqual(['pm-meaning', 'pm-words'])
})

it('treats memory recalled before an edit, a deletion or a clear as stale', async () => {
  const { recall, store, owner } = await fixture()
  const recalledAt = new Date(Date.now() - 1_000).toISOString()
  const check = (ids: string[]) => recall.assertCurrent({ projectId: 'project', userId: owner, ids, recalledAt })
  await expect(check(['pm-o1', 'pm-f1'])).resolves.toBeUndefined()
  await store.markProjectMemoryChanged('project', 'f1')
  await expect(check(['pm-o1'])).resolves.toBeUndefined()
  await expect(check(['pm-o1', 'pm-f1'])).rejects.toThrow('edited or deleted')
  // Emptying the knowledge pages records the essentials page a coding brief sent as changed.
  await expect(check(['pm-o1', 'pm-devflow-essentials'])).resolves.toBeUndefined()
  await store.markProjectMemoryChanged('project', PROJECT_MEMORY_ESSENTIALS_ID)
  await expect(check(['pm-o1', 'pm-devflow-essentials'])).rejects.toThrow('edited or deleted')
  // A later recall of the edited memory is current.
  await expect(recall.assertCurrent({ projectId: 'project', userId: owner, ids: ['pm-f1'], recalledAt: new Date(Date.now() + 1_000).toISOString() }))
    .resolves.toBeUndefined()
  await store.clearProjectMemory('project')
  await expect(check(['pm-o1'])).rejects.toThrow('cleared')
})

it('recalls each ask of a request beside the whole of it and takes their results in turn', async () => {
  const { recall, client, owner } = await fixture()
  const lists: Record<string, HindsightMemory[]> = {
    '撤销窗口和删除一样，注释按约定的语言写': [{ id: 'undo1', type: 'observation', text: '撤销窗口 15 秒。' }, { id: 'undo2', type: 'world', text: '撤销提示用 toast。' }],
    '撤销窗口和删除一样': [{ id: 'undo1', type: 'observation', text: '撤销窗口 15 秒。' }, { id: 'undo3', type: 'world', text: '撤销按钮在右侧。' }],
    '注释按约定的语言写': [{ id: 'comments', type: 'observation', text: '代码注释统一用英文。' }],
  }
  client.recallMemories.mockImplementation(async (_bank: string, input: { query: string }) => lists[input.query] ?? [])
  const result = await recall.recall({ projectId: 'project', userId: owner, query: '撤销窗口和删除一样，注释按约定的语言写',
    intents: ['撤销窗口和删除一样', '注释按约定的语言写', '撤销窗口和删除一样'], budget: CONVERSATION_MEMORY_RECALL_BUDGET })
  // The whole request once, each distinct ask once; the second ask's memory comes second, not last.
  expect(client.recallMemories.mock.calls.map((call) => (call as unknown as [string, { query: string }])[1].query)).toEqual([
    '撤销窗口和删除一样，注释按约定的语言写', '撤销窗口和删除一样', '注释按约定的语言写'])
  expect(result!.items.map((item) => item.id)).toEqual(['pm-undo1', 'pm-comments', 'pm-undo2', 'pm-undo3'])
})

it('keeps the whole request\'s memory when an ask fails, and none when the whole request fails', async () => {
  const { recall, client, owner, degraded } = await fixture()
  client.recallMemories.mockImplementation(async (_bank: string, input: { query: string }) => {
    if (input.query === '注释按约定的语言写') throw new HindsightError('timeout')
    return memories
  })
  const partial = await recall.recall({ projectId: 'project', userId: owner, query: '撤销窗口，注释按约定的语言写',
    intents: ['撤销窗口要多久', '注释按约定的语言写'], budget: CODING_MEMORY_RECALL_BUDGET })
  expect(partial).toMatchObject({ degraded: false, items: [{ id: 'pm-o1' }, { id: 'pm-f1' }] })
  client.recallMemories.mockImplementation(async () => { throw new HindsightError('timeout') })
  expect(await recall.recall({ projectId: 'project', userId: owner, query: '撤销窗口', intents: ['撤销窗口要多久'], budget: CODING_MEMORY_RECALL_BUDGET }))
    .toEqual({ degraded: true, items: [] })
  expect(degraded.length).toBeGreaterThan(0)
})

async function confirmPage(store: LocalStore, client:unknown, page:import('./hindsight-client').HindsightMentalModel) {
  const configuration=(await store.getProjectMemoryConfiguration('project'))!
  const {expectedRevision}=essentialsReview(configuration,page)!
  await reviewProjectMemory({store,client:client as HindsightClient,configuration},{projectId:'project',memoryId:page.id,expectedRevision,action:'confirm'})
}
it('accepts only a reviewed rewrite after curation and drops a new automatic rewrite', async () => {
  const { recall, client, store, owner } = await fixture()
  const config = await store.markProjectMemoryChanged('project', PROJECT_MEMORY_ESSENTIALS_ID)
  const cleared = Date.parse(config.changedMemories![PROJECT_MEMORY_ESSENTIALS_ID]!)
  const page = { id: PROJECT_MEMORY_ESSENTIALS_ID, content: '- A rule', stale: false }
  const list = vi.fn<() => Promise<Array<typeof page & { refreshedAt?: string }>>>()
  Object.assign(client, { listMentalModels: list })
  const read = () => recall.conventions({ projectId: 'project', userId: owner, compact: true })
  list.mockResolvedValue([page]); expect(await read()).toBeNull()
  list.mockResolvedValue([{ ...page, refreshedAt: new Date(cleared).toISOString() }]); expect(await read()).toBeNull()
  list.mockResolvedValue([{ ...page, refreshedAt: new Date(cleared + 1000).toISOString() }])
  expect(await read()).toBeNull()
  await confirmPage(store,client,{...page,refreshedAt:new Date(cleared+1000).toISOString()})
  expect((await read())?.statement).toContain('A rule')
  list.mockResolvedValue([{ ...page, content:'another rule', refreshedAt:new Date(cleared+1100).toISOString() }])
  expect(await read()).toBeNull()
})

it('gives the coding brief the essentials page, whole lines within its limit, and nothing when it is empty or unavailable', async () => {
  const { recall, client, owner, store } = await fixture()
  const listMentalModels = vi.fn(async () => [
    { id: 'devflow-conventions', content: '## 约定\n- 很长的页面', stale: false },
    { id: 'devflow-essentials', content: `- 代码注释统一用英文\n- 样式用 CSS Modules，密钥 sk-abcdefghijklmnopqrstuvwxyz0123456789 不入库\n${'- 很长的规则说明\n'.repeat(400)}`, stale: false },
  ])
  Object.assign(client, { listMentalModels })
  await confirmPage(store,client,(await listMentalModels())[1]!)
  const item = await recall.conventions({ projectId: 'project', userId: owner })
  expect(item).toMatchObject({ id: 'pm-devflow-essentials', contentDigest: expect.stringMatching(/^sha256:/u) })
  expect(item!.statement.split('\n')[0]).toMatch(/^Project conventions that apply to every task/u)
  expect(item!.statement).toContain('- 代码注释统一用英文')
  expect(item!.statement).not.toContain('sk-abcdefghijklmnopqrstuvwxyz0123456789')
  expect(new TextEncoder().encode(item!.statement.slice(item!.statement.indexOf('\n') + 1)).byteLength).toBeLessThanOrEqual(2_500)
  expect(item!.statement.endsWith('- 很长的规则说明')).toBe(true)
  const compact = await recall.conventions({ projectId: 'project', userId: owner, compact: true })
  expect(Buffer.byteLength(compact!.statement)).toBeLessThanOrEqual(600)
  expect(compact!.statement).toContain('- 代码注释统一用英文')
  expect(compact!.statement.endsWith('- 很长的规则说明')).toBe(true)
  expect(compact!.contentDigest).not.toBe(item!.contentDigest)

  listMentalModels.mockImplementation(async () => [{ id: 'devflow-essentials', content: '  ', stale: false }])
  expect(await recall.conventions({ projectId: 'project', userId: owner })).toBeNull()
  listMentalModels.mockImplementation(async () => { throw new HindsightError('timeout') })
  expect(await recall.conventions({ projectId: 'project', userId: owner })).toBeNull()
  expect(await recall.conventions({ projectId: 'project', userId: 'someone-else' })).toBeNull()
})

it('discards a recall, search or conventions page when the bank rotates before the response', async () => {
  const { recall, client, store, owner } = await fixture()
  const rotate = async () => { await store.clearProjectMemory('project'); return memories }
  client.recallMemories.mockImplementation(rotate)
  const input = { projectId:'project', userId:owner, query:'撤销', budget:CODING_MEMORY_RECALL_BUDGET }
  expect(await recall.recall(input)).toEqual({ degraded:true, items:[] })
  expect(await recall.search({...input, limit:2})).toEqual({ degraded:true, items:[] })
  Object.assign(client, { listMentalModels:async () => {
    await rotate()
    return [{ id:PROJECT_MEMORY_ESSENTIALS_ID, content:'old rule', stale:false }]
  } })
  expect(await recall.conventions(input)).toBeNull()
})

it('deduplicates the actual UTF-8 query on the wire and splits one auxiliary allowance across all asks', async () => {
  const { recall, client, owner } = await fixture()
  const prefix = '🚢'.repeat(376)
  await recall.recall({ projectId: 'project', userId: owner, query: prefix + 'four',
    intents: [prefix + 'other', 'port', 'route', 'policy', 'out-of-budget'], budget: CODING_MEMORY_RECALL_BUDGET })
  const sent = client.recallMemories.mock.calls.map(call => call[1])
  expect(sent.map(item => item.query)).toEqual(['🚢'.repeat(375), 'port', 'route', 'policy'])
  expect(sent.map(item => item.maxTokens)).toEqual([4000, 1334, 1333, 1333])
  expect(sent.map(item => item.query).join('')).not.toContain('�')
})

it('does not bury an early per-intent answer under a long tail shared by unrelated questions', () => {
  const m = (id: string): HindsightMemory => ({ id, text: id, type: 'observation' })
  const tail = Array.from({ length: 30 }, (_, i) => m('shared-' + i))
  const revised = m('revised')
  const { memories } = fuseRecalledMemories([
    // The new value appeared at #4 and #2 in the archive workload. The
    // second language preference was much farther down both other lists.
    [m('overall'), m('timer'), m('original'), revised, ...tail, m('style')],
    [m('original'), revised, ...tail, m('style')],
    [m('language'), m('style'), ...tail],
  ])
  expect(memories.slice(0, 4).map(x => x.id)).toEqual(['overall', 'original', 'language', 'revised'])
})

it('preserves unique first hits before rank fusion, discounts repeats and rejects inconsistent revisions', async () => {
  const { recall, client, owner, config, store } = await fixture()
  const m = (id: string, text = id): HindsightMemory => ({ id, text, type: 'world' })
  const lists: Record<string, HindsightMemory[]> = {
    'combined': [m('all'), m('only'), m('shared'), m('old', 'unverified')],
    'path': [m('path'), m('shared'), m('copy', ' only '), m('old', 'revised')],
    'gateway': [m('rare'), m('noise'), m('noise'), m('noise'), m('noise')],
  }
  client.recallMemories.mockImplementation(async (_, { query }) => lists[query]!)
  const result = await recall.recall({ projectId: 'project', userId: owner, query: 'combined', intents: ['path', 'gateway'], budget: CONVERSATION_MEMORY_RECALL_BUDGET })
  expect(result?.items.map(item => item.id)).toEqual(['pm-all','pm-path','pm-rare','pm-shared','pm-only','pm-noise'])
  const stats = recall.lastRecall(config)
  expect(stats).toMatchObject({ queries: 3, tokenLimit: 4000, candidates: 13, uniqueItems: 6, conflictingIds: 1, fitItems: 4, failedQueries: 0 })
  expect(JSON.stringify(stats)).not.toMatch(/combined|gateway|unverified|pm-|revised/)
  expect(recall.lastRecall({ ...config, ownerUserId: 'different' })).toBeUndefined()
  expect(recall.lastRecall({ ...config, endpoint: 'http://127.0.0.1:9900' })).toBeUndefined()
  const cleared = await store.clearProjectMemory('project')
  expect(recall.lastRecall(cleared)).toBeUndefined()
})

it('measures partial retrieval independently from a primary failure and avoids sending credentials', async () => {
  const { recall, client, owner, config } = await fixture()
  client.recallMemories.mockRejectedValueOnce(new HindsightError('timeout'))
  const ask = () => recall.recall({ projectId: 'project', userId: owner,
    query: 'main sk-abcdefghijklmnopqrstuvwxyz0123456789', intents: ['subquestion'], budget: CONVERSATION_MEMORY_RECALL_BUDGET })
  expect(await ask()).toEqual({ degraded: true, items: [] })
  expect(client.recallMemories.mock.calls[0]![1].query).not.toContain('abcdefghijkl')
  expect(recall.lastRecall(config)).toMatchObject({ queries: 2, failedQueries: 1, primaryFailed: true, fitItems: 0 })
  client.recallMemories.mockResolvedValueOnce(memories).mockRejectedValueOnce(new HindsightError('timeout'))
  expect((await ask())?.degraded).toBe(false)
  expect(recall.lastRecall(config)).toMatchObject({ queries: 2, failedQueries: 1, primaryFailed: false, fitItems: 2 })
})

it('lets a nearby explicit revision precede an old single fact without hiding the original evidence', async () => {
  const { recall, client, owner } = await fixture()
  const query = 'How many jobs can a worker accept?'
  const old = { id: 'then', type: 'world' as const, text: 'A worker accepts 2 jobs', occurredAt: '2020-01-01T00:00:00Z' }
  const changed = { id: 'now', type: 'observation' as const, text: 'Workers now accept 4 jobs, replacing the original limit of 2.' }
  const result = async (q = query, first: HindsightMemory = old, second: HindsightMemory = changed) => {
    client.recallMemories.mockResolvedValue([first, second])
    const selected = await recall.recall({ projectId: 'project', userId: owner, query: q, budget: CONVERSATION_MEMORY_RECALL_BUDGET })
    const searched = await recall.search({ projectId: 'project', query: q, limit: 2 })
    const ids = selected?.items.map(item => item.id)
    expect(searched?.items.map(item => item.id)).toEqual(ids)
    return ids
  }
  expect(await result()).toEqual(['pm-now', 'pm-then'])
  expect(await result('每页加载多少条任务？', { ...old, text: '每页 20 条' },
    { ...changed, text: '分页从早先的加载更多改为虚拟滚动，现在加载 50 条。' })).toEqual(['pm-now', 'pm-then'])
  expect(await result('What was the previous limit for jobs?')).toEqual(['pm-then', 'pm-now'])
  expect(await result('原来每次加载多少？', old, { ...changed, text: '加载改为 4 条。' })).toEqual(['pm-then', 'pm-now'])
  expect(await result(query, { ...old, occurredAt: new Date().toISOString() })).toEqual(['pm-then', 'pm-now'])
  expect(await result(query, old, { ...changed, text: 'Font color changed to green.' })).toEqual(['pm-then', 'pm-now'])
  expect(await result(query, old, { ...changed, text: 'A worker belongs to a pool.' })).toEqual(['pm-then', 'pm-now'])
  expect(await result(query, old, { ...changed, text: 'Worker timeout changed to 2 seconds.' })).toEqual(['pm-then', 'pm-now'])
  expect(await result('新超时是多少？', { ...old, text: '超时为 1200 ms' },
    { ...changed, text:'超时改为 3 秒。' })).toEqual(['pm-now','pm-then'])
})

it('keeps source details for literal identifiers and provenance requests within each existing allowance', async () => {
  const { recall, client, owner } = await fixture()
  await recall.recall({ projectId: 'project', userId: owner, query: '为什么不用 localStorage？',
    intents: ['当前约定是什么？', '请找出最初的证据'], budget: CODING_MEMORY_RECALL_BUDGET })
  await recall.search({ projectId: 'project', query: 'IndexedDB localStorage', limit: 8 })
  await recall.search({ projectId: 'project', query: 'Why did we change the policy?', limit: 8 })
  expect(client.recallMemories.mock.calls.map(([, args]) => ('preferObservations' in args ? args.preferObservations : true)))
    .toEqual([false, true, false, false, true])
  expect(client.recallMemories.mock.calls.slice(0, 3).map(([, args]) => args.maxTokens)).toEqual([4000, 2000, 2000])
})

it('uses a newer explicit replacement naming the old value even when the stale hit is an observation', () => {
  const old: HindsightMemory = { id: 'prior', type: 'observation', occurredAt: '2025-10-02', text: '重试超过 3 次后，界面提示同步失败。' }
  const revision: HindsightMemory = { id: 'new', type: 'observation', occurredAt: '2025-11-02', text: '同步重试策略改为 5 次，取代此前 3 次。' }
  const ask = '同步失败会重试几次？'
  expect(preferNearbyRevision(ask, [old, revision])).toEqual([revision, old])
  for (const other of [
    { ...revision, occurredAt: '2025-09-01' }, { ...revision, text: '同步延迟改为 3 毫秒。' },
    { ...revision, text: '同步重试方案改为 7 次。' }, { ...revision, text: '同步上传改为 5 次，取代此前 3 次。' },
  ]) expect(preferNearbyRevision(ask, [old, other])).toEqual([old, other])
  expect(preferNearbyRevision('为什么当时同步失败后只重试 3 次？', [old, revision])).toEqual([old, revision])
})

it('can promote a dated final decision referencing the same literal, without losing intervening candidates', () => {
  const old: HindsightMemory = { id: 'prior', type: 'world', occurredAt: '2025-10-02', text: '任务日期显示 YYYY-MM-DD' }
  const current: HindsightMemory = { id: 'new', type: 'observation', occurredAt: '2025-11-02', text: '日期显示规则最终定为 7 天内用相对时间，其余显示 YYYY-MM-DD。' }
  const noise: HindsightMemory = { id: 'another', type: 'world', text: '任务时间按 UTC 存储。' }
  const ask = '任务的日期怎么显示？'
  expect(preferNearbyRevision(ask, [old, noise, current])).toEqual([current, old, noise])
  expect(preferNearbyRevision(ask, [old, ...Array(6).fill(noise), current])[0]).toEqual(old)
})

it('keeps a similarly named setting with the same unit from taking over a specific key', async () => {
  const { recall, client, owner } = await fixture()
  for (const [key, other] of [
    ['agent.readTimeoutMs', 'agent.writeTimeoutMs'], ['api.request.duration', 'api.request.delay'],
    ['UPLOADER_RETRY_LIMIT', 'DOWNLOADER_RETRY_LIMIT'], ['cacheCapacity', 'cacheCapacityCold'],
    ['READ_TIMEOUT_MS', 'READ_TIMEOUT_MS_MAX'], ['gateway.retryTimeout', 'gateway.retryTimeoutMs'],
    ['server.task-queue-timeout', 'server.other-queue-timeout'], ['uploadTimeout', 'upLoadTimeOut'],
  ] as const) {
    const original: HindsightMemory = { id:'current', type:'world', text:'The gateway uses ' + key + ' = 2000 ms', occurredAt:'2025-01-01' }
    const sibling: HindsightMemory = { id:'sibling', type:'observation', text:'The gateway now uses ' + other + ' = 1500 ms.', occurredAt:'2025-11-01' }
    const newValue = { ...sibling, id:'revised', text:sibling.text.replace(other, key) }
    const query = 'What is the gateway ' + key + '?'
    expect(preferNearbyRevision(query, [original, sibling]), key).toEqual([original, sibling])
    expect(preferNearbyRevision(query, [original, newValue])[0]?.id, key).toBe('revised')
    client.recallMemories.mockResolvedValue([original, sibling])
    const brief = await recall.recall({ projectId:'project', userId:owner, query, budget: CODING_MEMORY_RECALL_BUDGET })
    const search = await recall.search({ projectId:'project', query, limit:1 })
    expect(brief?.items[0]?.id).toBe('pm-current')
    expect(search?.items.map(it => it.id)).toEqual(['pm-current'])
  }
})

it('checks exact literals for deeper replacements, mixed language and invalid dates', () => {
  const original: HindsightMemory = { id:'A', type:'world', occurredAt:'2025-01-01', text:'网关超时 A_WAIT 从前是 10 秒。' }
  const unrelated: HindsightMemory = { id:'B', type:'world', text:'另一个设置' }
  const changed: HindsightMemory = { id:'C', type:'observation', occurredAt:'2025-02-01', text:'网关超时 A_WAIT 从 10 秒改为 20 秒。' }
  const question = '网关超时 A_WAIT 怎么配置？'
  expect(preferNearbyRevision(question, [original, unrelated, changed])[0]?.id).toBe('C')
  for (const patch of [{ text:'网关超时 A_WAIT_BACKUP 从 10 秒改为 20 秒。' }, { occurredAt:'invalid' }, { occurredAt:'2999-02-01' }]) {
    const item = { ...changed, ...patch }
    expect(preferNearbyRevision(question, [original, item])[0]?.id).toBe('A')
    expect(preferNearbyRevision(question, [original, unrelated, item])[0]?.id).toBe('A')
  }
})

it('rescues one literal hit for a specific lookup while preserving evidence order and the recall allowance', async () => {
  const { recall, client, owner, config } = await fixture()
  const query = '网关的 relay.readTimeoutMs 当前值是多少？'
  const siblings = Array.from({ length:9 }, (_, i): HindsightMemory => ({
    id:'sibling-' + i, type:'world', text:'relay.readTimeoutMs_' + i + ' = 40 ms',
  }))
  const exact: HindsightMemory = { id:'match', type:'world', text:'relay.readTimeoutMs = 74 ms' }
  const more = { ...exact, id:'another', text:'relay.readTimeoutMs was 30 ms' }
  const hits = [...siblings, exact, more]
  client.recallMemories.mockResolvedValue(hits)
  const result = await recall.recall({projectId:'project', userId:owner, query, budget:CODING_MEMORY_RECALL_BUDGET})
  expect(client.recallMemories).toHaveBeenCalledTimes(1)
  expect(result?.items.map(t => t.id)).toEqual([exact, ...siblings, more].map(t => 'pm-' + t.id))
  expect(recall.lastRecall(config)).toMatchObject({ literalPromotions:1, revisionPromotions:0, fitItems:8 })
  const search = await recall.search({projectId:'project', query, limit:1})
  expect(search?.items.map(t => t.id)).toEqual(['pm-match'])
  expect(hits[0]).toBe(siblings[0])
  for (const ask of ['历史上 ' + query, 'Why did relay.readTimeoutMs change?', query + ' relay.writeTimeoutMs',
    'How did relay.readTimeoutMs work before?', 'relay.ReadTimeoutMs', 'X'.repeat(300) + ' ' + query, 'relay', 'readTimeoutMs']) {
    const found = await recall.search({projectId:'project', query:ask, limit:1})
    expect(found?.items[0]?.id, ask).toBe('pm-sibling-0')
  }
  client.recallMemories.mockResolvedValue([...siblings, ...siblings, exact])
  expect((await recall.search({projectId:'project', query, limit:1}))?.items[0]?.id).toBe('pm-sibling-0')
})

it('never reinstates conflicting memory identities by promoting an exact key', async () => {
  const { recall, client, owner } = await fixture()
  const a: HindsightMemory = { id:'shared', type:'world', text:'PRICE_FLOOR = 1' }
  const b = { ...a, text:'PRICE_FLOOR = 2' }
  client.recallMemories.mockResolvedValueOnce([memories[0]!, a]).mockResolvedValueOnce([b])
  const result = await recall.recall({ projectId:'project', userId:owner, query:'What is PRICE_FLOOR?', intents:['PRICE_FLOOR'], budget:CODING_MEMORY_RECALL_BUDGET })
  expect(result?.items.map(i => i.id)).toEqual(['pm-o1'])
})

it('chooses consolidated settings for bare identifiers, preserving explicit evidence requests', async () => {
  const { recall, client } = await fixture()
  for (const query of ['relay.readTimeoutMs', '  downloadGraceMs ', 'QUEUE_BACKOFF_MAX',
    'api.wait.initial', '为什么不用 localStorage？', 'relay.readTimeoutMs 来源', 'UPLOAD_MS DOWNLOAD_MS', '`downloadGraceMs`']) {
    await recall.search({ projectId:'project', query, limit:1 })
  }
  const options = client.recallMemories.mock.calls.map(([, input]) => 'preferObservations' in input ? input.preferObservations : true)
  expect(options).toEqual([true, true, true, true, false, false, false, false])
})

it('accepts only explicit, scoped standing agreements, and invalidates replaced and cleared versions even after a restart', async () => {
  const { store, config, owner, recall, client } = await fixture()
  const { standingEditor } = await import('./project-memory-store')
  const subject = { projectId: config.projectId, userId: owner }
  const input = { projectId: config.projectId, expectedRevision: standingEditor(config).revision, confirm: 'user-authored' as const,
    text: '先列验收条件，接着给风险。每段用日文。' }
  expect(await recall.standing(subject)).toBeNull()
  const first = await store.setStandingAgreement(input)
  const original = (await recall.standing(subject))!
  expect(original.statement).toBe(input.text)
  expect(await recall.standing({ ...subject, userId: 'other' })).toBeNull()
  const check = () => recall.assertCurrent({ ...subject, recalledAt: new Date().toISOString(), ids: [original.id] })
  await check()
  await expect(store.setStandingAgreement(input)).rejects.toThrow(/变化/)
  await store.configureProjectMemory({ ...config, providerId: 'another' })
  expect(await recall.standing(subject)).toEqual(original)
  expect(client.recallMemories).not.toHaveBeenCalled()
  const edited = await store.setStandingAgreement({ ...input, expectedRevision: standingEditor(first).revision, text: '不列风险，只写验收条件。' })
  await expect(check()).rejects.toThrow()
  const reopened = await createLocalStore({ dbPath: path.join(directories.at(-1)!, 'db.sqlite') }); stores.push(reopened)
  expect((await reopened.getProjectMemoryConfiguration('project'))?.standingAgreement).toEqual(edited.standingAgreement)
  const next = (await recall.standing(subject))!
  expect(next.statement).toBe('不列风险，只写验收条件。')
  await store.clearProjectMemory('project')
  expect(await recall.standing(subject)).toBeNull()
  await expect(recall.assertCurrent({ ...subject, recalledAt: new Date().toISOString(), ids: [next.id] })).rejects.toThrow()
  await expect(store.setStandingAgreement({ ...input, expectedRevision: standingEditor(edited).revision })).rejects.toThrow()
})

it('does not accept an agreement via normal configuration, another owner, oversize text, credentials or implicit confirmation', async () => {
  const { store, config } = await fixture()
  const { standingEditor } = await import('./project-memory-store')
  const { parseSetStandingAgreementInput } = await import('./ipc-contract')
  const input = { projectId: config.projectId, expectedRevision: standingEditor(config).revision, confirm: 'user-authored' as const, text: '先给代码片段' }
  expect(parseSetStandingAgreementInput(input)).toEqual(input)
  for (const extra of [{ text: '长'.repeat(267) }, { text: 'Authorization: Bearer ' + 'x'.repeat(42) },
    { text: 'x\u0000' }, { confirm: undefined }, { sourceId: 'tool' }, { text: '你好\u202e' }]) {
    expect(() => parseSetStandingAgreementInput({ ...input, ...extra })).toThrow()
  }
  const set = await store.setStandingAgreement(input)
  const other = await store.configureProjectMemory({ ...set, ownerUserId: 'other' })
  expect(other.standingAgreement).toBeUndefined()
  const original = await store.configureProjectMemory(set)
  expect(original.standingAgreement).toBeUndefined()
})

it('reranks a small redacted window only and keeps the complete tail in its previous order', async () => {
  const reranker = vi.fn(async (lanes: readonly { query: string; texts: readonly string[] }[]) =>
    lanes.map(lane => lane.texts.map((_,i) => i === 5 ? 1 : 0)))
  const { recall, client, config, owner } = await fixture({ reranker })
  const noise = Array.from({length:30},(_,i): HindsightMemory => ({ id:'n'+i,type:'world',
    text: i===5 ? '切换工作区默认快捷键是 Cmd+K。' : 'Key ' + i + ' sk-'+'a'.repeat(43)+' 文档'.repeat(300) }))
  client.recallMemories.mockResolvedValue(noise)
  const result = await recall.recall({projectId:'project',userId:owner,
    query:'前置说明'.repeat(48)+'\n切换工作区的快捷键是什么？',budget:CONVERSATION_MEMORY_RECALL_BUDGET})
  const ask=reranker.mock.calls[0]![0][0]!
  expect(ask.texts).toHaveLength(16)
  expect(ask.query).toContain('切换工作区')
  expect(Buffer.byteLength(ask.query)).toBeLessThanOrEqual(384)
  expect(ask.texts.every(text=>Buffer.byteLength(text)<=512)).toBe(true)
  expect(JSON.stringify(ask)).not.toContain('a'.repeat(32))
  expect(result?.items[0]?.id).toBe('pm-n5')
  expect(result?.items).toHaveLength(30)
  expect(result?.items.slice(16).map(item=>item.id)).toEqual(noise.slice(16).map(item=>'pm-'+item.id))
  expect(recall.lastRecall(config)).toMatchObject({ primaryStatus:'hits', rerankStatus:'reranked', rerankCandidates:16 })
})

it.each(['timeout','error','protocol','unavailable'] as const)('retains every first-pass item after reranker %s', async fault => {
  let childSignal: AbortSignal | undefined
  const { recall, client, config, owner } = await fixture({ reranker: async (_,signal) => {
    childSignal=signal
    if (fault==='timeout') return new Promise(()=>{})
    if (fault==='error') throw new Error('private error')
    if (fault==='unavailable') return null
    return [[Number.NaN]]
  } })
  const input={projectId:'project',userId:owner, query:'删除任务',budget:CONVERSATION_MEMORY_RECALL_BUDGET}
  const result=await recall.recall(input)
  expect(result?.degraded).toBe(false)
  expect(result?.items.map(item=>item.id)).toEqual(['pm-o1','pm-f1'])
  expect(client.recallMemories).toHaveBeenCalledTimes(1)
  expect(recall.lastRecall(config)).toMatchObject({primaryStatus:'hits',
    rerankStatus: fault==='timeout'?'rerank_timeout':fault==='unavailable'?'rerank_skipped':'rerank_failed'})
  expect(JSON.stringify(recall.lastRecall(config))).not.toContain('private')
  if(fault==='timeout') expect(childSignal?.aborted).toBe(true)
})

it('distinguishes empty and timed-out first passes from a secondary timeout, and propagates user cancellation', async () => {
  const controller = new AbortController()
  const reranker = vi.fn(async () => { controller.abort(); return new Promise<null>(()=>{}) })
  const { recall, config, client, owner } = await fixture({reranker})
  const input={projectId:'project',userId:owner, query:'导入',budget:CONVERSATION_MEMORY_RECALL_BUDGET,signal:controller.signal}
  client.recallMemories.mockResolvedValueOnce([]).mockRejectedValueOnce(new HindsightError('timeout'))
  expect(await recall.recall(input)).toEqual({items:[],degraded:false})
  expect(recall.lastRecall(config)).toMatchObject({primaryStatus:'empty',rerankStatus:'rerank_skipped'})
  expect(await recall.recall(input)).toEqual({items:[],degraded:true})
  expect(recall.lastRecall(config)).toMatchObject({primaryStatus:'timeout',rerankStatus:'rerank_skipped'})
  expect(reranker).not.toHaveBeenCalled()
  await expect(recall.recall(input)).rejects.toMatchObject({name:'AbortError'})
})

it('preserves a code-key hit and a historical question regardless of later scores',async()=>{
  const reranker=vi.fn(async()=>[[0,1]])
  const { recall, client, owner }=await fixture({reranker})
  client.recallMemories.mockResolvedValue([{id:'old',type:'world',text:'PRICE_FLOOR is 50.'},{id:'alt',type:'world',text:'A different price is 10.'}])
  for(const query of ['PRICE_FLOOR','What was the original price?']){
    const result=await recall.recall({projectId:'project',userId:owner,query,budget:CODING_MEMORY_RECALL_BUDGET})
    expect(result?.items[0]?.id).toBe('pm-old')
  }
  expect(reranker).not.toHaveBeenCalled()
})

it('retains a long brief and pairs it with one standalone question without expanding the intent or token ceiling', async () => {
  const { planMemoryRecall } = await import('./project-memory-recall')
  const budget = CONVERSATION_MEMORY_RECALL_BUDGET
  const question='成员离开组织后缓存怎么处理？'
  const long='Verify all the files and scenarios. '.repeat(35)+'\n'+question
  const asks=planMemoryRecall(long,[],budget)
  expect(asks.map(ask=>ask.query)).toEqual([long,question])
  expect(planMemoryRecall(long,[question,'first','second','extra'],budget)).toHaveLength(4)
  expect(planMemoryRecall(long,['first','second','third'],budget).map(ask=>ask.query)).toEqual([long,'first','second','third'])
  expect(asks.reduce((n,ask)=>n+ask.maxTokens,0)).toBe(2*budget.maxBytes)
  expect(planMemoryRecall('任务简报\n'+question,[],budget)).toHaveLength(1)
  expect(planMemoryRecall(long+'\n还有什么问题？',[],budget)).toHaveLength(1)
})

it('skips reordering if initial search consumed the deadline, without losing already retrieved facts',async()=>{
  const reranker=vi.fn(async()=>[[0,1]])
  const { recall,config,client,owner }=await fixture({reranker})
  const start=performance.now()
  const clock=vi.spyOn(performance,'now').mockReturnValue(start)
  try{
    client.recallMemories.mockImplementation(async()=>{
      clock.mockReturnValue(start+4990)
      return memories
    })
    const result=await recall.recall({projectId:'project',userId:owner,query:'删除任务',budget:CODING_MEMORY_RECALL_BUDGET})
    expect(result?.items.map(item=>item.id)).toEqual(['pm-o1','pm-f1'])
    expect(reranker).not.toHaveBeenCalled()
    expect(recall.lastRecall(config)).toMatchObject({primaryStatus:'hits',rerankStatus:'rerank_skipped'})
  }finally{clock.mockRestore()}
})

it('spends a narrow budget on distinct answers without discarding a repeated record, its source, or a changed value', async () => {
  const { recall,client,owner } = await fixture({reranker:async lanes=>lanes.map(lane=>lane.texts.map(()=>0.6))})
  const text='Release status reports are generated at 16:00 for the entire operations team.'
  const rows=[text,'Build. '+text,'Notes. '+text,'Update. '+text,
    'Release status reports are generated at 18:00 for the entire operations team.',
    'Release status reports are emailed to the incident owner.']
  client.recallMemories.mockResolvedValue(rows.map((text,i)=>({id:'a'+i,text,type:'world'})))
  const result=await recall.recall({projectId:'project',userId:owner,query:'Release status reports',budget:CONVERSATION_MEMORY_RECALL_BUDGET})
  const ids=result!.items.map(item=>item.id)
  expect(ids.slice(0,4)).toEqual(expect.arrayContaining(['pm-a0','pm-a4','pm-a5']))
  expect(ids.slice().sort()).toEqual(rows.map((_,i)=>'pm-a'+i))
})

it('shares the remaining five-second budget with conventions and bounds even a stuck adapter', async () => {
  const {recall,config,owner,client}=await fixture()
  const listMentalModels=vi.fn(async()=>new Promise<never>(()=>{}))
  Object.assign(client,{listMentalModels})
  const target={projectId:'project',userId:owner}
  expect(await recall.conventions({...target,deadline:performance.now()-1})).toBeNull()
  expect(listMentalModels).not.toHaveBeenCalled()
  let transportSignal:AbortSignal|undefined
  client.recallMemories.mockImplementation(async(_,input)=>{
    transportSignal=(input as {signal?:AbortSignal}).signal
    return new Promise<never>(()=>{})
  })
  vi.useFakeTimers()
  try{
    const asking=recall.recall({...target,query:'快捷键',budget:CONVERSATION_MEMORY_RECALL_BUDGET})
    await vi.advanceTimersByTimeAsync(5100)
    expect(transportSignal?.aborted).toBe(true)
    expect(await asking).toEqual({items:[],degraded:true})
    expect(recall.lastRecall(config)).toMatchObject({primaryStatus:'timeout',rerankStatus:'rerank_skipped'})
  }finally{vi.useRealTimers()}
})

it('shares one 16-candidate reordering cap across intents while guarding the first hit from each intent',async()=>{
  const reranker=vi.fn(async (batch: readonly { texts:string[] }[])=>batch.map(l=>l.texts.map(()=>0)))
  const {recall,config,owner,client}=await fixture({reranker})
  client.recallMemories.mockImplementation(async(_,ask)=>Array.from({length:24},(_,i)=>({
    id:ask.query+'-'+i, text:ask.query+' evidence '+i, type:'world' as const,
  })))
  const result=await recall.recall({projectId:'project',userId:owner,query:'views',intents:['invoices','backups','payments'],budget:CODING_MEMORY_RECALL_BUDGET})
  expect(reranker.mock.calls[0]![0].map(lane=>lane.texts.length)).toEqual([6,5,5])
  expect(recall.lastRecall(config)).toMatchObject({queries:4,rerankCandidates:16})
  expect(result?.items.slice(0,4).map(item=>item.id)).toEqual(['pm-views-0','pm-invoices-0','pm-backups-0','pm-payments-0'])
  expect(result?.items.length).toBe(96)
})

it('binds a retrieval settings read to the active bank and drops results if it changed while reading', async () => {
  const { config, store } = await fixture()
  const memoryRetrieval = vi.fn(async (_bank: string) => ({ graph: true, reranking: false }))
  const port = createProjectMemoryRecall({
    store,
    transportAvailable: true,
    reranker: 'lexical',
    client: async () => ({ memoryRetrieval }) as unknown as HindsightClient,
  })
  const inspect = () => port.inspectRetrieval('project')
  await expect(inspect()).resolves.toEqual({ graph: true, reranking: false, local: 'lexical' })
  expect(memoryRetrieval).toHaveBeenCalledWith(config.bankId)
  memoryRetrieval.mockImplementationOnce(async () => {
    await store.configureProjectMemory({ ...config, enabled: false })
    return { graph: true, reranking: true }
  })
  await expect(inspect()).rejects.toThrow()
  await expect(inspect()).rejects.toThrow()
  expect(memoryRetrieval).toHaveBeenCalledTimes(2)
})

it('rejects a valid agreement revision after the active pairing expires, preserving both text and revision', async () => {
  const { store, config } = await fixture()
  const { standingEditor } = await import('./project-memory-store')
  const { projectMemoryPairingBinding } = await import('./project-memory-capture')
  const pairing = {
    localProjectId: config.projectId, projectId: 'team-project', organizationId: 'org', userId: 'member',
    authAccountId: 'account', role: 'member' as const, tokenId: 'session', createdAt: now, projectMemberships: [],
  }
  await store.saveDesktopPairingCredential(pairing, 'fixture')
  const paired = await store.configureProjectMemory({ ...config, ownerUserId: pairing.userId,
    pairingBinding: projectMemoryPairingBinding(pairing) })
  const input = { projectId: config.projectId, confirm: 'user-authored' as const,
    expectedRevision: standingEditor(paired).revision, text: '保留原始需求。' }
  const written = await store.setStandingAgreement(input)
  const expectedRevision = standingEditor(written).revision
  await store.saveDesktopPairingCredential({ ...pairing, expiresAt: new Date(Date.now() - 1000).toISOString() }, 'fixture')
  const current = async () => standingEditor((await store.getProjectMemoryConfiguration(config.projectId))!)
  expect(await current()).toEqual(standingEditor(written))
  for (const text of ['替换', '']) {
    await expect(store.setStandingAgreement({ ...input, text, expectedRevision })).rejects.toThrow('当前用户')
    expect(await current()).toEqual(standingEditor(written))
  }
})

async function discussionSearchFixture() {
  const { store, client, recall, config } = await fixture()
  const row = await store.recordProjectMemoryDocument(config, {
    documentId: 'conversation:c1',
    sourceId: 'c1',
    sourceKind: 'conversation',
    title: '验收',
    occurredAt: now,
    context: 'User and assistant messages',
    tags: ['source:conversation'],
    payload: JSON.stringify([
      { role: 'assistant', content: 'Invented-name' },
      { role: 'user', content: '筛选验收用例名称为 Only-local-942。筛选验收用例名称为 Filter-88。' },
    ]),
  })
  const at = new Date(Date.now() + 3_600_000).toISOString()
  const claim = await store.claimProjectMemoryDocument(at)
  expect(claim?.document.id).toBe(row?.id)
  await store.settleProjectMemoryDocument(row!.id, claim!.leaseToken, 'retained', at)
  const fact = {
    id: 'found',
    documentId: 'conversation:c1',
    type: 'world',
    text: '筛选验收用例名称为 Filter-88。',
  } as const
  const list = vi.fn(async (_bank: string, input: { type: string; signal?: AbortSignal }) => ({
    total: 2,
    items:
      input.type === 'world'
        ? [fact, { ...fact, id: 'foreign', text: '筛选验收用例 Wrong', documentId: 'conversation:c9' }]
        : [],
  }))
  Object.assign(client, { listMemories: list })
  const ask = (query = '筛选验收用例', signal?: AbortSignal) =>
    recall.search({ projectId: 'project', query, limit: 3, ...(signal ? { signal } : {}) })
  return { store, config, client, list, doc: row!, recall, ask }
}
it('uses valid remote facts from a retained source on timeout, preserving primary failure and hiding local payloads', async () => {
  const { client, list, ask, recall, config } = await discussionSearchFixture()
  client.recallMemories.mockRejectedValueOnce(new HindsightError('timeout'))
  const result = await ask()
  expect(result).toMatchObject({
    primary: 'timeout',
    fallback: 'hits',
    degraded: true,
    items: [{ id: 'pm-found', kind: 'fact' }],
  })
  expect(result?.items).toHaveLength(1)
  expect(result?.items[0]?.text).toContain('Filter-88')
  for (const [bank, input] of list.mock.calls) {
    expect(bank).toBe(config.bankId)
    expect(input.signal).toBeDefined()
    expect(input).not.toHaveProperty('query')
  }
  const stats = recall.lastSearch(config)
  expect(stats).toMatchObject({ primary: 'timeout', fallback: 'hits', returned: 1 })
  expect(JSON.stringify(stats)).not.toMatch(/Filter|筛选|Only-local|Invented/)
  expect(JSON.stringify(result)).not.toMatch(/Only-local|Invented|Wrong/)
})
it('reports a local exact user mention only to the owner and never converts discussion text to a recalled fact', async () => {
  const { client, list, ask, recall, config, store, doc } = await discussionSearchFixture()
  client.recallMemories.mockResolvedValue([])
  list.mockResolvedValue({ items: [], total: 0 })
  expect(await ask('Only-local-942')).toMatchObject({ primary: 'empty', fallback: 'empty', items: [] })
  expect(recall.lastSearch(config)).toMatchObject({ sourceMatch: true, returned: 0 })
  expect(JSON.stringify(await ask('Only-local-942'))).not.toMatch(/sourceMatch|Only-local|筛选/)
  await ask('Invented-name')
  expect(recall.lastSearch(config)?.sourceMatch).toBeUndefined()
  await store.forgetProjectMemoryDocument(config.projectId, doc.id)
  expect((await ask('Only-local-942'))?.items).toHaveLength(0)
  expect(recall.lastSearch(config)?.sourceMatch).toBeUndefined()
})
it('never lists fallback pages on policy errors or primary hits, and ignores unsupported queries', async () => {
  const { client, list, ask } = await discussionSearchFixture()
  client.recallMemories.mockRejectedValueOnce(new HindsightError('http', 403))
  expect(await ask()).toMatchObject({ primary: 'failed', fallback: 'unused', items: [] })
  expect((await ask())?.items).toHaveLength(2)
  client.recallMemories.mockResolvedValue([])
  expect((await ask('？'))?.items).toHaveLength(0)
  expect(list).not.toHaveBeenCalled()
})
it('revokes a retained source even if it is forgotten or edited while the fallback is in flight', async () => {
  const { client, list, ask, store, doc } = await discussionSearchFixture()
  client.recallMemories.mockResolvedValue([])
  const read = list.getMockImplementation()!
  list.mockImplementationOnce(async (...args) => {
    await store.forgetProjectMemoryDocument(doc.projectId, doc.id)
    return read(...args)
  })
  expect((await ask())?.items).toHaveLength(0)
})
it('cancels a blocked page request without logging the search text or returning a partial set', async () => {
  const { client, list, ask } = await discussionSearchFixture()
  const stop = new AbortController()
  client.recallMemories.mockResolvedValue([])
  list.mockImplementationOnce(async () => {
    stop.abort()
    return new Promise(() => {})
  })
  await expect(ask(undefined, stop.signal)).rejects.toMatchObject({ name: 'AbortError' })
})

it('does not merge votes for the same claim backed by different source revisions', () => {
  const fact = { id: 'item', text: 'Cache for 30 seconds.', type: 'world' as const, documentId: 'artifact:one' }
  const revision = { document: 'document', digest: 'a'.repeat(64), policy: 'test' }
  const proof = { id: 'source', text: fact.text, documentId: fact.documentId, revision }
  const a = { id: 'summary', text: fact.text, type: 'observation' as const, supports: [proof] }
  const b = { ...a, supports: [{ ...proof, revision: { ...revision, digest: 'b'.repeat(64) } }] }
  expect(
    fuseRecalledMemories([
      [a, fact],
      [b, { ...fact, revision }],
    ]),
  ).toEqual({ memories: [], conflictingIds: 2 })
  expect(fuseRecalledMemories([[a], [{ ...a }]]).memories).toEqual([a])
})

it.each([CONVERSATION_MEMORY_RECALL_BUDGET, CODING_MEMORY_RECALL_BUDGET])(
  'keeps the last question reachable after a nested call within $maxItems retrieved memories',
  async (budget) => {
    const { recall, client, owner } = await fixture()
    const last = '注释用什么语言'
    const middle = '保留 render(load(key, opts), fallback) 的接口'
    const query = '修复搜索联想。' + middle + '。' + last + '？'
    client.recallMemories.mockImplementation(async (_bank: string, input: { query: string }) => {
      if (input.query === last) return [{ id: 'language', type: 'observation' as const, text: '代码注释用英文。' }]
      return [{ id: 'search', type: 'observation' as const, text: '输入关键词后才显示联想结果。' }]
    })
    const result = await recall.recall({
      projectId: 'project',
      userId: owner,
      query,
      intents: splitRecallIntents(query),
      budget,
    })
    const requests = client.recallMemories.mock.calls.map(
      (call) => (call as unknown as [string, { query: string; maxTokens: number }])[1],
    )
    expect(requests.map((item) => item.query)).toEqual([query, '修复搜索联想', middle, last])
    expect(requests.slice(1).reduce((n, item) => n + item.maxTokens, 0)).toBe(requests[0]!.maxTokens)
    expect(result!.items.map((item) => item.id)).toContain('pm-language')
    expect(result!.items.length).toBeLessThanOrEqual(budget.maxItems)
  },
)
