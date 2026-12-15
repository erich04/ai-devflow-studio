// @vitest-environment node
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile as writeFixture } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { computeAblationSuiteDigest } from './memory-ablation'
import type { FrozenAblationSuite, TrialSpec } from './memory-ablation'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const cli = join(root, 'scripts/eval-hindsight-3arm.mjs')
const { main, runThreeArm, collectVerifiedSources } = await import(cli)
const fixture = join(root, 'docs/evaluation/fixtures/memory-ablation-live-v3.json')
const frozen: FrozenAblationSuite = JSON.parse(await readFile(fixture, 'utf8'))
const tasks = frozen.manifest.tasks
const bankId = 'devflow-eval-3arm-offline'
const bank = '/v1/default/banks/' + bankId
const env = { DEEPSEEK_API_KEY: 'mock-model', HINDSIGHT_API_KEY: 'mock-hindsight', HINDSIGHT_BASE_URL: 'http://localhost:8890',
  HINDSIGHT_BANK_ID: 'production', DEEPSEEK_BASE_URL: 'https://offline.invalid', DEVFLOW_EVAL_TIMEOUT_MS: '30000' }
const sha = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex')
const json = (data: unknown) => Response.json(data)
const offline = vi.fn(() => { throw new Error('Unexpected network dispatch') })
let workspaceRoot = root
beforeAll(async () => {
  // A CRLF checkout can represent the same frozen LF files. As in live-adapter.test.ts,
  // materialize only that conversion in a test workspace; retain substantive digest drift.
  const files = new Map<string, Buffer>()
  for (const { path, digest } of tasks.flatMap(task => task.authorizedSources)) {
    if (files.has(path)) continue
    const bytes = await readFile(join(root, path))
    const lf = bytes.includes(13) ? Buffer.from(bytes.toString('utf8').replace(/\r\n/gu, '\n')) : bytes
    const converted = !lf.equals(bytes) && sha(lf) === digest
    if (converted && workspaceRoot === root) workspaceRoot = await mkdtemp(join(tmpdir(), 'three-arm-lf-'))
    files.set(path, converted ? lf : bytes)
  }
  if (workspaceRoot === root) return
  for (const [path, bytes] of files) {
    await mkdir(dirname(join(workspaceRoot, path)), { recursive: true })
    await writeFixture(join(workspaceRoot, path), bytes)
  }
})
afterAll(async () => { if (workspaceRoot !== root) await rm(workspaceRoot, { recursive: true, force: true }) })
beforeEach(() => { offline.mockClear(); vi.stubGlobal('fetch', offline) })
afterEach(() => { vi.unstubAllGlobals(); expect(offline).not.toHaveBeenCalled() })

type Item = { document_id: string; content: string; metadata: { sourcePath: string; df_digest: string; df_kind: string } }
type Request = { model: string; max_tokens: number; thinking: { type: string }; reasoning_effort?: string
  messages: Array<{ role: string; content: string }> }

