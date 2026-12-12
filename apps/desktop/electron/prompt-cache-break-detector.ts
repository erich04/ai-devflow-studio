import { contextEngineeringState } from './context-engineering-state'
import { createHash } from 'node:crypto'
import { DEFAULT_CACHE_TTL_MS, type NativeConversationRequest, type PromptCacheBreakCause, type PromptCacheBreakDetectorConfig, type PromptCacheBreakEvent, type PromptPrefixSnapshot } from '@ai-devflow/shared'

export const MAX_TRACKED_SOURCES = 10
const sha = (value: unknown) => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value) ?? 'null').digest('hex')
type PrefixInput = {
  model: unknown; system: unknown; tools: readonly { name: string; schema: unknown }[]
  prefixMessages: readonly unknown[]; cacheControl?: unknown
  timestampMs?: number; expectedCompaction?: boolean; cacheTtlExpired?: boolean
  /** Append-only projection index used by the dispatched request, scoped to its source. */
  compactionBoundary?: number | undefined
}
export function firstPrefixMutation(previous: PromptPrefixSnapshot, current: PromptPrefixSnapshot): PromptCacheBreakCause | undefined {
  if (previous.model !== current.model) return 'model'
  if (previous.system !== current.system) return 'system'
  if (previous.toolsAggregate !== current.toolsAggregate) {
    for (let i = 0; i < Math.max(previous.perToolSchemas.length, current.perToolSchemas.length); i++) {
      const old = previous.perToolSchemas[i], next = current.perToolSchemas[i]
      if (old?.sha256 !== next?.sha256 || old?.name !== next?.name) {
        const removed = old && !current.perToolSchemas.some(tool => tool.name === old.name)
        return `tool:${!next || removed ? old!.name : next.name}`
      }
    }
    return 'tool:unknown'
  }
  const changed = previous.prefixMessages.findIndex((hash, i) => current.prefixMessages[i] !== hash)
  if (changed >= 0) return `prefix_message:${changed}`
  if (previous.cacheControl !== current.cacheControl) return 'cache_control'
  return undefined
}
export class PromptCacheBreakDetector {
  private readonly sources = new Map<string, { snapshot: PromptPrefixSnapshot; tokens?: number; compactionBoundary: number | undefined }>()
  constructor(private readonly config: PromptCacheBreakDetectorConfig = {}) {}
  get trackedSources() { return this.sources.size }
  recordPreCall(source: string, input: PrefixInput): PromptPrefixSnapshot {
    const key = sha(source)
    const existing = this.sources.get(key)
    if (!existing && this.sources.size === MAX_TRACKED_SOURCES) this.sources.delete(this.sources.keys().next().value!)
    const advanced = existing !== undefined && input.compactionBoundary !== undefined && existing.compactionBoundary !== input.compactionBoundary
    const snapshot: PromptPrefixSnapshot = Object.freeze({
      model: sha(input.model), system: sha(input.system), toolsAggregate: sha(input.tools),
      perToolSchemas: Object.freeze(input.tools.map(tool => Object.freeze({ name: tool.name, sha256: sha(tool.schema) }))),
      prefixMessages: Object.freeze(input.prefixMessages.map(sha)), cacheControl: sha(input.cacheControl),
      ...(advanced || input.expectedCompaction ? { expectedCompaction: true } : {}), ...(input.cacheTtlExpired ? { cacheTtlExpired: true } : {}),
      timestampMs: input.timestampMs ?? Date.now(),
    })
    this.sources.delete(key)
    // If this dispatch fails, the next reply still needs a baseline from the new projection.
    const baseline = advanced ? undefined : existing
    this.sources.set(key, { ...(baseline ?? { snapshot }), compactionBoundary: input.compactionBoundary })
    return snapshot
  }
  evaluatePostCall(source: string, snapshot: PromptPrefixSnapshot, cacheReadTokens: number | undefined): PromptCacheBreakEvent | undefined {
    const key = sha(source), previous = this.sources.get(key)
    if (!previous || snapshot.timestampMs < previous.snapshot.timestampMs) return
    const valid = Number.isSafeInteger(cacheReadTokens) && cacheReadTokens! >= 0
    this.sources.set(key, { snapshot, compactionBoundary: previous.compactionBoundary, ...(valid ? { tokens: cacheReadTokens! } : {}) })
    if (!valid || !previous.tokens || snapshot.expectedCompaction || snapshot.cacheTtlExpired ||
        snapshot.timestampMs - previous.snapshot.timestampMs >= (this.config.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS)) return
    const drop = previous.tokens - cacheReadTokens!
    if (drop < 2000 || drop / previous.tokens <= .05) return
    const event = { sourceDigest: key, previousCacheReadTokens: previous.tokens, cacheReadTokens: cacheReadTokens!, drop,
      timestampMs: snapshot.timestampMs, cause: firstPrefixMutation(previous.snapshot, snapshot) ?? 'possible_server_eviction' as const }
    this.config.onBreak?.(event)
    return event
  }
}
export const nativeCacheDetector = new PromptCacheBreakDetector({
  onBreak: event => {
    const safe = contextEngineeringState.recordCacheBreak(event)
    if (safe) console.warn('Native prompt cache break', safe)
  },
})

