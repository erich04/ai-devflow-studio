// @vitest-environment node
import { readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { CodingCommandRunner } from './coding-command-runner'
import type { NativeConversationRequest } from '@ai-devflow/shared'
import { codingHarnessFixture, codingToolReply } from './native-coding-test-fixture'
import { createLocalStore } from './local-store'
import { createNativeCodingHarness } from './native-coding-harness'
import { mutateNativeCodingSession, updateNativeCodingSession } from './native-coding-session'
import { codingDigest } from './coding-candidate-workspace'

type Fixture = Awaited<ReturnType<typeof codingHarnessFixture>>
const fixtures: Fixture[] = []
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    await fixture.executor.shutdown()
    await fixture.store.close()
    await rm(fixture.root, { recursive: true, force: true })
  }
})

const original = 'export const value = 1\n'
const names = (request: NativeConversationRequest) => request.tools.map(tool => tool.function.name)
const read = (id = 'read') => codingToolReply(id, 'read_file', { path: 'value.ts' })
const edit = (id: string, before: string, after: string) =>
  codingToolReply(id, 'write_file', { path: 'value.ts', content: after, expectedHash: codingDigest(before) })

it('Fast reads then stages the exact edit in two implementation calls and still waits for approval and verification', async () => {
  const requests: NativeConversationRequest[] = []
  const fixed = 'export const value = 2\n'
  const fixture = await codingHarnessFixture(async request => {
    requests.push(request)
    if (requests.length === 1) return read()
    if (requests.length === 2) return edit('edit', original, fixed)
    return codingToolReply('unexpected', 'report_blocked', { reason: 'Expected host review' })
  }, undefined, {}, undefined, { mode: 'fast' })
  fixtures.push(fixture)
  await fixture.authorize()
  await fixture.executor.settled('coding')
  const view = (await fixture.get()).snapshot
  expect(view.policy).toEqual({ mode: 'fast', strategy: 'fast' })
  expect(requests).toHaveLength(2)
  expect(names(requests[0]!)).toContain('read_file')
  expect(names(requests[0]!)).not.toContain('apply_patch')
  // A single partial hunk must not look like the final edit to a short file.
  expect(names(requests[1]!)).toContain('write_file')
  expect(names(requests[1]!)).not.toContain('apply_patch')
  expect(names(requests[1]!)).not.toContain('run_command')
  expect(view.status).toBe('review')
  expect(view.revision?.files[0]?.afterHash).toBe(codingDigest(fixed))
  expect(await readFile(path.join(fixture.delivery, 'value.ts'), 'utf8')).toBe(original)
  const result = await fixture.executor.harness!.command({ protocolVersion: 2, type: 'approve', codingRunId: 'coding',
    commandId: 'approve', expectedVersion: view.version, objectiveVersion: view.objectiveVersion,
    revisionDigest: view.revision!.digest, confirmedCriteria: view.acceptance?.map(item => item.id) ?? [] }, async () => {})
  expect(result.snapshot.status).toBe('completed')
  expect(result.completion?.testEvidence?.status).toBe('passed')
  expect(await readFile(path.join(fixture.delivery, 'value.ts'), 'utf8')).toBe(fixed)
}, 30_000)

it('Auto can request a deeper investigation in the same session without resetting the task or repeating reads', async () => {
  const requests: NativeConversationRequest[] = []
  const fixture = await codingHarnessFixture(async request => {
    requests.push(request)
    if (requests.length === 1) return read()
    if (requests.length === 2) return codingToolReply('investigate', 'request_agent', { reason: 'multi_file' })
    if (requests.length === 3) return edit('patch', original, 'export const value = 4\n')
    return codingToolReply('submit', 'propose_changeset', { summary: 'One shared session' })
  }, undefined, {}, undefined, { mode: 'auto', taskTokens: 45678 })
  fixtures.push(fixture)
  const before = (await fixture.get()).snapshot
  expect(before.policy).toEqual({ mode: 'auto', strategy: 'fast' })
  await fixture.authorize()
  await fixture.executor.settled('coding')
  const view = (await fixture.get()).snapshot
  expect(view.policy).toEqual({ mode: 'auto', strategy: 'agent', escalation: { reason: 'multi_file', step: 3 } })
  expect(view.sessionId).toBe(before.sessionId)
  expect(view.status).toBe('review')
  expect(view.revision?.summary).toBe('One shared session')
  expect(requests).toHaveLength(4)
  expect(names(requests[1]!)).toContain('request_agent')
  expect(names(requests[2]!)).toContain('run_command')
  expect(names(requests[2]!)).not.toContain('request_agent')
  expect(requests[2]!.messages.some(m => m.role === 'tool' && m.tool_call_id === 'read' && m.content.includes('value = 1'))).toBe(true)
  expect(requests[2]!.taskBudget).toMatchObject({ maxTokens: 45678 })
  expect(requests[2]!.taskBudget).toEqual(requests[0]!.taskBudget)
  expect(view.steps).toBe(5) // Four implementation turns and one independent acceptance turn.
  expect(view.cost.inputTokens).toBeGreaterThanOrEqual(40)
  expect(view.requestBudget).toMatchObject({ reportedTokens: 10, measurement: 'generic-estimate-v1', blockedBy: null })
  expect(view.requestBudget!.tokens).toBeGreaterThan(10)
  expect(JSON.stringify(view.requestBudget)).not.toContain('value.ts')
  expect(view.permissionPolicy?.mode).toBe('ask')
}, 30_000)

