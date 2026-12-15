import type { CodingRegressionProof } from '@ai-devflow/shared'
import { isUtf8 } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { chmod, cp, link, lstat, mkdir, mkdtemp, open, readFile, readdir, rename, rm, rmdir, writeFile } from 'node:fs/promises'
import { constants, type BigIntStats } from 'node:fs'
import path from 'node:path'
import { excludedCodingInput } from './harness/input-policy'
import os from 'node:os'

const exec = promisify(execFile)
export const isBinaryContent = (bytes: Buffer) => bytes.includes(0) || !isUtf8(bytes)
export const codingDigest = (value: string | Uint8Array): string => createHash('sha256').update(value).digest('hex')
export type CodingFileEntry = { path: string; hash: string; mode: number; size: number }
export type CodingManifest = { schemaVersion: 1; files: CodingFileEntry[]; excludedPaths: string[]; digest: string }
export type CodingFileOperation = { kind: 'create' | 'update' | 'delete' | 'mode_change'; path: string; before: CodingFileEntry | null; after: CodingFileEntry | null }
export type CodingRevision = {
  schemaVersion: 1; id: string; sessionId: string; codingRunId: string; objectiveVersion: number; policyVersion: number
  baseCommitSha: string; base: CodingManifest; target: CodingManifest; operations: CodingFileOperation[]
  testPlanDigest: string; summary: string; createdAt: string; digest: string
  /** Exact-content, unambiguous rename annotations. Transactions use the paired create/delete effects. */
  regression?: CodingRegressionProof
  renames?: Array<{ sourcePath: string; path: string; hash: string }>
}
type WorkspaceIdentity = { schemaVersion: 1; delivery: string; baseCommitSha: string; base: CodingManifest }

export function codingRelativePath(value: string): string {
  if (!value || value.includes('\0') || value.includes('\\') || path.posix.isAbsolute(value) || /^[a-z]:/iu.test(value) ||
    value.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git') || value.normalize('NFC') !== value) throw new Error('Unsafe coding path')
  return value
}

/** Do not traverse symlinks, junctions, submodules, device files or host Git metadata. */
export async function codingFilePath(root: string, relative: string, createParents = false): Promise<string> {
  codingRelativePath(relative)
  const rootStat = await lstat(root)
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) throw new Error('Unsafe workspace root')
  const parts = relative.split('/')
  let current = root
  for (let index = 0; index < parts.length; index++) {
    current = path.join(current, parts[index]!)
    try {
      const stat = await lstat(current)
      if (stat.isSymbolicLink() || (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile())) throw new Error('Unsupported coding file type')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      if (index < parts.length - 1 && createParents) await mkdir(current)
    }
  }
  return current
}

async function writeSyncedFile(file: string, bytes: Uint8Array, mode: number) {
  const handle = await open(file, 'wx', mode)
  try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
}

