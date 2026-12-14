// @vitest-environment node
import { join } from 'node:path'
import { describe, it, expect } from 'vitest'
import { readJson } from './study.mjs'
import { replayArchive, rebuildPlan, checkPreflight, validateEvidence } from './replay.mjs'

const repository = process.cwd()
const data = join(repository, 'docs/validation/2026-12-13-repository-evaluation')
const paid = join(data, 'paid')
describe('replay of published observations without a model or database', () => {
  it('rebuilds the 41 exact task inputs and the private plan digest from published sources', () => {
    const plan = rebuildPlan(repository, data, readJson(join(paid, 'plan.json')))
    expect(plan.tasks).toHaveLength(41)
    expect(plan.schedule).toHaveLength(123)
    expect(plan.tasks[0].id).toBe('repo-01')
    expect(plan.tasks[40].id).toBe('devflow-history-35')
    const result = replayArchive(repository, data, paid)
    expect(result).toMatchObject({ observed: 3, releaseReady: false })
    expect(result.missing).toHaveLength(120)
  })
  it('binds trial counts and counterexamples to the same qualified base, reference and public suite', () => {
    const plan = rebuildPlan(repository, data, readJson(join(paid, 'plan.json')))
    const row = readJson(join(paid, 'holdout.json')).rows[0]
    const validate = (patch: object) => validateEvidence(repository, data, plan, [{ ...row, ...patch }])
    expect(() => validate({})).not.toThrow()
    for (const patch of [
      { expected: 1 },
      { publicExpected: 1 },
      { taskId: 'missing' },
      { referenceWitness: { referenceSha: 'e'.repeat(40) } },
    ])
      expect(() => validate(patch)).toThrow(/qualified/i)
    expect(() =>
      validateEvidence(repository, data, { ...plan, inputs: { historical: 'd'.repeat(64) } }, [row]),
    ).toThrow(/digest/)
  })
  it('detects changed limits or reordered variants instead of trusting an advertised hash', () => {
    const plan = readJson(join(paid, 'plan.json'))
    expect(() => rebuildPlan(repository, data, { ...plan, model: 'other' })).toThrow(/digest/i)
    expect(() => rebuildPlan(repository, data, { ...plan, schedule: [...plan.schedule].reverse() })).toThrow()
    expect(() => rebuildPlan(repository, data, { ...plan, limits: { ...plan.limits, maxCalls: 1 } })).toThrow(
      /digest/i,
    )
  })
})

describe('repeatable public baseline', () => {
  const input = () => readJson(join(data, 'preflight.json'))
  const plan = rebuildPlan(repository, data, readJson(join(paid, 'plan.json')))
  it('keeps setup failures separate from the qualified offline control for every task', () => {
    expect(checkPreflight(plan, input())).toEqual({
      holdoutTests: 269,
      historicalTests: 2923,
      setupFailures: 4,
      offlineFailures: 6,
      lockfiles: 9,
    })
  })
  it('rejects relabelled rows, altered locks and skipped controls', () => {
    const archive = input()
    archive.rows[0].taskId = archive.rows[1].taskId
    expect(() => checkPreflight(plan, archive)).toThrow()
    const changed = input()
    changed.rows[0].lockDigest = changed.rows[1].lockDigest
    expect(() => checkPreflight(plan, changed)).toThrow()
    const skipped = input()
    skipped.rows[40].offline[0].skipped = 1
    expect(() => checkPreflight(plan, skipped)).toThrow()
  })
})

it('permits replays made from the published qualification projection, retaining every other source digest', async () => {
  const { fileSha } = await import('./study.mjs')
  const plan = rebuildPlan(repository, data, readJson(join(paid, 'plan.json')))
  const inputs = {
    holdout: fileSha(join(data, 'qualification.json')),
    historical: fileSha(join(repository, 'docs/evaluation/native-coding-v3-qualification-20261011.json')),
    public: fileSha(join(repository, 'docs/evaluation/native-coding-v3-public-qualification-20261011.json')),
    operator: fileSha(join(repository, 'scripts/native-coding-batch-live.mjs')),
  }
  const replay = (change: object) =>
    validateEvidence(repository, data, { ...plan, provider: 'loopback', inputs: { ...inputs, ...change } }, [])
  expect(() => replay({})).not.toThrow()
  for (const key of Object.keys(inputs)) expect(() => replay({ [key]: '1'.repeat(64) })).toThrow()
})
