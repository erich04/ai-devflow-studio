// @vitest-environment node
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { CodingCandidateWorkspace, codingDigest, snapshotCodingTree } from './coding-candidate-workspace'

const probes = vi.hoisted(() => ({
  beforeRead: vi.fn<(file: string) => Promise<void>>(),
  afterWrite: vi.fn<(file: string) => void>(),
  beforeCreate: vi.fn<(file: string) => Promise<void>>(),
}))

vi.mock('node:fs/promises', async (load) => {
  const fs = await load<typeof import('node:fs/promises')>()
  return {
    ...fs,
    async open(...args: Parameters<typeof fs.open>) {
      const [file, flags] = args
      if (flags === 'wx') await probes.beforeCreate(String(file))
      else if (typeof flags === 'number' || flags === 'r') await probes.beforeRead(String(file))
      return fs.open(...args)
    },
    async writeFile(...args: Parameters<typeof fs.writeFile>) {
      await fs.writeFile(...args)
      probes.afterWrite(String(args[0]))
    },
    async readFile(...args: Parameters<typeof fs.readFile>) {
      await probes.beforeRead(String(args[0]))
      return fs.readFile(...args)
    },
  }
})

let root: string
let source: string
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'devflow-snapshot-'))
  source = join(root, 'source')
  await mkdir(source)
})
afterEach(async () => {
  probes.beforeCreate.mockReset()
  probes.afterWrite.mockReset()
  probes.beforeRead.mockReset()
  await rm(root, { recursive: true, force: true })
})

const createWorkspace = () =>
  CodingCandidateWorkspace.create({
    root: join(root, 'workspace'),
    delivery: source,
    excludedPaths: [],
    baseCommitSha: 'a'.repeat(40),
  })

it('overlaps small reads within a byte limit and always hashes the complete input in path order', async () => {
  let release!: () => void
  const overlapping = new Promise<void>((resolve) => {
    release = resolve
  })
  const sizes = new Map<string, number>()
  for (let i = 0; i < 12; i++) {
    const size = i < 2 ? 5 * 1024 ** 2 : 14
    sizes.set(join(source, String(i)), size)
    await writeFile(join(source, String(i)), Buffer.alloc(size, i))
  }
  let active = 0,
    bytes = 0,
    peak = 0,
    maxBytes = 0
  probes.beforeRead.mockImplementation(async (file) => {
    const size = sizes.get(file)
    if (!size) return
    bytes += size
    maxBytes = Math.max(maxBytes, bytes)
    peak = Math.max(peak, ++active)
    if (active > 1) release()
    if (size === 14) await overlapping
    active--
    bytes -= size
  })
  let retained = 0
  const { files } = await snapshotCodingTree(source, [], async (buffer) => {
    retained += buffer.length
    maxBytes = Math.max(retained, maxBytes)
    await Promise.resolve()
    retained -= buffer.length
  })
  expect(retained).toBe(0)
  expect(peak).toBeGreaterThan(1)
  expect(peak).toBeLessThanOrEqual(4)
  expect(maxBytes).toBeLessThanOrEqual(8 * 1024 ** 2)
  expect(files.map((f) => f.path)).toEqual(Array.from({ length: 12 }, (_, i) => String(i)).sort())
  for (const file of files) expect(file.hash).toBe(codingDigest(await readFile(join(source, file.path))))
})

it('drains sibling reads before rejecting a failed scan without dispatching later batches', async () => {
  for (let i = 0; i < 9; i++) await writeFile(join(source, String(i)), 'data')
  let active = 0,
    started = 0
  probes.beforeRead.mockImplementation(async (file) => {
    if (!file.startsWith(source + sep)) return
    started++
    if (file === join(source, '0')) throw new Error('unreadable input')
    active++
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    active--
  })
  const saved = vi.fn(async () => {})
  await expect(snapshotCodingTree(source, [], saved)).rejects.toThrow('unreadable input')
  expect(saved).not.toHaveBeenCalled()
  expect(started).toBeGreaterThan(1)
  expect(started).toBeLessThanOrEqual(4)
  expect(active).toBe(0)
})

it('does not follow a symlink swapped in after path validation or publish a partial workspace', async () => {
  const target = join(source, 'target')
  await writeFile(target, 'before')
  await writeFile(join(root, 'other'), 'before')
  let replaced = false
  probes.beforeRead.mockImplementation(async (file) => {
    if (file !== target || replaced) return
    replaced = true
    await rm(target)
    await symlink(join(root, 'other'), target)
  })
  await expect(createWorkspace()).rejects.toThrow()
  expect(replaced).toBe(true)
  expect((await readdir(root)).sort()).toEqual(['other', 'source'])
})

it('keeps a failed blob directory flush private', async () => {
  await writeFile(join(source, 'file'), 'input')
  probes.beforeRead.mockImplementation(async (file) => {
    if (file.endsWith(sep + 'blobs') && dirname(dirname(file)) === root) throw new Error('cannot sync directory')
  })
  await expect(createWorkspace()).rejects.toThrow('cannot sync directory')
  expect(await readdir(root)).toEqual(['source'])
})

