// @vitest-environment node
import { mkdtemp, readFile, rm, writeFile, symlink } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { afterEach, expect, it } from 'vitest'
import { digestExecutionJson } from '@ai-devflow/shared'
import { prepareDelivery, publishDeliveryPlan, readDeliveryArtifact } from './verified-delivery'

const roots: string[] = []
afterEach(async () => { for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true }) })
async function directory() {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'delivery-contract-'))
  roots.push(dir)
  return dir
}

const plan = {
  version: 1, orgId: 'org', projectId: 'p', entry: 'main.py', files: { 'main.py': 'original' },
  criteria: [{
    id: 'AC1', requirement: 'Display the submitted label',
    examples: [
      { argv: ['abc'], before: 'error\n', after: 'abc\n' },
      { argv: [''], before: 'default\n', after: 'default\n' },
    ],
  }],
}
const job = { orgId: 'org', projectId: 'p', id: 'job', leaseEpoch: 3, inputDigest: 'a'.repeat(64) }

it('checks a fresh baseline, rejects an unchanged revision and exports only the exact tested files', async () => {
  const root = await directory()
  const digest = await publishDeliveryPlan(root, plan)
  const attempt = await prepareDelivery(root, job, digest, async (files, entry, argv) => ({
    stdout: !argv[0] ? 'default\n' : files[entry] === 'fixed' ? 'abc\n' : 'error\n',
    stderr: '', exitCode: 0, truncated: false, timedOut: false,
  }))
  expect((await attempt.check(plan.files)).cases[0]?.passed).toBe(false)
  const verified = await attempt.check({ 'main.py': 'fixed' })
  expect(verified).toMatchObject({ status: 'passed', deliveryDigest: digest, leaseEpoch: 3, cases: [
    { id: 'AC1.1', kind: 'change', passed: true }, { id: 'AC1.2', kind: 'regression', passed: true },
  ] })
  if (verified.status !== 'passed') throw new Error()
  expect(JSON.stringify(verified)).not.toContain('fixed')
  const artifact = await readDeliveryArtifact(root, verified.artifactDigest)
  expect(artifact).toMatchObject({ ...job, files: { 'main.py': 'fixed' }, deliveryDigest: digest })
  expect(await digestExecutionJson(artifact)).toBe(verified.artifactDigest)
  await writeFile(path.join(root, 'artifacts', verified.artifactDigest + '.json'), '{}')
  await expect(readDeliveryArtifact(root, verified.artifactDigest)).rejects.toThrow()
})

it('rejects drift, path changes, duplicate inputs and access by another project before handing files to a model', async () => {
  const root = await directory()
  const digest = await publishDeliveryPlan(root, plan)
  const run = async () => ({ stdout: 'abc\n', stderr: '', exitCode: 0, truncated: false, timedOut: false })
  await expect(prepareDelivery(root, { ...job, projectId: 'foreign' }, digest, run)).rejects.toThrow(/scope/)
  await expect(prepareDelivery(root, job, digest, run)).rejects.toThrow(/baseline/)
  for (const invalid of [
    { ...plan, files: { ...plan.files, '../bad': 'bad' } },
    { ...plan, criteria: [...plan.criteria, ...plan.criteria] },
    { ...plan, criteria: [{ ...plan.criteria[0], examples: [plan.criteria[0]!.examples[1]] }] },
  ]) await expect(publishDeliveryPlan(root, invalid)).rejects.toThrow()
  const file = path.join(root, 'plans', digest + '.json')
  await writeFile(file, (await readFile(file, 'utf8')).replace('original', 'modified'))
  await expect(prepareDelivery(root, job, digest, run)).rejects.toThrow(/digest/)
})

it('publishes the validated bytes even when a caller edits its object during a concurrent publish', async () => {
  const root = await directory()
  const mutable = structuredClone(plan)
  const expected = await digestExecutionJson(plan)
  const first = publishDeliveryPlan(root, mutable)
  mutable.files['main.py'] = 'unreviewed bytes'
  expect(await first).toBe(expected)
  const raw = await readFile(path.join(root,'plans', expected + '.json'),'utf8')
  expect(JSON.parse(raw)).toEqual(plan)
  expect(await Promise.all([publishDeliveryPlan(root, plan), publishDeliveryPlan(root, plan)])).toEqual([expected, expected])
})

it('refuses ambiguous paths, ignored fields and linked collections instead of writing elsewhere', async () => {
  const root = await directory()
  const outside = await directory()
  await expect(publishDeliveryPlan(root,{...plan, extra:false})).rejects.toThrow()
  await expect(publishDeliveryPlan(root,{...plan, files:{...plan.files,'main.py/nested': 'x'}})).rejects.toThrow()
  await expect(publishDeliveryPlan(root,{...plan, files:{...plan.files,'MAIN.py': 'x'}})).rejects.toThrow()
  await symlink(outside, path.join(root,'plans'), process.platform === 'win32' ? 'junction' : 'dir')
  await expect(publishDeliveryPlan(root,plan)).rejects.toThrow(/collection/i)
})

it('checks negative CLI behavior without mistaking transport failures for application outcomes', async () => {
  const root = await directory()
  const error = { stdout: '', stderr: 'Missing label\n', exitCode: 2 }
  const digest = await publishDeliveryPlan(root, { ...plan, criteria: [
    { id:'AC1', requirement:'Reject missing labels', examples: [{ argv:[], before:'ok\n', after:error }] },
  ] })
  const attempt = await prepareDelivery(root, job, digest, async files => {
    const name = files['main.py']
    return { truncated: false, timedOut: false, ...error,
      ...(name === 'original' && { stdout:'ok\n', stderr:'', exitCode:0 }),
      ...(name === 'other' && { stdout:'leak' }), ...(name === 'status' && { exitCode:1 }),
      ...(name === 'message' && { stderr:'different' }), ...(name === 'oom' && { exitCode:137 }),
      ...(name === 'wrong-bytes' && { invalidUtf8:true }), ...(name === 'infra' && { exitCode:125 }) }
  })
  for (const label of ['other','status','message']) expect((await attempt.check({ 'main.py':label })).status).toBe('failed')
  for (const label of ['infra','oom','wrong-bytes']) await expect(attempt.check({ 'main.py':label })).rejects.toMatchObject({ code:'VERIFIER_ERROR' })
  const receipt = await attempt.check({ 'main.py':'fixed' })
  expect(receipt.status).toBe('passed')
  expect(JSON.stringify(receipt)).not.toContain('Missing label')
})
