import { createHash, randomUUID } from 'node:crypto'
import { forEachDependencyFile } from './harness/dependency-files'
import { constants } from 'node:fs'
import { copyFile, lstat, mkdir, open, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { codingDigest, codingFilePath, codingRelativePath, snapshotCodingTree, type CodingCandidateWorkspace, type CodingManifest } from './coding-candidate-workspace'
import { codingDependencyStoreDirectory, type CodingDependencyPlan } from './coding-dependency-preparation'
import { codingCorepackHome } from './coding-command-runner'

type SeedInput = { workspace: CodingCandidateWorkspace; directory: string; plan: CodingDependencyPlan; signal?: AbortSignal }
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT'
/** Registry artifacts can exceed the source-file limit. Stream large files and bound concurrent reads;
 * retain independent bounds of 512 MiB/file, 2 GiB total and 200k files. */
async function storeManifest(root: string, signal?: AbortSignal): Promise<CodingManifest> {
  const paths: string[] = []
  const files: CodingManifest['files'] = [], seen = new Set<string>(); let total = 0
  const walk = async (prefix: string) => {
    signal?.throwIfAborted()
    const directory = prefix ? path.dirname(await codingFilePath(root, `${prefix}/.path-check`)) : root
    const stat = await lstat(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe dependency store directory')
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const relative = codingRelativePath(prefix ? `${prefix}/${entry.name}` : entry.name), folded = relative.toLowerCase()
      if (seen.has(folded)) throw new Error('Case-colliding dependency store path')
      seen.add(folded)
      if (entry.isDirectory()) { await walk(relative); continue }
      if (!entry.isFile() || entry.isSymbolicLink()) throw new Error('Unsupported dependency store entry')
      if (paths.length >= 200000) throw new Error('Dependency store capacity exceeded')
      paths.push(relative)
    }
  }
  await walk('')
  await forEachDependencyFile(paths, async relative => {
    signal?.throwIfAborted()
    const full = await codingFilePath(root, relative)
    const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const before = await handle.stat()
      if (!before.isFile()) throw new Error('Unsupported dependency store entry')
      if (before.size > 512 * 1024 ** 2 || (total += before.size) > 2 * 1024 ** 3) throw new Error('Dependency store capacity exceeded')
      const hash = createHash('sha256')
      let bytes = 0
      if (before.size <= 64 * 1024) {
        const buffer = Buffer.allocUnsafe(before.size)
        while (bytes < before.size) {
          signal?.throwIfAborted()
          const { bytesRead } = await handle.read(buffer, bytes, before.size - bytes, bytes)
          if (!bytesRead) break
          bytes += bytesRead
        }
        hash.update(buffer.subarray(0, bytes))
      } else {
        for await (const chunk of handle.createReadStream({autoClose: false, end:before.size - 1})) {
          signal?.throwIfAborted()
          bytes += chunk.length
          hash.update(chunk)
        }
      }
      const after = await lstat(full)
      if (bytes !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs ||
          before.ctimeMs !== after.ctimeMs || before.dev !== after.dev || before.ino !== after.ino ||
          before.mode !== after.mode) throw new Error('Dependency store changed during hashing')
      files.push({ path: relative, hash: hash.digest('hex'), mode: before.mode & 0o111 ? 0o755 : 0o644, size: before.size })
    } finally { await handle.close() }
  })
  signal?.throwIfAborted()
  files.sort((a, b) => a.path < b.path ? -1 : 1)
  const manifest = { schemaVersion: 1 as const, files, excludedPaths: [] }
  return { ...manifest, digest: codingDigest(JSON.stringify(manifest)) }
}
function seedIdentity({ workspace, plan }: Pick<SeedInput, 'workspace' | 'plan'>) {
  const identity = { version: 1, baselineDigest: workspace.identity.base.digest, dependencyPlanDigest: plan.digest, platform: process.platform, arch: process.arch, node: process.version }
  return { identity, key: codingDigest(JSON.stringify(identity)) }
}
/** Publication is only a scheduling signal. restoreCodingDependencySeed still
 * validates the identity and every package byte before a consumer uses it. */
