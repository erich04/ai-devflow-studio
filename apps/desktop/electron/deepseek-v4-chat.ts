import type { NativeToolCall, NativeToolMessage } from '@ai-devflow/shared'
import { countV4Text as bpe, type V4Encoding } from './deepseek-v4-meter'

// Measured once with the upstream encoder. Avoid bundling its full instruction
// template. Provider-side transforms and token merges at joins can still differ.
const toolsPreamble = { v4: 221, 'v4.1': 211 }
const maxThinkingPreamble = 79
const numericThinkingPreamble = 25
function unsupported(): never {
  throw new Error('Unsupported V4 native message shape')
}

// Match the reference JSON separators without altering punctuation in strings.
function formatted(value: unknown): string {
  const source = JSON.stringify(value)
  if (source === undefined) return unsupported()
  let quoted = false
  let offset = 0
  let result = ''
  for (let i = 0; i < source.length; i++) {
    const char = source[i]
    if (quoted && char === '\\') i++
    else if (char === '"') quoted = !quoted
    else if (!quoted && (char === ',' || char === ':')) {
      result += source.slice(offset, i + 1) + ' '
      offset = i + 1
    }
  }
  return result + source.slice(offset)
}

function renderCalls(calls: NativeToolCall[], encoding: V4Encoding): string {
  const tag = encoding === 'v4.1' ? '｜DSML｜ ' : '｜DSML｜'
  const block = encoding === 'v4.1' ? 'calls' : 'tool_calls'
  const invocations = calls.map((call) => {
    if (typeof call.function.name !== 'string') return unsupported()
    const args = JSON.parse(call.function.arguments)
    if (!args || typeof args !== 'object' || Array.isArray(args)) return unsupported()
    const parameters = Object.entries(args).map(([key, value]) => {
      const plain = typeof value === 'string'
      return (
        '<' +
        tag +
        'parameter name="' +
        key +
        '" string="' +
        plain +
        '">' +
        (plain ? value : formatted(value)) +
        '</' +
        tag +
        'parameter>'
      )
    })
    return '<' + tag + 'invoke name="' + call.function.name + '">\n' + parameters.join('\n') + '\n</' + tag + 'invoke>'
  })
  return '\n\n<' + tag + block + '>\n' + invocations.join('\n') + '\n</' + tag + block + '>'
}

/** The native path has one system message followed by text and tool exchanges.
 * Use the actual wire history, which may already have discarded old reasoning. */
export function estimateV4Chat(wire: string, encoding: V4Encoding = 'v4') {
  const countV4Text = (s: string) => bpe(s, encoding)
  const { messages, tools, thinking, reasoning_effort } = JSON.parse(wire) as {
    messages: [{ role: 'system'; content: string }, ...NativeToolMessage[]]
    tools?: { function: Record<string, unknown> }[]
    thinking?: { type: string }
    reasoning_effort?: string
  }
  if (
    !Array.isArray(messages) ||
    messages[0]?.role !== 'system' ||
    typeof messages[0].content !== 'string' ||
    (tools !== undefined && !Array.isArray(tools))
  )
    return unsupported()
  const [system, ...history] = messages
  const hasTools = Boolean(tools?.length)
  const enabled = thinking?.type === 'enabled'
  const schemaTokens = hasTools ? countV4Text(tools!.map((t) => formatted(t.function)).join('\n')) : 0
  let protocolTokens = 1 // beginning of sentence
  if (encoding === 'v4.1') protocolTokens += 1 + (enabled ? numericThinkingPreamble : 0)
  else if (enabled && reasoning_effort === 'max') protocolTokens += maxThinkingPreamble
  const systemTokens = countV4Text(system.content)
  let contentTokens = systemTokens
  if (hasTools) protocolTokens += toolsPreamble[encoding] + countV4Text(system.content + '\n\n') - systemTokens
  let inUserGroup = false
  const finishGroup = () => {
    if (inUserGroup) {
      protocolTokens += 3 // user, assistant, and one open or closed thinking marker
      inUserGroup = false
    }
  }
  let previousAssistant = false
  for (const m of history) {
    if (typeof m.content !== 'string' && !(m.role === 'assistant' && m.content === null)) return unsupported()
    const body = m.content ?? ''
    if (m.role === 'assistant') {
      // The hosted V4.1 API inserts another header between consecutive folded results.
      if (previousAssistant && encoding === 'v4.1') protocolTokens += 2
      finishGroup()
      if (enabled && hasTools) {
        contentTokens += countV4Text(m.reasoning_content ?? '')
        protocolTokens++ // end of reasoning
      }
      contentTokens += countV4Text(body)
      if (m.tool_calls?.length) protocolTokens += countV4Text(renderCalls(m.tool_calls, encoding))
      protocolTokens++ // end of sentence
    } else if (m.role === 'tool' || m.role === 'user') {
      if (inUserGroup) protocolTokens += 1 // blank line separator
      inUserGroup = true
      const raw = countV4Text(body)
      contentTokens += raw
      if (m.role === 'tool') {
        const turn = '<tool_result>' + body + '</tool_result>'
        protocolTokens += countV4Text(turn) - raw
      }
    } else return unsupported()
    previousAssistant = m.role === 'assistant'
  }
  finishGroup()
  return { tokens: contentTokens + schemaTokens + protocolTokens, contentTokens, schemaTokens, protocolTokens }
}
