import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { composeRepairRequest, type RepairPlan, type WorkflowRun } from '@ai-devflow/shared'
import { RepairDialog, RepairLinks } from './WorkflowRepair'
import type { RepairResult, WorkflowRepair } from '../../electron/workflow-repair'

const target = { runId: 'parent', nodeId: 'accept', version: 4 }
const plan: RepairPlan = {
  stage: 'accept', route: 'team', projectId: 'team', runId: target.runId, title: '导出', version: 4, revision: 'a'.repeat(12),
  items: [{ type: 'criterion', label: 'AC-1', text: '支持空列表' }, { type: 'issue', label: '审查意见 1', text: '列名缺失' }],
}
const reason = '补齐缺失的列名'
const preview = { type: 'preview' as const, plan, stamp: 'a'.repeat(64) }
const check = async () => {
  const field = await screen.findByLabelText('返修原因')
  fireEvent.change(field, { target: { value: reason } })
  fireEvent.click(screen.getByRole('button', { name: '核对返修单' }))
}

it('checks issue selection and the exact brief before exporting without creating or submitting anything', async () => {
  const call = vi.fn<WorkflowRepair>(async input => {
    if (input.type === 'preview') return preview
    return { type: 'handoff', projectId: 'team', brief: composeRepairRequest(plan, input.selection) }
  })
  const created = vi.fn()
  render(<RepairDialog target={target} call={call} onCreated={created} onCancel={vi.fn()} />)
  await check()
  expect(call).toHaveBeenCalledTimes(1)
  expect(screen.queryByText(/支持空列表/)).toBeNull()
  expect(screen.getByText(/列名缺失/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '返回编辑' }))
  expect(screen.getByLabelText('返修原因')).toHaveValue(reason)
  fireEvent.click(screen.getByRole('checkbox', { name: /AC-1/ }))
  fireEvent.click(screen.getByRole('button', { name: '核对返修单' }))
  fireEvent.click(screen.getByRole('button', { name: '生成团队返修单' }))
  expect(await screen.findByRole('link', { name: '下载返修单' })).toHaveAttribute('download', 'devflow-repair.txt')
  expect(call).toHaveBeenLastCalledWith({ type: 'confirm', target, stamp: preview.stamp, selection: { reason, items: [0, 1] } })
  expect(created).not.toHaveBeenCalled()
})

it('keeps a stale local draft available and never turns a failed confirmation into success', async () => {
  const call = vi.fn<WorkflowRepair>(async input => {
    if (input.type === 'preview') return { ...preview, plan: { ...plan, route: 'local' } }
    throw Error('来源任务、审批或测试记录已变化，请返回当前步骤重新核对。')
  })
  const created = vi.fn()
  render(<RepairDialog target={target} call={call} onCreated={created} onCancel={vi.fn()} />)
  await check()
  fireEvent.click(screen.getByRole('button', { name: '创建本地返修任务' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('已变化')
  expect(screen.getByText(new RegExp(reason))).toBeVisible()
  expect(created).not.toHaveBeenCalled()
})

it('blocks duplicate submissions while the host creates a linked local task', async () => {
  let complete!: (result: RepairResult) => void
  const call = vi.fn<WorkflowRepair>(async input => {
    if (input.type === 'preview') return { ...preview, plan: { ...plan, route: 'local' } }
    return new Promise(resolve => { complete = resolve })
  })
  const created = vi.fn()
  render(<RepairDialog target={target} call={call} onCreated={created} onCancel={vi.fn()} />)
  await check()
  const submit = screen.getByRole('button', { name: '创建本地返修任务' })
  fireEvent.click(submit)
  fireEvent.click(submit)
  expect(call).toHaveBeenCalledTimes(2)
  const run = { id: 'linked' } as WorkflowRun
  complete({ type: 'created', run })
  await waitFor(() => expect(created).toHaveBeenCalledWith(run))
})

it('links both directions inside one project and labels changed source versions', () => {
  const original = { id: plan.runId, projectId: 'local', title: plan.title, version: 5, request: 'source' } as WorkflowRun
  const child = { ...original, id: 'child', title: '返修 · 导出', request: composeRepairRequest(plan, { reason, items: [0] }).request }
  const open = vi.fn()
  const props = { runs: [original, child], teamId: 'team', onOpen: open }
  const { rerender } = render(<RepairLinks {...props} run={child} />)
  fireEvent.click(screen.getByRole('button', { name: /返修自/ }))
  expect(open).toHaveBeenCalledWith(original.id)
  expect(screen.getByText(/原任务已更新/)).toBeInTheDocument()
  rerender(<RepairLinks {...props} run={original} />)
  fireEvent.click(screen.getByRole('button', { name: /关联返修/ }))
  expect(open).toHaveBeenCalledWith(child.id)
  rerender(<RepairLinks {...props} run={original} teamId="other" />)
  expect(screen.queryByRole('button')).toBeNull()
})

it.each(['commit', 'approvalDigest', 'criterion'] as const)('rejects carried checks after a change to %s', async change => {
  const draft = { commit: 'a'.repeat(40), revisionDigest: 'b'.repeat(64), reason,
    items: [{ id: 'AC-1', text: '支持空列表', digest: 'd'.repeat(64) }] }
  const call = vi.fn<WorkflowRepair>(async () => ({
    ...preview, plan: { ...plan, commit: change === 'commit' ? 'c'.repeat(40) : draft.commit,
      approvalDigest: change === 'approvalDigest' ? 'd'.repeat(64) : draft.revisionDigest,
      items: change === 'criterion' ? [{ type: 'criterion', label: 'AC-1', text: '其他内容' }] : plan.items },
  }))
  render(<RepairDialog target={target} call={call} draft={draft} onCreated={vi.fn()} onCancel={vi.fn()} />)
  expect(await screen.findByRole('alert')).toHaveTextContent(/返回/)
  expect(screen.queryByLabelText('返修原因')).toBeNull()
  expect(call).toHaveBeenCalledTimes(1)
})
