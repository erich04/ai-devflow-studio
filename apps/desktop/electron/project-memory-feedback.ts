import { createHash, randomUUID } from 'node:crypto'
import type { ProjectMemoryConfiguration, ProjectMemoryReview } from '@ai-devflow/shared'
import type { NativeCodingSession } from './native-coding-session'
import { expiredDuringRead, projectMemoryBindingDigest } from './project-memory-governance'

// A past citation is a clue for a replay, never a new fact, a score or an authority.
const citationDigest = (scope: string, id: string, fingerprint: string) =>
  createHash('sha256')
    .update(JSON.stringify([scope, id, fingerprint]))
    .digest('hex')

export function passingCitation(config: ProjectMemoryConfiguration, id: string, fingerprint: string) {
  if (!config.enabled || !config.feedback?.length || !/^[0-9a-f]{64}$/u.test(fingerprint)) return
  const citation = citationDigest(projectMemoryBindingDigest(config), id, fingerprint)
  const use = [...config.feedback].reverse().find((item) => item.citation === citation)
  const edited = config.changedMemories?.[id]
  if (
    use?.outcome !== 'passed' ||
    !Number.isFinite(Date.parse(use.recordedAt)) ||
    (edited && !(Date.parse(edited) < Date.parse(use.recordedAt)))
  )
    return
  return { citedOnPass: true as const, ...(use.regressionOnPass === true && { regressionOnPass: true as const }) }
}

function resolvedReference(session: NativeCodingSession, id: string, before = session.toolReceipts.length) {
  const found = (session.memoryReads ?? []).flatMap((read) => {
    if (
      !session.toolReceipts
        .slice(0, before)
        .some(
          (r) =>
            r.name === 'memory_search' &&
            r.id === read.toolCallId &&
            r.status === 'completed' &&
            !r.error &&
            r.objectiveVersion === session.objectiveVersion &&
            (r.result as { status?: unknown } | undefined)?.status === 'found',
        )
    )
      return []
    return read.references.filter((ref) => ref.id === id).map((ref) => ({ read, ref }))
  })
  const last = found.at(-1)
  return last &&
    found.every(
      (row) => row.ref.contentDigest === last.ref.contentDigest && row.read.scopeDigest === last.read.scopeDigest,
    )
    ? last
    : undefined
}
export function validateMemoryCitations(session: NativeCodingSession, ids: unknown) {
  if (ids === undefined) return
  if (
    session.parent ||
    session.privateAcceptanceFor ||
    !Array.isArray(ids) ||
    ids.length > 8 ||
    new Set(ids).size !== ids.length ||
    ids.some(
      (id) => typeof id !== 'string' || !/^pm-[a-zA-Z0-9_-]{1,100}$/.test(id) || !resolvedReference(session, id),
    )
  )
    throw Error('Only cite distinct memory_search results actually read for this objective')
}

/** Link the exact proposal to its independent checks. Model-declared use
 * is not causality. A pass is telemetry only. A failed check can hold
 * an item for review once the host is no longer trying to repair it. */
