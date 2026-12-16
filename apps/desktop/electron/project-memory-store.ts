import { memoryFeedback } from './project-memory-feedback'
import { retainedUserMatch } from './memory-source-signal.js'
import { failedRelayMarker } from './memory-relay-diagnostic.js'
import { createHash, randomUUID } from 'node:crypto'
import type { Database } from 'sql.js'
import {
  validateStandingText, type SetStandingAgreementInput, type StandingAgreement,
  isValidProjectMemoryDocumentInput, PROJECT_MEMORY_MAX_RETAIN_ATTEMPTS, redactSensitiveText,
  type ProjectMemoryConfiguration, type ProjectMemoryDocument, type ProjectMemoryDocumentInput,
} from '@ai-devflow/shared'
import { normalizeHindsightEndpoint } from './hindsight-client'

const digest = (value: string) => createHash('sha256').update(value).digest('hex')
/**
 * One bank per project and owner, so a pairing change never mixes two people's memory. Each
 * "clear" starts a new generation with a new, empty bank.
 */
export function projectMemoryBankId(projectId: string, ownerUserId: string, generation = 0): string {
  return `df-memory-${digest(JSON.stringify(generation ? [projectId, ownerUserId, generation] : [projectId, ownerUserId])).slice(0, 32)}`
}
function writeConfiguration(db: Database, config: ProjectMemoryConfiguration): void {
  db.run(`insert into project_memory_configurations(project_id, json) values (?, ?)
    on conflict(project_id) do update set json = excluded.json`, [config.projectId, JSON.stringify(config)])
}
function rows<T>(db: Database, sql: string, values: (string | number)[] = []): T[] {
  return (db.exec(sql, values)[0]?.values ?? []).map((row) => JSON.parse(String(row[0])) as T)
}
function writeDocument(db: Database, row: ProjectMemoryDocument): void {
  db.run(`insert into project_memory_documents(id, project_id, bank_id, document_id, json) values (?, ?, ?, ?, ?)
    on conflict(id) do update set json = excluded.json`, [row.id, row.projectId, row.bankId, row.documentId, JSON.stringify(row)])
}
export function getProjectMemoryConfiguration(db: Database, projectId: string): ProjectMemoryConfiguration | null {
  return rows<ProjectMemoryConfiguration>(db, 'select json from project_memory_configurations where project_id = ?', [projectId])[0] ?? null
}
export function listProjectMemoryConfigurations(db: Database): ProjectMemoryConfiguration[] {
  return rows(db, 'select json from project_memory_configurations order by rowid')
}
export function listProjectMemoryDocuments(db: Database, projectId?: string): ProjectMemoryDocument[] {
  return projectId
    ? rows(db, 'select json from project_memory_documents where project_id = ? order by rowid', [projectId])
    : rows(db, 'select json from project_memory_documents order by rowid')
}
/** Exact lookup for receipts. Keep payloads in the host, including when a
 * source is outside the recent list or was deliberately forgotten. */
export function memoryReceiptSource(db: Database, config: ProjectMemoryConfiguration, id: string) {
  const row = rows<ProjectMemoryDocument>(db,
    'select json from project_memory_documents where project_id = ? and bank_id = ? and document_id = ? limit 1',
    [config.projectId, config.bankId, id])[0]
  if (!row) return undefined
  if (row.projectId !== config.projectId || row.ownerUserId !== config.ownerUserId || row.bankId !== config.bankId ||
      row.documentId !== id || (!forgotten(row) && row.contentDigest !== contentDigest(row))) {
    throw Error('项目记忆来源已变化，请重新核对。')
  }
  return row
}

/** Bound both SQL result size and JSON decoding. Never return the original payload.
 * Only retained, unchanged segments can anchor a discussion search result. */
