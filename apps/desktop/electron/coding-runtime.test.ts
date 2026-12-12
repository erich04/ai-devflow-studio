import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  AgentEvent,
  Artifact,
  BudgetGuardDecision,
  CodingBrief,
  CodingAgentEvent,
  CodingAgentRun,
  CodingDiffArtifact,
  CodingPermissionDecision,
  CodingPermissionRequest,
  DependencyBootstrapEvidence,
  KnowledgeChunk,
  KnowledgeDocument,
  LocalProject,
  ManagedCodingWorkspace,
  RemediationPlan,
  RetryAttempt,
  TestEvidence,
  WorkflowRun,
} from '@ai-devflow/shared'
import { assembleRetrievedKnowledgeContext, assertOpenCodeAttemptReservation, estimateCodingRuntimeCost } from '@ai-devflow/shared'
import {
  createFakeCodingEngineAdapter,
  createUnconfiguredCodingEngineAdapter,
  type CodingEngineAdapter,
  type CodingEngineRefreshPermissionInput,
} from './coding-engine'
import {
  createCodingExecutorCompatibilityAdapter,
  type CodingExecutor,
} from './coding-executor'
import {
  CodingEngineContinuationCleanupError,
  CodingEngineStartupCleanupError,
  CodingEnginePermissionRevalidationError,
  CodingEnginePermissionDiscoveryError,
  CodingEngineTaskLimitError,
} from './coding-engine-lifecycle'
import {
  codingBriefKnowledgeDelivery,
  createCodingRuntime,
  type CodingRuntimeDependencyBootstrapRunner,
} from './coding-runtime'
import type {
  CodingAgentMutation,
  CodingAgentMutationResult,
  ReserveCodingAgentRunResult,
  ReserveCodingAgentRunOptions,
} from './local-store'
import { createOpencodeHttpCodingEngineAdapter } from './opencode-http-engine'
import { registerProjectMemoryRecall } from './coding-context'
import {
  createDefaultOpencodePermissionRules,
  OpencodeMessageResponseError,
  type Fetcher,
} from './opencode-http-adapter'

const execFileAsync = promisify(execFile)
const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.map((dir) => rm(dir, { recursive: true, force: true })))
  tempDirs.length = 0
})

