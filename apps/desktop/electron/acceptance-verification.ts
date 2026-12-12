import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { chmod, link, mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  acceptanceArguments, acceptancePlanPath, cliOutcome, isApplicationExit, compileNodeAcceptancePlan, digestExecutionJson, nodeAcceptanceTarget,
  type AcceptanceReceipt, type NodeAcceptancePlan, type AcceptanceExpectation, type CliOutcome,
} from '@ai-devflow/shared'
import { codingFilePath } from './coding-candidate-workspace'
import { CodingCommandRunner, type CodingExecutionProfile } from './coding-command-runner'

const exec = promisify(execFile)
const sha = (value: string | Buffer) => createHash('sha256').update(value).digest('hex')
const fileLimit = 128 * 1024
const manifestLimit = 256 * 1024
type Files = Map<string, Buffer>
export type AcceptanceBase = {
  baseCommitSha: string
  plan: NodeAcceptancePlan
  planDigest: string
  baseline: Files
}
type Bundle = AcceptanceBase & { candidate: Files }
export const acceptanceFilesDigest = (files: Files) => digestExecutionJson([...files].map(([name, bytes]) => [name, sha(bytes)]))

async function blob(cwd: string, commit: string, name: string, max: number, signal?: AbortSignal) {
  const git = async (args: string[], maxBuffer: number) => (await exec('git', ['--no-replace-objects', '--literal-pathspecs', ...args],
    { cwd, signal, encoding: 'buffer', timeout: 5000, maxBuffer, windowsHide: true })).stdout
  const item = await git(['ls-tree', '-z', commit, '--', name], 1024)
  if (item.length === 0) return null
  const match = /^(?:100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([^\0]+)\0$/u.exec(item.toString())
  if (!match || match[2] !== name) throw new Error('Only regular Git blobs are accepted')
  return git(['cat-file', 'blob', match[1]!], max)
}

async function readBounded(cwd: string, name: string, max: number) {
  const file = await open(await codingFilePath(cwd, name), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > max) throw new Error('Invalid acceptance input')
    const bytes = Buffer.alloc(stat.size + 1)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    if (offset !== stat.size) throw new Error('Acceptance input changed while reading')
    return bytes.subarray(0, offset)
  } finally { await file.close() }
}
async function readFiles(names: string[], read: (name: string) => Promise<Buffer | null>) {
  const files: Files = new Map()
  let bytes = 0
  for (const name of names) {
    const content = await read(name)
    if (!content || (bytes += content.length) > 512 * 1024) throw new Error('Missing or oversized acceptance source')
    files.set(name, content)
  }
  return files
}

export async function loadBaseAcceptance(cwd: string, commit: string, signal?: AbortSignal): Promise<AcceptanceBase | null> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit)) throw new Error('Expected the full base commit')
  const bytes = await blob(cwd, commit, acceptancePlanPath, manifestLimit, signal)
  if (!bytes) return null
  const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  const plan = compileNodeAcceptancePlan(raw)
  const baseline = await readFiles(plan.files, name => blob(cwd, commit, name, fileLimit, signal))
  return { baseCommitSha: commit, plan, planDigest: await digestExecutionJson(raw), baseline }
}

/** Freeze both projections before running even the project's saved test command. */
export async function prepareAcceptance(base: AcceptanceBase, cwd: string): Promise<Bundle> {
  const manifest = await readBounded(cwd, acceptancePlanPath, manifestLimit)
  const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(manifest))
  if (await digestExecutionJson(raw) !== base.planDigest) throw new Error('Acceptance plan changed after approval')
  const candidate = await readFiles(base.plan.files, name => readBounded(cwd, name, fileLimit))
  return { ...base, candidate }
}

type OfflineProfile = Extract<CodingExecutionProfile, {kind:'container'}>
type Differences = Array<keyof CliOutcome>
type ProbeInput = { entry: string; cases: ReadonlyArray<{ argv: string[] }> }

/** Each case gets a fresh container. Expected output stays outside that container.
 * Verification consumes stream hashes and status. Drafts also get bounded UTF-8 text.
 */
