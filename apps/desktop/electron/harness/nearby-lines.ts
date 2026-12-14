import { redactSensitiveText } from '@ai-devflow/shared'
import { privateCodingInput } from './input-policy'

type Candidate = { path: string; line?: number; basis: 'filename' | 'terms' }

// Deliberately weaker than a search hit. Do not widen the glob, run an
// inferred regexp or expose snippets, hashes, and edit references.
export function nearbyLines(input: string) {
  const query = input.trim()
  if (!query || input.length > 256 || !/^[\p{L}\p{N}_./| -]+$/u.test(input) || redactSensitiveText(query).redacted)
    return
  const leaf = /^[\w.-]+\.[a-z0-9]{1,8}$/iu.test(query) ? query.toLowerCase() : undefined
  const terms = [
    ...new Set(
      query
        .replace(/([a-z0-9])([A-Z])/gu, '$1 $2')
        .replace(/([A-Z])([A-Z][a-z])/gu, '$1 $2')
        .toLowerCase()
        .split(/[ _./|-]+/u)
        .filter((t) => /^[a-z]{3,40}$|^\p{Script=Han}{2,16}$/u.test(t)),
    ),
  ]
  const alternatives = /^[a-z]{5,40}(?:\|[a-z]{5,40}){1,5}$/iu.test(query)
  if (!leaf && (terms.length < 2 || terms.length > 7)) return
  const minimum = alternatives ? 1 : Math.max(2, Math.ceil(terms.length / 2))
  const top: Array<{ score: number; item: Candidate }> = []
  let remaining = 8 * 1024 * 1024
  let linesLeft = 160000
  function record(score: number, item: Candidate) {
    if (redactSensitiveText(item.path).redacted) return
    if (item.basis === 'terms') {
      // A tie on the number of terms favors a declaration over a reference,
      // then a file named for the concept and finally a source over a test.
      const leaf = item.path.split('/').at(-1)!.toLowerCase()
      score =
        score * 32 + terms.filter((t) => leaf.includes(t)).length * 2 + (/\.(?:test|spec)\./u.test(leaf) ? 0 : 1)
    }
    top.push({ score, item })
    top.sort((a, b) => b.score - a.score)
    if (top.length > 3) top.pop()
  }
  return {
    // Caller supplies only already scanned, authorized text, in manifest order.
    visit(path: string, lines: readonly string[]) {
      if (path.length > 240 || !/^[\p{L}\p{N}_.+@/ -]+$/u.test(path) || privateCodingInput(path)) return
      if (leaf) {
        if (path.split('/').at(-1)?.toLowerCase() === leaf) record(1, { path, basis: 'filename' })
        return
      }
      let best = minimum - 1,
        at = 0
      for (const [i, line] of lines.entries()) {
        if (remaining <= 0 || --linesLeft < 0) break
        if (line.length > 2000) continue
        remaining -= line.length
        const lower = line.toLowerCase()
        let count = 0
        for (const term of terms) if (lower.includes(term)) count++
        if (
          count >= minimum &&
          /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?(?:function|class|interface|type|enum|const|let|def|func|fn)\s+/u.test(
            line,
          )
        )
          count += 0.5
        if (count > best) {
          best = count
          at = i + 1
          if (best === terms.length + 0.5) break
        }
      }
      if (at) record(best, { path, line: at, basis: 'terms' })
    },
    result() {
      if (top.length)
        return {
          candidates: top.map((x) => x.item),
          note: '没有精确命中。以下仅为已扫描范围内的文件名或同一行词片段线索。先用 read_file 或 read_ranges 核对，勿假定它们是目标。',
        }
    },
  }
}
