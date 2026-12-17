import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import type { CodingHarnessSnapshot, CodingHarnessCommand } from '@ai-devflow/shared'
import { NativeCodingHarnessPanel } from './NativeCodingHarnessPanel'

it('surfaces a child permission on the parent and sends a task grant to that exact child', async () => {
  const parent: CodingHarnessSnapshot = { protocolVersion: 2, codingRunId: 'parent', sessionId: 'parent-session', status: 'waiting_task', version: 4, objectiveVersion: 1, steps: 1, activeMilliseconds: 0, messages: [], evidence: [], children: [{ id: 'child', title: 'Check source', status: 'waiting_permission' }], cost: { inputTokens: 0, outputTokens: 0, costUsd: 0, unknownAttempts: 0, pendingSettlements: 0 } }
  const child: CodingHarnessSnapshot = { ...parent, codingRunId: 'child', sessionId: 'child-session', version: 7, status: 'waiting_permission', children: [], parent: { codingRunId: 'parent', mode: 'isolated_coding' }, permission: { id: 'child-permission', title: 'Child needs permission', details: 'Run the extra test' } }
  const api = vi.fn(async (command: CodingHarnessCommand) => command.codingRunId === 'child' ? child : parent)
  render(<NativeCodingHarnessPanel codingRunId="parent" api={{ codingHarness: api }} />)
  expect(await screen.findByText('子任务需要授权，请在下方核对并处理。')).toBeTruthy()
  const button = await screen.findByRole('button', { name: '本子任务内允许' })
  expect(button.closest('details')?.open).toBe(true)
  fireEvent.click(button)
  await waitFor(() => expect(api).toHaveBeenCalledWith(expect.objectContaining({ type: 'permission', codingRunId: 'child', expectedVersion: 7, permissionId: 'child-permission', decision: 'approved', scope: 'task' })))
})

it('binds restricted package access to one run and never silently grants the next task full access', async () => {
  const snapshot: CodingHarnessSnapshot = {
    protocolVersion: 2, codingRunId: 'first', sessionId: 'session', status: 'waiting_permission', version: 1, objectiveVersion: 1,
    steps: 0, activeMilliseconds: 0, messages: [], evidence: [], children: [],
    cost: { inputTokens: 0, outputTokens: 0, costUsd: 0, unknownAttempts: 0, pendingSettlements: 0 },
    execution: { testCommand: 'node --test', baseline: 'base', profiles: [
      { kind: 'os_sandbox', available: true, reason: '默认断网', npmRegistry: true },
    ] },
  }
  const command = vi.fn(async (input: CodingHarnessCommand) => ({ ...snapshot, codingRunId: input.codingRunId }))
  const api = { codingHarness: command }
  const page = render(<NativeCodingHarnessPanel codingRunId="first" api={api} />)
  const registry = await screen.findByRole('radio', { name: '仅访问 npm' })
  expect(screen.getByRole('radio', { name: '断网' })).toBeChecked()
  fireEvent.click(registry)
  expect(screen.getByText(/包名会发送到 registry.npmjs.org/)).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '授权并开始' }))
  await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({ type: 'authorize', network: 'npm_registry' })))
  fireEvent.click(screen.getByRole('radio', { name: '完整网络' }))
  expect(registry).not.toBeChecked()
  page.rerender(<NativeCodingHarnessPanel codingRunId="second" api={api} />)
  expect(await screen.findByRole('radio', { name: '完整网络' })).not.toBeChecked()
})

it.each([
  [{ mode: 'fast', strategy: 'fast' }, null],
  [{ mode: 'agent', strategy: 'agent' }, '最多并行委派 3 个子任务'],
  [{ mode: 'auto', strategy: 'fast' }, '升级到 Agent 后可并行委派最多 3 个子任务'],
] as const)('shows the delegation scope for the selected Native policy %j', async (policy, notice) => {
  const snapshot: CodingHarnessSnapshot = {
    protocolVersion: 2, codingRunId: 'coding', sessionId: 'session', status: 'waiting_permission', version: 1, objectiveVersion: 1,
    steps: 0, activeMilliseconds: 0, messages: [], evidence: [], children: [], policy,
    cost: { inputTokens: 0, outputTokens: 0, costUsd: 0, unknownAttempts: 0, pendingSettlements: 0 },
    execution: { testCommand: 'node --test', baseline: 'base', profiles: [
      { kind: 'os_sandbox', available: true, reason: '默认断网' },
    ] },
  }
  render(<NativeCodingHarnessPanel codingRunId="coding" api={{ codingHarness: async () => snapshot }} />)
  const grant = await screen.findByRole('region', { name: '开工授权' })
  if (notice) expect(grant).toHaveTextContent(notice)
  else expect(grant).not.toHaveTextContent('委派')
})

it('requires a new network choice after switching isolation and after the authorization target changes', async () => {
  const snapshot: CodingHarnessSnapshot = {
    protocolVersion: 2, codingRunId: 'coding', sessionId: 'session', status: 'waiting_permission', version: 1, objectiveVersion: 1,
    steps: 0, activeMilliseconds: 0, messages: [], evidence: [], children: [],
    cost: { inputTokens: 0, outputTokens: 0, costUsd: 0, unknownAttempts: 0, pendingSettlements: 0 },
    execution: { testCommand: 'node --test', baseline: 'base', profiles: [
      { kind: 'os_sandbox', available: true, reason: '默认断网', npmRegistry: true },
      { kind: 'container', available: true, reason: '断网容器' },
    ] },
  }
  let next = snapshot
  let refresh!: (id: string) => void
  const command = vi.fn(async (_input: CodingHarnessCommand) => next)
  const api = { codingHarness: command, onCodingHarnessUpdated: (cb: (id: string) => void) => {
    refresh = cb
    return () => {}
  } }
  render(<NativeCodingHarnessPanel codingRunId="coding" api={api} />)
  const select = await screen.findByLabelText('命令执行方式')
  const network = () => screen.getByRole('radio', { name: '完整网络' })
  fireEvent.click(network())
  fireEvent.change(select, { target: { value: 'container' } })
  fireEvent.change(select, { target: { value: 'os_sandbox' } })
  expect(network()).not.toBeChecked()
  fireEvent.click(network())
  fireEvent.change(screen.getByLabelText('额外操作权限'), { target: { value: 'unattended' } })
  next = { ...snapshot, version: 2, objectiveVersion: 2,
    execution: { ...snapshot.execution!, testCommand: 'node other.mjs' } }
  await act(async () => { refresh('coding') })
  expect(await screen.findByText('node other.mjs')).toBeVisible()
  expect(network()).not.toBeChecked()
  expect(screen.getByLabelText('额外操作权限')).toHaveValue('ask')
  fireEvent.click(screen.getByRole('button', { name: '授权并开始' }))
  await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({
    type: 'authorize', network: 'none', permissionMode: 'ask', expectedVersion: 2,
  })))
})