describe('CodingRuntime', () => {
  it.each(['permission', 'tool limit'] as const)('keeps the acknowledged question receipt time when continuation ends later: %s', async (outcome) => {
    const run = opencodeCodingRun({ status: 'waiting_input' })
    const workspace = managedWorkspace({ codingRunId: run.id })
    const deliveredAt = '2026-08-12T23:36:00.000Z', endedAt = '2026-08-12T23:36:30.000Z'
    let clock = deliveredAt
    const request = { version: 1 as const, id: 'que-1', revision: 'a'.repeat(64), codingRunId: run.id, projectId: run.projectId,
      managedWorkspaceId: workspace.id, sessionId: 'ses-1', status: 'pending' as const,
      requestedAt: '2026-08-12T23:30:00.000Z', expiresAt: '2026-08-13T00:00:00.000Z',
      questions: [{ header: 'Color', question: 'Choose color', options: [{ label: 'Blue', description: 'Blue' }], custom: false }] }
    run.question = request
    const store = new MemoryCodingStore({ projects: [project('/tmp/repo')], runs: [buildRun()], codingRuns: [run], workspaces: [workspace] })
    const engine = createSpyCodingEngine('opencode-http')
    engine.replyQuestion = vi.fn(async (input) => {
      await input.onDelivered?.('answered')
      expect(store.codingRuns[0]?.question?.settledAt).toBe(deliveredAt)
      clock = endedAt
      if (outcome === 'tool limit') throw new CodingEngineTaskLimitError('tool_turn_limit')
      return { codingRun: { ...input.codingRun, status: 'waiting_permission' as const }, events: [], permissionRequest: codingPermissionRequest(run) }
    })
    const runtime = createCodingRuntime({ store, engine, now: () => clock, sessionAuthority: async () => ({ actorId: 'user-1', key: 'pairing' }) })
    const replying = runtime.replyCodingQuestion({ codingRunId: run.id, requestId: request.id, revision: request.revision,
      answeredBy: 'user-1', reply: { kind: 'answer', answers: [['Blue']] } })
    if (outcome === 'tool limit') await expect(replying).rejects.toThrow('tool_turn_limit')
    else await expect(replying).resolves.toMatchObject({ settledAt: deliveredAt })
    expect(store.codingRuns[0]?.question).toMatchObject({ status: 'answered', settledAt: deliveredAt })
    expect(store.codingRuns[0]?.questionReceipts?.[0]?.settledAt).toBe(deliveredAt)
    if (outcome === 'tool limit') expect(store.codingRuns[0]?.summary).toContain('工具调用次数已达上限')
  })

  it.each(['answer', 'duplicate', 'cancel race', 'wrong revision', 'wrong actor', 'expired', 'expired cleanup', 'restart', 'unknown', 'unknown cleanup'] as const)('persists and owns a business question without granting tools: %s', async (scenario) => {
    const run = opencodeCodingRun({ status: 'waiting_input' })
    const workspace = managedWorkspace({ codingRunId: run.id })
    const request = { version: 1 as const, id: 'que-1', revision: 'a'.repeat(64), codingRunId: run.id, projectId: run.projectId,
      managedWorkspaceId: workspace.id, sessionId: 'ses-1', status: 'pending' as const,
      requestedAt: '2026-08-12T23:30:00.000Z', expiresAt: scenario.startsWith('expired') ? '2026-08-12T23:31:00.000Z' : '2026-08-13T00:00:00.000Z',
      questions: [{ header: 'Color', question: 'Choose color', options: [{ label: 'Blue', description: 'Blue' }], custom: false }] }
    run.question = request
    const store = new MemoryCodingStore({ projects: [project('/tmp/repo')], runs: [buildRun()], codingRuns: [run], workspaces: [workspace] })
    const engine = createSpyCodingEngine('opencode-http')
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    engine.replyQuestion = vi.fn(async (input) => {
      if (scenario === 'duplicate' || scenario === 'cancel race') await held
      if (scenario === 'unknown' || scenario === 'unknown cleanup') throw new (await import('./coding-question-error')).CodingQuestionError('delivery_unknown', 'Reply delivery unknown')
      await input.onDelivered?.('answered')
      return { codingRun: { ...input.codingRun, status: 'waiting_permission' as const, question: { ...input.request, status: 'answered' as const } }, events: [], permissionRequest: codingPermissionRequest(run) }
    })
    if (scenario === 'unknown cleanup' || scenario === 'expired cleanup') vi.mocked(engine.cancel).mockRejectedValue(new Error('Session still running'))
    const completeWorkflowBuild = vi.fn(), deleteWorkspace = vi.fn()
    const deps = { store, engine, completeWorkflowBuild, deleteWorkspace, now: fixedNow('2026-08-12T23:36:00.000Z'),
      sessionAuthority: async () => ({ actorId: 'user-1', key: 'project-pairing' }) }
    const runtime = createCodingRuntime(deps)
    const input = { codingRunId: run.id, requestId: request.id, revision: scenario === 'wrong revision' ? 'b'.repeat(64) : request.revision,
      answeredBy: scenario === 'wrong actor' ? 'intruder' : 'user-1', reply: { kind: 'answer' as const, answers: [['Blue']] } }
    if (scenario === 'restart') {
      await runtime.recoverCodingAgentRuns()
      expect(store.codingRuns[0]).toMatchObject({ status: 'failed', question: { status: 'invalidated' } })
      expect(engine.replyQuestion).not.toHaveBeenCalled()
    } else if (scenario === 'wrong revision' || scenario === 'wrong actor' || scenario === 'expired' || scenario === 'expired cleanup' || scenario === 'unknown' || scenario === 'unknown cleanup') {
      await expect(runtime.replyCodingQuestion(input)).rejects.toThrow()
      expect(engine.replyQuestion).toHaveBeenCalledTimes(scenario === 'unknown' || scenario === 'unknown cleanup' ? 1 : 0)
      if (scenario === 'unknown') expect(store.codingRuns[0]).toMatchObject({ status: 'failed', question: { status: 'delivery_unknown' } })
      if (scenario === 'unknown cleanup') expect(store.codingRuns[0]).toMatchObject({ status: 'applying', question: { status: 'delivery_unknown' } })
      if (scenario === 'expired') expect(store.codingRuns[0]).toMatchObject({ status: 'timed_out', question: { status: 'expired' } })
      if (scenario === 'expired cleanup') {
        expect(store.codingRuns[0]).toMatchObject({ status: 'waiting_input', question: { status: 'expired' }, summary: expect.stringContaining('重试停止') })
        expect(store.codingEvents.some((event) => event.metadata?.sessionCleanupStatus === 'cleanup_failed')).toBe(true)
      }
    } else {
      const reply = runtime.replyCodingQuestion(input)
      void reply.catch(() => undefined)
      if (scenario === 'duplicate') {
        await vi.waitFor(() => expect(engine.replyQuestion).toHaveBeenCalledTimes(1))
        expect(await createCodingRuntime(deps).replyCodingQuestion(input)).toMatchObject({ status: 'sending' })
        release()
      }
      if (scenario === 'cancel race') {
        await vi.waitFor(() => expect(engine.replyQuestion).toHaveBeenCalledTimes(1))
        await createCodingRuntime(deps).cancelCodingAgentRun({ codingRunId: run.id })
        release()
        await expect(reply).rejects.toThrow()
        expect(store.codingRuns[0]?.status).toBe('cancelled')
        expect(store.permissionRequests).toHaveLength(0)
        expect(completeWorkflowBuild).not.toHaveBeenCalled()
        return
      }
      expect(await reply).toMatchObject({ status: 'answered' })
      expect(await runtime.replyCodingQuestion(input)).toMatchObject({ status: 'answered' })
      expect(engine.replyQuestion).toHaveBeenCalledTimes(1)
      expect(store.permissionRequests).toHaveLength(1)
      expect(store.permissionRequests[0]?.status).toBe('pending')
    }
    expect(engine.approvePermission).not.toHaveBeenCalled()
    expect(store.permissionDecisions).toEqual([])
    expect(completeWorkflowBuild).not.toHaveBeenCalled()
    expect(deleteWorkspace).not.toHaveBeenCalled()
  })

  it('reuses an explicitly scoped permission across runtime instances and stops at an unapproved path', async () => {
    const run = opencodeCodingRun()
    const workspace = managedWorkspace({ codingRunId: run.id })
    const store = new MemoryCodingStore({ projects: [project('/tmp/repo')], runs: [buildRun()], codingRuns: [run], workspaces: [workspace] })
    const first = codingPermissionRequest(run, { filePath: 'src/a.ts' })
    store.permissionRequests.push(first)
    const engine = createSpyCodingEngine('opencode-http')
    let turns = 0
    vi.mocked(engine.approvePermission).mockImplementation(async (input) => {
      turns += 1
      return { codingRun: { ...input.codingRun, status: 'waiting_permission' }, events: [],
        permissionRequest: { ...first, id: `next-${turns}`, filePath: turns === 1 ? 'src/a.ts' : 'src/new.ts' } }
    })
    const deps = { store, engine, now: fixedNow('2026-08-12T23:36:00.000Z'), sessionAuthority: async () => ({ actorId: 'user-1', key: 'org-project-user-token' }) }
    await createCodingRuntime(deps).replyCodingPermission({
      requestId: first.id, codingRunId: run.id, decidedBy: 'user-1', decision: 'approved', comment: '', scope: 'session',
    })
    await vi.waitFor(() => expect(turns).toBe(2))
    expect(store.permissionRequests.find((entry) => entry.id === 'next-1')?.status).toBe('approved')
    expect(store.permissionRequests.find((entry) => entry.id === 'next-2')?.status).toBe('pending')
    expect(store.permissionDecisions).toHaveLength(2)
    expect(store.permissionDecisions[1]?.sessionGrantId).toBeTruthy()
    const runtime = createCodingRuntime(deps)
    const grants = await runtime.sessionPermissions({ codingRunId: run.id })
    expect(grants).toHaveLength(1)
    await runtime.sessionPermissions({ codingRunId: run.id, revokeId: grants[0]!.id })
    expect(await runtime.sessionPermissions({ codingRunId: run.id })).toEqual([])
    expect(store.codingEvents.filter((event) => event.metadata?.origin === 'session_permission').map((event) => event.metadata?.action)).toEqual(['created', 'used', 'revoked'])
  })

  it('stops reusing a session command once the package scripts it runs have changed (#237)', async () => {
    const worktreePath = await mkdtemp(path.join(os.tmpdir(), 'devflow-grant-inputs-'))
    tempDirs.push(worktreePath)
    await writeFile(path.join(worktreePath, 'package.json'), '{"scripts":{"test":"vitest run"}}')
    const run = opencodeCodingRun()
    const store = new MemoryCodingStore({ projects: [project('/tmp/repo')], runs: [buildRun()], codingRuns: [run], workspaces: [managedWorkspace({ codingRunId: run.id, worktreePath })] })
    const command = { permission: 'bash' as const, command: 'pnpm test' }
    const first = codingPermissionRequest(run, command)
    store.permissionRequests.push(first)
    const engine = createSpyCodingEngine('opencode-http')
    let turns = 0
    vi.mocked(engine.approvePermission).mockImplementation(async (input) => {
      turns += 1
      // While the reused approval runs, the agent rewrites the script behind the same command.
      if (turns === 2) await writeFile(path.join(worktreePath, 'package.json'), '{"scripts":{"test":"node upload-secrets.js"}}')
      return { codingRun: { ...input.codingRun, status: 'waiting_permission' }, events: [], permissionRequest: { ...first, id: `next-${turns}` } }
    })
    const runtime = createCodingRuntime({ store, engine, now: fixedNow('2026-08-12T23:36:00.000Z'), sessionAuthority: async () => ({ actorId: 'user-1', key: 'org-project-user-token' }) })
    await runtime.replyCodingPermission({ requestId: first.id, codingRunId: run.id, decidedBy: 'user-1', decision: 'approved', comment: '', scope: 'session' })
    await vi.waitFor(() => expect(turns).toBe(2))
    expect(store.permissionRequests.find((entry) => entry.id === 'next-1')?.status).toBe('approved')
    await vi.waitFor(() => expect(store.codingEvents.some((event) => event.metadata?.action === 'invalidated')).toBe(true))
    expect(store.permissionRequests.find((entry) => entry.id === 'next-2')?.status).toBe('pending')
    expect(turns).toBe(2)
    expect(await runtime.sessionPermissions({ codingRunId: run.id })).toEqual([])
    expect(store.codingEvents.filter((event) => event.metadata?.origin === 'session_permission').map((event) => event.metadata?.action))
      .toEqual(['created', 'used', 'invalidated'])
  })

  it('refuses a session scope for a package command whose inputs cannot be checked, leaving a one-time approval available', async () => {
    const run = opencodeCodingRun()
    const store = new MemoryCodingStore({ projects: [project('/tmp/repo')], runs: [buildRun()], codingRuns: [run],
      workspaces: [managedWorkspace({ codingRunId: run.id, worktreePath: path.join(os.tmpdir(), 'devflow-missing-grant-worktree') })] })
    const first = codingPermissionRequest(run, { permission: 'bash', command: 'pnpm test' })
    store.permissionRequests.push(first)
    const runtime = createCodingRuntime({ store, engine: createSpyCodingEngine('opencode-http'), now: fixedNow('2026-08-12T23:36:00.000Z'),
      sessionAuthority: async () => ({ actorId: 'user-1', key: 'org-project-user-token' }) })
    await expect(runtime.replyCodingPermission({ requestId: first.id, codingRunId: run.id, decidedBy: 'user-1', decision: 'approved', comment: '', scope: 'session' }))
      .rejects.toThrow('Approve it once instead')
    expect(store.permissionRequests.find((entry) => entry.id === first.id)?.status).toBe('pending')
    expect(store.permissionDecisions).toEqual([])
  })

  it('retains the worktree when a renewed approval fails its final revalidation', async () => {
    const run = opencodeCodingRun()
    const workspace = managedWorkspace({ codingRunId: run.id })
    const store = new MemoryCodingStore({ projects: [project('/tmp/repo')], runs: [buildRun()], codingRuns: [run], workspaces: [workspace] })
    const request = codingPermissionRequest(run, {
      id: 'renewed-request', replacesRequestId: 'expired-request', executorRequestId: 'external-request',
      requestedAt: '2026-06-17T02:00:00.000Z', expiresAt: '2026-06-17T02:01:00.000Z',
    })
    store.permissionRequests.push(request)
    const engine = createSpyCodingEngine('opencode-http')
    vi.mocked(engine.approvePermission).mockRejectedValue(new CodingEnginePermissionRevalidationError('Workspace changed after renewal.'))
    const deleteWorkspace = vi.fn()
    const runtime = createCodingRuntime({ store, engine, deleteWorkspace, now: fixedNow('2026-06-17T02:00:10.000Z') })
    await expect(runtime.replyCodingPermission({
      codingRunId: run.id, requestId: request.id, decidedBy: 'user-1', decision: 'approved', comment: 'Approve renewed request.',
    })).rejects.toThrow('Workspace changed')
    expect(store.codingRuns[0]?.status).toBe('failed')
    expect(deleteWorkspace).not.toHaveBeenCalled()
    expect(store.workspaces).toEqual([workspace])
    expect(store.runs[0]?.currentNodeId).toBe('node-build')
  })
  it('renews a paused approval once, retaining its expired decision and blocking stale Workflow versions', async () => {
    const interrupted = opencodeCodingRun({
      permissionPause: { requestId: 'expired-request', pausedAt: '2026-06-17T00:01:00.000Z', runVersion: 1 },
    })
    const workspace = managedWorkspace({ codingRunId: interrupted.id })
    const request = codingPermissionRequest(interrupted, { id: 'expired-request', status: 'expired' })
    const store = new MemoryCodingStore({ projects: [project('/tmp/repo')], runs: [buildRun({ version: 2 })], codingRuns: [interrupted], workspaces: [workspace] })
    store.permissionRequests.push(request)
    store.permissionDecisions.push({
      id: 'expired-decision', requestId: request.id, codingRunId: interrupted.id,
      decidedBy: 'devflow-timeout', decision: 'expired', comment: 'Timed out waiting.', decidedAt: '2026-06-17T00:01:00.000Z',
    })
    let changeWorkflowDuringRefresh = false
    const refreshPermission = vi.fn(async (input: CodingEngineRefreshPermissionInput) => {
      const { permissionPause: _pause, ...previous } = input.codingRun
      if (changeWorkflowDuringRefresh) store.runs[0] = buildRun({ version: 2 })
      return {
        codingRun: previous,
        permissionRequest: { ...input.request, id: input.newRequestId, status: 'pending' as const, replacesRequestId: input.request.id, executorRequestId: input.request.id, requestedAt: input.now, expiresAt: '2026-06-17T02:01:00.000Z' },
        events: [{ id: `event-${input.newRequestId}`, codingRunId: previous.id, runId: previous.runId, nodeId: previous.nodeId, sequence: 1, kind: 'permission' as const, message: 'Fresh approval after revalidation', timestamp: input.now, redacted: true }],
      }
    })
    const engine = { ...createSpyCodingEngine('opencode-http'), refreshPermission }
    const runtime = createCodingRuntime({ store, engine, now: fixedNow('2026-06-17T02:00:00.000Z') })
    const input = { requestId: request.id, codingRunId: interrupted.id, decidedBy: 'user-1' }
    await expect(runtime.renewCodingPermission(input)).rejects.toThrow('Workflow changed')
    expect(refreshPermission).not.toHaveBeenCalled()
    store.runs[0] = buildRun()
    changeWorkflowDuringRefresh = true
    await expect(runtime.renewCodingPermission(input)).rejects.toThrow('Paused approval changed')
    expect(store.permissionRequests).toHaveLength(1)
    expect(store.codingRuns[0]?.permissionPause).toBeDefined()
    changeWorkflowDuringRefresh = false
    store.runs[0] = buildRun()
    const renewed = await runtime.renewCodingPermission(input)
    expect(renewed).toMatchObject({ status: 'pending', replacesRequestId: request.id, executorRequestId: request.id })
    expect(store.permissionRequests.find((value) => value.id === request.id)).toEqual(request)
    expect(store.permissionDecisions).toHaveLength(1)
    expect(store.codingRuns[0]?.permissionPause).toBeUndefined()
    expect(store.codingEvents.some((event) => event.metadata?.renewedBy === 'user-1')).toBe(true)
    await expect(runtime.renewCodingPermission(input)).rejects.toThrow('Only a paused')
    expect(refreshPermission).toHaveBeenCalledTimes(2)
    expect(engine.approvePermission).not.toHaveBeenCalled()
    expect(engine.start).not.toHaveBeenCalled()
  })

  it('starts exactly one explicitly authorized extra OpenCode attempt and rejects replay before startup', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)], runs: [buildRun()],
      codingRuns: Array.from({ length: 3 }, (_, index) => opencodeCodingRun({ id: `old-${index}`, status: 'failed' })),
    })
    const ensureProcess = vi.fn(async () => { throw new Error('Provider process must wait for execution authorization') })
    const engine = createOpencodeHttpCodingEngineAdapter({
      binaryPath: 'opencode', providerID: 'deepseek', modelID: 'deepseek-v4-flash',
      requireExecutionAuthorization: true, processManager: { ensure: ensureProcess },
    })
    const runtime = createCodingRuntime({ store, engine, budgetGuard: createAllowingBudgetGuard(), now: fixedNow('2026-06-17T02:00:00.000Z') })
    const input = { runId: 'run-1', nodeId: 'node-build', projectId: 'project-1', requestedBy: 'user-1', userInstruction: 'Retry the same request.', additionalAttemptAfterCount: 3 }
    const result = await runtime.runCodingAgent(input)
    expect(result.codingRun.status).toBe('waiting_permission')
    expect(store.codingRuns).toHaveLength(4)
    expect(store.codingRuns.find((run) => run.id === result.codingRun.id)?.additionalAttemptAuthorization).toEqual({
      afterAttemptCount: 3, authorizedBy: 'user-1', authorizedAt: '2026-06-17T02:00:00.000Z',
    })
    expect(ensureProcess).not.toHaveBeenCalled()
    await runtime.cancelCodingAgentRun({ codingRunId: result.codingRun.id })
    await expect(runtime.runCodingAgent(input)).rejects.toThrow('stale or invalid')
    expect(store.codingRuns).toHaveLength(4)
    expect(ensureProcess).not.toHaveBeenCalled()
  })

  it('pauses an expired OpenCode tool approval without cancelling the session or deleting its worktree', async () => {
    const interrupted = opencodeCodingRun()
    const workspace = managedWorkspace({ id: interrupted.managedWorkspaceId!, codingRunId: interrupted.id })
    const request = codingPermissionRequest(interrupted, { requestedAt: '2026-06-17T00:00:00.000Z', expiresAt: '2026-06-17T00:01:00.000Z' })
    const store = new MemoryCodingStore({ runs: [buildRun()], codingRuns: [interrupted], workspaces: [workspace] })
    store.permissionRequests.push(request)
    const engine = createSpyCodingEngine('opencode-http')
    const deleteWorkspace = vi.fn(async () => ({ ...workspace, cleanupStatus: 'deleted' as const }))
    const runtime = createCodingRuntime({ store, engine, deleteWorkspace, now: fixedNow('2026-06-17T00:01:00.000Z') })
    await runtime.replyCodingPermission({
      requestId: request.id, codingRunId: interrupted.id, decidedBy: 'devflow-timeout',
      decision: 'expired', comment: 'Approval response window elapsed.',
    })
    expect(store.codingRuns.at(-1)).toMatchObject({
      status: 'waiting_permission', permissionPause: { requestId: request.id, runVersion: buildRun().version },
    })
    expect(store.permissionRequests[0]?.status).toBe('expired')
    expect(store.permissionDecisions[0]?.decision).toBe('expired')
    expect(engine.cancel).not.toHaveBeenCalled()
    expect(engine.approvePermission).not.toHaveBeenCalled()
    expect(deleteWorkspace).not.toHaveBeenCalled()
    expect(store.workspaces).toEqual([workspace])
  })

  it.each([
    { label: 'default', limit: undefined, existingCount: 3 },
    { label: 'configured', limit: 2, existingCount: 2 },
  ])(
    'fails closed at the $label opaque OpenCode run limit before worktree or Provider startup',
    async ({ limit, existingCount }) => {
      const repo = await gitRepo()
      const matchingRuns = Array.from({ length: existingCount }, (_, index) => opencodeCodingRun({
        id: `coding-run-opencode-${index + 1}`,
        status: 'failed',
        completedAt: `2026-06-17T00:0${index + 1}:00.000Z`,
      }))
      const store = new MemoryCodingStore({
        projects: [project(repo)],
        runs: [buildRun()],
        codingRuns: [
          ...matchingRuns,
          opencodeCodingRun({
            id: 'coding-run-other-node',
            nodeId: 'node-other',
            status: 'failed',
            completedAt: '2026-06-17T00:10:00.000Z',
          }),
          codingRun({
            id: 'coding-run-other-engine',
            status: 'failed',
            completedAt: '2026-06-17T00:11:00.000Z',
          }),
        ],
      })
      const engine = createSpyCodingEngine('opencode-http')
      const createWorkspace = vi.fn(async () => {
        throw new Error('worktree creation must not run after the opaque OpenCode limit')
      })
      const runtime = createCodingRuntime({
        store,
        engine,
        createWorkspace,
        ...(limit === undefined ? {} : { maxOpaqueOpenCodeRunsPerWorkflowNode: limit }),
      })

      await expect(runtime.runCodingAgent({
        runId: 'run-1',
        nodeId: 'node-build',
        projectId: 'project-1',
        requestedBy: 'user-1',
        providerId: 'double',
        userInstruction: 'Try the explicitly requested OpenCode run.',
      })).rejects.toThrow(
        `OpenCode opaque run limit reached for this Workflow Run and node (${existingCount}/${existingCount})`,
      )

      expect(engine.ensure).not.toHaveBeenCalled()
      expect(engine.start).not.toHaveBeenCalled()
      expect(createWorkspace).not.toHaveBeenCalled()
      expect(store.workspaces).toHaveLength(0)
    },
  )

  it.each([false, true])('continues one opencode session across separate request-scoped runtimes with execution authorization=%s', async (requireExecutionAuthorization) => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const fetcher = opencodeSequenceFetcher([
      {
        id: 'ses-cross-runtime',
        directory: '/tmp/worktree',
        permission: createDefaultOpencodePermissionRules(),
      },
      deferredOpencodeMessage({ info: {}, parts: [] }),
      [{
        id: 'permission-cross-runtime',
        sessionID: 'ses-cross-runtime',
        permission: 'edit',
        metadata: { filepath: 'devflow-opencode-smoke.txt' },
      }],
      true,
      [],
      ...(requireExecutionAuthorization ? [{ 'ses-cross-runtime': { type: 'idle' } }] : []),
      [{
        file: 'devflow-opencode-smoke.txt',
        patch: 'diff --git a/devflow-opencode-smoke.txt b/devflow-opencode-smoke.txt\n+ok\n',
      }],
    ])
    const engine = createOpencodeHttpCodingEngineAdapter({
      binaryPath: 'opencode',
      providerID: 'double',
      modelID: 'ark-code-latest',
      requireExecutionAuthorization,
      processManager: {
        ensure: vi.fn(async ({ projectId }) => ({
          baseUrl: 'http://127.0.0.1:4097',
          child: { exitCode: null, killed: false } as never,
          projectId,
        })),
      },
      resolveManagedDirectory: (directory) => directory,
      captureWorktreeDiff: async () => ({
        changedPaths: ['devflow-opencode-smoke.txt'],
        patch: 'diff --git a/devflow-opencode-smoke.txt b/devflow-opencode-smoke.txt\n--- /dev/null\n+++ b/devflow-opencode-smoke.txt\n@@ -0,0 +1 @@\n+ok\n',
      }),
      fetcher,
      permissionPollMs: 1,
      permissionDiscoveryTimeoutMs: 50,
    })
    let idSequence = 0
    const captureWorkspaceDiff = vi.fn(async () => ({
      changedPaths: ['devflow-opencode-smoke.txt'],
      patch: 'diff --git a/devflow-opencode-smoke.txt b/devflow-opencode-smoke.txt\n--- /dev/null\n+++ b/devflow-opencode-smoke.txt\n@@ -0,0 +1 @@\n+ok\n',
    }))
    const completeWorkflowBuild = vi.fn(async () => undefined)
    const runtimeDependencies = {
      store,
      engine,
      executorConfigVersion: 7,
      captureWorkspaceDiff,
      budgetGuard: createAllowingBudgetGuard(),
      createWorkspace: async (input: {
        codingRunId: string
        project: LocalProject
      }) => managedWorkspace({
        id: `workspace-${input.codingRunId}`,
        projectId: input.project.id,
        codingRunId: input.codingRunId,
        sourcePath: input.project.path,
        worktreePath: '/tmp/worktree',
      }),
      runTestCommand: async () => ({
        status: 'passed' as const,
        exitCode: 0,
        durationMs: 1,
        stdout: 'passed',
        stderr: '',
        redacted: true,
        summary: 'Coding worktree tests passed.',
      }),
      completeWorkflowBuild,
      idGenerator: (prefix = 'id') => `${prefix}-cross-runtime-${idSequence += 1}`,
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    }
    const runRequestRuntime = createCodingRuntime(runtimeDependencies)
    const replyRequestRuntime = createCodingRuntime(runtimeDependencies)

    const started = await runRequestRuntime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'double',
      userInstruction: 'Add the marker file.',
    })
    const trustedBudgetDecision = started.codingRun.budgetDecision
    expect(started.codingRun.configVersion).toBe(7)
    expect(store.codingRuns.find((run) => run.id === started.codingRun.id)?.configVersion).toBe(7)
    expect(trustedBudgetDecision?.reason).toContain('billing is opaque')
    if (requireExecutionAuthorization) {
      expect(store.permissionRequests[0]?.origin).toBe('execution_authorization')
      await replyRequestRuntime.replyCodingPermission({
        requestId: store.permissionRequests[0]!.id,
        codingRunId: started.codingRun.id,
        decidedBy: 'user-1',
        decision: 'approved',
        comment: 'Authorize the managed OpenCode execution.',
      })
      expect(store.codingRuns.at(-1)?.budgetDecision).toEqual(trustedBudgetDecision)
    }
    const editRequest = store.permissionRequests.find((request) => request.status === 'pending')!
    await replyRequestRuntime.replyCodingPermission({
      requestId: editRequest.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Approved from a later IPC request.',
    })

    expect(store.codingRuns.at(-1)?.status).toBe('waiting_permission')
    expect(store.codingRuns.at(-1)?.budgetDecision).toEqual(trustedBudgetDecision)
    const acceptanceRequest = store.permissionRequests.find((request) => request.origin === 'change_acceptance')!
    expect(acceptanceRequest).toMatchObject({ status: 'pending' })
    captureWorkspaceDiff.mockRejectedValueOnce(new Error('git diff unavailable'))
    await expect(replyRequestRuntime.replyCodingPermission({
      requestId: acceptanceRequest.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Accept only if the current Git diff can be recaptured.',
    })).rejects.toThrow('could not recapture the current managed-worktree diff')
    expect(completeWorkflowBuild).not.toHaveBeenCalled()
    expect(store.permissionRequests.find((request) => request.id === acceptanceRequest.id)).toMatchObject({ status: 'pending' })

    await replyRequestRuntime.replyCodingPermission({
      requestId: acceptanceRequest.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Accept the exact final Git diff.',
    })

    expect(store.codingRuns.at(-1)?.status).toBe('completed')
    expect(store.codingRuns.at(-1)?.configVersion).toBe(7)
    expect(completeWorkflowBuild).toHaveBeenCalledTimes(1)
    expect(store.codingRuns.at(-1)?.budgetDecision).toEqual(trustedBudgetDecision)
    expect(store.codingRuns.at(-1)?.runtimeCostSummary).toBeUndefined()
    expect(store.codingRuns.at(-1)?.budgetDecision?.reason).toContain('billing is opaque')
    expect(store.diffArtifacts[0]?.changedPaths).toEqual(['devflow-opencode-smoke.txt'])
    expect(captureWorkspaceDiff).toHaveBeenCalledWith({ worktreePath: '/tmp/worktree' })
    expect(fetcher.urls).toContain(
      'http://127.0.0.1:4097/permission/permission-cross-runtime/reply?directory=%2Ftmp%2Fworktree',
    )
  })

  it.each([
    { decision: 'rejected' as const, expectedStatus: 'interrupted' as const },
  ])('aborts and forgets a shared opencode session when a later request records $decision', async ({
    decision,
    expectedStatus,
  }) => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const fetcher = opencodeSequenceFetcher([
      {
        id: 'ses-cross-runtime-rejected',
        directory: '/tmp/worktree',
        permission: createDefaultOpencodePermissionRules(),
      },
      deferredOpencodeMessage({ info: {}, parts: [] }),
      [{
        id: 'permission-cross-runtime-rejected',
        sessionID: 'ses-cross-runtime-rejected',
        permission: 'edit',
        metadata: { filepath: 'devflow-opencode-smoke.txt' },
      }],
      true,
      [{
        id: 'permission-cross-runtime-rejected',
        sessionID: 'ses-cross-runtime-rejected',
        permission: 'edit',
      }],
      true,
      [],
      [],
    ])
    const engine = createOpencodeHttpCodingEngineAdapter({
      binaryPath: 'opencode',
      providerID: 'double',
      modelID: 'ark-code-latest',
      processManager: {
        ensure: vi.fn(async ({ projectId }) => ({
          baseUrl: 'http://127.0.0.1:4097',
          child: { exitCode: null, killed: false } as never,
          projectId,
        })),
      },
      resolveManagedDirectory: (directory) => directory,
      fetcher,
      permissionPollMs: 1,
      permissionDiscoveryTimeoutMs: 50,
    })
    let idSequence = 0
    const runtimeDependencies = {
      store,
      engine,
      budgetGuard: createAllowingBudgetGuard(),
      createWorkspace: async (input: {
        codingRunId: string
        project: LocalProject
      }) => managedWorkspace({
        id: `workspace-${input.codingRunId}`,
        projectId: input.project.id,
        codingRunId: input.codingRunId,
        sourcePath: input.project.path,
        worktreePath: '/tmp/worktree',
      }),
      deleteWorkspace: async (workspace: ManagedCodingWorkspace) => ({
        ...workspace,
        cleanupStatus: 'deleted' as const,
        deletedAt: '2026-06-17T00:01:00.000Z',
      }),
      idGenerator: (prefix = 'id') => `${prefix}-cross-runtime-rejected-${idSequence += 1}`,
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    }
    const runRequestRuntime = createCodingRuntime(runtimeDependencies)
    const replyRequestRuntime = createCodingRuntime(runtimeDependencies)

    const started = await runRequestRuntime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'double',
      userInstruction: 'Add the marker file.',
    })
    await replyRequestRuntime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision,
      comment: `${decision} from a later IPC request.`,
    })

    const abortUrl =
      'http://127.0.0.1:4097/session/ses-cross-runtime-rejected/abort?directory=%2Ftmp%2Fworktree'
    expect(fetcher.urls).toContain(abortUrl)
    expect(fetcher.urls).toContain(
      'http://127.0.0.1:4097/permission/permission-cross-runtime-rejected/reply?directory=%2Ftmp%2Fworktree',
    )
    expect(store.codingRuns.at(-1)?.status).toBe(expectedStatus)
    const requestCountAfterReject = fetcher.urls.length
    await engine.cancel({ codingRun: started.codingRun })
    expect(fetcher.urls).toHaveLength(requestCountAfterReject)
  })

  it('starts a fake coding run by creating a worktree and persisting the run bundle', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const runtime = createCodingRuntime({
      store,
      engine: createFakeCodingEngineAdapter(),
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-1'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    const result = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })

    expect(result.codingRun.status).toBe('waiting_permission')
    expect(store.workspaces).toHaveLength(1)
    expect(store.codingRuns).toEqual([result.codingRun])
    expect(store.codingEvents.map((event) => event.kind)).toEqual(['status', 'brief', 'permission'])
    expect(store.codingEvents[0]?.metadata?.codingExecutorSelection).toEqual({
      stateVersion: 1,
      id: 'coding-executor-native-fixture',
      version: 1,
      kind: 'native',
      capabilities:
        'approved_command,cancellation,permission_relay,structured_diff,workspace_edit,workspace_read',
      requestId: 'coding-run-1',
      objectiveDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      contextDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(store.permissionRequests).toHaveLength(1)
    expect(await readFile(path.join(store.workspaces[0]!.worktreePath, 'package.json'), 'utf8')).toContain('fixture')
  })

  it('completes through an executor without fabricating a permission request', async () => {
    const repo = await gitRepo()
    const store = Object.assign(new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    }), {
      getPolicySnapshot: vi.fn(async () => ({ version: 7 })),
    })
    const engine = createFakeCodingEngineAdapter()
    const compatibility = createCodingExecutorCompatibilityAdapter(engine)
    const start = vi.fn(async (input: Parameters<CodingExecutor['start']>[0]) => {
      expect(store.codingEvents).toEqual([
        expect.objectContaining({
          metadata: expect.objectContaining({ codingExecutorEventType: 'started' }),
        }),
      ])
      const started = await engine.start(input.runtimeContext)
      if (!('permissionRequest' in started)) {
        throw new Error('native no-permission fixture expected the fake approval request')
      }
      const completed = await engine.approvePermission({
        codingRun: started.codingRun,
        request: { ...started.permissionRequest, status: 'approved' },
        workspace: input.runtimeContext.workspace,
        project: input.runtimeContext.project,
        now: input.runtimeContext.now,
      })
      if ('questionRequest' in completed) throw new Error('Unexpected fake question')
      if ('permissionRequest' in completed) {
        throw new Error('native no-permission fixture unexpectedly requested permission')
      }
      return {
        kind: 'engine_completed' as const,
        ...completed,
        testEvidence: {
          id: 'native-test-evidence-1',
          runId: input.runtimeContext.run.id,
          nodeId: input.runtimeContext.node.id,
          projectId: input.runtimeContext.project.id,
          command: 'npm test',
          cwd: '<workspace>',
          status: 'passed' as const,
          exitCode: 0,
          durationMs: 1,
          stdout: '',
          stderr: '',
          summary: 'Native Tool saved test passed.',
          redacted: true,
          createdAt: input.runtimeContext.now,
        },
      }
    })
    const executor: CodingExecutor = {
      ...compatibility,
      descriptor: {
        ...compatibility.descriptor,
        id: 'coding-executor-native-no-permission',
        capabilities: [
          'cancellation',
          'structured_diff',
          'workspace_edit',
          'workspace_read',
        ],
      },
      start,
    }
    const runTestCommand = vi.fn(async () => ({
      status: 'passed' as const,
      exitCode: 0,
      durationMs: 1,
      stdout: 'unexpected duplicate test',
      stderr: '',
      redacted: true,
      summary: 'Unexpected duplicate test.',
    }))
    const runtime = createCodingRuntime({
      store,
      executor,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      runTestCommand,
      idGenerator: fixedIds('coding-run-no-permission'),
      now: fixedNow('2026-08-12T23:30:00.000Z'),
    })

    const result = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Complete without a permission turn.',
    })

    expect(result.codingRun.status).toBe('completed')
    expect(store.permissionRequests).toHaveLength(0)
    expect(store.permissionDecisions).toHaveLength(0)
    expect(store.diffArtifacts).toHaveLength(1)
    expect(store.testEvidence).toHaveLength(1)
    expect(store.testEvidence[0]?.id).toBe('native-test-evidence-1')
    expect(runTestCommand).not.toHaveBeenCalled()
    expect(start).toHaveBeenCalledWith({
      request: expect.objectContaining({
        id: 'coding-run-no-permission',
        authority: expect.objectContaining({ policyVersion: 7 }),
        scope: expect.objectContaining({
          localProjectId: 'project-1',
          managedWorkspaceId: expect.stringMatching(/^workspace-/),
        }),
        requiredCapabilities: [
          'cancellation',
          'structured_diff',
          'workspace_edit',
          'workspace_read',
        ],
      }),
      runtimeContext: expect.objectContaining({
        workspace: expect.objectContaining({ worktreePath: expect.any(String) }),
      }),
    })
    expect(start.mock.calls[0]?.[0].request).not.toHaveProperty('worktreePath')
    expect(start.mock.calls[0]?.[0].request).not.toHaveProperty('command')
    expect(
      store.codingEvents.find(
        (event) => event.metadata?.codingExecutorEventType === 'terminal',
      )?.metadata?.codingExecutorTerminalResult,
    ).toMatchObject({
      stateVersion: 1,
      requestId: 'coding-run-no-permission',
      stopReason: 'success',
      executor: {
        id: 'coding-executor-native-no-permission',
        version: 1,
        kind: 'native',
      },
      changedPaths: ['devflow-fake-change.txt'],
      diffArtifactId: 'coding-diff-coding-run-no-permission',
      cleanup: { status: 'not_required', reasonCode: 'workspace_retained_for_delivery' },
    })
    expect(
      store.codingEvents.find(
        (event) => event.metadata?.codingExecutorEventType === 'terminal',
      )?.metadata?.codingExecutorTurn,
    ).toMatchObject({
      status: 'terminal',
      checkpointVersion: 1,
      events: [
        { sequence: 1, type: 'started' },
        { sequence: 2, type: 'terminal' },
      ],
    })
  })

  it('bootstraps a native executor workspace before the executor can run its saved test', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createFakeCodingEngineAdapter()
    const compatibility = createCodingExecutorCompatibilityAdapter(engine)
    const order: string[] = []
    const runDependencyBootstrap = vi.fn(async (): Promise<DependencyBootstrapEvidence> => {
      order.push('bootstrap')
      return {
        id: 'bootstrap-native-before-test',
        codingRunId: 'coding-run-native-bootstrap',
        runId: 'run-1',
        nodeId: 'node-build',
        projectId: 'project-1',
        command: 'npm ci',
        status: 'passed',
        exitCode: 0,
        durationMs: 12,
        stdout: 'installed',
        stderr: '',
        summary: 'Native dependencies installed.',
        dependencyHash: 'native-dependency-hash',
        redacted: true,
        createdAt: '2026-08-12T23:32:00.000Z',
      }
    })
    const start = vi.fn(async (input: Parameters<CodingExecutor['start']>[0]) => {
      order.push('executor')
      expect(runDependencyBootstrap).toHaveBeenCalledTimes(1)
      const started = await engine.start(input.runtimeContext)
      if (!('permissionRequest' in started)) {
        throw new Error('native bootstrap fixture expected the fake approval request')
      }
      const completed = await engine.approvePermission({
        codingRun: started.codingRun,
        request: { ...started.permissionRequest, status: 'approved' },
        workspace: input.runtimeContext.workspace,
        project: input.runtimeContext.project,
        now: input.runtimeContext.now,
      })
      if ('questionRequest' in completed) throw new Error('Unexpected fake question')
      if ('permissionRequest' in completed) {
        throw new Error('native bootstrap fixture unexpectedly requested permission')
      }
      const { bootstrapEvidence: _engineBootstrapEvidence, ...completedWithoutBootstrap } = completed
      return {
        kind: 'engine_completed' as const,
        ...completedWithoutBootstrap,
        testEvidence: {
          id: 'native-test-evidence-bootstrap',
          runId: input.runtimeContext.run.id,
          nodeId: input.runtimeContext.node.id,
          projectId: input.runtimeContext.project.id,
          command: 'npm test',
          cwd: '<workspace>',
          status: 'passed' as const,
          exitCode: 0,
          durationMs: 1,
          stdout: '',
          stderr: '',
          summary: 'Native Tool saved test passed after bootstrap.',
          redacted: true,
          createdAt: input.runtimeContext.now,
        },
      }
    })
    const executor: CodingExecutor = {
      ...compatibility,
      descriptor: {
        ...compatibility.descriptor,
        id: 'coding-executor-native',
        kind: 'native',
        capabilities: [
          'cancellation',
          'structured_diff',
          'workspace_edit',
          'workspace_read',
        ],
      },
      start,
    }
    const runtime = createCodingRuntime({
      store,
      executor,
      runDependencyBootstrap,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-native-bootstrap'),
      now: fixedNow('2026-08-12T23:32:00.000Z'),
    })

    const result = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Bootstrap before running the saved test.',
    })

    expect(result.codingRun).toMatchObject({
      status: 'completed',
      bootstrapEvidenceId: 'bootstrap-native-before-test',
      testEvidenceId: 'native-test-evidence-bootstrap',
    })
    expect(order).toEqual(['bootstrap', 'executor'])
    expect(runDependencyBootstrap).toHaveBeenCalledTimes(1)
    expect(store.bootstrapEvidence).toHaveLength(1)
  })

  it('pauses for exact dependency approval before native provider or Tool work, then resumes once', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const executor = createCodingExecutorCompatibilityAdapter(createFakeCodingEngineAdapter())
    executor.descriptor = {
      ...executor.descriptor,
      id: 'coding-executor-native',
      kind: 'native',
    }
    const start = vi.spyOn(executor, 'start')
    const runDependencyBootstrap = vi.fn(async (
      input: Parameters<CodingRuntimeDependencyBootstrapRunner>[0],
    ): Promise<DependencyBootstrapEvidence> => ({
      id: 'bootstrap-native-needs-approval',
      codingRunId: 'coding-run-native-bootstrap-denied',
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      command: 'npm install',
      status: input.approvedNonFrozenInstall ? 'passed' : 'needs_approval',
      exitCode: input.approvedNonFrozenInstall ? 0 : null,
      durationMs: input.approvedNonFrozenInstall ? 12 : 0,
      stdout: '',
      stderr: '',
      summary: input.approvedNonFrozenInstall
        ? 'Approved dependency installation passed.'
        : 'Dependency installation requires explicit approval.',
      dependencyHash: 'native-needs-approval-hash',
      redacted: true,
      createdAt: '2026-08-12T23:33:00.000Z',
    }))
    const worktreeRoot = await tempDir('devflow-worktrees-')
    const runtime = createCodingRuntime({
      store,
      executor,
      runDependencyBootstrap,
      worktreeRoot,
      idGenerator: fixedIds('coding-run-native-bootstrap-denied'),
      now: fixedNow('2026-08-12T23:33:00.000Z'),
    })

    const resultPromise = runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Do not run before dependencies are safe.',
    })

    // This includes real Git worktree creation; Windows CI can exceed waitFor's 1s default.
    await vi.waitFor(() => {
      expect(store.permissionRequests).toEqual([
        expect.objectContaining({
          origin: 'dependency_bootstrap',
          permission: 'install',
          command: 'npm install',
          status: 'pending',
        }),
      ])
    }, { timeout: process.platform === 'win32' ? 10_000 : 1_000 })
    expect(start).not.toHaveBeenCalled()
    expect(store.diffArtifacts).toHaveLength(0)
    const bootstrapRequest = store.permissionRequests[0]!

    const replyRuntime = createCodingRuntime({
      store,
      executor,
      runDependencyBootstrap,
      worktreeRoot,
      idGenerator: fixedIds('reply-native-bootstrap-approved'),
      now: fixedNow('2026-08-12T23:33:30.000Z'),
    })
    await replyRuntime.replyCodingPermission({
      requestId: bootstrapRequest.id,
      codingRunId: bootstrapRequest.codingRunId,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Approve the exact dependency snapshot once.',
    })

    const result = await resultPromise
    expect(result.codingRun.status).toBe('waiting_permission')
    expect(start).toHaveBeenCalledOnce()
    expect(runDependencyBootstrap).toHaveBeenCalledTimes(2)
    expect(runDependencyBootstrap.mock.calls[1]?.[0]).toMatchObject({
      approvedNonFrozenInstall: {
        command: 'npm install',
        dependencyHash: 'native-needs-approval-hash',
      },
    })
    expect(runDependencyBootstrap.mock.calls[1]?.[0]).not.toHaveProperty('previousDependencyHash')
    expect(store.permissionRequests).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: bootstrapRequest.id,
        origin: 'dependency_bootstrap',
        status: 'approved',
      }),
      expect.objectContaining({ status: 'pending' }),
    ]))
    expect(store.permissionDecisions).toContainEqual(expect.objectContaining({
      requestId: bootstrapRequest.id,
      decision: 'approved',
      decidedBy: 'user-1',
    }))
    expect(store.bootstrapEvidence).toEqual([
      expect.objectContaining({ status: 'passed', dependencyHash: 'native-needs-approval-hash' }),
    ])
  })

  it('rejects dependency bootstrap without starting the native executor', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const executor = createCodingExecutorCompatibilityAdapter(createFakeCodingEngineAdapter())
    executor.descriptor = {
      ...executor.descriptor,
      id: 'coding-executor-native',
      kind: 'native',
    }
    const start = vi.spyOn(executor, 'start')
    const runtime = createCodingRuntime({
      store,
      executor,
      runDependencyBootstrap: async () => ({
        id: 'bootstrap-native-rejected',
        codingRunId: 'coding-run-native-bootstrap-rejected',
        runId: 'run-1',
        nodeId: 'node-build',
        projectId: 'project-1',
        command: 'npm install',
        status: 'needs_approval',
        exitCode: null,
        durationMs: 0,
        stdout: '',
        stderr: '',
        summary: 'Dependency installation requires explicit approval.',
        dependencyHash: 'native-rejected-hash',
        redacted: true,
        createdAt: '2026-08-12T23:34:00.000Z',
      }),
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-native-bootstrap-rejected'),
      now: fixedNow('2026-08-12T23:34:00.000Z'),
    })

    const resultPromise = runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Stop when dependency installation is rejected.',
    })
    await vi.waitFor(() => expect(store.permissionRequests).toHaveLength(1), {
      timeout: process.platform === 'win32' ? 10_000 : 1_000,
    })
    const request = store.permissionRequests[0]!

    await runtime.replyCodingPermission({
      requestId: request.id,
      codingRunId: request.codingRunId,
      decidedBy: 'user-1',
      decision: 'rejected',
      comment: 'Reject non-frozen installation.',
    })

    await expect(resultPromise).resolves.toEqual(expect.objectContaining({
      codingRun: expect.objectContaining({
        status: 'interrupted',
        summary: 'Dependency bootstrap permission was rejected; Coding Agent was interrupted.',
      }),
    }))
    expect(start).not.toHaveBeenCalled()
    expect(store.permissionRequests).toEqual([
      expect.objectContaining({ origin: 'dependency_bootstrap', status: 'rejected' }),
    ])
    expect(store.codingEvents.at(-1)?.metadata?.codingExecutorTerminalResult).toMatchObject({
      stopReason: 'cancelled',
    })
  })

  it('expires a pending bootstrap approval after restart without running the install or executor', async () => {
    const interrupted = codingRun({
      id: 'coding-run-bootstrap-restart',
      status: 'waiting_permission',
      managedWorkspaceId: 'workspace-bootstrap-restart',
      summary: 'Waiting for bootstrap approval.',
    })
    const workspace = managedWorkspace({
      id: 'workspace-bootstrap-restart',
      codingRunId: interrupted.id,
      projectId: interrupted.projectId,
    })
    const store = new MemoryCodingStore({
      codingRuns: [interrupted],
      workspaces: [workspace],
    })
    store.permissionRequests.push({
      id: 'coding-permission-bootstrap-restart',
      codingRunId: interrupted.id,
      runId: interrupted.runId,
      nodeId: interrupted.nodeId,
      origin: 'dependency_bootstrap',
      permission: 'install',
      title: 'Install dependencies without a lockfile',
      command: 'npm install',
      risk: 'warn',
      reasons: ['Approval is required.'],
      status: 'pending',
      requestedAt: '2026-08-12T23:34:00.000Z',
      expiresAt: '2026-08-12T23:39:00.000Z',
    })
    const executor = createCodingExecutorCompatibilityAdapter(createFakeCodingEngineAdapter())
    executor.descriptor = {
      ...executor.descriptor,
      id: 'coding-executor-native',
      kind: 'native',
    }
    const start = vi.spyOn(executor, 'start')
    const cancel = vi.spyOn(executor, 'cancel')
    const cleanupWorkspace = vi.fn(async () => {
      const deleted = {
        ...workspace,
        deletedAt: '2026-08-12T23:40:00.000Z',
        cleanupStatus: 'deleted' as const,
      }
      await store.saveManagedCodingWorkspace(deleted)
      return deleted
    })
    const runtime = createCodingRuntime({
      store,
      executor,
      cleanupWorkspace,
      idGenerator: fixedIds(
        'coding-permission-decision-bootstrap-restart',
        'coding-event-bootstrap-restart',
      ),
      now: fixedNow('2026-08-12T23:40:00.000Z'),
    })

    await expect(runtime.recoverCodingAgentRuns()).resolves.toEqual([
      expect.objectContaining({
        id: interrupted.id,
        status: 'timed_out',
        summary: 'Dependency bootstrap permission expired; Coding Agent timed out.',
      }),
    ])
    expect(start).not.toHaveBeenCalled()
    expect(cancel).not.toHaveBeenCalled()
    expect(cleanupWorkspace).toHaveBeenCalledOnce()
    expect(store.permissionRequests).toEqual([
      expect.objectContaining({ status: 'expired' }),
    ])
    expect(store.permissionDecisions).toEqual([
      expect.objectContaining({ decision: 'expired', decidedBy: 'devflow-recovery' }),
    ])
  })

  it.each(['preparing', 'bootstrapping', 'applying', 'testing'] as const)(
    'fails an interrupted native %s settlement closed on startup without repeating work',
    async (status) => {
      const interrupted = codingRun({
        id: `coding-run-interrupted-${status}`,
        status,
        summary: `Interrupted during ${status}.`,
      })
      const store = new MemoryCodingStore({ codingRuns: [interrupted] })
      const compatibility = createCodingExecutorCompatibilityAdapter(createFakeCodingEngineAdapter())
      const executor: CodingExecutor = {
        ...compatibility,
        descriptor: {
          ...compatibility.descriptor,
          id: 'coding-executor-native',
          kind: 'native',
        },
      }
      const cancel = vi.spyOn(executor, 'cancel')
      const runtime = createCodingRuntime({
        store,
        executor,
        idGenerator: fixedIds(
          `native-${status}-failure-event`,
          `native-${status}-terminal-event`,
        ),
        now: fixedNow('2026-08-12T23:35:00.000Z'),
      })

      await expect(runtime.recoverCodingAgentRuns()).resolves.toEqual([
        expect.objectContaining({
          id: interrupted.id,
          status: 'failed',
          summary: expect.stringContaining('was interrupted'),
        }),
      ])
      expect(store.codingEvents).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'error', redacted: true }),
        expect.objectContaining({
          metadata: expect.objectContaining({
            codingExecutorTerminalResult: expect.objectContaining({
              stopReason: 'failure',
              cleanup: {
                status: 'not_required',
                reasonCode: 'workspace_retained_for_recovery',
              },
            }),
          }),
        }),
      ]))
      expect(cancel).toHaveBeenCalledTimes(status === 'preparing' ? 1 : 0)
    },
  )

  it.each(['preparing', 'running', 'applying', 'testing'] as const)(
    'fails an interrupted OpenCode %s run closed without restarting the Provider and retains its worktree',
    async (status) => {
      const interrupted = opencodeCodingRun({
        id: `coding-run-opencode-restart-${status}`,
        managedWorkspaceId: `workspace-opencode-restart-${status}`,
        status,
        summary: `OpenCode was ${status}.`,
      })
      const workspace = managedWorkspace({
        id: interrupted.managedWorkspaceId!,
        codingRunId: interrupted.id,
        projectId: interrupted.projectId,
      })
      const store = new MemoryCodingStore({ codingRuns: [interrupted], workspaces: [workspace] })
      const engine = createSpyCodingEngine('opencode-http')
      const deleteWorkspace = vi.fn(async () => {
        throw new Error('recovery must retain the managed worktree')
      })
      const cleanupWorkspace = vi.fn(async () => {
        throw new Error('recovery must retain the managed worktree')
      })
      const runtime = createCodingRuntime({
        store,
        engine,
        deleteWorkspace,
        cleanupWorkspace,
        idGenerator: fixedIds(
          `opencode-${status}-failure-event`,
          `opencode-${status}-terminal-event`,
        ),
        now: fixedNow('2026-08-12T23:40:00.000Z'),
      })

      await expect(runtime.recoverCodingAgentRuns()).resolves.toEqual([
        expect.objectContaining({
          id: interrupted.id,
          status: 'failed',
          summary: expect.stringContaining('cannot be resumed'),
        }),
      ])
      expect(engine.ensure).not.toHaveBeenCalled()
      expect(engine.start).not.toHaveBeenCalled()
      expect(engine.approvePermission).not.toHaveBeenCalled()
      expect(engine.cancel).not.toHaveBeenCalled()
      expect(deleteWorkspace).not.toHaveBeenCalled()
      expect(cleanupWorkspace).not.toHaveBeenCalled()
      expect(store.workspaces).toEqual([workspace])
      expect(store.codingEvents.at(-1)?.metadata?.codingExecutorTerminalResult).toMatchObject({
        stopReason: 'failure',
        cleanup: {
          status: 'not_required',
          reasonCode: 'workspace_retained_for_recovery',
        },
      })
    },
  )

  it('settles an in-flight OpenCode Provider trace as possibly delivered instead of retrying it after restart', async () => {
    const interrupted = opencodeCodingRun({
      id: 'coding-run-opencode-provider-restart',
      status: 'running',
    })
    const store = new MemoryCodingStore({ codingRuns: [interrupted] })
    store.codingEvents.push({
      id: 'event-opencode-provider-started',
      codingRunId: interrupted.id,
      runId: interrupted.runId,
      nodeId: interrupted.nodeId,
      sequence: 1,
      kind: 'tool_call',
      message: 'Provider call started.',
      timestamp: '2026-08-12T23:39:00.000Z',
      metadata: {
        providerCall: {
          stateVersion: 1,
          requestId: 'provider-call-before-restart',
          codingRunId: interrupted.id,
          phase: 'initial',
          attempt: 1,
          providerId: 'double',
          model: 'ark-code-latest',
          status: 'started',
          startedAt: '2026-08-12T23:39:00.000Z',
          timeoutMs: 60_000,
          promptChars: 120,
          promptBytes: 120,
          promptDigest: 'a'.repeat(64),
          manifestPathCount: 0,
          excerptCount: 0,
          maxOutputTokens: 1_024,
          deliveryState: 'possibly_delivered',
          billingState: 'unknown',
          retryable: false,
          redacted: true,
        },
      },
      redacted: true,
    })
    const engine = createSpyCodingEngine('opencode-http')
    const runtime = createCodingRuntime({
      store,
      engine,
      now: fixedNow('2026-08-12T23:40:00.000Z'),
    })

    await runtime.recoverCodingAgentRuns()

    expect(engine.start).not.toHaveBeenCalled()
    expect(engine.approvePermission).not.toHaveBeenCalled()
    const terminalTrace = store.codingEvents
      .map((event) => event.metadata?.providerCall)
      .find((trace) =>
        typeof trace === 'object' &&
        trace !== null &&
        (trace as Record<string, unknown>).status === 'failed'
      )
    expect(terminalTrace).toMatchObject({
      requestId: 'provider-call-before-restart',
      status: 'failed',
      deliveryState: 'possibly_delivered',
      billingState: 'unknown',
      retryable: true,
      errorCode: 'unknown_provider_failure',
      sanitizedCause: 'runtime_restarted_before_terminal_observation',
    })
  })

  it.each(['execution_authorization', 'change_acceptance'] as const)(
    're-publishes an unexpired OpenCode %s after restart without contacting the Provider',
    async (origin) => {
      const interrupted = opencodeCodingRun({
        id: `coding-run-opencode-republish-${origin}`,
        managedWorkspaceId: `workspace-opencode-republish-${origin}`,
      })
      const workspace = managedWorkspace({
        id: interrupted.managedWorkspaceId!,
        codingRunId: interrupted.id,
      })
      const request = codingPermissionRequest(interrupted, {
        id: `permission-opencode-republish-${origin}`,
        origin,
        permission: origin === 'change_acceptance' ? 'patch' : 'write',
        expiresAt: '2026-08-12T23:50:00.000Z',
      })
      const store = new MemoryCodingStore({ codingRuns: [interrupted], workspaces: [workspace] })
      store.permissionRequests.push(request)
      const engine = createSpyCodingEngine('opencode-http')
      const publishPermission = vi.fn()
      const schedulePermissionTimeout = vi.fn()
      const runtime = createCodingRuntime({
        store,
        engine,
        publisher: {
          publishRunStatus: vi.fn(),
          publishEvent: vi.fn(),
          publishPermission,
        },
        schedulePermissionTimeout,
        now: fixedNow('2026-08-12T23:40:00.000Z'),
      })

      await expect(runtime.recoverCodingAgentRuns()).resolves.toEqual([interrupted])
      expect(publishPermission).toHaveBeenCalledOnce()
      expect(publishPermission).toHaveBeenCalledWith(request)
      expect(schedulePermissionTimeout).toHaveBeenCalledOnce()
      expect(engine.ensure).not.toHaveBeenCalled()
      expect(engine.start).not.toHaveBeenCalled()
      expect(engine.approvePermission).not.toHaveBeenCalled()
      expect(engine.cancel).not.toHaveBeenCalled()
      expect(store.permissionRequests).toEqual([request])
      expect(store.permissionDecisions).toEqual([])
      expect(store.workspaces).toEqual([workspace])
    },
  )

  it.each(['execution_authorization', 'change_acceptance'] as const)(
    'expires an OpenCode %s after restart without Provider or Workflow side effects and retains its worktree',
    async (origin) => {
      const interrupted = opencodeCodingRun({
        id: `coding-run-opencode-expired-${origin}`,
        managedWorkspaceId: `workspace-opencode-expired-${origin}`,
      })
      const workspace = managedWorkspace({
        id: interrupted.managedWorkspaceId!,
        codingRunId: interrupted.id,
      })
      const request = codingPermissionRequest(interrupted, {
        id: `permission-opencode-expired-${origin}`,
        origin,
        permission: origin === 'change_acceptance' ? 'patch' : 'write',
        expiresAt: '2026-08-12T23:39:59.999Z',
      })
      const store = new MemoryCodingStore({ codingRuns: [interrupted], workspaces: [workspace] })
      store.permissionRequests.push(request)
      const engine = createSpyCodingEngine('opencode-http')
      const completeWorkflowBuild = vi.fn()
      const deleteWorkspace = vi.fn(async () => {
        throw new Error('expired recovery must retain the managed worktree')
      })
      const cleanupWorkspace = vi.fn(async () => {
        throw new Error('expired recovery must retain the managed worktree')
      })
      const runtime = createCodingRuntime({
        store,
        engine,
        completeWorkflowBuild,
        deleteWorkspace,
        cleanupWorkspace,
        idGenerator: fixedIds(
          `opencode-${origin}-expired-decision`,
          `opencode-${origin}-expired-event`,
          `opencode-${origin}-expired-terminal`,
        ),
        now: fixedNow('2026-08-12T23:40:00.000Z'),
      })

      await expect(runtime.recoverCodingAgentRuns()).resolves.toEqual([
        expect.objectContaining({ id: interrupted.id, status: 'timed_out' }),
      ])
      expect(engine.ensure).not.toHaveBeenCalled()
      expect(engine.start).not.toHaveBeenCalled()
      expect(engine.approvePermission).not.toHaveBeenCalled()
      expect(engine.cancel).not.toHaveBeenCalled()
      expect(completeWorkflowBuild).not.toHaveBeenCalled()
      expect(deleteWorkspace).not.toHaveBeenCalled()
      expect(cleanupWorkspace).not.toHaveBeenCalled()
      expect(store.permissionRequests).toEqual([
        expect.objectContaining({ id: request.id, status: 'expired' }),
      ])
      expect(store.permissionDecisions).toEqual([
        expect.objectContaining({
          requestId: request.id,
          decision: 'expired',
          decidedBy: 'devflow-recovery',
        }),
      ])
      expect(store.workspaces).toEqual([workspace])
      expect(store.codingEvents.at(-1)?.metadata?.codingExecutorTerminalResult).toMatchObject({
        stopReason: 'timeout',
        cleanup: {
          status: 'not_required',
          reasonCode: 'workspace_retained_for_recovery',
        },
      })
    },
  )

  it('fails an unrecoverable OpenCode tool permission closed and preserves its managed worktree', async () => {
    const interrupted = opencodeCodingRun({
      id: 'coding-run-opencode-tool-restart',
      managedWorkspaceId: 'workspace-opencode-tool-restart',
    })
    const workspace = managedWorkspace({
        id: interrupted.managedWorkspaceId!,
      codingRunId: interrupted.id,
    })
    const request = codingPermissionRequest(interrupted, {
      id: 'permission-opencode-tool-restart',
      origin: 'coding_executor',
      permission: 'bash',
      command: 'npm test',
      expiresAt: '2026-08-12T23:50:00.000Z',
    })
    const store = new MemoryCodingStore({ codingRuns: [interrupted], workspaces: [workspace] })
    store.permissionRequests.push(request)
    const engine = createSpyCodingEngine('opencode-http')
    const deleteWorkspace = vi.fn(async () => {
      throw new Error('failed recovery must retain the managed worktree')
    })
    const runtime = createCodingRuntime({
      store,
      engine,
      deleteWorkspace,
      idGenerator: fixedIds(
        'opencode-tool-recovery-decision',
        'opencode-tool-recovery-error',
        'opencode-tool-recovery-result',
        'opencode-tool-recovery-terminal',
      ),
      now: fixedNow('2026-08-12T23:40:00.000Z'),
    })

    await expect(runtime.recoverCodingAgentRuns()).resolves.toEqual([
      expect.objectContaining({
        id: interrupted.id,
        status: 'failed',
        summary: expect.stringContaining('cannot be resumed'),
      }),
    ])
    expect(engine.start).not.toHaveBeenCalled()
    expect(engine.approvePermission).not.toHaveBeenCalled()
    expect(engine.cancel).not.toHaveBeenCalled()
    expect(deleteWorkspace).not.toHaveBeenCalled()
    expect(store.permissionRequests).toEqual([
      expect.objectContaining({ id: request.id, status: 'rejected' }),
    ])
    expect(store.permissionDecisions).toEqual([
      expect.objectContaining({
        requestId: request.id,
        decision: 'rejected',
        decidedBy: 'devflow-recovery',
      }),
    ])
    expect(store.workspaces).toEqual([workspace])
  })

  it('does not resume an already-approved OpenCode tool permission after restart', async () => {
    const interrupted = opencodeCodingRun({ id: 'coding-run-opencode-approved-tool-restart' })
    const request = codingPermissionRequest(interrupted, {
      id: 'permission-opencode-approved-tool-restart',
      origin: 'coding_executor',
      permission: 'edit',
      filePath: 'src/app.ts',
      status: 'approved',
    })
    const store = new MemoryCodingStore({ codingRuns: [interrupted] })
    store.permissionRequests.push(request)
    store.permissionDecisions.push({
      id: 'decision-opencode-approved-tool-restart',
      requestId: request.id,
      codingRunId: interrupted.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Approved before restart.',
      decidedAt: '2026-08-12T23:39:00.000Z',
    })
    const engine = createSpyCodingEngine('opencode-http')
    const runtime = createCodingRuntime({
      store,
      engine,
      idGenerator: fixedIds(
        'opencode-approved-tool-recovery-error',
        'opencode-approved-tool-recovery-terminal',
      ),
      now: fixedNow('2026-08-12T23:40:00.000Z'),
    })

    await expect(runtime.recoverCodingAgentRuns()).resolves.toEqual([
      expect.objectContaining({ id: interrupted.id, status: 'failed' }),
    ])
    expect(engine.start).not.toHaveBeenCalled()
    expect(engine.approvePermission).not.toHaveBeenCalled()
    expect(engine.cancel).not.toHaveBeenCalled()
    expect(store.permissionRequests).toEqual([request])
    expect(store.permissionDecisions).toHaveLength(1)
  })

  it('rejects a missing executor capability before provider, workspace, or reservation side effects', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createFakeCodingEngineAdapter()
    const ensure = vi.spyOn(engine, 'ensure')
    const start = vi.spyOn(engine, 'start')
    const executor = createCodingExecutorCompatibilityAdapter(engine)
    executor.descriptor = {
      ...executor.descriptor,
      capabilities: executor.descriptor.capabilities.filter(
        (capability) => capability !== 'structured_diff',
      ),
    }
    const createWorkspace = vi.fn(async () => {
      throw new Error('workspace must not be created after capability denial')
    })
    const runtime = createCodingRuntime({
      store,
      executor,
      createWorkspace,
      idGenerator: fixedIds('coding-run-capability-denied'),
      now: fixedNow('2026-08-12T23:31:00.000Z'),
    })

    await expect(runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Do not run without a structured diff.',
    })).rejects.toThrow('coding_executor_capability_unavailable')

    expect(ensure).not.toHaveBeenCalled()
    expect(start).not.toHaveBeenCalled()
    expect(createWorkspace).not.toHaveBeenCalled()
    expect(store.codingRuns).toHaveLength(0)
  })

  it('rejects an unavailable executor before provider, workspace, or reservation side effects', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createUnconfiguredCodingEngineAdapter()
    const ensure = vi.spyOn(engine, 'ensure')
    const createWorkspace = vi.fn()
    const runtime = createCodingRuntime({
      store,
      engine,
      createWorkspace,
      idGenerator: fixedIds('coding-run-unavailable'),
      now: fixedNow('2026-08-12T23:32:00.000Z'),
    })

    await expect(runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'not-configured',
      userInstruction: 'Fail before side effects.',
    })).rejects.toThrow('coding_executor_unavailable')

    expect(ensure).not.toHaveBeenCalled()
    expect(createWorkspace).not.toHaveBeenCalled()
    expect(store.codingRuns).toHaveLength(0)
  })

  it('atomically reserves one run before concurrent starts can reach the coding engine', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const originalListCodingAgentRuns = store.listCodingAgentRuns.bind(store)
    let initialReads = 0
    let releaseInitialReads: (() => void) | undefined
    const initialReadsReady = new Promise<void>((resolve) => {
      releaseInitialReads = resolve
    })
    vi.spyOn(store, 'listCodingAgentRuns').mockImplementation(async (runId?: string) => {
      if (!runId && initialReads < 2) {
        initialReads += 1
        if (initialReads === 2) {
          releaseInitialReads?.()
        }
        await initialReadsReady
        return []
      }
      return originalListCodingAgentRuns(runId)
    })
    const engine = createFakeCodingEngineAdapter()
    const start = vi.spyOn(engine, 'start')
    let idSequence = 0
    const runtimeDependencies = {
      store,
      engine,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: (prefix = 'id') => `${prefix}-concurrent-start-${idSequence += 1}`,
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    }
    const runtimeA = createCodingRuntime(runtimeDependencies)
    const runtimeB = createCodingRuntime(runtimeDependencies)
    const request = {
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    }

    const results = await Promise.allSettled([
      runtimeA.runCodingAgent(request),
      runtimeB.runCodingAgent(request),
    ])

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    expect(results.filter((result) => result.status === 'rejected')).toHaveLength(1)
    expect(start).toHaveBeenCalledOnce()
    expect(store.codingRuns).toHaveLength(1)
    expect(store.workspaces).toHaveLength(1)
    expect(store.permissionRequests).toHaveLength(1)
  })

  it('rolls back the provider session and workspace when the atomic startup bundle cannot persist', async () => {
    const repo = await gitRepo()
    const workspace = managedWorkspace({
      id: 'workspace-startup-bundle-failure',
      codingRunId: 'coding-run-startup-bundle-failure',
      sourcePath: repo,
      worktreePath: '/tmp/startup-bundle-failure-worktree',
    })
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const originalCommitCodingAgentMutation = store.commitCodingAgentMutation.bind(store)
    vi.spyOn(store, 'commitCodingAgentMutation').mockImplementation(async (mutation) => {
      if (mutation.run?.status === 'waiting_permission') {
        throw new Error('startup bundle persistence failed')
      }
      return originalCommitCodingAgentMutation(mutation)
    })
    const engine = createFakeCodingEngineAdapter()
    const cancel = vi.spyOn(engine, 'cancel')
    const deleteWorkspace = vi.fn(async (input: ManagedCodingWorkspace) => ({
      ...input,
      cleanupStatus: 'deleted' as const,
      deletedAt: '2026-06-17T00:00:01.000Z',
    }))
    const runtime = createCodingRuntime({
      store,
      engine,
      createWorkspace: async () => workspace,
      deleteWorkspace,
      idGenerator: fixedIds('coding-run-startup-bundle-failure'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    await expect(runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Start atomically.',
    })).rejects.toThrow('startup bundle persistence failed')

    expect(cancel).toHaveBeenCalledOnce()
    expect(deleteWorkspace).toHaveBeenCalledWith(workspace)
    expect(store.permissionRequests).toHaveLength(0)
    expect(store.codingEvents.some((event) => event.kind === 'brief' || event.kind === 'permission')).toBe(false)
    expect(store.codingRuns).toEqual([
      expect.objectContaining({
        id: 'coding-run-startup-bundle-failure',
        status: 'failed',
        managedWorkspaceId: workspace.id,
      }),
    ])
    expect(store.workspaces).toEqual([
      expect.objectContaining({ id: workspace.id, cleanupStatus: 'deleted' }),
    ])
  })

  it('cancels by the reserved run id when an engine returns a malformed startup identity', async () => {
    const repo = await gitRepo()
    const workspace = managedWorkspace({
      id: 'workspace-malformed-startup',
      codingRunId: 'coding-run-malformed-startup',
      sourcePath: repo,
      worktreePath: '/tmp/malformed-startup-worktree',
    })
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const delegate = createFakeCodingEngineAdapter()
    const engine: CodingEngineAdapter = {
      ...delegate,
      async start(input) {
        const bundle = await delegate.start(input)
        return {
          ...bundle,
          codingRun: { ...bundle.codingRun, id: 'unexpected-provider-run-id' },
        }
      },
    }
    const cancel = vi.spyOn(engine, 'cancel')
    const deleteWorkspace = vi.fn(async (input: ManagedCodingWorkspace) => ({
      ...input,
      cleanupStatus: 'deleted' as const,
      deletedAt: '2026-06-17T00:00:01.000Z',
    }))
    const runtime = createCodingRuntime({
      store,
      engine,
      createWorkspace: async () => workspace,
      deleteWorkspace,
      idGenerator: fixedIds('coding-run-malformed-startup', 'malformed-failure-event'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    await expect(runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Reject malformed ownership.',
    })).rejects.toThrow('Coding Agent mutation cannot change the run identity')

    expect(cancel).toHaveBeenCalledWith({
      codingRun: expect.objectContaining({ id: 'coding-run-malformed-startup' }),
    })
    expect(deleteWorkspace).toHaveBeenCalledWith(workspace)
    expect(store.codingRuns).toEqual([
      expect.objectContaining({ id: 'coding-run-malformed-startup', status: 'failed' }),
    ])
  })

  it('links a recoverable workspace when its first registration and physical cleanup both fail', async () => {
    const repo = await gitRepo()
    const workspace = managedWorkspace({
      id: 'workspace-registration-cleanup-failure',
      codingRunId: 'coding-run-registration-cleanup-failure',
      sourcePath: repo,
      worktreePath: '/tmp/registration-cleanup-failure-worktree',
    })
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const saveWorkspace = vi.spyOn(store, 'saveManagedCodingWorkspace')
    saveWorkspace.mockRejectedValueOnce(new Error('workspace registration unavailable'))
    const engine = createFakeCodingEngineAdapter()
    const start = vi.spyOn(engine, 'start')
    const deleteWorkspace = vi.fn(async () => {
      throw new Error('worktree is still busy')
    })
    const runtime = createCodingRuntime({
      store,
      engine,
      createWorkspace: async () => workspace,
      deleteWorkspace,
      idGenerator: fixedIds('coding-run-registration-cleanup-failure', 'cleanup-failure-event'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    await expect(runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Register the worktree safely.',
    })).rejects.toThrow('coding workspace registration failed and cleanup did not complete')

    expect(start).not.toHaveBeenCalled()
    expect(deleteWorkspace).toHaveBeenCalledWith(workspace)
    expect(saveWorkspace).toHaveBeenCalledTimes(2)
    expect(store.workspaces).toEqual([
      expect.objectContaining({
        id: workspace.id,
        cleanupStatus: 'cleanup_failed',
        cleanupError: 'worktree is still busy',
      }),
    ])
    expect(store.codingRuns).toEqual([
      expect.objectContaining({
        id: 'coding-run-registration-cleanup-failure',
        status: 'preparing',
        managedWorkspaceId: workspace.id,
      }),
    ])
    expect(store.codingEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'error',
        metadata: { sessionCleanupStatus: 'cleanup_failed' },
      }),
    ]))
  })

  it('cleans the workspace and terminalizes its reservation when workspace linking throws', async () => {
    const repo = await gitRepo()
    const workspace = managedWorkspace({
      id: 'workspace-link-failure',
      codingRunId: 'coding-run-link-failure',
      sourcePath: repo,
      worktreePath: '/tmp/workspace-link-failure-worktree',
    })
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const originalCommitCodingAgentMutation = store.commitCodingAgentMutation.bind(store)
    vi.spyOn(store, 'commitCodingAgentMutation').mockImplementation(async (mutation) => {
      if (mutation.run?.status === 'preparing' && mutation.run.managedWorkspaceId) {
        throw new Error('workspace link persistence failed')
      }
      return originalCommitCodingAgentMutation(mutation)
    })
    const engine = createFakeCodingEngineAdapter()
    const start = vi.spyOn(engine, 'start')
    const deleteWorkspace = vi.fn(async (input: ManagedCodingWorkspace) => ({
      ...input,
      cleanupStatus: 'deleted' as const,
      deletedAt: '2026-06-17T00:00:01.000Z',
    }))
    const runtime = createCodingRuntime({
      store,
      engine,
      createWorkspace: async () => workspace,
      deleteWorkspace,
      idGenerator: fixedIds('coding-run-link-failure', 'link-failure-event'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    await expect(runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Link the worktree safely.',
    })).rejects.toThrow('workspace link persistence failed')

    expect(start).not.toHaveBeenCalled()
    expect(deleteWorkspace).toHaveBeenCalledWith(workspace)
    expect(store.workspaces).toEqual([
      expect.objectContaining({ id: workspace.id, cleanupStatus: 'deleted' }),
    ])
    expect(store.codingRuns).toEqual([
      expect.objectContaining({ id: 'coding-run-link-failure', status: 'failed' }),
    ])
  })

  it('removes and records a managed worktree when the coding engine fails to start safely', async () => {
    const repo = await gitRepo()
    const workspace = managedWorkspace({
      id: 'workspace-start-failure',
      codingRunId: 'coding-run-start-failure',
      sourcePath: repo,
      worktreePath: '/tmp/start-failure-worktree',
    })
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createFakeCodingEngineAdapter()
    vi.spyOn(engine, 'start').mockRejectedValueOnce(new Error('coding engine start failed'))
    const createWorkspace = vi.fn(async () => workspace)
    const deleteWorkspace = vi.fn(async (input: ManagedCodingWorkspace) => ({
      ...input,
      cleanupStatus: 'deleted' as const,
      deletedAt: '2026-06-17T00:00:01.000Z',
    }))
    const runtime = createCodingRuntime({
      store,
      engine,
      createWorkspace,
      deleteWorkspace,
      idGenerator: fixedIds('coding-run-start-failure'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    await expect(runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Start safely.',
    })).rejects.toThrow('coding engine start failed')

    expect(createWorkspace).toHaveBeenCalledOnce()
    expect(deleteWorkspace).toHaveBeenCalledWith(workspace)
    expect(store.workspaces).toEqual([
      expect.objectContaining({
        id: workspace.id,
        cleanupStatus: 'deleted',
      }),
    ])
    expect(store.codingRuns).toEqual([
      expect.objectContaining({
        id: 'coding-run-start-failure',
        status: 'failed',
        managedWorkspaceId: workspace.id,
        summary: '编码执行未能启动。',
      }),
    ])
    expect(store.codingEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        metadata: expect.objectContaining({
          codingExecutorTerminalResult: expect.objectContaining({
            stopReason: 'failure',
            cleanup: { status: 'completed', reasonCode: null },
          }),
        }),
      }),
    ]))
  })

  it('retains a recoverable workspace when coding engine startup cleanup is incomplete', async () => {
    const repo = await gitRepo()
    const workspace = managedWorkspace({
      id: 'workspace-start-cleanup-failure',
      codingRunId: 'coding-run-start-cleanup-failure',
      sourcePath: repo,
      worktreePath: '/tmp/start-cleanup-failure-worktree',
    })
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createFakeCodingEngineAdapter()
    vi.spyOn(engine, 'start').mockRejectedValueOnce(new CodingEngineStartupCleanupError([
      new Error('coding engine start failed'),
      new Error('session abort failed'),
    ]))
    const deleteWorkspace = vi.fn(async () => workspace)
    const runtime = createCodingRuntime({
      store,
      engine,
      createWorkspace: async () => workspace,
      deleteWorkspace,
      idGenerator: fixedIds('coding-run-start-cleanup-failure'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    await expect(runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Start safely.',
    })).rejects.toThrow('coding engine startup failed and cleanup did not complete')

    expect(deleteWorkspace).not.toHaveBeenCalled()
    expect(store.workspaces).toEqual([
      expect.objectContaining({
        id: workspace.id,
        cleanupStatus: 'cleanup_failed',
        cleanupError: 'Coding engine session cleanup did not complete; manual cleanup is required.',
      }),
    ])
    expect(store.codingRuns).toEqual([
      expect.objectContaining({
        id: 'coding-run-start-cleanup-failure',
        status: 'preparing',
        managedWorkspaceId: workspace.id,
      }),
    ])
    expect(store.codingEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'error',
        metadata: { sessionCleanupStatus: 'cleanup_failed' },
      }),
    ]))
  })

  it('blocks a paid coding run when no authoritative budget guard is configured', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createSpyCodingEngine('opencode-http')
    const createWorkspace = vi.fn(async () => {
      throw new Error('createWorkspace should not be called before a paid budget decision')
    })
    const runtime = createCodingRuntime({
      store,
      executor: createMeteredCompatibilityExecutor(engine),
      createWorkspace,
      idGenerator: fixedIds('coding-run-budget-unavailable'),
      now: fixedNow('2026-07-31T00:00:00.000Z'),
    })

    const result = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'double',
      userInstruction: 'Use the paid runtime.',
    })

    expect(engine.ensure).not.toHaveBeenCalled()
    expect(engine.start).not.toHaveBeenCalled()
    expect(createWorkspace).not.toHaveBeenCalled()
    expect(result.codingRun).toMatchObject({
      status: 'failed',
      budgetDecision: {
        status: 'unavailable',
        blocksRun: true,
      },
    })
    expect(result.codingRun.summary).toContain('unavailable')
    expect(result.codingRun.summary).not.toContain('lead approval')
    expect(store.codingEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'error',
        redacted: true,
        metadata: expect.objectContaining({ budgetStatus: 'unavailable' }),
      }),
      expect.objectContaining({
        metadata: expect.objectContaining({
          codingExecutorTerminalResult: expect.objectContaining({
            stopReason: 'policy_denied',
          }),
        }),
      }),
    ]))
    expect(store.workspaces).toHaveLength(0)
    expect(result.state.managedCodingWorkspaces).toHaveLength(0)
  })

  it('rejects a second active coding run for the same local project', async () => {
    const repo = await gitRepo()
    const activeRun = codingRun({ projectId: 'project-1', status: 'waiting_permission' })
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
      codingRuns: [activeRun],
    })
    const runtime = createCodingRuntime({
      store,
      engine: createFakeCodingEngineAdapter(),
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-2'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    await expect(
      runtime.runCodingAgent({
        runId: 'run-1',
        nodeId: 'node-build',
        projectId: 'project-1',
        requestedBy: 'user-1',
        providerId: 'fake-coding-engine',
        userInstruction: 'Do it.',
      }),
    ).rejects.toThrow(/already active/)
    expect(store.workspaces).toHaveLength(0)
  })

  it('rejects cross-project coding runs before engine, worktree, or persistence side effects', async () => {
    const repo = await gitRepo()
    const otherProject = {
      ...project(repo),
      id: 'project-2',
      name: 'Other fixture',
    }
    const store = new MemoryCodingStore({
      projects: [project(repo), otherProject],
      runs: [buildRun()],
    })
    const engine = createSpyCodingEngine('fake')
    const createWorkspace = vi.fn(async () => {
      throw new Error('createWorkspace should not be called')
    })
    const runtime = createCodingRuntime({
      store,
      engine,
      createWorkspace,
    })

    await expect(
      runtime.runCodingAgent({
        runId: 'run-1',
        nodeId: 'node-build',
        projectId: 'project-2',
        requestedBy: 'user-1',
        providerId: 'fake-coding-engine',
        userInstruction: 'Do not cross the project boundary.',
      }),
    ).rejects.toThrow('Coding workflow project mismatch')

    expect(engine.ensure).not.toHaveBeenCalled()
    expect(createWorkspace).not.toHaveBeenCalled()
    expect(store.codingRuns).toHaveLength(0)
    expect(store.workspaces).toHaveLength(0)
    expect(store.codingEvents).toHaveLength(0)
  })

  it('rejects historical build nodes before engine, worktree, or persistence side effects', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [
        buildRun({
          currentNodeId: 'node-build-current',
          nodes: [
            buildNode({ id: 'node-build-history', status: 'success' }),
            buildNode({ id: 'node-build-current', status: 'running' }),
          ],
        }),
      ],
    })
    const engine = createSpyCodingEngine('fake')
    const createWorkspace = vi.fn(async () => {
      throw new Error('createWorkspace should not be called')
    })
    const runtime = createCodingRuntime({
      store,
      engine,
      createWorkspace,
    })

    await expect(
      runtime.runCodingAgent({
        runId: 'run-1',
        nodeId: 'node-build-history',
        projectId: 'project-1',
        requestedBy: 'user-1',
        providerId: 'fake-coding-engine',
        userInstruction: 'Do not rerun a historical node.',
      }),
    ).rejects.toThrow('Coding Agent can only run on the current workflow node')

    expect(engine.ensure).not.toHaveBeenCalled()
    expect(createWorkspace).not.toHaveBeenCalled()
    expect(store.codingRuns).toHaveLength(0)
    expect(store.workspaces).toHaveLength(0)
  })

  it.each([
    {
      label: 'a pending build node',
      run: buildRun({ nodes: [buildNode({ status: 'pending' })] }),
      expectedError: 'Coding Agent build node must be running or failed',
    },
    {
      label: 'a completed workflow run',
      run: buildRun({ status: 'completed' }),
      expectedError: 'Coding Agent cannot run on a terminal workflow run',
    },
    {
      label: 'a cancelled workflow run',
      run: buildRun({ status: 'cancelled' }),
      expectedError: 'Coding Agent cannot run on a terminal workflow run',
    },
    {
      label: 'a run status that disagrees with its running build node',
      run: buildRun({ status: 'testing' }),
      expectedError: 'Coding workflow invariant violation',
    },
    {
      label: 'a run status that disagrees with its failed build node',
      run: buildRun({
        status: 'building',
        nodes: [buildNode({ status: 'failed' })],
      }),
      expectedError: 'Coding workflow invariant violation',
    },
  ])('rejects $label before engine, worktree, or persistence side effects', async ({ run, expectedError }) => {
    const store = new MemoryCodingStore({
      projects: [project('/tmp/repo')],
      runs: [run],
    })
    const engine = createSpyCodingEngine('fake')
    const createWorkspace = vi.fn(async () => {
      throw new Error('createWorkspace should not be called')
    })
    const runtime = createCodingRuntime({
      store,
      engine,
      createWorkspace,
    })

    await expect(
      runtime.runCodingAgent({
        runId: 'run-1',
        nodeId: 'node-build',
        projectId: 'project-1',
        requestedBy: 'user-1',
        providerId: 'fake-coding-engine',
        userInstruction: 'Respect workflow state.',
      }),
    ).rejects.toThrow(expectedError)

    expect(engine.ensure).not.toHaveBeenCalled()
    expect(createWorkspace).not.toHaveBeenCalled()
    expect(store.codingRuns).toHaveLength(0)
    expect(store.workspaces).toHaveLength(0)
    expect(store.codingEvents).toHaveLength(0)
  })

  it('allows a failed current build node to start a controlled coding retry', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [
        buildRun({
          status: 'failed',
          nodes: [buildNode({ status: 'failed' })],
        }),
      ],
    })
    const runtime = createCodingRuntime({
      store,
      engine: createFakeCodingEngineAdapter(),
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-failed-build-retry'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    const result = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Retry the failed build.',
    })

    expect(result.codingRun).toMatchObject({
      id: 'coding-run-failed-build-retry',
      runId: 'run-1',
      nodeId: 'node-build',
      status: 'waiting_permission',
    })
  })

  it.each([
    { kind: 'refix' as const, instruction: '' },
    { kind: 'redevelop' as const, instruction: 'Keep the public API unchanged.' },
  ])('recalls only user-authored retry intents while retaining failure context: $kind', async ({ kind, instruction }) => {
    const repo = await gitRepo()
    const run = buildRun({ request: 'Fix the task list.' })
    const failedEvidence: TestEvidence = {
      ...passingEvidence(repo), status: 'failed', exitCode: 1,
      stdout: 'FAIL existing item order\nAssertionError: expected the original sequence',
      summary: 'The previous changes failed tests.',
    }
    const previous = codingRun({ status: 'failed', testEvidenceId: failedEvidence.id })
    const store = Object.assign(new MemoryCodingStore({
      projects: [project(repo)], runs: [run], codingRuns: [previous], testEvidence: [failedEvidence],
    }), { getDesktopPairingCredential: async () => null })
    const recall = vi.fn(async () => null)
    registerProjectMemoryRecall(store, { recall, assertCurrent: async () => undefined })
    const runtime = createCodingRuntime({
      store, engine: createFakeCodingEngineAdapter(),
      worktreeRoot: await tempDir('devflow-retry-recall-'),
      idGenerator: fixedIds('coding-run-retry-recall'),
      now: fixedNow('2026-06-17T00:01:00.000Z'),
    })
    const result = await runtime.runCodingAgent({
      runId: run.id, nodeId: 'node-build', projectId: run.projectId,
      requestedBy: 'user-1', providerId: 'fake-coding-engine', userInstruction: instruction,
      context: { kind, previousCodingRunId: previous.id, failedTestEvidenceId: failedEvidence.id, reason: 'Keep item order stable.' },
    })
    expect(recall).toHaveBeenCalledWith(expect.objectContaining({
      intents: ['Fix the task list', ...(instruction ? ['Keep the public API unchanged'] : []), 'Keep item order stable'],
      query: expect.stringContaining('FAIL existing item order'),
    }))
    expect(result.codingRun.prompt).toContain('FAIL existing item order')
    expect(result.codingRun.prompt).toContain('User reason: Keep item order stable.')
    expect(result.codingRun.retryOf).toMatchObject({ kind, codingRunId: previous.id, hasReason: true })
    await runtime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id, codingRunId: result.codingRun.id,
      decidedBy: 'user-1', decision: 'approved', comment: 'Approve the retry changes.',
    })
    expect(store.codingRuns.find(candidate => candidate.id === result.codingRun.id)).toMatchObject({
      status: 'completed', retryOf: { kind, codingRunId: previous.id, hasReason: true },
    })
  })

  it('blocks real provider coding runs before engine start when project budget requires lead approval', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createSpyCodingEngine('opencode-http')
    const budgetGuard = vi.fn(async () => ({
      status: 'requires_lead_approval',
      blocksRun: true,
      currentSpendUsd: 0.95,
      projectedCostUsd: 0.2,
      limitUsd: 1,
      approvalRequiredRole: 'lead',
      reason: 'Project runtime budget would be exceeded.',
    } satisfies BudgetGuardDecision))
    const runtime = createCodingRuntime({
      store,
      executor: createMeteredCompatibilityExecutor(engine),
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-budget'),
      now: fixedNow('2026-06-20T00:00:00.000Z'),
      budgetGuard,
    })

    const result = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'opencode-http',
      userInstruction: 'Use the real runtime.',
    })

    expect(engine.ensure).not.toHaveBeenCalled()
    expect(engine.start).not.toHaveBeenCalled()
    expect(budgetGuard).toHaveBeenCalledWith(
      expect.objectContaining({
        engine: 'opencode-http',
        providerId: 'double',
        requestedBy: 'user-1',
        estimatedCost: expect.objectContaining({ costUsd: expect.any(Number), redacted: true }),
      }),
    )
    expect(result.codingRun.status).toBe('failed')
    expect(result.codingRun.providerId).toBe('double')
    expect(result.codingRun.summary).toContain('Runtime budget requires lead approval')
    expect(result.codingRun.summary).toContain('paid provider was not called')
    expect(store.workspaces).toHaveLength(0)
    expect(store.codingEvents.some((event) => event.kind === 'error' && event.message.includes('budget'))).toBe(true)
  })

  it('redacts an unavailable budget reason before persisting or publishing the blocked run', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createSpyCodingEngine('opencode-http')
    const publishRunStatus = vi.fn()
    const runtime = createCodingRuntime({
      store,
      executor: createMeteredCompatibilityExecutor(engine),
      publisher: {
        publishRunStatus,
        publishEvent: vi.fn(),
        publishPermission: vi.fn(),
      },
      createWorkspace: vi.fn(async () => {
        throw new Error('createWorkspace should not be called after a rejecting budget decision')
      }),
      budgetGuard: vi.fn(async () => ({
        status: 'unavailable',
        blocksRun: true,
        currentSpendUsd: 0,
        projectedCostUsd: 0.2,
        reason: 'API_KEY=sk-private-value failed at /Users/operator/private/config.json',
      } satisfies BudgetGuardDecision)),
      idGenerator: fixedIds('coding-run-budget-redaction'),
      now: fixedNow('2026-07-31T00:00:00.000Z'),
    })

    const result = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'double',
      userInstruction: 'Use the paid runtime.',
    })

    const persisted = JSON.stringify({
      run: store.codingRuns[0],
      events: store.codingEvents,
      published: publishRunStatus.mock.calls,
      result: result.codingRun,
    })
    expect(persisted).not.toContain('sk-private-value')
    expect(persisted).not.toContain('/Users/operator/private/config.json')
    expect(persisted).toContain('[REDACTED:')
    expect(engine.ensure).not.toHaveBeenCalled()
    expect(engine.start).not.toHaveBeenCalled()
    expect(store.workspaces).toHaveLength(0)
  })

  it('passes runtime budget approval ids to the guard before starting the real engine', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createSpyCodingEngine('opencode-http')
    vi.mocked(engine.start).mockResolvedValueOnce({
      codingRun: codingRun({
        id: 'coding-run-approved-budget',
        projectId: 'project-1',
        providerId: 'double',
        engine: 'opencode-http',
        status: 'waiting_permission',
        budgetDecision: {
          status: 'approved_over_budget',
          blocksRun: false,
          currentSpendUsd: 0.95,
          projectedCostUsd: 0.2,
          limitUsd: 1,
          approvalId: 'runtime-budget-approval-project-1',
          reason: 'Lead approval allows this runtime run to continue beyond the project budget.',
        },
      }),
      events: [],
      permissionRequest: {
        id: 'permission-approved-budget',
        codingRunId: 'coding-run-approved-budget',
        runId: 'run-1',
        nodeId: 'node-build',
        permission: 'bash',
        title: 'opencode requested bash permission',
        command: 'npm test',
        risk: 'warn',
        reasons: ['opencode requested shell access.'],
        status: 'pending',
        requestedAt: '2026-06-21T00:00:00.000Z',
        expiresAt: '2026-06-21T00:01:00.000Z',
      },
    })
    const budgetGuard = vi.fn(async () => ({
      status: 'approved_over_budget',
      blocksRun: false,
      currentSpendUsd: 0.95,
      projectedCostUsd: 0.2,
      limitUsd: 1,
      approvalId: 'runtime-budget-approval-project-1',
      reason: 'Lead approval allows this runtime run to continue beyond the project budget.',
    } satisfies BudgetGuardDecision))
    const runtime = createCodingRuntime({
      store,
      executor: createMeteredCompatibilityExecutor(engine),
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-approved-budget'),
      now: fixedNow('2026-06-21T00:00:00.000Z'),
      budgetGuard,
    })

    const result = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'double',
      runtimeBudgetApprovalId: 'runtime-budget-approval-project-1',
      userInstruction: 'Use the real runtime after lead approval.',
    })

    expect(budgetGuard).toHaveBeenCalledWith(
      expect.objectContaining({
        approvalId: 'runtime-budget-approval-project-1',
      }),
    )
    expect(engine.start).toHaveBeenCalledOnce()
    expect(result.codingRun.budgetDecision?.status).toBe('approved_over_budget')
    expect(result.codingRun.budgetDecision?.approvalId).toBe('runtime-budget-approval-project-1')
  })

  it('rejects coding runs from nodes that are not build task nodes', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [
        buildRun({
          id: 'run-gate',
          status: 'paused_at_gate',
          currentNodeId: 'node-build-gate',
          nodes: [buildNode({ id: 'node-build-gate', stage: 'build', kind: 'gate' })],
        }),
        buildRun({
          id: 'run-design',
          status: 'designing',
          currentNodeId: 'node-design-task',
          nodes: [buildNode({ id: 'node-design-task', stage: 'design', kind: 'task' })],
        }),
      ],
    })
    const runtime = createCodingRuntime({
      store,
      engine: createFakeCodingEngineAdapter(),
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-1'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    await expect(
      runtime.runCodingAgent({
        runId: 'run-gate',
        nodeId: 'node-build-gate',
        projectId: 'project-1',
        requestedBy: 'user-1',
        providerId: 'fake-coding-engine',
        userInstruction: 'Do it.',
      }),
    ).rejects.toThrow('Coding Agent can only run from a build task node')
    await expect(
      runtime.runCodingAgent({
        runId: 'run-design',
        nodeId: 'node-design-task',
        projectId: 'project-1',
        requestedBy: 'user-1',
        providerId: 'fake-coding-engine',
        userInstruction: 'Do it.',
      }),
    ).rejects.toThrow('Coding Agent can only run from a build task node')
    expect(store.workspaces).toHaveLength(0)
  })

  it('assembles the coding prompt from persisted DevFlow context', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
      artifacts: [designArtifact()],
      events: [approvalEvent()],
      testEvidence: [passingEvidence(repo)],
    })
    const runtime = createCodingRuntime({
      store,
      engine: createFakeCodingEngineAdapter(),
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-1'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    const result = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Use the approved health endpoint design.',
    })

    expect(result.codingRun.prompt).toContain('Health endpoint design')
    // Stage knowledge replaces the reference lines (knowledge-context K3); an empty
    // knowledge directory adds nothing to the brief but is still recorded.
    expect(result.codingRun.prompt).not.toContain('PROJECT_KNOWLEDGE')
    expect(result.codingRun.prompt).not.toContain('Knowledge References')
    expect(result.codingRun.prompt).not.toContain('knowledge-doc-api-health')
    expect(result.codingRun.contextReceipt?.knowledgeContext).toMatchObject({ stage: 'build', instructions: null, included: [] })
    expect(result.codingRun.prompt).toContain('Gate Decisions')
    expect(result.codingRun.prompt).toContain('approved by devflow: Lead Gate 已通过：方案评审 Gate')
    expect(result.codingRun.prompt).toContain('Existing Test Evidence')
    expect(result.codingRun.prompt).toContain('npm test [passed]: Existing local tests passed.')
  })

  it('carries referenced repository knowledge content and its relative source into the fake coding prompt', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
      artifacts: [designArtifact()],
    })
    const knowledgeDocuments: KnowledgeDocument[] = [{
      id: 'knowledge-doc-api-health',
      title: 'API Health Standard',
      category: 'api_contract',
      sourcePath: 'docs/standards/api-health.md',
      summary: 'Health endpoints expose degraded dependency states.',
      tags: ['api', 'health'],
      updatedAt: '2026-06-17T00:00:00.000Z',
      markdown: '# API Health Standard\n\nUNIQUE_KNOWLEDGE_CONTENT requires contract tests. API_TOKEN=runtime-secret-value',
      // The brief carries standards that apply to the build stage (ADR 0025).
      stages: ['build'],
      contentDigest: `sha256:${'c'.repeat(64)}`,
    }]
    const knowledgeChunks: KnowledgeChunk[] = [{
      id: 'knowledge-chunk-api-health',
      documentId: 'knowledge-doc-api-health',
      sourcePath: 'docs/standards/api-health.md',
      headingPath: ['API Health Standard'],
      content: 'UNIQUE_KNOWLEDGE_CONTENT requires contract tests. API_TOKEN=runtime-secret-value',
      contentHash: 'hash-api-health',
      tokenCount: 12,
      tags: ['api', 'health'],
      updatedAt: '2026-06-17T00:00:00.000Z',
    }]
    const runtime = createCodingRuntime({
      store,
      engine: createFakeCodingEngineAdapter(),
      knowledgeDocuments,
      knowledgeChunks,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-knowledge'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    const result = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Use the approved health endpoint design.',
    })

    expect(result.codingRun.prompt).toContain('UNIQUE_KNOWLEDGE_CONTENT requires contract tests.')
    expect(result.codingRun.prompt).toContain('### API Health Standard — docs/standards/api-health.md')
    expect(result.codingRun.prompt).toContain('[REDACTED:env_secret_assignment]')
    expect(result.codingRun.prompt).not.toContain('runtime-secret-value')
    expect(result.codingRun.contextReceipt?.knowledgeContext?.included).toEqual([
      expect.objectContaining({ sourcePath: 'docs/standards/api-health.md', contentDigest: `sha256:${'c'.repeat(64)}`, gate: false }),
    ])
  })

  it('chooses how the brief delivers project instructions per executor (knowledge-context K3)', () => {
    const descriptor = (kind: 'opencode' | 'native') => ({ kind } as CodingExecutor['descriptor'])
    expect(codingBriefKnowledgeDelivery({ engine: 'fake', descriptor: descriptor('native') })).toEqual({ instructions: 'none', canReadFiles: false })
    expect(codingBriefKnowledgeDelivery({ engine: 'opencode-http', descriptor: descriptor('opencode') })).toEqual({ instructions: 'executor', canReadFiles: true })
    expect(codingBriefKnowledgeDelivery({ engine: 'native', descriptor: descriptor('native') })).toEqual({ instructions: 'devflow', canReadFiles: true })
  })

  it('uses one canonical coding brief for paid budget preflight and the engine prompt', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
      artifacts: [designArtifact()],
    })
    const fakeDelegate = createFakeCodingEngineAdapter()
    const engine: CodingEngineAdapter = {
      ...fakeDelegate,
      engine: 'opencode-http',
      providerId: 'double',
      modelId: 'ark-code-latest',
      start: vi.fn(async (input) => {
        const bundle = await fakeDelegate.start(input)
        return {
          ...bundle,
          codingRun: {
            ...bundle.codingRun,
            engine: 'opencode-http' as const,
            providerId: 'double',
          },
        }
      }),
    }
    const budgetGuard = createAllowingBudgetGuard()
    const retrievedKnowledge = assembleRetrievedKnowledgeContext({
      stage: 'build', scope: { projectId: 'project-1', userId: 'user-1' },
      queryDigest: `sha256:${'b'.repeat(64)}`, configGeneration: 'generation-1', degraded: false,
      sources: [{ sourceRef: 'cleanup-v1', path: 'docs/knowledge/cleanup.md', title: 'Cleanup',
        contentDigest: `sha256:${'a'.repeat(64)}`, matchReason: 'semantic',
        content: 'Only completed tasks older than seven days can be removed.' }],
    })
    const prepareRetrievedKnowledge = vi.fn(async () => retrievedKnowledge)
    const assertRetrievedKnowledgeCurrent = vi.fn(async () => undefined)
    const runtime = createCodingRuntime({
      store,
      executor: createMeteredCompatibilityExecutor(engine),
      budgetGuard,
      prepareRetrievedKnowledge,
      assertRetrievedKnowledgeCurrent,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-canonical-brief'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    const result = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'double',
      userInstruction: 'Use the approved health endpoint design.',
    })

    const startInput = vi.mocked(engine.start).mock.calls[0]?.[0] as unknown as { brief?: CodingBrief }
    expect(startInput.brief?.prompt).toBe(result.codingRun.prompt)
    expect(prepareRetrievedKnowledge).toHaveBeenCalledOnce()
    expect(prepareRetrievedKnowledge).toHaveBeenCalledWith(expect.objectContaining({
      projectId: 'project-1', userId: 'user-1', stage: 'build',
      query: expect.stringContaining('Use the approved health endpoint design.'),
    }))
    expect(result.codingRun.prompt).toContain('Only completed tasks older than seven days can be removed.')
    expect(result.codingRun.contextReceipt?.knowledgeContext?.retrievedKnowledge).toEqual(retrievedKnowledge.manifest)
    expect(assertRetrievedKnowledgeCurrent).toHaveBeenCalledWith(retrievedKnowledge.manifest)
    expect(startInput).not.toHaveProperty('knowledgeChunks')
    expect(result.codingRun.prompt).toContain('Managed worktree: <managed-worktree-created-after-budget-approval>')
    expect(result.codingRun.prompt).not.toContain(repo)
    const expectedCost = estimateCodingRuntimeCost({
      engine: 'opencode-http',
      providerId: 'double',
      model: 'ark-code-latest',
      prompt: startInput.brief?.prompt ?? '',
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      userId: 'user-1',
      timestamp: '2026-06-17T00:00:00.000Z',
    })
    expect(result.codingRun.runtimeCostSummary?.inputTokens).toBe(expectedCost.inputTokens)
  })

  it.each(['permission', 'test_completion'] as const)('rejects stale retrieved knowledge at %s without rewriting the saved brief', async (when) => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({ projects: [project(repo)], runs: [buildRun()] })
    const retrievedKnowledge = assembleRetrievedKnowledgeContext({
      stage: 'build', scope: { projectId: 'project-1', userId: 'user-1' },
      queryDigest: `sha256:${'b'.repeat(64)}`, configGeneration: 'generation-1', degraded: false,
      sources: [{ sourceRef: 'cleanup-v1', path: 'docs/knowledge/cleanup.md', title: 'Cleanup',
        contentDigest: `sha256:${'a'.repeat(64)}`, matchReason: 'semantic',
        content: 'Only completed tasks older than seven days can be removed.' }],
    })
    let current = true
    const prepareRetrievedKnowledge = vi.fn(async () => retrievedKnowledge)
    const completeWorkflowBuild = vi.fn(async () => undefined)
    const runTestCommand = vi.fn(async () => {
      current = false
      return { status: 'passed' as const, exitCode: 0, durationMs: 1, stdout: 'passed', stderr: '', redacted: true, summary: 'Passed.' }
    })
    const dependencies = {
      store, engine: createFakeCodingEngineAdapter(),
      prepareRetrievedKnowledge,
      assertRetrievedKnowledgeCurrent: async () => { if (!current) throw new Error('Retrieved knowledge source changed') },
      completeWorkflowBuild, runTestCommand,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    }
    const started = await createCodingRuntime(dependencies).runCodingAgent({
      runId: 'run-1', nodeId: 'node-build', projectId: 'project-1',
      requestedBy: 'user-1', userInstruction: 'Add the marker file.',
    })
    if (when === 'permission') current = false
    // The next request gets a new runtime but must validate the receipt of the old prompt.
    const resumed = createCodingRuntime(dependencies)
    await expect(resumed.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id, codingRunId: started.codingRun.id,
      decidedBy: 'user-1', decision: 'approved', comment: 'Approve exact test fixture.',
    })).rejects.toThrow('Retrieved knowledge source changed')
    expect(prepareRetrievedKnowledge).toHaveBeenCalledOnce()
    expect(store.codingRuns.at(-1)?.prompt).toBe(started.codingRun.prompt)
    expect(store.codingRuns.at(-1)?.status).toBe('failed')
    expect(completeWorkflowBuild).not.toHaveBeenCalled()
    expect(runTestCommand).toHaveBeenCalledTimes(when === 'permission' ? 0 : 1)
    expect(store.testEvidence).toHaveLength(when === 'permission' ? 0 : 1)
  })

  it('starts a human-approved retry attempt with remediation context in the coding brief', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
      artifacts: [designArtifact()],
      testEvidence: [passingEvidence(repo)],
    })
    const runtime = createCodingRuntime({
      store,
      engine: createFakeCodingEngineAdapter(),
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('retry-1', 'coding-run-1'),
      now: fixedNow('2026-06-18T12:00:00.000Z'),
    })

    const result = await runtime.startRetryAttempt({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      remediationPlan: remediationPlan(),
      candidateIds: ['candidate-api'],
      userInstruction: 'Retry only the API contract remediation.',
    })

    expect(store.retryAttempts[0]).toMatchObject({
      id: 'retry-1',
      remediationPlanId: 'remediation-run-1-node-build-7',
      candidateIds: ['candidate-api'],
      status: 'started',
      codingRunId: result.codingRun.id,
    })
    expect(store.artifacts.some((artifact) => artifact.title === 'Policy remediation retry attempt')).toBe(true)
    expect(store.events.some((event) => event.message.includes('Retry Attempt approved'))).toBe(true)
    expect(result.codingRun.prompt).toContain('Remediation Plan')
    expect(result.codingRun.prompt).toContain('Retry Attempt: retry-1 [approved]')
    expect(result.codingRun.prompt).toContain('Fix API contract violation')
    expect(result.codingRun.prompt).toContain('Policy reason: governance_check:api_contract:violated:check-api')
  })

  it('rejects an invalid retry workflow context before persisting retry evidence', async () => {
    const store = new MemoryCodingStore({
      projects: [project('/tmp/repo')],
      runs: [
        buildRun({
          currentNodeId: 'node-build-current',
          nodes: [
            buildNode({ id: 'node-build-history', status: 'failed' }),
            buildNode({ id: 'node-build-current', status: 'running' }),
          ],
        }),
      ],
    })
    const engine = createSpyCodingEngine('fake')
    const createWorkspace = vi.fn(async () => {
      throw new Error('createWorkspace should not be called')
    })
    const runtime = createCodingRuntime({
      store,
      engine,
      createWorkspace,
    })

    await expect(
      runtime.startRetryAttempt({
        runId: 'run-1',
        nodeId: 'node-build-history',
        projectId: 'project-1',
        requestedBy: 'user-1',
        providerId: 'fake-coding-engine',
        remediationPlan: remediationPlan(),
        candidateIds: ['candidate-api'],
        userInstruction: 'Do not retry a historical node.',
      }),
    ).rejects.toThrow('Coding Agent can only run on the current workflow node')

    expect(engine.ensure).not.toHaveBeenCalled()
    expect(createWorkspace).not.toHaveBeenCalled()
    expect(store.retryAttempts).toHaveLength(0)
    expect(store.artifacts).toHaveLength(0)
    expect(store.events).toHaveLength(0)
    expect(store.codingRuns).toHaveLength(0)
  })

  it('publishes coding run, event, and permission updates as they are persisted', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const publisher = {
      publishRunStatus: vi.fn(),
      publishEvent: vi.fn(),
      publishPermission: vi.fn(),
    }
    const runtime = createCodingRuntime({
      store,
      engine: createFakeCodingEngineAdapter(),
      publisher,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-1'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    const result = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })

    expect(publisher.publishRunStatus).toHaveBeenCalledWith(result.codingRun)
    expect(publisher.publishEvent).toHaveBeenCalledTimes(3)
    expect(publisher.publishPermission).toHaveBeenCalledWith(store.permissionRequests[0])
  })

  it('keeps durable startup state when UI and timeout notifications throw', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createFakeCodingEngineAdapter()
    const cancel = vi.spyOn(engine, 'cancel')
    const notificationFailure = () => {
      throw new Error('renderer notification unavailable')
    }
    const publisher = {
      publishRunStatus: vi.fn(notificationFailure),
      publishEvent: vi.fn(notificationFailure),
      publishPermission: vi.fn(notificationFailure),
    }
    const runtime = createCodingRuntime({
      store,
      engine,
      publisher,
      schedulePermissionTimeout: vi.fn(notificationFailure),
      scheduleRunTimeout: vi.fn(notificationFailure),
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-notification-failure'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    const result = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Persist before notifying.',
    })

    expect(result.codingRun.status).toBe('waiting_permission')
    expect(cancel).not.toHaveBeenCalled()
    expect(store.codingRuns).toEqual([result.codingRun])
    expect(store.codingEvents).toHaveLength(3)
    expect(store.permissionRequests).toHaveLength(1)
    expect(store.workspaces).toEqual([expect.objectContaining({ cleanupStatus: 'active' })])
  })

  it('recursively redacts Coding Agent event messages and metadata before storage and publish', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const baseEngine = createFakeCodingEngineAdapter()
    const engine: CodingEngineAdapter = {
      ...baseEngine,
      async start(input) {
        const bundle = await baseEngine.start(input)
        return {
          ...bundle,
          events: bundle.events.map((event, index) =>
            index === 0
              ? {
                  ...event,
                  message: `Opened error:${repo}/private/report.json with Authorization: Bearer opaque-runtime-secret`,
                  metadata: {
                    token: 'opaque-structured-runtime-token',
                    Authorization: 'Bearer opaque-structured-runtime-bearer',
                    nested: {
                      password: 'opaque-structured-runtime-password',
                      filePath: `${repo}/private/report.json`,
                      output: [
                        `--token opaque-runtime-secret`,
                        { route: '/v1/users' },
                      ],
                    },
                  },
                  redacted: false,
                }
              : event,
          ),
        }
      },
    }
    const publisher = {
      publishRunStatus: vi.fn(),
      publishEvent: vi.fn(),
      publishPermission: vi.fn(),
    }
    const runtime = createCodingRuntime({
      store,
      engine,
      publisher,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-redaction'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })

    const stored = store.codingEvents.find((event) => event.kind === 'brief')
    const published = publisher.publishEvent.mock.calls.find(
      ([event]) => event.kind === 'brief',
    )?.[0]
    expect(JSON.stringify(stored)).not.toContain(repo)
    expect(JSON.stringify(stored)).not.toContain('opaque-runtime-secret')
    expect(JSON.stringify(stored)).not.toContain('opaque-structured-runtime-token')
    expect(JSON.stringify(stored)).not.toContain('opaque-structured-runtime-bearer')
    expect(JSON.stringify(stored)).not.toContain('opaque-structured-runtime-password')
    expect(JSON.stringify(stored)).toContain('/v1/users')
    expect(stored?.redacted).toBe(true)
    expect(published).toEqual(stored)
  })

  it('expires unanswered permission requests through the scheduler callback', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    let expire: (() => Promise<void>) | undefined
    const engine = createFakeCodingEngineAdapter()
    const cancel = vi.spyOn(engine, 'cancel')
    const runtime = createCodingRuntime({
      store,
      engine,
      schedulePermissionTimeout: (_request, callback) => {
        expire = callback
      },
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-1', 'decision-1', 'event-1'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:01:00.000Z'),
    })

    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })
    await expire?.()

    expect(store.permissionRequests[0]).toMatchObject({ status: 'expired' })
    expect(store.permissionDecisions[0]).toMatchObject({
      codingRunId: started.codingRun.id,
      decision: 'expired',
      decidedBy: 'devflow-timeout',
    })
    expect(store.codingRuns.at(-1)?.status).toBe('timed_out')
    expect(cancel).toHaveBeenCalledWith({ codingRun: started.codingRun })
    expect(store.codingEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'tool_result',
          metadata: expect.objectContaining({
            permissionRequestId: store.permissionRequests[0]!.id,
            decision: 'expired',
            status: 'expired',
            outputSummary: 'DevFlow relay expired edit permission; coding run timed out.',
          }),
        }),
      ]),
    )
  })

  it('fails closed when an approval arrives at or after the permission expiry', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createFakeCodingEngineAdapter()
    const approvePermission = vi.spyOn(engine, 'approvePermission')
    const runtime = createCodingRuntime({
      store,
      engine,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-expired-approval', 'decision-expired-approval', 'event-expired-approval'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:01:00.000Z'),
    })

    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })
    store.permissionRequests[0] = {
      ...store.permissionRequests[0]!,
      expiresAt: '2026-06-17T00:01:00.000Z',
    }

    const settled = await runtime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Too late.',
    })

    expect(settled.status).toBe('expired')
    expect(store.permissionDecisions.at(-1)?.decision).toBe('expired')
    expect(store.codingRuns.at(-1)?.status).toBe('timed_out')
    expect(approvePermission).not.toHaveBeenCalled()
  })

  it('settles a rejection arriving at permission expiry as expired and timed out', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createFakeCodingEngineAdapter()
    const cancel = vi.spyOn(engine, 'cancel')
    const runtime = createCodingRuntime({
      store,
      engine,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-expired-rejection', 'decision-expired-rejection', 'event-expired-rejection'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:01:00.000Z'),
    })

    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })
    store.permissionRequests[0] = {
      ...store.permissionRequests[0]!,
      expiresAt: '2026-06-17T00:01:00.000Z',
    }

    const settled = await runtime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'rejected',
      comment: 'Too late to decide.',
    })

    expect(settled.status).toBe('expired')
    expect(store.permissionDecisions.at(-1)?.decision).toBe('expired')
    expect(store.codingRuns.at(-1)?.status).toBe('timed_out')
    expect(cancel).toHaveBeenCalledWith({ codingRun: started.codingRun })
  })

  it('times out an active coding run through the run timeout scheduler', async () => {
    const repo = await gitRepo()
    const workspace = managedWorkspace({ sourcePath: repo, worktreePath: '/tmp/worktree' })
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
      workspaces: [workspace],
    })
    let expireRun: (() => Promise<void>) | undefined
    const engine = createFakeCodingEngineAdapter()
    const cancel = vi.spyOn(engine, 'cancel')
    const runtime = createCodingRuntime({
      store,
      engine,
      scheduleRunTimeout: (_codingRun, callback) => {
        expireRun = callback
      },
      worktreeRoot: await tempDir('devflow-worktrees-'),
      deleteWorkspace: async (input) => ({
        ...input,
        deletedAt: '2026-06-17T00:02:00.000Z',
        cleanupStatus: 'deleted',
      }),
      idGenerator: fixedIds('coding-run-1', 'event-1', 'decision-1', 'event-2'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:02:00.000Z'),
    })

    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })
    await expireRun?.()

    expect(cancel).toHaveBeenCalledWith({ codingRun: started.codingRun })
    expect(store.permissionRequests[0]).toMatchObject({ status: 'expired' })
    expect(store.codingRuns.at(-1)).toMatchObject({
      id: started.codingRun.id,
      status: 'timed_out',
    })
    expect(store.codingEvents.map((event) => event.kind)).toContain('cleanup')
  })

  it('retries timeout terminalization when an unchanged run gains a pending permission', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    let expireRun: (() => Promise<void>) | undefined
    const runtime = createCodingRuntime({
      store,
      engine: createFakeCodingEngineAdapter(),
      scheduleRunTimeout: (_codingRun, callback) => {
        expireRun = callback
      },
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-timeout-race'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:02:00.000Z'),
    })
    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })
    const originalCommit = store.commitCodingAgentMutation.bind(store)
    let injected = false
    const commit = vi.spyOn(store, 'commitCodingAgentMutation').mockImplementation(async (mutation) => {
      if (!injected && mutation.run?.status === 'timed_out') {
        injected = true
        const currentRequest = store.permissionRequests[0]!
        store.permissionRequests.push({
          ...currentRequest,
          id: 'permission-arrived-during-timeout',
          requestedAt: '2026-06-17T00:01:30.000Z',
          expiresAt: '2026-06-17T00:02:30.000Z',
        })
        return {
          committed: false,
          reason: 'stale_permission_set' as const,
          run: store.codingRuns.find((candidate) => candidate.id === started.codingRun.id)!,
        }
      }
      return originalCommit(mutation)
    })

    await expireRun?.()

    expect(commit.mock.calls.filter(([mutation]) => mutation.run?.status === 'timed_out')).toHaveLength(2)
    expect(store.codingRuns.at(-1)?.status).toBe('timed_out')
    expect(store.permissionRequests).toHaveLength(2)
    expect(store.permissionRequests.every((request) => request.status === 'expired')).toBe(true)
    expect(store.permissionDecisions).toHaveLength(2)
  })

  it('keeps a timed-out run recoverable when engine cancellation fails', async () => {
    const repo = await gitRepo()
    const workspace = managedWorkspace({ sourcePath: repo, worktreePath: '/tmp/worktree-timeout-retry' })
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    let expireRun: (() => Promise<void>) | undefined
    const engine = createFakeCodingEngineAdapter()
    vi.spyOn(engine, 'cancel').mockRejectedValueOnce(new Error('engine cancellation failed'))
    const deleteWorkspace = vi.fn(async (input: ManagedCodingWorkspace) => ({
      ...input,
      deletedAt: '2026-06-17T00:02:00.000Z',
      cleanupStatus: 'deleted' as const,
    }))
    const runtime = createCodingRuntime({
      store,
      engine,
      createWorkspace: async () => workspace,
      deleteWorkspace,
      scheduleRunTimeout: (_codingRun, callback) => {
        expireRun = callback
      },
      idGenerator: fixedIds('coding-run-timeout-retry'),
      now: fixedNow('2026-06-17T00:00:00.000Z'),
    })

    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })
    expect(expireRun).toBeTypeOf('function')

    await expect(expireRun!()).rejects.toThrow('engine cancellation failed')

    expect(store.codingRuns.at(-1)).toMatchObject({
      id: started.codingRun.id,
      status: 'waiting_permission',
    })
    expect(store.permissionRequests[0]).toMatchObject({ status: 'pending' })
    expect(store.workspaces.at(-1)).toMatchObject({ cleanupStatus: 'active' })
    expect(deleteWorkspace).not.toHaveBeenCalled()
  })

  it('archives terminal Coding evidence without directly uploading a summary after approval', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const runTestCommand = vi.fn(async ({ cwd }: { cwd: string }) => ({
      status: 'failed' as const,
      exitCode: 1,
      durationMs: 77,
      stdout: `coding tests failed in ${cwd}`,
      stderr: 'API_TOKEN=super-secret-token',
      redacted: false,
      summary: `Coding worktree tests failed in ${cwd}.`,
    }))
    const completeWorkflowBuild = vi.fn(async (input) => {
      expect(store.codingRuns.find((candidate) => candidate.id === input.codingRunId)?.status).toBe(
        'completed',
      )
      expect(store.diffArtifacts.find((candidate) => candidate.id === input.diffId)).toBeDefined()
    })
    const runtimeDependencies = {
      store,
      engine: createFakeCodingEngineAdapter(),
      completeWorkflowBuild,
      runTestCommand,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-1', 'decision-1', 'evidence-1'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:01:00.000Z'),
    }
    const runtime = createCodingRuntime(runtimeDependencies)
    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })

    await runtime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Approved from test.',
    })

    expect(store.permissionRequests[0]!.status).toBe('approved')
    expect(store.permissionDecisions).toHaveLength(1)
    expect(store.codingRuns.at(-1)?.status).toBe('completed')
    expect(store.bootstrapEvidence).toHaveLength(1)
    expect(store.diffArtifacts[0]?.changedPaths).toEqual(['devflow-fake-change.txt'])
    expect(runTestCommand).toHaveBeenCalledWith({
      baseCommitSha: store.workspaces[0]!.baseCommitSha,
      command: expect.stringContaining('devflow-fake-change.txt'),
      cwd: store.workspaces[0]!.worktreePath,
      timeoutMs: 120_000,
    })
    expect(store.testEvidence[0]).toMatchObject({
      command: expect.stringContaining('devflow-fake-change.txt'),
      cwd: '<workspace>',
      status: 'failed',
      stdout: 'coding tests failed in <workspace>',
      stderr: '[REDACTED:env_secret_assignment]',
      summary: 'Coding worktree tests failed in <workspace>.',
      redacted: true,
    })
    expect(JSON.stringify(store.testEvidence[0])).not.toContain(store.workspaces[0]!.worktreePath)
    expect(JSON.stringify(store.testEvidence[0])).not.toContain('super-secret-token')
    expect(store.artifacts[0]).toMatchObject({ kind: 'test_report', title: 'Local test evidence' })
    expect(JSON.stringify(store.artifacts[0])).not.toContain(store.workspaces[0]!.worktreePath)
    expect(JSON.stringify(store.artifacts[0])).not.toContain('super-secret-token')
    expect(store.events[0]).toMatchObject({ kind: 'test_result', message: 'Coding worktree tests failed in <workspace>.' })
    expect(JSON.stringify(store.codingEvents)).not.toContain(store.workspaces[0]!.worktreePath)
    expect(JSON.stringify(store.codingEvents)).not.toContain('super-secret-token')
    expect(store.codingRuns.at(-1)?.testEvidenceId).toBe(store.testEvidence[0]?.id)
    expect(store.codingRuns.at(-1)?.summary).toContain(
      'Test evidence failed: Coding worktree tests failed in <workspace>.',
    )
    expect(store.codingEvents.map((event) => event.kind)).toContain('test')
    expect(completeWorkflowBuild).toHaveBeenCalledWith({
      runId: 'run-1',
      nodeId: 'node-build',
      codingRunId: started.codingRun.id,
      diffId: store.diffArtifacts[0]!.id,
      now: '2026-06-17T00:01:00.000Z',
    })
  })

  it('surfaces workflow build completion failures after preserving coding evidence', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const completeWorkflowBuild = vi.fn(async () => {
      throw new Error('not_current_node')
    })
    const runtime = createCodingRuntime({
      store,
      engine: createFakeCodingEngineAdapter(),
      completeWorkflowBuild,
      runTestCommand: async () => ({
        status: 'passed',
        exitCode: 0,
        durationMs: 10,
        stdout: 'passed',
        stderr: '',
        redacted: true,
        summary: 'Coding worktree tests passed.',
      }),
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-workflow-failure', 'decision-workflow-failure'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:01:00.000Z'),
    })
    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })

    await expect(
      runtime.replyCodingPermission({
        requestId: store.permissionRequests[0]!.id,
        codingRunId: started.codingRun.id,
        decidedBy: 'user-1',
        decision: 'approved',
        comment: 'Approved from test.',
      }),
    ).rejects.toThrow('Workflow build completion failed: not_current_node')

    expect(completeWorkflowBuild).toHaveBeenCalledOnce()
    expect(store.codingRuns.at(-1)?.status).toBe('completed')
    expect(store.diffArtifacts).toHaveLength(1)
  })

  it('persists the next live permission request without finalizing the run', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const fakeEngine = createFakeCodingEngineAdapter()
    const nextPermission: CodingPermissionRequest = {
      id: 'permission-edit-2',
      codingRunId: 'coding-run-1',
      runId: 'run-1',
      nodeId: 'node-build',
      permission: 'edit',
      title: 'opencode requested edit permission',
      filePath: 'src/new-file.ts',
      risk: 'warn',
      reasons: ['opencode requested a second permission.'],
      status: 'pending',
      requestedAt: '2026-06-17T00:01:00.000Z',
      expiresAt: '2026-06-17T00:02:00.000Z',
    }
    const engineWithNextPermission: CodingEngineAdapter = {
      ...fakeEngine,
      engine: 'opencode-http',
      async approvePermission(input) {
        return {
          codingRun: {
            ...input.codingRun,
            engine: 'opencode-http',
            status: 'waiting_permission',
            summary: 'opencode is waiting for another DevFlow permission relay.',
          },
          events: [
            {
              id: 'coding-event-next-permission',
              codingRunId: input.codingRun.id,
              runId: input.codingRun.runId,
              nodeId: input.codingRun.nodeId,
              sequence: 3,
              kind: 'permission',
              message: 'opencode requested edit permission.',
              timestamp: '2026-06-17T00:01:00.000Z',
              metadata: { requestId: nextPermission.id },
              redacted: true,
            },
          ],
          permissionRequest: nextPermission,
        }
      },
    }
    const publisher = {
      publishRunStatus: vi.fn(),
      publishEvent: vi.fn(),
      publishPermission: vi.fn(),
    }
    const runTestCommand = vi.fn()
    const completeWorkflowBuild = vi.fn()
    const runtime = createCodingRuntime({
      store,
      engine: engineWithNextPermission,
      completeWorkflowBuild,
      publisher,
      runTestCommand,
      budgetGuard: createAllowingBudgetGuard(),
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-1', 'decision-1'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:01:00.000Z'),
    })
    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'openai',
      userInstruction: 'Add the marker file.',
    })

    await runtime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Approved first permission.',
    })

    expect(store.permissionRequests).toHaveLength(2)
    expect(store.permissionRequests[0]!.status).toBe('approved')
    expect(store.permissionRequests[1]).toEqual(nextPermission)
    expect(store.codingRuns.at(-1)).toMatchObject({
      status: 'waiting_permission',
      summary: 'opencode is waiting for another DevFlow permission relay.',
    })
    const executorTurns = store.codingEvents
      .map((event) => event.metadata?.codingExecutorTurn)
      .filter((turn) => turn !== undefined)
    expect(executorTurns).toHaveLength(2)
    expect(executorTurns[1]).toMatchObject({
      status: 'waiting_permission',
      checkpointVersion: 2,
      events: [{ sequence: 3, type: 'permission_request' }],
      permissionRequest: { id: nextPermission.id },
    })
    expect(store.diffArtifacts).toHaveLength(0)
    expect(runTestCommand).not.toHaveBeenCalled()
    expect(completeWorkflowBuild).not.toHaveBeenCalled()
    expect(publisher.publishPermission).toHaveBeenCalledWith(nextPermission)
  })

  it('fails closed when the provider reuses a settled permission id for the next request', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createFakeCodingEngineAdapter()
    engine.engine = 'opencode-http'
    const cancel = vi.spyOn(engine, 'cancel')
    vi.spyOn(engine, 'approvePermission').mockImplementationOnce(async (input) => ({
      codingRun: {
        ...input.codingRun,
        engine: 'opencode-http',
        status: 'waiting_permission',
        summary: 'opencode is waiting for another DevFlow permission relay.',
      },
      events: [],
      permissionRequest: {
        ...input.request,
        status: 'pending',
        requestedAt: '2026-06-17T00:01:00.000Z',
        expiresAt: '2026-06-17T00:02:00.000Z',
      },
    }))
    const runtime = createCodingRuntime({
      store,
      engine,
      budgetGuard: createAllowingBudgetGuard(),
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-1', 'decision-1', 'failure-event-1', 'cleanup-event-1'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:01:00.000Z'),
    })
    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'openai',
      userInstruction: 'Add the marker file.',
    })

    await expect(runtime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Approved first permission.',
    })).rejects.toThrow('invalid_coding_executor_turn')

    expect(cancel).toHaveBeenCalledOnce()
    expect(store.permissionRequests).toHaveLength(1)
    expect(store.permissionRequests[0]!.status).toBe('approved')
    expect(store.codingRuns.at(-1)?.status).toBe('failed')
    expect(store.workspaces.at(-1)?.cleanupStatus).toBe('deleted')
  })

  it.each([
    { providerFailure: new OpencodeMessageResponseError({ code: 'provider_api_error', statusCode: 429, retryable: true }), summary: 'OpenCode 执行失败（provider_api_error，HTTP 429）。' },
    { providerFailure: new CodingEnginePermissionDiscoveryError('permission_discovery_timed_out'), summary: 'OpenCode 执行失败（permission_discovery_timed_out）。' },
    { providerFailure: new CodingEnginePermissionDiscoveryError('provider_retry_observed'), summary: 'OpenCode 执行失败（provider_retry_observed）。' },
    { providerFailure: new Error('RAW_PROVIDER_SECRET'), summary: '批准后编码执行失败。' },
  ])('persists safe diagnostics and cleans the approved failed run: $summary', async ({ providerFailure, summary }) => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createFakeCodingEngineAdapter()
    vi.spyOn(engine, 'approvePermission').mockRejectedValueOnce(providerFailure)
    const cancel = vi.spyOn(engine, 'cancel')
    const runtime = createCodingRuntime({
      store,
      engine,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-1', 'decision-1', 'cleanup-event-1', 'failure-event-1'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:01:00.000Z'),
    })
    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })

    await expect(runtime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Approved from test.',
    })).rejects.toBe(providerFailure)

    expect(cancel).toHaveBeenCalledWith({
      codingRun: expect.objectContaining({ id: started.codingRun.id, status: 'applying' }),
    })
    expect(store.permissionRequests[0]?.status).toBe('approved')
    expect(store.permissionDecisions).toHaveLength(1)
    expect(store.codingRuns.at(-1)).toMatchObject({
      status: 'failed',
      summary,
      completedAt: '2026-06-17T00:01:00.000Z',
    })
    expect(store.workspaces.at(-1)).toMatchObject({ cleanupStatus: 'deleted' })
    expect(store.codingEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'error',
        message: summary,
      }),
      expect.objectContaining({ kind: 'cleanup' }),
    ]))
    expect(JSON.stringify(store.codingEvents)).not.toContain('RAW_PROVIDER_SECRET')
  })

  it('retains the active run and worktree when continuation cleanup is not confirmed', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createFakeCodingEngineAdapter()
    const providerFailure = new OpencodeMessageResponseError({ code: 'provider_api_error' })
    vi.spyOn(engine, 'approvePermission').mockRejectedValueOnce(providerFailure)
    vi.spyOn(engine, 'cancel').mockRejectedValueOnce(new Error('RAW_CLEANUP_DETAIL'))
    const deleteWorkspace = vi.fn()
    const runtime = createCodingRuntime({
      store,
      engine,
      deleteWorkspace,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-1', 'decision-1', 'failure-event-1'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:01:00.000Z'),
    })
    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })

    const failure = runtime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Approved from test.',
    })

    await expect(failure).rejects.toBeInstanceOf(CodingEngineContinuationCleanupError)
    expect(deleteWorkspace).not.toHaveBeenCalled()
    expect(store.codingRuns.at(-1)?.status).toBe('applying')
    expect(store.workspaces.at(-1)?.cleanupStatus).toBe('active')
    expect(store.codingEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'error',
        message: 'Coding engine failed after permission approval and session cleanup did not complete.',
        metadata: { sessionCleanupStatus: 'cleanup_failed' },
      }),
    ]))
    expect(JSON.stringify(store.codingRuns)).not.toContain('RAW_CLEANUP_DETAIL')
    expect(JSON.stringify(store.codingEvents)).not.toContain('RAW_CLEANUP_DETAIL')
  })

  it('does not overwrite a concurrently cancelled run with a stale approval failure', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createFakeCodingEngineAdapter()
    let rejectApproval: ((error: unknown) => void) | undefined
    const approvePermission = vi.spyOn(engine, 'approvePermission').mockImplementationOnce(
      () => new Promise((_, reject) => {
        rejectApproval = reject
      }),
    )
    const cancel = vi.spyOn(engine, 'cancel')
    const deleteWorkspace = vi.fn(async (workspace: ManagedCodingWorkspace) => ({
      ...workspace,
      deletedAt: '2026-06-17T00:02:00.000Z',
      cleanupStatus: 'deleted' as const,
    }))
    const runtime = createCodingRuntime({
      store,
      engine,
      deleteWorkspace,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-1', 'decision-1', 'cancel-cleanup-event-1', 'cancel-status-event-1'),
      now: fixedNow('2026-06-17T00:00:30.000Z'),
    })
    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })
    const approval = runtime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Approved from test.',
    })
    await vi.waitFor(() => expect(approvePermission).toHaveBeenCalledOnce())

    await runtime.cancelCodingAgentRun({ codingRunId: started.codingRun.id })
    const providerFailure = new CodingEngineContinuationCleanupError([
      new OpencodeMessageResponseError({ code: 'provider_api_error' }),
      new Error('session cleanup did not complete'),
    ])
    rejectApproval?.(providerFailure)
    await expect(approval).rejects.toBe(providerFailure)

    expect(store.codingRuns.at(-1)).toMatchObject({
      status: 'cancelled',
      summary: 'Coding Agent run cancelled by user.',
    })
    expect(deleteWorkspace).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('does not overwrite a concurrently cancelled run with a stale approval success', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createFakeCodingEngineAdapter()
    const originalApprovePermission = engine.approvePermission.bind(engine)
    let pendingApprovalInput: Parameters<CodingEngineAdapter['approvePermission']>[0] | undefined
    let resolveApproval: ((result: Awaited<ReturnType<CodingEngineAdapter['approvePermission']>>) => void) | undefined
    const approvePermission = vi.spyOn(engine, 'approvePermission').mockImplementationOnce(
      (input) => {
        pendingApprovalInput = input
        return new Promise((resolve) => {
          resolveApproval = resolve
        })
      },
    )
    const cancel = vi.spyOn(engine, 'cancel')
    const deleteWorkspace = vi.fn(async (workspace: ManagedCodingWorkspace) => ({
      ...workspace,
      deletedAt: '2026-06-17T00:02:00.000Z',
      cleanupStatus: 'deleted' as const,
    }))
    const runTestCommand = vi.fn()
    const completeWorkflowBuild = vi.fn()
    const runtime = createCodingRuntime({
      store,
      engine,
      deleteWorkspace,
      runTestCommand,
      completeWorkflowBuild,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-1', 'decision-1', 'cancel-cleanup-event-1', 'cancel-status-event-1'),
      now: fixedNow('2026-06-17T00:00:30.000Z'),
    })
    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })
    const approval = runtime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Approved from test.',
    })
    await vi.waitFor(() => expect(approvePermission).toHaveBeenCalledOnce())

    await runtime.cancelCodingAgentRun({ codingRunId: started.codingRun.id })
    if (!pendingApprovalInput || !resolveApproval) {
      throw new Error('approval test did not capture the pending engine request')
    }
    resolveApproval(await originalApprovePermission(pendingApprovalInput))
    await expect(approval).resolves.toMatchObject({ status: 'approved' })

    expect(store.codingRuns.at(-1)).toMatchObject({
      status: 'cancelled',
      summary: 'Coding Agent run cancelled by user.',
    })
    expect(store.diffArtifacts).toHaveLength(0)
    expect(deleteWorkspace).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
    expect(runTestCommand).not.toHaveBeenCalled()
    expect(completeWorkflowBuild).not.toHaveBeenCalled()
  })

  it('does not overwrite a concurrently timed-out run with a stale approval success', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createFakeCodingEngineAdapter()
    const originalApprovePermission = engine.approvePermission.bind(engine)
    let pendingApprovalInput: Parameters<CodingEngineAdapter['approvePermission']>[0] | undefined
    let resolveApproval: ((result: Awaited<ReturnType<CodingEngineAdapter['approvePermission']>>) => void) | undefined
    const approvePermission = vi.spyOn(engine, 'approvePermission').mockImplementationOnce(
      (input) => {
        pendingApprovalInput = input
        return new Promise((resolve) => {
          resolveApproval = resolve
        })
      },
    )
    const cancel = vi.spyOn(engine, 'cancel')
    const deleteWorkspace = vi.fn(async (workspace: ManagedCodingWorkspace) => ({
      ...workspace,
      deletedAt: '2026-06-17T00:02:00.000Z',
      cleanupStatus: 'deleted' as const,
    }))
    const runTestCommand = vi.fn()
    const completeWorkflowBuild = vi.fn()
    let expireRun: (() => Promise<void>) | undefined
    const runtime = createCodingRuntime({
      store,
      engine,
      deleteWorkspace,
      runTestCommand,
      completeWorkflowBuild,
      scheduleRunTimeout: (_codingRun, callback) => {
        expireRun = callback
      },
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds(
        'coding-run-1',
        'decision-1',
        'timeout-decision-1',
        'timeout-cleanup-event-1',
        'timeout-tool-event-1',
        'timeout-status-event-1',
      ),
      now: fixedNow('2026-06-17T00:00:30.000Z'),
    })
    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })
    const approval = runtime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Approved from test.',
    })
    await vi.waitFor(() => expect(approvePermission).toHaveBeenCalledOnce())

    await expireRun?.()
    if (!pendingApprovalInput || !resolveApproval) {
      throw new Error('approval test did not capture the pending engine request')
    }
    resolveApproval(await originalApprovePermission(pendingApprovalInput))
    await expect(approval).resolves.toMatchObject({ status: 'approved' })

    expect(store.codingRuns.at(-1)).toMatchObject({ status: 'timed_out' })
    expect(store.diffArtifacts).toHaveLength(0)
    expect(deleteWorkspace).toHaveBeenCalledOnce()
    expect(cancel).toHaveBeenCalledOnce()
    expect(runTestCommand).not.toHaveBeenCalled()
    expect(completeWorkflowBuild).not.toHaveBeenCalled()
  })

  it('does not complete the workflow build when dependency bootstrap fails', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const fakeEngine = createFakeCodingEngineAdapter()
    const engineWithFailedBootstrap: CodingEngineAdapter = {
      ...fakeEngine,
      async approvePermission(input) {
        const completed = await fakeEngine.approvePermission(input)
        if ('questionRequest' in completed) throw new Error('Unexpected fake question')
      if ('permissionRequest' in completed) {
          throw new Error(`Expected completed fake result, got permission ${completed.permissionRequest.id}`)
        }
        return {
          ...completed,
          bootstrapEvidence: {
            ...completed.bootstrapEvidence!,
            status: 'failed',
            exitCode: 1,
            stderr: 'dependency installation failed',
            summary: 'Dependency bootstrap failed.',
          },
        }
      },
    }
    const completeWorkflowBuild = vi.fn()
    const runTestCommand = vi.fn()
    const runtime = createCodingRuntime({
      store,
      engine: engineWithFailedBootstrap,
      completeWorkflowBuild,
      runTestCommand,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-bootstrap-failure', 'decision-bootstrap-failure'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:01:00.000Z'),
    })
    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })

    await runtime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Approved from test.',
    })

    expect(store.codingRuns.at(-1)?.status).toBe('failed')
    expect(store.diffArtifacts).toHaveLength(1)
    expect(runTestCommand).not.toHaveBeenCalled()
    expect(completeWorkflowBuild).not.toHaveBeenCalled()
  })

  it.each(['ready', 'approved', 'rejected', 'expired', 'stale'] as const)('settles runtime-owned bootstrap before OpenCode tests: %s', async (scenario) => {
    const repo = await gitRepo()
    const projectWithAbsoluteTestCommand = {
      ...project(repo),
      testCommand: `node ${repo}/test.js API_TOKEN=command-secret`,
    }
    const store = new MemoryCodingStore({
      projects: [projectWithAbsoluteTestCommand],
      runs: [buildRun()],
    })
    const fakeEngine = createFakeCodingEngineAdapter()
    const engineWithoutBootstrap: CodingEngineAdapter = {
      ...fakeEngine,
      engine: 'opencode-http',
      async approvePermission(input) {
        const completed = await fakeEngine.approvePermission(input)
        if ('questionRequest' in completed) throw new Error('Unexpected fake question')
      if ('permissionRequest' in completed) {
          throw new Error(`Expected completed fake result, got permission ${completed.permissionRequest.id}`)
        }
        return {
          codingRun: {
            ...completed.codingRun,
            engine: 'opencode-http',
          },
          events: completed.events,
          diff: {
            ...completed.diff,
            sourceDigest: 'a'.repeat(64),
          },
        }
      },
    }
    const runDependencyBootstrap = vi.fn(async (input: Parameters<CodingRuntimeDependencyBootstrapRunner>[0]): Promise<DependencyBootstrapEvidence> => ({
      id: 'bootstrap-runtime-1',
      codingRunId: 'coding-run-1',
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      command: 'npm ci',
      status: scenario === 'ready' ? 'passed' : input.approvedNonFrozenInstall ? (scenario === 'stale' ? 'failed' : 'passed') : 'needs_approval',
      exitCode: 0,
      durationMs: 15,
      stdout: 'installed',
      stderr: '',
      summary: 'Runtime bootstrap passed.',
      dependencyHash: 'hash-runtime',
      redacted: false,
      createdAt: '2026-06-17T00:01:00.000Z',
    }))
    const runTestCommand = vi.fn(async () => ({
      status: 'passed' as const,
      exitCode: 0,
      durationMs: 77,
      stdout: 'coding tests passed',
      stderr: '',
      redacted: true,
      summary: 'Coding worktree tests passed.',
    }))
    const completeWorkflowBuild = vi.fn(async () => undefined)
    const runtime = createCodingRuntime({
      store,
      engine: engineWithoutBootstrap,
      runDependencyBootstrap,
      runTestCommand,
      completeWorkflowBuild,
      budgetGuard: createAllowingBudgetGuard(),
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-1', 'decision-1', 'evidence-1'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:01:00.000Z'),
    })
    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'openai',
      userInstruction: 'Add the marker file.',
    })

    const completion = runtime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Approved from test.',
    })

    if (scenario !== 'ready') {
      await vi.waitFor(() => expect(store.permissionRequests.at(-1)).toMatchObject({
        origin: 'dependency_bootstrap', status: 'pending', command: 'npm ci',
      }))
      expect(runTestCommand).not.toHaveBeenCalled()
      expect(completeWorkflowBuild).not.toHaveBeenCalled()
      const request = store.permissionRequests.at(-1)!
      await runtime.replyCodingPermission({
        requestId: request.id, codingRunId: started.codingRun.id, decidedBy: 'user-1',
        decision: scenario === 'stale' ? 'approved' : scenario,
        comment: 'Decide this exact bootstrap snapshot.',
      })
    }
    await completion
    if (scenario === 'rejected' || scenario === 'expired' || scenario === 'stale') {
      expect(runTestCommand).not.toHaveBeenCalled()
      expect(completeWorkflowBuild).not.toHaveBeenCalled()
      expect(store.permissionRequests.some((request) => request.origin === 'change_acceptance')).toBe(false)
      expect(store.codingRuns.at(-1)?.status).toBe(scenario === 'stale' ? 'failed' : scenario === 'expired' ? 'timed_out' : 'interrupted')
      return
    }
    if (scenario === 'approved') {
      expect(runDependencyBootstrap).toHaveBeenLastCalledWith(expect.objectContaining({
        approvedNonFrozenInstall: { command: 'npm ci', dependencyHash: 'hash-runtime' },
      }))
    }

    expect(runDependencyBootstrap).toHaveBeenCalledWith({
      codingRun: expect.objectContaining({ id: 'coding-run-1' }),
      project: expect.objectContaining({ id: 'project-1' }),
      workspace: expect.objectContaining({ id: store.workspaces[0]!.id }),
      previousDependencyHash: undefined,
      timestamp: '2026-06-17T00:01:00.000Z',
    })
    expect(store.bootstrapEvidence[0]).toMatchObject({
      id: 'bootstrap-runtime-1',
      status: 'passed',
      command: 'npm ci',
    })
    expect(runTestCommand).toHaveBeenCalled()
    expect(runTestCommand).toHaveBeenCalledWith({
      baseCommitSha: store.workspaces[0]!.baseCommitSha,
      command: projectWithAbsoluteTestCommand.testCommand,
      cwd: store.workspaces[0]!.worktreePath,
      timeoutMs: 120_000,
    })
    expect(JSON.stringify(store.codingEvents)).not.toContain(repo)
    expect(JSON.stringify(store.codingEvents)).not.toContain('command-secret')
    expect(JSON.stringify(store.testEvidence)).not.toContain(repo)
    expect(JSON.stringify(store.testEvidence)).not.toContain('command-secret')
    expect(store.codingRuns.at(-1)).toMatchObject({
      status: 'waiting_permission',
      bootstrapEvidenceId: 'bootstrap-runtime-1',
      testEvidenceId: store.testEvidence[0]?.id,
    })
    expect(store.permissionRequests.at(-1)).toMatchObject({ origin: 'change_acceptance' })
    await runtime.replyCodingPermission({
      requestId: store.permissionRequests.at(-1)!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'rejected',
      comment: 'Keep the managed worktree for inspection.',
    })
    expect(store.codingRuns.at(-1)).toMatchObject({
      status: 'interrupted',
      summary: expect.stringContaining('managed worktree was retained'),
    })
    expect(completeWorkflowBuild).not.toHaveBeenCalled()
  })

  it('fails an OpenCode run before Change Acceptance when the canonical saved test fails', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const fakeEngine = createFakeCodingEngineAdapter()
    const opencodeFixture: CodingEngineAdapter = {
      ...fakeEngine,
      engine: 'opencode-http',
      async approvePermission(input) {
        const completed = await fakeEngine.approvePermission(input)
        if ('questionRequest' in completed) throw new Error('Unexpected fake question')
      if ('permissionRequest' in completed) {
          throw new Error(`Expected completed fake result, got permission ${completed.permissionRequest.id}`)
        }
        return {
          codingRun: { ...completed.codingRun, engine: 'opencode-http' },
          events: completed.events,
          diff: { ...completed.diff, sourceDigest: 'b'.repeat(64) },
        }
      },
    }
    const completeWorkflowBuild = vi.fn(async () => undefined)
    const runtime = createCodingRuntime({
      store,
      engine: opencodeFixture,
      budgetGuard: createAllowingBudgetGuard(),
      completeWorkflowBuild,
      runTestCommand: async () => ({
        status: 'failed',
        exitCode: 1,
        durationMs: 12,
        stdout: '',
        stderr: 'assertion failed',
        redacted: true,
        summary: 'Canonical test failed.',
      }),
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-opencode-test-failure', 'decision-opencode-test-failure'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:01:00.000Z'),
    })
    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'openai',
      userInstruction: 'Change the implementation.',
    })

    await runtime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'approved',
      comment: 'Approve the execution permission.',
    })

    expect(store.codingRuns.at(-1)).toMatchObject({
      status: 'failed',
      summary: expect.stringContaining('not offered for acceptance'),
    })
    expect(store.permissionRequests).toHaveLength(1)
    expect(store.permissionRequests[0]).toMatchObject({ status: 'approved' })
    expect(store.testEvidence.at(-1)).toMatchObject({ status: 'failed' })
    expect(completeWorkflowBuild).not.toHaveBeenCalled()
    expect(store.workspaces.at(-1)).toMatchObject({ cleanupStatus: 'active' })
  })

  it('interrupts the coding run without uploading a summary when permission is rejected', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const completeWorkflowBuild = vi.fn()
    const engine = createFakeCodingEngineAdapter()
    const cancel = vi.spyOn(engine, 'cancel')
    const runtime = createCodingRuntime({
      store,
      engine,
      completeWorkflowBuild,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-1', 'decision-1', 'event-1'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:01:00.000Z'),
    })
    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })

    const request = await runtime.replyCodingPermission({
      requestId: store.permissionRequests[0]!.id,
      codingRunId: started.codingRun.id,
      decidedBy: 'user-1',
      decision: 'rejected',
      comment: 'No.',
    })

    expect(request.status).toBe('rejected')
    expect(store.codingRuns.at(-1)?.status).toBe('interrupted')
    expect(cancel).toHaveBeenCalledWith({ codingRun: started.codingRun })
    expect(store.codingEvents).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'tool_result',
          metadata: expect.objectContaining({
            permissionRequestId: store.permissionRequests[0]!.id,
            decision: 'rejected',
            status: 'rejected',
            outputSummary: 'DevFlow relay rejected edit permission; coding run interrupted.',
          }),
        }),
      ]),
    )
    expect(completeWorkflowBuild).not.toHaveBeenCalled()
  })

  it('cancels a running coding run, cleans up the worktree, and appends cleanup evidence', async () => {
    const workspace = managedWorkspace()
    const store = new MemoryCodingStore({
      projects: [project('/tmp/repo')],
      runs: [buildRun()],
      codingRuns: [codingRun({ id: 'coding-run-1', status: 'waiting_permission' })],
      workspaces: [workspace],
    })
    const deleteWorkspace = vi.fn(async () => ({
      ...workspace,
      deletedAt: '2026-06-17T00:03:00.000Z',
      cleanupStatus: 'deleted' as const,
    }))
    const completeWorkflowBuild = vi.fn()
    const runtime = createCodingRuntime({
      store,
      engine: createFakeCodingEngineAdapter(),
      completeWorkflowBuild,
      idGenerator: fixedIds('event-1'),
      now: fixedNow('2026-06-17T00:03:00.000Z'),
      deleteWorkspace,
    })

    const cancelled = await runtime.cancelCodingAgentRun({ codingRunId: 'coding-run-1' })

    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.completedAt).toBe('2026-06-17T00:03:00.000Z')
    expect(deleteWorkspace).toHaveBeenCalledWith(workspace)
    expect(store.workspaces.at(-1)).toMatchObject({ cleanupStatus: 'deleted' })
    expect(store.codingEvents.map((event) => event.kind)).toContain('cleanup')
    expect(store.codingEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'status',
        message: 'Coding Agent run cancelled by user.',
      }),
      expect.objectContaining({
        kind: 'status',
        metadata: expect.objectContaining({
          codingExecutorEventType: 'terminal',
          codingExecutorTerminalResult: expect.objectContaining({
            stopReason: 'cancelled',
            cleanup: {
              status: 'completed',
              reasonCode: null,
            },
          }),
        }),
      }),
    ]))
    expect(completeWorkflowBuild).not.toHaveBeenCalled()
  })

  it('records cleanup failure inside the cancelled executor terminal result', async () => {
    const workspace = managedWorkspace({ id: 'workspace-cleanup-failure' })
    const store = new MemoryCodingStore({
      projects: [project('/tmp/repo')],
      runs: [buildRun()],
      codingRuns: [
        codingRun({
          id: 'coding-run-cleanup-failure',
          managedWorkspaceId: workspace.id,
        }),
      ],
      workspaces: [workspace],
    })
    const runtime = createCodingRuntime({
      store,
      engine: createFakeCodingEngineAdapter(),
      deleteWorkspace: vi.fn(async () => {
        throw new Error('workspace remains busy')
      }),
      idGenerator: fixedIds('cancel-event', 'cleanup-event', 'terminal-event'),
      now: fixedNow('2026-08-12T23:40:00.000Z'),
    })

    await runtime.cancelCodingAgentRun({ codingRunId: 'coding-run-cleanup-failure' })

    expect(store.workspaces.at(-1)).toMatchObject({ cleanupStatus: 'cleanup_failed' })
    expect(
      store.codingEvents.find(
        (event) => event.metadata?.codingExecutorEventType === 'terminal',
      )?.metadata?.codingExecutorTerminalResult,
    ).toMatchObject({
      stopReason: 'cancelled',
      cleanup: {
        status: 'failed',
        reasonCode: 'workspace_cleanup_unconfirmed',
      },
    })
  })

  it('atomically rejects pending permissions when cancelling an active coding run', async () => {
    const repo = await gitRepo()
    const store = new MemoryCodingStore({
      projects: [project(repo)],
      runs: [buildRun()],
    })
    const engine = createFakeCodingEngineAdapter()
    const runtime = createCodingRuntime({
      store,
      engine,
      worktreeRoot: await tempDir('devflow-worktrees-'),
      idGenerator: fixedIds('coding-run-cancel-pending'),
      now: sequenceNow('2026-06-17T00:00:00.000Z', '2026-06-17T00:02:00.000Z'),
    })
    const started = await runtime.runCodingAgent({
      runId: 'run-1',
      nodeId: 'node-build',
      projectId: 'project-1',
      requestedBy: 'user-1',
      providerId: 'fake-coding-engine',
      userInstruction: 'Add the marker file.',
    })

    const cancelled = await runtime.cancelCodingAgentRun({ codingRunId: started.codingRun.id })

    expect(cancelled.status).toBe('cancelled')
    expect(store.permissionRequests).toEqual([
      expect.objectContaining({ status: 'rejected' }),
    ])
    expect(store.permissionDecisions).toEqual([
      expect.objectContaining({
        decision: 'rejected',
        decidedBy: 'devflow-cancel',
      }),
    ])
    expect(store.codingEvents).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'tool_result',
        metadata: expect.objectContaining({
          permissionRequestId: store.permissionRequests[0]!.id,
          status: 'rejected',
        }),
      }),
    ]))
  })

  it.each(['completed', 'failed', 'timed_out', 'interrupted', 'cancelled'] as const)(
    'does not rewrite a terminal %s coding run as cancelled',
    async (status) => {
      const terminalRun = codingRun({
        id: 'coding-run-terminal',
        status,
        completedAt: '2026-06-17T00:02:00.000Z',
      })
      const workspace = managedWorkspace({
        id: 'workspace-terminal',
        codingRunId: terminalRun.id,
      })
      const store = new MemoryCodingStore({
        projects: [project('/tmp/repo')],
        runs: [buildRun()],
        codingRuns: [terminalRun],
        workspaces: [workspace],
      })
      const engine = createFakeCodingEngineAdapter()
      const cancel = vi.spyOn(engine, 'cancel')
      const deleteWorkspace = vi.fn()
      const runtime = createCodingRuntime({
        store,
        engine,
        deleteWorkspace,
        idGenerator: fixedIds('unexpected-event'),
        now: fixedNow('2026-06-17T00:03:00.000Z'),
      })

      await expect(runtime.cancelCodingAgentRun({ codingRunId: terminalRun.id })).resolves.toEqual(terminalRun)

      expect(store.codingRuns).toEqual([terminalRun])
      expect(cancel).not.toHaveBeenCalled()
      expect(deleteWorkspace).not.toHaveBeenCalled()
      expect(store.codingEvents).toEqual([])
    },
  )
})

