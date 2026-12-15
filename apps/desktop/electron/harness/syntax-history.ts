// Parse locations are investigation hints. Only the final workspace checks
// and independent acceptance decide whether the candidate can be delivered.
export type SyntaxLocation = { path: string; code: number | 'invalid_regexp'; line: number; column: number; omission?: ')' | ']' | '}' }

export function sameDiagnostic(a: SyntaxLocation, b: SyntaxLocation) {
  return a.path === b.path && a.code === b.code && Math.abs(a.line - b.line) <= 1 && a.column === b.column
}

const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0
function location(value: unknown, path: string): SyntaxLocation | undefined {
  if (!value || typeof value !== 'object') return
  const { code, line, column, omission } = value as Record<string, unknown>
  if (!positive(line) || !positive(column)) return
  if (code === 'invalid_regexp') return { path, code, line, column }
  if (!positive(code)) return
  const point: SyntaxLocation = { path, code, line, column }
  if (omission === ')' || omission === ']' || omission === '}') point.omission = omission
  return point
}

// The parser can surface a new error before the one under repair.
// Prefer the exact location, then the first adjacent match in report order.
function selectLocation(path: string, diagnostics: unknown[], prior?: SyntaxLocation) {
  let first: SyntaxLocation | undefined
  let adjacent: SyntaxLocation | undefined
  for (const diagnostic of diagnostics) {
    const current = location(diagnostic, path)
    if (!current) continue
    if (!prior) return current
    first ??= current
    if (!sameDiagnostic(prior, current)) continue
    if (prior.line === current.line) return current
    adjacent ??= current
  }
  return adjacent ?? first
}

type Finding = { location: SyntaxLocation; repeats: number }

export class SyntaxHistory {
  private readonly byPath = new Map<string, Finding>()
  get pendingFiles() {
    return this.byPath.size
  }

  update(paths: unknown, reports: unknown) {
    // Accept reports only for files this completed write actually replaced.
    // A path can disappear or become unparseable. Never reapply stale evidence.
    if (!Array.isArray(paths)) {
      this.byPath.clear()
      return
    }
    for (const path of new Set(paths)) {
      if (typeof path !== 'string') continue
      const prior = this.byPath.get(path)
      this.byPath.delete(path)
      const report = Array.isArray(reports)
        ? reports.find((r) => r?.path === path && r.scope === 'syntax_only')
        : undefined
      if (report?.status !== 'syntax_error' || !Array.isArray(report.diagnostics)) continue
      const current = selectLocation(path, report.diagnostics, prior?.location)
      if (current)
        this.byPath.set(path, {
          location: current,
          repeats: prior && sameDiagnostic(prior.location, current) ? prior.repeats + 1 : 1,
        })
    }
  }
  latest(options?: { preferRepeated?: boolean }) {
    // update() reinserts touched entries. On equal counts, the later one wins.
    let selected: Finding | undefined
    for (const finding of this.byPath.values()) {
      if (!options?.preferRepeated || !selected || finding.repeats >= selected.repeats) selected = finding
    }
    return selected
  }
}
