// @vitest-environment node
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { expect, it } from 'vitest'
import { runConfiguredTestCommand } from '../apps/desktop/electron/test-runner'
import { CodingCommandRunner } from '../apps/desktop/electron/coding-command-runner'
import { codingDigest } from '../apps/desktop/electron/coding-candidate-workspace'

const image = process.env['DEVFLOW_NATIVE_CONTAINER_TEST_IMAGE']
it.skipIf(!image)('runs and cancels an actual pinned container without mounting host data or falling back locally', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'devflow-container-'))
  const { mkdir } = await import('node:fs/promises')
  const candidate = path.join(root, 'candidate'); await mkdir(candidate)
  const outside = path.join(root, 'host-only'); await writeFile(outside, 'private fixture')
  const runner = new CodingCommandRunner(path.join(root, 'receipts'))
  try {
    await runner.start('container', { executable: '/bin/sh', args: ['-c', `test ! -e '${outside}' && test ! -e /var/run/docker.sock && printf verified > result.txt`], timeoutMs: 30000, profile: { kind: 'container', image: image!, network: 'none' } }, candidate)
    expect((await runner.wait('container')).status).toBe('passed')
    expect(await readFile(path.join(candidate, 'result.txt'), 'utf8')).toBe('verified')
    expect(await readFile(outside, 'utf8')).toBe('private fixture')
    await runner.start('container-cancel', { executable: '/bin/sh', args: ['-c', 'sleep 30'], timeoutMs: 60000, profile: { kind: 'container', image: image!, network: 'none' } }, candidate)
    await new Promise(resolve => setTimeout(resolve, 1000))
    const name = `devflow-${codingDigest('container-cancel').slice(0, 24)}`
    const config = JSON.parse((await promisify(execFile)('docker', ['inspect', name])).stdout)[0]
    expect(config.HostConfig).toMatchObject({ Init: true, PidsLimit: 256, Memory: 2 * 1024 ** 3, NanoCpus: 2_000_000_000, NetworkMode: 'none', ReadonlyRootfs: true })
    expect(config.Config.User).toMatch(/^[1-9]\d*:/u)
    await runner.cancelAll()
    expect((await runner.wait('container-cancel')).status).toBe('cancelled')
    await expect(promisify(execFile)('docker', ['inspect', `devflow-${codingDigest('container-cancel').slice(0, 24)}`])).rejects.toThrow()
    await expect(runner.start('missing-image', { executable: '/bin/sh', args: ['-c', 'touch must-not-exist'], timeoutMs: 10000, profile: { kind: 'container', image: `devflow-unavailable@sha256:${'0'.repeat(64)}`, network: 'none' } }, candidate)).rejects.toThrow()
    await expect(readFile(path.join(candidate, 'must-not-exist'))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await runner.cancelAll(); await rm(root, { recursive: true, force: true }) }
}, 60000)

it.skipIf(!image)('runs saved tests in an offline disposable copy with no host or Git state', async () => {
  const folder = await mkdtemp(path.join(os.tmpdir(), 'devflow-host-test-'))
  const profile = path.join(folder, 'profile.json'), cwd = path.join(folder,'project')
  try {
    await promisify(execFile)('git',['init','-q',cwd])
    await writeFile(profile, JSON.stringify({version:1,testExecution:'container',container:{kind:'container',image,network:'none'}}))
    await writeFile(path.join(cwd,'.gitignore'), 'private.txt\n')
    await writeFile(path.join(cwd,'private.txt'), 'ignored')
    await writeFile(path.join(cwd,'.env'), 'local-only')
    await writeFile(path.join(cwd,'fixture'), 'current')
    const command = 'test ! -e .git && test ! -e private.txt && test ! -e .env && test "$(cat fixture)" = current && echo local > fixture && echo verified'
    const result = await runConfiguredTestCommand({ cwd, command, timeoutMs: 25000 }, profile)
    expect(result).toMatchObject({status:'passed',exitCode:0,stdout:expect.stringContaining('verified'), summary:expect.stringMatching(/container/)})
    expect(await readFile(path.join(cwd,'fixture'),'utf8')).toBe('current')
  } finally { await rm(folder, {recursive:true,force:true}) }
}, 60000)
