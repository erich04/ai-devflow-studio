// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { computeDeepSeekUsageCostUsd, deepSeekEndpoint, gradeLiveAblationAnswer, LiveEvalBudgetGuard, maxDeepSeekCallCostUsd,
  missingRubricIdentifiers, parseDeepSeekUsage, requestInputTokenBound, retrieveAuthorizedWorkspaceSources } from './live-adapter-helpers'
import { runMemoryAblationLive, verifyFrozenAblationSuite, type FrozenAblationSuite, type LiveAblationTrial, type LiveAdapter } from './memory-ablation'

const root = fileURLToPath(new URL('../../../../', import.meta.url))
const script = (name: string) => join(root, 'scripts', name + '.mjs')
const adapterPath = script('eval-deepseek-ablation-adapter')
const benchmarkPath = script('bench-live-deepseek-cache')
const frozen: FrozenAblationSuite = JSON.parse(await readFile(join(root, 'docs/evaluation/fixtures/memory-ablation-live-v3.json'), 'utf8'))
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
let fixtureRoot = root
beforeAll(async () => {
  // The suite pins Git's LF bytes. For a CRLF checkout only, materialize those bytes
  // in a test workspace. Preserve substantive drift, and keep live reads byte-exact.
  const sources = new Map(frozen.manifest.tasks.flatMap(t => t.authorizedSources.map(s => [s.path, s.digest] as const)))
  const files = new Map<string, Buffer>()
  let converted = false
  for (const [path, expected] of sources) {
    const raw = await readFile(join(root, path))
    const lf = raw.toString('utf8').replace(/\r\n/gu, '\n')
    if (raw.includes('\r\n') && digest(lf) === expected) {
      files.set(path, Buffer.from(lf))
      converted = true
    } else files.set(path, raw)
  }
  if (!converted) return
  fixtureRoot = await mkdtemp(join(tmpdir(), 'devflow-lf-suite-'))
  for (const [path, bytes] of files) {
    await mkdir(dirname(join(fixtureRoot, path)), { recursive: true })
    await writeFile(join(fixtureRoot, path), bytes)
  }
})
afterAll(async () => { if (fixtureRoot !== root) await rm(fixtureRoot, { recursive: true, force: true }) })
const tempDirs: string[] = []
async function scratch() {
  const dir = await mkdtemp(join(tmpdir(), 'devflow-live-eval-test-'))
  tempDirs.push(dir)
  return dir
}
afterEach(async () => {
  vi.unstubAllEnvs()
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })))
})

