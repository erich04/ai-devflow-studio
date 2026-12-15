// @vitest-environment node
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { childPrompt, delegatedTestGuidance } from './native-coding-delegation'
import type { NativeCodingSession } from './native-coding-session'
import { codingHarnessFixture, codingToolReply } from './native-coding-test-fixture'

type Fixture = Awaited<ReturnType<typeof codingHarnessFixture>>
async function close(f: Fixture) {
  await f.executor.shutdown()
  await f.store.close()
  await rm(f.root, { recursive: true, force: true })
}

const task = {
  title: 'Trace a setting',
  prompt: 'Check value.ts',
  mode: 'read_only',
  paths: [],
  maxTokens: 2000,
  maxCostUsd: 0.2,
}

it('gives an explorer only the delegated question, never the root brief, memory, parent tools or private tests', async () => {
  let n = 0
  const seen: string[] = []
  let tools: string[] = []
  const f = await codingHarnessFixture(
    async (request) => {
      const reply = (name: string, args: unknown) => codingToolReply('call-' + ++n, name, args)
      const results = request.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
      if (request.messages[0]?.content?.includes('rootObjective')) {
        seen.push(JSON.stringify(request.messages))
        tools = request.tools.map((t) => t.function.name)
        if (!results.length) return reply('read_file', { path: 'value.ts' })
        return reply('report_findings', { summary: 'The setting is one.', sources: ['value.ts'] })
      }
      if (!results.length) return reply('delegate_task', task)
      if (!results.at(-1).findings) return reply('await_task', { codingRunId: results[0].codingRunId })
      return reply('propose_changeset', { summary: 'Checked' })
    },
    undefined,
    {},
    undefined,
    {
      userInstruction: 'Inspect value. private-root-instruction',
      memoryContext: [{ id: 'pm-a', revision: 1, statement: 'private-root-memory' }],
    },
  )
  try {
    await f.authorize()
    await f.executor.settled('coding')
    const parent = (await f.get()).snapshot
    expect(parent.status).toBe('review')
    expect(seen).toHaveLength(2)
    expect(seen.join('')).not.toContain('private-root-')
    expect(seen[0]).toContain(task.prompt)
    expect(tools).toContain('report_findings')
    for (const name of [
      'read_source',
      'delegate_task',
      'read_skill',
      'call_mcp',
      'web_search',
      'run_command',
      'run_test_plan',
      'write_file',
      'memory_search',
      'propose_changeset',
    ])
      expect(tools).not.toContain(name)
    expect(parent.children[0]).toMatchObject({
      role: 'explorer',
      state: 'included',
      attempts: 2,
      inputTokens: 20,
      outputTokens: 10,
      maxTokens: 2000,
      maxCostUsd: 0.2,
      costUsd: null,
    })
    const child = await f.store.getNativeCodingSession('native-' + parent.children[0]!.id)
    expect(child?.binding?.context.brief.prompt).not.toContain('private-root-')
    expect(child?.binding?.context.upstreamArtifacts).toEqual([])
    expect(child?.binding?.approvedVerification).toBeUndefined()
    expect(child?.toolReceipts.at(-1)?.result).toMatchObject({
      role: 'explorer',
      sources: [{ path: 'value.ts', hash: expect.stringMatching(/^[a-f0-9]{64}$/) }],
    })
  } finally {
    await close(f)
  }
}, 20000)

it('excludes a stale verifier report when the parent has edited the candidate during the investigation', async () => {
  let n = 0
  const f = await codingHarnessFixture(async (request) => {
    const reply = (name: string, args: unknown) => codingToolReply('stale-' + ++n, name, args)
    const results = request.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
    if (request.messages[0]?.content?.includes('rootObjectiveVersion'))
      return !results.length
        ? reply('read_file', { path: 'value.ts' })
        : reply('report_findings', { summary: 'value is one', sources: ['value.ts'] })
    if (!results.length) return reply('delegate_task', { ...task, role: 'verifier' })
    if (results.length === 1) return reply('read_file', { path: 'value.ts' })
    if (results.length === 2)
      return reply('write_file', {
        path: 'value.ts',
        expectedHash: results[1].hash,
        content: 'export const value = 2\n',
      })
    if (results.length === 3) return reply('await_task', { codingRunId: results[0].codingRunId })
    return reply('propose_changeset', { summary: 'Did not rely on stale data' })
  })
  try {
    await f.authorize()
    await f.executor.settled('coding')
    const snapshot = (await f.get()).snapshot
    expect(snapshot.status).toBe('review')
    expect(snapshot.children[0]).toMatchObject({ role: 'verifier', state: 'excluded', stale: true })
    const receipt = (await f.store.getNativeCodingSession('native-coding'))!.toolReceipts.find(
      (r) => r.name === 'await_task',
    )!
    expect(receipt.result).toMatchObject({ stale: true })
    expect(JSON.stringify(receipt.result)).not.toContain('value is one')
  } finally {
    await close(f)
  }
}, 20000)

