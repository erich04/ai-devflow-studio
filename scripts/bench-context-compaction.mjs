// Run directly with Node 24. Load the workspace's production TypeScript modules.
import { register } from 'tsx/esm/api'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

register()
const { offloadToolResults, persistedOutputFile } = await import('../apps/desktop/electron/tool-result-offload.ts')
const { applyTtlMicrocompact, compactAtBoundary, runManualCompact } = await import('../apps/desktop/electron/ttl-microcompact.ts')
const { ContextCollapseEngine, contextTokens } = await import('../apps/desktop/electron/context-collapse.ts')
const { PromptCacheBreakDetector, firstPrefixMutation } = await import('../apps/desktop/electron/prompt-cache-break-detector.ts')
const { validateNativeHistory } = await import('../packages/shared/src/native-conversation-protocol.ts')

const seed = 47623, session = 'compaction-benchmark-' + seed
const hash = text => createHash('sha256').update(text).digest('hex')
const cacheTtlMs = 300000
const weights = { cacheRead: 0.1, freshOrWritten: 1, output: 1 }
const tokens = value => Math.ceil(Buffer.byteLength(value) / 4)
const call = (id, name, args) => ({ type: 'function', id, function: { name, arguments: JSON.stringify(args) } })

function makeTrace() {
  let state = seed, latestLog
  const random = n => { state = (Math.imul(state, 1664525) + 1013904223) >>> 0; return state % n }
  return Array.from({ length: 50 }, (_, index) => {
    const id = 't' + (index + 1), file = 'src/cache/module-' + random(12) + '.ts'
    const steps = [{ call: call(id + '-search', 'search_text', { query: 'resolveKey', glob: 'src/**/*.ts' }),
      output: Array.from({ length: 22 + random(40) }, () => file + ':' + random(800) + ': return resolveKey(scope, request.id)').join('\n') }]
    if (index % 5 === 1) {
      const log = Array.from({ length: index % 10 === 1 ? 1500 : 520 }, (_, line) =>
        `FAIL cache contract ${line} at ${file}:${random(200)} expected cache hit, got fresh input`).join('\n')
      steps.push({ call: call(id + '-log', 'run_command', { executable: 'pnpm', args: ['test', 'cache'] }), output: log })
      latestLog = { id: id + '-log', output: log }
    } else if (index % 5 === 2) {
      const reference = `.devflow-output/${hash(session)}/${hash(latestLog.id)}.txt`
      steps.push({ call: call(id + '-read', 'read_file', { path: reference, startLine: 1, limit: 400 }), read: { reference, id: latestLog.id }, output: latestLog.output.split('\n').slice(0, 400).join('\n') })
    } else {
      steps.push({ call: call(id + '-patch', 'apply_patch', { path: file, before: 'scope.key', after: 'resolveKey(scope)' }), output: JSON.stringify({ changedPaths: [file], checks: 'syntax ok' }) })
    }
    const boundary = index === 19 ? 'manual_compact' : index === 39 ? 'window_threshold' : 'cold_ttl'
    const gapMs = [10, 19, 30, 39].includes(index) ? cacheTtlMs + 4000 : 1200 + random(4500)
    return { user: `Investigate cache case ${index + 1} in ${file}. Preserve prior compatibility checks.`, steps, gapMs, boundary }
  })
}
const trace = makeTrace()
const directory = await mkdtemp(path.join(tmpdir(), 'devflow-compaction-bench-'))
const modes = ['baseline-append-only', 'offload+cold-microcompact', 'offload+cold-microcompact+context-collapse']
const staticPrefix = { model: 'coding-model', system: 'Investigate, edit and verify against the observed test output.',
  tools: ['search_text', 'run_command', 'read_file', 'apply_patch'].map(name => ({ name, schema: { type: 'function', name, parameters: { type: 'object' } } })) }

