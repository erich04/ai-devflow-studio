// @vitest-environment node
import { expect, it } from 'vitest'
import { boundedContext } from '../native-coding-context-fixture'
import type { CodingToolReceipt } from '../native-coding-session'
import { latestContextFailure } from './public-checks'
import { preserveCodingResults } from './context-priority'

function scenario() {
  const { session } = boundedContext(4, 96000)
  const receipt: CodingToolReceipt = {
    id: 'start',
    name: 'run_test_plan',
    input: {},
    effect: 'command',
    inputDigest: 'c'.repeat(64),
    status: 'completed',
    objectiveVersion: session.objectiveVersion,
  }
  const command = { id: session.id + ':' + receipt.id, planDigest: 'plan' }
  const start = { ...receipt, result: { ...command, status: 'running', exitCode: null } }
  const status = { ...command, status: 'failed', exitCode: 1 }
  const page = {
    ...receipt,
    id: 'r0',
    name: 'read_command',
    input: { id: command.id },
    effect: 'read' as const,
    result: { receipt: status },
  }
  const priority = (...toolReceipts: CodingToolReceipt[]) => latestContextFailure({ ...session, toolReceipts })
  return { start, status, page, session, priority }
}

it('protects the whole failed result group even after a later pass', () => {
  const { start, page, session } = scenario()
  const passed = {
    ...page,
    id: 'r1',
    result: { receipt: { ...page.result.receipt, status: 'passed', exitCode: 0 } },
  }
  session.toolReceipts = [start, page, passed]
  const original = structuredClone(session)
  expect([...preserveCodingResults(session, session.transcript)].sort()).toEqual(['r0', 's0'])
  expect(session).toEqual(original)
  const sibling = session.transcript[2]!
  if (sibling.role !== 'tool') throw Error()
  sibling.content = '页'.repeat(8600)
  expect(preserveCodingResults(session, session.transcript).size).toBe(0)
})

it('retains timeouts and numeric nonzero exits from a saved test or a custom command', () => {
  const { start, status, page, priority } = scenario()
  const timeout = { ...status, status: 'timed_out', exitCode: null }
  const custom = { ...start, name: 'run_command', input: { planIndex: 3 } }
  expect(priority({ ...start, result: timeout })).toBe('start')
  expect(priority(custom, { ...page, result: { receipt: timeout } })).toBe('r0')
  expect(priority(custom, { ...page, result: { receipt: { ...status, status: 'finished', exitCode: 2 } } })).toBe(
    'r0',
  )
  expect(
    priority(custom, { ...page, result: { receipt: { ...status, status: 'finished', exitCode: '2' } } }),
  ).toBeUndefined()
})

it('retains the last visible diagnostic page when another read reaches the end of the same failed log', () => {
  const { start, page, session, priority } = scenario()
  const diagnostic = { ...page, result: { ...page.result, output: 'expected subtotal 13' } }
  const end = { ...page, id: 'r1', result: { ...page.result, output: '' } }
  session.toolReceipts = [start, diagnostic, end]
  expect(priority(start, diagnostic, end)).toBe('r1')
  const keep = (from = 0) => [...preserveCodingResults(session, session.transcript.slice(from))].sort()
  expect(keep()).toEqual(['r0', 's0'])
  expect(keep(4)).toEqual(['r1', 's1'])
  session.toolReceipts[1] = { ...diagnostic, input: { id: 'other' } }
  expect(keep()).toEqual(['r1', 's1'])
  session.toolReceipts[1] = {
    ...diagnostic,
    result: { ...diagnostic.result, receipt: { ...page.result.receipt, planDigest: 'other' } },
  }
  expect(keep()).toEqual(['r1', 's1'])
  session.toolReceipts[1] = diagnostic
  session.toolReceipts[2] = { ...end, result: { ...end.result, output: 'another diagnostic' } }
  expect(keep()).toEqual(['r1', 's1'])
})

it('matches each page to the earlier launch, session, command and plan', () => {
  const { start, page, priority, status } = scenario()
  const other = { ...start, id: 'other', result: { ...start.result, id: 's:other' } }
  expect(priority(start, other, page)).toBe('r0')
  expect(priority(page, start)).toBeUndefined()
  expect(priority(start, { ...page, input: { id: 's:other' } })).toBeUndefined()
  expect(priority(start, { ...page, result: { receipt: { ...status, id: 's:other' } } })).toBeUndefined()
  expect(priority({ ...start, id: 'other' }, page)).toBeUndefined()
  expect(priority({ ...start, result: { ...start.result, planDigest: 'other' } }, page)).toBeUndefined()
  for (const planDigest of ['', undefined, 42]) {
    expect(
      priority(
        { ...start, result: { ...start.result, planDigest } },
        { ...page, result: { receipt: { ...status, planDigest } } },
      ),
    ).toBeUndefined()
  }
})

it('keeps direct errors without trusting pages for a failed or denied launch', () => {
  const { start, page, priority } = scenario()
  for (const flags of [{ denied: true }, { executed: false }])
    expect(priority({ ...start, result: { ...start.result, ...flags } }, page)).toBeUndefined()
  expect(priority({ ...start, error: 'not started' }, page)).toBe('start')
  expect(priority({ ...start, result: { ...start.result, error: 'not started' } }, page)).toBe('start')
  expect(priority(start, page, { ...start, id: 'later', error: 'newer' })).toBe('later')
})

it('ignores log text and nested data on unrelated tools', () => {
  const { start, page, status, priority } = scenario()
  const passed = { ...status, status: 'passed', exitCode: 0 }
  expect(
    priority(start, { ...page, result: { receipt: passed, output: 'failed: assertion error' } }),
  ).toBeUndefined()
  expect(priority(start, { ...page, name: 'read_file' })).toBeUndefined()
  expect(priority({ ...start, name: 'repo_status' }, page)).toBeUndefined()
})

it('bounds raw history before filtering incomplete and older receipts', () => {
  const { start, page, priority } = scenario()
  const stale = Array.from({ length: 95 }, (_, i) => ({ ...page, id: 'old-' + i, objectiveVersion: 0 }))
  expect(priority(start, ...stale.slice(1), page)).toBe('r0')
  expect(priority(start, ...stale, page)).toBeUndefined()
  expect(priority({ ...start, objectiveVersion: 0 }, page)).toBeUndefined()
  expect(priority({ ...start, status: 'unknown' }, page)).toBeUndefined()
  expect(priority(start, { ...page, status: 'started' })).toBeUndefined()
})
