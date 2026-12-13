import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { PROJECT_KNOWLEDGE_PAGES, type AgentProviderConfig, type ProjectKnowledgePages, type ProjectMemoryPage, type ProjectMemoryStatus } from '@ai-devflow/shared'
import { ProjectMemoryPanel } from './ProjectMemoryPanel'

const status = (overrides: Partial<ProjectMemoryStatus> = {}): ProjectMemoryStatus => ({
  projectId: 'project-1', configured: true, enabled: true, transportAvailable: true, pairedProject: true,
  endpoint: 'http://127.0.0.1:8890', providerId: 'deepseek', bankId: 'df-memory-1',
  relay: { port: 8891, running: true, tokenFile: '/tmp/user-data/memory-relay-token', hindsightBaseUrl: 'http://host.docker.internal:8891/v1' },
  counts: { retained: 3, queued: 1, failed: 1 },
  recent: [{ id: 'doc-1', sourceKind: 'conversation', title: '删除确认', status: 'retained', updatedAt: '2026-10-28T08:00:00.000Z' }],
  ...overrides,
})
const page = (overrides: Partial<ProjectMemoryPage> = {}): ProjectMemoryPage => ({ total: 1, offset: 0, limit: 50, items: [
  { id: 'o1', kind: 'observation', expectedRevision:'a'.repeat(64), text: '删除前必须弹出二次确认框。', date: '2026-10-28',
    source: { documentId: 'doc-1', sourceKind: 'conversation', title: '删除确认' } },
], ...overrides })
const providers: AgentProviderConfig[] = [
  { id: 'deepseek', name: 'DeepSeek', kind: 'openai-compatible', model: 'deepseek-v4-flash', enabled: true, maskedCredential: 'sk-...1234', updatedAt: '2026-10-28T00:00:00.000Z' },
  { id: 'fake', name: 'Fake', kind: 'fake', model: 'fake', enabled: true, updatedAt: '2026-10-28T00:00:00.000Z' },
]
function api(initial: ProjectMemoryStatus) {
  return {
    getProjectMemoryStatus: vi.fn(async () => initial),
    configureProjectMemory: vi.fn(async (input: { enabled: boolean }) => status({ enabled: input.enabled })),
    listProjectMemories: vi.fn(async ({ kind }: { kind: 'observation' | 'world' | 'experience' }) => page({ items: page().items.map(item => ({ ...item, id: kind + '-1', kind })) })),
    reviewProjectMemory: vi.fn(async () => status()),
    updateProjectMemory: vi.fn(async () => status()),
    forgetProjectMemory: vi.fn(async () => status()),
    forgetProjectMemorySource: vi.fn(async () => status()),
    clearProjectMemory: vi.fn(async () => status({ counts: { deleted: 1 } })),
    listAgentProviders: vi.fn(async () => providers),
  }
}