export function discussionSearchSources(db: Database, projectId: string, bankId: string, needle: string) {
  const config = getProjectMemoryConfiguration(db, projectId)
  if (!config?.enabled || config.bankId !== bankId) return { documentIds: [], sourceMatch: false }
  const docs = rows<ProjectMemoryDocument>(
    db,
    "select json from project_memory_documents where project_id = ? and bank_id = ? and document_id like 'conversation:%' order by rowid desc limit 32",
    [projectId, bankId],
  ).filter(
    (doc) =>
      doc.status === 'retained' &&
      doc.sourceKind === 'conversation' &&
      doc.projectId === projectId &&
      doc.ownerUserId === config.ownerUserId &&
      doc.bankId === bankId &&
      !!doc.retainedAt &&
      Number.isFinite(Date.parse(doc.retainedAt)) &&
      doc.contentDigest === contentDigest(doc) &&
      (!config.clearedAt || Date.parse(doc.createdAt) > Date.parse(config.clearedAt)),
  )
  // A correction is authoritative. Never diagnose its old wording as a current source.
  const sourceMatch = !Object.keys(config.changedMemories ?? {}).length && retainedUserMatch(config, docs, needle)
  return { documentIds: docs.map((doc) => doc.documentId), sourceMatch }
}

/** Also bind empty editors to a bank. A stale panel cannot publish into a new pairing or cleared generation. */
export function standingEditor(config: ProjectMemoryConfiguration): StandingAgreement {
  return {
    revision: digest(JSON.stringify([config.bankId, config.pairingBinding, config.endpoint, config.standingAgreement?.revision])),
    text: config.standingAgreement?.text ?? '',
  }
}
export function setStandingAgreement(db: Database, input: SetStandingAgreementInput): ProjectMemoryConfiguration {
  const config = getProjectMemoryConfiguration(db, input.projectId)
  if (!config?.enabled || standingEditor(config).revision !== input.expectedRevision) {
    throw new Error('项目记忆或常驻约定已变化，请重新打开项目记忆查看后再修改。')
  }
  if (input.confirm !== 'user-authored') throw new Error('请本人确认常驻约定。')
  validateStandingText(input.text)
  // Even deletion gets a fresh revision. Retrying an older edit cannot resurrect removed text.
  config.standingAgreement = { revision: randomUUID(), text: input.text.trim() }
  writeConfiguration(db, config)
  return config
}
export type ProjectMemoryConfigurationInput = Pick<
  ProjectMemoryConfiguration,
  'projectId' | 'ownerUserId' | 'pairingBinding' | 'enabled' | 'endpoint' | 'encryptedApiKey' | 'providerId'
>

function bankScope(input: ProjectMemoryConfigurationInput) {
  const { projectId, ownerUserId, pairingBinding: binding } = input
  const endpoint = new URL(normalizeHindsightEndpoint(input.endpoint))
  // Existing local projects use both spellings for the default Hindsight server.
  if (endpoint.protocol === 'http:' && endpoint.hostname === 'localhost') endpoint.hostname = '127.0.0.1'
  return digest(
    JSON.stringify([
      projectId,
      ownerUserId,
      endpoint.origin,
      binding && [
        binding.organizationId,
        binding.projectId,
        binding.userId,
        binding.authAccountId,
        binding.localProjectId,
      ],
    ]),
  )
}

/** Persist only bank-local bookkeeping. Never archive a credential, prompt or standing agreement. */
type BankState = Pick<
  ProjectMemoryConfiguration,
  | 'bankId'
  | 'generation'
  | 'clearedAt'
  | 'changedMemories'
  | 'pendingBankDeletions'
  | 'feedback'
  | 'reviews'
  | 'evidenceRevision'
  | 'evidenceChangedAt'
