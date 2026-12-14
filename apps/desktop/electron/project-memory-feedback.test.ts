// @vitest-environment node
import { describe, it, expect } from 'vitest'
import type { ProjectMemoryConfiguration } from '@ai-devflow/shared'
import type { NativeCodingSession } from './native-coding-session'
import {
  passingCitation,
  memoryFeedback,
  validateMemoryCitations,
} from './project-memory-feedback'
import { projectMemoryBindingDigest } from './project-memory-governance'

const config: ProjectMemoryConfiguration = {
  projectId: 'project',
  ownerUserId: 'user',
  bankId: 'private',
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
  endpoint: 'http://localhost:8890',
  encryptedApiKey: null,
  providerId: 'deepseek',
  enabled: true,
}
const now = '2026-02-01T00:00:00Z'
const reference = { id: 'pm-source', contentDigest: 'sha256:' + 'c'.repeat(64), statementDigest: 'b'.repeat(64) }
const session = (verdict = 'failed', memoryRefs: unknown = ['pm-source']) =>
  ({
    id: 'root',
    localProjectId: 'project',
    codingRunId: 'run',
    objectiveVersion: 2,
    status: 'completed',
    binding: {
      context: { requestedBy: 'user' },
      request: { scope: { localProjectId: 'project', userId: 'user' } },
    },
    memoryReads: [
      {
        toolCallId: 'search',
        scopeDigest: projectMemoryBindingDigest(config),
        recalledAt: now,
        references: [reference],
      },
    ],
    toolReceipts: [
      {
        id: 'search',
        name: 'memory_search',
        objectiveVersion: 2,
        status: 'completed',
        effect: 'read',
        result: { status: 'found' },
      },
      {
        id: 'proposal',
        name: 'propose_changeset',
        input: { memoryRefs },
        status: 'completed',
        objectiveVersion: 2,
        effect: 'write',
        result: { revisionId: 'r', digest: 'digest' },
      },
    ],
    revisions: [{ id: 'r', objectiveVersion: 2, digest: 'digest' }],
    independentVerification: { plans: [{ digest: 'plan', objectiveVersion: 2 }] },
    deliveryEvidence: [
      {
        id: 'delivery',
        revisionDigest: 'digest',
        completedAt: now,
        status: verdict === 'passed' ? 'technical_completed' : 'test_failed',
        result: {
          status: verdict,
          independentVerification: {
            status: verdict,
            planDigest: 'plan',
            checkedCriteria: ['criterion'],
            failedCriteria: verdict === 'failed' ? ['criterion'] : [],
          },
        },
      },
    ],
  }) as unknown as NativeCodingSession
describe('bounded memory feedback', () => {
  it('only accepts citations from this objective’s root memory tool', () => {
    const s = session()
    expect(() => validateMemoryCitations(s, ['pm-source'])).not.toThrow()
    for (const input of ['pm-source', ['pm-invented'], ['pm-source', 'pm-source']])
      expect(() => validateMemoryCitations(s, input)).toThrow()
    s.toolReceipts[0]!.objectiveVersion = 1
    expect(() => validateMemoryCitations(s, ['pm-source'])).toThrow()
  })
  it('associates explicit usage with a bound receipt only and never treats passing as promotion', () => {
    expect(memoryFeedback(config, session('passed', []), now)).toEqual(config)
    const approved = memoryFeedback(config, session('passed'), now)
    expect(approved.feedback?.map((entry) => entry.outcome)).toEqual(['passed'])
    expect(approved.reviews).toBeUndefined()
    expect(memoryFeedback(approved, session('passed'), now)).toEqual(approved)
    expect(JSON.stringify(approved.feedback)).not.toMatch(/criterion|private|proposal|prompt|user/)
  })
  it('remembers an association only for unchanged, independently checked citations in this scope', () => {
    const result = memoryFeedback(config, session('passed'), now)
    const match = (c: ProjectMemoryConfiguration) => Boolean(passingCitation(c, 'source', reference.statementDigest))
    expect(match(result)).toBe(true)
    expect(passingCitation(result, 'another', reference.statementDigest)).toBeUndefined()
    expect(passingCitation(result, 'source', 'f'.repeat(64))).toBeUndefined()
    expect(match({ ...result, enabled: false })).toBe(false)
    expect(match({ ...result, evidenceRevision: 'revoked' })).toBe(false)
    expect(match({ ...result, changedMemories: { source: now } })).toBe(false)
    expect(match({ ...result, bankId: 'other' })).toBe(false)
    expect(match({ ...result, ownerUserId: 'different' })).toBe(false)
    expect(match({ ...result, feedback: result.feedback!.map((f) => ({ ...f, outcome: 'failed' })) })).toBe(false)
    expect(match({ ...result, feedback: [{ usage: 'older', recordedAt: now, outcome: 'passed' }] })).toBe(false)
    expect(JSON.stringify(result.feedback)).not.toMatch(/source|project|private|bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/u)
  })
  it('adds a local reminder only for an explicitly cited, reproduced and independently verified revision', () => {
    const check = (c: ProjectMemoryConfiguration) => passingCitation(c, 'source', reference.statementDigest)
    const run = session('passed')
    run.binding!.verifyRegression = true
    run.revisions[0]!.regression = {
      runner: 'node',
      runs: 4,
      controls: 2,
      newTests: 1,
      failedBefore: 1,
      caseDigest: '1'.repeat(64),
      failuresDigest: '2'.repeat(64),
      selectionDigest: '3'.repeat(64),
      commandDigest: '4'.repeat(64),
    }
    const result = memoryFeedback(config, run, now)
    expect(check(result)).toEqual({ citedOnPass: true, regressionOnPass: true })
    expect(JSON.stringify(result.feedback)).not.toContain('1'.repeat(64))
    expect(check({ ...result, changedMemories: { source: now } })).toBeUndefined()
    expect(check(memoryFeedback(config, session('passed'), now))).toEqual({ citedOnPass: true })
    expect(
      check(memoryFeedback(config, { ...run, deliveryEvidence: session('failed').deliveryEvidence }, now)),
    ).toBeUndefined()
    expect(
      check(memoryFeedback(config, { ...run, toolReceipts: session('passed', []).toolReceipts }, now)),
    ).toBeUndefined()
  })
  it('isolates on a failed independent check after the repair loop ends, never during repair or on a broken verifier', () => {
    const s = session()
    s.status = 'ready'
    const inFlight = memoryFeedback(config, s, now)
    expect(inFlight.reviews).toBeUndefined()
    s.status = 'cancelled'
    const done = memoryFeedback(inFlight, s, now)
    expect(done.reviews?.[0]).toMatchObject({
      id: 'source',
      fingerprint: reference.statementDigest,
      state: 'quarantined',
      reason: 'failed_check',
    })
    expect(memoryFeedback(done, s, now)).toEqual(done)
    expect(memoryFeedback(config, session('invalid'), now)).toEqual(config)
    expect(memoryFeedback({ ...config, bankId: 'other' }, session(), now).reviews).toBeUndefined()
    s.independentVerification!.plans = []
    expect(memoryFeedback(config, s, now)).toEqual(config)
  })
})
