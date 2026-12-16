import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type {
  LocalProject,
  TestEvidence,
  TestEvidenceStatus,
  WorkflowNode,
  WorkflowRun,
} from '@ai-devflow/shared'
import { LocalProjectSettings } from './LocalProjectSettings'

const project: LocalProject = {
  id: 'local-project-1',
  name: 'fixture-project',
  path: '/tmp/fixture-project',
  packageManager: 'pnpm',
  detectedTestCommand: 'pnpm test',
  testCommand: 'pnpm test',
  createdAt: '2026-08-01T12:00:00.000Z',
  updatedAt: '2026-08-01T12:00:00.000Z',
}

const testNode: WorkflowNode = {
  id: 'node-test',
  stage: 'test',
  title: 'Run tests',
  subtitle: 'Archive local evidence',
  kind: 'test',
  status: 'running',
  ownerId: 'user-1',
  retryCount: 0,
  artifactIds: [],
}

const run: WorkflowRun = {
  id: 'run-1',
  version: 1,
  title: 'Fixture run',
  request: 'Validate the release.',
  projectId: 'team-project-1',
  creatorId: 'user-1',
  status: 'testing',
  currentNodeId: testNode.id,
  branchName: 'devflow/run-1',
  createdAt: '2026-08-01T12:00:00.000Z',
  updatedAt: '2026-08-01T12:00:00.000Z',
  nodes: [testNode],
  edges: [],
}

const defaultProps = {
  evidence: [] as TestEvidence[],
  onHandleInTask: vi.fn(),
  isRunningTests: false,
  commandDraft: 'pnpm test',
  onCommandDraftChange: vi.fn(),
  onSaveCommand: vi.fn(),
  project,
  commandSafety: null,
  isCommandDirty: false,
  isSavingCommand: false,
  gitStatus: null,
  selectedRun: run,
  selectedNode: testNode,
}

function evidenceWithStatus(status: TestEvidenceStatus): TestEvidence {
  return {
    id: `evidence-${status}`,
    runId: run.id,
    nodeId: testNode.id,
    projectId: project.id,
    command: project.testCommand,
    cwd: project.path,
    status,
    exitCode: status === 'passed' ? 0 : status === 'timed_out' ? null : 1,
    durationMs: 900,
    stdout: '',
    stderr: '',
    summary: `Result: ${status}`,
    redacted: true,
    createdAt: '2026-08-01T12:01:00.000Z',
  }
}

describe('LocalProjectSettings test status model', () => {
  it('separates saved command, pending execution, and current workflow state without fake progress', () => {
    const { container } = render(<LocalProjectSettings {...defaultProps} />)

    expect(screen.getByTestId('test-command-status')).toHaveTextContent('已保存')
    expect(screen.getByTestId('test-command-status')).toHaveTextContent('不代表测试已经完成')
    expect(screen.getByTestId('test-execution-status')).toHaveTextContent('待执行')
    expect(screen.getByTestId('test-workflow-status')).toHaveTextContent('正在测试步骤')
    expect(container.querySelector('.test-bars')).not.toBeInTheDocument()
    expect(container.querySelector('[style*="88%"]')).not.toBeInTheDocument()
  })

  it('shows command edits, command persistence, and active test execution as different states', () => {
    const { rerender } = render(<LocalProjectSettings {...defaultProps} isCommandDirty />)

    expect(screen.getByTestId('test-command-status')).toHaveTextContent('有未保存修改')

    rerender(<LocalProjectSettings {...defaultProps} isCommandDirty isSavingCommand />)
    expect(screen.getByTestId('test-command-status')).toHaveTextContent('保存中')

    rerender(<LocalProjectSettings {...defaultProps} isRunningTests />)
    expect(screen.getByTestId('test-execution-status')).toHaveTextContent('执行中')
  })

  it.each([
    ['passed', '已通过'],
    ['failed', '失败'],
    ['timed_out', '已超时'],
  ] as const)('shows the %s evidence result explicitly', (status, label) => {
    render(<LocalProjectSettings {...defaultProps} evidence={[evidenceWithStatus(status)]} />)

    expect(screen.getByTestId('test-execution-status')).toHaveTextContent(label)
    expect(screen.getByTestId('test-execution-status')).toHaveTextContent(`Result: ${status}`)
  })

  it('reports a completed workflow test node separately from its latest result', () => {
    const completedNode = { ...testNode, status: 'success' as const }
    const completedRun = {
      ...run,
      status: 'paused_at_gate' as const,
      currentNodeId: 'node-pr',
      nodes: [completedNode],
    }
    render(
      <LocalProjectSettings
        {...defaultProps}
        evidence={[evidenceWithStatus('passed')]}
        selectedRun={completedRun}
        selectedNode={completedNode}
      />,
    )

    expect(screen.getByTestId('test-execution-status')).toHaveTextContent('已通过')
    expect(screen.getByTestId('test-workflow-status')).toHaveTextContent('测试步骤已完成')
  })
})

