import type { DevelopmentFailure } from '@ai-devflow/shared'
import type { CodingToolReceipt, NativeCodingSession } from '../native-coding-session'

type Row = Record<string, unknown>
export function row(value: unknown): Row | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : undefined
}

export const isPlan = (r: CodingToolReceipt) => r.name === 'run_test_plan' || (r.name === 'run_command' && r.input.planIndex === 0)

/** Output is an untrusted hint. It can change the investigation advice only
 * after a real nonzero status, never establish success or permissions. */
function classify(command: Row, output: unknown): DevelopmentFailure {
  if (command.phase === 'preparation') return 'preparation'
  if (command.status === 'timed_out') return 'timeout'
  if (command.status !== 'failed') return 'interrupted'
  const log = typeof output === 'string' ? output.slice(0, 8192) : ''
  if (/SyntaxError|Unexpected token|\bTS1\d{3}\b/u.test(log)) return 'syntax'
  if (/AssertionError|ERR_ASSERTION|Expected:|assertion failed/iu.test(log)) return 'assertion'
  return 'command'
}

export function completed(session: NativeCodingSession) {
  return session.toolReceipts.filter(r => r.objectiveVersion === session.objectiveVersion && r.status === 'completed')
}

/** Link late pages to the producing command. Re-reading an old log cannot
 * override the most recent launch or create another failed attempt. */
export function checks(session: NativeCodingSession, receipts: CodingToolReceipt[]) {
  const results = new Map<string, { index: number; digest: string | undefined; status: unknown; passed: boolean; failure?: DevelopmentFailure }>()
  for (const [index, r] of receipts.entries()) {
    const data = row(r.result)
    if (r.error || !data || data.error || data.denied || data.executed === false) continue
    const launch = isPlan(r)
    const cmd = launch ? data : r.name === 'read_command' ? row(data.receipt) : undefined
    if (!cmd || typeof cmd.id !== 'string') continue
    const earlier = results.get(cmd.id)
    if (launch ? cmd.id !== session.id + ':' + r.id : !earlier || earlier.passed || earlier.status === 'failed') continue
    const passed = cmd.status === 'passed' && cmd.exitCode === 0
    results.set(cmd.id, { index: earlier?.index ?? index, status: cmd.status, passed,
      digest: earlier?.digest ?? (launch && typeof data.startRevision === 'string' ? data.startRevision : undefined),
      ...(!passed && { failure: classify(cmd, data.output) }) })
  }
  return [...results.values()]
}

export function failedCurrentCheck(session: NativeCodingSession, digest: string) {
  const last = checks(session, completed(session)).at(-1)
  return last?.digest === digest && last.status === 'failed' && last.failure !== 'preparation'
}