>
function bankState(config: BankState): BankState {
  const {
    bankId,
    generation,
    clearedAt,
    changedMemories,
    pendingBankDeletions,
    feedback,
    reviews,
    evidenceRevision,
    evidenceChangedAt,
  } = config
  return {
    bankId,
    ...(generation ? { generation } : {}),
    ...(clearedAt ? { clearedAt } : {}),
    ...(changedMemories ? { changedMemories } : {}),
    ...(pendingBankDeletions ? { pendingBankDeletions } : {}),
    ...(feedback ? { feedback } : {}),
    ...(reviews ? { reviews } : {}),
    ...(evidenceRevision ? { evidenceRevision } : {}),
    ...(evidenceChangedAt ? { evidenceChangedAt } : {}),
  }
}
function activateBank(
  db: Database,
  input: ProjectMemoryConfigurationInput,
  previous: ProjectMemoryConfiguration | null,
) {
  const scope = bankScope(input)
  if (previous) {
    const prior = bankScope(previous)
    if (scope === prior) return bankState(previous)
    db.run(
      `insert into project_memory_inactive_banks(project_id, scope_digest, json) values (?, ?, ?)
      on conflict(project_id, scope_digest) do update set json = excluded.json`,
      [previous.projectId, prior, JSON.stringify(bankState(previous))],
    )
    const args = [input.projectId, scope]
    const restored = rows<BankState>(
      db,
      'select json from project_memory_inactive_banks where project_id = ? and scope_digest = ?',
      args,
    )[0]
    if (restored) {
      db.run('delete from project_memory_inactive_banks where project_id = ? and scope_digest = ?', args)
      return bankState(restored)
    }
  }
  // Keep the legacy ID for a fresh local-only project. A previous paired
  // configuration may already own that ID, so never reuse it on a switch.
  return {
    bankId:
      !previous && !input.pairingBinding
        ? projectMemoryBankId(input.projectId, input.ownerUserId)
        : `df-memory-${scope.slice(0, 32)}`,
  }
}

export function configureProjectMemory(
  db: Database,
  input: ProjectMemoryConfigurationInput,
  now: string,
): ProjectMemoryConfiguration {
  if (
    !input.projectId ||
    !input.ownerUserId ||
    !input.providerId ||
    input.providerId.length > 200 ||
    (input.encryptedApiKey !== null && (typeof input.encryptedApiKey !== 'string' || !input.encryptedApiKey))
  ) {
    throw new Error('Invalid project memory configuration')
  }
  if (!db.exec('select id from local_projects where id = ?', [input.projectId])[0]?.values.length)
    throw new Error('Project memory project is missing')
  const previous = getProjectMemoryConfiguration(db, input.projectId)
  // Reopening a stale settings panel must not rewind a generation or undo a hold.
  const { projectId, ownerUserId, pairingBinding, enabled, encryptedApiKey, providerId } = input
  const state = activateBank(db, input, previous)
  const config: ProjectMemoryConfiguration = {
    projectId,
    ownerUserId,
    enabled,
    encryptedApiKey,
    providerId,
    ...state,
    ...(pairingBinding ? { pairingBinding } : {}),
    endpoint: normalizeHindsightEndpoint(input.endpoint),
    createdAt: previous?.bankId === state.bankId ? previous.createdAt : now,
    updatedAt: now,
  }
  if (previous && (previous.bankId !== state.bankId || previous.endpoint !== config.endpoint)) {
    // Prompt receipts also exist outside Native's tool ledger. They carry
    // a read time, so changing scopes must leave a durable boundary.
    config.evidenceChangedAt = now
    config.evidenceRevision = randomUUID()
  }
  if (previous?.bankId === state.bankId && previous.endpoint === config.endpoint && previous.standingAgreement) {
    config.standingAgreement = previous.standingAgreement
  }
  writeConfiguration(db, config)
  return config
}
const forgotten = (row: ProjectMemoryDocument) => row.status === 'delete_pending' || row.status === 'deleted'
/** Every document of the same source in the bank: the segments of one conversation, or the one document of any other source. */
function sourceDocuments(db: Database, row: Pick<ProjectMemoryDocument, 'bankId' | 'sourceKind' | 'sourceId'>): ProjectMemoryDocument[] {
  return rows<ProjectMemoryDocument>(db, 'select json from project_memory_documents where bank_id = ?', [row.bankId])
    .filter((item) => item.sourceKind === row.sourceKind && item.sourceId === row.sourceId)
}
const contentDigest = (input: ProjectMemoryDocumentInput) =>
  digest(JSON.stringify([input.title, input.payload, input.context, input.tags, input.occurredAt,
    ...(input.hostTests ? [input.hostTests.passed, input.hostTests.failed] : [])]))

