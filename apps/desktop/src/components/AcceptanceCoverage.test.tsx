import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { proposeNodeExamples, type ApprovedCriteria, type TestEvidence } from '@ai-devflow/shared'
import { acceptanceTraceFixture } from '@ai-devflow/shared/fixtures'
import { AcceptanceCoverage, AcceptanceSummary } from './AcceptanceCoverage'

const hash = (char: string) => char.repeat(64)
const approval: ApprovedCriteria = {
  runId: 'colors', projectId: 'demo', revision: 2, revisionDigest: hash('f'), artifactId: 'v2',
  generatedAt: '2026-11-10T09:00:00.000Z', nodeIds: ['test'],
  items: [
    { id: 'AC-1', text: 'Return Green on desktop.', digest: hash('1') },
    { id: 'AC-2', text: 'Keep the web default.', digest: hash('2') },
    { id: 'AC-3', text: 'Check legibility.', digest: hash('3') },
  ],
}
const tested: TestEvidence = {
  id: 'test-colors', projectId: 'demo', runId: 'colors', nodeId: 'test',
  command: 'npm test', cwd: 'repo', status: 'passed', exitCode: 0, durationMs: 200, stdout: '', stderr: '',
  summary: 'Done', redacted: true, createdAt: '2026-11-10T09:30:00.000Z', sourceCommitSha: '1'.repeat(40),
  sourceTree: { digest: hash('2') },
  execution: {
    mode: 'container', network: 'none', snapshotDigest: hash('a'), planDigest: hash('b'),
    acceptance: {
      status: 'passed', baseCommitSha: '0'.repeat(40), baselineDigest: hash('c'), candidateDigest: hash('d'),
      planDigest: hash('e'), criteria: [{ id: 'desktop', digest: hash('1') }, { id: 'web', digest: hash('2') }],
      cases: [
        { id: 'desktop.1', criterionId: 'desktop', kind: 'change', baseline: 'matched', candidate: 'passed' },
        { id: 'web.1', criterionId: 'web', kind: 'regression', baseline: 'matched', candidate: 'passed' },
      ],
    },
  },
}
const change = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } })
const click = (label: string) => fireEvent.click(screen.getByText(label))
const read = () => JSON.parse((screen.getByLabelText('brief.json') as HTMLTextAreaElement).value)
function startDraft() {
  render(<AcceptanceSummary approval={approval} freshness={{}} />)
  click('起草 Node 命令行用例')
  change('入口文件', 'color.cjs')
  change('输入输出约定', 'Return one color per line.')
  change('AC-1 验收方式', 'change')
  change('AC-1 参数', '["desktop"]')
  change('AC-1 预期输出', 'Green')
}

it('counts only applicable examples and separates the published commit from the current tree', () => {
  const props = { approval, evidence: tested }
  const { rerender } = render(<AcceptanceSummary {...props} freshness={{ 'test-colors': 'current' }} />)
  const panel = screen.getByTestId('acceptance-coverage')
  expect(within(panel).getByText('2/3 条有用例通过')).toBeTruthy()
  expect(panel.textContent).toMatch(/desktop\.1.*变更.*基线符合.*新版本通过/)
  expect(panel.textContent).toMatch(/web\.1.*回归/)
  expect(screen.getByText('待人工核对')).toBeTruthy()
  rerender(<AcceptanceSummary {...props} freshness={{ 'test-colors': 'stale' }} />)
  expect(screen.getByText('0/3 条有用例通过')).toBeTruthy()
  expect(screen.getAllByText('源码已变，需复测')).toHaveLength(2)
  rerender(<AcceptanceSummary {...props} freshness={{}} />)
  expect(screen.getAllByText('适用性待核实')).toHaveLength(2)
  rerender(<AcceptanceSummary {...props} freshness={{}} published />)
  expect(screen.getByText('2/3 条有用例通过')).toBeTruthy()
  expect(panel.textContent).toContain('交付提交 111111111111')
})

it('opens the delivered checklist, distinguishes uncovered criteria and links to the recorded test', () => {
  const visits: string[] = []
  const props = { approval, evidence: tested, freshness: {}, published: true, onOpenEvidence: (nodeId: string) => visits.push(nodeId) }
  const { rerender } = render(<AcceptanceSummary {...props} />)
  const panel = screen.getByTestId('acceptance-coverage')
  expect(panel).toHaveAttribute('open')
  expect(within(panel).getByText('还有 1 条需人工核对')).toBeVisible()
  fireEvent.click(within(panel).getByRole('button', { name: '只看需核对项' }))
  expect(within(panel).getByText('Check legibility.')).toBeVisible()
  expect(within(panel).queryByText('Return Green on desktop.')).toBeNull()
  expect(within(panel).getByText(/没有唯一对应的自动验证/)).toBeVisible()
  fireEvent.click(within(panel).getByRole('button', { name: '查看测试步骤' }))
  expect(visits).toEqual(['test'])
  rerender(<AcceptanceSummary {...props} evidence={undefined} />)
  expect(within(panel).getByText('还有 3 条需人工核对')).toBeVisible()
  expect(within(panel).queryByRole('button', { name: '查看测试步骤' })).toBeNull()
})

