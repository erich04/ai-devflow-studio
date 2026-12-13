import { challengeRequirements, decideDevelopment, type DevelopmentFailure, type NativeConversationRequest } from '@ai-devflow/shared'
import type { NativeCodingSession } from '../native-coding-session'
import { needsRegression } from './proposal'
import { checks, completed, isPlan, row } from './public-checks'

const edits = new Set(['apply_patch', 'write_file', 'rename_file', 'delete_file', 'merge_task'])

export function relevantProbes(session: NativeCodingSession) {
  if (session.parent || !session.binding) return []
  const criteria = session.acceptance.filter(row => row.objectiveVersion === session.objectiveVersion)
  const instructions = session.objectiveVersion === 1 ? [session.objective] :
    session.independentVerification?.humanInputs.filter(item => item.objectiveVersion === session.objectiveVersion).map(item => item.text) ?? []
  return challengeRequirements([...criteria.map(row => row.text), ...instructions.flatMap(text => text.split(/\r?\n/u))])
}

function errorKind(value: string): DevelopmentFailure | undefined {
  if (/^(?:File hash mismatch|Patch context|source_changed)/u.test(value)) return 'stale'
  if (value.startsWith('repair_syntax')) return 'syntax'
  if (/^(?:missing|ineffective)_regression/u.test(value)) return 'test_design'
  if (value.startsWith('failed_current_check')) return 'assertion'
}

export function developmentState(session: NativeCodingSession, remaining: number) {
  const receipts = completed(session)
  const publicChecks = checks(session, receipts)
  const last = publicChecks.at(-1)
  const sources = new Set<string>(), touched = new Set<string>()
  let consecutiveReads = 0, writes = 0, latestEdit = -1, issueIndex = -1, repeated = 0
  let issue: DevelopmentFailure | undefined
  for (const [index, r] of receipts.entries()) {
    const data = row(r.result)
    const error = errorKind(String(r.error || data?.error || ''))
    if (error) {
      repeated = error === issue ? repeated + 1 : 1
      issueIndex = index
      issue = error
    }
    if (r.effect === 'read') {
      consecutiveReads++
      if ((r.name === 'read_file' || r.name === 'read_ranges') && typeof data?.path === 'string' &&
          typeof data.hash === 'string' && !data.binary && (typeof data.content === 'string' || Array.isArray(data.ranges))) sources.add(data.path)
      continue
    }
    consecutiveReads = 0
    if (edits.has(r.name) && !r.error && data && !data.error && data.executed !== false && !data.denied) {
      latestEdit = index
      writes++
      if (Array.isArray(data.changedPaths)) for (const path of data.changedPaths) if (typeof path === 'string') touched.add(path)
      if (Array.isArray(data.sourceDiagnostics) && data.sourceDiagnostics.some(value => row(value)?.status === 'syntax_error')) {
        issueIndex = index
        repeated = issue === 'syntax' ? repeated + 1 : 1
        issue = 'syntax'
      }
    }
  }
  const latestCheck = last && last.index > latestEdit ? last : undefined
  let failure = issueIndex >= latestEdit && issueIndex > (latestCheck?.index ?? -1) ? issue : latestCheck?.failure
  let repeats = failure && failure === issue ? repeated : 0
  if (failure && latestCheck?.failure === failure) {
    for (let i = publicChecks.length - 1; i >= 0 && publicChecks[i]?.failure === failure; i--) repeats++
  }
  const revision = session.revisions.filter(r => r.objectiveVersion === session.objectiveVersion).at(-1)
  if (revision && !failure && session.deliveryEvidence.some(e => e.revisionDigest === revision.digest && e.status === 'test_failed' &&
    e.result?.independentVerification?.status !== 'invalid' && e.result?.status !== 'cancelled')) {
    const proposed = receipts.findIndex(r => r.name === 'propose_changeset' && row(r.result)?.revisionId === revision.id)
    if (proposed >= 0 && proposed >= latestEdit && proposed > (latestCheck?.index ?? -1)) failure = 'assertion'
  }
  const checked = latestCheck?.passed === true
  const suggested = decideDevelopment({ reads: sources.size, writes, consecutiveReads, remaining, ...(failure && { failure }), repeats, checked })
  const counterexamples = relevantProbes(session)
  return { ...suggested, ...(counterexamples.some(item => item.risk === 'incompatible') && {
    next: 'clarify' as const, action: 'Confirm which conflicting directive applies before editing.',
  }), ...(failure && { failure, repeats }), reads: sources.size, changedFiles: touched.size,
    ...(checked && { publicRun: 'passed, pending independent verification' }),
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
  const pause = isPlan(last) ? ['run_command', 'run_test_plan'] :
    last.name === 'propose_changeset' ? ['propose_changeset'] : edits.has(last.name) ? ['apply_patch', 'write_file'] : []
  if (!pause.length) return turn
  return { ...turn, tools: turn.tools.filter(t => !pause.includes(t.function.name)),
    systemPrompt: turn.systemPrompt + '\n重复失败。仅本轮暂停同一动作，先换一个证据源核对假设或更新计划。' }
}
