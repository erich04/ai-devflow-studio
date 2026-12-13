import assert from 'node:assert/strict'

export type ChatRequest = {
  stream?: boolean
  model: string
  tools?: Array<{ function: { name: string } }>
  messages: Array<{ role: string; content?: string; tool_calls?: Array<{ function: { name: string } }> }>
}
export type Call = { name: string; input: Record<string, unknown> }

function nextStep(arm: string, stage: string, body: ChatRequest, fixed: string, original?: string): string | Call {
  const file = 'color.cjs'
  const oldText = original ?? "desktop = 'Blue'"
  const newText = original ? fixed : "desktop = 'Green'"
  const summary = original ? 'Update desktop and the invalid platform diagnostic.' : 'Update desktop only.'
  const used = (name: string) => body.messages.some(item =>
    item.role === 'assistant' && item.tool_calls?.some(call => call.function.name === name))
  if (arm === 'v2') {
    assert(stage === 'analysis' || stage === 'initial')
    return JSON.stringify(stage === 'analysis'
      ? { stateVersion: 2, files: [file], searches: [], summary: 'Read color.' }
      : { stateVersion: 2, changes: [{ path: file, replacements: [{ oldText, newText }] }], summary })
  }
  if (arm === 'opencode') {
    if (!body.tools?.length || used('edit')) return summary
    if (!used('read')) return { name: 'read', input: { filePath: file } }
    return { name: 'edit', input: { filePath: file, oldString: oldText, newString: newText } }
  }
  assert(arm === 'v3')
  if (stage === 'independent-author') {
    return { name: 'submit_independent_checks', input: { checks: [{
      criterionId: 'objective',
      body: "const fs = await import('node:fs/promises'); check((await fs.readFile('color.cjs','utf8')).includes(\"desktop = 'Green'\"));",
    }] } }
  }
  if (!used('read_file')) return { name: 'read_file', input: { path: file } }
  if (used('write_file')) return { name: 'propose_changeset', input: { summary } }
  const previous = body.messages.filter(m => m.role === 'tool').at(-1)
  const { hash } = JSON.parse(previous?.content ?? '{}')
  assert.equal(typeof hash, 'string')
  return { name: 'write_file', input: { path: file, expectedHash: hash, content: fixed } }
}

/** Reply at the provider HTTP boundary. No network, credentials or model billing.
 * Synthetic usage drives the real accounting code and must never be compared as cost.
 */
export function deliveryFixtureResponse(arm: string, stage: string, body: ChatRequest, fixed: string, original?: string): Response {
  return replayResponse(body, nextStep(arm, stage, body, fixed, original))
}

export function replayResponse(body: ChatRequest, step: string | Call): Response {
  if (typeof step !== 'string') assert(body.tools?.some(t => t.function.name === step.name))
  const reply = typeof step === 'string'
    ? { role: 'assistant', content: step }
    : { role: 'assistant', content: null, tool_calls: [{
        ...(body.stream ? { index: 0 } : {}), id: 'df-' + body.messages.length + '-' + step.name, type: 'function',
        function: { name: step.name, arguments: JSON.stringify(step.input) },
      }] }
  const finish = typeof step === 'string' ? 'stop' : 'tool_calls'
  const usage = { prompt_tokens: 50, completion_tokens: 10, total_tokens: 60, prompt_cache_hit_tokens: 0, prompt_cache_miss_tokens: 50 }
  const header = { id: 'df-fixture', model: body.model, created: 1 }
  if (!body.stream) return Response.json({ ...header, object: 'chat.completion',
    choices: [{ index: 0, message: reply, finish_reason: finish }], usage })
  const chunk = { ...header, object: 'chat.completion.chunk' }
  const data = [
    { ...chunk, choices: [{ index: 0, delta: reply, finish_reason: null }] },
    { ...chunk, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage },
  ].map(item => 'data: ' + JSON.stringify(item) + '\n\n').join('')
  return new Response(data + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
}