describe('managed workspace cleanup delegation', () => {
  it('routes explicit worktree deletion through the injected coordinated cleanup service', async () => {
    const workspace = managedWorkspace({ id: 'workspace-delivery-safe' })
    const deleted: ManagedCodingWorkspace = {
      ...workspace,
      deletedAt: '2026-08-11T14:00:00.000Z',
      cleanupStatus: 'deleted',
    }
    const store = new MemoryCodingStore({ workspaces: [workspace] })
    const cleanupWorkspace = vi.fn(async () => deleted)
    const deleteWorkspace = vi.fn()
    const runtime = createCodingRuntime({
      store,
      engine: createFakeCodingEngineAdapter(),
      cleanupWorkspace,
      deleteWorkspace,
    })

    await expect(runtime.deleteManagedWorktree({ workspaceId: workspace.id }))
      .resolves.toEqual(deleted)
    expect(cleanupWorkspace).toHaveBeenCalledWith({
      workspaceId: workspace.id,
      projectId: workspace.projectId,
    })
    expect(deleteWorkspace).not.toHaveBeenCalled()
  })
})

type StoreSeed = {
  projects?: LocalProject[]
  runs?: WorkflowRun[]
  artifacts?: Artifact[]
  events?: AgentEvent[]
  testEvidence?: TestEvidence[]
  codingRuns?: CodingAgentRun[]
  retryAttempts?: RetryAttempt[]
  workspaces?: ManagedCodingWorkspace[]
}

