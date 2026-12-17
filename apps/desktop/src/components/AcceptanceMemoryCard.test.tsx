import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { AcceptanceMemory, AcceptanceMemoryResult } from '../../electron/acceptance-memory'
import { AcceptanceMemoryCard } from './AcceptanceMemoryCard'

const target = { runId: 'colors', projectId: 'alpha', nodeId: 'accept', version: 14 }
const info = { state: 'available' as const, stamp: 'a'.repeat(64), bundle: 'retained' as const, lesson: 'missing' as const }
const note = '改颜色时检查明暗两个主题。'
it('saves only the note after disclosure and separates queued work from a retained document', async () => {
  let saved = false
  const call = vi.fn<AcceptanceMemory>(async input => {
    if (input.type === 'save') {
      saved = true
      return { ...info, lesson: 'queued' }
    }
    return saved ? { ...info, lesson: 'retained' } : info
  })
  render(<AcceptanceMemoryCard target={target} call={call} onManage={vi.fn()} />)
  fireEvent.click(await screen.findByRole('button', { name: '写下复盘' }))
  const save = screen.getByRole('button', { name: '确认保存经验' })
  expect(save).toBeDisabled()
  expect(screen.getByRole('dialog')).toHaveTextContent('可能产生模型费用')
  fireEvent.change(screen.getByLabelText('给下次开发的经验'), { target: { value: note } })
  expect(call).toHaveBeenCalledTimes(1)
  fireEvent.click(save)
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  expect(call).toHaveBeenLastCalledWith({ type: 'save', target, stamp: info.stamp, text: note })
  expect(screen.getByText('等待写入')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '刷新记忆状态' }))
  await waitFor(() => expect(screen.getAllByText('已写入')).toHaveLength(2))
  expect(screen.queryByRole('button', { name: '写下复盘' })).toBeNull()
})
it('updates a queued receipt without continuing to poll a settled task', async () => {
  vi.useFakeTimers()
  try {
    const call = vi.fn<AcceptanceMemory>().mockResolvedValueOnce({ ...info, bundle: 'queued' }).mockResolvedValue(info)
    const { unmount } = render(<AcceptanceMemoryCard target={target} call={call} />)
    await act(async () => vi.advanceTimersByTimeAsync(0))
    expect(screen.getByText('等待写入')).toBeVisible()
    await act(async () => vi.advanceTimersByTimeAsync(3000))
    expect(screen.getByText('已写入')).toBeVisible()
    await act(async () => vi.advanceTimersByTimeAsync(30000))
    expect(call).toHaveBeenCalledTimes(2)
    unmount()
  } finally {
    vi.useRealTimers()
  }
})
it('does not enable memory or revive a deliberately forgotten source', async () => {
  const manage = vi.fn()
  const call = vi.fn<AcceptanceMemory>().mockResolvedValueOnce({ state: 'disabled' })
    .mockResolvedValueOnce({ ...info, bundle: 'deleted' })
  render(<AcceptanceMemoryCard target={target} call={call} onManage={manage} />)
  expect(await screen.findByText(/当前项目记忆未开启/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '查看项目记忆' }))
  expect(manage).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: '刷新记忆状态' }))
  await screen.findByText('已忘记')
  expect(screen.queryByRole('button', { name: '写下复盘' })).toBeNull()
  expect(call.mock.calls.every(([input]) => input.type === 'read')).toBe(true)
})
it('discards a delayed status from the previous task and keeps a rejected note editable', async () => {
  let answer!: (value: AcceptanceMemoryResult) => void
  const pending = new Promise<AcceptanceMemoryResult>(resolve => { answer = resolve })
  const call = vi.fn<AcceptanceMemory>(async input => {
    if (input.type === 'save') throw Error('验收记录已变化')
    return input.target.runId === 'colors' ? pending : info
  })
  const { rerender } = render(<AcceptanceMemoryCard target={target} call={call} />)
  rerender(<AcceptanceMemoryCard target={{ ...target, runId: 'new' }} call={call} />)
  fireEvent.click(await screen.findByRole('button', { name: '写下复盘' }))
  await act(async () => answer({ state: 'disabled' }))
  const field = screen.getByLabelText('给下次开发的经验')
  fireEvent.change(field, { target: { value: note } })
  fireEvent.click(screen.getByRole('button', { name: '确认保存经验' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('验收记录已变化')
  expect(field).toHaveValue(note)
  expect(call).toHaveBeenLastCalledWith(expect.objectContaining({ target: expect.objectContaining({ runId: 'new' }) }))
})
