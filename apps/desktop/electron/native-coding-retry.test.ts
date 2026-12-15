// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, expect, it } from 'vitest'
import { AgentProviderRequestError, createFakeAgentProvider, createOpenAiCompatibleAgentProvider, governAgentProvider, type AgentProvider, type ModelCallGovernance, type ModelCallQuote, type ModelCallSettlement, type NativeConversationRequest, type NativeToolCall, type NativeToolMessage } from '@ai-devflow/shared'
import { createLocalStore, type LocalStore } from './local-store'
import { archivedToolResult } from './archived-tool-result'
import { boundedContext } from './native-coding-context-fixture'
import { createNativeCodingSession, mutateNativeCodingSession } from './native-coding-session'
import { NativeCodingLoop, type CodingLoopTools } from './native-coding-loop'
import { codingHarnessFixture, codingToolReply } from './native-coding-test-fixture'

const directories: string[] = []
afterEach(async () => { await Promise.all(directories.splice(0).map(directory => rm(directory, { recursive: true, force: true }))) })

async function sessionStore(objective = 'Fix the value') {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'devflow-model-retry-')); directories.push(directory)
  const dbPath = path.join(directory, 'local.sqlite'), store = await createLocalStore({ dbPath }), now = new Date().toISOString()
  await store.upsertProject({ id: 'project', name: 'test', path: directory, packageManager: 'npm', testCommand: '', createdAt: now, updatedAt: now })
  await store.saveNativeCodingSession(createNativeCodingSession({ id: 'session', localProjectId: 'project', codingRunId: 'run', workflowRunId: 'workflow', nodeId: 'build', objective, providerId: 'deepseek', model: 'deepseek-flash', now }), 0)
  return { store, dbPath }
}

// The DeepSeek wire protocol is real; only the network is scripted.
type Reply = Response | Error | 'hang'
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
const httpError = (status: number, headers: Record<string, string> = {}) => json(status, { error: { message: 'PRIVATE_PROVIDER_DETAIL' } }, headers)
let replyId = 0
const blocked = () => json(200, { id: `response-${++replyId}`, choices: [{ index: 0, finish_reason: 'tool_calls', message: { role: 'assistant', content: null,
  tool_calls: [{ id: `call-${replyId}`, type: 'function', function: { name: 'report_blocked', arguments: JSON.stringify({ reason: 'scripted stop' }) } }] } }] })
const refused = () => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), { code: 'ECONNREFUSED' }) })
function scripted(replies: Reply[]) {
  const sent: number[] = []
  const fetcher = (async (_url: string | URL | Request, init?: RequestInit) => {
    const reply = replies.shift(); sent.push(Date.now())
    if (!reply) throw new Error('Unexpected model request')
    if (reply === 'hang') return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true }))
    if (reply instanceof Error) throw reply
    return reply
  }) as typeof fetch
  return { fetcher, sent }
}
function ledger() {
  const reservations: ModelCallQuote[] = [], settlements: ModelCallSettlement[] = []
  const governance: ModelCallGovernance = {
    reserve: async quote => { reservations.push(quote); return { accepted: true, decision: { status: 'allowed', blocksRun: false, currentSpendUsd: 0, projectedCostUsd: 0, reason: 'fixture' } } },
    settle: async settlement => { settlements.push(settlement) }, persist: async () => {}, pending: async () => [],
  }
  return { governance, reservations, settlements }
}
const noTools: CodingLoopTools = { definitions: [], effects: {}, execute: async () => { throw new Error('No tool expected') } }
function deepSeek(fetcher: typeof fetch, timeoutMs?: number) {
  const accounts = ledger()
  const raw = createOpenAiCompatibleAgentProvider({ id: 'deepseek', name: 'DeepSeek', model: 'deepseek-flash', apiKey: 'fixture-key', baseUrl: 'https://api.deepseek.com', fetcher, ...(timeoutMs ? { structuredRequestTimeoutMs: timeoutMs } : {}) })
  return { provider: governAgentProvider(raw, 'project', accounts.governance), ...accounts }
}
async function runWith(replies: Reply[], timeoutMs?: number) {
  const { store } = await sessionStore(), network = scripted(replies), model = deepSeek(network.fetcher, timeoutMs), waits: number[] = []
  const loop = new NativeCodingLoop({ store, provider: model.provider, tools: noTools, sleep: async milliseconds => { waits.push(milliseconds) } })
  try {
    await loop.runBatch('session')
    return { session: (await store.getNativeCodingSession('session'))!, waits, sent: network.sent.length, ...model }
  } finally { await store.close() }
}
const within = (value: number, nominal: number) => value >= nominal * 0.9 && value <= nominal * 1.1

it('honours Retry-After on a 429 and re-sends the same step under a new reservation', async () => {
  const result = await runWith([httpError(429, { 'retry-after': '7' }), blocked()])
  expect(result.session).toMatchObject({ status: 'paused', pauseReason: 'scripted stop', steps: 1 })
  // The wait runs to the saved notBefore, so time spent recording the failure is part of it.
  expect(result.waits).toHaveLength(1); expect(result.waits[0]).toBeGreaterThan(6000); expect(result.waits[0]).toBeLessThanOrEqual(7000)
  const [first, second] = result.session.attempts
  expect(first).toMatchObject({ status: 'completed', unbilledResponse: true, step: 1, retry: { reason: 'rate_limited', number: 1, limit: 5, delayMs: 7000, retryAfterMs: 7000 } })
  expect(second).toMatchObject({ status: 'completed', step: 1, retryOf: first!.id })
  expect(second!.operationKey).toBe(first!.operationKey)
  expect(result.reservations.map(quote => quote.id)).toEqual([first!.id, second!.id])
  expect(result.settlements.map(item => [item.id, item.state])).toEqual([[first!.id, 'not_sent'], [second!.id, 'completed']])
})

it('backs off a 429 without Retry-After five times, then pauses with its own reason', async () => {
  const result = await runWith(Array.from({ length: 6 }, () => httpError(429)))
  expect(result.session).toMatchObject({ status: 'paused', pauseReason: 'provider_unavailable', steps: 1 })
  expect(result.sent).toBe(6)
  expect(result.waits).toHaveLength(5)
  const delays = result.session.attempts.flatMap(attempt => attempt.retry ? [attempt.retry.delayMs] : [])
  delays.forEach((delay, index) => expect(within(delay, 1000 * 2 ** index), `delay ${index + 1}: ${delay}`).toBe(true))
  result.waits.forEach((wait, index) => expect(wait).toBeLessThanOrEqual(delays[index]!))
  expect(result.session.attempts.map(attempt => attempt.retry?.number ?? null)).toEqual([1, 2, 3, 4, 5, null])
  expect(result.session.attempts.slice(1).map(attempt => attempt.retryOf)).toEqual(result.session.attempts.slice(0, -1).map(attempt => attempt.id))
  expect(result.reservations.map(quote => quote.id)).toEqual(result.session.attempts.map(attempt => attempt.id))
  expect(new Set(result.session.attempts.map(attempt => attempt.step))).toEqual(new Set([1]))
})

