import { contextTokens, sourceDigest } from './context-collapse'
import type { CompactionProvenanceReceipt, NativeToolMessage, PromptCacheBreakEvent } from '@ai-devflow/shared'

export type ContextEngineeringTelemetry = {
  contextCollapseEnabled: boolean
  recentReceipts: CompactionProvenanceReceipt[]
  recentCacheBreaks: PromptCacheBreakEvent[]
}
export type ManualCompactInput = { sessionId: string; target?: 'coding' | 'conversation' }
export type ManualCompactResult = { ok: true; receipt: CompactionProvenanceReceipt } | { ok: false; error: string }
export type ContextEngineeringApi = {
  getContextEngineeringTelemetry(): Promise<ContextEngineeringTelemetry>
  setContextCollapseEnabled(enabled: boolean): Promise<{ contextCollapseEnabled: boolean }>
  triggerManualCompact(input: ManualCompactInput): Promise<ManualCompactResult>
}

const capacity = 50
function remember<T>(items: T[], item: T) {
  items.unshift(item)
  if (items.length > capacity) items.pop()
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}
function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return allowed.some(item => item === value)
}
function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}
function isTimestamp(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.test(value) ||
      !Number.isFinite(Date.parse(value))) return false
  // Date.parse normalizes impossible dates such as February 30.
  const day = value.slice(0, 10)
  return new Date(day).toISOString().startsWith(day + 'T')
}

function telemetryReceipt(value: unknown): CompactionProvenanceReceipt | undefined {
  if (!isRecord(value)) return
  const { boundary, reason, sourceDigest, createdAt, tokensBefore, tokensAfter, collapsedSpansCommitted, compactedToolResults } = value
  const mode = value.mode === 'microcompact' ? 'ttl_microcompact' : value.mode
  if (!isOneOf(mode, ['ttl_microcompact', 'manual', 'reactive', 'collapse']) ||
      !isOneOf(boundary, ['cold_ttl', 'window_threshold', 'manual_compact', 'reactive_overflow', 'warm_cache', 'transport_budget']) ||
      !isOneOf(reason, ['closed_tool_history', 'empty_history', 'skipped_warm_cache', 'provider_context_length_exceeded', 'model_summary', 'rolling_summary', 'summary_output_limit', 'payload_bytes', 'task_bytes']) ||
      typeof sourceDigest !== 'string' || !/^[a-f0-9]{64}$/iu.test(sourceDigest) || !isTimestamp(createdAt) ||
      !isCount(tokensBefore) || !isCount(tokensAfter) || !isCount(collapsedSpansCommitted) || !isCount(compactedToolResults)) return
  const receipt: CompactionProvenanceReceipt = { mode, boundary, reason, sourceDigest, createdAt, tokensBefore, tokensAfter, collapsedSpansCommitted, compactedToolResults }
  if (value.collapse !== undefined) {
    if (!isRecord(value.collapse)) return
    const { committedSpans, rebuiltSpans, pinnedSourceLines, skippedStaleSpans, tokensSaved, latencyMs } = value.collapse
    if (!isCount(committedSpans) || !isCount(skippedStaleSpans) || !isCount(tokensSaved) ||
        typeof latencyMs !== 'number' || !Number.isFinite(latencyMs) || latencyMs < 0) return
    if (rebuiltSpans !== undefined && (!isCount(rebuiltSpans) || rebuiltSpans > committedSpans)) return
    if (pinnedSourceLines !== undefined && (!isCount(pinnedSourceLines) || pinnedSourceLines > Math.min(4, committedSpans))) return
    receipt.collapse = { ...(pinnedSourceLines ? { pinnedSourceLines } : {}), committedSpans, skippedStaleSpans, tokensSaved, latencyMs, ...(rebuiltSpans === undefined ? {} : { rebuiltSpans }) }
  }
  return receipt
}