/** Never return the full bank. Queries are bounded and use the bank + document index. */
export function currentProjectMemorySources(db: Database, projectId: string, bankId: string, ids: readonly string[]) {
  const config = getProjectMemoryConfiguration(db, projectId)
  const keys = [...new Set(ids)]
  if (
    !keys.length ||
    keys.length > 128 ||
    keys.some((k) => typeof k !== 'string' || k.length > 300) ||
    !config?.enabled ||
    config.bankId !== bankId
  )
    return []
  const docs = rows<ProjectMemoryDocument>(
    db,
    'select json from project_memory_documents where project_id=? and bank_id=? and document_id in (' +
      keys.map(() => '?').join(',') +
      ')',
    [projectId, bankId, ...keys],
  )
  return docs.filter(
    (doc) =>
      doc.projectId === projectId &&
      doc.ownerUserId === config.ownerUserId &&
      doc.bankId === bankId &&
      doc.status === 'retained' &&
      doc.retainedAt &&
      Number.isFinite(Date.parse(doc.retainedAt)) &&
      doc.contentDigest === contentDigest(doc) &&
      (!config.clearedAt || Date.parse(doc.createdAt) > Date.parse(config.clearedAt)),
  )
}

function revokeEarlierReads(db: Database, projectId: string, bankId: string, now: string) {
  const active = getProjectMemoryConfiguration(db, projectId)
  if (active?.bankId === bankId)
    writeConfiguration(db, {
      ...active,
      reviews: (active.reviews ?? []).filter((r) => r.id !== 'devflow-essentials'),
      evidenceRevision: randomUUID(),
      evidenceChangedAt: now,
    })
}

/**
 * Record the latest revision of a source for the worker. Called inside the store's durable
 * mutation, so the source and its memory document commit together. A document the user
 * deleted stays deleted: a later revision of the same source cannot bring it back.
 */
export function upsertProjectMemoryDocument(db: Database, config: ProjectMemoryConfiguration, value: ProjectMemoryDocumentInput, now: string): ProjectMemoryDocument | null {
  if (!config.enabled) return null
  const input = { ...value, payload: redactSensitiveText(value.payload).value, title: redactSensitiveText(value.title).value }
  // A source that does not fit is left out of memory; it must never fail the user's own save.
  if (!isValidProjectMemoryDocumentInput(input)) return null
  const existing = rows<ProjectMemoryDocument>(db, 'select json from project_memory_documents where bank_id = ? and document_id = ?',
    [config.bankId, input.documentId])[0]
  if (existing && forgotten(existing)) return existing
  // A forgotten source stays forgotten: a later segment of a forgotten conversation is not recorded either.
  if (!existing && sourceDocuments(db, { bankId: config.bankId, sourceKind: input.sourceKind, sourceId: input.sourceId }).some(forgotten)) return null
  const nextDigest = contentDigest(input)
  if (existing?.contentDigest === nextDigest) return existing
  // Hindsight never sees the title: a new title alone is recorded without sending the document again.
  if (existing && existing.payload === input.payload && existing.context === input.context && existing.occurredAt === input.occurredAt &&
      JSON.stringify(existing.hostTests) === JSON.stringify(input.hostTests) && JSON.stringify(existing.tags) === JSON.stringify(input.tags)) {
    const renamed: ProjectMemoryDocument = { ...existing, submittedDigest: existing.submittedDigest ?? existing.contentDigest, title: input.title, contentDigest: nextDigest, updatedAt: now }
    writeDocument(db, renamed)
    return renamed
  }
  const row: ProjectMemoryDocument = {
    id: existing?.id ?? randomUUID(), projectId: config.projectId, ownerUserId: config.ownerUserId, bankId: config.bankId,
    documentId: input.documentId, sourceKind: input.sourceKind, sourceId: input.sourceId, title: input.title,
    ...(input.hostTests ? { hostTests: input.hostTests } : {}),
    contentDigest: nextDigest, payload: input.payload, context: input.context, tags: [...input.tags], occurredAt: input.occurredAt,
    status: 'queued', operationId: randomUUID(), attempts: 0, notBefore: input.notBefore ?? now,
    createdAt: existing?.createdAt ?? now, updatedAt: now,
    ...(existing?.retainedAt ? { retainedAt: existing.retainedAt } : {}),
  }
  if (existing?.retainedAt) revokeEarlierReads(db, config.projectId, config.bankId, now)
  writeDocument(db, row)
  return row
}
export type ProjectMemoryClaim = {
  document: ProjectMemoryDocument; config: ProjectMemoryConfiguration; leaseToken: string
  action: 'submit' | 'poll' | 'delete'
}
/**
 * One unit of remote work. Deletion is honoured even after the project's memory is turned off.
 * `submit: false` holds new retains (their model calls could not be paid now) but still polls
 * and deletes.
 */