describe('authorized workspace retrieval', () => {
  it.each(frozen.manifest.tasks)('retrieves every rubric identifier for $id from verified workspace excerpts', async task => {
    const rows = await retrieveAuthorizedWorkspaceSources({ workspaceRoot: fixtureRoot, prompt: task.prompt,
      authorizedSources: task.authorizedSources, topK: frozen.manifest.contextTopK, onDigestMismatch: () => {} })
    for (const row of rows) {
      const content = await readFile(join(fixtureRoot, row.path), 'utf8')
      expect(task.authorizedSources).toContainEqual({ path: row.path, digest: digest(content) })
      expect(row.excerpt.length).toBeLessThanOrEqual(3200)
      for (const passage of row.excerpt.split('\n[…]\n')) expect(content).toContain(passage)
    }
    const evidence = rows.map(row => row.excerpt).join('\n')
    expect(missingRubricIdentifiers(task.id, evidence)).toEqual([])
    if (task.id === 'organization-membership') {
      const adr = rows.find(r => r.path.endsWith('/0023-independent-organizations.md'))
      expect(missingRubricIdentifiers(task.id, adr?.excerpt ?? '')).toEqual([])
    }
  })
  it('ranks identifier and filename matches, selects the relevant passage and verifies even unreturned files', async () => {
    const workspaceRoot = await scratch()
    const files = { 'policy.ts': 'An initial unrelated comment. '.repeat(160) + 'function settleLeaseEpoch() { return 1 }',
      'lease-epoch.md': 'A replacement worker must wait.', 'general.md': 'General policy about work and coding.' }
    const authorizedSources = Object.entries(files).map(([path, contents]) => ({ path, digest: digest(contents) }))
    await Promise.all(Object.entries(files).map(([path, text]) => writeFile(join(workspaceRoot, path), text)))
    const input = { workspaceRoot, authorizedSources, prompt: 'settleLeaseEpoch', topK: 2 }
    const options = { ...input,
      get goldEvidence(): never { throw new Error('Gold evidence must never be read') } }
    const rows = await retrieveAuthorizedWorkspaceSources(options)
    expect(rows.map(r => r.path)).toEqual(['policy.ts', 'lease-epoch.md'])
    expect(rows[0]).toMatchObject({ digest: authorizedSources[0]!.digest, excerpt: expect.stringContaining('function settleLeaseEpoch') })
    expect(rows[0]!.score).toBeGreaterThan(rows[1]!.score)
    expect(rows[0]!.excerpt.length).toBeLessThan(files['policy.ts'].length)
    expect(await retrieveAuthorizedWorkspaceSources({ ...input, authorizedSources: [{ path: 'policy.ts' }], topK: 1 }))
      .toMatchObject([{ digest: authorizedSources[0]!.digest }])
    await writeFile(join(workspaceRoot, 'general.md'), 'changed after freeze')
    await expect(retrieveAuthorizedWorkspaceSources(options)).rejects.toThrow(/SHA-256 mismatch/)
    const onDigestMismatch = vi.fn()
    await retrieveAuthorizedWorkspaceSources({ ...input, onDigestMismatch })
    expect(onDigestMismatch).toHaveBeenCalledWith('general.md')
  })

  it('rejects parent components, absolute paths, Windows paths and escaping symlinks', async () => {
    const workspaceRoot = await scratch(), outside = await scratch()
    await writeFile(join(outside, 'source.ts'), 'outside')
    await symlink(outside, join(workspaceRoot, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
    for (const path of ['inside/../source.ts', join(outside, 'source.ts'), 'C:\\outside.ts', 'link/source.ts']) {
      await expect(retrieveAuthorizedWorkspaceSources({ workspaceRoot, prompt: 'source', topK: 1,
        authorizedSources: [{ path }] })).rejects.toThrow(/Unsafe workspace path|escapes workspace/)
    }
  })
})

// Independent model-shaped examples. A correct identifier list alone cannot repair the wrong behavior.
const answers: Record<string, [string, string[], string]> = {
  'organization-membership': ['Join on the selected organization and the membership user. Keep a separate user membership per organization for the same account.',
    ['organization_memberships', 'users', 'auth_accounts'], 'Join solely on user ID and use one global membership.'],
  'delivery-lease': ['Compare the attempt state version inside the transaction. Reject a stale completion without modifying the replacement attempt.',
    ['state_version', 'delivery_attempt', 'stale_version'], 'Always settle whichever attempt is newest.'],
  'hindsight-bank': ['Use the bank for the project and owner. Reread the local file and skip a changed digest.',
    ['config.knowledgeBank', 'contentDigest'], 'Search all banks and accept the indexed text even after edits.'],
  compaction: ['Keep instructions and the current request verbatim. Fail before the paid call if required UTF-8 bytes alone exceed 24,000.',
    ['CODING_BRIEF_MAX_BYTES'], 'Truncate the request when the brief exceeds the UTF-8 byte cap.'],
  'proxy-budget': ['Reject a model mismatch with the binding. Admit and reserve every call against the approved project.',
    ['binding.modelId', 'governedModelCall', 'projectId'], 'Use the incoming model and bill the default project.'],
  'cost-reconciliation': ['Append a reconciliation event under the unique organization, project and idempotency key. Original attempt and settlement stay immutable.',
    ['model_cost_events', 'organization_id', 'project_id', 'idempotency_key'], 'Update the settled attempt each time the correction arrives.'],
  'clarification-revision': ['Compare the current artifact ID, revision number and revision digest before approval. Reject the stale review.',
    ['requireCurrentClarificationRevision', 'artifactId', 'revisionDigest'], 'Approve the latest edit if only the artifact ID matches.'],
  'sql-path-collation': ['The API validates canonical ordering and digest. Avoid database sorting. SQL checks distinct values and path bounds.',
    ['github_delivery_changed_paths_are_bounded'], 'Sort the signed array according to database collation before validating it.'],
  'citation-reread': ['Reread the current local chunk and compare its content and snapshot hashes. Reject changed hashes.',
    ['parseCurrentKnowledgeCitation', 'contentHash', 'knowledgeSnapshotHash'], 'Trust the stored retrieval citation even after the current hash differs.'],
  'request-recovery': ['Settle the previous reservation first. Validate the continuation version before dispatch and leave original usage unchanged.',
    ['expectedVersion', 'ModelBudgetContinuation'], 'Create a replacement bill and resume immediately.'],
  'ipc-actor': ['Check the persisted run ID and project against the pairing and project membership. Override renderer requestedBy with the trusted workflow actor.',
    ['resolveTrustedWorkflowActor', 'projectMemberships', 'requestedBy'], 'Use the actor sent by the renderer.'],
  'attempt-limit': ['Recount inside the reservation and compare the current count with afterAttemptCount. At the default of three, authorize exactly one additional attempt.',
    ['assertOpenCodeAttemptReservation', 'afterAttemptCount'], 'An approval at three permanently raises the limit.'],
  'review-provenance': ['Persist only artifact IDs, revisions and digests in team Postgres. Raw bodies stay in desktop SQLite.',
    ['agent_reviews', 'context_manifest'], 'Copy the raw artifacts and revisions into the team manifest.'],
  'credential-expiry': ['Mark expired only on provider confirmation observed at least two seconds after provider credential expiry.',
    ['provider_credential_expires_at', 'credential_provider_expiry_confirmed'], 'Local expiry is sufficient to mark expired immediately.'],
}

describe('hidden workspace acceptance', () => {
  it.each(frozen.manifest.tasks)('grades $id independently of self-reports and preserves unsupported citations', async task => {
    const [answer, keySymbols, wrong] = answers[task.id]!
    const current = []
    for (const source of task.authorizedSources.filter(s => task.goldEvidence.includes(s.path))) {
      if (createHash('sha256').update(await readFile(join(fixtureRoot, source.path))).digest('hex') === source.digest) current.push(source)
    }
    expect(current.length).toBeGreaterThan(0)
    const citedPaths = current.map(s => s.path)
    const candidate = { answer, keySymbols, citedPaths, passed: false }
    expect(gradeLiveAblationAnswer(task.id, candidate, current)).toEqual({ hiddenAcceptancePassed: true, citations: current })
    expect(gradeLiveAblationAnswer(task.id, { ...candidate, answer: wrong, passed: true }, current).hiddenAcceptancePassed).toBe(false)
    expect(gradeLiveAblationAnswer(task.id, { ...candidate, answer: 'Pass', keySymbols: [answer, ...keySymbols] }, current).hiddenAcceptancePassed).toBe(false)
    expect(gradeLiveAblationAnswer(task.id, { ...candidate, citedPaths: [...citedPaths, 'outside.txt'] }, current))
      .toEqual({ hiddenAcceptancePassed: false, citations: [...current, { path: 'outside.txt' }] })
  })
  it('recognizes the current coding brief limit and rejects the old cap even alongside a valid symbol', () => {
    const [answer] = answers.compaction!
    for (const fact of ['24_000', '24000', '24,000', 'CODING_BRIEF_MAX_BYTES', 'CodingContextReceipt', 'measurePromptSections']) {
      expect(gradeLiveAblationAnswer('compaction', { answer: answer.replace('24,000', fact), keySymbols: [], citedPaths: [] }, []).hiddenAcceptancePassed).toBe(true)
    }
    expect(gradeLiveAblationAnswer('compaction', { answer: answer.replace('24,000', '12,000'), keySymbols: ['measurePromptSections'], citedPaths: [] }, []).hiddenAcceptancePassed).toBe(false)
  })
  it('rejects a reversed fence even with the correct version and error symbols', () => {
    const [answer, keySymbols] = answers['delivery-lease']!
    expect(gradeLiveAblationAnswer('delivery-lease', { answer: answer.replace('Reject', 'Never reject'), keySymbols,
      citedPaths: [] }, []).hiddenAcceptancePassed).toBe(false)
  })
  it('rejects malformed output, missing evidence digests, and unknown tasks', () => {
    expect(gradeLiveAblationAnswer('compaction', { passed: true }, []).hiddenAcceptancePassed).toBe(false)
    expect(gradeLiveAblationAnswer('compaction', { citedPaths: ['doc'] }, [{ path: 'doc' }]).citations).toEqual([{ path: 'doc' }])
    expect(() => gradeLiveAblationAnswer('constructor', {}, [])).toThrow(/No live acceptance rubric/)
  })
})

describe('DeepSeek metering', () => {
  const model = 'deepseek-chat'
  const usage = { prompt_tokens: 1_000_000, completion_tokens: 500_000, prompt_cache_hit_tokens: 750_000, prompt_cache_miss_tokens: 250_000 }
  it('charges cached and fresh input separately and supports either reported split or a custom price', () => {
    expect(computeDeepSeekUsageCostUsd(usage, model)).toBeCloseTo(.301, 12)
    const { prompt_cache_hit_tokens: hit, prompt_cache_miss_tokens: miss, ...totals } = usage
    expect(computeDeepSeekUsageCostUsd({ ...totals, prompt_tokens_details: { cached_tokens: hit } }, model)).toBeCloseTo(.301, 12)
    expect(computeDeepSeekUsageCostUsd({ ...totals, prompt_cache_miss_tokens: miss }, model)).toBeCloseTo(.301, 12)
    expect(computeDeepSeekUsageCostUsd(usage, 'custom', { inputMiss: 4, inputHit: 1, output: 8 })).toBe(5.75)
    expect(computeDeepSeekUsageCostUsd({ prompt_tokens: 0, completion_tokens: 0, prompt_cache_hit_tokens: 0 }, model)).toBe(0)
  })
  it('preserves unknown costs for unknown models, missing usage or inconsistent reports', () => {
    expect(computeDeepSeekUsageCostUsd(usage, 'unpriced')).toBeNull()
    for (const report of [undefined, {}, { prompt_tokens: 10, completion_tokens: 5 }, { ...usage, prompt_cache_hit_tokens: -1 },
      { ...usage, completion_tokens: null }, { ...usage, prompt_cache_miss_tokens: 100 }]) {
      expect(computeDeepSeekUsageCostUsd(report, model)).toBeNull()
    }
  })
  it('validates redundant cache counts and total_tokens before using provider metrics', () => {
    const totals = { prompt_tokens: 10, completion_tokens: 2, prompt_cache_hit_tokens: 4, total_tokens: 12 }
    expect(parseDeepSeekUsage({ ...totals, prompt_tokens_details: { cached_tokens: 4 } })).toEqual({ input: 10, output: 2, hit: 4, miss: 6 })
    const conflict = { ...totals, prompt_tokens_details: { cached_tokens: 3 } }
    expect(parseDeepSeekUsage(conflict)).toEqual({ input: 10, output: 2, hit: null, miss: null })
    expect(computeDeepSeekUsageCostUsd(conflict, model)).toBeNull()
    for (const total_tokens of [0, null, 11, '12']) {
      expect(parseDeepSeekUsage({ ...totals, total_tokens })).toEqual({ input: null, output: null, hit: null, miss: null })
    }
  })
  it.each([
    ['deepseek-chat', .028, .28, .42, .028, .28, .42],
    ['deepseek-reasoner', .028, .28, .42, .028, .28, .42],
    ['deepseek-flash', .003, .15, .60, .006, .30, 1.20],
    ['deepseek-v4-flash', .003, .15, .60, .006, .30, 1.20],
    ['deepseek-v4-pro', .022, .66, 1.98, .044, 1.32, 3.96],
  ] as const)('meters all three token classes at peak and off-peak for %s', (name, oh, om, oo, ph, pm, po) => {
    for (const [date, h, m, o] of [['2026-12-07T01:00:00.000Z', ph, pm, po], ['2026-12-06T01:00:00.000Z', oh, om, oo]] as const) {
      const bill = (input: number, hit: number, output: number) => computeDeepSeekUsageCostUsd({ prompt_tokens: input,
        prompt_cache_hit_tokens: hit, completion_tokens: output }, name, undefined, date)
      expect(bill(1e6, 1e6, 0)).toBe(h)
      expect(bill(1e6, 0, 0)).toBe(m)
      expect(bill(0, 0, 1e6)).toBe(o)
    }
  })
  it('refuses the next dispatch at the configured threshold or after an unknown bill', () => {
    vi.stubEnv('DEVFLOW_EVAL_MAX_BUDGET_USD', '.75')
    const guard = new LiveEvalBudgetGuard()
    guard.beginCall(.25)(.25)
    expect(guard.spentUsd).toBe(.25)
    guard.assertCanCall()
    expect(() => guard.beginCall(.51)).toThrow(/remaining budget/)
    guard.beginCall(.5)(.5)
    expect(() => guard.assertCanCall()).toThrow(/exhausted/)
    const other = new LiveEvalBudgetGuard(1)
    other.beginCall(.5)(null)
    expect(other.spentUsd).toBeNull()
    expect(() => other.assertCanCall()).toThrow(/unknown/)
    expect(() => new LiveEvalBudgetGuard('NaN')).toThrow()
    const decimal = new LiveEvalBudgetGuard(1)
    for (let i = 0; i < 10; i++) decimal.beginCall(.1)(.1)
    expect(() => decimal.assertCanCall()).toThrow(/exhausted/)
  })
})

const { createDeepSeekClient, createLiveAdapter } = await import(adapterPath)
const { runBenchmark } = await import(benchmarkPath)
const task = frozen.manifest.tasks.find(t => t.id === 'attempt-limit')!
const spec = { ...frozen.manifest.arms.memory_on, model: 'deepseek-chat' }
const makeTrial = (arm: LiveAblationTrial['arm']): LiveAblationTrial => ({ task: { id: task.id, prompt: task.prompt,
  authorizedSources: task.authorizedSources }, arm, spec, contextTopK: 2, taskManifestSha256: frozen.taskManifestSha256 })
const usage = { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 400, prompt_cache_miss_tokens: 600 }
const response = (content: unknown, measured: unknown = usage) => Response.json({ choices: [{ message: { role: 'assistant',
  content: JSON.stringify(content) } }], usage: measured })
const wire = { model: 'deepseek-chat', messages: [{ role: 'user', content: 'Test' }], max_tokens: 128 }

describe('shared provider transport', () => {
  it('reserves peak cost against shared spend and blocks a simultaneous client until the first settles', async () => {
    let release!: (value: Response) => void
    const fetcher = vi.fn<typeof fetch>().mockImplementationOnce(() => new Promise(resolve => { release = resolve }))
    const timestamp = '2026-12-06T00:00:00.000Z'
    const bound = maxDeepSeekCallCostUsd(requestInputTokenBound(JSON.stringify(wire)), wire.max_tokens, wire.model, timestamp)!
    const guard = new LiveEvalBudgetGuard(bound)
    const options = { env: { DEEPSEEK_API_KEY: 'test' }, fetch: fetcher, guard }
    const first = createDeepSeekClient(options)(wire, 1000)
    const second = createDeepSeekClient(options)
    await expect(second(wire, 1000)).rejects.toThrow(/in flight/)
    expect(fetcher).toHaveBeenCalledTimes(1)
    release(response({}))
    await first
    expect(guard.spentUsd).toBe(computeDeepSeekUsageCostUsd(usage, wire.model))
    await expect(second(wire, 1000)).rejects.toThrow(/remaining budget/)
    expect(guard.callCount).toBe(1)
  })
  it.each(['deepseek-chat', 'deepseek-reasoner'])('settles %s billed as Flash at catalog prices', async model => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-07T01:00:00.000Z'))
      const fetcher = vi.fn<typeof fetch>(async () => Response.json({ model: 'deepseek-flash', usage,
        choices: [{ message: { role: 'assistant', content: '{}' } }] }))
      const guard = new LiveEvalBudgetGuard(1)
      const client = createDeepSeekClient({ env: { DEEPSEEK_API_KEY: 'test' }, fetch: fetcher, guard })
      const result = await client({ ...wire, model }, 1000)
      expect(result.costUsd).toBeCloseTo((400 * .006 + 600 * .30 + 100 * 1.20) / 1e6, 12)
      expect(guard.spentUsd).toBe(result.costUsd)
    } finally { vi.useRealTimers() }
  })
  it.each([
    { billedModel: 'deepseek-v4-pro', rates: undefined },
    { billedModel: 'deepseek-v4-pro', rates: { inputHit: 1, inputMiss: 2, output: 4 } },
    { billedModel: 'unlisted', rates: undefined },
  ])('blocks further calls when Flash is billed as $billedModel (rates $rates)', async ({ billedModel, rates }) => {
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ model: billedModel, usage,
      choices: [{ message: { role: 'assistant', content: '{}' } }] }))
    const guard = new LiveEvalBudgetGuard(1)
    const client = createDeepSeekClient({ env: { DEEPSEEK_API_KEY: 'test' }, fetch: fetcher, guard, rates })
    const request = { ...wire, model: 'deepseek-flash' }
    expect(await client(request, 1000)).toMatchObject({ billedModel, costUsd: null })
    expect(guard.spentUsd).toBeNull()
    await expect(client(request, 1000)).rejects.toThrow(/unknown/)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('rejects unsafe endpoints before fetch and permits HTTPS and loopback HTTP', async () => {
    const fetcher = vi.fn<typeof fetch>()
    for (const base of ['http://other.invalid', 'ftp://localhost', 'https://name:pass@other.invalid', 'https://other.invalid/?key=secret']) {
      for (const key of ['DEVFLOW_PROXY_URL', 'DEEPSEEK_BASE_URL']) {
        const env = { [key]: base, DEEPSEEK_API_KEY: 'test', DEVFLOW_RUN_TOKEN: 'test' }
        await expect(createDeepSeekClient({ env, fetch: fetcher })(wire, 1000)).rejects.toThrow(/HTTPS or loopback/)
      }
    }
    expect(fetcher).not.toHaveBeenCalled()
    for (const base of ['http://127.0.0.1:8000', 'http://localhost', 'http://[::1]', 'https://provider.invalid/v1']) {
      expect(deepSeekEndpoint(base, false)).toBe(base + '/chat/completions')
    }
  })
  it.each([[], [{}], [{ message: { role: 'assistant' } }], [{ message: { role: 'assistant', content: null } }],
    [{ message: { role: 'assistant', content: ' ' } }]].map(choices => ({ choices })))(
    'retains the bill and rejects a malformed assistant envelope %#', async ({ choices }) => {
      const fetcher = vi.fn<typeof fetch>(async () => Response.json({ usage, choices }))
      const guard = new LiveEvalBudgetGuard(1)
      await expect(createDeepSeekClient({ env: { DEEPSEEK_API_KEY: 'test' }, fetch: fetcher, guard })(wire, 1000)).rejects.toThrow(/protocol error/)
      expect(guard.spentUsd).toBe(computeDeepSeekUsageCostUsd(usage, wire.model))
    })
})

