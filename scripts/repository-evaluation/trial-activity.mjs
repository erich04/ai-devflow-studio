import { createHash } from 'node:crypto'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { DatabaseSync } from 'node:sqlite'
import { assessFiles } from './judge.mjs'
import { assertClosed } from './closure.mjs'
import { readJson, fileSha } from './study.mjs'
import { safeJson, contained } from './workspace.mjs'
import { screenRequest } from './outbound.mjs'

// A request to write can be rejected. Native receipts are durable but lack a
// per-tool timestamp. Bound the actual event by messages on either side.
export function nativeWindow(receipts, models, start) {
  const edit = receipts.find(
    (r) =>
      r.effect === 'write' &&
      r.status === 'completed' &&
      !r.error &&
      !r.result?.error &&
      r.result?.executed !== false &&
      !r.result?.denied &&
      ['write_file', 'apply_patch', 'retry_last_write', 'delete_file', 'rename_file'].includes(r.name) &&
      r.result?.changedPaths?.some((p) => typeof p === 'string' && p),
  )
  if (!edit) return null
  const main = models.filter((m) => m.request?.nativeOperation?.purpose === 'coding')
  const replies = main.filter((m) =>
    m.result?.toolCalls?.some((t) => t.id === edit.id && t.function?.name === edit.name),
  )
  if (replies.length !== 1) return null
  const lowerMs = Date.parse(replies[0].completedAt) - start
  const next = main.find((m) => m.request.messages?.some((t) => t.role === 'tool' && t.tool_call_id === edit.id))
  const upperMs = next ? Date.parse(next.startedAt) - start : null
  if (
    !Number.isSafeInteger(lowerMs) ||
    lowerMs < 0 ||
    (upperMs !== null && (!Number.isSafeInteger(upperMs) || upperMs < lowerMs))
  )
    return null
  return { lowerMs, upperMs }
}
// Request wall time includes network and server time. It omits local setup.
// A proposal may be blocked before the host creates a reviewable revision.
// Local request records include incomplete calls. Only account for the message
// array. Reconstruct what the same correction would cost in UTF-8 bytes with
// its repeated fields inlined. Never export the baseline or the answers.
export function authorInputSize(models) {
  const summary = { bytes: 0, expandedBytes: 0, references: 0, referencedCalls: 0 }
  const size = (messages) => Buffer.byteLength(JSON.stringify(messages))
  for (const { request } of models) {
    if (request?.nativeOperation?.purpose !== 'coding-acceptance-plan') continue
    const { messages } = request
    const bytes = size(messages)
    summary.bytes += bytes
    const last = messages.at(-1)
    const current = last?.role === 'user' ? JSON.parse(last.content) : {}
    if (!Object.hasOwn(current, 'reusedEvidence')) {
      summary.expandedBytes += bytes
      continue
    }
    const first = messages[0]
    if (messages.length < 2 || first.role !== 'user') throw Error('Missing author reference')
    const prior = JSON.parse(first.content)
    const { instruction, ...refs } = current.reusedEvidence
    delete current.reusedEvidence
    if (!instruction || !Object.keys(refs).length) throw Error('Empty author reference')
    for (const [field, digest] of Object.entries(refs)) {
      if (
        !Object.hasOwn(prior, field) ||
        !Array.isArray(prior[field]) ||
        Object.hasOwn(current, field) ||
        createHash('sha256').update(JSON.stringify(prior[field])).digest('hex') !== digest
      )
        throw Error('Invalid author reference')
      Object.defineProperty(current, field, { value: prior[field], enumerable: true })
      summary.references++
    }
    summary.referencedCalls++
    summary.expandedBytes += size([...messages.slice(0, -1), { ...last, content: JSON.stringify(current) }])
  }
  return summary
}

