// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { controlStatus, summarizeControls } from './control-compatibility.mjs'
const ok = {
  code: 0,
  total: 3,
  green: 3,
  red: 0,
  skipped: 0,
  errors: 0,
  timedOut: false,
  passed: true,
  caseDigest: '4'.repeat(64),
  reportDigest: '1'.repeat(64),
}
const red = { ...ok, code: 1, green: 2, red: 1, passed: false }
const observed = { baseline: ok, reference: red, expected: 3 }
describe('public controls on the reference product', () => {
  it('requires identical runnable controls, including the reference run with the original tests', () => {
    expect(controlStatus({ ...observed, reference: ok })).toBe('pass')
    expect(controlStatus(observed)).toBe('reference_failed')
    for (const result of [
      { ...red, caseDigest: 'b'.repeat(64) },
      { ...red, caseDigest: undefined },
      { ...ok, skipped: 1 },
      { ...ok, green: 2 },
      { ...ok, reportDigest: '' },
      { ...red, error: 'incomplete_suite' },
      { ...red, timedOut: true },
      { ...red, errors: 1 },
      { ...red, code: 2 },
    ]) {
      expect(controlStatus({ ...observed, reference: result })).toBe('inconclusive')
    }
    expect(controlStatus({ ...observed, expected: 2 })).toBe('inconclusive')
    expect(controlStatus({ ...observed, baseline: red })).toBe('inconclusive')
  })
  it('never hides a missing control or calls a reference failure an agent defect', () => {
    const rows = [
      { ...observed, id: 'repo-02' },
      { ...observed, id: 'repo-03', reference: ok },
    ]
    expect(summarizeControls(['repo-02', 'repo-03'], rows)).toEqual({
      pass: 1,
      reference_failed: 1,
      inconclusive: 0,
    })
    for (const input of [rows.slice(1), [rows[0], rows[0]], rows.slice().reverse()])
      expect(() => summarizeControls(['repo-02', 'repo-03'], input)).toThrow()
  })
})