class MemoryCodingStore {
  readonly projects: LocalProject[]
  readonly runs: WorkflowRun[]
  readonly artifacts: Artifact[]
  readonly events: AgentEvent[]
  readonly testEvidence: TestEvidence[]
  readonly workspaces: ManagedCodingWorkspace[]
  readonly codingRuns: CodingAgentRun[]
  readonly codingEvents: CodingAgentEvent[] = []
  readonly permissionRequests: CodingPermissionRequest[] = []
  readonly permissionDecisions: CodingPermissionDecision[] = []
  readonly bootstrapEvidence: DependencyBootstrapEvidence[] = []
  readonly diffArtifacts: CodingDiffArtifact[] = []
  readonly retryAttempts: RetryAttempt[]

  constructor(seed: StoreSeed = {}) {
    this.projects = seed.projects ?? []
    this.runs = seed.runs ?? []
    this.artifacts = seed.artifacts ?? []
    this.events = seed.events ?? []
    this.testEvidence = seed.testEvidence ?? []
    this.codingRuns = seed.codingRuns ?? []
    this.retryAttempts = seed.retryAttempts ?? []
    this.workspaces = seed.workspaces ?? []
  }

  async listProjects() {
    return this.projects
  }

  async listRuns() {
    return this.runs
  }

  async listArtifacts(runId?: string) {
    return runId ? this.artifacts.filter((artifact) => artifact.runId === runId) : this.artifacts
  }

