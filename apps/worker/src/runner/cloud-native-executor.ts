import { digestExecutionJson, executionRecord, redactSensitiveText, type ExecutionObject } from '@ai-devflow/shared'
import { boundedInteger, safeRelativePath } from '../sandbox/sandbox-provider'
import type { TaskExecutionContext } from './job-runner'

export type CloudModelProvider = 'openai' | 'deepseek'
export interface CloudNativeOptions {
  provider: CloudModelProvider
  model: string
  maxTurns?: number
  maxToolOutputBytes?: number
}

const text = { type: 'string' }
function tool(name: string, description: string, properties: Record<string, unknown>) {
  return { type: 'function', function: { name, description, parameters: {
    type: 'object', properties, required: Object.keys(properties), additionalProperties: false,
  } } }
}
const readOnlyTools = [
  tool('list_files', 'List entries in the workspace root.', {}),
  tool('read_file', 'Read a workspace-relative UTF-8 file.', { path: text }),
]
const dockerTools = [
  ...readOnlyTools,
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

async function responseJson(response: Response) {
  const parts: Uint8Array[] = []
  let size = 0
  if (!response.body || !response.ok) {
    await response.body?.cancel()
    throw new Error('Model request failed (' + response.status + ')')
  }
  const reader = response.body.getReader()
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > 512 * 1024) {
        await reader.cancel()
        throw new Error('Model response exceeds size limit')
      }
      parts.push(value)
    }
  } finally { reader.releaseLock() }
  return executionRecord(JSON.parse(Buffer.concat(parts).toString('utf8')))
}

function count(value: unknown) {
  if (value === undefined || value === null) return 0
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > 2 ** 31) throw new Error('Invalid model usage')
  return value
}

// File methods in SandboxProvider predate AbortSignal. End the conversation on
// fencing even if a pending provider operation takes longer to unwind.
async function untilAborted<T>(signal: AbortSignal, operation: () => Promise<T>) {
  signal.throwIfAborted()
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
  })
  try { return await Promise.race([operation(), cancelled]) }
  finally { signal.removeEventListener('abort', abort) }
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

function parseAction(name: unknown, args: Record<string, unknown>): Action {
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
  const result = await sandbox.exec(handle, { argv: action.argv, signal, timeoutMs: ctx.timeoutMs, maxOutputBytes: limit })
  if (result.timedOut || result.exitCode === null) throw new Error('Sandbox command interrupted')
  return preview(JSON.stringify({ exitCode: result.exitCode, timedOut: false, stdout: scrub(result.stdout, ctx.runToken),
    stderr: scrub(result.stderr, ctx.runToken) }), limit) + (result.truncated ? truncated : '')
}

