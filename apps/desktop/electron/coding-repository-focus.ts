import { rankMemoryByRelevance, redactSensitiveText } from '@ai-devflow/shared'

export const privateCodingPath =
  /(?:^|\/)(?:\.env(?:\.[^/]*)?|\.ssh|\.aws|credentials|\.npmrc)(?:\/|$)|\.(?:pem|key|p12|pfx)$/iu

/** Rank names locally. Keep a diverse tail so a large UI subtree cannot
 * consume the path budget before the API, library or test directories. */
export function rankCodingPaths(paths: string[], objective: string, preferred: string[] = []): string[] {
  const query = objective.slice(0, 2048)
  const available = new Set(paths)
  const result = new Set(preferred.filter((name) => available.has(name)))
  for (const name of paths) if (query.includes(name)) result.add(name)
  const ranked = rankMemoryByRelevance(paths, query, (name) => name.replace(/\.[a-z0-9]+$/iu, ''))
  for (const { item } of ranked.slice(0, 64)) result.add(item)

  const groups = new Map<string, number>()
  const columns: string[][] = []
  for (const name of paths) {
    if (result.has(name)) continue
    const parts = name.split('/')
    const group = parts.slice(0, Math.min(parts.length - 1, 2)).join('/')
    const index = groups.get(group) ?? 0
    const column = (columns[index] ??= [])
    column.push(name)
    groups.set(group, index + 1)
  }
  for (const row of columns) for (const name of row) result.add(name)
  return [...result]
}

export function boundedCodingPaths(ranked: string[], maxItems = 256, maxBytes = 12 * 1024) {
  const selected: string[] = []
  let bytes = 2
  for (const name of ranked) {
    if (selected.length >= maxItems) break
    const size = Buffer.byteLength(JSON.stringify(name)) + (selected.length ? 1 : 0)
    if (size > maxBytes - bytes) continue
    selected.push(name)
    bytes += size
  }
  return selected
}

export function codingIdentifiers(objective: string) {
  return [...new Set(objective.slice(0, 2048).match(/\b(?:[a-zA-Z]+_\w+|[a-z]+[A-Z]\w+)\b/gu) ?? [])]
    .filter((term) => term.length <= 80)
    .slice(0, 24)
}

export type CodingLocation = { path: string; line: number; matches: number; identifiers: string[] }

/** An advisory locator for identifiers supplied by the user. No code or
 * previously unknown tokens from the file enter the result. The model must
 * still read the exact source in the normal authorized path. */
export async function locateCodingIdentifiers(
  ranked: string[],
  objective: string,
  read: (path: string) => Promise<string>,
) {
  const terms = codingIdentifiers(redactSensitiveText(objective).value)
  const results: CodingLocation[] = []
  if (!terms.length) return results
  let remaining = 8 * 1024 * 1024
  let scans = 0
  for (const name of ranked) {
    if (remaining <= 0 || scans >= 128) break
    if (
      privateCodingPath.test(name) ||
      name.startsWith('.devflow/') ||
      !/^[\p{L}\p{N}_@./-]{1,240}\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|rb|swift|php|vue|svelte|cs|cpp|c|h)$/iu.test(name)
    )
      continue
    scans++
    let source: string
    try {
      source = await read(name)
    } catch {
      continue
    }
    remaining -= Buffer.byteLength(source)
    if (remaining < 0 || source.includes('\0')) continue
    const found = terms.filter((term) => source.includes(term))
    if (!found.length) continue
    let identifiers: string[] = []
    let line = 0
    let index = 0
    for (const row of source.split('\n')) {
      index++
      const hits = found.filter((term) => row.includes(term))
      if (hits.length > identifiers.length) {
        identifiers = hits
        line = index
      }
      if (identifiers.length === found.length) break
    }
    results.push({ path: name, line, matches: identifiers.length, identifiers: identifiers.slice(0, 4) })
  }
  return results.sort((a, b) => b.matches - a.matches).slice(0, 6)
}

/**
 * Look only in the already selected, fully redacted file for a short local
 * producer of a value named by the caller. Text matches are hints, not symbol
 * resolution. Do not guess across files, overloads or oversized bodies.
 */
export function relatedCodingCall(redacted: string, identifiers: readonly string[]) {
  if (!identifiers.length) return
  const rows = redacted.split('\n')
  const definitions = new Map<string, number>()
  const calls = new Map<string, string>()
  for (const [index, row] of rows.entries()) {
    if (row.length > 512) continue
    const declaration = /^(?:export )?(?:async )?function ([\w$]+)\([^)]*\)\s*\{/u.exec(row)
    if (declaration) {
      const name = declaration[1]!
      definitions.set(name, definitions.has(name) ? -1 : index)
      continue
    }
    const literal = /^\s*(?:throw|return)\s+([\w$]+)\(\s*(['"])(\w+)\2\s*[,)]/u.exec(row)
    if (literal && identifiers.includes(literal[3]!) && Buffer.byteLength(row) <= 256 && !calls.has(literal[1]!)) {
      calls.set(literal[1]!, row.trim())
    }
  }
  for (const [name, call] of calls) {
    const start = definitions.get(name)
    if (start === undefined || start < 0) continue
    const body = rows.slice(start, start + 6)
    const end = body.findIndex((row, i) => (i === 0 ? row.endsWith('}') : /^\}\s*$/u.test(row)))
    if (end < 0) continue
    const definition = body.slice(0, end + 1).join('\n')
    if (Buffer.byteLength(definition) <= 512) {
      return { call, definition, argumentBinding: factoryArgumentBinding(call, definition) }
    }
  }
}

// Optional syntax hint for a single literal flowing unchanged into a flat
// object. No evaluation. Leave out the hint if the expression is nontrivial.
function factoryArgumentBinding(call: string, definition: string) {
  const value = /^(?:throw|return)\s+[\w$]+\(\s*(['"])(\w+)\1\s*\);?$/u.exec(call)?.[2]
  const match =
    /^(?:export )?(?:async )?function [\w$]+\(\s*([\w$]+)(?:\s*:\s*[\w$]+)?\s*\)\s*\{\s*return[ \t]+(.+?);?\s*\}$/u.exec(
      definition,
    )
  if (!value || !match) return
  const expression = match[2]!
  const fields = /^\{([^{}]+)\}$/u.exec(expression)?.[1] ?? /^new [\w$]+\(\{([^{}]+)\}\)$/u.exec(expression)?.[1]
  if (!fields) return
  let field: string | undefined
  const seen = new Set<string>()
  for (const entry of fields.split(',')) {
    const pair = /^([\w$]+)\s*:\s*([\w$]+|'\w+'|"\w+")$/u.exec(entry.trim())
    if (!pair || seen.has(pair[1]!) || pair[1] === '__proto__') return
    seen.add(pair[1]!)
    if (pair[2] === match[1]) {
      if (field) return
      field = pair[1]
    }
  }
  return field ? { field, value } : undefined
}
