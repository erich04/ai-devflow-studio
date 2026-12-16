import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { composeRepairRequest, type WorkRequest } from '@ai-devflow/shared'
import { WorkRequestPanel } from './WorkRequestPanel'

function request(projectId = 'p-one'): WorkRequest {
  return {
    id: `wr-${projectId}`,
    organizationId: 'org-demo',
    projectId,
    title: `Request for ${projectId}`,
    request: 'Keep the change reversible.',
    version: 1,
    status: 'open',
    createdByUserId: 'u-lead',
    claim: null,
    expiresAt: null,
    createdAt: '2026-08-01T00:00:00.000Z',
    updatedAt: '2026-08-01T00:00:00.000Z',
  }
}

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('WorkRequestPanel', () => {
  it('shows only the selected project and retries a failed create with the same key', async () => {
    const created = {
      ...request('p-one'),
      id: 'wr-created',
      title: 'Prepare rollout',
    }
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        workRequest: created,
        replayed: false,
        outcomeCode: 'created',
      }), { status: 201 }))
    vi.stubGlobal('fetch', fetcher)
    render(
      <WorkRequestPanel
        projectId="p-one"
        initialWorkRequests={[request('p-one')]}
        createIdempotencyKey={() => 'create:stable-key'}
      />,
    )

    expect(screen.getByText('Request for p-one')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('团队请求标题'), {
      target: { value: 'Prepare rollout' },
    })
    fireEvent.change(screen.getByLabelText('团队请求需求说明'), {
      target: { value: 'Keep the rollout reversible.' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建团队请求' }))
    await waitFor(() => expect(screen.getByText('团队请求创建失败，请重试。')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '创建团队请求' }))
    await waitFor(() => expect(screen.getByText('Prepare rollout')).toBeInTheDocument())
    expect(screen.getByRole('status')).toHaveTextContent('团队请求已创建。已配对的桌面端现在可以领取。')
    expect(screen.getByRole('region', { name: '团队请求' })).toBeInTheDocument()
    expect(screen.getAllByText('待领取')).toHaveLength(2)

    expect(fetcher).toHaveBeenCalledTimes(2)
    for (const call of fetcher.mock.calls) {
      expect(JSON.parse(String(call[1]?.body))).toMatchObject({
        projectId: 'p-one',
        idempotencyKey: 'create:stable-key',
      })
    }
  })

  it('clears old project state and ignores a late create response', async () => {
    let resolveResponse!: (response: Response) => void
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((resolve) => {
      resolveResponse = resolve
    })))
    const { rerender } = render(
      <WorkRequestPanel
        projectId="p-one"
        initialWorkRequests={[request('p-one')]}
        createIdempotencyKey={() => 'create:key'}
      />,
    )
    fireEvent.change(screen.getByLabelText('团队请求标题'), {
      target: { value: 'Late request' },
    })
    fireEvent.change(screen.getByLabelText('团队请求需求说明'), {
      target: { value: 'Must not cross projects.' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建团队请求' }))

    rerender(
      <WorkRequestPanel
        projectId="p-two"
        initialWorkRequests={[request('p-two')]}
        createIdempotencyKey={() => 'create:key-two'}
      />,
    )
    expect(screen.queryByText('Request for p-one')).not.toBeInTheDocument()
    expect(screen.getByText('Request for p-two')).toBeInTheDocument()

    await act(async () => {
      resolveResponse(new Response(JSON.stringify({
        workRequest: { ...request('p-one'), title: 'Late request' },
        replayed: false,
        outcomeCode: 'created',
      }), { status: 201 }))
    })
    expect(screen.queryByText('Late request')).not.toBeInTheDocument()
  })

  it('does not display an over-broad Work Request response', async () => {
    vi.stubGlobal('fetch', vi.fn(async () =>
      new Response(JSON.stringify({
        workRequest: {
          ...request('p-one'),
          claimedByTokenId: 'must-not-reach-renderer',
        },
        replayed: false,
        outcomeCode: 'created',
      }), { status: 201 }),
    ))
    render(
      <WorkRequestPanel
        projectId="p-one"
        initialWorkRequests={[]}
        createIdempotencyKey={() => 'create:key'}
      />,
    )
    fireEvent.change(screen.getByLabelText('团队请求标题'), {
      target: { value: 'Unsafe response check' },
    })
    fireEvent.change(screen.getByLabelText('团队请求需求说明'), {
      target: { value: 'Reject internal metadata.' },
    })
    fireEvent.click(screen.getByRole('button', { name: '创建团队请求' }))

    await waitFor(() => expect(screen.getByText('团队请求服务返回了无法核对的结果，请刷新后确认是否已创建。')).toBeInTheDocument())
    expect(screen.queryByText('must-not-reach-renderer')).not.toBeInTheDocument()
  })

  it('shows Chinese feedback instead of a raw transport error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
    render(
      <WorkRequestPanel
        projectId="p-one"
        initialWorkRequests={[]}
        createIdempotencyKey={() => 'create:key'}
      />,
    )
    expect(screen.getByText('当前项目还没有团队请求。')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('团队请求标题'), { target: { value: 'Offline check' } })
    fireEvent.change(screen.getByLabelText('团队请求需求说明'), { target: { value: 'Network is down.' } })
    fireEvent.click(screen.getByRole('button', { name: '创建团队请求' }))

    await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('团队请求创建失败，请重试。'))
    expect(screen.queryByText('Failed to fetch')).not.toBeInTheDocument()
  })
})

