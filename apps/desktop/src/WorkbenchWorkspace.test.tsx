import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createWorkflowRunFromRequest } from '@ai-devflow/shared'
import { DiscussionToggle, WorkbenchWorkspace } from './WorkbenchWorkspace'
import type { ConversationCommand, WorkbenchConversation } from '../electron/workbench-conversation-contract'
import type { DiscussionReference } from './app/discussion-reference'

const run = createWorkflowRunFromRequest({ runId: 'run-ui', title: '清理任务', request: '实现清理', projectId: 'local-1', creatorId: 'user-1', branchName: 'ai/clear', now: '2026-09-16T10:00:00Z' }).run
function fixture() {
  localStorage.clear()
  let sessions: WorkbenchConversation[] = []
  const commands: ConversationCommand[] = []
  let listener: ((projectId: string) => void) | undefined
  const api = {
    onWorkbenchConversationUpdated: (fn: (projectId: string) => void) => { listener = fn; return () => { listener = undefined } },
    workbenchConversation: vi.fn(async (input: ConversationCommand) => {
      commands.push(input)
      if (input.type === 'create') {
        const session: WorkbenchConversation = { id: `chat-${sessions.length + 1}`, localProjectId: input.projectId, title: input.title ?? `对话 ${sessions.length + 1}`, version: 1, isOpen: true, inputDraft: input.inputDraft ?? '', memory: '', status: 'idle', messages: [], createdAt: run.createdAt, updatedAt: run.updatedAt }
        session.executor = input.executor ?? 'direct-provider'
        sessions.push(session)
        return { conversations: structuredClone(sessions), conversationId: session.id }
      }
      const session = 'conversationId' in input ? sessions.find((item) => item.id === input.conversationId) : undefined
      if (input.type === 'update' && session) {
        if (input.isOpen !== undefined) session.isOpen = input.isOpen
        if (input.inputDraft !== undefined) session.inputDraft = input.inputDraft
        if (input.title !== undefined) session.title = input.title
        session.version++
      }
      if (input.type === 'send' && session) {
        session.inputDraft = ''; session.status = 'awaiting_answer'; session.version++
        session.messages.push({ id: 'user-' + session.id + '-' + session.version, role: 'user', text: input.text, createdAt: run.createdAt }, { id: 'answer-' + session.id + '-' + session.version, role: 'assistant', text: '可以查询其他阶段。测试尚未执行。', createdAt: run.createdAt,
          actions: [{ label: '查看测试节点', runId: run.id, nodeId: run.nodes.find((node) => node.kind === 'test')!.id, section: '测试证据' }],
          question: { prompt: '需要支持撤销吗？', options: ['需要', '不需要'] } })
      }
      if (input.type === 'cancel' && session) { session.status = 'cancelled'; session.version++ }
      return { conversations: structuredClone(sessions.filter((item) => item.localProjectId === input.projectId)) }
    }),
  }
  const onNavigate = vi.fn()
  const props = { api, projectId: run.projectId, projectName: '任务清单', runs: [run], providerId: 'provider', providerName: 'DeepSeek', request: { serial: 0, type: 'details' as const }, onNavigate, onConfigure: vi.fn(), children: <div data-testid="preserved-inspector"><label>节点原有表单<input aria-label="节点原有表单" defaultValue="待确认" /></label></div> }
  return { api, props, commands, onNavigate, get sessions() { return sessions }, push: () => listener?.(run.projectId) }
}

function openDetails(name: string) {
  fireEvent.contextMenu(screen.getByTitle(name))
  fireEvent.click(screen.getByRole('menuitem', { name: '会话详情' }))
  return screen.getByRole('dialog', { name: '会话详情' })
}
function expectExecutor(name: string, executor: string) {
  expect(openDetails(name)).toHaveTextContent(executor)
  fireEvent.click(screen.getByRole('button', { name: '关闭详情' }))
}

describe('split document reader', () => {
  async function openContext(nativeChat: boolean) {
    const f = fixture()
    await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: '当前讨论' })
    if (nativeChat) f.sessions[0]!.nativeProtocolVersion = 2
    const api = { ...f.api, getContextEngineeringTelemetry: vi.fn(async () => ({ contextCollapseEnabled: false, recentReceipts: [], recentCacheBreaks: [] })),
      triggerManualCompact: vi.fn(async () => ({ ok: false as const, error: '没有可压缩记录。' })) }
    render(<WorkbenchWorkspace {...f.props} api={api} codingSessionId="native-coding" splitDetails><DiscussionToggle /></WorkbenchWorkspace>)
    const tab = await screen.findByRole('tab', { name: '当前讨论' })
    await waitFor(() => expect(tab).toHaveAttribute('aria-selected', 'true'))
    fireEvent.click(screen.getByText('上下文诊断'))
    await screen.findByText('热缓存稳定（0 告警）')
    return api
  }

  it('targets coding from the split reader when a non-native chat is open', async () => {
    const api = await openContext(false)
    expect(screen.queryByRole('combobox', { name: '压缩目标' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /手动 \/compact/ }))
    expect(api.triggerManualCompact).toHaveBeenCalledWith({ target: 'coding', sessionId: 'native-coding' })
    await screen.findByText('没有可压缩记录。')
  })

  it('lets the split reader compact either the active native conversation or the coding session', async () => {
    const api = await openContext(true)
    const selector = screen.getByRole('combobox', { name: '压缩目标' })
    expect(selector).toHaveValue('conversation')
    fireEvent.click(screen.getByRole('button', { name: /手动 \/compact/ }))
    await screen.findByText('没有可压缩记录。')
    fireEvent.change(selector, { target: { value: 'coding' } })
    fireEvent.click(await screen.findByRole('button', { name: /手动 \/compact/ }))
    await screen.findByText('没有可压缩记录。')
    expect(api.triggerManualCompact.mock.calls).toEqual([
      [{ target: 'conversation', sessionId: 'chat-1' }], [{ target: 'coding', sessionId: 'native-coding' }],
    ])
  })

  it('unmounts diagnostics and suspends its timer while discussion is collapsed', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
    try {
      const api = await openContext(false)
      const advance = () => act(async () => { vi.advanceTimersByTime(10_000) })
      await advance()
      expect(api.getContextEngineeringTelemetry).toHaveBeenCalledTimes(2)
      const inspector = within(screen.getByRole('region', { name: '当前查看的节点详情' }))
      fireEvent.click(inspector.getByRole('button', { name: '收起答疑' }))
      expect(screen.queryByText('热缓存稳定（0 告警）')).not.toBeInTheDocument()
      await advance()
      expect(api.getContextEngineeringTelemetry).toHaveBeenCalledTimes(2)
      fireEvent.click(inspector.getByRole('button', { name: '答疑' }))
      expect(await screen.findByText('热缓存稳定（0 告警）')).toBeVisible()
      expect(api.getContextEngineeringTelemetry).toHaveBeenCalledTimes(3)
    } finally { vi.useRealTimers() }
  })

  it('keeps the active conversation, draft and scroll while browsing nodes, Runs and source links', async () => {
    const f = fixture()
    await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: '保留的会话' })
    await f.api.workbenchConversation({ type: 'send', projectId: run.projectId, conversationId: 'chat-1', providerId: 'provider', text: '查看当前进展' })
    const { rerender } = render(<WorkbenchWorkspace {...f.props} splitDetails />)
    const input = await screen.findByRole('textbox', { name: '对话内容' })
    fireEvent.change(input, { target: { value: '尚未发送的补充' } })
    const messages = screen.getByLabelText('当前会话消息')
    Object.defineProperties(messages, { scrollHeight: { configurable: true, value: 2000 }, clientHeight: { configurable: true, value: 400 } })
    messages.scrollTop = 160; fireEvent.scroll(messages)
    rerender(<WorkbenchWorkspace {...f.props} splitDetails request={{ serial: 1, type: 'details' }}><p>另一个节点的正文</p></WorkbenchWorkspace>)
    expect(screen.getByText('另一个节点的正文')).toBeVisible()
    expect(screen.getByRole('tab', { name: /保留的会话/ })).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByRole('button', { name: '查看测试节点 ↗' }))
    expect(f.onNavigate).toHaveBeenCalledOnce()
    expect(screen.getByLabelText('对话内容')).toBe(input)
    expect(input).toHaveValue('尚未发送的补充')
    expect(messages.scrollTop).toBe(160)
    expect(within(screen.getByRole('complementary', { name: '答疑' })).queryByRole('button', { name: '节点详情' })).not.toBeInTheDocument()
    expect(screen.getByRole('tablist', { name: '独立会话' })).toBeVisible()
    expect(input).toHaveValue('尚未发送的补充')
    expect(f.commands.filter((command) => command.type === 'send')).toHaveLength(1)
  })

  it('shows only conversation controls after closing the last tab and restores it from history', async () => {
    const f = fixture()
    await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: '保留的会话', inputDraft: '继续之前的讨论' })
    render(<WorkbenchWorkspace {...f.props} splitDetails />)
    await screen.findByRole('textbox', { name: '对话内容' })
    fireEvent.click(screen.getByRole('button', { name: '关闭会话 Tab：保留的会话' }))
    const empty = await screen.findByRole('region', { name: '对话空状态' })
    expect(empty).toHaveTextContent('新建对话')
    expect(empty).not.toHaveAttribute('aria-labelledby')
    expect(within(screen.getByRole('complementary', { name: '答疑' })).queryByTestId('preserved-inspector')).not.toBeInTheDocument()
    expect(screen.getByTestId('preserved-inspector')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '会话历史' }))
    fireEvent.click(within(screen.getByLabelText('会话历史记录')).getByRole('button', { name: /保留的会话/ }))
    expect(await screen.findByRole('textbox', { name: '对话内容' })).toHaveValue('继续之前的讨论')
    expect(f.commands.filter((command) => command.type === 'send')).toHaveLength(0)
  })
})

