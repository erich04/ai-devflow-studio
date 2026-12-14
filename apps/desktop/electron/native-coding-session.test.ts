// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { createLocalStore } from './local-store'
import { createNativeCodingSession, updateNativeCodingSession, mutateNativeCodingSession } from './native-coding-session'
import { NativeCodingLoop } from './native-coding-loop'
import { runtimeStateKey, runtimeStateMarker } from './native-coding-context'
import { createFakeAgentProvider, createOpenAiCompatibleAgentProvider, type NativeToolCall } from '@ai-devflow/shared'

const directories: string[] = []
const runtimeStateOf = (content: string | null): unknown => {
  const text = String(content)
  return text.includes(runtimeStateMarker) ? JSON.parse(text.split(runtimeStateMarker)[1]!) : (JSON.parse(text) as Record<string, unknown>)[runtimeStateKey]
}
it('keeps a coding question and history through restart, accepting only one competing checkpoint', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'devflow-coding-session-'))
  directories.push(directory)
  const dbPath = path.join(directory, 'local.sqlite')
  const store = await createLocalStore({ dbPath })
  const now = '2026-10-11T12:00:00.000Z'
  await store.upsertProject({ id: 'project', name: 'test', path: directory, packageManager: 'npm', testCommand: 'npm test', createdAt: now, updatedAt: now })
  const session = createNativeCodingSession({ id: 'coding-session', localProjectId: 'project', codingRunId: 'coding-run', workflowRunId: 'run', nodeId: 'build', objective: 'Fix cancellation', providerId: 'deepseek', model: 'deepseek-flash', now })
  expect(await store.saveNativeCodingSession(session, 0)).toBe(true)
  const waiting = updateNativeCodingSession(session, now, draft => {
    draft.status = 'waiting_input'
    draft.question = { id: 'question-1', toolCallId: 'ask-1', text: 'Should cancellation preserve staged changes?', options: ['Preserve', 'Discard'], objectiveVersion: 1 }
    draft.transcript.push({ role: 'assistant', content: null, reasoning_content: 'private'.repeat(5000), tool_calls: [{ id: 'ask-1', type: 'function', function: { name: 'request_user_input', arguments: '{"text":"Should cancellation preserve staged changes?"}' } }] })
  })
  const competing = updateNativeCodingSession(session, now, draft => { draft.status = 'paused'; draft.pauseReason = 'user' })
  expect(await Promise.all([store.saveNativeCodingSession(waiting, 1), store.saveNativeCodingSession(competing, 1)])).toEqual([true, false])
  await store.close()
  const reopened = await createLocalStore({ dbPath })
  expect(await reopened.getNativeCodingSession(session.id)).toEqual(waiting)
  expect((await reopened.listNativeCodingSessions('project')).map(item => item.id)).toEqual(['coding-session'])
  await reopened.close()
})
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))) })

it('shows the actual shared remaining step budget to the model without granting more steps', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'devflow-loop-budget-')); directories.push(directory)
  const store = await createLocalStore({ dbPath: path.join(directory, 'local.sqlite') }), now = new Date().toISOString()
  try {
    await store.upsertProject({ id: 'project', name: 'test', path: directory, packageManager: 'npm', testCommand: '', createdAt: now, updatedAt: now })
    const session = createNativeCodingSession({ id: 'session', localProjectId: 'project', codingRunId: 'run', workflowRunId: 'workflow', nodeId: 'build', objective: 'Trace a dependency', providerId: 'fake', model: 'test', now })
    session.limits.maxSteps = 5
    await store.saveNativeCodingSession(session, 0)
    let sharedUsed = 2, calls = 0
    const observed: Array<{ steps: { usedBeforeThisCall: number; remainingIncludingThisCall: number; maximum: number } }> = []
    const loop = new NativeCodingLoop({ store, rootStepsUsed: async () => sharedUsed,
      reserveRootStep: async () => { if (sharedUsed >= 5) return false; sharedUsed++; return true },
      provider: { ...createFakeAgentProvider(), supportsNativeTools: true, serializeNativeRequest: input => JSON.stringify(input), completeNativeConversation: async input => {
        observed.push(runtimeStateOf(input.messages.at(-1)!.content) as typeof observed[number])
        const toolCalls: NativeToolCall[] = [{ id: `read-${++calls}`, type: 'function', function: { name: 'discover', arguments: '{}' } }]
        return { kind: 'tools', toolCalls, assistantMessage: { role: 'assistant', content: null, tool_calls: toolCalls } }
      } }, tools: { definitions: [{ type: 'function', function: { name: 'discover', description: '', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } } }], effects: { discover: 'read' }, execute: async () => ({ newEvidence: calls }) } })
    expect((await loop.runBatch('session')).pauseReason).toBe('task_limit')
    expect(observed.map(value => value.steps)).toEqual([
      { usedBeforeThisCall: 2, remainingIncludingThisCall: 3, maximum: 5 },
      { usedBeforeThisCall: 3, remainingIncludingThisCall: 2, maximum: 5 },
      { usedBeforeThisCall: 4, remainingIncludingThisCall: 1, maximum: 5 },
    ])
    expect(calls).toBe(3)
  } finally { await store.close() }
})

