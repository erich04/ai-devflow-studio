// @vitest-environment node
import { mkdir, rm, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { CodingHarnessCommand, CodingHarnessSnapshot } from '@ai-devflow/shared'
import { codingHarnessFixture, codingToolReply } from './native-coding-test-fixture'
import { mutateNativeCodingSession } from './native-coding-session'
import { codingActiveMilliseconds } from './coding-activity-clock'
import { codingDigest } from './coding-candidate-workspace'
import { createLocalStore } from './local-store'
import { createNativeCodingHarness } from './native-coding-harness'

const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE
const live = it.skipIf(!image)
const testPath = 'value.test.mjs'
const contents = 'export const value=2'
const original = 'export const value=1'
type Fixture = Awaited<ReturnType<typeof codingHarnessFixture>>
async function submission(weak = false, slow = false, invalid = false) {
  const requests: string[] = []
  const f = await codingHarnessFixture(
    async (request) => {
      const results = request.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
      requests.push(JSON.stringify(request.messages))
      const reply = (name: string, args: unknown) => codingToolReply('c' + requests.length, name, args)
      if (!results.length) return reply('read_file', { path: 'value.mjs' })
      if (results.length === 1)
        return reply('write_file', { path: 'value.mjs', content: contents, expectedHash: results[0].hash })
      if (results.length === 2)
        return reply('write_file', {
          path: testPath,
          content:
            (slow ? 'await new Promise(resolve=>setTimeout(resolve,1250))\n' : '') +
            (invalid ? "if(value===1) throw Error('private case title')\n" : '') +
            "import {test} from 'node:test'\nimport assert from 'node:assert/strict'\nimport {value} from './value.mjs'\ntest('new behavior',()=>assert.ok(" +
            (weak ? 'value>=1' : 'value===2') +
            '))',
          expectedHash: '',
        })
      if (results.length === 3) return reply('propose_changeset', { summary: 'changed value' })
      return reply('report_blocked', { reason: 'inspect the generated suite' })
    },
    'node --test ' + testPath,
    {},
    async (request) => {
      const { source } = JSON.parse(request.messages[0]!.content!)
      return codingToolReply('frozen', 'submit_independent_checks', {
        checks: [
          {
            criterionId: source.criteria[0].id,
            baselineExpectation: 'fail',
            body: "const {value}=await import('./value.mjs');check(value===2)",
          },
        ],
      })
    },
    {
      containerImage: image!,
      mode: 'agent',
      userInstruction: 'Change value to 2 and add a regression.',
      omitSampleSource: true,
      baselineFiles: { 'value.mjs': original },
      taskTokens: 100000,
    },
  )
  return { f, requests }
}
async function prepare(f: Fixture) {
  await f.authorize({ profile: 'container' })
  await f.executor.settled('coding')
  const view = (await f.get()).snapshot
  expect(view.status).toBe('review')
  expect(view.comparisonOffer).toMatchObject({ revisionDigest: view.revision!.digest, paths: [testPath], image })
  return view
}
function ask(
  view: CodingHarnessSnapshot,
  type: 'compare_tests' | 'approve' | 'reject' = 'compare_tests',
  override?: string,
): CodingHarnessCommand {
  return {
    protocolVersion: 2,
    type,
    codingRunId: 'coding',
    commandId: type + '-' + view.version,
    expectedVersion: view.version,
    revisionDigest: view.revision!.digest,
    objectiveVersion: view.objectiveVersion,
    ...(override && { comparisonOverride: override }),
  } as CodingHarnessCommand
}
async function close(f: Fixture) {
  await f.executor.shutdown()
  await f.store.close()
  await rm(f.root, { recursive: true, force: true })
}
const authority = async () => {}
live(
  'checks immutable inputs once, persists across restart and still requires independent delivery',
  async () => {
    const { f, requests } = await submission()
    let fresh: Fixture | undefined
    try {
      const before = await prepare(f),
        count = requests.length
      const command = ask(before)
      const stale = { ...command, revisionDigest: 'f'.repeat(64) } as CodingHarnessCommand
      await expect(f.executor.harness!.command(stale, authority)).rejects.toThrow(/stale/i)
      const result = await f.executor.harness!.command(command, authority)
      const view = result.snapshot
      expect(view.status).toBe('review')
      expect(view.testComparison).toMatchObject({
        revisionDigest: before.revision!.digest,
        status: 'changed',
        tests: 1,
        failedBefore: 1,
        failedAfter: 0,
        attempts: 1,
        locationsBefore: [testPath + ':4'],
      })
      expect(view.comparisonOffer).toBeUndefined()
      expect(result.completion).toBeUndefined()
      expect(requests).toHaveLength(count)
      expect(await readFile(join(f.delivery, 'value.mjs'), 'utf8')).toBe(original)
      const saved = (await f.store.getNativeCodingSession('native-coding'))!
      expect(saved.comparisons?.[0]?.runs).toHaveLength(4)
      await expect(
        mutateNativeCodingSession(f.store, saved.id, (d) => {
          d.comparisons![0]!.runs!.pop()
        }),
      ).rejects.toThrow(/comparison/i)
      await f.executor.shutdown()
      await f.store.close()
      const store = await createLocalStore({ dbPath: join(f.root, 'local.sqlite') })
      const executor = createNativeCodingHarness({
        store,
        root: join(f.root, 'harness'),
        configVersion: 1,
        provider: f.provider,
        containerProfile: { kind: 'container', image: image!, network: 'none' },
      })
      fresh = { ...f, executor, store }
      const loaded = await executor.harness!.recover(
        (await store.listCodingAgentRuns()).find((r) => r.id === 'coding')!,
        authority,
      )
      expect(loaded?.snapshot.testComparison).toEqual(view.testComparison)
      const replay = await executor.harness!.command(command, authority)
      expect(replay.snapshot.testComparison).toEqual(view.testComparison)
      expect(replay.snapshot.version).toBe(loaded!.snapshot.version)
      await expect(executor.harness!.command(ask(replay.snapshot), authority)).rejects.toThrow(/eligible|already/i)
      const done = await executor.harness!.command(ask(replay.snapshot, 'approve'), authority)
      expect(done.snapshot.status).toBe('completed')
      expect(done.snapshot.independentVerification?.lastResult).toBe('passed')
      expect(await readFile(join(f.delivery, 'value.mjs'), 'utf8')).toBe(contents)
    } finally {
      await close(fresh ?? f)
    }
  },
  60000,
)
live.each(['approve', 'reject'] as const)(
  'requires a decision on a weak regression before %s and preserves the receipt',
  async (action) => {
    const { f, requests } = await submission(true)
    try {
      const before = await prepare(f)
      const result = await f.executor.harness!.command(ask(before), authority)
      expect(result.snapshot.testComparison?.status).toBe('unchanged')
      await expect(f.executor.harness!.command(ask(result.snapshot, 'approve'), authority)).rejects.toThrow(
        /comparison/i,
      )
      const after = await f.executor.harness!.command(
        ask(result.snapshot, action, action === 'approve' ? 'Preservation coverage only.' : undefined),
        authority,
      )
      await f.executor.settled('coding')
      if (action === 'reject') {
        expect(requests.at(-1)).toContain('public_test_comparison')
        expect(requests.at(-1)).toContain('unchanged')
        expect(await readFile(join(f.delivery, 'value.mjs'), 'utf8')).toBe(original)
      } else {
        expect(after.snapshot.testComparison?.decision).toMatchObject({
          decision: 'overridden',
          reason: 'Preservation coverage only.',
        })
        expect(after.snapshot.status).toBe('completed')
      }
    } finally {
      await close(f)
    }
  },
  60000,
)

live(
  'aborts only the running comparison, retains the gate and permits an explicit retry',
  async () => {
    const { f } = await submission(false, true)
    try {
      const view = await prepare(f)
      const compare = ask(view)
      const job = f.executor.harness!.command(compare, authority)
      await vi.waitFor(
        async () => {
          const running = (await f.store.getNativeCodingSession('native-coding'))!
          expect(running.comparisons?.at(-1)?.runs).toBeUndefined()
          expect(running.activity.some((a) => a.unitId.startsWith('command:') && a.endedAt === undefined)).toBe(true)
        },
        { timeout: 5000 },
      )
      const now = (await f.get()).snapshot
      expect(now.testComparison?.status).toBe('running')
      const stop = { ...ask(now), type: 'stop_comparison', commandId: 'stop' } as CodingHarnessCommand
      await expect(
        f.executor.harness!.command(
          { ...stop, commandId: 'stale', revisionDigest: 'f'.repeat(64) } as CodingHarnessCommand,
          authority,
        ),
      ).rejects.toThrow(/stale/i)
      const stopped = await f.executor.harness!.command(stop, authority)
      await job
      expect(stopped.snapshot.status).toBe('review')
      expect(stopped.snapshot.testComparison).toMatchObject({ status: 'inconclusive', reason: 'interrupted' })
      expect(stopped.snapshot.comparisonOffer).toBeTruthy()
      expect((await f.executor.harness!.command(compare, authority)).snapshot.testComparison?.attempts).toBe(1)
      const again = await f.executor.harness!.command(ask(stopped.snapshot), authority)
      expect(again.snapshot.testComparison).toMatchObject({ attempts: 2, status: 'changed' })
      expect(again.snapshot.comparisonOffer).toBeUndefined()
      expect(await readFile(join(f.delivery, 'value.mjs'), 'utf8')).toBe(original)
    } finally {
      await close(f)
    }
  },
  50000,
)

live(
  'recovers a durable start without re-executing any tests after a process interruption',
  async () => {
    const { f, requests } = await submission()
    let fresh: Fixture | undefined
    try {
      const view = await prepare(f),
        count = requests.length
      const command = ask(view) as Extract<CodingHarnessCommand, { type: 'compare_tests' }>
      await f.executor.shutdown()
      const saved = await mutateNativeCodingSession(f.store, 'native-coding', (draft) => {
        draft.commands.push({ id: command.commandId, digest: codingDigest(JSON.stringify(command)) })
        draft.comparisons = [
          { version: 1, ...view.comparisonOffer!, operationId: command.commandId, startedAt: new Date().toISOString() },
        ]
      })
      const scratch = join(saved.binding!.workspaceRoot, 'compare-' + codingDigest(command.commandId))
      await mkdir(scratch)
      await f.store.close()
      const store = await createLocalStore({ dbPath: join(f.root, 'local.sqlite') })
      const executor = createNativeCodingHarness({
        store,
        root: join(f.root, 'harness'),
        configVersion: 1,
        provider: f.provider,
        containerProfile: { kind: 'container', image: image!, network: 'none' },
      })
      fresh = { ...f, executor, store }
      const run = (await store.listCodingAgentRuns()).find((r) => r.id === 'coding')!
      const loaded = await executor.harness!.recover(run, authority)
      expect(loaded?.snapshot.status).toBe('review')
      expect(loaded?.snapshot.testComparison).toMatchObject({
        status: 'inconclusive',
        reason: 'interrupted',
        attempts: 1,
      })
      await expect(readFile(scratch)).rejects.toMatchObject({ code: 'ENOENT' })
      const resumed = await executor.harness!.command(command, authority)
      expect(resumed.snapshot.version).toBe(loaded!.snapshot.version)
      expect(resumed.snapshot.comparisonOffer).toBeDefined()
      expect((await store.getNativeCodingSession('native-coding'))?.activity).toEqual(saved.activity)
      expect(requests.length).toBe(count)
    } finally {
      await close(fresh ?? f)
    }
  },
  30000,
)

live(
  'exposes a partial observation without endorsing a broken baseline on return',
  async () => {
    const { f, requests } = await submission(false, false, true)
    try {
      const view = await prepare(f)
      const next = await f.executor.harness!.command(ask(view), authority)
      expect(next.snapshot.testComparison).toMatchObject({
        status: 'inconclusive',
        reason: 'invalid',
        firstPair: { base: 'invalid', target: 'passed' },
      })
      expect(next.snapshot.testComparison?.tests).toBeUndefined()
      await f.executor.harness!.command(ask(next.snapshot, 'reject'), authority)
      await f.executor.settled('coding')
      expect(requests.at(-1)).toContain('firstPair')
      const observation = JSON.parse(requests.at(-1)!).find((m: { content?: string }) =>
        m.content?.startsWith('[DevFlow host observation]'),
      )
      expect(observation.content).not.toContain('private case title')
    } finally {
      await close(f)
    }
  },
  30000,
)

live(
  'accounts comparison time against the root budget and leaves the revision frozen at exhaustion',
  async () => {
    const { f, requests } = await submission(false, true)
    try {
      await prepare(f)
      const count = requests.length
      const limited = await mutateNativeCodingSession(f.store, 'native-coding', (draft) => {
        draft.limits.maxActiveMilliseconds = codingActiveMilliseconds(draft.activity) + 200
      })
      const before = (await f.get()).snapshot
      expect(before.comparisonOffer).toBeDefined()
      const next = await f.executor.harness!.command(ask(before), authority)
      expect(next.snapshot.testComparison).toMatchObject({ status: 'inconclusive', reason: 'interrupted' })
      expect(next.snapshot.comparisonOffer).toBeUndefined()
      expect(next.snapshot.status).toBe('review')
      expect(next.snapshot.activeMilliseconds).toBeGreaterThanOrEqual(limited.limits.maxActiveMilliseconds)
      expect(requests.length).toBe(count)
      expect((await f.get()).snapshot.revision?.digest).toBe(before.revision?.digest)
    } finally {
      await close(f)
    }
  },
  30000,
)
