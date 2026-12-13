import { testRepairHints, type TestFailureSignal } from '../packages/shared/src/test-repair'
import assert from 'node:assert/strict'
import { lstat, readFile } from 'node:fs/promises'
import { codingDigest, codingFilePath } from '../apps/desktop/electron/coding-candidate-workspace'
import { replayResponse, type ChatRequest, type Call } from './harness-delivery-replay'
import { referenceFiles, type IssueFiles, type IssueWorkload } from './issue-workloads'
import { judgeIssue } from './issue-judge'

export async function readEdits(
  root: string,
  files: IssueFiles,
  allowed: string[],
  edits: Array<{ path: string; beforeHash?: string | null; afterHash?: string | null }>,
) {
  const snapshot = { ...files }
  assert(edits.length > 0 && edits.length <= allowed.length)
  for (const edit of edits) {
    assert(allowed.includes(edit.path) && Object.hasOwn(files, edit.path))
    const name = await codingFilePath(root, edit.path)
    const stat = await lstat(name)
    assert(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024)
    const bytes = await readFile(name)
    const content = bytes.toString()
    assert(Buffer.from(content).equals(bytes))
    if ('beforeHash' in edit) {
      assert(edit.beforeHash === codingDigest(files[edit.path]!) && edit.afterHash === codingDigest(bytes))
    }
    snapshot[edit.path] = content
  }
  return snapshot
}

// Replays exercise the actual decision/tool protocols. In the filter task
// they intentionally leave the weak test in place until a blind repair.
export function issueReplay(
  task: IssueWorkload,
  files: IssueFiles,
  round: number,
  arm: string,
  stage: string,
  body: ChatRequest,
) {
  const edits = task.edits
    .filter((edit) => task.id !== 'filter' || round !== 0 || !edit.path.startsWith('test/'))
    .filter((edit) => files[edit.path] === task.files[edit.path])
  const paths = [...new Set(edits.map((edit) => edit.path))]
  const summary = 'Apply only the bounded repair.'
  function step(): string | Call {
    if (arm === 'v2') {
      assert(stage === 'analysis' || stage === 'initial')
      return JSON.stringify(
        stage === 'analysis'
          ? { stateVersion: 2, files: paths, searches: [], summary }
          : {
              stateVersion: 2,
              changes: paths.map((path) => ({
                path,
                replacements: edits
                  .filter((edit) => edit.path === path)
                  .map((edit) => ({ oldText: edit.before, newText: edit.after })),
              })),
              summary,
            },
      )
    }
    const names = body.messages.flatMap((m) =>
      m.role === 'assistant' ? (m.tool_calls?.map((call) => call.function.name) ?? []) : [],
    )
    if (arm === 'opencode') {
      const edit = edits[names.filter((n) => n === 'edit').length]
      if (!body.tools?.length || !edit) return summary
      if (names.at(-1) !== 'read') return { name: 'read', input: { filePath: edit.path } }
      return { name: 'edit', input: { filePath: edit.path, oldString: edit.before, newString: edit.after } }
    }
    assert(['v3','auto','fast','agent'].includes(arm))
    if (body.tools?.some((t) => t.function.name === 'compact_context'))
      return {
        name: 'compact_context',
        input: { summary: 'Continue the staged repair using the recorded paths and verified file hashes.' },
      }
    if (stage === 'independent-author')
      return {
        name: 'submit_independent_checks',
        input: {
          checks: [
            {
              criterionId: 'objective', baselineExpectation: 'fail',
              body:
                "const fs = await import('node:fs/promises'); check((await fs.readFile('" +
                paths[0] +
                "','utf8')).includes(" +
                JSON.stringify(edits[0]!.after) +
                '));',
            },
          ],
        },
      }
    if (arm === 'auto' && paths.length > 1 && body.tools?.some((tool) => tool.function.name === 'request_agent'))
      return { name:'request_agent', input:{ reason:'multi_file' } }
    const path = paths[names.filter((n) => n === 'apply_patch' || n === 'write_file').length]
    if (!path) return { name: 'propose_changeset', input: { summary } }
    if (names.at(-1) !== 'read_file') return { name: 'read_file', input: { path } }
    const expectedHash = JSON.parse(body.messages.filter((m) => m.role === 'tool').at(-1)?.content ?? '{}').hash
    assert(typeof expectedHash === 'string')
    if (task.id === 'transport' || task.id === 'bank')
      return { name: 'apply_patch', input: { path, expectedHash, before: edits[0]!.before, after: edits[0]!.after } }
    return { name: 'write_file', input: { path, expectedHash, content: referenceFiles(task)[path] } }
  }
  return replayResponse(body, step())
}

export async function issueControls(task: IssueWorkload) {
  const baseline = await judgeIssue(task, task.files)
  const control = await judgeIssue(task, referenceFiles(task))
  assert(baseline.failed.length && !control.failed.length)
  return { baseline: baseline.hash, controls: control.passed, baselineFailures: baseline.failed, image: control.image }
}