export function claimProjectMemoryDocument(db: Database, now: string, options: { submit?: boolean } = {},
    eligible: (configuration: ProjectMemoryConfiguration) => boolean): ProjectMemoryClaim | null {
  const configs = new Map(listProjectMemoryConfigurations(db).map((config) => [config.projectId, config]))
  const due = listProjectMemoryDocuments(db)
    .filter((row) => ['queued', 'submitted', 'delete_pending'].includes(row.status) && row.notBefore <= now && !(row.leaseUntil && row.leaseUntil > now))
    .filter((row) => options.submit !== false || row.status !== 'queued')
    .sort((left, right) => left.notBefore.localeCompare(right.notBefore))
  for (const row of due) {
    const config = configs.get(row.projectId)
    if (!config || config.bankId !== row.bankId || config.ownerUserId !== row.ownerUserId || !eligible(config)) continue
    if (row.status !== 'delete_pending' && !config.enabled) continue
    const action = row.status === 'delete_pending' ? 'delete' : row.status === 'queued' ? 'submit' : 'poll'
    const leaseToken = randomUUID()
    const claimed: ProjectMemoryDocument = { ...row, leaseToken, leaseUntil: new Date(Date.parse(now) + 60_000).toISOString(),
      ...(action === 'submit' ? { status: 'submitted' as const, submittedDigest: row.contentDigest, attempts: row.attempts + 1 } : {}) }
    writeDocument(db, claimed)
    return { document: claimed, config, leaseToken, action }
  }
  return null
}
export type ProjectMemorySettlement = 'pending' | 'retained' | 'excluded' | 'retry' | 'resend' | 'deleted' | 'unknown'
export function settleProjectMemoryDocument(db: Database, id: string, leaseToken: string, result: ProjectMemorySettlement, now: string, error?: string): void {
  const row = rows<ProjectMemoryDocument>(db, 'select json from project_memory_documents where id = ?', [id])[0]
  if (!row || row.leaseToken !== leaseToken) return
  const { leaseToken: _lease, leaseUntil: _until, ...next } = row
  next.updatedAt = now
  if (result==='retry' && error && !forgotten(row) && failedRelayMarker({status:'failed',error_message:error})===error) {
    next.lastRelayFailure={operationId:row.operationId,marker:error,at:now}
  }
  if (error) next.lastError = error.slice(0, 200)
  else delete next.lastError
  const later = (ms: number) => new Date(Date.parse(now) + ms).toISOString()
  if (row.status === 'delete_pending') {
    // Cleanup keeps its status until the remote document is gone.
    if (result === 'deleted') next.status = 'deleted'
    next.notBefore = later(result === 'deleted' ? 0 : 60_000)
  } else if (result === 'excluded') {
    next.status = 'excluded'
    next.attempts = Math.max(0, row.attempts - 1)
    delete next.submittedDigest
  } else if (result === 'retained') {
    next.status = 'retained'; next.retainedAt = now
  } else if (result === 'pending') {
    next.notBefore = later(5_000)
  } else if (result === 'resend') {
    // Hindsight never received this operation: send the same operation id again, uncounted.
    next.status = 'queued'; next.attempts = Math.max(0, row.attempts - 1); next.notBefore = later(5_000)
  } else if (result === 'retry') {
    // The previous operation ended; a new operation id is required to send it again.
    if (row.attempts >= PROJECT_MEMORY_MAX_RETAIN_ATTEMPTS) next.status = 'failed'
    else { next.status = 'queued'; next.operationId = randomUUID(); next.notBefore = later(60_000 * row.attempts) }
  } else {
    // An unknown outcome is polled again; it is never resent blindly.
    next.notBefore = later(30_000)
  }
  writeDocument(db, next)
}
/**
 * The user forgot a source: stop using it locally now and remove it from Hindsight next. A
 * conversation is forgotten whole, every segment of it, whichever segment the user chose.
 */
