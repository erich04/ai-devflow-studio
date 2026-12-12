import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { CompactionProvenanceReceipt } from '@ai-devflow/shared'
import type { ContextEngineeringApi, ContextEngineeringTelemetry, ManualCompactResult } from '../electron/context-engineering-state'
import { ContextEngineeringPanel } from './ContextEngineeringPanel'

const receipt: CompactionProvenanceReceipt = { mode: 'manual', boundary: 'manual_compact', reason: 'closed_tool_history',
  tokensBefore: 8810, tokensAfter: 980, collapsedSpansCommitted: 2, compactedToolResults: 3, createdAt: '2026-11-01T12:00:00.000Z', sourceDigest: 'a'.repeat(64) }
function bridge() {
  const state: ContextEngineeringTelemetry = { contextCollapseEnabled: false, recentReceipts: [], recentCacheBreaks: [] }
  const api = {
    getContextEngineeringTelemetry: vi.fn(async () => structuredClone(state)),
    setContextCollapseEnabled: vi.fn(async (enabled: boolean) => { state.contextCollapseEnabled = enabled; return { contextCollapseEnabled: enabled } }),
    triggerManualCompact: vi.fn(async (): Promise<ManualCompactResult> => { state.recentReceipts.unshift(receipt); return { ok: true, receipt } }),
  } satisfies ContextEngineeringApi
  return { state, api }
}

it('shows the healthy and empty states and disables compaction without a session', async () => {
  const { api } = bridge()
  render(<ContextEngineeringPanel api={api} />)
  expect(await screen.findByText('热缓存稳定（0 告警）')).toBeVisible()
  expect(screen.getByText('暂无压缩回执。')).toBeVisible()
  expect(screen.getByRole('button', { name: /手动 \/compact/ })).toBeDisabled()
  expect(screen.getByText(/请选择可压缩/)).toBeVisible()
})

it('renders cause, cache token drop and the exact timestamp of each alert', async () => {
  const { state, api } = bridge()
  const causes = ['tool:search_text', 'system', 'prefix_message:3'] as const
  state.recentCacheBreaks = causes.map((cause, i) => ({ cause, previousCacheReadTokens: 10000, cacheReadTokens: 7600, drop: 2400,
    timestampMs: Date.parse(receipt.createdAt) + i, sourceDigest: 'b'.repeat(64) }))
  render(<ContextEngineeringPanel api={api} />)
  const items = await screen.findAllByRole('listitem')
  expect(items).toHaveLength(3)
  items.forEach((item, i) => {
    expect(within(item).getByText(causes[i]!)).toBeVisible()
    expect(within(item).getByText('10000 → 7600')).toBeVisible()
    expect(within(item).getByText(new Date(state.recentCacheBreaks[i]!.timestampMs).toISOString())).toBeVisible()
  })
})

it('waits for the real setting, blocks duplicate clicks and restores the control after failure', async () => {
  const { api, state } = bridge()
  let finishToggle!: (setting: { contextCollapseEnabled: boolean }) => void
  api.setContextCollapseEnabled.mockReturnValueOnce(new Promise(resolve => { finishToggle = resolve }))
  render(<ContextEngineeringPanel api={api} />)
  const checkbox = await screen.findByRole('checkbox', { name: /默认关闭 · 在冷缓存、窗口阈值、手动压缩或溢出恢复时提交/ })
  fireEvent.click(checkbox)
  expect(api.setContextCollapseEnabled).toHaveBeenCalledWith(true)
  expect(checkbox).toBeDisabled()
  expect(checkbox).not.toBeChecked()
  state.contextCollapseEnabled = true
  await act(async () => finishToggle({ contextCollapseEnabled: true }))
  expect(checkbox).toBeChecked()
  api.setContextCollapseEnabled.mockRejectedValueOnce(new Error('private data'))
  fireEvent.click(checkbox)
  expect(await screen.findByText('开关更新失败，请重试。')).toBeVisible()
  expect(api.setContextCollapseEnabled).toHaveBeenLastCalledWith(false)
  expect(checkbox).toBeEnabled()
  expect(checkbox).toBeChecked()
})