it('exports a validated local brief with explicit line endings, exact approved text and no unrelated criteria', async () => {
  startDraft()
  change('其他源文件', 'lib/palette.js')
  change('AC-2 验收方式', 'regression')
  change('AC-2 参数', '["web"]')
  change('AC-2 预期输出', 'Blue')
  fireEvent.click(screen.getByLabelText('AC-2 末尾加换行'))
  click('生成测试简报')
  const value = read()
  expect(value).toEqual({
    version: 1, entry: 'color.cjs', files: ['color.cjs', 'lib/palette.js'], contract: 'Return one color per line.',
    criteria: [
      { id: 'AC-1', requirement: approval.items[0]!.text, kind: 'change', examples: [{ argv: ['desktop'], after: 'Green\n' }] },
      { id: 'AC-2', requirement: approval.items[1]!.text, kind: 'regression', examples: [{ argv: ['web'], after: 'Blue' }] },
    ],
  })
  await expect(proposeNodeExamples(value)).resolves.toMatchObject({ criteria: value.criteria })
  change('AC-2 参数', '["desktop"]')
  expect(screen.queryByLabelText('brief.json')).toBeNull()
  click('生成测试简报')
  expect(screen.getByRole('alert').textContent).toContain('重复')
})

it('never suggests or sends examples in the editor and only hands off explicitly selected missing cases', async () => {
  startDraft()
  change('AC-1 参数', '["unterminated')
  click('生成测试简报')
  expect(screen.getByRole('alert').textContent).toContain('AC-1')
  fireEvent.click(screen.getByLabelText('AC-1 留给模型起草'))
  click('生成测试简报')
  const value = read()
  expect(value.criteria[0]).not.toHaveProperty('examples')
  await expect(proposeNodeExamples(value)).rejects.toThrow(/explicitly enable/)
  expect(screen.getByText(/--deepseek/)).toBeTruthy()
  change('入口文件', '../unsafe.js')
  click('生成测试简报')
  expect(screen.queryByLabelText('brief.json')).toBeNull()
  change('入口文件', 'ok.js')
  change('输入输出约定', 'token=' + 'sk-' + 'b'.repeat(48))
  click('生成测试简报')
  expect(screen.getByRole('alert').textContent).toContain('敏感')
  expect(screen.queryByLabelText('brief.json')).toBeNull()
})

it('labels V3 checks separately, including partially exercised criteria and stale historical evidence', () => {
  const evidence = { ...tested }
  delete evidence.execution
  delete evidence.sourceCommitSha
  evidence.codingVerification = {
    schemaVersion: 1, executionLocation: 'private_verification', revisionDigest: hash('5'), productDigest: hash('a'),
    testPlanDigest: hash('2'), environmentDigest: hash('c'), deliveryAfter: hash('a'), verificationBefore: hash('a'), verificationAfter: hash('a'),
    independent: {
      approvalId: 'v2', approvalDigest: approval.revisionDigest, confirmedRevision: hash('5'), planDigest: hash('f'), framework: 'vitest',
      criteria: [
        { digest: hash('1'), checks: [3, 4], contextOnly: 0 },
        { digest: hash('2'), checks: [1], contextOnly: 1 },
        { digest: hash('3'), checks: [2], contextOnly: 0 },
      ],
    },
  }
  const { rerender } = render(<AcceptanceSummary approval={approval} evidence={evidence} freshness={{ 'test-colors': 'current' }} />)
  const panel = screen.getByTestId('acceptance-coverage')
  expect(panel.textContent).toContain('2/3 条有用例通过')
  expect(panel.textContent).toContain('V3 · Vitest 独立检查 3、4 通过')
  expect(panel.textContent).toContain('1 段仅作背景')
  expect(panel.textContent).not.toContain('基线符合')
  rerender(<AcceptanceSummary approval={approval} evidence={evidence} freshness={{ 'test-colors': 'stale' }} />)
  expect(panel.textContent).toContain('0/3 条有用例通过')
  expect(screen.getAllByText('源码已变，需复测')).toHaveLength(2)
})

