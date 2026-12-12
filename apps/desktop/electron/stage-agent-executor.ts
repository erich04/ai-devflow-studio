import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'
import {
  StageAgentExecutionError,
  type ClarificationRepositoryFindings,
  type AgentProviderUsage,
  type StageAgentExecutor,
  type WorkflowArtifactProviderOutput,
} from '@ai-devflow/shared'
import {
  abortOpencodeSession,
  createOpencodeSession,
  createReadOnlyStageAgentPermissionRules,
  listOpencodeDiff,
  listOpencodeMessages,
  listOpencodePermissions,
  sendOpencodeMessage,
} from './opencode-http-adapter.js'
import type { ManagedOpencodeServer } from './opencode-process.js'
import { opencodeProviderBindingEnv, type OpencodeProviderBinding } from './opencode-provider-binding.js'
import { readStageAgentOpencodeOutput, reportedUsage as reportedOpencodeUsage } from './stage-agent-opencode-output.js'
import { isGitWorkingTreeRoot } from './git-repository-boundary.js'
import { createIsolatedOpencodeProfile } from './opencode-profile-isolation.js'
import { classifyOpencodeFailure, withCleanupFailure, withOpencodeCleanup } from './opencode-failure.js'

const execFileAsync = promisify(execFile)
const citationFileBytesMax = 2 * 1024 * 1024
const stageAgentEnvironmentAllowlist = new Set([
  'HOME', 'PATH', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR',
  'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  'SSL_CERT_FILE', 'SSL_CERT_DIR',
  'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_DISABLE_AUTOUPDATE',
])

export function buildReadOnlyStageAgentRuntimeEnv(
  env: NodeJS.ProcessEnv,
  providerBinding?: OpencodeProviderBinding,
): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(
    Object.entries(env).filter(([key, value]) =>
      stageAgentEnvironmentAllowlist.has(key) && typeof value === 'string' && value.length <= 4_096),
  ), ...opencodeProviderBindingEnv(providerBinding) }
}

export type ManagedOpencodeProcessManager = {
  stopProject(projectId: string): Promise<void>
  ensure(input: {
    projectId: string
    binaryPath: string
    env: NodeJS.ProcessEnv
    configurationFingerprint?: string
  }): Promise<ManagedOpencodeServer>
}

export type ReadOnlyStageAgentRunnerResult = {
  value: WorkflowArtifactProviderOutput
  toolCalls: number
  pendingPermissionCount: number
  diffCount: number
}

export type ReadOnlyStageAgentRunner = (input: {
  prompt: string
  directory: string
  signal: AbortSignal
}) => Promise<ReadOnlyStageAgentRunnerResult>

