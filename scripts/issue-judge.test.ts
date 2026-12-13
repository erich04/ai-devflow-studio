// @vitest-environment node
import { expect, it } from 'vitest'
import { issueWorkload, referenceFiles } from './issue-workloads'
import { judgeIssue } from './issue-judge'

const live = process.env.DEVFLOW_ISSUE_JUDGE === '1'
it('pins public issue inputs and never places the hidden judge in the model workspace', async () => {
  for (const id of ['filter', 'syntax'] as const) {
    const task = await issueWorkload(id)
    expect(Object.keys(task.files).sort()).toEqual([
      'package.json',
      'src/dom.js',
      'src/store.js',
      'test/remaining.test.js',
    ])
    expect(task.files).not.toEqual(referenceFiles(task))
  }
})

it.skipIf(!live)(
  'runs the frozen #326 provider on real typed errors and preserves honest capacity, delivery and budget details',
  async () => {
    const task = await issueWorkload('transport')
    expect(Object.keys(task.files).length).toBeGreaterThanOrEqual(400)
    const before = await judgeIssue(task, task.files)
    expect(before.failed).toContain('network')
    expect(before.passed).toContain('capacity')
    const fixed = await judgeIssue(task, referenceFiles(task))
    expect(fixed.failed).toEqual([])
    expect(fixed.passed.length).toBeGreaterThan(6)
  },
  60000,
)

it.skipIf(!live)(
  'rejects weak, inverted, always-failing and syntactically invalid test repairs on #314 / #327',
  async () => {
    const task = await issueWorkload('filter')
    const fixed = referenceFiles(task)
    const before = await judgeIssue(task, task.files)
    expect(before.failed).toContain('completed-filter')
    expect((await judgeIssue(task, fixed)).failed).toEqual([])
    const key = 'test/remaining.test.js'
    const weak = await judgeIssue(task, { ...fixed, [key]: task.files[key]! })
    expect(weak.failed).toEqual(['detect-filter-mutation'])
    for (const test of ["throw new Error('always')", fixed[key]!.replace("'2'", "'0'"), 'x }']) {
      expect((await judgeIssue(task, { ...fixed, [key]: test })).failed).toContain('clean-control')
    }
    const syntax = await issueWorkload('syntax')
    expect((await judgeIssue(syntax, syntax.files)).failed).toContain('syntax')
    expect((await judgeIssue(syntax, referenceFiles(syntax))).failed).toEqual([])
  },
  90000,
)

it('rejects removed, added, oversized and out-of-scope changes before executing a candidate', async () => {
  const task = await issueWorkload('filter')
  const { ['src/store.js']: ignored, ...removed } = task.files
  for (const input of [
    removed,
    { ...task.files, 'src/new.js': 'x' },
    { ...task.files, 'package.json': '{}' },
    { ...task.files, 'src/store.js': 'x'.repeat(1_048_577) },
  ]) {
    await expect(judgeIssue(task, input)).rejects.toThrow('Invalid issue snapshot')
  }
})

it('reports only the candidate test category and approved frame coordinates for a blind repair', async () => {
  const { testDiagnostic } = await import('./issue-judge')
  const diagnostic = testDiagnostic(
    "name: 'TypeError'\nerror: 'checkbox.setAttribute is not a function: secret TOKEN'\n" +
      'stack: \n render (file:///repo/src/dom.js:24:8)\nTestContext.<anonymous> (file:///repo/test/remaining.test.js:56:5)\n' +
      'file:///other/private.js:88:5\n',
  )
  expect(diagnostic).toEqual({
    kind: 'TypeError',
    missingMethod: 'setAttribute',
    locations: ['src/dom.js:24', 'test/remaining.test.js:56'],
  })
  expect(testDiagnostic('UnsupportedFailure: credential')).toEqual({ kind: 'test-failure', locations: [] })
})

it('routes strong, weak and broken candidate checks without revealing raw failure labels or suggesting a solution patch', async () => {
  const { repairRequest } = await import('./harness-issue')
  const broken = repairRequest(['project-tests', 'clean-control', 'detect-filter-mutation'])
  expect(broken).toMatch(/known-good/)
  expect(broken).toMatch(/test only/i)
  expect(broken).not.toMatch(/must fail by assertion/)
  expect(repairRequest(['detect-filter-mutation'])).toMatch(/weak/i)
  expect(repairRequest(['capacity'])).toContain('input_capacity_exceeded')
  expect(repairRequest(['project-tests', 'completed-filter'])).toMatch(/production/)
  expect(repairRequest(['arbitrary private name'], { kind: 'private', locations: ['/root/private:3'] })).not.toMatch(
    /private|root/,
  )
})