it('leaves a Retry-After longer than one bounded wait to a human instead of re-sending early', async () => {
  const result = await runWith([httpError(429, { 'retry-after': '120' })])
  expect(result.session).toMatchObject({ status: 'paused', pauseReason: 'provider_unavailable' })
  expect(result.waits).toEqual([]); expect(result.sent).toBe(1)
})

it('treats a DeepSeek 503 as an unbilled overload and re-sends it', async () => {
  const result = await runWith([httpError(503), httpError(503), blocked()])
  expect(result.session).toMatchObject({ status: 'paused', pauseReason: 'scripted stop', steps: 1 })
  expect(result.session.attempts.map(attempt => attempt.retry?.reason ?? null)).toEqual(['overloaded', 'overloaded', null])
  expect(result.session.attempts.map(attempt => !!attempt.unbilledResponse)).toEqual([true, true, false])
  expect(result.settlements.map(item => item.state)).toEqual(['not_sent', 'not_sent', 'completed'])
  expect(result.reservations).toHaveLength(3)
})

it('re-sends other 5xx at most twice, each with its own reservation', async () => {
  const result = await runWith([httpError(500), httpError(500), httpError(500)])
  expect(result.session).toMatchObject({ status: 'paused', pauseReason: 'provider_unavailable', steps: 1 })
  expect(result.session.attempts.map(attempt => attempt.retry ? [attempt.retry.reason, attempt.retry.number, attempt.retry.limit] : null)).toEqual([['server_error', 1, 2], ['server_error', 2, 2], null])
  expect(within(result.session.attempts[0]!.retry!.delayMs, 1000) && within(result.session.attempts[1]!.retry!.delayMs, 2000)).toBe(true)
  expect(result.waits).toHaveLength(2)
  // Billing for these failures is unknown, so every reservation stays held as a failed call.
  expect(result.settlements.map(item => item.state)).toEqual(['failed', 'failed', 'failed'])
  expect(result.reservations.map(quote => quote.id)).toEqual(result.session.attempts.map(attempt => attempt.id))
})

it.each([
  [402, 'provider_insufficient_balance'],
  [401, 'provider_authentication_failed'],
] as const)('pauses an HTTP %i with its own reason and never re-sends it', async (status, reason) => {
  const result = await runWith([httpError(status)])
  expect(result.session).toMatchObject({ status: 'paused', pauseReason: reason })
  expect(result.session.attempts).toHaveLength(1); expect(result.session.attempts[0]!.retry).toBeUndefined()
  expect(result.sent).toBe(1); expect(result.waits).toEqual([])
})

it('re-sends a request whose connection was refused before anything was sent', async () => {
  const result = await runWith([refused(), blocked()])
  expect(result.session).toMatchObject({ status: 'paused', pauseReason: 'scripted stop', steps: 1 })
  expect(result.session.attempts.map(attempt => attempt.status)).toEqual(['not_sent', 'completed'])
  expect(result.session.attempts[0]!.retry).toMatchObject({ reason: 'connection_not_sent', number: 1, limit: 5 })
  expect(result.settlements.map(item => item.state)).toEqual(['not_sent', 'completed'])
})

it('keeps a timeout after sending in reconciliation and never re-sends it automatically', async () => {
  const result = await runWith(['hang', blocked()], 50)
  expect(result.session).toMatchObject({ status: 'reconciling', pauseReason: 'model_delivery_unknown' })
  expect(result.session.attempts.map(attempt => attempt.status)).toEqual(['unknown'])
  expect(result.session.attempts[0]!.retry).toBeUndefined()
  expect(result.sent).toBe(1); expect(result.waits).toEqual([])
})

it('resumes a backoff after a restart without sending the failed step twice', async () => {
  const { store, dbPath } = await sessionStore(), network = scripted([httpError(429, { 'retry-after': '30' }), blocked()]), model = deepSeek(network.fetcher)
  let slept = false
  // The first writer stops for good inside its backoff, as a killed process would.
  const crashed = new NativeCodingLoop({ store, provider: model.provider, tools: noTools, sleep: () => { slept = true; return new Promise<void>(() => {}) } })
  void crashed.runBatch('session').catch(() => undefined)
  await expect.poll(() => slept).toBe(true)
  const scheduled = (await store.getNativeCodingSession('session'))!
  expect(scheduled.status).toBe('running'); expect(scheduled.attempts.at(-1)!.retry).toMatchObject({ reason: 'rate_limited', delayMs: 30000 })
  await store.close()
  const reopened = await createLocalStore({ dbPath }), waits: number[] = []
  try {
    const restarted = new NativeCodingLoop({ store: reopened, provider: model.provider, tools: noTools, stopPreviousWorker: async () => true, sleep: async milliseconds => { waits.push(milliseconds) } })
    expect(await restarted.runBatch('session')).toMatchObject({ status: 'paused', pauseReason: 'scripted stop', steps: 1 })
    // Only the remainder of the saved wait is repeated, and the step is sent exactly once more.
    expect(waits).toHaveLength(1); expect(waits[0]).toBeGreaterThan(0); expect(waits[0]).toBeLessThanOrEqual(30000)
    expect(network.sent).toHaveLength(2)
    const saved = (await reopened.getNativeCodingSession('session'))!
    expect(saved.attempts.map(attempt => [attempt.status, attempt.retryOf ?? null])).toEqual([['completed', null], ['completed', saved.attempts[0]!.id]])
    expect(model.reservations.map(quote => quote.id)).toEqual(saved.attempts.map(attempt => attempt.id))
  } finally { await reopened.close() }
})