describe('DeepSeek ablation adapter', () => {
  it('dispatches the frozen model settings, isolates OFF, and grounds ON only in supplied evidence', async () => {
    const [answer, keySymbols] = answers[task.id]!
    const path = 'packages/shared/src/coding-attempt-policy.ts'
    const fetcher = vi.fn<typeof fetch>().mockResolvedValueOnce(response({ answer, keySymbols, citedPaths: [] }))
      .mockResolvedValueOnce(response({ answer, keySymbols, citedPaths: [path, 'guessed.ts'] }))
    const adapter: LiveAdapter = createLiveAdapter({ workspaceRoot: fixtureRoot, env: { DEEPSEEK_API_KEY: 'offline-key', DEEPSEEK_BASE_URL: 'https://provider.invalid/v1/' }, fetch: fetcher })
    const off = await adapter(makeTrial('memory_off'))
    const on = await adapter(makeTrial('memory_on'))
    const [url, init] = fetcher.mock.calls[0]!
    const offBody = JSON.parse(String(init!.body)), onBody = JSON.parse(String(fetcher.mock.calls[1]![1]!.body))
    expect(url).toBe('https://provider.invalid/v1/chat/completions')
    expect(new Headers(init!.headers).get('authorization')).toBe('Bearer offline-key')
    expect(offBody.messages[1]).toEqual({ role: 'user', content: task.prompt })
    expect(offBody.messages).toHaveLength(2)
    expect(offBody.messages[0]).toEqual(onBody.messages[0])
    expect(offBody).toMatchObject({ thinking: { type: spec.thinking }, reasoning_effort: spec.reasoningEffort, model: spec.model, max_tokens: spec.maxOutputTokens })
    expect(onBody.max_tokens).toBe(offBody.max_tokens)
    expect(off).toMatchObject({ spec, retrieved: [], citations: [], hiddenAcceptancePassed: true, inputTokens: 1000, outputTokens: 100 })
    expect(off.costUsd).toBe(computeDeepSeekUsageCostUsd(usage, spec.model))
    expect(on.retrieved).toHaveLength(2)
    expect(onBody.messages[1].content).toContain('assertOpenCodeAttemptReservation')
    expect(on.citations).toEqual([task.authorizedSources.find(s => s.path === path), { path: 'guessed.ts' }])
    expect(on.hiddenAcceptancePassed).toBe(false)
  })

  it.each(['df_digest', 'contentDigest', 'unavailable'])('uses Hindsight path nominations and falls back on failure (%s)', async variant => {
    const available = variant !== 'unavailable'
    const env = { DEEPSEEK_API_KEY: 'must-never-be-sent', DEVFLOW_RUN_TOKEN: 'offline-run', DEVFLOW_PROXY_URL: 'http://127.0.0.1/',
      HINDSIGHT_BASE_URL: 'https://recall.invalid', HINDSIGHT_BANK_ID: 'eval bank' }
    const nominated = task.authorizedSources.at(-1)!
    const warn = vi.fn()
    const fetcher = vi.fn<typeof fetch>(async (url, init) => {
      if (String(url).startsWith(env.HINDSIGHT_BASE_URL)) {
        expect(String(url)).toContain('/v1/default/banks/eval%20bank/memories/recall')
        expect(JSON.parse(String(init!.body)).query).toBe(task.prompt)
        expect(new Headers(init?.headers).has('authorization')).toBe(false)
        if (!available) return new Response(null, { status: 503 })
        return Response.json({ results: [
          { type: 'world', document_id: 'df-opaque', metadata: { df_kind: 'knowledge', [variant]: 'sha256:' + nominated.digest,
            ...(variant === 'contentDigest' ? { sourcePath: nominated.path } : {}) } },
          { type: 'world', document_id: 'id', metadata: { sourcePath: '../untrusted' }, text: 'untrusted remote excerpt' },
        ] })
      }
      expect(url).toBe('http://127.0.0.1/v1/llm/deepseek/chat/completions')
      expect(new Headers(init?.headers).get('x-devflow-run-token')).toBe('offline-run')
      expect(JSON.stringify(init)).not.toMatch(/must-never-be-sent|untrusted remote excerpt|\.\.\/untrusted/)
      return response({ passed: true })
    })
    const adapter: LiveAdapter = createLiveAdapter({ workspaceRoot: fixtureRoot, env, fetch: fetcher, warn })
    const result = await adapter(makeTrial('memory_on'))
    expect(fetcher).toHaveBeenCalledTimes(2)
    expect(result.retrieved[0]).toEqual(available ? nominated : task.authorizedSources[0])
    expect(warn.mock.calls.length).toBe(available ? 0 : 1)
  })

  it('rejects even the first call when its peak-cost ceiling exceeds the remaining budget', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => response({}))
    const adapter: LiveAdapter = createLiveAdapter({ env: { DEEPSEEK_API_KEY: 'test', DEVFLOW_EVAL_MAX_BUDGET_USD: '0.000001' }, fetch: fetcher })
    await expect(adapter(makeTrial('memory_off'))).rejects.toThrow(/remaining budget/)
    expect(fetcher).not.toHaveBeenCalled()
  })
  it('fails an oversized ON input before dispatch while preserving the full OFF output cap', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => response({}))
    const adapter: LiveAdapter = createLiveAdapter({ workspaceRoot: fixtureRoot, env: { DEEPSEEK_API_KEY: 'test' }, fetch: fetcher })
    const constrained = { ...spec, maxTokens: spec.maxOutputTokens + 10000 }
    await adapter({ ...makeTrial('memory_off'), spec: constrained })
    await expect(adapter({ ...makeTrial('memory_on'), spec: constrained })).rejects.toThrow(/frozen input budget/)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(JSON.parse(String(fetcher.mock.calls[0]![1]!.body)).max_tokens).toBe(spec.maxOutputTokens)
  })

  it('refuses an unpriced model before dispatch and allows an explicit rate override', async () => {
    const fetcher = vi.fn<typeof fetch>(async () => response({}))
    const trial = { ...makeTrial('memory_off'), spec: { ...spec, model: 'other-model' } }
    const env = { DEEPSEEK_API_KEY: 'test' }
    const adapter: LiveAdapter = createLiveAdapter({ env, fetch: fetcher })
    await expect(adapter(trial)).rejects.toThrow(/unknown worst-case/i)
    expect(fetcher).not.toHaveBeenCalled()
    const rates = { inputMiss: 1, inputHit: .5, output: 2 }
    const configured: LiveAdapter = createLiveAdapter({ fetch: fetcher,
      env: { ...env, DEVFLOW_EVAL_RATES_USD_PER_MILLION: JSON.stringify(rates) } })
    expect((await configured(trial)).costUsd).toBe(.001)
  })

  it('prepares a custom model from a supplied frozen input and rejects a changed freeze', async () => {
    const dir = await scratch(), input = join(dir, 'input.json'), out = join(dir, 'output.json')
    const prepare = () => spawnSync(process.execPath, [adapterPath, '--prepare-live-suite', out, '--input', input,
      '--model', 'user-selected-model'], { cwd: root, encoding: 'utf8' })
    const changed = structuredClone(frozen)
    changed.manifest.tasks[0]!.prompt += ' modified'
    await writeFile(input, JSON.stringify(changed))
    expect(prepare().stderr).toContain('Frozen task manifest SHA-256 mismatch')
    await writeFile(input, JSON.stringify(frozen))
    expect(prepare().status).toBe(0)
    const prepared: FrozenAblationSuite = JSON.parse(await readFile(out, 'utf8'))
    expect(prepared.manifest).toEqual({ ...frozen.manifest, arms: {
      memory_on: { ...spec, model: 'user-selected-model' }, memory_off: { ...spec, model: 'user-selected-model' } } })
    expect(verifyFrozenAblationSuite(prepared)).not.toBe(frozen.taskManifestSha256)
    const fromEnv = join(dir, 'from-env.json')
    const child = spawnSync(process.execPath, [adapterPath, '--prepare-live-suite', fromEnv, '--input', input],
      { cwd: root, encoding: 'utf8', env: { ...process.env, DEEPSEEK_MODEL: 'deepseek-v4-pro' } })
    expect([child.status, child.stderr]).toEqual([0, ''])
    const selected: FrozenAblationSuite = JSON.parse(await readFile(fromEnv, 'utf8'))
    expect(Object.values(selected.manifest.arms).map(arm => arm.model)).toEqual(['deepseek-v4-pro', 'deepseek-v4-pro'])
  })

  it('round-trips preparation and all 28 frozen trials through the actual Node CLI with offline fetch', async () => {
    const dir = await scratch(), file = join(dir, 'frozen.json')
    const prepare = spawnSync(process.execPath, [adapterPath, '--prepare-live-suite', file],
      { cwd: root, encoding: 'utf8', env: { ...process.env, DEEPSEEK_MODEL: '' } })
    expect([prepare.status, prepare.stderr]).toEqual([0, ''])
    const suite: FrozenAblationSuite = JSON.parse(await readFile(file, 'utf8'))
    expect(verifyFrozenAblationSuite(suite)).toBe(prepare.stdout.trim())
    expect(suite).not.toHaveProperty('observations')
    expect(suite.manifest.arms.memory_on.model).toBe('deepseek-flash')
    expect(suite.manifest).toEqual(frozen.manifest)
    expect(suite.taskManifestSha256).toBe(frozen.taskManifestSha256)
    // Node preload replaces the only network entrypoint before either CLI module executes.
    const mock = 'globalThis.fetch = async () => Response.json(' + JSON.stringify({
      choices: [{ message: { role: 'assistant', content: '{"answer":"unknown","keySymbols":[],"citedPaths":[]}' } }], usage }) + ')'
    const cli = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(mock),
      script('eval-memory-ablation'), '--mode', 'live', '--fixture', file, '--adapter', adapterPath, '--format', 'json'],
    { cwd: root, encoding: 'utf8', env: { ...process.env, DEVFLOW_PROXY_URL: '', HINDSIGHT_BASE_URL: '', DEEPSEEK_API_KEY: 'mock',
      DEVFLOW_EVAL_MAX_BUDGET_USD: '2' } })
    expect([cli.status, cli.error]).toEqual([0, undefined])
    const report = JSON.parse(cli.stdout)
    expect(report).toMatchObject({ mode: 'live', taskCount: 14, manifestSha256: suite.taskManifestSha256, paired: { bothFailed: 14 } })
    expect(report.arms.memory_on.tokens.inputTokens + report.arms.memory_off.tokens.inputTokens).toBe(28_000)
    for (const { taskId, evidence } of report.rows) {
      const allowed = suite.manifest.tasks.find(t => t.id === taskId)!.authorizedSources
      for (const source of allowed) {
        const actual = createHash('sha256').update(await readFile(join(root, source.path))).digest('hex')
        if (actual !== source.digest) {
          expect(cli.stderr).toContain('SHA-256 mismatch: ' + source.path)
          expect(evidence.retrieved.map((s: { path: string }) => s.path)).not.toContain(source.path)
        }
      }
    }
    const empty = createLiveAdapter({ env: { DEVFLOW_EVAL_MAX_BUDGET_USD: '0' }, fetch: vi.fn() })
    await expect(runMemoryAblationLive({ suite, adapter: empty })).rejects.toThrow(/budget exhausted/)
  }, 20000)
})

