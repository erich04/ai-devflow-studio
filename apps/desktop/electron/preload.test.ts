import { describe, expect, it, vi } from 'vitest'
import { ipcChannels } from './ipc-contract'

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}))

vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: {
    invoke: electron.invoke,
    on: electron.on,
    removeListener: electron.removeListener,
  },
}))

await import('./preload')

type ExposedDesktopApi = import('./context-engineering-state').ContextEngineeringApi & {
  inspectAgentProviderRemoval: (input: { providerId: string }) => Promise<unknown>
  removeAgentProviderCredential: (input: { providerId: string; expectedUpdatedAt: string }) => Promise<unknown>
  loadDataProfileDiagnostics: () => Promise<unknown>
  startAgentRuntime: (input: {
    runId: string
    nodeId: string
    localProjectId: string
  }) => Promise<unknown>
  advanceAgentRuntime: (input: {
    runtimeId: string
    runId: string
    localProjectId: string
    expectedVersion: number
    expectedCheckpointVersion: number
  }) => Promise<unknown>
  cancelAgentRuntime: ExposedDesktopApi['advanceAgentRuntime']
  listAgentRuntimes: (input: { runId: string; localProjectId: string }) => Promise<unknown>
  getAgentRuntime: (input: {
    runtimeId: string
    runId: string
    localProjectId: string
  }) => Promise<unknown>
  listCoordinationSessions: (input: {
    runId: string
    localProjectId: string
  }) => Promise<unknown>
  getCoordinationSession: (input: {
    coordinationId: string
    runId: string
    localProjectId: string
  }) => Promise<unknown>
  startCoordinationPlan: (input: {
    planId: 'bounded-repair-v1'
    runId: string
    nodeId: string
    localProjectId: string
    expectedRunVersion: number
  }) => Promise<unknown>
  resumeCoordinationSession: (input: {
    coordinationId: string
    runId: string
    localProjectId: string
    expectedSessionVersion: number
  }) => Promise<unknown>
  startCoordinationTask: (input: {
    coordinationId: string
    runId: string
    localProjectId: string
    expectedSessionVersion: number
    taskId: string
    expectedTaskVersion: number
  }) => Promise<unknown>
  cancelCoordinationSession: (input: {
    coordinationId: string
    runId: string
    localProjectId: string
    expectedSessionVersion: number
    confirmation: 'cancel-coordination'
  }) => Promise<unknown>
  listAgentMemoryLifecycle: (input: {
    runtimeId: string
    runId: string
    localProjectId: string
  }) => Promise<unknown>
  promoteAgentMemoryCandidate: (input: {
    runtimeId: string
    runId: string
    localProjectId: string
    candidateId: string
    expectedContentDigest: string
    expectedProvenanceDigest: string
  }) => Promise<unknown>
  dismissAgentMemoryCandidate: (input: {
    runId: string
    localProjectId: string
    candidateId: string
    expectedContentDigest: string
    expectedProvenanceDigest: string
  }) => Promise<unknown>
  reviseAgentMemory: (input: {
    runtimeId: string
    runId: string
    localProjectId: string
    memoryId: string
    expectedRevision: number
    expectedHeadVersion: number
    expectedContentDigest: string
    expectedProvenanceDigest: string
    statement: string
  }) => Promise<unknown>
  deleteAgentMemory: (input: {
    runtimeId: string
    runId: string
    localProjectId: string
    memoryId: string
    expectedRevision: number
    expectedHeadVersion: number
    expectedContentDigest: string
    expectedProvenanceDigest: string
  }) => Promise<unknown>
  prepareGitHubDelivery: (input: { runId: string; nodeId: string }) => Promise<unknown>
  reviseGitHubDelivery: (input: {
    intentId: string
    expectedUpdatedAt: string
  }) => Promise<unknown>
  retryGitHubDelivery: (input: {
    intentId: string
    expectedUpdatedAt: string
  }) => Promise<unknown>
  resumeGitHubDelivery: (input: {
    intentId: string
    expectedUpdatedAt: string
  }) => Promise<unknown>
  stopGitHubDelivery: (input: {
    intentId: string
    expectedUpdatedAt: string
  }) => Promise<unknown>
  verifyGitHubDeliveryRevocation: (input: {
    intentId: string
    expectedUpdatedAt: string
  }) => Promise<unknown>
  retryRemoteSyncOperation: (input: { operationId: string }) => Promise<unknown>
  loadRepositoryKnowledge: (input: { projectId: string }) => Promise<unknown>
  refreshRepositoryKnowledge: (input: { projectId: string }) => Promise<unknown>
  listWorkRequests: (input: { localProjectId: string }) => Promise<unknown>
  materializeWorkRequest: (input: {
    localProjectId: string
    workRequestId: string
    expectedVersion: number
  }) => Promise<unknown>
  onLocalStateUpdated: (listener: (state: unknown) => void) => () => void
  onAgentRuntimeUpdated: (listener: (state: unknown) => void) => () => void
}