it('selects the system sandbox by default without implicitly enabling networking', async () => {
  const snapshot: CodingHarnessSnapshot = { protocolVersion: 2, codingRunId: 'coding', sessionId: 'session', status: 'waiting_permission', version: 1, objectiveVersion: 1,
    steps: 0, activeMilliseconds: 0, messages: [], evidence: [], children: [], cost: { inputTokens: 0, outputTokens: 0, costUsd: 0, unknownAttempts: 0, pendingSettlements: 0 },
    independentVerification: {status:'preparing', criteriaCount:1, repairRounds:0, offlineNodeChecks:true},
    execution: { testCommand: 'node test.js', baseline: 'base', profiles: [{kind:'container',available:true,reason:'离线镜像'}, { kind: 'os_sandbox', available: true, reason: '默认断网' }, { kind: 'trusted_local', available: true, reason: '没有隔离' }] } }
  const command = vi.fn(async () => snapshot)
  render(<NativeCodingHarnessPanel codingRunId="coding" api={{ codingHarness: command }} />)
  expect(await screen.findByLabelText('命令执行方式')).toHaveValue('os_sandbox')
  expect(screen.getByRole('radio', { name: '完整网络' })).not.toBeChecked()
  expect(screen.getByLabelText('额外操作权限')).toHaveValue('ask')
  expect(screen.queryByText(/在断网容器内预检/)).toBeNull()
  fireEvent.change(screen.getByLabelText('命令执行方式'), {target:{value:'container'}})
  expect(screen.getByText(/在断网容器内预检/)).toBeVisible()
  fireEvent.change(screen.getByLabelText('命令执行方式'), {target:{value:'os_sandbox'}})
  fireEvent.change(screen.getByLabelText('额外操作权限'), { target: { value: 'unattended' } })
  fireEvent.click(screen.getByRole('button', { name: '授权并开始' }))
  await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({ type: 'authorize', profile: 'os_sandbox', network: 'none', permissionMode: 'unattended' })))
})

it.each(['none', 'bridge'] as const)('explains the base acceptance contract and never falls back from an offline container (%s)', async network => {
  const snapshot: CodingHarnessSnapshot = {
    protocolVersion: 2, codingRunId: 'coding', sessionId: 'session', status: 'waiting_permission', version: 1, objectiveVersion: 1,
    steps: 0, activeMilliseconds: 0, messages: [], evidence: [], children: [],
    cost: { inputTokens: 0, outputTokens: 0, costUsd: 0, unknownAttempts: 0, pendingSettlements: 0 },
    execution: { model: 'fixture-model', testCommand: 'npm test', baseline: 'base', requiredChecks: 'offline_container',
      profiles: [{kind:'container', available:true, reason:'固定镜像', network},
        {kind:'os_sandbox', available:true, reason:'断网'}, {kind:'trusted_local', available:true, reason:'本机'}] },
  }
  const command = vi.fn(async () => snapshot)
  render(<NativeCodingHarnessPanel codingRunId="coding" api={{codingHarness:command}} />)
  const button = await screen.findByRole('button', { name:'授权并开始' })
  expect(screen.getByText(/模型 · fixture-model/)).toBeVisible()
  expect(screen.getByText(/基线要求在断网容器/)).toBeVisible()
  expect(screen.getByLabelText('命令执行方式')).toHaveValue('container')
  expect(screen.queryByLabelText(/事先选择人工验收/)).toBeNull()
  if (network === 'bridge') {
    expect(button).toBeDisabled()
    fireEvent.click(button)
    expect(command).toHaveBeenCalledTimes(1)
  } else {
    fireEvent.click(button)
    await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({ type:'authorize', profile:'container' })))
  }
})

it('shows an unavailable executor reason with readable history and no actionable approval controls', async () => {
  const snapshot: CodingHarnessSnapshot = { protocolVersion: 2, codingRunId: 'coding', sessionId: 'session', status: 'waiting_permission', version: 1, objectiveVersion: 1,
    steps: 0, activeMilliseconds: 0, messages: [{ id: 'm', role: 'user', text: 'Keep my task', truncated: false }], evidence: [], children: [],
    controlUnavailableReason: '请切回 DevFlow Native 继续恢复。', cost: { inputTokens: 0, outputTokens: 0, costUsd: 0, unknownAttempts: 0, pendingSettlements: 0 } }
  render(<NativeCodingHarnessPanel codingRunId="coding" api={{ codingHarness: async () => snapshot }} />)
  await screen.findByText('请切回 DevFlow Native 继续恢复。')
  expect(screen.getByText('Keep my task')).toBeTruthy()
  expect(screen.queryByRole('button', { name: '授权并开始' })).toBeNull()
  expect(screen.queryByRole('button', { name: '取消任务' })).toBeNull()
})