it('does not re-send a retry whose delivery became unknown when the process stopped', async () => {
  // The re-send hangs until the provider deadline; by then this writer's store is closed.
  const { store, dbPath } = await sessionStore(), network = scripted([httpError(503), 'hang']), model = deepSeek(network.fetcher, 3000)
  const crashed = new NativeCodingLoop({ store, provider: model.provider, tools: noTools, sleep: async () => {} })
  void crashed.runBatch('session').catch(() => undefined)
  // The loop sends only after the started attempt reached disk; stop once the re-send is in flight.
  await expect.poll(() => network.sent.length).toBe(2)
  await store.close()
  const reopened = await createLocalStore({ dbPath })
  try {
    expect((await reopened.getNativeCodingSession('session'))!.attempts.map(attempt => attempt.status)).toEqual(['completed', 'started'])
    const restarted = new NativeCodingLoop({ store: reopened, provider: model.provider, tools: noTools, stopPreviousWorker: async () => true, sleep: async () => {} })
    expect(await restarted.runBatch('session')).toMatchObject({ status: 'reconciling', pauseReason: 'model_delivery_unknown' })
    expect(network.sent).toHaveLength(2)
  } finally { await reopened.close() }
})

it('shows each automatic re-send in the harness snapshot without counting it as a step', async () => {
  let calls = 0
  const fixture = await codingHarnessFixture(async () => {
    if (++calls === 1) throw new AgentProviderRequestError({ code: 'http_429', httpStatus: 429, deliveryState: 'response_received', billingState: 'not_incurred', retryable: true, sanitizedCause: 'provider_rate_limited', responseMetadata: { httpStatus: 429, retryAfterMs: 20 } })
    return codingToolReply('freeze', 'propose_changeset', { summary: 'No change needed' })
  })
  try {
    await fixture.authorize(); await fixture.executor.settled('coding')
    const view = (await fixture.get()).snapshot
    expect(view.status, JSON.stringify(view)).toBe('review'); expect(view.steps).toBe(2); expect(calls).toBe(2) // One acceptance-author step plus one retried coding step.
    expect(view.modelRetries).toEqual({ total: 1, recent: [expect.objectContaining({ reason: 'rate_limited', number: 1, limit: 5, delayMs: 20, retryAfterMs: 20, pending: false })] })
  } finally { await fixture.executor.shutdown(); await fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }) }
})

// Model replies are scripted here; batch rejection and nudges are host decisions.
function scriptedModel(replies: Array<(request: NativeConversationRequest) => Awaited<ReturnType<NonNullable<AgentProvider['completeNativeConversation']>>>>) {
  const requests: Array<{ messages: NativeToolMessage[] }> = []
  const provider: AgentProvider = { ...createFakeAgentProvider(), supportsNativeTools: true, serializeNativeRequest: input => JSON.stringify(input), completeNativeConversation: async request => {
    requests.push({ messages: structuredClone(request.messages) })
    const reply = replies.shift()
    if (!reply) throw new Error('Unexpected model request')
    return reply(request)
  } }
  return { provider, requests }
}
const call = (id: string, name: string, args: unknown) => {
  const toolCalls: NativeToolCall[] = [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
  return { kind: 'tools' as const, toolCalls, assistantMessage: { role: 'assistant' as const, content: null, tool_calls: toolCalls }, usage: { inputTokens: 40, outputTokens: 4 } }
}
const discover: CodingLoopTools = { definitions: [{ type: 'function', function: { name: 'discover', description: '', parameters: { type: 'object', properties: {}, required: [], additionalProperties: false } } }], effects: { discover: 'read' }, execute: async () => ({ unchanged: true }) }
const notice = '[DevFlow 宿主状态通知，并非用户的新指令]'

it.each(['placeholder', ' PLACEHOLDER. ', 'TODO', '占位符', '   '])('corrects the non-substantive blocker %j and preserves received-call accounting', async reason => {
  const { store } = await sessionStore()
  const model = scriptedModel([
    () => call('invalid-blocker', 'report_blocked', { reason }),
    () => call('inspect', 'discover', {}),
    () => call('real-blocker', 'report_blocked', { reason: 'API key missing' }),
  ])
  try {
    const loop = new NativeCodingLoop({ store, provider: model.provider, tools: discover })
    const saved = await loop.runBatch('session')
    expect(saved).toMatchObject({ status: 'paused', pauseReason: 'API key missing', steps: 3 })
    expect(model.requests[1]!.messages.at(-1)!.content).toContain('concrete obstacle')
    expect(saved.attempts).toHaveLength(3)
    expect(saved.attempts.every(attempt => attempt.status === 'completed' && attempt.usage?.inputTokens === 40)).toBe(true)
    expect(saved.invalidToolBatches).toBeUndefined()
    expect(saved.transcript.find(message => message.role === 'tool' && message.tool_call_id === 'invalid-blocker')?.content).toContain('"executed":false')
  } finally { await store.close() }
})

it('pauses after two consecutive placeholder blockers instead of correcting them without a bound', async () => {
  const { store } = await sessionStore()
  const model = scriptedModel([
    () => call('placeholder-1', 'report_blocked', { reason: 'placeholder' }),
    () => call('placeholder-2', 'report_blocked', { reason: 'placeholder' }),
  ])
  try {
    const loop = new NativeCodingLoop({ store, provider: model.provider, tools: discover })
    expect(await loop.runBatch('session')).toMatchObject({ status: 'paused', pauseReason: 'invalid_tool_batch', steps: 2, invalidToolBatches: 2 })
    expect(model.requests).toHaveLength(2)
  } finally { await store.close() }
})

it('continues the normal executor after a placeholder blocker and still requires actual revision approval', async () => {
  let calls = 0
  const fixture = await codingHarnessFixture(async () => ++calls === 1
    ? codingToolReply('placeholder', 'report_blocked', { reason: 'placeholder' })
    : codingToolReply('submit', 'propose_changeset', { summary: 'Submit the real workspace' }))
  try {
    await fixture.authorize(); await fixture.executor.settled('coding')
    const view = (await fixture.get()).snapshot
    expect(view.status).toBe('review')
    expect(calls).toBe(2)
    const approved = await fixture.executor.harness!.command({ protocolVersion: 2, type: 'approve', codingRunId: 'coding', commandId: 'review',
      expectedVersion: view.version, objectiveVersion: view.objectiveVersion, revisionDigest: view.revision!.digest, confirmedCriteria: [] }, async () => {})
    expect(approved.snapshot.status).toBe('completed')
  } finally { await fixture.executor.shutdown(); await fixture.store.close(); await rm(fixture.root, { recursive: true, force: true }) }
})

it('explains an invalid tool batch once and continues when the next batch is valid', async () => {
  const { store } = await sessionStore()
  const model = scriptedModel([
    () => { throw new AgentProviderRequestError({ code: 'invalid_model_output', httpStatus: 200, deliveryState: 'response_received', billingState: 'confirmed', retryable: true, sanitizedCause: 'invalid_tool_batch', usage: { inputTokens: 50, outputTokens: 5 }, cause: new Error('Invalid native call identity') }) },
    () => call('stop', 'report_blocked', { reason: 'scripted stop' }),
  ])
  try {
    const loop = new NativeCodingLoop({ store, provider: model.provider, tools: discover })
    expect(await loop.runBatch('session')).toMatchObject({ status: 'paused', pauseReason: 'scripted stop', steps: 2 })
    const explanation = String(model.requests[1]!.messages.at(-1)!.content)
    expect(explanation.startsWith(notice)).toBe(true); expect(explanation).toContain('工具必须是已声明的工具')
    const saved = (await store.getNativeCodingSession('session'))!
    expect(saved.transcript.filter(message => message.role === 'user' && message.content.startsWith(notice))).toHaveLength(1)
    expect(saved.attempts[0]).toMatchObject({ status: 'completed', usage: { inputTokens: 50, outputTokens: 5 } })
    expect(saved.invalidToolBatches).toBeUndefined()
  } finally { await store.close() }
})

it('pauses when the batch after the explanation is invalid too', async () => {
  const { store } = await sessionStore()
  const model = scriptedModel([
    () => call('shell', 'bash', { command: 'ls' }),
    () => call('stop', 'report_blocked', {}),
  ])
  try {
    const loop = new NativeCodingLoop({ store, provider: model.provider, tools: discover })
    expect(await loop.runBatch('session')).toMatchObject({ status: 'paused', pauseReason: 'invalid_tool_batch' })
    expect(model.requests).toHaveLength(2)
    const saved = (await store.getNativeCodingSession('session'))!
    // The undeclared call never entered the history; the schema-invalid one is closed without running.
    expect(JSON.stringify(saved.transcript)).not.toContain('"bash"')
    expect(saved.transcript.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'stop' })
    expect(JSON.parse(String(saved.transcript.at(-1)!.content))).toMatchObject({ executed: false })
  } finally { await store.close() }
})