it('previews an imported repair for the matching source only and still requires explicit Web submission', async () => {
  const source = { id: 'run-colors', projectId: 'p-one', version: 7, title: 'Colors', stage: 'accept' as const, status: 'paused_at_gate' }
  const brief = composeRepairRequest({
    projectId: source.projectId, runId: source.id, version: source.version, stage: source.stage, title: source.title,
    revision: 'abcdef012345', route: 'team', items: [],
  }, { reason: 'Restore the label.', items: [] })
  const fetcher = vi.fn(async () => new Response('', { status: 409 }))
  vi.stubGlobal('fetch', fetcher)
  const { rerender } = render(<WorkRequestPanel projectId="p-one" sources={[source]} initialWorkRequests={[]} />)
  const upload = screen.getByLabelText('导入返修单')
  const load = (text: string) => fireEvent.change(upload, { target: { files: [{ size: text.length, text: async () => text }] } })
  load(brief.text.replace('团队 p-one', '团队 p-two'))
  expect(await screen.findByText(/与当前团队项目不匹配/)).toBeVisible()
  expect(screen.getByLabelText('团队请求需求说明')).toHaveValue('')
  load(brief.text)
  await waitFor(() => expect(screen.getByLabelText('团队请求标题')).toHaveValue(brief.title))
  expect(screen.getByLabelText('团队请求需求说明')).toHaveValue(brief.request)
  expect(fetcher).not.toHaveBeenCalled()
  expect(screen.getByRole('link', { name: '查看原任务' })).toHaveAttribute('href', '/?projectId=p-one&runId=run-colors')
  fireEvent.click(screen.getByRole('button', { name: '创建团队请求' }))
  await screen.findByText(/团队请求创建失败/)
  expect(fetcher).toHaveBeenCalledTimes(1)
  rerender(<WorkRequestPanel projectId="p-one" sources={[{ ...source, version: 8 }]} initialWorkRequests={[]} />)
  fireEvent.paste(screen.getByLabelText('团队请求需求说明'), { clipboardData: { getData: () => brief.text } })
  expect(await screen.findByText(/来源任务已更新/)).toBeVisible()
  expect(screen.getByRole('button', { name: '创建团队请求' })).toBeDisabled()
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('never overwrites an in-progress form with a file that finishes loading later', async () => {
  const source = { id: 'task', projectId: 'p-one', version: 1, title: 'Colors', stage: 'test' as const, status: 'failed' }
  const brief = composeRepairRequest({
    projectId: source.projectId, runId: source.id, version: 1, stage: 'test', title: source.title,
    revision: 'abcdef012345', route: 'team', items: [],
  }, { reason: 'Fix.', items: [] })
  render(<WorkRequestPanel projectId="p-one" initialWorkRequests={[]} sources={[source]} />)
  let read!: (text: string) => void
  const pending = new Promise<string>(resolve => { read = resolve })
  const file = { size: 100, text: () => pending }
  fireEvent.change(screen.getByLabelText('导入返修单'), { target: { files: [file] } })
  const title = screen.getByLabelText('团队请求标题')
  fireEvent.change(title, { target: { value: 'Keep the draft' } })
  await act(async () => { read(brief.text) })
  expect(title).toHaveValue('Keep the draft')
  const field = screen.getByLabelText('团队请求需求说明')
  fireEvent.paste(field, { clipboardData: { getData: () => brief.text } })
  expect(screen.getByText(/有未提交的内容/)).toBeVisible()
  expect(field).toHaveValue('')
  fireEvent.change(title, { target: { value: '' } })
  fireEvent.paste(field, { clipboardData: { getData: () => brief.text } })
  expect(field).toHaveValue(brief.request)
  fireEvent.change(field, { target: { value: brief.request.replace('任务 task', '任务 other') } })
  expect(screen.getByRole('button', { name: '创建团队请求' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: '清空返修单' }))
  expect(field).toHaveValue('')
  expect(title).toHaveValue('')
})