it('shows a user question separately from permissions and sends an answer for that exact objective', async () => {
  const snapshot: CodingHarnessSnapshot = { protocolVersion: 2, codingRunId: 'coding', sessionId: 'session', status: 'waiting_input', version: 7, objectiveVersion: 2,
    steps: 4, activeMilliseconds: 1000, messages: [], question: { id: 'question', text: '保留用户原有的改动吗？', options: ['保留', '丢弃'] }, evidence: [], children: [],
    cost: { inputTokens: 100, outputTokens: 50, costUsd: null, unknownAttempts: 0, pendingSettlements: 1 } }
  const command = vi.fn(async () => snapshot)
  render(<NativeCodingHarnessPanel codingRunId="coding" api={{ codingHarness: command }} />)
  await screen.findByText('保留用户原有的改动吗？')
  expect(screen.queryByText('批准最终改动')).toBeNull()
  fireEvent.change(screen.getByLabelText('补充说明或回答'), { target: { value: '保留' } })
  fireEvent.click(screen.getByRole('button', { name: '回答并继续' }))
  await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({ protocolVersion: 2, type: 'reply', codingRunId: 'coding', expectedVersion: 7, questionId: 'question', objectiveVersion: 2, text: '保留' })))
})
it.each([
  ['provider_insufficient_balance', '模型服务账户余额不足（HTTP 402），任务已暂停。请到模型服务商充值后点“继续”。'],
  ['provider_authentication_failed', '模型服务拒绝了当前 API Key（HTTP 401），任务已暂停。请在「设置／模型与执行方式」中检查这个 Provider 的 API Key，更新后重启应用，再点“继续”。'],
])('explains the %s pause instead of showing its code', async (pauseReason, text) => {
  const snapshot: CodingHarnessSnapshot = { protocolVersion: 2, codingRunId: 'coding', sessionId: 'session', status: 'paused', pauseReason, version: 3, objectiveVersion: 1,
    steps: 6, activeMilliseconds: 1000, messages: [], evidence: [], children: [], cost: { inputTokens: null, outputTokens: null, costUsd: null, unknownAttempts: 0, pendingSettlements: 0 } }
  render(<NativeCodingHarnessPanel codingRunId="coding" api={{ codingHarness: async () => snapshot }} />)
  await screen.findByText(text)
  expect(screen.queryByText(pauseReason)).toBeNull()
  expect(screen.getByRole('button', { name: '继续' })).toBeTruthy()
})
it('shows a scheduled re-send and the retry history', async () => {
  const snapshot: CodingHarnessSnapshot = { protocolVersion: 2, codingRunId: 'coding', sessionId: 'session', status: 'running', version: 9, objectiveVersion: 1,
    steps: 3, activeMilliseconds: 4000, messages: [], evidence: [], children: [], cost: { inputTokens: null, outputTokens: null, costUsd: null, unknownAttempts: 0, pendingSettlements: 0 },
    modelRetries: { total: 2, recent: [
      { attemptId: 'model-call-1', step: 2, number: 1, limit: 2, reason: 'server_error', delayMs: 1040, pending: false },
      { attemptId: 'model-call-3', step: 3, number: 1, limit: 5, reason: 'rate_limited', delayMs: 7000, retryAfterMs: 7000, pending: true },
    ] } }
  render(<NativeCodingHarnessPanel codingRunId="coding" api={{ codingHarness: async () => snapshot }} />)
  await screen.findByText('模型服务限流（HTTP 429）。约 7 秒后自动重新发送（第 1/5 次，等待时间由模型服务指定；重试不计入步数）。')
  expect(screen.getByText('模型请求自动重试（2 次）')).toBeTruthy()
  expect(screen.getByText('第 2 步 · 模型服务出错（HTTP 5xx） · 第 1/2 次 · 等待 2 秒')).toBeTruthy()
})

it('explains a memory revocation racing resume over IPC and leaves cancel available', async () => {
  const snapshot: CodingHarnessSnapshot = { protocolVersion: 2, codingRunId: 'coding', sessionId: 'session', status: 'paused', version: 3, objectiveVersion: 1,
    steps: 6, activeMilliseconds: 1000, messages: [], evidence: [], children: [], cost: { inputTokens: null, outputTokens: null, costUsd: null, unknownAttempts: 0, pendingSettlements: 0 } }
  const api = vi.fn(async (command: CodingHarnessCommand) => {
    if (command.type === 'resume') throw new Error("Error invoking remote method 'devflow:coding:harness': Error: project_memory_stale")
    return command.type === 'cancel' ? { ...snapshot, status: 'cancelled' as const, version: 4 } : snapshot
  })
  render(<NativeCodingHarnessPanel codingRunId="coding" api={{ codingHarness: api }} />)
  fireEvent.click(await screen.findByRole('button', {name:'继续'}))
  await screen.findByText(/本次查询引用的项目记忆已修改/)
  expect(screen.queryByText(/project_memory_stale/)).toBeNull()
  fireEvent.click(screen.getByRole('button', {name:'取消任务'}))
  await screen.findByText(/Native v3 · 已取消/)
})

it('shows the host findings directly above review and opens the original tool page without approving the revision', async () => {
  const snapshot: CodingHarnessSnapshot = {
    protocolVersion:2, codingRunId:'coding', sessionId:'s', status:'review', version:5, objectiveVersion:1, steps:4, activeMilliseconds:20,
    messages:[], evidence:[], children:[],cost:{inputTokens:1,outputTokens:1,costUsd:0,unknownAttempts:0,pendingSettlements:0},
    revision:{id:'r1',digest:'a'.repeat(64),summary:'调整时长',files:[]},
    memoryChecks:{total:2,items:[
      {kind:'similar_identifier_only',path:'settings.env',lines:[14,17],messageId:'message-3'},
      {kind:'unmatched_duration',path:'src/delay.ts',lines:[21],messageId:'message-12'},
    ]},
  }
  const api = vi.fn(async (cmd: CodingHarnessCommand) => cmd.type === 'get' && cmd.detail
    ? {...snapshot,detail:{...cmd.detail, previous:null,next:null,total:10,text:'阅读页已脱敏'}}
    : snapshot)
  render(<NativeCodingHarnessPanel codingRunId="coding" api={{codingHarness:api}} />)
  const panel = await screen.findByRole('region',{name:'初始记忆核对'})
  expect(panel.textContent).toContain('仅名称相近')
  expect(panel.textContent).toContain('settings.env')
  expect(panel.textContent).toContain('14、17')
  expect(panel.textContent).toContain('时长不符')
  fireEvent.click(screen.getByRole('button',{name:'查看 src/delay.ts 的读取记录'}))
  expect(await screen.findByText('阅读页已脱敏')).toBeTruthy()
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({type:'get',detail:{kind:'message',id:'message-12',offset:0}}))
  expect(api.mock.calls.some(([c]) => c.type === 'approve')).toBe(false)
})

function review(codingRunId: string, objectiveVersion = 1): CodingHarnessSnapshot {
  return {protocolVersion:2,codingRunId,sessionId:'s-' + codingRunId,status:'review',
    version:objectiveVersion,objectiveVersion,steps:5,activeMilliseconds:25,
    messages:[],evidence:[],children:[],cost:{inputTokens:1,outputTokens:1,costUsd:null,unknownAttempts:0,pendingSettlements:0},
    revision:{id:'r',digest:'b'.repeat(64),summary:'target ' + codingRunId,files:[]},
    acceptance:[{id:'C',text:'Verify change ' + objectiveVersion,sourceRef:'gate',resolution:'unresolved'}]}
}

function beforeExecution(): CodingHarnessSnapshot {
  const data = review('first')
  delete data.revision
  return { ...data, status: 'waiting_permission' }
}

