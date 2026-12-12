import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { tsImport } from 'tsx/esm/api'
import { createDeepSeekClient } from './eval-deepseek-ablation-adapter.mjs'

const load = path => tsImport(path, import.meta.url)
const [{ offloadToolResults }, { applyTtlMicrocompact }, { ContextCollapseEngine }, { PromptCacheBreakDetector },
  { validateNativeHistory }, { LiveEvalBudgetGuard, createWorkspaceReader }] = await Promise.all([
  load('../apps/desktop/electron/tool-result-offload.ts'), load('../apps/desktop/electron/ttl-microcompact.ts'),
  load('../apps/desktop/electron/context-collapse.ts'), load('../apps/desktop/electron/prompt-cache-break-detector.ts'),
  load('../packages/shared/src/native-conversation-protocol.ts'), load('../packages/shared/src/eval/live-adapter-helpers.ts'),
])

const paths = ['tool-result-offload', 'context-collapse', 'ttl-microcompact', 'prompt-cache-break-detector', 'context-collapse']
  .map(name => name === 'context-collapse' ? 'packages/shared/src/node/context-collapse.ts' : 'apps/desktop/electron/' + name + '.ts')
const allowedPaths = [...new Set(paths)]
const root = fileURLToPath(new URL('../', import.meta.url))
const session = 'devflow-live-prefix-review'
const cacheTtlMs = 300_000

function tool(name, description, properties) {
  return { type: 'function', function: { name, description, parameters: { type: 'object', properties,
    required: Object.keys(properties), additionalProperties: false } } }
}
const pathArg = { type: 'string', enum: allowedPaths }
const warmTools = [
  tool('search_text', 'Find literal text in a benchmark source file.', { path: pathArg, query: { type: 'string' } }),
  tool('read_file', 'Read one benchmark source file.', { path: pathArg }),
]
const probeTools = structuredClone(warmTools)
probeTools[0].function.parameters.properties.query.description = 'Match this case-sensitive literal in the file.'

async function staticInstructions(readSource) {
  // Real, stable coding policies give the provider a several-thousand-token shared prefix.
  const documents = await Promise.all(['0014-bounded-agent-runtime', '0021-coding-memory-context-and-evidence-evaluation',
    '0017-evaluated-hybrid-retrieval-and-citation', '0027-request-recovery-and-budget-continuation']
    .map(async name => (await readSource('docs/adr/' + name + '.md')).toString('utf8')))
  return ['Review the desktop coding runtime. Use the requested workspace tool exactly once on inspection turns. ' +
    'Answer summary questions in two sentences, citing the code you inspected. ' +
    'The following workspace ADRs are reference material.', ...documents].join('\n\n')
}

async function closeToolCalls(message, expectedPath, storageDir, readSource) {
  const calls = message.tool_calls ?? []
  const call = calls[0]
  if (calls.length !== 1 || call.function.name !== 'read_file') throw new Error('Expected one read_file call for ' + expectedPath)
  const args = JSON.parse(call.function.arguments)
  if (args?.path !== expectedPath || Object.keys(args).length !== 1) throw new Error('Expected read_file path ' + expectedPath)
  const content = (await readSource(expectedPath)).toString('utf8')
  const stored = await offloadToolResults(session, [{ name: 'read_file', toolCallId: call.id, content }],
    { storageDir, thresholds: { read_file: 4096 }, previewBytes: 3584 })
  return { messages: stored.map(o => ({ role: 'tool', tool_call_id: o.toolCallId, content: o.content })),
    offloaded: stored.filter(o => o.ref).length }
}

function dryReply(turn) {
  if (turn > 5) return { role: 'assistant', content: 'Offline summary placeholder.' }
  return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'dry-' + turn,
    function: { name: 'read_file', arguments: JSON.stringify({ path: paths[turn - 1] }) } }] }
}

