import { validPrivateAuthorTurn } from '../native-coding-author-continuation'
import {
  InvalidFixtureDraft,
  MissingFixtureCoverage,
  readFixtureSelection,
  type FixtureTemplate,
} from '../native-coding-fixture-cases'
import type {
  IndependentCheckSource,
  IndependentVerificationState,
} from '../native-coding-independent-verification'

type Proposal = {
  scenarios: Array<{ units: string[]; anchor: string; precondition: string }>
  contextOnly: Array<{ unit: string; reason: string }>
}
export type SelectionRepair = { kept: Proposal; pending: string[]; untested: string[] }

// Only add missing IDs. A new complete answer can replace the earlier proposal,
// but an overlap cannot silently change or duplicate an earlier classification.
export function assembleSelection(value: unknown, repair?: SelectionRepair): unknown {
  if (!value || typeof value !== 'object') return value
  const {
    scenarios,
    contextOnly,
    alsoCovers = [],
  } = value as Proposal & { alsoCovers?: Array<{ scenario: string; unit: string }> }
  if (!Array.isArray(alsoCovers) || alsoCovers.length > (repair?.pending.length ?? 0))
    throw new InvalidFixtureDraft('Use alsoCovers only for pending units in an existing selection')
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
    if (
      item.selection ||
      item.plan ||
      item.reselect ||
      item.partial ||
      item.progress ||
      !item.feedback.startsWith('Incomplete independent behavior coverage.')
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
    history.unshift(call.arguments)
  }
  let repair: SelectionRepair | undefined
  for (const raw of history) {
    let combined: unknown
    try {
      combined = assembleSelection(JSON.parse(raw), repair)
      readFixtureSelection(source.criteria, fixtures, combined)
      return // a complete contract belongs to normal validation, never a fragment
    } catch (error) {
      if (!(error instanceof MissingFixtureCoverage) || !error.missing.length) return
      if (error.untested.some((prefix) => !error.missing.some((id) => id.startsWith(prefix + '.')))) return
      const { scenarios, contextOnly } = combined as Proposal
      if (scenarios.length >= 16) return
      // Project the validated fields instead of forwarding unknown model keys.
      repair = {
        pending: error.missing,
        untested: error.untested,
        kept: {
          scenarios: scenarios.map(({ units, anchor, precondition }) => ({ units, anchor, precondition })),
          contextOnly: contextOnly.map(({ unit, reason }) => ({ unit, reason })),
        },
      }
    }
  }
  return repair
}