it.each([
  ['search_text', 'contextLines', 5, 10],
  ['read_command', 'waitMs', 30000, 120000],
] as const)('repairs the observed %s bound violation without running any call in the invalid batch', async (name, field, maximum, invalid) => {
  const { store } = await sessionStore(), executed: Array<{ name: string; args: Record<string, unknown> }> = []
  const tools: CodingLoopTools = { ...discover, definitions: [...discover.definitions, { type: 'function', function: { name, description: '', parameters: { type: 'object', properties: { [field]: { type: 'integer', minimum: 0, maximum } }, required: [field], additionalProperties: false } } }],
    effects: { ...discover.effects, [name]: 'read' }, execute: async (tool, args) => { executed.push({ name: tool, args }); return { passed: true } } }
  const model = scriptedModel([
    () => {
      const first = call('safe', 'discover', {}), second = call('invalid', name, { [field]: invalid })
      const toolCalls = [...first.toolCalls, ...second.toolCalls]
      return { ...first, toolCalls, assistantMessage: { ...first.assistantMessage, tool_calls: toolCalls } }
    },
    request => {
      expect(executed).toEqual([])
      const errors = request.messages.filter(message => message.role === 'tool').map(message => JSON.parse(String(message.content)))
      expect(errors).toHaveLength(2)
      errors.forEach(error => expect(error).toMatchObject({ executed: false, error: `Invalid tool batch: ${name} $.${field} must be <= ${maximum}` }))
      return call('corrected', name, { [field]: maximum })
    },
    () => call('stop', 'report_blocked', { reason: 'scripted stop' }),
  ])
  try {
    const loop = new NativeCodingLoop({ store, provider: model.provider, tools })
    expect(await loop.runBatch('session')).toMatchObject({ status: 'paused', pauseReason: 'scripted stop' })
    expect(executed).toEqual([{ name, args: { [field]: maximum } }])
    expect((await store.getNativeCodingSession('session'))!.invalidToolBatches).toBeUndefined()
  } finally { await store.close() }
})

it('nudges once after repeated identical steps and pauses only when the step repeats again', async () => {
  const { store } = await sessionStore()
  let sequence = 0
  const model = scriptedModel(Array.from({ length: 12 }, () => () => call(`read-${++sequence}`, 'discover', {})))
  try {
    const loop = new NativeCodingLoop({ store, provider: model.provider, tools: discover })
    expect(await loop.runBatch('session')).toMatchObject({ status: 'paused', pauseReason: 'no_progress' })
    // Each completed read is compared with its own result, independent of history length.
    expect(model.requests).toHaveLength(4)
    expect((await store.getNativeCodingSession('session'))!.toolReceipts).toHaveLength(4)
    const saved = (await store.getNativeCodingSession('session'))!
    const nudges = saved.transcript.flatMap((message, index) => message.role === 'user' && message.content.startsWith(notice) ? [index] : [])
    expect(nudges).toHaveLength(1)
    expect(saved.transcript[nudges[0]! - 1]).toMatchObject({ role: 'tool', tool_call_id: 'read-3' })
    expect(String(model.requests[3]!.messages.at(-1)!.content).startsWith(notice)).toBe(true)
    expect(saved.progressNudge).toMatchObject({ delivered: true })
  } finally { await store.close() }
})

it.each([2, 3])('detects a cycle of %i reads across a batch boundary and closes the final result', async period => {
  const { store } = await sessionStore()
  const names = ['one', 'two', 'three'].slice(0, period)
  const tools: CodingLoopTools = {
    definitions: names.map(name => ({ type:'function', function:{ ...discover.definitions[0]!.function, name } })),
    effects: Object.fromEntries(names.map(name => [name, 'read' as const])),
    execute: async name => ({ path:name, hash:'unchanged' }),
  }
  const model = scriptedModel(Array.from({ length: 12 }, (_, i) => () => call('read-' + i, names[i % period]!, {})))
  try {
    const session = (await store.getNativeCodingSession('session'))!
    session.limits.batchSteps = period * 3
    await store.saveNativeCodingSession({ ...session, version: session.version + 1 }, session.version)
    const loop = new NativeCodingLoop({ store, provider:model.provider, tools })
    await loop.runBatch('session')
    const saved = await new NativeCodingLoop({ store, provider:model.provider, tools }).runBatch('session')
    expect(saved).toMatchObject({ status:'paused', pauseReason:'no_progress' })
    expect(model.requests).toHaveLength(period * 3 + 1)
    expect(String(model.requests.at(-1)!.messages.at(-1)!.content).startsWith(notice)).toBe(true)
    expect(saved.transcript.at(-1)).toMatchObject({ role:'tool', tool_call_id:'read-' + (period * 3) })
  } finally { await store.close() }
})

