// @vitest-environment node
import { expect, it } from 'vitest'
import { createFakeAgentProvider, resolveRequestPolicy, validateNativeHistory, type AgentProvider } from '@ai-devflow/shared'
import { ContextCollapseEngine } from './context-collapse'
import { runManualCompact } from './ttl-microcompact'
import { codingDigest } from './coding-candidate-workspace'
import { codingContext, codingHistory, codingProjection, runtimeStateMarker } from './native-coding-context'
import { createNativeCodingSession } from './native-coding-session'
import { boundedContext } from './native-coding-context-fixture'
import { nativeRequestBudget } from './native-request-budget'

it('compacts only closed tool pairs, retains the full history, and can read the next bounded request', () => {
  const session = createNativeCodingSession({ id: 's', codingRunId: 'c', workflowRunId: 'r', nodeId: 'n', localProjectId: 'p', providerId: 'fake', model: 'test', objective: 'Preserve compatibility', now: new Date().toISOString() })
  for (let index = 0; index < 20; index++) session.transcript.push(
    { role: 'assistant', content: null, tool_calls: [{ id: `call-${index}`, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: `module-${index}.ts` }) } }] },
    { role: 'tool', tool_call_id: `call-${index}`, content: JSON.stringify({ path: `module-${index}.ts`, hash: String(index), content: 'evidence '.repeat(400) }) },
  )
  const provider: AgentProvider = { ...createFakeAgentProvider(), serializeNativeRequest: request => JSON.stringify(request), resolveRequestPolicy: input => ({ ...resolveRequestPolicy({ ...input, model: 'deepseek-flash', baseUrl: 'https://api.deepseek.com' }), maxInputBytes: 30000 }) }
  const full = structuredClone(session.transcript), input = { systemPrompt: 'coding', messages: session.transcript, tools: [], maxOutputTokens: 4096 }
  let summaries = 0
  for (;;) {
    const context = codingContext(session, provider, input)
    expect(nativeRequestBudget(provider, context.request).overflow).toBe(false)
    if (!context.compact) { expect(context.request.messages[0]?.content).toContain('Preserve compatibility'); validateNativeHistory(context.request.messages); break }
    expect(++summaries).toBeLessThan(10)
    validateNativeHistory(session.transcript.slice(0, context.compact.through))
    session.compactions.push({ ...context.compact, summary: 'Observed files; unresolved changes remain. See read_history.', attemptId: `attempt-${summaries}`, createdAt: new Date().toISOString() })
  }
  expect(summaries).toBeGreaterThan(0)
  expect(session.transcript).toEqual(full)
})

it('pins exact human constraints and question answers even when the model summary omits them', () => {
  const session = createNativeCodingSession({ id: 's', codingRunId: 'c', workflowRunId: 'r', nodeId: 'n', localProjectId: 'p', providerId: 'fake', model: 'test', objective: 'Implement feature', now: new Date().toISOString() })
  session.transcript.push({ role: 'user', content: 'Do not change the public API.' }, { role: 'assistant', content: null, tool_calls: [{ id: 'q', type: 'function', function: { name: 'request_user_input', arguments: '{"text":"Which version?"}' } }] }, { role: 'tool', tool_call_id: 'q', content: '{"answer":"Support v1 as well","source":"human"}' })
  session.compactions.push({ through: session.transcript.length, sourceDigest: codingDigest(JSON.stringify(session.transcript)), summary: 'Continue implementation.', attemptId: 'compact', createdAt: new Date().toISOString() })
  const provider = { ...createFakeAgentProvider(), serializeNativeRequest: (value: unknown) => JSON.stringify(value) }
  const context = codingContext(session, provider, { systemPrompt: 'coding', messages: session.transcript, tools: [] })
  expect(JSON.stringify(context.request.messages)).toContain('Do not change the public API.')
  expect(JSON.stringify(context.request.messages)).toContain('Support v1 as well')
})