it('rejects a size change between batching and opening the file', async () => {
  const target = join(source, 'growing')
  await writeFile(target, 'old')
  probes.beforeRead.mockImplementation(async (file) => {
    if (file === target) await writeFile(target, 'longer')
  })
  await expect(snapshotCodingTree(source, [])).rejects.toThrow('Workspace changed during snapshot')
})

it('writes each distinct initial blob once even when equal content is found in different directories', async () => {
  await mkdir(join(source, 'sub'))
  for (const file of ['a', 'b', 'sub/c']) await writeFile(join(source, file), 'same')
  const workspace = await createWorkspace()
  const digest = codingDigest('same')
  const writes = probes.beforeCreate.mock.calls.filter(([file]) => file.includes(join('blobs', digest)))
  expect(writes).toHaveLength(1)
  expect(await workspace.blob(digest)).toEqual(Buffer.from('same'))
  expect((await workspace.inspect()).files.map((f) => f.path)).toEqual(['a', 'b', 'sub/c'])
})

it('restores independent files in bounded groups and drains a rejected group before cleanup', async () => {
  await mkdir(join(source, 'nested'))
  for (let i = 0; i < 10; i++) await writeFile(join(source, 'nested', String(i)), String(i))
  const workspace = await createWorkspace()
  const original = workspace.blob.bind(workspace)
  let active = 0,
    peak = 0,
    started = 0
  vi.spyOn(workspace, 'blob').mockImplementation(async (hash) => {
    started++
    peak = Math.max(++active, peak)
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 15))
      if (hash === codingDigest('0')) throw new Error('corrupt input')
      return await original(hash)
    } finally {
      active--
    }
  })
  const output = join(root, 'verification')
  await expect(workspace.materialize(workspace.identity.base, output)).rejects.toThrow('corrupt input')
  expect(peak).toBeGreaterThan(1)
  expect(started).toBeLessThanOrEqual(4)
  expect(active).toBe(0)
  expect(await readdir(output)).toEqual([])
})

it('halts restoration on cancellation and refuses to overwrite a partial directory', async () => {
  for (let i = 0; i < 9; i++) await writeFile(join(source, String(i)), 'same')
  const workspace = await createWorkspace()
  const controller = new AbortController()
  const original = workspace.blob.bind(workspace)
  const load = vi.spyOn(workspace, 'blob').mockImplementation(async (hash) => {
    controller.abort(new Error('cancelled restoration'))
    return original(hash)
  })
  const destination = join(root, 'tests')
  const { files } = workspace.identity.base
  await expect(workspace.writeSnapshotFiles(files, destination, controller.signal)).rejects.toThrow(
    'cancelled restoration',
  )
  expect(load.mock.calls.length).toBeLessThanOrEqual(4)
  expect(await readdir(destination)).toEqual([])
  await expect(workspace.writeSnapshotFiles(files, destination)).rejects.toMatchObject({ code: 'EEXIST' })
})

it('rejects an expanded blob against its declared size before reading all of it', async () => {
  await writeFile(join(source, 'file'), 'value')
  const workspace = await createWorkspace()
  const blob = join(workspace.root, 'blobs', codingDigest('value'))
  await writeFile(blob, Buffer.alloc(9 * 1024 ** 2))
  const unbounded = vi.spyOn(await import('node:fs/promises'), 'readFile')
  const destination = join(root, 'restore')
  try {
    await expect(workspace.writeSnapshotFiles(workspace.identity.base.files, destination)).rejects.toThrow(
      'Snapshot blob size mismatch',
    )
    expect(unbounded.mock.calls.some(([file]) => file === blob)).toBe(false)
    expect(await readdir(destination)).toEqual([])
  } finally {
    unbounded.mockRestore()
  }
})

it('isolates one large blob and checks its content digest even at the expected size', async () => {
  const large = Buffer.alloc(9 * 1024 ** 2)
  const hash = codingDigest(large)
  await writeFile(join(source, 'a'), 'small')
  await writeFile(join(source, 'b'), large)
  await writeFile(join(source, 'c'), 'small')
  const workspace = await createWorkspace()
  const { files } = workspace.identity.base
  const original = workspace.blob.bind(workspace)
  const active = new Set<string>()
  vi.spyOn(workspace, 'blob').mockImplementation(async (digest, ...args) => {
    if (digest === hash) expect(active.size).toBe(0)
    else expect(active.has(hash)).toBe(false)
    active.add(digest)
    try {
      return await original(digest, ...args)
    } finally {
      active.delete(digest)
    }
  })
  await workspace.writeSnapshotFiles(files, join(root, 'good'))
  large[0] = 1
  await writeFile(join(workspace.root, 'blobs', hash), large)
  await expect(workspace.writeSnapshotFiles(files, join(root, 'bad'))).rejects.toThrow('Corrupt coding blob')
})

it('observes cancellation during the last write before continuing to the observer', async () => {
  await writeFile(join(source, 'file'), 'input')
  const workspace = await createWorkspace()
  const controller = new AbortController()
  const destination = join(root, 'tests')
  probes.afterWrite.mockImplementation((file) => {
    if (file === join(destination, 'file')) controller.abort(new Error('late cancellation'))
  })
  await expect(
    workspace.writeSnapshotFiles(workspace.identity.base.files, destination, controller.signal),
  ).rejects.toThrow('late cancellation')
  expect(await readFile(join(destination, 'file'), 'utf8')).toBe('input')
})
