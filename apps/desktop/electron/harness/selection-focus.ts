import { focusFixtureEvidence } from '../native-coding-acceptance-context'
import { deliveryHints } from './deliverables'

type Evidence = { path: string; content: string; truncated: boolean }
type Unit = { id: string; criterionId: string; text: string }
type Indexed = { production?: Evidence | undefined; anchors: { behavior?: { actions: string[] } | undefined }[] }

// Selection needs the full menu of controls and source obligations. Detailed
// callback bodies, setup and higher-resolution excerpts follow the choice.
export function selectionIndex<F extends Indexed>(
  objective: string,
  units: Unit[],
  fixtures: F[],
  contracts: Evidence[],
) {
  const perFile = Math.min(2300, Math.floor(9000 / Math.max(1, fixtures.filter((f) => f.production).length)))
  const perDoc = Math.min(1050, Math.floor(5000 / Math.max(1, contracts.length)))
  const readTogether = units.flatMap((unit, index) => {
    const prior = units[index - 1]
    // Keep source IDs stable for old approvals even when sentence splitting
    // left a closing quote alone. This is not permission to skip the span.
    return prior && prior.criterionId === unit.criterionId && /^[”’」』）)。，.!?？！;；"']+$/u.test(unit.text)
      ? [[prior.id, unit.id]]
      : []
  })
  return {
    fixtures: fixtures.map((f) => ({
      ...f,
      production: focusFixtureEvidence(
        f.production,
        [objective, ...f.anchors.flatMap((a) => a.behavior?.actions ?? [])].join('\n'),
        perFile,
      ),
    })),
    baselineContractExcerpts: contracts.map((doc) => focusFixtureEvidence(doc, objective, perDoc)!),
    coverageChecklist: {
      all: units.map((u) => u.id),
      deliveryHints: deliveryHints(units).map((h) => h.unit),
      readTogether,
      instruction:
        'Account for all IDs, including the opening request and last constraints. Group related requirements only if one operation demonstrates them. Give each delivery-only instruction a reason in contextOnly. If it also changes product behavior, exercise that behavior. A closing punctuation span belongs with its preceding text.',
    },
  }
}

// Admit a prefix in approved scenario order. Never trim an individual
// control or drop later cases to fit this batch. Completed batches persist.
export function variationBatch<T extends { fixture: string }>(
  remaining: T[],
  measure: (item: T) => { setup: number; body: number },
) {
  const seen = new Set<string>(),
    result: T[] = []
  let size = 0
  for (const scenario of remaining.slice(0, 4)) {
    const { setup, body } = measure(scenario)
    const extra = body + (seen.has(scenario.fixture) ? 0 : setup)
    if (result.length && size + extra > 42000) break
    seen.add(scenario.fixture)
    size += extra
    result.push(scenario)
  }
  return result
}
