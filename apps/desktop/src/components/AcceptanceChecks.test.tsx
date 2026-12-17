import { acceptanceTraceFixture } from '@ai-devflow/shared/fixtures'
import { sha256Text } from '@ai-devflow/shared'
import { render, fireEvent, screen, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { acceptanceLinkFixture } from '../app/acceptance-links.fixture'
import { AcceptanceSummary } from './AcceptanceCoverage'

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
})

it('links selected changes to a criterion, recovers the personal check, and carries confirmed issues to a new draft only', async () => {
  const { input, source } = await acceptanceLinkFixture(await acceptanceTraceFixture())
  const onRepair = vi.fn()
  const props = { approval: input.approval, published: true, evidence: input.evidence, freshness: {}, links: input, onRepair }
  const { unmount } = render(<AcceptanceSummary {...props} />)
  const trigger = await screen.findByRole('button', { name: '核对 AC-1 的实现' })
  fireEvent.click(trigger)
  const dialog = within(screen.getByRole('dialog'))
  fireEvent.click(dialog.getByRole('button', { name: /新第 7 行/ }))
  fireEvent.click(dialog.getByRole('radio', { name: '需返修' }))
  fireEvent.click(dialog.getByRole('button', { name: '保存核对' }))
  expect(onRepair).not.toHaveBeenCalled()
  expect(screen.getByText(/2\/3 条有用例通过/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '只看需核对项' }))
  expect(screen.getByText('我的判断 · 需返修')).toBeVisible()
  expect(screen.queryByText('AC-2')).toBeNull()
  expect(screen.getByText('AC-3')).toBeVisible()
  const file = localStorage.getItem('devflow-checks:' + source.key)
  expect(file).toContain('"line":7')
  expect(file).not.toMatch(/green|colors|user-a/i)
  unmount()
  const { rerender } = render(<AcceptanceSummary {...props} />)
  expect(await screen.findByText(/colors.js · 新第 7 行/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '带 1 条问题去返修' }))
  expect(onRepair).toHaveBeenCalledWith(expect.objectContaining({
    commit: input.delivery.expectedCommitSha, revisionDigest: input.approval.revisionDigest,
    items: [input.approval.items[0]], reason: expect.stringContaining('colors.js'),
  }))
  rerender(<AcceptanceSummary {...props} links={{ ...input, account: 'another' }} />)
  expect(screen.queryByText(/colors.js · 新第 7 行/)).toBeNull()
  await screen.findByRole('button', { name: '核对 AC-1 的实现' })
  expect(screen.queryByRole('button', { name: /去返修/ })).toBeNull()
})

it('does not invent line links or automated passes when the exact code is unavailable', async () => {
  const { input } = await acceptanceLinkFixture(await acceptanceTraceFixture())
  const onRepair = vi.fn()
  vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw Error('Unavailable') })
  render(<AcceptanceSummary approval={input.approval} published evidence={input.evidence}
    freshness={{}} links={{ ...input, diffs: [] }} onRepair={onRepair} />)
  fireEvent.click(await screen.findByRole('button', { name: '核对 AC-3 的实现' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.getByText(/没有可核对的完整改动/)).toBeVisible()
  expect(dialog.queryByText('colors.js')).toBeNull()
  fireEvent.click(dialog.getByRole('radio', { name: '符合预期' }))
  fireEvent.click(dialog.getByRole('button', { name: '保存核对' }))
  expect(screen.getByText(/仅保留在当前页面/)).toBeVisible()
  expect(screen.getByText(/2\/3 条有用例通过/)).toBeVisible()
  expect(screen.getByText('无对应用例')).toBeVisible()
  expect(screen.queryByText('待人工核对')).toBeNull()
  expect(screen.getByText('我的判断 · 符合预期')).toBeVisible()
  expect(screen.getByText('自动验证仍有 1 条未覆盖或未通过')).toBeVisible()
  expect(onRepair).not.toHaveBeenCalled()
})

it('keeps another window’s verdict if the same criterion changed while open', async () => {
  const { input, source } = await acceptanceLinkFixture(await acceptanceTraceFixture())
  render(<AcceptanceSummary approval={input.approval} published evidence={input.evidence}
    freshness={{}} links={input} />)
  fireEvent.click(await screen.findByRole('button', { name: '核对 AC-1 的实现' }))
  fireEvent.click(screen.getByRole('radio', { name: '符合预期' }))
  const key = 'devflow-checks:' + source.key
  const newer = JSON.stringify({ key: source.key, items: { 'AC-1': { verdict: 'issue', anchors: [] } } })
  localStorage.setItem(key, newer)
  fireEvent.click(screen.getByRole('button', { name: '保存核对' }))
  expect(screen.getByRole('alert')).toHaveTextContent('另一窗口')
  expect(screen.getByRole('button', { name: '保存核对' })).toBeDisabled()
  expect(localStorage.getItem(key)).toEqual(newer)
  fireEvent.click(screen.getByRole('button', { name: '返回检查' }))
  expect(screen.getByText('我的判断 · 需返修')).toBeVisible()
})

it('finds a line across pages, reopens it and removes the last stored personal mark', async () => {
  const { input, diff } = await acceptanceLinkFixture(await acceptanceTraceFixture())
  const patch = 'diff --git a/colors.js b/colors.js\n@@ -0,0 +1,93 @@\n' +
    Array.from({ length: 93 }, (_, n) => '+added_' + (n + 1)).join('\n') + '\n'
  const sourceDigest = await sha256Text(patch)
  const links = { ...input, delivery: { ...input.delivery, diffSourceDigest: sourceDigest },
    diffs: [{ ...diff, patch, sourceDigest }] }
  render(<AcceptanceSummary approval={input.approval} published evidence={input.evidence} freshness={{}} links={links} />)
  fireEvent.click(await screen.findByRole('button', { name: '核对 AC-1 的实现' }))
  const dialog = within(screen.getByRole('dialog'))
  expect(dialog.queryByText('added_90')).toBeNull()
  fireEvent.click(dialog.getByRole('button', { name: '下一页' }))
  expect(dialog.getByText('added_90')).toBeVisible()
  fireEvent.change(dialog.getByLabelText('搜索改动行'), { target: { value: 'added_90' } })
  expect(dialog.queryByText('added_91')).toBeNull()
  fireEvent.click(dialog.getByText('added_90'))
  fireEvent.click(dialog.getByText('保存核对'))
  fireEvent.click(screen.getByText('colors.js · 新第 90 行'))
  expect(screen.getByRole('button', { name: /新第 90 行 added_90/ })).toHaveAttribute('aria-pressed', 'true')
  fireEvent.click(screen.getByText('清除选择'))
  fireEvent.click(screen.getByText('保存核对'))
  expect(screen.queryByText(/colors.js/)).toBeNull()
  expect(Object.keys(localStorage).filter(k => k.startsWith('devflow-checks:'))).toEqual([])
})
