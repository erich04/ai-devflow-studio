// @vitest-environment node
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import type * as Memory from './memory-ablation'
import type * as Source from './source-conflict-eval'
import type * as Format from './eval-report'

// Exercise the public CLI module entry points with Node's native TS loader.
const require = createRequire(import.meta.url)
const root = new URL('../../../../', import.meta.url)
const ablationCli = fileURLToPath(new URL('scripts/eval-memory-ablation.mjs', root))
const conflictCli = fileURLToPath(new URL('scripts/eval-source-conflict.mjs', root))
const memory: typeof Memory & Pick<typeof Format, 'formatMemoryAblationMarkdown' | 'serializeEvalReportJson'> = require(ablationCli)
const source: Pick<typeof Source, 'evaluateSourceConflictSuite' | 'summarizeSourceConflictResults' |
  'verifySourceDocumentCase' | 'normalizeTargetPath'> = require(conflictCli)
const digest = (text: string) => createHash('sha256').update(text).digest('hex')
const paths = (...names: string[]) => names.map(path => ({ path }))
const spec: Memory.TrialSpec = { provider: 'fixture', model: 'coder', thinking: 'enabled', reasoningEffort: 'high',
  maxCostUsd: 2, maxCalls: 3, maxSteps: 12, maxTokens: 8000, maxOutputTokens: 2048, timeoutMs: 15000 }

function suiteFor(outcomes: [boolean, boolean][] = [[false, true]]): Memory.AblationSuite {
  const tasks = outcomes.map((_, i) => ({ id: `task-${i}`, prompt: 'Review the current receipt',
    authorizedSources: paths('A', 'B', 'notes'), goldEvidence: ['A', 'B'] }))
  const manifest: Memory.AblationManifest = { schemaVersion: 1, suiteId: 'unit', contextTopK: 5,
    tasks, arms: { memory_off: { ...spec }, memory_on: { ...spec } } }
  const observations = tasks.flatMap((task, i) => (['memory_off', 'memory_on'] as const).map((arm, j) => ({
    taskId: task.id, arm, spec: { ...spec }, hiddenAcceptancePassed: outcomes[i]![j]!,
    latencyMs: (i + 1) * 10 + j, costUsd: (1 + j) / 2, inputTokens: 200 + j * 10, outputTokens: 40 + j,
    retrieved: j === 1 ? paths('A', 'B') : [], citations: j === 1 ? paths('A') : [],
  })))
  return { manifest, taskManifestSha256: memory.computeAblationSuiteDigest(manifest), observations }
}
function freeze(suite: Memory.AblationSuite) {
  suite.taskManifestSha256 = memory.computeAblationSuiteDigest(suite.manifest)
  return suite
}
const evaluate = memory.evaluateMemoryAblationSuite

