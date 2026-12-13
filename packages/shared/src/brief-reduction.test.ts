import { it, expect } from 'vitest'
import { briefReduction } from './brief-reduction'
import { briefCapacityMessage, exceedsCodingBrief } from './coding-brief-capacity'

it('compares the preview lower bound to the complete measured bytes without double reservations', () => {
  const size = { clarificationBytes: 6529, designBytes: 21537, minimumBytes: 28847 }
  expect(briefCapacityMessage(size)).toContain('至少腾出 4,849 字节')
  expect(briefCapacityMessage(size)).toContain('最多 16,688 字节')
  expect(briefCapacityMessage(size, 30000)).toContain('最多 15,537 字节')
  expect(briefCapacityMessage(size, 28846)).toContain('最多 16,688 字节')
  expect(briefCapacityMessage({ ...size, designBytes: 1800 })).toContain('还需从其他内容中腾出至少 3,050 字节')
})
it('keeps existing approval thresholds and accounts for a non-empty body', () => {
  const size = { clarificationBytes: 23000, designBytes: 2, minimumBytes: 23998 }
  for (const delta of [0, 1, 2]) {
    const row = { ...size, minimumBytes: size.minimumBytes + delta }
    expect(exceedsCodingBrief(row)).toBe(delta > 0)
    expect(briefReduction({ minimumBytes: row.minimumBytes, bodyBytes: row.designBytes, limitBytes: 24000 })).toEqual({
      cutBytes: delta,
      maxBodyBytes: delta === 2 ? null : 2 - delta,
      otherCuts: Math.max(0, delta - 1),
    })
  }
})
it('never invents precision on invalid sizes', () => {
  const input = { bodyBytes: 12, minimumBytes: 100, limitBytes: 99 }
  for (const invalid of [
    { limitBytes: 0 },
    { bodyBytes: -1 },
    { minimumBytes: 10.2 },
    { minimumBytes: Number.MAX_SAFE_INTEGER },
    { requiredBytes: NaN },
  ]) {
    expect(briefReduction({ ...input, ...invalid })).toBeUndefined()
  }
})