export function createReadOnlyLocalStageAgentExecutor(input: {
  projectId: string
  projectPath: string
  binaryPath: string
  providerId: string
  modelId: string
  detectedVersion: string
  processManager: ManagedOpencodeProcessManager
  runtimeEnv: NodeJS.ProcessEnv
  providerBinding?: OpencodeProviderBinding | undefined
  /**
   * Binding whose Provider is billed. Defaults to `providerBinding`; pass the saved binding when
   * `providerBinding` is the loopback budget relay, whose address hides the Provider (#207).
   */
  billingBinding?: OpencodeProviderBinding | undefined
  /** Shared cache for the tool binaries OpenCode downloads (#209); see `createIsolatedOpencodeProfile`. */
  toolCacheDirectory?: string
  runner?: ReadOnlyStageAgentRunner
}): StageAgentExecutor {
  return {
    kind: 'local-agent',
    cancellationGraceMs: 10_000,
    id: 'managed-opencode-read-only-stage-agent',
    version: `1/${input.detectedVersion}`,
    providerId: input.providerId,
    ...(isOfficialDeepSeekBinding(input.billingBinding ?? input.providerBinding) ? { billingProvider: 'deepseek' as const } : {}),
    model: input.modelId,
    async execute(execution) {
      assertReadOnlyCapability(execution.capability)
      const root = await realpath(input.projectPath).catch(() => {
        throw new StageAgentExecutionError('repository_unavailable', 'Selected project path is unavailable')
      })
      if (!(await isGitWorkingTreeRoot(root))) {
        throw new StageAgentExecutionError('evidence_invalid', 'Select a Git working-tree repository root before repository analysis')
      }
      const before = await repositoryWorkingTreeDigest(root)
      const timeoutController = new AbortController()
      const timeout = setTimeout(() => timeoutController.abort(), execution.bounds.timeoutMs)
      const abort = () => timeoutController.abort()
      execution.signal?.addEventListener('abort', abort, { once: true })
      const started = Date.now()
      let reportedUsage: AgentProviderUsage | null | undefined
      // With a saved Provider binding the user's personal OpenCode profile stays out (ADR 0025).
      let profile: Awaited<ReturnType<typeof createIsolatedOpencodeProfile>> | undefined
      try {
        return await withOpencodeCleanup(async () => {
          profile = !input.runner && input.providerBinding
          ? await createIsolatedOpencodeProfile('devflow-stage-opencode-', {
              isolateHome: true,
              ...(input.toolCacheDirectory ? { toolCacheDirectory: input.toolCacheDirectory } : {}),
            })
          : undefined
          const runner = input.runner ?? createManagedOpencodeRunner({
            // A stage's model/profile must never replace a Coding or another stage's process.
            projectId: `stage:${input.projectId}:${randomUUID()}`,
            binaryPath: input.binaryPath,
            providerId: input.providerId,
            modelId: input.modelId,
            processManager: input.processManager,
            runtimeEnv: {
              ...buildReadOnlyStageAgentRuntimeEnv(input.runtimeEnv, input.providerBinding),
              ...(profile?.env ?? {}),
            },
          })
          if (execution.signal?.aborted) timeoutController.abort()
          timeoutController.signal.throwIfAborted()
          const result = await runner({
            prompt: execution.prompt,
            directory: root,
            signal: timeoutController.signal,
          })
          reportedUsage = result.value.usage ?? null
          timeoutController.signal.throwIfAborted()
          if (result.pendingPermissionCount > 0) {
            throw new StageAgentExecutionError('permission_denied', 'Read-only stage Agent requested additional permission')
          }
          if (result.diffCount > 0) {
            throw new StageAgentExecutionError('repository_changed', 'Read-only stage Agent produced a repository diff')
          }
          const after = await repositoryWorkingTreeDigest(root)
          if (before !== after) {
            throw new StageAgentExecutionError('repository_changed', 'Repository changed while the read-only stage Agent was running')
          }
          const value = await validateAndDigestRepositoryCitations(result.value, root, before)
          return {
            value,
            terminalReason: 'success' as const,
            toolCalls: result.toolCalls,
            durationMs: Math.max(0, Date.now() - started),
          }
        }, async () => { await profile?.dispose() }, 'profile_dispose', (result) => result.value.usage)
      } catch (error) {
        throw classifyOpencodeFailure(error, {
          ...(error instanceof StageAgentExecutionError && error.reportedUsage !== undefined
            ? { reportedUsage: error.reportedUsage } : reportedUsage !== undefined ? { reportedUsage } : {}),
          ...(timeoutController.signal.aborted ? { aborted: execution.signal?.aborted ? 'cancelled' : 'timeout' } : {}),
        })
      } finally {
        clearTimeout(timeout)
        execution.signal?.removeEventListener('abort', abort)
      }
    },
  }
}

function assertReadOnlyCapability(capability: Parameters<StageAgentExecutor['execute']>[0]['capability']): void {
  if (
    !capability.repositoryRead || capability.repositoryWrite || capability.shell ||
    capability.network || capability.workflowMutation ||
    capability.allowedTools.some((tool) => !['read', 'glob', 'grep', 'list'].includes(tool))
  ) {
    throw new StageAgentExecutionError('permission_denied', 'Stage Agent capability is not repository-read-only')
  }
}

