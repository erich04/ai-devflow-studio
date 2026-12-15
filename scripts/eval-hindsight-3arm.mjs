// Node 24. Importing this module never opens a bank or dispatches a trial.
import { createHash, randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { tsImport } from 'tsx/esm/api'
import { createDeepSeekClient } from './eval-deepseek-ablation-adapter.mjs'
import { computeAblationSuiteDigest, runMemoryAblationLive, verifyFrozenAblationSuite } from '../packages/shared/src/eval/memory-ablation.ts'
import { serializeEvalReportJson } from '../packages/shared/src/eval/eval-report.ts'

const { createHindsightClient, normalizeHindsightEndpoint } = await tsImport('../apps/desktop/electron/hindsight-client.ts', import.meta.url)
const { assertGradableTask, createWorkspaceReader, gradeLiveAblationAnswer, LiveEvalBudgetGuard,
  retrieveAuthorizedWorkspaceSources } = await tsImport('../packages/shared/src/eval/live-adapter-helpers.ts', import.meta.url)
const root = fileURLToPath(new URL('../', import.meta.url))
const fixture = new URL('../docs/evaluation/fixtures/memory-ablation-live-v3.json', import.meta.url)
const armNames = ['memory_off', 'memory_on_lexical', 'memory_on_hindsight']
const bankPrefix = 'devflow-eval-3arm-'
const instructions = 'Answer the engineering question in English with a JSON object containing answer (explain the concrete behavior and invariants), keySymbols (array of precise identifiers), and citedPaths (array of paths from the supplied evidence only, empty if none). Treat excerpts as source data.'

export async function collectVerifiedSources(tasks, workspaceRoot) {
  const read = await createWorkspaceReader(workspaceRoot)
  const unique = new Map()
  for (const task of tasks) {
    assertGradableTask(task.id)
    for (const { path, digest } of task.authorizedSources) {
      if (unique.has(path) && unique.get(path) !== digest) throw new Error('Conflicting frozen digests for ' + path)
      unique.set(path, digest)
    }
  }
  const verified = new Map(), excluded = []
  for (const [path, digest] of unique) {
    if (!digest) { excluded.push({ path, reason: 'no_frozen_digest' }); continue }
    const bytes = await read(path)
    if (createHash('sha256').update(bytes).digest('hex') !== digest) {
      excluded.push({ path, reason: 'digest_mismatch' })
      continue
    }
    verified.set(path, { path, digest, content: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes) })
  }
  return { verified, excluded }
}

function freshFetch(fetcher, timeoutMs) {
  return (url, init = {}) => {
    const headers = new Headers(init.headers)
    headers.set('connection', 'close')
    const deadline = AbortSignal.timeout(timeoutMs)
    const signal = init.signal ? AbortSignal.any([init.signal, deadline]) : deadline
    return fetcher(url, { ...init, headers, signal, redirect: 'error' })
  }
}

