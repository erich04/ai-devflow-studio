import { createHash } from 'node:crypto'

export type Arm = 'memory_off' | 'memory_on'
export type EvalMode = 'replay' | 'live'
export interface TrialSpec {
  provider: string
  model: string
  reasoningEffort: string
  thinking: string
  maxCostUsd: number
  maxCalls: number
  maxSteps: number
  maxTokens: number
  maxOutputTokens: number
  timeoutMs: number
}
export interface EvidenceSource { path: string; digest?: string }
export interface AblationTask {
  id: string
  prompt: string
  authorizedSources: EvidenceSource[]
  goldEvidence: string[]
}
export interface AblationManifest {
  schemaVersion: 1
  suiteId: string
  contextTopK: number
  arms: Record<Arm, TrialSpec>
  tasks: AblationTask[]
}
export interface ArmObservation {
  taskId: string
  arm: Arm
  spec: TrialSpec
  hiddenAcceptancePassed: boolean
  latencyMs: number
  inputTokens: number
  outputTokens: number
  costUsd: number | null
  retrieved: EvidenceSource[]
  citations: EvidenceSource[]
}
export interface FrozenAblationSuite {
  manifest: AblationManifest
  taskManifestSha256: string
}
export interface AblationSuite extends FrozenAblationSuite { observations: ArmObservation[] }

const arms = ['memory_off', 'memory_on'] as const
const sha256 = /^[a-f0-9]{64}$/u
const nonempty = (s: unknown): s is string => typeof s === 'string' && s.trim().length > 0
const nonnegative = (n: number) => Number.isFinite(n) && n >= 0
const positiveInt = (n: number) => Number.isSafeInteger(n) && n > 0

function check(ok: unknown, message: string): asserts ok {
  if (!ok) throw new Error(message)
}

function keys(object: unknown, required: string[], optional: string[] = []) {
  check(object && typeof object === 'object' && !Array.isArray(object)
    && required.every(k => Object.hasOwn(object, k))
    && Object.keys(object).every(k => required.includes(k) || optional.includes(k)),
  `Invalid fields (expected ${required.join(', ')})`)
}

// UTF-8 canonical JSON. Sort object keys by UTF-16 code units, preserve array order.
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, v: unknown) => {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v
    return Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))
  })
}

export function computeAblationSuiteDigest(manifest: AblationManifest): string {
  return createHash('sha256').update(canonical(manifest)).digest('hex')
}

function validateSpec(spec: TrialSpec) {
  const labels = ['provider', 'model', 'reasoningEffort', 'thinking'] as const
  const limits = ['maxCalls', 'maxSteps', 'maxTokens', 'maxOutputTokens', 'timeoutMs'] as const
  keys(spec, [...labels, ...limits, 'maxCostUsd'])
  check(labels.every(k => nonempty(spec[k])) && limits.every(k => positiveInt(spec[k]))
    && nonnegative(spec.maxCostUsd), 'Invalid model or budget spec')
}

function validateSources(sources: EvidenceSource[]) {
  check(Array.isArray(sources), 'Expected an array of sources')
  for (const source of sources) {
    keys(source, ['path'], ['digest'])
    check(nonempty(source.path) && (!Object.hasOwn(source, 'digest') ||
      (typeof source.digest === 'string' && sha256.test(source.digest))), 'Invalid source path or digest')
  }
}

export function verifyFrozenAblationSuite(suite: FrozenAblationSuite, expectedTaskManifestSha256?: string) {
  keys(suite, ['manifest', 'taskManifestSha256'], ['observations'])
  const m = suite.manifest
  keys(m, ['schemaVersion', 'suiteId', 'contextTopK', 'arms', 'tasks'])
  check(m.schemaVersion === 1 && nonempty(m.suiteId) && positiveInt(m.contextTopK), 'Invalid ablation manifest')
  keys(m.arms, [...arms])
  for (const arm of arms) validateSpec(m.arms[arm])
  check(canonical(m.arms.memory_off) === canonical(m.arms.memory_on), 'Budget/model spec parity mismatch')
  check(Array.isArray(m.tasks) && m.tasks.length > 0, 'Expected a nonempty task set')
  const ids = new Set<string>()
  for (const task of m.tasks) {
    keys(task, ['id', 'prompt', 'authorizedSources', 'goldEvidence'])
    check(nonempty(task.id) && nonempty(task.prompt) && !ids.has(task.id), `Invalid or duplicate task: ${task.id}`)
    ids.add(task.id)
    validateSources(task.authorizedSources)
    check(new Set(task.authorizedSources.map(s => s.path)).size === task.authorizedSources.length,
      `Duplicate authorized source: ${task.id}`)
    check(Array.isArray(task.goldEvidence) && task.goldEvidence.every(nonempty)
      && new Set(task.goldEvidence).size === task.goldEvidence.length, `Invalid gold evidence: ${task.id}`)
  }
  const digest = computeAblationSuiteDigest(m)
  check(suite.taskManifestSha256 === digest && (expectedTaskManifestSha256 === undefined ||
    expectedTaskManifestSha256 === digest), 'Frozen task manifest SHA-256 mismatch')
  return digest
}