export function createCloudNativeExecutor(options: CloudNativeOptions) {
  const { provider, model } = options
  if (provider !== 'openai' && provider !== 'deepseek') throw new Error('Cloud native execution supports only openai and deepseek')
  if (!model.trim() || model.length > 200) throw new Error('Invalid model configuration')
  const maxTurns = boundedInteger(options.maxTurns ?? 12, 64, 'turn limit')
  const limit = boundedInteger(options.maxToolOutputBytes ?? 8192, 65536, 'tool output limit')
  return async (ctx: TaskExecutionContext) => {
    const { job, proxyUrl, runToken, signal } = ctx
    signal.throwIfAborted()
    const prompt = job.payload.prompt ?? job.payload.task
    if (typeof prompt !== 'string' || !prompt.trim() || Buffer.byteLength(prompt) > 65536) throw new Error('Invalid native job prompt')
    const tools = ctx.sandbox.kind === 'docker' ? dockerTools : readOnlyTools
    const messages: Record<string, unknown>[] = [
      { role: 'system', content: ctx.sandbox.kind === 'local_readonly' ? 'Inspect the assigned read-only workspace using the available tools.' :
        'Perform the requested task in the assigned sandbox. Use the tools to inspect files, apply edits and verify the result.' },
      { role: 'user', content: prompt },
    ]
    const usage = { promptTokens: 0, completionTokens: 0, cacheHitTokens: 0 }
    const changed = new Set<string>()
    let before: Map<string, string> | null | undefined
    let ranCommand = false
    let toolCalls = 0
    for (let turns = 1; turns <= maxTurns; turns++) {
      signal.throwIfAborted()
      const body = JSON.stringify({ model, messages, tools })
      if (Buffer.byteLength(body) > 2 * 1024 * 1024) throw new Error('Model context exceeds size limit')
      const response = await fetch(new URL('/v1/llm/' + provider + '/chat/completions', proxyUrl), {
        method: 'POST', signal, redirect: 'error', headers: { 'content-type': 'application/json', 'x-devflow-run-token': runToken }, body,
      })
      const result = await responseJson(response)
      signal.throwIfAborted()
      const stats = executionRecord(result.usage ?? {})
      usage.promptTokens += count(stats.prompt_tokens)
      usage.completionTokens += count(stats.completion_tokens)
      usage.cacheHitTokens += count(stats.prompt_cache_hit_tokens ?? executionRecord(stats.prompt_tokens_details ?? {}).cached_tokens)
      const choice = executionRecord(Array.isArray(result.choices) && result.choices[0])
      const message = executionRecord(choice.message)
      if (message.role !== 'assistant') throw new Error('Invalid assistant message')
      const calls = message.tool_calls ?? []
      if (!Array.isArray(calls) || calls.length > 16) throw new Error('Invalid tool calls')
      if (!calls.length) {
        if ((choice.finish_reason != null && choice.finish_reason !== 'stop') || typeof message.content !== 'string' || !message.content.trim())
          throw new Error('Model did not finish the task')
        let changedFiles = [...changed].sort()
        const baseline = before
        const after = baseline && await inventory(ctx)
        if (baseline && after) changedFiles = [...new Set([...baseline.keys(), ...after.keys()])]
          .filter(path => baseline.get(path) !== after.get(path)).sort()
        const resultSummary = { provider, model, turns, toolCalls, changedFiles,
          ...(!after && ranCommand && ctx.sandbox.kind !== 'local_readonly' && { changedFilesCoverage: 'write_file_calls' }),
          finalMessage: preview(scrub(message.content, runToken), 65536), usage } satisfies ExecutionObject
        return { resultSummary, resultDigest: await digestExecutionJson(resultSummary) }
      }
      if (choice.finish_reason !== 'tool_calls') throw new Error('Unexpected tool-call finish reason')
      const ids = new Set<string>()
      const batch = calls.map(item => {
        const call = executionRecord(item)
        const fn = executionRecord(call.function)
        if (call.type !== 'function' || typeof call.id !== 'string' || !call.id.trim() || ids.has(call.id) ||
            typeof fn.arguments !== 'string') throw new Error('Invalid model tool request')
        if (!tools.some(t => t.function.name === fn.name)) throw new Error('Tool unavailable in this sandbox')
        ids.add(call.id)
        return { id: call.id, action: parseAction(fn.name, executionRecord(JSON.parse(fn.arguments))) }
      })
      messages.push({ role: 'assistant', content: message.content ?? null, tool_calls: calls,
        ...(typeof message.reasoning_content === 'string' && { reasoning_content: message.reasoning_content }) })
      for (const { id, action } of batch) {
        signal.throwIfAborted()
        toolCalls++
        if (before === undefined && ctx.sandbox.kind === 'docker' && (action.name === 'write_file' || action.name === 'run_command'))
          before = await inventory(ctx)
        ranCommand ||= action.name === 'run_command'
        const output = await untilAborted(signal, () => executeTool(ctx, action, changed, limit))
        signal.throwIfAborted()
        messages.push({ role: 'tool', tool_call_id: id, content: output })
      }
    }
    throw new Error('Native executor reached its turn limit')
  }
}