it('does not promise sandbox allow rules when running without isolation', async () => {
  const data: CodingHarnessSnapshot = { ...beforeExecution(),
    execution: { testCommand: 'node test.js', baseline: 'base', profiles: [
      { kind: 'os_sandbox', available: true, reason: '离线' }, { kind: 'trusted_local', available: true, reason: '使用本机权限' },
    ] } }
  render(<NativeCodingHarnessPanel codingRunId="first" api={{ codingHarness: async () => data }} />)
  const mode = await screen.findByLabelText('额外操作权限')
  fireEvent.change(mode, { target: { value: 'sandbox_rules' } })
  expect(mode).toHaveValue('sandbox_rules')
  fireEvent.change(screen.getByLabelText('命令执行方式'), { target: { value: 'trusted_local' } })
  expect(mode).toHaveValue('ask')
  expect(screen.queryByRole('option', { name: '沙箱内按规则放行' })).toBeNull()
  expect(screen.getByText(/本机可信执行不会按沙箱规则自动放行/)).toBeVisible()
})

it.each(['plan', 'evidence'])('preserves an overlong manual %s and explains the host limit before submission', async kind => {
  const plan = kind === 'plan'
  const data: CodingHarnessSnapshot = plan ? { ...beforeExecution(),
    execution: { testCommand: '', baseline: 'base', profiles: [{ kind: 'os_sandbox', available: true, reason: '离线' }] } }
    : { ...review('first'), manualValidationPlan: '检查输出', acceptance: [] }
  const api = vi.fn(async (_cmd: CodingHarnessCommand) => data)
  render(<NativeCodingHarnessPanel codingRunId="first" api={{ codingHarness: api }} />)
  if (plan) fireEvent.click(await screen.findByRole('checkbox', { name: /事先选择人工验收/ }))
  const field = await screen.findByLabelText(plan ? '人工验收计划' : '实际人工检查依据')
  const submit = screen.getByRole('button', { name: plan ? '授权并开始' : '确认人工验收并批准' })
  const input = '字'.repeat(8001)
  fireEvent.change(field, { target: { value: input } })
  expect(field).toHaveValue(input)
  expect(submit).toBeDisabled()
  expect(screen.getByRole('alert')).toHaveTextContent('8,000')
  fireEvent.change(field, { target: { value: input.slice(1) } })
  expect(submit).toBeEnabled()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(api.mock.calls.every(([cmd]) => cmd.type === 'get')).toBe(true)
})

it('previews the typed note with the exact revision before a single rejection, keeping it on cancel', async () => {
  const snapshot = review('first')
  const api = vi.fn(async (_cmd: CodingHarnessCommand) => snapshot)
  render(<NativeCodingHarnessPanel codingRunId="first" api={{ codingHarness: api }} />)
  const reason = '补一条空列表的回归测试。'
  const input = await screen.findByLabelText('补充返修说明（可选）')
  fireEvent.change(input, { target: { value: reason } })
  const back = screen.getByRole('button', { name: '退回继续改进' })
  fireEvent.click(back)
  const confirm = screen.getByRole('dialog', { name: '确认返修内容' })
  expect(confirm).toHaveTextContent(reason)
  expect(confirm).toHaveTextContent('bbbbbbbb')
  expect(api.mock.calls.filter(([cmd]) => cmd.type !== 'get')).toHaveLength(0)
  fireEvent.click(screen.getByRole('button', { name: '返回检查' }))
  expect(input).toHaveValue(reason)
  fireEvent.click(back)
  fireEvent.click(screen.getByRole('button', { name: '确认退回' }))
  await waitFor(() => expect(api).toHaveBeenCalledWith(expect.objectContaining({
    type: 'reject', codingRunId: 'first', revisionDigest: 'b'.repeat(64), objectiveVersion: 1, feedback: reason,
  })))
  expect(api.mock.calls.filter(([cmd]) => cmd.type !== 'get')).toHaveLength(1)
})

it('resets sign-off when an objective changes even if the file bytes and criterion IDs match', async () => {
  let changed!: (id:string) => void, current = review('first')
  const api = {codingHarness:async () => current, onCodingHarnessUpdated:(cb:(id:string)=>void) => {changed=cb;return ()=>{}}}
  render(<NativeCodingHarnessPanel codingRunId="first" api={api}/>)
  fireEvent.click(await screen.findByRole('checkbox'))
  const submit = screen.getByRole('button',{name:'批准最终改动'}) as HTMLButtonElement
  expect(submit.disabled).toBe(false)
  current = review('first',2)
  await act(async () => {changed('first')})
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
  expect((screen.getByRole('button',{name:'批准最终改动'}) as HTMLButtonElement).disabled).toBe(true)
})

it('does not render a late review from a previously selected coding task', async () => {
  let finish!: (s:CodingHarnessSnapshot) => void
  const prior = new Promise<CodingHarnessSnapshot>(resolve => {finish=resolve})
  const api = {codingHarness:async (cmd:CodingHarnessCommand) => cmd.codingRunId === 'first' ? prior : review('second')}
  const ui = render(<NativeCodingHarnessPanel codingRunId="first" api={api}/>)
  ui.rerender(<NativeCodingHarnessPanel codingRunId="second" api={api}/>)
  expect(await screen.findByText(/target second/u)).toBeTruthy()
  await act(async () => finish(review('first')))
  expect(screen.queryByText(/target first/u)).toBeNull()
  expect(screen.getByText(/target second/u)).toBeTruthy()
})

it('shows when Auto switched to Agent and why, including after reloading a paused task', async () => {
  const snapshot: CodingHarnessSnapshot = { protocolVersion: 2, codingRunId: 'root', sessionId: 'session', status: 'paused',
    version: 9, objectiveVersion: 1, steps: 6, activeMilliseconds: 3000, messages: [], evidence: [], children: [],
    policy: { mode: 'auto', strategy: 'agent', escalation: { reason: 'repair_limit', step: 4 } },
    cost: { inputTokens: 100, outputTokens: 20, costUsd: 0.001, unknownAttempts: 0, pendingSettlements: 0 } }
  render(<NativeCodingHarnessPanel codingRunId="root" api={{ codingHarness: async () => snapshot }} />)
  expect(await screen.findByText(/Auto · Agent/)).toBeInTheDocument()
  expect(screen.getByRole('region', { name: 'Native 编码任务' })).toBeInTheDocument()
  expect(screen.getByText(/第 4 步.*Fast.*Agent.*返修/)).toBeInTheDocument()
})

