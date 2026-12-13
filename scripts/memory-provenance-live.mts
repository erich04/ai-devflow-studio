import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { createLocalStore } from '../apps/desktop/electron/local-store.ts'
import { governRecalledMemories } from '../apps/desktop/electron/project-memory-governance.ts'
import { createProjectMemoryRecall } from '../apps/desktop/electron/project-memory-recall.ts'
import { ProjectMemoryService } from '../apps/desktop/electron/project-memory-service.ts'
import { reviewProjectMemory, reviewRevision } from '../apps/desktop/electron/project-memory-review.ts'
import { CODING_MEMORY_RECALL_BUDGET } from '../packages/shared/src/index.ts'
import type { HindsightClient } from '../apps/desktop/electron/hindsight-client.ts'

/** Used only inside the six-call disposable relay in memory-recovery-live. */
export async function exerciseProvenance(
  endpoint: string,
  client: HindsightClient,
  bind: (id: string) => void,
  output: (value: unknown) => void,
) {
  const dir = await mkdtemp(join(tmpdir(), 'memory-origin-'))
  const path = join(dir, 'demo.sqlite')
  let store = await createLocalStore({ dbPath: path })
  const projectId = 'synthetic',
    now = new Date().toISOString()
  const deadline = Date.now() + 200000
  // Avoid unrelated paid summaries in this run. The source outbox, extraction,
  // consolidation, curation and deletion are all the real implementations.
  const background = { ...client, ensureMentalModel: async () => {}, listMentalModels: async () => [] }
  const worker = () => new ProjectMemoryService({ store, client: async () => background })
  try {
    await store.upsertProject({
      id: projectId,
      name: 'Demo',
      path: dir,
      createdAt: now,
      updatedAt: now,
      testCommand: 'pnpm test',
      packageManager: 'pnpm',
    })
    const principal = await store.resolveLocalProjectMemoryPrincipal(projectId)
    assert(principal.status === 'resolved')
    const userId = principal.userId
    const configuration = await store.configureProjectMemory({
      projectId,
      ownerUserId: userId,
      endpoint,
      providerId: 'deepseek',
      enabled: true,
      encryptedApiKey: null,
    })
    const bank = configuration.bankId
    bind(bank)
    const source = await store.recordProjectMemoryDocument(configuration, {
      sourceId: 'cache',
      documentId: 'conversation:cache',
      sourceKind: 'conversation',
      title: 'Preview port',
      tags: ['source:conversation'],
      context: 'Preview settings',
      occurredAt: now,
      notBefore: now,
      payload: JSON.stringify([
        {
          role: 'user',
          content: 'The Atlas project decision is final. The local preview server must always use port 4781.',
          timestamp: now,
        },
        { role: 'assistant', content: 'We will use port 4789 for preview.', timestamp: now },
      ]),
    })
    assert(source)
    const service = worker()
    async function settle() {
      while (Date.now() < deadline) {
        await service.process()
        const state = (await store.listProjectMemoryDocuments(projectId))[0]
        assert(state && state.status !== 'failed' && !state.lastError, 'Source submission failed')
        if (state.status === 'retained') return
        await wait(1100)
      }
      throw Error('Source retain deadline')
    }
    async function idle() {
      while (Date.now() < deadline) {
        const counts = await client.consolidationStats(bank)
        assert(!counts.failed, 'Independent consolidation failed')
        if (!counts.active && !counts.pending) return
        await wait(1300)
      }
      throw Error('Consolidation deadline')
    }
    await settle()
    await idle()
    const ask = {
      query: 'Atlas project local preview server port',
      projectId,
      userId,
      budget: CODING_MEMORY_RECALL_BUDGET,
    }
    const port = () => createProjectMemoryRecall({ store, client: async () => client, transportAvailable: true })
    const raw = () => client.recallMemories(bank, { query: ask.query, maxTokens: 4000, preferObservations: false })
    const before = await raw()
    const adapter = port()
    const recalled = await adapter.recall(ask)
    const selected = await governRecalledMemories(store, configuration, before)
    const trace = async () => {
      const primary = await client.recallMemories(bank, { query: ask.query, maxTokens: 4000 })
      const describe = (
        m:
          | import('../apps/desktop/electron/hindsight-client.ts').HindsightMemory
          | import('../apps/desktop/electron/hindsight-client.ts').HindsightSourceFact,
      ) => ({
        sourceMatch: m.documentId === source.documentId,
        revisionMatch: m.revision?.document === source.id,
        version: m.revision?.policy,
        numberCount: (m.text.match(/[0-9]+/g) ?? []).length,
        sourceDate: m.text.includes(now.slice(0, 10)),
        dateMark: m.text.includes('When:'),
        exact: m.text.includes('4781'),
        digest: m.revision?.digest === source.contentDigest,
      })
      output({
        event: 'diagnosis',
        eligible: selected.items.length,
        sourceCount: (await store.currentProjectMemorySources(projectId, bank, [source.documentId])).length,
        primary: primary.map((m) => ({ ...describe(m), kind: m.type, support: m.supports?.map(describe) })),
        stats: adapter.lastRecall(configuration),
        inactive: !recalled,
      })
    }
    const page = await client.listMemories(bank, { type: 'world', offset: 0, limit: 40 })
    const observations = await client.listMemories(bank, { type: 'observation', offset: 0, limit: 40 })
    const old = page.items.find((m) => m.text.includes('4781'))
    const extracted = {
      facts: page.total,
      observations: observations.total,
      recallItems: before.length,
      bindings: before.filter((m) => m.revision?.document === source.id && m.revision?.digest === source.contentDigest)
        .length,
      linkedObservations: before.filter((m) => m.type === 'observation' && m.supports?.length).length,
      extractedCorrect: !!old,
      echoFound: [...before, ...page.items, ...observations.items].some((item) => item.text.includes('4789')),
      recalledCorrect: !!recalled?.items.some((item) => item.statement.includes('4781')),
    }
    output({ event: 'extracted', ...extracted })
    if (!extracted.recalledCorrect) await trace()
    assert(old && extracted.recalledCorrect && !extracted.echoFound)
    const updated = 'The Atlas project uses port 4793 for the local preview server.'
    await reviewProjectMemory(
      { configuration, store, client },
      {
        projectId,
        memoryId: old.id,
        action: 'correct',
        text: updated,
        expectedRevision: reviewRevision(configuration, old),
      },
    )
    await idle()
    const corrected = await port().recall(ask)
    const correction = {
      newVisible: !!corrected?.items.some((item) => item.statement.includes('4793')),
      oldVisible: !!corrected?.items.some((item) => item.statement.includes('4781')),
    }
    output({ event: 'correction', ...correction })
    assert(correction.newVisible && !correction.oldVisible)
    await service.shutdown()
    await store.forgetProjectMemoryDocument(projectId, source.id)
    await store.close()
    store = await createLocalStore({ dbPath: path })
    const remote = await raw()
    const local = await port().recall(ask)
    assert(remote.length > 0 && local && !local.degraded && !local.items.length)
    const cleanup = worker()
    await cleanup.recover()
    await cleanup.process()
    await cleanup.shutdown()
    const deleted = (await store.listProjectMemoryDocuments(projectId))[0]?.status === 'deleted'
    const remaining = await raw()
    output({
      event: 'erasure',
      remoteWhilePending: remote.length,
      visibleAfterRestart: local.items.length,
      deleted,
      remoteAfterDeletion: remaining.length,
    })
    assert(deleted && !remaining.length)
  } finally {
    await store.close()
    await rm(dir, { recursive: true, force: true })
  }
}
