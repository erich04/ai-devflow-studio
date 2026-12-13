/** One isolated public test author per contract. Scripted parent and fixed implementation.
 * The test author never sees the reviewed source, pass criteria, results or variants.
 * In --fixture only, a host-supplied suite exercises the full path without a model. */
import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { codingDigest, CodingCandidateWorkspace } from '../../apps/desktop/electron/coding-candidate-workspace'
import { codingHarnessFixture, codingToolReply } from '../../apps/desktop/electron/native-coding-test-fixture'
import { probePublicSuite } from './public-probe'
import { focusedAdvice } from '../../apps/desktop/electron/native-coding-delegation'
import { studioControls } from './controls'
import { studioIssues } from './catalog'
import { peerProvider } from './peer-provider.mts'
import { judgeIssue } from '../issue-judge'
import type { IssueFiles } from '../issue-workloads'
import type { CodingHarnessSnapshot } from '../../packages/shared/src/index.ts'
import { testPrompt, suiteFile, repairAssignment, type TestPrompt } from './generated-prompts'

const [flag, mode, filter, ...rest] = process.argv.slice(2)
const paid = flag === '--deepseek'
const apiKey = paid ? process.env.DEEPSEEK_API_KEY : undefined
delete process.env.DEEPSEEK_API_KEY
const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE ?? ''
const issues = studioIssues().filter((n) => !filter || filter === '--issue=' + n)
assert(
  (paid ? !!apiKey : flag === '--fixture') &&
    (mode === '--direct' ||
      mode === '--partition' ||
      mode === '--paired' ||
      mode === '--focused' ||
      mode === '--product') &&
    issues.length &&
    !rest.length,
  'Select --fixture or --deepseek, --direct, --partition, --focused, --product or --paired and optional --issue=N',
)
assert(/^node@sha256:[a-f0-9]{64}$/u.test(image))
const controls = (
  await readFile(new URL('../../docs/validation/2026-12-12-studio-cases/controls.jsonl', import.meta.url), 'utf8')
)
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line))
type Controls = Awaited<ReturnType<typeof studioControls>>

async function freeze(n: number) {
  const c = await studioControls(n),
    expected = controls.find((row) => row.issue === n)
  assert(expected)
  const original = await judgeIssue(c.task, c.baseline),
    reviewed = await judgeIssue(c.task, c.reviewed)
  assert(
    original.hash === expected.original &&
      original.failed.length &&
      reviewed.hash === expected.reviewed &&
      !reviewed.failed.length,
  )
  for (const [i, bad] of c.mutants.entries()) {
    const result = await judgeIssue(c.task, bad.files)
    assert(
      result.hash === expected.rejected[i].digest && bad.label === expected.rejected[i].label && result.failed.length,
    )
  }
  return { c, expected }
}

function fixedChecks(c: Controls) {
  const { setup, checks } = c.task.studio!
  const head = [
    'const throws=fn=>{try{fn();return false}catch{return true}}',
    setup,
    'const {isDeepStrictEqual:__same}=await import("node:util")',
  ]
  // Match the frozen judge's requirement that each public operation complete
  // and return the specified value. Imports and fixture setup stay outside
  // the observation so a broken environment cannot earn assertion credit.
  head.push('const __observe = async fn => {try{return {ok:true,value:await fn()}}catch{return {ok:false}}}')
  const expressions = checks.map(
    ([_, expression, expected]) =>
      '__same(await __observe(async()=>(' + expression + ')),' + JSON.stringify({ ok: true, value: expected }) + ')',
  )
  const privatePlan = [...head, 'check(' + expressions.join(' && ') + ')'].join(';\n')
  const fixtureSuite = [
    ...head,
    'const {test:__nodeTest}=await import("node:test")',
    'const {default:__assert}=await import("node:assert/strict")',
    '__nodeTest("exercise the fixture",async()=>{' +
      expressions.map((e) => '__assert.ok(' + e + ')').join(';\n') +
      '})',
  ].join(';\n')
  return { privatePlan, fixtureSuite }
}

