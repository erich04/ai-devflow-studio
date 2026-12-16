import { StrictMode } from 'react'
import { act, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  GitHubDeliveryIntent,
  GitHubDeliveryOperatorOutcome,
  GitHubDeliveryRevocationCheck,
} from '@ai-devflow/shared'
import { GitHubDeliveryPanel } from './GitHubDeliveryPanel'
import { useDeliveryReview, type DeliveryTeam } from './DeliveryReceipt'

function intent(
  status: GitHubDeliveryIntent['status'],
  overrides: Partial<GitHubDeliveryIntent> = {},
): GitHubDeliveryIntent {
  return {
    stateVersion: 1,
    id: 'github-delivery-intent-1',
    organizationId: 'org-demo',
    teamProjectId: 'team-project-1',
    localProjectId: 'local-project-1',
    runId: 'run-1',
    runVersion: 12,
    nodeId: 'node-pr',
    repositoryBindingId: 'binding-1',
    repositoryBindingVersion: 4,
    installationId: '12345',
    repositoryId: '98765',
    codingRunId: 'coding-run-1',
    codingRunCompletedAt: '2026-08-11T11:30:00.000Z',
    workspaceId: 'workspace-1',
    deliverySeriesKey: `github-delivery:${'e'.repeat(64)}`,
    deliveryAttempt: 1,
    repository: 'erich/ai-devflow-studio',
    baseBranch: 'main',
    headBranch: 'devflow/run-1',
    baseCommitSha: '1'.repeat(40),
    expectedCommitSha: '2'.repeat(40),
    diffArtifactId: 'diff-1',
    diffSourceDigest: 'a'.repeat(64),
    testEvidenceId: 'test-evidence-1',
    testEvidenceCreatedAt: '2026-08-11T11:45:00.000Z',
    testEvidenceDigest: 'b'.repeat(64),
    prPackageArtifactId: 'artifact-pr-delivery-package',
    prPackageUpdatedAt: '2026-08-11T12:00:00.000Z',
    prPackageDigest: 'c'.repeat(64),
    changedPaths: ['apps/desktop/src/App.tsx'],
    intentDigest: 'd'.repeat(64),
    idempotencyKey: 'github-delivery:v1:fixture',
    status,
    createdAt: '2026-08-11T12:01:00.000Z',
    updatedAt: '2026-08-11T12:02:00.000Z',
    redacted: true,
    ...overrides,
  }
}

