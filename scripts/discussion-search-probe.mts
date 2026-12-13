// Verify the real /memories/list fallback through a temporary SQL.js project
// and an isolated Hindsight. No project files, saved settings or model keys.
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLocalStore } from '../apps/desktop/electron/local-store.ts'
import { createHindsightClient } from '../apps/desktop/electron/hindsight-client.ts'
import { createProjectMemoryRecall } from '../apps/desktop/electron/project-memory-recall.ts'
import { PROJECT_MEMORY_MISSIONS } from '../packages/shared/src/index.ts'
import { withIsolatedHindsight } from './disposable-hindsight.mts'

await withIsolatedHindsight(async ({ endpoint, imageId }) => {
  const path = await mkdtemp(join(tmpdir(), 'devflow-search-'))
  const store = await createLocalStore({ dbPath: join(path, 'db.sqlite') })
  try {
    const projectId = 'trial',
      now = new Date().toISOString()
    await store.upsertProject({
      id: projectId,
      name: 'Synthetic',
      path,
      packageManager: 'pnpm',
      testCommand: 'pnpm test',
      createdAt: now,
      updatedAt: now,
    })
    const principal = await store.resolveLocalProjectMemoryPrincipal(projectId)
    assert(principal.status === 'resolved')
    const config = await store.configureProjectMemory({
      projectId,
      ownerUserId: principal.userId,
      enabled: true,
      endpoint,
      providerId: 'none',
      encryptedApiKey: null,
    })
    const bank = config.bankId
    const client = createHindsightClient({ endpoint, timeoutMs: 30000 })
    const request = async (path: string, method: string, body: unknown) => {
      const r = await fetch(endpoint + '/v1/default/banks/' + bank + path, {
        method,
        signal: AbortSignal.timeout(60_000),
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      assert(r.ok, 'Hindsight ' + r.status)
      return (await r.json()) as { success?: boolean }
    }
    await client.configureMemoryBank(bank, PROJECT_MEMORY_MISSIONS)
    await request('/config', 'PATCH', {
      updates: {
        enable_observations: false,
        enable_auto_consolidation: false,
        enable_graph_retrieval: true,
        enable_reranking: true,
        retain_extraction_mode: 'chunks',
      },
    })
    const settings = await client.memoryRetrieval(bank)
    assert(settings.graph && settings.reranking)
    const fact = '标题编辑结束后，筛选验收用例的代号为 Lantern-472。'
    const item = await store.recordProjectMemoryDocument(config, {
      documentId: 'conversation:example',
      sourceId: 'example',
      sourceKind: 'conversation',
      title: '检索检查',
      context: 'Discussion',
      tags: ['source:conversation'],
      occurredAt: now,
      payload: JSON.stringify([
        { role: 'user', content: fact + ' 备用方案名仅见原文。' },
        { role: 'assistant', content: '未批准' },
      ]),
    })
    const claim = await store.claimProjectMemoryDocument(new Date().toISOString())
    assert(item && claim?.document.id === item.id)
    // Control exactly which content was extracted. This bypasses the asynchronous
    // extractor. It tests retrieval, not how well the extractor understands Chinese.
    const retained = await request('/memories', 'POST', {
      async: false,
      items: [{ document_id: item.documentId, content: fact, timestamp: now }],
    })
    assert(retained.success)
    await store.settleProjectMemoryDocument(item.id, claim.leaseToken, 'retained', new Date().toISOString())
    let mode: 'live' | 'hang' | 'empty' = 'live'
    let aborted = 0,
      reads = 0
    const adapter = createHindsightClient({
      endpoint,
      fetcher: async (url, init) => {
        if (String(url).endsWith('/memories/recall')) {
          if (mode === 'empty') return Response.json({ results: [] })
          if (mode === 'hang')
            return new Promise((_, reject) =>
              init?.signal?.addEventListener(
                'abort',
                () => {
                  aborted++
                  reject(Error('controlled stop'))
                },
                { once: true },
              ),
            )
        }
        if (String(url).includes('/memories/list?')) {
          assert(!new URL(String(url)).searchParams.has('q'))
          reads++
        }
        return fetch(url, init)
      },
    })
    const port = createProjectMemoryRecall({ store, transportAvailable: true, client: async () => adapter })
    const trials: (import('../packages/shared/src/index.ts').DiscussionSearchStats & {
      action: string
      pages: number
      recovered: boolean
    })[] = []
    async function ask(query: string, action: string) {
      const previous = reads
      const answer = await port.search({ projectId, query, limit: 3 })
      const active = await store.getProjectMemoryConfiguration(projectId)
      assert(active)
      const stats = port.lastSearch(active)
      assert(answer && stats && stats.elapsedMs < 5000)
      assert.equal(stats.returned, answer.items.length)
      const recovered = answer.items.some((row) => row.text.includes('Lantern-472'))
      assert(!JSON.stringify(answer).includes('备用方案名'))
      trials.push({ action, ...stats, pages: reads - previous, recovered })
      return { recovered, stats }
    }
    assert((await ask('筛选验收用例', 'control')).recovered)
    mode = 'hang'
    const lost = await ask('筛选验收用例', 'blocked-primary')
    assert.equal(aborted, 1)
    assert(lost.recovered && lost.stats.primary === 'timeout' && lost.stats.fallback === 'hits')
    mode = 'empty'
    const missing = await ask('备用方案名', 'missing-extraction')
    assert(!missing.recovered && missing.stats.sourceMatch && missing.stats.primary === 'empty')
    await store.forgetProjectMemoryDocument(projectId, item.id)
    // Deliberately leave the fact on the server to simulate asynchronous deletion.
    const forgotten = await ask('筛选验收用例', 'local-forget')
    assert(!forgotten.recovered && forgotten.stats.returned === 0 && !forgotten.stats.sourceMatch)
    console.log(JSON.stringify({ imageId, settings, aborted, trials }))
  } finally {
    store.close()
    await rm(path, { recursive: true, force: true })
  }
})
