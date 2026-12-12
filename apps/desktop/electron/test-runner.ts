import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import process from 'node:process'
import {
  detectPackageManager,
  detectTestCommand,
  redactSecrets,
  type LocalProject,
  type PackageManager,
  type ProjectFileSnapshot,
  type TestEvidenceStatus,
  type TestExecutionReceipt,
} from '@ai-devflow/shared'
import { loadBaseAcceptance } from './acceptance-verification.js'
import { loadNativeCodingProfile } from './native-coding-profile.js'
import { runIsolatedTestCommand } from './isolated-test-command.js'
import { terminateProcessTree } from './opencode-process.js'

const PROJECT_FILES = [
  'package.json',
  'pnpm-workspace.yaml',
  'binding.gyp',
  'pnpm-lock.yaml',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'bun.lockb',
  'bun.lock',
]

const MAX_OUTPUT_CHARS = 20_000

export type LocalTestCommandInput = {
  baseCommitSha?: string
  command: string
  cwd: string
  timeoutMs: number
  signal?: AbortSignal
}

export type LocalTestCommandResult = {
  execution?: TestExecutionReceipt
  status: TestEvidenceStatus
  exitCode: number | null
  durationMs: number
  stdout: string
  stderr: string
  redacted: boolean
  summary: string
}

function projectIdFromPath(projectPath: string): string {
  const digest = createHash('sha256').update(path.resolve(projectPath)).digest('hex').slice(0, 12)
  return `local-${digest}`
}

function packageManagerFromSnapshot(snapshot: ProjectFileSnapshot): PackageManager {
  return detectPackageManager(snapshot)
}

function appendUniquePath(paths: string[], value: string | undefined) {
  if (!value || paths.includes(value)) {
    return
  }

  paths.push(value)
}

function commonPackageManagerPaths(env: NodeJS.ProcessEnv): string[] {
  if (process.platform === 'win32') {
    const paths: string[] = []
    appendUniquePath(paths, env['APPDATA'] ? path.join(env['APPDATA'], 'npm') : undefined)
    appendUniquePath(paths, env['LOCALAPPDATA'] ? path.join(env['LOCALAPPDATA'], 'pnpm') : undefined)
    appendUniquePath(paths, env['ProgramFiles'] ? path.join(env['ProgramFiles'], 'nodejs') : undefined)
    return paths
  }

  const home = env['HOME']
  const paths = ['/usr/local/bin', '/opt/homebrew/bin']
  appendUniquePath(paths, home ? path.join(home, '.local', 'bin') : undefined)
  appendUniquePath(paths, home ? path.join(home, '.local', 'share', 'pnpm') : undefined)
  appendUniquePath(paths, home ? path.join(home, 'Library', 'pnpm') : undefined)
  return paths
}

export function createLocalCommandEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const existingPath = baseEnv['PATH'] ?? baseEnv['Path'] ?? ''
  const pathEntries = existingPath.split(path.delimiter).filter(Boolean)

  for (const candidate of commonPackageManagerPaths(baseEnv)) {
    appendUniquePath(pathEntries, candidate)
  }

  // The user's local package tooling may rely on HOME. Provider credentials,
  // loader overrides and the managing application's environment are not test inputs.
  const env: NodeJS.ProcessEnv = { PATH: pathEntries.join(path.delimiter) }
  for (const key of ['HOME','USERPROFILE','SystemRoot','WINDIR','COMSPEC','PATHEXT','APPDATA','LOCALAPPDATA',
    'TEMP','TMP','TMPDIR','LANG','LC_ALL','LC_CTYPE','TZ','CI','TERM','COREPACK_HOME','PNPM_HOME']) {
    if (baseEnv[key] !== undefined) env[key] = baseEnv[key]
  }
  return env
}

async function readProjectSnapshot(projectPath: string): Promise<ProjectFileSnapshot> {
  const entries = await Promise.all(
    PROJECT_FILES.map(async (fileName) => {
      try {
        const content = await readFile(path.join(projectPath, fileName), 'utf8')
        return [fileName, content] as const
      } catch {
        return null
      }
    }),
  )

  return Object.fromEntries(entries.filter((entry): entry is readonly [string, string] => entry !== null))
}

export function readProjectFileSnapshot(projectPath: string): Promise<ProjectFileSnapshot> {
  return readProjectSnapshot(projectPath)
}

function projectName(projectPath: string, snapshot: ProjectFileSnapshot): string {
  const packageJson = snapshot['package.json']
  if (packageJson) {
    try {
      const parsed = JSON.parse(packageJson) as { name?: unknown }
      if (typeof parsed.name === 'string' && parsed.name.trim()) {
        return parsed.name.trim()
      }
    } catch {
      return path.basename(projectPath)
    }
  }

  return path.basename(projectPath)
}