export function activityTimes(models, start) {
  const author = 'coding-acceptance-plan'
  const calls = models.map((m) => ({
    purpose: m.request?.nativeOperation?.purpose,
    from: Date.parse(m.startedAt) - start,
    to: Date.parse(m.completedAt) - start,
    submit: m.result?.toolCalls?.some((t) => t.function?.name === 'propose_changeset'),
  }))
  const intervals = calls.filter(
    (c) => Number.isSafeInteger(c.from) && Number.isSafeInteger(c.to) && c.from >= 0 && c.to >= c.from,
  )
  const offer = intervals.filter((c) => c.purpose === 'coding' && c.submit).map((c) => c.to)
  const firstOfferMs = offer.length ? Math.min(...offer) : null
  const times = [
    ...new Set([...intervals.flatMap((c) => [c.from, c.to]), ...(firstOfferMs === null ? [] : [firstOfferMs])]),
  ].sort((a, b) => a - b)
  let authorRequestMs = 0,
    overlappingCodingMs = 0,
    afterFirstOfferMs = firstOfferMs === null ? null : 0
  for (let i = 0; i < times.length - 1; i++) {
    const current = times[i],
      delta = times[i + 1] - current
    const includes = (purpose) =>
      intervals.some((c) => c.from <= current && c.to > current && c.purpose === purpose)
    if (!includes(author)) continue
    authorRequestMs += delta
    if (includes('coding')) overlappingCodingMs += delta
    if (firstOfferMs !== null && current >= firstOfferMs) afterFirstOfferMs += delta
  }
  return {
    firstOfferMs,
    authorCalls: calls.filter((c) => c.purpose === author).length,
    completeAuthorCalls: intervals.filter((c) => c.purpose === author).length,
    authorRequestMs,
    overlappingCodingMs,
    afterFirstOfferMs,
  }
}
export function openCodeWindow(events, start) {
  const times = events
    .filter(
      (r) =>
        ['write', 'edit'].includes(r.tool) &&
        r.status === 'completed' &&
        r.diff > 0 &&
        Number.isSafeInteger(r.end) &&
        r.end >= start,
    )
    .map((e) => e.end - start)
  if (!times.length) return null
  return { lowerMs: Math.min(...times), upperMs: Math.min(...times) }
}
export function transmissionTotals(sent, replayed) {
  const sort = (rows) =>
    [...rows].sort((a, b) => a.digest.localeCompare(b.digest) || a.masked - b.masked || a.withheld - b.withheld)
  if (!isDeepStrictEqual(sort(sent), sort(replayed))) throw Error('Sanitized transport records differ')
  const total = (k) => sent.reduce((sum, r) => sum + r[k], 0)
  return { checked: sent.length, bytes: total('bytes'), masked: total('masked'), withheld: total('withheld') }
}
const hash = (value) => typeof value === 'string' && /^[a-f0-9]{64}$/u.test(value)
function unchangedControls(a, b) {
  const files = (before) => new Map(before.target.files.map((f) => [f.path, f]))
  const before = files(a),
    after = files(b)
  if (before.size !== a.target.files.length || after.size !== b.target.files.length) return false
  const edits = []
  for (const path of new Set([...before.keys(), ...after.keys()])) {
    const left = before.get(path),
      right = after.get(path)
    if (isDeepStrictEqual(left, right)) continue
    if ((left && !hash(left.hash)) || (right && !hash(right.hash)) || left?.hash === right?.hash) return false
    edits.push({ path, kind: !left ? 'added' : !right ? 'deleted' : 'modified' })
  }
  return edits.length > 0 && assessFiles(edits).production === edits.length
}
// Separate this from command recovery. A private rejection can arrive long
// after the public test plan passed. Count adjacent transitions only, matched
// to the same immutable contract, public plan, environment, base and objective.
export function verificationTransitions(session) {
  const versions = new Map(session.revisions.map((r) => [r.digest, r]))
  const summary = { failures: 0, repairs: 0 }
  let previous
  for (const e of session.deliveryEvidence) {
    const r = versions.get(e.revisionDigest),
      check = e.result?.independentVerification
    const prior = previous
    previous = undefined
    if (
      !r ||
      !check ||
      e.result?.publicVerification?.status !== 'passed' ||
      ![
        e.revisionDigest,
        e.targetDigest,
        e.testPlanDigest,
        e.environmentDigest,
        check.planDigest,
        r.base?.digest,
      ].every(hash) ||
      r.target?.digest !== e.targetDigest ||
      r.testPlanDigest !== e.testPlanDigest ||
      !(
        Date.parse(r.createdAt) <= Date.parse(e.startedAt) && Date.parse(e.startedAt) <= Date.parse(e.completedAt)
      ) ||
      !Array.isArray(check.checkedCriteria) ||
      !check.checkedCriteria.length ||
      !Array.isArray(check.invalidCriteria) ||
      check.invalidCriteria.length ||
      !Array.isArray(check.failedCriteria)
    )
      continue
    if (
      e.status === 'test_failed' &&
      e.result.status === 'failed' &&
      check.status === 'failed' &&
      check.failedCriteria.length &&
      check.failedCriteria.every((id) => check.checkedCriteria.includes(id))
    ) {
      summary.failures++
      previous = { r, e, check }
      continue
    }
    if (
      !prior ||
      e.status !== 'technical_completed' ||
      e.result.status !== 'passed' ||
      check.status !== 'passed' ||
      check.failedCriteria.length
    )
      continue
    if (
      prior.r.objectiveVersion === r.objectiveVersion &&
      prior.r.base.digest === r.base.digest &&
      prior.e.environmentDigest === e.environmentDigest &&
      prior.e.testPlanDigest === e.testPlanDigest &&
      prior.check.planDigest === check.planDigest &&
      isDeepStrictEqual(prior.check.checkedCriteria, check.checkedCriteria) &&
      Date.parse(prior.e.completedAt) <= Date.parse(r.createdAt) &&
      unchangedControls(prior.r, r)
    )
      summary.repairs++
  }
  return summary
}

