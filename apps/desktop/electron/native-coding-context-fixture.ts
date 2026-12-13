import { createFakeAgentProvider, resolveRequestPolicy, type AgentProvider } from '@ai-devflow/shared'
import { createNativeCodingSession } from './native-coding-session'

// Realistic parallel tool pairing, reversed result order and an ineligible reasoning sentinel.
// The fixture's generic wire is mostly ASCII. Exercise token pressure as well as the
// independent byte guard, without changing the deployed model's capacity.
export function boundedContext(count: number, maxInputBytes: number, chars = 300, inputTokens = Math.floor(maxInputBytes / 3)) {
  const session = createNativeCodingSession({ id: 's', codingRunId: 'c', workflowRunId: 'r', nodeId: 'n',
    localProjectId: 'p', providerId: 'fake', model: 'test', objective: 'Check ACTIVE_QUEUE', now: new Date().toISOString() })
  for (let i = 0; i < count; i++) {
    session.transcript.push({ role: 'assistant', reasoning_content: 'DO_NOT_SUMMARIZE', content: null, tool_calls: [
      { id: 'r' + i, type: 'function', function: { name: 'read_file', arguments: JSON.stringify({ path: 'case' + i + '.txt' }) } },
      { id: 's' + i, type: 'function', function: { name: 'repo_status', arguments: '{}' } },
    ] }, { role:'tool', tool_call_id:'s' + i, content:'OK' },
    { role:'tool', tool_call_id:'r' + i, content: 'A'.repeat(chars) + 'UNNEEDED_RAW_TAIL' })
  }
  let calls = 0
  const provider: AgentProvider = { ...createFakeAgentProvider(),
    serializeNativeRequest: request => { calls++; return JSON.stringify(request) },
    resolveRequestPolicy: input => ({ ...resolveRequestPolicy({ ...input, model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com' }), maxInputBytes, contextTokens: 8000 + 4096 + inputTokens }),
  }
  const input = { systemPrompt: 'coding', tools: [], messages: session.transcript, maxOutputTokens: 4096 }
  return { provider, session, input, calls: () => calls }
}