it('confines a public test author to new test files and keeps private acceptance independent', async () => {
  let n = 0
  const paths = ['value.test.ts']
  const seen: string[] = []
  const f = await codingHarnessFixture(async (request) => {
    const reply = (name: string, args: unknown) => codingToolReply('tests-' + ++n, name, args)
    const results = request.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
    if (request.messages[0]?.content?.includes('rootObjectiveVersion')) {
      if (!seen.length) seen.push(...request.tools.map((t) => t.function.name))
      if (!results.length) return reply('write_file', { path: 'value.ts', expectedHash: '', content: 'forbidden' })
      if (results.length === 1)
        return reply('write_file', {
          path: paths[0],
          expectedHash: '',
          content: "import assert from 'node:assert/strict'\nimport {value} from './value'\nassert.equal(value,1)\n",
        })
      return reply('propose_changeset', { summary: 'Public regression' })
    }
    if (!results.length) return reply('delegate_task', { ...task, mode: 'isolated_coding', role: 'test_author', paths })
    if (results.length === 1) return reply('await_task', { codingRunId: results[0].codingRunId })
    if (results.length === 2 || results.length === 3)
      return reply('merge_task', {
        codingRunId: results[0].codingRunId,
        childChangeSetId: results[1].revision?.id,
        expectedParentRevision: results[0].baseDigest,
      })
    if (results.length === 4) return reply('cancel_task', { codingRunId: results[0].codingRunId })
    return reply('propose_changeset', { summary: 'Merge the new regression only' })
  })
  try {
    await f.authorize()
    await f.executor.settled('coding')
    const snapshot = (await f.get()).snapshot
    expect(snapshot.status).toBe('review')
    expect(snapshot.children[0]).toMatchObject({
      role: 'test_author',
      state: 'included',
      mergedChangeSetId: expect.any(String),
    })
    expect(snapshot.revision!.files.map((item) => item.path)).toEqual(paths)
    const root = (await f.store.getNativeCodingSession('native-coding'))!
    expect(root.toolReceipts[3]!.result).toMatchObject({
      alreadyMerged: true,
      parentRevision: (root.toolReceipts[2]!.result as { parentRevision: string }).parentRevision,
    })
    expect(root.toolReceipts[4]!.result).toMatchObject({ excluded: false, alreadyMerged: true })
    const included = (await f.get(snapshot.children[0]!.id)).snapshot
    expect(included.controlUnavailableReason).toContain('历史')
    await expect(
      f.executor.harness!.command(
        {
          protocolVersion: 2,
          type: 'cancel',
          codingRunId: included.codingRunId,
          commandId: 'inactive',
          expectedVersion: included.version,
        },
        async () => {},
      ),
    ).rejects.toThrow(/delegation is closed/i)
    const child = await f.store.getNativeCodingSession('native-' + snapshot.children[0]!.id)
    expect(child!.toolReceipts[0]!.result).toMatchObject({ error: expect.stringMatching(/outside delegated paths/i) })
    expect(seen).toContain('write_file')
    for (const tool of [
      'run_test_plan',
      'run_command',
      'delete_file',
      'rename_file',
      'delegate_task',
      'call_mcp',
      'submit_independent_checks',
    ])
      expect(seen).not.toContain(tool)
    expect(snapshot.independentVerification).toBeTruthy()
  } finally {
    await close(f)
  }
}, 20000)

