type Interval = [number, number]
type Proposal = {
  lines: number
  startLine: number
  last: number
  ranges: Array<{ startLine: number; limit: number }>
}

// For a pure insertion, the old-file anchor is the line before the new text, or line 1 at BOF.
export function changedIntervals(diff: string): Interval[] {
  return [...diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+/gm)].map((match) => {
    const first = Math.max(1, Number(match[1]))
    return [first, first + Math.max(1, Number(match[2] ?? 1)) - 1]
  })
}

function overlap([a, b]: Interval, [l, r]: Interval) {
  return l <= r && a <= r && b >= l
}

export function measureRanges({ lines, startLine, last, ranges }: Proposal, changes: Interval[]) {
  const budget = ranges.reduce((sum, r) => sum + r.limit, 0)
  const next: Interval = [last + 1, Math.min(lines, last + budget)]
  const previous: Interval = [Math.max(1, startLine - Math.max(0, budget - (lines - last))), startLine - 1]
  let sequential = 0,
    guided = 0,
    shared = 0,
    unseen = 0
  for (const change of changes) {
    if (overlap(change, [startLine, last])) continue
    unseen++
    const sequentialHit = overlap(change, next) || overlap(change, previous)
    const guidedHit = ranges.some((r) => overlap(change, [r.startLine, r.startLine + r.limit - 1]))
    sequential += Number(sequentialHit)
    guided += Number(guidedHit)
    shared += Number(sequentialHit && guidedHit)
  }
  return {
    files: 1,
    suggested: Number(ranges.length > 0),
    budget,
    changes: changes.length,
    unseen,
    sequential,
    guided,
    shared,
    guidedFiles: Number(guided > 0),
    sequentialFiles: Number(sequential > 0),
  }
}