describe('discussion pane (plan L3, §5.4)', () => {
  it('keeps an empty discussion collapsed until the user opens it and remembers the choice per project', async () => {
    const f = fixture()
    render(<WorkbenchWorkspace {...f.props} splitDetails><DiscussionToggle />{f.props.children}</WorkbenchWorkspace>)
    await waitFor(() => expect(f.api.workbenchConversation).toHaveBeenCalledWith({ type: 'list', projectId: run.projectId }))
    const pane = screen.getByTestId('workbench-workspace')
    expect(pane).not.toBeVisible()
    expect(document.querySelector('.workspace-split')).toHaveClass('is-discussion-collapsed')
    const toggle = screen.getByRole('button', { name: '答疑' })
    expect(toggle).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(toggle)
    expect(pane).toBeVisible()
    expect(toggle).toHaveAccessibleName('收起答疑')
    expect(screen.getByRole('heading', { name: '答疑' })).toBeVisible()
    expect(await screen.findByRole('region', { name: '对话空状态' })).toHaveTextContent('新建对话')
    expect(localStorage.getItem(`devflow-workbench-discussion:${run.projectId}`)).toBe('open')
    fireEvent.click(toggle)
    expect(pane).not.toBeVisible()
    expect(localStorage.getItem(`devflow-workbench-discussion:${run.projectId}`)).toBe('closed')
  })

  it('keeps the draft while collapsed and does not take focus when a background answer arrives', async () => {
    const f = fixture()
    await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: '进行中的讨论' })
    render(<WorkbenchWorkspace {...f.props} splitDetails><DiscussionToggle />{f.props.children}</WorkbenchWorkspace>)
    const input = await screen.findByRole('textbox', { name: '对话内容' })
    expect(screen.getByTestId('workbench-workspace')).toBeVisible()
    fireEvent.change(input, { target: { value: '还没发送的草稿' } })
    // The title row toggle and the pane's own collapse button do the same thing.
    expect(screen.getAllByRole('button', { name: '收起答疑' })).toHaveLength(2)
    fireEvent.click(within(screen.getByRole('region', { name: '当前查看的节点详情' })).getByRole('button', { name: '收起答疑' }))
    expect(screen.getByTestId('workbench-workspace')).not.toBeVisible()
    const inspectorInput = screen.getByLabelText('节点原有表单')
    inspectorInput.focus()
    f.sessions[0]!.status = 'awaiting_answer'; f.sessions[0]!.version++
    await act(async () => { f.push() })
    expect(inspectorInput).toHaveFocus()
    await waitFor(() => expect(screen.getByRole('button', { name: /^答疑/ })).toHaveAccessibleName('答疑 有待回答的讨论'))
    fireEvent.click(screen.getByRole('button', { name: /^答疑/ }))
    expect(screen.getByLabelText('对话内容')).toBe(input)
    expect(input).toHaveValue('还没发送的草稿')
  })
})