it('appends runtime state after the history without rewriting model output or the stored transcript', () => {
  const session = createNativeCodingSession({ id: 's', codingRunId: 'c', workflowRunId: 'r', nodeId: 'n', localProjectId: 'p', providerId: 'fake', model: 'test', objective: 'Implement feature', now: new Date().toISOString() })
  const provider = { ...createFakeAgentProvider(), serializeNativeRequest: (value: unknown) => JSON.stringify(value) }
  const input = { systemPrompt: 'coding', messages: session.transcript, tools: [] }
  const initial = codingContext(session, provider, input, '{"steps":1}')
  expect(initial.request.messages).toEqual([{ role: 'user', content: `${session.transcript[0]!.content}\n\n${runtimeStateMarker}{"steps":1}` }])
  session.transcript.push({ role: 'assistant', content: 'Plain text without a tool call.', reasoning_content: 'kept' })
  const stored = structuredClone(session.transcript)
  const afterText = codingContext(session, provider, input, '{"steps":2}')
  expect(afterText.request.messages.slice(0, -1)).toEqual(stored)
  expect(afterText.request.messages.at(-1)).toEqual({ role: 'user', content: `${runtimeStateMarker}{"steps":2}` })
  session.transcript.push({ role: 'assistant', content: null, tool_calls: [{ id: 'read', type: 'function', function: { name: 'read_file', arguments: '{}' } }] }, { role: 'tool', tool_call_id: 'read', content: '{"path":"a.ts","content":"}"}' })
  const afterTool = codingContext(session, provider, input, '{"steps":3}')
  expect(afterTool.request.messages.at(-1)).toEqual({ role: 'tool', tool_call_id: 'read', content: '{"path":"a.ts","content":"}","devflowRuntimeState":{"steps":3}}' })
  expect(JSON.parse(String(afterTool.request.messages.at(-1)!.content))).toEqual({ path: 'a.ts', content: '}', devflowRuntimeState: { steps: 3 } })
  expect(session.transcript.at(-1)!.content).toBe('{"path":"a.ts","content":"}"}')
})

it('uses logarithmically many wire measurements for a long prefix and omits private reasoning in the summary input', () => {
  const { session, provider, input, calls } = boundedContext(160, 90000)
  const full = structuredClone(session.transcript)
  const context = codingContext(session, provider, input)
  expect(context.compact).toBeTruthy()
  const through = context.compact!.through
  expect(through).toBeGreaterThan(55)
  expect((through - 1) % 3).toBe(0)
  expect(calls()).toBeLessThanOrEqual(17)
  expect(JSON.stringify(context.request.messages)).not.toMatch(/DO_NOT_SUMMARIZE|reasoning_content/)
  expect(nativeRequestBudget(provider, context.request).overflow).toBe(false)
  expect(session.transcript).toEqual(full)
})

it('summarizes the already collapsed view without re-expanding source pages and advances by original message indices', async () => {
  const { session, provider, input } = boundedContext(42, 12500, 10000)
  const engine = new ContextCollapseEngine({ enabled:true })
  await engine.schedule(session.transcript)
  const reduced = runManualCompact(session.transcript, engine)
  expect(reduced.receipt.collapsedSpansCommitted).toBeGreaterThan(30)
  session.compactions.push(codingProjection(session, reduced, 'local'))
  const context = codingContext(session, provider, input)
  expect(context.compact!.through).toBeGreaterThan(10)
  expect(JSON.stringify(context.request.messages)).not.toMatch(/UNNEEDED_RAW_TAIL|DO_NOT_SUMMARIZE/)
  const payload = JSON.parse(context.request.messages[0]!.content!)
  expect(payload.history.map((row: { index: number }) => row.index)).toEqual(
    Array.from({ length: (context.compact!.through - 1) / 3 }, (_, i) => i * 3 + 1))
  session.compactions.push({ ...context.compact!, summary: 'Navigation only.', attemptId: 's1', createdAt: session.createdAt })
  const visible = codingHistory(session)
  expect(JSON.stringify(visible)).not.toContain('UNNEEDED_RAW_TAIL')
  expect(JSON.stringify(visible)).toContain('Navigation only.')
  expect(JSON.stringify(visible)).toContain('r41')
  expect(session.transcript).toHaveLength(127)
  expect(session.transcript.at(-1)!.content).toContain('UNNEEDED_RAW_TAIL')
})

it('will not replay a summary against a mismatching prefix or trust secrets as summary text', () => {
  const { session, provider, input } = boundedContext(8, 16000, 3000)
  const raw = 'sk-' + 'q'.repeat(36)
  session.transcript[3]!.content = 'Authorization: Bearer ' + raw
  const context = codingContext(session, provider, input)
  expect(context.compact).toBeTruthy()
  expect(JSON.stringify(context.request.messages)).not.toContain(raw)
  session.compactions.push({ ...context.compact!, summary: 'Authorization: Bearer ' + raw,
    attemptId: 'attempt', createdAt: session.createdAt })
  expect(JSON.stringify(codingHistory(session))).not.toContain(raw)
  session.transcript[3]!.content = 'changed after storage'
  expect(() => codingHistory(session)).toThrow(/source|prefix/i)
})
