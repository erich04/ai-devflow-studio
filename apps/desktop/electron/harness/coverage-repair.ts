import { validPrivateAuthorTurn } from '../native-coding-author-continuation'
import {
  InvalidFixtureDraft,
  MissingFixtureCoverage,
  RepeatedFixtureCoverage,
  readFixtureSelection,
  type FixtureTemplate,
} from '../native-coding-fixture-cases'
import type {
  IndependentCheckSource,
  IndependentVerificationState,
} from '../native-coding-independent-verification'

export type SelectionProblem = { kind: 'missing' } | { kind: 'overlap'; unit: string }

export function selectionProblem(error: unknown): SelectionProblem | undefined {
  if (error instanceof RepeatedFixtureCoverage) return { kind: 'overlap', unit: error.unit }
  if (error instanceof MissingFixtureCoverage) return { kind: 'missing' }
}

export function validSelectionProblem(value: unknown): value is SelectionProblem {
  if (!value || typeof value !== 'object' || !('kind' in value)) return false
  if (value.kind === 'missing') return Object.keys(value).length === 1
  return (
    value.kind === 'overlap' &&
    Object.keys(value).length === 2 &&
    'unit' in value &&
    typeof value.unit === 'string' &&
    value.unit.length <= 40 &&
    /^r[1-9]\d*\.[1-9]\d*$/u.test(value.unit)
  )
}

// Drafts written before typed failures only have the original English feedback.
// The reconstructed proposal is always checked against the current validator.
function legacyProblem(feedback: string): SelectionProblem | undefined {
  const unit = /^Source (r\d+\.\d+) is already covered\./u.exec(feedback)?.[1]
  if (unit) return { kind: 'overlap', unit }
  if (feedback.startsWith('Incomplete independent behavior coverage.')) return { kind: 'missing' }
}

type Proposal = {
  scenarios: Array<{ units: string[]; anchor: string; precondition: string }>
  contextOnly: Array<{ unit: string; reason: string }>
}
export type SelectionRepair = { kept: Proposal; pending: string[]; untested: string[]; conflicts?: string[] }

// Only add missing IDs. A new complete answer can replace the earlier proposal,
// but an overlap cannot silently change or duplicate an earlier classification.
export function assembleSelection(value: unknown, repair?: SelectionRepair): unknown {
  if (!value || typeof value !== 'object') return value
  const {
    scenarios,
    contextOnly,
    alsoCovers = [],
    keepAsBehavior,
  } = value as Proposal & { keepAsBehavior?: string[]; alsoCovers?: Array<{ scenario: string; unit: string }> }
  if (!Array.isArray(alsoCovers) || alsoCovers.length > (repair?.pending.length ?? 0))
    throw new InvalidFixtureDraft('Use alsoCovers only for pending units in an existing selection')
  if (keepAsBehavior !== undefined) {
    const expected = repair?.conflicts
    if (
      !expected?.length ||
      !Array.isArray(keepAsBehavior) ||
      keepAsBehavior.length !== expected.length ||
      !expected.every((unit) => keepAsBehavior.includes(unit))
    )
      throw new InvalidFixtureDraft('Confirm every conflicting source ID once, or return a new complete proposal.')
  } else if (repair?.conflicts) {
    if (alsoCovers.length) throw new InvalidFixtureDraft('Resolve conflicting source IDs before adding coverage.')
    return value
  }
  if (!repair) return value
  if (
    !Array.isArray(scenarios) ||
    !Array.isArray(contextOnly) ||
    scenarios.length > 16 ||
    contextOnly.length > 250 ||
    scenarios.some((row) => !Array.isArray(row?.units) || row.units.some((id) => !repair.pending.includes(id))) ||
    contextOnly.some((note) => !repair.pending.includes(note?.unit))
  ) {
    if (alsoCovers.length) throw new InvalidFixtureDraft('Return only pending units with alsoCovers')
    if (keepAsBehavior) {
      // Some authors send the entire corrected selection with confirmation.
      // Validate that proposal on its own. Never splice overlapping rows, or
      // let an explicit confirmation contradict the new behavior assignments.
      if (
        !Array.isArray(scenarios) ||
        scenarios.length > 16 ||
        !keepAsBehavior.every((unit) => scenarios.some((s) => Array.isArray(s?.units) && s.units.includes(unit)))
      ) {
        throw new InvalidFixtureDraft('Cover every confirmed source in the new scenarios')
      }
      return { scenarios, contextOnly }
    }
    return value
  }
  const prior = structuredClone(repair.kept.scenarios)
  const used = new Set([...scenarios.flatMap((row) => row.units), ...contextOnly.map((note) => note.unit)])
  for (const item of alsoCovers) {
    const row = prior.find((_, i) => item?.scenario === 's' + (i + 1))
    if (
      !row ||
      !repair.pending.includes(item.unit) ||
      used.has(item.unit) ||
      !row.units.some((unit) => unit.split('.')[0] === item.unit.split('.')[0])
    )
      throw new InvalidFixtureDraft(
        'Attach an unused pending unit only to a retained scenario of the same criterion',
      )
    used.add(item.unit)
    row.units.push(item.unit)
  }
  return {
    scenarios: [...prior, ...scenarios],
    contextOnly: [...repair.kept.contextOnly, ...contextOnly],
  }
}

