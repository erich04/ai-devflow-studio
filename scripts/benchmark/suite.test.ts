// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { allCases, benchmarkWorkload, freezeSuite } from './suite'
import { judgeIssue } from '../issue-judge'
import { referenceFiles } from '../issue-workloads'
import { schedule, reserveCny, arms } from './protocol'
import { readFileSync } from 'node:fs'

describe('DevFlow delivery benchmark', () => {
  it('has thirty different workspaces, fixed buckets and a disjoint held-out split', () => {
    const cases = allCases()
    expect(cases).toHaveLength(30)
    expect(new Set(cases.map((c) => c.id)).size).toBe(30)
    expect(new Set(cases.map((c) => c.objective)).size).toBe(30)
    const groups = ['bug', 'cross', 'backend', 'testing', 'history', 'memory']
    expect(groups.map((g) => cases.filter((c) => c.category === g).length)).toEqual([8, 6, 5, 5, 3, 3])
    expect(groups.map((g) => cases.filter((c) => c.category === g && c.split === 'holdout').length)).toEqual([
      3, 2, 2, 1, 1, 1,
    ])
    const frozen = freezeSuite()
    expect(new Set(frozen.map((t) => t.workspace)).size).toBe(30)
    expect(frozen).toEqual(JSON.parse(readFileSync('scripts/benchmark/frozen-v1.json', 'utf8')))
  })
  it('runs every pair once, rotates start order and incurs only bounded dispatches', () => {
    const rounds = schedule()
    expect(rounds).toHaveLength(120)
    expect(new Set(rounds.map((row) => row.arm + '-' + row.id)).size).toBe(120)
    expect(rounds.slice(0, 80).every((row) => row.split === 'development')).toBe(true)
    expect(rounds.slice(80).every((row) => row.split === 'holdout')).toBe(true)
    expect(
      rounds
        .slice(0, 16)
        .filter((_, i) => i % 4 === 0)
        .map((row) => row.arm),
    ).toEqual(arms)
    expect(reserveCny).toBeGreaterThan(2)
    expect(reserveCny).toBeLessThan(2.1)
  })
  it('keeps host checks, repairs and expected outputs outside the public workspace', () => {
    for (const task of allCases()) {
      const workload = benchmarkWorkload(task.id)
      expect(workload.benchmark).toEqual(task)
      expect(Object.keys(workload.files).sort()).toEqual(['package.json', ...Object.keys(task.files)].sort())
      expect(workload.files).not.toEqual(referenceFiles(workload))
      expect(workload.allowed.length).toBeGreaterThan(0)
      expect(workload.allowed.every((p) => /^(?:src\/[\w-]+|test\/[\w-]+\.test)\.js$/.test(p))).toBe(true)
      if (task.category === 'bug') expect(task.origin).toMatch(/^[0-9a-f]{8}:/)
      if (task.category === 'cross') expect(workload.allowed.length).toBeGreaterThanOrEqual(2)
      if (task.category === 'testing') expect(task.mutants?.length).toBeGreaterThanOrEqual(2)
      else expect(task.checks.length).toBeGreaterThanOrEqual(3)
      if (task.category === 'history') expect(Buffer.byteLength(JSON.stringify(workload.files))).toBeGreaterThan(60000)
      expect(workload.objective).not.toContain('judge.js')
    }
    expect(() => benchmarkWorkload('unknown')).toThrow()
  })
  it.runIf(process.env.DEVFLOW_ISSUE_JUDGE === '1')(
    'rejects a defective baseline and accepts a known independent repair for every task',
    async () => {
      for (const task of allCases()) {
        const workload = benchmarkWorkload(task.id)
        const bad = await judgeIssue(workload, workload.files)
        const good = await judgeIssue(workload, referenceFiles(workload))
        expect(bad.failed.length, task.id).toBeGreaterThan(0)
        expect(good.failed, task.id).toEqual([])
        expect(good.passed.length, task.id).toBeGreaterThanOrEqual(3)
      }
    },
    240000,
  )
})
