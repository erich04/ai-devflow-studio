import { fileEdits, textEdits } from './file-edits'
import { diagnosticAdvice } from './diagnostic-edit'
import { deliveryAdvice } from './delivery-repair'
import { SyntaxHistory, type SyntaxLocation } from './syntax-history'
import { experienceAdvice } from './experience'
import { decideDevelopment, redactSensitiveText, type DevelopmentFailure, type NativeConversationRequest } from '@ai-devflow/shared'
import type { NativeCodingSession } from '../native-coding-session'
import { testDelivery, needsRegression, relevantProbes } from './instructions'
import { nextCheck } from './next-check'
import { failedTestAdvice } from './test-types'
import { typeReview } from './type-preview'
import { importAdvice, importRepair } from './node-import-repair'
import { newTestFailure } from './new-test-failure'
import { checks, completed, isPlan, observedPass, row } from './public-checks'

function errorKind(value: string): DevelopmentFailure | undefined {
  if (/^(?:File hash mismatch|Patch context|source_changed)/u.test(value)) return 'stale'
  if (value.startsWith('repair_syntax')) return 'syntax'
  if (value.startsWith('duplicate_implementation:')) return 'duplicate_implementation'
  if (/^(?:regression_comparison: )?(?:missing|ineffective|unselected)_regression\b/u.test(value)) return 'test_design'
  if (value.startsWith('failed_current_check')) return 'command'
}

function syntaxAdvice({ path, line, column, code, omission }: SyntaxLocation, rethink?: string, correction?: string) {
  if (code === 'invalid_regexp')
    return (rethink ? rethink + ' ' : '') + 'The host could not compile a regular expression literal at ' +
      redactSensitiveText(path).value + ':' + line + ':' + column +
      '. Check the escapes, character classes and flags against the original. Preserve the intended matches. Run the saved tests.'
  if (!omission) return
  const name = { ')': 'closing parenthesis', ']': 'closing bracket', '}': 'closing brace' }[omission]
  const evidence = 'An in-memory parse succeeded after removing just one ' + name + " '" + omission + "' at " +
    redactSensitiveText(path).value + ':' + line + ':' + column +
    '. The probe did not edit the file.'
  if (rethink) return rethink + ' ' + evidence + ' Inspect the grouping around this location first.'
  if (correction) return evidence + ' ' + correction
  return evidence + ' Verify the grouping, patch locally and preserve every assertion. Rerun the saved checks.'
}

// Retain only verified locations, never raw feedback from the tool or compiler.
function methodLocations(value: unknown) {
  const pair = row(value)
  if (!pair || typeof pair.path !== 'string' || typeof pair.hash !== 'string' || !/^[a-f0-9]{64}$/u.test(pair.hash)) return
  const point = (item: unknown) => {
    const p = row(item)
    if (p && typeof p.line === 'number' && Number.isSafeInteger(p.line) && p.line > 0 &&
        typeof p.column === 'number' && Number.isSafeInteger(p.column) && p.column > 0) return p.line + ':' + p.column
  }
  const first = point(pair.first), second = point(pair.second)
  if (first && second) return { path: pair.path, first, second }
}