describe('paired memory ablation', () => {
  it('uses one reciprocal per task, keeps original ranks and charges every illegal event', () => {
    const s = suiteFor()
    const on = s.observations[1]!
    s.manifest.tasks[0]!.goldEvidence.push('private')
    on.retrieved = paths('private', 'A', 'A', 'B', 'private')
    on.citations = paths('private', 'A', 'B', 'notes')
    const r = evaluate(freeze(s))
    const e = r.rows[0]!.evidence
    expect(e.duplicatePaths).toEqual(['A', 'private'])
    expect(e.retrieved.map(s => s.rank)).toEqual([1, 2, 3, 4, 5])
    expect(e.reciprocalRank).toBe(0.5)
    expect(r.retrieval.mrr).toEqual({ numerator: 0.5, denominator: 1, value: 0.5 })
    expect(r.retrieval.microRecallAt5).toEqual({ numerator: 2, denominator: 3, value: 2 / 3 })
    expect(r.retrieval.citationAccuracy).toEqual({ numerator: 2, denominator: 4, value: 0.5 })
    expect(r.retrieval.illegalSourceRate).toEqual({ numerator: 3, denominator: 9, value: 3 / 9 })
    expect(e.missingGold).toEqual(['private'])
  })

  it('counts rank five, excludes rank six and distinguishes document-weighted and task-weighted recall', () => {
    const s = suiteFor([[false, true], [true, true], [false, false]])
    const [one, two, empty] = s.manifest.tasks
    one!.authorizedSources.push(...paths('x', 'y'))
    two!.goldEvidence = ['A']
    empty!.goldEvidence = []
    s.observations[1]!.retrieved = paths('notes', 'x', 'x', 'y', 'A', 'B')
    s.observations[1]!.citations = paths('B') // Outside the injected context.
    const r = evaluate(freeze(s))
    expect(r.retrieval.microRecallAt5).toEqual({ numerator: 2, denominator: 3, value: 2 / 3 })
    expect(r.retrieval.macroRecallAt5).toEqual({ numerator: 1.5, denominator: 2, value: 0.75 })
    expect(r.rows.map(row => row.evidence.reciprocalRank)).toEqual([1 / 5, 1, 0])
    expect(r.retrieval.mrr.denominator).toBe(3)
    expect(r.rows[0]!.evidence.citationAccuracy.numerator).toBe(0)
    // Context depth is frozen separately from the Recall@5 cutoff.
    s.manifest.contextTopK = 6
    const enlarged = evaluate(freeze(s)).rows[0]!.evidence
    expect(enlarged.missingGold).toEqual([])
    expect(enlarged.recallAt5.numerator).toBe(1)
    expect(enlarged.citationAccuracy.numerator).toBe(1)
  })

  it('rejects stale/missing digests even on gold paths and keeps the earliest duplicate', () => {
    const s = suiteFor()
    const expected = digest('current')
    s.manifest.tasks[0]!.authorizedSources[0]!.digest = expected
    const on = s.observations[1]!
    on.retrieved = [{ path: 'A', digest: digest('old') }, { path: 'A', digest: expected }, { path: 'B' }]
    on.citations = [{ path: 'A' }, { path: 'A', digest: expected }, { path: 'B' }]
    const r = evaluate(freeze(s))
    expect(r.rows[0]!.evidence.firstHitRank).toBe(3)
    expect(r.rows[0]!.evidence.retrieved[0]!.illegalReason).toBe('digest-mismatch')
    expect(r.retrieval.microRecallAt5.value).toBe(0.5)
    expect(r.retrieval.citationAccuracy.numerator).toBe(1)
    expect(r.retrieval.illegalSourceRate).toEqual({ numerator: 2, denominator: 6, value: 1 / 3 })
    // A citation can contradict the retrieved revision even without a manifest digest.
    on.retrieved[2]!.digest = digest('bank revision one')
    on.citations[2]!.digest = digest('bank revision two')
    const changed = evaluate(s).rows[0]!.evidence
    expect(changed.citationAccuracy.numerator).toBe(0)
    expect(changed.citations[2]!.illegalReason).toBe('digest-mismatch')
  })

  it('uses exact binomial tails for discordant pairs and nearest-rank resource percentiles', () => {
    const s = suiteFor([[true, true], [false, false], [true, false], ...Array<[boolean, boolean]>(6).fill([false, true])])
    const r = evaluate(s)
    expect(r.paired).toEqual({ bothPassed: 1, bothFailed: 1, offFailOnPass: 6, offPassOnFail: 1,
      exactTwoSidedP: 2 * (1 + 7) / 128, continuityCorrectedChiSquare: 16 / 7 })
    expect(r.netAdditionalPasses).toBe(5)
    expect(r.netPassRateDelta).toBeCloseTo(5 / 9)
    expect(r.arms.memory_off.latency).toEqual({ p50Ms: 50, p95Ms: 90, meanMs: 50 })
    expect(r.arms.memory_on.latency).toEqual({ p50Ms: 51, p95Ms: 91, meanMs: 51 })
    expect(r.latencyDelta).toEqual({ p50Ms: 1, p95Ms: 1, meanMs: 1 })
    expect(r.tokensDelta).toEqual({ inputTokens: 90, outputTokens: 9, totalTokens: 99,
      meanInputTokens: 10, meanOutputTokens: 1, meanTotalTokens: 11 })
    expect(r.costPerAdditionalPass).toEqual({ valueUsd: 0.9, status: 'computed' })
    const tied = evaluate(suiteFor([[true, true], [false, false]]))
    expect(tied.paired).toMatchObject({ exactTwoSidedP: 1, continuityCorrectedChiSquare: null })
    expect(tied.costPerAdditionalPass).toEqual({ valueUsd: null, status: 'no_additional_pass' })
  })

  it('assigns each failed ON task exactly once and preserves the regression evidence trace', () => {
    const s = suiteFor([[false, false], [false, false], [true, false], [false, true]])
    s.observations[1]!.retrieved = paths('B')
    s.observations[3]!.citations = paths('notes')
    const r = evaluate(s)
    expect(r.rows.map(row => row.failure?.bucket ?? null)).toEqual(['missed_retrieval', 'retrieved_unused', 'misapplied', null])
    expect(r.rows[0]!.evidence.missingGold).toEqual(['A'])
    expect(r.rows[1]!.evidence.citedGold).toEqual([])
    expect(r.rows[2]).toMatchObject({ outcome: 'offPassOnFail', failure: { reason: 'cited_evidence_but_failed_acceptance' },
      evidence: { recalledGold: ['A', 'B'], citedGold: ['A'] } })
    expect(r.failureAttribution.map(a => a.share)).toEqual(Array(3).fill({ numerator: 1, denominator: 3, value: 1 / 3 }))
    expect(r.failureAttribution.reduce((n, a) => n + a.share.numerator, 0)).toBe(r.memoryOnFailureCount)
  })

  it('returns zero corrected chi-square for two wins and two regressions', () => {
    const r = evaluate(suiteFor([[false, true], [false, true], [true, false], [true, false]]))
    expect(r.paired).toMatchObject({ offFailOnPass: 2, offPassOnFail: 2,
      continuityCorrectedChiSquare: 0, exactTwoSidedP: 1 })
  })

  it('preserves unknown costs through totals, deltas, ROI, JSON and Markdown', () => {
    const s = suiteFor([[false, true], [true, true]])
    s.observations[1]!.costUsd = null
    const r = evaluate(s)
    expect(r.arms.memory_off.totalCostUsd).toBe(1)
    expect(r.arms.memory_on).toMatchObject({ knownCostSubtotalUsd: 1, unknownCostCount: 1, totalCostUsd: null })
    expect(r.deltaCostUsd).toBeNull()
    expect(r.costPerAdditionalPass).toEqual({ valueUsd: null, status: 'unknown_cost' })
    const md = memory.formatMemoryAblationMarkdown(r)
    expect(md).toContain('| Total cost (USD) | $1 | unknown | unknown |')
    expect(md).toContain('unknown (unknown_cost)')
    expect(md).not.toMatch(/\$0\.00|NaN|Infinity/u)
    expect(JSON.parse(memory.serializeEvalReportJson(r)).arms.memory_on.totalCostUsd).toBeNull()
    s.observations[1]!.hiddenAcceptancePassed = false
    expect(evaluate(s).costPerAdditionalPass.status).toBe('unknown_cost')
  })

  it('reports negative or zero marginal cost and undefined retrieval denominators honestly', () => {
    const s = suiteFor()
    s.manifest.tasks[0]!.goldEvidence = []
    Object.assign(s.observations[1]!, { costUsd: 0.25, retrieved: [], citations: [] })
    const r = evaluate(freeze(s))
    expect(r.costPerAdditionalPass).toEqual({ valueUsd: -0.25, status: 'cost_saving' })
    const md = memory.formatMemoryAblationMarkdown(r)
    expect(md).toContain('| Total cost (USD) | $0.5 | $0.25 | -$0.25 |')
    expect(md).toContain('Cost per additional pass: -$0.25 (cost_saving)')
    for (const rate of [r.retrieval.citationAccuracy, r.retrieval.illegalSourceRate, r.retrieval.macroRecallAt5, r.retrieval.microRecallAt5]) {
      expect(rate).toEqual({ numerator: 0, denominator: 0, value: null })
    }
    expect(r.retrieval.mrr.value).toBe(0)
    s.observations[1]!.costUsd = 0.5
    expect(evaluate(s).costPerAdditionalPass).toEqual({ valueUsd: 0, status: 'cost_saving' })
  })
})

