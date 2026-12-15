import type { CodingCommandRunner } from '../coding-command-runner'
import { codingDigest } from '../coding-candidate-workspace'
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
  if (/\bTS239[23]\b/u.test(log)) return 'duplicate_implementation'
  if (/\b(?:ModuleNotFoundError|ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND|LoadError|Errno::(?:EPERM|EACCES))\b|^PermissionError: \[Errno (?:1|13)\]/mu.test(log)) return 'environment'
  if (/AssertionError|ERR_ASSERTION|Expected:|assertion failed/iu.test(log)) return 'assertion'
  return 'command'
}

export function completed(session: NativeCodingSession) {
  return session.toolReceipts.filter(r => r.objectiveVersion === session.objectiveVersion && r.status === 'completed')
}

// Apply the raw window before filtering. Old launches cannot become eligible
// just because many intervening receipts are incomplete or from another goal.
export function recentContextReceipts(session: NativeCodingSession) {
  return session.toolReceipts
    .slice(-96)
    .filter(r => r.objectiveVersion === session.objectiveVersion && r.status === 'completed')
}

function failedStatus(command: Row) {
  return command.status === 'failed' || command.status === 'timed_out' ||
    (typeof command.exitCode === 'number' && command.exitCode !== 0)
}

/** Pick one failure for context only. No log text establishes a command
 * outcome. An empty follow-up page can defer to a still-visible diagnostic. */
export function latestContextFailure(session: NativeCodingSession, visible?: (id: string) => boolean): string | undefined {
  const launches = new Map<string, { plan: string; diagnostic: string | undefined }>()
  let latest: string | undefined
  let diagnostic: string | undefined
  for (const receipt of recentContextReceipts(session)) {
    const data = row(receipt.result)
    if (receipt.error || data?.error) {
      latest = receipt.id
      diagnostic = undefined
      continue
    }
    if (!data) continue
    const failed = failedStatus(data)
    if (failed) {
      latest = receipt.id
      diagnostic = undefined
    }
    if (data.denied || data.executed === false) continue
    const hasOutput = typeof data.output === 'string' && data.output.length > 0
    if (receipt.name === 'run_command' || receipt.name === 'run_test_plan') {
      const id = session.id + ':' + receipt.id
      if (data.id === id && typeof data.planDigest === 'string' && data.planDigest.trim()) {
        launches.set(id, { plan: data.planDigest, diagnostic: hasOutput && failed ? receipt.id : undefined })
      }
      continue
    }
    if (receipt.name !== 'read_command') continue
    const page = row(data.receipt)
    if (typeof page?.id !== 'string' || page.id !== row(receipt.input)?.id || !failedStatus(page)) continue
    const launch = launches.get(page.id)
    if (!launch || page.planDigest !== launch.plan) continue
    latest = receipt.id
    diagnostic = data.output === '' ? launch.diagnostic : undefined
    if (hasOutput) launch.diagnostic = receipt.id
  }
  return diagnostic && visible?.(diagnostic) ? diagnostic : latest
}

/** Link late pages to the producing command. Re-reading an old log cannot
 * override the most recent launch or create another failed attempt. */
export function checks(session: NativeCodingSession, receipts: CodingToolReceipt[]) {
  const results = new Map<string, { id: string; index: number; observedAt: number; digest: string | undefined; status: unknown; passed: boolean; failure?: DevelopmentFailure; signature: string }>()
  for (const [index, r] of receipts.entries()) {
    const data = row(r.result)
    if (r.error || !data || data.error || data.denied || data.executed === false) continue
    const launch = isPlan(r)
    const cmd = launch ? data : r.name === 'read_command' ? row(data.receipt) : undefined
    if (!cmd || typeof cmd.id !== 'string') continue
    const earlier = results.get(cmd.id)
    if (launch ? cmd.id !== session.id + ':' + r.id : !earlier || earlier.passed || earlier.status === 'failed') continue
    const passed = cmd.status === 'passed' && cmd.exitCode === 0
    const sample = typeof data.output === 'string' ? data.output.slice(0, 4096) : earlier?.digest ?? data.startRevision
    const signature = codingDigest(JSON.stringify([cmd.planDigest, cmd.status, cmd.exitCode, sample]))
    results.set(cmd.id, { id: cmd.id, signature, index: earlier?.index ?? index, observedAt: index, status: cmd.status, passed,
      digest: earlier?.digest ?? (launch && typeof data.startRevision === 'string' ? data.startRevision : undefined),
      ...(!passed && { failure: classify(cmd, data.output) }) })
  }
  return [...results.values()]
}

export function publicCommandData(receipt: CodingToolReceipt | undefined) {
  const page=row(receipt?.result)
  return receipt?.name === 'read_command' ? row(page?.receipt) : page
}

/** Use the first terminal page, even after a later read on restored bytes.
 * A launch receipt or a status from a different selection cannot certify the run. */
export function observedSelection(receipts:CodingToolReceipt[],command:ReturnType<typeof checks>[number]) {
  const launch=row(receipts[command.index]?.result)
  const terminal=receipts[command.observedAt]
  if(!launch||!terminal||!command.digest||!launch.selectionDigest||!Array.isArray(launch.candidateTests)||!launch.candidateTests.length)return
  const end=publicCommandData(terminal)
  if(!end||end.id!==command.id||end.startRevision!==command.digest||end.planDigest!==launch.planDigest||
     end.selectionDigest!==launch.selectionDigest||end.stableCandidate!==true||
     JSON.stringify(end.candidateTests)!==JSON.stringify(launch.candidateTests)||
     (!command.passed&&command.status!=='failed'))return
  return terminal
}

/** For new-test launches the terminal receipt must bind the same selection
 * and unchanged bytes. A successful exit in isolation is not enough. */
export function observedPass(receipts: CodingToolReceipt[], run: ReturnType<typeof checks>[number]) {
  return run.passed && (!row(receipts[run.index]?.result)?.candidateTests || !!observedSelection(receipts, run))
}

/** An inconclusive retry cannot erase a known failure on these exact bytes.
 * Non-blocking calls may have settled off-transcript. Consult the host record
 * instead of requiring an agent to explicitly fetch the log. */
export async function currentPublicCheck(session: NativeCodingSession, digest: string, runner?: Pick<CodingCommandRunner, 'get'>) {
  for (const result of checks(session, completed(session)).reverse()) {
    if (result.digest !== digest) continue
    if (result.passed) return 'passed'
    if (result.status === 'failed' && result.failure !== 'preparation') return 'failed'
    if (result.failure !== 'interrupted' || !runner) continue
    const durable = await runner.get(result.id)
    if (durable?.id !== result.id || durable.plan.startRevision !== digest) continue
    if (durable.status === 'passed' && durable.exitCode === 0) return 'passed'
    if (durable.status === 'failed' && durable.phase !== 'preparation') return 'failed'
  }
  return 'unverified'
}
export async function failedCurrentCheck(...args:Parameters<typeof currentPublicCheck>) {
  return (await currentPublicCheck(...args))==='failed'
}
