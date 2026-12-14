// @vitest-environment node
import { expect, it } from 'vitest'
import { codingDigest } from '../coding-candidate-workspace'
import { reviewCodingSource } from '../coding-source-diagnostics'

const check = (source: string, path = 'next.ts') =>
  reviewCodingSource(path, Buffer.from(source), codingDigest(source))

it.each(['next.ts', 'next.tsx', 'next.cts', 'next.mts'])(
  'reports a duplicate body inside one class in %s without disclosing identifiers',
  (path) => {
    const source = [
      'export const Class = class {',
      '  privateOnly() { return 1 }',
      '  privateOnly(newOption = true) { return newOption ? 2 : 1 }',
      '}',
    ].join('\n')
    const report = check(source, path)
    expect(report.syntax?.status).toBe('no_syntax_errors')
    expect(report.duplicate).toMatchObject({
      first: { line: 2, column: 3 },
      second: { line: 3, column: 3 },
      path,
      hash: codingDigest(source),
    })
    expect(JSON.stringify(report)).not.toContain('privateOnly')
  },
)

it.each([
  'class C { f(x:number):number; f():number; f(x=0){return x} }',
  'class C { static f(){} f(){} }',
  'class C { get f(){return 0} set f(x:number){} }',
  'class A { f(){} } class B { f(){} }',
  'class C { [compute()](){} [compute()](){} }',
  'class C { f(){} /* f(){} */ }',
  '// @ts-nocheck\nclass C { f(){} f(){} }',
  'class C { f(){} f(){} }\n}',
])(
  'leaves overloads, distinct symbols, suppressed checks and invalid syntax to their own checks (%s)',
  (source) => {
    expect(check(source).duplicate).toBeUndefined()
  },
)
it('does not object to a JavaScript class, declarations, unreadable bytes or a file beyond the parser limit', () => {
  const text = 'class C { foo(){} foo(){} }'
  for (const name of ['f.js', 'f.mjs', 'f.jsx', 'f.d.ts']) expect(check(text, name).duplicate).toBeUndefined()
  expect(check('\0' + text).duplicate).toBeUndefined()
  expect(check(' '.repeat(1024 * 1024) + text).duplicate).toBeUndefined()
})

it('keeps a directive on another line or inside a string from hiding a duplicate', () => {
  for (const prefix of ['const hint = "@ts-ignore"', '// @ts-expect-error\nconst v:number = "1"']) {
    const report = check(prefix + '\nclass C { f(){} f(){} }')
    expect(report.duplicate).toBeDefined()
  }
  expect(
    check('class C {\n // @ts-expect-error\n f(){}\n // @ts-expect-error\n f(){}\n}').duplicate,
  ).toBeUndefined()
})