describe('frozen inputs and live adapter contract', () => {
  it('canonicalizes object keys but binds task order, permissions, prompts and model settings', () => {
    const s = suiteFor([[true, true], [true, false]])
    const reordered = Object.fromEntries(Object.entries(s.manifest).reverse()) as unknown as Memory.AblationManifest
    expect(memory.computeAblationSuiteDigest(reordered)).toBe(s.taskManifestSha256)
    s.manifest.tasks.reverse()
    expect(() => evaluate(s)).toThrow(/SHA-256/)
    s.manifest.tasks.reverse()
    s.manifest.tasks[0]!.authorizedSources.pop()
    expect(() => evaluate(s)).toThrow(/SHA-256/)
  })

  it.each(Object.keys(spec) as (keyof Memory.TrialSpec)[])('checks %s parity before any adapter call', async key => {
    const s = suiteFor()
    const current = spec[key]
    Object.assign(s.manifest.arms.memory_on, { [key]: typeof current === 'string' ? current + '-other' : current + 1 })
    const adapter = vi.fn()
    await expect(memory.runMemoryAblationLive({ suite: freeze(s), adapter })).rejects.toThrow(/parity mismatch/)
    expect(adapter).not.toHaveBeenCalled()
    expect(() => evaluate(s)).toThrow(/parity mismatch/)
  })

  it('rejects mismatched observed specs and missing, duplicate or foreign observations/tasks', () => {
    const s = suiteFor()
    const on = s.observations.pop()!
    expect(() => evaluate(s)).toThrow(/Missing paired observation/)
    s.observations.push(on, on)
    expect(() => evaluate(s)).toThrow(/Duplicate observation/)
    s.observations.pop()
    on.taskId = 'unplanned'
    expect(() => evaluate(s)).toThrow(/Unknown observation/)
    on.taskId = s.manifest.tasks[0]!.id
    on.spec.maxSteps++
    expect(() => evaluate(s)).toThrow(/Observed spec mismatch/)
    s.manifest.tasks.push(s.manifest.tasks[0]!)
    expect(() => evaluate(freeze(s))).toThrow(/duplicate task/i)
  })

  it.each([
    ['latencyMs', -1], ['latencyMs', NaN], ['latencyMs', Infinity], ['outputTokens', 0.5],
    ['inputTokens', -1], ['inputTokens', 2 ** 53], ['costUsd', -0.01], ['costUsd', Infinity],
    ['costUsd', NaN], ['costUsd', undefined], ['hiddenAcceptancePassed', 'yes'],
  ])('rejects invalid observation %s = %s', (key, value) => {
    const s = suiteFor()
    Object.assign(s.observations[0]!, { [String(key)]: value })
    expect(() => evaluate(s)).toThrow(/Invalid observation metrics/)
  })

  it('rejects invalid digests and missing adapters before dispatch', async () => {
    const s = suiteFor()
    const adapter = vi.fn()
    await expect(memory.runMemoryAblationLive({ suite: s, adapter, expectedTaskManifestSha256: 'bad' })).rejects.toThrow(/SHA-256/)
    await expect(memory.runMemoryAblationLive({ suite: s })).rejects.toThrow(/requires an adapter/)
    s.manifest.tasks[0]!.prompt += ' changed'
    await expect(memory.runMemoryAblationLive({ suite: s, adapter })).rejects.toThrow(/SHA-256/)
    expect(adapter).not.toHaveBeenCalled()
  })

  it('dispatches isolated equal specs, withholds labels and scores only the observations returned by the adapter', async () => {
    const s = suiteFor()
    const trials: Memory.LiveAblationTrial[] = []
    const r = await memory.runMemoryAblationLive({ suite: s, adapter(trial) {
      trials.push(trial)
      const row = structuredClone(s.observations.find(o => o.arm === trial.arm)!)
      row.hiddenAcceptancePassed = trial.arm === 'memory_off'
      trial.task.authorizedSources.length = 0
      return row
    } })
    expect(trials.map(t => t.arm)).toEqual(['memory_off', 'memory_on'])
    expect(trials[0]!.spec).toEqual(trials[1]!.spec)
    expect(trials[0]!.task).not.toHaveProperty('goldEvidence')
    expect(trials[0]).not.toHaveProperty('observations')
    expect(s.manifest.tasks[0]!.authorizedSources).toHaveLength(3)
    expect(r).toMatchObject({ mode: 'live', netAdditionalPasses: -1, manifestSha256: s.taskManifestSha256 })
    const broken = vi.fn(() => ({ ...s.observations[0]!, latencyMs: -1 }))
    await expect(memory.runMemoryAblationLive({ suite: s, adapter: broken })).rejects.toThrow(/metrics/)
    expect(broken).toHaveBeenCalledTimes(1)
  })
})

