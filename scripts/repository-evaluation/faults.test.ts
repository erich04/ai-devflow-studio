// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import ts from 'typescript'
import { localFaultSources, faultCases, faultScores } from './fault-adapter.mjs'

describe('local supplementary interactive protocol', () => {
  it('retains the scenario assertions without a key-file reader, remote transport or unsandboxed execution', async () => {
    const { scenarios, worker, deep } = localFaultSources(process.cwd())
    expect(worker).toContain('transportBody(')
    expect(worker).toContain('loopback-evaluation')
    expect(worker + scenarios).not.toMatch(
      /keyPath|keyFile|deepseek|api\.deepseek|trusted_local|execFileSync\(process.execPath/i,
    )
    expect(scenarios.match(/await run\('/g)).toHaveLength(12)
    expect(scenarios).toContain('noAutomaticReplay: true')
    expect(scenarios).toContain("profile: 'os_sandbox'")
    expect(scenarios).toContain('independentAtomicRollback: true')
    expect(worker).toContain('model_headers')
    expect(deep).not.toMatch(/apiKey|runLiveTrial|import .* from '.\/native/)
    for (const source of [scenarios, worker, deep]) {
      const tsResult = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        reportDiagnostics: true,
      })
      expect(tsResult.diagnostics).toEqual([])
    }
    const root = await mkdtemp(join(tmpdir(), 'deep-'))
    try {
      const file = join(root, 'deep.mjs')
      await writeFile(file, deep)
      const task = await import(pathToFileURL(file).href)
      expect(Object.keys(task.files)).toHaveLength(605)
      expect(task.prompt).not.toContain('calculate.js')
      expect(task.independent).toContain('29.00')
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
  it('checks all 8 scenario groups, without combining the three deep agents or dropping failures', () => {
    expect(faultCases).toHaveLength(15)
    const rows = faultCases.map((id: string) => ({
      id,
      calls: 1,
      unknown: 0,
      passed: true,
      durationMs: 120,
      receipt: 'e'.repeat(64),
    }))
    expect(faultScores(rows)).toMatchObject({ groups: 8, passedGroups: 8, observations: 15 })
    const failed = structuredClone(rows)
    failed.find((r: { id: string }) => r.id === 'child_cancel')!.passed = false
    expect(faultScores(failed).passedGroups).toBe(7)
    for (const input of [
      rows.slice(1),
      rows.slice().reverse(),
      [...rows, rows[0]],
      [{ ...rows[0], calls: 0 }, ...rows.slice(1)],
    ])
      expect(() => faultScores(input)).toThrow()
  })
})

it('checks the no-change candidate before manual approval and exact delivered bytes after it', async () => {
  const { manualEvidence } = await import('./manual-evidence.mjs')
  const prior = 'export const value = 1;\n',
    wrong = 'export const value = 7;\n'
  const empty = { revision: { files: [] } }
  expect(() => manualEvidence({ revision: { files: [{ path: 'value.js' }] } }, prior, prior)).toThrow()
  expect(() => manualEvidence({}, prior, prior)).toThrow()
  expect(() => manualEvidence(empty, wrong, prior)).toThrow()
  expect(() => manualEvidence(empty, 'export const value = 17;\n', prior)).toThrow()
  expect(manualEvidence(empty, prior, prior)).toMatch(/value = 1/)
  const { scenarios } = localFaultSources(process.cwd())
  expect(scenarios.split("manualEvidence(view, await deliveredValue('manual')")).toHaveLength(3)
})

it('replays a separate, redacted fault series bound to revision and parent experiment', async () => {
  const { faultReceipt, checkFaultReport } = await import('./fault-adapter.mjs')
  const protocol = '4'.repeat(64),
    studyDigest = 'e'.repeat(64),
    revision = 'a'.repeat(40)
  const rows = faultCases.map((id: string) =>
    faultReceipt(
      {
        id,
        calls: 2,
        unknown: id === 'unknown' ? 1 : 0,
        passed: true,
        stop: null,
        durationMs: 1500,
        ledger: '7'.repeat(64),
        record: '3'.repeat(64),
      },
      protocol,
    ),
  )
  const report = {
    schemaVersion: 1,
    releaseReady: false,
    provider: 'loopback',
    model: 'qwen3.5-4b-local',
    studyDigest,
    revision,
    protocol,
    rows,
    scores: faultScores(rows),
  }
  expect(checkFaultReport(report, studyDigest, revision).passedGroups).toBe(8)
  for (const changes of [
    { studyDigest: 'wrong' },
    { model: 'other' },
    { revision: 'other' },
    { releaseReady: true },
    { scores: { passedGroups: 8 } },
    { protocol: 'wrong' },
    { log: 'private' },
    { rows: [{ ...rows[0], calls: 12 }, ...rows.slice(1)] },
  ])
    expect(() => checkFaultReport({ ...report, ...changes }, studyDigest, revision)).toThrow()
  expect(() =>
    faultReceipt(
      {
        id: 'unknown',
        calls: 1,
        unknown: 0,
        passed: true,
        stop: null,
        durationMs: 50,
        ledger: '8'.repeat(64),
        record: '2'.repeat(64),
      },
      protocol,
    ),
  ).toThrow()
})