async function trial(n: number, variant: TestPrompt, { c, expected }: Awaited<ReturnType<typeof freeze>>) {
  const prompt = testPrompt(n, variant),
    source = c.task.allowed[0]!,
    started = performance.now()
  const { privatePlan, fixtureSuite } = fixedChecks(c)
  const product = variant === 'product'
  const focus = variant === 'focused' || product
  const activity = { waits: 0, inlinePassed: 0, inlineFailed: 0, reads: 0, edits: 0 }
  const actor = peerProvider(apiKey, focus ? 'handoff' : 'collaboration')
  const userInstruction = focus ? repairAssignment(n) : c.task.objective
  const weak =
    "import {test} from 'node:test'\nimport assert from 'node:assert/strict'\ntest('exercise the return path',()=>assert.equal(1,1))"
  let repairing = false,
    repairStep = 0,
    plans = 0,
    observed = false
  let calls = 0,
    privateAuthors = 0
  const next = (name: string, args: unknown) => codingToolReply('step-' + ++calls, name, args)
  const f = await codingHarnessFixture(
    async (request) => {
      const tools = request.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
      const first = request.messages[0]?.content
      if (first?.includes('"rootObjectiveVersion"')) {
        assert.equal(JSON.parse(first).role, 'test_author')
        if (product) assert(request.systemPrompt?.includes(focusedAdvice) && !first.includes(focusedAdvice))
        assert(
          !request.tools.some((t) =>
            ['run_command', 'run_test_plan', 'delegate_task', 'submit_independent_checks'].includes(t.function.name),
          ),
        )
        const wire = JSON.stringify(request.messages)
        for (const value of [c.reviewed[source]!, privatePlan, fixtureSuite, ...c.mutants.map((m) => m.files[source]!)])
          assert(!wire.includes(JSON.stringify(value).slice(1, -1)))
        if (paid) return actor.ask(request, 'author')
        if (!tools.length)
          return next('write_file', { path: suiteFile, expectedHash: '', content: focus ? weak : fixtureSuite })
        return next('propose_changeset', { summary: 'Scripted fixture suite' })
      }
      if (repairing) {
        assert(focus)
        const wire = JSON.stringify(request.messages)
        if (
          request.messages.some(
            (m) =>
              m.role === 'user' &&
              m.content?.startsWith('[DevFlow host observation]') &&
              m.content.includes('public_test_comparison'),
          )
        )
          observed = true
        if (paid) {
          // The implementation is public at this point. Keep the hidden judge
          // and mutation results outside the conversation even in the second turn.
          for (const value of [privatePlan, fixtureSuite, ...c.mutants.map((m) => m.files[source]!)])
            assert(!wire.includes(JSON.stringify(value).slice(1, -1)))
          return actor.ask(request, 'repair')
        }
        if (!repairStep++) return next('read_file', { path: suiteFile })
        if (repairStep === 2)
          return next('write_file', { path: suiteFile, expectedHash: codingDigest(weak), content: fixtureSuite })
        return next('propose_changeset', { summary: 'Strengthen the regression after public comparison' })
      }
      if (!tools.length)
        return next('delegate_task', {
          role: 'test_author',
          mode: 'isolated_coding',
          title: 'Public regression',
          paths: [suiteFile],
          prompt,
          maxTokens: 110000,
          maxCostUsd: 0.2,
        })
      const delegated = tools[0]
      const submission = tools.find((t) => t.codingRunId === delegated.codingRunId && t.revision?.id)
      if (!submission) {
        if (tools.some((t) => t.codingRunId === delegated.codingRunId && t.status && !t.pendingChild))
          return next('report_blocked', { reason: 'No submitted test suite' })
        return next('await_task', { codingRunId: delegated.codingRunId })
      }
      if (!tools.some((t) => t.childChangeSetId))
        return next('merge_task', {
          codingRunId: delegated.codingRunId,
          childChangeSetId: submission.revision.id,
          expectedParentRevision: delegated.baseDigest,
        })
      const read = tools.find((t) => t.hash)
      if (!read) return next('read_file', { path: source })
      if (!tools.some((t) => t.changedPaths?.includes(source)))
        return next('write_file', { path: source, expectedHash: read.hash, content: c.reviewed[source] })
      return next('propose_changeset', { summary: 'Public regression and fixed implementation' })
    },
    'node --test ' + suiteFile,
    actor.provider,
    async (request) => {
      privateAuthors++
      const { source } = JSON.parse(request.messages[0]!.content!)
      assert(source.nodeBaseline && source.criteria.length === 1)
      return next('submit_independent_checks', {
        checks: [{ criterionId: source.criteria[0].id, baselineExpectation: 'fail', body: privatePlan }],
      })
    },
    {
      mode: 'agent',
      containerImage: image,
      taskTokens: 200000,
      userInstruction,
      onReceipt: (r) => {
        if (!repairing) return
        if (r.name === 'read_command') activity.reads++
        if (['apply_patch', 'write_file'].includes(r.name) && !r.error) activity.edits++
        if (r.name === 'run_test_plan') {
          plans++
          if (Number(r.input.waitMs) > 0) {
            activity.waits++
            const result = r.result as { status?: string; output?: string } | undefined
            if (result?.status === 'passed') activity.inlinePassed++
            if (result?.status === 'failed' && typeof result.output === 'string') activity.inlineFailed++
          }
        }
      },
      omitSampleSource: true,
      baselineFiles: c.baseline,
    },
  )
  try {
    await f.authorize({ profile: 'container' })
    for (let i = 0; i < 4; i++) {
      await f.executor.settled('coding')
      const view = (await f.get()).snapshot
      if (view.status !== 'waiting_task') break
      await Promise.all(view.children.filter((t) => t.state === 'active').map((t) => f.executor.settled(t.id)))
    }
    await f.executor.settled('coding')
    const view = (await f.get()).snapshot
    const child = view.children[0]
    const row = {
      issue: n,
      variant,
      paid,
      image,
      prompt: codingDigest(prompt),
      ...(product && { guidance: codingDigest(focusedAdvice) }),
      before: expected.original,
      reference: expected.reviewed,
      privateAuthors,
      privateDigest: codingDigest(privatePlan),
      assignment: codingDigest(userInstruction),
      status: view.status,
      worker: child?.status,
      spend: actor.stats.author,
      protocol: actor.protocol,
    }
    const emit = (data: Record<string, unknown>) =>
      console.log(JSON.stringify({ ...row, ...data, elapsedMs: Math.round(performance.now() - started) }))
    assert(
      privateAuthors === 1 && child?.role === 'test_author' && (!paid || row.spend.calls > 0),
      'Missing isolated public test author for ' + n,
    )
    if (view.status !== 'review') {
      assert(paid, 'Fixture did not reach review for ' + n)
      emit({ submitted: false })
      return
    }
    const evaluate = async (view: CodingHarnessSnapshot, attempt: number) => {
      const revision = view.revision!
      assert.deepEqual(revision.files.map((f) => f.path).sort(), [source, suiteFile].sort())
      assert.equal(revision.files.find((f) => f.path === source)?.afterHash, codingDigest(c.reviewed[source]!))
      assert(child.mergedChangeSetId && view.comparisonOffer)
      const session = async () => (await f.store.getNativeCodingSession('native-coding'))!
      const ws = await CodingCandidateWorkspace.open((await session()).binding!.workspaceRoot)
      const testHash = revision.files.find((f) => f.path === suiteFile)!.afterHash!
      const test = (await ws.blob(testHash)).toString('utf8')
      const cmd = {
        protocolVersion: 2 as const,
        codingRunId: 'coding',
        revisionDigest: revision.digest,
        objectiveVersion: view.objectiveVersion,
      }
      const compared = await f.executor.harness!.command(
        { ...cmd, commandId: 'compare-' + attempt, expectedVersion: view.version, type: 'compare_tests' },
        async () => {},
      )
      const comparison = compared.snapshot.testComparison!
      const trials = (await session()).comparisons!.at(-1)!.runs!
      assert.equal(await readFile(join(f.delivery, source), 'utf8'), c.baseline[source])
      const outcomes = trials.map((t) => t.suite)
      const probe = (files: IssueFiles) => probePublicSuite(files, suiteFile, test, image)
      const reference = await probe(c.reviewed)
      const variants = []
      for (const [i, bad] of c.mutants.entries())
        variants.push({ label: bad.label, digest: expected.rejected[i].digest, result: await probe(bad.files) })
      const strong =
        comparison.status === 'changed' &&
        reference.state === 'passed' &&
        outcomes[1] &&
        'tests' in outcomes[1] &&
        reference.casesDigest === outcomes[1].casesDigest &&
        variants.every((m) => m.result.state === 'assertions' && m.result.casesDigest === reference.casesDigest)
      if (!paid && (!focus || attempt === 2))
        assert(
          strong,
          'The fixed control failed ' + n + ' ' + JSON.stringify({ comparison, outcomes, reference, variants }),
        )
      let delivered = false
      if (strong) {
        const done = await f.executor.harness!.command(
          {
            ...cmd,
            type: 'approve',
            commandId: 'approve',
            expectedVersion: compared.snapshot.version,
            confirmedCriteria: compared.snapshot.acceptance?.map((c) => c.id) ?? [],
          },
          async () => {},
        )
        assert.equal(done.snapshot.status, 'completed')
        assert.equal(done.snapshot.independentVerification?.lastResult, 'passed')
        assert.equal(done.snapshot.evidence.at(-1)?.status, 'technical_completed')
        assert.equal(await readFile(join(f.delivery, source), 'utf8'), c.reviewed[source])
        assert.equal(await readFile(join(f.delivery, suiteFile), 'utf8'), test)
        delivered = true
      }
      return {
        snapshot: compared.snapshot,
        cmd,
        data: {
          submitted: true as const,
          testHash,
          revision: revision.digest,
          comparison: comparison.status,
          outcomes,
          referenceRun: reference,
          variants,
          delivered,
        },
      }
    }
    const first = await evaluate(view, 1)
    if (!focus || first.data.comparison === 'changed') {
      emit(first.data)
      return
    }
    // A single scripted return, triggered by the public result alone. No
    // mutation labels or host-only values can influence the decision to retry.
    const beforeMs = Math.round(performance.now() - started)
    repairing = true
    await f.executor.harness!.command(
      { ...first.cmd, commandId: 'return', type: 'reject', expectedVersion: first.snapshot.version },
      async () => {},
    )
    await f.executor.settled('coding')
    const returned = (await f.get()).snapshot
    const repeat = { beforeMs, repairSpend: actor.stats.repair, plans, observed, ...(product && { activity }) }
    const files = returned.revision?.files ?? []
    const preserved =
      files.length === 2 &&
      files.some((f) => f.path === source && f.afterHash === codingDigest(c.reviewed[source]!)) &&
      files.some((f) => f.path === suiteFile && f.afterHash && f.afterHash !== first.data.testHash)
    if (returned.status !== 'review' || !returned.comparisonOffer || !preserved) {
      assert(paid, 'Scripted repair failed to produce a new comparison: ' + returned.status)
      emit({
        ...first.data,
        ...repeat,
        retry: { submitted: false, status: returned.status === 'review' ? 'out_of_scope' : returned.status },
      })
      return
    }
    assert(observed && privateAuthors === 1)
    const second = await evaluate(returned, 2)
    emit({ ...first.data, ...repeat, retry: { status: 'review', ...second.data } })
  } finally {
    await f.executor.shutdown()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
}

for (const n of issues) {
  const data = await freeze(n)
  const first = studioIssues().indexOf(n) % 2 === 0 ? 'direct' : 'partition'
  if (mode === '--paired') {
    await trial(n, first, data)
    await trial(n, first === 'direct' ? 'partition' : 'direct', data)
  } else
    await trial(
      n,
      mode === '--direct'
        ? 'direct'
        : mode === '--focused'
          ? 'focused'
          : mode === '--product'
            ? 'product'
            : 'partition',
      data,
    )
}
