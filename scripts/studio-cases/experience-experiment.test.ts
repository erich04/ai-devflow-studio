// @vitest-environment node
import { describe, it, expect } from 'vitest'
import { codingDigest } from '../../apps/desktop/electron/coding-candidate-workspace'
import { codingToolReply as reply } from '../../apps/desktop/electron/native-coding-test-fixture'
import { experienceCases, schedule } from './experience-controls'
import { exerciseMemory, scorePrograms } from './experience-experiment.mts'

it('alternates order and balances both variants of each fixed case and seed', () => {
  const order = schedule()
  expect(order).toHaveLength(16)
  for (const seed of [719, 917])
    for (const scenario of experienceCases) {
      const pair = order.filter((r) => r.seed === seed && r.id === scenario.id)
      expect(pair.map((r) => r.variant).sort()).toEqual(['guided', 'plain'])
    }
  expect(order.filter((row, i) => row.variant === 'guided' && i % 2 === 0)).toHaveLength(4)
})
describe.skipIf(process.platform !== 'darwin')('independent memory controls', () => {
  it.each(experienceCases)(
    'replays the original, the correction and a genuinely failing regression for $id',
    async (c) => {
      const result = await scorePrograms(c, c.corrected, { 'coverage.test.mjs': c.regression })
      expect(result).toMatchObject({ behavior: true, distinguishes: true })
      const unchanged = await scorePrograms(c, c.source, { 'coverage.test.mjs': c.regression })
      expect(unchanged).toMatchObject({ behavior: false, distinguishes: false })
    },
    30000,
  )
  it('rejects vacuous or unexecutable suites even when the product passes', async () => {
    const c = experienceCases[0]!
    for (const body of [
      "import test from 'node:test'; test('vacuous',()=>{})",
      "import assert from 'node:assert/strict'; assert.ok(true)",
      "import './absent.mjs'",
    ]) {
      const result = await scorePrograms(c, c.corrected, { 'coverage.test.mjs': body })
      expect(result).toMatchObject({ behavior: true, distinguishes: false })
    }
  }, 30000)
  it('separates an out-of-plan test request from a failed approved run without logging arguments or granting it', async () => {
    const c = experienceCases[0]!
    let discovered = false,
      drafts = 0
    const result = await exerciseMemory(c, 'guided', async (req) => {
      if (req.nativeOperation?.purpose === 'coding-acceptance-plan') {
        const body = ++drafts === 1 ? "await import('./private-marker.mjs');check(false)" : c.acceptance
        return reply('author-' + drafts, 'submit_independent_checks', {
          checks: [{ criterionId: 'objective', body, baselineExpectation: 'fail' }],
        })
      }
      if (!discovered) {
        discovered = true
        return reply('extra', 'load_tools', { group: 'commands' })
      }
      return reply('manual', 'run_command', {
        executable: 'node',
        args: ['--test', 'private-marker.test.mjs'],
        timeoutMs: 10000,
      })
    })
    expect(result).toMatchObject({
      status: 'waiting_permission',
      delivered: false,
      actions: ['inspect', 'other_test_request'],
      preflights: ['invalid', 'valid'],
      firstWriteStep: null,
      preflightProblems: ['MissingImport'],
      lastCheck: null,
      lastDelivery: null,
      permission: 'command',
    })
    expect(JSON.stringify(result)).not.toContain('private-marker')
  }, 30000)
  it('keeps memory text and ordinary controls identical and counts only approved, replayed deliveries', async () => {
    const c = experienceCases[0]!
    for (const variant of ['guided', 'plain'] as const) {
      let step = 0
      const actions = [
        reply('read', 'read_file', { path: 'feature.mjs' }),
        reply('test', 'write_file', { path: 'race.test.mjs', expectedHash: '', content: c.regression }),
        reply('red', 'run_test_plan', { waitMs: 8000 }),
        reply('fix', 'write_file', {
          path: 'feature.mjs',
          expectedHash: codingDigest(c.source),
          content: c.corrected,
        }),
        reply('check', 'run_test_plan', { waitMs: 8000 }),
        reply('submit', 'propose_changeset', { summary: 'Fix independent loads' }),
      ]
      const result = await exerciseMemory(c, variant, async (req) => {
        if (req.nativeOperation?.purpose === 'coding-acceptance-plan') {
          expect(JSON.stringify(req.messages)).not.toContain(c.incident)
          return reply('author', 'submit_independent_checks', {
            checks: [{ criterionId: 'objective', body: c.acceptance, baselineExpectation: 'fail' }],
          })
        }
        if (step === 0) {
          expect(JSON.stringify(req.messages)).toContain(c.incident)
          expect(JSON.stringify(req.messages).includes('out_of_order')).toBe(variant === 'guided')
        }
        return actions[step++] ?? reply('stop', 'report_blocked', { reason: 'Unexpected call' })
      })
      expect(result).toMatchObject({
        status: 'completed',
        lastCheck: 'passed',
        lastDelivery: 'technical_completed',
        delivered: true,
        behavior: true,
        distinguishes: true,
        verified: true,
        reviewed: 1,
        firstWriteStep: 2,
        preflights: ['valid'],
        actions: ['read_source', 'edit_test', 'run_failed', 'edit_source', 'run_passed', 'submitted'],
        permission: null,
      })
      expect(result.scenario).toBe(variant === 'guided' ? 'out_of_order' : null)
    }
  }, 50000)
})

it('scores only matched pairs with the same approved memory text and rejects duplicate outcomes', async () => {
  const { pairedResults } = await import('./experience-pairs.ts')
  const results = schedule().map((entry, i) => ({
    ...entry,
    promptDigest: 'a'.repeat(64),
    verified: entry.variant === 'guided',
    behavior: true,
    delivered: true,
    distinguishes: entry.variant === 'guided',
    elapsedMs: i + 1,
    wireCalls: 2,
    reviewed: 1,
  }))
  expect(pairedResults(results)).toMatchObject({ pairs: 8, guidedOnly: 8, plainOnly: 0, misses: 0, both: 0 })
  expect(() => pairedResults(results.slice(0, -1))).toThrow()
  expect(() => pairedResults([...results, results[0]!])).toThrow()
  expect(() => pairedResults([{ ...results[0]!, promptDigest: 'b'.repeat(64) }, ...results.slice(1)])).toThrow()
  expect(() =>
    pairedResults([{ ...results[0]!, verified: true, delivered: false }, ...results.slice(1)]),
  ).toThrow()
})

it('withholds credit when the authored suite changes the very code being measured', async () => {
  const c = experienceCases[0]!
  const mutated =
    c.regression +
    "\nimport {appendFileSync} from 'node:fs'; appendFileSync('feature.mjs','\\n// changed by suite')\n"
  const result = await scorePrograms(c, c.corrected, { 'modified.test.mjs': mutated })
  expect(result.behavior).toBe(true)
  expect(result.distinguishes).toBe(false)
}, 30000)
