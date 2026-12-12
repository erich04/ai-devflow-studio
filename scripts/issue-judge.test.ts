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
