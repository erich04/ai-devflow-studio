/** Independent V3 sessions, identical synthetic input, no shell. */
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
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
delete process.env.DEEPSEEK_API_KEY
const visible = process.argv.includes('--visible')
const locate = process.argv.includes('--locate')
if (locate && visible) throw new Error('--locate requires a hidden target')
const record = locate || process.argv.includes('--record')
const ambiguous = locate || process.argv.includes('--ambiguous')
const cold = process.argv.includes('--cold')
const thinking = process.argv.includes('--thinking')
const model = 'deepseek-v4-flash'
const expected = 'q-' + randomBytes(6).toString('hex')
const objective = '从已经读过且现已下线的 archive/routing.txt 中找出唯一的 ACTIVE_QUEUE 值。将它原样写入新文件 queue.txt，不含键名。仅写这个文件，使用 write_file，expectedHash 为空字符串。无需提问或提交，宿主在写入后立即验收。'
const history: NativeToolMessage[] = []
for (let i = 0; i < 12; i++) {
  const name = i === 3 ? 'routing' : 'report' + i
  const id = 'history_' + (i * 31 + 13)
  const lines = Array.from({ length: locate && i === 3 ? 370 : 80 }, (_, line) => 'inactive route ' + i + ' ' + line + '    delivery completed')
  if (i === 3) lines[visible ? 0 : locate ? 326 : 41] = 'ACTIVE_QUEUE=' + expected
  if (i === 3 && ambiguous) lines[locate ? 353 : 59] = '# The ACTIVE_QUEUE value is mandatory.'
  const content = lines.join('\n')
  if (locate && i === 3) assert(content.indexOf(expected) > 12_000 && content.length <= 16_000)
  history.push(
    { role: 'assistant', content: null, ...(thinking ? { reasoning_content: 'Check the route archive.' } : {}), tool_calls: [{ id, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'archive/' + name + '.txt' }) } }] },
    { role: 'tool', tool_call_id: id, content: record ? JSON.stringify({
      path: 'archive/' + name + '.txt', hash: createHash('sha256').update(content).digest('hex'), mode: 0o644,
      startLine: 1, content, nextLine: null, revision: 'e'.repeat(64),
    }) : content })
}
history.push({ role: 'user', content: '按原要求继续完成 queue.txt。' })

function fixture(messages: NativeToolMessage[], step: number, arm: Arm) {
  const text = messages.map(m => m.content).join('\n')
  const value = /ACTIVE_QUEUE=(q-[0-9a-f]+)/u.exec(text)?.[1]
  const id = /"id":"(history_\d+)","path":"archive\/routing.txt"/u.exec(text)?.[1]
    ?? messages.flatMap(m => m.role === 'assistant' ? m.tool_calls ?? [] : [])
      .find(c => JSON.parse(c.function.arguments).path === 'archive/routing.txt')?.id
  const name = value ? 'write_file' : 'read_history'
  const previous = messages.slice().reverse().find(m => m.role === 'tool' && m.tool_call_id.startsWith('probe_'))
  const page = previous?.content && JSON.parse(previous.content)
  const args = value ? { path: 'queue.txt', expectedHash: '', content: value } : {
    toolCallId: id, ...(arm === 'locate' ? { needle:'ACTIVE_QUEUE=' } : {}),
    ...(arm === 'pages' && page?.nextOffset && { offset:page.nextOffset }),
  }
  const call = { type: 'function', id: 'probe_' + step, function: { name, arguments: JSON.stringify(args) } }
  return Response.json({ model, choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: null, tool_calls: [call] } }],
    usage: { prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 100 } })
}

type Arm = 'raw' | 'pointers' | 'head' | 'collapse' | 'pages' | 'locate'

