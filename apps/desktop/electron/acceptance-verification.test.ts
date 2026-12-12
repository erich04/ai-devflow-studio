// @vitest-environment node
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { acceptancePlanPath } from '@ai-devflow/shared'
import { generatePublicNodeTests, loadBaseAcceptance, prepareAcceptance } from './acceptance-verification'
import { runConfiguredTestCommand } from './test-runner'

const exec = promisify(execFile)
const plan = { version: 1, entry: 'hello.cjs', files: ['hello.cjs'], criteria: [
  { id: 'AC1', requirement: 'Greet guests', examples: [{ argv: [''], before: '\n', after: 'guest\n' }] },
  { id: 'AC2', requirement: 'Preserve names', examples: [{ argv: ['Ada'], before: 'Ada\n', after: 'Ada\n' }] },
] }
const original = "console.log(process.argv[2])"
const fixed = "console.log(process.argv[2] || 'guest')"
let cwd: string, base: string
const call = (bin: string, args: string[]) => exec(bin, args, { cwd, timeout: 10000 })
const source = (text: string) => writeFile(path.join(cwd, 'hello.cjs'), text)
const save = (data: unknown) => writeFile(path.join(cwd, acceptancePlanPath), JSON.stringify(data))
beforeEach(async () => {
  cwd = await mkdtemp(path.join(os.tmpdir(), 'df-cases-'))
  await mkdir(path.join(cwd, '.devflow'))
  await call('git', ['init', '-q'])
  await save(plan)
  await source(original)
  await call('git', ['add', '-f', '.'])
  await call('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base'])
  base = (await call('git', ['rev-parse', 'HEAD'])).stdout.trim()
})
afterEach(async () => { await rm(cwd, { recursive: true, force: true }) })

it('generates portable node:test files, runs literal arguments and never overwrites an existing suite', async () => {
  const arg = '";$(touch UNEXPECTED) \n`'
  const input = { ...plan, criteria: [...plan.criteria, { id: 'AC3', requirement: 'Pass literal strings',
    examples: [{ argv: [arg], before: arg + '\n', after: arg + '\n' }] }] }
  const suite = path.join(cwd, 'acceptance.test.cjs')
  const proof = await generatePublicNodeTests(input, suite)
  expect(proof).toMatchObject({ count: 3, planDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) })
  await expect(generatePublicNodeTests(plan, suite)).rejects.toThrow()
  await expect(call(process.execPath, ['--test', suite])).rejects.toThrow()
  await source("console.log('guest')")
  await expect(call(process.execPath, ['--test', suite])).rejects.toThrow()
  await source(fixed)
  expect((await call(process.execPath, ['--test', suite])).stdout).toContain('AC3.1')
  await expect(readFile(path.join(cwd, 'UNEXPECTED'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('anchors expectations at the assigned commit and rejects worktree edits or malformed refs', async () => {
  await expect(loadBaseAcceptance(cwd, '--help')).rejects.toThrow()
  const loaded = (await loadBaseAcceptance(cwd, base))!
  await source(fixed)
  await save({ ...plan, criteria: [plan.criteria[0]] })
  await expect(prepareAcceptance(loaded, cwd)).rejects.toThrow(/plan/i)
  await rm(path.join(cwd, acceptancePlanPath))
  await expect(prepareAcceptance(loaded, cwd)).rejects.toThrow()
})

it('does not certify a missing verifier or fall back to executing a project on the host', async () => {
  const result = await runConfiguredTestCommand({ command: 'echo untrusted > host', cwd, baseCommitSha: base, timeoutMs: 5000 }, path.join(cwd, 'absent'))
  expect(result).toMatchObject({ status: 'failed', exitCode: null, summary: expect.stringMatching(/container/i) })
  await expect(readFile(path.join(cwd, 'host'))).rejects.toMatchObject({ code: 'ENOENT' })
})

const image = process.env.DEVFLOW_ACCEPTANCE_IMAGE
it.runIf(image)('requires the saved test plus verified baseline, change and regression cases in fresh containers', async () => {
  const profile = path.join(cwd, 'profile.json')
  await writeFile(profile, JSON.stringify({ version: 1, testExecution:'container', container:{ kind:'container', network:'none', image } }))
  const run = () => runConfiguredTestCommand({ cwd, command:'echo passed', timeoutMs: 40_000, baseCommitSha: base }, profile)
  await source("console.log('guest')")
  const broken = await run()
  expect(broken.status, broken.summary).toBe('failed')
  expect(broken.execution?.acceptance?.cases).toMatchObject([{baseline:'matched', candidate:'passed'}, {baseline:'matched', candidate:'failed'}])
  await source(fixed)
  const result = await run()
  expect(result.status, result.summary).toBe('passed')
  expect(result.execution?.acceptance).toMatchObject({ status:'passed', baseCommitSha: base,
    cases: [{id:'AC1.1', kind:'change', candidate:'passed'}, {id:'AC2.1', kind:'regression', candidate:'passed'}] })
  expect(JSON.stringify(result.execution)).not.toContain('guest')
  await save({ ...plan, criteria: [plan.criteria[0]] })
  expect((await run()).status).toBe('failed')
}, 120_000)

it.runIf(image)('does not accept a fresh implementation when the old behavior cannot be reproduced', async () => {
  const changed = { ...plan, criteria: [{ ...plan.criteria[0], examples:[{ argv:[''], before:'invented\n', after:'guest\n' }] }] }
  await save(changed)
  await call('git', ['add', '-f', acceptancePlanPath])
  await call('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'incorrect expectation'])
  base = (await call('git', ['rev-parse', 'HEAD'])).stdout.trim()
  const profile = path.join(cwd, 'profile.json')
  await writeFile(profile, JSON.stringify({ version: 1, testExecution:'container', container:{ kind:'container', network:'none', image } }))
  await source(fixed)
  const result = await runConfiguredTestCommand({ cwd, command:'echo passed', timeoutMs: 30000, baseCommitSha: base }, profile)
  expect(result.status).toBe('failed')
  expect(result.execution?.acceptance).toMatchObject({ status:'baseline_mismatch',
    cases: [{ id:'AC1.1', baseline:'mismatch', candidate:'not_run' }] })
  expect(result.stderr).toContain('AC1.1')
  expect(JSON.stringify(result)).not.toContain('invented')
}, 40000)