export function forgetProjectMemoryDocument(db: Database, projectId: string, id: string, now: string): ProjectMemoryDocument {
  const row = rows<ProjectMemoryDocument>(db, 'select json from project_memory_documents where id = ? and project_id = ?', [id, projectId])[0]
  if (!row || getProjectMemoryConfiguration(db, projectId)?.bankId !== row.bankId) throw new Error('Memory document not found')
  if (!forgotten(row)) revokeEarlierReads(db, projectId, row.bankId, now)
  let chosen = row
  for (const item of sourceDocuments(db, row).filter((document) => document.projectId === projectId)) {
    if (forgotten(item)) continue
    const { leaseToken: _lease, leaseUntil: _until, lastRelayFailure: _failure, lastError: _error, ...rest } = item
    const next: ProjectMemoryDocument = { ...rest, status: 'delete_pending', payload: '', notBefore: now, updatedAt: now }
    writeDocument(db, next)
    if (item.id === row.id) chosen = next
  }
  return chosen
}
/** Runs in the same serialized durable mutation as the host's delivery evidence. */
export function recordProjectMemoryFeedback(
  db: Database,
  session: import('./native-coding-session').NativeCodingSession,
  now: string,
) {
  const current = getProjectMemoryConfiguration(db, session.localProjectId)
  if (!current) return
  const next = memoryFeedback(current, session, now)
  if (next !== current) writeConfiguration(db, next)
}

/** Atomic with the local revocation. A failed or late remote operation cannot clear a newer hold. */
export function saveProjectMemoryReview(
  db: Database,
  expected: ProjectMemoryConfiguration,
  review: import('@ai-devflow/shared').ProjectMemoryReview,
  now: string,
) {
  const current = getProjectMemoryConfiguration(db, expected.projectId)
  if (
    !current?.enabled ||
    current.bankId !== expected.bankId ||
    current.ownerUserId !== expected.ownerUserId ||
    current.updatedAt !== expected.updatedAt ||
    current.endpoint !== expected.endpoint ||
    JSON.stringify(current.pairingBinding) !== JSON.stringify(expected.pairingBinding) ||
    current.evidenceRevision !== expected.evidenceRevision
  )
    throw Error('记忆状态已变化，请重新读取。')
  const previous = current.reviews?.find((entry) => entry.id === review.id)
  if (review.version !== (previous?.version ?? 0) + 1) throw Error('记忆版本已变化，请重新读取。')
  const others = (current.reviews ?? []).filter((row) => row.id !== review.id && row.id !== 'devflow-essentials')
  const reviews = others.map((row): import('@ai-devflow/shared').ProjectMemoryReview => {
    const duplicate = row.fingerprint === review.fingerprint || review.retired.includes(row.fingerprint)
    const sameSetting = review.assignment && row.assignment?.key === review.assignment.key
    if ((!duplicate && !sameSetting) || row.state === 'quarantined' || row.state === 'deleted') return row
    const { expiresAt: _expires, ...prior } = row
    return {
      ...prior,
      version: row.version + 1,
      state: 'quarantined',
      reason: 'superseded',
      reviewedAt: now,
      retired: [...new Set([...row.retired, row.fingerprint])],
    }
  })
  reviews.push(review)
  const next = { ...current, reviews, evidenceRevision: randomUUID(), evidenceChangedAt: now }
  writeConfiguration(db, next)
  return next
}