describe('workbench tabs and independent conversation interaction', () => {
  it('routes the context control to the selected native session when switching between details and a chat', async () => {
    const f = fixture()
    await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: 'Native chat' })
    f.sessions[0]!.nativeProtocolVersion = 2
    const api = { ...f.api, getContextEngineeringTelemetry: async () => ({ contextCollapseEnabled: false, recentReceipts: [], recentCacheBreaks: [] }),
      triggerManualCompact: vi.fn(async () => ({ ok: false as const, error: '没有可压缩记录。' })) }
    render(<WorkbenchWorkspace {...f.props} api={api} codingSessionId="native-coding" />)
    await screen.findByRole('tab', { name: 'Native chat' })
    fireEvent.click(screen.getByText('上下文诊断'))
    fireEvent.click(await screen.findByRole('button', { name: /手动 \/compact/ }))
    expect(api.triggerManualCompact).toHaveBeenLastCalledWith({ sessionId: 'native-coding', target: 'coding' })
    fireEvent.click(screen.getByRole('tab', { name: 'Native chat' }))
    fireEvent.click(await screen.findByRole('button', { name: /手动 \/compact/ }))
    expect(api.triggerManualCompact).toHaveBeenLastCalledWith({ sessionId: 'chat-1', target: 'conversation' })
  })

  it('opens an inactive tab’s details without remounting the active chat or changing its draft, scroll or calls', async () => {
    const f = fixture()
    await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: '第一段对话' })
    await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: '另一段对话', executor: 'opencode' })
    const other = f.sessions[1]!
    other.messages.push({ id: 'call', role: 'notice', text: '模型调用', createdAt: run.createdAt, provider: { id: 'old', model: 'historical-model', executor: 'opencode' }, usage: { inputTokens: 12, outputTokens: 3, totalTokens: 15 }, failure: { phase: 'provider', code: 'recovered', httpStatus: 502 } })
    localStorage.setItem(`devflow-workbench-tab:${run.projectId}`, 'chat-1')
    render(<WorkbenchWorkspace {...f.props} />)
    const input = await screen.findByRole('textbox', { name: '对话内容' })
    fireEvent.change(input, { target: { value: '当前还没发的草稿' } })
    const messages = screen.getByLabelText('当前会话消息')
    Object.defineProperties(messages, { scrollHeight: { configurable: true, value: 2000 }, clientHeight: { configurable: true, value: 500 } })
    messages.scrollTop = 150; fireEvent.scroll(messages)
    expect(document.querySelector('.conversation-head')).toBeNull()
    const target = screen.getByRole('tab', { name: '另一段对话' })
    const dialog = openDetails('另一段对话')
    expect(within(dialog).getByLabelText('会话名称')).toHaveValue('另一段对话')
    expect(dialog).toHaveTextContent('OpenCode')
    expect(dialog).toHaveTextContent('historical-model')
    expect(dialog).toHaveTextContent('DeepSeek（设置／模型与执行方式）')
    fireEvent.click(within(dialog).getByText('模型调用设置记录'))
    expect(dialog).toHaveTextContent('总计 15 tokens')
    expect(dialog).toHaveTextContent('HTTP 502')
    expect(screen.getByRole('tab', { name: '第一段对话' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(target).toHaveFocus()
    expect(screen.getByLabelText('对话内容')).toBe(input)
    expect(input).toHaveValue('当前还没发的草稿')
    expect(screen.getByLabelText('当前会话消息')).toBe(messages)
    expect(messages.scrollTop).toBe(150)
    expect(f.commands.some((command) => ['send', 'retry', 'cancel', 'publish'].includes(command.type))).toBe(false)
  })

  it('supports keyboard menus, explicit rename failure/retry and no accidental rename on close', async () => {
    const f = fixture()
    await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: '键盘会话' })
    render(<WorkbenchWorkspace {...f.props} />)
    const tab = await screen.findByRole('tab', { name: '键盘会话' })
    tab.focus(); fireEvent.keyDown(tab, { key: 'F10', shiftKey: true })
    expect(screen.getByRole('menuitem', { name: '会话详情' })).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
    expect(tab).toHaveFocus()
    fireEvent.keyDown(tab, { key: 'ContextMenu' })
    fireEvent.click(screen.getByRole('menuitem'))
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '未保存的名称' } })
    fireEvent.click(screen.getByRole('button', { name: '关闭详情' }))
    expect(f.sessions[0]!.title).toBe('键盘会话')
    openDetails('键盘会话')
    fireEvent.change(screen.getByLabelText('会话名称'), { target: { value: '重命名后的会话' } })
    f.api.workbenchConversation.mockRejectedValueOnce(new Error('临时错误'))
    fireEvent.click(screen.getByRole('button', { name: '保存名称' }))
    await within(screen.getByRole('dialog')).findByRole('alert')
    expect(f.sessions[0]!.title).toBe('键盘会话')
    const save = screen.getByRole('button', { name: '保存名称' })
    save.focus(); fireEvent.click(save)
    await screen.findByRole('tab', { name: '重命名后的会话' })
    expect(screen.getByRole('dialog')).toHaveFocus()
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(f.commands.filter((command) => command.type === 'update')).toEqual([
      { type: 'update', projectId: run.projectId, conversationId: 'chat-1', title: '重命名后的会话' },
    ])
  })

  it('keeps a live request running through details, then preserves cancellation and retry controls', async () => {
    const f = fixture()
    await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: '正在调查' })
    f.sessions[0]!.status = 'running'
    localStorage.setItem(`devflow-workbench-tab:${run.projectId}`, 'chat-1')
    render(<WorkbenchWorkspace {...f.props} />)
    await screen.findByRole('button', { name: '停止调查' })
    openDetails('正在调查')
    f.sessions[0]!.messages.push({ id: 'progress', role: 'notice', text: '新的查询结果', createdAt: run.createdAt })
    f.sessions[0]!.version++
    await act(async () => f.push())
    expect(screen.getByRole('dialog')).toHaveTextContent('本地保留 1 条会话记录')
    fireEvent.click(screen.getByRole('button', { name: '关闭详情' }))
    expect(screen.getByText('新的查询结果')).toBeVisible()
    expect(f.commands.some((command) => ['send', 'retry', 'cancel'].includes(command.type))).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '停止调查' }))
    await waitFor(() => expect(f.sessions[0]!.status).toBe('cancelled'))
    f.sessions[0]!.status = 'failed'; f.sessions[0]!.error = '需要重试'; f.sessions[0]!.version++
    await act(async () => f.push())
    openDetails('正在调查')
    fireEvent.click(screen.getByRole('button', { name: '关闭详情' }))
    fireEvent.click(screen.getByRole('button', { name: '重试这一步' }))
    await waitFor(() => expect(f.commands.filter((command) => command.type === 'retry')).toHaveLength(1))
  })

  it('cancels creation without changing the active conversation, draft, executor or model calls', async () => {
    const f = fixture()
    render(<WorkbenchWorkspace {...f.props} />)
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    await screen.findByRole('tab', { name: '对话 1' })
    fireEvent.change(screen.getByRole('textbox', { name: '对话内容' }), { target: { value: '还没发出的草稿' } })
    expect(screen.queryByLabelText('新对话执行方式')).toBeNull()
    const trigger = screen.getByRole('button', { name: '新建对话' })
    trigger.focus()
    fireEvent.click(trigger)
    fireEvent.change(screen.getByLabelText('新对话执行方式'), { target: { value: 'opencode' } })
    fireEvent.keyDown(screen.getByRole('dialog', { name: '新建对话' }), { key: 'Escape' })
    expect(trigger).toHaveFocus()
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('tab', { name: '对话 1' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('textbox', { name: '对话内容' })).toHaveValue('还没发出的草稿')
    expect(f.sessions).toHaveLength(1)
    expect(f.sessions[0]!.executor).toBe('direct-provider')
    expect(f.commands.filter((command) => command.type === 'create')).toHaveLength(1)
    expect(f.commands.some((command) => command.type === 'send')).toBe(false)
  })

  it('preserves the project-question prefill and closes an unconfirmed dialog when the project changes', async () => {
    const f = fixture()
    const view = render(<WorkbenchWorkspace {...f.props} />)
    fireEvent.click(screen.getByRole('button', { name: '向项目提问' }))
    expect(screen.getByRole('dialog')).toHaveTextContent('当前项目进行到哪里了？为什么卡住，下一步应该做什么？')
    fireEvent.click(screen.getByRole('button', { name: '取消' }))
    expect(f.sessions).toHaveLength(0)
    fireEvent.click(screen.getByRole('button', { name: '向项目提问' }))
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    await expect(screen.findByRole('textbox', { name: '对话内容' })).resolves.toHaveValue('当前项目进行到哪里了？为什么卡住，下一步应该做什么？')
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    view.rerender(<WorkbenchWorkspace {...f.props} projectId="other-project" />)
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(f.sessions).toHaveLength(1)
    expect(f.commands.some((command) => command.type === 'send')).toBe(false)
  })

  it('keeps creation failures visible in the dialog without losing its executor or prefilled question', async () => {
    const f = fixture()
    render(<WorkbenchWorkspace {...f.props} />)
    fireEvent.click(screen.getByRole('button', { name: '向项目提问' }))
    fireEvent.change(screen.getByLabelText('新对话执行方式'), { target: { value: 'opencode' } })
    f.api.workbenchConversation.mockRejectedValueOnce(new Error('暂时无法创建，请重试'))
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    expect(await within(screen.getByRole('dialog')).findByRole('alert')).toHaveTextContent('暂时无法创建，请重试')
    expect(screen.getByLabelText('新对话执行方式')).toHaveValue('opencode')
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    await screen.findByRole('tab', { name: '对话 1' })
    expect(f.sessions[0]).toMatchObject({ executor: 'opencode', inputDraft: '当前项目进行到哪里了？为什么卡住，下一步应该做什么？' })
  })

  it('opens help on demand with focus recovery and keeps stored context and real capacity warnings', async () => {
    const f = fixture()
    render(<WorkbenchWorkspace {...f.props} />)
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    await screen.findByRole('tab', { name: '对话 1' })
    const session = f.sessions[0]!
    session.contextReceipt = { includedMessages: 7, omittedMessages: 3, limited: true, observedAt: run.updatedAt }
    session.version++
    await act(async () => f.push())
    openDetails('对话 1')
    expect(screen.queryByText(/上次使用|较早消息未进入/)).toBeNull()
    expect(screen.getByText(/本次上下文达到容量限制/)).toBeVisible()
    expect(screen.getByText('模型调用设置记录')).toBeVisible()
    expect(screen.queryByText(/A 聊天里确认/)).toBeNull()
    const help = screen.getByRole('button', { name: '了解会话信息' })
    help.focus(); fireEvent.click(help)
    const dialog = screen.getByRole('dialog', { name: '会话说明' })
    expect(dialog).toHaveTextContent('B 聊天不会自动知道')
    expect(dialog).toHaveTextContent('保存提案不会共享整段聊天')
    expect(dialog).toHaveTextContent('业务数据库')
    fireEvent.keyDown(dialog, { key: 'Escape' })
    expect(help).toHaveFocus()
    fireEvent.click(help)
    fireEvent.click(screen.getByRole('button', { name: '关闭说明' }))
    expect(help).toHaveFocus()
    expect(session.contextReceipt).toMatchObject({ includedMessages: 7, omittedMessages: 3, limited: true })
    expect(f.commands.some((command) => command.type === 'send')).toBe(false)
  })

  it('shows final memory attachment identities and an unknown delivery state in conversation details', async () => {
    const f = fixture()
    render(<WorkbenchWorkspace {...f.props} />)
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    await screen.findByRole('tab', { name: '对话 1' })
    const session = f.sessions[0]!
    const memoryReceipt = {
      version: 1 as const, callId: 'call-memory', executor: 'opencode' as const, boundary: 'host_request' as const,
      state: 'delivery_unknown' as const, promptDigest: 'a'.repeat(64), observedAt: run.updatedAt,
      memories: [{ id: 'memory-current', revision: 3, headVersion: 5, contentDigest: 'b'.repeat(64) }], omittedMemoryCount: 2,
    }
    session.messages.push({ id: 'call-memory', role: 'notice', text: '模型调用 1', createdAt: run.updatedAt,
      provider: { id: 'provider', model: 'model', executor: 'opencode' }, memoryReceipt })
    session.contextReceipt = { includedMessages: 1, omittedMessages: 0, observedAt: run.updatedAt, memory: memoryReceipt }
    session.version++
    await act(async () => f.push())
    const dialog = openDetails('对话 1')
    expect(within(dialog).getByText(/本次装配 1 条长期记忆，2 条未附带/)).toBeVisible()
    fireEvent.click(within(dialog).getByText('模型调用设置记录'))
    fireEvent.click(within(dialog).getByText('长期记忆 · 1 条 · 送达状态未知'))
    expect(within(dialog).getByText(/不能据此推断 OpenCode 内部每次请求/)).toBeVisible()
    expect(within(dialog).getByText(/memory-current · 修订 3/)).toBeVisible()
    expect(f.commands.some((command) => command.type === 'send')).toBe(false)
  })

  it('chooses an executor for a new conversation and preserves each existing conversation selection', async () => {
    const f = fixture()
    const view = render(<WorkbenchWorkspace {...f.props} />)
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    await screen.findByRole('tab', { name: '对话 1' })
    expect(f.sessions[0]!.executor).toBe('direct-provider')
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    fireEvent.change(screen.getByLabelText('新对话执行方式'), { target: { value: 'opencode' } })
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    await screen.findByRole('tab', { name: '对话 2' })
    expect(f.sessions[1]!.executor).toBe('opencode')
    expectExecutor('对话 2', 'OpenCode')
    fireEvent.click(screen.getByRole('tab', { name: '对话 1' }))
    expectExecutor('对话 1', 'Direct Provider')
    expect(f.sessions[0]!.executor).toBe('direct-provider')
    expect(f.commands.some((command) => command.type === 'send')).toBe(false)
    view.unmount()
    render(<WorkbenchWorkspace {...f.props} />)
    await screen.findByRole('tab', { name: '对话 1' })
    fireEvent.click(screen.getByRole('tab', { name: '对话 2' }))
    expectExecutor('对话 2', 'OpenCode')
    expect(screen.queryByLabelText('新对话执行方式')).toBeNull()
  })
  it('renders legacy and declared Markdown while keeping plain text, unknown formats and unsafe content readable', async () => {
    const f = fixture()
    render(<WorkbenchWorkspace {...f.props} />)
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    await screen.findByRole('tab', { name: '对话 1' })
    f.sessions[0]!.messages.push(
      { id: 'legacy', role: 'assistant', text: '**需求澄清**\n\n1. 核对需求\n2. 再确认', createdAt: run.createdAt },
      { id: 'plain', role: 'assistant', format: 'plain_text', text: '**保持原样**', createdAt: run.createdAt },
      { id: 'unknown', role: 'assistant', format: 'unsupported', text: '<custom>未知格式原文</custom>', createdAt: run.createdAt },
      { id: 'code', role: 'assistant', format: 'markdown', text: '```json\n{"value":"**字面值**"}\n```\n\n[文档](https://example.com/docs) [危险](javascript:alert%281%29)\n\n<script>alert(1)</script>\n\n![图示](https://example.com/tracker.png)', createdAt: run.createdAt },
    )
    f.sessions[0]!.version++
    await act(async () => f.push())
    expect(screen.getByText('需求澄清').tagName).toBe('STRONG')
    expect(screen.getByRole('list')).toHaveTextContent('核对需求')
    expect(screen.getByText('**保持原样**')).toBeVisible()
    expect(screen.getByText('<custom>未知格式原文</custom>')).toBeVisible()
    expect(screen.getByText('{"value":"**字面值**"}').tagName).toBe('CODE')
    expect(screen.getByRole('link', { name: '文档' })).toHaveAttribute('href', 'https://example.com/docs')
    expect(screen.queryByRole('link', { name: '危险' })).toBeNull()
    expect(screen.queryByRole('img')).toBeNull()
    expect(document.querySelector('.conversation-message script')).toBeNull()
    fireEvent.click(screen.getAllByRole('button', { name: '查看原文' })[0]!)
    expect(screen.getByText(/\*\*需求澄清\*\*/)).toBeVisible()
  })

  it('shows reasoning while the answer is pending, then keeps both independently readable in history', async () => {
    const f = fixture()
    render(<WorkbenchWorkspace {...f.props} />)
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    await screen.findByRole('tab', { name: '对话 1' })
    const session = f.sessions[0]!
    session.status = 'running'; session.version++
    session.messages.push({ id: 'thinking-1', role: 'notice', text: '模型调用 1', createdAt: run.createdAt,
      reasoning: { text: '我会先检查当前阶段，再核对测试记录。', effort: 'low', status: 'streaming' } })
    await act(async () => f.push())
    const reasoning = await screen.findByRole('button', { name: /推理过程.*生成中/ })
    expect(reasoning).toHaveAttribute('aria-expanded', 'true')
    expect(screen.getByText('我会先检查当前阶段，再核对测试记录。')).toBeVisible()
    session.messages[0]!.reasoning!.text += ' 当前测试尚未执行。'; session.version++
    await act(async () => f.push())
    expect(await screen.findByText(/我会先检查当前阶段.*当前测试尚未执行/)).toBeVisible()
    session.status = 'idle'; session.version++
    session.messages[0]!.reasoning!.status = 'completed'
    session.messages.push({ id: 'answer-1', role: 'assistant', text: '现在需要完成需求澄清。', createdAt: run.createdAt })
    await act(async () => f.push())
    expect(await screen.findByText('现在需要完成需求澄清。')).toBeVisible()
    const finished = screen.getByRole('button', { name: /推理过程.*已结束/ })
    expect(finished).toHaveAttribute('aria-expanded', 'false')
    fireEvent.click(finished)
    expect(screen.getByText(/我会先检查当前阶段.*当前测试尚未执行/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    await screen.findByRole('tab', { name: '对话 2' })
    expect(screen.queryByText(/我会先检查当前阶段/)).toBeNull()
  })

  it('keeps the existing inspector mounted, with separate conversations and close/reopen history', async () => {
    const f = fixture()
    const view = render(<WorkbenchWorkspace {...f.props} />)
    fireEvent.change(screen.getByLabelText('节点原有表单'), { target: { value: '尚未提交的节点编辑' } })
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    await screen.findByRole('tab', { name: '对话 1' })
    fireEvent.change(screen.getByRole('textbox', { name: '对话内容' }), { target: { value: '仅第一条会话的输入' } })
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    await screen.findByRole('tab', { name: '对话 2' })
    expect(screen.getByRole('textbox', { name: '对话内容' })).toHaveValue('')
    fireEvent.click(screen.getByRole('tab', { name: '对话 1' }))
    await waitFor(() => expect(screen.getByRole('textbox', { name: '对话内容' })).toHaveValue('仅第一条会话的输入'))
    fireEvent.click(screen.getByRole('button', { name: '关闭会话 Tab：对话 1' }))
    await waitFor(() => expect(screen.queryByRole('tab', { name: '对话 1' })).toBeNull())
    expect(screen.getByLabelText('节点原有表单')).toHaveValue('尚未提交的节点编辑')
    fireEvent.click(screen.getByRole('button', { name: '会话历史' }))
    fireEvent.click(await screen.findByRole('button', { name: /对话 1.*可以继续提问/ }))
    await waitFor(() => expect(screen.getByRole('textbox', { name: '对话内容' })).toHaveValue('仅第一条会话的输入'))
    view.rerender(<WorkbenchWorkspace {...f.props} request={{ serial: 1, type: 'details' }} />)
    expect(screen.getByRole('tab', { name: '节点详情' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByRole('tab', { name: '对话 1' }))
    expect(screen.getByRole('textbox', { name: '对话内容' })).toHaveValue('仅第一条会话的输入')
  })

  it('starts a discussion without sending or binding it and navigates to another node from a rich response', async () => {
    const f = fixture()
    const view = render(<WorkbenchWorkspace {...f.props} />)
    view.rerender(<WorkbenchWorkspace {...f.props} request={{ serial: 1, type: 'discussion', prompt: '讨论需求节点，也可以问整个项目。' }} />)
    expect(f.commands.some((command) => command.type === 'create')).toBe(false)
    expect(screen.getByRole('dialog', { name: '新建对话' })).toHaveTextContent('讨论需求节点，也可以问整个项目。')
    fireEvent.change(screen.getByLabelText('新对话执行方式'), { target: { value: 'opencode' } })
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    const composer = await screen.findByRole('textbox', { name: '对话内容' })
    expect(f.sessions[0]?.executor).toBe('opencode')
    expect(composer).toHaveValue('讨论需求节点，也可以问整个项目。')
    expect(f.commands.some((command) => command.type === 'send')).toBe(false)
    fireEvent.change(composer, { target: { value: '测试阶段进展如何？' } })
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }))
    fireEvent.click(await screen.findByRole('button', { name: '查看测试节点 ↗' }))
    expect(f.onNavigate).toHaveBeenCalledWith(expect.objectContaining({ runId: run.id, nodeId: run.nodes.find((node) => node.kind === 'test')!.id, section: '测试证据' }))
    expect(screen.getByRole('tab', { name: '节点详情' })).toHaveAttribute('aria-selected', 'true')
    fireEvent.click(screen.getByRole('tab', { name: /对话 1/ }))
    expect(screen.getByText('测试阶段进展如何？')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '不需要' }))
    expect(screen.getByRole('textbox', { name: '对话内容' })).toHaveValue('不需要')
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }))
    await waitFor(() => expect(f.commands).toContainEqual(expect.objectContaining({ type: 'send', text: '不需要', answerToMessageId: expect.stringContaining('answer-chat-1-') })))
  })

  it('removes manual memory editing, explains archived notes and preserves project isolation', async () => {
    const f = fixture()
    const view = render(<WorkbenchWorkspace {...f.props} />)
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    await screen.findByRole('tab', { name: '对话 1' })
    f.sessions[0]!.memory = '旧版私有备注'; f.sessions[0]!.version++
    await act(async () => f.push())
    openDetails('对话 1')
    expect(screen.queryByRole('textbox', { name: '仅本会话记忆' })).toBeNull()
    expect(screen.getByText('旧版私有备注')).toBeInTheDocument()
    fireEvent.click(screen.getByText('旧版会话备注（已停用）'))
    expect(screen.getByText(/已停用，不会发送给模型/)).toBeVisible()
    view.rerender(<WorkbenchWorkspace {...f.props} projectId="other-project" projectName="另一个项目" />)
    await waitFor(() => expect(screen.queryByRole('tab', { name: '对话 1' })).toBeNull())
    fireEvent.click(screen.getByRole('button', { name: '会话历史' }))
    expect(screen.queryByText('旧版私有备注')).toBeNull()
    expect(within(screen.getByRole('region', { name: '会话历史记录' })).getByText('还没有对话。点击 ＋ 开始。')).toBeVisible()
  })

  it('shows live busy state and cancellation without sending an extra user message', async () => {
    const f = fixture()
    render(<WorkbenchWorkspace {...f.props} />)
    fireEvent.click(screen.getByRole('button', { name: '新建对话' }))
    fireEvent.click(screen.getByRole('button', { name: '创建对话' }))
    await screen.findByRole('tab', { name: '对话 1' })
    f.sessions[0]!.status = 'running'; f.sessions[0]!.version++
    await act(async () => f.push())
    fireEvent.click(await screen.findByRole('button', { name: '停止调查' }))
    await waitFor(() => expect(f.sessions[0]?.status).toBe('cancelled'))
    expect(f.commands.filter((command) => command.type === 'send')).toHaveLength(0)
  })
})

