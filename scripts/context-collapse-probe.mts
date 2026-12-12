/** Two independent V3 sessions. Only synthetic input, no shell, only two native tools. */
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createOpenAiCompatibleAgentProvider, type AgentProvider, type NativeToolMessage } from '../packages/shared/src/index.ts'
import { createLocalStore } from '../apps/desktop/electron/local-store.ts'
import { createNativeCodingSession } from '../apps/desktop/electron/native-coding-session.ts'
import { createNativeCodingTools } from '../apps/desktop/electron/native-coding-tools.ts'
import { CodingCandidateWorkspace } from '../apps/desktop/electron/coding-candidate-workspace.ts'
import { CodingCommandRunner } from '../apps/desktop/electron/coding-command-runner.ts'
import { NativeCodingLoop } from '../apps/desktop/electron/native-coding-loop.ts'
import { codingHistory } from '../apps/desktop/electron/native-coding-context.ts'

const live = process.argv.includes('--deepseek')
const apiKey = live ? process.env.DEEPSEEK_API_KEY : 'fixture'
if (!apiKey) throw new Error('Explicit --deepseek requires DEEPSEEK_API_KEY')
const model = 'deepseek-v4-flash'
const expected = 'q-' + randomBytes(6).toString('hex')
const objective = '从已经读过且现已下线的 archive/routing.txt 中找出唯一的 ACTIVE_QUEUE 值。将它原样写入新文件 queue.txt，不含键名。历史被折叠时用 read_history 的 toolCallId 查询对应结果。仅写这个文件，使用 write_file，expectedHash 为空字符串。无需提问或提交，宿主在写入后立即验收。'
const history: NativeToolMessage[] = []
for (let i = 0; i < 12; i++) {
  const name = i === 3 ? 'routing' : 'report' + i
  const id = 'history_' + (i * 31 + 13)
  const lines = Array.from({ length: 80 }, (_, line) => 'inactive route ' + i + ' ' + line + '    delivery completed')
  if (i === 3) lines[41] = 'ACTIVE_QUEUE=' + expected
  history.push(
    { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'archive/' + name + '.txt' }) } }] },
    { role: 'tool', tool_call_id: id, content: lines.join('\n') })
}
history.push({ role: 'user', content: '按原要求继续完成 queue.txt。' })

function fixture(messages: NativeToolMessage[], step: number) {
  const text = messages.map(m => m.content).join('\n')
  const value = /ACTIVE_QUEUE=(q-[0-9a-f]+)/u.exec(text)?.[1]
  const id = /"id":"(history_\d+)","path":"archive\/routing.txt"/u.exec(text)?.[1]
  const name = value ? 'write_file' : 'read_history'
  const args = value ? { path: 'queue.txt', expectedHash: '', content: value } : { toolCallId: id }
  const call = { type: 'function', id: 'probe_' + step, function: { name, arguments: JSON.stringify(args) } }
  return Response.json({ model, choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [call] } }],
    usage: { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 } })
}