const MAX_CHANGED_MEMORIES = 2_000
/**
 * The user edited or deleted one memory in Hindsight. Receipts that sent it earlier become stale.
 * Past the bound, everything recalled so far is treated as stale instead. This is not a
 * configuration change, so in-flight captures stay valid.
 */
export function markProjectMemoryChanged(db: Database, projectId: string, memoryId: string, now: string): ProjectMemoryConfiguration {
  const config = getProjectMemoryConfiguration(db, projectId)
  if (!config) throw new Error('Project memory is not configured')
  const changed = { ...(config.changedMemories ?? {}), [memoryId]: now }
  const next: ProjectMemoryConfiguration = Object.keys(changed).length > MAX_CHANGED_MEMORIES
    ? { ...config, changedMemories: {}, clearedAt: now } : { ...config, changedMemories: changed }
  writeConfiguration(db, next)
  return next
}
/**
 * Forget everything learned so far: later memory goes to a new, empty bank and the old bank is
 * queued for deletion. Every source sent so far stays forgotten in the new bank too, so
 * continuing an old conversation does not bring its history back.
 */
export function clearProjectMemory(db: Database, projectId: string, now: string): ProjectMemoryConfiguration {
  const config = getProjectMemoryConfiguration(db, projectId)
  if (!config) throw new Error('Project memory is not configured')
  const generation = (config.generation ?? 0) + 1
  const bankId = `df-memory-${digest(JSON.stringify([config.bankId, generation])).slice(0, 32)}`
  for (const row of listProjectMemoryDocuments(db, projectId).filter((item) => item.bankId === config.bankId)) {
    const { leaseToken: _lease, leaseUntil: _until, lastError: _error, lastRelayFailure: _failure, retainedAt: _retained, ...rest } = row
    writeDocument(db, { ...rest, status: 'deleted', payload: '', updatedAt: now })
    writeDocument(db, { ...rest, id: randomUUID(), bankId, status: 'deleted', payload: '', operationId: randomUUID(),
      attempts: 0, notBefore: now, createdAt: now, updatedAt: now })
  }
  const next: ProjectMemoryConfiguration = { ...config, generation, bankId, clearedAt: now,
    pendingBankDeletions: [...new Set([...(config.pendingBankDeletions ?? []), config.bankId])], updatedAt: now }
  delete next.changedMemories
  delete next.feedback
  delete next.reviews
  delete next.evidenceRevision
  delete next.evidenceChangedAt
  delete next.standingAgreement
  writeConfiguration(db, next)
  return next
}
export function completeProjectMemoryBankDeletion(db: Database, projectId: string, bankId: string): void {
  const config = getProjectMemoryConfiguration(db, projectId)
  if (!config?.pendingBankDeletions?.includes(bankId)) return
  const pending = config.pendingBankDeletions.filter((item) => item !== bankId)
  const next: ProjectMemoryConfiguration = { ...config }
  if (pending.length) next.pendingBankDeletions = pending
  else delete next.pendingBankDeletions
  writeConfiguration(db, next)
}
export function recoverProjectMemoryDocuments(db: Database): void {
  for (const row of listProjectMemoryDocuments(db).filter((item) => item.leaseToken)) {
    const { leaseToken: _lease, leaseUntil: _until, ...rest } = row
    // A crash after claiming may have sent the retain; poll it instead of sending it again.
    writeDocument(db, { ...rest, notBefore: '' })
  }
}