function validateObservation(row: ArmObservation, manifest: AblationManifest) {
  keys(row, ['taskId', 'arm', 'spec', 'hiddenAcceptancePassed', 'latencyMs', 'inputTokens',
    'outputTokens', 'costUsd', 'retrieved', 'citations'])
  check(arms.includes(row.arm), `Unknown observation arm: ${row.arm}`)
  validateSpec(row.spec)
  check(canonical(row.spec) === canonical(manifest.arms[row.arm]), `Observed spec mismatch: ${row.taskId}/${row.arm}`)
  check(typeof row.hiddenAcceptancePassed === 'boolean' && nonnegative(row.latencyMs)
    && (row.costUsd === null || nonnegative(row.costUsd))
    && [row.inputTokens, row.outputTokens].every(n => Number.isSafeInteger(n) && n >= 0),
  `Invalid observation metrics: ${row.taskId}/${row.arm}`)
  validateSources(row.retrieved)
  validateSources(row.citations)
  check(row.arm !== 'memory_off' || row.retrieved.length === 0, `Memory retrieval in OFF arm: ${row.taskId}`)
}

function pairObservations(suite: AblationSuite) {
  const pairs = new Map(suite.manifest.tasks.map(t => [t.id, new Map<Arm, ArmObservation>()]))
  check(Array.isArray(suite.observations), 'Missing observations')
  for (const row of suite.observations) {
    validateObservation(row, suite.manifest)
    const pair = pairs.get(row.taskId)
    check(pair, `Unknown observation: ${row.taskId}/${row.arm}`)
    check(!pair.has(row.arm), `Duplicate observation: ${row.taskId}/${row.arm}`)
    pair.set(row.arm, row)
  }
  return suite.manifest.tasks.map(task => {
    const pair = pairs.get(task.id)!
    const off = pair.get('memory_off')
    const on = pair.get('memory_on')
    check(off && on, `Missing paired observation: ${task.id}`)
    return { task, off, on }
  })
}

export interface Ratio { numerator: number; denominator: number; value: number | null }
function ratio(numerator: number, denominator: number): Ratio {
  return { numerator, denominator, value: denominator === 0 ? null : numerator / denominator }
}

function sum(values: number[]) {
  const result = values.reduce((a, b) => a + b, 0)
  check(Number.isFinite(result), 'Numeric aggregate overflow')
  return result
}

function summarizeArm(rows: ArmObservation[]) {
  const count = rows.length
  const latency = rows.map(r => r.latencyMs).sort((a, b) => a - b)
  const inputTokens = sum(rows.map(r => r.inputTokens))
  const outputTokens = sum(rows.map(r => r.outputTokens))
  const totalTokens = inputTokens + outputTokens
  check(Number.isSafeInteger(totalTokens), 'Token aggregate exceeds safe integer range')
  const knownCosts = rows.flatMap(r => r.costUsd === null ? [] : [r.costUsd])
  const knownCostSubtotalUsd = sum(knownCosts)
  return {
    passRate: ratio(rows.filter(r => r.hiddenAcceptancePassed).length, count),
    latency: {
      p50Ms: latency[Math.ceil(count * 0.5) - 1]!,
      p95Ms: latency[Math.ceil(count * 0.95) - 1]!,
      meanMs: sum(latency) / count,
    },
    tokens: { inputTokens, outputTokens, totalTokens, meanInputTokens: inputTokens / count,
      meanOutputTokens: outputTokens / count, meanTotalTokens: totalTokens / count },
    knownCostSubtotalUsd, unknownCostCount: count - knownCosts.length,
    totalCostUsd: knownCosts.length === count ? knownCostSubtotalUsd : null,
  }
}

function delta<T extends Record<string, number>>(on: T, off: T): Record<keyof T, number> {
  return Object.fromEntries(Object.keys(on).map(k => [k, on[k]! - off[k]!])) as Record<keyof T, number>
}

