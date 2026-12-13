/** Disposable operator simulation. A fixed parent launches two isolated workers.
 * Named children and an optional parent repair can contact the provider.
 * Approval never touches a user checkout. */
import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { codingHarnessFixture, codingToolReply } from '../../apps/desktop/electron/native-coding-test-fixture.ts'
import { CodingCandidateWorkspace, codingDigest } from '../../apps/desktop/electron/coding-candidate-workspace.ts'
import { probePublicSuite } from './public-probe'
import { acceptance, baseline, mutants, objective, path, publicRegression, reference, spec } from './trace-contract.ts'
import { peerProvider } from './peer-provider.mts'

const [flag, ...rest] = process.argv.slice(2)
const weak = flag === '--fixture-weak'
const recover = flag === '--deepseek-repair'
const paid = flag === '--deepseek' || recover
const key = paid ? process.env.DEEPSEEK_API_KEY : undefined
delete process.env.DEEPSEEK_API_KEY
const injectFault = flag === '--fixture-repair' || recover
assert(
  !rest.length && (paid ? !!key : flag === '--fixture' || weak || injectFault),
  'Choose --fixture, --fixture-repair, --fixture-weak, --deepseek or --deepseek-repair',
)
const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE ?? ''
assert(/^node@sha256:[a-f0-9]{64}$/u.test(image))

type Actor = 'developer' | 'test_author' | 'reviewer'
const repair = peerProvider(key, 'handoff')
const delegates = {
  developer: peerProvider(key, 'handoff'),
  test_author: peerProvider(key, 'handoff'),
  reviewer: peerProvider(key, 'handoff'),
}
const jobs = [
  {
    role: 'developer',
    paths: [path],
    task: 'Implement retain in trace.mjs only. The project test depends on a file that a different author is writing in parallel. Leave that command to the parent.',
  },
  {
    role: 'test_author',
    paths: [spec],
    task: 'Create only trace.test.mjs. Test the contract, not the current implementation. Use node:test and strict assertions. A different author will implement retain.',
  },
] as const
let count = 0,
  active = 0,
  peak = 0,
  privatePlans = 0
let preflight: string | undefined
const initialTest = weak
  ? publicRegression.replace('[7,11,12,99]', '[99]')
  : injectFault
    ? publicRegression.replace('out.length,64', 'out.length,63')
    : publicRegression