it.each(['fast', 'auto'] as const)('%s bounds blind searches even when the model never asks to change strategy', async mode => {
  const requests: NativeConversationRequest[] = []
  const fixture = await codingHarnessFixture(async request => {
    requests.push(request)
    if (requests.length <= 2) return codingToolReply('search-' + requests.length, 'search_text', { query: 'absent' + requests.length })
    return codingToolReply('blocked', 'report_blocked', { reason: 'Required source absent' })
  }, undefined, {}, undefined, { mode })
  fixtures.push(fixture)
  await fixture.authorize()
  await fixture.executor.settled('coding')
  const view = (await fixture.get()).snapshot
  expect(view.status).toBe('paused')
  if (mode === 'fast') {
    expect(requests).toHaveLength(2)
    expect(view.pauseReason).toBe('fast_investigation_limit')
    expect(view.policy).toEqual({ mode, strategy: 'fast' })
  } else {
    expect(names(requests[2]!)).toContain('run_command')
    expect(view.policy).toEqual({ mode, strategy: 'agent', escalation: { step: 3, reason: 'investigation_limit' } })
    expect(view.pauseReason).toBe('Required source absent')
  }
}, 20_000)

async function approve(fixture: Fixture, number: number) {
  const view = (await fixture.get()).snapshot
  expect(view.status, view.pauseReason).toBe('review')
  return fixture.executor.harness!.command({ protocolVersion: 2, type: 'approve', codingRunId: 'coding',
    commandId: 'approve-' + number, expectedVersion: view.version, objectiveVersion: view.objectiveVersion,
    revisionDigest: view.revision!.digest, confirmedCriteria: view.acceptance?.map(item => item.id) ?? [] }, async () => {})
}

it.each(['auto', 'fast'] as const)('%s keeps the failed tests and the edited candidate across a bounded repair', async mode => {
  const requests: NativeConversationRequest[] = []
  const second = 'export const value = 2\n', third = 'export const value = 3\n', fixed = 'export const value = 4\n'
  const fixture = await codingHarnessFixture(async request => {
    requests.push(request)
    switch (requests.length) {
      case 1: return read()
      case 2: return edit('first', original, second)
      case 3: return edit('repair', second, third)
      case 4: return read('reread')
      case 5: return edit('final', third, fixed)
      default: return codingToolReply('submit', 'propose_changeset', { summary: 'Repaired' })
    }
  }, 'node check.cjs', {}, undefined, { mode, baselineFiles: {
    'check.cjs': "if (!require('node:fs').readFileSync('value.ts', 'utf8').includes('value = 4')) throw Error('must be four')",
  } })
  fixtures.push(fixture)
  await fixture.authorize()
  await fixture.executor.settled('coding')
  await approve(fixture, 1)
  await fixture.executor.settled('coding')
  const repaired = (await fixture.get()).snapshot
  expect(repaired.policy?.strategy).toBe('fast')
  expect(repaired.pauseReason).toBeUndefined()
  expect(repaired.revision?.files[0]?.afterHash).toBe(codingDigest(third))
  expect(requests[2]!.messages.some(m => m.role === 'user' && m.content?.includes('test_failed'))).toBe(true)
  await approve(fixture, 2)
  await fixture.executor.settled('coding')
  const next = (await fixture.get()).snapshot
  expect(await readFile(path.join(fixture.delivery, 'value.ts'), 'utf8')).toBe(original)
  expect(next.evidence.filter(item => item.status === 'test_failed')).toHaveLength(2)
  if (mode === 'fast') {
    expect(next.status).toBe('paused')
    expect(next.pauseReason).toBe('fast_repair_limit')
    expect(next.independentVerification).toMatchObject({ repairRounds: 1, repairLimit: 1 })
    expect(requests).toHaveLength(3)
    return
  }
  expect(next.policy).toEqual({ mode: 'auto', strategy: 'agent', escalation: { reason: 'repair_limit', step: 4 } })
  expect(names(requests[3]!)).toContain('run_command')
  expect(requests[3]!.messages.filter(m => m.role === 'user' && m.content?.includes('test_failed'))).toHaveLength(2)
  expect(requests[4]!.messages.some(m => m.role === 'tool' && m.tool_call_id === 'reread' && m.content.includes('value = 3'))).toBe(true)
  const completed = await approve(fixture, 3)
  expect(completed.snapshot.status).toBe('completed')
  expect(completed.snapshot.pauseReason).toBeUndefined()
  expect(await readFile(path.join(fixture.delivery, 'value.ts'), 'utf8')).toBe(fixed)
}, 30_000)

