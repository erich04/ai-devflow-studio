import { packProjection, projectHistory, type CompactedContext, type ContextProjection } from './ttl-microcompact'
import { validateNativeHistory, type AgentProvider, type NativeConversationRequest, type NativeToolMessage } from '@ai-devflow/shared'
import { nativeRequestBudget } from './native-request-budget'
import { codingDigest } from './coding-candidate-workspace'
import type { NativeCodingSession } from './native-coding-session'

export type CodingCompaction = { through: number; sourceDigest: string; summary: string; projection?: ContextProjection; attemptId: string; createdAt: string }
export type CodingContext = { request: NativeConversationRequest; compact?: { through: number; sourceDigest: string } }
export const runtimeStateMarker = '[DevFlow runtime state]\n'
export const runtimeStateKey = 'devflowRuntimeState'
// Provider prefix caches reuse only an unchanged leading sequence, so per-call state goes after the history.
// Appending to the final user/tool content avoids opening a new user turn, which would drop Thinking history.
function withRuntimeState(messages: NativeToolMessage[], state: string | undefined): NativeToolMessage[] {
  if (state === undefined) return messages
  const last = messages.at(-1)!
  if (last.role === 'assistant') return [...messages, { role: 'user', content: runtimeStateMarker + state }]
  return [...messages.slice(0, -1), { ...last, content: appendRuntimeState(last.content, state) }]
}
function jsonObject(content: string): Record<string, unknown> | undefined {
  if (!content.startsWith('{') || !content.endsWith('}')) return undefined
  try {
    const value: unknown = JSON.parse(content)
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
  } catch { return undefined }
}
// Tool results stay valid JSON: only the closing brace moves, so every earlier byte is unchanged.
function appendRuntimeState(content: string, state: string): string {
  const value = jsonObject(content)
  if (!value) return `${content}\n\n${runtimeStateMarker}${state}`
  return `${content.slice(0, -1)}${Object.keys(value).length ? ',' : ''}"${runtimeStateKey}":${state}}`
}
function codingHistoryParts(session: NativeCodingSession) {
  const prior = session.compactions.filter(c => !c.projection).at(-1)
  const humanCalls = new Set(session.transcript.flatMap(message => message.role === 'assistant' ? (message.tool_calls ?? []).filter(call => call.function.name === 'request_user_input').map(call => call.id) : []))
  const constraints = session.transcript.slice(1, prior?.through ?? 1).flatMap((message, index) => message.role === 'user' || (message.role === 'tool' && humanCalls.has(message.tool_call_id)) ? [{ index: index + 1, text: message.content }] : [])
  const pinned: NativeToolMessage[] = [session.transcript[0]!, ...(prior ? [
    { role: 'user' as const, content: `早期历史摘要（仅供导航，原始记录可用 read_history 按消息序号读取）：\n${prior.summary}\n来源消息 [0, ${prior.through})，摘要 ${prior.sourceDigest}` },
    // Human constraints cannot depend on a model-written summary retaining them.
    { role: 'user' as const, content: `必须保留的用户原话与澄清答案（后续明确更正优先）：\n${JSON.stringify(constraints)}` },
  ] : [])]
  const original = prior ? [...pinned, ...session.transcript.slice(prior.through)] : session.transcript
  return { prior, pinned, original }
}
export function codingHistory(session: NativeCodingSession) {
  return projectHistory(codingHistoryParts(session).original, session.compactions.at(-1)?.projection)
}
export function codingProjection(session: NativeCodingSession, result: CompactedContext, attemptId: string): CodingCompaction {
  const original = codingHistoryParts(session).original
  // Legacy summaries synthesize the first pinned messages anew; those can be serialized literally.
  const projection = packProjection(original, result)
  return { projection, through: session.transcript.length, sourceDigest: result.receipt.sourceDigest,
    summary: result.receipt.reason, createdAt: result.receipt.createdAt, attemptId }
}
export function codingContext(session: NativeCodingSession, provider: AgentProvider, input: NativeConversationRequest, runtimeState?: string): CodingContext {
  const { prior, pinned, original } = codingHistoryParts(session), from = prior?.through ?? 1
  const request = { ...input, messages: withRuntimeState(projectHistory(original, session.compactions.at(-1)?.projection), runtimeState) }
  const budget = nativeRequestBudget(provider, request)
  if (!budget.overflow && budget.bytes < budget.limits.bytes * .8 && budget.tokens < budget.limits.tokens * .8) return { request }
  validateNativeHistory(session.transcript)
  let candidate: CodingContext | undefined
  for (let through = from + 1; through <= session.transcript.length; through++) {
    const part = session.transcript.slice(from, through)
    try { validateNativeHistory(part); if (through < session.transcript.length) validateNativeHistory(session.transcript.slice(through)) } catch { continue }
    const compactRequest: NativeConversationRequest = { ...input,
      systemPrompt: '压缩既有编码任务历史，不调用业务工具、不执行操作。保持目标、用户限制、已读文件及摘要、改动与测试失败事实、未解决事项。保留消息序号便于回读。未知内容明确写未知。只用 compact_context 返回摘要。',
      messages: [{ role: 'user', content: JSON.stringify({ objective: session.objective, objectiveVersion: session.objectiveVersion, previousSummary: prior?.summary, sourceRange: [from, through], history: part.map((message, index) => ({ index: from + index, message })) }) }],
      tools: [{ type: 'function', function: { name: 'compact_context', description: '保存可追溯的早期历史摘要。', parameters: { type: 'object', additionalProperties: false, required: ['summary'], properties: { summary: { type: 'string', maxLength: 16000 } } } } }],
      maxOutputTokens: Math.min(input.maxOutputTokens ?? 4096, 4096),
    }
    const measured = nativeRequestBudget(provider, compactRequest)
    if (measured.overflow) break
    candidate = { request: compactRequest, compact: { through, sourceDigest: codingDigest(JSON.stringify(session.transcript.slice(0, through))) } }
    // Keep recent closed turns whenever the remainder will fit. Otherwise compact the next bounded chunk.
    const remaining = { ...request, messages: withRuntimeState([...pinned, { role: 'user' as const, content: '摘要空间'.repeat(3000) }, ...session.transcript.slice(through)], runtimeState) }
    if (!nativeRequestBudget(provider, remaining).overflow && through >= session.transcript.length - 12) break
  }
  if (!candidate) throw new Error('Complete required coding context exceeds provider capacity; no model call was sent')
  return candidate
}