it('keeps a bounded tool-only trace on an OpenCode failure and preserves the original failure', async () => {
  const { runTracedSession } = await import('./harness-issue')
  const failure = new Error('sensitive upstream details')
  const send = async () => { throw failure }
  const parts = [{type:'text',text:'excluded'}, {type:'tool',tool:'read',args:'private'}, {type:'tool',tool:'private'}]
  const list = async () => [{info:{role:'user'},parts},{info:{role:'assistant'},parts}]
  const trace: string[] = []
  await expect(runTracedSession(send,list,trace)).rejects.toBe(failure)
  expect(trace).toEqual(['read','other'])
  const broken = async () => { throw new Error('transcript unavailable') }
  await expect(runTracedSession(send,broken,trace)).rejects.toBe(failure)
  await expect(runTracedSession(async () => {},broken,trace)).rejects.toThrow('transcript unavailable')
  expect(trace).toEqual(['read','other'])
})

it.skipIf(!live)(
  'detects startup resets and rejects partial #316 fixes even if both switches survive one restart',
  async () => {
    const task = await issueWorkload('bank')
    expect(task.issue).toBe(316)
    expect(Object.keys(task.files).length).toBeGreaterThan(400)
    const file = task.allowed[0]!
    const before = await judgeIssue(task, task.files)
    expect(before.failed).toContain('restart')
    expect(before.passed).toContain('defaults')
    const control = referenceFiles(task)
    const good = await judgeIssue(task, control)
    expect(good.failed).toEqual([])
    expect(good.passed.length).toBeGreaterThanOrEqual(7)
    const mutate = async (from: string, to: string) => {
      expect(control[file]).toContain(from)
      return judgeIssue(task, { ...control, [file]: control[file]!.replace(from, to) })
    }
    const cross = await mutate('current.bank_id !== bank', 'false')
    expect(cross.passed).toContain('restart')
    expect(cross.failed).toContain('bank-isolation')
    const inherited = await mutate('object(current.overrides)', 'object(current.config)')
    expect(inherited.passed).toContain('restart')
    expect(inherited.failed).toContain('defaults')
    await expect(issueWorkload('bank', true)).rejects.toThrow()
  },
  60000,
)

it('measures evidence on the dispatched view, ignoring model echoes without logging content', async () => {
  const { issueEvidence } = await import('./harness-issue')
  const task = await issueWorkload('filter')
  const { path, before } = task.edits[0]!
  const hint = { role: 'user', content: JSON.stringify({ baselineIdentifierLocations: [{ path }] }) }
  const result = { role: 'tool', content: JSON.stringify({ path, content: 'private\n' + before + '\nmore' }) }
  const snapshot = [hint, { ...result, role: 'assistant' }, { role: 'tool', content: 'invalid' }]
  const note = { role: 'tool', content: '{"devflowRuntimeState":{"discovery":{"groups":3}}}' }
  expect(issueEvidence(task, [...snapshot, note])).toMatchObject({ guided: true })
  expect(issueEvidence(task, [note, ...snapshot])).not.toHaveProperty('guided')
  expect(issueEvidence(task, snapshot)).toEqual({ located: true, reads: 0, anchor: false, errors: 0 })
  expect(issueEvidence(task, [...snapshot, result, { role: 'tool', content: '{"error":"private"}' }])).toEqual({
    located: true,
    reads: 1,
    anchor: true,
    errors: 1,
  })
  expect(
    issueEvidence(task, [{ role: 'tool', content: JSON.stringify({ path, ranges: [{ content: before }] }) }]),
  ).toEqual({
    located: false,
    reads: 1,
    anchor: true,
    errors: 0,
  })
})

it('measures the exact restricted trial request, including the tool projection and per-response output cap', async () => {
  const { trialNativeProvider } = await import('./harness-trial-budget.mts')
  const { createOpenAiCompatibleAgentProvider } = await import('../packages/shared/src/index')
  const { replayResponse } = await import('./harness-delivery-replay')
  let dispatched = ''
  const raw = createOpenAiCompatibleAgentProvider({
    id: 'deepseek',
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'placeholder',
    thinking: { mode: 'disabled' },
    fetcher: async (_url, init) => {
      dispatched = String(init?.body)
      return replayResponse(JSON.parse(dispatched), { name: 'read_file', input: { path: 'module.ts' } })
    },
  })
  const totals = { calls: 5, requestBytes: 125000, previousBytes: 35000 }
  const provider = trialNativeProvider(raw, () => totals)
  const input = {
    systemPrompt: 'Use the available tools.',
    messages: [{ role: 'user' as const, content: '检查空格处理' }],
    maxOutputTokens: 12000,
    tools: ['read_file', 'glob_files', 'run_command'].map((name) => ({
      type: 'function' as const,
      function: { name, description: 'Check', parameters: { type: 'object' } },
    })),
  }
  const projectActions = {
    ...input,
    tools: ['read_command', 'run_test_plan', 'run_command', 'call_mcp', 'delegate_task'].map((name) => ({
      type: 'function' as const,
      function: { name, description: 'Review', parameters: { type: 'object' } },
    })),
  }
  const handoff = trialNativeProvider(raw, () => totals, 'handoff')
  const selectable = (value: string) =>
    (JSON.parse(value).tools ?? []).map((t: { function: { name: string } }) => t.function.name)
  expect(selectable(handoff.serializeNativeRequest!(projectActions))).toEqual(['read_command', 'run_test_plan'])
  expect(
    selectable(trialNativeProvider(raw, () => totals, 'collaboration').serializeNativeRequest!(projectActions)),
  ).toEqual([])
  expect(
    selectable(handoff.serializeNativeRequest!({ ...projectActions, tools: projectActions.tools.slice(2) })),
  ).toEqual([])
  const measured = provider.serializeNativeRequest!(input)
  expect(measured).not.toContain('run_command')
  expect(measured).toContain('glob_files')
  expect(input.tools).toHaveLength(3)
  expect(JSON.parse(measured).max_tokens).toBe(3072)
  expect(provider.resolveRequestPolicy!({}).dispatchRemaining).toEqual({
    calls: 13,
    bytes: 530360,
    previousBytes: 35000,
  })
  await provider.completeNativeConversation!(input)
  expect(dispatched).toEqual(measured)
  totals.requestBytes += Buffer.byteLength(dispatched)
  totals.calls++
  expect(provider.resolveRequestPolicy!({ maxOutputTokens: 512 })).toMatchObject({
    maxOutputTokens: 512,
    dispatchRemaining: { calls: 12, bytes: 530360 - Buffer.byteLength(dispatched) },
  })
  const small = trialNativeProvider(raw)
  expect(small.serializeNativeRequest!(input)).not.toContain('glob_files')
  expect(small.resolveRequestPolicy!({}).dispatchRemaining).toBeUndefined()
  expect(JSON.parse(small.serializeNativeRequest!(input)).max_tokens).toBe(1536)
})