export async function runBenchmark({ dryRun = false, env = process.env, model = env.DEEPSEEK_MODEL || 'deepseek-chat',
  turns = 8, collapseEnabled = true, maxBudgetUsd = env.DEVFLOW_EVAL_MAX_BUDGET_USD ?? 0.50, workspaceRoot = root, outputJson,
  proxyUrl = env.DEVFLOW_PROXY_URL, fetch: fetcher = globalThis.fetch, rates, onTurn = () => {} } = {}) {
  if (!Number.isSafeInteger(turns) || turns < 1) throw new RangeError('Expected a positive --turns')
  const guard = new LiveEvalBudgetGuard(maxBudgetUsd)
  const complete = createDeepSeekClient({ env: { ...env, DEVFLOW_PROXY_URL: proxyUrl }, fetch: fetcher, guard, rates })
  const engine = new ContextCollapseEngine({ enabled: collapseEnabled })
  const detector = new PromptCacheBreakDetector({ cacheTtlMs })
  const directory = await mkdtemp(join(tmpdir(), 'devflow-live-cache-'))
  const rows = []
  let history = [], receipt = null, pendingFold = Promise.resolve(), stoppedReason = null, report
  let turn = 0, callsBeforeTurn = 0, measurement = null, failedTurn = null
  try {
    const readSource = await createWorkspaceReader(workspaceRoot)
    const system = await staticInstructions(readSource)
    for (turn = 1; turn <= turns; turn++) {
      measurement = null
      callsBeforeTurn = guard.callCount
      if (!dryRun) guard.assertCanCall()
      const warm = turn <= 5, probe = turn === 6, commit = turn === 7
      const tools = warm ? warmTools : probeTools
      const question = warm ? 'Read ' + paths[turn - 1] + ' with read_file to inspect the runtime evidence for this review.'
        : turn <= 7 ? 'Using the inspected code, summarize when the host can replace a tool result and how it attributes a cache break. Answer without calling tools.'
        : 'Which information survives the cold-boundary projection? Explain using the earlier evidence. Answer without calling tools.'
      if (commit) {
        await pendingFold
        // Repeat the probe question on compacted history with tool calls disabled.
        const compacted = applyTtlMicrocompact(history, cacheTtlMs, { cacheTtlMs, keepRecentToolResults: 0 }, engine)
        history = compacted.messages
        receipt = compacted.receipt
      }
      const messages = [...history, { role: 'user', content: question }]
      validateNativeHistory(messages)
      const body = { model, messages: [{ role: 'system', content: system }, ...messages], tools, tool_choice: warm || probe ? 'auto' : 'none',
        thinking: { type: 'disabled' }, max_tokens: 512 }
      const snapshot = detector.recordPreCall(session, { model, system, tools: tools.map(t => ({ name: t.function.name, schema: t })),
        prefixMessages: history, expectedCompaction: commit, cacheTtlExpired: commit })
      // Only closed work available at dispatch is scheduled. It folds concurrently
      // with the provider call, leaving the sent history byte-for-byte intact.
      if (warm) pendingFold = Promise.all([pendingFold, engine.schedule(history)])
      let message, costUsd = null, usage = { input: null, hit: null, miss: null, output: null }
      if (dryRun) message = dryReply(turn)
      else ({ message, usage, costUsd } = await complete(body, 180_000, { onUsage: m => { measurement = m } }))
      const event = detector.evaluatePostCall(session, snapshot, usage.hit ?? undefined)
      let offloaded = 0
      if (!probe) {
        if (!warm && message.tool_calls?.length) throw new Error('Unexpected tool call on summary turn ' + turn)
        const assistant = { role: 'assistant', content: message.content ?? null,
          ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}) }
        const pending = [...messages, assistant]
        validateNativeHistory(pending, true)
        const results = warm ? await closeToolCalls(assistant, paths[turn - 1], directory, readSource)
          : { messages: [], offloaded: 0 }
        history = [...pending, ...results.messages]
        validateNativeHistory(history)
        offloaded = results.offloaded
      }
      const priorHit = rows.at(-1)?.prompt_cache_hit_tokens
      const row = { turn, phase: warm ? 'A' : probe ? 'B' : 'C', toolChoice: body.tool_choice, prompt_tokens: usage.input,
        prompt_cache_hit_tokens: usage.hit, prompt_cache_miss_tokens: usage.miss, completion_tokens: usage.output,
        cacheHitRatePct: usage.input && usage.hit !== null ? 100 * usage.hit / usage.input : null,
        cacheHitDelta: priorHit != null && usage.hit !== null ? usage.hit - priorHit : null,
        cacheBreakAlerts: event ? [event] : [], offloaded, costUsd }
      rows.push(row)
      onTurn(row)
    }
  } catch (error) {
    stoppedReason = error.message
    if (error.code !== 'LIVE_EVAL_BUDGET_EXCEEDED') {
      failedTurn = { turn, dispatched: guard.callCount > callsBeforeTurn, measurement }
      throw error
    }
  } finally {
    const before = rows[5]?.prompt_tokens ?? null, after = rows[6]?.prompt_tokens ?? null
    report = { mode: dryRun ? 'dry-run' : 'live', model, collapseEnabled, providerCalls: guard.callCount, spentUsd: guard.spentUsd,
      knownSpentUsd: guard.knownSpentUsd, stoppedReason, failedTurn, rows, simulatedTtlGapMs: receipt ? cacheTtlMs : null,
      compaction: receipt, pairedPromptTokens: { before, after, reduction: before === null || after === null ? null : before - after } }
    try {
      if (outputJson) await writeFile(outputJson, JSON.stringify(report, null, 2) + '\n')
    } finally {
      try { await pendingFold } finally { await rm(directory, { recursive: true, force: true }) }
    }
  }
  return report
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, 'ttl-only': { type: 'boolean' }, model: { type: 'string' },
      turns: { type: 'string', default: '8' }, 'max-budget-usd': { type: 'string' },
      'proxy-url': { type: 'string' }, 'output-json': { type: 'string' } } })
    const display = n => n ?? '—'
    console.log('# DeepSeek cache benchmark (' + (values['dry-run'] ? 'dry-run' : 'live') + ')\n')
    console.log('| Turn | Phase | Prompt | Cache hit | Cache miss | Hit % | Hit delta | Cache break alerts |')
    console.log('|---:|:---:|---:|---:|---:|---:|---:|---|')
    const report = await runBenchmark({ dryRun: values['dry-run'], collapseEnabled: !values['ttl-only'], model: values.model, turns: Number(values.turns),
      maxBudgetUsd: values['max-budget-usd'], proxyUrl: values['proxy-url'], outputJson: values['output-json'], onTurn(r) {
        console.log('| ' + [r.turn, r.phase, r.prompt_tokens, r.prompt_cache_hit_tokens, r.prompt_cache_miss_tokens,
          r.cacheHitRatePct?.toFixed(2), r.cacheHitDelta, r.cacheBreakAlerts.map(e => e.cause).join(', ') || '0'].map(display).join(' | ') + ' |')
      } })
    const { before, after, reduction } = report.pairedPromptTokens
    console.log('\nProvider calls ' + report.providerCalls + '. Spend (USD) ' + (report.spentUsd ?? 'unknown') + '.')
    if (report.compaction) console.log('Simulated cold TTL: committed ' + report.compaction.collapsedSpansCommitted +
      ' spans and microcompacted ' + report.compaction.compactedToolResults + ' tool results.\nPaired provider prompt tokens: ' +
      display(before) + ' → ' + display(after) + ' (reduction ' + display(reduction) + ').')
    if (report.stoppedReason) console.log(report.stoppedReason)
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
