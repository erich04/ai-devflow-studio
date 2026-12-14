type Navigation = { searches: string[][]; literal: number; links: { path: string }[]; reads: string[] }

export function measureNavigation({ searches, literal, links, reads }: Navigation, names: string[]) {
  const changed = new Set(names.filter((n) => n && !/\.(?:test|spec)\./u.test(n) && /\.[cm]?[jt]sx?$/u.test(n)))
  const rank = (list: string[]) => list.findIndex((path) => changed.has(path)) + 1
  const matches = searches.map(rank)
  const paths = [...new Set(links.map((l) => l.path))]
  const match = rank(paths),
    prior = rank(reads)
  return {
    literal,
    misses: searches.length,
    suggested: searches.filter((l) => l.length).length,
    overlap: matches.filter(Boolean).length,
    top: matches.filter((n) => n === 1).length,
    paths: paths.length,
    symbols: links.length,
    entryOverlap: Number(!!match),
    entryTop: Number(match === 1),
    readOverlap: Number(!!prior),
    extra: Number(!!match && !prior),
  }
}