it('reports the active Native status to the task header and shows the fixed Fast repair limit', async () => {
  const snapshot: CodingHarnessSnapshot = {
    protocolVersion: 2, codingRunId: 'root', sessionId: 's', status: 'review', version: 5, objectiveVersion: 1,
    steps: 3, activeMilliseconds: 2000, messages: [], evidence: [], children: [], policy: { mode: 'fast', strategy: 'fast' },
    independentVerification: { status: 'frozen', criteriaCount: 1, repairRounds: 0, repairLimit: 1, baseline:{failed:0,passed:1} },
    cost: { inputTokens: 10, outputTokens: 2, costUsd: 0, unknownAttempts: 0, pendingSettlements: 0 },
  }
  const onStatus = vi.fn()
  render(<NativeCodingHarnessPanel codingRunId="root" api={{ codingHarness: async () => snapshot }} onStatus={onStatus} />)
  expect(await screen.findByText(/自动返修 0\/1 轮/)).toBeInTheDocument()
  expect(screen.getByText(/原始代码上全部通过.*无法单独证明/)).toBeVisible()
  await waitFor(() => expect(onStatus).toHaveBeenCalledWith({ codingRunId: 'root', status: 'review' }))
})

it('distinguishes the last input estimate and provider usage from the whole task and explains blocked payloads', async () => {
  const snapshot: CodingHarnessSnapshot = {
    protocolVersion: 2, codingRunId: 'root', sessionId: 's', status: 'paused', version: 5, objectiveVersion: 1,
    steps: 3, activeMilliseconds: 2000, messages: [], evidence: [], children: [], pauseReason: 'payload_bytes',
    cost: { inputTokens: 220, outputTokens: 2, costUsd: null, unknownAttempts: 1, pendingSettlements: 0 },
    requestBudget: {
      tokens: 142, measurement: 'generic-estimate-v1', reportedTokens: null, blockedBy: 'payload_bytes',
      inputBudget: 111808, windowTokens: 128000, safetyTokens: 8000, outputTokens: 8192, softThreshold: 89447,
      windowSource: 'compatible-unverified', bytes: 620, payloadLimit: 600, payloadSource: 'configured',
      remainingBytes: 4000, remainingCalls: 5, pressure: 'normal',
    },
  }
  render(<NativeCodingHarnessPanel codingRunId="root" api={{ codingHarness: async () => snapshot }} />)
  expect(await screen.findByText(/请求体超过单次上限.*没有发送/)).toBeVisible()
  expect(screen.queryByText(/回执比估算|回执与估算一致/)).not.toBeInTheDocument()
  expect(screen.getByText(/估算输入 142.*未发送/)).toBeInTheDocument()
  expect(screen.getByText(/窗口未经核实/)).toBeInTheDocument()
  expect(screen.getByText(/620.*600.*字节/)).toBeInTheDocument()
  expect(screen.getByText(/任务还可发送 5 次/)).toBeInTheDocument()
  expect(screen.getByText(/输入 220/)).toBeInTheDocument()
})

it.each([
  [112, '回执比估算多 33 个 token，占回执输入的 29.5%', '超出预留后的输入预算', true],
  [80, '回执比估算多 1 个 token，占回执输入的 1.3%', '达到压缩参考线', true],
  [79, '回执与估算一致', '低于压缩参考线', false],
  [0, '回执比估算少 79 个 token', '低于压缩参考线', false],
] as const)('compares only the matching provider receipt %i', async (reportedTokens,delta,measured,expanded) => {
  const snapshot: CodingHarnessSnapshot = {
    protocolVersion: 2, codingRunId: 'root', sessionId: 's', status: 'paused', version: 5, objectiveVersion: 1,
    steps: 3, activeMilliseconds: 2000, messages: [], evidence: [], children: [],
    cost: { inputTokens: 522, outputTokens: 2, costUsd: null, unknownAttempts: 1, pendingSettlements: 0 },
    requestBudget: {
      tokens: 79, measurement: 'deepseek-v4.1-bpe-estimate', reportedTokens, blockedBy: null,
      inputBudget: 100, windowTokens: 220, safetyTokens: 20, outputTokens: 100, softThreshold: 80,
      windowSource: 'deepseek-2026-10-10', bytes: 620, payloadLimit: 700, payloadSource: 'configured',
      remainingBytes: 4000, remainingCalls: 5, pressure: 'normal',
    },
  }
  render(<NativeCodingHarnessPanel codingRunId="root" api={{ codingHarness: async () => snapshot }} />)
  const details = (await screen.findByText(/主任务最近一次请求/)).closest('details')!
  expect(details.open).toBe(expanded)
  expect(details).toHaveTextContent(delta)
  expect(details).toHaveTextContent(measured)
  if(reportedTokens===0) expect(details.textContent).not.toMatch(/%|Infinity|NaN/)
})

it('requests a review of exactly the displayed revision, resets sign-off and requires an explained override', async () => {
  let current: CodingHarnessSnapshot = {
    ...review('first'),
    reviewOffer: { maxCostUsd: 0.25, maxTokens: 12000, maxSteps: 8 },
  }
  let change!: (id: string) => void
  const api = vi.fn(async (command: CodingHarnessCommand) => {
    if (command.type === 'request_review') {
      current = {
        ...review('first'),
        version: 2,
        peerReview: {
          codingRunId: 'child',
          revisionDigest: 'b'.repeat(64),
          verdict: 'pending',
          sources: [],
          summary: '审查进行中',
        },
      }
    }
    return current
  })
  render(
    <NativeCodingHarnessPanel
      codingRunId="first"
      api={{
        codingHarness: api,
        onCodingHarnessUpdated: (cb) => {
          change = cb
          return () => {}
        },
      }}
    />,
  )
  const approve = () => screen.getByRole('button', { name: '批准最终改动' }) as HTMLButtonElement
  fireEvent.click(await screen.findByRole('checkbox'))
  expect(approve().disabled).toBe(false)
  fireEvent.click(screen.getByRole('button', { name: '请求独立审查' }))
  await screen.findByText('审查进行中')
  expect(api).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'request_review',
      codingRunId: 'first',
      revisionDigest: 'b'.repeat(64),
      objectiveVersion: 1,
      expectedVersion: 1,
    }),
  )
  expect(approve().disabled).toBe(true)
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
  expect((screen.getByRole('button', { name: '退回继续改进' }) as HTMLButtonElement).disabled).toBe(true)
  current = {
    ...current,
    version: 3,
    peerReview: {
      ...current.peerReview!,
      verdict: 'changes_requested',
      sources: ['value.ts'],
      summary: '请检查边界值',
    },
  }
  await act(async () => change('first'))
  expect(await screen.findByText('请检查边界值')).toBeTruthy()
  fireEvent.click(screen.getByRole('checkbox'))
  expect(approve().disabled).toBe(true)
  fireEvent.change(screen.getByLabelText('保留当前修改的依据'), { target: { value: '我已核对边界值' } })
  fireEvent.click(approve())
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'approve',
        expectedVersion: 3,
        confirmedCriteria: ['C'],
        reviewOverride: '我已核对边界值',
      }),
    ),
  )
})

