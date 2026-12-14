// @vitest-environment node
import { it, expect } from 'vitest'
import { nearbyLines } from './nearby-lines'

function scan(query: string, files: Record<string, string>) {
  const index = nearbyLines(query)
  for (const [path, body] of Object.entries(files)) index?.visit(path, body.split('\n'))
  return index?.result()
}
it('suggests coordinates, never contents, with distinct terms on one line', () => {
  const files = {
    'src/partial.ts': '// map billing',
    'src/full.ts': '// no\nfunction mapBillingResponse(){return PRIVATE_DETAIL}',
    'src/separate.ts': '// billing\n// response',
    'credentials/private.ts': 'mapBillingResponse',
    'test.txt': 'billing billing',
  }
  const result = scan('map billing response', files)
  expect(result?.candidates).toEqual([
    { path: 'src/full.ts', line: 2, basis: 'terms' },
    { path: 'src/partial.ts', line: 1, basis: 'terms' },
  ])
  expect(JSON.stringify(result)).not.toContain('PRIVATE_DETAIL')
  expect(scan('previousBillingResponse', files)?.candidates).toEqual([
    { path: 'src/full.ts', line: 2, basis: 'terms' },
  ])
  expect(scan('搜索 过期', { 'src/one.ts': '查找过期记录\n忽略过期的搜索结果' })?.candidates[0]?.line).toBe(2)
})
it('keeps the scope narrow, handles path-only clues, and omits unsafe or very broad queries', () => {
  const files = { 'src/editor.ts': 'export const value=1' }
  expect(scan('editor.ts', files)?.candidates).toEqual([{ path: 'src/editor.ts', basis: 'filename' }])
  for (const q of ['public', 'a|b', '\n', '.*', 'a'.repeat(300), 'const|.*', 'x'.repeat(80) + '\nexport const'])
    expect(scan(q, files)).toBeUndefined()
  expect(scan('editor.ts', { 'credentials/editor.ts': 'export const value=1' })).toBeUndefined()
  expect(scan('editor.ts', { '.env.local/editor.ts': 'export const value=1' })).toBeUndefined()
})
it('limits alternatives to three files and ignores one implausibly long line', () => {
  const files = Object.fromEntries(
    Array.from({ length: 12 }, (_, i) => [
      'src/' + i + '.ts',
      'a'.repeat(30000) + ' display user\nconst displayUser = 4',
    ]),
  )
  const results = scan('show user display', files)
  expect(results?.candidates).toHaveLength(3)
  expect(results?.candidates.every((c) => c.line === 2)).toBe(true)
})

it('breaks ties in favor of a declaration while preserving higher term coverage', () => {
  const results = scan('inspect cart total', {
    'app/entry.ts': 'return cart.total()',
    'app/cart-helper.test.ts': 'const cartTotal = 3',
    'app/cart-helper.ts': '// new\nfunction cartTotal(){}',
    'app/code.ts': 'inspect(cart.total())',
  })
  expect(results?.candidates.map((c) => [c.path, c.line])).toEqual([
    ['app/code.ts', 1],
    ['app/cart-helper.ts', 2],
    ['app/cart-helper.test.ts', 1],
  ])
})