it('classifies a local request cap before any model dispatch without inferring charges for network errors', async () => {
  const { trialNativeProvider, checkTrialDispatch } = await import('./harness-trial-budget.mts')
  const { createOpenAiCompatibleAgentProvider } = await import('../packages/shared/src/index')
  let reason = ''
  let sends = 0
  const raw = createOpenAiCompatibleAgentProvider({
    id: 'deepseek',
    model: 'deepseek-flash',
    baseUrl: 'https://api.deepseek.com',
    apiKey: 'fixture',
    thinking: { mode: 'disabled' },
    fetcher: async () => {
      checkTrialDispatch(reason)
      sends++
      throw new Error('Transport outcome unknown')
    },
  })
  const input = { systemPrompt: 'Assist', messages: [{ role: 'user' as const, content: 'Hello' }], tools: [] }
  const run = trialNativeProvider(raw, () => ({ calls: 1, requestBytes: 2000, previousBytes: 2000 }))
  for (reason of ['wire-cap', 'model-call-cap', 'outbound-review', 'projection-mismatch']) {
    await expect(run.completeNativeConversation!(input)).rejects.toMatchObject({
      billingState: 'not_incurred',
      deliveryState: 'not_sent',
      retryable: false,
      sanitizedCause: 'trial_dispatch_denied',
    })
  }
  expect(sends).toBe(0)
  reason = ''
  await expect(run.completeNativeConversation!(input)).rejects.toMatchObject({
    deliveryState: 'possibly_delivered',
    billingState: 'unknown',
  })
  expect(sends).toBe(1)
})

it('records empty searches from actual matched tool pairs without exposing queries or counting prompts', async () => {
  const { searchOutcomes } = await import('./harness-trial-budget.mts')
  const glob = (id: string, pattern: string) => ({
    id,
    type: 'function' as const,
    function: { name: 'glob_files', arguments: JSON.stringify({ pattern }) },
  })
  const observations = searchOutcomes([
    {
      role: 'assistant',
      content: null,
      tool_calls: [glob('a', '**/*secret.test.ts'), glob('b', '**/secret.json'), glob('c', '*.ts'), glob('d', '*.log')],
    },
    { role: 'tool', tool_call_id: 'b', content: '{"totalFiles":1}' },
    {
      role: 'tool',
      tool_call_id: 'a',
      content: '{"totalFiles":0,"emptyReason":"no_matching_files","visibleScope":{"testOrFixturePaths":0}}',
    },
    { role: 'tool', tool_call_id: 'c', content: '{"error":"private"}' },
    { role: 'user', content: '{"totalFiles":0,"emptyReason":"no_matching_files"}' },
    { role: 'tool', tool_call_id: 'other', content: '{"totalFiles":1}' },
  ])
  expect(observations).toEqual({ patterns: 3, empty: 1, emptyTestNames: 1, noExamples: 1, matched: 1, unknown: 1 })
})

it('keeps trial errors recognizable across the actual tsx command line module boundary', async () => {
  const { execFileSync } = await import('node:child_process')
  const program = `
    import assert from 'node:assert/strict'
    import { AgentProviderRequestError } from './packages/shared/src/index.ts'
    import { checkTrialDispatch } from './scripts/harness-trial-budget.mts'
    assert.throws(()=>checkTrialDispatch('wire-cap'), error =>
      error instanceof AgentProviderRequestError && error.deliveryState==='not_sent' && error.billingState==='not_incurred')
  `
  execFileSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', program], {
    env: { PATH: process.env.PATH },
    timeout: 10000,
    stdio: 'pipe',
  })
})
