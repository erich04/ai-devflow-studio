import { cleanup, fireEvent, render, screen, waitFor, act } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { WorkbenchConversation, ConversationMessage } from '../../electron/workbench-conversation-contract'
import { ConversationUsage, summarizeConversationUsage } from './ConversationUsage'
afterEach(cleanup)
const session = (messages: ConversationMessage[]): WorkbenchConversation => ({
  id: 'c',
  localProjectId: 'p',
  title: '会话',
  version: 1,
  isOpen: true,
  inputDraft: '保留草稿',
  memory: '',
  status: 'idle',
  messages,
  createdAt: '',
  updatedAt: '',
})
const message = (usage?: ConversationMessage['usage']): ConversationMessage => ({
  id: 'm',
  role: 'notice',
  text: '',
  createdAt: '',
  provider: { id: 'p', model: 'm' },
  ...(usage ? { usage } : {}),
})
it('distinguishes no call, unreported call, a real zero and partial usage without inventing missing tokens', () => {
  expect(summarizeConversationUsage(session([]))).toMatchObject({ reported: 0, status: '暂无用量记录' })
  expect(summarizeConversationUsage(session([message()]))).toMatchObject({ reported: 0, status: '模型未返回用量' })
  expect(summarizeConversationUsage(session([message({ totalTokens: 0 })]))).toMatchObject({
    reported: 1,
    total: 0,
    partial: false,
  })
  expect(
    summarizeConversationUsage(session([message({ inputTokens: 100 }), message({ totalTokens: 45 }), message()])),
  ).toMatchObject({ total: 145, partial: true, input: 100, output: undefined })
})
it('opens accessible details, switches totals with the conversation and returns focus on Escape', () => {
  const { rerender } = render(
    <ConversationUsage
      session={session([message({ inputTokens: 49000, outputTokens: 78, totalTokens: 49078 }), message()])}
    />,
  )
  const trigger = screen.getByRole('button', { name: /当前会话用量/ })
  expect(trigger).toHaveTextContent('用量 49.1k · 费用未知部分')
  fireEvent.click(trigger)
  expect(screen.getByRole('dialog')).toHaveTextContent('49,078')
  expect(screen.getByRole('dialog')).toHaveTextContent('不代表上下文窗口占用')
  expect(screen.getByRole('dialog')).toHaveTextContent('答疑的费用不计入本任务')
  fireEvent.keyDown(document, { key: 'Escape' })
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(trigger).toHaveFocus()
  rerender(<ConversationUsage session={{ ...session([message({ totalTokens: 5 })]), id: 'other' }} />)
  expect(trigger).toHaveTextContent('用量 5')
})

it('shows only the settled subtotal and marks remaining attempts separately', async () => {
  const load = vi.fn(async () => ({
    conversations: [],
    cost: { confirmedUsd: 0.001554, confirmed: 1, pending: 2, unlinked: 1 },
  }))
  const current = session([message({ totalTokens: 4340, budgetAttemptIds: ['a', 'b', 'c'] })])
  render(<ConversationUsage session={current} load={load} />)
  const button = screen.getByRole('button', { name: /当前会话用量/ })
  await waitFor(() => expect(button).toHaveTextContent('已确认 $0.001554'))
  expect(button).toHaveTextContent('待确认')
  expect(button).toHaveAccessibleName(/当前会话用量.*已确认 \$0\.001554.*待确认/)
  fireEvent.click(button)
  expect(screen.getByRole('dialog')).toHaveTextContent('已确认 $0.001554 · 待确认')
  expect(screen.getByRole('dialog')).toHaveTextContent('2 笔待确认')
  expect(screen.getByRole('dialog')).toHaveTextContent('1 次调用未关联')
  expect(load).toHaveBeenCalledWith({ type: 'conversation_cost', projectId: 'p', conversationId: 'c' })
})
it('never shows a stale response after switching conversations and preserves an actual zero', async () => {
  type Response = import('../../electron/workbench-conversation-contract').ConversationResponse
  let resolve!: (v: Response) => void
  const load = vi.fn(
    () =>
      new Promise<Response>((done) => {
        resolve = done
      }),
  )
  const current = session([message({ totalTokens: 1, budgetAttemptIds: ['a'] })])
  const { rerender } = render(<ConversationUsage session={current} load={load} />)
  const previous = resolve
  rerender(<ConversationUsage session={{ ...current, id: 'new' }} load={load} />)
  const result = { conversations: [], cost: { confirmedUsd: 0, confirmed: 1, pending: 0, unlinked: 0 } }
  await act(async () => resolve(result))
  await act(async () => previous({ ...result, cost: { ...result.cost, confirmedUsd: 99 } }))
  expect(screen.getByRole('button', { name: /当前会话用量/ })).toHaveTextContent('费用 $0.00')
  expect(screen.queryByText(/99/)).not.toBeInTheDocument()
})
it('never requests ledger records when only legacy usage is available', () => {
  const load = vi.fn()
  render(<ConversationUsage session={session([message({ totalTokens: 18 })])} load={load} />)
  expect(load).not.toHaveBeenCalled()
})