async function syncDirectory(folder: string) {
  try { const directory = await open(folder, 'r'); try { await directory.sync() } finally { await directory.close() } }
  catch (error) { if (process.platform !== 'win32' || !['EPERM', 'EISDIR', 'EINVAL', 'EBADF'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error }
}

export async function atomicCodingFile(destination: string, bytes: Uint8Array, mode = 0o600): Promise<void> {
  const temporary = `${destination}.${randomUUID()}.tmp`
  await writeSyncedFile(temporary, bytes, mode)
  try {
    for (let attempt = 0; ; attempt++) {
      try { await rename(temporary, destination); break }
      catch (error) {
        // Windows can deny replacement while a receipt reader or antivirus has
        // the old file open. Never unlink it: retain the last durable value and
        // retry only these transient errors, for at most 1.1 seconds in total.
        if (process.platform !== 'win32' || attempt >= 8 || !['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
        await new Promise(resolve => setTimeout(resolve, Math.min(20 * 2 ** attempt, 200)))
      }
    }
  } finally { await rm(temporary, { force: true }) }
  // Persist the rename as well as the file contents on platforms supporting directory fsync.
  await syncDirectory(path.dirname(destination))
}

export async function removeCodingFile(root: string, relative: string): Promise<void> {
  const full = await codingFilePath(root, relative)
  await rm(full, { force: true })
  // Empty directories are not part of the manifest; remove only empty ancestors for file↔directory changes.
  for (let directory = path.dirname(full); directory !== root; directory = path.dirname(directory)) {
    try { await rmdir(directory) } catch (error) {
      if (['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) break
      throw error
    }
  }
}

/** In-memory hashes of one tree for read-only observations, keyed by path and lstat identity. Never persisted. */
type CodingHashCache = { clockFile: string; files: Map<string, { key: string; file: CodingFileEntry }> }
// A hash is reused only while dev, inode, mode, size, mtime and ctime (full precision) are all
// unchanged. Every write, truncate, chmod or utimes sets ctime from the filesystem clock, which user
// space cannot set, and a replaced file has another inode or a new ctime. A new hash is cached only
// if mtime and ctime are 2 s older than a timestamp the same filesystem assigned before this scan
// examined the file, so any later change, even within the timestamp granularity, alters the key.
// Assumes that clock does not run backwards and that bytes do not change through a shared writable
// mapping without a timestamp update. B, frozen revisions, capture, inspect, V and D hash every byte.
const settledMarginNs = 2_000_000_000n
const statKey = (stat: BigIntStats) => `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
async function filesystemClock(file: string): Promise<{ dev: bigint; settledBefore: bigint } | null> {
  try {
    await writeFile(file, randomUUID())
    const stat = await lstat(file, { bigint: true })
    return { dev: stat.dev, settledBefore: (stat.mtimeNs < stat.ctimeNs ? stat.mtimeNs : stat.ctimeNs) - settledMarginNs }
  } catch { return null }
}

type SaveBlob = (bytes: Buffer, hash: string) => Promise<void>

/** Hashes every byte. Every guarantee (B, frozen revisions, capture, inspect, V, D) uses this. */
export async function snapshotCodingTree(root: string, excludedPaths: string[], saveBlob?: SaveBlob): Promise<CodingManifest> {
  return scanCodingTree(root, excludedPaths, saveBlob)
}

const fileBatchLimit = 4
const batchByteLimit = 8 * 1024 * 1024
const maxFileSize = 32 * 1024 * 1024

/** Never leave a pending read or write when the caller starts cleaning the tree. */
async function mapFileBatch<T, R>(batch: readonly T[], apply: (item: T) => Promise<R>): Promise<R[]> {
  if (batch.length > fileBatchLimit) throw new Error('Oversized coding file batch')
  const results = await Promise.allSettled(batch.map(async item => apply(item)))
  return results.map(result => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
}

/** A single large file gets a batch of its own. */
function* fileBatches<T extends { size: number }>(files: readonly T[]) {
  let bytes = 0, batch: T[] = []
  for (const file of files) {
    if (!Number.isSafeInteger(file.size) || file.size < 0 || file.size > maxFileSize)
      throw new Error('Cannot establish complete coding manifest: capacity exceeded')
    if (batch.length && (batch.length === fileBatchLimit || bytes + file.size > batchByteLimit)) {
      yield batch
      bytes = 0
      batch = []
    }
    batch.push(file)
    bytes += file.size
  }
  if (batch.length) yield batch
}

type SnapshotInput = { relative: string; size: number; key: string; stat: BigIntStats }

/** Check the opened inode before allocating. Read only the agreed length,
 * including for private blobs whose on-disk contents might be corrupt. */
async function readSnapshotBytes(full: string, expectedSize?: number, sourceKey?: string) {
  const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat({ bigint: true })
    const size = Number(stat.size)
    const changed = sourceKey ? 'Workspace changed during snapshot' : 'Corrupt coding blob'
    if (!stat.isFile() || (sourceKey && statKey(stat) !== sourceKey)) throw new Error(changed)
    if (expectedSize !== undefined && size !== expectedSize) throw new Error('Snapshot blob size mismatch')
    if (size > maxFileSize) throw new Error(changed)
    const bytes = Buffer.allocUnsafe(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await handle.read(bytes, offset, size - offset, offset)
      if (!bytesRead) throw new Error(changed)
      offset += bytesRead
    }
    if (sourceKey) {
      if (statKey(await lstat(full, { bigint: true })) !== sourceKey) throw new Error(changed)
    } else if ((await handle.stat({ bigint: true })).size !== stat.size) throw new Error(changed)
    return bytes
  } finally { await handle.close() }
}

async function scanCodingTree(root: string, excludedPaths: string[], saveBlob?: SaveBlob, cache?: CodingHashCache): Promise<CodingManifest> {
  const files: CodingFileEntry[] = [], seen = new Set<string>()
  let totalBytes = 0
  const clock = cache ? await filesystemClock(cache.clockFile) : null, hashes: CodingHashCache['files'] = new Map()

  const inspect = async (input: SnapshotInput): Promise<{ file: CodingFileEntry; bytes?: Buffer }> => {
    const { relative, size, key, stat } = input
    const known = cache?.files.get(relative)
    if (known?.key === key) {
      hashes.set(relative, known)
      return { file: { ...known.file } }
    }
    // Check every path component on a cache miss and on all verified reads.
    const full = await codingFilePath(root, relative)
    const bytes = await readSnapshotBytes(full, size, key)
    const file = { path: relative, hash: codingDigest(bytes), mode: Number(stat.mode) & 0o111 ? 0o755 : 0o644, size }
    if (clock && stat.dev === clock.dev && stat.mtimeNs < clock.settledBefore && stat.ctimeNs < clock.settledBefore)
      hashes.set(relative, { key, file: { ...file } })
    return { file, bytes }
  }

  const scan = async (paths: string[]) => {
    const inputs = await mapFileBatch(paths, async relative => {
      const stat = await lstat(path.join(root, relative), { bigint: true })
      if (!stat.isFile()) throw new Error('Unsupported coding file type')
      return { relative, size: Number(stat.size), key: statKey(stat), stat }
    })
    totalBytes += inputs.reduce((sum, input) => sum + input.size, 0)
    if (files.length + inputs.length > 200_000 || totalBytes > 2 * 1024 ** 3)
      throw new Error('Cannot establish complete coding manifest: capacity exceeded')
    for (const batch of fileBatches(inputs)) {
      const loaded = await mapFileBatch(batch, inspect)
      if (saveBlob) await mapFileBatch(loaded, async ({ bytes, file }) => {
        if (bytes) await saveBlob(bytes, file.hash)
      })
      for (const item of loaded) files.push(item.file)
    }
    paths.length = 0
  }

  const walk = async (directory: string, prefix: string): Promise<void> => {
    if (!(await lstat(directory)).isDirectory()) throw new Error('Unsafe workspace root')
    const paths: string[] = []
    for (const entry of (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name < b.name ? -1 : 1)) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (excludedCodingInput(relative, excludedPaths)) continue
      codingRelativePath(relative)
      const folded = relative.normalize('NFC').toLowerCase()
      if (seen.has(folded)) throw new Error('Case-colliding coding paths')
      seen.add(folded)
      if (entry.isDirectory()) {
        if (paths.length) await scan(paths)
        await walk(path.join(directory, entry.name), relative)
        continue
      }
      if (!entry.isFile() || entry.isSymbolicLink()) throw new Error(`Unsupported coding file: ${relative}`)
      paths.push(relative)
      if (paths.length === fileBatchLimit) await scan(paths)
    }
    if (paths.length) await scan(paths)
  }
  await walk(root, '')
  // Entries for files that disappeared are dropped; a failed scan keeps the previous, still key-checked map.
  if (cache) cache.files = hashes
  files.sort((a, b) => a.path < b.path ? -1 : 1)
  const manifest = { schemaVersion: 1 as const, files, excludedPaths: [...excludedPaths].sort() }
  return { ...manifest, digest: codingDigest(JSON.stringify(manifest)) }
}

export function codingManifestChanges(base:CodingManifest,target:CodingManifest) {
  const before = new Map(base.files.map(file => [file.path, file])), after = new Map(target.files.map(file => [file.path, file]))
  const operations: CodingFileOperation[] = []
  for (const relative of [...new Set([...before.keys(), ...after.keys()])].sort()) {
    const from = before.get(relative) ?? null, to = after.get(relative) ?? null
    if (from?.hash === to?.hash && from?.mode === to?.mode) continue
    operations.push({ kind: !from ? 'create' : !to ? 'delete' : from.hash === to.hash ? 'mode_change' : 'update', path: relative, before: from, after: to })
  }
  operations.sort((a, b) => Number(a.after !== null) - Number(b.after !== null) || (a.after === null ? b.path.length - a.path.length : a.path.length - b.path.length) || a.path.localeCompare(b.path))
  return operations
}

/** B and blobs are immutable; C/V each have independent Git metadata. D is host-only. */
export class CodingCandidateWorkspace {
  readonly candidatePath: string
  // Lives as long as this instance (one per session core); a restart starts cold.
  private readonly hashes: CodingHashCache
  private constructor(readonly root: string, readonly identity: WorkspaceIdentity) {
    this.candidatePath = path.join(root, 'candidate')
    this.hashes = { clockFile: path.join(root, 'manifest-clock'), files: new Map() }
  }

  static async create(input: { root: string; delivery: string; baseCommitSha: string; excludedPaths: string[] }): Promise<CodingCandidateWorkspace> {
    if (!/^[a-f0-9]{40,64}$/u.test(input.baseCommitSha)) throw new Error('Invalid base commit')
    input.excludedPaths.forEach(codingRelativePath)
    const staging = `${input.root}.creating-${randomUUID()}`
    await mkdir(staging, { recursive: false, mode: 0o700 })
    try {
    const blobs = path.join(staging, 'blobs')
    await mkdir(blobs, { mode: 0o700 })
    // The entire staging tree is private until the final rename. Flush each
    // unique blob, then persist their directory once before publishing anything.
    const written = new Set<string>()
    const base = await snapshotCodingTree(input.delivery, input.excludedPaths, async (bytes, digest) => {
      if (written.has(digest)) return
      written.add(digest)
      await writeSyncedFile(path.join(blobs, digest), bytes, 0o600)
    })
    await syncDirectory(blobs)
    const workspace = new CodingCandidateWorkspace(staging, { schemaVersion: 1, delivery: input.delivery, baseCommitSha: input.baseCommitSha, base })
    await workspace.materialize(base, workspace.candidatePath)
    await atomicCodingFile(path.join(staging, 'identity.json'), Buffer.from(JSON.stringify(workspace.identity)))
    try { await rename(staging, input.root) }
    catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
      const existing = await CodingCandidateWorkspace.open(input.root)
      if (existing.identity.baseCommitSha !== input.baseCommitSha || existing.identity.delivery !== input.delivery || existing.identity.base.digest !== base.digest || (await existing.inspect()).digest !== base.digest) throw new Error('Existing candidate requires reconciliation')
      return existing
    }
    return CodingCandidateWorkspace.open(input.root)
    } finally { await rm(staging, { recursive: true, force: true }) }
  }

  static async open(root: string): Promise<CodingCandidateWorkspace> {
    const identity = JSON.parse(await readFile(path.join(root, 'identity.json'), 'utf8')) as WorkspaceIdentity
    if (identity.schemaVersion !== 1 || !path.isAbsolute(identity.delivery)) throw new Error('Invalid candidate identity')
    const { digest, ...body } = identity.base
    if (codingDigest(JSON.stringify(body)) !== digest) throw new Error('Corrupt base manifest')
    return new CodingCandidateWorkspace(root, identity)
  }

  async blob(hash: string, expectedSize?: number): Promise<Buffer> {
    if (!/^[a-f0-9]{64}$/u.test(hash)) throw new Error('Invalid blob reference')
    const bytes = await readSnapshotBytes(path.join(this.root, 'blobs', hash), expectedSize)
    if (codingDigest(bytes) !== hash) throw new Error('Corrupt coding blob')
    return bytes
  }
  private async storeBlob(bytes: Buffer, hash: string): Promise<void> {
    const target = path.join(this.root, 'blobs', hash)
    try { await this.blob(hash, bytes.length) }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; await atomicCodingFile(target, bytes) }
  }
  async inspect(): Promise<CodingManifest> { return snapshotCodingTree(this.candidatePath, this.identity.base.excludedPaths) }
  /** Same manifest as inspect(), re-hashing only files whose lstat identity changed. For read-only tool results. */
  async inspectCached(): Promise<CodingManifest> { return scanCodingTree(this.candidatePath, this.identity.base.excludedPaths, undefined, this.hashes) }
  async capture(): Promise<CodingManifest> { return snapshotCodingTree(this.candidatePath, this.identity.base.excludedPaths, (bytes, hash) => this.storeBlob(bytes, hash)) }
  /** Bounded follow-up read for an optional hint on an already inspected tree. */
  async readManifestEntry(file: CodingFileEntry) {
    const full = await codingFilePath(this.candidatePath, file.path)
    const bytes = await readSnapshotBytes(full, file.size)
    if (codingDigest(bytes) !== file.hash) throw new Error('Workspace changed since inspection')
    return bytes
  }
  async read(relative: string): Promise<{ hash: string; bytes: Buffer; mode: number }> {
    const full = await codingFilePath(this.candidatePath, relative)
    const bytes = await readFile(full), stat = await lstat(full)
    return { bytes, hash: codingDigest(bytes), mode: stat.mode & 0o111 ? 0o755 : 0o644 }
  }
  async write(relative: string, content: string | Buffer, expectedHash: string | null, mode = 0o644): Promise<void> {
    const full = await codingFilePath(this.candidatePath, relative, true)
    let current: string | null = null
    try { current = codingDigest(await readFile(full)) } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    if (current !== expectedHash) throw new Error('File changed since observation')
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content)
    if (![0o644, 0o755].includes(mode) || bytes.length > 32 * 1024 * 1024) throw new Error('Invalid coding file')
    await atomicCodingFile(full, bytes, mode); await chmod(full, mode)
  }
  async remove(relative: string, expectedHash: string): Promise<void> {
    if ((await this.read(relative)).hash !== expectedHash) throw new Error('File changed since observation')
    await removeCodingFile(this.candidatePath, relative)
  }
  /** Restore verified blobs to a new directory. The caller owns cleanup and must
   * verify the complete tree before exposing it to a command or publishing it. */
  async writeSnapshotFiles(files: readonly CodingFileEntry[], directory: string, signal?: AbortSignal) {
    if (!path.isAbsolute(directory)) throw new Error('Snapshot destination must be absolute')
    signal?.throwIfAborted()
    await mkdir(directory, { mode: 0o700 })
    const created = new Set(['.'])
    for (const batch of fileBatches(files)) {
      // Create shared parents serially, then validate every path again before writing.
      for (const file of batch) {
        signal?.throwIfAborted()
        const parent = path.posix.dirname(file.path)
        if (!created.has(parent)) {
          await codingFilePath(directory, file.path, true)
          created.add(parent)
        }
      }
      await mapFileBatch(batch, async file => {
        signal?.throwIfAborted()
        const bytes = await this.blob(file.hash, file.size)
        const target = await codingFilePath(directory, file.path)
        signal?.throwIfAborted()
        await writeFile(target, bytes, { flag: 'wx', mode: file.mode })
        await chmod(target, file.mode)
      })
      signal?.throwIfAborted()
    }
  }
  async materialize(manifest: CodingManifest, destination: string): Promise<void> {
    if (!path.isAbsolute(destination)) throw new Error('Snapshot destination must be absolute')
    await mkdir(destination, { mode: 0o700 })
    // Git's initialization preflight and process cwd have separate Windows
    // path limits. Build a standalone repository in a private short directory.
    // Reserve the empty destination first. No absolute gitdir,
    // worktree, object alternate, remote or host configuration survives the move.
    const reserved = await lstat(destination, { bigint: true })
    const staging = await mkdtemp(path.join(os.tmpdir(), 'devflow-snapshot-'))
    try {
      const tree = path.join(staging, 'tree')
      await this.writeSnapshotFiles(manifest.files, tree)
      const config = path.join(staging, 'empty-gitconfig'); await writeFile(config, '', { mode: 0o600 })
      const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config,
        GIT_AUTHOR_NAME: 'DevFlow snapshot', GIT_AUTHOR_EMAIL: 'snapshot@devflow.invalid', GIT_COMMITTER_NAME: 'DevFlow snapshot', GIT_COMMITTER_EMAIL: 'snapshot@devflow.invalid', GIT_AUTHOR_DATE: '2000-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2000-01-01T00:00:00Z' }
      const git = (args: string[]) => exec('git', ['-c', 'core.longpaths=true', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args], { cwd: tree, env })
      await git(['-c', 'init.templateDir=', 'init', '--quiet'])
      await git(['config', '--local', 'core.longpaths', 'true'])
      await git(['config', '--local', 'maintenance.auto', 'false'])
      await git(['config', '--local', 'gc.auto', '0'])
      await git(['-c', 'core.autocrlf=false', 'add', '--force', '--all'])
      await git(['-c', 'core.hooksPath=', 'commit', '--quiet', '--allow-empty', '-m', `Immutable input ${manifest.digest}`])
      if ((await snapshotCodingTree(tree, manifest.excludedPaths)).digest !== manifest.digest)
        throw new Error('Staged snapshot mismatch')
      const current = await lstat(destination, { bigint: true })
      if (!current.isDirectory() || current.dev !== reserved.dev || current.ino !== reserved.ino || (await readdir(destination)).length)
        throw new Error('Snapshot destination changed')
      // On a local Mac the private staging tree and the new empty directory
      // usually share a volume. A rename publishes the entire tree at once.
      let moved = false
      if (process.platform === 'darwin') {
        try { await rename(tree, destination); moved = true }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error }
      }
      if (!moved) {
        for (const name of await readdir(tree))
          await cp(path.join(tree, name), path.join(destination, name), { recursive: true, force: false, errorOnExist: true })
      }
      if ((await snapshotCodingTree(destination, manifest.excludedPaths)).digest !== manifest.digest) throw new Error('Materialized snapshot mismatch')
    } finally { await rm(staging, { recursive: true, force: true }) }
  }

  async materializeAtomic(manifest: CodingManifest, destination: string): Promise<void> {
    try {
      if ((await snapshotCodingTree(destination, manifest.excludedPaths)).digest !== manifest.digest) throw new Error('Existing delegated base differs from its durable intent')
      return
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
    const staging = `${destination}.creating-${randomUUID()}`
    try {
      await this.materialize(manifest, staging)
      try { await rename(staging, destination) }
      catch (error) { if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error }
      if ((await snapshotCodingTree(destination, manifest.excludedPaths)).digest !== manifest.digest) throw new Error('Existing delegated base differs from its durable intent')
    } finally { await rm(staging, { recursive: true, force: true }) }
  }
  async freeze(input: Pick<CodingRevision, 'sessionId' | 'codingRunId' | 'objectiveVersion' | 'policyVersion' | 'testPlanDigest' | 'summary'> & { now: string; id?: string },
    beforePublish?: (changes: CodingFileOperation[], target: CodingManifest) => Promise<void | CodingRegressionProof>): Promise<CodingRevision> {
    if (input.id && !/^[a-zA-Z0-9_-]{1,160}$/u.test(input.id)) throw new Error('Invalid revision identity')
    const target = await snapshotCodingTree(this.candidatePath, this.identity.base.excludedPaths, (bytes, hash) => this.storeBlob(bytes, hash))
    const operations = codingManifestChanges(this.identity.base, target)
    const regression = await beforePublish?.(operations, target)
    const deletes = operations.filter(operation => operation.kind === 'delete'), creates = operations.filter(operation => operation.kind === 'create')
    const renames = deletes.flatMap(source => {
      const targets = creates.filter(target => target.after!.hash === source.before!.hash)
      return targets.length === 1 && deletes.filter(other => other.before!.hash === source.before!.hash).length === 1 ? [{ sourcePath: source.path, path: targets[0]!.path, hash: source.before!.hash }] : []
    })
    const { now, ...binding } = input
    const body = { schemaVersion: 1 as const, ...binding, id: input.id ?? `changeset-${randomUUID()}`, baseCommitSha: this.identity.baseCommitSha, base: this.identity.base, target, operations, renames, ...(regression ? { regression } : {}), createdAt: now }
    const revision = { ...body, digest: codingDigest(JSON.stringify(body)) }
    await mkdir(path.join(this.root, 'revisions'), { recursive: true, mode: 0o700 })
    const destination = path.join(this.root, 'revisions', `${revision.id}.json`)
    const temporary = `${destination}.${randomUUID()}.tmp`
    await atomicCodingFile(temporary, Buffer.from(JSON.stringify(revision)))
    try {
      // Publish a fully fsynced object without ever replacing an existing ID.
      await link(temporary, destination)
      await syncDirectory(path.dirname(destination))
      return revision
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      const existing = await this.revision(revision.id)
      if (!existing || existing.digest !== codingDigest(JSON.stringify({ ...body, createdAt: existing.createdAt }))) throw new Error('Revision identity is already frozen with different content')
      return existing
    } finally { await rm(temporary, { force: true }) }
  }
  async revision(id: string): Promise<CodingRevision | null> {
    if (!/^[a-zA-Z0-9_-]{1,160}$/u.test(id)) throw new Error('Invalid revision identity')
    let revision: CodingRevision
    try { revision = JSON.parse(await readFile(path.join(this.root, 'revisions', `${id}.json`), 'utf8')) as CodingRevision }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error }
    const { digest, ...body } = revision
    if (revision.schemaVersion !== 1 || revision.id !== id || revision.base.digest !== this.identity.base.digest || codingDigest(JSON.stringify(body)) !== digest) throw new Error('Corrupt frozen revision')
    return revision
  }
}
