export type DesignExcerpt = { start: number; end: number; quote: string }

const MIN_CLAUSE_LENGTH = 6
const MAX_CLAUSE_LENGTH = 160
const MAX_EXCERPTS = 3

function* clauses(text: string) {
  for (const match of text.matchAll(/[^\n\r。！？；]+/gu)) {
    const quote = match[0].trim()
    if (quote.startsWith('#') || quote.length < MIN_CLAUSE_LENGTH || quote.length > MAX_CLAUSE_LENGTH) continue
    const start = match.index + match[0].indexOf(quote)
    yield { quote, start, end: start + quote.length }
  }
}

// Inputs were already redacted and bound to this conversation and exact design revision.
// A matching excerpt is only a navigation aid, never an approval or decision.
export function designExcerpts(body: string, proposals: readonly string[]): DesignExcerpt[] {
  const targets = new Set<string>()
  for (const proposal of proposals) for (const { quote } of clauses(proposal)) targets.add(quote)
  if (!targets.size) return []
  const once = new Map<string, DesignExcerpt | null>()
  for (const clause of clauses(body)) {
    if (targets.has(clause.quote)) once.set(clause.quote, once.has(clause.quote) ? null : clause)
  }
  const excerpts: DesignExcerpt[] = []
  for (const clause of once.values()) {
    if (clause) excerpts.push(clause)
    if (excerpts.length >= MAX_EXCERPTS) break
  }
  return excerpts
}
