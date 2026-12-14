import { type CodingLocation, boundedCodingPaths, codingIdentifiers, relatedCodingCall, locateCodingIdentifiers, privateCodingPath, rankCodingPaths } from './coding-repository-focus.js'
import { buildChangeReviewPayload, parseChangeReviewOutput, parseTestOutput, testFailureSignal, testRepairHints } from '@ai-devflow/shared'
import { createHash, randomUUID } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import {
  aggregateCodingRuntimeCostSettlements,
  measurePromptSections,
  type PromptBudgetReceipt,
  AgentProviderRequestError,
  parseCodingExecutorDescriptor,
  parseCodingExecutorRequest,
  parseCodingExecutorTurn,
  DEEPSEEK_PRICING_SOURCE,
  redactLocalAbsolutePaths,
  redactSensitiveText,
  redactTestEvidenceForStorage,
  sanitizeCodingDiffArtifact,
  selectCodingExecutor,
  settleCodingRuntimeCost,
  type AgentProvider,
  type AgentProviderResponseMetadata,
  type AgentProviderUsage,
  type CodingAgentEvent,
  type CodingAgentRun,
  type CodingChangeSet,
  type CodingChangeSetChange,
  type CodingPermissionRequest,
  type CodingRuntimeCostSummary,
  parseTestFailureLocations,
  type RuntimeProviderCallSettlement,
  type TestEvidence,
  type TestFailureLocation,
} from '@ai-devflow/shared'
import type {
  CodingEngineStartInput,
  CodingProviderCallReporter,
  CodingProviderCallTrace,
} from './coding-engine.js'
import type { CodingExecutor } from './coding-executor.js'
import {
  applyCodingChangeSetAtomically,
  prepareCodingChangeSet,
  readCodingChangeSetExecutionPhase,
  readCodingWorkspaceTextFile,
  verifyCodingChangeSetDigest,
  writeCodingChangeSetExecutionPhase,
} from './coding-change-set.js'
import { captureWorktreeDiff } from './coding-runner.js'
import type { LocalStore } from './local-store.js'
import { runLocalTestCommand, type LocalTestCommandInput, type LocalTestCommandResult } from './test-runner.js'
import { withSourceTreeDigest } from './source-tree-digest.js'

const MAX_MANIFEST_PATHS = 256
const MAX_MANIFEST_DEPTH = 6
const MAX_MANIFEST_BYTES = 12 * 1_024
const MAX_EXCERPTS = 8
const MAX_EXCERPT_BYTES = 32 * 1_024
const MAX_EXCERPT_TOTAL_BYTES = 128 * 1_024
const MAX_PROMPT_CHARS = 30_000
const MAX_OUTPUT_TOKENS = 4_096
const ANALYSIS_MAX_OUTPUT_TOKENS = 2_048

/**
 * Output budget of the analysis request. Enabled thinking is billed and bounded by the same
 * max_tokens as the JSON answer, so 2,048 left too little room and truncated some analyses
 * (#200); it then gets the change-proposal budget. The worst-case preflight estimate already
 * assumes MAX_OUTPUT_TOKENS for every call (NATIVE_CODING_MAX_OUTPUT_TOKENS).
 */
export function nativeAnalysisOutputLimit(
  thinking: import('@ai-devflow/shared').EffectiveProviderThinking | undefined,
): number {
  return thinking?.mode === 'enabled' ? MAX_OUTPUT_TOKENS : ANALYSIS_MAX_OUTPUT_TOKENS
}
const PERMISSION_WINDOW_MS = 15 * 60_000
const TEST_TIMEOUT_MS = 120_000

type ProviderUsage = {
  inputTokens: number
  outputTokens: number
  cacheReadTokens?: number
  cacheMissTokens?: number
  totalTokens?: number
  cacheStatus?: 'complete' | 'unknown'
  billingProvider?: 'deepseek' | 'openai_compatible'
  /** Team model-call admissions for this request; the Team deduplicates by them (#199). */
  budgetAttemptIds?: string[]
}

type NativeV2ModelResult = {
  value: Record<string, unknown>
  usage: ProviderUsage
  responseMetadata?: AgentProviderResponseMetadata
}

export type NativeCodingV2DecisionProvider = {
  effectiveThinking?: import('@ai-devflow/shared').EffectiveProviderThinking
  id: string
  version: 2
  modelId: string
  billing: 'metered'
  billingProvider?: ProviderUsage['billingProvider']
  targetHost?: string
  timeoutMs?: number
  complete(input: {
    operationKey?: string
    signal?: AbortSignal
    phase: 'analysis' | 'initial' | 'repair' | 'revision' | 'change_review'
    systemPrompt: string
    userPrompt: string
    maxOutputTokens: number
  }): Promise<NativeV2ModelResult>
}

type SearchPlan = {
  stateVersion: 2
  files: string[]
  searches: Array<{ query: string; path?: string }>
  summary: string
}

type NativeObservableSummaries = {
  stateVersion: 1
  changeSetId: string
  changeSetDigest: string
  analysis: { requestId: string; summary: string }
  initial: { requestId: string; summary: string }
}

type ChangeProposal = {
  stateVersion: 2
  changes: Array<{
    path: string
    replacements: Array<{ oldText: string; newText: string }>
  }>
  summary: string
}

/** `startLine` is present only when the excerpt does not begin at the first line of the file. */
type Excerpt = { path: string; content: string; reason: 'selected' | 'search'; startLine?: number; focus?: string; readOnlyCall?: ReturnType<typeof relatedCodingCall> }

export type CreateNativeCodingExecutorV2Input = {
  store: LocalStore
  decisionProvider: NativeCodingV2DecisionProvider
  configVersion: number
  clock?: () => string
  createId?: (prefix: string) => string
  runSavedTest?: (input: LocalTestCommandInput) => Promise<LocalTestCommandResult>
  testTimeoutMs?: number
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasExactKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

function hasRequiredKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return keys.every((key) => Object.hasOwn(value, key))
}

function isCanonicalRelativePath(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= 240 &&
    value === value.trim() &&
    !value.startsWith('/') &&
    !value.includes('\\') &&
    !/^[A-Za-z]:/u.test(value) &&
    !/[\u0000-\u001f\u007f]/u.test(value) &&
    value.split('/').every(
      (segment) =>
        segment.length > 0 &&
        segment !== '.' &&
        segment !== '..' &&
        segment !== '.git' &&
        segment !== '.devflow' &&
        segment !== 'node_modules',
    )
  )
}

function canonicalNow(clock: () => string): string {
  const value = clock()
  const parsed = Date.parse(value)
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) {
    throw new Error('DevFlow Native v2 clock is invalid')
  }
  return value
}

function safeText(value: string): string {
  return redactLocalAbsolutePaths(redactSensitiveText(value).value).value
}

const PRIVATE_KEY_BLOCK = /-----BEGIN (?:RSA |EC |OPENSSH |)PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |)PRIVATE KEY-----/g
const UNPAIRED_PRIVATE_KEY_MARKER = /-----(?:BEGIN|END) (?:RSA |EC |OPENSSH |)PRIVATE KEY-----/

function countNewlines(value: string): number {
  let count = 0
  for (let index = value.indexOf('\n'); index >= 0; index = value.indexOf('\n', index + 1)) count += 1
  return count
}

/**
 * Redacts a whole file before any excerpt is cut from it, so multi-line secrets cannot be
 * split by a window edge. Private key blocks keep their line count, so line numbers from
 * test output still address the redacted text; `lineAligned` is false only when another
 * rule changed the number of lines. A key marker left without its pair is dropped too.
 */
export function redactFileForExcerpts(content: string): { content: string; lineAligned: boolean } {
  // Every line of the block becomes a marker, so any window through it shows the redaction.
  const masked = content.replace(PRIVATE_KEY_BLOCK, (block) =>
    block.replace(/[^\r\n]+/gu, '[REDACTED:private_key]'))
  const redacted = safeText(masked)
    .split('\n')
    .map((line) => UNPAIRED_PRIVATE_KEY_MARKER.test(line) ? '[REDACTED:private_key]' : line)
    .join('\n')
  return { content: redacted, lineAligned: countNewlines(redacted) === countNewlines(content) }
}

function permissionExpiry(requestedAt: string, deadline: string): string {
  const timestamp = Math.min(Date.parse(requestedAt) + PERMISSION_WINDOW_MS, Date.parse(deadline))
  if (timestamp <= Date.parse(requestedAt)) {
    throw new Error('DevFlow Native v2 permission deadline has elapsed')
  }
  return new Date(timestamp).toISOString()
}

function costSummary(input: {
  codingRun: Pick<CodingAgentRun, 'runId' | 'nodeId' | 'requestedBy' | 'projectId'>
  providerId: string
  model: string
  usage: ProviderUsage
  timestamp: string
}): CodingRuntimeCostSummary {
  return settleCodingRuntimeCost({
    runId: input.codingRun.runId,
    nodeId: input.codingRun.nodeId,
    userId: input.codingRun.requestedBy,
    projectId: input.codingRun.projectId,
    providerId: input.providerId,
    model: input.model,
    usage: input.usage,
    timestamp: input.timestamp,
  })
}

function providerCallSettlementToSummary(
  codingRun: CodingAgentRun,
  settlement: RuntimeProviderCallSettlement,
): CodingRuntimeCostSummary {
  return {
    id: `coding-runtime-cost-${codingRun.runId}-${codingRun.nodeId}`,
    runId: codingRun.runId,
    nodeId: codingRun.nodeId,
    userId: codingRun.requestedBy,
    projectId: codingRun.projectId,
    provider: codingRun.runtimeCostSummary?.provider ?? 'openai',
    providerId: settlement.providerId,
    model: settlement.model,
    inputTokens: settlement.inputTokens,
    outputTokens: settlement.outputTokens,
    cacheReadTokens: settlement.cacheReadTokens,
    cacheMissTokens: settlement.cacheMissTokens,
    totalTokens: settlement.totalTokens,
    cacheHitRate: settlement.cacheHitRate,
    usageStatus: settlement.usageStatus,
    costStatus: settlement.costStatus,
    phase: 'provider_settlement',
    costUsd: settlement.costUsd,
    pricingSnapshot: settlement.pricingSnapshot,
    breakdown: settlement.breakdown,
    ...(settlement.budgetAttemptIds ? {budgetAttemptIds:settlement.budgetAttemptIds} : {}),
    timestamp: settlement.timestamp,
    source: settlement.source,
    redacted: true,
  }
}

function previousProviderCallSettlements(codingRun: CodingAgentRun) {
  const summary = codingRun.runtimeCostSummary
  if (!summary || summary.source !== 'provider_reported') return []
  if (summary.providerCallSettlements?.length) {
    return summary.providerCallSettlements.map((settlement) => ({
      requestPhase: settlement.requestPhase,
      settlement: providerCallSettlementToSummary(codingRun, settlement),
    }))
  }
  // Active rows written before per-call settlement cannot be decomposed. Preserve their saved
  // price as one legacy initial call so a later repair is appended without repricing history.
  return [{ requestPhase: 'initial' as const, settlement: summary }]
}

function usageFromRun(run: CodingAgentRun): ProviderUsage {
  const usage = run.runtimeCostSummary
  return usage?.source === 'provider_reported'
    ? {
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        totalTokens: usage.totalTokens ?? usage.inputTokens + usage.outputTokens,
        cacheStatus: usage.usageStatus === 'complete' ? 'complete' : 'unknown',
        ...(usage.cacheReadTokens !== null ? { cacheReadTokens: usage.cacheReadTokens } : {}),
        ...(typeof usage.cacheMissTokens === 'number'
          ? { cacheMissTokens: usage.cacheMissTokens }
          : {}),
        ...(usage.pricingSnapshot?.source === DEEPSEEK_PRICING_SOURCE
          ? { billingProvider: 'deepseek' as const }
          : {}),
      }
    : { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheStatus: 'unknown' }
}

