import type { NativeToolMessage } from './native-readonly-tools'

export type AnthropicCacheControl = { type: 'ephemeral' }
export type PromptCacheWireOptions = {
  anthropicBreakpoints?: boolean
  /** Inclusive native message index. By default the final (dynamic) message is excluded. */
  prefixBoundaryIndex?: number
  promptCacheKey?: string
}
export type PromptPrefixSnapshot = {
  model: string
  system: string
  toolsAggregate: string
  perToolSchemas: readonly { name: string; sha256: string }[]
  prefixMessages: readonly string[]
  cacheControl: string
  timestampMs: number
  expectedCompaction?: boolean
  cacheTtlExpired?: boolean
}
export type PromptCacheBreakCause = 'model' | 'system' | `tool:${string}` | `prefix_message:${number}` | 'cache_control' | 'possible_server_eviction'
export type PromptCacheBreakEvent = {
  sourceDigest: string
  cause: PromptCacheBreakCause
  previousCacheReadTokens: number
  cacheReadTokens: number
  drop: number
  timestampMs: number
}
export type PromptCacheBreakDetectorConfig = { cacheTtlMs?: number; onBreak?: (event: PromptCacheBreakEvent) => void }

export type ToolResultOffloadConfig = {
  storageDir: string
  perToolBytes?: number
  thresholds?: Readonly<Record<string, number>>
  aggregateBytes?: number
  previewBytes?: number
}
export type PersistedToolOutputRef = { path: string; bytes: number; sha256: string; lines: number }
export type ToolResultOffloadOutcome = { name: string; toolCallId: string; content: string; ref?: PersistedToolOutputRef }
export type TtlMicrocompactConfig = { cacheTtlMs?: number; keepRecentToolResults?: number }
export type CollapseCommitBoundary = 'cold_ttl' | 'window_threshold' | 'manual_compact' | 'reactive_overflow'
export type CompactionProvenanceReceipt = {
  mode: 'ttl_microcompact' | 'manual' | 'reactive' | 'collapse'
  boundary: CollapseCommitBoundary | 'warm_cache' | 'transport_budget'
  reason: string
  tokensBefore: number
  tokensAfter: number
  compactedToolResults: number
  collapsedSpansCommitted: number
  collapse?: Pick<CollapseCommitResult, 'committedSpans' | 'rebuiltSpans' | 'pinnedSourceLines' | 'skippedStaleSpans' | 'tokensSaved' | 'latencyMs'>
  sourceDigest: string
  createdAt: string
}
export type CallDeliveryState = 'confirmed_not_delivered' | 'rejected_pre_execution' | 'unknown_delivery' | 'side_effect_committed'
export type ReactiveOverflowConfig = { maxRetriesPerTurn?: 0 | 1; maxConsecutiveFailures?: 1 | 2 | 3; preserveUserMessages?: boolean }
export type ReactiveOverflowDecision = { retry: false; reason: string } |
  { retry: true; messages: NativeToolMessage[]; receipt: CompactionProvenanceReceipt; removedBatches?: number[] }
export type ContextCollapseConfig = { enabled: boolean; includeSourceLines?: boolean }
export type CollapsedSpan = Readonly<{
  spanId: string; startTurnId: string; endTurnId: string; start: number; end: number
  sourceDigest: string; foldedText: string; tokensBefore: number; tokensAfter: number
}>
export type CollapseCommitResult = {
  messages: NativeToolMessage[]; committedSpans: number; rebuiltSpans?: number; pinnedSourceLines?: number; skippedStaleSpans: number; tokensSaved: number; latencyMs: number
}
export const DEFAULT_CACHE_TTL_MS = 5 * 60_000
export const DEFAULT_TOOL_OFFLOAD_BYTES = 16 * 1024
export const DEFAULT_TOOL_MESSAGE_BYTES = 48 * 1024
export const DEFAULT_READ_THRESHOLDS = Object.freeze({
  read_file: Infinity, read_file_slice: Infinity, read_history: Infinity, read_ranges: Infinity,
  repo_read: Infinity, workspace_read: Infinity, conversation_read: Infinity,
})