function scoreEvidence(task: AblationTask, on: ArmObservation, contextTopK: number) {
  const allowed = new Map(task.authorizedSources.map(s => [s.path, s.digest]))
  const gold = new Set(task.goldEvidence)
  function inspect(source: EvidenceSource) {
    if (!allowed.has(source.path)) return 'unauthorized-source'
    const digest = allowed.get(source.path)
    return digest !== undefined && source.digest !== digest ? 'digest-mismatch' : null
  }
  const seen = new Set<string>()
  const retrieved = on.retrieved.map((s, i) => {
    const duplicate = seen.has(s.path)
    seen.add(s.path)
    return { ...s, rank: i + 1, duplicate, illegalReason: inspect(s) }
  })
  const hits = retrieved.filter(s => !s.duplicate && s.illegalReason === null && gold.has(s.path))
  const inContext = new Map(retrieved.filter(s => !s.duplicate && s.illegalReason === null && s.rank <= contextTopK)
    .map(s => [s.path, s.digest]))
  const citations = on.citations.map(s => {
    const contextDigest = inContext.get(s.path)
    const revisionChanged = contextDigest !== undefined && s.digest !== undefined && contextDigest !== s.digest
    const illegalReason = inspect(s) ?? (revisionChanged ? 'digest-mismatch' : null)
    return { ...s, illegalReason, grounded: illegalReason === null && inContext.has(s.path) && gold.has(s.path) }
  })
  const citedGold = citations.filter(c => c.grounded).map(c => c.path)
  const missingGold = task.goldEvidence.filter(path => !inContext.has(path))
  const illegalCitations = citations.filter(s => s.illegalReason !== null).length
  const illegalRetrievals = retrieved.filter(s => s.illegalReason !== null).length
  return {
    retrieved, citations, duplicatePaths: retrieved.filter(s => s.duplicate).map(s => s.path),
    recalledGold: [...inContext.keys()].filter(path => gold.has(path)), missingGold, citedGold,
    recallAt5: ratio(hits.filter(s => s.rank <= 5).length, gold.size),
    reciprocalRank: hits[0] ? 1 / hits[0].rank : 0,
    firstHitRank: hits[0]?.rank ?? null,
    citationAccuracy: ratio(citedGold.length, citations.length),
    illegalSourceRate: ratio(illegalRetrievals + illegalCitations, retrieved.length + citations.length),
  }
}

const buckets = ['missed_retrieval', 'retrieved_unused', 'misapplied'] as const
type Bucket = typeof buckets[number]
function attributeFailure(e: ReturnType<typeof scoreEvidence>): { bucket: Bucket; reason: string } {
  if (e.missingGold.length) return { bucket: 'missed_retrieval', reason: 'required_evidence_missing_from_context' }
  if (e.citations.some(c => c.illegalReason !== null)) return { bucket: 'misapplied', reason: 'illegal_source_cited' }
  if (e.citedGold.length) return { bucket: 'misapplied', reason: 'cited_evidence_but_failed_acceptance' }
  return { bucket: 'retrieved_unused', reason: 'no_required_evidence_cited' }
}

// Exact lower-tail count under Binomial(n, 1/2). Round the dyadic probability
// once, including subnormals, without first converting 2^n to a double.
function twoSidedBinomial(n: number, k: number) {
  if (k === Math.floor(n / 2)) return 1
  let ways = 1n
  let tail = 1n
  for (let i = 1; i <= k; i++) {
    ways = ways * BigInt(n - i + 1) / BigInt(i)
    tail += ways
  }
  const numerator = 2n * tail
  const shift = Math.max(0, numerator.toString(2).length - 53, n - 1074)
  const unit = 1n << BigInt(shift)
  let mantissa = numerator / unit
  const twiceRemainder = 2n * (numerator % unit)
  if (twiceRemainder > unit || (twiceRemainder === unit && mantissa % 2n === 1n)) mantissa++
  return Number(mantissa) * 2 ** (shift - n)
}
function mcnemar(b: number, c: number) {
  const n = b + c
  return { exactTwoSidedP: twoSidedBinomial(n, Math.min(b, c)),
    continuityCorrectedChiSquare: n === 0 ? null : Math.max(0, Math.abs(b - c) - 1) ** 2 / n }
}

function roi(deltaCostUsd: number | null, gain: number) {
  if (deltaCostUsd === null) return { status: 'unknown_cost', valueUsd: null } as const
  if (gain <= 0) return { status: 'no_additional_pass', valueUsd: null } as const
  return { status: deltaCostUsd <= 0 ? 'cost_saving' : 'computed', valueUsd: deltaCostUsd / gain } as const
}

