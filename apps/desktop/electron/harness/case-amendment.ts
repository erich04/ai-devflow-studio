import { validPrivateAuthorTurn } from '../native-coding-author-continuation'
import { InvalidFixtureDraft } from '../native-coding-fixture-cases'
import type {
  IndependentCheckSource,
  IndependentVerificationState,
} from '../native-coding-independent-verification'

type Assigned = { id: string; fixture: string; anchor: string; units: string[] }
export type Variation = {
  scenario: string
  baseline: string
  throughLine?: number
  contrast?: unknown
  edits?: unknown
  append?: unknown
  amend?: unknown
}
type Authored = Variation &
  ({ append: string; edits?: never } | { edits: Array<{ insert: string }>; append?: never })
export type Variations = ReadonlyMap<string, Authored>

const only = (object: object, keys: string[]) => Object.keys(object).every((k) => keys.includes(k))
// Some tool decoders fill an unused edits array with one empty row. With an
// explicit append its line has no meaning: it inserts and removes no bytes.
// Never infer an append from edits, or discard even a whitespace insertion.
function explicitVariation(item: Variation): Variation {
  const { append, edits } = item
  if (typeof append !== 'string' || !append.trim() || !Array.isArray(edits) || edits.length !== 1) return item
  const row = edits[0]
  if (
    !row ||
    typeof row !== 'object' ||
    !only(row, ['line', 'deleteCount', 'insert']) ||
    !Number.isSafeInteger(row.line) ||
    row.line < 1 ||
    row.deleteCount !== 0 ||
    row.insert !== ''
  )
    return item
  const result = { ...item }
  delete result.edits
  return result
}

function authored(item: Variation): item is Authored {
  if (
    !only(item, ['scenario', 'baseline', 'throughLine', 'contrast', 'edits', 'append']) ||
    !['fail', 'pass'].includes(item.baseline)
  )
    return false
  if (Object.hasOwn(item, 'append'))
    return !Object.hasOwn(item, 'edits') && typeof item.append === 'string' && item.append.length <= 12000
  return (
    Array.isArray(item.edits) &&
    item.edits.length > 0 &&
    item.edits.length <= 8 &&
    item.edits.every(
      (e) =>
        e &&
        typeof e.insert === 'string' &&
        e.insert.length <= 12000 &&
        Number.isSafeInteger(e.line) &&
        Number.isSafeInteger(e.deleteCount) &&
        only(e, ['insert', 'line', 'deleteCount']),
    )
  )
}

/** The immediately preceding private receipt is the entire address space. A
 * retained case, a previous batch, and the public control cannot be edited. */
export function previousVariations(
  source: IndependentCheckSource,
  scenarios: readonly Assigned[],
  state?: IndependentVerificationState,
): Variations {
  return priorProposal(source, scenarios, state).amendments
}

export const variationConflict = 'Specify either append with a new exercise or numbered edits, never both'

function priorProposal(
  source: IndependentCheckSource,
  scenarios: readonly Assigned[],
  state?: IndependentVerificationState,
) {
  const empty = () => ({ amendments: new Map<string, Authored>(), mixed: new Set<string>() })
  const result = empty()
  const last = state?.drafts?.at(-1)
  const turn = last?.authorTurn
  if (
    !last ||
    !turn ||
    last.selection ||
    last.progress ||
    last.plan ||
    last.preflightStatus ||
    last.correctCases ||
    last.reselect ||
    last.truncated ||
    last.sourceDigest !== source.sourceDigest ||
    last.objectiveVersion !== source.objectiveVersion ||
    turn.baselineDigest !== source.baselineDigest ||
    !validPrivateAuthorTurn(turn)
  )
    return result
  const fn = turn.assistant.tool_calls?.[0]?.function
  const brief = turn.messages[0]?.content
  if (fn?.name !== 'submit_fixture_cases' || typeof brief !== 'string') return result
  try {
    const previous = JSON.parse(brief)?.scenarios
    const values = JSON.parse(fn.arguments)?.cases
    if (!Array.isArray(previous) || !Array.isArray(values) || values.length > 16 || previous.length > 16)
      return result
    for (const scenario of scenarios) {
      const match = previous.filter((p) => p?.id === scenario.id)
      if (match.length !== 1 || JSON.stringify(match[0]) !== JSON.stringify(scenario)) continue
      const cases = values.filter((item) => item?.scenario === scenario.id)
      if (cases.length !== 1) continue
      const proposal = explicitVariation(cases[0])
      if (authored(proposal)) result.amendments.set(scenario.id, proposal)
      else if (
        last.feedback.includes(variationConflict) &&
        typeof proposal.append === 'string' &&
        proposal.append.trim() &&
        Array.isArray(proposal.edits) &&
        proposal.edits.length &&
        !Object.hasOwn(proposal, 'amend')
      )
        result.mixed.add(scenario.id)
    }
  } catch {
    return empty()
  }
  return result
}

const beforeMax = 240,
  afterMax = 600