it.each(['root', 'read_only'] as const)('keeps the %s serialized system, tools and history as an unchanged request prefix across steps (#239)', async role => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'devflow-loop-prefix-')); directories.push(directory)
  const store = await createLocalStore({ dbPath: path.join(directory, 'local.sqlite') }), now = new Date().toISOString()
  try {
    await store.upsertProject({ id: 'project', name: 'test', path: directory, packageManager: 'npm', testCommand: '', createdAt: now, updatedAt: now })
    const session = createNativeCodingSession({ id: 'session', localProjectId: 'project', codingRunId: 'run', workflowRunId: 'workflow', nodeId: 'build', objective: 'Trace a dependency', providerId: 'deepseek', model: 'deepseek-flash', now })
    if (role === 'read_only') session.parent = { sessionId: 'parent', codingRunId: 'parent-run', objectiveVersion: 1, baseDigest: 'a'.repeat(64), mode: 'read_only', paths: [] }
    session.limits.maxSteps = 4
    await store.saveNativeCodingSession(session, 0)
    const wire = createOpenAiCompatibleAgentProvider({ id: 'deepseek', name: 'DeepSeek', model: 'deepseek-flash', apiKey: 'unused', baseUrl: 'https://api.deepseek.com' })
    type Body = { messages: Array<{ role: string; content: string | null }>; tools: unknown }
    const bodies: Body[] = []
    let calls = 0
    const loop = new NativeCodingLoop({ store,
      provider: { ...createFakeAgentProvider(), supportsNativeTools: true, serializeNativeRequest: wire.serializeNativeRequest!, completeNativeConversation: async input => {
        bodies.push(JSON.parse(wire.serializeNativeRequest!(input)) as Body)
        const toolCalls: NativeToolCall[] = [{ id: `read-${++calls}`, type: 'function', function: { name: 'discover', arguments: '{}' } }]
        return { kind: 'tools', toolCalls, assistantMessage: { role: 'assistant', content: null, reasoning_content: `thought ${calls}`, tool_calls: toolCalls } }
      } }, tools: { definitions: [{ type: 'function', function: { name: 'discover', description: '', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } } }], effects: { discover: 'read' }, execute: async () => ({ newEvidence: calls }) } })
    expect((await loop.runBatch('session')).pauseReason).toBe('task_limit')
    expect(bodies).toHaveLength(4)
    const transcript = (await store.getNativeCodingSession('session'))!.transcript
    for (let index = 1; index < bodies.length; index++) {
      const previous = bodies[index - 1]!, next = bodies[index]!, tail = previous.messages.length - 1
      expect(next.messages[0]).toEqual(previous.messages[0])
      expect(next.tools).toEqual(previous.tools)
      expect(next.messages.slice(0, tail)).toEqual(previous.messages.slice(0, tail))
      // The state previously appended to the tail is gone, and every byte before the append point is reused.
      const stored = String(next.messages[tail]!.content)
      expect(stored).toBe(transcript[tail - 1]!.content)
      expect(String(previous.messages[tail]!.content).startsWith(stored.slice(0, -1))).toBe(true)
      expect(next.messages.filter(message => message.role === 'user')).toHaveLength(1)
      expect(runtimeStateOf(next.messages.at(-1)!.content)).toMatchObject({ steps: { usedBeforeThisCall: index } })
    }
    expect(runtimeStateOf(bodies[0]!.messages.at(-1)!.content)).toMatchObject({ steps: { usedBeforeThisCall: 0, remainingIncludingThisCall: 4 } })
    expect(JSON.stringify(transcript)).not.toMatch(new RegExp(`${runtimeStateKey}|DevFlow runtime state`))
  } finally { await store.close() }
})