async function runExamples(plan: ProbeInput, files: Files, profile: OfflineProfile, signal: AbortSignal,
  onResult: (i: number, differences: (expected: AcceptanceExpectation) => Differences, read: () => CliOutcome) => void, collect = false) {
  if (profile.network !== 'none') throw new Error('Acceptance must be offline')
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'df-acceptance-')))
  const commands = new CodingCommandRunner(path.join(root, 'receipts'))
  const dir = path.join(root, 'source')
  try {
    await mkdir(dir, { mode: 0o755 })
    await chmod(dir, 0o755)
    for (const [name, bytes] of files) {
      const target = await codingFilePath(dir, name, true)
      await writeFile(target, bytes, { flag: 'wx', mode: 0o444 })
      await chmod(target, 0o444)
    }
    for (const [i, test] of plan.cases.entries()) {
      signal.throwIfAborted()
      const { receipt, streams } = await commands.runCheck({ executable: 'node', args: ['--', plan.entry, ...test.argv],
        timeoutMs: 10_000, profile }, dir, signal, collect)
      signal.throwIfAborted()
      const { exitCode, stdoutDigest, stderrDigest } = receipt
      if (!stdoutDigest || !stderrDigest || receipt.temporaryCleanupStatus !== 'completed' || receipt.error ||
          !isApplicationExit(exitCode) || receipt.status !== (exitCode === 0 ? 'passed' : 'failed')) throw new Error('Incomplete case execution')
      const differences = (expected: AcceptanceExpectation) => {
        const target = cliOutcome(expected), changed: Differences = []
        if (exitCode !== target.exitCode) changed.push('exitCode')
        if (stdoutDigest !== sha(target.stdout)) changed.push('stdout')
        if (stderrDigest !== sha(target.stderr)) changed.push('stderr')
        return changed
      }
      onResult(i, differences, () => {
        if (!streams) throw new Error('Draft capture was not requested')
        const actual = { stdout: Buffer.concat(streams.stdout).toString(), stderr: Buffer.concat(streams.stderr).toString(), exitCode }
        if (differences(actual).length) throw new Error('Expected UTF-8 stdout and stderr')
        return actual
      })
    }
  } finally {
    try { await commands.cancelAll() }
    finally { await rm(root, { recursive: true, force: true, maxRetries: 3 }) }
  }
}

export async function observeAcceptanceBaseline(cwd: string, commit: string, target: { entry: string; files: string[] },
  inputs: Array<{ argv: string[] }>, profile: OfflineProfile, signal: AbortSignal) {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit)) throw new Error('Expected the full base commit')
  const { entry, files } = nodeAcceptanceTarget(target)
  if (!inputs.length || inputs.length > 24) throw new Error('Invalid example count')
  const cases = inputs.map(input => ({ argv: acceptanceArguments(input.argv) }))
  const baseline = await readFiles(files, name => blob(cwd, commit, name, fileLimit, signal))
  const outputs: CliOutcome[] = []
  await runExamples({ entry, cases }, baseline, profile, signal, (_i, _differences, read) => { outputs.push(read()) }, true)
  return { outputs, baselineDigest: await acceptanceFilesDigest(baseline) }
}

async function compareExamples(bundle: Bundle, cases: NodeAcceptancePlan['cases'], profile: OfflineProfile, signal: AbortSignal) {
  if (profile.network !== 'none') throw new Error('Acceptance must be offline')
  const plan = { entry: bundle.plan.entry, cases }
  // Null means no complete observation. An empty list means an exact match.
  const checks: { id: string; baseline: Differences | null; candidate: Differences | null }[] =
    cases.map(({ id }) => ({ id, baseline:null, candidate:null }))
  try {
    await runExamples(plan, bundle.baseline, profile, signal, (i, compare) => {
      checks[i]!.baseline = compare(cases[i]!.before)
    })
    if (checks.some(row => row.baseline?.length !== 0)) return { checks, verdict: 'baseline_mismatch' as const }
    await runExamples(plan, bundle.candidate, profile, signal, (i, compare) => {
      checks[i]!.candidate = compare(cases[i]!.after)
    })
    return { checks, verdict: checks.every(row => row.candidate?.length === 0) ? 'matched' as const : 'different' as const }
  } catch {
    return { checks, verdict:'unavailable' as const }
  }
}

