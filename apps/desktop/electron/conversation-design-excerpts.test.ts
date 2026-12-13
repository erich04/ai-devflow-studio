import { it, expect } from 'vitest'
import { designExcerpts } from './conversation-design-excerpts'

it('counts exact whole clauses rather than occurrences inside another, negated clause', () => {
  const phrase = '焦点移到当前选中的筛选按钮'
  const text = '禁止' + phrase + '。\n  ' + phrase + '。'
  expect(designExcerpts(text, [phrase])).toEqual([
    { quote: phrase, start: text.lastIndexOf(phrase), end: text.length - 1 },
  ])
  expect(designExcerpts('禁止' + phrase, [phrase])).toEqual([])
  expect(designExcerpts(text, ['#' + phrase])).toEqual([])
  expect(designExcerpts('已批准' + phrase + '。' + phrase + '。' + phrase, [phrase])).toEqual([])
})
it('keeps at most three whole excerpts from the redacted material with their UTF-16 offsets', () => {
  const text = '🌷本轮的决定B；决定A需要签字。\n决定C继续处理！决定D另外记录'
  const out = designExcerpts(text, [text, text])
  expect(out.map((x) => text.slice(x.start, x.end))).toEqual(['🌷本轮的决定B', '决定A需要签字', '决定C继续处理'])
})
