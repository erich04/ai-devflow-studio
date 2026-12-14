// Parse locations are investigation hints. Only the final workspace checks
// and independent acceptance decide whether the candidate can be delivered.
export type SyntaxLocation = { path: string; code: number; line: number; column: number }

export function sameDiagnostic(a: SyntaxLocation, b: SyntaxLocation) {
  return a.path === b.path && a.code === b.code && a.line === b.line && a.column === b.column
}

const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0
function location(value: unknown, path: string): SyntaxLocation | undefined {
  if (!value || typeof value !== 'object') return
  const { code, line, column } = value as Record<string, unknown>
  if (positive(code) && positive(line) && positive(column)) return { path, code, line, column }
}

export class SyntaxHistory {
  private readonly byPath = new Map<string, { location: SyntaxLocation; repeats: number }>()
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
      const current = location(report.diagnostics[0], path)
      if (current)
        this.byPath.set(path, {
          location: current,
          repeats: prior && sameDiagnostic(prior.location, current) ? prior.repeats + 1 : 1,
        })
    }
  }
  latest() {
    return [...this.byPath.values()].at(-1)
  }
}
