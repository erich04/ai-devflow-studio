import assert from 'node:assert/strict'
import type { ProjectMemoryConfiguration } from '../packages/shared/src/index'
import type { LocalStore } from '../apps/desktop/electron/local-store'

/** Give an isolated harness the matching local outbox of the preloaded synthetic bank. */
export async function bindFixtureDecision(
  store: LocalStore,
  config: ProjectMemoryConfiguration,
  id: string,
  content: string,
  at = new Date().toISOString(),
) {
  const row = await store.recordProjectMemoryDocument(config, {
    documentId: 'artifact:' + id,
    sourceId: id,
    sourceKind: 'artifact',
    title: id,
    payload: content,
    context: 'Approved fixture requirements',
    tags: ['kind:design'],
    occurredAt: at,
    notBefore: at,
  })
  const claim = await store.claimProjectMemoryDocument(at)
  assert(row && claim?.document.id === row.id)
  await store.settleProjectMemoryDocument(row.id, claim.leaseToken, 'retained', at)
}
