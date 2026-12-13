import {
  challengeRequirements, decideDevelopment, deepSeekToolHistory, nextHarnessTurn, nativeCallEnvelope, type DeliveryHistory, type ExecutionJob,
  classifyToolSideEffect, digestExecutionJson, evaluateToolTimeoutDecision, executionRecord,
  redactSensitiveText, type ExecutionObject, type NativeToolMessage, type NativeToolCall,
} from '@ai-devflow/shared'
import { boundedInteger, safeRelativePath, SandboxDeliveryError } from '../sandbox/sandbox-provider'
import type { TaskExecutionContext } from './job-runner'
import type { CloudBudgetClient } from './cloud-budget'
import { untilAborted } from './abortable-operation'
import { DeliveryError, type DeliveryAttempt, type FileSet } from './verified-delivery'
import { DeliveryProgress, planAction, planTool } from './delivery-progress'
import { CloudContext, ReadProgress, historyAction, historyTool } from './cloud-context'
import { RunTrace } from './run-trace'
import {callModel, ContextRejected, type ModelUsage, maxOutputTokens, maxWireBytes, maxBudgetedOpenAiBytes} from './cloud-model-request'

export type CloudModelProvider = 'openai' | 'deepseek'
export interface CloudNativeOptions {
  provider: CloudModelProvider
  model: string
  deliveryHistory?: (job:ExecutionJob,traceId:string)=>Promise<DeliveryHistory>
  delivery?: (ctx: TaskExecutionContext, digest: string) => Promise<DeliveryAttempt>
  maxTurns?: number
  contextTokens?: number
  maxToolOutputBytes?: number
  budgetClient?: CloudBudgetClient
}

const text = { type: 'string' }
function tool(name: string, description: string, properties: Record<string, unknown>) {
  return { type: 'function', function: { name, description, parameters: {
    type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
  } } }
}
const listingTools = [tool('list_files', 'List entries in the workspace root.', {})]
const readOnlyTools = [
  ...listingTools,
  tool('read_file', 'Read a workspace-relative UTF-8 file.', { path: text }),
]
const dockerTools = [
  ...readOnlyTools, historyTool,
  tool('write_file', 'Write UTF-8 text to a workspace-relative file.', { path: text, content: text }),
  tool('run_command', 'Run an executable with an argument vector in the workspace.', {
    argv: { type: 'array', items: text, minItems: 1 },
  }),
]
const truncated = '\n[truncated]'
function preview(value: string | Buffer, maxBytes: number) {
  const data = Buffer.isBuffer(value) ? value : Buffer.from(value)
  return data.length <= maxBytes ? data.toString() : data.subarray(0, maxBytes).toString() + truncated
}

/** Never present a subtotal as a measurement of the entire run. A known
 * zero is a valid measurement, including for reads from a cold cache. */
function summarizeUsage(samples: readonly ModelUsage[]) {
  const calls = samples.length
  function counts(key: 'inputTokens' | 'outputTokens' | 'cacheReadTokens') {
    const observed = samples.map(sample => sample?.[key]).filter((value): value is number => value !== undefined)
    const sum = observed.reduce((result, value) => result + value, 0)
    const reported = observed.length && Number.isSafeInteger(sum) ? sum : null
    const missing = calls - observed.length
    return { missing, reported, total: missing ? null : reported }
  }
  const input = counts('inputTokens'), output = counts('outputTokens'), cache = counts('cacheReadTokens')
  const missingCalls = samples.filter(row => row?.inputTokens === undefined && row?.outputTokens === undefined).length
  const partialCalls = samples.filter(row => (row?.inputTokens === undefined) !== (row?.outputTokens === undefined)).length
  return {
    calls, missingCalls, partialCalls, missingCacheCalls: cache.missing,
    promptTokens: input.total, completionTokens: output.total, cacheHitTokens: cache.total,
    reported: { promptTokens: input.reported, completionTokens: output.reported, cacheHitTokens: cache.reported },
  }
}
// DockerSandboxProvider guarantees this isolated Python interpreter. Keep file
// metadata on the worker so command-created, deleted and renamed paths can be
// reported without adding file contents to the model conversation.
const inventoryProgram = `
import json, os, stat
entries = {}
def unreadable(error):
    raise error
for root, dirs, files, fd in os.fwalk('.', onerror=unreadable, follow_symlinks=False):
    if '.git' in dirs:
        dirs.remove('.git')
    for name in files + dirs:
        info = os.stat(name, dir_fd=fd, follow_symlinks=False)
        if stat.S_ISDIR(info.st_mode):
            continue
        if len(entries) >= 8192:
            raise ValueError('workspace inventory too large')
        key = os.path.relpath(os.path.join(root, name))
        entries[key] = [info.st_mode, info.st_size, str(info.st_ctime_ns), str(info.st_ino)]
print(json.dumps(entries, separators=(',', ':')))
`
async function inventory(ctx: TaskExecutionContext) {
  const result = await untilAborted(ctx.signal, () => ctx.sandbox.exec(ctx.handle, {
    argv: ['/usr/local/bin/python3', '-I', '-S', '-c', inventoryProgram], signal: ctx.signal,
    timeoutMs: ctx.timeoutMs, maxOutputBytes: 1024 * 1024,
  }))
  if (result.timedOut || result.exitCode !== 0) throw new Error('Workspace inventory failed')
  if (result.truncated) return null
  const entries = executionRecord(JSON.parse(result.stdout))
  return new Map(Object.entries(entries).map(([path, metadata]) => [safeRelativePath(path), JSON.stringify(metadata)]))
}