// The host can describe failed public behaviors and the origin of a test
// signal. Hidden examples, reference implementation and TAP values stay local.
export function repairRequest(failures: string[], diagnostic?: TestFailureSignal & { locations: string[] }) {
  const failed = (name: string) => failures.includes(name)
  const instructions = [
    'The previous proposal failed. Use the current files, preserve passing behavior and change only what the evidence requires.',
  ]
  if (failed('module-load') || failed('syntax')) {
    instructions.push(
      'The production module could not be evaluated. Resolve syntax and imports first. Other behavior checks may be blocked by this.',
    )
  } else {
    const behavior = {
      count: 'count unfinished items',
      'all-filter': 'all items and global count',
      'active-filter': 'active rows with global count',
      'completed-filter': 'completed rows with global count',
      toggle: 'recompute rows and count on a repeated render after data changes',
      empty: 'empty state with zero remaining',
    }
    const missing = Object.entries(behavior)
      .filter(([key]) => failed(key))
      .map(([, label]) => label)
    if (missing.length) instructions.push('Failed production behavior: ' + missing.join(', ') + '.')
    const network = ['network', 'dns', 'tls', 'proxy', 'reset'].filter(failed)
    if (network.length)
      instructions.push(
        'Failed mapping for ' +
          network.join(', ') +
          '. Network failures must remain network_error even if delivery is not_sent.',
      )
    if (['defaults', 'restart', 'graph-only', 'reranking-only', 'opt-out'].some(failed))
      instructions.push(
        'The startup request does not preserve per-bank choices and initialize missing switches independently.',
      )
    if (['bank-isolation', 'invalid-value', 'missing-overrides'].some(failed))
      instructions.push('Reject invalid bank configuration before sending any updates.')
    if (['version', 'confirmation', 'missions'].some(failed))
      instructions.push('Preserve the existing version check, mission updates and confirmation checks.')
    if (failed('capacity'))
      instructions.push(
        'The input_capacity_exceeded case still fails. Verify its cause maps to input_limit, separately from transport and output errors.',
      )
    if (['budget', 'length', 'size', 'format'].some(failed))
      instructions.push('Recheck preservation of existing budget, output limit and invalid format behavior.')
    if (network.length || ['capacity', 'budget', 'length', 'size', 'format'].some(failed))
      instructions.push('Preserve usage and delivery information on every path.')
    if (instructions.length === 1 && (failed('clean-control') || failed('detect-filter-mutation')))
      instructions.push('The implementation passed all behavior probes. Repair the test only.')
  }
  if (failed('clean-control')) {
    instructions.push(
      'Your test fails even with a known-good implementation. Check the fixture against the actual component and the type of the asserted public result first. Mutation sensitivity cannot be evaluated yet.',
    )
  } else if (failed('project-tests')) {
    instructions.push(
      'The tests pass on a known-good implementation but fail on your production code. Check the production behavior before changing the tests.',
    )
  }
  if (!failed('clean-control') && failed('detect-filter-mutation')) {
    instructions.push(
      'The test is too weak. Exercise a case that distinguishes the requested behavior from the filtering bug. Verify the visible output so the wrong implementation fails by assertion.',
    )
  }
  if (diagnostic) {
    const frames = diagnostic.locations
      .filter((path) => /^(?:src\/(?:dom|store)\.js|test\/remaining\.test\.js):[1-9]\d{0,5}$/u.test(path))
      .slice(0, 3)
    if (frames.length) instructions.push('Candidate frames: ' + frames.join(', ') + '.')
    instructions.push(...testRepairHints(diagnostic))
  }
  return '\n' + instructions.join(' ')
}

/** Capture only allowed tool names. A failed diagnostic read must not mask
 * the original provider error or turn a failed run into a successful one. */
export async function runTracedSession(
  send: () => Promise<unknown>,
  list: () => Promise<import('../apps/desktop/electron/opencode-http-adapter').OpencodeMessage[]>,
  trace: string[],
  observeTool?: (part: unknown) => void,
) {
  async function record() {
    for (const message of await list()) {
      if (message.info.role !== 'assistant') continue
      for (const part of message.parts) {
        if (!part || typeof part !== 'object' || !('type' in part) || part.type !== 'tool') continue
        observeTool?.(part)
        const name = 'tool' in part && typeof part.tool === 'string' ? part.tool : ''
        trace.push(['read', 'edit', 'write', 'apply_patch', 'grep', 'glob'].includes(name) ? name : 'other')
      }
    }
  }
  try {
    await send()
  } catch (failure) {
    await record().catch(() => {})
    throw failure
  }
  await record()
}

// Score only the current wire view. Counts include visible history and are
// deliberately not cumulative. No reference text or file names leave the judge.
export function issueEvidence(task: IssueWorkload, messages: readonly { role: string; content?: unknown }[]) {
  const { path, before } = task.edits[0]!
  const view = { located: false, reads: 0, anchor: false, errors: 0 }
  for (const message of messages) {
    if ((message.role !== 'tool' && message.role !== 'user') || typeof message.content !== 'string') continue
    try {
      const value = JSON.parse(message.content)
      if (message.role === 'user') {
        if (
          Array.isArray(value?.baselineIdentifierLocations) &&
          value.baselineIdentifierLocations.some((loc: { path?: string } | null) => loc?.path === path)
        )
          view.located = true
        continue
      }
      if (message === messages.at(-1) && Number.isSafeInteger(value?.devflowRuntimeState?.discovery?.groups))
        Object.assign(view, { guided: true })
      if (value?.error) view.errors++
      if (value?.path !== path) continue
      const pages: unknown[] = Array.isArray(value.ranges) ? value.ranges : [value]
      for (const page of pages) {
        if (typeof page !== 'object' || page === null || !('content' in page) || typeof page.content !== 'string')
          continue
        view.reads++
        if (page.content.includes(before.trim())) view.anchor = true
      }
    } catch {
      // A summary or a non-JSON tool response is not evidence of a source read.
    }
  }
  return view
}
