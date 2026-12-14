// @vitest-environment node
import { readFile, rm } from 'node:fs/promises'
import path from 'node:path'
import { expect, it, vi } from 'vitest'
import type { CodingHarnessCommand, CodingHarnessSnapshot } from '@ai-devflow/shared'
import { codingHarnessFixture, codingToolReply } from './native-coding-test-fixture'

type Fixture = Awaited<ReturnType<typeof codingHarnessFixture>>
async function command(
  f: Fixture,
  snapshot: CodingHarnessSnapshot,
  type: 'request_review' | 'approve' | 'reject',
  extra: Record<string, unknown> = {},
) {
  return f.executor.harness!.command(
    {
      protocolVersion: 2,
      codingRunId: 'coding',
      commandId: type + '-' + snapshot.version,
      expectedVersion: snapshot.version,
      type,
      revisionDigest: snapshot.revision!.digest,
      objectiveVersion: snapshot.objectiveVersion,
      ...extra,
    } as CodingHarnessCommand,
    async () => {},
  )
}
async function close(f: Fixture) {
  await f.executor.shutdown()
  await f.store.close()
  await rm(f.root, { recursive: true, force: true })
}

async function sample(verdict: 'ready' | 'changes_requested' | 'inconclusive' = 'ready') {
  let n = 0
  const reviewer: string[] = []
  let tools: string[] = []
  const f = await codingHarnessFixture(
    async (request) => {
      const reply = (name: string, args: unknown) => codingToolReply('call-' + ++n, name, args)
      const results = request.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
      if (request.messages[0]?.content?.includes('rootObjectiveVersion')) {
        reviewer.push(JSON.stringify(request.messages))
        tools = request.tools.map((t) => t.function.name)
        if (!results.length)
          return reply('report_findings', { summary: 'LGTM', verdict: 'ready', sources: ['value.ts'] })
        if (results.length === 1) return reply('inspect_diff', { path: 'value.ts' })
        return reply('report_findings', { summary: 'Check the new value.', verdict, sources: ['value.ts'] })
      }
      if (!results.length) return reply('read_file', { path: 'value.ts' })
      if (results.length === 1)
        return reply('write_file', {
          path: 'value.ts',
          expectedHash: results[0].hash,
          content: 'export const value = 2\n',
        })
      if (request.messages.some((m) => m.role === 'user' && m.content.includes('Check the new value.'))) {
        if (!results.some((r) => r.content?.includes('value = 2'))) return reply('read_file', { path: 'value.ts' })
        if (!results.some((r) => r.revision && r.changedPaths && r.revision !== results[1].revision))
          return reply('write_file', {
            path: 'value.ts',
            expectedHash: results.find((r) => r.content?.includes('value = 2')).hash,
            content: 'export const value = 3\n',
          })
      }
      return reply('propose_changeset', { summary: 'private-implementer-opinion' })
    },
    undefined,
    {},
    undefined,
    {
      userInstruction: 'Change value to two.',
      memoryContext: [{ id: 'pm-a', revision: 1, statement: 'private-root-memory' }],
    },
  )
  await f.authorize()
  await f.executor.settled('coding')
  return { f, reviewer, tools: () => tools, before: (await f.get()).snapshot }
}
async function collect(f: Fixture, before: CodingHarnessSnapshot) {
  const { snapshot } = await command(f, before, 'request_review')
  const child = snapshot.children.find((c) => c.id === snapshot.peerReview?.codingRunId)!
  await f.executor.settled(child.id)
  return (await f.get()).snapshot
}

it('binds a second agent to this frozen delta and requires actual diff receipts before a ready verdict', async () => {
  const { f, reviewer, tools, before } = await sample()
  try {
    expect(before.status).toBe('review')
    expect(before.children).toHaveLength(0)
    const snapshot = await collect(f, before)
    expect(reviewer).toHaveLength(3)
    expect(tools()).toContain('inspect_diff')
    for (const name of [
      'steer',
      'run_test_plan',
      'delegate_task',
      'write_file',
      'read_source',
      'memory_search',
      'request_user_input',
      'propose_changeset',
    ])
      expect(tools()).not.toContain(name)
    expect(reviewer.join('')).not.toMatch(/private-implementer-opinion|private-root-memory/)
    expect(reviewer[0]).toContain('Change value to two.')
    expect(reviewer[1]).toContain('inspect_diff')
    expect(reviewer[2]).toContain('value = 1')
    expect(reviewer[2]).toContain('value = 2')
    expect(snapshot.peerReview).toMatchObject({
      revisionDigest: before.revision!.digest,
      verdict: 'ready',
      summary: 'Check the new value.',
      sources: ['value.ts'],
    })
    expect(snapshot.cost.inputTokens).toBe((before.cost.inputTokens ?? 0) + 30)
    expect(snapshot.children[0]).toMatchObject({
      role: 'reviewer',
      attempts: 3,
      maxTokens: 10000,
      maxCostUsd: 0.25,
    })
    expect(await readFile(path.join(f.delivery, 'value.ts'), 'utf8')).toContain('value = 1')
    await expect(command(f, snapshot, 'request_review', { commandId: 'other' })).rejects.toThrow(/already/)
    const approved = await command(f, snapshot, 'approve')
    expect(approved.snapshot.status).toBe('completed')
    expect(approved.snapshot.peerReview?.decision).toBe('accepted')
  } finally {
    await close(f)
  }
}, 20000)

