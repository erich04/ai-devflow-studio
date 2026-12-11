import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { tsImport } from 'tsx/esm/api'
import { createDeepSeekClient } from './eval-deepseek-ablation-adapter.mjs'

const load = path => tsImport(path, import.meta.url)
const [{ offloadToolResults }, { applyTtlMicrocompact }, { ContextCollapseEngine }, { PromptCacheBreakDetector },
  { validateNativeHistory }, { LiveEvalBudgetGuard }] = await Promise.all([
  load('../apps/desktop/electron/tool-result-offload.ts'), load('../apps/desktop/electron/ttl-microcompact.ts'),
  load('../apps/desktop/electron/context-collapse.ts'), load('../apps/desktop/electron/prompt-cache-break-detector.ts'),
  load('../packages/shared/src/native-conversation-protocol.ts'), load('../packages/shared/src/eval/live-adapter-helpers.ts'),
])

const paths = ['tool-result-offload', 'context-collapse', 'ttl-microcompact', 'prompt-cache-break-detector', 'context-collapse']
  .map(name => 'apps/desktop/electron/' + name + '.ts')
const allowedPaths = [...new Set(paths)]
const root = new URL('../', import.meta.url)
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

async function staticInstructions() {
  // Real, stable coding policies give the provider a several-thousand-token shared prefix.
  const documents = await Promise.all(['0014-bounded-agent-runtime', '0021-coding-memory-context-and-evidence-evaluation',
    '0017-evaluated-hybrid-retrieval-and-citation', '0027-request-recovery-and-budget-continuation']
    .map(name => readFile(new URL('docs/adr/' + name + '.md', root), 'utf8')))
  return ['Review the desktop coding runtime. Use the requested workspace tool exactly once on inspection turns. ' +
    'Answer summary questions in two sentences, citing the code you inspected. ' +
    'The following workspace ADRs are reference material.', ...documents].join('\n\n')
}

async function closeToolCalls(message, storageDir) {
  const calls = message.tool_calls ?? []
  const outputs = []
  for (const call of calls) {
    const { name, arguments: raw } = call.function
    const { path, query } = JSON.parse(raw)
    if (!allowedPaths.includes(path) || !['read_file', 'search_text'].includes(name)) throw new Error('Tool call outside benchmark scope')
    let content = await readFile(new URL(path, root), 'utf8')
    if (name === 'search_text') {
      if (typeof query !== 'string' || !query) throw new Error('Expected literal search text')
      content = content.split('\n').filter(line => line.includes(query)).join('\n')
    }
    outputs.push({ name, toolCallId: call.id, content })
  }
  const stored = await offloadToolResults(session, outputs, { storageDir, thresholds: { read_file: 4096, search_text: 4096 }, previewBytes: 3584 })
  return { messages: stored.map(o => ({ role: 'tool', tool_call_id: o.toolCallId, content: o.content })),
    offloaded: stored.filter(o => o.ref).length }
}

function dryReply(turn) {
  if (turn > 5) return { role: 'assistant', content: 'Offline summary placeholder.' }
  return { role: 'assistant', content: null, tool_calls: [{ type: 'function', id: 'dry-' + turn,
    function: { name: 'read_file', arguments: JSON.stringify({ path: paths[turn - 1] }) } }] }
}