it('treats a changing result after a warning as progress even with the same arguments', async () => {
  const { store } = await sessionStore()
  let count = 0
  const model = scriptedModel([
    ...Array.from({ length: 7 }, (_, i) => () => call('read-' + i, 'discover', {})),
    () => call('stop', 'report_blocked', { reason:'No remaining sources to consult' }),
  ])
  try {
    const loop = new NativeCodingLoop({ store, provider:model.provider, tools:{
      ...discover, execute: async () => ({ revision:Math.max(3, ++count) }),
    } })
    const saved = await loop.runBatch('session')
    expect(count).toBe(7)
    expect(saved.progressNudge).toBeUndefined()
    expect(saved.pauseReason).not.toBe('no_progress')
    expect(saved.transcript.filter(m => m.role === 'user' && m.content.startsWith(notice))).toHaveLength(1)
  } finally { await store.close() }
})

it('applies evaluateToolTimeoutDecision on tool timeouts: retries read_only once, never retries non_idempotent_write', async () => {
  const { store } = await sessionStore()
  const calls = { read_file: 0, write_file: 0 }
  const makeTimeout = (msg: string) => Object.assign(new Error(msg), { name: 'TimeoutError' })
  const tools: CodingLoopTools = {
    definitions: [
      { type: 'function', function: { name: 'read_file', description: '', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } } },
      { type: 'function', function: { name: 'write_file', description: '', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false } } },
    ],
    effects: { read_file: 'read', write_file: 'write' },
    execute: async name => {
      if (name === 'read_file') {
        calls.read_file++
        if (calls.read_file === 1) throw makeTimeout('read timed out')
        return { content: 'recovered-after-retry' }
      }
      if (name === 'write_file') {
        calls.write_file++
        throw makeTimeout('write timed out')
      }
      throw new Error(`Unexpected tool ${name}`)
    },
    reconcile: async () => ({ state: 'unknown' }),
  }
  const model = scriptedModel([
    () => call('read-1', 'read_file', { path: 'a.ts' }),
    request => {
      const readOutput = JSON.parse(String(request.messages.find(m => m.role === 'tool' && m.tool_call_id === 'read-1')!.content))
      expect(readOutput).toMatchObject({ content: 'recovered-after-retry' })
      return call('write-1', 'write_file', { path: 'a.ts' })
    },
  ])
  try {
    const loop = new NativeCodingLoop({ store, provider: model.provider, tools })
    const result = await loop.runBatch('session')
    expect(calls).toEqual({ read_file: 2, write_file: 1 })
    expect(result).toMatchObject({ status: 'reconciling', pauseReason: 'tool_effect_unknown' })
  } finally { await store.close() }

  // Also verify read_only stops after 1 auto-retry and non_idempotent_write records probe_or_confirm when reconciled not_executed.
  const second = await sessionStore()
  const secondCalls = { read_file: 0, write_file: 0 }
  const secondTools: CodingLoopTools = {
    ...tools,
    execute: async name => {
      if (name === 'read_file') { secondCalls.read_file++; throw makeTimeout('read still timed out') }
      if (name === 'write_file') { secondCalls.write_file++; throw Object.assign(new Error('write delivery unknown'), { deliveryState: 'unknown_delivery' }) }
      throw new Error(`Unexpected tool ${name}`)
    },
    reconcile: async () => ({ state: 'not_executed' }),
  }
  const secondModel = scriptedModel([
    () => call('read-fail', 'read_file', { path: 'b.ts' }),
    request => {
      const readErr = JSON.parse(String(request.messages.find(m => m.role === 'tool' && m.tool_call_id === 'read-fail')!.content))
      expect(readErr).toMatchObject({
        error: 'read still timed out',
        timeoutDecision: { retry: false, action: 'probe_or_confirm', sideEffectClass: 'read_only', reason: 'auto_retry_limit_reached' },
      })
      return call('write-fail', 'write_file', { path: 'b.ts' })
    },
    request => {
      const writeErr = JSON.parse(String(request.messages.find(m => m.role === 'tool' && m.tool_call_id === 'write-fail')!.content))
      expect(writeErr).toMatchObject({
        error: 'write delivery unknown',
        timeoutDecision: { retry: false, action: 'probe_or_confirm', sideEffectClass: 'non_idempotent_write', reason: 'non_idempotent_timeout_requires_verification' },
      })
      return call('stop', 'report_blocked', { reason: 'timeout policy verified' })
    },
  ])
  try {
    const loop = new NativeCodingLoop({ store: second.store, provider: secondModel.provider, tools: secondTools })
    const result = await loop.runBatch('session')
    expect(secondCalls).toEqual({ read_file: 2, write_file: 1 })
    expect(result).toMatchObject({ status: 'paused', pauseReason: 'timeout policy verified' })
  } finally { await second.store.close() }

  // Verify writer-owner guard stops sequential retry and parallel read group marks executed: true on post-timeout steering.
  const third = await sessionStore()
  let globCalls = 0
  const thirdTools: CodingLoopTools = {
    definitions: [
      { type: 'function', function: { name: 'glob_files', description: '', parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'], additionalProperties: false } } },
    ],
    effects: { glob_files: 'read' },
    execute: async () => {
      globCalls++
      const current = (await third.store.getNativeCodingSession('session'))!
      await third.store.saveNativeCodingSession({ ...current, version: current.version + 1, writer: { ...current.writer!, owner: 'other-worker' } }, current.version)
      throw makeTimeout('glob timed out after owner change')
    },
  }
  const thirdModel = scriptedModel([() => call('glob-1', 'glob_files', { pattern: '*.ts' })])
  try {
    const loop = new NativeCodingLoop({ store: third.store, provider: thirdModel.provider, tools: thirdTools })
    const result = await loop.runBatch('session')
    expect(globCalls).toBe(1)
    expect(result.writer?.owner).toBe('other-worker')
  } finally { await third.store.close() }

  const fourth = await sessionStore()
  let parallelAuthorize = 0, parallelRuns = 0
  const fourthTools: CodingLoopTools = {
    definitions: [
      { type: 'function', function: { name: 'glob_files', description: '', parameters: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'], additionalProperties: false } } },
      { type: 'function', function: { name: 'list_directory', description: '', parameters: { type: 'object', properties: { path: { type: 'string' } }, required: [], additionalProperties: false } } },
    ],
    effects: { glob_files: 'read', list_directory: 'read' },
    parallel: ['glob_files', 'list_directory'],
    execute: async () => { throw new Error('Expected parallel group') },
    authorize: async (name) => {
      parallelAuthorize++
      return async () => {
        parallelRuns++
        if (name === 'glob_files') {
          await fourthLoop.steer('session', { id: 'steer-1', text: 'change direction' })
          throw makeTimeout('parallel read timed out')
        }
        return { entries: [] }
      }
    },
  }
  const fourthModel = scriptedModel([
    () => {
      const a = call('p-1', 'glob_files', { pattern: '*.ts' }), b = call('p-2', 'list_directory', {})
      const toolCalls = [...a.toolCalls, ...b.toolCalls]
      return { ...a, toolCalls, assistantMessage: { ...a.assistantMessage, tool_calls: toolCalls } }
    },
    () => call('stop', 'report_blocked', { reason: 'steered after timeout' }),
  ])
  const fourthLoop = new NativeCodingLoop({ store: fourth.store, provider: fourthModel.provider, tools: fourthTools })
  try {
    const result = await fourthLoop.runBatch('session')
    expect(parallelAuthorize).toBe(2)
    expect(parallelRuns).toBe(2)
    expect(result).toMatchObject({ status: 'paused', pauseReason: 'steered after timeout' })
    const globReceipt = result.toolReceipts.find(item => item.id === 'p-1')
    expect(globReceipt?.result).toEqual({ supersededByHumanSteering: true, executed: true })
  } finally { await fourth.store.close() }
})

const stoppedTool = (finishReason: string) => json(200, {
  choices: [{ finish_reason: finishReason, message: { role: 'assistant', content: null, tool_calls: [
    { type: 'function', id: 'uncommitted', function: { name: 'report_blocked', arguments: '{"reason":"NEVER_EXECUTE"}' } },
  ] } }], usage: { prompt_tokens: 100, completion_tokens: 768, total_tokens: 868 },
})

it('charges an output stop, discards every partial call, and allows one fresh, budgeted smaller step', async () => {
  const { session, sent, reservations } = await runWith([stoppedTool('length'), blocked()])
  expect(session).toMatchObject({ status: 'paused', pauseReason: 'scripted stop', steps: 2 })
  expect(sent).toBe(2)
  expect(reservations).toHaveLength(2)
  expect(new Set(session.attempts.map(a => a.operationKey)).size).toBe(2)
  expect(session.attempts[0]).toMatchObject({ status: 'completed', usage: { outputTokens: 768 } })
  expect(session.attempts[1]?.retryOf).toBeUndefined()
  expect(JSON.stringify(session.transcript)).toContain('输出上限')
  expect(JSON.stringify(session)).not.toMatch(/NEVER_EXECUTE|uncommitted/)
})

const meteredGrant = {
  taskId: 'root',
  rootId: 'root',
  maxTokens: 300000,
  rootMaxTokens: 300000,
  maxCostUsd: 1,
  rootMaxCostUsd: 1,
}
const meteredStop = (n: number) =>
  json(200, {
    choices: [
      {
        finish_reason: 'length',
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [
            {
              id: 'truncated',
              type: 'function',
              function: { name: 'write_file', arguments: '{"path":"never-run"}' },
            },
          ],
        },
      },
    ],
    usage: {
      prompt_tokens: 100,
      prompt_cache_hit_tokens: 0,
      prompt_cache_miss_tokens: 100,
      completion_tokens: n,
      total_tokens: 100 + n,
    },
  })

it('reserves a larger second turn only for a metered tool cutoff and still stops after two replies', async () => {
  const { store } = await sessionStore()
  const network = scripted([meteredStop(8192), meteredStop(16384), blocked()])
  const { provider, reservations } = deepSeek(network.fetcher)
  const resolve = provider.resolveRequestPolicy!
  provider.resolveRequestPolicy = (input) =>
    resolve({ ...input, maxOutputTokens: Math.min(16384, input.maxOutputTokens ?? 8192) })
  const tools: CodingLoopTools = {
    ...noTools,
    effects: { write_file: 'write' },
    definitions: [
      {
        type: 'function',
        function: { name: 'write_file', description: '', parameters: { type: 'object', properties: {} } },
      },
    ],
  }
  try {
    await mutateNativeCodingSession(store, 'session', (draft) => {
      draft.taskBudget = meteredGrant
    })
    const result = await new NativeCodingLoop({ store, provider, tools }).runBatch('session')
    expect(reservations.map((r) => r.maxOutputTokens)).toEqual([8192, 16384])
    expect(result.attempts.map((r) => r.capacity?.outputTokens)).toEqual([8192, 16384])
    expect(result.attempts.every((r) => r.status === 'completed' && !r.retryOf)).toBe(true)
    expect(result).toMatchObject({
      status: 'paused',
      pauseReason: 'output_length',
      steps: 2,
      taskBudget: meteredGrant,
    })
    expect(network.sent).toHaveLength(2)
    expect(result.toolReceipts).toHaveLength(0)
    expect(JSON.stringify(result.transcript)).not.toContain('never-run')
  } finally {
    await store.close()
  }
})

it.each(['direct', 'deferred'])(
  'retrieves just the old listing after a metered stop with a %s reader',
  async (menu) => {
    const { store } = await sessionStore()
    const lookup = json(200, {
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              {
                type: 'function',
                id: 'restore',
                function: { name: 'read_history', arguments: '{"toolCallId":"old"}' },
              },
            ],
          },
        },
      ],
      usage: {
        prompt_tokens: 500,
        prompt_cache_hit_tokens: 0,
        prompt_cache_miss_tokens: 500,
        completion_tokens: 50,
        total_tokens: 550,
      },
    })
    const network = scripted([meteredStop(8192), lookup, blocked()])
    const { provider, reservations } = deepSeek(network.fetcher)
    const resolve = provider.resolveRequestPolicy!
    provider.resolveRequestPolicy = (input) => ({
      ...resolve({ ...input, maxOutputTokens: input.maxOutputTokens ?? 8192 }),
      // One uncompressed call will fit after the stop, but two will not.
      dispatchRemaining: {
        calls: 5 - network.sent.length,
        bytes: network.sent.length ? 55_000 : 200_000,
        previousBytes: 0,
      },
    })
    const tools: CodingLoopTools = {
      definitions: ['write_file', ...(menu === 'deferred' ? ['load_tools'] : []), 'read_history'].map((name) => ({
        type: 'function',
        function: {
          name,
          description: '',
          parameters: {
            type: 'object',
            properties: { toolCallId: { type: 'string', maxLength: 160 } },
            required: [],
            additionalProperties: false,
          },
        },
      })),
      effects: { write_file: 'write', read_history: 'read', load_tools: 'read' },
      async execute(name, args, ctx) {
        if (name !== 'read_history') throw new Error('Unexpected tool')
        return archivedToolResult(ctx.session.transcript, args.toolCallId, 0, 80)
      },
    }
    try {
      await mutateNativeCodingSession(store, 'session', (draft) => {
        draft.taskBudget = meteredGrant
        for (const id of ['old', 'source', 'recent']) {
          const name = id === 'source' ? 'read_file' : 'glob_files'
          const result =
            id === 'source'
              ? { path: 'source.ts', content: 'x'.repeat(3600) }
              : { files: [id === 'old' ? 'source.ts' + 'x'.repeat(32_000) : 'other.ts'] }
          draft.transcript.push(
            {
              role: 'assistant',
              content: null,
              tool_calls: [{ type: 'function', id, function: { name, arguments: '{}' } }],
            },
            { role: 'tool', tool_call_id: id, content: JSON.stringify(result) },
          )
          draft.toolReceipts.push({
            id,
            name,
            objectiveVersion: 1,
            input: {},
            inputDigest: 'a'.repeat(64),
            effect: 'read',
            status: 'completed',
            result,
          })
        }
      })
      const result = await new NativeCodingLoop({ store, provider, tools }).runBatch('session')
      expect(reservations.slice(0, 2).map((r) => r.maxOutputTokens)).toEqual([8192, 16384])
      expect(result.compactions[0]?.attemptId).toBe(result.attempts[1]?.id)
      expect(result.compactions[0]?.projection?.receipt).toMatchObject({
        reason: 'coding_output_limit',
        compactedToolResults: 1,
      })
      expect(result.toolReceipts.at(-1)).toMatchObject({
        id: 'restore',
        status: 'completed',
        result: { toolCallId: 'old', content: expect.stringContaining('source.ts') },
      })
      expect(result).toMatchObject({ status: 'paused', pauseReason: 'scripted stop', steps: 3 })
    } finally {
      await store.close()
    }
  },
)

