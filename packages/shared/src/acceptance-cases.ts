import { inspectHighConfidenceOutboundSecrets, redactSensitiveText } from './redaction'
import { executionIdentifier, executionRecord } from './execution-job'

function boundedString(value: unknown, max: number) {
  if (typeof value !== 'string' || value.includes('\0') || value.length > max) throw new Error('Invalid example text')
  const bytes = new TextEncoder().encode(value)
  if (bytes.length > max || new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes) !== value) throw new Error('Invalid example text')
  return value
}

export function acceptanceArguments(value: unknown) {
  if (!Array.isArray(value) || value.length > 16) throw new Error('Invalid example arguments')
  return value.map(arg => boundedString(arg, 2048))
}

export const acceptanceText = boundedString

export type CliOutcome = { stdout: string; stderr: string; exitCode: number }
export type AcceptanceExpectation = string | CliOutcome

// 125..127 are reserved by the container runtime. Higher statuses may be
// terminated processes. Neither can establish an expected application failure.
export const isApplicationExit = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 125

export function parseAcceptanceExpectation(value: unknown, validate = boundedString): AcceptanceExpectation {
  if (typeof value === 'string') return validate(value, 8192)
  const item = executionRecord(value)
  if (Object.keys(item).some(key => !['stdout', 'stderr', 'exitCode'].includes(key)) || !isApplicationExit(item.exitCode))
    throw new Error('Expected an application exit code and exact stdout and stderr')
  const stdout = validate(item.stdout, 8192), stderr = validate(item.stderr, 8192)
  return item.exitCode === 0 && !stderr ? stdout : { stdout, stderr, exitCode: item.exitCode }
}

export function cliOutcome(expected: AcceptanceExpectation): CliOutcome {
  return typeof expected === 'string' ? { stdout: expected, stderr: '', exitCode: 0 } : expected
}

export function sameCliOutcome(left: AcceptanceExpectation, right: AcceptanceExpectation) {
  const a = cliOutcome(left), b = cliOutcome(right)
  return a.exitCode === b.exitCode && a.stdout === b.stdout && a.stderr === b.stderr
}

/** A reviewed criterion always yields one or more concrete black-box tests.
 * Expected outputs belong to the verifier, not to a model or command parser.
 */
export function compileAcceptanceCases(criteria: unknown) {
  if (!Array.isArray(criteria) || !criteria.length || criteria.length > 12) throw new Error('Invalid acceptance criteria')
  const ids = new Set<string>()
  const inputs = new Set<string>()
  const statements: Array<{ id: string; requirement: string }> = []
  const cases = criteria.flatMap(raw => {
    const criterion = executionRecord(raw)
    if (Object.keys(criterion).some(key => !['id', 'requirement', 'examples'].includes(key))) throw new Error('Invalid criterion field')
    const id = executionIdentifier(criterion.id, 'criterion')
    if (redactSensitiveText(id).redacted || inspectHighConfidenceOutboundSecrets(id).matchCount)
      throw new Error('Criterion IDs enter receipts and must not contain sensitive data')
    const requirement = boundedString(criterion.requirement, 2048).trim()
    if (!requirement || id.length > 60 || ids.has(id) || !Array.isArray(criterion.examples) || !criterion.examples.length)
      throw new Error('Invalid acceptance criterion')
    ids.add(id)
    statements.push({ id, requirement })
    return criterion.examples.map((item, index) => {
      const data = executionRecord(item)
      if (Object.keys(data).some(key => !['argv', 'before', 'after'].includes(key))) throw new Error('Invalid example field')
      const argv = acceptanceArguments(data.argv)
      const key = JSON.stringify(argv)
      if (inputs.has(key) || inputs.size >= 24) throw new Error('Duplicate or excessive examples')
      inputs.add(key)
      const before = parseAcceptanceExpectation(data.before)
      const after = parseAcceptanceExpectation(data.after)
      return { id: id + '.' + (index + 1), criterionId: id, argv, before, after,
        kind: sameCliOutcome(before, after) ? 'regression' as const : 'change' as const }
    })
  })
  if (!cases.some(row => row.kind === 'change')) throw new Error('A baseline failure is required')
  return { statements, requirements: statements.map(row => row.id + ': ' + row.requirement), cases }
}

export const acceptancePlanPath = '.devflow/acceptance.json'
export type NodeAcceptancePlan = ReturnType<typeof compileNodeAcceptancePlan>

export function compileNodeAcceptancePlan(value: unknown) {
  const plan = executionRecord(value)
  if (plan.version !== 1 || Object.keys(plan).some(key => !['version', 'entry', 'files', 'criteria'].includes(key)))
    throw new Error('Invalid Node acceptance plan')
  return { ...nodeAcceptanceTarget(plan), ...compileAcceptanceCases(plan.criteria) }
}

export function nodeAcceptanceTarget(plan: Record<string, unknown>) {
  if (!Array.isArray(plan.files) || !plan.files.length || plan.files.length > 32) throw new Error('Invalid Node acceptance plan')
  const files = plan.files.map(value => {
    const name = boundedString(value, 180)
    if (!/\.(?:[cm]?js|json)$/u.test(name) ||
        !name.split('/').every(part => /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/u.test(part) &&
          !/^(?:node_modules|con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part) && !part.endsWith('.'))) {
      throw new Error('Invalid Node acceptance source')
    }
    return name
  }).sort()
  const entry = boundedString(plan.entry, 180)
  const names = files.map(file => file.toLowerCase())
  if (new Set(names).size !== files.length || names.some(name => names.some(other => other.startsWith(name + '/'))) ||
      !files.includes(entry) || !/\.[cm]?js$/u.test(entry))
    throw new Error('Invalid Node acceptance entry')
  return { entry, files }
}

/** Read-only settings projection. No source text, arguments, registry paths or tool outputs. */
export type TestEnvironmentPreview = {
  execution:
    | { mode: 'trusted_local' | 'invalid' }
    | { mode: 'os_sandbox'; available: boolean }
    | { mode: 'container'; available: boolean; imageDigest: string }
  plan:
    | { status: 'absent' | 'git_unavailable' | 'uncommitted' | 'changed' | 'invalid' }
    | { status: 'committed'; baseCommitSha: string; planDigest: string; changes: number; regressions: number; criteria: number }
}

export type AcceptanceReceipt = {
  /** Local-only, exact trimmed text fingerprints. Legacy receipts lack these. */
  criteria?: Array<{ id: string; digest: string }>
  baseCommitSha: string
  planDigest: string
  baselineDigest: string
  candidateDigest: string
  status: 'passed' | 'failed' | 'baseline_mismatch' | 'unavailable'
  cases: Array<{
    id: string
    criterionId: string
    kind: 'change' | 'regression'
    baseline: 'matched' | 'mismatch' | 'not_run'
    candidate: 'passed' | 'failed' | 'not_run'
  }>
}
