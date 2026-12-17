/** Harness turn protocol is versioned independently of executor implementation and file patches. */
import type { CodingCommandRule, CodingPermissionMode } from './coding-command-policy'
export const CODING_HARNESS_PROTOCOL_VERSION = 2 as const
export const MAX_MANUAL_VALIDATION_LENGTH = 8000
export const NATIVE_CODING_EXECUTOR_UNAVAILABLE = 'Native 任务尚未结算。请在模型与执行方式中切回 DevFlow Native，再重新打开任务或重启应用继续恢复。'
export type CodingHarnessStatus = 'ready' | 'running' | 'waiting_input' | 'waiting_task' | 'waiting_permission' | 'review' | 'paused' | 'reconciling' | 'applying' | 'verifying' | 'completed' | 'cancelled' | 'failed' | 'delivery_conflict'
type CommandBase = { protocolVersion: 2; codingRunId: string }
type Mutation = CommandBase & { commandId: string; expectedVersion: number }
export type CodingHarnessDetail = { kind: 'message' | 'diff'; id: string; offset: number; revisionDigest?: string }
export type CodingHarnessPage = { historyOffset?: number; revisionOffset?: number; detail?: CodingHarnessDetail }
const sandboxNetworks = ['none', 'npm_registry', 'enabled'] as const
export type CodingSandboxNetwork = typeof sandboxNetworks[number]
export function isCodingSandboxNetwork(value: unknown): value is CodingSandboxNetwork {
  return sandboxNetworks.some(network => network === value)
}
/** Four sandbox runs on the same new test bytes. A project-supplied suite
 * remains distinct from the independent acceptance evidence. */
export type CodingRegressionProof = {
  runner: 'node' | 'vitest' | 'unittest' | 'minitest'
  runs: 4
  controls: number
  newTests: number
  failedBefore: number
  caseDigest: string
  failuresDigest: string
  selectionDigest: string
  commandDigest: string
}
export type CodingHarnessCommand =
  | (CommandBase & CodingHarnessPage & { type: 'get' })
  | (Mutation & { type: 'authorize'; profile: 'os_sandbox' | 'trusted_local' | 'container'; network?: CodingSandboxNetwork; permissionMode?: CodingPermissionMode; includeNewTests?: true; verifyRegression?: true; manualValidationPlan?: string })
  | (Mutation & { type: 'pause' | 'resume' | 'cancel' | 'retry_unknown' | 'renew_authorization' })
  | (Mutation & { type: 'cleanup_scratch' })
  | (Mutation & { type: 'steer'; text: string })
  | (Mutation & { type: 'reply'; questionId: string; objectiveVersion: number; text: string })
  | (Mutation & { type: 'stop_comparison'; revisionDigest: string; objectiveVersion: number })
  | (Mutation & { type: 'compare_tests'; revisionDigest: string; objectiveVersion: number })
  | (Mutation & { type: 'request_review'; revisionDigest: string; objectiveVersion: number })
  | (Mutation & { type: 'approve'; reviewOverride?: string; comparisonOverride?: string; revisionDigest: string; objectiveVersion: number; confirmedCriteria?: string[]; manualValidationEvidence?: string })
  | (Mutation & { type: 'reject'; revisionDigest: string; objectiveVersion: number; feedback?: string })
  | (Mutation & { type: 'extend_limits'; maxSteps: number; maxActiveMilliseconds: number })
  | (Mutation & { type: 'permission'; permissionId: string; decision: 'approved' | 'rejected'; scope?: 'once' | 'task' })
/** Why the host re-sent a model step on its own: the earlier request was refused unbilled, failed on the server, or never left this machine. */
export type CodingModelRetryReason = 'rate_limited' | 'overloaded' | 'server_error' | 'connection_not_sent'
export type CodingHarnessSummary = { protocolVersion: 2; sessionId: string; status: CodingHarnessStatus; version: number }
export type CodingPlanNode = {
  id: string
  title: string
  kind: 'investigate' | 'implement' | 'verify'
  owner: 'agent' | 'host'
  status: 'pending' | 'in_progress' | 'done' | 'dropped'
  dependsOn: string[]
  acceptanceRefs: string[]
  writeScope: string[]
  evidenceRefs: string[]
  dropReason?: string
}
export type CodingPlanRevision = { version: number; objectiveVersion: number; nodes: CodingPlanNode[] }
export type CodingComparisonOffer = { revisionDigest: string; paths: string[]; image: string }
export type CodingComparisonOutcome =
  | { status: 'changed' | 'unchanged' | 'candidate_failed' }
  | { status: 'inconclusive'; reason: 'unstable' | 'different_cases' | 'invalid' | 'unavailable' | 'interrupted' | 'timed_out' }
