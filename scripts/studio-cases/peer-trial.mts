// The host scores the same frozen candidate before and after the optional review.
// No approval, user workspace, actual repo execution, gold answer or score feedback.
import assert from 'node:assert/strict'
import { readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  CodingHarnessSnapshot,
  NativeConversationRequest,
  NativeConversationResponse,
} from '../../packages/shared/src/index.ts'
import { codingHarnessFixture, codingToolReply } from '../../apps/desktop/electron/native-coding-test-fixture.ts'
import { codingDigest, CodingCandidateWorkspace } from '../../apps/desktop/electron/coding-candidate-workspace.ts'
import { mutateNativeCodingSession } from '../../apps/desktop/electron/native-coding-session.ts'
import { issueLimits } from '../harness-trial-budget.mts'
import { judgeIssue } from '../issue-judge.ts'
import type { IssueFiles } from '../issue-workloads.ts'
import { studioIssues } from './catalog.ts'
import { studioControls } from './controls.ts'
import { peerProvider, type Stage } from './peer-provider.mts'

const [flag, experiment, ...options] = process.argv.slice(2)
const reverse = options.includes('--reverse')
const [filter, ...rest] = options.filter((v, i) => !reverse || i !== options.indexOf('--reverse'))
const paid = flag === '--deepseek',
  key = paid ? process.env.DEEPSEEK_API_KEY : undefined
delete process.env.DEEPSEEK_API_KEY
const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE ?? ''
const issues = studioIssues().filter((n) => !filter || filter === '--issue=' + n)
assert(
  (paid ? Boolean(key) : flag === '--fixture') &&
    ['--controls', '--delivery', '--matched'].includes(experiment ?? '') &&
    (!reverse || experiment === '--matched') &&
    !rest.length &&
    issues.length,
  'Use --fixture or --deepseek, --controls, --delivery or --matched and optional --issue=N. In matched mode, --reverse swaps the initial branch.',
)
assert(/^node@sha256:[a-f0-9]{64}$/u.test(image), 'Set a pinned DEVFLOW_ACCEPTANCE_IMAGE')
const controls = (
  await readFile(new URL('../../docs/validation/2026-12-12-studio-cases/controls.jsonl', import.meta.url), 'utf8')
)
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line))
const elapsed = (start: number) => Math.round(performance.now() - start)
type Controls = Awaited<ReturnType<typeof studioControls>>
type Proposal = { label: string; files: IssueFiles; hash: string }
type Fixture = Awaited<ReturnType<typeof codingHarnessFixture>>

async function score(f: Fixture, c: Controls, v: CodingHarnessSnapshot) {
  const path = c.task.allowed[0]!
  if (
    v.status !== 'review' ||
    !v.revision ||
    v.revision.files.length !== 1 ||
    v.revisionPage?.total !== 1 ||
    v.revision.files[0]?.path !== path
  )
    return
  const root = await f.store.getNativeCodingSession('native-coding')
  const workspace = await CodingCandidateWorkspace.open(root!.binding!.workspaceRoot)
  const revision = await workspace.revision(v.revision.id)
  const file = revision?.operations[0]
  assert(
    revision &&
      revision.digest === v.revision.digest &&
      revision.operations.length === 1 &&
      file?.path === path &&
      file.before?.hash === codingDigest(c.baseline[path]!) &&
      file.after &&
      file.before.mode === file.after.mode,
  )
  const content = (await workspace.blob(file.after.hash)).toString('utf8')
  assert(codingDigest(content) === file.after.hash)
  const result = await judgeIssue(c.task, { ...c.baseline, [path]: content })
  return { hash: result.hash, revision: revision.digest, passed: result.passed.length, failed: result.failed }
}

type Tape = {
  response: NativeConversationResponse
  checkpoint: ReturnType<ReturnType<typeof peerProvider>['checkpoint']>
}[]
type Pair = { branch: 'self' | 'peer'; tape: Tape; replay: boolean; requireHash?: string }