export async function codingDependencySeedPublished(input: Pick<SeedInput, 'workspace' | 'plan'>): Promise<boolean> {
  const { key } = seedIdentity(input)
  try {
    return (await lstat(await codingFilePath(input.workspace.root, `dependency-seeds/${key}/manifest.json`))).isFile()
  } catch (error) { if (missing(error)) return false; throw error }
}
async function readSeed(input: SeedInput) {
  const { identity, key } = seedIdentity(input), root = path.join(input.workspace.root, 'dependency-seeds', key)
  let saved: { key: string; identity: typeof identity; manifestDigest: string; corepackManifestDigest?: string }
  try { saved = JSON.parse(await readFile(await codingFilePath(root, 'manifest.json'), 'utf8')) }
  catch (error) { if (missing(error)) return undefined; throw error }
  const manifest = await storeManifest(path.join(root, 'store'), input.signal)
  if (saved.key !== key || JSON.stringify(saved.identity) !== JSON.stringify(identity) || saved.manifestDigest !== manifest.digest) throw new Error('Dependency seed identity or bytes changed')
  const corepack = input.plan.plan?.corepackHome === codingCorepackHome ? await storeManifest(path.join(root, 'corepack'), input.signal) : undefined
  if (corepack && saved.corepackManifestDigest !== corepack.digest) throw new Error('Dependency toolchain seed identity or bytes changed')
  return { root, manifest, corepack }
}
async function copyStore(source: string, destination: string, manifest: CodingManifest, signal?: AbortSignal) {
  // Create shared parents once, serially. Recheck both paths for each copy.
  const parents = new Set<string>()
  for (const file of manifest.files) {
    signal?.throwIfAborted()
    const parent = path.posix.dirname(file.path)
    if (parents.has(parent)) continue
    await codingFilePath(destination, file.path, true)
    parents.add(parent)
  }
  await forEachDependencyFile(manifest.files, async file => {
    signal?.throwIfAborted()
    const from = await codingFilePath(source, file.path)
    const to = await codingFilePath(destination, file.path)
    // A private copy (copy-on-write where supported), never a link into the seed.
    await copyFile(from, to, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE)
  })
  if ((await storeManifest(destination, signal)).digest !== manifest.digest) throw new Error('Dependency store copy mismatch')
}

/** Called by the host immediately after successful B dependency preparation,
 * before any generated private check executes. C is never a publishing source. */
export async function captureCodingDependencySeed(input: SeedInput & { preparationLogId: string }) {
  input.signal?.throwIfAborted()
  if (!input.plan.frozen || input.plan.storeDirectory !== codingDependencyStoreDirectory) return { status: 'unavailable' as const }
  if (path.resolve(input.directory) === path.resolve(input.workspace.candidatePath) ||
      (await snapshotCodingTree(input.directory, input.workspace.identity.base.excludedPaths)).digest !== input.workspace.identity.base.digest) throw new Error('Dependency seed requires the unchanged baseline')
  const existing = await readSeed(input)
  if (existing) return { status: 'captured' as const, manifestDigest: existing.manifest.digest }
  // Validate every parent before traversing the excluded cache directory.
  const source = path.dirname(await codingFilePath(input.directory, `${codingDependencyStoreDirectory}/.path-check`))
  let manifest: CodingManifest
  try { manifest = await storeManifest(source, input.signal) } catch (error) { if (missing(error)) return { status: 'unavailable' as const }; throw error }
  if (!manifest.files.length) return { status: 'unavailable' as const }
  const corepackSource = input.plan.plan?.corepackHome === codingCorepackHome
    ? path.dirname(await codingFilePath(input.directory, `${codingCorepackHome}/.path-check`)) : undefined
  const corepack = corepackSource ? await storeManifest(corepackSource, input.signal) : undefined
  if (corepack && !corepack.files.length) throw new Error('Missing prepared package manager in baseline cache')
  const { identity, key } = seedIdentity(input), parent = path.join(input.workspace.root, 'dependency-seeds')
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const staging = path.join(parent, `.preparing-${randomUUID()}`); await mkdir(staging, { mode: 0o700 })
  try {
    const destination = path.join(staging, 'store'); await mkdir(destination)
    await copyStore(source, destination, manifest, input.signal)
    if (corepack && corepackSource) {
      const managerDestination = path.join(staging, 'corepack'); await mkdir(managerDestination)
      await copyStore(corepackSource, managerDestination, corepack, input.signal)
    }
    if ((await snapshotCodingTree(input.directory, input.workspace.identity.base.excludedPaths)).digest !== input.workspace.identity.base.digest) throw new Error('Dependency seed baseline changed during capture')
    await writeFile(path.join(staging, 'manifest.json'), JSON.stringify({ key, identity, manifestDigest: manifest.digest,
      ...(corepack ? { corepackManifestDigest: corepack.digest } : {}), preparationLogId: input.preparationLogId, capturedBeforePrivateChecks: true }), { flag: 'wx', mode: 0o600 })
    input.signal?.throwIfAborted()
    await rename(staging, path.join(parent, key))
    return { status: 'captured' as const, manifestDigest: manifest.digest }
  } finally { await rm(staging, { recursive: true, force: true }) }
}