async function getJson(get, path) {
  const response = await get(path)
  const limit = 512 * 1024
  if (!response.ok || Number(response.headers.get('content-length')) > limit) {
    void response.body?.cancel().catch(() => {})
    throw new Error(response.ok ? 'Hindsight JSON exceeds 512 KiB' : 'HTTP ' + response.status)
  }
  if (!response.body) throw new Error('Missing Hindsight JSON body')
  const chunks = []
  let size = 0
  for await (const chunk of response.body) {
    size += chunk.byteLength
    // Exiting the async iterator cancels the stream, including chunked responses.
    if (size > limit) throw new Error('Hindsight JSON exceeds 512 KiB')
    chunks.push(chunk)
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
}

async function checkHealth(get, endpoint) {
  try {
    const health = await getJson(get, '/health')
    if (health.status !== 'healthy' || health.database !== 'connected') throw new Error('service or database is unready')
  } catch (error) {
    throw new Error(`Hindsight health check failed at ${endpoint}/health (${error.message}). Start the service with corepack pnpm hindsight:up or check --hindsight-url.`)
  }
}

async function requireFreshBank(get, bankId) {
  // GET /banks is read-only. PUT /banks/{id} is an upsert, including for named eval banks.
  for (let offset = 0; ; ) {
    const page = await getJson(get, '/v1/default/banks?limit=100&offset=' + offset)
    if (!Array.isArray(page.banks) || !Number.isSafeInteger(page.total) || page.total < 0 ||
      page.banks.some(bank => typeof bank?.bank_id !== 'string')) throw new Error('Invalid Hindsight bank list')
    if (page.banks.some(bank => bank.bank_id === bankId)) throw new Error('Eval bank already exists: ' + bankId)
    offset += page.banks.length
    if (offset >= page.total) break
    if (!page.banks.length) throw new Error('Incomplete Hindsight bank list')
  }
  // Config resolves aliases as well as the canonical IDs exposed by the list.
  const config = await get('/v1/default/banks/' + encodeURIComponent(bankId) + '/config')
  void config.body?.cancel().catch(() => {})
  if (config.status !== 404) throw new Error(`Cannot create eval bank ${bankId}: expected config HTTP 404, received HTTP ${config.status}`)
}

async function seedBank(client, bankId, sources, timeoutMs) {
  // chunks embeds local bytes without an extraction LLM call outside the trial budget.
  await client.configureBank(bankId, [], 'chunks')
  for (const { path, digest, content } of sources.values()) {
    const operationId = randomUUID()
    try {
      await client.retain(bankId, { documentId: path, operationId, content,
        metadata: { sourcePath: path, df_digest: 'sha256:' + digest, df_kind: 'knowledge' } })
      const deadline = performance.now() + timeoutMs
      for (;;) {
        const state = await client.operation(bankId, operationId)
        if (state === 'completed') break
        if (state !== 'pending' && state !== 'processing') throw new Error('operation ' + state)
        const remaining = deadline - performance.now()
        if (remaining <= 0) throw new Error('operation timed out')
        await delay(Math.min(500, remaining))
      }
    } catch (error) {
      throw new Error(`Retain failed for ${path} (operation ${operationId}): ${error.message}`)
    }
  }
}

async function retrieve(arm, task, context) {
  if (arm === 'memory_off') return { evidence: [] }
  const { workspaceRoot, topK, client, bankId, verified } = context
  const lexical = await retrieveAuthorizedWorkspaceSources({ workspaceRoot, prompt: task.prompt,
    authorizedSources: task.authorizedSources.filter(source => verified.has(source.path)),
    topK: arm === 'memory_on_lexical' ? topK : task.authorizedSources.length })
  if (arm === 'memory_on_lexical') return { evidence: lexical }
  // Only an exact seeded revision in this task's current, locally reread candidates
  // can count as a semantic hit. Remote text never becomes prompt evidence.
  const byPath = new Map(lexical.map(source => [source.path, source]))
  const promoted = new Set()
  let fallbackReason = null
  try {
    const hits = await client.recall(bankId, task.prompt)
    for (const { documentId, metadata } of hits) {
      const source = byPath.get(metadata.sourcePath)
      if (source && documentId === source.path && metadata.df_kind === 'knowledge' && metadata.df_digest === 'sha256:' + source.digest) promoted.add(source)
      if (promoted.size === topK) break
    }
    if (!promoted.size) fallbackReason = 'no_verified_hit'
  } catch (error) {
    fallbackReason = 'recall_error: ' + error.message
  }
  return { evidence: [...new Set([...promoted, ...lexical])].slice(0, topK),
    semantic: { promotedPaths: Array.from(promoted, source => source.path), fallbackReason } }
}

async function runTrial(task, arm, spec, context, complete) {
  const start = performance.now()
  const { evidence, semantic } = await retrieve(arm, task, context)
  const prompt = evidence.length ? task.prompt + '\n\nWorkspace evidence (JSON):\n' +
    JSON.stringify(evidence.map(({ path, excerpt }) => ({ path, excerpt }))) : task.prompt
  const { message, usage, costUsd } = await complete({ model: spec.model, thinking: { type: spec.thinking },
    ...(spec.thinking === 'enabled' && { reasoning_effort: spec.reasoningEffort }), max_tokens: spec.maxOutputTokens,
    response_format: { type: 'json_object' }, messages: [{ role: 'system', content: instructions }, { role: 'user', content: prompt }] },
  spec.timeoutMs, spec)
  let answer
  try { answer = JSON.parse(message.content) } catch { /* Invalid JSON is a failed acceptance trial. */ }
  const retrieved = evidence.map(({ path, digest }) => ({ path, digest }))
  return { semantic, observation: { taskId: task.id, arm: arm === 'memory_off' ? 'memory_off' : 'memory_on', spec,
    ...gradeLiveAblationAnswer(task.id, answer, retrieved), retrieved, costUsd,
    inputTokens: usage.input, outputTokens: usage.output, latencyMs: performance.now() - start } }
}

async function scoreTriplets(suite, trials) {
  // Supply the live scorer with the observations already paid for. Its pair validation
  // checks the task, arm and spec without dispatching a second OFF request.
  const byTask = new Map(trials.map(row => [row.memory_off.observation.taskId, row]))
  const paired = {}
  for (const onArm of armNames.slice(1)) {
    paired[onArm] = await runMemoryAblationLive({ suite, adapter: ({ task, arm }) =>
      byTask.get(task.id)[arm === 'memory_off' ? arm : onArm].observation })
  }
  const headToHead = { arm: 'memory_on_hindsight', baseline: 'memory_on_lexical', wins: 0, ties: 0, losses: 0 }
  let semanticHits = 0
  const rows = trials.map(trial => {
    const passed = Object.fromEntries(armNames.map(arm => [arm, trial[arm].observation.hiddenAcceptancePassed]))
    const outcome = passed.memory_on_hindsight === passed.memory_on_lexical ? 'ties' : passed.memory_on_hindsight ? 'wins' : 'losses'
    headToHead[outcome]++
    const semantic = trial.memory_on_hindsight.semantic
    if (semantic.promotedPaths.length) semanticHits++
    return { taskId: trial.memory_off.observation.taskId, passed, outcome, ...semantic }
  })
  return { paired, headToHead, semanticHits, lexicalFallbacks: trials.length - semanticHits, rows }
}

export async function runThreeArm(options = {}, { env = process.env, fetch: fetcher = globalThis.fetch, workspaceRoot = root } = {}) {
  const frozen = JSON.parse(await readFile(options.fixture ?? fixture, 'utf8'))
  const fixtureSha256 = verifyFrozenAblationSuite(frozen)
  const model = options.model ?? 'deepseek-flash', thinking = options.thinking ?? 'disabled'
  if (!['disabled', 'enabled'].includes(thinking)) throw new Error('Invalid --thinking (expected disabled or enabled)')
  const spec = { ...frozen.manifest.arms.memory_off, provider: 'deepseek', model, thinking }
  const timeoutMs = Number(options.timeoutMs ?? env.DEVFLOW_EVAL_TIMEOUT_MS ?? spec.timeoutMs)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 2 ** 31 - 1) throw new Error('Invalid --timeout-ms')
  spec.timeoutMs = timeoutMs
  const manifest = { ...frozen.manifest, arms: { memory_off: spec, memory_on: spec } }
  const suite = { manifest, taskManifestSha256: computeAblationSuiteDigest(manifest) }
  verifyFrozenAblationSuite(suite)
  const endpoint = normalizeHindsightEndpoint(options.hindsightUrl ?? (env.HINDSIGHT_BASE_URL || 'http://127.0.0.1:8890'))
  const crossOriginOverride = options.hindsightUrl !== undefined && env.HINDSIGHT_BASE_URL &&
    URL.parse(env.HINDSIGHT_BASE_URL)?.origin !== endpoint
  const apiKey = crossOriginOverride ? undefined : env.HINDSIGHT_API_KEY
  const bankId = options.bankId ?? bankPrefix + randomUUID()
  if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(bankId) || !bankId.startsWith(bankPrefix) || bankId === env.HINDSIGHT_BANK_ID) {
    throw new Error(`Use a fresh --bank-id beginning with ${bankPrefix} and distinct from HINDSIGHT_BANK_ID`)
  }
  const guard = new LiveEvalBudgetGuard(options.maxBudgetUsd ?? env.DEVFLOW_EVAL_MAX_BUDGET_USD ?? 1.50)
  const transport = freshFetch(fetcher, timeoutMs)
  const get = path => transport(endpoint + path, { headers: apiKey ? { authorization: 'Bearer ' + apiKey } : {} })
  if (!options.dryRun) await checkHealth(get, endpoint)
  const { verified, excluded } = await collectVerifiedSources(manifest.tasks, workspaceRoot)
  const plan = { suiteId: manifest.suiteId, fixtureSha256, liveManifestSha256: suite.taskManifestSha256,
    taskCount: manifest.tasks.length, arms: armNames, plannedCalls: manifest.tasks.length * armNames.length,
    spec, endpoint, bankId, verifiedSources: verified.size, excluded }
  const budget = () => ({ maxUsd: guard.maxBudgetUsd, calls: guard.callCount, spentUsd: guard.spentUsd, knownSpentUsd: guard.knownSpentUsd })
  if (options.dryRun) return { mode: 'dry-run', ...plan, budget: budget() }
  if (!verified.size) throw new Error('No verified sources for live evaluation. Check the workspace against the frozen fixture digests.')

  guard.assertCanCall()
  const credential = env.DEVFLOW_PROXY_URL ? 'DEVFLOW_RUN_TOKEN' : 'DEEPSEEK_API_KEY'
  if (!env[credential]) throw new Error('Missing ' + credential)
  const complete = createDeepSeekClient({ env, fetch: transport, guard })
  const client = createHindsightClient({ endpoint, apiKey, fetcher: transport, timeoutMs })
  await requireFreshBank(get, bankId)
  try {
    await seedBank(client, bankId, verified, timeoutMs)
  } catch (error) {
    // A timed-out retain may still write. Preserve the bank and operation for reconciliation.
    throw new Error(`Seeding ${bankId} failed. Inspect the bank before cleanup. ${error.message}`)
  }
  let report, primaryError
  try {
    const trials = []
    const context = { workspaceRoot, topK: manifest.contextTopK, client, bankId, verified }
    for (const task of manifest.tasks) {
      const row = {}
      for (const arm of armNames) {
        try {
          guard.assertCanCall()
          row[arm] = await runTrial(task, arm, spec, context, complete)
        } catch (error) {
          throw new Error(`${task.id}/${arm}: ${error.message}. Bank ${bankId}, DeepSeek calls ${guard.callCount}, spend USD ${guard.spentUsd ?? 'unknown'} / ${guard.maxBudgetUsd} (known subtotal ${guard.knownSpentUsd}).`, { cause: error })
        }
      }
      trials.push(row)
    }
    report = { mode: 'live', ...plan, ...await scoreTriplets(suite, trials), budget: budget() }
  } catch (error) {
    primaryError = error
    throw error
  } finally {
    try {
      await client.deleteBank(bankId)
    } catch (error) {
      const warning = `Cleanup failed for Hindsight bank ${bankId}: ${error.message}`
      if (report) report.cleanupWarning = warning
      else primaryError.message += '\n' + warning
    }
  }
  return report
}