it('Auto escalates after reading two distinct sources before a partial change can be frozen', async () => {
  const seen: NativeConversationRequest[] = []
  const fixture = await codingHarnessFixture(async request => {
    seen.push(request)
    if (seen.length === 1) {
      const batch = read()
      batch.toolCalls.push(codingToolReply('read-second', 'read_file', { path: 'other.ts' }).toolCalls[0]!)
      return batch
    }
    if (seen.length === 2) return edit('first', original, 'export const value = 2\n')
    if (seen.length === 3) return codingToolReply('second', 'apply_patch', {
      path: 'other.ts', before: 'one', after: 'two', expectedHash: codingDigest('one'),
    })
    return codingToolReply('submit', 'propose_changeset', { summary: 'Both files' })
  }, undefined, {}, undefined, { mode: 'auto', baselineFiles: { 'other.ts': 'one' } })
  fixtures.push(fixture)
  await fixture.authorize()
  await fixture.executor.settled('coding')
  const view = (await fixture.get()).snapshot
  expect(view.policy?.escalation).toEqual({ reason: 'multiple_sources', step: 2 })
  expect(view.status).toBe('review')
  expect(view.revision?.files.map(item => item.path).sort()).toEqual(['other.ts', 'value.ts'])
  expect(seen[1]!.messages.filter(m => m.role === 'tool')).toHaveLength(2)
  expect(names(seen[1]!)).toContain('propose_changeset')
}, 20_000)

it('does not offer a Fast syntax error for approval and continues from the actual changed bytes in Auto', async () => {
  let calls = 0
  const bad = 'export const value = \n'
  const fixture = await codingHarnessFixture(async request => {
    if (++calls === 1) return read()
    if (calls === 2) return edit('broken', original, bad)
    if (calls === 3 && names(request).includes('propose_changeset')) return edit('fixed', bad, 'export const value = 2\n')
    return codingToolReply('submit', 'propose_changeset', { summary: 'Corrected syntax' })
  }, undefined, {}, undefined, { mode: 'auto' })
  fixtures.push(fixture)
  await fixture.authorize()
  await fixture.executor.settled('coding')
  const view = (await fixture.get()).snapshot
  expect(view.policy?.escalation?.reason).toBe('edit_failed')
  expect(view.revision?.summary).toBe('Corrected syntax')
  expect(view.revision?.files[0]?.afterHash).toBe(codingDigest('export const value = 2\n'))
  expect(view.messages.some(m => m.role === 'tool' && m.text.includes('syntax_error'))).toBe(true)
}, 20_000)

async function reopen(f: Fixture) {
  await f.executor.shutdown()
  await f.store.close()
  f.store = await createLocalStore({ dbPath: path.join(f.root, 'local.sqlite') })
  // A different default for new work cannot switch a persisted session.
  f.executor = createNativeCodingHarness({ store: f.store, mode: 'agent', provider: f.provider, root: path.join(f.root, 'harness'), configVersion: 1 })
  f.get = (codingRunId = 'coding') => f.executor.harness!.command({ type: 'get', codingRunId, protocolVersion: 2 }, async () => {})
  const saved = (await f.store.listCodingAgentRuns()).find(run => run.id === 'coding')!
  await f.executor.harness!.recover(saved, async () => {})
}

it.each(['approved', 'rejected'] as const)('restores a pending test-input permission before Fast submission after restart (%s)', async decision => {
  const file = 'contract.test.cjs', content = 'exports.value = 1\n'
  let calls = 0
  const f = await codingHarnessFixture(async () => {
    if (++calls === 1) return codingToolReply('read-test', 'read_file', { path: file })
    if (calls === 2) return codingToolReply('edit-test', 'write_file', { path: file, expectedHash: codingDigest(content), content: content + '// note\n' })
    return codingToolReply('blocked', 'report_blocked', { reason: 'Test-input permission denied' })
  }, undefined, {}, undefined, { mode: 'auto', baselineFiles: { [file]: content } })
  fixtures.push(f)
  await f.authorize()
  await f.executor.settled('coding')
  const waiting = (await f.get()).snapshot
  expect(waiting.status).toBe('waiting_permission')
  expect(waiting.revision).toBeUndefined()
  await reopen(f)
  const restored = (await f.get()).snapshot
  expect(restored.policy).toEqual({ mode: 'auto', strategy: 'fast' })
  expect(restored.permission?.id).toBe(waiting.permission!.id)
  await f.executor.harness!.command({ type: 'permission', protocolVersion: 2, codingRunId: 'coding', commandId: 'decide',
    expectedVersion: restored.version, permissionId: restored.permission!.id, decision }, async () => {})
  await f.executor.settled('coding')
  const view = (await f.get()).snapshot
  expect(await readFile(path.join(f.delivery, file), 'utf8')).toBe(content)
  expect(view.policy?.strategy).toBe('fast')
  if (decision === 'approved') {
    expect(view.status, view.pauseReason).toBe('review')
    expect(view.revision?.files[0]?.path).toBe(file)
    expect(calls).toBe(2)
  } else {
    expect(view.status).toBe('paused')
    expect(view.revision).toBeUndefined()
  }
  expect(view.diagnostics?.uncertainTotal).toBe(0)
}, 25_000)

