import {isValidTraceId} from './distributed-trace'
import { sha256Text } from './digest'

export const executionJobStatuses = ['queued', 'leased', 'completed', 'failed', 'failed_timeout', 'cancelled'] as const
export const executionExecutorKinds = ['native', 'opencode', 'command'] as const
export const sandboxProviderKinds = ['docker', 'local_readonly', 'e2b', 'daytona', 'microvm'] as const
export const executionEventTypes = ['enqueued', 'claimed', 'heartbeat', 'fenced_rejection', 'requeued_expired', 'requeued_failure', 'failed_timeout', 'completed', 'failed', 'cancelled', 'lesson_quarantined', 'lesson_restored'] as const
export const executionRejectionCodes = ['FENCED', 'NOT_FOUND', 'INVALID_STATE', 'IDEMPOTENCY_CONFLICT', 'FORBIDDEN', 'INVALID_INPUT', 'QUEUE_RATE_LIMIT', 'QUEUE_FULL'] as const
export type ExecutionJobStatus = typeof executionJobStatuses[number]
export type ExecutionExecutorKind = typeof executionExecutorKinds[number]
export type SandboxProviderKind = typeof sandboxProviderKinds[number]
export type ExecutionRejectionCode = typeof executionRejectionCodes[number]
export type ExecutionEventType = typeof executionEventTypes[number]
export class ExecutionJobError extends Error {
  constructor(readonly code: ExecutionRejectionCode, message: string = code, readonly retryAfterSeconds?: number) { super(message) }
}

const transitions: Record<ExecutionJobStatus, readonly ExecutionJobStatus[]> = {
  queued: ['leased', 'cancelled'], leased: ['queued', 'completed', 'failed', 'failed_timeout', 'cancelled'],
  completed: [], failed: [], failed_timeout: [], cancelled: [],
}
export function canTransitionExecutionJob(from: ExecutionJobStatus, to: ExecutionJobStatus) {
  return transitions[from].includes(to)
}

export type ExecutionJson = null | boolean | string | number | ExecutionJson[] | ExecutionObject
export type ExecutionObject = { [key: string]: ExecutionJson }

function invalid(field: string): never {
  throw new ExecutionJobError('INVALID_INPUT', `Invalid ${field}`)
}
export function executionIdentifier(value: unknown, field: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(value)) invalid(field)
  return value
}
export function executionDigest(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) invalid('SHA-256 digest')
  return value
}
export function executionInteger(value: unknown, field: string, max = 2_147_483_647): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) invalid(field)
  return value
}
export function executionChoice<T extends string>(value: unknown, choices: readonly T[], field: string): T {
  const match = choices.find(choice => choice === value)
  return match ?? invalid(field)
}
export function executionRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) invalid('object')
  return value as Record<string, unknown>
}

// Sort keys recursively, including numeric-looking keys. Reject lossy JSON conversions.
export function canonicalExecutionJson(value: unknown): string {
  let nodes = 0
  function encode(item: unknown, depth: number): string {
    if (++nodes > 100_000 || depth > 64) invalid('JSON complexity')
    if (item === null || typeof item === 'boolean' || typeof item === 'string' ||
        (typeof item === 'number' && Number.isFinite(item))) return JSON.stringify(item)
    if (Array.isArray(item)) {
      return '[' + Array.from(item, entry => encode(entry, depth + 1)).join(',') + ']'
    }
    const record = executionRecord(item)
    return '{' + Object.keys(record).sort().map(key => JSON.stringify(key) + ':' + encode(record[key], depth + 1)).join(',') + '}'
  }
  const json = encode(value, 0)
  if (new TextEncoder().encode(json).length > 1_048_576) invalid('JSON size')
  return json
}
export function digestExecutionJson(value: unknown): Promise<string> {
  return sha256Text(canonicalExecutionJson(value))
}
export function executionObject(value: unknown): ExecutionObject {
  return JSON.parse(canonicalExecutionJson(executionRecord(value))) as ExecutionObject
}

