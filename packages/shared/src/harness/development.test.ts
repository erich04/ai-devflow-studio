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
