import { describe, it, expect } from 'vitest'
import { clarificationScenarios } from './clarification-scenarios'
const sample = '## 验收标准\n1. 编辑完成后，焦点回到原行。\n2. 立即切换到刚刚请求的筛选。'

describe('interaction scenarios independent of model output', () => {
  it('keeps exact disjoint original spans and distinguishes an explicit alternative', () => {
    const rule = '原行消失则焦点改为落在筛选按钮上'
    const [check] = clarificationScenarios(sample)
    expect(check).toMatchObject({ kind: 'target', mode: 'challenge' })
    for (const { start, end, quote } of check!.sources) expect(sample.slice(start, end)).toBe(quote)
    const [withException] = clarificationScenarios(sample + '\n## 例外\n' + rule + '。')
    expect(withException?.mode).toBe('test_exception')
    expect(withException?.exception?.quote).toBe(rule)
    expect(clarificationScenarios(sample + '\n导出优先于排版。')[0]!.mode).toBe('challenge')
  })
  it('skips unrelated text, headings, fenced examples, non-goals and overlapping single obligations', () => {
    for (const text of [
      '点击列表筛选。存储焦点时间戳。',
      '## 非目标\n' + sample.split('\n').slice(1).join('\n'),
      '~~~\n' + sample + '\n~~~',
      '## 恢复焦点\n立即删除原行。',
      '切换筛选后焦点回到原行。',
    ])
      expect(clarificationScenarios(text)).toEqual([])
  })
  it('bounds work and covers non-UI cases in either order', () => {
    expect(clarificationScenarios('每次操作都必须新建独立记录。同一个标识只能产生一笔记录。')[0]?.kind).toBe('once')
    expect(clarificationScenarios('撤销授权时应立即清空缓存。退出后必须原样保留所有草稿。')[0]?.kind).toBe('retain')
    expect(
      clarificationScenarios('Restore focus to the original item. Apply the pending filter immediately.')[0]?.kind,
    ).toBe('target')
    expect(clarificationScenarios(sample.repeat(900))).toHaveLength(1)
    expect(clarificationScenarios('x'.repeat(70000) + sample)).toHaveLength(0)
  })
})