it('rejects a batched child wait before executing anything and closes both tool pairs', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'devflow-child-wait-batch-')); directories.push(directory)
  const store = await createLocalStore({ dbPath: path.join(directory, 'local.sqlite') }), now = new Date().toISOString()
  try {
    await store.upsertProject({ id: 'project', name: 'test', path: directory, packageManager: 'npm', testCommand: '', createdAt: now, updatedAt: now })
    await store.saveNativeCodingSession(createNativeCodingSession({ id: 'session', localProjectId: 'project', codingRunId: 'run', workflowRunId: 'workflow', nodeId: 'build', objective: 'Wait for child', providerId: 'fake', model: 'test', now }), 0)
    let calls = 0
    const execute = vi.fn(async () => ({ pendingChild: 'child' }))
    const loop = new NativeCodingLoop({ store, provider: { ...createFakeAgentProvider(), supportsNativeTools: true, serializeNativeRequest: input => JSON.stringify(input), completeNativeConversation: async () => {
      const toolCalls: NativeToolCall[] = ++calls === 1 ? [
        { id: 'wait', type: 'function', function: { name: 'await_task', arguments: '{}' } },
        { id: 'read', type: 'function', function: { name: 'read_file', arguments: '{}' } },
      ] : [{ id: 'stop', type: 'function', function: { name: 'report_blocked', arguments: '{"reason":"Need to call await_task alone"}' } }]
      return { kind: 'tools', toolCalls, assistantMessage: { role: 'assistant', content: null, tool_calls: toolCalls } }
    } }, tools: { definitions: ['await_task', 'read_file'].map(name => ({ type: 'function', function: { name, description: '', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } } })), effects: { await_task: 'read', read_file: 'read' }, execute } })
    const result = await loop.runBatch('session')
    expect(result.status).toBe('paused'); expect(execute).not.toHaveBeenCalled()
    const pairs = result.transcript.filter(message => message.role === 'tool' && ['wait', 'read'].includes(message.tool_call_id))
    expect(pairs).toHaveLength(2); expect(pairs.every(message => JSON.parse(message.content!).executed === false)).toBe(true)
  } finally { await store.close() }
})

it.each(['pause', 'cancel'] as const)('does not execute a late provider tool call after %s, while retaining usage', async action => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'devflow-late-response-')); directories.push(directory)
  const store = await createLocalStore({ dbPath: path.join(directory, 'local.sqlite') }), now = new Date().toISOString()
  await store.upsertProject({ id: 'project', name: 'test', path: directory, packageManager: 'npm', testCommand: 'npm test', createdAt: now, updatedAt: now })
  await store.saveNativeCodingSession(createNativeCodingSession({ id: 'session', localProjectId: 'project', codingRunId: 'run', workflowRunId: 'workflow', nodeId: 'build', objective: 'Fix value', providerId: 'fake', model: 'test', now }), 0)
  let release!: () => void, entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve }), blocked = new Promise<void>(resolve => { release = resolve })
  const execute = vi.fn(async () => ({}))
  const toolCalls: NativeToolCall[] = [{ id: 'late', type: 'function', function: { name: 'write', arguments: '{}' } }]
  const loop = new NativeCodingLoop({ store, provider: { ...createFakeAgentProvider(), supportsNativeTools: true, serializeNativeRequest: input => JSON.stringify(input), completeNativeConversation: async () => { entered(); await blocked; return { kind: 'tools', toolCalls, assistantMessage: { role: 'assistant', content: null, tool_calls: toolCalls }, usage: { inputTokens: 13, outputTokens: 7 } } } }, tools: { definitions: [{ type: 'function', function: { name: 'write', description: '', parameters: { type: 'object' } } }], effects: { write: 'write' }, execute } })
  const running = loop.runBatch('session'); await started; await loop[action]('session'); release(); await running
  const result = (await store.getNativeCodingSession('session'))!
  expect(result.status).toBe(action === 'pause' ? 'paused' : 'cancelled'); expect(result.transcript).toHaveLength(1)
  expect(result.attempts[0]).toMatchObject({ status: 'completed', usage: { inputTokens: 13, outputTokens: 7 } }); expect(execute).not.toHaveBeenCalled()
  await store.close()
})

