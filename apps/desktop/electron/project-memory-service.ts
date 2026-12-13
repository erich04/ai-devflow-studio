import {
  PROJECT_KNOWLEDGE_PAGE_REFRESH_SECONDS, PROJECT_KNOWLEDGE_PAGES, PROJECT_MEMORY_MISSIONS, PROJECT_MEMORY_POLICY_VERSION,
  type ProjectKnowledgePageId, type ProjectMemoryConfiguration, type ProjectMemoryDocument,
} from '@ai-devflow/shared'
import { learningMaterial } from './project-memory-governance'
import { HindsightError, type HindsightClient, type HindsightMentalModel, type HindsightMentalModelDefinition } from './hindsight-client'
import type { ProjectMemoryClaim, ProjectMemorySettlement } from './project-memory-store'

export const knowledgePageModelId = (id: ProjectKnowledgePageId) => `devflow-${id}`
/** Hide a page from before local curation, even if the remote clear failed. */
export function currentKnowledgePageText(config: ProjectMemoryConfiguration, page: HindsightMentalModel | undefined): string {
  const clearedAt = config.changedMemories?.[knowledgePageModelId('essentials')]
  if (clearedAt && !(page?.refreshedAt && Date.parse(page.refreshedAt) > Date.parse(clearedAt))) return ''
  return page?.content ?? ''
}
/** Rewritten after consolidation, at most every six hours, editing only what changed; never reading other pages. */
export const KNOWLEDGE_PAGE_MODELS: readonly HindsightMentalModelDefinition[] = PROJECT_KNOWLEDGE_PAGES.map((page) => ({
  id: knowledgePageModelId(page.id), name: page.title, sourceQuery: page.query, maxTokens: page.maxTokens ?? 1_500,
  trigger: { mode: 'delta', refresh_after_consolidation: true, min_refresh_interval_seconds: PROJECT_KNOWLEDGE_PAGE_REFRESH_SECONDS,
    exclude_mental_models: true, budget: 'low' },
}))
const PAGE_WRITE_SPACING_MS = 10 * 60_000
const PAGE_FAILURE_PAUSE_MS = 60 * 60_000
/** Empties every knowledge page of a bank, without a model call, so none shows memory that was just removed. */
export async function clearKnowledgePages(client: HindsightClient, bankId: string): Promise<void> {
  const failures: unknown[] = []
  for (const page of KNOWLEDGE_PAGE_MODELS) {
    try { await client.clearMentalModel(bankId, page.id) }
    catch (error) { failures.push(error) }
  }
  if (failures.length) throw failures[0]
}

export type ProjectMemoryServiceStore = {
  markProjectMemoryChanged(projectId: string, memoryId: string): Promise<ProjectMemoryConfiguration>
  listProjectMemoryConfigurations(): Promise<ProjectMemoryConfiguration[]>
  listProjectMemoryDocuments(projectId?: string): Promise<ProjectMemoryDocument[]>
  completeProjectMemoryBankDeletion(projectId: string, bankId: string): Promise<void>
  claimProjectMemoryDocument(now: string, options?: { submit?: boolean }): Promise<ProjectMemoryClaim | null>
  settleProjectMemoryDocument(id: string, leaseToken: string, result: ProjectMemorySettlement, now: string, error?: string): Promise<void>
  recoverProjectMemoryDocuments(): Promise<void>
}
/**
 * Editing or forgetting memory empties the knowledge pages, so they never show what was removed.
 * Marked after the clear: a coding run that read the essentials page before it was emptied sees it
 * as changed and stops at its next check.
 */
export async function emptyKnowledgePages(store: Pick<ProjectMemoryServiceStore, 'markProjectMemoryChanged'>, projectId: string, client: HindsightClient, bankId: string): Promise<void> {
  try { await clearKnowledgePages(client, bankId) }
  catch { console.warn('[project-memory] Remote page clear failed; previous versions are hidden until refreshed.') }
  await store.markProjectMemoryChanged(projectId, knowledgePageModelId('essentials'))
}

export type ProjectMemoryServiceDependencies = {
  store: ProjectMemoryServiceStore
  client(configuration: ProjectMemoryConfiguration): Promise<HindsightClient>
  /**
   * False while Hindsight's model calls cannot reach DevFlow's relay: a retain sent now would
   * fail extraction and spend an attempt. Polls and deletions continue.
   */
  canSubmit?: () => boolean
  now?: () => string
}