export const amendmentSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['before', 'after'],
  description:
    'For an eligible prior variation only. Replace one unique exact string in your own previous append or insert. Supply only scenario, same baseline and amend.',
  properties: {
    before: { type: 'string', minLength: 1, maxLength: beforeMax },
    after: { type: 'string', maxLength: afterMax },
  },
}
function replacement(value: unknown): value is { before: string; after: string } {
  return (
    !!value &&
    typeof value === 'object' &&
    only(value, ['before', 'after']) &&
    'before' in value &&
    'after' in value &&
    typeof value.before === 'string' &&
    typeof value.after === 'string' &&
    !!value.before.trim() &&
    value.before !== value.after &&
    value.before.length <= beforeMax &&
    value.after.length <= afterMax
  )
}

/** Expand to an ordinary variation before applying any existing fixture,
 * coverage, witness or execution checks. Never alter the saved turn. */
export function resolveVariation(item: Variation, variations?: Variations): Variation {
  if (!Object.hasOwn(item, 'amend')) return explicitVariation(item)
  const old = variations?.get(item.scenario)
  if (
    !old ||
    old.baseline !== item.baseline ||
    !only(item, ['scenario', 'baseline', 'amend']) ||
    !replacement(item.amend)
  )
    throw new InvalidFixtureDraft(
      'Use an eligible previous case with the same baseline and only one small amendment, or resubmit a complete variation',
    )
  const { before, after } = item.amend
  let matches = 0
  function substitute(value: string) {
    const index = value.indexOf(before)
    if (index === -1) return value
    matches += value.lastIndexOf(before) === index ? 1 : 2
    return value.slice(0, index) + after + value.slice(index + before.length)
  }
  const expanded =
    typeof old.append === 'string'
      ? { ...old, append: substitute(old.append) }
      : { ...old, edits: old.edits.map((edit) => ({ ...edit, insert: substitute(edit.insert) })) }
  if (matches !== 1 || !authored(expanded))
    throw new InvalidFixtureDraft(
      'Amendment must match exactly once within your previous inserts, fit the original size limit and leave the control untouched',
    )
  return expanded
}

// A second identical rejection is evidence that feeding the invalid answer
// back verbatim did not help. Spend only the remaining normal attempt on a
// fresh derivation from B. Already retained cases and private receipts stay put.
export function variationRecovery(
  source: IndependentCheckSource,
  scenarios: readonly Assigned[],
  state?: IndependentVerificationState,
) {
  const { amendments, mixed } = priorProposal(source, scenarios, state)
  // Neither competing piece of code becomes the answer. Ask the author
  // to start over with one operation, within the original retry budget.
  if (mixed.size && !amendments.size) return { fresh: true, mixed, amendments }
  const last = state?.drafts?.at(-1)
  const prior = state?.drafts?.at(-2)
  if (
    amendments.size &&
    state &&
    last &&
    prior &&
    last.attemptId !== prior.attemptId &&
    last.feedback === prior.feedback &&
    last.authorTurn?.assistant.tool_calls?.[0]?.function.arguments ===
      prior.authorTurn?.assistant.tool_calls?.[0]?.function.arguments
  ) {
    const previous = previousVariations(source, scenarios, { ...state, drafts: [prior] })
    if (previous.size === amendments.size && [...amendments.keys()].every((id) => previous.has(id)))
      return { fresh: true, mixed, amendments: new Map<string, Authored>() }
  }
  return { fresh: false, mixed, amendments }
}

export function witnessProgress(
  retained: ReadonlyArray<{ scenario: string; baseline: string }>,
  remaining: number,
) {
  const declared = retained.filter((c) => c.baseline === 'fail').map((c) => c.scenario)
  return {
    declared,
    lastBatch: remaining === 0,
    instruction: declared.length
      ? 'These predicted failures are unverified until preflight. Independently predict actual outcomes for the remaining cases.'
      : (remaining
          ? 'No retained case predicts a failure yet. When the selected action allows it, show the requested change first.'
          : 'Final batch. The plan still needs a real failure on B. Exercise the changed behavior and assert the required outcome.') +
        ' Use baseline=fail only if that assertion should fail on unchanged B. Never relabel a preservation case or break the setup.',
  }
}

// A malformed answer and a partial edit can use two attempts before any
// checks run. Allow one focused correction after the first actual preflight
// if only one case remains and a real B failure has already been observed.
// The new draft must still pass the entire preflight and shared task limits.
export function canRepairDraft(
  drafts: NonNullable<IndependentVerificationState['drafts']>,
  source: Pick<IndependentCheckSource, 'objectiveVersion' | 'sourceDigest'>,
) {
  const failures = drafts.filter(
    (d) =>
      d.objectiveVersion === source.objectiveVersion &&
      d.sourceDigest === source.sourceDigest &&
      !d.selection &&
      !d.progress,
  )
  if (failures.length !== 3) return failures.length < 3
  const last = failures[2]!
  if (
    !last.correctCases ||
    last.preflightStatus !== 'invalid' ||
    !last.plan?.coverage ||
    !last.retainedCaseIds?.length ||
    last.plan.checks.length !== last.retainedCaseIds.length + 1 ||
    failures.slice(0, 2).some((d) => d.preflightStatus)
  )
    return false
  const retained = new Set(last.retainedCaseIds)
  return last.plan.checks.some((c) => retained.has(c.criterionId) && c.baselineExpectation === 'fail')
}
