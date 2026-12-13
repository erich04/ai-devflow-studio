import { createHash } from 'node:crypto'
import {
  redactSensitiveText,
  type ProjectMemoryConfiguration,
  type ProjectMemoryItem,
  type ProjectMemoryReview,
  type ProjectMemoryTarget,
  type ReviewProjectMemoryInput,
  type UpdateProjectMemoryInput,
} from '@ai-devflow/shared'
import type { LocalStore } from './local-store'
import type { HindsightMemory, HindsightClient, HindsightMentalModel } from './hindsight-client'
import { exactAssignment, memoryFingerprint } from './project-memory-governance'
import { currentKnowledgePageText, emptyKnowledgePages, knowledgePageModelId } from './project-memory-service'
import { activeProjectMemoryConfiguration } from './project-memory-capture'

export type ProjectMemoryReviewInput =
  | ReviewProjectMemoryInput
  | (UpdateProjectMemoryInput & { action: 'correct' })
  | (ProjectMemoryTarget & { action: 'delete' })
type Context = { store: LocalStore; configuration: ProjectMemoryConfiguration; client: HindsightClient }

/** Bind the editor to the displayed version and the local bank, never the list offset. */
export function reviewRevision(config: ProjectMemoryConfiguration, item: HindsightMemory) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        config.projectId,
        config.bankId,
        config.endpoint,
        config.pairingBinding,
        config.evidenceRevision,
        config.updatedAt,
        config.changedMemories?.[item.id],
        item.id,
        item.type,
        item.documentId,
        item.text,
      ]),
    )
    .digest('hex')
}
export function reviewPresentation(
  config: ProjectMemoryConfiguration,
  item: HindsightMemory,
): Pick<ProjectMemoryItem, 'expectedRevision' | 'review'> {
  const entry = config.reviews?.find((e) => e.id === item.id)
  const expectedRevision = reviewRevision(config, item)
  if (!entry) return { expectedRevision }
  const { state, reason, version, reviewedAt, expiresAt } = entry
  return {
    expectedRevision,
    review: {
      state,
      reason,
      version,
      reviewedAt,
      ...(expiresAt ? { expiresAt } : {}),
      changed: entry.fingerprint !== memoryFingerprint(item.text),
      expired: !!expiresAt && !(Date.parse(expiresAt) > Date.now()),
    },
  }
}
const validForMs = 30 * 86400_000
const essentialsId = knowledgePageModelId('essentials')
/** Hindsight pages aggregate multiple sources without item-level provenance. Only
 * an explicitly reviewed content version may be injected into a prompt. */
export function essentialsReview(config: ProjectMemoryConfiguration, page: HindsightMentalModel | undefined) {
  if (!page || page.id !== essentialsId || page.stale || !currentKnowledgePageText(config, page).trim()) return
  const text = JSON.stringify([page.refreshedAt ?? null, page.content])
  const fingerprint = createHash('sha256').update(text).digest('hex')
  const entry = config.reviews?.find((r) => r.id === essentialsId)
  const approved =
    entry?.state === 'confirmed' &&
    entry.fingerprint === fingerprint &&
    !!entry.expiresAt &&
    Date.parse(entry.expiresAt) > Date.now()
  const expectedRevision = reviewRevision(config, { id: essentialsId, type: 'observation', text })
  return {
    fingerprint,
    expectedRevision,
    approved,
    ...(approved && entry.expiresAt ? { expiresAt: entry.expiresAt } : {}),
  }
}
async function reviewEssentials({ store, configuration, client }: Context, input: ProjectMemoryReviewInput) {
  if (input.action !== 'confirm' && input.action !== 'quarantine') throw Error('知识页需通过重新整理更新。')
  const page = (await client.listMentalModels(configuration.bankId)).find((p) => p.id === essentialsId)
  const current = essentialsReview(configuration, page)
  if (!current || current.expectedRevision !== input.expectedRevision) throw Error('知识页已更新，请重新核对。')
  const previous = configuration.reviews?.find((r) => r.id === essentialsId)
  const confirm = input.action === 'confirm'
  return store.saveProjectMemoryReview(configuration, {
    id: essentialsId,
    state: confirm ? 'confirmed' : 'quarantined',
    reason: 'owner',
    version: (previous?.version ?? 0) + 1,
    reviewedAt: new Date().toISOString(),
    fingerprint: current.fingerprint,
    retired: [],
    ...(confirm ? { expiresAt: new Date(Date.now() + validForMs).toISOString() } : {}),
  })
}