it('compares only an operator-selected revision and clears earlier approval after an insensitive regression', async () => {
  const comparison = {
    revisionDigest: 'b'.repeat(64),
    image: 'node@sha256:' + 'c'.repeat(64),
    paths: ['test/value.test.mjs'],
  }
  let view: CodingHarnessSnapshot = { ...review('first'), comparisonOffer: comparison }
  const api = vi.fn(async (cmd: CodingHarnessCommand) => {
    if (cmd.type === 'compare_tests') {
      view = {
        ...review('first'),
        version: 2,
        testComparison: { ...comparison, status: 'unchanged', tests: 2, failedBefore: 0, failedAfter: 0, attempts: 1 },
      }
    }
    return view
  })
  render(<NativeCodingHarnessPanel codingRunId="first" api={{ codingHarness: api }} />)
  const compare = await screen.findByRole('button', { name: '对照运行新增测试' })
  expect(screen.getByText('test/value.test.mjs')).toBeTruthy()
  expect(api).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'compare_tests' }))
  fireEvent.click(screen.getByRole('checkbox'))
  fireEvent.click(compare)
  expect(await screen.findByText('两版都通过了新增测试')).toBeTruthy()
  expect(api).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'compare_tests',
      revisionDigest: comparison.revisionDigest,
      objectiveVersion: 1,
      expectedVersion: 1,
    }),
  )
  expect((screen.getByRole('checkbox') as HTMLInputElement).checked).toBe(false)
  fireEvent.click(screen.getByRole('checkbox'))
  const approve = screen.getByRole('button', { name: '批准最终改动' }) as HTMLButtonElement
  expect(approve.disabled).toBe(true)
  expect((screen.getByRole('button', { name: '退回继续改进' }) as HTMLButtonElement).disabled).toBe(false)
  fireEvent.change(screen.getByLabelText('保留当前修改的依据'), { target: { value: '已单独确认原缺陷' } })
  fireEvent.click(approve)
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'approve', expectedVersion: 2, comparisonOverride: '已单独确认原缺陷' }),
    ),
  )
  expect(api).not.toHaveBeenCalledWith(expect.objectContaining({ reviewOverride: expect.any(String) }))
})

it('keeps an ongoing comparison separate from cancelling the whole task', async () => {
  const view: CodingHarnessSnapshot = {
    ...review('first'),
    testComparison: {
      revisionDigest: 'b'.repeat(64),
      image: 'node@sha256:' + 'c'.repeat(64),
      paths: ['test/value.test.mjs'],
      status: 'running',
      attempts: 1,
    },
  }
  const api = vi.fn(async (_c: CodingHarnessCommand) => view)
  render(<NativeCodingHarnessPanel codingRunId="first" api={{ codingHarness: api }} />)
  const stop = await screen.findByRole('button', { name: '停止对照' })
  fireEvent.click(screen.getByRole('checkbox'))
  expect((screen.getByRole('button', { name: '批准最终改动' }) as HTMLButtonElement).disabled).toBe(true)
  fireEvent.click(stop)
  await waitFor(() =>
    expect(api).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'stop_comparison', revisionDigest: 'b'.repeat(64) }),
    ),
  )
  expect(api).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'cancel' }))
})

it('shows both first attempts without turning an old setup error into a successful comparison', async () => {
  const view: CodingHarnessSnapshot = {
    ...review('first'),
    testComparison: {
      revisionDigest: 'b'.repeat(64),
      image: 'node@sha256:' + 'c'.repeat(64),
      paths: ['test/value.test.mjs'],
      status: 'inconclusive',
      reason: 'invalid',
      attempts: 1,
      firstPair: { base: 'invalid', target: 'passed' },
    },
  }
  render(<NativeCodingHarnessPanel codingRunId="first" api={{ codingHarness: vi.fn(async () => view) }} />)
  expect(await screen.findByText('这次对照无法判断')).toBeTruthy()
  expect(screen.getByText('原版 未得到完整结果')).toBeTruthy()
  expect(screen.getByText('修改版 通过')).toBeTruthy()
  expect(screen.getByText('各运行 1 次')).toBeTruthy()
  fireEvent.click(screen.getByRole('checkbox'))
  expect((screen.getByRole('button', { name: '批准最终改动' }) as HTMLButtonElement).disabled).toBe(true)
})

it('displays the host-directed recovery step without claiming completion', async () => {
  const snapshot: CodingHarnessSnapshot = {
    protocolVersion: 2, codingRunId: 'coding', sessionId: 'session', status: 'running', version: 1, objectiveVersion: 1,
    steps: 6, activeMilliseconds: 50, messages: [], evidence: [], children: [],
    development: { next: 'repair_behavior', reads: 3, changedFiles: 2, risks: 1 },
    cost: { inputTokens: 0, outputTokens: 0, costUsd: 0, unknownAttempts: 0, pendingSettlements: 0 },
  }
  render(<NativeCodingHarnessPanel codingRunId="coding" api={{ codingHarness: async () => snapshot }} />)
  expect((await screen.findByLabelText('开发建议')).textContent).toContain('追踪失败断言对应的调用')
  expect(screen.getByLabelText('开发建议').textContent).toContain('1 个边界场景')
})


