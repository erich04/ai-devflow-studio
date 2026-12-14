// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { codingDigest, snapshotCodingTree } from './coding-candidate-workspace'
import { codingDependencyCacheOptions, codingDependencyPlan } from './coding-dependency-preparation'

it('keeps offline no-install separate from normal plans and pins the approved dependency inputs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'native-cli-policy-'))
  try {
    const isolated = { kind: 'os_sandbox', network: 'none' } as const
    const skip = codingDependencyCacheOptions(2, { noInstall: true })
    const plain = await codingDependencyPlan(directory, isolated, [], codingDependencyCacheOptions(2))
    const skipped = await codingDependencyPlan(directory, isolated, [], skip)
    expect(skipped.digest).not.toBe(plain.digest)
    expect(skipped).toMatchObject({ noInstall: true, command: '', plan: null, frozen: true })
    await expect(codingDependencyPlan(directory, { kind: 'trusted_local' }, [], skip)).rejects.toThrow(/offline/)
    await expect(
      codingDependencyPlan(directory, { ...isolated, network: 'npm_registry' }, [], skip),
    ).rejects.toThrow(/offline/)
    await writeFile(join(directory, 'package.json'), '{"private":true,"dependencies":{"demo":"*"}}')
    await expect(codingDependencyPlan(directory, isolated, [], skip)).rejects.toThrow(/locked/)
    await writeFile(join(directory, 'package-lock.json'), '{"lockfileVersion":3}')
    const current = await codingDependencyPlan(directory, isolated, [], skip)
    expect(current.inputDigest).not.toBe(skipped.inputDigest)
    const pinned = codingDependencyCacheOptions(2, current)
    await writeFile(join(directory, 'value.js'), 'export const value = 2')
    expect(await codingDependencyPlan(directory, isolated, [], pinned)).toEqual(current)
    await writeFile(join(directory, 'package-lock.json'), '{"lockfileVersion":2}')
    await expect(codingDependencyPlan(directory, isolated, [], pinned)).rejects.toThrow(/inputs changed/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('allows source files containing lock in a no-install run and pins recognized dependency inputs at any depth', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'native-cli-inputs-'))
  try {
    const isolated = { kind: 'os_sandbox', network: 'none' } as const
    const approved = await codingDependencyPlan(directory, isolated, [], { noInstall: true })
    const pinned = codingDependencyCacheOptions(2, approved)
    const recheck = () => codingDependencyPlan(directory, isolated, [], pinned)
    await mkdir(join(directory, 'clock'))
    for (const name of ['clock.py', 'test_clock.py', 'block.rb', 'clock/data.js', 'locksmith.json']) {
      await writeFile(join(directory, name), 'changed')
    }
    expect.soft(await recheck().catch(() => null)).toEqual(approved)
    // Look for both false positives and false negatives independently.
    const files = await codingDependencyPlan(directory, isolated, [], { noInstall: true })
    for (const name of [
      'requirements.txt',
      'pyproject.toml',
      'clock/Gemfile',
      'clock/Pipfile',
      'Gemfile.lock',
      'uv.lock',
      'poetry.lock',
      'yarn.lock',
      'pnpm-lock.yaml',
      'npm-shrinkwrap.json',
      'clock/.npmrc',
      'clock/pnpm-workspace.yaml',
    ]) {
      const file = join(directory, name)
      await writeFile(file, 'changed')
      const options = codingDependencyCacheOptions(2, files)
      await expect
        .soft(codingDependencyPlan(directory, isolated, [], options), name)
        .rejects.toThrow(/inputs changed/)
      await rm(file)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it.each([false, true])(
  'separates pinned and new dependency inputs across upgrades (offline only: %s)',
  async (skip) => {
    const directory = await mkdtemp(join(tmpdir(), 'native-upgrade-'))
    try {
      const isolated = { kind: 'os_sandbox', network: 'none' } as const
      const mode = skip ? { noInstall: true as const } : {}
      await writeFile(join(directory, 'clock.py'), 'value = 1')
      await writeFile(join(directory, 'requirements.txt'), 'demo==1')
      const base = await snapshotCodingTree(directory, [])
      const prior = {
        ...mode,
        inputDigest: codingDigest(JSON.stringify(base.files.filter((f) => f.path === 'clock.py'))),
      }
      const legacy = codingDependencyCacheOptions(2, prior, base)
      const previous = await codingDependencyPlan(directory, isolated, [], legacy)
      expect(previous.inputDigest).toBe(prior.inputDigest)
      expect(previous.inputVersion).toBe(1)
      const fresh = await codingDependencyPlan(directory, isolated, [], mode)
      expect(fresh.inputVersion).toBe(2)
      expect(fresh.inputDigest).not.toBe(previous.inputDigest)
      const current = codingDependencyCacheOptions(2, fresh, base)
      await writeFile(join(directory, 'clock.py'), 'value = 2')
      await writeFile(join(directory, 'test_clock.py'), 'import clock')
      expect(await codingDependencyPlan(directory, isolated, [], current)).toEqual(fresh)
      if (skip) {
        await expect(codingDependencyPlan(directory, isolated, [], legacy)).rejects.toThrow(/inputs changed/)
        // The transitional CLI also persisted unversioned plans made with
        // the declared-files rule. Only consult the frozen original for these.
        const transitional = codingDependencyCacheOptions(2, { ...mode, inputDigest: fresh.inputDigest }, base)
        expect(await codingDependencyPlan(directory, isolated, [], transitional)).toEqual(fresh)
        await writeFile(join(directory, 'requirements.txt'), 'demo==2')
        await expect(codingDependencyPlan(directory, isolated, [], transitional)).rejects.toThrow(/inputs changed/)
      } else {
        expect((await codingDependencyPlan(directory, isolated, [], legacy)).digest).not.toBe(previous.digest)
        await writeFile(join(directory, 'requirements.txt'), 'demo==2')
        expect((await codingDependencyPlan(directory, isolated, [], current)).digest).not.toBe(fresh.digest)
      }
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  },
)

it('never infers a legacy no-install rule from a candidate that added a manifest', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'native-upgrade-ambiguous-'))
  try {
    const isolated = { kind: 'os_sandbox', network: 'none' } as const
    const base = await snapshotCodingTree(directory, [])
    const previous = { noInstall: true as const, inputDigest: codingDigest('[]') }
    const policy = codingDependencyCacheOptions(2, previous, base)
    await writeFile(join(directory, 'requirements.txt'), 'demo==2')
    await expect(codingDependencyPlan(directory, isolated, [], policy)).rejects.toThrow(/inputs changed/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
