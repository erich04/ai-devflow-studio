import { expect, it } from 'vitest'
import { challengeRequirements, decideDevelopment } from './development'

it('constructs a concrete joint case with source indices and keeps inferred risks separate from literal conflicts', () => {
  const probes = challengeRequirements([
    '编辑结束后，焦点回到原行的编辑按钮。',
    '编辑期间拦截了筛选请求，保存或放弃后切换筛选。',
    '剩余未完成项数始终统计所有任务。',
  ])
  expect(probes).toEqual(expect.arrayContaining([
    expect.objectContaining({ risk: 'target_removed', sources: [1, 2], example: expect.stringContaining('absent') }),
    expect.objectContaining({ risk: 'filtered_total', sources: [2, 3] }),
  ]))
  expect(probes.some(p => p.risk === 'incompatible')).toBe(false)
  expect(challengeRequirements(['Must retain the draft.', 'Must not retain the draft.'])).toContainEqual(
    expect.objectContaining({ risk: 'incompatible', sources: [1, 2] }))
  expect(challengeRequirements(['必须保留草稿。', '禁止保留草稿。'])).toHaveLength(1)
  expect(challengeRequirements(['Must retain the draft on failure.', 'Must not retain the draft on success.'])).toEqual([])
  expect(challengeRequirements(['Return focus to the old row if visible, otherwise focus the list.', 'Filter results.'])).not.toContainEqual(
    expect.objectContaining({ risk: 'incompatible' }))
})

it('tests a stated tie break independently of the primary order without inventing one', () => {
  for (const text of [
    'Prefer shorter routes, breaking ties by the earliest departure.',
    'Break ties by supplier rating.',
    'Use distance as a tie-breaker.',
    '同分时按报名时间先后决定名次。', '同次数取最近一次观察。', '次数相同时取最近一次。',
    '优先库存多的，库存相同时按最近入库时间排序。',
  ]) {
    expect(challengeRequirements(['Calculate the shortlist.', text])).toContainEqual(
      expect.objectContaining({ risk: 'tie_break', sources: [2], example: expect.stringContaining('only the secondary') }))
  }
  for (const text of ['Sort by score.', 'Do not break ties.', '同时查询订单。', '同分时不限顺序。', 'A necktie by size.',
    'Do not break ties by timestamp.', 'We do not need a tie-breaker.', '哈希相同时按原样返回。', '密码相同时按原流程继续。']) {
    expect(challengeRequirements([text]).some(p => p.risk === 'tie_break')).toBe(false)
  }
})

it('promotes changing assumptions when the same failure persists, without treating self checks as acceptance', () => {
  const base = { remaining: 10, reads: 3, writes: 0, consecutiveReads: 4, repeats: 0 }
  expect(decideDevelopment(base).next).toBe('implement')
  expect(decideDevelopment({ ...base, writes: 1 }).next).toBe('verify')
  expect(decideDevelopment({ ...base, writes: 1, failure: 'syntax' }).next).toBe('repair_syntax')
  expect(decideDevelopment({ ...base, writes: 1, failure: 'duplicate_implementation' }).next).toBe('repair_implementation')
  expect(decideDevelopment({ ...base, failure: 'preparation' }).next).toBe('inspect_environment')
  expect(decideDevelopment({ ...base, failure: 'assertion', repeats: 2 }).next).toBe('replan')
  expect(decideDevelopment({ ...base, writes: 1, checked: true }).next).toBe('propose')
  expect(decideDevelopment({ ...base, remaining: 1, writes: 1 }).next).toBe('propose')
  expect(decideDevelopment({ ...base, writes: 1, remaining: 1, failure: 'assertion' }).next).toBe('repair_behavior')
})