/** Deliberately a different shape from AcceptanceReceipt. Never used by a delivery gate. */
export async function focusAcceptance(bundle: Bundle, criterionIds: string[], profile: OfflineProfile, signal: AbortSignal) {
  const selected = new Set(criterionIds)
  if (!selected.size || selected.size !== criterionIds.length ||
      criterionIds.some(id => !bundle.plan.statements.some(row => row.id === id)))
    throw new Error('Choose distinct criterion IDs from the committed acceptance plan')
  const cases = bundle.plan.cases.filter(test => selected.has(test.criterionId))
  const omitted = bundle.plan.cases.filter(test => !selected.has(test.criterionId)).map(test => test.id)
  const candidateDigest = await acceptanceFilesDigest(bundle.candidate)
  return { scope:'diagnostic' as const, eligibleForDelivery:false as const, baseCommitSha:bundle.baseCommitSha,
    planDigest:bundle.planDigest, candidateDigest, omitted, ...await compareExamples(bundle, cases, profile, signal) }
}

export async function verifyAcceptance(bundle: Bundle, profile: OfflineProfile, signal: AbortSignal): Promise<AcceptanceReceipt> {
  const { plan } = bundle
  const baselineDigest = await acceptanceFilesDigest(bundle.baseline)
  const candidateDigest = await acceptanceFilesDigest(bundle.candidate)
  const { checks, verdict } = await compareExamples(bundle, plan.cases, profile, signal)
  const status = verdict === 'unavailable' || verdict === 'baseline_mismatch' ? verdict
    : baselineDigest !== candidateDigest && verdict === 'matched' ? 'passed' : 'failed'
  return {
    baseCommitSha: bundle.baseCommitSha, planDigest: bundle.planDigest, baselineDigest, candidateDigest, status,
    criteria: plan.statements.map(({ id, requirement }) => ({ id, digest: sha(requirement) })),
    cases: plan.cases.map(({ id, criterionId, kind }, i) => {
      const { baseline, candidate } = checks[i]!
      return { id, criterionId, kind,
        baseline: !baseline ? 'not_run' : baseline.length ? 'mismatch' : 'matched',
        candidate: !candidate ? 'not_run' : candidate.length ? 'failed' : 'passed' }
    }),
  }
}

/** Public, editable regression tests. Never used as independent evidence. */
export async function generatePublicNodeTests(value: unknown, output: string) {
  const plan = compileNodeAcceptancePlan(value)
  if (!output.endsWith('.test.cjs')) throw new Error('Expected an output ending in .test.cjs')
  const planDigest = await digestExecutionJson(value)
  const data = JSON.stringify(plan.cases.map(({ id, kind, argv, after }) => ({ id, kind, argv, after: cliOutcome(after) })))
  const source = [
    '// Generated by DevFlow Studio. Run from the project root. Reviewed plan SHA-256 ' + planDigest,
    "const { test } = require('node:test')",
    "const assert = require('node:assert/strict')",
    "const { spawnSync } = require('node:child_process')",
    'const entry = ' + JSON.stringify(plan.entry),
    'const cases = ' + data,
    "for (const item of cases) test(item.id + ' (' + item.kind + ')', () => {",
    "  const result = spawnSync(process.execPath, ['--', entry, ...item.argv], {",
    "    timeout: 10000, killSignal: 'SIGKILL', maxBuffer: 16384, shell: false, windowsHide: true,",
    "    env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},",
    "  })",
    "  assert.ifError(result.error)",
    "  assert.equal(result.signal, null)",
    "  assert.equal(result.status, item.after.exitCode)",
    "  assert.deepEqual(result.stdout, Buffer.from(item.after.stdout))",
    "  assert.deepEqual(result.stderr, Buffer.from(item.after.stderr))",
    "})", "",
  ].join('\n')
  const temporary = path.join(path.dirname(output), '.acceptance-' + randomUUID())
  try {
    await writeFile(temporary, source, { mode: 0o600, flag: 'wx' })
    await link(temporary, output)
  } finally { await rm(temporary, { force: true }) }
  return { count: plan.cases.length, planDigest, fileDigest: sha(source) }
}