describe('GitHubDeliveryPanel', () => {
  it('shows the exact handoff at a glance and lets the reader inspect its identifiers on demand', () => {
    const current = intent('approval_required')
    render(<GitHubDeliveryPanel intent={current} hasExactPrPackage />)
    const progress = screen.getByRole('list', { name: '交付进度' })
    expect(within(progress).getByText('Web 审批').closest('li')).toHaveAttribute('aria-current', 'step')
    expect(screen.getByText('22222222')).toBeVisible()
    expect(screen.getByText(/以 Web 显示的截止时间为准/)).toBeVisible()
    expect(screen.queryByRole('button', { name: /批准/ })).not.toBeInTheDocument()
    const digest = screen.getByText(current.diffSourceDigest)
    expect(digest).not.toBeVisible()
    fireEvent.click(screen.getByText('技术详情与原始记录'))
    expect(digest).toBeVisible()
  })

  it('shows only an exact safe local operator outcome after restart', () => {
    const recoveryIntent = intent('recovery_required')
    const outcome: GitHubDeliveryOperatorOutcome = {
      stateVersion: 1,
      intentId: recoveryIntent.id,
      intentUpdatedAt: recoveryIntent.updatedAt,
      outcomeCode: 'operation_cancelled',
      recordedAt: recoveryIntent.updatedAt,
      redacted: true,
    }
    const { rerender } = render(
      <GitHubDeliveryPanel
        intent={recoveryIntent}
        operatorOutcome={outcome}
        hasExactPrPackage
      />,
    )

    expect(screen.getByTestId('github-delivery-panel')).toHaveTextContent(
      'operation_cancelled',
    )
    rerender(
      <GitHubDeliveryPanel
        intent={{
          ...recoveryIntent,
          updatedAt: '2026-08-11T12:03:00.000Z',
        }}
        operatorOutcome={outcome}
        hasExactPrPackage
      />,
    )
    expect(screen.getByTestId('github-delivery-panel')).not.toHaveTextContent(
      'operation_cancelled',
    )
  })

  it('shows the exact delivery evidence while keeping token and local-path material out', () => {
    render(<GitHubDeliveryPanel intent={intent('approval_required')} hasExactPrPackage />)

    const panel = screen.getByTestId('github-delivery-panel')
    expect(panel).toHaveTextContent('approval_required')
    expect(panel).toHaveTextContent('等待 Web Team Console 的 lead/owner 显式批准')
    expect(panel).toHaveTextContent('erich/ai-devflow-studio')
    expect(panel).toHaveTextContent('main')
    expect(panel).toHaveTextContent('devflow/run-1')
    expect(panel).toHaveTextContent('2'.repeat(40))
    expect(panel).toHaveTextContent('runVersion 12')
    expect(panel).toHaveTextContent(`github-delivery:${'e'.repeat(64)}`)
    expect(panel).toHaveTextContent('attempt 1')
    expect(panel).toHaveTextContent('a'.repeat(64))
    expect(panel).toHaveTextContent('b'.repeat(64))
    expect(panel).toHaveTextContent('c'.repeat(64))
    expect(panel).toHaveTextContent('d'.repeat(64))
    expect(panel).not.toHaveTextContent('installation token')
    expect(panel).not.toHaveTextContent('/Users/erich')
    expect(panel).not.toHaveTextContent('/tmp/')
  })

  it('exposes only the safe Draft PR handoff after completion', () => {
    render(<GitHubDeliveryPanel
      hasExactPrPackage
      intent={intent('completed', {
        completion: {
          stateVersion: 1,
          remoteRequestId: 'delivery-request-1',
          publicationId: 'publication-1',
          pullRequestOutcomeId: 'pull-request-outcome-1',
          pullRequestId: '123456',
          pullRequestNumber: 17,
          pullRequestUrl: 'https://github.com/erich/ai-devflow-studio/pull/17',
          providerCreatedAt: '2026-08-11T12:03:00.000Z',
          recordedAt: '2026-08-11T12:03:01.000Z',
          draft: true,
          redacted: true,
        },
      })}
    />)

    expect(screen.getByText('Draft PR 已创建并记录为交付证据；Workflow 会自动推进到 Acceptance。')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: '打开草稿 PR #17' })).toHaveAttribute(
      'href',
      'https://github.com/erich/ai-devflow-studio/pull/17',
    )
    expect(screen.getByTestId('github-delivery-panel')).toHaveTextContent(
      '只读授权阻断证明',
    )
    expect(screen.getByTestId('github-delivery-panel')).toHaveTextContent(
      '不会执行 Git、push 或创建/修改 PR',
    )
    expect(screen.getByTestId('github-delivery-panel')).not.toHaveTextContent('publication-1')
  })

  it('keeps failed status factual without inferring authorization consumption', () => {
    render(<GitHubDeliveryPanel intent={intent('failed')} hasExactPrPackage />)

    const panel = screen.getByTestId('github-delivery-panel')
    expect(panel).toHaveTextContent('交付已安全停止')
    expect(panel).toHaveTextContent('不会自动重试')
    expect(panel).toHaveTextContent('核对远端记录')
    expect(panel).toHaveTextContent('显式 Retry')
    expect(panel).toHaveTextContent('新的 attempt')
    expect(panel).not.toHaveTextContent(/授权.*消耗/)
  })

  it('shows an exact persisted binding-inactive revocation proof', () => {
    const completedIntent = intent('completed')
    const revocationCheck: GitHubDeliveryRevocationCheck = {
      stateVersion: 2,
      intentId: completedIntent.id,
      intentUpdatedAt: completedIntent.updatedAt,
      bindingId: completedIntent.repositoryBindingId,
      bindingVersion: completedIntent.repositoryBindingVersion + 1,
      outcomeCode: 'binding_inactive',
      checkedAt: '2026-08-11T12:10:00.000Z',
      redacted: true,
    }

    render(
      <GitHubDeliveryPanel
        intent={completedIntent}
        revocationCheck={revocationCheck}
        hasExactPrPackage
      />,
    )

    const panel = screen.getByTestId('github-delivery-panel')
    expect(panel).toHaveTextContent('Credential revocation proof')
    expect(panel).toHaveTextContent('binding_inactive')
    expect(panel).toHaveTextContent(revocationCheck.checkedAt)
  })

  it('does not display revocation proof material for a mismatched binding', () => {
    const completedIntent = intent('completed')
    const check: GitHubDeliveryRevocationCheck = {
      stateVersion: 2,
      intentId: completedIntent.id,
      intentUpdatedAt: completedIntent.updatedAt,
      bindingId: 'different-binding',
      bindingVersion: completedIntent.repositoryBindingVersion + 1,
      outcomeCode: 'binding_inactive',
      checkedAt: '2026-08-11T12:10:00.000Z',
      redacted: true,
    }

    render(
      <GitHubDeliveryPanel
        intent={completedIntent}
        revocationCheck={check}
        hasExactPrPackage
      />,
    )

    const panel = screen.getByTestId('github-delivery-panel')
    expect(panel).not.toHaveTextContent('Credential revocation proof')
    expect(panel).not.toHaveTextContent(check.checkedAt)
  })

  it('does not display a same-version revocation check as proof', () => {
    const completedIntent = intent('completed')
    const check: GitHubDeliveryRevocationCheck = {
      stateVersion: 2,
      intentId: completedIntent.id,
      intentUpdatedAt: completedIntent.updatedAt,
      bindingId: completedIntent.repositoryBindingId,
      bindingVersion: completedIntent.repositoryBindingVersion,
      outcomeCode: 'binding_inactive',
      checkedAt: '2026-08-11T12:10:00.000Z',
      redacted: true,
    }

    render(
      <GitHubDeliveryPanel
        intent={completedIntent}
        revocationCheck={check}
        hasExactPrPackage
      />,
    )

    expect(screen.getByTestId('github-delivery-panel')).not.toHaveTextContent(
      'Credential revocation proof',
    )
  })
})

