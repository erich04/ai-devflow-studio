import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { comparisonResult, type ObservedSuite } from '../../apps/desktop/electron/native-coding-regression'
import { acceptance, objective } from './trace-contract'
import type { Spend } from './peer-provider.mts'

type Call = {
  trial: string
  stage: 'joined' | 'reviewed' | 'delivered'
  paid: boolean
  status: string
  privatePlans: number
  peak: number
  elapsedMs: number
  children: { role: string; merged: boolean; sourceDigest: string; spend: Spend; tools: string[] }[]
  repair: Spend
  preflight?: 'passed' | 'failed'
  protocol?: { issue: string }[]
  checks?: Record<string, string>
  evidence?: string
  independent?: string
  verdict?: string
  objectiveDigest?: string
  privateCheck?: string
  revision?: string
  impl?: string
  publicTest?: string
  comparison?: string
  observations?: ObservedSuite[]
}
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
export function readHandoffs(name: 'handoff-first' | 'handoff-final' | 'handoff-observed'): Call[] {
  const folder = name === 'handoff-observed' ? '2026-12-13-test-comparison' : '2026-12-13-collaboration'
  const rows: Call[] = readFileSync(
    new URL('../../docs/validation/' + folder + '/' + name + '.jsonl', import.meta.url),
    'utf8',
  )
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  assert.equal(
    rows.map((r) => r.trial).join(''),
    name === 'handoff-first' ? 'NOPQR' : name === 'handoff-observed' ? '12345' : 'TUVWX',
  )
  return rows
}
export function handoffResults(rows: Call[]) {
  assert(rows.length === 5 && new Set(rows.map((r) => r.trial)).size === rows.length)
  let paidCalls = 0,
    estimatedUsd = 0,
    repairs = 0,
    failedPublic = 0,
    completed = 0,
    unselective = 0,
    outputStops = 0
  for (const r of rows) {
    assert(r.paid && r.privatePlans === 1 && r.peak === 2 && r.elapsedMs > 0)
    assert.deepEqual(
      r.children.slice(0, 2).map((c) => c.role),
      ['developer', 'test_author'],
    )
    assert(r.children[0]!.sourceDigest === r.children[1]!.sourceDigest)
    assert(r.children.slice(0, 2).every((c) => c.merged && c.spend.calls > 0))
    for (const stage of [...r.children.map((c) => c.spend), r.repair]) {
      assert(Number.isSafeInteger(stage.calls) && stage.calls >= 0 && stage.calls <= 18 && stage.bytes <= 640 * 1024)
      assert(
        stage.reported === stage.calls &&
          stage.estimatedUsd !== null &&
          stage.estimatedUsd >= 0 &&
          Number.isFinite(stage.estimatedUsd),
      )
      paidCalls += stage.calls
      estimatedUsd += stage.estimatedUsd
    }
    outputStops += r.protocol?.filter((p) => p.issue === 'output_length').length ?? 0
    if (r.preflight === 'failed') failedPublic++
    else assert(r.preflight === 'passed' && !r.repair.calls)
    if (r.stage === 'joined') {
      assert(r.status !== 'completed' && !r.verdict && !r.evidence)
      continue
    }
    if (/^[1-5]$/u.test(r.trial)) {
      assert(r.observations?.length)
      assert.equal(comparisonResult(r.observations).status, r.comparison)
      if (r.stage === 'delivered') assert.equal(r.comparison, 'changed')
    }
    assert.equal(r.objectiveDigest, sha(objective))
    assert.equal(r.privateCheck, sha(acceptance))
    for (const hash of [r.revision, r.impl, r.publicTest]) assert(hash && /^[a-f0-9]{64}$/u.test(hash))
    const reviewer = r.children.at(-1)!
    assert(reviewer.role === 'reviewer' && reviewer.tools.includes('inspect_diff') && reviewer.spend.calls <= 8)
    assert(r.checks)
    if (r.checks.baseline === 'pass') unselective++
    if (r.stage === 'reviewed') {
      assert(!r.evidence && r.status !== 'completed')
      continue
    }
    assert(r.stage === 'delivered' && r.status === 'completed' && r.verdict === 'ready')
    assert.equal(r.evidence, 'technical_completed')
    assert.equal(r.independent, 'passed')
    assert.deepEqual(r.checks, {
      baseline: 'fail',
      reference: 'pass',
      candidate: 'pass',
      losesOpening: 'fail',
      losesOutcome: 'fail',
    })
    completed++
    if (r.preflight === 'failed') {
      assert(r.repair.calls > 0)
      repairs++
    }
  }
  return {
    n: rows.length,
    completed,
    failedPublic,
    repairs,
    unselective,
    paidCalls,
    estimatedUsd,
    ...(rows.every((r) => r.protocol && 'TUVWX'.includes(r.trial)) && { outputStops }),
  }
}