it('preserves a step limit and the upgraded strategy through pause, restart and cancellation', async () => {
  let calls = 0
  const f = await codingHarnessFixture(async () => {
    if (++calls === 1) return codingToolReply('tools', 'request_agent', { reason: 'needs_tools' })
    return codingToolReply('unexpected', 'report_blocked', { reason: 'Limit was reset' })
  }, undefined, {}, undefined, { mode: 'auto' })
  fixtures.push(f)
  await mutateNativeCodingSession(f.store, 'native-coding', draft => { draft.limits.maxSteps = 2 })
  await f.authorize()
  await f.executor.settled('coding')
  const limited = (await f.get()).snapshot
  expect(limited.pauseReason).toBe('task_limit')
  expect(limited.policy?.escalation?.reason).toBe('needs_tools')
  await reopen(f)
  const view = (await f.get()).snapshot
  expect(view.policy).toEqual(limited.policy)
  expect(view.steps).toBe(2)
  expect(view.limits?.maxSteps).toBe(2)
  const restored = (await f.store.getNativeCodingSession(view.sessionId))!
  expect(() => updateNativeCodingSession(restored, restored.updatedAt, draft => { delete draft.escalation })).toThrow(/escalation is immutable/)
  expect(() => updateNativeCodingSession(restored, restored.updatedAt, draft => {
    delete draft.attempts.find(attempt => attempt.fastTurn)!.fastTurn
  })).toThrow(/Fast decision is immutable/)
  const cancelled = await f.executor.harness!.command({ type: 'cancel', protocolVersion: 2, codingRunId: 'coding',
    commandId: 'stop', expectedVersion: view.version }, async () => {})
  expect(cancelled.snapshot.status).toBe('cancelled')
  expect(calls).toBe(1)
}, 25_000)

it('supersedes the pending Fast review without replay or a phantom operation when the user changes scope', async () => {
  const file = 'old.test.cjs', source = 'exports.answer = 1\n'
  let calls = 0
  const f = await codingHarnessFixture(async () => {
    if (++calls === 1) return codingToolReply('read-test', 'read_file', { path: file })
    if (calls === 2) return codingToolReply('edit-test', 'write_file', { path: file, expectedHash: codingDigest(source), content: source + '// proposed\n' })
    return codingToolReply('stop', 'report_blocked', { reason: 'New scope requires confirmation' })
  }, undefined, {}, undefined, { mode: 'auto', baselineFiles: { [file]: source } })
  fixtures.push(f)
  await f.authorize()
  await f.executor.settled('coding')
  const before = (await f.get()).snapshot
  expect(before.status).toBe('waiting_permission')
  await f.executor.harness!.command({ type: 'steer', protocolVersion: 2, codingRunId: 'coding', commandId: 'new-scope',
    expectedVersion: before.version, text: 'Do not change existing tests. Stop for confirmation.' }, async () => {})
  await f.executor.settled('coding')
  const after = (await f.get()).snapshot
  expect(after.objectiveVersion).toBe(before.objectiveVersion + 1)
  expect(after.status).toBe('paused')
  expect(after.permission).toBeUndefined()
  expect(after.revision).toBeUndefined()
  expect(after.diagnostics?.uncertainTotal).toBe(0)
  expect(await readFile(path.join(f.delivery, file), 'utf8')).toBe(source)
}, 25_000)