it('refreshes from pushes, skips hidden fallback polls and recovers immediately on focus without duplicate requests', async () => {
  const f = fixture()
  vi.useFakeTimers()
  let visibility = 'visible'
  const descriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState')
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
  try {
    const rendered = render(<WorkbenchWorkspace {...f.props} splitDetails />)
    await act(async () => {})
    const lists = () => f.commands.filter((command) => command.type === 'list').length
    expect(lists()).toBe(1)
    await act(async () => { await vi.advanceTimersByTimeAsync(59_000) })
    expect(lists()).toBe(1)
    await act(async () => { f.push() })
    expect(lists()).toBe(2)
    visibility = 'hidden'
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000) })
    expect(lists()).toBe(2)
    visibility = 'visible'
    await act(async () => { fireEvent.focus(window) })
    expect(lists()).toBe(3)
    rendered.unmount()
    await act(async () => { await vi.advanceTimersByTimeAsync(120_000); fireEvent.focus(window); f.push() })
    expect(lists()).toBe(3)
  } finally {
    if (descriptor) Object.defineProperty(document, 'visibilityState', descriptor)
    else Reflect.deleteProperty(document, 'visibilityState')
    vi.useRealTimers()
  }
})

describe('discussion references and proposal preview (plan W7, W8)', () => {
  it('formats draft and saved proposals while preserving the exact source through raw preview and explicit save', async () => {
    const f = fixture()
    await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: 'Markdown 提案' })
    const node = run.nodes.find((item) => item.stage === 'clarify' && item.kind === 'agent')!
    const session = f.sessions[0]!
    const content = '# 编辑任务提案\r\n\r\n## 目标\r\n\r\n- **保留状态**和*原始空白*\r\n- 使用 `task.title`\r\n\r\n1. 编辑\r\n2. 保存\r\n\r\n```ts\r\nconst title = "  Todo  "\r\n```\r\n\r\n| 操作 | 结果 |\r\n| --- | --- |\r\n| 保存 | 保持排序 |\r\n\r\n'
    const draft = { runId: run.id, nodeId: node.id, title: '编辑任务提案', content }
    session.messages.push({ id: 'markdown-draft', role: 'assistant', text: '**普通回复保持排版**', createdAt: run.createdAt, draft })
    render(<WorkbenchWorkspace {...f.props} splitDetails />)
    await screen.findByRole('button', { name: '保存为节点提案' })
    expect(screen.getByRole('heading', { name: '目标', level: 2 })).toBeVisible()
    const body = screen.getByRole('region', { name: '提案正文' })
    expect(within(body).getByRole('heading', { name: draft.title, level: 1 })).toBeVisible()
    expect(within(body).getAllByText(draft.title)).toHaveLength(1)
    expect(within(body).getAllByRole('list')).toHaveLength(2)
    expect(within(body).getByText('保留状态').tagName).toBe('STRONG')
    expect(within(body).getByText('原始空白').tagName).toBe('EM')
    expect(within(body).getByText('task.title').tagName).toBe('CODE')
    expect(body.querySelector('pre code')?.textContent).toBe('const title = "  Todo  "\n')
    expect(within(body).getByRole('table')).toHaveTextContent('保持排序')
    fireEvent.click(within(body).getByRole('button', { name: '查看原文' }))
    expect(body.querySelector('.message-plain')?.textContent).toBe(content)
    expect(screen.getByText('普通回复保持排版').tagName).toBe('STRONG')
    fireEvent.click(within(body).getByRole('button', { name: '返回排版' }))
    expect(within(body).getByRole('table')).toHaveTextContent('保持排序')
    expect(f.commands.some((command) => command.type === 'publish')).toBe(false)
    fireEvent.click(screen.getByRole('button', { name: '保存为节点提案' }))
    expect(screen.getByTestId('proposal-publish-preview')).toHaveTextContent(`上方「${draft.title}」全文`)
    fireEvent.click(screen.getByRole('button', { name: '确认保存提案' }))
    await waitFor(() => expect(f.commands.filter((command) => command.type === 'publish')).toEqual([{ type: 'publish', projectId: run.projectId, conversationId: session.id, messageId: 'markdown-draft' }]))
    expect(session.messages[0]!.draft?.content).toBe(content)
    session.messages[0]!.draft!.publishedArtifactId = 'saved-markdown-proposal'
    session.version++
    await act(async () => f.push())
    expect(screen.getByText('已保存 · 待确认')).toBeVisible()
    expect(screen.getByTestId('proposal-saved-note')).toHaveTextContent('流程不会推进')
    expect(within(body).getByRole('table')).toHaveTextContent('保持排序')
    fireEvent.click(within(body).getByRole('button', { name: '查看原文' }))
    expect(body.querySelector('.message-plain')?.textContent).toBe(content)
  })

  const reference = {
    id: 'artifact-1:需求 v2:0', materialId: 'artifact-1', materialTitle: '需求澄清', version: '需求 v2',
    projectName: '任务清单', runTitle: run.title, stageLabel: '需求澄清', stepTitle: '需求确认 Gate', readAt: '2026-09-28T02:00:00.000Z',
  }

  it('adds a reference card to the active conversation without sending, and prepends it on send', async () => {
    const f = fixture()
    await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: '讨论需求' })
    const { rerender } = render(<WorkbenchWorkspace {...f.props} splitDetails />)
    await screen.findByRole('textbox', { name: '对话内容' })
    rerender(<WorkbenchWorkspace {...f.props} splitDetails request={{ serial: 1, type: 'reference', reference }} />)
    const card = await screen.findByTestId('conversation-reference-card')
    // One line; project, task, step and read time move to the title.
    expect(card).toHaveTextContent(/^引用：需求澄清（需求 v2）$/u)
    expect(card.getAttribute('title')).toContain(`任务清单 · ${run.title} · 需求澄清 · 需求确认 Gate · 读取于`)
    // Adding a reference never sends a message or calls a model.
    expect(f.commands.filter((command) => command.type === 'send')).toHaveLength(0)
    // Browsing another node does not replace the card.
    rerender(<WorkbenchWorkspace {...f.props} splitDetails request={{ serial: 2, type: 'details' }}><p>另一个节点</p></WorkbenchWorkspace>)
    expect(screen.getByTestId('conversation-reference-card')).toBeInTheDocument()

    fireEvent.change(screen.getByRole('textbox', { name: '对话内容' }), { target: { value: '这一版的验收标准够吗？' } })
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }))
    await waitFor(() => expect(f.commands.some((command) => command.type === 'send')).toBe(true))
    const sent = f.commands.find((command) => command.type === 'send')
    expect(sent).toMatchObject({ type: 'send', conversationId: 'chat-1' })
    const text = (sent as Extract<ConversationCommand, { type: 'send' }>).text
    expect(text.startsWith('【引用材料】需求澄清（需求 v2）')).toBe(true)
    expect(text.endsWith('这一版的验收标准够吗？')).toBe(true)
    expect(sent).toMatchObject({ display: { text: '这一版的验收标准够吗？', references: ['需求澄清（需求 v2）'] } })
    await waitFor(() => expect(screen.queryByTestId('conversation-reference-card')).not.toBeInTheDocument())
  })

  it('shows a pending composer instead of the new-conversation dialog when no conversation exists (AC42)', async () => {
    const f = fixture()
    const { rerender } = render(<WorkbenchWorkspace {...f.props} splitDetails />)
    await waitFor(() => expect(f.commands.some((command) => command.type === 'list')).toBe(true))
    rerender(<WorkbenchWorkspace {...f.props} splitDetails request={{ serial: 1, type: 'reference', reference }} />)
    const composer = await screen.findByTestId('pending-composer')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(within(composer).getByTestId('conversation-reference-card')).toHaveTextContent('引用：需求澄清（需求 v2）')
    expect(composer).toHaveTextContent('模型：DeepSeek')
    expect(composer).toHaveTextContent('发送后才会创建对话并调用模型。')
    expect(within(composer).getByRole('combobox', { name: '新对话执行方式' })).toHaveValue('direct-provider')
    expect(screen.getByRole('button', { name: '新建对话' })).toBeDisabled()
    expect(f.commands.filter((command) => command.type === 'create' || command.type === 'send')).toHaveLength(0)
  })

  it('removes a reference card on request', async () => {
    const f = fixture()
    await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: '讨论需求' })
    const { rerender } = render(<WorkbenchWorkspace {...f.props} splitDetails />)
    await screen.findByRole('textbox', { name: '对话内容' })
    rerender(<WorkbenchWorkspace {...f.props} splitDetails request={{ serial: 1, type: 'reference', reference }} />)
    fireEvent.click(await screen.findByRole('button', { name: '移除引用：需求澄清（需求 v2）' }))
    expect(screen.queryByTestId('conversation-reference-card')).not.toBeInTheDocument()
  })

  it('requires explicit acknowledgement for an unverified candidate and retries only its review', async () => {
    const f = fixture()
    await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: '未核对提案' })
    const node = run.nodes.find(item => item.kind === 'agent')!
    const session = f.sessions[0]!
    session.messages.push({ id: 'native-draft', role: 'assistant', text: '候选已保留', createdAt: run.createdAt, draft: { runId: run.id, nodeId: node.id, title: '候选', content: '提案正文', review: { status: 'unavailable', error: '核对超时' } } })
    render(<WorkbenchWorkspace {...f.props} splitDetails />)
    fireEvent.click(await screen.findByRole('button', { name: '重新核对提案' }))
    await waitFor(() => expect(f.commands).toContainEqual({ type: 'retry_review', projectId: run.projectId, conversationId: session.id, messageId: 'native-draft', providerId: 'provider' }))
    fireEvent.click(screen.getByRole('button', { name: '保存为节点提案' }))
    const confirm = screen.getByRole('button', { name: '确认保存提案' })
    expect(confirm).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox', { name: /我已阅读提案和核对状态/ }))
    expect(confirm).toBeEnabled()
    fireEvent.click(confirm)
    await waitFor(() => expect(f.commands).toContainEqual({ type: 'publish', projectId: run.projectId, conversationId: session.id, messageId: 'native-draft', acknowledgeUnverified: true }))
    expect(f.commands.filter(command => command.type === 'send' || command.type === 'retry')).toHaveLength(0)
  })

  it('previews the target and content before saving a proposal, then says the requirement is unchanged', async () => {
    const f = fixture()
    await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: '提案' })
    const node = run.nodes.find((item) => item.stage === 'clarify' && item.kind === 'agent')!
    const session = f.sessions[0]!
    session.messages.push({ id: 'draft-1', role: 'assistant', text: '草稿', createdAt: run.createdAt, draft: { runId: run.id, nodeId: node.id, title: '筛选提案', content: '保留筛选状态。' } } as never)
    render(<WorkbenchWorkspace {...f.props} splitDetails />)
    fireEvent.click(await screen.findByRole('button', { name: '保存为节点提案' }))
    const preview = screen.getByTestId('proposal-publish-preview')
    expect(preview).toHaveTextContent(`将保存到：${run.title} · ${node.title}`)
    expect(preview).toHaveTextContent('不会更新正式需求，也不会推进流程')
    expect(f.commands.filter((command) => command.type === 'publish')).toHaveLength(0)
    fireEvent.click(within(preview).getByRole('button', { name: '取消' }))
    expect(screen.queryByTestId('proposal-publish-preview')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '保存为节点提案' }))
    fireEvent.click(screen.getByRole('button', { name: '确认保存提案' }))
    await waitFor(() => expect(f.commands.filter((command) => command.type === 'publish')).toEqual([{ type: 'publish', projectId: run.projectId, conversationId: session.id, messageId: 'draft-1' }]))
  })
})