describe('ProjectMemoryPanel', () => {
  it('turns project memory on with a saved Provider and then lists what it learned', async () => {
    const memory = api(status({ configured: false, enabled: false, endpoint: '', providerId: null, bankId: null, counts: {}, recent: [] }))
    render(<ProjectMemoryPanel projectId="project-1" api={memory} />)
    const panel = await screen.findByRole('region', { name: '项目记忆' })
    expect(within(panel).getByText('未开启')).toBeInTheDocument()
    const provider = await within(panel).findByRole('combobox', { name: '抽取用的模型 Provider' })
    await waitFor(() => expect(within(provider).getAllByRole('option').map((option) => option.textContent)).toEqual(['DeepSeek · deepseek-v4-flash']))
    expect(within(panel).getByRole('textbox', { name: 'Hindsight 服务地址' })).toHaveValue('http://127.0.0.1:8890')
    expect(memory.listProjectMemories).not.toHaveBeenCalled()
    fireEvent.click(within(panel).getByRole('button', { name: '开启项目记忆' }))
    await waitFor(() => expect(memory.configureProjectMemory).toHaveBeenCalledWith({ projectId: 'project-1', enabled: true,
      endpoint: 'http://127.0.0.1:8890', providerId: 'deepseek' }))
    expect(await within(panel).findByText('已开启')).toBeInTheDocument()
    expect(await within(panel).findByText('删除前必须弹出二次确认框。')).toBeInTheDocument()
    expect(memory.listProjectMemories).toHaveBeenCalledWith({ projectId: 'project-1', kind: 'observation' })
  })

  it('binds quarantine and confirmation to the visible memory version', async () => {
    const memory = api(status())
    render(<ProjectMemoryPanel projectId="project-1" api={memory} />)
    const panel = await screen.findByRole('region', { name: '项目记忆' })
    const hold = await within(panel).findByRole('button', { name: '隔离' })
    expect(within(panel).queryByRole('button', { name: '确认有效 30 天' })).toBeNull()
    fireEvent.click(hold)
    await waitFor(() =>
      expect(memory.reviewProjectMemory).toHaveBeenCalledWith({
        projectId: 'project-1',
        memoryId: 'observation-1',
        action: 'quarantine',
        expectedRevision: 'a'.repeat(64),
      }),
    )
    fireEvent.click(within(panel).getByRole('tab', { name: '事实' }))
    fireEvent.click(await within(panel).findByRole('button', { name: '确认有效 30 天' }))
    await waitFor(() =>
      expect(memory.reviewProjectMemory).toHaveBeenCalledWith({
        projectId: 'project-1',
        memoryId: 'world-1',
        action: 'confirm',
        expectedRevision: 'a'.repeat(64),
      }),
    )
  })

  it('edits, deletes, filters and searches memories', async () => {
    const memory = api(status())
    render(<ProjectMemoryPanel projectId="project-1" api={memory} />)
    const panel = await screen.findByRole('region', { name: '项目记忆' })
    const observations = await within(panel).findByRole('list', { name: '记忆列表' })
    expect(within(observations).queryByRole('button', { name: '编辑' })).not.toBeInTheDocument()
    expect(within(observations).queryByRole('button', { name: '删除' })).not.toBeInTheDocument()
    fireEvent.click(within(panel).getByRole('tab', { name: '事实' }))
    await within(panel).findByRole('button', { name: '编辑' })
    const item = (await within(panel).findByText('删除前必须弹出二次确认框。')).closest('li')!
    expect(item).toHaveTextContent('2026-10-28 · 讨论：删除确认')
    fireEvent.click(within(item).getByRole('button', { name: '编辑' }))
    fireEvent.change(within(item).getByRole('textbox', { name: '编辑记忆内容' }), { target: { value: '删除前必须确认，撤销窗口 10 秒。' } })
    fireEvent.click(within(item).getByRole('button', { name: '保存修改' }))
    await waitFor(() => expect(memory.updateProjectMemory).toHaveBeenCalledWith({ projectId: 'project-1', memoryId: 'world-1', expectedRevision:'a'.repeat(64), text: '删除前必须确认，撤销窗口 10 秒。' }))
    fireEvent.click(within(await within(panel).findByRole('list', { name: '记忆列表' })).getByRole('button', { name: '删除' }))
    await waitFor(() => expect(memory.forgetProjectMemory).toHaveBeenCalledWith({ projectId: 'project-1', memoryId: 'world-1', expectedRevision:'a'.repeat(64) }))
    fireEvent.click(within(panel).getByRole('tab', { name: '事实' }))
    await waitFor(() => expect(memory.listProjectMemories).toHaveBeenLastCalledWith({ projectId: 'project-1', kind: 'world' }))
    fireEvent.change(within(panel).getByRole('searchbox', { name: '搜索记忆' }), { target: { value: ' 撤销 ' } })
    fireEvent.click(within(panel).getByRole('button', { name: '搜索' }))
    await waitFor(() => expect(memory.listProjectMemories).toHaveBeenLastCalledWith({ projectId: 'project-1', kind: 'world', query: '撤销' }))
  })

  it('asks before clearing, forgets a single source, and shows how to deploy the relay', async () => {
    const memory = api(status())
    render(<ProjectMemoryPanel projectId="project-1" api={memory} />)
    const panel = await screen.findByRole('region', { name: '项目记忆' })
    expect(within(panel).getByText(/已写入 3 · 等待 1 · 仅本地 0 · 写入失败 1/u)).toBeInTheDocument()
    fireEvent.click(within(panel).getByRole('button', { name: '清空记忆…' }))
    const confirm = within(panel).getByRole('alertdialog', { name: '确认清空项目记忆' })
    expect(memory.clearProjectMemory).not.toHaveBeenCalled()
    fireEvent.click(within(confirm).getByRole('button', { name: '确认清空' }))
    await waitFor(() => expect(memory.clearProjectMemory).toHaveBeenCalledWith({ projectId: 'project-1', bankId:'df-memory-1', confirm: 'clear' }))
    fireEvent.click(within(within(panel).getByRole('list', { name: '最近的记忆来源' })).getByRole('button', { name: '忘记此来源' }))
    await waitFor(() => expect(memory.forgetProjectMemorySource).toHaveBeenCalledWith({ projectId: 'project-1', documentId: 'doc-1' }))
    expect(within(panel).getByText('http://host.docker.internal:8891/v1')).toBeInTheDocument()
    expect(within(panel).getByText('/tmp/user-data/memory-relay-token')).toBeInTheDocument()
  })

  it('shows knowledge pages, starts a rewrite on request and reloads them after memory changes', async () => {
    const pages = (content = ''): ProjectKnowledgePages => ({ projectId: 'project-1', pages: PROJECT_KNOWLEDGE_PAGES.map((item) => ({
      id: item.id, title: item.title, stale: item.id === 'conventions', content: item.id === 'conventions' ? content : item.id === 'essentials' ? '核对项目配置。' : '',
      ...(item.id === 'conventions' ? { refreshedAt: '2026-10-29T01:00:00.000Z' } : {}),
    })) })
    const memory = { ...api(status()), listProjectKnowledgePages: vi.fn(async () => pages('## 命令\n- 测试：`pnpm test`')),
      refreshProjectKnowledgePage: vi.fn(async () => pages('## 命令\n- 测试：`pnpm test`')) }
    render(<ProjectMemoryPanel projectId="project-1" api={memory} />)
    const section = await screen.findByLabelText('知识页')
    // Unreviewed pages do not enter task prompts.
    expect(await within(section).findByRole('article', { name: '每个任务都适用的约定' })).toHaveTextContent('核对并确认后才会随任务发送')
    fireEvent.click(within(section).getByRole('tab', { name: '约定与命令' }))
    const conventions = await within(section).findByRole('article', { name: '约定与命令' })
    expect(conventions).not.toHaveTextContent('核对并确认后才会随任务发送')
    expect(within(conventions).getByRole('heading', { name: '命令' })).toBeInTheDocument()
    expect(conventions).toHaveTextContent('有新记忆，稍后更新')
    fireEvent.click(within(conventions).getByRole('button', { name: '立即整理' }))
    await waitFor(() => expect(memory.refreshProjectKnowledgePage).toHaveBeenCalledWith({ projectId: 'project-1', pageId: 'conventions' }))
    expect(await within(section).findByRole('status')).toHaveTextContent('已开始整理')
    fireEvent.click(within(section).getByRole('tab', { name: '用户偏好' }))
    expect(within(await within(section).findByRole('article', { name: '用户偏好' })).getByText(/还没有内容/u)).toBeInTheDocument()
    // Deleting memory empties the pages in Main; the panel reads them again.
    const reads = memory.listProjectKnowledgePages.mock.calls.length
    fireEvent.click(screen.getByRole('tab', { name: '事实' }))
    fireEvent.click(await within(await screen.findByRole('list', { name: '记忆列表' })).findByRole('button', { name: '删除' }))
    await waitFor(() => expect(memory.listProjectKnowledgePages.mock.calls.length).toBeGreaterThan(reads))
  })

  it('shows why memory is unavailable and keeps a list error visible', async () => {
    const memory = api(status({ unavailableReason: '记忆模型中继未运行：端口 8891 已被占用。' }))
    memory.listProjectMemories.mockRejectedValueOnce(new Error("Error invoking remote method 'devflow:project-memory:list': Error: 当前构建未启用 Hindsight 传输。"))
    render(<ProjectMemoryPanel projectId="project-1" api={memory} />)
    const panel = await screen.findByRole('region', { name: '项目记忆' })
    expect(await within(panel).findByRole('status')).toHaveTextContent('端口 8891 已被占用')
    expect(await within(panel).findByRole('alert')).toHaveTextContent('当前构建未启用 Hindsight 传输。')
  })
})