it('requires a reason to override a concern, and makes feedback available when returning the revision', async () => {
  const { f, before } = await sample('changes_requested')
  try {
    const snapshot = await collect(f, before)
    await expect(command(f, snapshot, 'approve')).rejects.toThrow(/review/i)
    await command(f, snapshot, 'reject')
    await f.executor.settled('coding')
    const updated = (await f.get()).snapshot
    expect(updated.status).toBe('review')
    expect(updated.revision?.digest).not.toBe(before.revision!.digest)
    expect(updated.revision?.files[0]?.diff).toContain('value = 3')
    expect(updated.peerReview).toBeUndefined()
    await expect(
      command(f, updated, 'request_review', { revisionDigest: before.revision!.digest }),
    ).rejects.toThrow(/stale/i)
    const next = await collect(f, updated)
    expect(next.peerReview?.revisionDigest).toBe(updated.revision?.digest)
    const override = await command(f, next, 'approve', {
      reviewOverride: 'I checked this edge case and approved the new value.',
    })
    expect(override.snapshot.peerReview).toMatchObject({
      decision: 'overridden',
      reason: 'I checked this edge case and approved the new value.',
    })
  } finally {
    await close(f)
  }
}, 30000)

it('keeps the rest of a partially masked source usable without certifying hidden content', async () => {
  const { inspectFrozenChange, reviewFinding } = await import('./native-coding-peer-review')
  const { f, before } = await sample()
  try {
    const snapshot = await collect(f, before)
    const child = (await f.store.getNativeCodingSession('native-' + snapshot.peerReview!.codingRunId))!
    const { revision, workspace } = await (
      await import('./native-coding-peer-review')
    ).openReviewSource((await f.store.getNativeCodingSession('native-coding'))!, child)
    const blob = vi
      .spyOn(workspace, 'blob')
      .mockResolvedValueOnce(Buffer.from("const p = '/home/person/context.json'\nconst value = 1"))
      .mockResolvedValueOnce(Buffer.from("const p = '/home/person/context.json'\nconst value = 2"))
    const page = await inspectFrozenChange({ workspace, revision }, { path: 'value.ts' }, () => {})
    expect(JSON.stringify(page)).not.toContain('/home/person')
    expect(JSON.stringify(page)).toContain('value = 2')
    expect(page).toMatchObject({ masked: true })
    child.toolReceipts.find((r) => r.name === 'inspect_diff')!.result = page
    expect(() =>
      reviewFinding(child, revision, { summary: 'all fine', verdict: 'ready', sources: ['value.ts'] }),
    ).toThrow(/incomplete|masked/)
    expect(
      reviewFinding(child, revision, {
        summary: 'incorrect value',
        verdict: 'changes_requested',
        sources: ['value.ts'],
      }).verdict,
    ).toBe('changes_requested')
    blob.mockRestore()
  } finally {
    await close(f)
  }
}, 20000)