async function trial(c: Controls, proposal?: Proposal, pair?: Pair) {
  const remote = peerProvider(key)
  const path = c.task.allowed[0]!
  let stage: Stage = 'author',
    call = 0
  let replayIndex = 0
  const model = async (input: NativeConversationRequest) => {
    if (pair?.replay && stage === 'author') {
      const item = pair.tape[replayIndex++]
      assert(item)
      remote.consumeReplay(item.checkpoint)
      return structuredClone(item.response)
    }
    if (paid && (stage !== 'author' || !proposal)) return remote.ask(input, stage)
    const results = input.messages.filter((m) => m.role === 'tool').map((m) => JSON.parse(m.content))
    const tool = (name: string, args: unknown) => codingToolReply('fixture-' + stage + '-' + ++call, name, args)
    if (stage === 'review') {
      if (!results.length || results.at(-1)?.nextOffset != null)
        return tool('inspect_diff', { path, offset: results.at(-1)?.nextOffset ?? 0 })
      const masked = results.some((r) => r.masked)
      return tool('report_findings', {
        verdict: proposal?.label === 'reviewed' ? (masked ? 'inconclusive' : 'ready') : 'changes_requested',
        summary: 'Scripted transport exercise',
        sources: [path],
      })
    }
    if (!results.length || (stage !== 'author' && results.at(-1).revisionId)) return tool('read_file', { path })
    if (results.at(-1).hash)
      return tool('write_file', {
        path,
        expectedHash: results.at(-1).hash,
        content: proposal?.files[path] ?? (stage === 'author' ? c.mutants[0]!.files[path] : c.reviewed[path]),
      })
    return tool('propose_changeset', { summary: 'Proposed implementation' })
  }
  const f = await codingHarnessFixture(
    async (input) => {
      const response = await model(input)
      if (pair && !pair.replay && stage === 'author')
        pair.tape.push({ response: structuredClone(response), checkpoint: remote.checkpoint() })
      return response
    },
    'npm test',
    remote.provider,
    undefined,
    {
      mode: 'agent',
      containerImage: image,
      userInstruction: c.task.objective,
      omitSampleSource: true,
      baselineFiles: c.baseline,
      taskTokens: 200000,
    },
  )
  try {
    const before = (await f.get()).snapshot
    await mutateNativeCodingSession(f.store, before.sessionId, (d) => {
      d.limits.maxSteps = issueLimits.calls
    })
    const started = performance.now()
    // Leave the user gate closed and use a separate hidden judge for both arms.
    await f.executor.harness!.command(
      {
        protocolVersion: 2,
        codingRunId: 'coding',
        commandId: 'authorize',
        type: 'authorize',
        profile: 'container',
        expectedVersion: (await f.get()).snapshot.version,
        manualValidationPlan:
          'Submit a frozen proposal. An isolated external judge will assess it. Do not claim tests were run.',
      },
      async () => {},
    )
    await f.executor.settled('coding')
    const initial = (await f.get()).snapshot
    const authorMs = elapsed(started)
    const first = await score(f, c, initial)
    if (proposal) assert.equal(first?.hash, proposal.hash, 'Expected the supplied control unchanged')
    if (pair?.replay) {
      assert.equal(replayIndex, pair.tape.length)
      assert(first && first.hash === pair.requireHash, 'The counterpart must start from the identical proposal')
    }
    const record = {
      issue: c.task.issue,
      label: proposal?.label ?? 'implementation',
      paid,
      image,
      objectiveDigest: codingDigest(c.task.objective),
      status: initial.status,
      first,
      authorMs,
      spend: remote.stats,
    }
    if (!first || !initial.reviewOffer) return { ...record, final: first }
    if (pair?.branch === 'self') {
      stage = 'self'
      const start = performance.now()
      await f.executor.harness!.command(
        {
          protocolVersion: 2,
          codingRunId: 'coding',
          commandId: 'self-check',
          type: 'steer',
          expectedVersion: initial.version,
          text: 'Recheck this candidate yourself against the original objective. Look for concrete counterexamples, including boundary cases. Do not assume an error. If correct, call propose_changeset without editing. Otherwise repair it and propose once. No new requirements. Do not delegate.',
        },
        async () => {},
      )
      await f.executor.settled('coding')
      const updated = (await f.get()).snapshot
      const selfMs = elapsed(start)
      return { ...record, selfMs, selfStatus: updated.status, final: await score(f, c, updated) }
    }
    stage = 'review'
    const reviewStart = performance.now()
    const requested = await f.executor.harness!.command(
      {
        protocolVersion: 2,
        codingRunId: 'coding',
        commandId: 'review',
        type: 'request_review',
        expectedVersion: initial.version,
        revisionDigest: first.revision,
        objectiveVersion: initial.objectiveVersion,
      },
      async () => {},
    )
    const id = requested.snapshot.peerReview?.codingRunId
    assert(id)
    await f.executor.settled(id)
    const view = (await f.get()).snapshot
    const reviewMs = elapsed(reviewStart)
    const review = view.peerReview
    assert(review && review.revisionDigest === first.revision && review.verdict !== 'pending')
    const child = await f.store.getNativeCodingSession('native-' + id)
    assert(child?.parent?.role === 'reviewer')
    const trace = child.toolReceipts.map((r) => r.name)
    const pages = child.toolReceipts
      .filter((r) => r.name === 'inspect_diff')
      .map((r) => {
        const value = r.result as
          | { offset?: number; nextOffset?: number | null; masked?: boolean; unavailable?: string; error?: string }
          | undefined
        return {
          offset: value?.offset,
          next: value?.nextOffset,
          reason: value?.unavailable ?? (value?.masked ? 'masked' : value?.error ? 'error' : undefined),
        }
      })
    assert(
      trace.every(
        (name) =>
          !['write_file', 'apply_patch', 'run_command', 'call_mcp', 'memory_search', 'run_test_plan'].includes(name),
      ),
    )
    const result = {
      ...record,
      reviewMs,
      verdict: review.verdict,
      summary: review.summary,
      sources: review.sources,
      trace,
      pages,
      attempts: child.attempts.length,
      childStatus: child.status,
    }
    if (proposal || review.verdict !== 'changes_requested') return { ...result, final: first }
    stage = 'repair'
    const repairStart = performance.now()
    await f.executor.harness!.command(
      {
        protocolVersion: 2,
        codingRunId: 'coding',
        commandId: 'return-for-repair',
        type: 'reject',
        expectedVersion: view.version,
        revisionDigest: first.revision,
        objectiveVersion: initial.objectiveVersion,
      },
      async () => {},
    )
    await f.executor.settled('coding')
    const updated = (await f.get()).snapshot
    const repairMs = elapsed(repairStart)
    const final = await score(f, c, updated)
    return { ...result, repairMs, repairStatus: updated.status, final }
  } finally {
    await f.executor.shutdown()
    await f.store.close()
    try {
      assert.equal(await readFile(join(f.delivery, path), 'utf8'), c.baseline[path])
    } finally {
      await rm(f.root, { recursive: true, force: true })
    }
  }
}
for (const issue of issues) {
  const c = await studioControls(issue),
    expected = controls.find((r) => r.issue === issue)
  const original = await judgeIssue(c.task, c.baseline)
  assert(expected && original.hash === expected.original && original.failed.length)
  if (experiment === '--matched') {
    const tape: Tape = []
    const first = (studioIssues().indexOf(issue) % 2 === 0) !== reverse ? 'peer' : 'self'
    const a = await trial(c, undefined, { branch: first, tape, replay: false })
    if (!a.first) {
      console.log(JSON.stringify({ issue, paid, reverse, order: first, seed: a }))
      continue
    }
    const b = await trial(c, undefined, {
      branch: first === 'self' ? 'peer' : 'self',
      tape,
      replay: true,
      requireHash: a.first.hash,
    })
    assert.deepEqual(a.spend.author, b.spend.author)
    assert.deepEqual(a.first.failed, b.first?.failed)
    console.log(
      JSON.stringify({
        issue,
        paid,
        reverse,
        order: first,
        self: first === 'self' ? a : b,
        peer: first === 'peer' ? a : b,
      }),
    )
    continue
  }
  if (experiment === '--delivery') {
    console.log(JSON.stringify(await trial(c)))
    continue
  }
  const proposals = [{ label: 'reviewed', files: c.reviewed }, ...c.mutants]
  const offset = studioIssues().indexOf(issue) % 3
  for (const item of [...proposals.slice(offset), ...proposals.slice(0, offset)]) {
    const hash =
      item.label === 'reviewed'
        ? expected.reviewed
        : expected.rejected.find((r: { label: string }) => r.label === item.label)?.digest
    assert(hash)
    const receipt = await trial(c, { ...item, hash })
    assert.equal(receipt.first?.failed.length === 0, item.label === 'reviewed')
    console.log(JSON.stringify(receipt))
  }
}