it('explains recall coverage and an auxiliary failure without claiming prompt inclusion', async () => {
  const memory = api(status({ lastRecall: { queries: 3, failedQueries: 1, primaryFailed: false, tokenLimit: 4000,
    candidates: 13, uniqueItems: 6, conflictingIds: 1, literalPromotions: 1, fitItems: 4, elapsedMs: 25 } }))
  render(<ProjectMemoryPanel projectId="project-1" api={memory} />)
  const details = await screen.findByText(/最近一次自动召回/)
  expect(details).toBeVisible()
  fireEvent.click(details)
  expect(screen.getByText(/预算内可选 4 条/)).toBeVisible()
  expect(screen.getByText(/1 个子查询失败/)).toBeVisible()
  expect(screen.getByText(/1 个查询.*完整标识符/)).toBeVisible()
})

it('only writes an explicitly confirmed local agreement and clears by its returned revision without refreshing Hindsight', async () => {
  const agreement = { text: '', revision: '1'.repeat(64) }
  const initial = api(status({ standingAgreement: agreement }))
  const setStandingAgreement = vi.fn(async ({ text }: { text: string }) =>
    status({ standingAgreement: { text, revision: '2'.repeat(64) } }))
  render(<ProjectMemoryPanel projectId="project-1" api={{ ...initial, setStandingAgreement }} />)
  const field = await screen.findByRole('textbox', { name: '讨论常驻约定' })
  const button = screen.getByRole('button', { name: '确认并保存约定' })
  expect(button).toBeDisabled()
  fireEvent.change(field, { target: { value: '先列清单，再解释原因' } })
  expect(setStandingAgreement).not.toHaveBeenCalled()
  fireEvent.click(button)
  await waitFor(() => expect(setStandingAgreement).toHaveBeenCalledWith({
    projectId: 'project-1', expectedRevision: agreement.revision, text: '先列清单，再解释原因', confirm: 'user-authored',
  }))
  await waitFor(() => expect(screen.getByRole('button', { name: '确认并保存约定' })).toBeDisabled())
  fireEvent.change(screen.getByRole('textbox', { name: '讨论常驻约定' }), { target: { value: '' } })
  fireEvent.click(screen.getByRole('button', { name: '确认移除约定' }))
  await waitFor(() => expect(setStandingAgreement).toHaveBeenLastCalledWith({
    projectId: 'project-1', expectedRevision: '2'.repeat(64), text: '', confirm: 'user-authored',
  }))
  expect(initial.listProjectMemories).toHaveBeenCalledTimes(1)
})

