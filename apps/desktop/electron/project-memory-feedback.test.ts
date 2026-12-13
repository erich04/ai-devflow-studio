// @vitest-environment node
import { describe, it, expect } from 'vitest'
import type { ProjectMemoryConfiguration } from '@ai-devflow/shared'
import type { NativeCodingSession } from './native-coding-session'
import { memoryFeedback, validateMemoryCitations } from './project-memory-feedback'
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
    binding: { context: { requestedBy: 'user' }, request: { scope: { localProjectId: 'project', userId: 'user' } } },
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