it('requires a new command permission after escalation and never runs a denied command', async () => {
  let calls = 0
  const f = await codingHarnessFixture(async () => {
    if (++calls === 1) return codingToolReply('more', 'request_agent', { reason: 'needs_tools' })
    if (calls === 2) return codingToolReply('cmd', 'run_command', { executable: 'node', args: ['--version'], timeoutMs: 10000 })
    return codingToolReply('stop', 'report_blocked', { reason: 'Permission denied' })
  }, undefined, {}, undefined, { mode: 'auto' })
  fixtures.push(f)
  await f.authorize()
  await f.executor.settled('coding')
  const waiting = (await f.get()).snapshot
  expect(waiting.policy?.strategy).toBe('agent')
  expect(waiting.status).toBe('waiting_permission')
  expect(waiting.permission?.details).toContain('--version')
  await f.executor.harness!.command({ type: 'permission', permissionId: waiting.permission!.id, decision: 'rejected',
    protocolVersion: 2, commandId: 'deny', codingRunId: 'coding', expectedVersion: waiting.version }, async () => {})
  await f.executor.settled('coding')
  const after = (await f.get()).snapshot
  expect(after.status).toBe('paused')
  expect(after.messages.some(m => m.role === 'tool' && m.text.includes('Human rejected'))).toBe(true)
  expect(after.permissionPolicy).toMatchObject({ mode: 'ask', humanPrompts: 1, automaticDecisions: 0 })
  expect(after.revision).toBeUndefined()
}, 20_000)

it('keeps a paged source out of full-file writes and preserves the unseen tail', async () => {
  const source = 'export const value = 1\n' + '// unseen\n'.repeat(200)
  const requests: NativeConversationRequest[] = []
  const f = await codingHarnessFixture(async request => {
    requests.push(request)
    if (requests.length === 1) return read()
    return codingToolReply('patch', 'apply_patch', { path: 'value.ts', expectedHash: codingDigest(source), before: 'value = 1', after: 'value = 2' })
  }, undefined, {}, undefined, { mode: 'fast', baselineFiles: { 'value.ts': source } })
  fixtures.push(f)
  await f.authorize()
  await f.executor.settled('coding')
  expect(names(requests[1]!)).not.toContain('write_file')
  expect(names(requests[1]!)).toContain('apply_patch')
  const view = (await f.get()).snapshot
  expect(view.status).toBe('review')
  expect(view.revision?.files[0]?.afterHash).toBe(codingDigest(source.replace('value = 1', 'value = 2')))
}, 20_000)

it('rejects mixed promotion and read requests atomically and reserves host IDs after promotion', async () => {
  let calls = 0
  const fixture = await codingHarnessFixture(async () => {
    if (++calls === 1) {
      const batch = read('mixed')
      batch.toolCalls.push(codingToolReply('also', 'request_agent', { reason: 'needs_tools' }).toolCalls[0]!)
      return batch
    }
    if (calls === 2) return codingToolReply('alone', 'request_agent', { reason: 'needs_tools' })
    if (calls === 3) return read('fast-review-' + codingDigest('reserved'))
    return codingToolReply('blocked', 'report_blocked', { reason: 'Stop at the test boundary' })
  }, undefined, {}, undefined, { mode: 'auto' })
  fixtures.push(fixture)
  await fixture.authorize()
  await fixture.executor.settled('coding')
  const view = (await fixture.get()).snapshot
  expect(view.policy?.escalation).toEqual({ step: 3, reason: 'needs_tools' })
  const replies = view.messages.filter(message => message.role === 'tool').map(message => message.text)
  expect(replies.filter(text => text.includes('must be called alone'))).toHaveLength(2)
  expect(replies.some(text => text.includes('Reserved host operation ID'))).toBe(true)
  expect(replies.join(' ')).not.toContain(codingDigest(original))
}, 20_000)

it('returns a sanitized validation error for a malformed Fast edit without passing raw JSON to the transcript error', async () => {
  let calls = 0
  const fixture = await codingHarnessFixture(async () => {
    if (++calls === 1) return read()
    if (calls === 2) {
      const invalid = edit('broken', original, 'invalid')
      invalid.toolCalls[0]!.function.arguments = 'bad_raw_json'
      return invalid
    }
    return codingToolReply('blocked', 'report_blocked', { reason: 'No further edit' })
  }, undefined, {}, undefined, { mode: 'fast' })
  fixtures.push(fixture)
  await fixture.authorize()
  await fixture.executor.settled('coding')
  const view = (await fixture.get()).snapshot
  expect(view.revision).toBeUndefined()
  const replies = view.messages.filter(message => message.role === 'tool').map(message => message.text).join(' ')
  expect(replies).toContain('write_file arguments must be valid JSON')
  expect(replies).not.toContain('bad_raw_json')
}, 20_000)

it('counts only editable text reads and keeps a binary probe out of Auto promotion and patch tools', async () => {
  const requests: NativeConversationRequest[] = []
  const f = await codingHarnessFixture(async request => {
    requests.push(request)
    if (requests.length === 1) return codingToolReply('binary', 'read_file', { path: 'data.bin' })
    if (requests.length === 2) return read()
    if (requests.length === 3) return edit('value', original, 'export const value = 2\n')
    return codingToolReply('blocked', 'report_blocked', { reason: 'No extra reads required' })
  }, undefined, {}, undefined, { mode: 'auto', baselineFiles: { 'data.bin': 'a\0b' } })
  fixtures.push(f)
  await f.authorize()
  await f.executor.settled('coding')
  const view = (await f.get()).snapshot
  expect(requests[1]!.messages.some(m => m.role === 'tool' && m.content.includes('"binary":true'))).toBe(true)
  expect(names(requests[1]!)).not.toContain('apply_patch')
  expect(names(requests[2]!)).not.toContain('run_command')
  expect(view.policy).toEqual({ mode: 'auto', strategy: 'fast' })
  expect(view.status).toBe('review')
  expect(view.revision?.files.map(file => file.path)).toEqual(['value.ts'])
}, 20_000)


