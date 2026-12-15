// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { createOpenAiCompatibleAgentProvider, governAgentProvider, type ModelCallQuote } from '@ai-devflow/shared'
import { savedSearchPage } from '../electron/harness/test-fixtures/search-page'
import { archivedToolResult } from '../electron/archived-tool-result'
import { codingHistory, runtimeStateKey } from '../electron/native-coding-context'
import { NativeCodingLoop, type CodingLoopTools } from '../electron/native-coding-loop'
import { createNativeCodingSession, parseNativeCodingSession } from '../electron/native-coding-session'
import { openBudget } from './budget'

it.each([
  { maxUsd: 1, expected: 'whole' },
  { maxUsd: 0.012, expected: 'shortened' },
  { maxUsd: 0.01, expected: 'after edit' },
  { maxUsd: 0.0001, expected: 'refused' },
])('admits one actual CLI quote under $maxUsd with the request $expected', async ({ maxUsd, expected }) => {
  const root = await mkdtemp(join(tmpdir(), 'devflow-admission-'))
  const model = 'deepseek-flash'
  const ledger = openBudget(
    root,
    { model, provider: 'deepseek', projectId: 'project', maxUsd, maxCalls: 2 },
    'create',
  )
  const now = new Date().toISOString()
  let session = createNativeCodingSession({
    id: 'agent',
    localProjectId: 'project',
    codingRunId: 'run',
    workflowRunId: 'workflow',
    nodeId: 'build',
    objective: 'Fix the value',
    providerId: 'deepseek',
    model,
    now,
  })
  session.taskBudget = {
    taskId: 'root',
    rootId: 'root',
    maxTokens: 200000,
    rootMaxTokens: 200000,
    maxCostUsd: maxUsd,
    rootMaxCostUsd: maxUsd,
  }
  const grant = structuredClone(session.taskBudget)
  const afterEdit = expected === 'after edit'
  const reduced = expected === 'shortened' || afterEdit
  function finished(id: string, name: string, result: Record<string, unknown>) {
    const input = name === 'search_text' ? { query: 'value' } : {}
    session.transcript.push(
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(input) } }],
      },
      { role: 'tool', tool_call_id: id, content: JSON.stringify(result) },
    )
    session.toolReceipts.push({
      id,
      name,
      input,
      inputDigest: 'a'.repeat(64),
      objectiveVersion: 1,
      effect: name === 'write_file' ? 'write' : 'read',
      status: 'completed',
      result,
    })
  }
  if (afterEdit) {
    const page = { revision: 'b'.repeat(64), offset: 0, nextOffset: null, returned: 1, totalMatches: 1 }
    finished('old', 'search_text', savedSearchPage('value', 'value.ts', page.revision))
    finished('new', 'search_text', { ...page, matches: [{ path: 'value.ts', text: 'recent value' }] })
    finished('edit', 'write_file', { revision: 'c'.repeat(64), changedPaths: ['value.ts'] })
  } else finished('old', 'glob_files', { files: ['value.ts' + 'x'.repeat(42000)] })
  finished('source', 'read_file', { path: 'value.ts', content: 'value = 42' })
  finished('last', 'list_directory', { entries: ['result.ts'] })
  const original = structuredClone(session.transcript)
  const tools: CodingLoopTools = {
    definitions: ['write_file', 'read_history', 'load_tools'].map((name) => ({
      type: 'function',
      function: {
        name,
        description: '',
        parameters: { type: 'object', properties: {}, required: [], additionalProperties: false },
      },
    })),
    effects: { write_file: 'write', read_history: 'read', load_tools: 'read' },
    execute: async () => {
      throw Error('Unexpected tool')
    },
  }
  const sent: string[] = []
  const provider = createOpenAiCompatibleAgentProvider({
    id: 'deepseek',
    name: 'Headless',
    apiKey: 'fixture',
    model,
    baseUrl: 'https://api.deepseek.com',
    fetcher: async (_url, init) => {
      sent.push(String(init?.body))
      return Response.json({
        id: 'reply',
        choices: [
          {
            index: 0,
            finish_reason: 'tool_calls',
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'done',
                  type: 'function',
                  function: { name: 'report_blocked', arguments: JSON.stringify({ reason: 'scripted stop' }) },
                },
              ],
            },
          },
        ],
        usage: {
          prompt_tokens: 150,
          prompt_cache_hit_tokens: 0,
          prompt_cache_miss_tokens: 150,
          completion_tokens: 50,
          total_tokens: 200,
        },
      })
    },
  })
  const quotes: ModelCallQuote[] = []
  const governed = governAgentProvider(provider, 'project', {
    ...ledger,
    reserve: (q, signal) => {
      quotes.push(q)
      return ledger.reserve(q, signal)
    },
  })
  try {
    const result = await new NativeCodingLoop({
      provider: governed,
      tools,
      store: {
        getNativeCodingSession: async () => structuredClone(session),
        saveNativeCodingSession: async (next, version) => {
          expect(version).toBe(session.version)
          session = parseNativeCodingSession(next, session)
          return true
        },
      },
    }).runBatch(session.id)
    expect(result.taskBudget).toEqual(grant)
    expect(result.transcript.slice(0, original.length)).toEqual(original)
    expect(quotes).toHaveLength(1)
    expect(quotes[0]?.task).toEqual(grant)
    expect(result.attempts).toHaveLength(1)
    expect(result.compactions).toHaveLength(reduced ? 1 : 0)
    ledger.requireCoverage(result.attempts)
    if (expected === 'refused') {
      expect(result.pauseReason).toBe('provider_not_sent')
      expect(sent).toHaveLength(0)
      expect(ledger.totals().calls).toBe(0)
      return
    }
    expect(sent).toHaveLength(1)
    expect(result.pauseReason).toBe('scripted stop')
    expect(result.attempts[0]?.capacity?.bytes).toBe(Buffer.byteLength(sent[0]!))
    expect(ledger.totals()).toMatchObject({ calls: 1, reserved: 0 })
    const body = JSON.parse(sent[0]!)
    expect(body.max_tokens).toBe(quotes[0]!.maxOutputTokens)
    expect(body.max_tokens).toBeGreaterThanOrEqual(2048)
    expect(sent[0]).toContain('value = 42')
    expect(sent[0]).toContain('result.ts')
    expect(sent[0]).toContain(runtimeStateKey)
    if (afterEdit) {
      expect(sent[0]).toContain('recent value')
      const pointer = body.messages.find((m: { tool_call_id?: string }) => m.tool_call_id === 'old')
      const page = archivedToolResult(result.transcript, 'old', 0, 16000)
      expect(page?.content).toContain('value 16 ' + 'x'.repeat(340))
      expect(page?.nextOffset).toBeNull()
      expect(JSON.parse(pointer.content)).toMatchObject({ historyTool: 'search_text', sha256: page?.sourceDigest })
    }
    if (reduced) {
      expect(sent[0]).not.toContain('x'.repeat(100))
      expect(body.tools.map((t: { function: { name: string } }) => t.function.name)).toContain('read_history')
      expect(result.compactions[0]?.projection?.receipt).toMatchObject({
        reason: 'coding_task_budget',
        compactedToolResults: 1,
      })
      expect(JSON.stringify(codingHistory(result))).not.toContain(runtimeStateKey)
    } else expect(sent[0]).toContain('x'.repeat(100))
  } finally {
    ledger.close()
    await rm(root, { recursive: true, force: true })
  }
})