it('does not loop on repeated output stops or attempt to work around a provider filter', async () => {
  const { session, sent } = await runWith([stoppedTool('length'), stoppedTool('length'), blocked()])
  expect(session).toMatchObject({ status: 'paused', pauseReason: 'output_length', steps: 2 })
  expect(JSON.stringify(session.transcript)).toContain('未执行任何残缺调用')
  expect(sent).toBe(2)
  expect(session.toolReceipts).toHaveLength(0)
  const filtered = await runWith([stoppedTool('content_filter'), blocked()])
  expect(filtered.sent).toBe(1)
  expect(filtered.session.pauseReason).toBe('invalid_model_response')
})

it.each([
  ['recoverable', 4, 'scripted stop', 2],
  ['still over threshold', 22, 'invalid_model_response', 1],
  ['no smaller window', 24, 'invalid_model_response', 1],
  ['no history reader', 4, 'invalid_model_response', 1],
  ['unknown delivery', 4, 'model_delivery_unknown', 1],
  ['other finish', 4, 'invalid_model_response', 1],
  ['last step', 4, 'task_limit', 1],
] as const)('retains summary cost and respects the replay boundary: %s', async (scenario, keep, reason, calls) => {
  const { store } = await sessionStore()
  const replies: Reply[] = [scenario === 'unknown delivery' ? 'hang' : stoppedTool(scenario === 'other finish' ? 'stop' : 'length'), blocked()]
  const network = scripted(replies)
  const { provider, reservations } = deepSeek(network.fetcher, scenario === 'unknown delivery' ? 50 : undefined)
  const policy = provider.resolveRequestPolicy!
  provider.resolveRequestPolicy = input => ({ ...policy(input), maxInputBytes: 60000, contextTokens: 8000 + policy({}).maxOutputTokens + 7600 })
  const tools: CodingLoopTools = scenario === 'no history reader' ? noTools : {
    ...noTools, definitions: [{ type: 'function', function: { name: 'read_history', description: '', parameters: { type: 'object', properties: {} } } }],
    effects: { read_history: 'read' },
  }
  try {
    const source = boundedContext(12, 60000, 4000).session.transcript.slice(1)
    const original = await mutateNativeCodingSession(store, 'session', draft => {
      draft.transcript.push(...source)
      if (scenario === 'last step') draft.limits.maxSteps = 1
    })
    const loop = new NativeCodingLoop({ store, provider, tools, collapse: { enabled: false }, ttl: { keepRecentToolResults: keep } })
    const updated = await loop.runBatch('session')
    expect(updated.pauseReason).toBe(reason)
    expect(network.sent).toHaveLength(calls)
    expect(reservations).toHaveLength(calls)
    expect(updated.transcript.slice(0, original.transcript.length)).toEqual(original.transcript)
    const recovered = scenario === 'recoverable' || scenario === 'last step'
    expect(updated.compactions).toHaveLength(recovered ? 1 : 0)
    if (recovered) expect(updated.compactions[0]?.projection?.receipt).toMatchObject({
      // Four protected results span two complete parallel batches. Small OK results stay inline.
      reason: 'summary_output_limit', compactedToolResults: 10,
    })
    expect(updated.toolReceipts).toHaveLength(0)
    if (scenario !== 'unknown delivery') expect(updated.attempts[0]?.usage?.outputTokens).toBe(768)
    expect(JSON.stringify(updated.transcript)).not.toContain('NEVER_EXECUTE')
  } finally { await store.close() }
})

