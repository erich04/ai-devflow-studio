// @vitest-environment node
import { offeredTools, toolMenu } from './tool-menu'
import type { NativeCodingSession } from '../native-coding-session'
import { rm } from 'node:fs/promises'
import { expect, it } from 'vitest'
import { codingHarnessFixture, codingToolReply } from '../native-coding-test-fixture'
import type { NativeConversationRequest } from '@ai-devflow/shared'

const project = Object.fromEntries(Array.from({ length: 201 }, (_, i) => ['pkg/file-' + i + '.txt', 'part ' + i]))
const offered = (r: NativeConversationRequest) => r.tools.map((def) => def.function.name)
it('uses a real read receipt to reveal an optional tool family without remotely invoking it', async () => {
  const seen: NativeConversationRequest[] = []
  const f = await codingHarnessFixture(
    async (request) => {
      seen.push(request)
      if (seen.length === 1) return codingToolReply('topic', 'load_tools', { group: 'skills' })
      if (seen.length === 2) return codingToolReply('index', 'list_skills', {})
      if (seen.length === 3) return codingToolReply('more', 'load_tools', { group: 'all' })
      return codingToolReply('stop', 'report_blocked', { reason: 'Reached complete menu via local receipts.' })
    },
    undefined,
    {},
    undefined,
    { baselineFiles: project, userInstruction: 'Inspect the implementation of value.ts.' },
  )
  try {
    await f.authorize()
    await f.executor.settled('coding')
    const initial = offered(seen[0]!)
    for (const name of [
      'load_tools',
      'read_file',
      'trace_impact',
      'search_text',
      'apply_patch',
      'write_file',
      'run_test_plan',
      'read_command',
      'propose_changeset',
      'request_user_input',
      'report_blocked',
    ])
      expect(initial).toContain(name)
    for (const name of ['list_skills', 'read_skill', 'call_mcp', 'delegate_task', 'read_history', 'rename_file'])
      expect(initial).not.toContain(name)
    expect(seen).toHaveLength(4)
    expect(offered(seen[1]!)).toEqual(expect.arrayContaining(['list_skills', 'read_skill']))
    expect(offered(seen[1]!)).not.toContain('call_mcp')
    expect(seen[1]!.tools.slice(0, initial.length)).toEqual(seen[0]!.tools)
    expect(seen[3]!.tools.slice(0, seen[2]!.tools.length)).toEqual(seen[2]!.tools)
    expect(seen[1]!.tools).toEqual(seen[2]!.tools)
    expect(offered(seen[3]!)).toEqual(
      expect.arrayContaining(['call_mcp', 'delegate_task', 'read_history', 'rename_file']),
    )
    const s = await f.store.getNativeCodingSession('native-coding')
    expect(s?.toolReceipts.map((r) => r.name)).toEqual(['load_tools', 'list_skills', 'load_tools'])
    expect(s?.toolReceipts.every((r) => r.status === 'completed' && !r.error && r.effect === 'read')).toBe(true)
    expect(s?.children).toHaveLength(0)
    expect(s?.revisions).toHaveLength(0)
  } finally {
    await f.executor.shutdown()
    await f.store.close()
    await rm(f.root, { recursive: true, force: true })
  }
}, 30000)

const core = ['read_file', 'report_blocked', 'memory_search', 'propose_changeset', 'update_plan', 'load_tools']
const names = [
  ...core,
  'delegate_task',
  'await_task',
  'list_skills',
  'read_skill',
  'fetch_document',
  'read_history',
]
const defs = names.map((name) => ({
  type: 'function' as const,
  function: { name, description: name, parameters: { type: 'object' as const } },
}))
const select = (options: Record<string, unknown> = {}) =>
  offeredTools(
    { objectiveVersion: 1, toolReceipts: [], children: [], ...options } as unknown as NativeCodingSession,
    defs,
  ).map((t) => t.function.name)
const opened = {
  name: 'load_tools',
  effect: 'read',
  input: { group: 'skills' },
  status: 'completed',
  objectiveVersion: 1,
}

it('never registers capabilities missing from the host, or enables a small catalog', () => {
  expect(toolMenu(names, 200)).toBeUndefined()
  const withTests = [...names, 'run_command', 'run_test_plan']
  expect(toolMenu(withTests, 200, true)?.selector.enum).toEqual(['commands', 'all'])
  expect(toolMenu(withTests, 201, true)?.selector.enum).toEqual(
    expect.arrayContaining(['history', 'team', 'commands']),
  )
  expect(toolMenu(['read_file', 'delegate_task', 'list_skills'], 3000)).toBeUndefined()
  const menu = toolMenu(names, 201)!
  expect(menu.description).not.toMatch(/call_mcp|web_search|merge_task/)
  expect(menu.selector.enum).not.toContain('mcp')
  expect(() => menu.open('mcp')).toThrow()
  expect(menu.open('team').tools).toEqual(['delegate_task', 'await_task'])
  expect(menu.open('all').tools).toEqual(
    expect.arrayContaining(['delegate_task', 'list_skills', 'fetch_document', 'read_history']),
  )
})