export class ContextEngineeringState {
  private readonly receipts: CompactionProvenanceReceipt[] = []
  private readonly breaks: PromptCacheBreakEvent[] = []
  constructor(private collapseEnabled = process.env.DEVFLOW_CONTEXT_COLLAPSE_ENABLED === '1') {}
  get contextCollapseEnabled() { return this.collapseEnabled }
  setContextCollapseEnabled(enabled: boolean) {
    this.collapseEnabled = enabled
    return { contextCollapseEnabled: enabled }
  }
  recordReceipt(value: unknown) {
    const receipt = telemetryReceipt(value)
    if (receipt) remember(this.receipts, receipt)
  }
  recordCacheBreak(event: PromptCacheBreakEvent) {
    const { sourceDigest, cause, previousCacheReadTokens, cacheReadTokens, drop, timestampMs } = event
    if (typeof sourceDigest !== 'string' || !/^[a-f0-9]{64}$/u.test(sourceDigest) || !Number.isFinite(new Date(timestampMs).getTime()) ||
        ![previousCacheReadTokens, cacheReadTokens, drop, timestampMs].every(value => Number.isSafeInteger(value) && value >= 0)) return
    // Only detector metadata crosses IPC, including when future producers add diagnostic fields.
    const safeCause: PromptCacheBreakEvent['cause'] = typeof cause === 'string' &&
      /^(?:model|system|cache_control|possible_server_eviction|prefix_message:\d{1,16}|tool:[a-zA-Z0-9_-]{1,64})$/u.test(cause)
      ? cause : 'tool:unknown'
    const safe = { sourceDigest, cause: safeCause, previousCacheReadTokens, cacheReadTokens, drop, timestampMs }
    remember(this.breaks, safe)
    return { ...safe }
  }
  snapshot(): ContextEngineeringTelemetry {
    return structuredClone({ contextCollapseEnabled: this.collapseEnabled, recentReceipts: this.receipts, recentCacheBreaks: this.breaks })
  }
}
/** The older summary paths also replace a context window, without projecting individual spans. */
export function summaryReceipt(before: NativeToolMessage[], after: NativeToolMessage[], reason: 'model_summary' | 'rolling_summary', createdAt: string): CompactionProvenanceReceipt {
  const retained = new Set(after.flatMap(message => message.role === 'tool' ? [message.tool_call_id] : []))
  return {
    mode: 'collapse', boundary: 'window_threshold', reason, createdAt, sourceDigest: sourceDigest(before),
    tokensBefore: contextTokens(before), tokensAfter: contextTokens(after), collapsedSpansCommitted: 0,
    compactedToolResults: before.filter(message => message.role === 'tool' && !retained.has(message.tool_call_id)).length,
  }
}
export const contextEngineeringState = new ContextEngineeringState()
export const liveCollapseConfig = { get enabled() { return contextEngineeringState.contextCollapseEnabled } }

export class NothingToCompact extends Error {
  constructor() { super('当前会话没有可压缩的已完成工具记录。') }
}

export async function triggerManualCompact(input: ManualCompactInput, compact: {
  getSessionProjectId(target: 'coding' | 'conversation', id: string): Promise<string | undefined>
  authorizeProject(projectId: string): Promise<unknown>
  coding(id: string, projectId: string): Promise<CompactionProvenanceReceipt>
  conversation(id: string, projectId: string): Promise<CompactionProvenanceReceipt>
}): Promise<ManualCompactResult> {
  try {
    const targets = input.target ? [input.target] : ['coding', 'conversation'] as const
    for (const target of targets) {
      const projectId = await compact.getSessionProjectId(target, input.sessionId)
      if (projectId === undefined) continue
      await compact.authorizeProject(projectId)
      const receipt = telemetryReceipt(await compact[target](input.sessionId, projectId))
      if (!receipt) throw new Error('Invalid compaction receipt')
      return { ok: true, receipt }
    }
    return { ok: false, error: '找不到这个原生会话。' }
  } catch (error) {
    return { ok: false, error: error instanceof NothingToCompact ? error.message : '当前会话无法压缩，请等待操作完成后重试。' }
  }
}