it('lets one check expect a nonzero command outcome and rejects runtime statuses and secrets', () => {
  startDraft()
  change('AC-1 参数', '[]')
  change('AC-1 预期输出', '')
  fireEvent.click(screen.getByLabelText('AC-1 末尾加换行'))
  change('AC-1 退出码', '2')
  change('AC-1 标准错误', 'Missing label')
  fireEvent.click(screen.getByLabelText('AC-1 错误末尾加换行'))
  click('生成测试简报')
  expect(read().criteria[0].examples).toEqual([{ argv: [], after: { stdout:'', stderr:'Missing label\n', exitCode:2 } }])
  for (const invalid of ['125', '137', '1e2', '-1', '']) {
    change('AC-1 退出码', invalid)
    click('生成测试简报')
    expect(screen.getByRole('alert')).toHaveTextContent('0 到 124')
    expect(screen.queryByLabelText('brief.json')).toBeNull()
  }
  change('AC-1 退出码', '1')
  change('AC-1 标准错误', 'Authorization: Bearer sk-' + 's'.repeat(36))
  click('生成测试简报')
  expect(screen.getByRole('alert')).toHaveTextContent('敏感')
  expect(screen.queryByLabelText('brief.json')).toBeNull()
})

it('keeps manually entered examples private when specifying a separate list of model inputs', () => {
  startDraft()
  fireEvent.click(screen.getByLabelText('AC-1 留给模型起草'))
  change('AC-1 指定参数', '["--unknown"]\n[""]')
  click('生成测试简报')
  expect(read().criteria[0].requiredArgv).toEqual([['--unknown'], ['']])
  expect(read().criteria[0]).not.toHaveProperty('examples')
  change('AC-1 指定参数', '[]\ninvalid')
  click('生成测试简报')
  expect(screen.getByRole('alert').textContent).toContain('AC-1.2')
  expect(screen.queryByLabelText('brief.json')).toBeNull()
  fireEvent.click(screen.getByLabelText('AC-1 留给模型起草'))
  click('生成测试简报')
  expect(read().criteria[0]).not.toHaveProperty('requiredArgv')
  expect(read().criteria[0].examples[0].argv).toEqual(['desktop'])
})

it('retains an unsaved brief through unrelated event updates and immediately hides an invalidated approval', async () => {
  const { run, artifacts, approval } = await acceptanceTraceFixture()
  const props = { run, artifacts, tests:[], freshness:{}, build:undefined, delivery:undefined }
  const { rerender } = render(<AcceptanceCoverage {...props} />)
  await screen.findByText(/验收标准与用例/)
  click('起草 Node 命令行用例')
  change('入口文件', 'keep-me.cjs')
  const updated = structuredClone(props)
  updated.run.nodes[0]!.subtitle = 'Updated progress'
  updated.artifacts.push({ ...approval, id:'another-draft', title:'Other draft' })
  rerender(<AcceptanceCoverage {...updated} />)
  expect(screen.getByLabelText('入口文件')).toHaveValue('keep-me.cjs')

  const altered = structuredClone(updated)
  altered.artifacts.find(item => item.id === approval.id)!.clarificationRevision!.acceptanceCriteria[0] = 'Tampered.'
  rerender(<AcceptanceCoverage {...altered} />)
  expect(screen.queryByLabelText('入口文件')).toBeNull()
  expect(await screen.findByText(/没有可核对的已批准验收标准/)).toBeVisible()
  rerender(<AcceptanceCoverage {...props} />)
  await screen.findByText(/验收标准与用例/)
  expect(screen.getByLabelText('入口文件')).toHaveValue('')
})

it('shows a synchronous manual check for legacy Gates and exposes no editor before approval', async () => {
  const { run, artifacts, approval } = await acceptanceTraceFixture()
  const props = { run, artifacts:artifacts.filter(x => x !== approval), tests:[], freshness:{}, build:undefined, delivery:undefined }
  const { rerender } = render(<AcceptanceCoverage {...props} />)
  expect(screen.getByText(/没有可核对的已批准验收标准/)).toBeVisible()
  const pending = structuredClone(run)
  pending.nodes.find(n => n.stage === 'clarify' && n.kind === 'gate')!.status = 'blocked'
  rerender(<AcceptanceCoverage {...props} run={pending} artifacts={artifacts} />)
  expect(screen.queryByText(/没有可核对|起草 Node/)).toBeNull()
})

