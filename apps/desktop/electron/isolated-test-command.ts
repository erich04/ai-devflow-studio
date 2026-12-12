import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { mkdir, mkdtemp, open, realpath, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { redactSensitiveText } from '@ai-devflow/shared'
import { prepareAcceptance, verifyAcceptance, type AcceptanceBase } from './acceptance-verification'
import { codingFilePath } from './coding-candidate-workspace'
import { CodingCommandRunner, type CodingExecutionProfile } from './coding-command-runner'
import type { LocalTestCommandInput, LocalTestCommandResult } from './test-runner'

const exec = promisify(execFile)
const sensitive = /(?:^|\/)(?:\.env(?:\..*)?|\.npmrc|\.pypirc|\.netrc|\.ssh|\.aws|\.gnupg|\.docker|\.git-credentials|\.yarnrc(?:\.yml)?|id_(?:rsa|ed25519)|node_modules|[^/]*\.(?:pem|p12|pfx|key))(?:\/|$)/iu

/** Copy only tracked and nonignored files. No Git metadata, host package cache,
 * shared writable checkout, host sockets or links. The digest describes this copy. */
async function snapshot(cwd: string, destination: string | undefined, signal: AbortSignal) {
  const root = await realpath(cwd)
  const { stdout } = await exec('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate'],
    { cwd: root, encoding: 'utf8', maxBuffer: 2 * 1024 * 1024, timeout: 10000, signal, windowsHide: true })
  const files = stdout.split('\0').filter(name => name && !sensitive.test(name)).sort()
  if (!files.length || files.length > 20_000) throw new Error('Invalid snapshot size')
  const hash = createHash('sha256')
  let total = 0, copied = 0
  for (const name of files) {
    signal.throwIfAborted()
    const file = await codingFilePath(root, name)
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
      if (error.code === 'ENOENT') return undefined // tracked deletion
      throw error
    })
    if (!handle) continue
    try {
      const stat = await handle.stat()
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024 || (total += stat.size) > 256 * 1024 * 1024) throw new Error('Invalid snapshot file')
      const content = Buffer.alloc(stat.size + 1)
      let offset = 0
      while (offset < content.length) {
        const read = await handle.read(content, offset, content.length - offset, offset)
        if (!read.bytesRead) break
        offset += read.bytesRead
      }
      if (offset !== stat.size) throw new Error('Source resized while snapshotting')
      const bytes = content.subarray(0, offset)
      const mode = stat.mode & 0o111 ? 0o755 : 0o644
      if (destination) {
        const target = await codingFilePath(destination, name, true)
        await writeFile(target, bytes, { mode, flag: 'wx' })
      }
      hash.update(JSON.stringify([name, mode, stat.size])).update(bytes)
      copied++
    } finally { await handle.close() }
  }
  if (!copied) throw new Error('Empty test snapshot')
  return hash.digest('hex')
}

export async function runIsolatedTestCommand(input: LocalTestCommandInput,
  profile: Exclude<CodingExecutionProfile, { kind: 'trusted_local' }>, base?: AcceptanceBase): Promise<LocalTestCommandResult> {
  if (profile.network !== 'none') throw new Error('Automatic tests must run offline')
  if (!Number.isSafeInteger(input.timeoutMs) || input.timeoutMs < 1 || input.timeoutMs > 3_600_000) throw new Error('Invalid test timeout')
  const start = Date.now(), deadline = AbortSignal.timeout(input.timeoutMs)
  const signal = input.signal ? AbortSignal.any([deadline, input.signal]) : deadline
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'devflow-test-run-')))
  const cwd = path.join(root, 'source')
  const commands = new CodingCommandRunner(path.join(root, 'receipts'))
  let phase = 'snapshot'
  try {
    await mkdir(cwd, { mode: 0o700 })
    const snapshotDigest = await snapshot(input.cwd, cwd, signal)
    signal.throwIfAborted()
    phase = 'frozen acceptance plan or sources'
    const bundle = base ? await prepareAcceptance(base, cwd) : undefined
    signal.throwIfAborted()
    phase = 'execution'
    const id = randomUUID()
    await commands.start(id, { executable: '/bin/sh', args: ['-c', input.command], timeoutMs: input.timeoutMs, profile }, cwd, signal)
    const receipt = await commands.wait(id)
    const { output } = await commands.read(id, Math.max(0, receipt.outputBytes - 20_000), 20_000)
    const log = redactSensitiveText(output)
    const savedPassed = receipt.status === 'passed' && receipt.exitCode === 0 && receipt.temporaryCleanupStatus === 'completed'
    phase = 'independent acceptance'
    if (bundle && profile.kind !== 'container') throw new Error('Unsupported acceptance profile')
    const acceptance = bundle && savedPassed && profile.kind === 'container' && !signal.aborted
      ? await verifyAcceptance(bundle, profile, signal) : undefined
    const passed = savedPassed && (!bundle || acceptance?.status === 'passed')
    if (passed && !signal.aborted) {
      phase = 'source changed or snapshot could not be rechecked'
      if (await snapshot(input.cwd, undefined, signal) !== snapshotDigest) throw new Error('Stale test source')
    }
    const timedOut = signal.aborted || receipt.status === 'cancelled' || receipt.status === 'timed_out'
    const status = timedOut ? 'timed_out' : passed ? 'passed' : 'failed'
    const failures = acceptance?.cases.filter(row => row.baseline === 'mismatch' || row.candidate === 'failed').map(row => row.id) ?? []
    const feedback = failures.length ? ' Acceptance checks failed: ' + failures.join(', ') : ''
    const detail = acceptance ? ' Acceptance ' + acceptance.status + ' (' +
      acceptance.cases.filter(row => row.candidate === 'passed').length + '/' + acceptance.cases.length + ').' : ''
    return { status, exitCode: timedOut || savedPassed && !passed ? null : receipt.exitCode, durationMs: Date.now() - start,
      stdout: log.value, stderr: feedback.trim(), redacted: log.redacted,
      summary: 'Tests ' + status + ' (' + profile.kind + ', offline, disposable snapshot).' + detail + feedback,
      execution: { ...(acceptance ? { acceptance } : {}), mode: profile.kind, network: 'none', planDigest: receipt.planDigest, snapshotDigest,
        ...(profile.kind === 'container' ? { imageDigest: profile.image.split('@').at(-1)! } : {}),
        ...(receipt.sandbox ? { sandbox: receipt.sandbox } : {}) } }
  } catch {
    return { status: signal.aborted ? 'timed_out' : 'failed', exitCode: null, durationMs: Date.now() - start,
      stdout: '', stderr: '', redacted: true, summary: 'Tests ' + (signal.aborted ? 'cancelled or timed out' : 'unavailable') +
        ' (' + profile.kind + ', ' + phase + '). No fallback. Check the Git source, profile and runtime.' }
  } finally {
    await commands.cancelAll()
    await rm(root, { recursive: true, force: true, maxRetries: 3 })
  }
}