it.each(['resume', 'drift'])(
  'checks the exact Fast revision before re-approval and keeps its one repair (%s)',
  async (flow) => {
    const { f, requests, fixed, digest: revision } = await fastReviewFixture(
      "node -e \"process.exit(require('fs').readFileSync('value.ts','utf8').includes('= 3')?0:1)\"",
    )
    const wait = CodingCommandRunner.prototype.wait
    const spy = vi.spyOn(CodingCommandRunner.prototype, 'wait').mockImplementation(async function (
      this: CodingCommandRunner,
      id,
    ) {
      const receipt = await wait.call(this, id)
      if (id.endsWith(':verify:approve-1')) return { ...receipt, status: 'timed_out' as const, exitCode: null }
      if (id.endsWith(':verify:approve-2')) return { ...receipt, status: 'cancelled' as const, exitCode: null }
      return receipt
    })
    try {
      for (const n of [1, 2]) {
        await approve(f, n)
        await f.executor.settled('coding')
        if (n === 1) {
          // Earlier versions identified the interrupted revision by its receipt.
          await mutateNativeCodingSession(f.store, 'native-coding', (draft) => { delete draft.reviewOnResume })
        }
        const paused = (await f.get()).snapshot
        expect(paused).toMatchObject({ status: 'paused', pauseReason: 'fast_verification_interrupted' })
        expect(paused.independentVerification?.repairRounds).toBe(0)
        expect(requests).toHaveLength(2)
        expect(await readFile(path.join(f.delivery, 'value.ts'), 'utf8')).toBe(original)
        const drift = flow === 'drift' && n === 2
        if (drift) await writeFile(path.join(f.delivery, 'value.ts'), '// user edit')
        const retried = await f.executor.harness!.command(
          {
            type: 'resume',
            protocolVersion: 2,
            codingRunId: 'coding',
            commandId: 'review-' + n,
            expectedVersion: paused.version,
          },
          async () => {},
        )
        if (drift) {
          expect(retried.snapshot.status).toBe('delivery_conflict')
          expect(requests).toHaveLength(2)
          expect(await readFile(path.join(f.delivery, 'value.ts'), 'utf8')).toBe('// user edit')
          return
        }
        expect(retried.snapshot.status).toBe('review')
        expect(retried.snapshot.revision?.digest).toBe(revision)
        expect(requests).toHaveLength(2)
        expect(await readFile(path.join(f.delivery, 'value.ts'), 'utf8')).toBe(original)
      }
    } finally {
      spy.mockRestore()
    }
    await approve(f, 3)
    await f.executor.settled('coding')
    const repaired = (await f.get()).snapshot
    expect(repaired.status).toBe('review')
    expect(repaired.revision?.digest).not.toBe(revision)
    expect(repaired.independentVerification?.repairRounds).toBe(1)
    expect(requests).toHaveLength(3)
    const accepted = await approve(f, 4)
    expect(accepted.snapshot.status).toBe('completed')
    expect(await readFile(path.join(f.delivery, 'value.ts'), 'utf8')).toBe(fixed)
  },
  30_000,
)


type RecoveryAction = 'pause' | 'resume' | 'renew_authorization'
async function recoveryCommand(f: Fixture, type: RecoveryAction, id: string = type) {
  const { version } = (await f.get()).snapshot
  return f.executor.harness!.command(
    { protocolVersion: 2, codingRunId: 'coding', commandId: id, expectedVersion: version, type },
    async () => {},
  )
}

async function fastReviewFixture(command?: string) {
  const first = 'export const value = 2\n'
  const fixed = 'export const value = 3\n'
  const requests: NativeConversationRequest[] = []
  const f = await codingHarnessFixture(
    async (request) => {
      requests.push(request)
      if (requests.length === 1) return read()
      if (requests.length === 2) return edit('edit', original, first)
      if (requests.length === 3) return edit('repair', first, fixed)
      return codingToolReply('done', 'report_blocked', { reason: 'Unexpected request' })
    },
    command,
    {},
    undefined,
    { mode: 'fast' },
  )
  fixtures.push(f)
  await f.authorize()
  await f.executor.settled('coding')
  const view = (await f.get()).snapshot
  expect(view.status).toBe('review')
  const expire = async () => {
    await mutateNativeCodingSession(f.store, 'native-coding', (session) => {
      session.binding!.authorizationExpiresAt = new Date(0).toISOString()
    })
  }
  return { f, first, fixed, requests, expire, digest: view.revision!.digest }
}

