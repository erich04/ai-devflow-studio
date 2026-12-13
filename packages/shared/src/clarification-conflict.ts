export type DecisionSpan = { sourceId: string; start: number; end: number; quote: string }

const RUN_REQUEST_SOURCE = 'run-request'

// The caller has already located each quotation uniquely in current, redacted sources.
export function independentDecisions(quotes: readonly DecisionSpan[], subjectIds: readonly string[]): boolean {
  if (quotes.length !== 2) return false

  const subjects = new Set(subjectIds)
  const [first, second] = quotes as readonly [DecisionSpan, DecisionSpan]

  for (const span of [first, second]) {
    if (!isAllowedSource(span.sourceId, subjects)) return false
    if (!isWellFormedSpan(span)) return false
  }

  if (!subjects.has(first.sourceId) && !subjects.has(second.sourceId)) return false

  if (normalizeQuote(first.quote) === normalizeQuote(second.quote)) return false

  if (first.sourceId === second.sourceId) {
    const overlaps = first.start < second.end && second.start < first.end
    if (overlaps) return false
  }

  return true
}

function isAllowedSource(sourceId: string, subjects: ReadonlySet<string>): boolean {
  if (typeof sourceId !== 'string') return false
  if (sourceId.trim() === '') return false
  return sourceId === RUN_REQUEST_SOURCE || subjects.has(sourceId)
}

function isWellFormedSpan(span: DecisionSpan): boolean {
  if (typeof span.quote !== 'string' || span.quote.trim() === '') return false
  if (!Number.isSafeInteger(span.start) || !Number.isSafeInteger(span.end)) return false
  if (span.start < 0 || span.end < 0) return false
  if (span.end - span.start !== span.quote.length) return false
  return true
}

function normalizeQuote(quote: string): string {
  return quote.trim().replace(/\s+/g, ' ').normalize('NFC')
}