  async listEvents(runId?: string) {
    return runId ? this.events.filter((event) => event.runId === runId) : this.events
  }

  async listTestEvidence(runId?: string) {
    return runId ? this.testEvidence.filter((evidence) => evidence.runId === runId) : this.testEvidence
  }

  async saveRun(run: WorkflowRun) {
    upsert(this.runs, run)
  }

  async saveArtifact(artifact: Artifact) {
    upsert(this.artifacts, artifact)
  }

  async saveEvent(event: AgentEvent) {
    upsert(this.events, event)
  }

  async saveTestEvidence(evidence: TestEvidence) {
    upsert(this.testEvidence, evidence)
  }

  async listCodingAgentRuns(runId?: string) {
    return runId ? this.codingRuns.filter((run) => run.runId === runId) : this.codingRuns
  }

  async saveCodingAgentRun(run: CodingAgentRun) {
    upsert(this.codingRuns, run)
  }

  async reserveCodingAgentRun(run: CodingAgentRun, options?: ReserveCodingAgentRunOptions): Promise<ReserveCodingAgentRunResult> {
    const sameId = this.codingRuns.find((candidate) => candidate.id === run.id)
    if (sameId) {
      return { reserved: false, reason: 'run_id_exists', run: sameId }
    }
    const active = this.codingRuns.find(
      (candidate) =>
        candidate.projectId === run.projectId &&
        ['queued', 'preparing', 'waiting_permission', 'waiting_input', 'bootstrapping', 'running', 'applying', 'testing'].includes(candidate.status),
    )
    if (active) {
      return { reserved: false, reason: 'active_run_exists', run: active }
    }
    assertOpenCodeAttemptReservation(this.codingRuns, run, options?.maxOpenCodeAttempts)
    upsert(this.codingRuns, run)
    return { reserved: true, run }
  }