function score(suite: AblationSuite, mode: EvalMode, expected?: string) {
  const manifestSha256 = verifyFrozenAblationSuite(suite, expected)
  const pairs = pairObservations(suite)
  const off = summarizeArm(pairs.map(p => p.off))
  const on = summarizeArm(pairs.map(p => p.on))
  const paired = { bothPassed: 0, offFailOnPass: 0, offPassOnFail: 0, bothFailed: 0 }
  const rows = pairs.map(({ task, on: observedOn, off: observedOff }) => {
    const evidence = scoreEvidence(task, observedOn, suite.manifest.contextTopK)
    const onPassed = observedOn.hiddenAcceptancePassed
    const offPassed = observedOff.hiddenAcceptancePassed
    const outcome = offPassed ? (onPassed ? 'bothPassed' : 'offPassOnFail') : (onPassed ? 'offFailOnPass' : 'bothFailed')
    paired[outcome]++
    return { taskId: task.id, outcome, onPassed, offPassed, evidence, failure: onPassed ? null : attributeFailure(evidence) }
  })
  const pool = (metrics: Ratio[]) => ratio(sum(metrics.map(m => m.numerator)), sum(metrics.map(m => m.denominator)))
  const recalls = rows.map(r => r.evidence.recallAt5)
  const answerable = recalls.flatMap(r => r.value === null ? [] : [r.value])
  const memoryOnFailureCount = paired.offPassOnFail + paired.bothFailed
  const netAdditionalPasses = on.passRate.numerator - off.passRate.numerator
  const deltaCostUsd = on.totalCostUsd === null || off.totalCostUsd === null ? null : on.totalCostUsd - off.totalCostUsd
  return {
    schemaVersion: 1, suiteId: suite.manifest.suiteId, mode, manifestSha256, taskCount: rows.length,
    contextTopK: suite.manifest.contextTopK, arms: { memory_off: off, memory_on: on },
    paired: { ...paired, ...mcnemar(paired.offFailOnPass, paired.offPassOnFail) },
    netAdditionalPasses, netPassRateDelta: on.passRate.value! - off.passRate.value!,
    retrieval: {
      microRecallAt5: pool(recalls), macroRecallAt5: ratio(sum(answerable), answerable.length),
      mrr: ratio(sum(rows.map(r => r.evidence.reciprocalRank)), rows.length),
      citationAccuracy: pool(rows.map(r => r.evidence.citationAccuracy)),
      illegalSourceRate: pool(rows.map(r => r.evidence.illegalSourceRate)),
    },
    memoryOnFailureCount, failureAttribution: buckets.map(bucket => ({
      bucket, share: ratio(rows.filter(r => r.failure?.bucket === bucket).length, memoryOnFailureCount),
    })),
    latencyDelta: delta(on.latency, off.latency), tokensDelta: delta(on.tokens, off.tokens),
    deltaCostUsd, costPerAdditionalPass: roi(deltaCostUsd, netAdditionalPasses), rows,
  }
}
export type AblationReport = ReturnType<typeof score>
export function evaluateMemoryAblationSuite(suite: AblationSuite, expectedTaskManifestSha256?: string) {
  return score(suite, 'replay', expectedTaskManifestSha256)
}

// The adapter is the trusted trial host. It supplies independently checked acceptance
// and measured specs/usage for each trial. Replay labels and gold are never dispatched.
export interface LiveAblationTrial {
  task: Pick<AblationTask, 'id' | 'prompt' | 'authorizedSources'>
  arm: Arm
  spec: TrialSpec
  contextTopK: number
  taskManifestSha256: string
}
export type LiveAdapter = (trial: LiveAblationTrial) => Promise<ArmObservation> | ArmObservation
export async function runMemoryAblationLive(options: {
  suite: FrozenAblationSuite; expectedTaskManifestSha256?: string; adapter?: LiveAdapter
}) {
  const suite = structuredClone(options.suite)
  const digest = verifyFrozenAblationSuite(suite, options.expectedTaskManifestSha256)
  check(typeof options.adapter === 'function', 'Live ablation requires an adapter')
  const observations: ArmObservation[] = []
  for (const { id, prompt, authorizedSources } of suite.manifest.tasks) {
    for (const arm of arms) {
      const trial = structuredClone({ task: { id, prompt, authorizedSources }, arm, spec: suite.manifest.arms[arm],
        contextTopK: suite.manifest.contextTopK, taskManifestSha256: digest })
      const row = await options.adapter(trial)
      check(row?.taskId === id && row.arm === arm, `Live observation does not match trial: ${id}/${arm}`)
      validateObservation(row, suite.manifest)
      observations.push(structuredClone(row))
    }
  }
  return score({ ...suite, observations }, 'live', digest)
}
