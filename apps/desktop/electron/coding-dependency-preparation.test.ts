// @vitest-environment node
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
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