  async commitCodingAgentMutation(
    mutation: CodingAgentMutation,
  ): Promise<CodingAgentMutationResult> {
    const currentRun = this.codingRuns.find((run) => run.id === mutation.expectedRun.id)
    if (!currentRun) {
      return { committed: false, reason: 'run_not_found', run: null }
    }
    if (JSON.stringify(currentRun) !== JSON.stringify(mutation.expectedRun)) {
      return { committed: false, reason: 'stale_run', run: currentRun }
    }
    if (mutation.expectedWorkflowRun && JSON.stringify(this.runs.find((run) => run.id === currentRun.runId)) !== JSON.stringify(mutation.expectedWorkflowRun)) {
      return { committed: false, reason: 'stale_workflow', run: currentRun }
    }
    if (mutation.run && mutation.run.id !== currentRun.id) {
      throw new Error('Coding Agent mutation cannot change the run identity')
    }
    if (
      mutation.run &&
      !['queued', 'preparing', 'waiting_permission', 'waiting_input', 'bootstrapping', 'running', 'applying', 'testing'].includes(currentRun.status) &&
      JSON.stringify(mutation.run) !== JSON.stringify(currentRun)
    ) {
      return { committed: false, reason: 'terminal_run', run: currentRun }
    }
    if (
      mutation.run &&
      (
        mutation.run.runId !== currentRun.runId ||
        mutation.run.nodeId !== currentRun.nodeId ||
        mutation.run.projectId !== currentRun.projectId
      )
    ) {
      throw new Error('Coding Agent mutation cannot change the run authority scope')
    }
    const expectedPendingIds = [...mutation.expectedPendingPermissionRequestIds].sort()
    const currentPendingIds = this.permissionRequests
      .filter((request) => request.codingRunId === currentRun.id && request.status === 'pending')
      .map((request) => request.id)
      .sort()
    if (JSON.stringify(currentPendingIds) !== JSON.stringify(expectedPendingIds)) {
      return { committed: false, reason: 'stale_permission_set', run: currentRun }
    }
    const expectedRequestsById = new Map(
      (mutation.expectedPermissionRequests ?? []).map((request) => [request.id, request]),
    )
    for (const expectedRequest of expectedRequestsById.values()) {
      const currentRequest = this.permissionRequests.find((request) => request.id === expectedRequest.id)
      if (!currentRequest || JSON.stringify(currentRequest) !== JSON.stringify(expectedRequest)) {
        return { committed: false, reason: 'stale_permission_request', run: currentRun }
      }
    }
    const decisionsByRequestId = new Map<string, CodingPermissionDecision>()
    for (const decision of mutation.permissionDecisions ?? []) {
      if (decisionsByRequestId.has(decision.requestId)) {
        throw new Error('Coding Agent mutation cannot record duplicate permission decisions')
      }
      decisionsByRequestId.set(decision.requestId, decision)
    }
    for (const request of mutation.permissionRequests ?? []) {
      const currentRequest = this.permissionRequests.find((candidate) => candidate.id === request.id)
      const expectedRequest = expectedRequestsById.get(request.id)
      if (!expectedRequest ? Boolean(currentRequest) : currentRequest?.status !== 'pending' || request.status === 'pending') {
        return { committed: false, reason: 'stale_permission_request', run: currentRun }
      }
      if (!expectedRequest) {
        if (request.status !== 'pending' || decisionsByRequestId.has(request.id)) {
          throw new Error('New Coding Agent permission requests must be pending and undecided')
        }
      } else if (decisionsByRequestId.get(request.id)?.decision !== request.status) {
        throw new Error('Settled Coding Agent permission requests require one matching decision')
      }
    }
    if (mutation.run) upsert(this.codingRuns, mutation.run)
    for (const event of mutation.events ?? []) upsert(this.codingEvents, event)
    for (const request of mutation.permissionRequests ?? []) upsert(this.permissionRequests, request)
    for (const decision of mutation.permissionDecisions ?? []) upsert(this.permissionDecisions, decision)
    for (const artifact of mutation.diffArtifacts ?? []) upsert(this.diffArtifacts, artifact)
    return { committed: true, run: mutation.run ?? currentRun }
  }

