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

export function latestContextFailure(session: NativeCodingSession): string | undefined {
  const receipts = session.toolReceipts
    .slice(-96)
    .filter(r => r.objectiveVersion === session.objectiveVersion && r.status === 'completed')
  for (let i = receipts.length - 1; i >= 0; i--) {
    const r = receipts[i]!
    const data = row(r.result)
    if (r.error || (data && (data.error || data.status === 'failed' || data.status === 'timed_out' ||
        (typeof data.exitCode === 'number' && data.exitCode !== 0)))) return r.id
    if (r.name !== 'read_command' || !data || data.error || data.denied || data.executed === false) continue
    const pageId = row(r.input)?.id
    const receipt = row(data.receipt)
    if (typeof pageId !== 'string' || typeof receipt?.id !== 'string' || receipt.id !== pageId) continue
    const pageDigest = receipt.planDigest
    if (typeof pageDigest !== 'string' || !pageDigest) continue
    let matched = false
    for (let j = i - 1; j >= 0; j--) {
      const launch = receipts[j]!
      if (launch.error || (launch.name !== 'run_command' && launch.name !== 'run_test_plan')) continue
      const launchData = row(launch.result)
      if (!launchData || launchData.error || launchData.denied || launchData.executed === false) continue
      if (launchData.id !== session.id + ':' + launch.id || launchData.id !== pageId) continue
      if (typeof launchData.planDigest !== 'string' || !launchData.planDigest || launchData.planDigest !== pageDigest) continue
      matched = true
      break
    }
    if (!matched) continue
    if (receipt.status === 'failed' || receipt.status === 'timed_out' ||
        (typeof receipt.exitCode === 'number' && receipt.exitCode !== 0)) return r.id
  }
  return undefined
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