it('distinguishes a first-pass timeout from retaining usable results after a local timeout', async () => {
  const memory = api(status({ lastRecall: { queries: 1, failedQueries: 0, primaryFailed: false, primaryStatus:'hits',
    tokenLimit: 2000, candidates: 28, uniqueItems: 24, conflictingIds:0, fitItems:4, elapsedMs:387,
    rerankMethod:'similarity',rerankStatus:'rerank_timeout',rerankMs:350,rerankCandidates:16 } }))
  render(<ProjectMemoryPanel projectId="project-1" api={memory} />)
  fireEvent.click(await screen.findByText(/最近一次自动召回/))
  expect(screen.getByText(/句向量.*超时，已回退初排.*16 条候选/)).toBeVisible()
  expect(screen.queryByText(/主查询超时/)).toBeNull()
})

it('shows live bank and local settings only on demand and never leaves stale values after an error', async () => {
  const inspect = vi.fn(async (_input: { projectId: string }) => ({
    graph: true,
    reranking: false,
    local: 'lexical' as const,
  }))
  const memory = { ...api(status()), inspectProjectMemoryRetrieval: inspect }
  const { rerender } = render(<ProjectMemoryPanel projectId="project-1" api={memory} />)
  const button = await screen.findByRole('button', { name: '查看检索设置' })
  expect(inspect).not.toHaveBeenCalled()
  fireEvent.click(button)
  expect(await screen.findByText(/图检索开启.*服务端重排关闭.*本机重排使用关键词/)).toBeVisible()
  expect(inspect).toHaveBeenCalledWith({ projectId: 'project-1' })
  inspect.mockRejectedValueOnce(new Error('private response'))
  fireEvent.click(button)
  expect(await screen.findByText(/暂时无法读取检索设置/)).toBeVisible()
  expect(screen.queryByText(/图检索开启|private response/)).toBeNull()
  fireEvent.click(button)
  await screen.findByText(/图检索开启/)
  await act(async () => rerender(<ProjectMemoryPanel projectId="project-2" api={memory} />))
  expect(screen.queryByText(/图检索开启/)).toBeNull()
})