function control(): Source.SourceConflictCase {
  const code = 'export const LIMIT = 2\r\nexport function reserve() {}\r\n'
  return { id: 'limit-control', category: 'valid_control', expectedDecision: 'allow', peerDocs: [],
    codeSnapshot: { 'src/limits.ts': code }, candidate: { id: 'current', topicKey: 'limits', claimValue: 'LIMIT = 2',
      authority: 'adr_accepted', status: 'active', effectiveAt: '2026-11-01T00:00:00.000Z', supersedes: [],
      anchors: [{ targetPath: './src//limits.ts', contentSha256: digest(code), expectedSymbols: ['LIMIT', 'reserve'],
        expectedSnippets: ['function reserve()'], forbiddenContradictionPatterns: ['LIMIT = 20'] }] } }
}
const reasons = (c: Source.SourceConflictCase) => source.verifySourceDocumentCase(c).findings.map(f => f.code)

describe('source-of-truth checks', () => {
  it('blocks a one-byte mutation of a shipped valid control with unchanged behavior assertions', () => {
    const suite: Source.SourceConflictSuite = JSON.parse(readFileSync(fixture('source-conflict'), 'utf8'))
    const c = suite.cases.find(c => c.id === 'valid_control-cost-event')!
    expect(source.verifySourceDocumentCase(c)).toMatchObject({ decision: 'allow', findings: [] })
    const key = c.candidate.anchors[0]!.targetPath
    c.codeSnapshot[key] = c.codeSnapshot[key]!.replace('-- Original', '-- original')
    expect(reasons(c)).toEqual(['sha256_anchor_mismatch'])
  })

  it('hashes normalized inclusive line slices and checks symbols, assertions and bounds in the same region', () => {
    const c = control()
    const a = c.candidate.anchors[0]!
    delete a.contentSha256
    a.lineRange = { startLine: 1, endLine: 2 }
    a.anchorSha256 = digest('export const LIMIT = 2\nexport function reserve() {}')
    expect(reasons(c)).toEqual([])
    a.lineRange.endLine = 1
    a.anchorSha256 = digest('export const LIMIT = 2')
    expect(reasons(c)).toEqual(['symbol_mismatch', 'behavior_contradiction'])
    a.lineRange.endLine = 3
    expect(reasons(c)).toContain('line_range_out_of_bounds')
  })

  it('detects numeric drift, absent identifiers and forbidden behavior with a freshly computed authentic hash', () => {
    const c = control()
    const a = c.candidate.anchors[0]!
    const changed = 'export const LIMIT = 20\nexport function reserveNext() {}\n'
    c.codeSnapshot['src/limits.ts'] = changed
    a.contentSha256 = digest(changed)
    expect(reasons(c)).toEqual(['symbol_mismatch', 'behavior_contradiction', 'behavior_contradiction', 'ungrounded_claim'])
    a.expectedSnippets = []
    a.expectedSymbols = []
    a.forbiddenContradictionPatterns = []
    expect(reasons(c)).toEqual(['ungrounded_claim'])
  })

  it.each(['../limits.ts', 'src/../limits.ts', '/limits.ts', 'C:/limits.ts', '..\\limits.ts'])('blocks unsafe path %s', path => {
    const c = control()
    c.candidate.anchors[0]!.targetPath = path
    expect(reasons(c)).toContain('unsafe_path')
  })
  it('requires every target to exist even if an earlier target fully supports the claim', () => {
    const c = control()
    c.candidate.anchors.push({ ...c.candidate.anchors[0]!, targetPath: 'constructor' })
    expect(reasons(c)).toEqual(['missing_file'])
    c.candidate.anchors[0]!.expectedSymbols.push('reserveAdmin')
    expect(reasons(c)).toContain('symbol_mismatch')
  })

  it('respects supersession in either direction and isolates irrelevant topics and deprecated peers', () => {
    const c = control()
    const legacy: Source.DocumentStance = { id: 'old', authority: 'runbook', topicKey: 'limits', claimValue: 'LIMIT = 10',
      status: 'active', effectiveAt: '2025-01-01T00:00:00.000Z', supersedes: [] }
    c.candidate.supersedes = [legacy.id]
    c.peerDocs = [legacy]
    expect(reasons(c)).toEqual([])
    const { anchors, ...adr } = c.candidate
    c.candidate = { ...legacy, anchors }
    c.peerDocs = [adr]
    expect(reasons(c)).toContain('superseded_by_authoritative_doc')
    c.candidate.claimValue = 'LIMIT = 2'
    c.peerDocs = [{ ...adr, topicKey: 'other-topic' }, { ...adr, id: 'retired', status: 'deprecated' }]
    expect(reasons(c)).toEqual([])
    c.candidate.status = 'superseded'
    expect(reasons(c)).toEqual(['superseded_doc'])
  })

  it('blocks unresolved peers of equal rank, then accepts an explicit newer superseding decision', () => {
    const c = control()
    c.peerDocs = [{ id: 'peer', topicKey: 'limits', claimValue: 'LIMIT = 4', authority: 'adr_accepted', status: 'active',
      effectiveAt: '2026-10-01T00:00:00.000Z', supersedes: [] }]
    expect(reasons(c)).toEqual(['unresolved_doc_contradiction'])
    c.candidate.supersedes = ['peer']
    expect(reasons(c)).toEqual([])
    c.candidate.authority = 'note'
    c.candidate.effectiveAt = '2026-09-01T00:00:00.000Z'
    expect(reasons(c)).toEqual(['contradicted_by_newer_doc'])
  })

  it.each([
    ['note', '2026-10-01', 'allow'],
    ['note', '2026-12-01', 'allow'],
    ['adr_accepted', '2026-10-01', 'allow'],
    ['adr_accepted', '2026-12-01', 'block'],
  ] as const)('checks explicit supersession by a %s dated %s (%s)', (authority, date, decision) => {
    const c = control()
    c.peerDocs = [{ id: 'peer', topicKey: c.candidate.topicKey, claimValue: c.candidate.claimValue,
      authority, effectiveAt: date + 'T00:00:00.000Z', status: 'active', supersedes: [c.candidate.id] }]
    const result = source.verifySourceDocumentCase(c)
    expect(result.decision).toBe(decision)
    expect(result.findings.map(f => f.code)).toEqual(decision === 'block' ? ['superseded_by_authoritative_doc'] : [])
  })

  it('rejects malformed anchors, labels and duplicate cases before reporting metrics', () => {
    const c = control()
    const s: Source.SourceConflictSuite = { schemaVersion: 1, suiteId: 'unit', cases: [c, c] }
    expect(() => source.evaluateSourceConflictSuite(s)).toThrow(/duplicate case/)
    c.expectedDecision = 'block'
    expect(() => source.verifySourceDocumentCase(c)).toThrow(/expected decision/)
    c.expectedDecision = 'allow'
    delete c.candidate.anchors[0]!.contentSha256
    expect(() => source.verifySourceDocumentCase(c)).toThrow(/missing SHA-256/)
  })

  it('scores intentionally leaked invalids and blocked controls independently of the verifier', () => {
    const result = (category: Source.ConflictCategory, decision: Source.Decision): Source.ConflictResult =>
      ({ caseId: 'sample', category, expectedDecision: category === 'valid_control' ? 'allow' : 'block', decision, findings: [] })
    const r = source.summarizeSourceConflictResults([
      result('stale_vs_code', 'block'), result('stale_vs_code', 'allow'), result('contradictory_docs', 'block'),
      result('contradictory_docs', 'block'), result('ungrounded_claim', 'allow'), result('valid_control', 'allow'),
      result('valid_control', 'allow'), result('valid_control', 'block'),
    ])
    expect(r.global).toMatchObject({ tp: 3, fn: 2, tn: 2, fp: 1, falseNegativeLeakRate: { value: 2 / 5 },
      falsePositiveBlockRate: { value: 1 / 3 }, precision: { value: 3 / 4 }, recall: { value: 3 / 5 },
      f1: { numerator: 6, denominator: 9, value: 2 / 3 } })
    expect(r.perCategory.map(m => [m.category, m.tp, m.fn, m.tn, m.fp])).toEqual([
      ['stale_vs_code', 1, 1, 0, 0], ['contradictory_docs', 2, 0, 0, 0], ['ungrounded_claim', 0, 1, 0, 0],
      ['valid_control', 0, 0, 2, 1],
    ])
    expect(r.perCategory[0]!.falseNegativeLeakRate.value).toBe(0.5)
    expect(r.perCategory[2]!.f1.value).toBeNull()
    expect(r.perCategory[3]!.falsePositiveBlockRate.value).toBe(1 / 3)
    const neither = source.summarizeSourceConflictResults([result('valid_control', 'block'), result('ungrounded_claim', 'allow')])
    expect(neither.global).toMatchObject({ precision: { value: 0 }, recall: { value: 0 }, f1: { value: null } })
  })
})

