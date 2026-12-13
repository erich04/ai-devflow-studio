import { createHash } from 'node:crypto'
import {
  PROJECT_MEMORY_POLICY_VERSION,
  type ProjectMemoryConfiguration,
  type ProjectMemoryDocument,
} from '@ai-devflow/shared'
import type { HindsightMemory, HindsightSourceFact } from './hindsight-client'
import type { LocalStore } from './local-store'

export function projectMemoryBindingDigest(c: ProjectMemoryConfiguration) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        PROJECT_MEMORY_POLICY_VERSION,
        c.projectId,
        c.ownerUserId,
        c.pairingBinding,
        c.endpoint,
        c.bankId,
        c.generation,
        c.clearedAt,
        c.evidenceRevision,
      ]),
    )
    .digest('hex')
}

/** The outbox is a local activity record. Only this projection may be learned remotely. */
export function learningMaterial(document: ProjectMemoryDocument): { content: string; context: string } | null {
  const { payload, context, sourceKind, tags } = document
  if (sourceKind === 'conversation') {
    try {
      const messages: unknown = JSON.parse(payload)
      if (!Array.isArray(messages)) return null
      const users = messages.flatMap((message) =>
        message?.role === 'user' && typeof message.content === 'string' && message.content.trim()
          ? [
              {
                role: 'user',
                content: message.content,
                ...(typeof message.timestamp === 'string' && Number.isFinite(Date.parse(message.timestamp))
                  ? { timestamp: message.timestamp }
                  : {}),
              },
            ]
          : [],
      )
      return users.length
        ? {
            content: JSON.stringify(users),
            context:
              'User statements from a project discussion. Distinguish questions from decisions. Do not infer acceptance from a repeated claim.',
          }
        : null
    } catch {
      return null
    }
  }
  if (sourceKind === 'coding_run') {
    const tests = document.hostTests
    if (!tests || (!tests.passed && !tests.failed)) return null
    return {
      content: `DevFlow recorded ${tests.passed} passing and ${tests.failed} failing test commands in this coding run.`,
      context:
        'Host execution counts only. Passing commands do not establish an implementation rule or business acceptance.',
    }
  }
  if (
    sourceKind === 'artifact' &&
    !tags.some((tag) => ['kind:design', 'kind:acceptance', 'kind:clarification'].includes(tag))
  )
    return null
  if (sourceKind === 'legacy') return null
  return { content: payload, context }
}

type SourceStore = Pick<LocalStore, 'currentProjectMemorySources'>
const plain = (value: string) => value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim()
// Quotes tolerate case folding. A human decision cannot transfer to
// another identifier merely because it differs in capitalization.
export function memoryFingerprint(value: string) {
  const body = value.normalize('NFC').replace(/\s+/gu, ' ').trim()
  return createHash('sha256').update(body).digest('hex')
}
/** Deliberately narrow. Never infer equivalence from shared words, units or a key prefix. */
export function exactAssignment(text: string) {
  const statement = text.replace(/\s+\| When: \d{4}-\d{2}-\d{2}\s*$/u, '')
  const match =
    /^\s*([A-Za-z][A-Za-z0-9_.-]{1,127})\s*=\s*(-?\d{1,12}(?:\.\d{1,6})?|true|false)\s*(ms|s|seconds?|minutes?|hours?|MiB|GiB|%)?\s*[.。]?\s*$/u.exec(
      statement,
    )
  if (!match) return
  const token = (s: string) => createHash('sha256').update(s).digest('hex')
  return { key: token(match[1]!), value: token(JSON.stringify([match[2], match[3] ?? null])) }
}
export function resolveAssignments(items: readonly HindsightMemory[], config: ProjectMemoryConfiguration) {
  const reviewed = new Map(
    (config.reviews ?? []).flatMap((record) =>
      record.assignment && ['confirmed', 'corrected'].includes(record.state)
        ? [[record.assignment.key, record] as const]
        : [],
    ),
  )
  const values = new Map<string, Set<string>>()
  for (const item of items) {
    const assignment = exactAssignment(item.text)
    if (!assignment) continue
    const group = values.get(assignment.key) ?? new Set<string>()
    group.add(assignment.value)
    values.set(assignment.key, group)
  }
  return items.filter((item) => {
    const assignment = exactAssignment(item.text)
    if (!assignment) return true
    const decision = reviewed.get(assignment.key)
    if (decision) return decision.id === item.id && decision.assignment?.value === assignment.value
    return values.get(assignment.key)?.size === 1
  })
}

export function expiredDuringRead(config: ProjectMemoryConfiguration, start: number, now = Date.now()) {
  return (
    config.reviews?.some((review) => {
      if (!review.expiresAt) return false
      const expiry = Date.parse(review.expiresAt)
      return !Number.isFinite(expiry) || (expiry >= start && expiry <= now)
    }) ?? false
  )
}
// Hindsight can append a source date as "When:". A year, month or day
// from that date is not a corroborated setting or limit.
function quantities(text: string) {
  return plain(text).match(/\b\d{4}-\d{2}-\d{2}(?!\d)|[-+]?\d+(?:\.\d+)?%?/gu) ?? []
}