/**
 * Background worker that sends captured documents to the project's Hindsight bank. Hindsight
 * extracts and consolidates them itself; nothing comes back for review (ADR 0030).
 */
export class ProjectMemoryService {
  private running: Promise<number> | null = null
  private stopping = false
  private readonly configuredBanks = new Set<string>()
  private readonly pagedBanks = new Set<string>()
  /** When this run of the app last asked Hindsight to write each empty page (`bank:page`). */
  private readonly pageWrites = new Map<string, number>()
  constructor(private readonly deps: ProjectMemoryServiceDependencies) {}
  private now(): string { return this.deps.now?.() ?? new Date().toISOString() }
  async recover(): Promise<void> { await this.deps.store.recoverProjectMemoryDocuments() }
  async shutdown(): Promise<void> { this.stopping = true; await this.running }
  process(limit = 4): Promise<number> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32) return Promise.reject(new Error('Invalid memory work limit'))
    if (this.stopping) return Promise.resolve(0)
    if (this.running) return this.running
    this.running = this.run(limit).finally(() => { this.running = null })
    return this.running
  }
  /** Banks of cleared generations. Until deleted they are never recalled; deletion is retried each cycle. */
  private async deletePendingBanks(): Promise<void> {
    for (const config of await this.deps.store.listProjectMemoryConfigurations()) {
      for (const bankId of config.pendingBankDeletions ?? []) {
        if (this.stopping) return
        try {
          await (await this.deps.client(config)).deleteBank(bankId)
          await this.deps.store.completeProjectMemoryBankDeletion(config.projectId, bankId)
        } catch { /* Hindsight unavailable: try again on the next cycle. */ }
      }
    }
  }
  private async configure(client: HindsightClient, bankId: string): Promise<void> {
    if (this.configuredBanks.has(bankId)) return
    await client.configureMemoryBank(bankId, PROJECT_MEMORY_MISSIONS)
    this.configuredBanks.add(bankId)
  }
  /**
   * Every enabled bank gets DevFlow's settings and knowledge pages, checked once per app run. The
   * settings cost nothing and also decide how fast recall is, so they do not wait for the relay.
   * Creating a page in a bank that already has memories writes it at once (a model call), so the
   * pages wait for the relay.
   */
  private async ensureBanks(): Promise<void> {
    const submit = this.deps.canSubmit?.() ?? true
    for (const config of await this.deps.store.listProjectMemoryConfigurations()) {
      if (this.stopping) return
      if (!config.enabled || this.pagedBanks.has(config.bankId) || (!submit && this.configuredBanks.has(config.bankId))) continue
      try {
        const client = await this.deps.client(config)
        await this.configure(client, config.bankId)
        if (!submit) continue
        for (const page of KNOWLEDGE_PAGE_MODELS) await client.ensureMentalModel(config.bankId, page)
        this.pagedBanks.add(config.bankId)
      } catch { /* Hindsight unavailable: try again on the next cycle. */ }
    }
  }
  /**
   * An empty page is written now, rather than at Hindsight's next scheduled rewrite hours later,
   * when memory changed after the page was last written: new pages once something is learned, and
   * pages that editing or forgetting memory emptied. Waits while a forgotten source is still being
   * deleted; asks at most once per page every ten minutes, and waits an hour after a failed rewrite.
   */
  private async writeEmptyPages(): Promise<void> {
    if (!(this.deps.canSubmit?.() ?? true)) return
    const documents = await this.deps.store.listProjectMemoryDocuments()
    for (const config of await this.deps.store.listProjectMemoryConfigurations()) {
      if (this.stopping) return
      const own = documents.filter((document) => document.bankId === config.bankId)
      const changes = [...Object.values(config.changedMemories ?? {}), ...own.flatMap((document) =>
        document.status === 'retained' && document.retainedAt ? [document.retainedAt]
          : document.status === 'deleted' && document.attempts > 0 ? [document.updatedAt] : [])]
      const changedAt = Math.max(...changes.map((time) => Date.parse(time)).filter(Number.isFinite))
      if (!config.enabled || !this.pagedBanks.has(config.bankId) || !Number.isFinite(changedAt) ||
          own.some((document) => document.status === 'delete_pending')) continue
      try {
        const client = await this.deps.client(config)
        const pages = new Map((await client.listMentalModels(config.bankId)).map((page) => [page.id, page]))
        const now = Date.parse(this.now())
        for (const page of KNOWLEDGE_PAGE_MODELS) {
          const current = pages.get(page.id)
          const key = `${config.bankId}:${page.id}`
          if (!current || currentKnowledgePageText(config, current).trim()) continue
          // A late remote write can land after a clear. Do not feed the hidden
          // value to a delta refresh, even when its timestamp equals the edit.
          const clearedAt = config.changedMemories?.[knowledgePageModelId('essentials')]
          const hidden = clearedAt && !(current.refreshedAt && Date.parse(current.refreshedAt) > Date.parse(clearedAt))
          if ((!hidden && current.refreshedAt && Date.parse(current.refreshedAt) >= changedAt) ||
              (current.failedAt && now - Date.parse(current.failedAt) < PAGE_FAILURE_PAUSE_MS) ||
              now - (this.pageWrites.get(key) ?? Number.NEGATIVE_INFINITY) < PAGE_WRITE_SPACING_MS) continue
          this.pageWrites.set(key, now)
          try {
            if (current.content.trim()) await client.clearMentalModel(config.bankId, page.id)
            await client.refreshMentalModel(config.bankId, page.id)
          } catch { /* Retry just this page after the write cooldown. */ }
        }
      } catch { /* Hindsight unavailable: try again on the next cycle. */ }
    }
  }
  private async run(limit: number): Promise<number> {
    await this.deletePendingBanks()
    await this.ensureBanks()
    await this.writeEmptyPages()
    let processed = 0
    for (; processed < limit && !this.stopping; processed++) {
      const claim = await this.deps.store.claimProjectMemoryDocument(this.now(), { submit: this.deps.canSubmit?.() ?? true })
      if (!claim) break
      try { await this.handle(claim) }
      catch (error) {
        // Never store raw transport errors or document text.
        await this.deps.store.settleProjectMemoryDocument(claim.document.id, claim.leaseToken, 'unknown', this.now(),
          error instanceof HindsightError ? error.message : 'project_memory_processing_failed')
      }
    }
    return processed
  }
  private async handle(claim: ProjectMemoryClaim): Promise<void> {
    const { document, config, leaseToken } = claim
    const settle = (result: ProjectMemorySettlement, error?: string) =>
      this.deps.store.settleProjectMemoryDocument(document.id, leaseToken, result, this.now(), error)
    const client = await this.deps.client(config)
    if (claim.action === 'delete') {
      // A retain still running could recreate the document after this delete; keep polling until it ends.
      const operation = document.attempts > 0 ? await client.operation(document.bankId, document.operationId) : 'not_found'
      await client.deleteDocument(document.bankId, document.documentId)
      const deleted = ['completed', 'failed', 'cancelled', 'not_found'].includes(operation)
      // A page rewritten before the document was gone may still contain it; empty the pages once more.
      // A coding run that sent such an essentials page stops at its next check.
      if (deleted && document.attempts > 0) {
        await clearKnowledgePages(client, document.bankId)
        if (document.bankId === config.bankId) await this.deps.store.markProjectMemoryChanged(document.projectId, knowledgePageModelId('essentials'))
      }
      await settle(deleted ? 'deleted' : 'unknown')
      return
    }
    if (claim.action === 'submit') {
      const material = learningMaterial(document)
      if (!material) return settle('excluded')
      try {
        await this.configure(client, document.bankId)
        await client.retainDocument(document.bankId, {
          documentId: document.documentId, operationId: document.operationId, content: material.content,
          context: material.context, timestamp: document.occurredAt, tags: document.tags,
          metadata: { df_document: document.id, df_source_kind: document.sourceKind, df_source_id: document.sourceId,
            df_digest: document.contentDigest, df_policy: PROJECT_MEMORY_POLICY_VERSION },
        })
      } catch (error) {
        // A rejected request was not accepted: count it, so a permanent rejection ends in `failed`.
        // A timeout or transport failure may have been received; it is polled, not resent.
        if (error instanceof HindsightError && error.code === 'http' && error.status !== undefined && error.status < 500) {
          await settle('retry', `hindsight_http_${error.status}`); return
        }
        throw error
      }
      await settle('pending')
      return
    }
    let marker:string|undefined
    const operation = await client.operation(document.bankId, document.operationId, value=>{ marker=value })
    await settle(operation === 'completed' ? 'retained' : operation === 'pending' || operation === 'processing' ? 'pending'
      : operation === 'not_found' ? 'resend' : 'retry', operation === 'failed' || operation === 'cancelled' ? (marker ?? `hindsight_operation_${operation}`) : undefined)
  }
}
