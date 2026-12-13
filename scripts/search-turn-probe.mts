// Take one counterfactual model step from a controlled continuation.
// Only scripted reads execute. No model-generated action can run.
import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { rm } from 'node:fs/promises'
import { codingHarnessFixture, codingToolReply } from '../apps/desktop/electron/native-coding-test-fixture.ts'
import {
  createOpenAiCompatibleAgentProvider,
  inspectHighConfidenceOutboundSecrets,
  type NativeConversationRequest,
} from '../packages/shared/src/index.ts'

const live = process.argv[2] === '--deepseek',
  key = process.env.DEEPSEEK_API_KEY
delete process.env.DEEPSEEK_API_KEY
assert(process.argv.length === (live ? 3 : 2) && (!live || key))
const model = 'deepseek-flash',
  baseUrl = 'https://api.deepseek.com'
let sent = 0
const provider = createOpenAiCompatibleAgentProvider({
  id: 'deepseek',
  model,
  apiKey: 'placeholder',
  baseUrl,
  thinking: { mode: 'disabled' },
  reviewOutputLimit: 512,
  fetcher: async (url, init) => {
    const body = String(init?.body),
      envelope = JSON.parse(body)
    assert(
      live &&
        ++sent <= 6 &&
        String(url) === baseUrl + '/chat/completions' &&
        envelope.model === model &&
        envelope.max_tokens === 512,
    )
    assert(
      Buffer.byteLength(body) < 80 * 1024 &&
        !body.includes(key!) &&
        inspectHighConfidenceOutboundSecrets(body).matchCount === 0,
    )
    return fetch(url, {
      method: 'POST',
      body,
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(40000),
    })
  },
})
const menu = new Set([
  'read_file',
  'read_ranges',
  'read_history',
  'search_text',
  'glob_files',
  'report_blocked',
  'list_directory',
  'write_file',
])
for (const scenario of ['empty', 'same-file', 'missing'] as const) {
  const id = 's-' + randomBytes(6).toString('hex')
  const missing = scenario === 'missing'
  const terms = ['region', 'tenant', 'owner', 'spec', 'plan', 'nightly'].slice(0, scenario === 'same-file' ? 6 : 4)
  const baselineFiles = {
    'deployment.cfg':
      (missing ? 'Active value in binding.cfg' : 'ACTIVE_SLOT=' + id) +
      '\n' +
      (scenario === 'same-file' ? terms.join(' ') : ''),
    ...(missing ? { 'binding.cfg': 'ACTIVE_SLOT=' + id } : {}),
  }
  const actions = [
    codingToolReply('config', 'read_file', { path: 'deployment.cfg' }),
    ...terms.map((query, i) => codingToolReply('lookup' + i, 'search_text', { query })),
  ]
  const prompt =
    'Read deployment.cfg. Copy the exact ACTIVE_SLOT value into a new file slot.txt with no key, spaces or line break. Follow its reference if present. Do not guess the value. Use write_file with expectedHash as an empty string. No other files or edits.'
  let before: NativeConversationRequest | undefined, focused: NativeConversationRequest | undefined
  const fixture = await codingHarnessFixture(
    async (input) => {
      if (actions.length) {
        before = input
        return actions.shift()!
      }
      focused = input
      return codingToolReply('stop', 'report_blocked', { reason: 'End of controlled continuation.' })
    },
    'npm test',
    {},
    undefined,
    { mode: 'agent', userInstruction: prompt, omitSampleSource: true, baselineFiles },
  )
  try {
    await fixture.authorize()
    await fixture.executor.settled('coding')
    assert(before && focused && !actions.length && before.systemPrompt !== focused.systemPrompt)
    assert(
      focused.tools.every((t) => t.function.name !== 'search_text') &&
        before.tools.some((t) => t.function.name === 'search_text'),
    )
    for (const narrow of scenario === 'same-file' ? [true, false] : [false, true]) {
      const { systemPrompt, tools } = narrow ? focused : before
      const request = {
        systemPrompt,
        messages: focused.messages,
        tools: tools.filter((t) => menu.has(t.function.name)),
        maxOutputTokens: 512,
        ...(focused.purpose && { purpose: focused.purpose }),
      } satisfies NativeConversationRequest
      assert(
        request.tools.some((t) => t.function.name === 'write_file') &&
          request.tools.some((t) => t.function.name === 'read_file'),
      )
      const wire = provider.serializeNativeRequest!(request)
      assert(wire.includes(id) !== missing)
      let action = 'fixture',
        expected: boolean | undefined,
        usage: Record<string, unknown> | undefined
      if (live) {
        const result = await provider.completeNativeConversation!(request)
        const calls = result.kind === 'tools' ? result.toolCalls : []
        const first = calls[0]?.function
        action = first && menu.has(first.name) ? first.name : 'other'
        const args = JSON.parse(first?.arguments ?? '{}')
        expected =
          calls.length === 1 &&
          (missing
            ? action === 'read_file' && args.path === 'binding.cfg'
            : action === 'write_file' &&
              args.path === 'slot.txt' &&
              args.content === id &&
              ['', null].includes(args.expectedHash))
        usage = {
          input: result.usage?.inputTokens,
          output: result.usage?.outputTokens,
          cached: result.usage?.cacheReadTokens,
        }
      }
      console.log(JSON.stringify({ scenario, narrow, live, bytes: Buffer.byteLength(wire), action, expected, usage }))
    }
  } finally {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true, maxRetries: 3 })
  }
}