it('reviews the exact base before offline execution, cancels and displays the draft separately from passing evidence', async () => {
  const run = vi.fn(async (input: { type: string }) => input.type === 'prepare' ? {
    type: 'preview', ticket: 'op', baseCommitSha: 'a'.repeat(40), caseCount: 1,
    imageDigest: 'b'.repeat(64), source: 'head',
  } : input.type === 'run' ? {
    type: 'draft', baseCommitSha: 'a'.repeat(40), planDigest: 'e'.repeat(64),
    json: JSON.stringify({ version: 1, entry: 'color.cjs', files: ['color.cjs'], criteria: [{
      id: 'AC-1', requirement: approval.items[0]!.text, examples: [{ argv: ['desktop'], before: 'Blue\n', after: 'Green\n' }],
    }] }),
  } : { type: 'cancelled' })
  vi.stubGlobal('aiDevFlowDesktop', { draftAcceptanceCases: run })
  try {
    startDraft()
    change('AC-1 参数', 'desktop')
    click('生成测试简报')
    expect(screen.getByLabelText('brief.json')).not.toBeVisible()
    expect(screen.getByText(/corepack pnpm/)).not.toBeVisible()
    expect(run).not.toHaveBeenCalled()
    click('核对基线并起草')
    const modal = await screen.findByRole('dialog', { name: '核对断网执行范围' })
    expect(modal).toHaveTextContent('aaaaaaaaaaaa')
    expect(modal).toHaveTextContent('color.cjs')
    expect(modal).toHaveTextContent('desktop')
    expect(run.mock.calls.map(([q]) => q.type)).toEqual(['prepare'])
    click('返回检查')
    await waitFor(() => expect(run).toHaveBeenCalledWith({ type: 'cancel', ticket: 'op' }))
    click('核对基线并起草')
    fireEvent.click(await screen.findByRole('button', { name: '运行基线并生成草稿' }))
    const draft = await screen.findByRole('region', { name: '待人工复核的用例草稿' })
    expect(draft).toHaveTextContent('Blue')
    expect(draft).toHaveTextContent('Green')
    expect(draft).toHaveTextContent('AC-1.1')
    expect(within(draft).getByRole('link', { name: '下载用例草稿' })).toHaveAttribute('download', 'tests.draft.json')
    expect(run).toHaveBeenLastCalledWith({ type: 'run', ticket: 'op' })
    expect(screen.getByText('0/3 条有用例通过')).toBeTruthy()
    change('AC-1 预期输出', 'Orange')
    expect(screen.queryByRole('region', { name: '待人工复核的用例草稿' })).toBeNull()
    fireEvent.click(screen.getByLabelText('AC-1 留给模型起草'))
    click('生成测试简报')
    expect(screen.queryByRole('button', { name: '核对基线并起草' })).toBeNull()
    expect(screen.getByText(/--deepseek/)).not.toBeVisible()
  } finally { vi.unstubAllGlobals() }
})

it('keeps a general test case attached to its approved criterion and exports it without creating a pass', () => {
  const onDiscuss = vi.fn()
  const show = (subject: ApprovedCriteria) => <AcceptanceSummary approval={subject} freshness={{}} published onDiscuss={onDiscuss} />
  const { rerender } = render(show(approval))
  fireEvent.click(screen.getByRole('button', { name: '为 AC-3 起草用例' }))
  change('操作步骤或输入', 'GET /api/items?state=done')
  change('预期结果', '只返回已完成的任务。')
  change('未覆盖的情况', '没有覆盖组合筛选。')
  click('加入用例草稿')
  const list = screen.getByRole('region', { name: '本页用例草稿' })
  expect(list).toHaveTextContent('AC-3')
  expect(list).toHaveTextContent('只返回已完成的任务。')
  expect(list).toHaveTextContent('没有覆盖组合筛选。')
  expect(within(list).getByRole('link', { name: '下载用例清单' })).toHaveAttribute('download', 'test-cases-v2.md')
  expect(screen.getByText('0/3 条有用例通过')).toBeVisible()
  expect(onDiscuss).not.toHaveBeenCalled()
  fireEvent.click(within(list).getByRole('button', {name: '带到答疑'}))
  expect(onDiscuss).toHaveBeenCalledWith(expect.objectContaining({ excerpt: expect.stringContaining('GET /api/items') }))
  rerender(show({ ...approval, revisionDigest: hash('a'), revision: 3 }))
  expect(screen.queryByText(/GET \/api\/items/)).toBeNull()
})

it('does not expose sensitive manual test input through a draft or a discussion', () => {
  render(<AcceptanceSummary approval={approval} freshness={{}} published />)
  fireEvent.click(screen.getByRole('button', { name: '为 AC-1 起草用例' }))
  change('操作步骤或输入', 'Authorization: Bearer sk-' + 'S'.repeat(42))
  change('预期结果', 'OK')
  click('加入用例草稿')
  expect(screen.getByRole('alert')).toHaveTextContent('敏感')
  expect(screen.queryByRole('region', { name: '本页用例草稿' })).toBeNull()
})