export async function inspectProjectDirectory(
  projectPath: string,
  timestamp = new Date().toISOString(),
): Promise<LocalProject> {
  const resolvedPath = path.resolve(projectPath)
  const snapshot = await readProjectSnapshot(resolvedPath)
  const detected = detectTestCommand(snapshot)
  const packageManager = detected?.packageManager ?? packageManagerFromSnapshot(snapshot)

  return {
    id: projectIdFromPath(resolvedPath),
    name: projectName(resolvedPath, snapshot),
    path: resolvedPath,
    packageManager,
    testCommand: detected?.command ?? '',
    createdAt: timestamp,
    updatedAt: timestamp,
    ...(detected?.command ? { detectedTestCommand: detected.command } : {}),
  }
}

function appendBounded(previous: string, chunk: string): string {
  const next = previous + chunk
  if (next.length <= MAX_OUTPUT_CHARS) {
    return next
  }

  return next.slice(next.length - MAX_OUTPUT_CHARS)
}

/** Electron supplies a private host profile, never a repository or model path. */
export async function runConfiguredTestCommand(input: LocalTestCommandInput, profileFile: string): Promise<LocalTestCommandResult> {
  const host = await loadNativeCodingProfile(profileFile)
  if (input.baseCommitSha !== undefined) {
    const start = Date.now()
    try {
      const acceptance = await loadBaseAcceptance(input.cwd, input.baseCommitSha, input.signal)
      if (acceptance) {
        if (host.testExecution !== 'container' || !host.container) throw new Error('Missing offline acceptance profile')
        return runIsolatedTestCommand(input, host.container, acceptance)
      }
    } catch {
      return { status: input.signal?.aborted ? 'timed_out' as const : 'failed' as const, exitCode: null,
        durationMs: Date.now() - start, stdout: '', stderr: '', redacted: true,
        summary: 'Cannot verify acceptance. Check the Git base, .devflow/acceptance.json and offline container profile.' }
    }
  }
  if (host.testExecution === 'container') return runIsolatedTestCommand(input, host.container!)
  if (host.testExecution === 'os_sandbox') return runIsolatedTestCommand(input, { kind: 'os_sandbox', network: 'none' })
  return runLocalTestCommand(input)
}

export function runLocalTestCommand(input: LocalTestCommandInput): Promise<LocalTestCommandResult> {
  if (input.signal?.aborted) return Promise.resolve({ status: 'timed_out', exitCode: null, durationMs: 0,
    stdout: '', stderr: '', summary: 'Tests cancelled before start', redacted: false })
  const startedAt = Date.now()

  return new Promise((resolve, reject) => {
    let stdout = ''
    let stderr = ''
    let didTimeout = false
    let didAbort = false
    let settled = false

    const child = spawn(input.command, {
      cwd: input.cwd,
      shell: true,
      detached: process.platform !== 'win32',
      env: createLocalCommandEnv(),
      stdio: ['ignore', 'pipe', 'pipe'],
    })

    const terminate = (reason: 'timeout' | 'abort') => {
      if (settled || didTimeout || didAbort) return
      didTimeout = reason === 'timeout'
      didAbort = reason === 'abort'
      void terminateProcessTree(child, {
        timeoutMs: 250,
        forceTimeoutMs: 1_000,
      }).then(
        () => settle(null),
        () => {
          if (settled) {
            return
          }
          settled = true
          clearTimeout(timer)
          reject(new Error('Test process cleanup failed safely'))
        },
      )
    }
    const timer = setTimeout(() => terminate('timeout'), input.timeoutMs)
    const abort = () => terminate('abort')
    input.signal?.addEventListener('abort', abort, { once: true })
    if (input.signal?.aborted) abort()

    const settle = (code: number | null) => {
      if (settled) {
        return
      }

      settled = true
      clearTimeout(timer)
      input.signal?.removeEventListener('abort', abort)

      const durationMs = Date.now() - startedAt
      const status: TestEvidenceStatus =
        didTimeout || didAbort ? 'timed_out' : code === 0 ? 'passed' : 'failed'
      const redactedStdout = redactSecrets(stdout)
      const redactedStderr = redactSecrets(stderr)
      const exitCode = didTimeout || didAbort ? null : code
      const summary =
        status === 'passed'
          ? `Tests passed in ${durationMs}ms`
          : status === 'timed_out'
            ? `Tests timed out after ${durationMs}ms`
            : `Tests failed with exit code ${exitCode ?? 'unknown'}`

      resolve({
        status,
        exitCode,
        durationMs,
        stdout: redactedStdout.value,
        stderr: redactedStderr.value,
        redacted: redactedStdout.redacted || redactedStderr.redacted,
        summary,
      })
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk.toString('utf8'))
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk.toString('utf8'))
    })

    child.on('error', (error) => {
      stderr = appendBounded(stderr, error.message)
    })

    child.on('close', (code) => {
      if (didTimeout || didAbort) {
        return
      }
      settle(code)
    })
  })
}