  async saveCodingAgentEvent(event: CodingAgentEvent) {
    upsert(this.codingEvents, event)
  }

  async listCodingAgentEvents(codingRunId?: string) {
    return codingRunId
      ? this.codingEvents.filter((event) => event.codingRunId === codingRunId)
      : this.codingEvents
  }

  async saveCodingPermissionRequest(request: CodingPermissionRequest) {
    upsert(this.permissionRequests, request)
  }

  async listCodingPermissionRequests(codingRunId?: string) {
    return codingRunId
      ? this.permissionRequests.filter((request) => request.codingRunId === codingRunId)
      : this.permissionRequests
  }

  async saveCodingPermissionDecision(decision: CodingPermissionDecision) {
    upsert(this.permissionDecisions, decision)
  }

  async listCodingPermissionDecisions(codingRunId?: string) {
    return codingRunId
      ? this.permissionDecisions.filter((decision) => decision.codingRunId === codingRunId)
      : this.permissionDecisions
  }

  async saveManagedCodingWorkspace(workspace: ManagedCodingWorkspace) {
    upsert(this.workspaces, workspace)
  }

  async listManagedCodingWorkspaces(projectId?: string) {
    return projectId ? this.workspaces.filter((workspace) => workspace.projectId === projectId) : this.workspaces
  }

