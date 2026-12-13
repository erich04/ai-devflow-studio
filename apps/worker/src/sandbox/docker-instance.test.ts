// @vitest-environment node
import { randomUUID } from 'node:crypto'
import { mkdtemp, realpath, readdir, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { it, expect } from 'vitest'
import { watchDockerInstance } from './docker-instance'
import { buildDockerRunArgs } from './docker-sandbox-provider'

it('refuses a replaced instance directory without following the replacement', async () => {
  const base = await realpath(await mkdtemp(path.join(tmpdir(), 'devflow-guard-')))
  const instanceId = randomUUID()
  try {
    const owner = await watchDockerInstance(base, instanceId)
    const dir = path.join(base, 'worker-' + instanceId),
      sibling = path.join(base, 'sibling')
    await rename(dir, sibling)
    await writeFile(path.join(sibling, 'neighbor'), 'owned by a different process')
    await symlink(sibling, dir, 'dir')
    await expect(owner.close(true)).rejects.toThrow('cleanup failed')
    expect(await readdir(sibling)).toEqual(['neighbor'])
  } finally {
    await rm(base, { force: true, recursive: true })
  }
})
it('never accepts Docker label expressions or task data as instance identifiers', () => {
  const name = 'devflow-candidate',
    work = '/workspace'
  for (const instanceId of ['', 'tenant-1', 'a=1', randomUUID() + ' --privileged'])
    expect(() => buildDockerRunArgs({ instanceId }, name, work, {})).toThrow('Invalid worker instance')
  const instanceId = randomUUID()
  for (const options of [{ readOnlyWorkspace: true }, { ephemeralWorkspace: true }]) {
    expect(buildDockerRunArgs({ ...options, instanceId }, name, work, {})).toContain(
      'io.devflow.instance=' + instanceId,
    )
  }
})