function TeamPanel({ intent, team }: {
  intent: GitHubDeliveryIntent | undefined; team: DeliveryTeam; hasExactPrPackage: true
}) {
  return <GitHubDeliveryPanel intent={intent} hasExactPrPackage web={useDeliveryReview(team, intent)} />
}

describe('Web approval information on the matching desktop delivery', () => {
  const url = 'https://team.example.org/?projectId=team-project-1&runId=run-1#delivery-id'
  const deadline = '2026-12-17T15:00:00.000Z'
  const pending = { state: 'matched', expiresAt: deadline, revision: 3, status: 'approval_required', url } as const
  const scope = { authorityKey: 'actor', localProjectId: 'local-project-1', binding: 'active' as const }
  afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers() })

  it('uses the server expiry and only highlights the last five minutes, with no local approval action', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(Date.parse(deadline) - 300_100)
    const read = vi.fn(async () => pending)
    vi.stubGlobal('aiDevFlowDesktop', { readDeliveryReceipt: read })
    await act(async () => {
      render(<StrictMode><TeamPanel intent={intent('approval_required')} hasExactPrPackage team={scope} /></StrictMode>)
    })
    expect(screen.getByRole('link', { name: '打开 Web 审批' })).toHaveAttribute('href', url)
    expect(screen.getByText(/审批截止/).querySelector('time')).toHaveAttribute('dateTime', deadline)
    expect(screen.queryByText(/即将到期/)).toBeNull()
    await act(() => vi.advanceTimersByTimeAsync(101))
    expect(screen.getByText(/即将到期/)).toBeVisible()
    await act(() => vi.advanceTimersByTimeAsync(300_000))
    expect(screen.getByText(/已超过审批截止时间/)).toBeVisible()
    expect(screen.queryByRole('button', { name: /批准|发布/ })).toBeNull()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('hides stale responses, distinguishes a remote approval from local state and refreshes on demand', async () => {
    let finish!: (value: typeof pending) => void
    const slow = new Promise<typeof pending>(done => { finish = done })
    const read = vi.fn().mockReturnValueOnce(slow).mockResolvedValueOnce({
      ...pending, status: 'approved', approval: { userId: 'lead-a', role: 'lead', at: deadline },
    }).mockRejectedValueOnce(Error('private API details'))
    vi.stubGlobal('aiDevFlowDesktop', { readDeliveryReceipt: read })
    const team = { ...scope, members: [{ id: 'lead-a', role: 'lead' as const, name: '小李', avatarInitials: '李', focus: '' }] }
    const { rerender } = render(<TeamPanel intent={intent('approval_required')} hasExactPrPackage team={team} />)
    rerender(<TeamPanel intent={intent('approval_required', { intentDigest: 'changed' })} hasExactPrPackage team={team} />)
    expect(await screen.findByText(/小李.*Lead/)).toBeVisible()
    await act(async () => { finish(pending) })
    expect(screen.queryByText(/审批截止/)).toBeNull()
    expect(screen.getByText(/Web 已批准/)).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '刷新审批记录' }))
    expect(screen.queryByText(/小李/)).toBeNull()
    expect(await screen.findByText(/暂时无法核实这次申请/)).toBeVisible()
    expect(screen.queryByText(/private API details/)).toBeNull()
    rerender(<GitHubDeliveryPanel intent={intent('approval_required')} hasExactPrPackage />)
    expect(screen.queryByRole('button', { name: '刷新审批记录' })).toBeNull()
  })

  it('links an unbound project to Web settings without rendering a fake approval', async () => {
    const settings = 'https://team.example.org/?projectId=team-project-1&view=settings&section=github#github-repository'
    const read = vi.fn().mockResolvedValue({ state: 'settings', url: settings })
    vi.stubGlobal('aiDevFlowDesktop', { readDeliveryReceipt: read })
    render(<TeamPanel intent={undefined} hasExactPrPackage team={{ ...scope, binding: 'inactive' }} />)
    expect(await screen.findByRole('link', { name: '打开 Web 仓库设置' })).toHaveAttribute('href', settings)
    expect(read).toHaveBeenCalledWith({ localProjectId: scope.localProjectId })
    expect(screen.queryByText(/审批截止/)).toBeNull()
  })
})
