// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { readFlash, summarizeFlash } from './flash.mjs'

const archives = readFlash(resolve('.'))
const copy = () => structuredClone(archives)

describe('Flash delivery report', () => {
  it('keeps the initial matrix, repeats, assisted continuations and the last non-delivery apart', () => {
    const result = summarizeFlash(archives)
    expect(result.first.map((r) => [r.engine, r.tasks, r.delivered, r.detectedCounterexample, r.calls])).toEqual([
      ['Native A', 3, 2, 1, 29],
      ['Native B', 3, 2, 2, 27],
      ['OpenCode', 3, 2, 2, 17],
    ])
    expect(result.first[0].fresh).toEqual(['H'])
    expect(result.first[0].trials.map((t) => t.id)).toEqual(['HA', 'TA', 'GA'])
    expect(result.repeat.map((t) => [t.id, t.delivered])).toEqual([
      ['GA', false],
      ['GB', true],
    ])
    expect(result.deferred.first.map((t) => [t.id, t.delivered, t.calls])).toEqual([
      ['PA', false, 3],
      ['PB', false, 5],
      ['PO', true, 16],
    ])
    expect(result.deferred.continuation).toMatchObject({
      additionalCalls: 5,
      operatorResumes: 2,
      delivered: false,
    })
    expect(result.deferred.diagnostics.map((t) => [t.draftPassed, t.setupErrors, t.delivered])).toEqual([
      [true, 7, false],
      [true, 13, false],
      [true, 1, false],
    ])
    expect(result.totals).toEqual({ paidCalls: 170, peakCny: 4.50984368 })
  })
  it('keeps a base failure distinct from detecting the wrong rule', () => {
    const rows = summarizeFlash(archives).first.flatMap((x) => x.trials)
    expect(rows.find((t) => t.id === 'TA')).toMatchObject({
      delivered: true,
      failedOnOriginal: 3,
      detectedCounterexample: false,
    })
    expect(rows.find((t) => t.id === 'HB')).toMatchObject({
      firstWriteMs: 112813,
      failedOnOriginal: 5,
      detectedCounterexample: true,
    })
    expect(rows.find((t) => t.id === 'GO')).toMatchObject({ delivered: false, firstWriteMs: null })
  })
  it('identifies actual builds even when a label is reused and separates interruptions from charges', () => {
    const { first, repeat, deferred } = summarizeFlash(archives)
    expect(first.map((x) => x.commit.slice(0, 8))).toEqual(['5fe202cb', 'e8cd608d', 'f4510c17'])
    expect(first[2].opencode).toBe('1.18.15')
    expect(first[1].trials[0].staleWriteRecovered).toBe(true)
    expect(repeat.map((x) => x.commit.slice(0, 8))).toEqual(['e8cd608d', '4455cc39'])
    expect(deferred.first.map((x) => x.commit.slice(0, 8))).toEqual(['5fe202cb', 'b624d080', '6234c121'])
    expect(deferred.first[2].opencode).toBe(first[2].opencode)
    expect(
      deferred.diagnostics.map((x) => [
        x.cli.slice(0, 8),
        x.calls,
        x.firstWriteMs,
        x.elapsedMs,
        x.operatorResumes,
        x.assertionFailures,
      ]),
    ).toEqual([
      ['5fe436c8', 18, 164412, 198488, 0, 1],
      ['b4cdd82a', 13, 176897, 203914, 1, 0],
      ['d0105874', 23, 160736, 211383, 0, 4],
    ])
    expect(deferred.diagnostics[1].elapsedIncludingPausesMs).toBe(7426226)
    expect(deferred.withheld).toEqual({ screened: 3, costAdmission: 3 })
  })
  it('rejects a changed archive before parsing any record in it', () => {
    const root = mkdtempSync(join(tmpdir(), 'flash-report-'))
    try {
      const dir = join(root, 'docs/validation/2026-12-15-native-runtime-contracts')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'flash.json'), '{')
      expect(() => readFlash(root)).toThrow(/Changed Flash archive/)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
  it('shows the distinction between failing an invalid test and finding a real mutant', () => {
    const { deferred, repeat } = summarizeFlash(archives)
    expect(deferred.diagnostics.map((r) => [r.effective, r.detected, r.variants])).toEqual(
      Array(3).fill([false, 3, 4]),
    )
    expect(deferred.first[2].failedCases).toEqual([1, 2, 3, 6])
    expect(repeat[1].failedCases).toEqual([1, 2, 4, 5])
  })
  it.each([
    [
      'reused timestamp across rounds',
      (d) =>
        (d.retry.trials.find((x) => x.id === 'GA').startedAt = d.native.trials.find(
          (x) => x.id === 'GA',
        ).startedAt),
    ],
    ['different first-round witness', (d) => d.open.native.G[0].attempts++],
    ['different P rerun failure', (d) => (d.cases.PO.failures.original = [2, 3, 4, 5])],
    ['a type error on a passing case', (d) => (d.cases.last.typeErrors = { before: [2], original: [2] })],
    ['hidden setup error', (d) => delete d.cases.diagnosticPB.typeErrors],
    ['different identities of setup errors', (d) => (d.cases.last.typeErrors.original = [1])],
    ['missing retry evidence', (d) => delete d.cases.retryGB],
    ['contradictory third-party charge', (d) => d.open.totals.accountedWithPrecedingGroupsCny++],
    [
      'a repeat charged as the first try',
      (d) => {
        const i = d.native.trials.findIndex((x) => x.id === 'GB')
        d.native.trials[i] = d.retry.trials.find((x) => x.id === 'GB')
      },
    ],
    [
      'different failed cases at the same pass rate',
      (d) => (d.open.regressionSets.trials.HO.failures.original = [2, 3]),
    ],
    ['partial match between original failures', (d) => d.open.regressionSets.trials.HB.failures.both.pop()],
    ['missing control', (d) => d.open.regressionSets.trials.TA.failures.after.push(1)],
    ['renamed test', (d) => (d.open.regressionSets.trials.TO.suite = 'f'.repeat(64))],
    ['out-of-range case number', (d) => (d.open.regressionSets.trials.HO.failures.wrongRule = [99])],
    ['duplicated case number', (d) => (d.open.regressionSets.trials.TB.failures.wrongRule = [3, 3])],
    [
      'smaller caller set',
      (d) => {
        const b = d.open.runs[0].behavior.caller
        b.passed = b.total = 1
      },
    ],
    ['changed held probes', (d) => (d.open.runs[0].behavior.held.suiteSha256 = 'b'.repeat(64))],
    ['changed lock', (d) => (d.retry.compareTo.previousLock = 'e'.repeat(64))],
    ['overlapping Native accounting', (d) => d.retry.totals.calls++],
    ['missing original charges', (d) => d.open.totals.upperCny--],
    ['mixed engine', (d) => (d.task.actors[2].opencode = 'other')],
    ['missing sample label', (d) => (d.native.trials[0].task = 'G')],
    ['unreviewed resume', (d) => d.task.continued.manualEdits++],
    ['unreported charge', (d) => d.task.meter.records.PB.admissions++],
    ['mixed trial cap', (d) => d.pair.attemptLimit++],
    ['incorrect tariff', (d) => d.native.method.outputPerMillionCny++],
    ['operator edit', (d) => d.final.trial.manualChanges++],
    ['disputed admission', (d) => (d.pair.runs[0].finalAdmission.sent = true)],
    ['inconsistent original rerun', (d) => d.final.trial.checks.original.passed++],
    ['mixed baseline', (d) => (d.pair.runs[1].publicAndExternal.held.suite = 'd'.repeat(64))],
    ['wrong number of probes', (d) => d.task.actors[2].initial.scored.held.total++],
    ['different launch', (d) => (d.retry.versions.A.manifestSha256 = 'e'.repeat(64))],
    ['failed smoke', (d) => (d.open.runs[0].hostTests[0].exitCode = 1)],
    ['disputed hold', (d) => (d.pair.runs[0].unsettledCny = 1)],
    ['missing result', (d) => (d.native.trials[0].beforeApproval.combined.clean = false)],
    [
      'different candidate test selection',
      (d) => (d.open.runs[0].regressions.candidateRepeat.suiteSha256 = 'b'.repeat(64)),
    ],
    ['inconsistent new tests', (d) => (d.native.trials[0].independent.regression.newTests += 1)],
    ['changed input tree', (d) => (d.open.tasks.H.inputTree = 'a'.repeat(40))],
    ['different test plan', (d) => (d.retry.tasks.G.testCommand = 'node --test other.mjs')],
    ['local model', (d) => (d.native.method.sentModel = 'local')],
    ['reused row', (d) => (d.open.runs[1] = d.open.runs[0])],
    ['unverified patch', (d) => (d.native.trials[0].proof.gitApplyCheck = false)],
    ['setup crash', (d) => (d.open.runs[0].regressions.original.assertions = false)],
    ['changed suite', (d) => (d.native.trials[0].authored.candidateFirst.selectionSha256 = 'b'.repeat(64))],
    ['skipped caller', (d) => (d.native.trials[0].beforeApproval.caller.passed = 0)],
    ['inflated mutant count', (d) => (d.native.trials[1].authored.distinguishes = true)],
    ['replaced control', (d) => (d.pair.runs[1].publicAndExternal.external.suite = 'f'.repeat(64))],
    ['manual rescue counted as a delivery', (d) => (d.final.trial.delivery = true)],
    ['wrong estimated cost', (d) => (d.open.runs[0].upperCny += 0.01)],
    ['double-counted continuation', (d) => (d.task.continued.requestsCumulative += 5)],
    ['modified final usage', (d) => d.final.trial.records.at(-1).usage[2]++],
    ['missing paid request', (d) => d.pair.runs[1].records.pop()],
  ] as [string, (input: typeof archives) => unknown][])('rejects %s', (_kind, mutate) => {
    const input = copy()
    mutate(input)
    expect(() => summarizeFlash(input)).toThrow()
  })
})