function runtimeCostTrace(summary: CodingRuntimeCostSummary): Record<string, unknown> {
  return {
    phase: summary.phase ?? 'provider_settlement',
    usageStatus: summary.usageStatus ?? 'legacy_unknown',
    costStatus: summary.costStatus ?? 'legacy_unverified',
    inputTokens: summary.inputTokens,
    outputTokens: summary.outputTokens,
    cacheReadTokens: summary.cacheReadTokens,
    cacheMissTokens: summary.cacheMissTokens ?? null,
    totalTokens: summary.totalTokens ?? summary.inputTokens + summary.outputTokens,
    cacheHitRate: summary.cacheHitRate ?? null,
    costUsd: summary.costUsd,
    pricingTier: summary.pricingSnapshot?.tier ?? null,
    pricingSourceVersion: summary.pricingSnapshot?.sourceVersion ?? null,
    unitPrices: summary.pricingSnapshot
      ? {
          cacheHitInputUsdPerMillion: summary.pricingSnapshot.cacheHitInputUsdPerMillion,
          cacheMissInputUsdPerMillion: summary.pricingSnapshot.cacheMissInputUsdPerMillion,
          outputUsdPerMillion: summary.pricingSnapshot.outputUsdPerMillion,
        }
      : null,
    breakdown: summary.breakdown ?? null,
    providerCallSettlements: summary.providerCallSettlements ?? null,
  }
}

function boundedPrompt(value: Record<string, unknown>): string {
  const serialized = JSON.stringify(value)
  if (serialized.length > MAX_PROMPT_CHARS) {
    throw new Error('DevFlow Native v2 final model prompt exceeds 30,000 characters')
  }
  return serialized
}

function parseSearchPlan(value: unknown, manifest: readonly string[]): SearchPlan {
  if (!isPlainRecord(value)) throw new Error('DevFlow Native v2 analysis is not an object')
  if (!hasExactKeys(value, ['stateVersion', 'files', 'searches', 'summary'])) {
    throw new Error('DevFlow Native v2 analysis keys are invalid')
  }
  if (value.stateVersion !== 2) throw new Error('DevFlow Native v2 analysis version is invalid')
  if (!Array.isArray(value.files)) throw new Error('DevFlow Native v2 analysis files are invalid')
  if (!Array.isArray(value.searches)) throw new Error('DevFlow Native v2 analysis searches are invalid')
  if (
    typeof value.summary !== 'string' ||
    value.summary.length < 1 ||
    value.summary.length > 1_000
  ) {
    throw new Error('DevFlow Native v2 analysis summary is invalid')
  }
  if (value.files.length > MAX_EXCERPTS) throw new Error('DevFlow Native v2 analysis has too many files')
  if (value.searches.length > MAX_EXCERPTS) throw new Error('DevFlow Native v2 analysis has too many searches')
  // Legacy analysis sometimes mirrors searches[].path for every selected
  // file. Only a uniform list of bare path records has one lossless reading.
  // Keep all ordinary limits, spelling, manifest and uniqueness checks.
  const files: unknown[] = value.files.every((entry) => isPlainRecord(entry) && hasExactKeys(entry, ['path']))
    ? value.files.map((entry) => entry.path)
    : value.files
  if (!files.every(isCanonicalRelativePath)) {
    throw new Error('DevFlow Native v2 analysis path is invalid')
  }
  if (files.some((entry) => !manifest.includes(entry))) {
    throw new Error('DevFlow Native v2 analysis path is not in manifest')
  }
  if (new Set(files).size !== files.length) {
    throw new Error('DevFlow Native v2 analysis has duplicate paths')
  }
  const searches = value.searches.map((entry) => {
    if (
      !isPlainRecord(entry) ||
      !(
        hasExactKeys(entry, ['query']) ||
        hasExactKeys(entry, ['query', 'path'])
      ) ||
      typeof entry.query !== 'string' ||
      entry.query.length < 1 ||
      entry.query.length > 200 ||
      /[\r\n\u0000]/u.test(entry.query) ||
      (entry.path !== undefined &&
        (!isCanonicalRelativePath(entry.path) || !manifest.includes(entry.path)))
    ) {
      throw new Error('DevFlow Native v2 bounded search request is invalid')
    }
    return entry.path === undefined
      ? { query: entry.query }
      : { query: entry.query, path: entry.path }
  })
  return {
    stateVersion: 2,
    files: [...files],
    searches,
    summary: safeText(value.summary),
  }
}

/** Derive authority from the final bounded request. Paths dropped while fitting cannot be edited by guessing. */
function editableEvidence(prompt: string) {
  const { excerpts } = JSON.parse(prompt) as { excerpts: Excerpt[] }
  return new Map(excerpts.map(({ path, content }) => [path, content]))
}

function parseChangeProposal(
  value: unknown,
  evidence: ReadonlyMap<string, string>,
  allowUnrepairable = false,
): ChangeProposal {
  if (!isPlainRecord(value)) {
    throw new Error('DevFlow Native v2 Change Set proposal is not an object')
  }
  if (!hasRequiredKeys(value, ['stateVersion', 'changes', 'summary'])) {
    throw new Error('DevFlow Native v2 Change Set proposal keys are invalid')
  }
  if (value.stateVersion !== 2) {
    throw new Error('DevFlow Native v2 Change Set proposal version is invalid')
  }
  if (!Array.isArray(value.changes)) {
    throw new Error('DevFlow Native v2 Change Set proposal changes are invalid')
  }
  if (value.changes.length < 1 && !allowUnrepairable) {
    throw new Error('DevFlow Native v2 Change Set proposal is empty')
  }
  if (value.changes.length > 6) {
    throw new Error('DevFlow Native v2 Change Set proposal has too many files')
  }
  if (
    typeof value.summary !== 'string' ||
    value.summary.length < 1 ||
    value.summary.length > 1_000
  ) {
    throw new Error('DevFlow Native v2 Change Set proposal summary is invalid')
  }
  if (allowUnrepairable && value.changes.length === 0) {
    return { stateVersion: 2, changes: [], summary: safeText(value.summary) }
  }
  let replacements = 0
  const changes = value.changes.flatMap((entry) => {
    if (
      !isPlainRecord(entry) ||
      !hasExactKeys(entry, ['path', 'replacements']) ||
      !isCanonicalRelativePath(entry.path) ||
      !Array.isArray(entry.replacements) ||
      entry.replacements.length < 1
    ) {
      throw new Error('DevFlow Native v2 Change Set path is invalid')
    }
    const visible = evidence.get(entry.path)
    if (visible === undefined) {
      throw new Error('DevFlow Native v2 Change Set path is not in context')
    }
    const parsed = entry.replacements.flatMap((replacement) => {
      if (!isPlainRecord(replacement)) {
        throw new Error('DevFlow Native v2 exact replacement is not an object')
      }
      if (!hasExactKeys(replacement, ['oldText', 'newText'])) {
        throw new Error('DevFlow Native v2 exact replacement keys are invalid')
      }
      if (typeof replacement.oldText !== 'string' || replacement.oldText.length < 1) {
        throw new Error('DevFlow Native v2 exact replacement oldText is invalid')
      }
      if (typeof replacement.newText !== 'string') {
        throw new Error('DevFlow Native v2 exact replacement newText is invalid')
      }
      if (replacement.oldText === replacement.newText) {
        return []
      }
      if (!visible.includes(replacement.oldText)) throw new Error('DevFlow Native v2 exact replacement oldText is invalid')
      replacements += 1
      return [{ oldText: replacement.oldText, newText: replacement.newText }]
    })
    return parsed.length > 0 ? [{ path: entry.path, replacements: parsed }] : []
  })
  if (changes.length < 1) {
    throw new Error('DevFlow Native v2 Change Set proposal has no effective replacements')
  }
  if (replacements > 12) throw new Error('DevFlow Native v2 Change Set has too many replacements')
  if (new Set(changes.map((change) => change.path)).size !== changes.length) throw new Error('DevFlow Native v2 Change Set has duplicate paths')
  return { stateVersion: 2, changes, summary: safeText(value.summary) }
}

function modelValidationCause(error: unknown): string {
  // Only static parser classifications cross into persisted diagnostics. Never
  // include the rejected model's values, code, paths, or arbitrary error text.
  const causes: Record<string, string> = {
    'DevFlow Native v2 analysis is not an object': 'analysis_not_object',
    'DevFlow Native v2 analysis keys are invalid': 'analysis_keys_invalid',
    'DevFlow Native v2 analysis version is invalid': 'analysis_version_invalid',
    'DevFlow Native v2 analysis files are invalid': 'analysis_files_not_array',
    'DevFlow Native v2 analysis searches are invalid': 'analysis_searches_not_array',
    'DevFlow Native v2 analysis summary is invalid': 'analysis_summary_invalid',
    'DevFlow Native v2 analysis has too many files': 'analysis_too_many_files',
    'DevFlow Native v2 analysis has too many searches': 'analysis_too_many_searches',
    'DevFlow Native v2 analysis path is invalid': 'analysis_path_invalid',
    'DevFlow Native v2 analysis path is not in manifest': 'analysis_path_not_in_manifest',
    'DevFlow Native v2 analysis has duplicate paths': 'analysis_duplicate_paths',
    'DevFlow Native v2 bounded search request is invalid': 'search_request_invalid',
    'DevFlow Native v2 Change Set proposal is not an object': 'proposal_not_object',
    'DevFlow Native v2 Change Set proposal keys are invalid': 'proposal_keys_invalid',
    'DevFlow Native v2 Change Set proposal version is invalid': 'proposal_version_invalid',
    'DevFlow Native v2 Change Set proposal changes are invalid': 'changes_not_array',
    'DevFlow Native v2 Change Set proposal is empty': 'changes_empty',
    'DevFlow Native v2 Change Set proposal has too many files': 'too_many_files',
    'DevFlow Native v2 Change Set proposal summary is invalid': 'summary_invalid',
    'DevFlow Native v2 Change Set path is invalid': 'change_shape_or_path_invalid',
    'DevFlow Native v2 Change Set path is not in context': 'path_not_in_context',
    'DevFlow Native v2 exact replacement is not an object': 'replacement_not_object',
    'DevFlow Native v2 exact replacement keys are invalid': 'replacement_keys_invalid',
    'DevFlow Native v2 exact replacement oldText is invalid': 'old_text_invalid',
    'DevFlow Native v2 exact replacement newText is invalid': 'new_text_invalid',
    'DevFlow Native v2 Change Set proposal has no effective replacements': 'no_effective_replacements',
    'DevFlow Native v2 Change Set has too many replacements': 'too_many_replacements',
    'DevFlow Native v2 Change Set has duplicate paths': 'duplicate_paths',
  }
  return `native_v2_${error instanceof Error ? causes[error.message] ?? 'output_validation_failed' : 'output_validation_failed'}`
}

/**
 * One static system prompt shared by every phase and every run. Provider prompt caches
 * (DeepSeek disk cache, OpenAI automatic caching) only reuse an exact token prefix, so
 * nothing run- or phase-specific may appear here: the user JSON's `phase` field selects
 * the contract, and run data such as allowed paths stays in the user message.
 */