it.each([true,false])('authorizes new test discovery with optional offline replay %s only after explicit consent', async (verify) => {
  const snapshot: CodingHarnessSnapshot = {
    protocolVersion: 2, codingRunId: 'coding', sessionId: 'session', status: 'waiting_permission', version: 1, objectiveVersion: 1,
    steps: 0, activeMilliseconds: 0, messages: [], evidence: [], children: [],
    cost: {inputTokens:0,outputTokens:0,costUsd:0,unknownAttempts:0,pendingSettlements:0},
    independentVerification: { status:'preparing', criteriaCount:1, repairRounds:0, sandboxNodeChecks:true },
    execution: { testCommand: 'node --test base.test.mjs', baseline: 'base', canIncludeNewTests:true, canVerifyRegression:true,
      profiles: [{kind:'os_sandbox',available:true,reason:'默认断网'}, {kind:'trusted_local',available:true,reason:'没有隔离'}] },
  }
  const command = vi.fn(async () => snapshot)
  render(<NativeCodingHarnessPanel codingRunId="coding" api={{codingHarness:command}} />)
  const get = () => screen.queryByRole('checkbox',{name:/追加本次新建的测试文件/})
  const proof = () => screen.queryByRole('checkbox',{name:/提交前复现原问题/})
  await waitFor(() => expect(get()).not.toBeNull())
  const sandboxInfo = () => screen.queryByText(/在断网系统沙箱中预检生成的 Node 检查/)
  expect(sandboxInfo()).not.toBeNull()
  expect(proof()).toBeNull()
  expect(get()).not.toBeChecked()
  fireEvent.click(get()!)
  expect(proof()).not.toBeChecked()
  fireEvent.click(proof()!)
  fireEvent.change(screen.getByLabelText('命令执行方式'), {target:{value:'trusted_local'}})
  expect(get()).toBeNull()
  expect(sandboxInfo()).toBeNull()
  fireEvent.change(screen.getByLabelText('命令执行方式'), {target:{value:'os_sandbox'}})
  expect(get()).not.toBeChecked()
  fireEvent.click(get()!)
  expect(proof()).not.toBeChecked()
  fireEvent.click(proof()!)
  fireEvent.click(screen.getByRole('radio', {name:'完整网络'}))
  expect(get()).toBeNull()
  expect(proof()).toBeNull()
  expect(sandboxInfo()).toBeNull()
  fireEvent.click(screen.getByRole('radio', {name:'断网'}))
  expect(get()).not.toBeChecked()
  fireEvent.click(get()!)
  expect(proof()).not.toBeChecked()
  if(verify) fireEvent.click(proof()!)
  fireEvent.click(screen.getByRole('button',{name:'授权并开始'}))
  await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({type:'authorize', network:'none', includeNewTests:true})))
  if (verify) expect(command).toHaveBeenCalledWith(expect.objectContaining({verifyRegression:true}))
  else expect(command).not.toHaveBeenCalledWith(expect.objectContaining({verifyRegression:expect.anything()}))
})


it('separates a matching historical scenario from code reads and the strength of observed tests',async()=>{
 const snapshot: CodingHarnessSnapshot = {
  protocolVersion:2,codingRunId:'coding',sessionId:'session',status:'running',version:3,objectiveVersion:1,
  steps:5,activeMilliseconds:2500,messages:[],evidence:[],children:[],
  cost:{inputTokens:123,outputTokens:212,costUsd:0,unknownAttempts:0,pendingSettlements:0},
  experience:{probes:[{risk:'out_of_order',read:true,observedPath:'src/results.ts',incident:true,mitigation:true,citedOnPass:true,regressionOnPass:true,experiment:'让第一次请求晚返回，核对新结果。'}],
   selectedTests:['test/race.test.ts'],check:'same_tests_passed',proof:{before:'message-1',after:'message-6'},action:'核对断言确实覆盖反例。'},
 }
 const api=vi.fn(async (cmd:CodingHarnessCommand)=>cmd.type==='get'&&cmd.detail?
  {...snapshot,detail:{...cmd.detail,previous:null,next:null,total:8,text:'记录 '+cmd.detail.id}}:snapshot)
 render(<NativeCodingHarnessPanel codingRunId="coding" api={{codingHarness:api}}/>)
 const section=await screen.findByRole('region',{name:'历史经验与本次核对'})
 expect(section).toHaveTextContent('旧请求晚返回')
 expect(section).toHaveTextContent('有故障记录')
 expect(section).toHaveTextContent('有处理经验')
 expect(section).toHaveTextContent('已读相关代码')
 expect(section).toHaveTextContent('让第一次请求晚返回')
 expect(section).toHaveTextContent('曾引用同类风险的记录')
 expect(section).not.toHaveTextContent('相同内容')
 expect(section).toHaveTextContent('同一组新增测试')
 expect(section).toHaveTextContent('src/results.ts')
 expect(section).toHaveTextContent('test/race.test.ts')
 expect(section).toHaveTextContent('仍需独立验收')
 expect(section).not.toHaveTextContent('修复已验证')
 for(const [name,id] of [['查看原版失败记录','message-1'],['查看修改后通过记录','message-6']] as const) {
  fireEvent.click(screen.getByRole('button',{name}))
  await waitFor(()=>expect(section).toHaveTextContent('记录 '+id))
  expect(screen.getAllByRole('region',{name:'完整内容分页'})).toHaveLength(1)
  expect(api).toHaveBeenLastCalledWith(expect.objectContaining({type:'get',detail:{kind:'message',id,offset:0}}))
 }
})

it('shows the exact comparison result on this revision while keeping approval separate',async()=>{
 const snapshot:CodingHarnessSnapshot={
  protocolVersion:2,codingRunId:'coding',sessionId:'session',status:'review',version:4,objectiveVersion:1,
  steps:7,activeMilliseconds:200,messages:[],evidence:[],children:[],
  cost:{inputTokens:0,outputTokens:0,costUsd:0,unknownAttempts:0,pendingSettlements:0},
  revision:{id:'r1',digest:'a'.repeat(64),summary:'修复',files:[],regression:{runner:'node',runs:4,controls:4,newTests:3,failedBefore:2,
   caseDigest:'b'.repeat(64),failuresDigest:'c'.repeat(64),selectionDigest:'d'.repeat(64),commandDigest:'e'.repeat(64)}}
 }
 render(<NativeCodingHarnessPanel codingRunId="coding" api={{ codingHarness:async()=>snapshot }}/>)
 const view=await screen.findByLabelText('提交前回归对照')
 expect(view).toHaveTextContent('4 项原有测试')
 expect(view).toHaveTextContent('新增 3 项')
 expect(view).toHaveTextContent('2 项')
 expect(view).toHaveTextContent('仍需审批')
 expect(view).toHaveTextContent('b'.repeat(64))
})


