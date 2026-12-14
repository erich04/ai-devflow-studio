// @vitest-environment node
import { expect, it } from 'vitest'
import { selectionIndex, variationBatch } from './selection-focus'

const evidence = (path: string, length = 13000) => ({
  path,
  content:
    'const value = 1;\n'.repeat(Math.floor(length / 34)) +
    '\nfunction persistLater() {}\n' +
    '// unrelated\n'.repeat(Math.floor(length / 26)),
  truncated: false,
})
const units = [
  { id: 'r1.1', criterionId: 'main', text: '调用 persistLater 时保持顺序。' },
  { id: 'r1.2', criterionId: 'main', text: '”。' },
  { id: 'r1.3', criterionId: 'main', text: '不要修改已有测试。' },
  { id: 'r1.4', criterionId: 'main', text: '在关闭后丢弃返回值。' },
]
it('keeps every selectable control, source identity and topic without carrying full files into selection', () => {
  const fixtures = Array.from({ length: 7 }, (_, i) => ({
    path: 'test' + i + '.ts',
    fixture: 'f' + (i + 1),
    anchors: [{ key: 'f' + (i + 1) + ':t1', title: 'Call persistLater', behavior: { actions: ['persistLater'] } }],
    production: evidence('src/' + i + '.ts'),
  }))
  const contracts = Array.from({ length: 8 }, (_, i) => evidence('docs/' + i + '.md'))
  const out = selectionIndex('persistLater', units, fixtures, contracts)
  expect(out.fixtures.map((f) => f.anchors)).toEqual(fixtures.map((f) => f.anchors))
  expect(out.baselineContractExcerpts.map((c) => c.path)).toEqual(contracts.map((c) => c.path))
  for (const f of out.fixtures) {
    expect(f.production?.content).toContain('persistLater')
    expect(f.production?.truncated).toBe(true)
  }
  expect(out.fixtures.reduce((n, f) => n + (f.production?.content.length ?? 0), 0)).toBeLessThanOrEqual(9000)
  expect(out.baselineContractExcerpts.reduce((n, c) => n + c.content.length, 0)).toBeLessThanOrEqual(5000)
  expect(out.coverageChecklist.all).toEqual(units.map((u) => u.id))
  expect(out.coverageChecklist.deliveryHints).toEqual(['r1.3'])
  expect(out.coverageChecklist.readTogether).toEqual([['r1.1', 'r1.2']])
  expect(fixtures[0]!.production.truncated).toBe(false)
  const next = selectionIndex('persistLater', units.slice(1), fixtures, contracts)
  expect(next.coverageChecklist.readTogether).toEqual([])
  expect(next.coverageChecklist.all).not.toContain('r1.1')
  expect(next.fixtures).toEqual(out.fixtures)
})
it('scales the writing batch by distinct setup size without skipping or splitting a scenario', () => {
  const list = [1, 1, 2, 3, 4].map((i, j) => ({ fixture: 'f' + i, anchor: 't' + (j + 1) }))
  expect(variationBatch(list, () => ({ setup: 100, body: 200 }))).toEqual(list.slice(0, 4))
  expect(variationBatch(list, () => ({ setup: 25000, body: 1600 }))).toEqual(list.slice(0, 2))
  expect(variationBatch(list, () => ({ setup: 55000, body: 1600 }))).toEqual(list.slice(0, 1))
  expect(variationBatch([], () => ({ setup: 1, body: 2 }))).toEqual([])
})
