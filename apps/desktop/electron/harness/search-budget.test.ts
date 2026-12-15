// @vitest-environment node
import { expect, it } from 'vitest'
import {
  createFakeAgentProvider,
  resolveRequestPolicy,
  requestInputTokenBound,
  type AgentProvider,
  type NativeConversationRequest,
} from '@ai-devflow/shared'
import { createNativeCodingSession } from '../native-coding-session'
import { withRuntimeState } from '../native-coding-context'
import { planDelivery } from './delivery-budget'
import { savedSearchPage } from './test-fixtures/search-page'
import { fitTaskBudget } from './task-budget'

function editedSearchTurn() {
  const now = '2026-12-15T12:00:00.000Z',
    model = 'deepseek-flash'
  const provider: AgentProvider = {
    ...createFakeAgentProvider(),
    model,
    id: 'deepseek',
    serializeNativeRequest: (r) => JSON.stringify(r),
    resolveRequestPolicy: (r) => resolveRequestPolicy({ ...r, model, baseUrl: 'https://api.deepseek.com' }),
  }
  const session = createNativeCodingSession({
    id: 'agent',
    localProjectId: 'project',
    codingRunId: 'c',
    workflowRunId: 'w',
    nodeId: 'n',
    objective: 'Fix the price',
    providerId: 'deepseek',
    model,
    now,
  })
  session.taskBudget = {
    taskId: 'root',
    rootId: 'root',
    maxTokens: 200000,
    rootMaxTokens: 200000,
    maxCostUsd: 1,
    rootMaxCostUsd: 1,
  }
  const plan = planDelivery(session, [session], { now, verified: true, steps: 1, milliseconds: 180000 })
  const request: NativeConversationRequest = {
    messages: [],
    systemPrompt: 'code',
    maxOutputTokens: 2048,
    tools: ['write_file', 'read_history'].map((name) => ({
      type: 'function',
      function: { name, description: '', parameters: { type: 'object', properties: {} } },
    })),
  }
  const tryFit = (cold = false) =>
    fitTaskBudget(session, provider, request, plan, {
      serialized: JSON.stringify(request),
      registered: request.tools,
      originalOutput: 8192,
      cold,
    })
  function batch(...turns: [string, Record<string, unknown>][]) {
    const calls = turns.map(([name], i) => ({
      id: 's' + (session.toolReceipts.length + i),
      type: 'function' as const,
      function: { name, arguments: JSON.stringify(name === 'search_text' ? { query: 'total' } : {}) },
    }))
    session.transcript.push({ role: 'assistant', content: null, tool_calls: calls })
    for (const [i, [name, result]] of turns.entries()) {
      const call = calls[i]!
      session.transcript.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) })
      session.toolReceipts.push({
        id: call.id,
        name,
        input: JSON.parse(call.function.arguments),
        inputDigest: 'b'.repeat(64),
        objectiveVersion: 1,
        effect: ['write_file', 'rename_file', 'propose_changeset'].includes(name)
          ? 'write'
          : name === 'run_test_plan'
            ? 'command'
            : 'read',
        status: 'completed',
        result,
      })
    }
  }
  const page = savedSearchPage('total', 'price.ts', 'c'.repeat(64))
  batch(['search_text', structuredClone(page)])
  batch(['read_file', { path: 'price.ts', content: 'export const total=20' }])
  batch(['search_text', structuredClone(page)], ['search_text', structuredClone(page)])
  batch(['write_file', { changedPaths: ['price.ts'], revision: 'd'.repeat(64) }])
  batch(['run_test_plan', { status: 'passed', exitCode: 0 }])
  const refresh = () => {
    request.messages = withRuntimeState(session.transcript, JSON.stringify({ counters: { remaining: 1 } }))
    plan.remainingTokens = requestInputTokenBound(JSON.stringify(request)) - 4000
  }
  refresh()
  return { session, request, plan, tryFit, refresh, batch, provider, page }
}

it('can afford another turn by indexing an earlier search after an edit while preserving the newest search batch', () => {
  const { session, request, tryFit } = editedSearchTurn()
  const original = structuredClone(session.transcript)
  const fit = tryFit()
  expect(fit?.local.receipt.compactedToolResults).toBe(1)
  expect(fit?.request.messages[2]).toMatchObject({
    role: 'tool',
    tool_call_id: 's0',
    content: expect.stringContaining('"historyTool":"search_text"'),
  })
  expect(fit?.request.messages.slice(3)).toEqual(request.messages.slice(3))
  expect(session.transcript).toEqual(original)
})