it('invalidates a frozen answer when steering arrived during its last tool', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'devflow-steer-review-')); directories.push(directory)
  const store = await createLocalStore({ dbPath: path.join(directory, 'local.sqlite') }), now = new Date().toISOString()
  await store.upsertProject({ id: 'project', name: 'test', path: directory, packageManager: 'npm', testCommand: 'npm test', createdAt: now, updatedAt: now })
  await store.saveNativeCodingSession(createNativeCodingSession({ id: 'session', localProjectId: 'project', codingRunId: 'run', workflowRunId: 'workflow', nodeId: 'build', objective: 'Fix value', providerId: 'fake', model: 'test', now }), 0)
  let release!: () => void, entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve }), blocked = new Promise<void>(resolve => { release = resolve })
  const toolCalls: NativeToolCall[] = [{ id: 'freeze', type: 'function', function: { name: 'propose_changeset', arguments: '{}' } }]
  const loop = new NativeCodingLoop({ store, provider: { ...createFakeAgentProvider(), supportsNativeTools: true, serializeNativeRequest: input => JSON.stringify(input), completeNativeConversation: async () => ({ kind: 'tools', toolCalls, assistantMessage: { role: 'assistant', content: null, tool_calls: toolCalls } }) }, tools: { definitions: [{ type: 'function', function: { name: 'propose_changeset', description: '', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } } }], effects: { propose_changeset: 'write' }, execute: async () => { entered(); await blocked; return { revisionId: 'obsolete' } } } })
  const running = loop.runBatch('session'); await started; await loop.steer('session', { id: 'human-correction', text: 'Preserve the existing API' }); release(); await running
  expect(await store.getNativeCodingSession('session')).toMatchObject({ status: 'ready', objectiveVersion: 2, pendingInput: [] })
  await store.close()
})

it('enters review when a revision durably froze but its result delivery failed', async () => {
  const name = 'propose_changeset'
  const directory = await mkdtemp(path.join(os.tmpdir(), 'devflow-control-result-')); directories.push(directory)
  const store = await createLocalStore({ dbPath: path.join(directory, 'local.sqlite') }), now = new Date().toISOString()
  try {
    await store.upsertProject({ id: 'project', name: 'test', path: directory, packageManager: 'npm', testCommand: '', createdAt: now, updatedAt: now })
    await store.saveNativeCodingSession(createNativeCodingSession({ id: 'session', localProjectId: 'project', codingRunId: 'run', workflowRunId: 'workflow', nodeId: 'build', objective: 'Finish the approved task', providerId: 'fake', model: 'test', now }), 0)
    const result = { revisionId: 'frozen-on-disk', digest: 'a'.repeat(64) }
    let modelCalls = 0, effectRecorded = false
    const toolCalls: NativeToolCall[] = [{ id: 'control', type: 'function', function: { name, arguments: '{}' } }]
    const loop = new NativeCodingLoop({ store, provider: { ...createFakeAgentProvider(), supportsNativeTools: true, serializeNativeRequest: input => JSON.stringify(input), completeNativeConversation: async () => {
      modelCalls++
      if (modelCalls > 1) return { kind: 'text', text: 'Already submitted; waiting for review.', assistantMessage: { role: 'assistant', content: 'Already submitted; waiting for review.' } }
      return { kind: 'tools', toolCalls, assistantMessage: { role: 'assistant', content: null, tool_calls: toolCalls } }
    } }, tools: { definitions: [{ type: 'function', function: { name, description: '', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } } }], effects: { [name]: 'write' },
      execute: async () => { effectRecorded = true; throw new Error('Result delivery failed after durable effect') },
      reconcile: async () => effectRecorded ? { state: 'completed', result } : { state: 'not_executed' },
    } })
    expect(await loop.runBatch('session')).toMatchObject({ status: 'review' })
    expect(modelCalls).toBe(1)
    const saved = (await store.getNativeCodingSession('session'))!
    expect(saved.toolReceipts).toMatchObject([{ status: 'completed', result }])
    expect(saved.transcript.filter(message => message.role === 'tool')).toHaveLength(1)
  } finally { await store.close() }
})