async function activity(root, trial, screened) {
  const start = Date.parse(trial.codingRun?.startedAt)
  const names = readdirSync(root)
  const read = async (name) => readJson(await safeJson(root, join(root, name)))
  const load = async (prefix) =>
    Promise.all(names.filter((n) => new RegExp('^' + prefix + '-[0-9]+\\.json$').test(n)).map(read))
  let firstWrite = null,
    timing = null,
    verification = null
  if (trial.engine === 'opencode') {
    const path = await safeJson(root, join(root, 'opencode-profile/data/opencode/opencode.db'))
    const db = new DatabaseSync(path, { readOnly: true, allowExtension: false })
    try {
      db.exec('PRAGMA query_only=ON;PRAGMA trusted_schema=OFF;')
      firstWrite = openCodeWindow(
        db
          .prepare(
            "SELECT json_extract(data,'$.tool') tool,json_extract(data,'$.state.status') status,length(json_extract(data,'$.state.metadata.diff')) diff,json_extract(data,'$.state.time.end') end FROM part WHERE json_extract(data,'$.type')='tool'",
          )
          .all(),
        start,
      )
    } finally {
      db.close()
    }
  } else if (trial.engine === 'native-v3') {
    const session = await read('session.json')
    const models = (await load('model')).sort((a, b) => a.index - b.index)
    firstWrite = nativeWindow(session.toolReceipts, models, start)
    timing = activityTimes(models, start)
    if (!screened) timing.authorInput = authorInputSize(models)
    verification = verificationTransitions(session)
  }
  if (!screened) return { firstWrite, timing, verification }
  const sent = await load('outbound'),
    values = []
  for (const wire of names.filter((n) => /^wire-\d+\.json$/u.test(n))) {
    const text = readFileSync(await safeJson(root, join(root, wire)), 'utf8')
    values.push(screenRequest(text, 'audit-without-provider-credentials', join(root, '..')).metadata)
  }
  return { firstWrite, timing, verification, transport: transmissionTotals(sent, values) }
}
export async function trialActivity(study, digest) {
  const file = join(study, 'study.json')
  if (fileSha(file) !== digest) throw Error('Mismatched plan digest')
  const plan = readJson(file),
    screened = plan.runner['outbound.mjs'],
    rows = []
  if (screened && fileSha(new URL('./outbound.mjs', import.meta.url)) !== screened)
    throw Error('Different screening policy')
  const dirs = readdirSync(join(study, 'observations'))
  for (const { scopeId } of plan.schedule) {
    if (!/^repo-\d+\/(?:old|new|opencode)$/u.test(scopeId)) continue
    const name = scopeId.replace('/', '-')
    if (!dirs.includes(name)) continue
    const base = await contained(study, join(study, 'observations', name))
    if (!readdirSync(base).includes('receipt.json')) continue
    const receipt = readJson(await safeJson(base, join(base, 'receipt.json')))
    if (receipt.digest !== digest || receipt.scopeId !== scopeId) throw Error('Unbound receipt')
    await assertClosed(base, receipt)
    const root = await contained(base, join(base, 'worker/run'))
    const trial = readJson(await safeJson(root, join(root, 'trial.json')))
    const observation = await activity(root, trial, !!screened)
    rows.push({ scopeId, trialDigest: receipt.result, ...observation })
  }
  return { plan: digest, rows }
}
