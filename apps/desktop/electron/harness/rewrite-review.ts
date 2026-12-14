// Unchanged neighbours make a one-line alteration easy to miss in a large
// rewrite. Report positions in the new file only. Never return either line.
function anchors(lines: string[]) {
  const positions = new Map<string, number>()
  for (let i = 1; i + 1 < lines.length; i++) {
    const above = lines[i - 1]!,
      below = lines[i + 1]!
    if (!lines[i] || above.length + below.length < 6) continue
    const key = above + '\n' + below
    positions.set(key, positions.has(key) ? -1 : i)
  }
  return positions
}
function normalized(file: Buffer) {
  return new TextDecoder('utf-8', { fatal: true })
    .decode(file)
    .split('\n')
    .map((s) => s.trim())
}
export function reviewRewrite(before: Buffer, after: Buffer) {
  if (before.length > 512 * 1024 || after.length > 512 * 1024 || before.includes(0) || after.includes(0)) return
  let prior: string[], next: string[]
  try {
    prior = normalized(before)
    next = normalized(after)
  } catch {
    return
  }
  if (prior.length > 16000 || next.length > 16000) return
  if (prior.length === next.length && next.filter((line, i) => prior[i] !== line).length < 2) return
  const old = anchors(prior),
    lines: number[] = []
  let total = 0
  for (const [key, index] of anchors(next)) {
    const previous = old.get(key)
    if (index < 0 || previous === undefined || previous < 0 || prior[previous] === next[index]) continue
    total++
    if (lines.length < 8) lines.push(index + 1)
  }
  if (total)
    return {
      lines,
      total,
      guidance:
        'Isolated changes inside a whole-file rewrite. Check these new line numbers with inspect_diff and undo unintended changes with apply_patch before submitting.',
    }
}