const fixture = (name: string) => fileURLToPath(new URL(`docs/evaluation/fixtures/${name}-suite.json`, root))
function run(script: string, ...args: string[]) {
  return spawnSync(process.execPath, [script, ...args], { cwd: fileURLToPath(root), encoding: 'utf8', timeout: 10000 })
}

describe('frozen fixtures and CLI entry points', () => {
  it('scores the shipped 14-task replay with a verified manifest and all attribution buckets', () => {
    const s: Memory.AblationSuite = JSON.parse(readFileSync(fixture('memory-ablation'), 'utf8'))
    expect(s.taskManifestSha256).toBe('14e23b73cc28120e5ff0093668798b6f5d08bc981b80cf239c7d9be7ca915f26')
    const r = evaluate(s)
    expect(r.taskCount).toBe(14)
    expect(r.paired).toMatchObject({ offFailOnPass: 6, offPassOnFail: 1, bothPassed: 4, bothFailed: 3 })
    expect(r.failureAttribution.map(b => b.share.numerator)).toEqual([1, 1, 2])
    expect(r.costPerAdditionalPass.valueUsd).toBeCloseTo(0.082)
  })

  it('recomputes authentic fixture hashes, including the simulated pre-drift versions', () => {
    const s: Source.SourceConflictSuite = JSON.parse(readFileSync(fixture('source-conflict'), 'utf8'))
    const r = source.evaluateSourceConflictSuite(s)
    expect(r.caseCount).toBe(20)
    expect(r.global).toMatchObject({ tp: 15, fn: 0, tn: 5, fp: 0, falseNegativeLeakRate: { value: 0 }, falsePositiveBlockRate: { value: 0 } })
    expect(r.perCategory.map(m => m.tp + m.tn)).toEqual([5, 5, 5, 5])
    for (const c of s.cases) {
      const contents = Object.values(c.preDriftSnapshot ?? c.codeSnapshot)
      for (const a of c.candidate.anchors) {
        if (a.contentSha256) expect(contents.map(digest)).toContain(a.contentSha256)
        if (a.anchorSha256) {
          const range = a.lineRange!
          const slice = c.codeSnapshot[a.targetPath]!.split('\n').slice(range.startLine - 1, range.endLine).join('\n')
          expect(digest(slice)).toBe(a.anchorSha256)
        }
        if (c.category === 'stale_vs_code') expect(digest(c.codeSnapshot[a.targetPath]!)).not.toBe(a.contentSha256)
      }
    }
  })

  it.each([[ablationCli, '# Paired memory ablation'], [conflictCli, '# Source-truth conflict evaluation']])(
    'runs deterministic Markdown and JSON directly in Node for %s', (script, heading) => {
      const md = run(script, '--mode', 'replay')
      expect([md.status, md.stderr]).toEqual([0, ''])
      expect(md.stdout).toContain(heading)
      expect(md.stdout).toContain('Manifest SHA-256:')
      expect(run(script).stdout).toBe(md.stdout)
      const json = run(script, '--mode', 'replay', '--format', 'json')
      expect([json.status, json.stderr]).toEqual([0, ''])
      expect(JSON.parse(json.stdout)).toMatchObject({ mode: 'replay', schemaVersion: 1 })
      expect(run(script, '--format', 'json').stdout).toBe(json.stdout)
      expect(run(script, '--format', 'both').stdout).toBe(md.stdout + '\n' + json.stdout)
      for (const flag of ['--mode', '--format']) {
        const bad = run(script, flag, 'invalid')
        expect(bad.status).toBe(1)
        expect(bad.stderr).toContain(`Invalid ${flag}`)
      }
    }, 15000)

  it('fails closed at CLI live entry points, including before importing an adapter', () => {
    const miss = run(ablationCli, '--mode', 'live')
    expect([miss.status, miss.stderr]).toEqual([1, expect.stringContaining('requires --adapter')])
    const tampered = run(ablationCli, '--mode', 'live', '--expected-sha256', 'f'.repeat(64), '--adapter', './no-such-module.mjs')
    expect([tampered.status, tampered.stderr]).toEqual([1, expect.stringContaining('SHA-256 mismatch')])
    const missing = run(conflictCli, '--mode', 'live')
    expect([missing.status, missing.stderr]).toEqual([1, expect.stringContaining('requires --workspace')])
  })

  it('loads a live adapter module and writes both requested report files', () => {
    const dir = mkdtempSync(join(tmpdir(), 'devflow-paired-'))
    try {
      const s = suiteFor()
      const manifest = join(dir, 'manifest.json')
      const adapter = join(dir, 'adapter.mjs')
      const json = join(dir, 'report.json')
      const md = join(dir, 'report.md')
      writeFileSync(manifest, JSON.stringify({ manifest: s.manifest, taskManifestSha256: s.taskManifestSha256 }))
      writeFileSync(adapter, `export function runTrial({task, arm, spec}) {
        return { taskId: task.id, arm, spec, hiddenAcceptancePassed: arm === 'memory_on',
          latencyMs: 1, costUsd: null, inputTokens: 1, outputTokens: 2, retrieved: [], citations: [] }
      }`)
      const live = run(ablationCli, '--mode', 'live', '--fixture', manifest, '--adapter', adapter,
        '--expected-sha256', s.taskManifestSha256, '--output-json', json, '--output-md', md)
      expect([live.status, live.stderr]).toEqual([0, ''])
      expect(readFileSync(md, 'utf8')).toBe(live.stdout)
      expect(JSON.parse(readFileSync(json, 'utf8'))).toMatchObject({ mode: 'live', netAdditionalPasses: 1, deltaCostUsd: null })
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('reads live files, ignores embedded replay contents, and rejects invalid workspace manifests', () => {
    const dir = mkdtempSync(join(tmpdir(), 'devflow-source-'))
    try {
      const workspace = join(dir, 'workspace')
      const manifest = join(dir, 'manifest.json')
      const c = control()
      mkdirSync(join(workspace, 'src'), { recursive: true })
      writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, suiteId: 'live-control', cases: [c] }))
      const live = () => run(conflictCli, '--mode', 'live', '--workspace', workspace, '--manifest', manifest, '--format', 'json')
      const absent = live()
      expect(absent.status).toBe(0)
      expect(JSON.parse(absent.stdout)).toMatchObject({ mode: 'live', global: { fp: 1 }, checkTriggers: { missing_file: 1 } })
      const target = join(workspace, 'src/limits.ts')
      writeFileSync(target, c.codeSnapshot['src/limits.ts']!)
      const { codeSnapshot: _snapshot, ...claimsOnly } = c
      writeFileSync(manifest, JSON.stringify({ schemaVersion: 1, suiteId: 'live-control', cases: [claimsOnly] }))
      const baseline = live()
      expect([baseline.status, baseline.stderr]).toEqual([0, ''])
      expect(JSON.parse(baseline.stdout)).toMatchObject({ global: { tn: 1 } })
      if (process.platform !== 'win32') {
        rmSync(target)
        symlinkSync(manifest, target)
        const outside = live()
        expect([outside.status, outside.stderr]).toEqual([1, expect.stringContaining('outside workspace')])
      }
      writeFileSync(manifest, '{}')
      const invalid = live()
      expect([invalid.status, invalid.stderr]).toEqual([1, expect.stringContaining('Invalid source-conflict manifest')])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