const exposedApi = electron.exposeInMainWorld.mock.calls[0]?.[1] as ExposedDesktopApi

describe('Electron preload remote sync operator surface', () => {
  it('exposes three validated context controls on the desktop bridge and the narrow devflow bridge', async () => {
    const api = electron.exposeInMainWorld.mock.calls.find(([name]) => name === 'devflow')?.[1] as ExposedDesktopApi
    expect(Object.keys(api).sort()).toEqual(['getContextEngineeringTelemetry', 'setContextCollapseEnabled', 'triggerManualCompact'])
    const setting = { contextCollapseEnabled: true }
    electron.invoke.mockResolvedValueOnce(setting)
    await expect(exposedApi.setContextCollapseEnabled(true)).resolves.toEqual(setting)
    expect(electron.invoke).toHaveBeenLastCalledWith(ipcChannels.setContextCollapseEnabled, true)
    await api.getContextEngineeringTelemetry()
    expect(electron.invoke).toHaveBeenLastCalledWith(ipcChannels.getContextEngineeringTelemetry)
    const input = { sessionId: 'native-1', target: 'coding' as const }
    await api.triggerManualCompact(input)
    expect(electron.invoke).toHaveBeenLastCalledWith(ipcChannels.triggerManualCompact, input)
    electron.invoke.mockClear()
    // @ts-expect-error Renderer JavaScript can bypass TypeScript.
    await expect(api.setContextCollapseEnabled('false')).rejects.toThrow('enabled')
    await expect(api.triggerManualCompact({ sessionId: '' })).rejects.toThrow('sessionId')
    expect(electron.invoke).not.toHaveBeenCalled()
  })

  it('exposes the local-only data profile diagnostics channel without renderer input', async () => {
    const diagnostics = {
      name: 'local-development',
      pathFingerprint: '0123456789abcdef',
      schemaVersion: 34,
      runCount: 2,
    }
    electron.invoke.mockResolvedValueOnce(diagnostics)

    await expect(exposedApi.loadDataProfileDiagnostics()).resolves.toBe(diagnostics)
    expect(electron.invoke).toHaveBeenLastCalledWith(ipcChannels.loadDataProfileDiagnostics)
  })

  it('exposes identifier-only Agent Runtime commands and the exact update subscription', async () => {
    const snapshot = { runtime: { id: 'agent-runtime-1', status: 'checkpointed' } }
    electron.invoke.mockResolvedValue(snapshot)

    await expect(
      exposedApi.startAgentRuntime({
        runId: 'run-1',
        nodeId: 'run-1-build',
        localProjectId: 'project-1',
      }),
    ).resolves.toBe(snapshot)
    const command = {
      runtimeId: 'agent-runtime-1',
      runId: 'run-1',
      localProjectId: 'project-1',
      expectedVersion: 2,
      expectedCheckpointVersion: 2,
    }
    await expect(
      exposedApi.advanceAgentRuntime(command),
    ).resolves.toBe(snapshot)
    await expect(
      exposedApi.cancelAgentRuntime(command),
    ).resolves.toBe(snapshot)
    const selection = { runId: 'run-1', localProjectId: 'project-1' }
    await expect(exposedApi.listAgentRuntimes(selection)).resolves.toBe(snapshot)
    await expect(exposedApi.getAgentRuntime({
      runtimeId: 'agent-runtime-1',
      ...selection,
    })).resolves.toBe(snapshot)
    await expect(exposedApi.listCoordinationSessions(selection)).resolves.toBe(snapshot)
    await expect(exposedApi.getCoordinationSession({
      coordinationId: 'coordination-1',
      ...selection,
    })).resolves.toBe(snapshot)
    const coordinationPlan = {
      planId: 'bounded-repair-v1' as const,
      runId: 'run-1',
      nodeId: 'run-1-build',
      localProjectId: 'project-1',
      expectedRunVersion: 3,
    }
    await expect(exposedApi.startCoordinationPlan(coordinationPlan)).resolves.toBe(snapshot)
    const coordinationCommand = {
      coordinationId: 'coordination-1',
      ...selection,
      expectedSessionVersion: 4,
    }
    await expect(exposedApi.resumeCoordinationSession(coordinationCommand)).resolves.toBe(snapshot)
    await expect(exposedApi.startCoordinationTask({
      ...coordinationCommand,
      taskId: 'task-contract',
      expectedTaskVersion: 2,
    })).resolves.toBe(snapshot)
    await expect(exposedApi.cancelCoordinationSession({
      ...coordinationCommand,
      confirmation: 'cancel-coordination',
    })).resolves.toBe(snapshot)
    await expect(exposedApi.listAgentMemoryLifecycle({
      runtimeId: 'agent-runtime-1',
      ...selection,
    })).resolves.toBe(snapshot)
    const promotion = {
      runtimeId: 'agent-runtime-1',
      ...selection,
      candidateId: 'memory-candidate-1',
      expectedContentDigest: 'a'.repeat(64),
      expectedProvenanceDigest: 'b'.repeat(64),
    }
    await expect(exposedApi.promoteAgentMemoryCandidate(promotion)).resolves.toBe(snapshot)
    const dismissal = {
      ...selection,
      candidateId: 'memory-candidate-2',
      expectedContentDigest: 'a'.repeat(64),
      expectedProvenanceDigest: 'b'.repeat(64),
    }
    await expect(exposedApi.dismissAgentMemoryCandidate(dismissal)).resolves.toBe(snapshot)
    const revision = {
      runtimeId: 'agent-runtime-1',
      ...selection,
      memoryId: 'agent-memory-1',
      expectedRevision: 1,
      expectedHeadVersion: 1,
      expectedContentDigest: 'c'.repeat(64),
      expectedProvenanceDigest: 'd'.repeat(64),
      statement: 'Use the revised exact Memory statement.',
    }
    await expect(exposedApi.reviseAgentMemory(revision)).resolves.toBe(snapshot)
    const deletion = {
      runtimeId: 'agent-runtime-1',
      ...selection,
      memoryId: 'agent-memory-1',
      expectedRevision: 2,
      expectedHeadVersion: 2,
      expectedContentDigest: 'e'.repeat(64),
      expectedProvenanceDigest: 'f'.repeat(64),
    }
    await expect(exposedApi.deleteAgentMemory(deletion)).resolves.toBe(snapshot)

    expect(electron.invoke).toHaveBeenCalledWith(ipcChannels.startAgentRuntime, {
      runId: 'run-1',
      nodeId: 'run-1-build',
      localProjectId: 'project-1',
    })
    expect(electron.invoke).toHaveBeenCalledWith(ipcChannels.advanceAgentRuntime, command)
    expect(electron.invoke).toHaveBeenCalledWith(ipcChannels.cancelAgentRuntime, command)
    expect(electron.invoke).toHaveBeenCalledWith(ipcChannels.listAgentRuntimes, selection)
    expect(electron.invoke).toHaveBeenCalledWith(ipcChannels.getAgentRuntime, {
      runtimeId: 'agent-runtime-1',
      ...selection,
    })
    expect(electron.invoke).toHaveBeenCalledWith(
      ipcChannels.listCoordinationSessions,
      selection,
    )
    expect(electron.invoke).toHaveBeenCalledWith(ipcChannels.getCoordinationSession, {
      coordinationId: 'coordination-1',
      ...selection,
    })
    expect(electron.invoke).toHaveBeenCalledWith(
      ipcChannels.startCoordinationPlan,
      coordinationPlan,
    )
    expect(electron.invoke).toHaveBeenCalledWith(
      ipcChannels.resumeCoordinationSession,
      coordinationCommand,
    )
    expect(electron.invoke).toHaveBeenCalledWith(ipcChannels.startCoordinationTask, {
      ...coordinationCommand,
      taskId: 'task-contract',
      expectedTaskVersion: 2,
    })
    expect(electron.invoke).toHaveBeenCalledWith(ipcChannels.cancelCoordinationSession, {
      ...coordinationCommand,
      confirmation: 'cancel-coordination',
    })
    expect(electron.invoke).toHaveBeenCalledWith(ipcChannels.listAgentMemoryLifecycle, {
      runtimeId: 'agent-runtime-1',
      ...selection,
    })
    expect(electron.invoke).toHaveBeenCalledWith(
      ipcChannels.promoteAgentMemoryCandidate,
      promotion,
    )
    expect(electron.invoke).toHaveBeenCalledWith(
      ipcChannels.dismissAgentMemoryCandidate,
      dismissal,
    )
    expect(electron.invoke).toHaveBeenCalledWith(
      ipcChannels.reviseAgentMemory,
      revision,
    )
    expect(electron.invoke).toHaveBeenCalledWith(
      ipcChannels.deleteAgentMemory,
      deletion,
    )

    const listener = vi.fn()
    const unsubscribe = exposedApi.onAgentRuntimeUpdated(listener)
    const registration = electron.on.mock.calls.find(
      ([channel]) => channel === ipcChannels.agentRuntimeUpdated,
    )
    const wrappedListener = registration?.[1] as (
      event: unknown,
      payload: unknown,
    ) => void
    wrappedListener({}, snapshot)
    expect(listener).toHaveBeenCalledWith(snapshot)
    unsubscribe()
    expect(electron.removeListener).toHaveBeenCalledWith(
      ipcChannels.agentRuntimeUpdated,
      wrappedListener,
    )

    expect(Object.keys(exposedApi)).not.toContain('commitAgentRuntimeTransition')
    expect(JSON.stringify(electron.invoke.mock.calls)).not.toMatch(
      /worktreePath|command|capabilitySet|checkpoint|resultDigest|stopReason|sessionId/,
    )
  })

  it('forwards only Run and PR node identifiers for GitHub Delivery preparation', async () => {
    const result = { status: 'prepared', intent: { id: 'intent-1' } }
    const input = { runId: 'run-1', nodeId: 'run-1-pr' }
    electron.invoke.mockResolvedValueOnce(result)

    await expect(exposedApi.prepareGitHubDelivery(input)).resolves.toBe(result)
    expect(electron.invoke).toHaveBeenCalledWith(
      ipcChannels.prepareGitHubDelivery,
      input,
    )
    expect(Object.keys(input).sort()).toEqual(['nodeId', 'runId'])
  })

  it('forwards only the exact Intent version for an explicit GitHub Delivery resume', async () => {
    const result = {
      intentId: 'github-delivery-intent-1',
      remoteRequestId: 'github-delivery-request-1',
      disposition: 'advanced',
      outcomeCode: null,
    }
    const input = {
      intentId: 'github-delivery-intent-1',
      expectedUpdatedAt: '2026-08-11T12:34:56.000Z',
    }
    electron.invoke.mockResolvedValueOnce(result)

    await expect(exposedApi.resumeGitHubDelivery(input)).resolves.toBe(result)
    expect(electron.invoke).toHaveBeenCalledWith(
      ipcChannels.resumeGitHubDelivery,
      input,
    )
    expect(Object.keys(input).sort()).toEqual(['expectedUpdatedAt', 'intentId'])
    expect(JSON.stringify(input)).not.toMatch(/token|path|error|repository/i)
  })

  it.each([
    ['revision', 'reviseGitHubDelivery', ipcChannels.reviseGitHubDelivery],
    ['retry', 'retryGitHubDelivery', ipcChannels.retryGitHubDelivery],
  ] as const)('forwards only the exact Intent CAS for GitHub Delivery %s', async (
    _label,
    method,
    channel,
  ) => {
    const result = { status: 'prepared', intent: { id: 'intent-new' } }
    const input = {
      intentId: 'github-delivery-intent-1',
      expectedUpdatedAt: '2026-08-11T12:34:56.000Z',
    }
    electron.invoke.mockResolvedValueOnce(result)
    await expect(exposedApi[method](input)).resolves.toBe(result)
    expect(electron.invoke).toHaveBeenCalledWith(channel, input)
    expect(Object.keys(input).sort()).toEqual(['expectedUpdatedAt', 'intentId'])
  })

  it('forwards only the exact Intent CAS for an explicit GitHub Delivery Stop', async () => {
    const result = {
      intentId: 'github-delivery-intent-1',
      disposition: 'stopped',
      outcomeCode: 'operation_cancelled',
    }
    const input = {
      intentId: 'github-delivery-intent-1',
      expectedUpdatedAt: '2026-08-11T12:34:56.000Z',
    }
    electron.invoke.mockResolvedValueOnce(result)

    await expect(exposedApi.stopGitHubDelivery(input)).resolves.toBe(result)
    expect(electron.invoke).toHaveBeenCalledWith(
      ipcChannels.stopGitHubDelivery,
      input,
    )
    expect(Object.keys(input).sort()).toEqual(['expectedUpdatedAt', 'intentId'])
    expect(JSON.stringify(input)).not.toMatch(/token|path|error|repository/i)
  })

  it('forwards only the exact Intent CAS for a credential revocation proof', async () => {
    const result = {
      intentId: 'github-delivery-intent-1',
      disposition: 'blocked',
      outcomeCode: 'binding_inactive',
    }
    const input = {
      intentId: 'github-delivery-intent-1',
      expectedUpdatedAt: '2026-08-11T12:34:56.000Z',
    }
    electron.invoke.mockResolvedValueOnce(result)

    await expect(
      exposedApi.verifyGitHubDeliveryRevocation(input),
    ).resolves.toBe(result)
    expect(electron.invoke).toHaveBeenCalledWith(
      ipcChannels.verifyGitHubDeliveryRevocation,
      input,
    )
    expect(Object.keys(input).sort()).toEqual(['expectedUpdatedAt', 'intentId'])
    expect(JSON.stringify(input)).not.toMatch(
      /request|token|path|error|repository|version/i,
    )
  })

  it('forwards identifier-only retry commands without exposing enqueue or upload methods', async () => {
    const state = { remoteSyncOperations: [] }
    electron.invoke.mockResolvedValueOnce(state)

    await expect(
      exposedApi.retryRemoteSyncOperation({ operationId: 'operation-1' }),
    ).resolves.toBe(state)
    expect(electron.invoke).toHaveBeenCalledWith(ipcChannels.retryRemoteSyncOperation, {
      operationId: 'operation-1',
    })
    expect(
      Object.keys(exposedApi).filter((method) => /enqueue|upload/i.test(method)),
    ).toEqual([])
  })

  it('subscribes to local state updates and removes the exact wrapped listener', () => {
    const listener = vi.fn()
    const unsubscribe = exposedApi.onLocalStateUpdated(listener)
    const registration = electron.on.mock.calls.find(
      ([channel]) => channel === ipcChannels.localStateUpdated,
    )
    const wrappedListener = registration?.[1] as (
      event: unknown,
      payload: unknown,
    ) => void
    const state = { remoteSyncOperations: [{ id: 'operation-1' }] }

    wrappedListener({}, state)

    expect(listener).toHaveBeenCalledWith(state)
    unsubscribe()
    expect(electron.removeListener).toHaveBeenCalledWith(
      ipcChannels.localStateUpdated,
      wrappedListener,
    )
  })

  it('loads repository knowledge by project identifier without exposing raw repository writers', async () => {
    const snapshot = { projectId: 'project-1', documents: [] }
    electron.invoke.mockResolvedValueOnce(snapshot)

    await expect(
      exposedApi.loadRepositoryKnowledge({ projectId: 'project-1' }),
    ).resolves.toBe(snapshot)
    expect(electron.invoke).toHaveBeenLastCalledWith(ipcChannels.loadRepositoryKnowledge, {
      projectId: 'project-1',
    })
    expect(
      Object.keys(exposedApi).filter((method) =>
        /index.*path|upload.*knowledge|write.*knowledge/i.test(method),
      ),
    ).toEqual([])
  })

  it('refreshes repository knowledge with only the project identifier', async () => {
    const snapshot = { projectId: 'project-1', documents: [] }
    electron.invoke.mockResolvedValueOnce(snapshot)

    await expect(
      exposedApi.refreshRepositoryKnowledge({ projectId: 'project-1' }),
    ).resolves.toBe(snapshot)
    expect(electron.invoke).toHaveBeenLastCalledWith(ipcChannels.refreshRepositoryKnowledge, {
      projectId: 'project-1',
    })
  })

  it('forwards only the narrow Work Request list command', async () => {
    const workRequests = [{ id: 'work-request-1', status: 'open' }]
    electron.invoke.mockResolvedValueOnce(workRequests)

    await expect(
      exposedApi.listWorkRequests({ localProjectId: 'local-project-1' }),
    ).resolves.toBe(workRequests)
    expect(electron.invoke).toHaveBeenLastCalledWith(ipcChannels.listWorkRequests, {
      localProjectId: 'local-project-1',
    })
  })

  it('forwards only local project, Work Request, and version for materialization', async () => {
    const result = { workRequest: {}, run: {}, state: {} }
    const input = {
      localProjectId: 'local-project-1',
      workRequestId: 'work-request-1',
      expectedVersion: 2,
    }
    electron.invoke.mockResolvedValueOnce(result)

    await expect(exposedApi.materializeWorkRequest(input)).resolves.toBe(result)
    expect(electron.invoke).toHaveBeenLastCalledWith(
      ipcChannels.materializeWorkRequest,
      input,
    )
    expect(exposedApi).not.toHaveProperty('claimWorkRequest')
    expect(exposedApi).not.toHaveProperty('createWorkRequest')
    expect(Object.keys(input).sort()).toEqual([
      'expectedVersion',
      'localProjectId',
      'workRequestId',
    ])
    expect(JSON.stringify(input)).not.toMatch(
      /runId|teamProjectId|organizationId|title|creatorId|branchName|idempotency|pairing|token/i,
    )
  })
})


describe('Provider removal preload commands', () => {
  it('keeps inspection separate from confirmed deletion and forwards the exact provider revision', async () => {
    const inspect = { providerId: 'qa-provider' }
    await exposedApi.inspectAgentProviderRemoval(inspect)
    expect(electron.invoke).toHaveBeenLastCalledWith(ipcChannels.inspectAgentProviderRemoval, inspect)
    const remove = { ...inspect, expectedUpdatedAt: '2026-09-10T12:00:00.000Z' }
    await exposedApi.removeAgentProviderCredential(remove)
    expect(electron.invoke).toHaveBeenLastCalledWith(ipcChannels.removeAgentProviderCredential, remove)
  })
})
