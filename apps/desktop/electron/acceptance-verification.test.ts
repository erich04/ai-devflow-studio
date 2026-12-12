// @vitest-environment node
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { acceptancePlanPath, sha256Text, proposeNodeExamples } from '@ai-devflow/shared'
import { generatePublicNodeTests, loadBaseAcceptance, prepareAcceptance } from './acceptance-verification'
import { inspectTestEnvironment } from './test-environment'
import { runConfiguredTestCommand } from './test-runner'
import { draftNodeAcceptance } from './acceptance-drafting'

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
  expect((await inspectTestEnvironment(cwd, profile)).execution).toEqual({
    mode: 'container', available: true, imageDigest: image!.slice(-64),
  })
  const run = () => runConfiguredTestCommand({ cwd, command:'echo passed', timeoutMs: 40_000, baseCommitSha: base }, profile)
  await source("console.log('guest')")
  const broken = await run()
  expect(broken.status, broken.summary).toBe('failed')
  expect(broken.execution?.acceptance?.criteria).toEqual([
    { id: 'AC1', digest: await sha256Text('Greet guests') },
    { id: 'AC2', digest: await sha256Text('Preserve names') },
  ])
  expect(JSON.stringify(broken.execution)).not.toMatch(/Greet guests|Preserve names|Ada/)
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

const request = {
  version: 1, entry: plan.entry, files: plan.files,
  contract: 'Input is NAME, output is NAME and a newline. Empty NAME should print guest.',
  criteria: [
    { id: 'AC1', kind: 'change', requirement: 'Greet guests' },
    { id: 'AC2', kind: 'regression', requirement: 'Preserve names', examples: [{ argv: ['Ada'], after: 'Ada\n' }] },
  ],
}
const suggestion = { criteria: [{ id: 'AC1', examples: [{ argv: [''], after: 'guest\n' }] }] }

it('exposes just the contract and incomplete requirements, retaining all locally authored control cases', async () => {
  const input = structuredClone(request)
  const cases = await proposeNodeExamples(input, async prompt => {
    expect(JSON.stringify(prompt)).not.toMatch(/Ada|hello\.cjs|files|console\.log/)
    expect(prompt).toEqual({ contract: input.contract, criteria: [input.criteria[0]] })
    input.criteria[1]!.examples![0]!.after = 'mutated'
    return suggestion
  })
  expect(cases.criteria[1]!.examples).toEqual([{ argv: ['Ada'], after: 'Ada\n' }])
  await expect(proposeNodeExamples(request)).rejects.toThrow(/example/i)
})

it('rejects missing criteria, invented baselines, extra instructions, duplicate inputs and unsafe drafts', async () => {
  const answer = suggestion.criteria[0]!
  for (const bad of [
    {}, { criteria: [] }, { criteria: [answer, answer] }, { criteria: [{ ...answer, id:'AC2' }] },
    { criteria: [answer], entry: 'foreign.cjs' }, { criteria: [{ ...answer, kind: 'regression' }] },
    { criteria: [{ id:'AC1', examples: [{ argv:[''], after:'guest\n', before:'invented' }] }] },
    { criteria: [{ id:'AC1', examples: [{ argv:['Ada'], after:'guest\n' }] }] },
    { criteria: [{ id:'AC1', examples: [{ argv:[''], after:'x'.repeat(8193) }] }] },
  ]) await expect(proposeNodeExamples(request, async () => bad)).rejects.toThrow()
  let calls = 0
  for (const bad of [
    { ...request, contract:'MY_API_KEY=' + 'D'.repeat(40) },
    { ...request, files:['../hello.cjs'] }, { ...request, criteria: [] },
    { ...request, criteria: [request.criteria[0], request.criteria[0]] },
  ]) await expect(proposeNodeExamples(bad, async () => { calls++; return suggestion })).rejects.toThrow()
  expect(calls).toBe(0)
})

it.runIf(image)('records the committed baseline in offline containers and refuses incorrect regression labels', async () => {
  const options = { cwd, baseCommitSha: base, image: image!, signal: AbortSignal.timeout(35000) }
  await source(fixed)
  const receipt = await draftNodeAcceptance(request, options, async () => suggestion)
  expect(receipt.draft).toEqual(plan)
  expect(receipt.baseCommitSha).toBe(base)
  expect(receipt.baselineDigest).toMatch(/^[0-9a-f]{64}$/)
  expect(await readFile(path.join(cwd, acceptancePlanPath), 'utf8')).toBe(JSON.stringify(plan))
  const manual = structuredClone(request)
  manual.criteria[0]!.examples = suggestion.criteria[0]!.examples
  manual.criteria[1]!.examples![0]!.after = 'wrong'
  await expect(draftNodeAcceptance(manual, options)).rejects.toThrow('AC2.1')
}, 40000)

it('previews the current commit and counts without executing the project or returning files, examples or profile data', async () => {
  const profile = path.join(cwd, 'not-configured')
  await source("require('node:fs').writeFileSync('unexpected', 'executed')")
  const summary = await inspectTestEnvironment(cwd, profile)
  expect(summary).toEqual({ execution: { mode: 'trusted_local' }, plan: {
    status: 'committed', baseCommitSha: base, planDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    changes: 1, regressions: 1, criteria: 2,
  } })
  await expect(readFile(path.join(cwd, 'unexpected'))).rejects.toMatchObject({ code:'ENOENT' })
  await save({ ...plan, criteria: [plan.criteria[0]] })
  expect((await inspectTestEnvironment(cwd, profile)).plan.status).toBe('changed')
  await writeFile(profile, JSON.stringify({ version: 1, testExecution:'container',
    container:{ kind:'container', image:'sensitive-repo:tag', network:'bridge' } }))
  expect((await inspectTestEnvironment(cwd, profile)).execution).toEqual({ mode: 'invalid' })
})

it('distinguishes a plan waiting for review, no plan, and an unusable committed plan', async () => {
  const inspect = () => inspectTestEnvironment(cwd, path.join(cwd, 'none'))
  await call('git', ['rm', '--cached', '-q', acceptancePlanPath])
  const commit = () => call('git', ['-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'change plan'])
  await commit()
  expect((await inspect()).plan.status).toBe('uncommitted')
  await rm(path.join(cwd, acceptancePlanPath))
  expect((await inspect()).plan.status).toBe('absent')
  await save({})
  await call('git', ['add', '-f', acceptancePlanPath])
  await commit()
  expect((await inspect()).plan.status).toBe('invalid')
})