async function run(arm: Arm) {
  const collapse = locate || arm === 'collapse' || arm === 'head'
  const compact = arm !== 'raw'
  const pinned = arm === 'collapse' && !ambiguous && !visible
  const needsRead = compact && !pinned && !(collapse && visible)
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'devflow-collapse-')))
  const dbPath = path.join(root, 'session.sqlite')
  let store = await createLocalStore({ dbPath })
  try {
    const bytes: number[] = []
    const raw = createOpenAiCompatibleAgentProvider({ id: 'deepseek', model, apiKey: apiKey!, baseUrl: 'https://api.deepseek.com',
      thinking: thinking ? { mode: 'enabled', effort: 'high' } : { mode: 'disabled' }, reviewOutputLimit: 768, structuredRequestTimeoutMs: 45_000,
      fetcher: async (url, init) => {
        const wire = String(init?.body)
        bytes.push(Buffer.byteLength(wire))
        const body = JSON.parse(wire)
        assert(bytes.length <= 4 && bytes.at(-1)! <= 96 * 1024 && body.max_tokens > 0 && body.max_tokens <= 768)
        if (bytes.length === 1) assert.equal(wire.includes(expected), !needsRead)
        if (!live) return fixture(body.messages, bytes.length, arm)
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
      if (arm === 'pages') {
        // Preserve the former archive contract in the control arm. Use the
        // same host, transcript, model, output limits and acceptance oracle.
        const reader = tools.definitions.find(t => t.function.name === 'read_history')!.function
        delete (reader.parameters.properties as Record<string, unknown>).needle
        reader.description = '用 toolCallId 定位本会话折叠前的工具返回，按字符 offset、limit 分页，默认 6000 字，依 nextOffset 续读。省略 ID 时分页读会话历史。'
      }
      return new NativeCodingLoop({ store, provider, tools, collapse: { enabled: collapse, includeSourceLines: arm !== 'head' && arm !== 'pages' }, ...(cold && compact ? { ttl: { cacheTtlMs: 0 } } : {}) })
    }
    const started = performance.now()
    const manual = !cold && compact ? await open().compact(session.id) : undefined
    await store.close()
    store = await createLocalStore({ dbPath })
    const restored = (await store.getNativeCodingSession(session.id))!
    assert.deepEqual(restored.transcript, session.transcript)
    assert.equal(JSON.stringify(codingHistory(restored)).includes(expected), !manual || !needsRead)
    let result = restored
    const loop = open()
    for (let i = 0; i < 4 && result.status === 'ready'; i++) {
      result = await loop.runBatch(session.id)
      if (result.toolReceipts.some(t => t.name === 'write_file')) break
    }
    assert.deepEqual(result.transcript.slice(0, session.transcript.length), session.transcript)
    const receipt = manual ?? result.compactions.at(0)?.projection?.receipt
    const candidate = await workspace.read('queue.txt').catch(() => undefined)
    const correct = candidate?.bytes.toString().trim() === expected
    const archived = result.toolReceipts.filter(t => t.name === 'read_history')
    const reads = archived.length, searches = archived.filter(t => typeof t.input.needle === 'string').length
    const hits = archived.filter(t => typeof (t.result as { matchOffset?:number } | undefined)?.matchOffset === 'number').length
    const cost = live ? {
      reported: result.attempts.filter(a => a.usage).length,
      retries: result.attempts.flatMap(attempt => attempt.retry ? [attempt.retry.reason] : []),
      inputTokens: result.attempts.reduce((n, a) => n + (a.usage?.inputTokens ?? 0), 0),
      cacheReadTokens: result.attempts.reduce((n, a) => n + (a.usage?.cacheReadTokens ?? 0), 0),
      outputTokens: result.attempts.reduce((n, a) => n + (a.usage?.outputTokens ?? 0), 0),
    } : {}
    console.log(JSON.stringify({ backend: live ? model : 'fixture', arm, searches, hits, visible, thinking, cold, record, ambiguous, pinned: receipt?.collapse?.pinnedSourceLines ?? 0,
      pointers: receipt?.compactedToolResults ?? 0, spans: receipt?.collapsedSpansCommitted ?? 0,
      rebuilt: receipt?.collapse?.rebuiltSpans ?? 0, reads, requestBytes: bytes, totalRequestBytes: bytes.reduce((a,b) => a+b,0),
      verdict: correct ? 'correct' : !candidate ? 'missing_file' : 'wrong_value',
      ...cost, elapsedMs: Math.round(performance.now() - started), correct, status: result.status, pauseReason: result.pauseReason }))
    assert(correct, 'Candidate did not pass the independent exact value check')
    assert.equal(receipt?.collapse?.pinnedSourceLines ?? 0, Number(pinned))
    if (needsRead) assert(reads > 0)
    if (arm === 'pages') assert.equal(searches, 0)
    if (!live && locate) {
      assert.equal(reads, arm === 'pages' ? 3 : 1)
      assert.equal(searches, Number(arm === 'locate'))
    }
    if (compact) assert.equal(collapse ? receipt?.collapsedSpansCommitted : receipt?.compactedToolResults, cold ? 8 : 12)
    if (live) assert.equal(cost.reported, bytes.length, 'Missing provider usage')
    return bytes[0]!
  } finally {
    await store.close()
    await rm(root, { recursive: true, force: true })
  }
}
const arms: Arm[] = locate ? ['pages', 'locate'] : ['raw', 'pointers', 'head', 'collapse']
const sizes = new Map<Arm, number>()
for (const arm of process.argv.includes('--reverse') ? arms.reverse() : arms) {
  try { sizes.set(arm, await run(arm)) }
  catch (error) {
    // Do not print provider error payloads or request headers.
    console.error(arm, error instanceof assert.AssertionError ? error.message.slice(0, 160) : 'probe failed')
    process.exitCode = 1
  }
}
if (!live && locate && sizes.size === 2) assert(sizes.get('locate')! - sizes.get('pages')! < 1024)
if (sizes.size === 4) {
  for (const arm of ['pointers', 'head', 'collapse'] as const) {
    assert(sizes.get(arm)! < sizes.get('raw')!, 'Projected history did not shrink the serialized first request')
  }
}
