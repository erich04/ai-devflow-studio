import { describe, expect, it } from 'vitest'
import { estimateV4Chat } from './deepseek-v4-chat.js'

describe('DeepSeek V4 native request framing estimate', () => {
  const messages = [
    { role: 'system', content: 'Hi' },
    { role: 'user', content: 'test' },
  ]
  const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }]
  const history = [
    ...messages,
    {
      role: 'assistant',
      content: '',
      reasoning_content: 'think',
      tool_calls: [{ id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"path":"hi","n":3}' } }],
    },
    { role: 'tool', tool_call_id: 't1', content: 'hello' },
  ]
  // Cross-checked against encoding_dsv4.py with the same system, tools and messages.
  it('counts the content, tool schema, and chat frame, excluding HTTP metadata', () => {
    expect(estimateV4Chat(JSON.stringify({ messages }))).toEqual({
      tokens: 6,
      contentTokens: 2,
      schemaTokens: 0,
      protocolTokens: 4,
    })
    expect(estimateV4Chat(JSON.stringify({ messages, tools, trace_id: 'x'.repeat(1500) }))).toEqual({
      tokens: 245,
      contentTokens: 2,
      schemaTokens: 17,
      protocolTokens: 226,
    })
    expect(estimateV4Chat(JSON.stringify({ messages: [...messages, messages[1]] })).tokens).toBe(8)
  })
  it('includes tool calls and results, retained reasoning, and the max effort prefix', () => {
    expect(estimateV4Chat(JSON.stringify({ messages: history, tools })).tokens).toBe(317)
    expect(
      estimateV4Chat(
        JSON.stringify({ messages: history, tools, thinking: { type: 'enabled' }, reasoning_effort: 'max' }),
      ).tokens,
    ).toBe(398)
    expect(estimateV4Chat(JSON.stringify({ messages: history, tools: [...tools, ...tools] })).tokens).toBe(334)
  })
  it('uses the new system marker, tool syntax, and thinking instructions for V4.1 Flash', () => {
    const estimate = (wire: object) => estimateV4Chat(JSON.stringify(wire), 'v4.1').tokens
    expect(estimate({ messages })).toBe(7)
    expect(estimate({ messages, tools })).toBe(236)
    expect(estimate({ messages: history, tools })).toBe(302)
    for (const reasoning_effort of ['low', 'high', 'max']) {
      expect(estimate({ messages: history, tools, thinking: { type: 'enabled' }, reasoning_effort })).toBe(329)
    }
  })
  it('includes the observed V4.1 server frame between successive folded assistant results', () => {
    // Same four inputs against the hosted service. The local reference template
    // alone omits the additional two tokens at each consecutive assistant turn.
    const estimates = [1, 2, 3, 8].map(
      (n) =>
        estimateV4Chat(
          JSON.stringify({
            messages: [
              { role: 'system', content: 'Reply OK' },
              { role: 'user', content: 'go' },
              ...Array.from({ length: n }, () => ({ role: 'assistant', content: 'done' })),
              { role: 'user', content: 'ok' },
            ],
          }),
          'v4.1',
        ).tokens,
    )
    expect(estimates).toEqual([14, 18, 22, 42])
  })
  it('rejects unrelated wire envelopes and unsupported blocks so the caller can label fallback', () => {
    for (const invalid of [
      'invalid',
      '{}',
      '{"messages":[{"role":"user","content":[]}]}',
      JSON.stringify({ messages: [messages[0], { role: 'user', content: [{ type: 'image' }] }] }),
    ]) {
      expect(() => estimateV4Chat(invalid)).toThrow()
    }
  })
})