export function memoryFeedback(
  config: ProjectMemoryConfiguration,
  session: NativeCodingSession,
  now: string,
): ProjectMemoryConfiguration {
  const binding = session.binding
  if (
    !config.enabled ||
    !session.memoryReads?.length ||
    session.parent ||
    session.privateAcceptanceFor ||
    config.projectId !== session.localProjectId ||
    binding?.context.requestedBy !== config.ownerUserId ||
    binding.request.scope.localProjectId !== config.projectId ||
    binding.request.scope.userId !== config.ownerUserId
  )
    return config
  const scope = projectMemoryBindingDigest(config)
  const feedback = new Map((config.feedback ?? []).map((entry) => [entry.usage, entry]))
  const failed = new Map<string, string>()
  let appended = false
  const finished =
    ['completed', 'failed', 'cancelled', 'delivery_conflict'].includes(session.status) ||
    (session.status === 'paused' && session.pauseReason === 'independent_verification_repair_limit')
  for (const evidence of session.deliveryEvidence) {
    const check = evidence.result?.independentVerification
    if (
      !check ||
      !(
        (check.status === 'failed' && evidence.status === 'test_failed' && check.failedCriteria.length) ||
        (check.status === 'passed' &&
          ['technical_completed', 'verified_no_change'].includes(evidence.status) &&
          check.checkedCriteria.length &&
          !check.failedCriteria.length)
      )
    )
      continue
    const approved = binding.approvedVerification
    if (
      !session.independentVerification?.plans.some(
        (plan) => plan.digest === check.planDigest && plan.objectiveVersion === session.objectiveVersion,
      ) &&
      !(
        approved?.objectiveVersion === session.objectiveVersion &&
        approved.tests.digest === check.planDigest &&
        check.approvedTests?.revisionDigest === evidence.revisionDigest
      )
    )
      continue
    const revision = session.revisions.find(
      (r) => r.objectiveVersion === session.objectiveVersion && r.digest === evidence.revisionDigest,
    )
    if (!revision) continue
    const proposal = session.toolReceipts.findIndex((r) => {
      const result = r.result as { revisionId?: string; digest?: string } | undefined
      return (
        r.name === 'propose_changeset' &&
        r.status === 'completed' &&
        !r.error &&
        r.objectiveVersion === revision.objectiveVersion &&
        result?.revisionId === revision.id &&
        result?.digest === revision.digest
      )
    })
    if (proposal < 0) continue
    const ids = session.toolReceipts[proposal]!.input.memoryRefs
    if (!Array.isArray(ids) || ids.length > 8 || new Set(ids).size !== ids.length) continue
    for (const id of ids) {
      if (typeof id !== 'string' || !/^pm-[a-zA-Z0-9_-]{1,100}$/.test(id)) continue
      const source = resolvedReference(session, id, proposal)
      if (
        !source?.ref.statementDigest ||
        source.read.scopeDigest !== scope ||
        expiredDuringRead(config, Date.parse(source.read.recalledAt))
      )
        continue
      const memoryId = id.slice(3)
      if (Date.parse(config.changedMemories?.[memoryId] ?? '') >= Date.parse(source.read.recalledAt)) continue
      const usage = createHash('sha256')
        .update(JSON.stringify([scope, session.id, evidence.id, id, source.ref.contentDigest]))
        .digest('hex')
      if (!feedback.has(usage)) {
        feedback.set(usage, {
          usage,
          outcome: check.status,
          recordedAt: now,
          ...(check.status === 'passed' &&
            binding.verifyRegression === true &&
            revision.regression?.runs === 4 && { regressionOnPass: true as const }),
          citation: citationDigest(scope, memoryId, source.ref.statementDigest),
        })
        appended = true
      }
      if (check.status === 'failed') failed.set(memoryId, source.ref.statementDigest)
      else if (failed.get(memoryId) === source.ref.statementDigest) failed.delete(memoryId)
    }
  }
  if (!appended && !(finished && failed.size)) return config
  const next: ProjectMemoryConfiguration = { ...config, feedback: [...feedback.values()].slice(-128) }
  if (finished && failed.size) {
    const reviews = new Map((config.reviews ?? []).map((r) => [r.id, r]))
    for (const [id, fingerprint] of failed) {
      const old = reviews.get(id)
      const review: ProjectMemoryReview = {
        id,
        version: (old?.version ?? 0) + 1,
        state: 'quarantined',
        reason: 'failed_check',
        reviewedAt: now,
        fingerprint,
        retired: [...new Set([...(old?.retired ?? []), fingerprint])],
      }
      reviews.set(id, review)
    }
    reviews.delete('devflow-essentials')
    next.reviews = [...reviews.values()]
    next.evidenceChangedAt = now
    next.evidenceRevision = randomUUID()
  }
  return next
}
