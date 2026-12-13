// Offline by default. Opt-in calls use only fixed synthetic text and definition data.
// Neither the reply nor any tool is executed or written to the report.
import { estimateV4Chat } from '../apps/desktop/electron/deepseek-v4-chat.js'
import { readOnlyToolDefinitions } from '../packages/shared/src/native-readonly-tools.js'

const live = process.argv.length === 3 && process.argv[2] === '--live'
const key = live ? process.env.DEEPSEEK_API_KEY : undefined
delete process.env.DEEPSEEK_API_KEY
if (live && !key) throw new Error('Missing API key for explicit --live')
const system = { role: 'system', content: 'Only reply OK to the following synthetic samples. Do not invoke tools.' }
const read = {
  type: 'function',
  function: {
    name: 'read_file',
    description: 'Read one file.',
    parameters: {
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    },
  },
}
const history = [
  {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } }],
  },
  { role: 'tool', tool_call_id: 'call_1', content: '{"text":"export const a = 1"}' },
]
const samples = [
  ['english', 'DevFlow Studio checks queued tasks.'],
  ['chinese', '确认方案，保留回滚条件。'],
  ['code', 'const update = (n: number) => n + 1;\n'.repeat(20)],
  ['emoji', '🚀👨‍👩‍👧‍👦 ✅ e\u0301'],
  ['tools', 'Confirm.', [read]],
  ['history', 'Confirm.', [read], history],
  ['readonly', 'Confirm.', readOnlyToolDefinitions()],
  ['thinking', '请确认。', [read]],
  ['long', '任务 12345: confirm <task>.\n'.repeat(500)],
] as const

const model = 'deepseek-flash'
let totalBytes = 0
const report = []
for (const [id, text, tools, extra] of samples) {
  const body = JSON.stringify({
    model,
    max_tokens: 16,
    temperature: 0,
    thinking: { type: id === 'thinking' ? 'enabled' : 'disabled' },
    ...(id === 'thinking' && { reasoning_effort: 'low' }),
    messages: [system, { role: 'user', content: text }, ...(extra ?? [])],
    ...(tools && { tools, tool_choice: 'auto' }),
  })
  totalBytes += Buffer.byteLength(body)
  if (totalBytes > 48 * 1024 || report.length >= 9) throw new Error('Fixed calibration scope exceeded')
  const measured = estimateV4Chat(body, 'v4.1')
  if (!live) {
    report.push({ id, ...measured })
    continue
  }
  const response = await fetch('https://api.deepseek.com/chat/completions', {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    redirect: 'error',
    body,
    signal: AbortSignal.timeout(30_000),
  })
  if (!response.ok) throw new Error('Calibration HTTP ' + response.status + ' at ' + id)
  const result = (await response.json()) as {
    model: string
    usage?: { prompt_tokens: number; completion_tokens: number }
  }
  const usage = result.usage
  if (!usage || !Number.isSafeInteger(usage.prompt_tokens) || !Number.isSafeInteger(usage.completion_tokens))
    throw new Error('Missing usage at ' + id)
  if (!/^deepseek-[a-z0-9.-]{1,48}$/.test(result.model)) throw new Error('Unknown model response')
  report.push({
    id,
    ...measured,
    model: result.model,
    prompt: usage.prompt_tokens,
    output: usage.completion_tokens,
    error: measured.tokens - usage.prompt_tokens,
  })
}
console.log(JSON.stringify({ live, model, totalBytes, report }))