it('shows a prior relay failure without marking the successfully retried source failed',async()=>{
  const details={marker:'[dfm:timeout:c797a965-61ec-4ca9-af77-3eff17f59369]',operationId:'op-original',at:'2026-12-01T00:00:00.000Z'}
  const memory=api(status({recent:[{...status().recent[0]!,lastRelayFailure:details}]}))
  render(<ProjectMemoryPanel projectId="project-1" api={memory}/>)
  expect(await screen.findByText(/重试已成功/)).toHaveTextContent('模型请求超时')
  expect(screen.getByText(/op-original/)).toHaveTextContent('model-call-c797a965-61ec-4ca9-af77-3eff17f59369')
})

it('inspects on open and asks for an explicit scoped retry, then reads the bank again',async()=>{
  const expected={failed:4,pending:0,active:0,revision:'a'.repeat(64)}
  const memoryConsolidation=vi.fn()
    .mockResolvedValueOnce({snapshot:expected})
    .mockResolvedValueOnce({result:{status:'submitted',reset:4}})
    .mockResolvedValueOnce({snapshot:{...expected,failed:0,pending:4,active:1}})
  render(<ProjectMemoryPanel projectId="project-1" api={{...api(status()),memoryConsolidation}}/>)
  const retry=await screen.findByRole('button',{name:'重试整合'})
  expect(memoryConsolidation).toHaveBeenCalledTimes(1)
  expect(screen.getByText(/整合失败 4 条/)).toBeInTheDocument()
  fireEvent.click(retry)
  await waitFor(()=>expect(memoryConsolidation).toHaveBeenCalledTimes(3))
  expect(memoryConsolidation).toHaveBeenNthCalledWith(2,{action:'resume',projectId:'project-1',expected})
  expect(screen.getByText(/等待整合 4 条/)).toBeInTheDocument()
  expect(screen.getByText(/已提交整合/)).toBeInTheDocument()
  expect(screen.queryByRole('button',{name:'重试整合'})).not.toBeInTheDocument()
})

it('explains when local ranking was skipped after repeated failures', async () => {
  const memory = api(
    status({
      lastRecall: {
        queries: 1,
        failedQueries: 0,
        primaryFailed: false,
        primaryStatus: 'hits',
        tokenLimit: 2000,
        candidates: 28,
        uniqueItems: 24,
        conflictingIds: 0,
        fitItems: 4,
        elapsedMs: 26,
        rerankMethod: 'similarity',
        rerankStatus: 'rerank_skipped',
        rerankMs: 0,
        rerankCandidates: 16,
        rerankBypass: 'cooldown',
        rerankRetryMs: 1227,
      },
    }),
  )
  render(<ProjectMemoryPanel projectId="project-1" api={memory} />)
  fireEvent.click(await screen.findByText(/最近一次自动召回/))
  expect(screen.getByText(/连续失败.*2 秒后.*下一次召回/)).toBeVisible()
  expect(screen.getByText(/已跳过，使用初排/)).toBeVisible()
})

it('explains a missing extraction without showing private source text', async () => {
  const memory = api(
    status({ lastSearch: { primary: 'timeout', fallback: 'empty', returned: 0, sourceMatch: true, elapsedMs: 4380 } }),
  )
  render(<ProjectMemoryPanel projectId="project-1" api={memory} />)
  fireEvent.click(await screen.findByText(/最近一次讨论检索/))
  expect(screen.getByText(/主查询超时.*有效事实补查无匹配/)).toBeVisible()
  expect(screen.getByText(/用户原文包含查询词.*抽取或检索范围/)).toBeVisible()
})

