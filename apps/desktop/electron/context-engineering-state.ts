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

export class ContextEngineeringState {
  private readonly receipts: CompactionProvenanceReceipt[] = []
  private readonly breaks: PromptCacheBreakEvent[] = []
  constructor(private collapseEnabled = process.env.DEVFLOW_CONTEXT_COLLAPSE_ENABLED === '1') {}
  get contextCollapseEnabled() { return this.collapseEnabled }
  setContextCollapseEnabled(enabled: boolean) {
    this.collapseEnabled = enabled
    return { contextCollapseEnabled: enabled }
  }
  recordReceipt(receipt: CompactionProvenanceReceipt) {
    remember(this.receipts, structuredClone(receipt))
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
  coding(id: string): Promise<CompactionProvenanceReceipt | undefined>
  conversation(id: string): Promise<CompactionProvenanceReceipt | undefined>
}): Promise<ManualCompactResult> {
  try {
    const receipt = input.target ? await compact[input.target](input.sessionId)
      : await compact.coding(input.sessionId) ?? await compact.conversation(input.sessionId)
    return receipt ? { ok: true, receipt } : { ok: false, error: '找不到这个原生会话。' }
  } catch (error) {
    return { ok: false, error: error instanceof NothingToCompact ? error.message : '当前会话无法压缩，请等待操作完成后重试。' }
  }
}