type WireItem = Record<string, unknown>
function item(value: unknown): WireItem {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as WireItem : {}
}
/** Split breakpoint metadata from content only on the API's real block/definition fields. */
export function nativeWirePrefix(model: string, request: NativeConversationRequest, serialized?: string, dynamicTail = true): PrefixInput {
  const wire = serialized ? item(JSON.parse(serialized)) : {}
  const layout: unknown[] = []
  function block(value: unknown, location: string) {
    if (!Object.hasOwn(item(value), 'cache_control')) return value
    const { cache_control, ...content } = item(value)
    layout.push([location, cache_control])
    return content
  }
  const tools = (Array.isArray(wire.tools) ? wire.tools : request.tools).map((tool, i) => ({
    name: String(item(item(tool).function).name ?? item(tool).name), schema: block(tool, `tool:${i}`),
  }))
  let messages: unknown[] = Array.isArray(wire.messages) ? wire.messages : Array.isArray(wire.input) ? wire.input : request.messages
  let system: unknown = wire.system ?? wire.instructions ?? request.systemPrompt
  if (item(messages[0]).role === 'system') { system = item(messages[0]).content; messages = messages.slice(1) }
  if (Array.isArray(system)) system = system.map((value, i) => block(value, `system:${i}`))
  let prefixEnd = request.messages.length - Number(dynamicTail)
  let content: unknown[]
  if (Array.isArray(wire.system) || typeof wire.system === 'string') {
    // Messages merges consecutive user/tool messages into one turn. Reconstruct each native
    // message's actual wire blocks so a cached result and a dynamic user tail remain distinct.
    const blocks = messages.flatMap((message, i) => {
      const row = item(message)
      return Array.isArray(row.content) ? row.content.map((part, j) => ({
        role: row.role, block: block(part, `message:${i}:${j}`), marked: Boolean(item(part).cache_control),
      })) : []
    })
    let offset = 0
    content = request.messages.map((message, i) => {
      const count = message.role === 'tool' ? 1 : Number(Boolean(message.content)) + (message.role === 'assistant' ? message.tool_calls?.length ?? 0 : 0)
      const parts = blocks.slice(offset, offset + count)
      offset += count
      if (parts.some(part => part.marked)) prefixEnd = i + 1
      return parts.map(part => ({ role: part.role, block: part.block }))
    })
  } else if (Array.isArray(wire.input)) {
    let offset = 0
    content = request.messages.map(message => {
      const count = message.role === 'assistant' ? Number(message.content !== null) + (message.tool_calls?.length ?? 0) : 1
      const parts = messages.slice(offset, offset + count)
      offset += count
      return parts
    })
  } else content = messages
  return { model: wire.model ?? model, system, tools, prefixMessages: content.slice(0, Math.max(0, prefixEnd)), cacheControl: [layout, wire.prompt_cache_key ?? null] }
}