it('delivers a human revision note in the very next Fast request and never replays it on a new revision', async () => {
  const { f, requests, digest } = await fastReviewFixture()
  const { snapshot: before } = await f.get()
  const feedback = 'value.ts · 新版第 1 行，请把输出调整为 3。'
  const reject = {
    protocolVersion: 2 as const, type: 'reject' as const, codingRunId: 'coding', commandId: 'reject-with-opinion',
    expectedVersion: before.version, objectiveVersion: before.objectiveVersion, revisionDigest: digest, feedback,
  }
  await expect(f.executor.harness!.command({ ...reject, revisionDigest: 'd'.repeat(64) }, async () => {})).rejects.toThrow()
  expect(requests).toHaveLength(2)
  await f.executor.harness!.command(reject, async () => {})
  await f.executor.settled('coding')
  const { snapshot: after } = await f.get()
  expect(after.status).toBe('review')
  expect(after.revision?.digest).not.toBe(digest)
  expect(after.execution?.authorizationExpiresAt).toMatch(/^\d{4}-/u)
  expect(after.revision?.files[0]).toMatchObject({ path: 'value.ts', numbered: true, changedSinceLastReview: true, newLines: { added: [1], removed: [] } })
  expect(requests).toHaveLength(3)
  expect(requests[2]!.messages.filter(m => m.role === 'user' && m.content?.includes(feedback))).toHaveLength(1)
  await f.executor.harness!.command(reject, async () => {})
  await f.executor.settled('coding')
  expect(requests).toHaveLength(3)
  expect(await readFile(path.join(f.delivery, 'value.ts'), 'utf8')).toBe(original)
}, 30000)

async function waitForVerification(f: Fixture) {
  await expect.poll(async () => {
    const session = await f.store.getNativeCodingSession('native-coding')
    return session?.activity.some((entry) => entry.unitId.endsWith(':verify:approve-1') && !entry.endedAt)
  }, { timeout: 8000 }).toBe(true)
}

it('pauses a real verification process and rejects the restored revision for a single Fast repair', async () => {
  const { f, first, fixed, requests, digest } = await fastReviewFixture(
    "node -e \"if(require('fs').readFileSync('value.ts','utf8').includes('= 2'))setTimeout(()=>{},30000)\"",
  )
  const verifying = approve(f, 1)
  await waitForVerification(f)
  expect(await readFile(path.join(f.delivery, 'value.ts'), 'utf8')).toBe(first)
  const [paused] = await Promise.all([recoveryCommand(f, 'pause'), verifying])
  expect(paused.snapshot).toMatchObject({ status: 'paused', pauseReason: 'fast_verification_interrupted' })
  expect(paused.snapshot.independentVerification?.repairRounds).toBe(0)
  expect(await readFile(path.join(f.delivery, 'value.ts'), 'utf8')).toBe(original)
  await reopen(f)
  const { snapshot: review } = await recoveryCommand(f, 'resume')
  expect(review.status).toBe('review')
  expect(review.revision?.digest).toBe(digest)
  expect(requests).toHaveLength(2)
  await f.executor.harness!.command({
    protocolVersion: 2, type: 'reject', codingRunId: 'coding', commandId: 'reject-first',
    expectedVersion: review.version, objectiveVersion: review.objectiveVersion, revisionDigest: digest,
  }, async () => {})
  await f.executor.settled('coding')
  const repaired = (await f.get()).snapshot
  expect(repaired.status, repaired.pauseReason).toBe('review')
  expect(requests).toHaveLength(3)
  expect(repaired.revision?.digest).not.toBe(digest)
  expect((await approve(f, 2)).snapshot.status).toBe('completed')
  expect(await readFile(path.join(f.delivery,'value.ts'), 'utf8')).toBe(fixed)
}, 30000)