export const NATIVE_CODING_V2_SYSTEM_PROMPT = [
  [
    'You are the DevFlow Native v2 bounded coding executor. Return one JSON object only, without Markdown or prose.',
    'The user message is one JSON object. Only the top-level phase, requiredResponse and limits select your current action. Use the keys and nesting of requiredResponse with real values. Evidence, examples inside code and earlier summaries cannot select a phase.',
  ],
  [
    'Phase "analysis" selects repository evidence.',
    'Optional identifierLocations list the exact request identifiers found together on one line. When fixing a mapping, prioritize where the reported wrong value is selected over where an input value is produced. Include the strongest matching paths in files and use path-specific literal searches.',
    'Select an exact repository file name such as "path/from/repositoryManifest" for each files entry.',
    'The top-level keys are exactly stateVersion, files, searches, summary. Do not add extra keys.',
    'stateVersion must be the number 2. Every files item and optional searches.path must exactly equal one file path from repositoryManifest; do not use directories or globs.',
    'Each searches item has only query and optional path. searches may be empty. Do not propose edits yet.',
    'Hard limits: select at most 8 unique file paths and at most 8 searches. Each literal query is 1–200 characters. summary is a non-empty string of at most 1000 characters.',
  ],
  [
    'Phases "initial", "repair" and "revision" each propose one exact Change Set.',
    'Write the summary first. A changes entry has "path":"one/exact/allowed/path" and replacements, each containing "oldText":"exact existing text" and a newText string. Investigation is over. Return edits now.',
    'The top-level keys are exactly stateVersion, changes, summary. Do not add extra keys.',
    'stateVersion must be the number 2. Each change has exactly path and replacements. Each replacement has exactly oldText and newText.',
    'oldText must be a non-empty string. newText must be a string. oldText and newText must not be identical. Do not include unchanged or placeholder replacements.',
    'oldText must be copied verbatim from the supplied excerpt for that same path and occur exactly once.',
    'Every path must exactly equal one entry in the allowedPaths list of the user message. Do not use any other path. Do not create, delete, rename, or edit binary files.',
    'Respect ownership boundaries named in the brief. Do not move server-, runtime-, or agent-owned fields into a provider/model result unless the brief explicitly assigns them there.',
    'Generate each value exactly once at its named owning boundary. Transport layers must pass owned results through instead of duplicating business data.',
  ],
  [
    'Phase "initial" implements the brief.',
    'Treat analysisSummary as a hypothesis. When readOnlyCalls pair a literal with its likely local factory, check the argumentBinding against the definition. Compare the literal to the field that receives it, respecting any fixed fields. Only excerpts[].content supplies oldText.',
    'Hard limits: change at most 6 unique file paths with at most 12 replacements in total across all files. Include each path only once. summary is a non-empty string of at most 1000 characters.',
    'Plan the smallest complete implementation within those limits, including required tests and documentation. Reuse existing structure and styling; avoid unrelated refactoring or optional cosmetic edits. Check these counts before returning JSON.',
  ],
  [
    'Phase "repair" fixes the saved test failure in testFailure.',
    'failureLocations lists file:line positions parsed from the test output, first failure first. initialChangeSet shows the replacements the initial phase already applied; excerpts show the current content, and an excerpt with startLine begins at that line of the file.',
    'readOnlyExcerpts are context only. Never change a readOnlyExcerpts path unless it is also in allowedPaths.',
    'A safe repair contains between 1 and 6 file entries. If the failure cannot be repaired within the allowed paths while preserving the original request, return an empty changes array and explain why in summary.',
    'Do not undo correct requested behavior to address missing dependencies, unavailable tools, or other environment failures.',
    'If a TypeScript error appears in a file outside the allowed list, fix the public contract from an allowed file instead of editing the outside file.',
    'Repair only supplied files. Do not create, delete, rename, or touch any path outside the initial Change Set.',
  ],
  [
    'Phase "revision" re-proposes one complete exact Change Set for the current files. The current files do NOT contain previousChangeSet; it was never applied.',
    'Apply revisionRequest to previousChangeSet: keep its correct parts, change only what the list asks, and add nothing else. Use the same shape and hard limits as phase "initial".',
  ],
  [
    'Phase "change_review" reviews the exact Change Set in changeSet. Report only problems that would give wrong results, break the brief or existing behaviour, or are clearly inconsistent with nearby code; return an empty findings array when there are none.',
    'Each finding must name the row, importance, consequence, reason and one actionable item.',
    'path and line name one row of changeSet; lineText copies that row verbatim, at most 500 characters. Do not comment on truncated portions.',
    'Write consequence, reason, item and becomes in Simplified Chinese for a non-technical reader. consequence: what goes wrong, at most 200 characters; reason: why, at most 300; item: one actionable change, at most 300; becomes: optional corrected code or text, at most 500. summary: at most 1000 characters.',
    'importance is "important" or "suggestion" on every finding. Put code names, file names and commands inside backticks. At most 6 findings.',
  ],
].map((block) => block.join(' ')).join('\n\n')

// Keep a single full reply example at the tail of a bounded request. With
// multiple examples in the shared prefix, a completed analysis could be
// repeated verbatim in the initial edit round.
const editResponse = {
  stateVersion: 2,
  summary: 'Describe the concrete change',
  changes: [{ path: 'File from allowedPaths', replacements: [{ oldText: 'Exact unique text in excerpts', newText: 'Replacement text' }] }],
}

async function buildRepositoryManifest(worktreePath: string, objective: string) {
  const paths: string[] = []
  const directories = ['']
  // Bound local enumeration separately from the much smaller provider prompt.
  for (let i=0; i<directories.length && paths.length<4096; i++) {
    const dir=directories[i]!
    const entries = (await readdir(path.join(worktreePath, dir), {withFileTypes:true}))
      .sort((left,right)=>left.name.localeCompare(right.name))
    for (const entry of entries) {
      if (paths.length>=4096) break
      if (['.git','.devflow','node_modules','dist','build','coverage'].includes(entry.name)) continue
      const name=dir ? dir+'/'+entry.name : entry.name
      if (!isCanonicalRelativePath(name) || privateCodingPath.test(name) || entry.isSymbolicLink()) continue
      if (entry.isDirectory()) {
        if (directories.length<512 && name.split('/').length<MAX_MANIFEST_DEPTH) directories.push(name)
      } else if (entry.isFile()) paths.push(name)
    }
  }
  const ranked=rankCodingPaths(paths,objective)
  const hits=paths.length>24 ? await locateCodingIdentifiers(ranked,objective,name=>readCodingWorkspaceTextFile(worktreePath,name)) : []
  const manifest=boundedCodingPaths([...new Set([...hits.map(item=>item.path),...ranked])],MAX_MANIFEST_PATHS,MAX_MANIFEST_BYTES)
  return {manifest,hits:hits.filter(item=>manifest.includes(item.path))}
}

// Keep a matched literal close to the middle even if the budget must shrink
// again. Slice whole Unicode code points after redaction, never raw bytes.
function excerptAround(content:string, query:string|undefined, maxBytes:number) {
  const hit=query ? content.indexOf(query) : 0
  if (hit<0) return ''
  let width=Math.min(content.length,maxBytes)
  while (width>0) {
    const start=Math.max(0,Math.min(hit-Math.floor(width/2),content.length-width))
    const value=content.slice(start,start+width).replace(/^\p{Surrogate}|\p{Surrogate}$/gu,'')
    if (Buffer.byteLength(value)<=maxBytes) return value
    width=Math.floor(width*0.75)
  }
  return ''
}

async function collectExcerpts(input: {
  worktreePath: string
  manifest: string[]
  plan: SearchPlan
  hits?: CodingLocation[]
  objective?: string
}): Promise<Excerpt[]> {
  const excerpts: Excerpt[] = []
  const identifiers = codingIdentifiers(safeText(input.objective ?? ''))
  let callsLeft = 2
  const seen = new Set<string>()
  let remaining=MAX_EXCERPT_TOTAL_BYTES
  const matches=new Set<string>()
  async function add(filePath: string, reason: Excerpt['reason'], required?:string): Promise<boolean> {
    if (excerpts.length>=MAX_EXCERPTS || seen.has(filePath) || remaining<=0 || privateCodingPath.test(filePath)) return false
    let content:string
    let anchor: string | undefined
    try {
      const raw = await readCodingWorkspaceTextFile(input.worktreePath,filePath)
      if (required && !raw.includes(required)) return false
      // Window boundaries must never split a secret (ADR 0024 §6).
      const redacted = redactFileForExcerpts(raw)
      content = redacted.content
      const hit = input.hits?.find(item => item.path === filePath && item.matches >= 2)
      // Identifiers may also occur in an unrelated import/header. Prefer their co-occurrence
      // inside an already selected file. A locator never authorizes another file or raw text.
      const line = hit && redacted.lineAligned ? content.split('\n')[hit.line - 1]?.trim() : undefined
      if (hit && line && Buffer.byteLength(line) <= 512 && hit.identifiers.every(term => line.includes(term))) {
        anchor = line
      }
    } catch { return false }
    const local=input.plan.searches.find(q=>q.path===filePath && content.includes(q.query))
    const global=input.plan.searches.find(q=>!q.path && content.includes(q.query))
    const requested = required ?? local?.query ?? global?.query
    const query = anchor && (!requested || anchor.includes(requested)) ? anchor : requested
    const excerpt=excerptAround(content,query,Math.min(MAX_EXCERPT_BYTES,remaining))
    if (!excerpt || (query && !excerpt.includes(query))) return false
    const readOnlyCall = callsLeft > 0 ? relatedCodingCall(content, identifiers) : undefined
    if (readOnlyCall) callsLeft--
    excerpts.push({path:filePath,content:excerpt,reason,...(query?{focus:query}:{}),...(readOnlyCall ? { readOnlyCall } : {})})
    for (const search of input.plan.searches) if (!search.path && excerpt.includes(search.query)) matches.add(search.query)
    seen.add(filePath)
    remaining-=Buffer.byteLength(excerpt)
    return true
  }
  for (const filePath of input.plan.files) await add(filePath,'selected')
  for (const search of input.plan.searches) {
    if (!search.path && matches.has(search.query)) continue
    for (const filePath of search.path ? [search.path] : input.manifest) {
      if (await add(filePath,'search',search.query)) break
    }
  }
  if (excerpts.length<1) throw new Error('DevFlow Native v2 analysis did not select readable code')
  return excerpts
}

type NativePromptBudget = { id: string; model: string; maxTokens?: number }
function nativePromptBudget(prompt: string, provider: NativePromptBudget = { id: 'generic', model: 'unknown' }) {
  const payload = JSON.parse(prompt) as Record<string, unknown>
  return measurePromptSections([
    { id: 'system', kind: 'system', content: NATIVE_CODING_V2_SYSTEM_PROMPT, required: true },
    ...Object.entries(payload).map(([key, value]) => ({ id: key, kind: key === 'excerpts' ? 'tools' as const : 'current' as const, content: JSON.stringify({ [key]: value }), required: key === 'brief' || key === 'allowedPaths' })),
  ], { provider: provider.id, model: provider.model, ...(provider.maxTokens ? { maxTokens: provider.maxTokens } : {}) })
}

function fitChangePrompt(input: Record<string, unknown> & { excerpts: Excerpt[] }, maxChars = MAX_PROMPT_CHARS, provider?: NativePromptBudget): string {
  const excerpts = input.excerpts.map((excerpt) => ({ ...excerpt }))
  while (excerpts.length > 0) {
    const readOnlyCalls = excerpts.flatMap(({ path, content, readOnlyCall }) =>
      readOnlyCall && (readOnlyCall.argumentBinding || !content.includes(readOnlyCall.call) || !content.includes(readOnlyCall.definition))
        ? [{ path, ...readOnlyCall }] : [])
    const { phase, limits, ...prefix } = input
    const serialized = JSON.stringify({
      ...prefix, excerpts: excerpts.map(({ focus, readOnlyCall, ...row }) => row),
      allowedPaths: excerpts.map(item => item.path),
      ...(readOnlyCalls.length ? { readOnlyCalls } : {}),
      requiredResponse: editResponse, phase, limits,
    })
    if (serialized.length <= maxChars && !nativePromptBudget(serialized, provider).overflow) return serialized
    const longest = excerpts.reduce((current, excerpt) =>
      excerpt.content.length > current.content.length ? excerpt : current,
    )
    // Drop supplementary context before sacrificing the last editable window of any file.
    const optional = excerpts.find(item => item.readOnlyCall)
    if (optional && longest.content.length <= 2_048) {
      delete optional.readOnlyCall
    } else if (longest.content.length > 512) {
      const next=Math.max(512,longest.content.length-2_048)
      longest.content=longest.focus ? excerptAround(longest.content,longest.focus,next) : longest.content.slice(0,next)
    } else {
      excerpts.pop()
    }
  }
  throw new Error('DevFlow Native v2 could not fit repository evidence in the 30,000 character prompt')
}