/** Each consumer owns a separate writable store. Final V receives the B seed,
 * never the store or node_modules modified by C or a private check. */
export async function restoreCodingDependencySeed(input: SeedInput) {
  input.signal?.throwIfAborted()
  if (!input.plan.frozen || input.plan.storeDirectory !== codingDependencyStoreDirectory) return { status: 'unavailable' as const }
  return restoreComponents(input, input.plan.plan?.corepackHome === codingCorepackHome, () => readSeed(input))
}

/** A trusted host can supply a lock-bound offline store for the first install.
 * Each copy is re-hashed. No path or package can be chosen by the model. */
export async function prepareOfflinePackages(root: string, lockDigest: string) {
  if (!/^[0-9a-f]{64}$/u.test(lockDigest)) throw Error('Invalid offline lockfile digest')
  const manifest = await storeManifest(path.join(root, 'store'))
  const corepack = await storeManifest(path.join(root, 'corepack'))
  const digest = codingDigest(JSON.stringify({ lockDigest, store: manifest.digest, corepack: corepack.digest }))
  return {
    digest,
    async stage(directory: string, signal?: AbortSignal) {
      signal?.throwIfAborted()
      const lock = await codingFilePath(directory, 'pnpm-lock.yaml')
      if (codingDigest(await readFile(lock)) !== lockDigest) throw Error('Changed offline lockfile')
      await restoreComponents({ directory, ...(signal && { signal }) }, true, async () => ({ root, manifest, corepack }))
    },
  }
}

async function restoreComponents(
  input: Pick<SeedInput, 'directory' | 'signal'>,
  includeManager: boolean,
  loadSeed: () => ReturnType<typeof readSeed>,
) {
  const components = [
    { name: 'store', relative: codingDependencyStoreDirectory },
    ...(includeManager ? [{ name: 'corepack', relative: codingCorepackHome }] : []),
  ]
  const missingComponents = []
  for (const component of components) {
    const destination = path.dirname(await codingFilePath(input.directory, `${component.relative}/.path-check`))
    try {
      const stat = await lstat(destination)
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe dependency store')
    } catch (error) { if (!missing(error)) throw error; missingComponents.push({ ...component, destination }) }
  }
  if (!missingComponents.length) return { status: 'already_present' as const }
  const seed = await loadSeed()
  if (!seed) return { status: 'unavailable' as const }
  await codingFilePath(input.directory, '.cache/.path-check', true)
  const created: string[] = []
  try {
    for (const component of missingComponents) {
      const manifest = component.name === 'corepack' ? seed.corepack : seed.manifest
      if (!manifest) throw new Error('Missing dependency seed component')
      await mkdir(component.destination, { mode: 0o700 }); created.push(component.destination)
      await copyStore(path.join(seed.root, component.name), component.destination, manifest, input.signal)
    }
    return { status: 'restored' as const, manifestDigest: seed.manifest.digest }
  } catch (error) { for (const directory of created) await rm(directory, { recursive: true, force: true }); throw error }
}

/** Terminal cleanup retains the seed provenance, removing only rebuildable bytes.
 * The caller must first enforce session, active-writer and settled-cost checks. */
export async function removeCodingDependencySeedStores(workspace: CodingCandidateWorkspace): Promise<void> {
  const parent = path.dirname(await codingFilePath(workspace.root, 'dependency-seeds/.path-check'))
  const entries = await readdir(parent, { withFileTypes: true }).catch(error => { if (missing(error)) return []; throw error })
  for (const entry of entries) {
    if (!/^[a-f0-9]{64}$/u.test(entry.name)) continue
    if (!entry.isDirectory() || entry.isSymbolicLink()) throw new Error('Unsafe dependency seed directory')
    const manifestFile = await codingFilePath(workspace.root, `dependency-seeds/${entry.name}/manifest.json`)
    const saved = JSON.parse(await readFile(manifestFile, 'utf8'))
    if (saved.key !== entry.name || saved.identity?.version !== 1 || saved.identity.baselineDigest !== workspace.identity.base.digest ||
        codingDigest(JSON.stringify(saved.identity)) !== entry.name || saved.capturedBeforePrivateChecks !== true) throw new Error('Invalid dependency seed cleanup identity')
    for (const component of ['store', 'corepack']) {
      const store = path.join(parent, entry.name, component)
      const stat = await lstat(store).catch(error => { if (missing(error)) return undefined; throw error })
      if (!stat) continue
      if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('Unsafe dependency seed store')
      await rm(store, { recursive: true, force: true })
    }
  }
}