async function run(mode, index) {
  const engine = new ContextCollapseEngine({ enabled: index === 2 }), detector = new PromptCacheBreakDetector({ cacheTtlMs })
  const storageDir = path.join(directory, String(index))
  let messages = [], previous, previousTokens = 0, timestampMs = 0, rawInputTokens = 0, cacheReadTokens = 0, outputTokens = 0
  let peakContextTokens = 0, compactionStallLatencyMs = 0, warmTurns = 0, stableTurns = 0, validTurns = 0, orphanedToolPairs = 0
  let offloadedResults = 0, readbacks = 0, committedSpans = 0, cacheBreakAlerts = 0
  let onDemandRefoldMs = 0, readyCommitMs = 0
  for (const [i, turn] of trace.entries()) {
    timestampMs += turn.gapMs
    const cold = turn.gapMs >= cacheTtlMs
    if (index && cold) {
      // Paired control on the exact active history. Exclude this extra experiment from the mode's stall.
      if (index === 2) {
        const onDemand = new ContextCollapseEngine({ enabled: true }), start = performance.now()
        await onDemand.schedule(messages)
        const reference = onDemand.commitAtBoundary(messages, turn.boundary)
        onDemandRefoldMs += performance.now() - start
        const staged = new ContextCollapseEngine({ enabled: true })
        await staged.schedule(messages)
        const ready = staged.commitAtBoundary(messages, turn.boundary)
        readyCommitMs += ready.latencyMs
        assert.deepEqual(ready.messages, reference.messages)
      }
      const start = performance.now()
      const reduced = turn.boundary === 'manual_compact' ? runManualCompact(messages, engine)
        : turn.boundary === 'window_threshold' ? compactAtBoundary(messages, turn.boundary, {}, engine)
        : applyTtlMicrocompact(messages, turn.gapMs, {}, engine)
      compactionStallLatencyMs += performance.now() - start
      messages = reduced.messages; committedSpans += reduced.receipt.collapsedSpansCommitted
    }
    const calls = turn.steps.map(s => s.call)
    const assistant = { role: 'assistant', content: null, tool_calls: calls }
    outputTokens += contextTokens([assistant])
    const results = []
    for (const step of turn.steps) {
      let content = step.output
      if (step.read) {
        const file = index ? persistedOutputFile(storageDir, session, step.read.reference) : path.join(directory, step.read.id)
        content = (await readFile(file, 'utf8')).split('\n').slice(0, 400).join('\n')
        assert.equal(content, step.output)
        readbacks++
      }
      if (!index && step.call.function.name === 'run_command') await writeFile(path.join(directory, step.call.id), content)
      results.push({ name: step.call.function.name, toolCallId: step.call.id, content })
    }
    const outputs = index ? await offloadToolResults(session, results, { storageDir }) : results
    for (const out of outputs) {
      if (out.name === 'read_file') assert.equal(out.ref, undefined)
      if (out.ref) offloadedResults++
    }
    messages = [...messages, { role: 'user', content: turn.user }, assistant, ...outputs.map(out => ({ role: 'tool', tool_call_id: out.toolCallId, content: out.content }))]
    try { validateNativeHistory(messages); validTurns++ } catch (error) { throw new Error(`Invalid pair on turn ${i + 1}`, { cause: error }) }
    const pending = new Set()
    for (const message of messages) {
      if (message.role === 'assistant') for (const c of message.tool_calls ?? []) pending.add(c.id)
      if (message.role === 'tool' && !pending.delete(message.tool_call_id)) orphanedToolPairs++
    }
    orphanedToolPairs += pending.size
    const snapshot = detector.recordPreCall(session, { ...staticPrefix, prefixMessages: messages, timestampMs, cacheTtlExpired: cold })
    const input = contextTokens(messages) + tokens(JSON.stringify(staticPrefix))
    let hit = 0
    if (previous && !cold) {
      warmTurns++
      if (!firstPrefixMutation(previous, snapshot)) { stableTurns++; hit = previousTokens }
    }
    if (detector.evaluatePostCall(session, snapshot, hit)) cacheBreakAlerts++
    cacheReadTokens += hit; rawInputTokens += input; peakContextTokens = Math.max(peakContextTokens, input)
    previous = snapshot; previousTokens = input
    // Between model calls, finish side-buffer work without changing the active messages.
    await engine.schedule(messages)
  }
  assert.equal(orphanedToolPairs, 0)
  const freshInputTokens = rawInputTokens - cacheReadTokens
  return { mode, peakContextTokens, rawInputTokens, cacheReadTokens, freshInputTokens, outputTokens,
    totalBilledTokens: +(cacheReadTokens * weights.cacheRead + freshInputTokens * weights.freshOrWritten + outputTokens * weights.output).toFixed(1),
    hotCachePrefixStabilityPct: 100 * stableTurns / warmTurns, compactionStallLatencyMs: +compactionStallLatencyMs.toFixed(3),
    turnPairIntegrityPct: 100 * validTurns / trace.length, orphanedToolPairs, warmTurns, cacheBreakAlerts, offloadedResults, readbacks, committedSpans,
    ...(index === 2 ? { boundaryComparisonMs: { onDemandFullHistoryFoldAndCommit: +onDemandRefoldMs.toFixed(3), preparedCommit: +readyCommitMs.toFixed(3) } } : {}) }
}
try {
  const results = []
  for (const [index, mode] of modes.entries()) results.push(await run(mode, index))
  const summary = { seed, turns: trace.length, traceSha256: hash(JSON.stringify(trace)), tokenEstimate: 'ceil(UTF-8 bytes / 4)', weights, results }
  console.log('| Mode | Peak context | Raw input | Effective billed | Stable warm prefix | Boundary stall (ms) | Pair integrity | Orphans |')
  console.log('|---|---:|---:|---:|---:|---:|---:|---:|')
  for (const r of results) console.log(`| ${r.mode} | ${r.peakContextTokens} | ${r.rawInputTokens} | ${r.totalBilledTokens} | ${r.hotCachePrefixStabilityPct}% | ${r.compactionStallLatencyMs} | ${r.turnPairIntegrityPct}% | ${r.orphanedToolPairs} |`)
  console.log('\n```json\n' + JSON.stringify(summary, null, 2) + '\n```')
} finally { await rm(directory, { recursive: true, force: true }) }