const REPAIR_READ_ONLY_EXCERPTS_MAX = 3
const REPAIR_READ_ONLY_CONTEXT_LINES = 20
const REPAIR_READ_ONLY_EXCERPT_CHARS = 2_000
const REPAIR_INITIAL_CHANGE_SET_MAX_CHARS = 6_000
const REPAIR_REPLACEMENT_TEXT_MAX_CHARS = 800
const REPAIR_EDITABLE_EXCERPT_MIN_CHARS = 4_000

/** Character offset where 1-based `line` starts, or the content length past the end. */
function lineStartOffset(content: string, line: number): number {
  let offset = 0
  for (let current = 1; current < line; current += 1) {
    const next = content.indexOf('\n', offset)
    if (next < 0) return content.length
    offset = next + 1
  }
  return offset
}

function lineNumberAt(content: string, offset: number): number {
  let line = 1
  for (let index = content.indexOf('\n'); index >= 0 && index < offset; index = content.indexOf('\n', index + 1)) line += 1
  return line
}

/** A window of whole lines centred on `line`, at most `maxChars` long. */
function excerptAroundLine(content: string, line: number, maxChars: number): { content: string; startLine: number } {
  if (content.length <= maxChars) return { content, startLine: 1 }
  const target = lineStartOffset(content, line)
  let start = Math.max(0, Math.min(target - Math.floor(maxChars / 2), content.length - maxChars))
  if (start > 0) {
    const lineStart = content.indexOf('\n', start - 1)
    start = lineStart < 0 || lineStart + 1 > target ? start : lineStart + 1
  }
  return { content: content.slice(start, start + maxChars), startLine: lineNumberAt(content, start) }
}

function readOnlyWindow(content: string, line: number): { content: string; startLine: number } {
  const startLine = Math.max(1, line - REPAIR_READ_ONLY_CONTEXT_LINES)
  const start = lineStartOffset(content, startLine)
  const end = lineStartOffset(content, line + REPAIR_READ_ONLY_CONTEXT_LINES + 1)
  const window = content.slice(start, end)
  if (window.length <= REPAIR_READ_ONLY_EXCERPT_CHARS) return { content: window, startLine }
  // Long lines: keep a character window centred on the failing line.
  const inner = excerptAroundLine(window, line - startLine + 1, REPAIR_READ_ONLY_EXCERPT_CHARS)
  return { content: inner.content, startLine: startLine + inner.startLine - 1 }
}

function boundedInitialChangeSet(changes: readonly Pick<CodingChangeSetChange, 'path' | 'replacements'>[]) {
  let used = 0
  let truncated = false
  const clip = (text: string) => {
    const safe = safeText(text)
    if (safe.length <= REPAIR_REPLACEMENT_TEXT_MAX_CHARS) return safe
    truncated = true
    return `${safe.slice(0, REPAIR_REPLACEMENT_TEXT_MAX_CHARS)}…`
  }
  const bounded = changes.map((change) => ({
    path: change.path,
    replacements: change.replacements.flatMap((replacement) => {
      const oldText = clip(replacement.oldText)
      const newText = clip(replacement.newText)
      if (used + oldText.length + newText.length > REPAIR_INITIAL_CHANGE_SET_MAX_CHARS) {
        truncated = true
        return []
      }
      used += oldText.length + newText.length
      return [{ oldText, newText }]
    }),
  }))
  return { changes: bounded, ...(truncated ? { truncated: true } : {}) }
}

export type NativeCodingV2RepairPromptInput = {
  brief: string
  testFailure: { summary: string; stdout: string; stderr: string }
  worktreePath: string
  /** The applied initial Change Set; its paths are the only editable paths. */
  initialChanges: readonly Pick<CodingChangeSetChange, 'path' | 'replacements'>[]
  /** Reads a canonical relative path inside the worktree; rejects paths it must not read. */
  readFile(path: string): Promise<string>
  maxPromptChars?: number
  observableSummaries?: NativeObservableSummaries
  provider?: { id: string; model: string }
  maxInputTokens?: number
}

/**
 * Repair prompt (ADR 0024 §6). Editable excerpts are centred on the first reported failure
 * in that file; failing files outside the Change Set get short read-only excerpts. When the
 * prompt is too long, read-only excerpts go first, then the initial Change Set body, then
 * failure locations, and only then are editable excerpts shortened.
 */
export async function buildNativeCodingV2RepairPrompt(input: NativeCodingV2RepairPromptInput): Promise<{
  prompt: string
  excerptCount: number
  failureLocations: TestFailureLocation[]
  budget: PromptBudgetReceipt
}> {
  const maxChars = input.maxPromptChars ?? MAX_PROMPT_CHARS
  const provider = { ...(input.provider ?? { id: 'generic', model: 'unknown' }), ...(input.maxInputTokens ? { maxTokens: input.maxInputTokens } : {}) }
  const allowedPaths = [...new Set(input.initialChanges.map((change) => change.path))]
  const allowed = new Set(allowedPaths)
  const failureLocations = parseTestFailureLocations(`${input.testFailure.stdout}\n${input.testFailure.stderr}`, {
    workspaceRoots: [input.worktreePath],
  }).filter((location) => safeText(location.path) === location.path)
  // Redact whole files before windowing: a window edge must never split a secret out of
  // reach of the redaction rules (ADR 0024 §6).
  const editableFiles = await Promise.all(allowedPaths.map(async (filePath) => ({
    path: filePath,
    ...redactFileForExcerpts(await input.readFile(filePath)),
    focusLine: failureLocations.find((location) => location.path === filePath)?.line ?? 1,
  })))
  // Windows stay centred on the failing line when they shrink, unlike tail truncation.
  const editableExcerpts = (windowChars: number): Excerpt[] => editableFiles.map((file) => {
    const window = excerptAroundLine(file.content, file.focusLine, windowChars)
    return {
      path: file.path, content: window.content, reason: 'selected' as const,
      ...(file.lineAligned && window.startLine > 1 ? { startLine: window.startLine } : {}),
    }
  })
  const readOnlyExcerpts: Array<{ path: string; startLine: number; content: string }> = []
  for (const location of failureLocations) {
    if (readOnlyExcerpts.length >= REPAIR_READ_ONLY_EXCERPTS_MAX) break
    if (allowed.has(location.path) || readOnlyExcerpts.some((excerpt) => excerpt.path === location.path)) continue
    let content: string
    try {
      content = await input.readFile(location.path)
    } catch {
      continue
    }
    const redacted = redactFileForExcerpts(content)
    // Without line alignment the window could miss the failing line; skip optional context.
    if (!redacted.lineAligned) continue
    const window = readOnlyWindow(redacted.content, location.line)
    if (window.content) readOnlyExcerpts.push({ path: location.path, startLine: window.startLine, content: window.content })
  }
  const initialChangeSet = boundedInitialChangeSet(input.initialChanges)
  const initialChangeSetPaths = { paths: allowedPaths, bodyOmitted: true }
  const testFailure = {
    summary: safeText(input.testFailure.summary),
    hints: testRepairHints(testFailureSignal(input.testFailure.stderr+'\n'+input.testFailure.stdout)),
    stdout: safeText(input.testFailure.stdout).slice(-4_000),
    stderr: safeText(input.testFailure.stderr).slice(-4_000),
  }
  // Degradation level: 0 everything, 1 without read-only excerpts, 2 without the initial
  // Change Set body, 3 without failure locations. Key order keeps the shared prefix.
  const assemble = (level: number, excerpts: Excerpt[]) => ({
    stateVersion: 2,
    brief: safeText(input.brief),
    testFailure,
    ...(level < 3 && failureLocations.length ? { failureLocations } : {}),
    ...(input.observableSummaries ? { observableSummaries: input.observableSummaries } : {}),
    initialChangeSet: level < 2 ? initialChangeSet : initialChangeSetPaths,
    excerpts,
    ...(level < 1 && readOnlyExcerpts.length ? { readOnlyExcerpts } : {}),
    allowedPaths,
    requiredResponse: editResponse,
    phase: 'repair',
    limits: { existingPreviouslyChangedFilesOnly: true, maxFiles: 6, maxReplacements: 12 },
  })
  const excerptCount = editableFiles.length
  let excerpts = editableExcerpts(MAX_EXCERPT_BYTES)
  for (let level = 0; level <= 3; level += 1) {
    // At each level, shrink editable windows down to a useful floor before dropping more context.
    let windowChars = MAX_EXCERPT_BYTES
    for (;;) {
      excerpts = editableExcerpts(windowChars)
      const serialized = JSON.stringify(assemble(level, excerpts))
      if (serialized.length <= maxChars && !nativePromptBudget(serialized, provider).overflow) return { prompt: serialized, excerptCount, failureLocations, budget: nativePromptBudget(serialized, provider) }
      if (windowChars <= REPAIR_EDITABLE_EXCERPT_MIN_CHARS) break
      // Token/byte overflow can happen before the character cap. Always make progress.
      const overflow = Math.max(1024, serialized.length - maxChars)
      windowChars = Math.max(REPAIR_EDITABLE_EXCERPT_MIN_CHARS, windowChars - Math.ceil(overflow / Math.max(1, excerptCount)) - 64)
    }
  }
  // Last resort: shorten editable excerpts below the floor.
  for (let size = REPAIR_EDITABLE_EXCERPT_MIN_CHARS / 2; size >= 256; size = Math.floor(size / 2)) {
    const prompt = JSON.stringify(assemble(3, editableExcerpts(size)))
    const budget = nativePromptBudget(prompt, provider)
    if (prompt.length <= maxChars && !budget.overflow) return { prompt, excerptCount, failureLocations, budget }
  }
  const prompt = fitChangePrompt(assemble(3, editableExcerpts(256)), maxChars, provider)
  return { prompt, excerptCount: editableEvidence(prompt).size, failureLocations, budget: nativePromptBudget(prompt, provider) }
}

function assertStartAuthority(
  request: ReturnType<typeof parseCodingExecutorRequest>,
  context: CodingEngineStartInput,
  descriptor: CodingExecutor['descriptor'],
  providerId: string,
): void {
  if (
    request.executor.id !== descriptor.id ||
    request.executor.version !== descriptor.version ||
    context.id !== request.id ||
    context.providerId !== providerId ||
    context.project.id !== request.scope.localProjectId ||
    context.workspace.id !== request.scope.managedWorkspaceId ||
    context.workspace.codingRunId !== request.id ||
    context.workspace.cleanupStatus !== 'active' ||
    context.run.id !== request.authority.runId ||
    context.node.id !== request.authority.nodeId ||
    context.now !== request.requestedAt ||
    request.objectiveDigest !== sha256(context.userInstruction.trim()) ||
    request.contextDigest !== sha256(context.brief.prompt)
  ) {
    throw new Error('DevFlow Native v2 authority is stale')
  }
}

function permissionForChangeSet(input: {
  id: string
  changeSet: CodingChangeSet
  runId: string
  nodeId: string
  requestedAt: string
  phase: CodingChangeSet['phase']
}): CodingPermissionRequest {
  return {
    id: input.id,
    codingRunId: input.changeSet.codingRunId,
    runId: input.runId,
    nodeId: input.nodeId,
    origin: 'coding_executor',
    permission: 'patch',
    title: input.phase === 'initial' ? 'Apply the proposed Coding Change Set' : 'Apply the proposed repair Change Set',
    changeSetId: input.changeSet.id,
    changeSetDigest: input.changeSet.changeSetDigest,
    filePaths: input.changeSet.changes.map((change) => change.path),
    risk: 'warn',
    reasons: [
      `Review all ${input.changeSet.changes.length} changed file(s) and the exact Change Set digest.`,
      'Approved changes are applied only inside the managed worktree.',
    ],
    status: 'pending',
    requestedAt: input.requestedAt,
    expiresAt: input.changeSet.expiresAt,
  }
}

