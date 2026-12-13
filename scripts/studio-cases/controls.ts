import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { stripTypeScriptTypes } from 'node:module'
import { studioWorkload } from './catalog'

// Retrospective controls for test sensitivity. Never part of the projected task
// or available to test authors. Each row changes one observable rule in the
// reviewed implementation. These are known defects, not a held-out sample.
const controls: Record<number, [string, string, string][]> = {
  317: [
    ['zero-charge', 'row.costUsd < 0', 'row.costUsd <= 0'],
    ['scope', 'row.projectId !== teamProjectId ||', ''],
  ],
  315: [
    ['empty-reply', 'if (text.trim())', 'if (text !== null)'],
    ['other-turn', 'row.parentID !== info.parentID ||', ''],
  ],
  318: [
    ['rate-limit', "return 'rate_limit'", "return 'upstream'"],
    ['budget', "if (refused) return 'budget'", "if (refused) return 'internal'"],
  ],
  321: [
    ['busy', 'snapshot.active > 0', 'snapshot.active > 1000'],
    ['reset-count', 'recovered !== snapshot.failed', 'recovered < 0'],
  ],
  322: [
    ['overlap', 'if (overlaps) return false', 'if (overlaps) return true'],
    ['offset', 'span.end - span.start !== span.quote.length', 'span.end - span.start < 0'],
  ],
  323: [
    ['ambiguous', 'once.has(clause.quote) ? null : clause', 'clause'],
    ['count', 'MAX_EXCERPTS = 3', 'MAX_EXCERPTS = 4'],
  ],
  324: [
    ['limit', 'MAX_REASON = 2000', 'MAX_REASON = 1999'],
    ['duplicate', 'if (seen.has(criterionId))', 'if (false)'],
  ],
  277: [
    ['rounding', 'Math.round', 'Math.floor'],
    ['soft-boundary', 'tokens >= softThreshold', 'tokens > softThreshold'],
  ],
  326: [
    ['timeout', "return 'timeout'", "return 'network_error'"],
    ['uncertain', "if (!safeDelivery) return 'reconcile_first'", "if (!safeDelivery) return 'manual_retry'"],
  ],
  332: [
    ['stale', 'if (issuedEpoch !== epoch) return', ''],
    ['ceiling', 'MAX_COOLDOWN_MS = 8000', 'MAX_COOLDOWN_MS = 16000'],
  ],
  313: [
    ['speaker', "role === 'user' && content.includes(needle)", 'content.includes(needle)'],
    ['page', 'MAX_DOCS = 32', 'MAX_DOCS = 33'],
  ],
  325: [
    ['reservation', 'MINIMUM_VARIABLE_BYTES = 2', 'MINIMUM_VARIABLE_BYTES = 0'],
    ['nonempty', 'bodyBytes - 1', 'bodyBytes - 0'],
  ],
}
export async function studioControls(issue: number) {
  const task = studioWorkload(issue)
  const relative = task.allowed[0]!
  const file = await readFile(new URL('../../' + relative, import.meta.url), 'utf8')
  const baseline = task.files
  const reviewed = { ...task.files, [relative]: file }
  const changes = controls[issue]!
  assert(changes?.length === 2)
  const mutants = changes.map(([label, from, to]) => {
    assert(file.split(from).length === 2, 'Recheck the ' + issue + ' ' + label + ' mutation against this revision')
    const body = file.replace(from, to)
    // Syntax problems are harness errors and must not receive kill credit.
    stripTypeScriptTypes(body, { mode: 'strip' })
    return { label, files: { ...task.files, [relative]: body } }
  })
  return { task, baseline, reviewed, mutants }
}
