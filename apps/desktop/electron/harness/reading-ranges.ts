import { rankMemoryByRelevance } from '@ai-devflow/shared'

type Page = { startLine: number; limit: number }
type SourcePage = Page & { text: string }
const linesPerPage = 32
const pageText = (page: SourcePage) => page.text

// Return only input coordinates for a future read_ranges, never a read receipt or a citation.
export function suggestReadingRanges(lines: readonly string[], read: Page, objective: string): Page[] {
  if (lines.length <= 120 || lines.length > 12_000 || read.startLine > lines.length) return []
  const pages: SourcePage[] = []
  const next = read.startLine + read.limit
  for (const [first, last] of [
    [next, lines.length],
    [1, read.startLine - 1],
  ] as const) {
    for (let startLine = first; startLine <= last; startLine += linesPerPage) {
      const limit = Math.min(linesPerPage, last - startLine + 1)
      const text = lines.slice(startLine - 1, startLine - 1 + limit).join('\n')
      // Leave headroom for the JSON envelope within the tool's 120,000-byte result limit.
      if (Buffer.byteLength(JSON.stringify(text)) <= 39_900) pages.push({ startLine, limit, text })
    }
  }
  const matches = rankMemoryByRelevance(pages, objective.slice(0, 2048), pageText, {
    distinctBy: pageText,
  }).map(({ item }) => item)
  if (!matches.length) return []
  const adjacent =
    pages.find((page) => page.startLine === next) ??
    pages.find((page) => page.startLine + page.limit === read.startLine)
  // On short lists there is no reserved slot. Retain the rank of a matching block,
  // but point at the adjacent copy if a duplicate above the cursor won the tie.
  const chosen =
    pages.length > 3 && adjacent
      ? [adjacent, ...matches.filter((page) => page.text !== adjacent.text)]
      : matches.map((page) => (adjacent && page.text === adjacent.text ? adjacent : page))
  return chosen.slice(0, 3).map(({ startLine, limit }) => ({ startLine, limit }))
}
