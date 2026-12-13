// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { validateNativeHistory, type NativeToolMessage } from '@ai-devflow/shared'
import { CloudContext, historyAction } from './cloud-context'

const turn = (id: string, result: string): NativeToolMessage[] => [
  { role:'assistant', content:null, tool_calls:[{id,type:'function',function:{name:'read_file',arguments:'{"path":"a"}'}}] },
  { role:'tool',tool_call_id:id,content:result },
]
const serialize = (messages: NativeToolMessage[]) => JSON.stringify({messages})

describe('bounded lease context', () => {
  it.each([0, 3200])('uses reported prompt and cache usage to decide whether to preserve the prefix (%i cached)', cached => {
    const view = new CloudContext(12288, 8192)
    const first: NativeToolMessage[] = [{role:'user',content:'original'}, ...turn('a','old '.repeat(1800))]
    view.project(first, serialize)
    view.observe(3400, cached)
    const second = view.project([...first, ...turn('b','current')], serialize)
    validateNativeHistory(second.messages)
    expect(second.body.includes('old '.repeat(500))).toBe(Boolean(cached))
    expect(view.summary().cacheDeferrals).toBe(cached ? 1 : 0)
    expect(second.body).toContain('original')
    expect(second.body).toContain('current')
    if (cached) {
      view.observe(4000, cached)
      const pressure = view.project([...second.messages, ...turn('c','newest')], serialize)
      expect(pressure.body).toContain('Historical tool evidence')
      expect(pressure.body).not.toContain('old '.repeat(500))
      validateNativeHistory(pressure.messages)
    }
  })
  it.each([false,true])('preserves the newest exchange across trailing host hints (overflow=%s)', overflow => {
    const view = new CloudContext(12288,8192)
    const recent: NativeToolMessage[] = [
      ...turn('b','current '.repeat(750)),
      {role:'user',content:'Three replies left.'},
      {role:'user',content:'Avoid rereading unchanged files.'},
    ]
    const projected = view.project([
      {role:'user',content:'Approved task'}, ...turn('a','old '.repeat(1750)), ...recent,
    ],serialize,overflow)
    validateNativeHistory(projected.messages)
    expect(projected.messages.slice(-recent.length)).toEqual(recent)
    expect(projected.body).not.toContain('old '.repeat(500))
    expect(view.summary().collapsedSpans).toBe(1)
    expect(() => new CloudContext(12288,8192).project([
      {role:'user',content:'Approved task'},...recent,
    ],serialize,true)).toThrow('context exceeds size limit')
  })
  it('keeps archives local to a lease, redacts before paging and reports evictions without switching sources', () => {
    const view = new CloudContext(12288,8192)
    const read = historyAction({toolCallId:'a',offset:0,limit:500})
    view.remember('a', 'public ' + 'sk-' + '1'.repeat(32))
    expect(view.recover(read)).toContain('public')
    expect(view.recover(read)).not.toContain('1'.repeat(32))
    expect(new CloudContext(12288,8192).recover(read)).toContain('history_unavailable')
    view.remember('b','x'.repeat(8 * 1024 * 1024))
    expect(view.recover(read)).toContain('history_unavailable')
    expect(view.summary()).toMatchObject({evictions:1, misses:1})
    for (const input of [{toolCallId:'../x'}, {toolCallId:'a',jobId:'other'}, {toolCallId:'a',limit:100000}])
      expect(() => historyAction(input)).toThrow()
  })
})