it('actually overlaps three different read-only assignments and only collects host-confirmed file reads', async () => {
  let n = 0
  const roles = ['planner', 'explorer', 'memory_curator']
  const started = new Set<string>()
  let release!: () => void
  const barrier = new Promise<void>((r) => {
    release = r
  })
  let overlap = 0
  const f = await codingHarnessFixture(async (request) => {
    const reply = (name: string, args: unknown) => codingToolReply('branch-' + ++n, name, args)
    const results = request.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
    const first = request.messages[0]!.content!
    if (first.includes('rootObjectiveVersion')) {
      if (!results.length) {
        started.add(JSON.parse(first).role)
        if (started.size === 3) {
          overlap = started.size
          release()
        }
        await barrier
        return reply('report_findings', { summary: 'unread', sources: ['value.ts'] })
      }
      if (results.length === 1) return reply('read_file', { path: 'value.ts' })
      return reply('report_findings', { summary: 'grounded', sources: ['value.ts'] })
    }
    if (results.length < 3) return reply('delegate_task', { ...task, role: roles[results.length] })
    if (results.length < 6) return reply('await_task', { codingRunId: results[results.length - 3].codingRunId })
    return reply('propose_changeset', { summary: 'Used the reports without writing project memory' })
  })
  const fallback = setTimeout(release, 8000)
  try {
    await f.authorize()
    await f.executor.settled('coding')
    const snapshot = (await f.get()).snapshot
    expect(overlap).toBe(3)
    expect(snapshot.status).toBe('review')
    expect(snapshot.children.map((child) => child.role)).toEqual(roles)
    for (const item of snapshot.children) {
      expect(item).toMatchObject({ state: 'included', findings: { summary: 'grounded', sources: ['value.ts'] } })
      const child = (await f.store.getNativeCodingSession('native-' + item.id))!
      expect(child.toolReceipts[0]?.result).toMatchObject({ error: expect.stringContaining('Read each cited source') })
      expect(child.toolReceipts.map((r) => r.name)).toEqual(['report_findings', 'read_file', 'report_findings'])
      expect(child.taskBudget?.parentTaskId).toBe(child.taskBudget?.rootId)
    }
  } finally {
    clearTimeout(fallback)
    release()
    await close(f)
  }
}, 25000)

it('rejects forged combinations of roles, modes or test destinations and keeps legacy modes scoped', async () => {
  const { delegatedScope, childToolAllowed, childWriteAllowed } = await import('./native-coding-delegation')
  const author = { ...task, role: 'test_author', mode: 'isolated_coding', paths: ['src/model.test.ts'] }
  for (const bad of [
    { ...task, role: 'reviewer' },
    { ...task, role: 'developer' },
    { ...task, role: 'other' },
    { ...author, role: 'planner' },
    { ...author, mode: 'read_only' },
    ...['src', 'src/model.ts', '.env/x.test.ts', '../test_a.py', 'a/*_test.go'].map((path) => ({
      ...author,
      paths: [path],
    })),
  ])
    expect(() => delegatedScope(bad)).toThrow()
  const scope = delegatedScope(author)
  expect(childToolAllowed(scope, 'run_test_plan')).toBe(false)
  expect(childToolAllowed(scope, 'new_tool')).toBe(false)
  expect(
    childWriteAllowed(scope, 'src/model.test.ts', {
      files: [{ path: 'src/model.test.ts' }],
    } as import('./coding-candidate-workspace').CodingManifest),
  ).toBe(false)
  expect(delegatedScope(task).role).toBe('explorer')
  expect(delegatedScope({ ...author, role: undefined }).role).toBe('developer')
})

it('does not mistake a read outside the file or binary metadata for source evidence', async () => {
  const { observedSource } = await import('./native-coding-delegation')
  const { codingDigest } = await import('./coding-candidate-workspace')
  const check = (text: string, fields: Record<string, unknown>) => {
    const hash = codingDigest(text)
    const session = {
      objectiveVersion: 1,
      toolReceipts: [
        {
          status: 'completed',
          effect: 'read',
          name: fields.ranges ? 'read_ranges' : 'read_file',
          input: { path: 'x' },
          objectiveVersion: 1,
          result: { path: 'x', hash, ...fields },
        },
      ],
    } as unknown as import('./native-coding-session').NativeCodingSession
    return observedSource(session, 'x', hash)
  }
  expect(check('text', { content: '', startLine: 42 })).toBe(false)
  expect(check('text', { ranges: [{ content: '', startLine: 88 }] })).toBe(false)
  expect(check('text', { ranges: [{ content: 'text', startLine: 1 }] })).toBe(true)
  for (const extra of [{ error: 'blocked' }, { denied: true }, { executed: false }]) {
    expect(check('text', { content: 'text', ...extra })).toBe(false)
  }
  expect(check('binary', { binary: true })).toBe(false)
  expect(check('', { content: '', startLine: 1 })).toBe(true)
  expect(check('', { content: '', startLine: 2 })).toBe(false)
})