it.each(['expire at resume', 'expire at approval', 'steer', 'reject'])(
  'resolves a pending Fast verification without reusing the old approval (%s)',
  async flow => {
    const { f, requests, expire, digest } = await fastReviewFixture()
    const wait = CodingCommandRunner.prototype.wait
    const stopped = vi.spyOn(CodingCommandRunner.prototype, 'wait').mockImplementationOnce(async function (
      this: CodingCommandRunner, id,
    ) {
      return { ...await wait.call(this, id), status: 'timed_out' as const, exitCode: null }
    })
    try {
      expect((await approve(f, 1)).snapshot.pauseReason).toBe('fast_verification_interrupted')
    } finally {
      stopped.mockRestore()
    }
    const command = (type: RecoveryAction, id: string) => recoveryCommand(f, type, id)
    const interrupted = (await f.get()).snapshot
    if (flow === 'steer') {
      await f.executor.harness!.command({
        protocolVersion: 2, type: 'steer', codingRunId: 'coding', commandId: 'changed',
        expectedVersion: interrupted.version, text: 'The new target value must be three.',
      }, async () => {})
      await f.executor.settled('coding')
      await command('resume', 'after-steer')
      await f.executor.settled('coding')
      const next = (await f.get()).snapshot
      expect(next.status).not.toBe('delivery_conflict')
      expect(next.objectiveVersion).toBe(interrupted.objectiveVersion + 1)
      expect(next.revision?.digest).not.toBe(digest)
      expect(await readFile(path.join(f.delivery, 'value.ts'), 'utf8')).toBe(original)
      return
    }
    if (flow === 'reject') {
      const { snapshot } = await command('resume', 'retry')
      await f.executor.harness!.command({
        protocolVersion: 2, type: 'reject', codingRunId: 'coding', commandId: 'reject-retry',
        expectedVersion: snapshot.version, objectiveVersion: snapshot.objectiveVersion, revisionDigest: digest,
      }, async () => {})
      await f.executor.settled('coding')
      const repaired = (await f.get()).snapshot
      expect(repaired.status, repaired.pauseReason).toBe('review')
      expect(requests).toHaveLength(3)
      expect(repaired.revision?.digest).not.toBe(digest)
      return
    }
    if (flow === 'expire at approval') expect((await command('resume', 'first-review')).snapshot.status).toBe('review')
    await expire()
    const refused = flow === 'expire at approval' ? await approve(f, 2) : await command('resume', 'expired')
    expect(refused.snapshot).toMatchObject({status:'paused', pauseReason:'authorization_expired'})
    expect(await readFile(path.join(f.delivery, 'value.ts'), 'utf8')).toBe(original)
    expect((await f.store.getNativeCodingSession('native-coding'))!.deliveryEvidence).toHaveLength(1)
    await reopen(f)
    await command('renew_authorization', 'renew')
    const renewed = await command('resume', 'after-renew')
    expect(renewed.snapshot.status).toBe('review')
    expect(renewed.snapshot.revision?.digest).toBe(digest)
    expect(requests).toHaveLength(2)
    expect((await approve(f, 3)).snapshot.status).toBe('completed')
  },
  30_000,
)


it('restores delivery if the execution authorization expires during a real test and requires a new approval', async () => {
  const { f, digest, requests, expire, first } = await fastReviewFixture('node -e "setTimeout(()=>{},1200)"')
  const pending = approve(f, 1)
  await waitForVerification(f)
  await expire()
  const refused = await pending
  expect(refused.snapshot).toMatchObject({ status: 'paused', pauseReason: 'authorization_expired' })
  expect(await readFile(path.join(f.delivery, 'value.ts'), 'utf8')).toBe(original)
  await reopen(f)
  const renewed = await recoveryCommand(f, 'renew_authorization')
  expect(renewed.snapshot.status).toBe('paused')
  const { snapshot: review } = await recoveryCommand(f, 'resume')
  expect(review.status).toBe('review')
  expect(review.revision?.digest).toBe(digest)
  expect(requests).toHaveLength(2)
  expect(await readFile(path.join(f.delivery, 'value.ts'), 'utf8')).toBe(original)
  expect((await approve(f, 2)).snapshot.status).toBe('completed')
  expect(await readFile(path.join(f.delivery, 'value.ts'), 'utf8')).toBe(first)
}, 30_000)

it('requires an explicit extension before approving a revision with no active time left', async () => {
  const { f, digest, requests } = await fastReviewFixture()
  await mutateNativeCodingSession(f.store, 'native-coding', (session) => { session.limits.maxActiveMilliseconds = 1 })
  const stopped = await approve(f, 1)
  expect(stopped.snapshot).toMatchObject({ status: 'paused', pauseReason: 'task_limit' })
  expect(await readFile(path.join(f.delivery, 'value.ts'), 'utf8')).toBe(original)
  const stillStopped = await recoveryCommand(f, 'resume', 'insufficient')
  expect(stillStopped.snapshot).toMatchObject({ status: 'paused', pauseReason: 'task_limit' })
  await f.executor.harness!.command({
    protocolVersion: 2, type: 'extend_limits', codingRunId: 'coding', commandId: 'extend',
    maxSteps: 80, maxActiveMilliseconds: 60_000, expectedVersion: stillStopped.snapshot.version,
  }, async () => {})
  const { snapshot } = await recoveryCommand(f, 'resume', 'authorized')
  expect(snapshot.status).toBe('review')
  expect(snapshot.revision?.digest).toBe(digest)
  expect(requests).toHaveLength(2)
  expect((await approve(f, 2)).snapshot.status).toBe('completed')
}, 30_000)