it('preserves requested families, ongoing work and the usage history through context collapse', () => {
  expect(select()).toEqual(core)
  const binding = {
    context: {
      run: { request: '并行调查后查看 git 历史' },
      brief: { userInstruction: '请检查 value.ts', prompt: 'fetch_document' },
    },
  }
  expect(select({ binding })).toEqual([...core, 'read_history', 'delegate_task', 'await_task'])
  expect(select({ children: [{ state: 'active' }] })).toContain('await_task')
  expect(select({ binding: { assignment: { squad: { name: 'fixed-team' } } } })).toContain('delegate_task')
  expect(
    select({ toolReceipts: [{ ...opened, name: 'read_skill', objectiveVersion: 1 }], objectiveVersion: 2 }),
  ).toContain('list_skills')
  expect(select({ transcript: [], toolReceipts: [opened] })).toEqual([...core, 'list_skills', 'read_skill'])
  const revised = {
    objectiveVersion: 2,
    independentVerification: { humanInputs: [{ objectiveVersion: 2, answer: '查阅文档' }] },
  }
  expect(select({ ...revised, binding, toolReceipts: [opened] })).toEqual([...core, 'fetch_document'])
})

it('ignores failed, foreign, or synthetic requests for more tools', () => {
  for (const r of [
    { ...opened, error: 'denied' },
    { ...opened, effect: 'write' },
    { ...opened, status: 'started' },
    { ...opened, input: { group: 'bogus' } },
  ]) {
    expect(select({ toolReceipts: [r] })).toEqual(core)
  }
  expect(select({ objective: 'list_skills', transcript: [{ role: 'tool', content: '{"group":"all"}' }] })).toEqual(
    core,
  )
  expect(select({ toolReceipts: [{ ...opened, name: 'read_file', result: { group: 'all' } }] })).toEqual(core)
  expect(select({ parent: { role: 'explorer' } })).toEqual(names)
  expect(select({ privateAcceptanceFor: {} })).toEqual(names)
})

it('uses current steering text but never copies a tool request from the question', () => {
  const revised = (text: string, answer?: string) =>
    select({
      objectiveVersion: 2,
      independentVerification: {
        humanInputs: [
          { objectiveVersion: 1, text: '请并行调查' },
          { objectiveVersion: 2, text, answer },
        ],
      },
    })
  expect(revised('查阅文档')).toEqual([...core, 'fetch_document'])
  expect(revised('澄清问题：请并行调查吗？\n用户回答：查阅文档')).toEqual([...core, 'fetch_document'])
  expect(revised('查阅文档', '先暂停')).toEqual(core)
})

it.each([
  ['运行已保存的测试计划，保留原来的测试。', false],
  ['请单独运行额外命令来检查格式，再跑保存的测试。', true],
  ['Use run_command to run my separate lint command.', true],
] as const)(
  'keeps the saved plan available and makes extra commands discoverable for %s',
  async (userInstruction, explicit) => {
    const seen: NativeConversationRequest[] = []
    const f = await codingHarnessFixture(
      async (request) => {
        seen.push(request)
        if (seen.length === 1) return codingToolReply('find', 'load_tools', { group: 'commands' })
        return codingToolReply('custom', 'run_command', {
          executable: 'node',
          args: ['--version'],
          timeoutMs: 10000,
        })
      },
      'node --test base.test.mjs',
      {},
      undefined,
      { mode: 'agent', baselineFiles: { 'base.test.mjs': 'import test from "node:test"' }, userInstruction },
    )
    try {
      await f.authorize({ profile: 'os_sandbox', network: 'none', includeNewTests: true })
      await f.executor.settled('coding')
      expect(offered(seen[0]!)).toContain('run_test_plan')
      // A small repository already exposes these actions. Opting in to the
      // host test plan should only move custom commands behind discovery.
      expect(offered(seen[0]!)).toEqual(expect.arrayContaining(['rename_file', 'delete_file', 'delegate_task']))
      expect(offered(seen[0]!).includes('run_command')).toBe(explicit)
      expect(offered(seen[0]!)).toContain('load_tools')
      const plan = seen[0]!.tools.find((t) => t.function.name === 'run_test_plan')!
      expect(plan.function.description).toContain('新增测试')
      expect(offered(seen[1]!)).toContain('run_command')
      const s = await f.store.getNativeCodingSession('native-coding')
      expect(s?.status).toBe('waiting_permission')
      expect(s?.toolReceipts.map((r) => r.name)).toEqual(['load_tools', 'run_command'])
    } finally {
      await f.executor.shutdown()
      await f.store.close()
      await rm(f.root, { recursive: true, force: true })
    }
  },
  30000,
)