it('steers a worker out of a repeated denied edit after its own file is ready', async () => {
  let n = 0,
    menu: string[] = [],
    prompt = ''
  const f = await codingHarnessFixture(async (req) => {
    const reply = (name: string, args: unknown) => codingToolReply('return-' + ++n, name, args)
    const results = req.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
    if (req.messages[0]?.content?.includes('"rootObjectiveVersion"')) {
      if (!results.length) return reply('read_file', { path: 'value.ts' })
      if (results.length === 1)
        return reply('write_file', {
          path: 'value.ts',
          expectedHash: results[0].hash,
          content: 'export const value = 2\n',
        })
      if (results.length < 4)
        return reply('write_file', { path: 'mine.test.ts', expectedHash: '', content: 'should never be written' })
      menu = req.tools.map((t) => t.function.name)
      prompt = req.systemPrompt
      return reply('propose_changeset', { summary: 'Only changed value.ts' })
    }
    if (!results.length)
      return reply('delegate_task', { ...task, mode: 'isolated_coding', role: 'developer', paths: ['value.ts'] })
    if (results.length === 1) return reply('await_task', { codingRunId: results[0].codingRunId })
    if (results.length === 2)
      return reply('merge_task', {
        codingRunId: results[0].codingRunId,
        childChangeSetId: results[1].revision!.id,
        expectedParentRevision: results[0].baseDigest,
      })
    return reply('propose_changeset', { summary: 'Only the scoped change' })
  })
  try {
    await f.authorize()
    await f.executor.settled('coding')
    expect(menu).not.toContain('write_file')
    expect(menu).toContain('propose_changeset')
    expect(menu).toContain('report_blocked')
    expect(prompt).toContain('writablePaths')
    expect((await f.get()).snapshot.revision!.files.map((f) => f.path)).toEqual(['value.ts'])
  } finally {
    await close(f)
  }
}, 20000)

it('shows the actual assertion after the test header in a default command page and honors an explicit short page', async () => {
  let turn = 0
  const f = await codingHarnessFixture(async () => {
    if (++turn === 1) return codingToolReply('run', 'run_test_plan', {})
    if (turn === 2) return codingToolReply('short', 'read_command', { id: 'native-coding:run', limit: 64 })
    if (turn === 3) return codingToolReply('usual', 'read_command', { id: 'native-coding:run' })
    return codingToolReply('stop', 'report_blocked', { reason: 'Review failed assertion' })
  }, "node -e \"for(let i=0;i<20;i++)console.log('checking example',i);console.log('expected 64 received 63');process.exit(1)\"")
  try {
    await f.authorize()
    await f.executor.settled('coding')
    const { toolReceipts } = (await f.store.getNativeCodingSession('native-coding'))!
    const [short, usual] = toolReceipts.filter((t) => t.name === 'read_command').map((t) => t.result)
    expect(short).toMatchObject({ nextOffset: expect.any(Number) })
    expect(short).not.toMatchObject({ output: expect.stringContaining('expected 64') })
    expect(usual).toMatchObject({
      receipt: { status: 'failed' },
      output: expect.stringContaining('expected 64 received 63'),
      nextOffset: null,
    })
  } finally {
    await close(f)
  }
}, 20000)

it('attributes public test feedback to a merged child and never treats its assertion as a private acceptance rule', async () => {
  let turn = 0
  const observed: string[] = []
  const f = await codingHarnessFixture(async (req) => {
    const reply = (name: string, input: unknown) => codingToolReply('diagnose-' + ++turn, name, input)
    const results = req.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
    if (req.messages[0]?.content?.includes('rootObjectiveVersion')) {
      if (!results.length)
        return reply('write_file', {
          path: 'value.test.mjs',
          expectedHash: '',
          content: 'throw Error("bad assertion")\n',
        })
      return reply('propose_changeset', { summary: 'child arbitrary content not a trusted claim' })
    }
    observed.push(JSON.stringify(req.messages.at(-1)?.content))
    if (!results.length)
      return reply('delegate_task', {
        ...task,
        role: 'test_author',
        mode: 'isolated_coding',
        paths: ['value.test.mjs'],
      })
    if (results.length === 1) return reply('await_task', { codingRunId: results[0].codingRunId })
    if (results.length === 2)
      return reply('merge_task', {
        codingRunId: results[0].codingRunId,
        childChangeSetId: results[1].revision.id,
        expectedParentRevision: results[0].baseDigest,
      })
    if (results.length === 3) return reply('run_test_plan', {})
    if (results.length === 4) return reply('read_command', { id: results[3].id })
    return reply('report_blocked', { reason: 'Review generated assertion' })
  }, 'node value.test.mjs')
  try {
    await f.authorize()
    await f.executor.settled('coding')
    expect(observed[2]).not.toContain('delegatedTests')
    expect(observed[3]).toContain('delegatedTests')
    expect(observed.at(-1)).toContain('value.test.mjs')
    expect(observed.at(-1)).toContain('failedPlans')
    expect(observed.at(-1)).toContain('Check the assertion')
    expect(observed.at(-1)).not.toContain('child arbitrary')
  } finally {
    await close(f)
  }
}, 20000)