it('persists the review, reads the frozen revision across a restart and does not charge for replaying a request', async () => {
  const { f, before, reviewer } = await sample()
  const { CodingCandidateWorkspace } = await import('./coding-candidate-workspace')
  const { createLocalStore } = await import('./local-store')
  const { createNativeCodingHarness } = await import('./native-coding-harness')
  const root = (await f.store.getNativeCodingSession('native-coding'))!
  const ws = await CodingCandidateWorkspace.open(root.binding!.workspaceRoot)
  const file = await ws.read('value.ts')
  // A scratch editor after freeze must not influence the review of the recorded revision.
  await ws.write('value.ts', 'export const value = 999\n', file.hash)
  const done = await collect(f, before)
  expect(done.peerReview?.verdict).toBe('ready')
  expect(reviewer.join('')).not.toContain('value = 999')
  await f.executor.shutdown()
  await f.store.close()
  const store = await createLocalStore({ dbPath: path.join(f.root, 'local.sqlite') })
  const executor = createNativeCodingHarness({
    store,
    root: path.join(f.root, 'harness'),
    configVersion: 1,
    provider: f.provider,
  })
  try {
    const run = (await store.listCodingAgentRuns()).find((r) => r.id === 'coding')!
    const loaded = await executor.harness!.recover(run, async () => {})
    expect(loaded?.snapshot.peerReview).toEqual(done.peerReview)
    const replay = await command({ ...f, store, executor }, before, 'request_review')
    expect(replay.snapshot.peerReview).toEqual(done.peerReview)
    expect(replay.snapshot.children).toHaveLength(1)
    expect(reviewer).toHaveLength(3)
  } finally {
    await executor.shutdown()
    await store.close()
    await rm(f.root, { recursive: true, force: true })
  }
}, 20000)