function evidenceIndex(text: string, date = '') {
  const normalized = plain(text)
  const numbers = new Set(quantities(text + '\n' + date))
  const assignments = new Map<string, Set<string>>()
  for (const line of text.split(/\r?\n/u)) {
    const pair = exactAssignment(line)
    if (!pair) continue
    const alternatives = assignments.get(pair.key) ?? new Set<string>()
    alternatives.add(pair.value)
    assignments.set(pair.key, alternatives)
  }
  return (value: string, requireQuote = false) => {
    const pair = exactAssignment(value)
    if (pair && !assignments.get(pair.key)?.has(pair.value)) return false
    if (requireQuote && (plain(value).length < 2 || !normalized.includes(plain(value)))) return false
    return quantities(value).every((number) => numbers.has(number))
  }
}

function indexSource(doc: ProjectMemoryDocument) {
  const evidence = learningMaterial(doc)
  if (!evidence || doc.sourceKind === 'coding_run') return
  const source =
    doc.sourceKind === 'conversation'
      ? (JSON.parse(evidence.content) as { content: string }[]).map((m) => m.content).join('\n')
      : evidence.content
  const supports = evidenceIndex(source, doc.occurredAt.slice(0, 10))
  return (item: HindsightMemory | HindsightSourceFact) => {
    const revision = item.revision
    if (revision && (revision.document !== doc.id || revision.digest !== (doc.submittedDigest ?? doc.contentDigest)))
      return false
    // Legacy conversations may include assistant text. The list endpoint
    // can omit version metadata. Require a quote in both cases.
    return supports(item.text, revision?.policy !== PROJECT_MEMORY_POLICY_VERSION || doc.sourceKind === 'commit')
  }
}

export async function validateMemorySources(
  store: SourceStore,
  config: ProjectMemoryConfiguration,
  items: readonly HindsightMemory[],
) {
  if (!items.length) return { items: [] as HindsightMemory[], withheld: 0 }
  const ids = new Set<string>()
  for (const item of items) {
    for (const source of item.type === 'observation' ? (item.supports ?? []) : [item]) {
      if (source.documentId && ids.size < 128) ids.add(source.documentId)
    }
  }
  const docs = await store.currentProjectMemorySources(config.projectId, config.bankId, [...ids])
  const sources = new Map(docs.map((doc) => [doc.documentId, doc]))
  const indexed = new Map<string, ReturnType<typeof indexSource>>()
  const reviews = new Map(config.reviews?.map((r) => [r.id, r]))
  // A confirmation belongs to one id and source. A duplicate cannot outlive
  // its expiry or skip a later review by changing the remote id.
  const reviewedText = new Set(config.reviews?.flatMap((r) => [r.fingerprint, ...r.retired]))
  const decision = (item: HindsightMemory | HindsightSourceFact) => {
    const record = reviews.get(item.id)
    const key = memoryFingerprint(item.text)
    if (!record) return reviewedText.has(key) ? 'block' : 'check'
    if (
      record.fingerprint !== key ||
      record.state === 'deleted' ||
      record.state === 'quarantined' ||
      !record.expiresAt ||
      !(Date.parse(record.expiresAt) > Date.now())
    )
      return 'block'
    const row = item.documentId && sources.get(item.documentId)
    if (
      !row ||
      !record.document ||
      row.id !== record.document.id ||
      (row.submittedDigest ?? row.contentDigest) !== record.document.digest
    )
      return 'block'
    if (item.revision && (item.revision.document !== row.id || item.revision.digest !== record.document.digest))
      return 'block'
    return 'confirmed'
  }
  const usable = (item: HindsightMemory | HindsightSourceFact) => {
    const choice = decision(item)
    if (choice !== 'check') return choice === 'confirmed'
    const doc = item.documentId && sources.get(item.documentId)
    if (!doc) return false
    if (!indexed.has(doc.id)) indexed.set(doc.id, indexSource(doc))
    return indexed.get(doc.id)?.(item) ?? false
  }
  const kept = items.filter((item) => {
    if (item.type !== 'observation') return usable(item)
    return (
      decision(item) !== 'block' &&
      !!item.supports?.length &&
      item.supports.every(usable) &&
      evidenceIndex(item.supports.map((source) => source.text).join('\n'))(item.text)
    )
  })
  return { items: kept, withheld: items.length - kept.length }
}

export async function governRecalledMemories(
  store: SourceStore,
  config: ProjectMemoryConfiguration,
  items: readonly HindsightMemory[],
) {
  const { items: kept } = await validateMemorySources(store, config, items)
  const resolved = resolveAssignments(kept, config)
  return { items: resolved, withheld: items.length - resolved.length }
}