async function run(collapse: boolean) {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'devflow-collapse-')))
  const dbPath = path.join(root, 'session.sqlite')
  let store = await createLocalStore({ dbPath })
  try {
    const bytes: number[] = []
    const raw = createOpenAiCompatibleAgentProvider({ id: 'deepseek', model, apiKey: apiKey!, baseUrl: 'https://api.deepseek.com',
      thinking: { mode: 'disabled' }, reviewOutputLimit: 768, structuredRequestTimeoutMs: 45_000,
      fetcher: async (url, init) => {
        const wire = String(init?.body)
        bytes.push(Buffer.byteLength(wire))
        const body = JSON.parse(wire)
        assert(bytes.length <= 4 && bytes.at(-1)! <= 96 * 1024 && body.max_tokens <= 768)
        if (collapse && bytes.length === 1) assert(!wire.includes(expected))
        if (!live) return fixture(body.messages, bytes.length)
        assert.equal(String(url), 'https://api.deepseek.com/chat/completions')
        return fetch(url, { ...init, redirect: 'error' })
      } })
    const provider: AgentProvider = { ...raw, resolveRequestPolicy: value => raw.resolveRequestPolicy!({ ...value, maxOutputTokens: 768 }) }
    const now = new Date().toISOString(), delivery = path.join(root, 'fixture')
    await mkdir(delivery)
    const workspace = await CodingCandidateWorkspace.create({ root: path.join(root, 'private'), delivery, baseCommitSha: 'a'.repeat(40), excludedPaths: [] })
    await store.upsertProject({ id: 'project', name: 'synthetic', path: delivery, packageManager: 'npm', testCommand: '', createdAt: now, updatedAt: now })
    const session = createNativeCodingSession({ id: 'probe', localProjectId: 'project', codingRunId: 'probe', workflowRunId: 'fixture', nodeId: 'build', objective, providerId: provider.id, model, now })
    session.limits.maxSteps = 4
    session.limits.batchSteps = 1
    session.transcript.push(...history)
    assert(await store.saveNativeCodingSession(session, 0))
    const open = () => {
      const tools = createNativeCodingTools({ store, sessionId: session.id, workspace, commands: new CodingCommandRunner(path.join(root, 'commands')),
        authority: { scope: { kind: 'local', organizationId: null, projectId: null, userId: 'probe', sessionId: 'probe', localProjectId: 'project' }, runVersion: 1, policyVersion: 1, expiresAt: new Date(Date.now() + 300_000).toISOString(), allowCandidateEdits: true, commands: [] },
        assertAuthority: async () => {}, sources: [], testPlanDigest: 'b'.repeat(64) })
      tools.definitions = tools.definitions.filter(t => ['read_history', 'write_file'].includes(t.function.name))
      return new NativeCodingLoop({ store, provider, tools, collapse: { enabled: collapse } })
    }
    const started = performance.now()
    const receipt = collapse ? await open().compact(session.id) : undefined
    await store.close()
    store = await createLocalStore({ dbPath })
    const restored = (await store.getNativeCodingSession(session.id))!
    assert.deepEqual(restored.transcript, session.transcript)
    assert.equal(JSON.stringify(codingHistory(restored)).includes(expected), !collapse)
    let result = restored
    const loop = open()
    for (let i = 0; i < 4 && result.status === 'ready'; i++) {
      result = await loop.runBatch(session.id)
      if (result.toolReceipts.some(t => t.name === 'write_file')) break
    }
    const candidate = await workspace.read('queue.txt').catch(() => undefined)
    const correct = candidate?.bytes.toString().trim() === expected
    const reads = result.toolReceipts.filter(t => t.name === 'read_history').length
    const cost = live ? {
      inputTokens: result.attempts.reduce((n, a) => n + (a.usage?.inputTokens ?? 0), 0),
      cacheReadTokens: result.attempts.reduce((n, a) => n + (a.usage?.cacheReadTokens ?? 0), 0),
      outputTokens: result.attempts.reduce((n, a) => n + (a.usage?.outputTokens ?? 0), 0),
    } : {}
    console.log(JSON.stringify({ backend: live ? model : 'fixture', collapse, spans: receipt?.collapsedSpansCommitted ?? 0,
      rebuilt: receipt?.collapse?.rebuiltSpans ?? 0, reads, requestBytes: bytes, totalRequestBytes: bytes.reduce((a,b) => a+b,0),
      ...cost, elapsedMs: Math.round(performance.now() - started), correct, status: result.status, pauseReason: result.pauseReason }))
    assert(correct, 'Candidate did not pass the independent exact value check')
    if (collapse) assert(receipt?.collapsedSpansCommitted === 12 && reads > 0)
    return bytes[0]!
  } finally {
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
}
const baseline = await run(false)
const folded = await run(true)
assert(folded < baseline, 'Projected history did not shrink the serialized first request')