/** One read-only OpenCode session in its own managed process; also used by the local Agent Gate Review. */
export function createManagedOpencodeRunner(input: {
  projectId: string
  binaryPath: string
  providerId: string
  modelId: string
  processManager: ManagedOpencodeProcessManager
  runtimeEnv: NodeJS.ProcessEnv
  sessionTitle?: string
}): ReadOnlyStageAgentRunner {
  return async ({ prompt, directory, signal }) => withOpencodeCleanup(async () => {
    let sessionId: string | undefined
    let server: ManagedOpencodeServer | undefined
    try {
      signal.throwIfAborted()
      server = await input.processManager.ensure({
        projectId: input.projectId,
        binaryPath: input.binaryPath,
        env: input.runtimeEnv,
        configurationFingerprint: readOnlyStageAgentConfigurationFingerprint(input),
      }).catch(() => { throw new StageAgentExecutionError('cli_unavailable', 'OpenCode 运行时未能启动。请检查本机安装和运行时配置。') })
      const target = { baseUrl: server.baseUrl, ...(server.fetcher ? { fetcher: server.fetcher } : {}) }
      const session = await createOpencodeSession({
        ...target,
        directory,
        title: input.sessionTitle ?? 'DevFlow read-only workflow analysis',
        model: { providerID: input.providerId, id: input.modelId },
        permissionRules: createReadOnlyStageAgentPermissionRules(),
        signal,
      })
      sessionId = session.id
      const response = await sendOpencodeMessage({
        ...target,
        sessionId,
        directory,
        model: { providerID: input.providerId, modelID: input.modelId },
        text: prompt,
        signal,
      })
      const [permissions, diffs, messages] = await Promise.all([
        listOpencodePermissions({ ...target, directory, signal }),
        listOpencodeDiff({ ...target, sessionId, directory, signal }),
        listOpencodeMessages({ ...target, sessionId, directory, signal }),
      ])
      // These policy failures must remain primary even if process shutdown also fails.
      const pendingPermissionCount = permissions.filter((permission) => permission.sessionID === sessionId).length
      if (pendingPermissionCount) {
        throw new StageAgentExecutionError('permission_denied', 'Read-only Agent requested additional permission', undefined, reportedOpencodeUsage(messages))
      }
      if (diffs.length) {
        throw new StageAgentExecutionError('repository_changed', 'Read-only Agent produced a repository diff', undefined, reportedOpencodeUsage(messages))
      }
      return {
        ...readStageAgentOpencodeOutput({ response, messages, providerId: input.providerId, modelId: input.modelId }),
        pendingPermissionCount,
        diffCount: diffs.length,
      }
    } catch (error) {
      if (signal.aborted && sessionId && server) {
        try {
          await abortOpencodeSession({ baseUrl: server.baseUrl, ...(server.fetcher ? { fetcher: server.fetcher } : {}), sessionId, directory, signal: AbortSignal.timeout(2_000) })
        } catch {
          throw withCleanupFailure(error, 'session_abort')
        }
      }
      throw error
    }
  }, () => input.processManager.stopProject(input.projectId), 'process_stop', (result) => result.value.usage)
}

function readOnlyStageAgentConfigurationFingerprint(input: {
  providerId: string
  modelId: string
}): string {
  return createHash('sha256')
    .update(JSON.stringify({
      purpose: 'read-only-stage-agent',
      providerId: input.providerId,
      modelId: input.modelId,
    }))
    .digest('hex')
}

async function validateAndDigestRepositoryCitations(
  value: WorkflowArtifactProviderOutput,
  root: string,
  repositoryDigest: string,
): Promise<WorkflowArtifactProviderOutput> {
  const findings = value.repositoryFindings
  if (!findings || !Array.isArray(findings.citations) || findings.citations.length === 0) {
    throw new StageAgentExecutionError('evidence_invalid', 'Managed stage Agent returned no repository citations')
  }
  return { ...value, repositoryFindings: await digestRepositoryCitations(findings, root, repositoryDigest) }
}

/**
 * Resolves each citation inside the repository without crossing a symlink, checks its line range
 * and replaces the digest with sha256 of the local bytes. Throws `evidence_invalid` otherwise.
 */