it('closes a locally refused dispatch as not sent without scheduling retries or reconciling payment', async () => {
  const result = await runWith([new AgentProviderRequestError({
    code: 'unknown_provider_failure', deliveryState: 'not_sent', billingState: 'not_incurred',
    sanitizedCause: 'trial_dispatch_denied', retryable: false,
  })])
  expect(result.session).toMatchObject({ status: 'paused', pauseReason: 'provider_not_sent', steps: 1 })
  expect(result.session.attempts.map(attempt => attempt.status)).toEqual(['not_sent'])
  expect(result.settlements.map(item => item.state)).toEqual(['not_sent'])
  expect(result.waits).toHaveLength(0)
})

it.each(['token_window', 'payload_bytes', 'task_bytes', 'task_calls'] as const)('pauses before a request or reservation when admission fails with %s', async reason => {
  const { store } = await sessionStore('Required instruction. '.repeat(200))
  const network = scripted([blocked()])
  const { provider, reservations } = deepSeek(network.fetcher)
  const raw = provider.resolveRequestPolicy!
  provider.resolveRequestPolicy = input => ({
    ...raw(input),
    ...(reason === 'token_window' ? { contextTokens: 8001 } : {}),
    ...(reason === 'payload_bytes' ? { maxInputBytes: 20 } : {}),
    ...(reason.startsWith('task') ? { dispatchRemaining: { calls: reason === 'task_calls' ? 0 : 5, bytes: 30, previousBytes: 0 } } : {}),
  })
  try {
    const loop = new NativeCodingLoop({ store, provider, tools: noTools })
    const result = await loop.runBatch('session')
    expect(network.sent).toHaveLength(0)
    expect(reservations).toHaveLength(0)
    expect(result).toMatchObject({ status: 'paused', pauseReason: reason, steps: 0, attempts: [], capacityBlock: { blockedBy: reason } })
    expect((await store.getNativeCodingSession('session'))!.capacityBlock).toEqual(result.capacityBlock)
  } finally { await store.close() }
})