// Exercise the real HTTP clients, protocol parsers, local reader, grader and cost guard.
// Every route is an in-process stub, including requests the test expects to fail.
function services({ failRetain = false, busy = false, badAck = false, configStatus = 404,
  failCleanup = false, sendHindsightKey = true } = {}) {
  const retained = new Map<string, Item>(), operations = new Map<string, number>()
  const modelRequests: Request[] = [], queries: string[] = [], routes: string[] = []
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const { pathname, hostname } = new URL(url)
    const route = (init.method ?? 'GET') + ' ' + pathname
    routes.push(route)
    const headers = new Headers(init.headers)
    expect(headers.get('connection')).toBe('close')
    expect(init.signal).toBeInstanceOf(AbortSignal)
    expect(init.redirect).toBe('error')
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    if (hostname === 'offline.invalid') {
      expect(route).toBe('POST /chat/completions')
      expect(headers.get('authorization')).toBe('Bearer mock-model')
      const i = modelRequests.length
      modelRequests.push(body)
      let answer = { answer: 'Insufficient evidence', keySymbols: [] as string[], citedPaths: [] as string[] }
      if (i === 2) answer = { ...answer, answer: 'Join on the selected organization. Keep separate user memberships per organization.',
        keySymbols: ['organization_memberships', 'users', 'auth_accounts'] }
      if (i === 3 || i === 4) answer = { ...answer, answer: 'Compare the state version and reject a stale completion.',
        keySymbols: ['state_version', 'delivery_attempt', 'stale_version'] }
      return json({ choices: [{ message: { role: 'assistant', content: JSON.stringify(answer) } }],
        usage: { prompt_tokens: 100, completion_tokens: 1000, prompt_cache_hit_tokens: 0 } })
    }
    expect(hostname).toBe('localhost')
    expect(headers.get('authorization')).toBe(sendHindsightKey ? 'Bearer mock-hindsight' : null)
    if (route === 'GET /health') return json({ status: 'healthy', database: 'connected' })
    if (route === 'GET /v1/default/banks') return json({ banks: [{ bank_id: 'production' }], total: 1 })
    if (route === 'GET ' + bank + '/config') return new Response(null, { status: configStatus })
    if (route === 'GET /version') return json({ api_version: '1.0.0' })
    if (route === 'PUT ' + bank) {
      expect(body).toMatchObject({ name: bankId, retain_extraction_mode: 'chunks', enable_observations: false })
      return json({})
    }
    if (route === 'PATCH ' + bank + '/config') return json({ bank_id: bankId, config: body.updates })
    if (route === 'POST ' + bank + '/memories') {
      expect(body.async).toBe(true)
      expect(body.items).toHaveLength(1)
      expect(operations.has(body.operation_id)).toBe(false)
      const item = body.items[0] as Item
      expect(retained.has(item.document_id)).toBe(false)
      expect(item.content).toBe((await readFile(join(workspaceRoot, item.document_id))).toString('utf8'))
      expect(item.metadata).toEqual({ sourcePath: item.document_id, df_digest: 'sha256:' + sha(item.content), df_kind: 'knowledge' })
      expect(tasks.some(task => task.authorizedSources.some(s => s.path === item.document_id && s.digest === sha(item.content)))).toBe(true)
      retained.set(item.document_id, item)
      operations.set(body.operation_id, 0)
      return json({ success: true, async: true, items_count: 1, bank_id: badAck ? 'another-bank' : bankId, operation_id: body.operation_id })
    }
    if (route.startsWith('GET ' + bank + '/operations/')) {
      const id = pathname.split('/').at(-1)!
      const count = operations.get(id)
      expect(count).toBeDefined()
      operations.set(id, count! + 1)
      const pending = busy && operations.size === 1 && count === 0
      return json({ operation_id: id, status: failRetain ? 'failed' : pending ? 'processing' : 'completed' })
    }
    if (route === 'POST ' + bank + '/memories/recall') {
      const i = queries.length
      const task = tasks[i]!
      expect(body).toEqual({ query: task.prompt, types: ['world', 'experience'], budget: 'low', max_tokens: 2048 })
      queries.push(body.query)
      const candidate = task.authorizedSources.map(s => retained.get(s.path)).filter(s => s !== undefined).at(-1)!
      if (i === 1) return json({ results: [{ type: 'world', document_id: candidate.document_id,
        metadata: { ...candidate.metadata, df_digest: 'sha256:' + '0'.repeat(64) } }] })
      if (i === 2) return new Response(null, { status: 503 })
      if (i === 3) return json({ results: [{ type: 'world', document_id: 'other', metadata: { ...candidate.metadata, sourcePath: '../private' } }] })
      if (i === 4) return json({ results: [{ type: 'world', document_id: candidate.document_id, metadata: { sourcePath: candidate.document_id } }] })
      if (i === 5) return json({ results: [{ type: 'world', document_id: 'wrong-document', metadata: candidate.metadata }] })
      if (i > 4) return json({ results: [] })
      const hit = { type: 'world', document_id: candidate.document_id, metadata: candidate.metadata, text: 'UNTRUSTED REMOTE EXCERPT' }
      return json({ results: [hit, hit] })
    }
    if (route === 'DELETE ' + bank) return failCleanup ? new Response(null, { status: 503 }) : json({ success: true })
    throw new Error('Unexpected route ' + route)
  })
  return { fetch, routes, retained, operations, modelRequests, queries }
}

