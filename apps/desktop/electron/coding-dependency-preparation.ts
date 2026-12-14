import path from 'node:path'
import { selectDependencyBootstrap } from '@ai-devflow/shared'
import { dependencyInput } from './harness/dependency-inputs'
import { readProjectFileSnapshot } from './test-runner'
import { codingDigest, snapshotCodingTree, type CodingManifest } from './coding-candidate-workspace'
import { CodingCommandRunner, codingCorepackHome, type CodingCommandPlan, type CodingExecutionProfile } from './coding-command-runner'

import { frozenPnpmInstall, isolatedPnpmInstall, packageStore } from './coding-offline-install'

export const codingDependencyStoreDirectory = packageStore
export type CodingDependencyPlan = { inputVersion?: 1 | 2; noInstall?: true; digest: string; inputDigest: string; command: string; frozen: boolean; plan: CodingCommandPlan | null; storeDirectory?: typeof codingDependencyStoreDirectory }
type InputPolicy = { noInstall?: true; inputVersion?: 1 | 2; expectedInput?: string | undefined; original?: CodingManifest | string }
type PreviousInputs = Partial<Pick<CodingDependencyPlan, 'inputDigest' | 'noInstall' | 'inputVersion'>>

export function codingDependencyCacheOptions(version?: 1 | 2, previous?: PreviousInputs, original?: CodingManifest | string) {
  return {
    isolatedStore: version !== undefined, corepackCache: version === 2,
    inputVersion: previous?.inputVersion ?? (previous?.inputDigest ? 1 as const : 2 as const),
    ...(previous?.noInstall && previous.inputDigest && !previous.inputVersion && original && { original }),
    ...(previous?.noInstall && { noInstall: true as const, expectedInput: previous.inputDigest }),
  }
}
export function codingCommandWithDependencyCache(command: CodingCommandPlan, dependencies: CodingDependencyPlan): CodingCommandPlan {
  return dependencies.plan?.corepackHome ? { ...command, corepackHome: dependencies.plan.corepackHome } : command
}
export function codingShellPlan(command: string, profile: CodingExecutionProfile): CodingCommandPlan {
  return process.platform === 'win32' && profile.kind === 'trusted_local'
    ? { executable: 'cmd.exe', args: ['/d', '/s', '/c', command], timeoutMs: 15 * 60_000, profile }
    : { executable: '/bin/sh', args: ['-c', command], timeoutMs: 15 * 60_000, profile }
}
function dependencyDigest(manifest: CodingManifest, version: 1 | 2) {
  const inputs = version === 2
    ? manifest.files.filter(file => dependencyInput(file.path))
    : manifest.files.filter(file => /(?:^|\/)(?:package\.json|.*lock.*|\.npmrc|pnpm-workspace\.yaml|\.node-version|\.nvmrc)$/u.test(file.path))
  return codingDigest(JSON.stringify(inputs))
}

function dependencyInputVersion(manifest: CodingManifest, policy: InputPolicy) {
  // Two pre-versioned no-install builds used different rules. Select once
  // from the immutable base, never by trying both on a proposed change.
  if (policy.original) {
    const base = typeof policy.original === 'string' ? manifest : policy.original
    if (typeof policy.original === 'string' && manifest.digest !== policy.original)
      throw new Error('Dependency authorization baseline changed')
    if (dependencyDigest(base, 2) === policy.expectedInput) return 2
    if (dependencyDigest(base, 1) !== policy.expectedInput) throw new Error('Dependency inputs changed in a no-install run')
    return 1
  }
  return policy.inputVersion ?? 2
}

export async function codingDependencyPlan(directory: string, profile: CodingExecutionProfile, excludedPaths: string[], options: InputPolicy & { isolatedStore?: boolean; corepackCache?: boolean } = {}): Promise<CodingDependencyPlan> {
  const files = await readProjectFileSnapshot(directory)
  const manifest = await snapshotCodingTree(directory, excludedPaths)
  const inputVersion = dependencyInputVersion(manifest, options)
  const inputDigest = dependencyDigest(manifest, inputVersion)
  const decision = Object.hasOwn(files, 'package.json') ? selectDependencyBootstrap({ files, nodeModulesPresent: false }) : undefined
  const frozen = decision?.status !== 'needs_approval'
  if (options.noInstall) {
    if (!frozen || profile.kind === 'trusted_local' || profile.network !== 'none')
      throw new Error('Skipping installation requires an offline sandbox and locked dependency inputs')
    if (options.expectedInput !== undefined && options.expectedInput !== inputDigest)
      throw new Error('Dependency inputs changed in a no-install run')
    const digest = codingDigest(JSON.stringify({ inputDigest, plan: null, frozen, noInstall: true }))
    return { digest, inputDigest, inputVersion, command: '', plan: null, frozen, noInstall: true }
  }
  // Non-frozen preparation is candidate-only and must create a lock for final verification.
  let command = !decision || decision.status === 'skipped' ? '' : decision.status === 'needs_approval' ? decision.command.replace(' --package-lock=false', '') : decision.command
  const storeDirectory = options.isolatedStore && excludedPaths.includes('.cache') && command === frozenPnpmInstall ? codingDependencyStoreDirectory : undefined
  if (storeDirectory) command = isolatedPnpmInstall
  const plan = command ? codingShellPlan(command, profile) : null
  if (plan && storeDirectory && options.corepackCache) {
    let manager: unknown
    try { manager = JSON.parse(files['package.json'] ?? '{}').packageManager } catch { /* Invalid manifests still fail the normal dependency command. */ }
    if (typeof manager === 'string' && /^pnpm@\d+\.\d+\.\d+(?:\+sha(?:224|256|384|512)\.[a-f0-9]+)?$/u.test(manager)) plan.corepackHome = codingCorepackHome
  }
  return { digest: codingDigest(JSON.stringify({ inputDigest, plan, frozen })), inputDigest, inputVersion, command, frozen, plan, ...(storeDirectory ? { storeDirectory } : {}) }
}
export function codingDependencyCommandId(directory: string, operationId: string): string {
  return `${operationId}:dependencies:${codingDigest(path.resolve(directory))}`
}
export async function prepareCodingDependencies(input: { directory: string; profile: CodingExecutionProfile; excludedPaths: string[]; runner: CodingCommandRunner; operationId: string; plan: CodingDependencyPlan; signal?: AbortSignal; final?: boolean }): Promise<{ logId?: string; inputDigest: string }> {
  const current = await codingDependencyPlan(input.directory, input.profile, input.excludedPaths, { ...codingDependencyCacheOptions(undefined, input.plan), isolatedStore: input.plan.storeDirectory === codingDependencyStoreDirectory, corepackCache: input.plan.plan?.corepackHome === codingCorepackHome })
  if (current.digest !== input.plan.digest) throw new Error('Dependency inputs changed after authorization')
  if (input.final && !current.frozen) throw new Error('Final verification requires a lockfile in the approved revision')
  if (!current.plan) return { inputDigest: current.inputDigest }
  const logId = codingDependencyCommandId(input.directory, input.operationId)
  await input.runner.start(logId, current.plan, input.directory, input.signal)
  const receipt = await input.runner.wait(logId)
  if (receipt.status !== 'passed') throw new Error(`Dependency preparation ${receipt.status}; inspect ${logId}`)
  return { logId, inputDigest: current.inputDigest }
}