type Action = { name: 'read_file'; path: string } | { name: 'write_file'; path: string; content: string } |
  { name: 'list_files' | 'run_command'; argv: string[] }

function parseAction(name: unknown, args: Record<string, unknown>): Action | ReturnType<typeof historyAction> {
  if (name === 'read_history') return historyAction(args)
  const keys = Object.keys(args)
  if (name === 'list_files' && keys.length === 0) return { name, argv: ['ls'] }
  if (name === 'run_command' && keys.length === 1 && Array.isArray(args.argv) && args.argv.length > 0 && args.argv.length <= 128 &&
      args.argv.every((arg): arg is string => typeof arg === 'string' && !arg.includes('\0')) && args.argv[0])
    return { name, argv: args.argv }
  if (typeof args.path === 'string') {
    const path = safeRelativePath(args.path)
    if (name === 'read_file' && keys.length === 1) return { name, path }
    if (name === 'write_file' && keys.length === 2 && typeof args.content === 'string' && Buffer.byteLength(args.content) <= 512 * 1024)
      return { name, path, content: args.content }
  }
  throw new Error('Invalid model tool or arguments')
}

function scrub(value: string, runToken: string) {
  return redactSensitiveText(value.replaceAll(runToken, '[REDACTED]')).value
}

async function executeTool(ctx: TaskExecutionContext, action: Action, changed: Set<string>, limit: number) {
  const { sandbox, handle, signal } = ctx
  signal.throwIfAborted()
  if (action.name === 'read_file') {
    const content = await sandbox.readFile(handle, action.path, { maxBytes: 1024 * 1024 })
    return preview(scrub(content.toString(), ctx.runToken), limit)
  }
  if (action.name === 'write_file') {
    await sandbox.writeFile(handle, action.path, action.content, { maxBytes: 512 * 1024 })
    changed.add(action.path)
    return 'Written'
  }
  const timeoutMs = action.name === 'list_files' ? readTimeoutMs(ctx) : ctx.timeoutMs
  const result = await sandbox.exec(handle, { argv: action.argv, signal, timeoutMs, maxOutputBytes: limit,
    ...(action.name === 'list_files' && { readOnlyListing: true }) })
  if (result.timedOut || result.exitCode === null) throw new SandboxDeliveryError(result.timedOut ? 'timed_out' : 'unknown_delivery')
  return preview(JSON.stringify({ exitCode: result.exitCode, timedOut: false, stdout: scrub(result.stdout, ctx.runToken),
    stderr: scrub(result.stderr, ctx.runToken) }), limit) + (result.truncated ? truncated : '')
}

function readTimeoutMs(ctx: TaskExecutionContext) {
  // Leave time within the task deadline for a second read and a final model turn.
  return Math.max(1, Math.min(30_000, Math.floor(ctx.timeoutMs / 3)))
}
async function executeWithTimeoutPolicy(ctx: TaskExecutionContext, action: Action, changed: Set<string>, limit: number,
  decisions: ExecutionObject[]) {
  for (let attempt = 0; ; attempt++) {
    const signal = action.name === 'read_file' ? AbortSignal.any([ctx.signal, AbortSignal.timeout(readTimeoutMs(ctx))]) : ctx.signal
    try { return await untilAborted(signal, () => executeTool(ctx, action, changed, limit), { toolName: action.name, attempt, decisions }) }
    catch (error) {
      // The abort handler already recorded uncertain writes. Keep reporting a task deadline on reads.
      if (ctx.signal.aborted && (ctx.signal.reason?.name !== 'TimeoutError' || classifyToolSideEffect(action.name) !== 'read_only'))
        ctx.signal.throwIfAborted()
      const state = error instanceof SandboxDeliveryError ? error.deliveryState :
        error instanceof Error && (error.name === 'TimeoutError' || ('code' in error && error.code === 'ETIMEDOUT')) ? 'timed_out' : undefined
      if (!state) throw error
      let decision = evaluateToolTimeoutDecision({ toolName: action.name, deliveryState: state, attempt })
      if (ctx.signal.aborted && decision.retry)
        decision = { ...decision, retry: false, action: 'probe_or_confirm', reason: 'task_deadline_reached' }
      decisions.push({ toolName: action.name, attempt, deliveryState: state, ...decision })
      if (!decision.retry) throw new Error(decision.reason)
    }
  }
}

