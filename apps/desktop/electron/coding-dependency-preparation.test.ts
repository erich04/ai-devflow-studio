// @vitest-environment node
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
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
