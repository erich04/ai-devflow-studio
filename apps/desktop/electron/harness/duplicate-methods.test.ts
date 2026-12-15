// @vitest-environment node
import { expect, it } from 'vitest'
import { codingDigest } from '../coding-candidate-workspace'
import { reviewCodingChange, reviewCodingSource } from '../coding-source-diagnostics'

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

it.each([
  "f(){} 'f'(){}",
  "2(){} '2'(){}",
  "['f'](){} f(){}",
  '#p(){} #p(){}',
  'f(){}\n // comment mentions @ts-ignore\n f(){}',
  'f(){}\n // @ts-expect-error\n f(){}',
])('finds statically identical names without honoring comments that do not suppress both errors (%s)', (body) => {
  expect(check('class C { ' + body + ' }').duplicate).toBeDefined()
})

it('does not confuse a private name with a string literal or a static body with an instance member', () => {
  expect(check("class C { #f(){} '#f'(){} static 'g'(){} g(){} }").duplicate).toBeUndefined()
  expect(check('// this example mentions @ts-nocheck\nclass C { f(){} f(){} }').duplicate).toBeDefined()
})

it('compares the number of bodies and returns no names or unrelated baseline conflicts', async () => {
  const before = Buffer.from('class SensitiveClass {\n  hidden() {}\n  hidden() {}\n}\n')
  const base = { size: before.length, hash: codingDigest(before) }
  const compare = async (source: string) =>
    reviewCodingChange('main.ts', Buffer.from(source), codingDigest(source), base, async (hash) => {
      expect(hash).toBe(base.hash)
      return before
    })
  const shifted = await compare('const v=0\n' + before.toString())
  expect(shifted.duplicate).toBeUndefined()
  const added = await compare(before.toString().replace('\n}\n', "\n  'hidden'() {}\n}\n"))
  expect(added.duplicate).toMatchObject({ first: { line: 2 }, second: { line: 4 } })
  expect(JSON.stringify(added)).not.toMatch(/SensitiveClass|hidden/)
  const clean = Buffer.from('export class C { f() {} }')
  let loaded = false
  await reviewCodingChange('main.ts', clean, codingDigest(clean), base, async () => {
    loaded = true
    return before
  })
  expect(loaded).toBe(false)
})

function compareFiles(baseline: string, source: string) {
  const saved = { size: Buffer.byteLength(baseline), hash: codingDigest(baseline) }
  return reviewCodingChange('example.ts', Buffer.from(source), codingDigest(source), saved, async () =>
    Buffer.from(baseline),
  )
}

it.each([
  ['namespace A', 'namespace B'],
  ['function makeA()', 'function makeB()'],
  ['const a = () =>', 'const b = () =>'],
  ['buildA()', 'buildB()'],
])('attributes duplicate bodies to their enclosing declaration in %s', async (a, b) => {
  const block = (parent: string, duplicate: boolean) =>
    parent + ' { class Inner { f() {} ' + (duplicate ? 'f() {}' : '') + ' } }'
  const wrap = (text: string) => (a.startsWith('build') ? 'class Factory { ' + text + ' }' : text)
  const original = wrap(block(a, true))
  const changed = await compareFiles(original, wrap(block(a, false) + '\n' + block(b, true)))
  expect(changed.duplicate).toMatchObject({ first: { line: 2 }, second: { line: 2 } })
  expect(JSON.stringify(changed)).not.toContain('Inner')
  const retained = await compareFiles(original, wrap(block(a, true) + '\n' + block(b, false)))
  expect(retained.duplicate).toBeUndefined()
})

it('compares recovered declarations when an unrelated baseline parse error is repaired', async () => {
  const good = 'class C { f(){} }'
  const bad = 'class C { f(){} f(){} }'
  const broken = '\nconst x = ;'
  expect((await compareFiles(good + broken, bad)).duplicate).toBeDefined()
  expect((await compareFiles(bad + broken, bad)).duplicate).toBeUndefined()
})