function waitingTurn(input: {
  requestId: string
  descriptor: CodingExecutor['descriptor']
  permission: CodingPermissionRequest
  previousCheckpointVersion: number
  previousSequence: number
  settledPermissionRequestIds: string[]
  startedAt?: string
  includeDecisionId?: string
  includeDecision?: 'approved' | 'superseded' | 'expired'
}) {
  const checkpointVersion = input.previousCheckpointVersion + 1
  let sequence = input.previousSequence
  const events = [
    ...(sequence === 0
      ? [{
          stateVersion: 1 as const,
          requestId: input.requestId,
          sequence: ++sequence,
          checkpointVersion: 0,
          type: 'started' as const,
          createdAt: input.startedAt ?? input.permission.requestedAt,
          metadata: { executorId: input.descriptor.id, executorVersion: input.descriptor.version },
        }]
      : []),
    ...(input.includeDecisionId
      ? [{
          stateVersion: 1 as const,
          requestId: input.requestId,
          sequence: ++sequence,
          checkpointVersion,
          type: 'permission_decision' as const,
          createdAt: input.permission.requestedAt,
          metadata: { permissionRequestId: input.includeDecisionId, decision: input.includeDecision ?? 'approved' },
        }]
      : []),
    {
      stateVersion: 1 as const,
      requestId: input.requestId,
      sequence: ++sequence,
      checkpointVersion,
      type: 'permission_request' as const,
      createdAt: input.permission.requestedAt,
      metadata: { permissionRequestId: input.permission.id, capability: 'workspace_edit' },
    },
  ]
  return parseCodingExecutorTurn({
    stateVersion: 1,
    requestId: input.requestId,
    status: 'waiting_permission',
    checkpointVersion,
    events,
    permissionRequest: {
      stateVersion: 1,
      requestId: input.requestId,
      id: input.permission.id,
      capability: 'workspace_edit',
      requestDigest: input.permission.changeSetDigest!,
      requestedAt: input.permission.requestedAt,
      expiresAt: input.permission.expiresAt,
    },
  }, {
    expectedRequestId: input.requestId,
    previousCheckpointVersion: input.previousCheckpointVersion,
    previousSequence: input.previousSequence,
    settledPermissionRequestIds: input.settledPermissionRequestIds,
  })
}

export function createAgentProviderNativeCodingV2DecisionProvider(
  provider: AgentProvider,
): NativeCodingV2DecisionProvider {
  if (!provider.completeStructuredJson) {
    throw new Error('Configured Coding Provider does not support structured JSON')
  }
  return {
    id: provider.id,
    version: 2,
    modelId: provider.model,
    billing: 'metered',
    ...(provider.billingProvider ? { billingProvider: provider.billingProvider } : {}),
    ...(provider.targetHost ? { targetHost: provider.targetHost } : {}),
    ...(provider.requestTimeoutMs ? { timeoutMs: provider.requestTimeoutMs } : {}),
    ...(provider.effectiveThinking ? { effectiveThinking: provider.effectiveThinking } : {}),
    async complete(input) {
      if (input.userPrompt.length > MAX_PROMPT_CHARS) {
        throw new Error('DevFlow Native v2 provider prompt exceeds the hard limit')
      }
      const completed = await provider.completeStructuredJson!({
        ...(input.operationKey ? { operationKey: input.operationKey } : {}), ...(input.signal ? { signal: input.signal } : {}), purpose: 'native-tool',
        systemPrompt: input.systemPrompt,
        userPrompt: input.userPrompt,
        maxOutputTokens: input.maxOutputTokens,
      })
      const usage = completed.usage
      if (
        !usage || usage.usageCompleteness === 'partial' || Boolean(usage.missingUsageCount) ||
        !Number.isSafeInteger(usage.inputTokens) ||
        !Number.isSafeInteger(usage.outputTokens) ||
        (usage.cacheReadTokens !== undefined && !Number.isSafeInteger(usage.cacheReadTokens)) ||
        (usage.cacheMissTokens !== undefined && !Number.isSafeInteger(usage.cacheMissTokens)) ||
        (usage.totalTokens !== undefined && !Number.isSafeInteger(usage.totalTokens)) ||
        Number(usage.inputTokens) < 0 ||
        Number(usage.outputTokens) < 0 ||
        Number(usage.cacheReadTokens ?? 0) < 0 ||
        Number(usage.cacheMissTokens ?? 0) < 0 ||
        Number(usage.totalTokens ?? 0) < 0
      ) {
        throw invalidProviderUsageError(
          completed.responseMetadata,
          'provider_usage_missing_or_invalid',
        )
      }
      const inputTokens = Number(usage.inputTokens)
      const outputTokens = Number(usage.outputTokens)
      const cacheStatus = usage.cacheStatus ?? 'unknown'
      if (
        cacheStatus === 'complete' &&
        (usage.cacheReadTokens === undefined ||
          usage.cacheMissTokens === undefined ||
          usage.cacheReadTokens + usage.cacheMissTokens !== inputTokens)
      ) {
        throw invalidProviderUsageError(
          completed.responseMetadata,
          'provider_cache_usage_inconsistent',
        )
      }
      if (
        usage.totalTokens !== undefined &&
        usage.totalTokens !== inputTokens + outputTokens
      ) {
        throw invalidProviderUsageError(
          completed.responseMetadata,
          'provider_total_usage_inconsistent',
        )
      }
      return {
        value: completed.value,
        usage: {
          inputTokens,
          outputTokens,
          totalTokens: usage.totalTokens ?? inputTokens + outputTokens,
          cacheStatus,
          ...(usage.cacheReadTokens !== undefined
            ? { cacheReadTokens: usage.cacheReadTokens }
            : {}),
          ...(usage.cacheMissTokens !== undefined
            ? { cacheMissTokens: usage.cacheMissTokens }
            : {}),
          ...(usage.billingProvider !== undefined
            ? { billingProvider: usage.billingProvider }
            : {}),
          // A governed Provider attaches its admission IDs; without them the Team counts the
          // settled call and the recorded model call separately (#199).
          ...(usage.budgetAttemptIds?.length
            ? { budgetAttemptIds: [...usage.budgetAttemptIds] }
            : {}),
        },
        ...(completed.responseMetadata
          ? { responseMetadata: completed.responseMetadata }
          : {}),
      }
    },
  }
}

function invalidProviderUsageError(
  responseMetadata: AgentProviderResponseMetadata | undefined,
  sanitizedCause: string,
): AgentProviderRequestError {
  return new AgentProviderRequestError({
    code: 'invalid_usage',
    deliveryState: 'response_received',
    billingState: 'unknown',
    retryable: false,
    ...(responseMetadata ? { httpStatus: responseMetadata.httpStatus } : {}),
    ...(responseMetadata ? { responseMetadata } : {}),
    sanitizedCause,
  })
}

function legacyApprovalServices(input: CreateNativeCodingExecutorV2Input) {
  const clock = input.clock ?? (() => new Date().toISOString())
  const createId = input.createId ?? ((prefix) => `${prefix}-${randomUUID()}`)
  const runSavedTest = input.runSavedTest ?? runLocalTestCommand
  const descriptor = parseCodingExecutorDescriptor({
    stateVersion: 1,
    id: 'coding-executor-native',
    version: 2,
    kind: 'native',
    availability: { status: 'available', reasonCode: null },
    capabilities: [
      'cancellation',
      'checkpoint_continuation',
      'feedback_revision',
      'structured_diff',
      'structured_test_evidence',
      'workspace_edit',
      'workspace_read',
    ],
  })

  const activeRequests = new Map<string, AbortController>()
  async function runProviderCall<T>(call: {
    codingRunId: string
    assertContextCurrent?: (() => Promise<void>) | undefined
    reportProviderCall?: CodingProviderCallReporter
    phase: CodingProviderCallTrace['phase']
    systemPrompt: string
    userPrompt: string
    maxOutputTokens: number
    manifestPathCount: number
    excerptCount: number
    parse: (value: Record<string, unknown>) => T
  }): Promise<{ value: T; usage: ProviderUsage; requestedAt: string; requestId: string }> {
    await call.assertContextCurrent?.()
    const promptBudget = nativePromptBudget(call.userPrompt, { id: input.decisionProvider.id, model: input.decisionProvider.modelId })
    if (promptBudget.overflow) throw new Error('DevFlow Native context exceeds the token or hard size limit before provider dispatch')
    const requestId = createId('provider-call')
    const requestedAt = canonicalNow(clock)
    const timeoutMs = input.decisionProvider.timeoutMs ?? 30_000
    const targetHost = safeProviderTraceLabel(input.decisionProvider.targetHost, 255)
    const baseTrace = {
      stateVersion: 1 as const,
      requestId,
      codingRunId: call.codingRunId,
      phase: call.phase,
      attempt: 1,
      providerId: input.decisionProvider.id,
      model: input.decisionProvider.modelId,
      ...(input.decisionProvider.effectiveThinking ? { effectiveThinking: input.decisionProvider.effectiveThinking } : {}),
      ...(targetHost
        ? { targetHost }
        : {}),
      startedAt: requestedAt,
      timeoutMs,
      promptChars: call.systemPrompt.length + call.userPrompt.length,
      promptBytes:
        Buffer.byteLength(call.systemPrompt, 'utf8') +
        Buffer.byteLength(call.userPrompt, 'utf8'),
      promptDigest: sha256(JSON.stringify([call.systemPrompt, call.userPrompt])),
      manifestPathCount: call.manifestPathCount,
      excerptCount: call.excerptCount,
      maxOutputTokens: call.maxOutputTokens,
      redacted: true as const,
    }
    await call.reportProviderCall?.({
      ...baseTrace,
      status: 'started',
      deliveryState: 'not_sent',
      billingState: 'not_incurred',
      retryable: false,
    })

    const controller = new AbortController()
    activeRequests.set(call.codingRunId, controller)
    let dispatched = false
    let completed: NativeV2ModelResult | undefined
    let result: { value: T; usage: ProviderUsage; requestedAt: string; requestId: string }
    try {
      await call.assertContextCurrent?.()
      controller.signal.throwIfAborted()
      dispatched = true
      completed = await input.decisionProvider.complete({
        operationKey: call.codingRunId, signal: controller.signal,
        phase: call.phase,
        systemPrompt: call.systemPrompt,
        userPrompt: call.userPrompt,
        maxOutputTokens: call.maxOutputTokens,
      })
      let value: T
      try {
        value = call.parse(completed.value)
      } catch (error) {
        throw new AgentProviderRequestError({
          code: 'invalid_model_output',
          deliveryState: 'response_received',
          billingState: 'confirmed',
          retryable: false,
          ...(completed.responseMetadata
            ? { httpStatus: completed.responseMetadata.httpStatus }
            : {}),
          sanitizedCause: modelValidationCause(error),
          cause: error,
        })
      }
      const completedAt = canonicalNow(clock)
      await call.reportProviderCall?.({
        ...baseTrace,
        status: 'succeeded',
        completedAt,
        durationMs: elapsedMs(requestedAt, completedAt),
        deliveryState: 'response_received',
        billingState: 'confirmed',
        retryable: false,
        ...(completed.responseMetadata
          ? providerResponseTrace(completed.responseMetadata)
          : {}),
        usage: providerUsageTrace(completed.usage),
      })
      result = { value, usage: completed.usage, requestedAt, requestId }
    } catch (error) {
      const failure = error instanceof AgentProviderRequestError
        ? error
        : new AgentProviderRequestError({
            code: 'unknown_provider_failure',
            deliveryState: completed ? 'response_received' : dispatched ? 'possibly_delivered' : 'not_sent',
            billingState: completed ? 'confirmed' : dispatched ? 'unknown' : 'not_incurred',
            retryable: dispatched && !completed,
            sanitizedCause: 'unclassified_provider_failure',
            cause: error,
          })
      const completedAt = canonicalNow(clock)
      await call.reportProviderCall?.({
        ...baseTrace,
        status: 'failed',
        completedAt,
        durationMs: elapsedMs(requestedAt, completedAt),
        deliveryState: failure.deliveryState,
        billingState: failure.billingState,
        retryable: failure.retryable,
        ...(failure.httpStatus !== null ? { httpStatus: failure.httpStatus } : {}),
        ...(completed?.responseMetadata
          ? providerResponseTrace(completed.responseMetadata)
          : failure.responseMetadata
            ? providerResponseTrace(failure.responseMetadata)
            : {}),
        ...(completed ? { usage: providerUsageTrace(completed.usage) }
          : failure.usage ? { usage: providerUsageTrace(failure.usage) } : {}),
        errorCode: failure.code,
        sanitizedCause: failure.sanitizedCause,
      })
      throw failure
    } finally { if (activeRequests.get(call.codingRunId) === controller) activeRequests.delete(call.codingRunId) }
    // The Provider has already completed and incurred usage. A local Memory or
    // workflow change must stop execution without misreporting a Provider error.
    await call.assertContextCurrent?.()
    return result
  }

  async function findChangeSetForPermission(
    codingRun: CodingAgentRun,
    permission: CodingPermissionRequest,
  ): Promise<CodingChangeSet> {
    if (!permission.changeSetId || !permission.changeSetDigest) {
      throw new Error('DevFlow Native v2 permission is not bound to a Change Set')
    }
    const changeSet = await input.store.getCodingChangeSet(permission.changeSetId)
    if (
      !changeSet ||
      changeSet.codingRunId !== codingRun.id ||
      changeSet.projectId !== codingRun.projectId ||
      changeSet.workspaceId !== codingRun.managedWorkspaceId ||
      changeSet.providerId !== input.decisionProvider.id ||
      changeSet.configVersion !== input.configVersion ||
      changeSet.changeSetDigest !== permission.changeSetDigest ||
      codingRun.changeSetId !== changeSet.id
    ) {
      throw new Error('DevFlow Native v2 Change Set authority is stale')
    }
    verifyCodingChangeSetDigest(changeSet)
    return changeSet
  }

  async function runTests(context: {
    codingRun: CodingAgentRun
    project: CodingEngineStartInput['project']
    workspace: CodingEngineStartInput['workspace']
    createdAt: string
  }): Promise<{ result: LocalTestCommandResult; evidence: TestEvidence }> {
    const { value: result, digest } = await withSourceTreeDigest(context.workspace.worktreePath, () => runSavedTest({
      command: context.project.testCommand,
      cwd: context.workspace.worktreePath,
      ...(context.workspace.baseCommitSha ? { baseCommitSha: context.workspace.baseCommitSha } : {}),
      timeoutMs: input.testTimeoutMs ?? TEST_TIMEOUT_MS,
    }))
    return {
      result,
      evidence: redactTestEvidenceForStorage({
        ...(digest ? { sourceTree: { digest, workspaceId: context.workspace.id } } : {}),
        id: createId('coding-test'),
        runId: context.codingRun.runId,
        nodeId: context.codingRun.nodeId,
        projectId: context.codingRun.projectId,
        command: context.project.testCommand,
        cwd: context.workspace.worktreePath,
        status: result.status,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
        stdout: result.stdout,
        stderr: result.stderr,
        summary: result.summary,
        ...(result.execution ? { execution: result.execution } : {}),
        redacted: result.redacted,
        createdAt: context.createdAt,
      }),
    }
  }

  return { clock, createId, descriptor, activeRequests, runProviderCall, findChangeSetForPermission, runTests }
}