describe('LocalProjectSettings empty states and run preconditions (plan D4, X6, Y4)', () => {
  it.each([
    ['no local project', { project: undefined, commandDraft: '' }, '选择本地仓库后再配置或执行测试。', '先选择本地仓库，再配置或执行测试。'],
    ['no saved command', { project: { ...project, testCommand: '' }, commandDraft: '' }, '配置当前项目的测试命令后，才能产生测试证据。', '先保存当前项目的测试命令。'],
  ] as const)('explains %s instead of offering a run', (_label, overrides, emptyCopy, blockedReason) => {
    render(<LocalProjectSettings {...defaultProps} {...overrides} />)

    expect(screen.getByTestId('tests-empty-state')).toHaveTextContent(emptyCopy)
    // The page only hands back to the task (W5); the reason why a run would be refused stays visible.
    const handBack = screen.getByRole('button', { name: '在任务中处理' })
    expect(handBack).toHaveAccessibleDescription(blockedReason)
    expect(screen.queryByRole('button', { name: /执行本地测试|执行测试/ })).not.toBeInTheDocument()
  })

  it('does not treat a saved command as a finished test', () => {
    const onHandleInTask = vi.fn()
    render(<LocalProjectSettings {...defaultProps} onHandleInTask={onHandleInTask} />)

    expect(screen.getByTestId('tests-empty-state')).toHaveTextContent('当前任务尚未运行测试，可以在任务的测试步骤点击「运行检查」。')
    fireEvent.click(screen.getByRole('button', { name: '在任务中处理' }))
    expect(onHandleInTask).toHaveBeenCalledTimes(1)
    expect(screen.queryByTestId('tests-run-blocked-reason')).not.toBeInTheDocument()
  })

  it('names the actual step when the task has not reached testing', () => {
    const designNode: WorkflowNode = { ...testNode, id: 'node-design', stage: 'design', kind: 'agent', title: '方案设计', status: 'running' }
    const pendingTest = { ...testNode, status: 'pending' as const }
    const earlyRun = { ...run, currentNodeId: designNode.id, nodes: [designNode, pendingTest] }
    render(<LocalProjectSettings {...defaultProps} selectedRun={earlyRun} selectedNode={pendingTest} />)

    expect(screen.getByTestId('tests-run-blocked-reason')).toHaveTextContent('任务进入测试步骤后才能执行；当前实际步骤：方案设计。')
    expect(screen.getByTestId('tests-empty-state')).toHaveTextContent('命令已保存不代表测试已完成。')
  })

  it('shows when a passed result ran and that its applicability cannot be verified', () => {
    render(<LocalProjectSettings {...defaultProps} evidence={[evidenceWithStatus('passed')]} />)

    const status = screen.getByTestId('test-execution-status')
    expect(status).toHaveTextContent('执行于')
    expect(status).toHaveTextContent('证据没有记录所测代码的提交，适用性无法核实')
    expect(status).not.toHaveTextContent(/仍然有效|已过期/)
  })
  it('marks a passed result stale or current from the recorded tree (hardening H3)', () => {
    const evidence = evidenceWithStatus('passed')
    const view = render(<LocalProjectSettings {...defaultProps} evidence={[evidence]} evidenceFreshness={{ [evidence.id]: 'stale' }} />)
    const status = screen.getByTestId('test-execution-status')
    expect(status).toHaveTextContent('已过期')
    expect(status).toHaveTextContent('所测代码之后有改动，结果已过期，请重新运行检查。')
    view.rerender(<LocalProjectSettings {...defaultProps} evidence={[evidence]} evidenceFreshness={{ [evidence.id]: 'current' }} />)
    expect(screen.getByTestId('test-execution-status')).toHaveTextContent('已通过')
    expect(screen.getByTestId('test-execution-status')).toHaveTextContent('结果对应当前代码。')
    expect(screen.getByTestId('test-execution-status')).not.toHaveTextContent('已过期')
  })
})