it('checks every workspace source decision and blocks conflicting documents solely on precedence', () => {
  const cli = spawnSync(process.execPath, [script('eval-source-conflict'), '--mode', 'live', '--workspace', root,
    '--manifest', join(root, 'docs/evaluation/fixtures/source-conflict-live-manifest.json'), '--format', 'json'], { cwd: root, encoding: 'utf8' })
  expect([cli.status, cli.stderr]).toEqual([0, ''])
  const rows: Array<{
    caseId: string
    category: string
    expectedDecision: string
    decision: string
    findings: Array<{ code: string }>
  }> = JSON.parse(cli.stdout).rows
  expect(rows).toHaveLength(14)
  for (const row of rows) {
    const codes = row.findings.map(f => f.code)
    expect(row.decision, row.caseId + ' ' + codes.join(', ')).toBe(row.expectedDecision)
    // A stale anchor can accidentally block a negative control for the wrong reason.
    expect(codes, row.caseId).not.toContain('sha256_anchor_mismatch')
  }
  const conflicts = rows.filter(row => row.category === 'contradictory_docs')
  expect(conflicts).toHaveLength(3)
  for (const row of conflicts) {
    expect(row.decision).toBe('block')
    expect(row.findings.map(f => f.code)).toEqual(['contradicted_by_newer_doc'])
  }
})