export async function digestRepositoryCitations(
  findings: ClarificationRepositoryFindings,
  root: string,
  repositoryDigest: string,
): Promise<ClarificationRepositoryFindings> {
  if (!Array.isArray(findings.citations)) {
    throw new StageAgentExecutionError('evidence_invalid', 'Repository citations must be an array')
  }
  const citations: ClarificationRepositoryFindings['citations'] = []
  for (const citation of findings.citations) {
    if (typeof citation.path !== 'string' || path.isAbsolute(citation.path) || citation.path.includes('\\')) {
      throw new StageAgentExecutionError('evidence_invalid', 'Repository citation path is not repo-relative')
    }
    const resolved = path.resolve(root, citation.path)
    if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) {
      throw new StageAgentExecutionError('evidence_invalid', 'Repository citation escaped the selected repository')
    }
    const canonical = await realpath(resolved).catch(() => undefined)
    if (!canonical || !canonical.startsWith(`${root}${path.sep}`)) {
      throw new StageAgentExecutionError('evidence_invalid', 'Repository citation is missing or crosses a symlink boundary')
    }
    const bytes = await readFile(canonical)
    if (bytes.byteLength > citationFileBytesMax) {
      throw new StageAgentExecutionError('evidence_invalid', 'Repository citation exceeds the per-file evidence limit')
    }
    const contentDigest = createHash('sha256').update(bytes).digest('hex')
    if (citation.contentDigest && citation.contentDigest !== contentDigest) {
      throw new StageAgentExecutionError('evidence_invalid', 'Repository citation digest does not match the cited file')
    }
    const lineCount = countLines(bytes)
    if (
      (typeof citation.lineStart === 'number' && citation.lineStart > lineCount) ||
      (typeof citation.lineEnd === 'number' && citation.lineEnd > lineCount)
    ) {
      throw new StageAgentExecutionError('evidence_invalid', 'Repository citation line range is outside the cited file')
    }
    citations.push({ ...citation, path: path.relative(root, canonical).split(path.sep).join('/'), contentDigest })
  }
  return { ...findings, repositoryDigest, citations }
}

function countLines(bytes: Buffer): number {
  if (bytes.byteLength === 0) return 0
  let lines = 0
  for (const byte of bytes) if (byte === 0x0a) lines += 1
  return bytes[bytes.byteLength - 1] === 0x0a ? lines : lines + 1
}

/** HEAD, status, diff and untracked bytes; a read-only run must leave it unchanged. */
export async function repositoryWorkingTreeDigest(root: string): Promise<string> {
  try {
    const [{ stdout: head }, { stdout: status }, { stdout: diff }, { stdout: untracked }] = await Promise.all([
      execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024 }),
      execFileAsync('git', ['status', '--porcelain=v1', '-z', '--untracked-files=all'], { cwd: root, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 }),
      execFileAsync('git', ['diff', '--binary', 'HEAD'], { cwd: root, encoding: 'buffer', maxBuffer: 32 * 1024 * 1024 }),
      execFileAsync('git', ['ls-files', '--others', '--exclude-standard', '-z'], { cwd: root, encoding: 'buffer', maxBuffer: 16 * 1024 * 1024 }),
    ])
    const digest = createHash('sha256').update(head).update(status).update(diff)
    const untrackedPaths = Buffer.from(untracked).toString('utf8').split('\0').filter(Boolean).sort()
    let totalUntrackedBytes = 0
    for (const relativePath of untrackedPaths) {
      const absolutePath = path.resolve(root, relativePath)
      const canonical = await realpath(absolutePath)
      if (!canonical.startsWith(`${root}${path.sep}`)) {
        throw new Error('untracked path escaped repository')
      }
      const bytes = await readFile(canonical)
      totalUntrackedBytes += bytes.byteLength
      if (totalUntrackedBytes > 32 * 1024 * 1024) {
        throw new Error('untracked content exceeds repository fingerprint limit')
      }
      digest.update(relativePath).update(bytes)
    }
    return digest.digest('hex')
  } catch {
    throw new StageAgentExecutionError('repository_unavailable', 'Selected project is not an inspectable Git repository')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function isOfficialDeepSeekBinding(binding?: OpencodeProviderBinding): boolean {
  if (!binding) return false
  try {
    const url = new URL(binding.baseUrl)
    return url.protocol === 'https:' && url.hostname === 'api.deepseek.com' && !url.port && !url.username && !url.password
  } catch { return false }
}