export type CodingTestComparison = CodingComparisonOffer & (CodingComparisonOutcome | { status: 'running' }) & {
  attempts: number
  tests?: number
  failedBefore?: number
  failedAfter?: number
  locationsBefore?: string[]
  locationsAfter?: string[]
  firstPair?: { base: 'passed' | 'assertions' | 'invalid'; target: 'passed' | 'assertions' | 'invalid' }
  decision?: CodingPeerDecision
}
/** A task role constrains a Native child. It grants no project membership or delivery authority. */
export const codingDelegateRoles = ['planner', 'explorer', 'developer', 'test_author', 'verifier', 'memory_curator'] as const
export type CodingChildRole = (typeof codingDelegateRoles)[number] | 'reviewer'
export const codingReviewVerdicts = ['ready', 'changes_requested', 'inconclusive'] as const
export type CodingReviewVerdict = (typeof codingReviewVerdicts)[number]
export type CodingPeerDecision = { decision: 'accepted' | 'overridden' | 'returned'; reason?: string; actorId: string; at: string }
export type CodingPeerReview = {
  codingRunId: string
  revisionDigest: string
  verdict: CodingReviewVerdict | 'pending' | 'unavailable'
  summary: string
  sources: string[]
} & Partial<CodingPeerDecision>
export type CodingChildView = {
  id: string
  title: string
  status: string
  role?: CodingChildRole
  state?: 'active' | 'included' | 'excluded'
  sourceDigest?: string
  stale?: boolean
  mergedChangeSetId?: string
  attempts?: number
  inputTokens?: number | null
  outputTokens?: number | null
  costUsd?: number | null
  maxTokens?: number
  maxCostUsd?: number
  findings?: { summary: string; sources: string[] }
  reviewRevision?: string
  reviewDecision?: CodingPeerDecision
}
export type NativeCodingMode = 'auto' | 'fast' | 'agent'
export function isNativeCodingMode(value: unknown): value is NativeCodingMode {
  return value === 'auto' || value === 'fast' || value === 'agent'
}

