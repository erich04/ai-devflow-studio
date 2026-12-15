import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, it, expect, vi } from 'vitest'
import { RunCollaboration } from './RunCollaboration'

const props = {
  actorId: 'amy',
  projectId: 'store',
  runId: 'run-1',
  runVersion: 1,
  members: [
    { id: 'amy', name: 'Amy' },
    { id: 'bob', name: 'Bob' },
  ],
}
function fixture() {
  let view = {
    ...props,
    orgId: 'team',
    version: 0,
    canWrite: true,
    canTakeover: false,
    ownerId: null as string | null,
    entries: [] as unknown[],
  }
  const events = new EventTarget()
  const close = vi.fn()
  vi.stubGlobal(
    'EventSource',
    class {
      constructor() {
        return Object.assign(events, { close })
      }
    },
  )
  const send = vi.fn(async (_url: string, _input: RequestInit) => new Response('{}', { status: 409 }))
  const service = vi.fn(async (url: string, input: RequestInit) =>
    input.method === 'POST' ? send(url, input) : Response.json(view),
  )
  vi.stubGlobal('fetch', service)
  return { view, events, close, send, service }
}
afterEach(() => {
  vi.unstubAllGlobals()
})
it('refreshes on a scoped notification and keeps the draft across a lost race', async () => {
  const { view, events, close, send } = fixture()
  const ui = render(<RunCollaboration {...props} />)
  fireEvent.click(await screen.findByRole('button', { name: '我来跟进' }))
  await waitFor(() => expect(send).toHaveBeenCalledOnce())
  expect(JSON.parse(String(send.mock.calls[0]![1].body))).toMatchObject({
    operation: 'claim',
    expectedVersion: 0,
    runVersion: 1,
  })
  expect(JSON.parse(String(send.mock.calls[0]![1].body))).not.toHaveProperty('actorId')
  expect(await screen.findByText(/其他成员已更新/)).toBeTruthy()
  const note = screen.getByLabelText('协作记录')
  fireEvent.change(note, { target: { value: 'Checking the baseline' } })
  view.ownerId = 'bob'
  view.version = 1
  act(() => {
    events.dispatchEvent(
      new MessageEvent('collaboration.updated', { data: JSON.stringify({ runId: 'run-1', version: 1 }) }),
    )
  })
  expect(await screen.findByText('Bob 正在跟进')).toBeTruthy()
  expect(note).toHaveValue('Checking the baseline')
  expect(screen.queryByRole('button', { name: '交接' })).toBeNull()
  ui.unmount()
  expect(close).toHaveBeenCalled()
})
it('requires active authority, rejects another session and disables actions on a stale run', async () => {
  const { view, events } = fixture()
  view.runVersion = 2
  render(<RunCollaboration {...props} />)
  expect(await screen.findByText(/任务版本已更新/)).toBeTruthy()
  expect(screen.queryByRole('button', { name: '我来跟进' })).toBeNull()
  view.actorId = 'other'
  act(() => {
    events.dispatchEvent(
      new MessageEvent('collaboration.updated', { data: JSON.stringify({ runId: 'run-1', version: 4 }) }),
    )
  })
  expect(await screen.findByText(/无法读取协作记录/)).toBeTruthy()
})
it('reuses an uncertain command id on explicit retry and clears input after success', async () => {
  const { send } = fixture()
  send.mockRejectedValueOnce(new Error('disconnected')).mockResolvedValueOnce(Response.json({}))
  render(<RunCollaboration {...props} />)
  const note = await screen.findByLabelText('协作记录')
  fireEvent.change(note, { target: { value: 'Use controlled time' } })
  fireEvent.click(screen.getByRole('button', { name: '添加记录' }))
  fireEvent.click(await screen.findByRole('button', { name: '重试原请求' }))
  await waitFor(() => expect(note).toHaveValue(''))
  expect(send.mock.calls[1]![1].body).toBe(send.mock.calls[0]![1].body)
})

it('only offers active project members and clears the selected recipient after a concurrent revocation', async () => {
  const { view, events } = fixture()
  view.ownerId = 'amy'
  // A new name and a member who joined after the page opened must be
  // visible without refreshing the original directory in the parent.
  Object.assign(view, { recipients: [{ id: 'bob', name: 'Robert' }] })
  render(<RunCollaboration {...props} />)
  const target = await screen.findByLabelText('交接给')
  expect(screen.getByRole('option', { name: 'Robert' })).toHaveValue('bob')
  expect(screen.queryByRole('option', { name: 'Mia' })).toBeNull()
  fireEvent.change(target, { target: { value: 'bob' } })
  fireEvent.change(screen.getByLabelText('协作记录'), { target: { value: 'Please inspect' } })
  expect(screen.getByRole('button', { name: '交接' })).toBeEnabled()
  Object.assign(view, { recipients: [{ id: 'mia', name: 'Mia' }] })
  act(() => {
    events.dispatchEvent(
      new MessageEvent('collaboration.updated', { data: JSON.stringify({ runId: 'run-1', version: 1 }) }),
    )
  })
  expect(await screen.findByRole('option', { name: 'Mia' })).toHaveValue('mia')
  expect(screen.queryByRole('option', { name: 'Robert' })).toBeNull()
  expect(target).toHaveValue('')
  expect(screen.getByRole('button', { name: '交接' })).toBeDisabled()
})