export async function reviewProjectMemory({ store, configuration, client }: Context, input: ProjectMemoryReviewInput) {
  const { projectId, memoryId, expectedRevision, action } = input
  const stale = () => new Error('记忆、归属或来源已经变化，请刷新后重试。')
  if (configuration.projectId !== projectId || !configuration.enabled) throw stale()
  if (memoryId === essentialsId) return reviewEssentials({ store, configuration, client }, input)
  const item = await client.readMemory(configuration.bankId, memoryId)
  if (item.id !== memoryId || reviewRevision(configuration, item) !== expectedRevision) throw stale()
  if (item.type === 'observation' && action !== 'quarantine') throw Error('请核对归纳结果引用的来源事实。')
  const previous = configuration.reviews?.find((r) => r.id === item.id)
  const old = memoryFingerprint(item.text)
  const retired = new Set(previous?.retired)
  if (previous && previous.fingerprint !== old) retired.add(previous.fingerprint)
  if (action !== 'confirm') retired.add(old)
  const docs = item.documentId
    ? await store.currentProjectMemorySources(projectId, configuration.bankId, [item.documentId])
    : []
  const source = docs.find((d) => d.documentId === item.documentId)
  const document = source && { id: source.id, digest: source.submittedDigest ?? source.contentDigest }
  const approve = action === 'correct' || action === 'confirm'
  if (
    approve &&
    (!document ||
      (item.revision && (item.revision.document !== document.id || item.revision.digest !== document.digest)))
  )
    throw stale()
  const replacement = action === 'correct' ? input.text.trim() : item.text
  if (approve && (!replacement || redactSensitiveText(replacement).redacted)) throw Error('请先移除敏感内容。')
  const remote = action === 'correct' || action === 'delete'
  const reviewedAt = new Date().toISOString()
  const hold: ProjectMemoryReview = {
    id: memoryId,
    version: (previous?.version ?? 0) + 1,
    reason: remote ? 'pending' : 'owner',
    state: 'quarantined',
    fingerprint: old,
    retired: [...retired],
    reviewedAt,
    ...(document ? { document } : {}),
  }
  const assignment = exactAssignment(replacement)
  const final: ProjectMemoryReview = {
    ...hold,
    version: hold.version + (remote ? 1 : 0),
    reason: 'owner',
    state:
      action === 'delete'
        ? 'deleted'
        : action === 'correct'
          ? 'corrected'
          : action === 'confirm'
            ? 'confirmed'
            : 'quarantined',
    fingerprint: memoryFingerprint(replacement),
    ...(approve && assignment ? { assignment } : {}),
    ...(approve ? { expiresAt: new Date(Date.parse(reviewedAt) + validForMs).toISOString() } : {}),
  }
  if (!remote) return store.saveProjectMemoryReview(configuration, final)
  // Blocking the previous wording commits before the first outbound change.
  // A cancellation, crash or ambiguous network error leaves that hold in place.
  const held = await store.saveProjectMemoryReview(configuration, hold)
  try {
    if (action === 'delete')
      await client.invalidateMemory(configuration.bankId, memoryId, 'deleted by the user in DevFlow')
    else await client.updateMemory(configuration.bankId, memoryId, replacement)
  } catch {
    throw Error('本地已隔离。Hindsight 未确认变更，请刷新并核对远端记录。')
  }
  const saved = await store.saveProjectMemoryReview(held, final)
  const current = await activeProjectMemoryConfiguration(store, projectId)
  if (current?.bankId === saved.bankId && current.endpoint === saved.endpoint)
    await emptyKnowledgePages(store, projectId, client, saved.bankId)
  return saved
}