/** Historical benchmark and compatibility fixture only. Production imports the
 * continuation below, so the old discovery and initial proposal are tree-shaken. */
export function createNativeCodingExecutorV2(input: CreateNativeCodingExecutorV2Input): CodingExecutor {
  const services = legacyApprovalServices(input)
  const { clock, createId, descriptor, runProviderCall } = services
  return {
    ...legacyContinuation(input, services),
    async start(startInput) {
      const request = parseCodingExecutorRequest(startInput.request)
      selectCodingExecutor({
        descriptors: [descriptor],
        executorId: request.executor.id,
        executorVersion: request.executor.version,
        requiredCapabilities: request.requiredCapabilities,
      })
      assertStartAuthority(
        request,
        startInput.runtimeContext,
        descriptor,
        input.decisionProvider.id,
      )
      const context = startInput.runtimeContext
      await context.assertContextCurrent?.()
      const {manifest,hits} = await buildRepositoryManifest(context.workspace.worktreePath,context.userInstruction ?? context.run.request)
      if (manifest.length < 1) throw new Error('DevFlow Native v2 repository manifest is empty')
      // Stable content first: every phase begins with the same stateVersion + brief so the
      // provider can reuse that prefix; phase-specific evidence and limits follow it.
      const analysisPrompt = boundedPrompt({
        stateVersion: 2,
        brief: safeText(context.brief.prompt),
        objectiveDigest: request.objectiveDigest,
        contextDigest: request.contextDigest,
        repositoryManifest: manifest,
        ...(hits.length?{identifierLocations:hits}:{}),
        requiredResponse: { stateVersion: 2, files: ['path/from/repositoryManifest'],
          searches: [{ query: 'Literal text', path: 'path/from/repositoryManifest' }], summary: 'Explain the selection' },
        phase: 'analysis',
        limits: { maxFiles: 8, maxSearches: 8, literalSearchOnly: true },
      })
      const analysis = await runProviderCall({
        assertContextCurrent: context.assertContextCurrent,
        codingRunId: request.id,
        ...(context.reportProviderCall
          ? { reportProviderCall: context.reportProviderCall }
          : {}),
        phase: 'analysis',
        systemPrompt: NATIVE_CODING_V2_SYSTEM_PROMPT,
        userPrompt: analysisPrompt,
        maxOutputTokens: nativeAnalysisOutputLimit(input.decisionProvider.effectiveThinking),
        manifestPathCount: manifest.length,
        excerptCount: 0,
        parse: (value) => parseSearchPlan(value, manifest),
      })
      const plan = analysis.value
      await context.assertContextCurrent?.()
      const excerpts = await collectExcerpts({
        worktreePath: context.workspace.worktreePath,
        manifest,
        plan, hits, objective: context.userInstruction ?? context.run.request,
      })
      const initialPrompt = fitChangePrompt({
        stateVersion: 2,
        brief: safeText(context.brief.prompt),
        objectiveDigest: request.objectiveDigest,
        contextDigest: request.contextDigest,
        analysisSummary: plan.summary,
        excerpts,
        allowedPaths: excerpts.map((excerpt) => excerpt.path),
        phase: 'initial',
        limits: { existingUtf8Files: true, maxFiles: 6, maxReplacements: 12 },
      }, MAX_PROMPT_CHARS, { id: input.decisionProvider.id, model: input.decisionProvider.modelId })
      const initialEvidence = editableEvidence(initialPrompt)
      const initialResult = await runProviderCall({
        assertContextCurrent: context.assertContextCurrent,
        codingRunId: request.id,
        ...(context.reportProviderCall
          ? { reportProviderCall: context.reportProviderCall }
          : {}),
        phase: 'initial',
        systemPrompt: NATIVE_CODING_V2_SYSTEM_PROMPT,
        userPrompt: initialPrompt,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        manifestPathCount: manifest.length,
        excerptCount: initialEvidence.size,
        parse: (value) => parseChangeProposal(value, initialEvidence),
      })
      const proposal = initialResult.value
      await context.assertContextCurrent?.()
      const requestedAt = canonicalNow(clock)
      const expiresAt = permissionExpiry(requestedAt, request.deadline)
      const changeSet = await prepareCodingChangeSet({
        id: createId('coding-change-set'),
        codingRunId: request.id,
        projectId: context.project.id,
        workspaceId: context.workspace.id,
        worktreePath: context.workspace.worktreePath,
        phase: 'initial',
        configVersion: input.configVersion,
        providerId: input.decisionProvider.id,
        createdAt: requestedAt,
        expiresAt,
        proposal: proposal.changes,
      })
      await input.store.saveCodingChangeSet(changeSet)
      const permissionRequest = permissionForChangeSet({
        id: createId('coding-permission'),
        changeSet,
        runId: context.run.id,
        nodeId: context.node.id,
        requestedAt,
        phase: 'initial',
      })
      const costScope = {
        runId: context.run.id,
        nodeId: context.node.id,
        requestedBy: context.requestedBy,
        projectId: context.project.id,
      }
      const settledCost = aggregateCodingRuntimeCostSettlements([
        {
          requestPhase: 'analysis',
          settlement: costSummary({
            codingRun: costScope,
            providerId: input.decisionProvider.id,
            model: input.decisionProvider.modelId,
            usage: analysis.usage,
            timestamp: analysis.requestedAt,
          }),
        },
        {
          requestPhase: 'initial',
          settlement: costSummary({
            codingRun: costScope,
            providerId: input.decisionProvider.id,
            model: input.decisionProvider.modelId,
            usage: initialResult.usage,
            timestamp: initialResult.requestedAt,
          }),
        },
      ])
      const codingRun: CodingAgentRun = {
        id: request.id,
        runId: context.run.id,
        nodeId: context.node.id,
        projectId: context.project.id,
        requestedBy: context.requestedBy,
        providerId: input.decisionProvider.id,
        engine: 'native',
        configVersion: input.configVersion,
        changeSetId: changeSet.id,
        status: 'waiting_permission',
        managedWorkspaceId: context.workspace.id,
        branchName: context.workspace.branchName,
        userInstruction: safeText(context.userInstruction),
        prompt: safeText(context.brief.prompt),
        summary: `Waiting for approval of ${changeSet.changes.length} file(s) in the exact DevFlow Native v2 Change Set.`,
        changedPaths: [],
        startedAt: request.requestedAt,
        runtimeCostSummary: settledCost,
        redacted: true,
      }
      const events: CodingAgentEvent[] = [
        {
          id: createId('coding-event'), codingRunId: request.id, runId: context.run.id,
          nodeId: context.node.id, sequence: 1, kind: 'brief',
          message: 'DevFlow Native v2 built a bounded repository manifest and selected code evidence.',
          timestamp: request.requestedAt, metadata: { manifestPaths: manifest.length, excerpts: excerpts.length, promptBudgets: { analysis: nativePromptBudget(analysisPrompt, { id: input.decisionProvider.id, model: input.decisionProvider.modelId }), initial: nativePromptBudget(initialPrompt, { id: input.decisionProvider.id, model: input.decisionProvider.modelId }) } }, redacted: true,
        },
        {
          id: createId('coding-event'), codingRunId: request.id, runId: context.run.id,
          nodeId: context.node.id, sequence: 2, kind: 'permission',
          message: `DevFlow Native v2 proposed ${changeSet.changes.length} file(s) for exact approval.`,
          timestamp: requestedAt,
          metadata: {
            requestId: permissionRequest.id,
            excerptPaths: [...initialEvidence.keys()],
            changeSetId: changeSet.id,
            changeSetDigest: changeSet.changeSetDigest,
            observableSummaries: {
              stateVersion: 1, changeSetId: changeSet.id, changeSetDigest: changeSet.changeSetDigest,
              analysis: { requestId: analysis.requestId, summary: plan.summary },
              initial: { requestId: initialResult.requestId, summary: proposal.summary },
            } satisfies NativeObservableSummaries,
            runtimeCost: runtimeCostTrace(settledCost),
          },
          redacted: true,
        },
      ]
      const turn = waitingTurn({
        requestId: request.id,
        descriptor,
        permission: permissionRequest,
        previousCheckpointVersion: 0,
        previousSequence: 0,
        settledPermissionRequestIds: [],
        startedAt: request.requestedAt,
      })
      if (turn.status !== 'waiting_permission') throw new Error('DevFlow Native v2 did not stop for approval')
      return { kind: 'waiting_permission', codingRun, events, permissionRequest, turn }
    },
  }
}

export function createLegacyNativeContinuation(input: CreateNativeCodingExecutorV2Input): CodingExecutor {
  return legacyContinuation(input, legacyApprovalServices(input))
}