it('compacts the selected session and refreshes the receipt table', async () => {
  const { api } = bridge()
  render(<ContextEngineeringPanel api={api} sessionId="selected" target="conversation" />)
  fireEvent.click(await screen.findByRole('button', { name: /手动 \/compact/ }))
  expect(api.triggerManualCompact).toHaveBeenCalledWith({ sessionId: 'selected', target: 'conversation' })
  expect(await screen.findByRole('status')).toHaveTextContent('压缩完成 · 8810 → 980 tokens')
  const table = await screen.findByRole('table', { name: '压缩回执记录' })
  expect(within(table).getAllByRole('columnheader').map(cell => cell.textContent)).toEqual(
    ['mode', 'boundary', 'tokensBefore → tokensAfter', 'collapsedSpansCommitted', 'compactedToolResults'])
  expect(within(table).getAllByRole('cell').map(cell => cell.textContent)).toEqual(['manual', 'manual_compact', '8810 → 980', '2', '3'])
  expect(api.getContextEngineeringTelemetry).toHaveBeenCalledTimes(2)
})

it('surfaces manual refusal and retries a failed telemetry read', async () => {
  const { api } = bridge()
  api.getContextEngineeringTelemetry.mockRejectedValueOnce(new Error('private error'))
  api.triggerManualCompact.mockResolvedValueOnce({ ok: false, error: '会话已结束。' })
  render(<ContextEngineeringPanel api={api} sessionId="one" />)
  fireEvent.click(await screen.findByRole('button', { name: '重新读取' }))
  const button = await screen.findByRole('button', { name: /手动 \/compact/ })
  fireEvent.click(button)
  expect(await screen.findByText('会话已结束。')).toBeVisible()
  expect(button).toBeEnabled()
  await waitFor(() => expect(api.getContextEngineeringTelemetry).toHaveBeenCalledTimes(3))
  expect(screen.queryByRole('table')).toBeNull()
})

it('supports missing or partial desktop APIs', async () => {
  const { api } = bridge()
  const view = render(<ContextEngineeringPanel api={{}} />)
  expect(screen.getByText(/未提供上下文诊断/)).toBeVisible()
  view.rerender(<ContextEngineeringPanel api={{ getContextEngineeringTelemetry: api.getContextEngineeringTelemetry }} sessionId="one" />)
  expect(await screen.findByRole('checkbox')).toBeDisabled()
  expect(screen.getByRole('button', { name: /手动 \/compact/ })).toBeDisabled()
})

it('distinguishes reconstructed spans from prepared spans and labels the cost estimate', async () => {
  const { state, api } = bridge()
  state.recentReceipts.push({ ...receipt, collapse: { committedSpans: 2, rebuiltSpans: 1, pinnedSourceLines: 2, skippedStaleSpans: 0, tokensSaved: 400, latencyMs: 4.53 } })
  render(<ContextEngineeringPanel api={api} />)
  expect(await screen.findByText(/按需重建 1 段/)).toBeVisible()
  expect(screen.getByText(/匹配源码 2 行/)).toBeVisible()
  expect(screen.getByText(/估算值/)).toBeVisible()
})

it('distinguishes a rebuilt span from a pointer and reports estimates, including an unchanged repeat', async () => {
  const { api } = bridge()
  api.triggerManualCompact.mockResolvedValueOnce({ ok: true, receipt: {
    ...receipt, collapse: { committedSpans: 2, rebuiltSpans: 1, pinnedSourceLines: 1, latencyMs: 4, skippedStaleSpans: 0, tokensSaved: 140 },
  } })
  render(<ContextEngineeringPanel api={api} sessionId="selected" />)
  const button = await screen.findByRole('button', { name: /手动 \/compact/ })
  fireEvent.click(button)
  const summary = await screen.findByRole('status')
  expect(summary).toHaveTextContent('估算减少 88.9%')
  expect(summary).toHaveTextContent('折叠 2 段，其中按需重建 1 段')
  expect(summary).toHaveTextContent('保留匹配源码 1 行')
  expect(summary).toHaveTextContent('3 条结果改用索引')
  api.triggerManualCompact.mockResolvedValueOnce({ ok: true, receipt: {
    ...receipt, tokensBefore: 0, tokensAfter: 0, collapsedSpansCommitted: 0, compactedToolResults: 0,
  } })
  fireEvent.click(button)
  expect(await screen.findByRole('status')).toHaveTextContent('没有可缩短的历史')
  expect(screen.getByRole('status')).not.toHaveTextContent('%')
})

it('identifies summary replacement and recovery even without hovering the technical mode', async () => {
  const { state, api } = bridge()
  for (const reason of ['model_summary', 'rolling_summary', 'summary_output_limit'])
    state.recentReceipts.push({ ...receipt, mode: 'collapse', boundary: 'window_threshold', reason })
  render(<ContextEngineeringPanel api={api} />)
  const table = await screen.findByRole('table', { name: '压缩回执记录' })
  for (const label of ['编码摘要', '对话摘要', '摘要截断，改用历史索引']) expect(within(table).getByText(label)).toBeVisible()
})