describe('three-arm live ablation', () => {
  it('validates the freeze offline, allocates fresh eval banks and emits a plan in both formats', async () => {
    const stdout = { write: vi.fn() }, writeFile = vi.fn()
    const plan = await main(['--dry-run', '--fixture', fixture, '--output-json', 'plan.json', '--output-md', 'plan.md'],
      { env: { HINDSIGHT_BANK_ID: 'production' }, stdout, writeFile })
    expect(plan).toMatchObject({ mode: 'dry-run', endpoint: 'http://127.0.0.1:8890', fixtureSha256: frozen.taskManifestSha256,
      taskCount: 14, plannedCalls: 42, spec: { provider: 'deepseek', model: 'deepseek-flash', thinking: 'disabled' },
      budget: { maxUsd: 1.5, calls: 0, spentUsd: 0 } })
    expect(plan.bankId).toMatch(/^devflow-eval-3arm-[a-f0-9-]{36}$/)
    const again = await runThreeArm({ dryRun: true }, { env: { ...env, DEVFLOW_EVAL_MAX_BUDGET_USD: '0.25' } })
    expect(again.bankId).not.toEqual(plan.bankId)
    expect(again.budget.maxUsd).toBe(.25)
    expect(again.spec.timeoutMs).toBe(30000)
    const custom = await runThreeArm({ dryRun: true, bankId, model: 'offline-model' }, { env })
    expect(custom).toMatchObject({ bankId, spec: { model: 'offline-model' } })
    const [[jsonPath, raw], [mdPath, markdown]] = writeFile.mock.calls as [[string, string], [string, string]]
    expect([jsonPath, mdPath]).toEqual(['plan.json', 'plan.md'])
    expect(JSON.parse(raw)).toEqual(plan)
    expect(markdown).toContain('42 planned calls')
    expect(stdout.write).toHaveBeenCalledWith(markdown + '\n' + raw)
    await expect(main(['--dry-run', '--fixture', join(root, 'package.json')])).rejects.toThrow(/Invalid fields/)
  })

  it('excludes drift and unpinned files and confines reads to the workspace', async () => {
    const task = tasks[0]!, path = 'CONTEXT.md', digest = sha(await readFile(join(root, path)))
    const sources = [{ path, digest }, { path: 'README.md', digest: '0'.repeat(64) }, { path: '.env.example' }]
    const result = await collectVerifiedSources([{ ...task, authorizedSources: sources }, { ...task, authorizedSources: sources }], root)
    expect([...result.verified.keys()]).toEqual([path])
    expect(result.excluded).toEqual([{ path: 'README.md', reason: 'digest_mismatch' }, { path: '.env.example', reason: 'no_frozen_digest' }])
    await expect(collectVerifiedSources([{ ...task, authorizedSources: [{ path: '../outside', digest }] }], root)).rejects.toThrow(/Unsafe workspace path/)
    await expect(collectVerifiedSources([{ ...task, authorizedSources: [{ path, digest }, { path, digest: '0'.repeat(64) }] }], root)).rejects.toThrow(/Conflicting frozen digests/)
  })

  it.each(['default', 'production', 'devflow-live-eval', 't:org:p:project', 'df-memory-project', 'coordinator-run-42',
    bankId + '/path', bankId + 'x'.repeat(128)])('refuses invalid eval bank %s before any request', async id => {
    await expect(runThreeArm({ bankId: id }, { env })).rejects.toThrow(/fresh --bank-id/)
  })

  it('refuses the configured bank even when its ID has the eval prefix', async () => {
    await expect(runThreeArm({ bankId }, { env: { ...env, HINDSIGHT_BANK_ID: bankId } })).rejects.toThrow(/fresh --bank-id/)
  })

  it('checks later pages and refuses an occupied eval bank before any writes', async () => {
    const fetch = vi.fn(async (url: string) => {
      if (url.endsWith('/health')) return json({ status: 'healthy', database: 'connected' })
      const offset = new URL(url).searchParams.get('offset')
      return json({ banks: [{ bank_id: offset === '0' ? 'other' : bankId }], total: 2 })
    })
    await expect(runThreeArm({ bankId }, { fetch, env, workspaceRoot })).rejects.toThrow(/already exists/)
    expect(fetch).toHaveBeenCalledTimes(3)
  })

  it.each([200, 204, 403, 503])('stops on config HTTP %i even when the canonical list has no matching ID', async configStatus => {
    const http = services({ configStatus })
    await expect(runThreeArm({ bankId }, { fetch: http.fetch, env, workspaceRoot })).rejects.toThrow('received HTTP ' + configStatus)
    expect(http.routes).toEqual(['GET /health', 'GET /v1/default/banks', 'GET ' + bank + '/config'])
  })

  it.each(['http://LOCALHOST:8890/', undefined])('sends the key on an explicit URL with matching or unset configured origin (%s)', async base => {
    const http = services({ failRetain: true })
    await expect(runThreeArm({ bankId, hindsightUrl: env.HINDSIGHT_BASE_URL },
      { env: { ...env, HINDSIGHT_BASE_URL: base }, fetch: http.fetch, workspaceRoot })).rejects.toThrow(/operation failed/)
    expect(http.routes).toContain('POST ' + bank + '/memories')
  })

  it.each(['offline', 'http', 'unready', 'timeout'])('fails the first health request cleanly (%s)', async failure => {
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      expect(url).toBe('http://localhost:8890/health')
      if (failure === 'offline') throw new Error('unreachable')
      if (failure === 'http') return new Response(null, { status: 503 })
      if (failure === 'unready') return json({ status: 'healthy', database: 'disconnected' })
      await new Promise(resolve => init.signal!.addEventListener('abort', resolve, { once: true }))
      throw init.signal!.reason
    })
    await expect(runThreeArm({ bankId, timeoutMs: 20 }, { fetch, env })).rejects.toThrow(/health check failed.*hindsight:up/)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([{ failRetain: true }, { badAck: true }])('stops on a failed or misacknowledged retain (%o)', async options => {
    const http = services(options)
    await expect(runThreeArm({ bankId }, { env, fetch: http.fetch, workspaceRoot })).rejects.toThrow(/Seeding .*Retain failed.*operation/)
    expect(http.modelRequests).toHaveLength(0)
    expect(http.routes).not.toContain('DELETE ' + bank)
  })

  it.each(['declared', 'streamed'])('rejects and cancels an oversized %s JSON response before another request', async mode => {
    const limit = 512 * 1024
    const cancel = vi.fn()
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        if (mode === 'streamed') {
          controller.enqueue(new Uint8Array(limit).fill(32))
          controller.enqueue(Uint8Array.of(32))
        }
      },
      cancel,
    })
    const fetch = vi.fn(async () => new Response(body, {
      headers: mode === 'declared' ? { 'content-length': String(limit + 1) } : {},
    }))
    await expect(runThreeArm({ bankId }, { env, fetch })).rejects.toThrow(/exceeds 512 KiB/)
    expect(cancel).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('reports zero verified sources in dry-run and stops after health in live mode', async () => {
    const manifest = { ...frozen.manifest, tasks: [{ ...tasks[0]!, authorizedSources: [{ path: 'README.md', digest: '0'.repeat(64) }] }] }
    const directory = await mkdtemp(join(tmpdir(), 'three-arm-empty-'))
    const input = join(directory, 'suite.json')
    try {
      await writeFixture(input, JSON.stringify({ manifest, taskManifestSha256: computeAblationSuiteDigest(manifest) }))
      const http = services()
      const options = { fixture: input, bankId }, deps = { fetch: http.fetch, env }
      const plan = await runThreeArm({ ...options, dryRun: true }, deps)
      expect(plan).toMatchObject({ verifiedSources: 0, excluded: [{ path: 'README.md', reason: 'digest_mismatch' }] })
      expect(http.routes).toEqual([])
      await expect(runThreeArm(options, deps)).rejects.toThrow(/No verified sources/)
      expect(http.routes).toEqual(['GET /health'])
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  it('dispatches three identical specs per frozen task and scores both pairs and the head-to-head from actual answers', async () => {
    const http = services({ busy: true, sendHindsightKey: false }), stdout = { write: vi.fn() }, writeFile = vi.fn()
    const report = await main(['--bank-id', bankId, '--hindsight-url', 'http://localhost:8890', '--model', 'deepseek-chat',
      '--thinking', 'enabled', '--timeout-ms', '20000', '--output-md', 'results.md', '--output-json', 'results.json'],
    { env: { ...env, HINDSIGHT_BASE_URL: 'https://unused.invalid' }, fetch: http.fetch, workspaceRoot, stdout, writeFile })
    expect(http.routes[0]).toBe('GET /health')
    expect(http.routes.at(-1)).toBe('DELETE ' + bank)
    expect(http.routes.lastIndexOf('POST ' + bank + '/memories')).toBeLessThan(http.routes.indexOf('POST /chat/completions'))
    expect([...http.operations.values()]).toEqual([2, ...Array(http.operations.size - 1).fill(1)])
    const expectedSources = new Map(tasks.flatMap(t => t.authorizedSources.map(s => [s.path, s.digest] as const)))
    for (const [path, digest] of expectedSources) {
      expect(http.retained.has(path)).toBe(sha(await readFile(join(workspaceRoot, path))) === digest)
    }
    expect(report.verifiedSources).toBe(http.retained.size)
    expect(http.queries).toEqual(tasks.map(t => t.prompt))
    expect(http.modelRequests).toHaveLength(42)
    expect(report.spec).toEqual({ ...frozen.manifest.arms.memory_off, model: 'deepseek-chat', thinking: 'enabled', timeoutMs: 20000 } satisfies TrialSpec)
    const first = http.modelRequests[0]!
    for (const [i, body] of http.modelRequests.entries()) {
      const task = tasks[Math.floor(i / 3)]!
      const [system, user] = body.messages
      expect(body).toEqual({ ...first, messages: body.messages })
      expect(body).toMatchObject({ model: report.spec.model, max_tokens: report.spec.maxOutputTokens, thinking: { type: 'enabled' }, reasoning_effort: 'high' })
      expect(system).toEqual(first.messages[0])
      const [prompt, evidence] = user!.content.split('\n\nWorkspace evidence (JSON):\n')
      expect(prompt).toBe(task.prompt)
      if (i % 3 === 0) expect(evidence).toBeUndefined()
      else {
        const supplied: Array<{ path: string; excerpt: string }> = JSON.parse(evidence!)
        expect(supplied.length).toBeLessThanOrEqual(frozen.manifest.contextTopK)
        for (const { path } of supplied) expect(task.authorizedSources.map(s => s.path)).toContain(path)
        expect(evidence).not.toContain('UNTRUSTED REMOTE EXCERPT')
        if (i % 3 === 2 && i > 2) expect(body.messages).toEqual(http.modelRequests[i - 1]!.messages)
        if (i === 2) expect(supplied[0]!.path).toBe(report.rows[0].promotedPaths[0])
      }
    }
    expect(report).toMatchObject({ mode: 'live', bankId, headToHead: { wins: 1, ties: 12, losses: 1 },
      semanticHits: 1, lexicalFallbacks: 13, budget: { calls: 42, maxUsd: 1.5 } })
    expect(report.budget.spentUsd).toBeCloseTo(42 * (100 * .28 + 1000 * .42) / 1e6, 12)
    expect(report.paired.memory_on_lexical.mode).toBe('live')
    expect(report.paired.memory_on_hindsight.mode).toBe('live')
    expect(report.paired.memory_on_lexical.paired).toMatchObject({ bothPassed: 1, bothFailed: 13 })
    expect(report.paired.memory_on_hindsight.paired).toMatchObject({ bothPassed: 0, offFailOnPass: 1, offPassOnFail: 1 })
    expect(report.rows[0].promotedPaths).toHaveLength(1)
    expect(report.rows[1].fallbackReason).toBe('no_verified_hit')
    expect(report.rows[2].fallbackReason).toContain('503')
    expect(report.rows[5]).toMatchObject({ promotedPaths: [], fallbackReason: 'no_verified_hit' })
    expect(report).not.toHaveProperty('cleanupWarning')
    const outputs = new Map(writeFile.mock.calls as [string, string][])
    expect(JSON.parse(outputs.get('results.json')!)).toEqual(report)
    for (const label of ['memory_on_lexical', 'memory_on_hindsight', '1 wins / 12 ties / 1 losses', 'Verified semantic hits 1', ...tasks.map(t => t.id)]) {
      expect(outputs.get('results.md')).toContain(label)
    }
    expect(stdout.write).toHaveBeenCalledWith(outputs.get('results.md') + '\n' + outputs.get('results.json'))
  })

  it('writes the complete paid report and cleanup warning to JSON, Markdown and stdout on deletion failure', async ({ onTestFinished }) => {
    // The default Flash rate depends on the time of each request. Freeze a peak period.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-07T01:00:00.000Z') })
    onTestFinished(() => { vi.useRealTimers() })
    const http = services({ failCleanup: true }), stdout = { write: vi.fn() }, writeFile = vi.fn()
    const report = await main(['--bank-id', bankId, '--output-json', 'results.json', '--output-md', 'results.md'],
      { env, fetch: http.fetch, workspaceRoot, stdout, writeFile })
    expect(http.routes.at(-1)).toBe('DELETE ' + bank)
    expect(report.budget.calls).toBe(42)
    expect(report.spec.model).toBe('deepseek-flash')
    expect(report.budget.spentUsd).toBeCloseTo(42 * (100 * .30 + 1000 * 1.20) / 1e6, 12)
    expect(report.rows).toHaveLength(tasks.length)
    expect(report.cleanupWarning).toContain(bankId)
    expect(report.cleanupWarning).toContain('503')
    const outputs = new Map(writeFile.mock.calls as [string, string][])
    expect(JSON.parse(outputs.get('results.json')!)).toEqual(report)
    expect(outputs.get('results.md')).toContain(report.cleanupWarning)
    expect(stdout.write).toHaveBeenCalledWith(outputs.get('results.md') + '\n' + outputs.get('results.json'))
  })

  it('keeps the primary budget exception, its cause and spend when cleanup also fails', async () => {
    const http = services({ failCleanup: true })
    const rates = JSON.stringify({ inputHit: 0, inputMiss: 0, output: 1 })
    const run = runThreeArm({ bankId, maxBudgetUsd: .0052 },
      { workspaceRoot, fetch: http.fetch, env: { ...env, DEVFLOW_EVAL_RATES_USD_PER_MILLION: rates } })
    await expect(run).rejects.toMatchObject({
      cause: { code: 'LIVE_EVAL_BUDGET_EXCEEDED' },
      message: expect.stringMatching(/memory_on_hindsight: .*remaining budget.*DeepSeek calls 2, spend USD 0\.002/),
    })
    await expect(run).rejects.toThrow('Cleanup failed for Hindsight bank ' + bankId + ': Hindsight HTTP 503')
    expect(http.modelRequests).toHaveLength(2)
    expect(http.routes.at(-1)).toBe('DELETE ' + bank)
  })

  it('rejects the third paid dispatch when only the first two fit the shared reservation ceiling', async () => {
    const http = services()
    const rates = JSON.stringify({ inputHit: 0, inputMiss: 0, output: 1 })
    await expect(runThreeArm({ bankId, maxBudgetUsd: .0052 }, { workspaceRoot, fetch: http.fetch, env: { ...env, DEVFLOW_EVAL_RATES_USD_PER_MILLION: rates } }))
      .rejects.toThrow(/memory_on_hindsight: .*remaining budget.*DeepSeek calls 2, spend USD 0.002/)
    // Reserve .004096 before each dispatch, settle .001. After two calls only .0032 remains.
    expect(http.modelRequests).toHaveLength(2)
    expect(http.routes.at(-1)).toBe('DELETE ' + bank)
  })

  it('aborts a stalled DeepSeek call at the configured deadline and reports ambiguous spend', async () => {
    const http = services()
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (!url.startsWith(env.DEEPSEEK_BASE_URL)) return http.fetch(url, init)
      expect(new Headers(init.headers).get('connection')).toBe('close')
      expect(JSON.parse(String(init.body))).toMatchObject({ thinking: { type: 'disabled' } })
      expect(JSON.parse(String(init.body))).not.toHaveProperty('reasoning_effort')
      await new Promise(resolve => init.signal!.addEventListener('abort', resolve, { once: true }))
      throw init.signal!.reason
    })
    await expect(runThreeArm({ bankId, timeoutMs: 500 }, { workspaceRoot, fetch, env }))
      .rejects.toThrow(/memory_off: .*timeout.*DeepSeek calls 1, spend USD unknown/i)
    expect(http.routes.at(-1)).toBe('DELETE ' + bank)
  })
})