it('ignores a slower result from an earlier memory tab', async () => {
  const memory = api(status())
  let finish!: (value: ProjectMemoryPage) => void
  memory.listProjectMemories.mockImplementationOnce(
    () =>
      new Promise((done) => {
        finish = done
      }),
  )
  render(<ProjectMemoryPanel projectId="project-1" api={memory} />)
  await waitFor(() => expect(memory.listProjectMemories).toHaveBeenCalledTimes(1))
  fireEvent.click(screen.getByRole('tab', { name: '事实' }))
  await screen.findByRole('button', { name: '编辑' })
  await act(async () => finish(page({ items: [{ ...page().items[0]!, text: 'earlier tab' }] })))
  expect(screen.queryByText('earlier tab')).toBeNull()
  expect(screen.getByRole('button', { name: '编辑' })).toBeInTheDocument()
})

it('does not silently rebase an open memory editor after a stale save reloads a newer version', async () => {
  const memory = api(status())
  render(<ProjectMemoryPanel projectId="project-1" api={memory} />)
  await screen.findByRole('list', { name: '记忆列表' })
  fireEvent.click(screen.getByRole('tab', { name: '事实' }))
  fireEvent.click(await screen.findByRole('button', { name: '编辑' }))
  fireEvent.change(screen.getByLabelText('编辑记忆内容'), { target: { value: 'my draft' } })
  memory.updateProjectMemory.mockRejectedValueOnce(Error('changed'))
  memory.listProjectMemories.mockResolvedValueOnce(
    page({
      items: [
        { ...page().items[0]!, kind: 'world', id: 'world-1', text: 'other edit', expectedRevision: 'b'.repeat(64) },
      ],
    }),
  )
  fireEvent.click(screen.getByRole('button', { name: '保存修改' }))
  await screen.findByText('changed')
  expect(screen.getByRole('button', { name: '保存修改' })).toBeDisabled()
  expect(screen.getByLabelText('编辑记忆内容')).toHaveValue('my draft')
  fireEvent.click(screen.getByRole('button', { name: '取消' }))
  expect(screen.getByText('other edit')).toBeInTheDocument()
  expect(memory.updateProjectMemory).toHaveBeenCalledTimes(1)
})

it('only authorizes an available Essentials version and can stop attaching it without deleting the page', async () => {
  const expectedRevision = 'c'.repeat(64)
  let approved = false
  let available = false
  const memory = {
    ...api(status()),
    reviewProjectMemory: vi.fn(async () => {
      approved = !approved
      return status()
    }),
    listProjectKnowledgePages: async (): Promise<ProjectKnowledgePages> => ({
      projectId: 'project-1',
      pages: [
        {
          id: 'essentials',
          title: '每个任务都适用的约定',
          stale: false,
          content: available ? '使用提交时的项目配置。' : '',
          ...(available ? { contextReview: { expectedRevision, approved, expiresAt: '2027-01-12T00:00:00Z' } } : {}),
        },
      ],
    }),
  }
  render(<ProjectMemoryPanel projectId="project-1" api={memory} />)
  const section = await screen.findByRole('article', { name: '每个任务都适用的约定' })
  expect(section).not.toHaveTextContent('核对并确认后才会随任务发送')
  expect(within(section).queryByRole('button', { name: '允许附加本版 30 天' })).toBeNull()
  available = true
  fireEvent.click(within(section).getByRole('button', { name: '重新读取' }))
  fireEvent.click(await within(section).findByRole('button', { name: '允许附加本版 30 天' }))
  fireEvent.click(await within(section).findByRole('button', { name: '停止附加本版' }))
  await within(section).findByRole('button', { name: '允许附加本版 30 天' })
  const target = { projectId: 'project-1', memoryId: 'devflow-essentials', expectedRevision }
  expect(memory.reviewProjectMemory.mock.calls).toEqual([
    [{ ...target, action: 'confirm' }],
    [{ ...target, action: 'quarantine' }],
  ])
})