it('only gives the small Node suite suggestion to authors using the Node test runner', () => {
  const scope = { role: 'test_author' as const, mode: 'isolated_coding' as const, paths: ['auth.test.mjs'] }
  const node = 'node --test auth.test.mjs'
  const actual = childPrompt(scope, node)
  expect(actual).toContain('2–6')
  expect(actual).toContain('stable, unique name')
  expect(childPrompt({ ...scope, role: 'developer' }, node)).not.toContain('2–6')
  expect(childPrompt(scope, 'pnpm test')).not.toContain('2–6')
  expect(childPrompt(scope)).not.toContain('2–6')
})

it.each([0, 1])(
  'can wait for a short project test, exposing only a bounded failure page, exit %i',
  async (exit) => {
    let step = 0
    const f = await codingHarnessFixture(
      async () => {
        if (++step === 1) return codingToolReply('one', 'run_test_plan', { waitMs: 5000 })
        return codingToolReply('done', 'report_blocked', { reason: 'Record outcome' })
      },
      "node -e \"console.log('expectation diagnostic',process.cwd());console.log('z'.repeat(5000));process.exit(" +
        exit +
        ')"',
    )
    try {
      await f.authorize()
      await f.executor.settled('coding')
      const saved = (await f.store.getNativeCodingSession('native-coding'))!
      const command = saved.toolReceipts.find((t) => t.name === 'run_test_plan')!
      expect(command.result).toMatchObject({
        id: 'native-coding:one',
        status: exit ? 'failed' : 'passed',
        exitCode: exit,
      })
      expect(JSON.stringify(command.result)).not.toContain(f.root)
      if (exit) {
        expect(command.result).toMatchObject({
          output: expect.stringContaining('expectation diagnostic'),
          nextOffset: expect.any(Number),
        })
        expect(Buffer.byteLength((command.result as { output: string }).output)).toBeLessThanOrEqual(4099)
      } else expect(command.result).not.toHaveProperty('output')
      expect(saved.toolReceipts.some((r) => r.name === 'read_command')).toBe(false)
    } finally {
      await close(f)
    }
  },
  20000,
)

it('invalidates a reported pass after a later edit and attributes a combined failure once', () => {
  const receipt = (name: string, id: string, input: object, result: object) => ({
    id,
    name,
    input,
    result,
    objectiveVersion: 1,
    status: 'completed',
  })
  const session = {
    id: 'parent',
    objectiveVersion: 1,
    children: [{ codingRunId: 'author', state: 'included', mergedChangeSetId: 'child' }],
    toolReceipts: [
      receipt(
        'merge_task',
        'one',
        { codingRunId: 'author' },
        { role: 'test_author', childChangeSetId: 'child', changedPaths: ['a.test.mjs'] },
      ),
      receipt('run_test_plan', 'two', { waitMs: 5000 }, { id: 'parent:two', status: 'failed' }),
      receipt('read_command', 'three', { id: 'parent:two' }, { receipt: { id: 'parent:two', status: 'failed' } }),
    ],
  } as unknown as NativeCodingSession
  expect(delegatedTestGuidance(session)?.failedPlans).toBe(1)
  session.toolReceipts.push(
    receipt(
      'run_test_plan',
      'four',
      { waitMs: 5000 },
      { id: 'parent:four', status: 'passed' },
    ) as NativeCodingSession['toolReceipts'][number],
  )
  expect(delegatedTestGuidance(session)?.instruction).toContain('propose')
  session.toolReceipts.push(
    receipt(
      'apply_patch',
      'five',
      { path: 'a.test.mjs' },
      { changedPaths: ['a.test.mjs'] },
    ) as NativeCodingSession['toolReceipts'][number],
  )
  expect(delegatedTestGuidance(session)?.instruction).not.toContain('passed')
  expect(delegatedTestGuidance(session)?.instruction).toContain('waitMs')
})