/** A missing version on a stored Native configuration originally selected V2. */
export function nativeModeForConfiguration(config: { nativeMode?: NativeCodingMode; nativeVersion?: 2 | 3 }): NativeCodingMode {
  if (config.nativeMode !== undefined) {
    if (!isNativeCodingMode(config.nativeMode) || config.nativeVersion !== undefined) throw new Error('Invalid Native coding mode')
    return config.nativeMode
  }
  if (config.nativeVersion === 3) return 'agent'
  if (config.nativeVersion === 2 || config.nativeVersion === undefined) return 'fast'
  throw new Error('Invalid Native executor version')
}
export const nativeEscalationReasons = ['multi_file', 'needs_tools', 'more_context', 'multiple_sources', 'investigation_limit', 'repair_limit', 'edit_failed'] as const
export type NativeCodingEscalation = { reason: typeof nativeEscalationReasons[number]; step: number }
export type NativeCodingPolicy = {
  escalation?: NativeCodingEscalation
  mode: NativeCodingMode
  strategy: 'fast' | 'agent'
}
export function nativePolicyLabel(policy: NativeCodingPolicy): string {
  const strategy = policy.strategy === 'fast' ? 'Fast' : 'Agent'
  return policy.mode === 'auto' ? 'Auto · ' + strategy : strategy
}
/** Last root request only. Never carry the prompt or a provider error across IPC here. */
export type CodingRequestBudgetView = {
  measurement: 'deepseek-v4-bpe-estimate' | 'deepseek-v4.1-bpe-estimate' | 'generic-estimate-v1'
  windowSource: 'deepseek-2026-10-10' | 'compatible-unverified' | 'fallback'
  tokens: number
  reportedTokens: number | null
  breakdown?: { content: number; schema: number; protocol: number }
  fallbackReason?: 'meter-unavailable' | 'unverified-model'
  windowTokens: number
  outputTokens: number
  safetyTokens: number
  inputBudget: number
  softThreshold: number
  pressure: 'normal' | 'soft' | 'hard'
  bytes: number
  payloadLimit: number | null
  payloadSource: 'client-guard' | 'configured' | 'unspecified'
  remainingBytes: number | null
  remainingCalls: number | null
  blockedBy: 'task_calls' | 'payload_bytes' | 'task_bytes' | 'token_window' | null
  summaries?: number
  projectedTools?: number
}
export type CodingHarnessSnapshot = CodingHarnessSummary & {
  /** Historical background and public command observations. Never an acceptance verdict. */
  experience?: {
    probes: Array<{risk:'out_of_order'|'duplicate_effect'|'scope_mixup'|'revoked'|'retry_limit'|'disposal'|'symbol_regression';incident:boolean;mitigation:boolean;read:boolean;citedOnPass?:true;regressionOnPass?:true;experiment:string;observedPath?:string}>
    selectedTests?: string[]
    proof?: { before: string; after: string }
    check:'not_run'|'added'|'baseline_failed'|'failed'|'passed'|'same_tests_passed'|'inconsistent'|'stale'|'pending'
    action:string
  }
  requestBudget?: CodingRequestBudgetView
  policy?: NativeCodingPolicy
  codingRunId: string; objectiveVersion: number; pauseReason?: string; steps: number; activeMilliseconds: number
  development?: {
    next: import('./harness/development').DevelopmentStep
    reads: number
    changedFiles: number
    risks: number
    /** Parser observation at write time, independent of test execution. */
    syntax?: { path: string; line: number; column: number; code: number | 'invalid_regexp'; repeats: number; pendingFiles?: number }
  }
  plan?: CodingPlanRevision
  controlUnavailableReason?: string
  messages: Array<{ id: string; role: 'user' | 'assistant' | 'tool'; text: string; truncated?: boolean }>
  question?: { id: string; text: string; options: string[] }
  permission?: { id: string; title: string; details: string; kind?: 'command' | 'dependencies' | 'network' | 'mcp' | 'test_inputs' }
  execution?: {
    model?: string
    requiredChecks?: 'offline_container' | 'approved_tests'
    authorizationExpiresAt?: string
    testCommand: string
    canIncludeNewTests?: boolean
    includeNewTests?: true
    canVerifyRegression?: boolean
    verifyRegression?: true
    dependencyCommand?: string
    baseline: string
    inputDigest?: string
    dirtyPaths?: string[]
    maxTokens?: number
    maxCostUsd?: number
    profiles: Array<{
      kind: 'os_sandbox' | 'trusted_local' | 'container'
      available: boolean
      reason: string
      npmRegistry?: boolean
      network?: 'none' | 'bridge'
    }>
  }
  revision?: { id: string; digest: string; summary: string; regression?: CodingRegressionProof; files: Array<{ path: string; kind: string; sourcePath?: string; beforeHash: string | null; afterHash: string | null; binary: boolean; diff: string; truncated?: boolean; numbered?: true; changedSinceLastReview?: boolean; newLines?: { added: number[]; removed: number[] } }> }
  detail?: CodingHarnessDetail & { text: string; total: number; previous: number | null; next: number | null }
  /** Advisory conflicts with the initial memory at read time, independent of model output. */
  memoryChecks?: {
    total: number
    items: Array<{ messageId: string; path: string; lines: number[]; kind: 'similar_identifier_only' | 'unmatched_duration' }>
  }
  evidence: Array<{ id: string; status: string; summary: string }>
  cost: { inputTokens: number | null; outputTokens: number | null; costUsd: number | null; unknownAttempts: number; pendingSettlements: number; knownCostUsd?: number; unknownCostCount?: number }
  children: CodingChildView[]
  peerReview?: CodingPeerReview
  reviewOffer?: { maxTokens: number; maxCostUsd: number; maxSteps:number; reservedSteps?:number }
  parent?: { codingRunId: string; role?: CodingChildRole; mode: 'read_only' | 'isolated_coding' }
  acceptance?: Array<{ id: string; text: string; sourceRef: string; resolution: 'unresolved' | 'human_confirmed' }>
  historyPage?: { offset: number; total: number; previous: number | null; next: number | null }
  revisionPage?: { offset: number; total: number; previous: number | null; next: number | null }
  limits?: { maxSteps: number; maxActiveMilliseconds: number }
  storage?: { cleanupAllowed: boolean; reason: string }
  diagnostics?: { checkpoint: number; objectiveVersion: number; writerActive: boolean; uncertainOperations: Array<{ id: string; kind: string; status: string }>; uncertainTotal: number; profile: string }
  modelRetries?: { total: number; recent: Array<{ attemptId: string; step: number; number: number; limit: number; reason: CodingModelRetryReason; delayMs: number; retryAfterMs?: number; pending: boolean }> }
  comparisonOffer?: CodingComparisonOffer
  testComparison?: CodingTestComparison
  manualValidationPlan?: string
  permissionPolicy?: { mode: CodingPermissionMode; rules: CodingCommandRule[]; humanPrompts: number; automaticDecisions: number }
  independentVerification?: { offlineNodeChecks?: true; sandboxNodeChecks?: true; baseline?: { passed: number; failed: number }; status: 'preparing' | 'frozen'; criteriaCount: number; repairRounds: number; repairLimit?: 1 | 2; lastResult?: 'passed' | 'failed' | 'invalid' | 'timed_out' | 'cancelled' }
}