export interface EnqueueExecutionJobInput {
  /** Set by an authenticated enqueue handler after parsing the untrusted submission. */
  requestedByUserId?: string
  orgId: string
  projectId: string
  workRequestId?: string | null
  idempotencyKey: string
  executorKind: ExecutionExecutorKind
  sandboxMode: SandboxProviderKind
  payload: ExecutionObject
  inputDigest?: string
  maxAttempts?: number
}
export function parseExecutionJobSubmission(value: unknown) {
  const data = executionRecord(value)
  const payload = executionObject(data.payload)
  if (payload.deliveryDigest !== undefined) {
    executionDigest(payload.deliveryDigest)
    if (data.executorKind !== 'native' || data.sandboxMode !== 'docker' ||
        typeof payload.prompt !== 'string' || !payload.prompt.trim() ||
        new TextEncoder().encode(payload.prompt).length > 65_536) invalid('delivery task')
  }
  return {
    orgId: executionIdentifier(data.orgId, 'orgId'), projectId: executionIdentifier(data.projectId, 'projectId'),
    workRequestId: data.workRequestId == null ? null : executionIdentifier(data.workRequestId, 'workRequestId'),
    idempotencyKey: executionIdentifier(data.idempotencyKey, 'idempotencyKey'),
    executorKind: executionChoice(data.executorKind, executionExecutorKinds, 'executorKind'),
    sandboxMode: executionChoice(data.sandboxMode, sandboxProviderKinds, 'sandboxMode'),
    maxAttempts: executionInteger(data.maxAttempts === undefined ? 3 : data.maxAttempts, 'maxAttempts'),
    payload, ...(data.inputDigest === undefined ? {} : { inputDigest: executionDigest(data.inputDigest) }),
  }
}
// Old payloads could contain arbitrary actor-looking fields. A domain-separated
// digest identifies records attributed by the trusted enqueue path in both stores.
function attributedDigest(payload: ExecutionObject) {
  return sha256Text('devflow:attributed-execution-job:v1\n' + canonicalExecutionJson(payload))
}
export async function executionJobBudgetActor(job: { payload: ExecutionObject; inputDigest: string }) {
  const actor = job.payload.requestedByUserId
  return typeof actor === 'string' && await attributedDigest(job.payload) === job.inputDigest ? actor : null
}
export async function verifyExecutionJobPayload(job: { payload: ExecutionObject; inputDigest: string }) {
  return await digestExecutionJson(job.payload) === job.inputDigest || (await executionJobBudgetActor(job)) !== null
}
export async function parseExecutionJobInput(value: unknown) {
  const input = parseExecutionJobSubmission(value)
  const actor = executionRecord(value).requestedByUserId
  if (actor !== undefined) {
    const payload: ExecutionObject = { ...input.payload, requestedByUserId: executionIdentifier(actor, 'requestedByUserId') }
    const inputDigest = await attributedDigest(payload)
    if (input.inputDigest !== undefined && input.inputDigest !== inputDigest) invalid('payload digest')
    return { ...input, payload, inputDigest }
  }
  if (input.inputDigest !== undefined) {
    if (!await verifyExecutionJobPayload({ payload: input.payload, inputDigest: input.inputDigest })) invalid('payload digest')
    return { ...input, inputDigest: input.inputDigest }
  }
  return { ...input, inputDigest: await digestExecutionJson(input.payload) }
}
export type ExecutionJob = Awaited<ReturnType<typeof parseExecutionJobInput>> & {
  id: string
  /** Assigned by ingress, never copied from the submission payload. */
  traceId?: string
  status: ExecutionJobStatus
  leaseEpoch: number
  leaseOwner: string | null
  leaseExpiresAt: string | null
  resultDigest: string | null
  resultSummary: ExecutionObject | null
  failureCode: string | null
  failureMessage: string | null
  attemptCount: number
  createdAt: string
  updatedAt: string
}
export interface ExecutionJobEvent {
  id: string
  jobId: string
  orgId: string
  eventType: ExecutionEventType
  leaseEpoch: number
  workerId: string | null
  detail: ExecutionObject
  createdAt: string
}
export interface ExecutionJobFilter {
  /** Only metered workers can claim Native jobs governed by a model policy. */
  modelCapability?: import('./model-gateway').ModelCapability
  /** A daemon without a delivery catalog can only narrow its assignment. */
  excludeDelivery?: true
  orgId?: string
  projectId?: string
  executorKind?: ExecutionExecutorKind
  sandboxMode?: SandboxProviderKind
  allowedOrgIds?: readonly string[]
}
export interface ExecutionLeaseFence {
  jobId: string
  workerId: string
  leaseEpoch: number
  inputDigest: string
  now?: Date
  traceId?: string
}
export interface CompleteExecutionJobInput extends ExecutionLeaseFence {
  resultDigest: string
  resultSummary: ExecutionObject
}
export interface FailExecutionJobInput extends ExecutionLeaseFence {
  errorCode: string
  errorMessage: string
  retryable?: boolean
  resultSummary?: ExecutionObject
}
export interface LeaseReconciliation {
  requeuedJobIds: string[]
  timedOutJobIds: string[]
  processedCount: number
}
export interface ExecutionJobQueue {
  /** Advisory demand for one worker poll, saturated at 32. Claims still enforce capacity. */
  claimableExecutionJobs?(filter: ExecutionJobFilter, workerId?: string): Promise<number>
  claimNextExecutionJob(workerId: string, leaseDurationMs: number, filter?: ExecutionJobFilter, traceId?: string): Promise<ExecutionJob | null>
  heartbeatExecutionJob(jobId: string, workerId: string, leaseEpoch: number, leaseDurationMs: number, now?: Date, traceId?: string): Promise<ExecutionJob>
  reconcileExpiredLeases(now: Date, allowedOrgIds?: readonly string[]): Promise<LeaseReconciliation>
  completeExecutionJob(input: CompleteExecutionJobInput): Promise<ExecutionJob>
  failExecutionJob(input: FailExecutionJobInput): Promise<ExecutionJob>
}

