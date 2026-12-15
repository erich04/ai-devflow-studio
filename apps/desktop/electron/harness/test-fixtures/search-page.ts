import { sourceSearchPage } from '../source-redaction'

// Keep the production redaction and paging limits in budget tests.
export function savedSearchPage(query: string, path: string, revision: string) {
  const lines = Array.from({ length: 17 }, (_, i) => query + ' ' + i + ' ' + 'x'.repeat(340))
  const page = sourceSearchPage()
  for (const index of lines.keys()) page.add(path, 'f'.repeat(64), lines, index, 0)
  const result = page.finish({ offset: 0, totalMatches: lines.length, revision, emptyReason: null }).result
    .value as Record<string, unknown>
  if (result.nextOffset !== null || result.returned !== lines.length)
    throw Error('Expected a complete search page')
  return result
}
