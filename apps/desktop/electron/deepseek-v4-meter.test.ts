import { describe, expect, it } from 'vitest'
import { countV4Text } from './deepseek-v4-meter.js'

// Reference outputs from tokenizers 0.22.1, official V4 Flash and Pro tokenizer.json.
describe('DeepSeek V4 offline text meter', () => {
  it('distinguishes special markers for V4.1 while sharing the regular merges', () => {
    const markers = ['<｜System｜>', '<｜image｜>', '<｜deepseek_image｜>']
    expect(markers.map((s) => countV4Text(s, 'v4'))).toEqual([5, 1, 7])
    expect(markers.map((s) => countV4Text(s, 'v4.1'))).toEqual([1, 5, 1])
  })
  it('uses Unicode White_Space including NEL and excluding the byte-order mark', () => {
    expect(countV4Text(' \u0085')).toBe(2)
    expect(countV4Text('\ufeff \u0085')).toBe(3)
  })
  it('matches the published tokenizer on the same input, including whitespace and special tokens', () => {
    const inputs = [
      '',
      'DevFlow Studio checks queued tasks.',
      '确认方案，保留回滚条件。',
      'const update = (n: number) => n + 1;\n',
      '🚀👨‍👩‍👧‍👦 ✅ e\u0301',
      'try 1234567.8900 こんにちは\r\n',
      '<｜User｜>hi<｜Assistant｜>',
      '{"type":"object","properties":{"path":{"type":"string"}}}',
      '工单-1234567🍵',
      'x'.repeat(50_000),
      ' '.repeat(5_096),
      'abc123👨‍💻测\n'.repeat(125),
    ]
    expect(inputs.map((s) => countV4Text(s))).toEqual([0, 8, 8, 14, 16, 16, 3, 14, 8, 6250, 41, 1125])
  })
})