function legacyContinuation(input: CreateNativeCodingExecutorV2Input, services: ReturnType<typeof legacyApprovalServices>): CodingExecutor {
  const { clock, createId, descriptor, activeRequests, runProviderCall, findChangeSetForPermission, runTests } = services
  return {
    descriptor,
    engine: 'native',
    providerId: input.decisionProvider.id,
    modelId: input.decisionProvider.modelId,
    billing: 'metered',
    ...(input.decisionProvider.billingProvider
      ? { billingProvider: input.decisionProvider.billingProvider }
      : {}),
    async ensure({ project }) {
      if (!project.id || !project.path || !project.testCommand.trim()) {
        throw new Error('DevFlow Native v2 requires a project and saved test command')
      }
      return { projectId: project.id, engine: 'native', status: 'ready' }
    },
    async start() { throw new Error('Legacy Native tasks can only be continued') },
    async cancelAuxiliary(codingRunId) { activeRequests.get(codingRunId)?.abort() },
    async reviewChangeSet(context) {
      verifyCodingChangeSetDigest(context.changeSet)
      if (context.changeSet.codingRunId !== context.codingRun.id || context.changeSet.phase !== 'initial') throw new Error('Review change identity is invalid')
      const result = await runProviderCall({
        codingRunId: context.codingRun.id, assertContextCurrent: context.assertContextCurrent, reportProviderCall: context.reportProviderCall,
        phase: 'change_review', systemPrompt: NATIVE_CODING_V2_SYSTEM_PROMPT,
        userPrompt: JSON.stringify(buildChangeReviewPayload({ brief: safeText(context.brief), view: context.view })),
        maxOutputTokens: MAX_OUTPUT_TOKENS, manifestPathCount: 0, excerptCount: context.view.files.length,
        parse: value => parseChangeReviewOutput(value, context.view),
      })
      return result.value
    },
    async reviseChangeSet(revisionInput) {
      const context = revisionInput.runtimeContext
      const previous = await findChangeSetForPermission(context.codingRun, context.previous.request)
      if (previous.id !== context.previous.changeSet.id || previous.changeSetDigest !== context.previous.changeSet.changeSetDigest) throw new Error('Revision source changed')
      await context.assertContextCurrent()
      const events = await input.store.listCodingAgentEvents(context.codingRun.id)
      const permissions = await input.store.listCodingPermissionRequests(context.codingRun.id)
      const priorEvent = events.find(e => e.metadata?.changeSetId === previous.id && e.metadata?.observableSummaries)
      const originalEvent = events.find(e => Array.isArray(e.metadata?.excerptPaths))
      const previousPaths = previous.changes.map(c => c.path)
      const initial = previous.phase === 'repair' ? (await input.store.listCodingChangeSets(context.codingRun.id)).find(c => c.phase === 'initial' && permissions.some(p => p.changeSetId === c.id && p.status === 'approved')) : undefined
      const candidatePaths = previous.phase === 'repair' ? initial?.changes.map(c => c.path) ?? previousPaths
        : [...previousPaths, ...(Array.isArray(originalEvent?.metadata?.excerptPaths) ? originalEvent.metadata.excerptPaths.filter(isCanonicalRelativePath) : [])]
      const paths = [...new Set(candidatePaths)].slice(0, 8)
      const excerpts = await collectExcerpts({ worktreePath: context.workspace.worktreePath, manifest: paths, plan: { stateVersion: 2, files: paths, searches: [], summary: 'Read the previous proposal files.' } })
      if (previousPaths.some(p => !excerpts.some(e => e.path === p))) throw new Error('受管工作区里有文件读不到')
      const observable = priorEvent?.metadata?.observableSummaries as NativeObservableSummaries | undefined
      const failed = previous.phase === 'repair' ? (await input.store.listTestEvidence(context.codingRun.runId)).filter(e => e.nodeId === context.codingRun.nodeId && e.status !== 'passed').at(-1) : undefined
      const prompt = fitChangePrompt({ stateVersion: 2, brief: safeText(context.codingRun.prompt),
        objectiveDigest: sha256(context.codingRun.userInstruction.trim()), contextDigest: sha256(context.codingRun.prompt),
        ...(observable?.analysis ? { analysisSummary: observable.analysis.summary } : {}),
        previousChangeSet: boundedInitialChangeSet(previous.changes), revisionRequest: { text: safeText(context.changeRequest), itemCount: context.itemCount },
        ...(failed ? { testFailure: parseTestOutput(failed.stdout + '\n' + failed.stderr, failed.status).keyLines } : {}),
        excerpts, allowedPaths: excerpts.map(e => e.path), phase: 'revision', limits: { existingUtf8Files: true, maxFiles: 6, maxReplacements: 12 },
      }, MAX_PROMPT_CHARS, { id: input.decisionProvider.id, model: input.decisionProvider.modelId })
      const revisionEvidence = editableEvidence(prompt)
      const result = await runProviderCall({ codingRunId: context.codingRun.id, assertContextCurrent: context.assertContextCurrent,
        reportProviderCall: context.reportProviderCall, phase: 'revision', systemPrompt: NATIVE_CODING_V2_SYSTEM_PROMPT, userPrompt: prompt,
        maxOutputTokens: MAX_OUTPUT_TOKENS, manifestPathCount: paths.length, excerptCount: revisionEvidence.size,
        parse: value => parseChangeProposal(value, revisionEvidence),
      })
      await context.assertContextCurrent()
      const requestedAt = canonicalNow(clock)
      const expiresAt = previous.phase === 'repair' ? context.previous.request.expiresAt : new Date(Date.parse(requestedAt) + PERMISSION_WINDOW_MS).toISOString()
      const changeSet = await prepareCodingChangeSet({ id: createId('coding-change-set'), codingRunId: context.codingRun.id,
        projectId: context.project.id, workspaceId: context.workspace.id, worktreePath: context.workspace.worktreePath,
        phase: previous.phase, configVersion: input.configVersion, providerId: input.decisionProvider.id, createdAt: requestedAt, expiresAt,
        proposal: result.value.changes, revision: { index: context.revisionIndex, previous: { id: previous.id, digest: previous.changeSetDigest }, changeRequest: safeText(context.changeRequest), itemCount: context.itemCount },
      })
      const permissionRequest = { ...permissionForChangeSet({ id: createId('coding-permission'), changeSet, runId: context.codingRun.runId, nodeId: context.codingRun.nodeId, requestedAt, phase: previous.phase }), title: 'Apply the revised Coding Change Set' }
      const turn = waitingTurn({ requestId: context.codingRun.id, descriptor, permission: permissionRequest,
        previousCheckpointVersion: revisionInput.previousCheckpointVersion, previousSequence: revisionInput.previousSequence, settledPermissionRequestIds: revisionInput.settledPermissionRequestIds,
        includeDecisionId: context.previous.request.id, includeDecision: context.previous.expired ? 'expired' : 'superseded',
      })
      if (turn.status !== 'waiting_permission') throw new Error('Revision must stop for exact approval')
      return { kind: 'waiting_permission', changeSet, turn, permissionRequest,
        codingRun: { ...context.codingRun, status: 'waiting_permission', changeSetId: changeSet.id, summary: '新版本已生成，请查看后决定。' },
        events: [{ id: createId('coding-event'), codingRunId: context.codingRun.id, runId: context.codingRun.runId, nodeId: context.codingRun.nodeId, sequence: 1, kind: 'permission', message: '已按修订清单生成新版本，等待批准。', timestamp: requestedAt, redacted: true,
          metadata: { requestId: permissionRequest.id, changeSetId: changeSet.id, changeSetDigest: changeSet.changeSetDigest, excerptPaths: [...revisionEvidence.keys()],
            ...(observable?.analysis ? { observableSummaries: { stateVersion: 1, changeSetId: changeSet.id, changeSetDigest: changeSet.changeSetDigest, analysis: observable.analysis, initial: { requestId: result.requestId, summary: result.value.summary } } } : {}) } }],
      }
    },
    async continuePermission(continuationInput) {
      const context = continuationInput.runtimeContext
      await context.assertContextCurrent?.()
      const { codingRun, request, workspace, project } = context
      if (
        request.status !== 'approved' ||
        codingRun.id !== continuationInput.requestId ||
        codingRun.status !== 'waiting_permission' ||
        codingRun.providerId !== input.decisionProvider.id ||
        codingRun.configVersion !== input.configVersion ||
        codingRun.managedWorkspaceId !== workspace.id ||
        workspace.codingRunId !== codingRun.id ||
        workspace.projectId !== project.id ||
        workspace.cleanupStatus !== 'active'
      ) {
        throw new Error('DevFlow Native v2 permission continuation is stale')
      }
      const changeSet = await findChangeSetForPermission(codingRun, request)
      await context.reportPhase?.({
        status: 'applying',
        summary: 'Applying the exact approved DevFlow Native v2 Change Set atomically.',
        timestamp: context.now,
      })
      await context.assertContextCurrent?.()
      await applyCodingChangeSetAtomically({ changeSet, worktreePath: workspace.worktreePath, now: context.now })
      const recoveredPhase = await readCodingChangeSetExecutionPhase({
        changeSet,
        worktreePath: workspace.worktreePath,
      })
      if (recoveredPhase) {
        throw new Error(`Interrupted DevFlow Native v2 ${recoveredPhase} phase requires an explicit retry`)
      }
      const testedAt = canonicalNow(clock)
      await context.reportPhase?.({
        status: 'testing',
        summary: 'The exact approved Change Set was applied; running the saved worktree test.',
        timestamp: testedAt,
      })
      await writeCodingChangeSetExecutionPhase({
        changeSet,
        worktreePath: workspace.worktreePath,
        phase: 'testing',
        updatedAt: testedAt,
      })
      await context.assertContextCurrent?.()
      const tested = await runTests({ codingRun, project, workspace, createdAt: testedAt })
      if (tested.result.status !== 'passed' && changeSet.phase === 'initial') {
        // Preserve the actual failure even if repair planning fails or cannot propose a safe edit.
        await input.store.saveTestEvidence(tested.evidence)
        await writeCodingChangeSetExecutionPhase({
          changeSet,
          worktreePath: workspace.worktreePath,
          phase: 'repair_planning',
          updatedAt: canonicalNow(clock),
        })
        const initialPaths = new Set(changeSet.changes.map((change) => change.path))
        // Same leading stateVersion + brief as analysis/initial; the persisted brief is the
        // canonical one those calls sent, so the provider can reuse the shared prefix.
        const persistedEvents = await input.store.listCodingAgentEvents(codingRun.id)
        const observableSummaries = persistedEvents.flatMap((event): NativeObservableSummaries[] => {
          const value = event.metadata?.observableSummaries
          if (!isPlainRecord(value) || value.stateVersion !== 1 || value.changeSetId !== changeSet.id || value.changeSetDigest !== changeSet.changeSetDigest) return []
          const analysis = value.analysis
          const initial = value.initial
          const valid = (part: unknown): part is NativeObservableSummaries['analysis'] => isPlainRecord(part) &&
            typeof part.summary === 'string' && part.summary.length > 0 && part.summary.length <= 1000 && safeText(part.summary) === part.summary &&
            typeof part.requestId === 'string' && persistedEvents.some((source) => {
              const trace = source.metadata?.providerCall
              return isPlainRecord(trace) && trace.requestId === part.requestId && trace.status === 'succeeded'
            })
          if (!valid(analysis) || !valid(initial)) return []
          return [{ stateVersion: 1, changeSetId: changeSet.id, changeSetDigest: changeSet.changeSetDigest,
            analysis: { summary: analysis.summary, requestId: analysis.requestId }, initial: { summary: initial.summary, requestId: initial.requestId } }]
        })[0]
        const repair = await buildNativeCodingV2RepairPrompt({
          ...(observableSummaries ? { observableSummaries } : {}),
          provider: { id: input.decisionProvider.id, model: input.decisionProvider.modelId },
          brief: codingRun.prompt,
          testFailure: { summary: tested.result.summary, stdout: tested.result.stdout, stderr: tested.result.stderr },
          worktreePath: workspace.worktreePath,
          initialChanges: changeSet.changes,
          readFile: (filePath) => readCodingWorkspaceTextFile(workspace.worktreePath, filePath),
        })
        const repairPrompt = repair.prompt
        const repairEvidence = editableEvidence(repairPrompt)
        if ([...repairEvidence.keys()].some(path => !initialPaths.has(path))) throw new Error('Repair exceeded original file scope')
        const repairResult = await runProviderCall({
          assertContextCurrent: context.assertContextCurrent,
          codingRunId: codingRun.id,
          ...(context.reportProviderCall
            ? { reportProviderCall: context.reportProviderCall }
            : {}),
          phase: 'repair',
          systemPrompt: NATIVE_CODING_V2_SYSTEM_PROMPT,
          userPrompt: repairPrompt,
          maxOutputTokens: MAX_OUTPUT_TOKENS,
          manifestPathCount: 0,
          excerptCount: repair.excerptCount,
          parse: (value) => parseChangeProposal(value, repairEvidence, true),
        })
        const repairProposal = repairResult.value
        if (repairProposal.changes.length === 0) {
          throw new Error(`DevFlow Native v2 has no safe repair: ${repairProposal.summary}`)
        }
        const requestedAt = canonicalNow(clock)
        // The initial permission was already capped by the executor request deadline.
        // A repair approval may use the remaining window, but must never extend it.
        const expiresAt = permissionExpiry(requestedAt, request.expiresAt)
        const repairChangeSet = await prepareCodingChangeSet({
          id: createId('coding-change-set'),
          codingRunId: codingRun.id,
          projectId: project.id,
          workspaceId: workspace.id,
          worktreePath: workspace.worktreePath,
          phase: 'repair',
          configVersion: input.configVersion,
          providerId: input.decisionProvider.id,
          createdAt: requestedAt,
          expiresAt,
          proposal: repairProposal.changes,
        })
        await input.store.saveCodingChangeSet(repairChangeSet)
        const permissionRequest = permissionForChangeSet({
          id: createId('coding-permission'), changeSet: repairChangeSet,
          runId: codingRun.runId, nodeId: codingRun.nodeId, requestedAt, phase: 'repair',
        })
        const settledCost = aggregateCodingRuntimeCostSettlements([
          ...previousProviderCallSettlements(codingRun),
          {
            requestPhase: 'repair',
            settlement: costSummary({
              codingRun,
              providerId: input.decisionProvider.id,
              model: input.decisionProvider.modelId,
              usage: repairResult.usage,
              timestamp: repairResult.requestedAt,
            }),
          },
        ])
        const repairRun: CodingAgentRun = {
          ...codingRun,
          changeSetId: repairChangeSet.id,
          status: 'waiting_permission',
          summary: 'The saved test failed; waiting for approval of the exact repair Change Set.',
          runtimeCostSummary: settledCost,
        }
        const events: CodingAgentEvent[] = [
          {
            id: createId('coding-event'), codingRunId: codingRun.id, runId: codingRun.runId,
            nodeId: codingRun.nodeId, sequence: 1, kind: 'test',
            message: 'The saved worktree test failed; DevFlow Native v2 generated one bounded repair proposal.',
            timestamp: testedAt, metadata: { changeSetId: changeSet.id, changeSetDigest: changeSet.changeSetDigest, status: tested.result.status, evidenceId: tested.evidence.id, promptBudget: repair.budget }, redacted: true,
          },
          {
            id: createId('coding-event'), codingRunId: codingRun.id, runId: codingRun.runId,
            nodeId: codingRun.nodeId, sequence: 2, kind: 'permission',
            message: 'DevFlow Native v2 requested fresh approval for the repair Change Set.',
            timestamp: requestedAt,
            metadata: {
              requestId: permissionRequest.id,
              changeSetId: repairChangeSet.id,
              changeSetDigest: repairChangeSet.changeSetDigest,
              runtimeCost: runtimeCostTrace(settledCost),
            },
            redacted: true,
          },
        ]
        const turn = waitingTurn({
          requestId: codingRun.id,
          descriptor,
          permission: permissionRequest,
          previousCheckpointVersion: continuationInput.previousCheckpointVersion,
          previousSequence: continuationInput.previousSequence,
          settledPermissionRequestIds: continuationInput.settledPermissionRequestIds,
          includeDecisionId: request.id,
        })
        if (turn.status !== 'waiting_permission') throw new Error('DevFlow Native v2 repair did not stop for approval')
        await writeCodingChangeSetExecutionPhase({
          changeSet,
          worktreePath: workspace.worktreePath,
          phase: 'repair_waiting',
          updatedAt: requestedAt,
        })
        return { kind: 'waiting_permission', codingRun: repairRun, events, permissionRequest, turn }
      }
      if (tested.result.status !== 'passed') {
        await input.store.saveTestEvidence(tested.evidence)
        throw new Error('DevFlow Native v2 saved tests failed after the approved repair')
      }
      const completedAt = canonicalNow(clock)
      const captured = await captureWorktreeDiff({ worktreePath: workspace.worktreePath })
      const allChangeSets = await input.store.listCodingChangeSets(codingRun.id)
      const approvals = await input.store.listCodingPermissionRequests(codingRun.id)
      const approvedPaths = new Set(allChangeSets.filter(candidate => approvals.some(p => p.changeSetId === candidate.id && p.changeSetDigest === candidate.changeSetDigest && p.status === 'approved')).flatMap(candidate => candidate.changes.map(change => change.path)))
      if (
        captured.changedPaths.length < 1 ||
        captured.changedPaths.length > 6 ||
        captured.changedPaths.some((changedPath) => !approvedPaths.has(changedPath))
      ) {
        throw new Error('DevFlow Native v2 worktree diff exceeds the approved Change Sets')
      }
      const diff = sanitizeCodingDiffArtifact({
        id: createId('coding-diff'),
        runId: codingRun.runId,
        nodeId: codingRun.nodeId,
        projectId: codingRun.projectId,
        changedPaths: captured.changedPaths,
        patch: captured.patch,
        sourceDigest: sha256(captured.patch),
        createdAt: completedAt,
      })
      if (diff.truncated) throw new Error('DevFlow Native v2 delivery diff exceeded the safe limit')
      const finalRun: CodingAgentRun = {
        ...codingRun,
        status: 'completed',
        summary: `DevFlow Native v2 applied ${captured.changedPaths.length} approved file change(s) and the saved test passed.`,
        changedPaths: captured.changedPaths,
        completedAt,
        diffArtifactId: diff.id,
        testEvidenceId: tested.evidence.id,
        redacted: true,
      }
      const events: CodingAgentEvent[] = [
        {
          id: createId('coding-event'), codingRunId: codingRun.id, runId: codingRun.runId,
          nodeId: codingRun.nodeId, sequence: 1, kind: 'tool_result',
          message: 'The exact approved Change Set was applied atomically in the managed worktree.',
          timestamp: context.now, metadata: { changeSetId: changeSet.id, status: 'succeeded' }, redacted: true,
        },
        {
          id: createId('coding-event'), codingRunId: codingRun.id, runId: codingRun.runId,
          nodeId: codingRun.nodeId, sequence: 2, kind: 'test',
          message: 'The saved recognized worktree test passed.',
          timestamp: testedAt, metadata: { changeSetId: changeSet.id, changeSetDigest: changeSet.changeSetDigest, evidenceId: tested.evidence.id, status: 'passed' }, redacted: true,
        },
        {
          id: createId('coding-event'), codingRunId: codingRun.id, runId: codingRun.runId,
          nodeId: codingRun.nodeId, sequence: 3, kind: 'diff',
          message: 'DevFlow Native v2 captured the delivery diff.',
          timestamp: completedAt, metadata: { diffArtifactId: diff.id }, redacted: true,
        },
      ]
      const checkpointVersion = continuationInput.previousCheckpointVersion + 1
      const turn = parseCodingExecutorTurn({
        stateVersion: 1,
        requestId: codingRun.id,
        status: 'terminal',
        checkpointVersion,
        events: [
          {
            stateVersion: 1, requestId: codingRun.id,
            sequence: continuationInput.previousSequence + 1, checkpointVersion,
            type: 'permission_decision', createdAt: context.now,
            metadata: { permissionRequestId: request.id, decision: 'approved' },
          },
          {
            stateVersion: 1, requestId: codingRun.id,
            sequence: continuationInput.previousSequence + 2, checkpointVersion,
            type: 'evidence', createdAt: completedAt,
            metadata: { diffArtifactId: diff.id, testEvidenceId: tested.evidence.id, testEvidenceCount: 1 },
          },
          {
            stateVersion: 1, requestId: codingRun.id,
            sequence: continuationInput.previousSequence + 3, checkpointVersion,
            type: 'terminal', createdAt: completedAt, metadata: { stopReason: 'success' },
          },
        ],
        terminalResult: {
          stateVersion: 1,
          requestId: codingRun.id,
          stopReason: 'success',
          executor: { id: descriptor.id, version: descriptor.version, kind: descriptor.kind },
          finalCheckpointVersion: checkpointVersion,
          changedPaths: [...diff.changedPaths].sort(),
          diffArtifactId: diff.id,
          testEvidenceIds: [tested.evidence.id],
          usage: {
            tokens: usageFromRun(finalRun).inputTokens + usageFromRun(finalRun).outputTokens,
            // The canonical cost summary carries unknown as null. The v1 executor
            // terminal counter is numeric-only and is not a billing settlement.
            costUsd: finalRun.runtimeCostSummary?.costUsd ?? 0,
          },
          cleanup: { status: 'not_required', reasonCode: 'workspace_retained_for_delivery' },
          completedAt,
        },
      }, {
        expectedRequestId: codingRun.id,
        previousCheckpointVersion: continuationInput.previousCheckpointVersion,
        previousSequence: continuationInput.previousSequence,
        settledPermissionRequestIds: continuationInput.settledPermissionRequestIds,
      })
      if (turn.status !== 'terminal') throw new Error('DevFlow Native v2 completion is not terminal')
      return { kind: 'engine_completed', codingRun: finalRun, events, diff, testEvidence: tested.evidence, turn }
    },
    async cancel({ codingRun }) {
      activeRequests.get(codingRun.id)?.abort()
    },
  }
}

