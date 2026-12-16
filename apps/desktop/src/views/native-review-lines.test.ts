import { expect, it } from 'vitest'
import { nativeReviewLines, type NativeFile } from './native-review-lines'

const file: NativeFile = { path: 'x.ts', kind: 'update', beforeHash: 'a', afterHash: 'b', binary: false, numbered: true,
  diff: '--- x.ts\n-one\n-two\n-three\n-\n+++ x.ts\n+one\n+new\n+extra\n+three\n+' }

it('uses real line positions for both sides and ignores unchanged regions', () => {
  expect(nativeReviewLines(file)).toEqual([
    { side: '旧版', number: 2, text: 'two' },
    { side: '新版', number: 2, text: 'new' },
    { side: '新版', number: 3, text: 'extra' },
  ])
  expect(nativeReviewLines({ ...file, diff: '--- x.ts\n-\n+++ x.ts\n+++ x.ts\n+' })).toEqual([
    { side: '新版', number: 1, text: '++ x.ts' },
  ])
})

it('falls back to original review for unsupported, incomplete or excessive material', () => {
  const { numbered: _, ...legacy } = file
  for (const example of [legacy, { ...file, binary: true }, { ...file, truncated: true },
    { ...file, diff: file.diff.replace('--- x.ts', '--- y.ts') }, { ...file, diff: file.diff.replace('-one', 'one') },
    { ...file, diff: file.diff + '\n+more'.repeat(1500) }]) expect(nativeReviewLines(example)).toBeUndefined()
})
