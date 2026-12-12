// @vitest-environment node
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { loadNativeCodingProfile } from './native-coding-profile'
import { runConfiguredTestCommand } from './test-runner'

let root: string, config: string
const git = promisify(execFile)
beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), 'devflow-test-profile-'))
  config = path.join(root, '.host-fixture.json')
  await git('git', ['init','-q',root])
  await writeFile(path.join(root, 'check.cjs'), "console.log('ok')")
  await git('git', ['-C',root,'add','check.cjs'])
})
afterEach(async () => { await rm(root, { recursive: true, force: true }) })
const run = (command: string) => runConfiguredTestCommand({ cwd: root, command, timeoutMs: 15000 }, config)
const image = 'node@sha256:' + 'a'.repeat(64)
it('requires an explicit offline, digest-pinned test profile and rejects unknown modes', async () => {
  await writeFile(config, JSON.stringify({ version: 1, testExecution: 'os_sandbox' }))
  await expect(loadNativeCodingProfile(config)).resolves.toMatchObject({ testExecution: 'os_sandbox' })
  for (const extra of [{ testExecution: 'docker' }, { testExecution: 'container' },
    { testExecution: 'container', container: { kind: 'container', network: 'bridge', image } }]) {
    await writeFile(config, JSON.stringify({ version: 1, ...extra }))
    await expect(loadNativeCodingProfile(config)).rejects.toThrow()
    await expect(run('echo unexpected > local')).rejects.toThrow()
  }
  await expect(readFile(path.join(root,'local'))).rejects.toMatchObject({ code: 'ENOENT' })
})
it('keeps unconfigured projects compatible and fails closed on a missing image', async () => {
  expect(await run('node check.cjs')).toMatchObject({status:'passed'})
  await writeFile(config, JSON.stringify({version:1,testExecution:'container',container:{kind:'container',network:'none',image}}))
  const result = await run('echo unexpected > local')
  expect(result).toMatchObject({status:'failed',exitCode:null,summary:expect.stringMatching(/container/)})
  await expect(readFile(path.join(root,'local'))).rejects.toMatchObject({ code: 'ENOENT' })
})
it.skipIf(process.platform === 'win32')('declines symbolic links in isolated snapshots', async () => {
  await symlink('check.cjs', path.join(root, 'link.cjs'))
  await writeFile(config, JSON.stringify({ version: 1, testExecution: 'os_sandbox' }))
  expect(await run('echo unexpected > local')).toMatchObject({status:'failed',exitCode:null,summary:expect.stringMatching(/snapshot/)})
  await expect(readFile(path.join(root,'local'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it.skipIf(process.platform !== 'darwin')('runs the saved command in an offline Seatbelt copy and preserves the source', async () => {
  await writeFile(config, JSON.stringify({ version: 1, testExecution: 'os_sandbox' }))
  const outcome = await run("test ! -e .git && node check.cjs && echo changed > check.cjs")
  expect(outcome).toMatchObject({status:'passed',stdout:expect.stringContaining('ok'),execution:{
    mode:'os_sandbox', network:'none', snapshotDigest:expect.stringMatching(/^[a-f0-9]{64}$/u),
    sandbox:{backend:'seatbelt'},
  }})
  expect(await readFile(path.join(root,'check.cjs'),'utf8')).toBe("console.log('ok')")
}, 20000)

it.runIf(process.platform === 'darwin')('rejects a passing isolated test when the source changed mid-run', async () => {
  await writeFile(config, JSON.stringify({ version: 1, testExecution: 'os_sandbox' }))
  const result = run('node check.cjs && sleep 1')
  await new Promise(resolve => setTimeout(resolve, 450))
  await writeFile(path.join(root, 'check.cjs'), "throw new Error('untested revision')")
  expect(await result).toMatchObject({ status: 'failed', exitCode: null, summary: expect.stringMatching(/source changed/iu) })
}, 20000)

it.each(process.platform === 'darwin' ? ['trusted_local','os_sandbox'] : ['trusted_local'])('never exposes the suffix of a clipped assignment in %s output', async mode => {
  await writeFile(config, JSON.stringify({ version: 1, testExecution:mode }))
  await writeFile(path.join(root,'check.cjs'), [
    "console.log('DEMO_API_KEY=' + 'privateSuffix'.repeat(1800))",
    "console.log('valid status 任务完成')",
  ].join('\n'))
  const result = await run('node check.cjs')
  expect(result.status).toBe('passed')
  expect(result.stdout).toContain('valid status 任务完成')
  expect(result.stdout.includes('privateSuffix')).toBe(false)
  expect(result.redacted).toBe(true)
}, 20000)

it.each(process.platform === 'darwin' ? ['trusted_local','os_sandbox'] : ['trusted_local'])('hides an unfinished long key and control sequences before retaining %s output', async mode => {
  await writeFile(config, JSON.stringify({ version: 1, testExecution: mode }))
  await writeFile(path.join(root, 'check.cjs'), [
    "console.log('API_\\x1b[31mKEY=hidden_control\\x1b[0m')",
    "console.log('-----BEGIN PRIVATE KEY-----')",
    "process.stdout.write('not_a_real_key\\n'.repeat(1600))",
  ].join('\n'))
  const result = await run('node check.cjs')
  expect(result.status).toBe('passed')
  expect(result.stdout.includes('not_a_real_key')).toBe(false)
  expect(result.stdout.includes('hidden_control')).toBe(false)
  expect(result.stdout).toContain('REDACTED')
  expect(result.redacted).toBe(true)
}, 20000)
