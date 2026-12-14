import { SyntaxHistory } from './syntax-history'
import { experienceAdvice } from './experience'
import { decideDevelopment, type DevelopmentFailure, type NativeConversationRequest } from '@ai-devflow/shared'
import type { NativeCodingSession } from '../native-coding-session'
import { testDelivery, needsRegression, relevantProbes } from './instructions'
import { nextCheck } from './next-check'
import { checks, completed, isPlan, observedSelection, row } from './public-checks'

const edits = new Set(['apply_patch', 'write_file', 'rename_file', 'delete_file', 'merge_task'])

function errorKind(value: string): DevelopmentFailure | undefined {
  if (/^(?:File hash mismatch|Patch context|source_changed)/u.test(value)) return 'stale'
  if (value.startsWith('repair_syntax')) return 'syntax'
  if (/^(?:regression_comparison: )?(?:missing|ineffective|unselected)_regression\b/u.test(value)) return 'test_design'
  if (value.startsWith('failed_current_check')) return 'command'
}

export function developmentState(session: NativeCodingSession, remaining: number, destination: 'conversation' | 'desktop' = 'conversation') {
  const receipts = completed(session)
  const syntaxHistory = new SyntaxHistory()
  const publicChecks = checks(session, receipts)
  const last = publicChecks.at(-1)
  const sources = new Set<string>(), touched = new Set<string>()
  let consecutiveReads = 0, writes = 0, latestEdit = -1, issueIndex = -1, repeated = 0
  let issue: DevelopmentFailure | undefined, priorIssue = ''
  function observeFailure(kind: DevelopmentFailure, index: number, key: string) {
    repeated = priorIssue === key && issue === kind ? repeated + 1 : 1
    priorIssue = key
    issueIndex = index
    issue = kind
  }
  for (const [index, r] of receipts.entries()) {
    const data = row(r.result)
    const message = String(r.error || data?.error || '')
    // A submission veto summarizes the exact failed command. Keep the
    // command's diagnosis and repeat count until the candidate changes.
    const veto = message.startsWith('failed_current_check') && last?.failure && last.index > latestEdit && last.index < index
    const error = veto ? undefined : errorKind(message)
    if (error) observeFailure(error, index, JSON.stringify([r.name, r.input.path, r.error ?? data?.error]))
    if (r.effect === 'read') {
      consecutiveReads++
      if ((r.name === 'read_file' || r.name === 'read_ranges') && typeof data?.path === 'string' &&
          typeof data.hash === 'string' && !data.binary && (typeof data.content === 'string' || Array.isArray(data.ranges))) sources.add(data.path)
      continue
    }
    consecutiveReads = 0
    if (r.effect === 'write' && edits.has(r.name) && !r.error && data && !data.error && data.executed !== false && !data.denied && !data.conflicts && !data.alreadyMerged) {
      latestEdit = index
      writes++
      if (Array.isArray(data.changedPaths)) for (const path of data.changedPaths) if (typeof path === 'string') touched.add(path)
      syntaxHistory.update(data.changedPaths,data.sourceDiagnostics)
      priorIssue = ''
    }
  }
  const latestCheck = last && last.index > latestEdit ? last : undefined
  let failure = issueIndex >= latestEdit && issueIndex > (latestCheck?.index ?? -1) ? issue : latestCheck?.failure
  let repeats = failure && failure === issue ? repeated : 0
  if (latestCheck && latestCheck.index > issueIndex && latestCheck.failure) {
    repeats = 0
    for (let i = publicChecks.length - 1; i >= 0 && publicChecks[i]?.signature === latestCheck.signature; i--) repeats++
  }
  const revision = session.revisions.filter(r => r.objectiveVersion === session.objectiveVersion).at(-1)
  if (revision && !failure && session.deliveryEvidence.some(e => e.revisionDigest === revision.digest && e.status === 'test_failed' &&
    e.result?.independentVerification?.status !== 'invalid' && e.result?.status !== 'cancelled')) {
    const proposed = receipts.findIndex(r => r.name === 'propose_changeset' && row(r.result)?.revisionId === revision.id)
    if (proposed >= 0 && proposed >= latestEdit && proposed > (latestCheck?.index ?? -1)) failure = 'assertion'
  }
  const outstanding=syntaxHistory.latest()
  if (outstanding && (!failure || failure === 'syntax' || issueIndex <= latestEdit)) {
    failure='syntax'
    repeats=outstanding.repeats
  }
  const launch = latestCheck && row(receipts[latestCheck.index]?.result)
  const stale = !!(latestCheck?.passed && launch?.candidateTests && !observedSelection(receipts, latestCheck))
  const checked = latestCheck?.passed === true && !stale
  const requested = testDelivery(session)
  const step = failure ? undefined : nextCheck(session, requested, touched, latestCheck, receipts, stale)
  const suggested = step ?? decideDevelopment({ reads: sources.size, writes, consecutiveReads, remaining, ...(failure && { failure }), repeats, checked })
  const experience = experienceAdvice(session,destination)
  const counterexamples = relevantProbes(session)
  return { ...suggested, ...(outstanding && {syntax:outstanding.location}), ...(experience && { experience }), ...(counterexamples.some(item => item.risk === 'incompatible') && {
    next: 'clarify' as const, action: 'Confirm which conflicting directive applies before editing.',
  }), ...(failure && { failure, repeats }), reads: sources.size, changedFiles: touched.size,
    ...(checked && { publicRun: 'passed, pending independent verification' }),
    ...(Object.keys(requested).length && {deliveryRequirements: {
       ...(requested.run && {run:'Run the saved plan after the final edit. Verify the result before submission.'}),
       ...(requested.fresh && {fresh:'Create a separate new test file. Exercise an existing public caller on both versions. Show the wrong result with an assertion on the original and the correct result after the fix. Avoid import or missing-function errors when adding an API.'}),
       preserve:Object.keys(requested).filter(k=>!['run','fresh'].includes(k)),
     }}),
    ...(needsRegression(session) && { regression: 'Add an executable test that distinguishes the behavior.' }),
    ...(counterexamples.length && { counterexamples }) }
}

type Turn = Pick<NativeConversationRequest, 'tools' | 'systemPrompt'>
export function focusDevelopment(session: NativeCodingSession, turn: Turn, state: ReturnType<typeof developmentState> | undefined) {
  if (!state || !turn.tools.some(t => t.function.name === 'read_file')) return turn
  const last = session.toolReceipts.at(-1)
  if (state.next !== 'replan' || !last || last.objectiveVersion !== session.objectiveVersion) return turn
  // One observation before replaying a twice-failed action. Preserve the
  // existing menu's scope and the host's stop / ask controls.
  const tail = session.transcript.at(-1)
  if (tail?.role !== 'tool' || tail.tool_call_id !== last.id) return turn
  const pause = isPlan(last) || last.name === 'read_command' ? ['run_command', 'run_test_plan'] :
    last.name === 'propose_changeset' ? ['propose_changeset'] : edits.has(last.name) ? ['apply_patch', 'write_file'] : []
  if (!pause.length) return turn
  return { ...turn, tools: turn.tools.filter(t => !pause.includes(t.function.name)),
    systemPrompt: turn.systemPrompt + '\n重复失败。仅本轮暂停同一动作，先换一个证据源核对假设或更新计划。' }
}
