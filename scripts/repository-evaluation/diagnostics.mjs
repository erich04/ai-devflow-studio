// Keep causes separate from outcomes. No raw commands, paths, identities,
// private programs, rejection texts or transcript content leave the run.
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { readJson } from './study.mjs'
import { safeJson } from './workspace.mjs'

export function permissionCounts(events, id) {
  if (!id || !Array.isArray(events)) return null
  const seen = new Map()
  const row = { approved: 0, rejected: 0, shell: 0, unsupported: 0, gitWrite: 0, other: 0 }
  for (const event of events) {
    const m = event?.metadata
    if (
      event?.codingRunId !== id ||
      event.kind !== 'permission' ||
      m?.origin !== 'permission_policy' ||
      typeof m.requestId !== 'string' ||
      !['approved', 'rejected'].includes(m.decision)
    )
      continue
    const key = JSON.stringify([m.decision, m.code])
    if (seen.has(m.requestId)) {
      if (seen.get(m.requestId) !== key) throw Error('Conflicting policy decisions')
      continue
    }
    seen.set(m.requestId, key)
    row[m.decision]++
    if (m.decision === 'approved') continue
    if (m.code === 'shell_escape_disabled') row.shell++
    else if (m.code === 'command_unsupported') row.unsupported++
    else if (m.code === 'git_write_disabled') row.gitWrite++
    else row.other++
  }
  return row
}

export function authorCounts(authors) {
  if (!authors.length) return null
  const drafts = authors.flatMap((author) => author.independentVerification?.drafts ?? [])
  const gap = (d) => d?.feedback?.startsWith('Incomplete independent behavior coverage.') === true
  const count = (fn) => drafts.filter(fn).length
  return {
    authors: authors.length,
    drafts: drafts.length,
    firstCoverageGap: drafts.length ? gap(drafts[0]) : null,
    coverageGaps: count(gap),
    selections: count((d) => d.selection),
    preflightPassed: count((d) => d.preflightStatus === 'valid'),
    preflightFailed: count((d) => d.preflightStatus === 'invalid'),
    truncated: count((d) => d.truncated),
  }
}

// Shape only. A changes-shaped reply can still contain unusable replacements.
// Missing or unidentified records must not count as evidence of a wrong shape.
export function editReply(model) {
  if (
    model?.index !== 1 ||
    model.kind !== 'structured' ||
    model.request?.purpose !== 'native-tool' ||
    typeof model.request.userPrompt !== 'string' ||
    !Object.hasOwn(model.result ?? {}, 'value')
  )
    return null
  const input = JSON.parse(model.request.userPrompt)
  if (input?.phase !== 'initial') return null
  const value = model.result.value
  if (value?.stateVersion !== 2) return 'other'
  const keys = Object.keys(value).sort().join(' ')
  if (keys === 'files searches stateVersion summary' && Object.keys(value).length === 4) return 'analysis'
  return keys === 'changes stateVersion summary' && Object.keys(value).length === 3 ? 'changes' : 'other'
}

// A request or an unchanged rewrite is not evidence of a candidate edit.
export function changedCandidate({ name, status, result, error }) {
  return (
    status === 'completed' &&
    ['write_file', 'apply_patch', 'retry_last_write', 'delete_file', 'rename_file', 'merge_task'].includes(name) &&
    !error &&
    !result?.error &&
    !result?.denied &&
    result?.executed !== false &&
    !result?.conflicts &&
    !result?.alreadyMerged &&
    Array.isArray(result?.changedPaths) &&
    result.changedPaths.some((p) => typeof p === 'string' && p)
  )
}

// These events can coincide or occur out of order. Keep attempts separate
// from approved handoff and never promote a tool receipt to a delivery.
export function nativeProgress(root, authors) {
  if (!root) return null
  const completed = (root.toolReceipts ?? []).filter((r) => r.status === 'completed')
  const successful = completed.filter(
    ({ error, result }) => !error && result && !result.error && !result.denied && result.executed !== false,
  )
  return {
    read: successful.some(
      ({ name, result }) =>
        ['read_file', 'read_ranges'].includes(name) &&
        typeof result.path === 'string' &&
        typeof result.hash === 'string' &&
        /^[a-f0-9]{64}$/u.test(result.hash) &&
        (typeof result.content === 'string' || Array.isArray(result.ranges)),
    ),
    edited: completed.some(changedCandidate),
    ranPlan: successful.some(
      ({ name, input, result, id }) =>
        (name === 'run_test_plan' || (name === 'run_command' && input?.planIndex === 0)) &&
        result.id === root.id + ':' + id &&
        ['running', 'passed', 'failed', 'timed_out', 'cancelled'].includes(result.status),
    ),
    proposed: completed.some(({ name }) => name === 'propose_changeset'),
    revision: (root.revisions?.length ?? 0) > 0,
    planRejected: authors.some((a) => a.pauseReason === 'independent_verification_plan_invalid'),
    rootUnknown: (root.attempts ?? []).some((a) => a.status === 'unknown' && !a.acknowledgedBy),
  }
}

export async function diagnostics(root, trial) {
  const id = trial.codingRun?.id
  const read = async (relative) => {
    const file = join(root, relative)
    return existsSync(file) ? readJson(await safeJson(root, file)) : null
  }
  if (trial.engine === 'native-v2')
    return { policy: null, author: null, initialReply: editReply(await read('model-1.json')) }
  const policy = trial.engine === 'opencode' ? permissionCounts(await read('events.json'), id) : null
  const native = trial.engine === 'native-v3' && id ? await read('session.json') : null
  const authors = []
  if (native) {
    if (native.codingRunId !== id) throw Error('Coding session mismatch')
    for (const binding of native.acceptanceWorkers ?? []) {
      if (!/^native-acceptance-[a-f0-9]{40}$/u.test(binding.sessionId)) throw Error('Invalid author id')
      const worker = await read('private-acceptance/' + binding.sessionId + '.json')
      if (!worker) return { policy, author: null }
      const owner = worker.privateAcceptanceFor
      if (
        worker.id !== binding.sessionId ||
        owner?.rootCodingRunId !== id ||
        owner.rootSessionId !== native.id ||
        owner.objectiveVersion !== binding.objectiveVersion ||
        owner.sourceDigest !== binding.sourceDigest ||
        owner.baselineDigest !== binding.baselineDigest
      )
        throw Error('Mismatched author session')
      authors.push(worker)
    }
    if (!authors.length && native.independentVerification?.drafts?.length) authors.push(native)
  }
  return { policy, author: authorCounts(authors), ...(native && { progress: nativeProgress(native, authors) }) }
}