it('records the actual wire estimate per attempt without synthesizing usage or mutating previous evidence', async () => {
  const { session, sent } = await runWith([httpError(500), blocked()])
  expect(sent).toBe(2)
  expect(session.attempts.every(a => a.capacity?.measurement === 'deepseek-v4.1-bpe-estimate')).toBe(true)
  expect(session.attempts[1]!.capacity?.blockedBy).toBeNull()
  expect(session.attempts[1]!.usage?.inputTokens ?? null).toBeNull()
  expect(JSON.stringify(session.attempts[1]?.capacity)).not.toContain('Fix the value')
})

it('reserves headroom for a second delivery step without changing the root grant or the accounting quote', async () => {
  const { store } = await sessionStore()
  const network = scripted([blocked()])
  const { provider, reservations } = deepSeek(network.fetcher)
  const grant = { taskId: 'root', rootId: 'root', maxTokens: 90000, rootMaxTokens: 90000, maxCostUsd: 2, rootMaxCostUsd: 2 }
  try {
    await mutateNativeCodingSession(store, 'session', draft => { draft.taskBudget = grant })
    const result = await new NativeCodingLoop({ store, provider, tools: noTools }).runBatch('session')
    expect(result.pauseReason).toBe('scripted stop')
    const quote = reservations[0]!
    expect(quote.boundBasis).toBe('deepseek-request-bytes-v1')
    expect(quote.inputTokens + quote.maxOutputTokens!).toBeLessThanOrEqual(grant.maxTokens / 2)
    expect(quote.maxOutputTokens).toBeGreaterThanOrEqual(2048)
    expect(result.attempts[0]!.capacity?.outputTokens).toBe(quote.maxOutputTokens)
    expect(result.taskBudget).toEqual(grant)
    expect(quote.task).toEqual(grant)
  } finally { await store.close() }
})


it('stops before another retry when the shared call allowance has run out, even with steps left', async () => {
  const { store } = await sessionStore()
  const network = scripted([httpError(429), blocked()])
  const model = deepSeek(network.fetcher)
  const waits: number[] = []
  const loop = new NativeCodingLoop({
    store,
    provider: model.provider,
    tools: noTools,
    requestLimit: () => ({ maximum: 1, used: model.reservations.length }),
    sleep: async (ms) => { waits.push(ms) },
  })
  try {
    expect(await loop.runBatch('session')).toMatchObject({ status: 'paused', pauseReason: 'model_call_limit', steps: 1 })
    expect(waits).toEqual([])
    expect(network.sent).toHaveLength(1)
    expect(model.reservations).toHaveLength(1)
    expect((await store.getNativeCodingSession('session'))!.attempts).toHaveLength(1)
  } finally {
    await store.close()
  }
})

it('checkpoints an opted-in dispatch only after durable admission and before transport', async () => {
  const { store } = await sessionStore()
  const timeline: string[] = []
  const inspect = async (event: string) => {
    const attempt = (await store.getNativeCodingSession('session'))!.attempts.at(-1)!
    timeline.push(event + '/' + attempt.status + '/' + (attempt.pendingAdmission ? 'waiting' : 'admitted'))
  }
  const model = deepSeek(async () => {
    await inspect('fetch')
    await expect(
      mutateNativeCodingSession(store, 'session', (draft) => {
        draft.attempts.at(-1)!.pendingAdmission = true
      }),
    ).rejects.toThrow(/admission cannot be reverted/i)
    return blocked()
  })
  const reserve = model.governance.reserve
  model.governance.reserve = async (quote) => {
    await inspect('reserve')
    return reserve(quote)
  }
  model.governance.persist = async (_result, metadata) => {
    if (!metadata?.final) await inspect('persist')
  }
  const provider = { ...model.provider, checkpointNativeAdmission: true as const }
  try {
    const loop = new NativeCodingLoop({ store, provider, tools: noTools })
    await loop.runBatch('session')
    expect(timeline.slice(0, 3)).toEqual([
      'reserve/started/waiting',
      'persist/started/waiting',
      'fetch/started/admitted',
    ])
    const result = (await store.getNativeCodingSession('session'))!
    expect(result.attempts[0]).toMatchObject({ status: 'completed' })
    expect(result.attempts[0]).not.toHaveProperty('pendingAdmission')
    await expect(
      mutateNativeCodingSession(store, 'session', (draft) => {
        draft.attempts[0]!.pendingAdmission = true
      }),
    ).rejects.toThrow(/admission/i)
  } finally {
    await store.close()
  }
})

it('blocks transport when saving the admission checkpoint fails', async () => {
  const network = scripted([blocked()])
  const model = deepSeek(network.fetcher)
  const input: NativeConversationRequest = {
    messages: [{ role: 'user', content: 'fixture' }],
    tools: [],
    systemPrompt: 'test',
  }
  await expect(
    model.provider.completeNativeConversation!(input, async () => {
      throw new Error('write failed')
    }),
  ).rejects.toMatchObject({ deliveryState: 'not_sent', billingState: 'not_incurred', retryable: false })
  expect(network.sent).toHaveLength(0)
  expect(model.reservations).toHaveLength(1)
  expect(model.settlements).toEqual([
    expect.objectContaining({ id: model.reservations[0]!.id, state: 'not_sent' }),
  ])
})