it('keeps the selected conversation and unsent draft when reading diagnostics with an empty conversation list', async () => {
  const f = fixture()
  await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: '导出诊断的会话', inputDraft: '保留未发送草稿' })
  const original = f.api.workbenchConversation.getMockImplementation()!
  f.api.workbenchConversation.mockImplementation(async input => input.type === 'export_diagnostics' ? {
    conversations: [], diagnostics: { version: 1, generatedAt: '2026-10-23T00:00:00.000Z', conversationId: 'chat-1', status: 'idle', retention: { maxCalls: 200, maxAgeDays: 30, maxBytes: 524288 }, replay: { available: false, reason: '没有原始响应正文，不能重放历史失败。' }, investigation: null, calls: [], omittedCalls: 0 },
  } : original(input))
  render(<WorkbenchWorkspace {...f.props} splitDetails />)
  const input = await screen.findByRole('textbox', { name: '对话内容' })
  fireEvent.click(screen.getByText('调查范围与诊断'))
  fireEvent.click(screen.getByRole('button', { name: '查看诊断' }))
  expect(await screen.findByRole('button', { name: '下载诊断文件' })).toBeInTheDocument()
  expect(screen.getByRole('tab', { name: /导出诊断的会话/u })).toHaveAttribute('aria-selected', 'true')
  expect(screen.getByRole('textbox', { name: '对话内容' })).toBe(input)
  expect(input).toHaveValue('保留未发送草稿')
  expect(f.commands.filter(command => command.type === 'send')).toHaveLength(0)
})