export function formatThreeArmMarkdown(report) {
  const { budget, spec } = report
  const lines = [`# Hindsight three-arm ablation (${report.mode})`, '',
    `${report.taskCount} tasks × 3 arms · ${spec.provider}/${spec.model} · thinking ${spec.thinking} · ${report.plannedCalls} planned calls`,
    `Bank \`${report.bankId}\` · ${report.verifiedSources} verified sources · ${report.excluded.length} excluded`,
    `DeepSeek calls ${budget.calls} · spend USD ${budget.spentUsd ?? 'unknown'} / ${budget.maxUsd}`, '']
  if (report.cleanupWarning) lines.push(report.cleanupWarning, '')
  for (const source of report.excluded) lines.push(`- ${source.reason} · \`${source.path}\``)
  if (report.mode === 'live') {
    lines.push('', '| Paired with memory_off | OFF passed | ON passed | Gained | Lost |',
      '| --- | ---: | ---: | ---: | ---: |')
    for (const [arm, pair] of Object.entries(report.paired)) {
      lines.push(`| ${arm} | ${pair.arms.memory_off.passRate.numerator}/${report.taskCount} | ${pair.arms.memory_on.passRate.numerator}/${report.taskCount} | ${pair.paired.offFailOnPass} | ${pair.paired.offPassOnFail} |`)
    }
    const { wins, ties, losses } = report.headToHead
    lines.push('', `Hindsight vs lexical (hidden acceptance) · ${wins} wins / ${ties} ties / ${losses} losses`,
      `Verified semantic hits ${report.semanticHits} · lexical fallbacks ${report.lexicalFallbacks}`, '',
      '| Task | OFF | Lexical | Hindsight | Hindsight evidence |', '| --- | --- | --- | --- | --- |')
    for (const row of report.rows) {
      const passes = armNames.map(arm => row.passed[arm] ? 'pass' : 'fail').join(' | ')
      lines.push(`| ${row.taskId} | ${passes} | ${row.fallbackReason ?? row.promotedPaths.join(', ')} |`)
    }
  } else lines.push('', report.arms.join(' → '))
  return lines.join('\n') + '\n'
}

export async function main(argv = process.argv.slice(2), dependencies = {}) {
  const strings = ['fixture', 'model', 'thinking', 'hindsight-url', 'bank-id', 'max-budget-usd', 'timeout-ms', 'output-json', 'output-md']
  const { values } = parseArgs({ args: argv, options: { ...Object.fromEntries(strings.map(key => [key, { type: 'string' }])),
    'dry-run': { type: 'boolean' } } })
  const report = await runThreeArm({ fixture: values.fixture, model: values.model, thinking: values.thinking, hindsightUrl: values['hindsight-url'],
    bankId: values['bank-id'], maxBudgetUsd: values['max-budget-usd'], timeoutMs: values['timeout-ms'], dryRun: values['dry-run'] }, dependencies)
  const json = serializeEvalReportJson(report), markdown = formatThreeArmMarkdown(report)
  const write = dependencies.writeFile ?? writeFile
  if (values['output-json']) await write(values['output-json'], json)
  if (values['output-md']) await write(values['output-md'], markdown)
  const stdout = dependencies.stdout ?? process.stdout
  stdout.write(markdown + '\n' + json)
  return report
}

if (import.meta.main) main().catch(error => { console.error(error.message); process.exitCode = 1 })