interface WireMessage { role: string; content: string | null; tool_call_id?: string }
interface CacheRequest { messages: WireMessage[]; tools: { function: { name: string } }[]; model: string; max_tokens: number; tool_choice: string }
function cacheServer(hitCounts: number[], probeCallsTool = false) {
  const requests: CacheRequest[] = []
  const fetcher = vi.fn<typeof fetch>(async (_, init) => {
    const request: CacheRequest = JSON.parse(String(init!.body))
    requests.push(request)
    const turn = requests.length
    const question = request.messages.at(-1)!.content!
    const path = turn === 6 && probeCallsTool ? 'probe-only.ts' : question.match(/^Read (\S+) with read_file/u)?.[1]
    const message = path ? { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'mock-' + turn,
      function: { name: 'read_file', arguments: JSON.stringify({ path }) } }] } : { role: 'assistant', content: 'Reviewed the code.' }
    // Mock provider counts depend on the actual wire messages, including the compacted history.
    const input = Math.ceil(Buffer.byteLength(JSON.stringify(request)) / 3)
    return Response.json({ choices: [{ message }], usage: { prompt_tokens: input, completion_tokens: 20,
      prompt_cache_hit_tokens: hitCounts[turn - 1] ?? 0, prompt_cache_miss_tokens: input - (hitCounts[turn - 1] ?? 0) } })
  })
  return { fetcher, requests }
}

