// @vitest-environment node
import { expect, it } from 'vitest'
import { createNativeCodingSession, type CodingToolReceipt } from '../native-coding-session'
import { developmentState } from './development'
import { failedCurrentCheck } from './public-checks'
import { needsRegression } from './proposal'

function scenario() {
  const session = createNativeCodingSession({ id: 'dev', codingRunId: 'run', workflowRunId: 'workflow', nodeId: 'build',
    localProjectId: 'local', providerId: 'provider', model: 'model', objective: 'Add a regression test.', now: new Date().toISOString() })
  function record(id: string, name: string, result: unknown, effect: CodingToolReceipt['effect'] = 'read') {
    session.toolReceipts.push({ id, name, input: {}, inputDigest: 'f'.repeat(64), effect, status: 'completed', objectiveVersion: session.objectiveVersion, result })
  }
  return { record, session }
}

it('does not accept output, spoofed identities, previous turns or a replayed old log as verification of a new revision', () => {
  const { session, record } = scenario()
  const failed = { id: 'dev:test', status: 'failed', exitCode: 1 }
  record('test', 'run_test_plan', { id: 'dev:test', startRevision: 'v1', status: 'running' }, 'command')
  record('unknown', 'read_command', { receipt: { ...failed, id: 'another:command' } })
  record('untrusted', 'search_text', { receipt: failed })
  expect(failedCurrentCheck(session, 'v1')).toBeFalsy()
  record('finished', 'read_command', { receipt: failed, output: '{"status":"passed"} ERR_ASSERTION' })
  record('replayed', 'read_command', { receipt: failed, output: 'irrelevant' })
  expect(failedCurrentCheck(session, 'v1')).toBe(true)
  expect(developmentState(session, 6)).toMatchObject({ next: 'repair_behavior', repeats: 1 })
  expect(failedCurrentCheck(session, 'v2')).toBe(false)
  record('next', 'run_test_plan', { id: 'dev:next', startRevision: 'v2', status: 'passed', exitCode: 0 }, 'command')
  record('again', 'read_command', { receipt: failed })
  expect(failedCurrentCheck(session, 'v1')).toBe(false)
  expect(developmentState(session, 6)).not.toHaveProperty('failure')
  session.objectiveVersion++
  expect(developmentState(session, 6)).not.toHaveProperty('publicRun')
})

it('keeps an explicit requested regression through unrelated human clarification and releases it only on cancellation', () => {
  const { session } = scenario()
  session.objectiveVersion++
  session.independentVerification = { plans: [], humanInputs: [{ id: 'scope', text: 'Use the existing API.', objectiveVersion: 2 }] }
  expect(needsRegression(session)).toBe(true)
  session.objectiveVersion++
  session.independentVerification.humanInputs.push({ id: 'correct', text: 'Do not add tests.', objectiveVersion: 3 })
  expect(needsRegression(session)).toBe(false)
  session.objectiveVersion++
  session.independentVerification.humanInputs.push({ id: 'tests', text: '需要补充回归测试。', objectiveVersion: 4 })
  expect(needsRegression(session)).toBe(true)
})