export function parseCodingHarnessCommand(value: unknown): CodingHarnessCommand {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid coding harness command')
  const input = value as Record<string, unknown>, type = input.type
  const fields: Record<string, string[]> = {
    get: [], authorize: ['profile'], pause: [], resume: [], cancel: [], retry_unknown: [], renew_authorization: [], cleanup_scratch: [], steer: ['text'],
    compare_tests: ['revisionDigest', 'objectiveVersion'], stop_comparison: ['revisionDigest', 'objectiveVersion'],
    request_review: ['revisionDigest', 'objectiveVersion'], reply: ['questionId', 'objectiveVersion', 'text'], approve: ['revisionDigest', 'objectiveVersion'], reject: ['revisionDigest', 'objectiveVersion'], permission: ['permissionId', 'decision'], extend_limits: ['maxSteps', 'maxActiveMilliseconds'],
  }
  if (typeof type !== 'string' || !Object.hasOwn(fields, type) || input.protocolVersion !== 2) throw new Error('Unsupported coding harness protocol')
  const optional = type === 'get' ? ['historyOffset', 'revisionOffset', 'detail'] : type === 'reject' ? ['feedback'] : type === 'approve' ? ['confirmedCriteria', 'manualValidationEvidence', 'reviewOverride', 'comparisonOverride'] : type === 'authorize' ? ['manualValidationPlan', 'permissionMode', 'network', 'includeNewTests', 'verifyRegression'] : type === 'permission' ? ['scope'] : []
  const expected = ['protocolVersion', 'type', 'codingRunId', ...(type === 'get' ? [] : ['commandId', 'expectedVersion']), ...fields[type]!, ...optional.filter(key => Object.hasOwn(input, key))]
  if (Object.keys(input).length !== expected.length || expected.some(key => !Object.hasOwn(input, key))) throw new Error('Unexpected coding command fields')
  for (const field of ['codingRunId', 'commandId', 'questionId', 'permissionId']) if (field in input && (typeof input[field] !== 'string' || !/^[A-Za-z0-9_.:-]{1,200}$/u.test(input[field]))) throw new Error('Invalid coding command identity')
  for (const field of ['expectedVersion', 'objectiveVersion']) if (field in input && (!Number.isSafeInteger(input[field]) || Number(input[field]) < 1)) throw new Error('Invalid coding command version')
  if ('text' in input && (typeof input.text !== 'string' || !input.text.trim() || input.text.length > 32000)) throw new Error('Invalid coding input')
  for (const field of ['manualValidationPlan', 'manualValidationEvidence']) if (field in input && (typeof input[field] !== 'string' || !input[field].trim() || input[field].length > MAX_MANUAL_VALIDATION_LENGTH)) throw new Error('Invalid manual validation input')
  if ('feedback' in input && (typeof input.feedback !== 'string' || !input.feedback.trim() || input.feedback.length > 8000)) throw new Error('Invalid revision feedback')
  if ('comparisonOverride' in input && (typeof input.comparisonOverride !== 'string' || !input.comparisonOverride.trim() || input.comparisonOverride.length > 2000)) throw new Error('Invalid test comparison override')
  if ('reviewOverride' in input && (typeof input.reviewOverride !== 'string' || !input.reviewOverride.trim() || input.reviewOverride.length > 2000)) throw new Error('Invalid peer review override')
  if ('revisionDigest' in input && (typeof input.revisionDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(input.revisionDigest))) throw new Error('Invalid revision digest')
  if ('profile' in input && !['os_sandbox', 'trusted_local', 'container'].includes(String(input.profile))) throw new Error('Invalid coding execution profile')
  if ('verifyRegression' in input && (input.verifyRegression !== true || input.includeNewTests !== true ||
      input.type !== 'authorize' || input.profile !== 'os_sandbox' || ('network' in input && input.network !== 'none')))
    throw new Error('Invalid regression comparison authorization')
  if ('includeNewTests' in input && (input.includeNewTests !== true || input.type !== 'authorize' || input.profile !== 'os_sandbox' ||
      input.network === 'enabled' || 'manualValidationPlan' in input)) throw new Error('Invalid added test authorization')
  if ('network' in input && (input.type !== 'authorize' || input.profile !== 'os_sandbox' || !isCodingSandboxNetwork(input.network))) throw new Error('Invalid sandbox network authorization')
  if ('decision' in input && !['approved', 'rejected'].includes(String(input.decision))) throw new Error('Invalid coding permission decision')
  if ('permissionMode' in input && !['ask', 'sandbox_rules', 'unattended'].includes(String(input.permissionMode))) throw new Error('Invalid coding permission mode')
  if ('scope' in input && (input.decision !== 'approved' || !['once', 'task'].includes(String(input.scope)))) throw new Error('Invalid coding permission scope')
  for (const field of ['historyOffset', 'revisionOffset']) if (field in input && (!Number.isSafeInteger(input[field]) || Number(input[field]) < 0)) throw new Error('Invalid coding page')
  if ('confirmedCriteria' in input && (!Array.isArray(input.confirmedCriteria) || input.confirmedCriteria.length > 100 || input.confirmedCriteria.some(item => typeof item !== 'string' || !/^[a-zA-Z0-9_.:-]{1,200}$/u.test(item)))) throw new Error('Invalid criterion confirmation')
  if (type === 'extend_limits' && (!Number.isSafeInteger(input.maxSteps) || Number(input.maxSteps) < 1 || Number(input.maxSteps) > 10000 || !Number.isSafeInteger(input.maxActiveMilliseconds) || Number(input.maxActiveMilliseconds) < 1 || Number(input.maxActiveMilliseconds) > 24 * 60 * 60_000)) throw new Error('Invalid task limits')
  if ('detail' in input) {
    const detail = input.detail as Record<string, unknown>
    if (!detail || typeof detail !== 'object' || !['message', 'diff'].includes(String(detail.kind)) || typeof detail.id !== 'string' || detail.id.length > 2048 || !detail.id || !Number.isSafeInteger(detail.offset) || Number(detail.offset) < 0 || Object.keys(detail).some(key => !['kind', 'id', 'offset', 'revisionDigest'].includes(key))) throw new Error('Invalid content page')
    if (detail.kind === 'message' ? !/^message-\d+$/u.test(detail.id) || detail.revisionDigest !== undefined : typeof detail.revisionDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(detail.revisionDigest)) throw new Error('Invalid content identity')
  }
  return value as CodingHarnessCommand
}
export * from './context-engineering'