it.each([
  ['explicit continuation', { offset: 12 }],
  ['partial page', { nextOffset: 8 }],
  ['missing page metadata', { returned: null }],
  ['wrong hit count', { totalMatches: 2 }],
  ['empty', { matches: [] }],
  ['current revision', { revision: 'd'.repeat(64) }],
  ['unknown revision', { revision: 'other' }],
  ['denied', { denied: true }],
  ['failed', { error: 'bad query' }],
  ['not executed', { executed: false }],
] as const)('keeps a search result with %s', (_name, changes) => {
  const { session, tryFit, refresh } = editedSearchTurn()
  const r = session.toolReceipts[0]!
  r.result = { ...(r.result as object), ...changes }
  session.transcript[2] = { role: 'tool', tool_call_id: r.id, content: JSON.stringify(r.result) }
  refresh()
  expect(tryFit()).toBeUndefined()
})

it('does not infer search completion from mismatched calls or receipts', () => {
  const { session, tryFit, refresh } = editedSearchTurn()
  const first = session.toolReceipts[0]!
  first.input = { query: 'different' }
  expect(tryFit()).toBeUndefined()
  first.input = { query: 'total' }
  first.objectiveVersion = 0
  expect(tryFit()).toBeUndefined()
  first.objectiveVersion = 1
  first.status = 'started'
  expect(tryFit()).toBeUndefined()
  first.status = 'completed'
  session.transcript[2] = { role: 'tool', tool_call_id: first.id, content: 'not the stored result' }
  refresh()
  expect(tryFit()).toBeUndefined()
})

it('needs a completed edit with an observed change and a usable reader', () => {
  const { session, request, tryFit } = editedSearchTurn()
  const edit = session.toolReceipts[4]!
  edit.status = 'unknown'
  expect(tryFit()).toBeUndefined()
  edit.status = 'completed'
  const result = edit.result
  edit.result = { revision: 'd'.repeat(64), changedPaths: [] }
  expect(tryFit()).toBeUndefined()
  edit.result = result
  request.tools.pop()
  expect(tryFit()).toBeUndefined()
})

it('does not replace the last successful search when a later lookup fails', () => {
  const { session, refresh, tryFit } = editedSearchTurn()
  session.toolReceipts[2]!.error = 'bad search'
  session.toolReceipts[3]!.error = 'failed'
  refresh()
  expect(tryFit()).toBeUndefined()
})

it('uses only listings when that smaller change fits and does not project an unaffordable alternative', () => {
  const { batch, plan, session, refresh, tryFit } = editedSearchTurn()
  batch(['glob_files', { files: ['y'.repeat(14000)] }])
  batch(['run_test_plan', { status: 'passed' }])
  refresh()
  const view = tryFit()!
  expect(view.local.receipt.compactedToolResults).toBe(1)
  expect(view.request.messages[2]).toEqual(session.transcript[2])
  expect(view.request.messages.at(-3)).toMatchObject({
    role: 'tool',
    content: expect.stringContaining('historyTool'),
  })
  plan.remainingTokens = 100
  expect(tryFit()).toBeUndefined()
})

it('keeps hits returned after an edit in the same batch, even if a command changed the files', () => {
  const { session, page, batch, refresh, tryFit } = editedSearchTurn()
  session.transcript.length = 1
  session.toolReceipts.length = 0
  batch(
    ['rename_file', { changedPaths: ['price.ts'], revision: 'd'.repeat(64) }],
    ['run_test_plan', { status: 'passed' }],
    ['search_text', page],
  )
  batch(['search_text', structuredClone(page)])
  refresh()
  expect(tryFit()).toBeUndefined()
})

it('does not alter the truncation correction or idle paths when shortening listings alone is insufficient', () => {
  const { session, tryFit } = editedSearchTurn()
  expect(tryFit(true)).toBeUndefined()
  session.attempts.push({
    id: 'attempt',
    operationKey: 'cut',
    requestDigest: 'f'.repeat(64),
    step: 1,
    objectiveVersion: 1,
    status: 'completed',
    createdAt: '2026-12-15T12:00:00.000Z',
    toolOutputTruncated: true,
  })
  expect(tryFit()).toBeUndefined()
})

it('does not lose the edit behind an observed no-op or rejected submission', () => {
  const { session, batch, refresh, tryFit } = editedSearchTurn()
  batch(['write_file', { changedPaths: [], revision: 'd'.repeat(64) }])
  batch(['propose_changeset', { error: 'ineffective_regression' }])
  refresh()
  expect(tryFit()?.local.receipt.compactedToolResults).toBe(1)
  session.toolReceipts.at(-1)!.status = 'unknown'
  expect(tryFit()).toBeUndefined()
})

it('tries the next smaller body when the listing view fits the price but is still over the payload limit', () => {
  const { batch, refresh, provider, tryFit } = editedSearchTurn()
  batch(['glob_files', { files: ['y'.repeat(12000)] }])
  batch(['run_test_plan', { status: 'passed' }])
  refresh()
  const first = tryFit()!
  expect(first.local.receipt.compactedToolResults).toBe(1)
  const resolve = provider.resolveRequestPolicy!
  provider.resolveRequestPolicy = (r) => ({
    ...resolve(r),
    maxInputBytes: Buffer.byteLength(first.serialized) - 1,
  })
  expect(tryFit()?.local.receipt.compactedToolResults).toBe(2)
})
