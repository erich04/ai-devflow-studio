// @vitest-environment node
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, it, expect } from 'vitest'
import { assessServiceTests } from './service-controls'
import { prepareDelivery, publishDeliveryPlan } from './verified-delivery'

const roots: string[] = []
afterEach(async () => {
  for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true })
})

const plan = {
  version: 2,
  orgId: 'org',
  projectId: 'test',
  entry: 'app.py',
  files: { 'app.py': 'old', 'other.py': 'ok' },
  criteria: ['app', 'other'].map((name) => ({
    id: name,
    requirement: 'public check',
    layers: ['unit'],
    examples: [
      {
        paths: [name + '.py'],
        probe: { layer: 'unit', file: name + '.py', symbol: 'read', args: [] },
        before: name === 'app' ? 'old' : 'ok',
        after: name === 'app' ? 'new' : 'ok',
      },
    ],
  })),
}
async function setup() {
  const root = await mkdtemp(path.join(tmpdir(), 'case-quality-'))
  roots.push(root)
  const digest = await publishDeliveryPlan(root, plan)
  return prepareDelivery(
    root,
    { ...plan, id: 'demo', leaseEpoch: 1, inputDigest: 'a'.repeat(64) },
    digest,
    async (files, _entry, _argv, probe) => {
      if (probe?.layer !== 'unit') throw new Error()
      const value = files[probe.file]
      return {
        stdout: JSON.stringify(value === 'same' ? 'new' : value),
        stderr: '',
        exitCode: value === 'crash' ? 1 : 0,
        truncated: false,
        timedOut: false,
      }
    },
  )
}
const candidate = { 'app.py': 'new', 'other.py': 'ok' }
const mutation = { id: 'wrong', file: 'app.py', before: 'new', after: 'wrong', detectBy: ['app.1'] }

it('requires a working control, measures targeted semantic failures and runs every remaining layer on mutations', async () => {
  const result = await assessServiceTests(await setup(), {
    candidate,
    mutations: [
      mutation,
      { ...mutation, id: 'survives', after: 'same' },
      { ...mutation, id: 'crash', after: 'crash' },
      { ...mutation, id: 'wrong-signal', after: 'other', detectBy: ['other.1'] },
    ],
  })
  expect(result.passed).toBe(false)
  expect(result.mutations.map((row) => row.outcome)).toEqual(['detected', 'survived', 'invalid', 'wrong-signal'])
  expect(result.mutations.every((row) => row.executed === 2)).toBe(true)
  expect(result).toMatchObject({ detected: 1, total: 4 })
  expect(JSON.stringify(result)).not.toContain('other.py')
})

it('rejects missing and ambiguous edits and refuses to rate a broken positive control', async () => {
  for (const mutations of [
    [],
    [mutation, mutation],
    [{ ...mutation, before: 'missing' }],
    [{ ...mutation, file: 'other' }],
    [{ ...mutation, detectBy: ['absent.1'] }],
    [{ ...mutation, after: 'new' }],
  ]) {
    await expect(assessServiceTests(await setup(), { candidate, mutations })).rejects.toThrow()
  }
  await expect(
    assessServiceTests(await setup(), { candidate: { ...candidate, 'other.py': 'wrong' }, mutations: [mutation] }),
  ).rejects.toThrow(/control/)
})