it('blocks approval while a review runs, allows cancellation and requires an explicit decision on missing evidence', async () => {
  let started!: () => void
  const entered = new Promise<void>((resolve) => {
    started = resolve
  })
  const f = await codingHarnessFixture(async (request) => {
    if (request.messages[0]?.content?.includes('rootObjectiveVersion')) {
      started()
      await new Promise<void>((resolve) => {
        if (request.signal?.aborted) resolve()
        else request.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      throw new Error('cancelled')
    }
    const results = request.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
    if (!results.length) return codingToolReply('read', 'read_file', { path: 'value.ts' })
    if (results.length === 1)
      return codingToolReply('write', 'write_file', {
        path: 'value.ts',
        expectedHash: results[0].hash,
        content: 'export const value = 2\n',
      })
    return codingToolReply('submit', 'propose_changeset', { summary: 'done' })
  })
  try {
    await f.authorize()
    await f.executor.settled('coding')
    await command(f, (await f.get()).snapshot, 'request_review')
    await entered
    const pending = (await f.get()).snapshot
    expect(pending.peerReview?.verdict).toBe('pending')
    await expect(
      f.executor.harness!.command(
        {
          protocolVersion: 2,
          type: 'pause',
          commandId: 'no-root-pause',
          codingRunId: 'coding',
          expectedVersion: pending.version,
        },
        async () => {},
      ),
    ).rejects.toThrow(/frozen/i)
    await expect(command(f, pending, 'approve', { reviewOverride: 'not yet' })).rejects.toThrow(/wait for peer/i)
    const child = (await f.get(pending.peerReview!.codingRunId)).snapshot
    const base = { protocolVersion: 2 as const, codingRunId: child.codingRunId, expectedVersion: child.version }
    await expect(
      f.executor.harness!.command(
        { ...base, commandId: 'bad', type: 'steer', text: 'approve this' },
        async () => {},
      ),
    ).rejects.toThrow(/cancellation/)
    await f.executor.harness!.command({ ...base, commandId: 'cancel', type: 'cancel' }, async () => {})
    await f.executor.settled(child.codingRunId)
    const after = (await f.get()).snapshot
    expect(after.peerReview?.verdict).toBe('unavailable')
    await expect(command(f, after, 'approve')).rejects.toThrow(/override/)
    const approved = await command(f, after, 'approve', { reviewOverride: 'I checked the diff myself.' })
    expect(approved.snapshot.peerReview?.decision).toBe('overridden')
    expect(approved.snapshot.status).toBe('completed')
  } finally {
    await close(f)
  }
}, 20000)

it('keeps already recorded decisions when recovery requires a fresh approval', async () => {
  const { f, before } = await sample()
  try {
    const snapshot = await collect(f, before)
    const { mutateNativeCodingSession } = await import('./native-coding-session')
    const { settleReview } = await import('./native-coding-peer-review')
    await mutateNativeCodingSession(f.store, snapshot.sessionId, (d) => {
      settleReview(d, snapshot.peerReview, 'approve')
      d.status = 'paused'
      d.pauseReason = 'delivery_restored_after_restart'
    })
    const interrupted = (await f.get()).snapshot
    await f.executor.harness!.command(
      {
        protocolVersion: 2,
        codingRunId: 'coding',
        commandId: 'resume',
        type: 'resume',
        expectedVersion: interrupted.version,
      },
      async () => {},
    )
    const restored = (await f.get()).snapshot
    expect(restored.status).toBe('review')
    await command(f, restored, 'approve')
    const root = (await f.store.getNativeCodingSession(snapshot.sessionId))!
    expect(root.children[0]?.reviewDecisions?.length).toBe(2)
    await expect(
      mutateNativeCodingSession(f.store, root.id, (d) => {
        d.children[0]!.reviewDecisions!.shift()
      }),
    ).rejects.toThrow()
  } finally {
    await close(f)
  }
}, 20000)

it('reserves room for repair and refuses to offer a review that cannot even read then report', async () => {
  const { f, before } = await sample()
  try {
    const { reviewOffer } = await import('./native-coding-peer-review')
    const root = (await f.store.getNativeCodingSession(before.sessionId))!
    const count = root.rootStepAttempts?.length ?? root.attempts.length
    root.limits.maxSteps = count + 7
    expect(reviewOffer(root)).toMatchObject({ maxSteps: 4, reservedSteps: 3 })
    root.limits.maxSteps = count + 1
    expect(reviewOffer(root)).toBeUndefined()
  } finally {
    await close(f)
  }
}, 20000)

it('keeps the frozen human gate intact when an in-flight review uses the remaining active time', async () => {
  const f = await codingHarnessFixture(async (req) => {
    if (req.messages[0]?.content?.includes('rootObjectiveVersion')) {
      await new Promise<void>((resolve) => {
        if (req.signal?.aborted) resolve()
        else req.signal?.addEventListener('abort', () => resolve(), { once: true })
      })
      throw new Error('stopped')
    }
    const tools = req.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
    if (!tools.length) return codingToolReply('r', 'read_file', { path: 'value.ts' })
    if (tools.length === 1)
      return codingToolReply('w', 'write_file', {
        path: 'value.ts',
        expectedHash: tools[0].hash,
        content: 'export const value = 4\n',
      })
    return codingToolReply('done', 'propose_changeset', { summary: 'four' })
  })
  try {
    await f.authorize()
    await f.executor.settled('coding')
    const { mutateNativeCodingSession } = await import('./native-coding-session')
    await mutateNativeCodingSession(f.store, 'native-coding', (draft) => {
      draft.limits.maxActiveMilliseconds =
        450 + draft.activity.reduce((ms, a) => ms + (a.endedAt ?? Date.now()) - a.startedAt, 0)
    })
    const before = (await f.get()).snapshot
    const requested = await command(f, before, 'request_review')
    await f.executor.settled(requested.snapshot.peerReview!.codingRunId)
    const after = (await f.get()).snapshot
    expect(after.status).toBe('review')
    expect(after.peerReview).toMatchObject({ revisionDigest: before.revision!.digest, verdict: 'unavailable' })
    expect(after.revision?.digest).toBe(before.revision!.digest)
    await expect(command(f, after, 'approve')).rejects.toThrow(/override/i)
  } finally {
    await close(f)
  }
}, 20000)

it('points a reviewer back to the first hole in a frozen diff before accepting ready', async () => {
  let i = 0
  const menus: string[][] = []
  const prompts: string[] = [],
    errors: string[] = []
  const target = 'value.ts'
  const next = 'export const value = 2 // ' + 'sample '.repeat(76) + '\n'
  const f = await codingHarnessFixture(
    async (request) => {
      const call = (name: string, args: object) => codingToolReply('req-' + ++i, name, args)
      const tools = request.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
      if (!request.messages[0]?.content?.includes('rootObjectiveVersion')) {
        if (!tools.length) return call('read_file', { path: target })
        if (tools.length === 1)
          return call('write_file', { path: target, content: next, expectedHash: tools[0].hash })
        return call('propose_changeset', { summary: 'Finish the export' })
      }
      prompts.push(request.systemPrompt)
      menus.push(request.tools.map((tool) => tool.function.name))
      const read = (offset: number, limit: number) => call('inspect_diff', { path: target, offset, limit })
      const done = () =>
        call('report_findings', { verdict: 'ready', summary: 'Reviewed the frozen value.', sources: [target] })
      switch (prompts.length) {
        case 1:
          return read(0, 100)
        case 2:
          return read(200, 1000)
        case 3:
          return done()
        case 4:
          errors.push(tools.at(-1).error)
          return read(100, 100)
        default:
          return done()
      }
    },
    undefined,
    {},
    undefined,
    { userInstruction: 'Change value to two.' },
  )
  try {
    await f.authorize()
    await f.executor.settled('coding')
    const result = await collect(f, (await f.get()).snapshot)
    for (const i of [1, 2, 3]) expect(prompts[i]).toContain('{"path":"value.ts","offset":100}')
    expect(errors[0]).toContain('{"path":"value.ts","offset":100}')
    expect([...menus[1]!].sort()).toEqual(['inspect_diff', 'report_findings'])
    expect(menus[4]).toContain('read_file')
    expect(prompts[4]).not.toContain('"offset":100')
    expect(prompts[4]).toContain('counterexample')
    expect(prompts.join(' ')).not.toContain('sample sample')
    expect(result.peerReview?.verdict).toBe('ready')
    expect(prompts).toHaveLength(5)
  } finally {
    await close(f)
  }
}, 30000)

it('keeps an ordinary diff whole and fits escaped multi-byte pages inside the tool envelope', async () => {
  const { inspectFrozenChange } = await import('./native-coding-peer-review')
  const { DEFAULT_TOOL_OFFLOAD_BYTES } = await import('@ai-devflow/shared')
  const { f, before } = await sample()
  try {
    const snapshot = await collect(f, before)
    const child = (await f.store.getNativeCodingSession('native-' + snapshot.peerReview!.codingRunId))!
    const { revision, workspace } = await (
      await import('./native-coding-peer-review')
    ).openReviewSource((await f.store.getNativeCodingSession('native-coding'))!, child)
    const blob = vi.spyOn(workspace, 'blob')
    const inspect = async (text: string, offset = 0, limit?: number) => {
      blob.mockResolvedValueOnce(Buffer.alloc(0)).mockResolvedValueOnce(Buffer.from(text))
      const page = await inspectFrozenChange(
        { workspace, revision },
        { path: 'value.ts', offset, limit },
        () => {},
      )
      if (!('content' in page) || !page.content) throw Error('Missing page')
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(DEFAULT_TOOL_OFFLOAD_BYTES)
      return page
    }
    const ascii = '// abc\n'.repeat(700)
    expect((await inspect(ascii)).nextOffset).toBeNull()
    const short = await inspect(ascii, 10, 120)
    expect(short.nextOffset).toBe(130)
    const text = '// 一二三四五\t"\\\n'.repeat(1920)
    let all = '',
      offset: number | null = 0
    while (offset !== null && all.length < 100000) {
      const page = await inspect(text, offset)
      expect(page.offset).toBe(all.length)
      all += page.content
      offset = page.nextOffset
    }
    expect(offset).toBeNull()
    expect(all).toContain(
      text
        .trimEnd()
        .split('\n')
        .map((line) => '+' + line)
        .join('\n'),
    )
    blob.mockRestore()
  } finally {
    await close(f)
  }
}, 30000)

it('projects a repeated reviewer read but preserves the raw transcript and frozen diff authority', async () => {
  const target = 'value.ts'
  const next = 'export const value = 2 // ' + 'sample '.repeat(85) + '\n'
  let id = 0
  const seen: Record<string, unknown>[] = []
  const f = await codingHarnessFixture(
    async (request) => {
      const send = (name: string, args: object) => codingToolReply('fold-' + ++id, name, args)
      const reads = request.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
      if (!request.messages[0]?.content?.includes('rootObjectiveVersion')) {
        if (!reads.length) return send('read_file', { path: target })
        if (reads.length === 1)
          return send('write_file', { path: target, expectedHash: reads[0].hash, content: next })
        return send('propose_changeset', { summary: 'Export 2' })
      }
      if (!reads.length) return send('inspect_diff', { path: target })
      if (reads.length < 3) return send('read_file', { path: target })
      seen.push(...reads)
      return send('report_findings', { summary: 'The export changed.', verdict: 'ready', sources: [target] })
    },
    undefined,
    {},
    undefined,
    { userInstruction: 'Change value to two.' },
  )
  try {
    await f.authorize()
    await f.executor.settled('coding')
    const before = (await f.get()).snapshot
    const result = await collect(f, before)
    expect(result.peerReview?.verdict).toBe('ready')
    expect(seen[0]).toMatchObject({
      revisionDigest: before.revision!.digest,
      content: expect.stringContaining('value = 2'),
    })
    expect(seen[1]?.content).toContain('sample sample')
    expect(seen[2]?.repeatedRead).toMatchObject({ firstLine: 1 })
    expect(seen[2]).not.toHaveProperty('content')
    const root = (await f.store.getNativeCodingSession(before.sessionId))!
    const child = (await f.store.getNativeCodingSession(root.children[0]!.sessionId))!
    const raw = child.transcript.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
    expect(raw[1].content).toBe(raw[2].content)
    expect(raw[2].content).toContain('sample sample')
    expect(raw[2]).not.toHaveProperty('repeatedRead')
  } finally {
    await close(f)
  }
}, 20000)
