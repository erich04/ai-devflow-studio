// @vitest-environment node
import { expect, it } from 'vitest'
import { reviewRewrite } from './rewrite-review'

const original = 'const x=0\nif (isVisible) {\n  return "internal_value"\n}\n'
const next = original.replace('internal_value', 'public_value')
const run = (before: string, after: string) => reviewRewrite(Buffer.from(before), Buffer.from(after))

it('points to isolated edits in a larger rewrite, even after lines have shifted', () => {
  const changed = run(original, '// reason\n' + next)
  expect(changed).toMatchObject({ lines: [4], total: 1 })
  expect(JSON.stringify(changed)).not.toMatch(/internal_value|public_value|isVisible/)
  expect(run(original, next)).toBeUndefined()
  expect(
    run(original, '// reason\n' + original.replace('  return', 'return').replaceAll('\n', '\r\n')),
  ).toBeUndefined()
})

it('omits ambiguous anchors, binary input, large files and invalid encodings', () => {
  expect(run(original.repeat(2), '// note\n' + next)).toBeUndefined()
  expect(run(original, '// note\n' + next.repeat(2))).toBeUndefined()
  for (const prefix of [Buffer.from([0]), Buffer.from([0xff]), Buffer.alloc(512 * 1024, 65)]) {
    expect(
      reviewRewrite(Buffer.concat([prefix, Buffer.from(original)]), Buffer.from('// note\n' + next)),
    ).toBeUndefined()
  }
})

it('binds the line numbers to the rewrite and caps the advice', () => {
  const rows = Array.from({ length: 15 }, (_, i) => original.replace('isVisible', 'v' + i)).join('')
  const warning = run(rows, rows.replaceAll('internal_value', 'public_value'))
  expect(warning?.total).toBe(15)
  expect(warning?.lines).toEqual([3, 7, 11, 15, 19, 23, 27, 31])
})