it.each([
  [1, undefined, 1128], [2, undefined, 1128], [1, 2, 1128], [2, 3, 1128], [1, undefined, 'invalid_regexp'],
] as const)('explains the selected syntax location (%i repeats, %s pending files, %s)', async (repeats, pendingFiles, code) => {
  const snapshot: CodingHarnessSnapshot = {
    protocolVersion: 2,
    codingRunId: 'coding',
    sessionId: 'session',
    status: 'running',
    version: 3,
    objectiveVersion: 1,
    steps: 4,
    activeMilliseconds: 10,
    messages: [],
    evidence: [],
    children: [],
    development: {
      next: repeats > 1 ? 'replan' : 'repair_syntax',
      reads: 2,
      changedFiles: pendingFiles ?? 1,
      risks: 0,
      syntax: { path: 'src/dom.js', line: 267, column: 1, code, repeats, ...(pendingFiles && { pendingFiles }) },
    },
    cost: { inputTokens: 0, outputTokens: 0, costUsd: 0, unknownAttempts: 0, pendingSettlements: 0 },
  }
  render(<NativeCodingHarnessPanel codingRunId="coding" api={{ codingHarness: async () => snapshot }} />)
  const diagnostic = await screen.findByLabelText('写入时的语法诊断')
  expect(diagnostic.textContent).toContain('src/dom.js')
  expect(diagnostic.textContent).toContain('第 267 行第 1 列')
  expect(diagnostic.textContent).toContain(code === 'invalid_regexp' ? '正则表达式无效' : 'TS1128')
  expect(diagnostic.textContent).not.toContain('TSinvalid_regexp')
  expect(diagnostic.textContent?.includes('连续 2 次')).toBe(repeats === 2)
  if (pendingFiles) {
    expect(diagnostic).toHaveTextContent(`还有 ${pendingFiles} 个文件存在语法错误`)
    expect(diagnostic).toHaveTextContent(repeats > 1 ? '优先显示重复报错最多的文件' : '当前显示最近报错的文件')
  } else expect(diagnostic).not.toHaveTextContent(/还有 \d+ 个文件/u)
  expect(diagnostic.textContent).not.toContain('测试通过')
})

it('navigates files, quotes a changed line without sending and scopes its repair note to the current revision', async () => {
  let current = review('first')
  let reload!: (id: string) => void
  const api = vi.fn(async (_command: CodingHarnessCommand) => current)
  const onDiscuss = vi.fn()
  const file = { kind: 'update', binary: false, beforeHash: 'a', afterHash: 'b', numbered: true as const }
  current.revision!.files = [
    { ...file, path: 'a.ts', diff: '--- a.ts\n-before\n+++ a.ts\n+after' },
    { ...file, path: 'b.ts', diff: '--- b.ts\n-no change\n-before\n+++ b.ts\n+no change\n+after', changedSinceLastReview: true, newLines: { added: [2], removed: [] } },
  ]
  render(<NativeCodingHarnessPanel codingRunId="first" onDiscuss={onDiscuss} api={{
    codingHarness: api, onCodingHarnessUpdated: callback => { reload = callback; return () => {} },
  }} />)
  fireEvent.click(await screen.findByRole('button', { name: 'b.ts' }))
  expect(screen.getByText('相对上一版有修改')).toBeVisible()
  const line = screen.getByRole('button', { name: '批注 b.ts 新版第 2 行' })
  expect(line).toHaveTextContent('新')
  expect(screen.getByRole('button', { name: '批注 b.ts 旧版第 2 行' })).not.toHaveTextContent('新')
  fireEvent.click(line)
  fireEvent.click(screen.getByRole('button', { name: '带到答疑' }))
  expect(onDiscuss).toHaveBeenCalledWith(expect.objectContaining({ excerpt: 'after', materialTitle: 'b.ts · 新版第 2 行' }))
  fireEvent.click(line)
  fireEvent.change(screen.getByLabelText('修改意见'), { target: { value: '保留原顺序。' } })
  fireEvent.click(screen.getByRole('button', { name: '加入修订清单' }))
  expect(screen.getByRole('region', { name: '当前修订意见' })).toHaveTextContent('保留原顺序。')
  fireEvent.click(screen.getByRole('button', { name: '编辑' }))
  fireEvent.change(screen.getByLabelText('修改意见'), { target: { value: '保留原顺序和空白。' } })
  fireEvent.click(screen.getByRole('button', { name: '保存意见' }))
  fireEvent.click(screen.getByRole('checkbox'))
  expect(screen.getByRole('button', { name: '批准最终改动' })).toBeDisabled()
  fireEvent.click(screen.getByRole('button', { name: '退回继续改进' }))
  expect(screen.getByRole('dialog', {name:'确认返修内容'})).toHaveTextContent('b.ts · 新版第 2 行 保留原顺序和空白。')
  current = review('first', 2)
  await act(async () => reload('first'))
  expect(screen.queryByText(/保留原顺序/)).toBeNull()
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(api.mock.calls.filter(([cmd]) => cmd.type !== 'get')).toHaveLength(0)
})

it('distinguishes the operation scope, risk and execution deadline without hiding exact command arguments', async () => {
  const data = review('first')
  data.status = 'waiting_permission'
  delete data.revision
  data.permission = { id: 'p1', kind: 'command', title: '需要额外执行授权', details: '命令：node\n参数：["--test","two words"]\n目录：本次私有候选目录' }
  data.execution = { baseline: 'test', testCommand: 'test', profiles: [], authorizationExpiresAt: new Date(Date.now() + 220_000).toISOString() }
  render(<NativeCodingHarnessPanel codingRunId="first" api={{ codingHarness: vi.fn(async () => data) }} />)
  expect(await screen.findByText(/执行授权还剩/)).toBeVisible()
  expect(screen.getByText(/参数：\["--test","two words"\]/)).toBeVisible()
  expect(screen.getByText(/相同操作/)).toBeVisible()
  expect(screen.getByText(/项目脚本/)).toBeVisible()
})

it('separates a change of objective from a review note and requires a deliberate confirmation', async () => {
  const data = review('first')
  const api = vi.fn(async (_command: CodingHarnessCommand) => data)
  render(<NativeCodingHarnessPanel codingRunId="first" api={{ codingHarness: api }} />)
  fireEvent.change(await screen.findByLabelText('补充返修说明（可选）'), { target: { value: '目标改为第三种行为。' } })
  expect(screen.queryByRole('button', { name: '补充任务说明' })).toBeNull()
  fireEvent.click(screen.getByRole('button', { name: '修改任务目标' }))
  const dialog = screen.getByRole('dialog', { name: '确认修改任务目标' })
  expect(dialog).toHaveTextContent('目标改为第三种行为。')
  expect(api.mock.calls.every(([cmd]) => cmd.type === 'get')).toBe(true)
  fireEvent.click(screen.getByRole('button', { name: '返回检查' }))
  fireEvent.click(screen.getByRole('button', { name: '修改任务目标' }))
  fireEvent.click(screen.getByRole('button', { name: '确认修改目标' }))
  await waitFor(() => expect(api).toHaveBeenLastCalledWith(expect.objectContaining({type: 'steer', text: '目标改为第三种行为。'})))
})
