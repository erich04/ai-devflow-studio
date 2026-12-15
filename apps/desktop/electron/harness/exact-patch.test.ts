// @vitest-environment node
import { expect, it } from 'vitest'
import { applyExactPatch } from './exact-patch'

it('anchors each edit in the same observed text even if a replacement introduces another anchor', () => {
  const file = Buffer.from('\uFEFFconst a = 1\r\nconst untouched = /^(?:x|y)$/u\r\nconst b = 2\r\n')
  const result = applyExactPatch(file, {
    before: 'const b = 2\n',
    after: "const b = '$&'\n",
    additional: [{ before: 'const a = 1', after: 'const b = 2\nconst a = 3' }],
  })
  expect(result).toBe("\uFEFFconst b = 2\r\nconst a = 3\r\nconst untouched = /^(?:x|y)$/u\r\nconst b = '$&'\r\n")
})

it('rejects ambiguous self-overlaps, empty, missing, overlapping or generated anchors without echoing source', () => {
  expect(() => applyExactPatch(Buffer.from('aaa'), { before: 'aa', after: '' })).toThrow('more than once')
  const run = (before: string) =>
    applyExactPatch(Buffer.from('alpha omega'), {
      before: 'alpha',
      after: 'new-value',
      additional: [{ before, after: '' }],
    })
  expect(() => run('')).toThrow('nonempty')
  expect(() => run('pha o')).toThrow('overlap')
  expect(() => run('new-value')).toThrow('not found')
  expect(() => run('not-present')).toThrow(/^Patch context .*2.*No edit was applied/)
  expect(() => run('not-present')).not.toThrow('not-present')
  expect(run('omega')).toBe('new-value ')
})

it('bounds the combined text on both sides of multiple replacements', () => {
  const long = 'x'.repeat(60_000)
  for (const after of [true, false]) {
    expect(() =>
      applyExactPatch(Buffer.from('a' + long), {
        before: 'a',
        after: 'b',
        additional: [{ before: after ? 'x' : long, after: after ? long : '' }],
      }),
    ).toThrow('limit')
  }
})

it('distinguishes copied placeholders and duplicated escapes without replacing nonmatching text', () => {
  const original = String.raw`const parts = line.split(/\b\d+\b/u)`
  const bytes = Buffer.from(original)
  const masked = { before: 'const parts = line.split([REDACTED:local_absolute_path])', after: 'changed' }
  const escaped = { before: original.replaceAll('\\', '\\\\'), after: 'changed' }
  expect(() => applyExactPatch(bytes, masked)).toThrow(/redacted.*No edit was applied/)
  expect(() => applyExactPatch(bytes, escaped)).toThrow(/double.*backslash.*No edit was applied/)
  expect(() => applyExactPatch(bytes, { ...escaped, before: escaped.before + 'unseen' })).toThrow(/was not found/)
  expect(bytes.toString()).toBe(original)
  // A literal is a valid anchor when it really is present.
  expect(applyExactPatch(Buffer.from(escaped.before), escaped)).toBe('changed')
})

it('does not use a masked path as an anchor when another line includes the marker literally', () => {
  const marker = '[REDACTED:local_absolute_path]'
  const bytes = Buffer.from('const path = "/private/fixture/folder"\nconst expected = "' + marker + '"')
  expect(() => applyExactPatch(bytes, { before: marker, after: 'elsewhere' })).toThrow(/redacted placeholder/)
  expect(() =>
    applyExactPatch(bytes, {
      before: 'const path',
      after: 'const target',
      additional: [{ before: marker, after: 'elsewhere' }],
    }),
  ).toThrow(/redacted placeholder/)
})