export function createCloudNativeExecutor(options: CloudNativeOptions) {
  const { provider, model } = options
  if (provider !== 'openai' && provider !== 'deepseek') throw new Error('Cloud native execution supports only openai and deepseek')
  if (!model.trim() || model.length > 200) throw new Error('Invalid model configuration')
  const maxTurns = boundedInteger(options.maxTurns ?? 12, 64, 'turn limit')
  const limit = boundedInteger(options.maxToolOutputBytes ?? 8192, 65536, 'tool output limit')
  return async (ctx: TaskExecutionContext) => {
    const { job, runToken, signal } = ctx
    const trace = ctx.trace ?? new RunTrace(job)
    const budget = ctx.budgetClient ?? options.budgetClient
    const toolTimeoutDecisions = ctx.toolTimeoutDecisions ?? []
    signal.throwIfAborted()
    const prompt = job.payload.prompt ?? job.payload.task
    if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 65536) throw new Error('Invalid native job prompt')
    let delivery: DeliveryAttempt | undefined
    const deliveryDigest = job.payload.deliveryDigest
    if (deliveryDigest !== undefined) {
      if (!options.delivery || ctx.sandbox.kind !== 'docker' || typeof deliveryDigest !== 'string')
        throw new DeliveryError('PLAN_UNAVAILABLE', 'No operator plan configured')
      try {
        delivery = await trace.step('prepare_delivery',()=>options.delivery!({...ctx,trace},deliveryDigest))
        for (const [name, content] of Object.entries(delivery.files)) {
          signal.throwIfAborted()
          await ctx.sandbox.writeFile(ctx.handle, name, content)
        }
      } catch (error) {
        if (error instanceof DeliveryError) throw error
        throw new DeliveryError('PLAN_UNAVAILABLE', 'Cannot initialize delivery plan')
      }
    }
    const loadHistory = options.deliveryHistory
    const recall = delivery ? await trace.step('recall',()=>delivery!.recall(prompt, loadHistory && (()=>loadHistory(job,trace.traceId)))) : undefined
    signal.throwIfAborted()
    const progress = delivery && new DeliveryProgress(delivery)
    const tools = delivery ? [...dockerTools, planTool(delivery)] : ctx.sandbox.kind === 'docker' ? dockerTools :
      ctx.sandbox.supportsFileRead === false ? listingTools : readOnlyTools
    const system = { role: 'system', content: ctx.sandbox.kind === 'local_readonly' ? 'Inspect the assigned read-only workspace using the available tools.' :
      'Perform the requested task in the assigned sandbox. Use the tools to inspect files, apply edits and verify the result.' }
    const history = ctx.sandbox.kind === 'docker' ? new CloudContext(options.contextTokens ?? 65536, maxOutputTokens) : null
    const probes = delivery ? challengeRequirements([prompt, delivery.brief]) : []
    const callIds = new Set<string>()
    let messages: NativeToolMessage[] = [
      { role: 'user', content: delivery ? prompt + '\nApproved delivery requirements:\n' + delivery.brief + (recall?.text ?? '') : prompt },
    ]
    if (probes.length) messages.push({ role: 'user', content: 'Check these possible edge cases against the approved requirements. Discard inapplicable cases. ' + JSON.stringify(probes.map(p => p.example)) })
    const samples: ModelUsage[] = []
    const changed = new Set<string>()
    let before: Map<string, string> | null | undefined
    let ranCommand = false
    const reads = new ReadProgress()
    const toolCounts: Record<string,number> = {}
    let toolCalls = 0, rejectedPlans = 0, failedVerifications = 0, previousFailure = ''
    const metrics = (turns:number) => ({usage:summarizeUsage(samples),turns,toolCalls,toolCounts,rejectedPlans,
      ...(history && { context:history.summary() }),...(recall && {recall:recall.report})})
    let overflow: 'ready' | 'fold' | 'retried' = 'ready'
    for (let turns = 1; ; turns++) {
      const turn = nextHarnessTurn({ used: turns - 1, maximum: maxTurns })
      if (turn.phase === 'stop') break
      signal.throwIfAborted()
      if (delivery && maxTurns >= 6 && turn.remaining === 3) messages.push({role:'user',
        content:'Three model replies left including this one. Prioritize missing edits, verify the essentials and finish for independent checks.'})
      const ceiling = provider === 'openai' ? { max_completion_tokens: maxOutputTokens } : { max_tokens: maxOutputTokens }
      const serialize = (view: NativeToolMessage[]) => JSON.stringify({ model,
        messages:[system, ...(provider==='deepseek' ? deepSeekToolHistory(view) : view)], tools, ...(budget && ceiling),
        ...(delivery && turn.phase === 'submit' && {tool_choice:'none'}) })
      const checkpoint = 'Earlier tool results belong to the current task. Continue from them, do not restart. ' +
        'Executed calls: '+JSON.stringify(toolCounts)+'. Remaining replies including this one: '+turn.remaining+
        (delivery ? '. Finish with a text reply to run the independent checks.' : '.')
      const projected = history?.project(messages,serialize,overflow==='fold',checkpoint)
      if (overflow === 'fold') overflow = 'retried'
      if (projected) messages = projected.messages
      const body = projected?.body ?? serialize(messages)
      const byteLimit = budget && provider === 'openai' ? maxBudgetedOpenAiBytes : maxWireBytes
      if (Buffer.byteLength(body) > byteLimit) throw new Error('Model context exceeds size limit')
      const call = callModel(ctx, provider, model, body, trace, budget)
      if (budget) ctx.trackModelCall?.(call)
      let response
      try { response = await call }
      catch (error) {
        if (!(error instanceof ContextRejected)) throw error
        samples.push(error.usage)
        // Only a classified rejection with settled accounting gets another turn.
        if (!history || overflow !== 'ready' || turn.phase === 'submit')
          throw new DeliveryError('CONTEXT_LIMIT', 'Provider rejected this context', { usage:summarizeUsage(samples), ...(history && { context:history.summary() }) })
        overflow = 'fold'
        continue
      }
      const { result, usage: stats } = response
      signal.throwIfAborted()
      history?.observe(stats?.inputTokens, stats?.cacheReadTokens)
      samples.push(stats)
      const choice = executionRecord(Array.isArray(result.choices) && result.choices[0])
      const message = executionRecord(choice.message)
      if (message.role !== 'assistant') throw new Error('Invalid assistant message')
      const calls = message.tool_calls ?? []
      if (!Array.isArray(calls) || calls.length > 16) throw new Error('Invalid tool calls')
      if (!calls.length) {
        if ((choice.finish_reason != null && choice.finish_reason !== 'stop') || typeof message.content !== 'string' || !message.content.trim())
          throw new Error('Model did not finish the task')
        if (delivery && progress) {
          const files: FileSet = {}
          for (const name of Object.keys(delivery.files)) {
            signal.throwIfAborted()
            const bytes = await ctx.sandbox.readFile(ctx.handle, name, { maxBytes: 128 * 1024, encoding: 'buffer' })
            files[name] = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.from(bytes))
          }
          const review = await trace.step('acceptance',()=>progress.verify(files, turn.phase === 'submit', metrics(turns)),r=>r.status!=='repair')
          signal.throwIfAborted()
          if (review.status === 'repair') {
            failedVerifications = previousFailure === review.feedback ? failedVerifications + 1 : 1
            previousFailure = review.feedback
            const advice = decideDevelopment({ failure: review.failure, repeats: failedVerifications,
              reads: toolCounts.read_file ?? 0, writes: changed.size, consecutiveReads: 0, remaining: turn.remaining - 1 })
            messages.push({ role:'assistant', content:message.content,
              ...(typeof message.reasoning_content==='string' && {reasoning_content:message.reasoning_content}) },
              { role:'user', content:review.feedback + '\n' + advice.action })
            continue
          }
          // Only the independently checked files are delivered. Free-form model text can contain source.
          const { verification, executionPlan } = review
          const resultSummary = { provider, model:response.model, ...metrics(turns),changedFiles:verification.changedFiles,executionPlan,
            verification, finalMessage: 'Independent acceptance passed', ...trace.summary(), toolTimeoutDecisions } satisfies ExecutionObject
          return { resultSummary, resultDigest: await digestExecutionJson(resultSummary) }
        }
        let changedFiles = [...changed].sort()
        const baseline = before
        const after = baseline && await inventory(ctx)
        if (baseline && after) changedFiles = [...new Set([...baseline.keys(), ...after.keys()])]
          .filter(path => baseline.get(path) !== after.get(path)).sort()
        const resultSummary = { provider, model:response.model, turns, toolCalls, changedFiles, ...trace.summary(), toolTimeoutDecisions,
          ...(history && { context:history.summary() }),
          ...(!after && ranCommand && ctx.sandbox.kind !== 'local_readonly' && { changedFilesCoverage: 'write_file_calls' }),
          finalMessage: preview(scrub(message.content, runToken), 65536), usage:summarizeUsage(samples) } satisfies ExecutionObject
        return { resultSummary, resultDigest: await digestExecutionJson(resultSummary) }
      }
      if (choice.finish_reason !== 'tool_calls') throw new Error('Unexpected tool-call finish reason')
      const ids = new Set<string>()
      const wireCalls: NativeToolCall[] = []
      const batch = calls.map(item => {
        const call = executionRecord(item)
        const fn = executionRecord(call.function)
        if (call.type !== 'function' || typeof call.id !== 'string' || !call.id.trim() || ids.has(call.id) ||
            typeof fn.arguments !== 'string') throw new Error('Invalid model tool request')
        if (!tools.some(t => t.function.name === fn.name)) throw new Error('Tool unavailable in this sandbox')
        ids.add(call.id)
        // Some compatible providers restart call numbering at each turn.
        let id = call.id
        if (callIds.has(id) || !/^[A-Za-z0-9_-]{1,160}$/.test(id)) id = 'call_' + crypto.randomUUID()
        callIds.add(id)
        wireCalls.push({ id, type:'function', function:{ name:fn.name as string, arguments:fn.arguments } })
        const args = executionRecord(JSON.parse(fn.arguments))
        if (fn.name==='set_plan') {
          try { return {id,action:planAction(args,delivery!)} }
          catch { return {id,action:null} }
        }
        return { id, action:parseAction(fn.name,args) }
      })
      nativeCallEnvelope(wireCalls, tools.map(tool => tool.function.name))
      if (message.content != null && typeof message.content !== 'string') throw new Error('Invalid tool message')
      messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: wireCalls,
        ...(typeof message.reasoning_content === 'string' && { reasoning_content: message.reasoning_content }) })
      if (delivery && batch.some(item=>!item.action)) {
        // A malformed plan invalidates the whole batch, including any edits.
        if (++rejectedPlans > 2) throw new DeliveryError('VERIFICATION_FAILED','Invalid plan repeated',
          {stopReason:'invalid_plan',rejectedPlans,turns,usage:summarizeUsage(samples)})
        const correction = 'No action in this batch ran. Retry set_plan using each criterion once: ' +
          delivery.steps.map(row=>row.criterionId).join(', ') + '. Allowed paths: ' + Object.keys(delivery.files).join(', ')
        for (const {id} of batch) messages.push({role:'tool',tool_call_id:id,content:correction})
        continue
      }
      const observations = batch.every(({action})=>action && ['read_file','list_files','read_history'].includes(action.name))
        ? [] as unknown[] : null
      for (const { id, action } of batch) {
        if (!action) throw new Error('Unexpected plan')
        signal.throwIfAborted()
        toolCalls++
        toolCounts[action.name]=(toolCounts[action.name]??0)+1
        if (!delivery && before === undefined && ctx.sandbox.kind === 'docker' && (action.name === 'write_file' || action.name === 'run_command'))
          before = await inventory(ctx)
        ranCommand ||= action.name === 'run_command'
        const output = await trace.step(action.name,async()=>action.name === 'set_plan' ? progress!.setPlan(action.steps)
          : action.name === 'read_history' ? history!.recover(action)
          : executeWithTimeoutPolicy(ctx, action, changed, limit, toolTimeoutDecisions))
        observations?.push([action,output])
        if (action.name !== 'read_history') history?.remember(id, output)
        signal.throwIfAborted()
        messages.push({ role: 'tool', tool_call_id: id, content: output })
      }
      const outcome = await reads.observe(observations)
      if (outcome==='stop') throw new DeliveryError('NO_PROGRESS','No progress after warning',
        {...metrics(turns),stopReason:'repeated_observation'})
      if (outcome==='warn') messages.push({role:'user',content:'Repeated reads returned the same results. Change your approach or finish. One more unchanged repeat will stop this task.'})
    }
    throw new DeliveryError('TURN_LIMIT','Native executor reached its turn limit',
      {...metrics(maxTurns),stopReason:'turn_limit'})
  }
}