// A rejected turn is never an accepted selection. Offer the author a choice
// only for a span explicitly present both in a scenario and as background.
// All remaining mappings still go through the ordinary coverage validator.
function proposedResolution(
  value: unknown,
  disputed: string,
  source: IndependentCheckSource,
  fixtures: FixtureTemplate[],
) {
  try {
    readFixtureSelection(source.criteria, fixtures, value)
    return
  } catch (error) {
    if (!(error instanceof RepeatedFixtureCoverage) || error.unit !== disputed) return
  }
  const { scenarios, contextOnly } = value as Proposal
  const active = new Set(scenarios.flatMap((row) => row.units))
  const noted = new Set<string>(),
    conflicts: string[] = []
  for (const note of contextOnly) {
    if (!note || noted.has(note.unit)) return
    noted.add(note.unit)
    if (active.has(note.unit)) {
      if (
        typeof note.reason !== 'string' ||
        !note.reason.trim() ||
        note.reason.length > 1500 ||
        note.reason.includes('\0')
      )
        return
      conflicts.push(note.unit)
    }
  }
  if (conflicts[0] !== disputed) return
  return { conflicts, candidate: { scenarios, contextOnly: contextOnly.filter((note) => !active.has(note.unit)) } }
}

// Reconstruct exclusively from this private author's bounded, immutable receipts.
// Nothing is copied to the coder. Missing a receipt or crossing an epoch simply
// returns to full selection. The original retry and time ceilings still apply.
export function selectionRepair(
  source: IndependentCheckSource,
  fixtures: FixtureTemplate[],
  newestFirst: NonNullable<IndependentVerificationState['drafts']>,
): SelectionRepair | undefined {
  const history = []
  for (const item of newestFirst.slice(0, 2)) {
    const problem = item.selectionProblem ?? legacyProblem(item.feedback)
    const disputed = problem?.kind === 'overlap' ? problem.unit : undefined
    if (
      item.selection ||
      item.plan ||
      item.reselect ||
      item.partial ||
      item.progress ||
      item.truncated ||
      item.preflightStatus ||
      !validSelectionProblem(problem)
    )
      break
    const saved = item.authorTurn
    if (
      !saved ||
      item.sourceDigest !== source.sourceDigest ||
      item.objectiveVersion !== source.objectiveVersion ||
      saved.baselineDigest !== source.baselineDigest ||
      !validPrivateAuthorTurn(saved)
    )
      return
    const call = saved.assistant.tool_calls?.[0]?.function
    if (call?.name !== 'select_behavior_contract') return
    history.unshift({ raw: call.arguments, disputed })
  }
  let repair: SelectionRepair | undefined
  for (const { raw, disputed } of history) {
    let proposal: Proposal
    let conflicts: string[] | undefined
    try {
      const combined = assembleSelection(JSON.parse(raw), repair)
      if (disputed) {
        const resolution = proposedResolution(combined, disputed, source, fixtures)
        if (!resolution) return
        conflicts = resolution.conflicts
        proposal = resolution.candidate
      } else proposal = combined as Proposal
    } catch {
      return
    }
    let pending: string[] = [],
      untested: string[] = []
    try {
      readFixtureSelection(source.criteria, fixtures, proposal)
      if (!conflicts) return // a complete contract belongs to normal validation
    } catch (error) {
      if (!(error instanceof MissingFixtureCoverage) || !error.missing.length) return
      if (error.untested.some((prefix) => !error.missing.some((id) => id.startsWith(prefix + '.')))) return
      pending = error.missing
      untested = error.untested
    }
    const { scenarios, contextOnly } = proposal
    if (scenarios.length >= 16) return
    // Project only the validated fields. A disputed mapping cannot be reused
    // until the next private turn explicitly confirms every conflict.
    repair = {
      pending,
      untested,
      ...(conflicts && { conflicts }),
      kept: {
        scenarios: scenarios.map(({ units, anchor, precondition }) => ({ units, anchor, precondition })),
        contextOnly: contextOnly.map(({ unit, reason }) => ({ unit, reason })),
      },
    }
  }
  return repair
}