export function developmentState(session: NativeCodingSession, remaining: number, destination: 'conversation' | 'desktop' = 'conversation') {
  const receipts = completed(session)
  const syntaxHistory = new SyntaxHistory()
  const conflicts = new Map<string, NonNullable<ReturnType<typeof methodLocations>>>()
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
    // A user-authorized extra command may have changed files. Its output
    // cannot attest to the tree. Wait for an edit receipt or a saved run.
    if (r.name === 'run_command' && !isPlan(r) && data?.id === session.id + ':' + r.id) latestEdit = index
    if (r.effect === 'write' && fileEdits.has(r.name) && !r.error && data && !data.error && data.executed !== false && !data.denied && !data.conflicts && !data.alreadyMerged) {
      if (Array.isArray(data.changedPaths) && !data.changedPaths.length) {
        // A no-op cannot fix a failed check or prove another syntax error.
        // An intervening out-of-band change can still invalidate a pass.
        if (last && last.index < index && (!last.digest || last.digest !== data.revision)) latestEdit = index
        continue
      }
      latestEdit = index
      writes++
      if (Array.isArray(data.changedPaths)) for (const path of data.changedPaths) if (typeof path === 'string') touched.add(path)
      syntaxHistory.update(data.changedPaths,data.sourceDiagnostics)
      priorIssue = ''
      const changed = data.changedPaths
      if (Array.isArray(changed)) {
        for (const path of changed) if (typeof path === 'string') conflicts.delete(path)
        if (Array.isArray(data.duplicateMethods)) for (const item of data.duplicateMethods) {
          const pair = methodLocations(item)
          if (!pair || !changed.includes(pair.path)) continue
          conflicts.set(pair.path, pair)
          observeFailure('duplicate_implementation', index, JSON.stringify(pair))
        }
      }
    }
  }
  const latestCheck = last && last.index > latestEdit ? last : undefined
  let failure = issueIndex >= latestEdit && issueIndex > (latestCheck?.index ?? -1) ? issue : latestCheck?.failure
  let repeats = failure && failure === issue ? repeated : 0
  if (latestCheck && latestCheck.index > issueIndex && latestCheck.failure) {
    repeats = 0
    for (let i = publicChecks.length - 1; i >= 0 && publicChecks[i]?.signature === latestCheck.signature; i--) repeats++
  }
  const newFailure = latestCheck && latestCheck.index > issueIndex && failure === 'assertion'
    ? newTestFailure(session, receipts, publicChecks) : undefined
  if (newFailure?.repeats !== undefined) repeats = newFailure.repeats
  const outstanding=syntaxHistory.latest({ preferRepeated: true })
  if (outstanding && (!failure || failure === 'syntax' || issueIndex <= latestEdit)) {
    failure='syntax'
    repeats=outstanding.repeats
  }
  const conflict = conflicts.values().next().value
  if (!failure && conflict) {
    failure = 'duplicate_implementation'
    repeats = 1
  }
  const missingImport = failure === 'environment' && latestCheck && latestCheck.index > issueIndex
    && session.binding?.includeNewTests && session.binding.executionGranted
    ? importRepair(receipts, publicChecks) : undefined
  if (missingImport) {
    failure = 'test_import'
    repeats = missingImport.repeats
  }
  const checked = !!latestCheck && observedPass(receipts, latestCheck)
  const stale = !!latestCheck?.passed && !checked
  const requested = testDelivery(session)
  const delivery = deliveryAdvice(session, receipts, latestEdit, publicChecks)
  const repair = failure ? undefined : delivery?.step
  failure ??= delivery?.failure
  const step = failure ? undefined : nextCheck(session, requested, touched, latestCheck, receipts, stale)
  const preview = !failure && !latestCheck && remaining > 2
    ? (latestEdit === receipts.length - 1 ? importAdvice(session, receipts[latestEdit]) : undefined) ??
      typeReview(session, receipts[latestEdit])
    : undefined
  const suggested = preview ?? repair ?? step ?? decideDevelopment({ reads: sources.size, writes, consecutiveReads, remaining, ...(failure && { failure }), repeats, checked })
  const experience = experienceAdvice(session,destination)
  const counterexamples = relevantProbes(session)
  const callerAdvice = failure === 'assertion' && latestCheck && latestCheck.index > issueIndex
    ? failedTestAdvice(session,receipts,latestCheck,latestEdit) : undefined
  const syntaxAction = failure === 'syntax' && outstanding
    ? syntaxAdvice(outstanding.location, suggested.next === 'replan' ? suggested.action : undefined,
        diagnosticAdvice(session, receipts[latestEdit], outstanding.location.path))
    : undefined
  const failedEdit = receipts[issueIndex]
  const repeatedContext = failure === 'stale' && issue === failure && repeats > 1 &&
    failedEdit?.name === 'apply_patch' && String(failedEdit.error || row(failedEdit.result)?.error || '').startsWith('Patch context ')
  const method = failure === 'duplicate_implementation' && conflict
    ? { action: suggested.action + ' Check ' + redactSensitiveText(conflict.path).value + ':' + conflict.first + ' and ' + conflict.second + '.' }
    : undefined
  return { ...suggested, ...method, ...(syntaxAction && { action: syntaxAction }), ...(repeatedContext && {
    action: suggested.action + ' Read just the intended lines with read_ranges. Once verified, for one visible unique range use apply_patch with before="" and beforeRange={startLine,limit}, the current expectedHash and after. Keep all other lines. Never replace the whole file with a fragment.',
  }), ...(missingImport && { action: missingImport.action }), ...(newFailure && failure === 'assertion' && { action: newFailure.action, ...(newFailure.replan && { next: 'replan' as const }) }), ...(callerAdvice && { action: callerAdvice + ' ' + (newFailure?.action ?? suggested.action) }), ...(outstanding && { syntax: {
      ...outstanding.location, repeats: outstanding.repeats,
      ...(syntaxHistory.pendingFiles > 1 && { pendingFiles: syntaxHistory.pendingFiles }),
    } }), ...(experience && { experience }), ...(counterexamples.some(item => item.risk === 'incompatible') && {
    next: 'clarify' as const, action: 'Confirm which conflicting directive applies before editing.',
  }), ...(failure && { failure, repeats }), reads: sources.size, changedFiles: touched.size,
    ...(checked && { publicRun: delivery?.publicRun ?? 'passed, pending independent verification' }),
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
    last.name === 'propose_changeset' ? ['propose_changeset'] : fileEdits.has(last.name) ? [...textEdits] : []
  if (!pause.length) return turn
  return { ...turn, tools: turn.tools.filter(t => !pause.includes(t.function.name)),
    systemPrompt: turn.systemPrompt + '\n仅本轮暂停重复动作，先换一个证据源核对假设或更新计划。' }
}