describe('saved test environment', () => {
  it('points to the in-app case editor without a shell command when the repository has no plan', async () => {
    const inspect = vi.fn().mockResolvedValue({ execution: { mode: 'trusted_local' }, plan: { status: 'absent' } })
    render(<LocalProjectSettings {...defaultProps} inspectTestEnvironment={inspect} />)
    const note = await screen.findByText(/当前提交未配置验收计划/)
    expect(note).toHaveTextContent('材料与版本')
    expect(note).toHaveTextContent('验收标准与用例')
    expect(note).not.toHaveTextContent(/pnpm|delivery:tests|\.devflow\//)
  })

  it('explains how to activate the committed plan without treating the preview as test evidence', async () => {
    const inspect = vi.fn().mockResolvedValue({
      execution: { mode:'trusted_local' },
      plan: { status:'committed', baseCommitSha: 'a'.repeat(40), planDigest:'b'.repeat(64), changes:2, regressions:1, criteria:2 },
    })
    render(<LocalProjectSettings {...defaultProps} inspectTestEnvironment={inspect} />)
    expect(await screen.findByText(/2 条变更 · 1 条回归/)).toBeVisible()
    expect(screen.getByText(/独立验收需要离线容器/)).toBeVisible()
    expect(screen.getByText(/testExecution/)).not.toBeVisible()
    fireEvent.click(screen.getByText('查看容器配置要求'))
    expect(screen.getByText(/testExecution/)).toBeVisible()
    expect(inspect).toHaveBeenCalledWith({ projectId: project.id })
    inspect.mockResolvedValue({ execution: { mode:'container', imageDigest:'d'.repeat(64), available: false }, plan:{ status:'changed' } })
    fireEvent.click(screen.getByRole('button', { name:'刷新测试环境' }))
    expect(await screen.findByText(/镜像不可用/)).toBeVisible()
    expect(screen.getByText(/验收计划或输入文件已变动/)).toBeVisible()
    expect(screen.queryByText(/2 条变更/)).toBeNull()
  })
  it('does not carry an old project result or IPC errors into a newly selected repository', async () => {
    let resolve!: (result: unknown) => void
    const inspect = vi.fn().mockImplementationOnce(() => new Promise(done => { resolve = done }))
      .mockRejectedValueOnce(new Error('private path'))
    const renderProject = (id: string) => <LocalProjectSettings {...defaultProps} project={{ ...project, id }} inspectTestEnvironment={inspect} />
    const view = render(renderProject('p1'))
    view.rerender(renderProject('p2'))
    expect(await screen.findByText(/暂时无法读取测试环境/)).toBeVisible()
    resolve({ execution:{ mode:'trusted_local' }, plan:{ status:'absent' } })
    await Promise.resolve()
    expect(screen.queryByText(/private path|当前提交未配置验收计划/)).toBeNull()
  })
})