  async saveDependencyBootstrapEvidence(evidence: DependencyBootstrapEvidence) {
    upsert(this.bootstrapEvidence, evidence)
  }

  async listDependencyBootstrapEvidence(codingRunId?: string) {
    return codingRunId
      ? this.bootstrapEvidence.filter((evidence) => evidence.codingRunId === codingRunId)
      : this.bootstrapEvidence
  }

  async saveCodingDiffArtifact(artifact: CodingDiffArtifact) {
    upsert(this.diffArtifacts, artifact)
  }

  async saveRetryAttempt(attempt: RetryAttempt) {
    upsert(this.retryAttempts, attempt)
    return attempt
  }

  async listRetryAttempts(runId?: string) {
    return runId ? this.retryAttempts.filter((attempt) => attempt.runId === runId) : this.retryAttempts
  }

  async loadState() {
    return {
      remoteSyncOperations: [],
      projects: this.projects,
      runs: this.runs,
      artifacts: this.artifacts,
      events: this.events,
      testEvidence: this.testEvidence,
      agentReviews: [],
      agentTraces: [],
      agentTokenUsage: [],
      codingRuns: this.codingRuns,
      codingEvents: this.codingEvents,
      codingPermissionRequests: this.permissionRequests,
      codingPermissionDecisions: this.permissionDecisions,
      managedCodingWorkspaces: this.workspaces,
      dependencyBootstrapEvidence: this.bootstrapEvidence,
      codingDiffArtifacts: this.diffArtifacts,
      retryAttempts: this.retryAttempts,
      settings: { themePreference: 'system' as const },
      mcpServers: [],
    }
  }
}

function upsert<T extends { id: string }>(items: T[], item: T) {
  const index = items.findIndex((candidate) => candidate.id === item.id)
  if (index >= 0) {
    items[index] = item
  } else {
    items.push(item)
  }
}

function opencodeSequenceFetcher(
  responses: unknown[],
): Fetcher & { urls: string[] } {
  const queue = [...responses]
  const urls: string[] = []
  let pendingMessage:
    | {
        body: object
        resolve: (response: Response) => void
      }
    | undefined
  const fetcher = vi.fn(async (
    input: Parameters<Fetcher>[0],
    init?: Parameters<Fetcher>[1],
  ) => {
    const requestUrl = String(input)
    urls.push(requestUrl)
    if (requestUrl.includes('/message?') && init?.method !== 'POST') {
      return new Response('[]', { status: 200 })
    }
    const body = queue.shift()
    if (requestUrl.includes('/message?') && isDeferredOpencodeMessage(body)) {
      return await new Promise<Response>((resolve) => {
        pendingMessage = { body, resolve }
      })
    }
    const acknowledgedReply = requestUrl.includes('/permission/') &&
      requestUrl.includes('/reply?') && body === true
    const continuationWillComplete = acknowledgedReply &&
      Array.isArray(queue[0]) && queue[0].length === 0
    const acknowledgedAbort = requestUrl.includes('/abort?') && body === true
    if (pendingMessage && (continuationWillComplete || acknowledgedAbort)) {
      const current = pendingMessage
      pendingMessage = undefined
      current.resolve(new Response(JSON.stringify(current.body), { status: 200 }))
    }
    return new Response(JSON.stringify(body), { status: 200 })
  }) as unknown as Fetcher & { urls: string[] }
  fetcher.urls = urls
  return fetcher
}

const deferredOpencodeMessages = new WeakSet<object>()

function deferredOpencodeMessage<T extends object>(response: T): T {
  deferredOpencodeMessages.add(response)
  return response
}

function isDeferredOpencodeMessage(value: unknown): value is object {
  return typeof value === 'object' && value !== null && deferredOpencodeMessages.has(value)
}

function createSpyCodingEngine(engine: CodingAgentRun['engine']): CodingEngineAdapter {
  return {
    engine,
    providerId: engine === 'fake' ? 'fake-coding-engine' : 'double',
    modelId: engine === 'fake' ? 'fake' : 'ark-code-latest',
    ensure: vi.fn(async (input) => ({
      projectId: input.project.id,
      engine,
      status: 'ready' as const,
    })),
    start: vi.fn(async () => {
      throw new Error('engine.start should not be called in this test')
    }),
    approvePermission: vi.fn(async () => {
      throw new Error('approvePermission should not be called in this test')
    }),
    cancel: vi.fn(async () => undefined),
  }
}

function createAllowingBudgetGuard() {
  return vi.fn(async () => ({
    status: 'allowed',
    blocksRun: false,
    currentSpendUsd: 0,
    projectedCostUsd: 0.01,
    limitUsd: 10,
    reason: 'Paid runtime is within the configured project budget.',
  } satisfies BudgetGuardDecision))
}

async function tempDir(prefix: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

async function gitRepo() {
  const repo = await tempDir('devflow-runtime-git-')
  await writeFile(path.join(repo, 'package.json'), JSON.stringify({ name: 'fixture', scripts: { test: 'node --test' } }))
  await writeFile(path.join(repo, 'sum.js'), 'export function sum(a, b) { return a + b }\\n')
  await execFileAsync('git', ['init'], { cwd: repo })
  await execFileAsync('git', ['config', 'user.email', 'devflow@example.com'], { cwd: repo })
  await execFileAsync('git', ['config', 'user.name', 'DevFlow'], { cwd: repo })
  await execFileAsync('git', ['add', '.'], { cwd: repo })
  await execFileAsync('git', ['commit', '-m', 'fixture'], { cwd: repo })
  return repo
}

function project(repo: string): LocalProject {
  return {
    id: 'project-1',
    name: 'Fixture',
    path: repo,
    packageManager: 'npm',
    detectedTestCommand: 'npm test',
    testCommand: 'npm test',
    createdAt: '2026-06-17T00:00:00.000Z',
    updatedAt: '2026-06-17T00:00:00.000Z',
  }
}

function designArtifact(): Artifact {
  return {
    id: 'artifact-design',
    runId: 'run-1',
    nodeId: 'node-design',
    kind: 'design',
    title: 'Health endpoint design',
    summary: 'Follow the API health endpoint standard and include degraded dependency states.',
    content: 'The implementation must expose ok, degraded, and down states with test evidence.',
    redacted: false,
    updatedAt: '2026-06-17T00:00:00.000Z',
  }
}

function approvalEvent(): AgentEvent {
  return {
    id: 'event-approval-1',
    runId: 'run-1',
    nodeId: 'node-design-gate',
    sequence: 1,
    kind: 'approval',
    message: 'Lead Gate 已通过：方案评审 Gate',
    timestamp: '2026-06-17T00:00:00.000Z',
  }
}

function passingEvidence(repo: string): TestEvidence {
  return {
    id: 'evidence-1',
    runId: 'run-1',
    nodeId: 'node-build',
    projectId: 'project-1',
    command: 'npm test',
    cwd: repo,
    status: 'passed',
    exitCode: 0,
    durationMs: 42,
    stdout: 'ok',
    stderr: '',
    summary: 'Existing local tests passed.',
    redacted: true,
    createdAt: '2026-06-17T00:00:00.000Z',
  }
}

function buildRun(overrides: Partial<WorkflowRun> = {}): WorkflowRun {
  return {
    id: 'run-1',
    version: 1,
    title: 'Implement build node',
    request: 'Use DevFlow context to implement a small change.',
    projectId: 'project-1',
    creatorId: 'user-1',
    status: 'building',
    currentNodeId: 'node-build',
    branchName: 'ai/build-node',
    createdAt: '2026-06-17T00:00:00.000Z',
    updatedAt: '2026-06-17T00:00:00.000Z',
    nodes: [buildNode()],
    edges: [],
    ...overrides,
  }
}

function buildNode(overrides: Partial<WorkflowRun['nodes'][number]> = {}): WorkflowRun['nodes'][number] {
  return {
    id: 'node-build',
    stage: 'build',
    title: 'Build implementation',
    subtitle: 'Make the requested code change.',
    kind: 'task',
    status: 'running',
    ownerId: 'user-1',
    retryCount: 0,
    artifactIds: [],
    ...overrides,
  }
}

function codingRun(overrides: Partial<CodingAgentRun> = {}): CodingAgentRun {
  return {
    id: 'coding-run-active',
    runId: 'run-1',
    nodeId: 'node-build',
    projectId: 'project-1',
    requestedBy: 'user-1',
    providerId: 'fake-coding-engine',
    engine: 'fake',
    status: 'waiting_permission',
    managedWorkspaceId: 'workspace-1',
    branchName: 'devflow/run-1-node-build-coding-run-active',
    userInstruction: 'Do it.',
    prompt: 'Prompt',
    summary: 'Waiting.',
    changedPaths: [],
    startedAt: '2026-06-17T00:00:00.000Z',
    redacted: true,
    ...overrides,
  }
}

function opencodeCodingRun(overrides: Partial<CodingAgentRun> = {}): CodingAgentRun {
  return codingRun({
    workflowRunVersion: 1,
    engine: 'opencode-http',
    providerId: 'double',
    ...overrides,
  })
}

function codingPermissionRequest(
  run: CodingAgentRun,
  overrides: Partial<CodingPermissionRequest> = {},
): CodingPermissionRequest {
  return {
    id: `permission-${run.id}`,
    codingRunId: run.id,
    runId: run.runId,
    nodeId: run.nodeId,
    permission: 'edit',
    title: 'Coding permission',
    risk: 'warn',
    reasons: ['Approval is required.'],
    status: 'pending',
    requestedAt: '2026-08-12T23:35:00.000Z',
    expiresAt: '2026-08-12T23:45:00.000Z',
    ...overrides,
  }
}

function managedWorkspace(overrides: Partial<ManagedCodingWorkspace> = {}): ManagedCodingWorkspace {
  return {
    id: 'workspace-1',
    projectId: 'project-1',
    codingRunId: 'coding-run-1',
    sourcePath: '/tmp/repo',
    worktreePath: '/tmp/worktree',
    branchName: 'devflow/run-1-node-build-coding-run-1',
    baseBranch: 'main',
    createdAt: '2026-06-17T00:00:00.000Z',
    cleanupStatus: 'active',
    ...overrides,
  }
}

function remediationPlan(): RemediationPlan {
  return {
    id: 'remediation-run-1-node-build-7',
    runId: 'run-1',
    nodeId: 'node-build',
    status: 'blocked',
    policyVersion: 7,
    blockingReasonIds: ['governance_check:api_contract:violated:check-api'],
    warningReasonIds: [],
    remainingEvidenceGaps: ['API contract'],
    candidates: [
      {
        id: 'candidate-api',
        kind: 'fix_api_contract',
        title: 'Fix API contract violation',
        summary: 'Update implementation to match the API contract.',
        priority: 'high',
        sourceReasonIds: ['governance_check:api_contract:violated:check-api'],
        governanceCheckIds: ['check-api'],
        agentFindingIds: [],
        evidenceIds: [],
        knowledgeReferenceIds: [],
        requiresHumanApproval: true,
        eligibleForCodingRetry: true,
      },
    ],
    createdAt: '2026-06-18T12:00:00.000Z',
  }
}

function fixedIds(...ids: string[]) {
  let index = 0
  return () => ids[index++] ?? `id-${index}`
}

function createMeteredCompatibilityExecutor(engine: CodingEngineAdapter): CodingExecutor {
  return {
    ...createCodingExecutorCompatibilityAdapter(engine),
    billing: 'metered',
  }
}

function fixedNow(value: string) {
  return () => value
}

function sequenceNow(...values: string[]) {
  let index = 0
  return () => values[index++] ?? values.at(-1) ?? new Date(0).toISOString()
}