/** Validate queue records crossing a transport boundary, including payload integrity. */
export async function parseExecutionJobRecord(value: unknown): Promise<ExecutionJob> {
  const data = executionRecord(value)
  executionDigest(data.inputDigest)
  const input = await parseExecutionJobInput(parseExecutionJobSubmission(data))
  const status = executionChoice(data.status, executionJobStatuses, 'status')
  const attemptCount = data.attemptCount === 0 ? 0 : executionInteger(data.attemptCount, 'attemptCount', input.maxAttempts)
  if (data.leaseEpoch !== attemptCount) invalid('leaseEpoch')
  function timestamp(time: unknown) {
    if (typeof time !== 'string' || !Number.isFinite(Date.parse(time))) invalid('timestamp')
    return new Date(time).toISOString()
  }
  const leaseOwner = data.leaseOwner === null ? null : executionIdentifier(data.leaseOwner, 'leaseOwner')
  const leaseExpiresAt = data.leaseExpiresAt === null ? null : timestamp(data.leaseExpiresAt)
  const resultDigest = data.resultDigest === null ? null : executionDigest(data.resultDigest)
  if ((status === 'leased') !== (leaseOwner !== null) || (status === 'leased') !== (leaseExpiresAt !== null) ||
      (status === 'leased' && attemptCount === 0) || (status === 'completed') !== (resultDigest !== null)) invalid('lease or result state')
  const failureCode = data.failureCode === null ? null : executionIdentifier(data.failureCode, 'failureCode')
  const failureMessage = data.failureMessage
  if (failureMessage !== null && typeof failureMessage !== 'string') invalid('failureMessage')
  if(data.traceId!==undefined && !isValidTraceId(data.traceId)) invalid('traceId')
  return { ...input, ...(data.traceId && {traceId:data.traceId}), id: executionIdentifier(data.id, 'jobId'), status, attemptCount, leaseEpoch: attemptCount,
    leaseOwner, leaseExpiresAt, resultDigest, resultSummary: data.resultSummary === null ? null : executionObject(data.resultSummary),
    failureCode, failureMessage, createdAt: timestamp(data.createdAt), updatedAt: timestamp(data.updatedAt) }
}

/** A worker attests the outcome. Only the worker has the operator's private examples and source. */
export function deliveryReceipt(value: unknown, deliveryDigest: string, leaseEpoch: number) {
  const receipt = executionRecord(value)
  if (receipt.status !== 'passed' || receipt.deliveryDigest !== executionDigest(deliveryDigest) ||
      receipt.leaseEpoch !== leaseEpoch || !Array.isArray(receipt.cases) || receipt.cases.length > 24)
    invalid('delivery receipt')
  const ids = new Set<string>()
  const cases = receipt.cases.map(item => {
    const row = executionRecord(item)
    const id = executionIdentifier(row.id, 'case')
    if (ids.has(id) || row.passed !== true) invalid('delivery case')
    ids.add(id)
    return { id, criterionId: executionIdentifier(row.criterionId, 'criterion'),
      ...(row.layer !== undefined && { layer: executionChoice(row.layer, ['unit','api','browser'] as const, 'layer') }),
      kind: executionChoice(row.kind, ['change', 'regression'] as const, 'kind'), passed: true }
  })
  if (!cases.some(row => row.kind === 'change')) invalid('delivery witness')
  // Legacy CLI workers did not report coverage. Service checks must prove a full final pass.
  if (receipt.coverage !== undefined || cases.some(row => row.layer)) {
    const c = executionRecord(receipt.coverage)
    if (c.total !== cases.length || c.executed !== cases.length || c.criteria !== new Set(cases.map(row => row.criterionId)).size ||
        !Array.isArray(c.skipped) || c.skipped.length || !Array.isArray(c.focused) ||
        new Set(c.focused).size !== c.focused.length || !c.focused.every(id => ids.has(id))) invalid('delivery coverage')
  }
  return { cases, deliveryDigest, leaseEpoch, artifactDigest: executionDigest(receipt.artifactDigest) }
}