it.each(['interrupted', 'saved_error', 'comparison'] as const)('recovers a %s submission failure without entering review from its error receipt', async mode => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'devflow-submission-interruption-')); directories.push(directory)
  const store = await createLocalStore({ dbPath: path.join(directory, 'local.sqlite') }), now = new Date().toISOString()
  try {
    await store.upsertProject({ id: 'project', name: 'test', path: directory, packageManager: 'npm', testCommand: '', createdAt: now, updatedAt: now })
    const session = createNativeCodingSession({ id: 'session', localProjectId: 'project', codingRunId: 'run', workflowRunId: 'workflow', nodeId: 'build', objective: 'Submit the approved change', providerId: 'fake', model: 'test', now })
    const reply = (id: string) => {
      const toolCalls: NativeToolCall[] = [{ id, type: 'function', function: { name: 'propose_changeset', arguments: '{}' } }]
      return { kind: 'tools' as const, toolCalls, assistantMessage: { role: 'assistant' as const, content: null, tool_calls: toolCalls } }
    }
    if (mode !== 'interrupted') {
      session.status = 'paused'
      session.transcript.push(reply('interrupted-submit').assistantMessage)
      if (mode === 'comparison') session.toolReceipts.push({ id: 'interrupted-submit', name: 'propose_changeset', input: {}, inputDigest: 'a'.repeat(64), objectiveVersion: 1, effect: 'write', status: 'started' })
      else session.toolReceipts.push({ id: 'interrupted-submit', name: 'propose_changeset', input: {}, inputDigest: 'a'.repeat(64), objectiveVersion: 1, effect: 'write', status: 'completed', result: { error: 'Private acceptance source is no longer current' } })
    }
    await store.saveNativeCodingSession(session, 0)
    const provider = vi.fn(async () => reply(mode === 'interrupted' ? 'interrupted-submit' : 'new-submit'))
    const execute = vi.fn(async () => {
      if (mode === 'interrupted' && execute.mock.calls.length === 1) {
        // The pause checkpoint is visible before its caller aborts the loop.
        await mutateNativeCodingSession(store, session.id, draft => { draft.status = 'paused'; draft.pauseReason = 'user' })
        throw new Error('Private acceptance source is no longer current')
      }
      return { revisionId: 'real-submission', digest: 'b'.repeat(64) }
    })
    const loop = new NativeCodingLoop({ store, provider: { ...createFakeAgentProvider(), supportsNativeTools: true, serializeNativeRequest: input => JSON.stringify(input), completeNativeConversation: provider },
      tools: { definitions: [{ type: 'function', function: { name: 'propose_changeset', description: '', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } } }],
        effects: { propose_changeset: 'write' }, execute, reconcile: async () => mode === 'comparison' ? { state: 'interrupted' } : { state: 'not_executed' } } })
    if (mode === 'interrupted') {
      const interrupted = await loop.runBatch(session.id)
      expect(interrupted.status).toBe('paused')
      expect(interrupted.toolReceipts[0], JSON.stringify(interrupted)).toMatchObject({ status: 'started' })
    }
    await loop.resume(session.id)
    const resumed = await loop.runBatch(session.id)
    expect(resumed.status, JSON.stringify(resumed)).toBe('review')
    expect(provider).toHaveBeenCalledTimes(1)
    expect(execute).toHaveBeenCalledTimes(mode === 'interrupted' ? 2 : 1)
    if (mode === 'comparison') {
      expect(resumed.toolReceipts[0]?.result).toMatchObject({error:expect.stringContaining('previous comparison was interrupted')})
      expect(resumed.toolReceipts[1]?.id).toBe('new-submit')
    }
    expect((await store.getNativeCodingSession(session.id))!.toolReceipts.at(-1)?.result).toMatchObject({ revisionId: 'real-submission' })
  } finally { await store.close() }
})