const started = performance.now()
const reply = (name: string, args: unknown) => codingToolReply('handoff-' + ++count, name, args)
async function retry(request: import('../../packages/shared/src/index.ts').NativeConversationRequest) {
  const wire = JSON.stringify(request.messages)
  assert(!wire.includes('id===23') && !wire.includes('id===27'))
  return repair.ask(request, 'repair')
}
const f = await codingHarnessFixture(
  async (request) => {
    const tools = request.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
    const first = request.messages[0]?.content
    if (first?.includes('"rootObjectiveVersion"')) {
      const { role } = JSON.parse(first) as { role: Actor }
      assert(Object.hasOwn(delegates, role))
      const wire = JSON.stringify(request.messages)
      assert(!wire.includes('id===23') && !wire.includes('simulated parent') && !wire.includes('id===27'))
      if (paid && (!recover || role === 'reviewer')) {
        active++
        peak = Math.max(peak, active)
        try {
          return await delegates[role].ask(request, role === 'reviewer' ? 'review' : 'author')
        } finally {
          active--
        }
      }
      if (role === 'reviewer') {
        if (tools.length < 2) return reply('inspect_diff', { path: tools.length ? spec : path })
        return reply('report_findings', {
          verdict: 'ready',
          summary: 'Checked both fixture changes',
          sources: [path, spec],
        })
      }
      if (role === 'developer' && !tools.length) return reply('read_file', { path })
      if (tools.length === (role === 'developer' ? 1 : 0))
        return reply(
          'write_file',
          role === 'developer'
            ? { path, expectedHash: tools[0].hash, content: reference }
            : { path: spec, expectedHash: '', content: initialTest },
        )
      return reply('propose_changeset', { summary: role })
    }
    // A compacted transcript may no longer contain the delegation messages.
    if (preflight === 'failed' && paid) return retry(request)
    // A supervisor follows the same public tool protocol as an Agent root.
    if (tools.length < jobs.length) {
      const job = jobs[tools.length]!
      return reply('delegate_task', {
        role: job.role,
        title: job.role,
        mode: 'isolated_coding',
        paths: job.paths,
        prompt: objective + ' ' + job.task + ' Submit using propose_changeset when done.',
        maxTokens: 100000,
        maxCostUsd: 0.2,
      })
    }
    for (const child of tools.slice(0, 2)) {
      assert(child.codingRunId)
      const result = tools.find((r) => r.codingRunId === child.codingRunId && r.revision?.id)
      if (!result) {
        if (tools.some((r) => r.codingRunId === child.codingRunId && r.status && !r.pendingChild))
          return reply('report_blocked', { reason: 'Child stopped before a proposal' })
        return reply('await_task', { codingRunId: child.codingRunId })
      }
    }
    const applied = tools.filter((r) => r.childChangeSetId)
    if (applied.length < 2) {
      const actor = tools[applied.length]
      const returned = tools.find((r) => r.codingRunId === actor.codingRunId && r.revision?.id)
      return reply('merge_task', {
        codingRunId: actor.codingRunId,
        childChangeSetId: returned.revision.id,
        expectedParentRevision: applied[0]?.parentRevision ?? actor.baseDigest,
      })
    }
    const plan = tools.find((r) => r.id?.startsWith('native-coding:'))
    if (!plan) return reply('run_test_plan', {})
    const report = tools.find(
      (r) => r.receipt?.id === plan.id && ['passed', 'failed', 'timed_out', 'cancelled'].includes(r.receipt.status),
    )
    if (!report) return reply('read_command', { id: plan.id, waitMs: 10000 })
    preflight = report.receipt.status
    if (preflight === 'failed') {
      // Repair from project stdout alone. Never send the independent checks,
      // the reference, the mutations or the judge's response.
      if (paid) return retry(request)
      if (!injectFault) return reply('report_blocked', { reason: 'Public regression failed before review' })
      const read = tools.find((r) => r.hash && r.path === spec)
      if (!read) return reply('read_file', { path: spec })
      if (!tools.some((r) => r.changedPaths?.includes(spec) && !r.childChangeSetId))
        return reply('write_file', { path: spec, expectedHash: read.hash, content: publicRegression })
    } else assert.equal(preflight, 'passed')
    return reply('propose_changeset', { summary: 'Joined both scoped proposals by simulated parent' })
  },
  'node --test trace.test.mjs',
  repair.provider,
  async (request) => {
    privatePlans++
    const { source } = JSON.parse(request.messages[0]!.content!)
    assert(source.nodeBaseline && source.criteria.length === 1)
    return reply('submit_independent_checks', {
      checks: [{ criterionId: source.criteria[0].id, baselineExpectation: 'fail', body: acceptance }],
    })
  },
  {
    mode: 'agent',
    containerImage: image,
    userInstruction: objective,
    taskTokens: 330000,
    omitSampleSource: true,
    baselineFiles: { [path]: baseline },
  },
)
const snapshot = async () => (await f.get()).snapshot
const root = async () => (await f.store.getNativeCodingSession('native-coding'))!
const log = (value: unknown) => console.log(JSON.stringify(value))
const status = async () => {
  const session = await root()
  const issues = (s: typeof session) =>
    s.transcript.flatMap((m) => {
      if (m.role !== 'tool') return []
      try {
        const msg = String(JSON.parse(m.content).error ?? '')
        return msg.startsWith('Invalid tool batch:') ? [msg.slice(0, 130).replace(/[^a-z ._:0-9-]/giu, '')] : []
      } catch {
        return []
      }
    })
  const problems = issues(session)
  const logPages = session.toolReceipts
    .filter((r) => r.name === 'read_command')
    .map((r) => {
      const data = r.result as { output?: string; nextOffset?: number | null; receipt?: { status: string } }
      return [data?.receipt?.status, data?.output?.length, data?.nextOffset]
    })
  const attempts = session.attempts
    .slice(-3)
    .map((a) =>
      a.error?.startsWith('Invalid tool batch:') ? a.error.slice(0, 95).replace(/[^a-z ._:-]/giu, '') : a.status,
    )
  return {
    status: session.status,
    steps: session.rootStepAttempts?.length,
    privatePlans,
    peak,
    preflight,
    repair: repair.stats.repair,
    injectFault,
    logPages,
    ...(session.status === 'paused' && { attempts }),
    ...(problems.length && { problems }),
    protocol: [repair, ...Object.values(delegates)].flatMap((d) => d.protocol),
    ...(session.status === 'paused' && {
      recentTools: session.transcript
        .flatMap((m) => (m.role === 'assistant' ? (m.tool_calls?.map((c) => c.function.name) ?? []) : []))
        .slice(-8),
    }),
    children: await Promise.all(
      session.children.map(async (e) => {
        const child = await f.store.getNativeCodingSession(e.sessionId)
        const role = child!.parent!.role as Actor
        return {
          role,
          state: e.state,
          merged: !!e.mergedChangeSetId,
          status: child!.status,
          spend: delegates[role].stats[role === 'reviewer' ? 'review' : 'author'],
          tools: child!.toolReceipts.map((t) => t.name),
          sourceDigest: child!.parent!.baseDigest,
          ...(child!.status !== 'review' && {
            problems: issues(child!),
            lastCalls: child!.transcript
              .flatMap((m) => (m.role === 'assistant' ? (m.tool_calls?.map((c) => c.function.name) ?? []) : []))
              .slice(-5),
            pause: child!.pauseReason?.match(/^[a-z_]+$/u)?.[0],
            signals: child!.toolReceipts.map((t) => {
              const r = t.result as
                | { error?: string; changedPaths?: string[]; revision?: string; hash?: string }
                | undefined
              return t.error
                ? 'failed'
                : r?.error
                  ? 'error:' +
                    String(r.error)
                      .slice(0, 60)
                      .replace(/[^a-z _-]/giu, '')
                  : r?.changedPaths
                    ? 'edited:' + r.revision?.slice(0, 6)
                    : r?.hash
                      ? 'read:' + r.hash.slice(0, 6)
                      : t.status
            }),
          }),
        }
      }),
    ),
    elapsedMs: Math.round(performance.now() - started),
  }
}
const probe = (implementation: string, test: string) => probePublicSuite({ [path]: implementation }, spec, test, image)
try {
  await f.authorize({ profile: 'container' })
  // The parent's current batch can settle while a child is still running.
  // Wait for that child's durable receipt and the resulting root wakeup.
  for (let turn = 0; turn < 6; turn++) {
    await f.executor.settled('coding')
    const view = await snapshot()
    if (view.status !== 'waiting_task') break
    await Promise.all(view.children.filter((c) => c.state === 'active').map((c) => f.executor.settled(c.id)))
  }
  await f.executor.settled('coding')
  const initial = await snapshot()
  log({ stage: 'joined', paid, ...(await status()), reason: initial.pauseReason?.match(/^[a-z_]+$/u)?.[0] })
  assert.equal(initial.status, 'review')
  const revision = initial.revision!
  assert.equal(privatePlans, 1)
  if (!paid || recover) assert.equal(preflight, injectFault ? 'failed' : 'passed')
  assert.equal(initial.children.length, 2)
  assert(
    initial.children.every(
      (c) => c.state === 'included' && c.mergedChangeSetId && c.sourceDigest === initial.children[0]!.sourceDigest,
    ),
  )
  assert.deepEqual(revision.files.map((f) => f.path).sort(), [path, spec].sort())
  assert.equal(initial.revisionPage?.total, 2)
  const workspace = await CodingCandidateWorkspace.open((await root()).binding!.workspaceRoot)
  const content = async (name: string) =>
    (await workspace.blob(revision.files.find((f) => f.path === name)!.afterHash!)).toString('utf8')
  const test = await content(spec),
    impl = await content(path)
  const identity = { revisionDigest: revision.digest, objectiveVersion: initial.objectiveVersion }
  const requested = await f.executor.harness!.command(
    {
      protocolVersion: 2,
      codingRunId: 'coding',
      commandId: 'review',
      expectedVersion: initial.version,
      type: 'request_review',
      ...identity,
    },
    async () => {},
  )
  await f.executor.settled(requested.snapshot.peerReview!.codingRunId)
  const reviewed = await snapshot()
  assert.equal(reviewed.peerReview!.revisionDigest, revision.digest)
  assert.equal(await readFile(join(f.delivery, path), 'utf8'), baseline)
  const compared = await f.executor.harness!.command(
    {
      protocolVersion: 2,
      codingRunId: 'coding',
      commandId: 'test-compare',
      expectedVersion: reviewed.version,
      type: 'compare_tests',
      ...identity,
    },
    async () => {},
  )
  const result = compared.snapshot.testComparison!
  assert.equal(result.revisionDigest, revision.digest)
  const observed = (await root()).comparisons!.at(-1)!.runs!
  const control = await probe(reference, test)
  const outcome = (s: typeof control | undefined) =>
    s && 'tests' in s && 'tests' in control && s.casesDigest === control.casesDigest && s.tests === control.tests
      ? s.state === 'passed'
        ? 'pass'
        : 'fail'
      : 'invalid'
  const checks = {
    baseline: outcome(observed[0]?.suite),
    reference: outcome(control),
    candidate: outcome(observed[1]?.suite),
    losesOpening: outcome(await probe(mutants.losesOpening, test)),
    losesOutcome: outcome(await probe(mutants.losesOutcome, test)),
  }
  const verdict = reviewed.peerReview!.verdict
  const receipt = {
    paid,
    revision: revision.digest,
    image,
    verdict,
    checks,
    objectiveDigest: codingDigest(objective),
    impl: codingDigest(impl),
    publicTest: codingDigest(test),
    comparison: result.status,
    observations: observed.map((t) => t.suite),
    privateCheck: codingDigest(acceptance),
  }
  log({ stage: 'reviewed', ...receipt, ...(await status()) })
  if (weak) {
    assert.equal(result.status, 'unchanged')
    assert.equal(verdict, 'ready')
    assert.deepEqual(Object.values(checks), Array(5).fill('pass'))
    await assert.rejects(
      f.executor.harness!.command(
        {
          protocolVersion: 2,
          codingRunId: 'coding',
          commandId: 'no-override',
          expectedVersion: compared.snapshot.version,
          type: 'approve',
          ...identity,
          confirmedCriteria: compared.snapshot.acceptance?.map((c) => c.id) ?? [],
        },
        async () => {},
      ),
      /override this test comparison/,
    )
    assert.equal((await snapshot()).status, 'review')
    assert.equal(await readFile(join(f.delivery, path), 'utf8'), baseline)
    log({ stage: 'held', ...receipt, ...(await status()) })
  } else {
    assert.equal(result.status, 'changed')
    assert.equal(checks.reference, 'pass')
    assert.equal(checks.baseline, 'fail')
    assert.equal(checks.candidate, 'pass')
    assert.equal(checks.losesOutcome, 'fail')
    assert.equal(checks.losesOpening, 'fail')
    assert.equal(verdict, 'ready', 'The demo stops on unresolved review, without an override.')
    const approval = await f.executor.harness!.command(
      {
        protocolVersion: 2,
        codingRunId: 'coding',
        commandId: 'approve-demo',
        expectedVersion: compared.snapshot.version,
        type: 'approve',
        ...identity,
        confirmedCriteria: reviewed.acceptance?.map((c) => c.id) ?? [],
      },
      async () => {},
    )
    await f.executor.settled('coding')
    const evidence = (await root()).deliveryEvidence.at(-1)
    const independent = evidence?.result?.independentVerification
    log({
      stage: 'delivered',
      ...receipt,
      ...(await status()),
      evidence: evidence?.status,
      independent: independent?.status,
    })
    assert.equal(approval.snapshot.status, 'completed')
    assert.equal(evidence?.revisionDigest, revision.digest)
    assert.equal(independent?.status, 'passed')
    assert.equal(await readFile(join(f.delivery, path), 'utf8'), impl)
    assert.equal(await readFile(join(f.delivery, spec), 'utf8'), test)
  }
} finally {
  await f.executor.shutdown()
  await f.store.close()
  await rm(f.root, { recursive: true, force: true })
}
