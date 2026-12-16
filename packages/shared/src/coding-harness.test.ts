import { expect, it } from 'vitest'
import { parseCodingHarnessCommand } from './coding-harness'

it('accepts human-selected modes and task grants without letting commands inject rules', () => {
  const command = { protocolVersion: 2, type: 'authorize', codingRunId: 'coding', commandId: 'start', expectedVersion: 1, profile: 'trusted_local', permissionMode: 'unattended' }
  expect(parseCodingHarnessCommand(command)).toEqual(command)
  expect(() => parseCodingHarnessCommand({ ...command, rules: [{ prefix: ['sh'], decision: 'allow' }] })).toThrow()
  expect(() => parseCodingHarnessCommand({ ...command, permissionMode: 'allow_everything' })).toThrow()
  const permission = { protocolVersion: 2, type: 'permission', codingRunId: 'coding', commandId: 'grant', expectedVersion: 2, permissionId: 'permission', decision: 'approved', scope: 'task' }
  expect(parseCodingHarnessCommand(permission)).toEqual(permission)
  expect(() => parseCodingHarnessCommand({ ...permission, scope: 'forever' })).toThrow()
  expect(() => parseCodingHarnessCommand({ ...permission, decision: 'rejected' })).toThrow()
})

it('accepts versioned human answers while rejecting injected execution paths or authority', () => {
  const answer = { protocolVersion: 2, type: 'reply', codingRunId: 'coding-1', commandId: 'answer-1', expectedVersion: 5, questionId: 'question-1', objectiveVersion: 2, text: 'Preserve edits' }
  expect(parseCodingHarnessCommand(answer)).toEqual(answer)
  expect(() => parseCodingHarnessCommand({ ...answer, cwd: '/tmp/other', approved: true })).toThrow()
  expect(() => parseCodingHarnessCommand({ ...answer, protocolVersion: 1 })).toThrow()
})

it('allows explicit bounded content pages without accepting a host file path', () => {
  const command = { protocolVersion: 2, type: 'get', codingRunId: 'coding', detail: { kind: 'message', id: 'message-41', offset: 16000 } }
  expect(parseCodingHarnessCommand(command)).toEqual(command)
  expect(() => parseCodingHarnessCommand({ ...command, detail: { ...command.detail, file: '/etc/passwd' } })).toThrow()
  expect(() => parseCodingHarnessCommand({ ...command, detail: { ...command.detail, offset: -1 } })).toThrow()
})

it('requires an explicit sandbox network choice and rejects network flags on other profiles', () => {
  const command = { protocolVersion: 2, type: 'authorize', codingRunId: 'coding', commandId: 'grant', expectedVersion: 1, profile: 'os_sandbox', network: 'none' }
  expect(parseCodingHarnessCommand(command)).toEqual(command)
  expect(parseCodingHarnessCommand({ ...command, network: 'enabled' })).toMatchObject({ network: 'enabled' })
  expect(parseCodingHarnessCommand({ ...command, network: 'npm_registry' })).toMatchObject({ network: 'npm_registry' })
  expect(() => parseCodingHarnessCommand({ ...command, network: ['enabled'] })).toThrow()
  expect(() => parseCodingHarnessCommand({ ...command, network: 'anything' })).toThrow()
  expect(() => parseCodingHarnessCommand({ ...command, profile: 'trusted_local' })).toThrow()
})

it('accepts optional bounded review feedback only as part of rejecting a specific revision', () => {
  const reject = { protocolVersion: 2, codingRunId: 'run', commandId: 'reject-1', expectedVersion: 6, type: 'reject', objectiveVersion: 3, revisionDigest: 'a'.repeat(64) }
  expect(parseCodingHarnessCommand(reject)).toEqual(reject)
  const withComment = { ...reject, feedback: 'src/list.ts 新版第 24 行，保留筛选。' }
  expect(parseCodingHarnessCommand(withComment)).toEqual(withComment)
  for (const feedback of [42, null, {}, ['hello'], '', '  ', 'x'.repeat(8001)]) {
    expect(() => parseCodingHarnessCommand({ ...reject, feedback })).toThrow()
  }
  for (const type of ['approve', 'compare_tests', 'request_review']) {
    expect(() => parseCodingHarnessCommand({ ...withComment, type })).toThrow()
  }
})