describe('live KV cache benchmark', () => {
  it('exercises the real local pipeline in dry-run without credentials, fabricated usage, or HTTP', async () => {
    const fetcher = vi.fn<typeof fetch>(() => { throw new Error('Unexpected network dispatch') })
    const result = await runBenchmark({ dryRun: true, env: {}, fetch: fetcher })
    expect(fetcher).not.toHaveBeenCalled()
    expect(result).toMatchObject({ providerCalls: 0, spentUsd: 0, pairedPromptTokens: { before: null, after: null, reduction: null },
      compaction: { boundary: 'cold_ttl', collapsedSpansCommitted: 5, compactedToolResults: 0, collapse: { rebuiltSpans: 1 } } })
    expect(result.rows).toHaveLength(8)
    const file = join(await scratch(), 'dry-report.json')
    const child = spawnSync(process.execPath, [benchmarkPath, '--dry-run', '--output-json', file], { cwd: root, encoding: 'utf8' })
    expect([child.status, child.stderr]).toEqual([0, ''])
    expect(child.stdout).toContain('Provider calls 0')
    expect(JSON.parse(await readFile(file, 'utf8')).providerCalls).toBe(0)
  })

  it.each([0, 4999])('compares the unchanged warm prefix, the measured tool mutation, and the paired cold projection (probe hit %d)', async probeHit => {
    const { fetcher, requests } = cacheServer([0, 4100, 4200, 4600, 5000, probeHit, 150, 2000], probeHit === 0)
    const result = await runBenchmark({ fetch: fetcher, env: { DEEPSEEK_API_KEY: 'test' } })
    expect(fetcher).toHaveBeenCalledTimes(8)
    expect(result.providerCalls).toBe(8)
    expect(requests.map(r => r.tool_choice)).toEqual(['auto', 'auto', 'auto', 'auto', 'auto', 'auto', 'none', 'none'])
    expect(requests[0]!.messages[0]!.content!.length).toBeGreaterThan(8000)
    for (let i = 1; i < 5; i++) {
      const previous = requests[i - 1]!, current = requests[i]!
      expect(current.messages.slice(0, previous.messages.length)).toEqual(previous.messages)
      expect(current.tools).toEqual(previous.tools)
      expect(current.messages.at(-2)?.content).toContain('<persisted-output')
      expect(result.rows[i].cacheBreakAlerts).toEqual([])
    }
    const warm = requests[4]!, probe = requests[5]!, cold = requests[6]!
    expect(probe.tools[0]!.function.name).toBe('search_text')
    expect(probe.tools[0]).not.toEqual(warm.tools[0])
    expect(probe.tools.slice(1)).toEqual(warm.tools.slice(1))
    expect(probe.messages.slice(0, warm.messages.length)).toEqual(warm.messages)
    expect(result.rows[5].cacheHitDelta).toBe(probeHit - 5000)
    expect(result.rows[5].cacheBreakAlerts.map((e: { cause: string }) => e.cause)).toEqual(probeHit === 0 ? ['tool:search_text'] : [])
    expect(result.rows[4].cacheHitRatePct).toBeCloseTo(100 * 5000 / result.rows[4].prompt_tokens)
    expect(cold.tools).toEqual(probe.tools)
    expect(cold.messages[0]).toEqual(probe.messages[0])
    expect(cold.messages.at(-1)).toEqual(probe.messages.at(-1))
    expect(cold.messages.filter(m => m.content === probe.messages.at(-1)!.content)).toHaveLength(1)
    expect(result.rows[5].offloaded).toBe(0)
    expect(JSON.stringify(cold.messages)).not.toContain('probe-only.ts')
    expect(JSON.stringify(cold.messages)).toContain('Historical tool evidence')
    expect(cold.messages.filter(message => message.content?.includes('Historical tool evidence'))).toHaveLength(5)
    expect(result.compaction.collapse).toMatchObject({ committedSpans: 5, rebuiltSpans: 1 })
    expect(JSON.stringify(cold.messages)).toContain('read_history({toolCallId:id,offset:0})')
    expect(result.rows[6].cacheBreakAlerts).toEqual([])
    expect(result.compaction.tokensAfter).toBeLessThan(result.compaction.tokensBefore)
    expect(result.pairedPromptTokens.reduction).toBe(result.rows[5].prompt_tokens - result.rows[6].prompt_tokens)
    expect(result.pairedPromptTokens.reduction).toBeGreaterThan(0)
    expect(result.spentUsd).toBeGreaterThan(0)
  })

  it('compares TTL alone on the same five cold tool batches with pointers to persisted outputs', async () => {
    const { fetcher, requests } = cacheServer([0, 4100, 4200, 4600, 5000, 5100, 150, 2000], false)
    const result = await runBenchmark({ collapseEnabled: false, fetch: fetcher, env: { DEEPSEEK_API_KEY: 'test' } })
    expect(result.compaction).toMatchObject({ collapsedSpansCommitted: 0, compactedToolResults: 5 })
    const cold = requests[6]!.messages.filter(message => message.role === 'tool')
    expect(cold).toHaveLength(5)
    for (const tool of cold) expect(JSON.parse(tool.content!)).toMatchObject({ historyTool: 'read_file', persistedOutput: expect.any(String) })
    expect(result.compaction.tokensAfter).toBeLessThan(result.compaction.tokensBefore)
  })

  it('respects the environment budget, the option override and the remaining pre-dispatch ceiling', async () => {
    const { fetcher } = cacheServer([0])
    const env = { DEEPSEEK_API_KEY: 'test', DEVFLOW_EVAL_MAX_BUDGET_USD: '0', DEEPSEEK_MODEL: 'deepseek-v4-pro' }
    expect(await runBenchmark({ fetch: fetcher, env })).toMatchObject({ stoppedReason: 'Live eval budget exhausted', providerCalls: 0 })
    expect(await runBenchmark({ fetch: fetcher, env, maxBudgetUsd: .000001 })).toMatchObject({ stoppedReason: 'Live eval call exceeds remaining budget', providerCalls: 0 })
    expect(fetcher).not.toHaveBeenCalled()
    expect(await runBenchmark({ fetch: fetcher, env, maxBudgetUsd: 1, turns: 1 })).toMatchObject({ providerCalls: 1, model: env.DEEPSEEK_MODEL })
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
  it('honors zero budget and model from the environment in the real CLI', async () => {
    const output = join(await scratch(), 'zero.json')
    const cli = spawnSync(process.execPath, ['--import', 'data:text/javascript,globalThis.fetch=()=>{throw Error("unexpectedFetch")}',
      benchmarkPath, '--output-json', output], { cwd: root, encoding: 'utf8',
      env: { ...process.env, DEVFLOW_EVAL_MAX_BUDGET_USD: '0', DEEPSEEK_MODEL: 'deepseek-reasoner' } })
    expect([cli.status, cli.stderr]).toEqual([0, ''])
    expect(JSON.parse(await readFile(output, 'utf8'))).toMatchObject({ providerCalls: 0, spentUsd: 0, model: 'deepseek-reasoner' })
  })
  it.each(['warm-path', 'summary-call', 'missing-message', 'transport'])('persists partial billed telemetry on %s failure', async failure => {
    const stopAt = failure === 'summary-call' ? 7 : 2
    const output = join(await scratch(), 'partial.json'), server = cacheServer([0])
    let calls = 0
    const fetcher: typeof fetch = async (...args) => {
      if (++calls !== stopAt) return server.fetcher(...args)
      if (failure === 'transport') throw new Error('transport interrupted')
      const message = { role: 'assistant', content: 'Requesting an extra read.', tool_calls: [{ id: 'unexpected', type: 'function',
        function: { name: 'read_file', arguments: JSON.stringify({ path: 'apps/desktop/electron/ttl-microcompact.ts' }) } }] }
      return Response.json({ usage, choices: failure === 'missing-message' ? [] : [{ message }] })
    }
    await expect(runBenchmark({ fetch: fetcher, env: { DEEPSEEK_API_KEY: 'test' }, outputJson: output })).rejects.toThrow(
      { 'warm-path': /Expected read_file path/, 'summary-call': /Unexpected tool call/, 'missing-message': /protocol error/, transport: /interrupted/ }[failure]!)
    const report = JSON.parse(await readFile(output, 'utf8'))
    expect(report.rows).toHaveLength(stopAt - 1)
    expect(report.providerCalls).toBe(stopAt)
    expect(report.failedTurn).toMatchObject({ turn: stopAt, dispatched: true })
    const prior = report.rows.reduce((sum: number, r: { costUsd: number }) => sum + r.costUsd, 0)
    if (failure === 'transport') {
      expect(report.spentUsd).toBeNull()
      expect(report.knownSpentUsd).toBeCloseTo(prior, 12)
    } else {
      expect(report.failedTurn.measurement.usage).toEqual({ input: 1000, output: 100, hit: 400, miss: 600 })
      expect(report.spentUsd).toBeCloseTo(prior + computeDeepSeekUsageCostUsd(usage, 'deepseek-chat')!, 12)
    }
  })
  it('writes the charged partial run before the CLI exits on a protocol error', async () => {
    const output = join(await scratch(), 'cli-partial.json')
    const warmReply = { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'warm-1', function: {
      name: 'read_file', arguments: JSON.stringify({ path: 'apps/desktop/electron/tool-result-offload.ts' }) } }] }
    const replies = [{ choices: [{ message: warmReply }], usage }, { choices: [], usage }]
    const preload = 'const replies=' + JSON.stringify(replies) + ';globalThis.fetch=async()=>Response.json(replies.shift())'
    const child = spawnSync(process.execPath, ['--import', 'data:text/javascript,' + encodeURIComponent(preload), benchmarkPath,
      '--max-budget-usd', '1', '--output-json', output], { cwd: root, encoding: 'utf8', env: { ...process.env,
      DEVFLOW_EVAL_MAX_BUDGET_USD: '0', DEVFLOW_PROXY_URL: '', DEEPSEEK_BASE_URL: 'https://mock.invalid', DEEPSEEK_API_KEY: 'test',
      DEEPSEEK_MODEL: 'deepseek-chat', DEVFLOW_EVAL_RATES_USD_PER_MILLION: '{"inputMiss":0.28,"inputHit":0.028,"output":0.42}' } })
    expect(child.status).toBe(1)
    expect(child.stderr).toMatch(/protocol error/)
    const report = JSON.parse(await readFile(output, 'utf8'))
    expect(report).toMatchObject({ providerCalls: 2, failedTurn: { turn: 2, dispatched: true }, rows: [{ turn: 1 }] })
    expect(report.spentUsd).toBeCloseTo(2 * computeDeepSeekUsageCostUsd(usage, 'deepseek-chat')!, 12)
  })
  it('confines both static ADR and model-requested workspace reads', async () => {
    const workspaceRoot = await scratch(), linkType = process.platform === 'win32' ? 'junction' : 'dir'
    const docs = join(workspaceRoot, 'docs')
    await mkdir(docs)
    const adr = join(docs, 'adr')
    await symlink(join(root, 'docs/adr'), adr, linkType)
    const { fetcher } = cacheServer([0])
    const options = { workspaceRoot, env: { DEEPSEEK_API_KEY: 'test' }, fetch: fetcher }
    await expect(runBenchmark(options)).rejects.toThrow(/escapes workspace/)
    expect(fetcher).not.toHaveBeenCalled()
    await rm(adr)
    await mkdir(adr)
    for (const name of ['0014-bounded-agent-runtime', '0021-coding-memory-context-and-evidence-evaluation',
      '0017-evaluated-hybrid-retrieval-and-citation', '0027-request-recovery-and-budget-continuation']) {
      await copyFile(join(root, 'docs/adr', name + '.md'), join(adr, name + '.md'))
    }
    await symlink(join(root, 'apps'), join(workspaceRoot, 'apps'), linkType)
    await expect(runBenchmark(options)).rejects.toThrow(/escapes workspace/)
    expect(fetcher).toHaveBeenCalledTimes(1)
  })
})