function elapsedMs(startedAt: string, completedAt: string): number {
  return Math.max(0, Date.parse(completedAt) - Date.parse(startedAt))
}

function providerResponseTrace(
  metadata: AgentProviderResponseMetadata,
): Pick<CodingProviderCallTrace, 'httpStatus' | 'providerResponseId' | 'systemFingerprint'> {
  const providerResponseId = safeProviderTraceLabel(metadata.responseId, 128)
  const systemFingerprint = safeProviderTraceLabel(metadata.systemFingerprint, 128)
  return {
    httpStatus: metadata.httpStatus,
    ...(providerResponseId ? { providerResponseId } : {}),
    ...(systemFingerprint
      ? { systemFingerprint }
      : {}),
  }
}

function safeProviderTraceLabel(value: string | undefined, maxLength: number): string | undefined {
  return value && value.length <= maxLength && /^[A-Za-z0-9._:[\]-]+$/u.test(value)
    ? value
    : undefined
}

function providerUsageTrace(usage: AgentProviderUsage): NonNullable<CodingProviderCallTrace['usage']> {
  const totalTokens = usage.totalTokens ?? (
    usage.inputTokens !== undefined && usage.outputTokens !== undefined
      ? usage.inputTokens + usage.outputTokens
      : undefined
  )
  return {
    ...(usage.inputTokens !== undefined ? { inputTokens: usage.inputTokens } : {}),
    ...(usage.outputTokens !== undefined ? { outputTokens: usage.outputTokens } : {}),
    ...(usage.cacheReadTokens !== undefined
      ? { cacheReadTokens: usage.cacheReadTokens }
      : {}),
    ...(usage.cacheMissTokens !== undefined
      ? { cacheMissTokens: usage.cacheMissTokens }
      : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
    cacheStatus: usage.cacheStatus ?? 'unknown',
    ...(usage.billingProvider ? { billingProvider: usage.billingProvider } : {}),
    // The persisted cost ledger is built from this trace (coding-call-cost.ts), including
    // failed but billed responses whose IDs arrive on the Provider error (#199).
    ...(usage.budgetAttemptIds?.length ? { budgetAttemptIds: [...usage.budgetAttemptIds] } : {}),
  }
}