describe('pending composer and display text (design §5.10, amendment 34)', () => {
  afterEach(() => { vi.useRealTimers() })
  const reference = {
    id: 'artifact-1#review-r1-1:需求 v1:12', materialId: 'artifact-1#review-r1-1', materialTitle: '需求澄清结果 · 意见 2 · 重要', version: '需求 v1', label: '需求 v1 · 意见 2 · 重要',
    excerpt: '意见：缺少验收口径', projectName: '任务清单', runTitle: run.title, stageLabel: '需求澄清', stepTitle: '需求确认 Gate', readAt: '2026-10-30T02:00:00.000Z',
  }
  const question = { ...reference, id: 'artifact-1#question-1:需求 v1:8', materialId: 'artifact-1#question-1', materialTitle: '需求澄清结果 · 问题 1', label: '需求 v1 · 问题 1', excerpt: '问题：是否需要撤销？' }
  /** Mimics main for `send`: stores `display` on the user message and takes the title from it; `send` can be held or rejected. */
  function pendingFixture(options: { hold?: boolean; fail?: boolean } = {}) {
    const f = fixture()
    const original = f.api.workbenchConversation.getMockImplementation()!
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    f.api.workbenchConversation.mockImplementation(async (input: ConversationCommand) => {
      if (input.type !== 'send') return original(input)
      if (options.hold) await held
      if (options.fail) { f.commands.push(input); throw new Error('模型服务暂时不可用，请稍后重试。') }
      await original(input)
      const session = f.sessions.find((item) => item.id === input.conversationId)!
      const user = session.messages.filter((message) => message.role === 'user').at(-1)!
      if (input.display) user.display = input.display
      if (/^对话 \d+$/u.test(session.title)) session.title = (input.display?.text ?? input.text).trim().slice(0, 28)
      return { conversations: structuredClone(f.sessions) }
    })
    return { ...f, release: () => release() }
  }
  async function openPending(f: ReturnType<typeof pendingFixture>, ref: DiscussionReference = reference) {
    const view = render(<WorkbenchWorkspace {...f.props} splitDetails />)
    await waitFor(() => expect(f.commands.some((command) => command.type === 'list')).toBe(true))
    view.rerender(<WorkbenchWorkspace {...f.props} splitDetails request={{ serial: 1, type: 'reference', reference: ref }} />)
    await screen.findByTestId('pending-composer')
    return view
  }
  const typeAndSend = (text: string) => {
    fireEvent.change(screen.getByRole('textbox', { name: '待发送的对话内容' }), { target: { value: text } })
    fireEvent.click(within(screen.getByTestId('pending-composer')).getByRole('button', { name: '发送消息' }))
  }

  it('creates the conversation with the typed draft, sends display text and opens it empty without a chip', async () => {
    const f = pendingFixture()
    await openPending(f)
    typeAndSend('这个意见要怎么改？')
    const input = await screen.findByRole('textbox', { name: '对话内容' })
    expect(input).toHaveValue('')
    expect(f.commands.find((command) => command.type === 'create')).toMatchObject({ type: 'create', inputDraft: '这个意见要怎么改？', executor: 'direct-provider' })
    expect(f.commands.filter((command) => command.type === 'update' && command.inputDraft === '这个意见要怎么改？')).toHaveLength(0)
    const sent = f.commands.find((command) => command.type === 'send') as Extract<ConversationCommand, { type: 'send' }>
    expect(sent.text.startsWith('【引用材料】需求澄清结果 · 意见 2 · 重要（需求 v1）')).toBe(true)
    expect(sent.display).toEqual({ text: '这个意见要怎么改？', references: ['需求 v1 · 意见 2 · 重要'] })
    expect(screen.queryByTestId('pending-composer')).not.toBeInTheDocument()
    expect(screen.queryByTestId('conversation-reference-card')).not.toBeInTheDocument()
    // The title comes from the typed text.
    expect(screen.getByRole('tab', { name: /这个意见要怎么改？/u })).toBeInTheDocument()
    // The bubble shows the chip line and the typed text; the full content only after opening the disclosure (AC43).
    const bubble = screen.getByText('这个意见要怎么改？', { selector: '.message-plain' }).closest('article')!
    expect(bubble).toHaveTextContent('引用：需求 v1 · 意见 2 · 重要')
    expect(bubble.textContent).not.toContain('【引用材料】')
    expect(bubble.textContent).not.toContain('读取时间')
    fireEvent.click(within(bubble).getByRole('button', { name: '发送给助手的完整内容' }))
    expect(bubble.textContent).toContain('【引用材料】需求澄清结果 · 意见 2 · 重要（需求 v1）')
    // The next message carries no reference block.
    fireEvent.change(input, { target: { value: '再问一句' } })
    fireEvent.click(screen.getByRole('button', { name: '发送消息' }))
    await waitFor(() => expect(f.commands.filter((command) => command.type === 'send')).toHaveLength(2))
    const second = f.commands.filter((command) => command.type === 'send')[1] as Extract<ConversationCommand, { type: 'send' }>
    expect(second.text).toBe('再问一句')
    expect(second.display).toBeUndefined()
  })

  it('keeps the pending composer disabled and no conversation open while send is held, and saves no draft afterwards (finding 24)', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })
    const f = pendingFixture({ hold: true })
    await openPending(f)
    typeAndSend('这个意见要怎么改？')
    await waitFor(() => expect(f.commands.some((command) => command.type === 'create')).toBe(true))
    await act(async () => { f.push() })
    await act(async () => { await vi.advanceTimersByTimeAsync(600) })
    const composer = screen.getByTestId('pending-composer')
    expect(composer).toHaveTextContent('正在发送…')
    expect(within(composer).getByRole('textbox', { name: '待发送的对话内容' })).toBeDisabled()
    expect(within(composer).getByRole('button', { name: '发送消息' })).toBeDisabled()
    expect(screen.queryByRole('textbox', { name: '对话内容' })).not.toBeInTheDocument()
    expect(screen.queryByText('正在创建独立对话…')).not.toBeInTheDocument()
    await act(async () => { f.release() })
    const input = await screen.findByRole('textbox', { name: '对话内容' })
    expect(input).toHaveValue('')
    await act(async () => { await vi.advanceTimersByTimeAsync(1000) })
    expect(f.commands.filter((command) => command.type === 'update' && command.inputDraft === '这个意见要怎么改？')).toHaveLength(0)
  })

  it('opens the new conversation with the typed draft and the chip after a failed send', async () => {
    const f = pendingFixture({ fail: true })
    await openPending(f)
    typeAndSend('这个意见要怎么改？')
    const input = await screen.findByRole('textbox', { name: '对话内容' })
    expect(input).toHaveValue('这个意见要怎么改？')
    expect(screen.getByTestId('conversation-reference-card')).toHaveTextContent('引用：需求 v1 · 意见 2 · 重要')
    expect(screen.getByRole('alert')).toHaveTextContent('模型服务暂时不可用')
  })

  it('cuts a long title without label to a 120-character chip while the model still gets the full title (finding 25)', async () => {
    const f = pendingFixture()
    const title = '长'.repeat(200)
    const { label: _label, ...unlabelled } = reference
    await openPending(f, { ...unlabelled, materialTitle: title })
    const chip = screen.getByTestId('conversation-reference-card')
    expect(chip.textContent!.replace(/^引用：/u, '')).toHaveLength(120)
    typeAndSend('问一下')
    await screen.findByRole('textbox', { name: '对话内容' })
    const sent = f.commands.find((command) => command.type === 'send') as Extract<ConversationCommand, { type: 'send' }>
    expect(sent.display!.references[0]).toHaveLength(120)
    expect(sent.display!.references[0]!.endsWith('…')).toBe(true)
    expect(sent.text).toContain(`【引用材料】${title}（需求 v1）`)
  })

  it('adds a second reference to the pending composer and keeps the typed text (amendment 34)', async () => {
    const f = pendingFixture()
    const { rerender } = await openPending(f)
    fireEvent.change(screen.getByRole('textbox', { name: '待发送的对话内容' }), { target: { value: '两条一起看' } })
    fireEvent.change(screen.getByRole('combobox', { name: '新对话执行方式' }), { target: { value: 'opencode' } })
    rerender(<WorkbenchWorkspace {...f.props} splitDetails request={{ serial: 2, type: 'reference', reference: question }} />)
    await waitFor(() => expect(screen.getAllByTestId('conversation-reference-card')).toHaveLength(2))
    expect(screen.getAllByTestId('conversation-reference-card').map((chip) => chip.textContent)).toEqual(['引用：需求 v1 · 意见 2 · 重要', '引用：需求 v1 · 问题 1'])
    expect(screen.getByRole('textbox', { name: '待发送的对话内容' })).toHaveValue('两条一起看')
    expect(screen.getByRole('combobox', { name: '新对话执行方式' })).toHaveValue('opencode')
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
    expect(f.commands.filter((command) => command.type === 'create' || command.type === 'send')).toHaveLength(0)
  })

  it('queues a reference that arrives while the first send is in flight and attaches only it afterwards (amendment 34)', async () => {
    const f = pendingFixture({ hold: true })
    const { rerender } = await openPending(f)
    typeAndSend('这个意见要怎么改？')
    await waitFor(() => expect(f.commands.some((command) => command.type === 'create')).toBe(true))
    rerender(<WorkbenchWorkspace {...f.props} splitDetails request={{ serial: 2, type: 'reference', reference: question }} />)
    await act(async () => { f.push() })
    expect(screen.queryByRole('textbox', { name: '对话内容' })).not.toBeInTheDocument()
    expect(f.commands.filter((command) => command.type === 'update')).toHaveLength(0)
    await act(async () => { f.release() })
    const input = await screen.findByRole('textbox', { name: '对话内容' })
    expect(input).toHaveValue('')
    expect(screen.getAllByTestId('conversation-reference-card').map((chip) => chip.textContent)).toEqual(['引用：需求 v1 · 问题 1'])
  })

  it('cancels the pending composer without creating anything, and offers no 「取消」 while sending (review finding 10)', async () => {
    const f = pendingFixture({ hold: true })
    await openPending(f)
    expect(screen.getByRole('button', { name: '新建对话' })).toBeDisabled()
    fireEvent.change(screen.getByRole('textbox', { name: '待发送的对话内容' }), { target: { value: '不问了' } })
    fireEvent.click(within(screen.getByTestId('pending-composer')).getByRole('button', { name: '取消' }))
    expect(screen.queryByTestId('pending-composer')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '新建对话' })).toBeEnabled()
    expect(f.commands.filter((command) => command.type === 'create' || command.type === 'send')).toHaveLength(0)
  })

  it('hides 「取消」 while the pending message is being sent', async () => {
    const f = pendingFixture({ hold: true })
    await openPending(f)
    typeAndSend('这个意见要怎么改？')
    await waitFor(() => expect(f.commands.some((command) => command.type === 'create')).toBe(true))
    expect(within(screen.getByTestId('pending-composer')).queryByRole('button', { name: '取消' })).not.toBeInTheDocument()
    await act(async () => { f.release() })
  })

  it('opens and flashes the message behind a 来自答疑 item, or says it is not on this machine', async () => {
    const f = fixture()
    await f.api.workbenchConversation({ type: 'create', projectId: run.projectId, title: '旧答疑' })
    await f.api.workbenchConversation({ type: 'send', projectId: run.projectId, conversationId: 'chat-1', providerId: 'provider', text: '问一下' })
    await f.api.workbenchConversation({ type: 'update', projectId: run.projectId, conversationId: 'chat-1', isOpen: false })
    const messageId = f.sessions[0]!.messages[1]!.id
    const { rerender } = render(<WorkbenchWorkspace {...f.props} splitDetails />)
    await waitFor(() => expect(f.commands.some((command) => command.type === 'list')).toBe(true))
    rerender(<WorkbenchWorkspace {...f.props} splitDetails focusMessage={{ serial: 1, messageId }} />)
    await waitFor(() => expect(document.getElementById(`message-${messageId}`)).toHaveClass('is-flashing'))
    expect(f.commands).toContainEqual({ type: 'update', projectId: run.projectId, conversationId: 'chat-1', isOpen: true })
    rerender(<WorkbenchWorkspace {...f.props} splitDetails focusMessage={{ serial: 2, messageId: 'missing' }} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('这条答疑记录不在本机的对话里。')
  })
})