export async function runBenchmark({ dryRun = false, model = 'deepseek-chat', turns = 8, maxBudgetUsd = 0.5,
  env = process.env, proxyUrl = env.DEVFLOW_PROXY_URL, fetch: fetcher = globalThis.fetch, rates, onTurn = () => {} } = {}) {
  if (!Number.isSafeInteger(turns) || turns < 1) throw new RangeError('Expected a positive --turns')
  const guard = new LiveEvalBudgetGuard(maxBudgetUsd)
  const complete = createDeepSeekClient({ env: { ...env, DEVFLOW_PROXY_URL: proxyUrl }, fetch: fetcher, guard, rates })
  const system = await staticInstructions()
  const engine = new ContextCollapseEngine({ enabled: true })
  const detector = new PromptCacheBreakDetector({ cacheTtlMs })
  const directory = await mkdtemp(join(tmpdir(), 'devflow-live-cache-'))
  const rows = []
  let history = [], receipt = null, pendingFold = Promise.resolve(), stoppedReason = null
  try {
    for (let turn = 1; turn <= turns; turn++) {
      if (!dryRun) {
        try { guard.assertCanCall() } catch (error) { stoppedReason = error.message; break }
      }
      const warm = turn <= 5, probe = turn === 6, commit = turn === 7
      const tools = warm ? warmTools : probeTools
      const question = warm ? 'Read ' + paths[turn - 1] + ' with read_file to inspect the runtime evidence for this review.'
        : turn <= 7 ? 'Using the inspected code, summarize when the host can replace a tool result and how it attributes a cache break. Answer without calling tools.'
        : 'Which information survives the cold-boundary projection? Explain using the earlier evidence. Answer without calling tools.'
      if (commit) {
        await pendingFold
        // Turn 6 was a measurement on a copy. Reissue exactly that request after the
        // simulated TTL boundary. Leave the latest closed batch for TTL pointer replacement.
        const compacted = applyTtlMicrocompact(history, cacheTtlMs, { cacheTtlMs, keepRecentToolResults: 0 }, engine)
        history = compacted.messages
        receipt = compacted.receipt
      }
      const messages = [...history, { role: 'user', content: question }]
      validateNativeHistory(messages)
      const body = { model, messages: [{ role: 'system', content: system }, ...messages], tools, tool_choice: 'auto',
        thinking: { type: 'disabled' }, max_tokens: 512 }
      const snapshot = detector.recordPreCall(session, { model, system, tools: tools.map(t => ({ name: t.function.name, schema: t })),
        prefixMessages: history, expectedCompaction: commit, cacheTtlExpired: commit })
      // Only closed work available at dispatch is scheduled. It folds concurrently
      // with the provider call, leaving the sent history byte-for-byte intact.
      if (warm) pendingFold = Promise.all([pendingFold, engine.schedule(history)])
      let message, costUsd = null, usage = { input: null, hit: null, miss: null, output: null }
      if (dryRun) message = dryReply(turn)
      else ({ message, usage, costUsd } = await complete(body, 180_000))
      const event = detector.evaluatePostCall(session, snapshot, usage.hit ?? undefined)
      if (message?.role !== 'assistant') throw new Error('Missing DeepSeek assistant message on turn ' + turn)
      let offloaded = 0
      if (!probe) {
        if (warm && !message.tool_calls?.length) throw new Error('Missing requested workspace tool call on warm turn ' + turn)
        const assistant = { role: 'assistant', content: message.content ?? null,
          ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}) }
        const pending = [...messages, assistant]
        validateNativeHistory(pending, true)
        const results = await closeToolCalls(assistant, directory)
        history = [...pending, ...results.messages]
        validateNativeHistory(history)
        offloaded = results.offloaded
      }
      const priorHit = rows.at(-1)?.prompt_cache_hit_tokens
      const row = { turn, phase: warm ? 'A' : probe ? 'B' : 'C', prompt_tokens: usage.input,
        prompt_cache_hit_tokens: usage.hit, prompt_cache_miss_tokens: usage.miss, completion_tokens: usage.output,
        cacheHitRatePct: usage.input && usage.hit !== null ? 100 * usage.hit / usage.input : null,
        cacheHitDelta: priorHit != null && usage.hit !== null ? usage.hit - priorHit : null,
        cacheBreakAlerts: event ? [event] : [], offloaded, costUsd }
      rows.push(row)
      onTurn(row)
    }
    const before = rows[5]?.prompt_tokens ?? null, after = rows[6]?.prompt_tokens ?? null
    return { mode: dryRun ? 'dry-run' : 'live', model, providerCalls: dryRun ? 0 : rows.length, spentUsd: guard.spentUsd,
      stoppedReason, rows, simulatedTtlGapMs: receipt ? cacheTtlMs : null, compaction: receipt,
      pairedPromptTokens: { before, after, reduction: before === null || after === null ? null : before - after } }
  } finally {
    await pendingFold
    await rm(directory, { recursive: true, force: true })
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { 'dry-run': { type: 'boolean' }, model: { type: 'string', default: 'deepseek-chat' },
      turns: { type: 'string', default: '8' }, 'max-budget-usd': { type: 'string', default: '0.50' },
      'proxy-url': { type: 'string' }, 'output-json': { type: 'string' } } })
    const display = n => n ?? '—'
    console.log('# DeepSeek cache benchmark (' + (values['dry-run'] ? 'dry-run' : 'live') + ')\n')
    console.log('| Turn | Phase | Prompt | Cache hit | Cache miss | Hit % | Hit delta | Cache break alerts |')
    console.log('|---:|:---:|---:|---:|---:|---:|---:|---|')
    const report = await runBenchmark({ dryRun: values['dry-run'], model: values.model, turns: Number(values.turns),
      maxBudgetUsd: values['max-budget-usd'], proxyUrl: values['proxy-url'], onTurn(r) {
        console.log('| ' + [r.turn, r.phase, r.prompt_tokens, r.prompt_cache_hit_tokens, r.prompt_cache_miss_tokens,
          r.cacheHitRatePct?.toFixed(2), r.cacheHitDelta, r.cacheBreakAlerts.map(e => e.cause).join(', ') || '0'].map(display).join(' | ') + ' |')
      } })
    const { before, after, reduction } = report.pairedPromptTokens
    console.log('\nProvider calls ' + report.providerCalls + '. Spend (USD) ' + (report.spentUsd ?? 'unknown') + '.')
    if (report.compaction) console.log('Simulated cold TTL: committed ' + report.compaction.collapsedSpansCommitted +
      ' spans and microcompacted ' + report.compaction.compactedToolResults + ' tool results.\nPaired provider prompt tokens: ' +
      display(before) + ' → ' + display(after) + ' (reduction ' + display(reduction) + ').')
    if (report.stoppedReason) console.log(report.stoppedReason)
    if (values['output-json']) await writeFile(values['output-json'], JSON.stringify(report, null, 2) + '\n')
  } catch (error) { console.error(error.message); process.exitCode = 1 }
}