it('continues native tool feedback past the initial investigation and resumes a question in the same run after restart', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'devflow-coding-loop-')); directories.push(directory)
  const dbPath = path.join(directory, 'local.sqlite'), store = await createLocalStore({ dbPath })
  const now = new Date().toISOString()
  await store.upsertProject({ id: 'project', name: 'test', path: directory, packageManager: 'npm', testCommand: 'npm test', createdAt: now, updatedAt: now })
  await store.saveNativeCodingSession(createNativeCodingSession({ id: 'session', localProjectId: 'project', codingRunId: 'run', workflowRunId: 'workflow', nodeId: 'build', objective: 'Trace a dependency', providerId: 'fake', model: 'test', now }), 0)
  let turn = 0
  const call = (name: string, args: unknown) => {
    const toolCalls: NativeToolCall[] = [{ id: `call-${++turn}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
    return { kind: 'tools' as const, toolCalls, assistantMessage: { role: 'assistant' as const, content: null, tool_calls: toolCalls }, usage: { inputTokens: 10, outputTokens: 5 } }
  }
  const provider = { ...createFakeAgentProvider(), model: 'test', supportsNativeTools: true,
    serializeNativeRequest: (input: unknown) => JSON.stringify(input),
    completeNativeConversation: async (input: { messages: Array<{ role: string; content: string | null }> }) => {
      const results = input.messages.filter(message => message.role === 'tool')
      if (results.length < 4) return call('discover', { depth: results.length })
      if (results.length === 4) return call('request_user_input', { text: 'Which behavior is correct?', options: ['Preserve', 'Discard'] })
      expect(results.at(-1)?.content).toContain('Preserve')
      return call('report_blocked', { reason: 'Need an integration fixture' })
    } }
  const tools = { definitions: [{ type: 'function' as const, function: { name: 'discover', description: 'Find dependency', parameters: { type: 'object', properties: { depth: { type: 'integer', minimum: 0, maximum: 10 } }, required: ['depth'], additionalProperties: false } } }],
    execute: async (_name: string, args: Record<string, unknown>) => ({ nextPath: `level-${args.depth}/dependency.ts` }),
    effects: { discover: 'read' as const } }
  const first = new NativeCodingLoop({ store, provider, tools })
  const waiting = await first.runBatch('session')
  expect(waiting.status).toBe('waiting_input')
  expect(waiting.attempts).toHaveLength(5)
  await store.close()
  const reopened = await createLocalStore({ dbPath }), second = new NativeCodingLoop({ store: reopened, provider, tools })
  await second.replyInput('session', { id: 'answer-1', questionId: waiting.question!.id, objectiveVersion: 1, text: 'Preserve' })
  await second.replyInput('session', { id: 'answer-1', questionId: waiting.question!.id, objectiveVersion: 1, text: 'Preserve' })
  const paused = await second.runBatch('session')
  expect(paused).toMatchObject({ codingRunId: 'run', status: 'paused', pauseReason: 'Need an integration fixture' })
  expect(paused.transcript.filter(message => message.role === 'tool' && message.tool_call_id === waiting.question!.toolCallId)).toHaveLength(1)
  await reopened.close()
})
